/**
 * Process-wide in-memory pre-approvals for borrowed DAEX Cloud runners granted
 * by explicit human-typed `@cloud:` composer mentions (`@cloud:linux?size=...`
 * and `@cloud:mac`).
 *
 * Security invariants:
 * - Only real human-typed messages (`isNewWritingOfPerson` and not
 *   `isPlainPromptMessage`) can record grants; agent-relayed, automation,
 *   scheduled-wake, subagent, guest, or remote-MCP text is ignored.
 * - Unqualified `@cloud:linux` (no explicit size) and invalid size parameters
 *   never grant pre-approval ("naming Cloud alone never approves a price").
 * - Grants are strictly scoped to the sending chat and (for real project
 *   lanes, never personal-chats/bots synthetic lanes) its lane.
 * - Matching a Linux grant requires the requested/woken computer's shape to fit
 *   within the approved shape (`cloudShapeHolds(approved, target)`), so tagging
 *   `@cloud:linux?size=medium` never pre-approves `large`, `xlarge`, or `mac`.
 * - Only runner creation and idle re-wakes consult these grants; deletes,
 *   resizes, plan mode, and credit limits remain strictly enforced.
 */

import {
  cloudShapeHolds,
  type CloudComputerOs,
  type CloudComputerShape,
} from "../../../../../account-directory/src/cloud/contract";
import { isNewWritingOfPerson } from "../../../shared/chatMessageAuthorship";
import {
  extractExplicitCloudRunnerMentions,
  type ExplicitCloudRunnerMention,
} from "../../../shared/cloudMentions";
import { cloudShapeOfSizeId, type CloudSizeId } from "../../../shared/cloudTiers";
import { isPlainPromptMessage } from "../../../shared/messageAuthor";
import type { AgentChatEventMetadata } from "../../../shared/types/chat";
import { runnerScopeOfProjectRoot } from "./cloudRunnerLaneResolver";
import type { CloudRunnerOwner } from "./cloudRunnerOwner";

export type CloudRunnerMentionGrant = {
  os: CloudComputerOs;
  size: CloudSizeId | null;
  token: string;
  grantedAt: number;
};

const MENTION_PREAPPROVAL_TTL_MS = 24 * 60 * 60_000;
const MAX_TRACKED_OWNERS = 512;
const MAX_GRANTS_PER_OWNER = 16;

// Keyed by owner scope (`chat:<id>` or `lane:<id>`), shared across rebuilt RPC
// action bundles in the same brain process.
const grantsByScope = new Map<string, CloudRunnerMentionGrant[]>();

function scopeKeysForOwner(owner: CloudRunnerOwner): string[] {
  const keys: string[] = [];
  if (owner.laneId?.trim()) keys.push(`lane:${owner.laneId.trim()}`);
  if (owner.chatSessionId?.trim()) keys.push(`chat:${owner.chatSessionId.trim()}`);
  return keys;
}

function pruneExpired(entries: CloudRunnerMentionGrant[], nowMs: number): CloudRunnerMentionGrant[] {
  return entries.filter((entry) => nowMs - entry.grantedAt <= MENTION_PREAPPROVAL_TTL_MS);
}

function upsertGrant(scopeKey: string, mention: ExplicitCloudRunnerMention, nowMs: number): CloudRunnerMentionGrant {
  const existing = pruneExpired(grantsByScope.get(scopeKey) ?? [], nowMs);
  const filtered = existing.filter((entry) => !(entry.os === mention.os && entry.size === mention.size));
  const grant: CloudRunnerMentionGrant = {
    os: mention.os,
    size: mention.size,
    token: mention.token,
    grantedAt: nowMs,
  };
  filtered.push(grant);
  const bounded = filtered.slice(-MAX_GRANTS_PER_OWNER);
  // Refresh Map insertion order for LRU eviction.
  grantsByScope.delete(scopeKey);
  grantsByScope.set(scopeKey, bounded);
  while (grantsByScope.size > MAX_TRACKED_OWNERS) {
    const oldest = grantsByScope.keys().next().value;
    if (!oldest) break;
    grantsByScope.delete(oldest);
  }
  return grant;
}

/**
 * Record borrowed-runner spend pre-approvals from a human-typed chat message.
 * Safe to call on every committed user message: fast-paths when `@cloud:` is
 * absent and rejects any non-human, relayed, automation, guest, or MCP message.
 */
export function recordCloudMentionPreApprovals(input: {
  chatSessionId: string;
  laneId?: string | null;
  /** Project root of the chat runtime; non-project roots (personal-chats, bots) ignore `laneId`. */
  projectRoot?: string | null;
  text: string;
  metadata?: AgentChatEventMetadata | null;
  now?: number;
}): CloudRunnerMentionGrant[] {
  const chatId = typeof input.chatSessionId === "string" ? input.chatSessionId.trim() : "";
  if (!chatId || !input.text || !input.text.includes("@cloud:")) return [];
  if (isPlainPromptMessage(input.metadata) || !isNewWritingOfPerson(input.metadata)) return [];
  const mentions = extractExplicitCloudRunnerMentions(input.text);
  if (!mentions.length) return [];

  const nowMs = input.now ?? Date.now();
  const scope = input.projectRoot ? runnerScopeOfProjectRoot(input.projectRoot) : "project";
  const effectiveLaneId = scope === "project" && typeof input.laneId === "string" && input.laneId.trim()
    ? input.laneId.trim()
    : null;
  const scopeKeys = scopeKeysForOwner({ chatSessionId: chatId, laneId: effectiveLaneId });

  const recorded: CloudRunnerMentionGrant[] = [];
  for (const mention of mentions) {
    let grant: CloudRunnerMentionGrant | null = null;
    for (const scopeKey of scopeKeys) {
      grant = upsertGrant(scopeKey, mention, nowMs);
    }
    if (grant) recorded.push(grant);
  }
  return recorded;
}

function grantCoversTarget(
  grant: CloudRunnerMentionGrant,
  target: { os: CloudComputerOs; shape: CloudComputerShape | null },
): boolean {
  if (grant.os !== target.os) return false;
  if (target.os === "mac") return true;
  if (!grant.size || !target.shape) return false;
  const approvedShape = cloudShapeOfSizeId(grant.size);
  return cloudShapeHolds(approvedShape, target.shape);
}

/**
 * Look up a live human-mention pre-approval covering `target` (OS + Linux shape)
 * for `owner` (its lane when resolved to a project lane, plus its chat).
 */
export function findCloudRunnerMentionPreApproval(
  owner: CloudRunnerOwner,
  target: { os: CloudComputerOs; shape: CloudComputerShape | null },
  nowMs = Date.now(),
): CloudRunnerMentionGrant | null {
  for (const scopeKey of scopeKeysForOwner(owner)) {
    const raw = grantsByScope.get(scopeKey);
    if (!raw?.length) continue;
    const live = pruneExpired(raw, nowMs);
    if (live.length !== raw.length) {
      if (live.length) grantsByScope.set(scopeKey, live);
      else grantsByScope.delete(scopeKey);
    }
    // Prefer the most recent matching grant.
    for (let index = live.length - 1; index >= 0; index -= 1) {
      const candidate = live[index]!;
      if (grantCoversTarget(candidate, target)) return candidate;
    }
  }
  return null;
}

/** Clear recorded mention pre-approvals (one owner or all; mainly for tests). */
export function clearCloudRunnerMentionPreApprovals(owner?: CloudRunnerOwner): void {
  if (!owner) {
    grantsByScope.clear();
    return;
  }
  for (const scopeKey of scopeKeysForOwner(owner)) {
    grantsByScope.delete(scopeKey);
  }
}
