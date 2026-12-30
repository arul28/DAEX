/**
 * Moving a tracked agent CLI session (Claude Code, Codex, OpenCode, … run in
 * a Work terminal) to another machine, the way a chat moves.
 *
 * The move itself is the chat move (crossMachineHandoffOrchestrator.ts): the
 * same record, outbox, lane import, retry and move lock. What differs is what
 * the capsule carries and what the destination starts:
 *
 * - The source stops the CLI (never mid-turn unless the person interrupts),
 *   then packs its own conversation file when the agent keeps one ADE can
 *   carry: Claude Code's `<home>/projects/<cwd slug>/<id>.jsonl` (plus its
 *   `<id>/` sidecar folder) and Codex's `<home>/sessions/…/rollout-…-<id>.jsonl`.
 * - The destination writes that file where the agent looks for it there,
 *   under the destination lane's own path (Claude: a new id in the project
 *   folder named after that path, with each record's `cwd` rewritten; Codex:
 *   the same thread id, its `session_meta` / `turn_context` cwd rewritten),
 *   makes the CLI row in the destination lane and resumes it.
 * - Every other agent (OpenCode keeps its sessions in its own server store,
 *   Cursor, Droid, …), a conversation ADE could not find, or a `--brief` move
 *   starts a fresh CLI there with the same launch settings and the handoff
 *   brief as its first prompt, and the result says so.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AgentChatCliLaunchProvider,
  AgentChatCrossMachineCliMove,
  AgentChatCrossMachineForkTransport,
  AgentChatPermissionMode,
} from "../../../shared/types/chat";
import { readAgentChatPermissionMode } from "../../../shared/types/chat";
import type { TerminalResumeMetadata, TerminalSessionSummary } from "../../../shared/types/sessions";
import { isLaunchProfile } from "../../../shared/cliLaunch";
import type { PermissionLevel } from "../../../shared/permissionLadder";
import { providerFromTool } from "../../utils/terminalSessionSignals";
import { placeClaudeForkFromTransport } from "../externalSessions/claudeSessionTransplant";
import { findCodexRolloutPathBySessionId } from "../externalSessions/discoverCodex";
import {
  CROSS_MACHINE_FORK_MAIN_MAX_UNCOMPRESSED,
  crossMachineForkOversizeError,
  gzipToBase64,
} from "./crossMachineForkTransport";
import { CLI_CARRIED_CONVERSATION_PROVIDERS } from "../../../shared/crossMachineHandoff";
import { BRAND } from "../../../shared/brand";
import type { CliSessionRoute } from "../../../shared/cliSessionRoute";


const PROVIDER_NAME: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  cursor: "Cursor",
  droid: "Droid",
  pi: "Pi",
  muse: "Muse",
  qwen: "Qwen",
  kimi: "Kimi",
  grok: "Grok",
  copilot: "Copilot",
  devin: "Devin",
};

export function cliProviderName(provider: string | null | undefined): string {
  return (provider && PROVIDER_NAME[provider]) || "This CLI";
}

/** The agent a tracked CLI row runs, as its launch names it; null when ADE can't tell. */
export function cliMoveProvider(row: Pick<TerminalSessionSummary, "toolType" | "resumeMetadata">): AgentChatCliLaunchProvider | null {
  const provider = row.resumeMetadata?.provider ?? providerFromTool(row.toolType ?? null);
  return provider && isLaunchProfile(provider) && (provider as string) !== "shell" ? provider as AgentChatCliLaunchProvider : null;
}


function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** The CLI's launch permission mode, the word its launch and resume use. */
export function cliMovePermissionMode(metadata: TerminalResumeMetadata | null | undefined): AgentChatPermissionMode {
  return readAgentChatPermissionMode(metadata?.launch?.permissionMode) ?? readAgentChatPermissionMode(metadata?.permissionMode) ?? "default";
}

/** The CLI's permission mode on the unified ladder (an unknown word reads as ask). */
export function cliMovePermissionLevel(mode: AgentChatPermissionMode): PermissionLevel {
  switch (mode) {
    case "plan": return "plan";
    case "edit": return "auto-edit";
    case "auto": return "auto";
    case "full-auto": return "full-auto";
    default: return "ask";
  }
}

// The v1 CLI move protocol cannot promise a particular billing route or
// automation guard. A Cloud rest save is read locally by the restore path.
export function cliMoveRefusal(route: CliSessionRoute): string | null {
  if (route.disableAutomaticApiKey) return "This move can’t preserve the selected sign-in. Start a new CLI with that account on the other computer.";
  if (route.inheritedUnattended) return "This automated CLI session must stay on this computer. Moving it could use a personal subscription.";
  if (route.credentialId || route.presetId || route.requiresLocalKey || route.connectionKeyVersion || route.openCodeSelection) {
    return "This CLI session uses a key or preset that a move cannot preserve. Keep it here or start a new CLI with that sign-in on the other computer.";
  }
  return null;
}

/** The launch settings that travel. Never pack a device-local credential or config path. */
export function cliMoveLaunch(metadata: TerminalResumeMetadata | null | undefined, route: CliSessionRoute): AgentChatCrossMachineCliMove["launch"] {
  const launch = metadata?.launch ?? {};
  return {
    permissionMode: cliMovePermissionMode(metadata),
    ...(text(launch.model) ? { model: text(launch.model) } : {}),
    ...(text(launch.reasoningEffort) ? { reasoningEffort: text(launch.reasoningEffort) } : {}),
    ...(typeof launch.fastMode === "boolean" ? { fastMode: launch.fastMode } : {}),
    ...(launch.fastTier === "ultrafast" ? { fastTier: "ultrafast" as const } : {}),
    ...(launch.claudePermissionMode ? { claudePermissionMode: launch.claudePermissionMode } : {}),
    ...(launch.codexApprovalPolicy ? { codexApprovalPolicy: launch.codexApprovalPolicy } : {}),
    ...(launch.codexSandbox ? { codexSandbox: launch.codexSandbox } : {}),
    ...(launch.droidPermissionMode ? { droidPermissionMode: launch.droidPermissionMode } : {}),
    ...(launch.musePermissionMode ? { musePermissionMode: launch.musePermissionMode } : {}),
    ...(launch.devinPermissionMode ? { devinPermissionMode: launch.devinPermissionMode } : {}),
    ...(route.presetId ? { presetId: route.presetId } : {}),
    ...(route.credentialId ? { credentialId: route.credentialId } : {}),
    ...(route.githubUserId ? { githubUserId: route.githubUserId } : {}),
    ...(route.nativeKeyVersion ? { nativeKeyVersion: route.nativeKeyVersion } : {}),
    ...(route.requiresLocalKey ? { requiresLocalKey: true } : {}),
  };
}

/** Why a CLI of this agent moves as a fresh CLI with a brief, or null when its conversation can travel. */
export function cliFreshReason(provider: string, conversationId: string | null): string | null {
  if (!CLI_CARRIED_CONVERSATION_PROVIDERS.has(provider)) {
    return provider === "opencode"
      ? "OpenCode keeps its sessions in its own store on this machine, so the CLI starts fresh there with a brief of the conversation."
      : `${cliProviderName(provider)} keeps its conversation on this machine, so the CLI starts fresh there with a brief of the conversation.`;
  }
  if (!conversationId) {
    return `${BRAND.NAME} doesn't know this ${cliProviderName(provider)} CLI's conversation id, so it starts fresh there with a brief of the conversation.`;
  }
  return null;
}

/**
 * The CLI's own conversation, packed for the capsule; null with a reason
 * when it can't travel (not found, compressed, too large). The finders are
 * the service's own: they know every account's config home on this machine.
 */
export async function packageCliConversation(args: {
  provider: string;
  conversationId: string;
  laneWorktreePath: string;
  /** The config home the CLI ran under (its account's), searched first. */
  configHome: string | null;
  findClaudeTranscript: (sessionId: string, cwd: string, preferredRoot: string | null) => { transcriptPath: string } | null;
  /** Reads them at the call, and packs them when its answer is called. */
  collectClaudeSideFiles: (sessionId: string, transcriptPath: string) => () => Promise<AgentChatCrossMachineForkTransport["sideFiles"]>;
  findCodexRollout: (threadId: string, codexHome: string | null) => string | null;
}): Promise<{ conversation: AgentChatCrossMachineForkTransport; sourcePath: string } | { conversation: null; reason: string }> {
  const name = cliProviderName(args.provider);
  const readMain = (filePath: string): Buffer => {
    const size = fs.statSync(filePath).size;
    if (size > CROSS_MACHINE_FORK_MAIN_MAX_UNCOMPRESSED) throw crossMachineForkOversizeError(size);
    return fs.readFileSync(filePath);
  };
  if (args.provider === "claude") {
    const found = args.findClaudeTranscript(args.conversationId, args.laneWorktreePath, args.configHome);
    if (!found) return { conversation: null, reason: `${BRAND.NAME} couldn't find this ${name} conversation's file, so the CLI starts fresh there with a brief.` };
    // Every file is read before the first wait, so they all show the same moment of the conversation.
    const packSideFiles = args.collectClaudeSideFiles(args.conversationId, found.transcriptPath);
    const mainFile = await gzipToBase64(readMain(found.transcriptPath));
    const sideFiles = await packSideFiles();
    return {
      sourcePath: found.transcriptPath,
      conversation: {
        provider: "claude",
        nativeSessionId: args.conversationId,
        kind: "claude-jsonl",
        mainFile: { name: `${args.conversationId}.jsonl`, ...mainFile },
        ...(sideFiles ? { sideFiles } : {}),
      },
    };
  }
  if (args.provider === "codex") {
    const sourcePath = args.findCodexRollout(args.conversationId, args.configHome);
    if (!sourcePath) return { conversation: null, reason: `${BRAND.NAME} couldn't find this ${name} conversation's file, so the CLI starts fresh there with a brief.` };
    if (sourcePath.endsWith(".zst")) {
      return { conversation: null, reason: `This ${name} conversation is stored compressed, so the CLI starts fresh there with a brief.` };
    }
    return {
      sourcePath,
      conversation: {
        provider: "codex",
        nativeSessionId: args.conversationId,
        kind: "codex-rollout",
        mainFile: { name: path.basename(sourcePath), ...await gzipToBase64(readMain(sourcePath)) },
      },
    };
  }
  return { conversation: null, reason: cliFreshReason(args.provider, args.conversationId) ?? `${name} can't carry its conversation.` };
}

/**
 * A Codex rollout with its recorded working folder set to `targetCwd`: the
 * `session_meta` header and each `turn_context` record carry the folder the
 * thread ran in, and the resumed CLI runs in the destination lane. Other
 * lines (and lines that are not JSON) stay byte for byte.
 */
export function rewriteCodexRolloutCwd(content: Buffer, targetCwd: string): Buffer {
  const raw = content.toString("utf8");
  const lines = raw.split(/\r?\n/);
  const hadTrailingNewline = /\r?\n$/.test(raw);
  if (hadTrailingNewline) lines.pop();
  const rewritten = lines.map((line) => {
    if (!line.includes("\"cwd\"")) return line;
    try {
      const record = JSON.parse(line) as { type?: unknown; payload?: unknown };
      if (
        (record.type === "session_meta" || record.type === "turn_context")
        && record.payload
        && typeof record.payload === "object"
        && typeof (record.payload as { cwd?: unknown }).cwd === "string"
      ) {
        return JSON.stringify({ ...record, payload: { ...(record.payload as object), cwd: targetCwd } });
      }
    } catch {
      // Not JSON: keep it as it is; Codex reads its own rollouts tolerantly.
    }
    return line;
  });
  return Buffer.from(`${rewritten.join("\n")}${hadTrailingNewline ? "\n" : ""}`, "utf8");
}

/** A rollout's lines with its trailing newline dropped and each cwd set to `targetCwd`, so the compare ignores where it ran. */
function rolloutLines(content: Buffer, targetCwd: string): string[] {
  const lines = rewriteCodexRolloutCwd(content, targetCwd).toString("utf8").split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Whether a moved Codex rollout may replace the copy already on this machine
 * for the same thread. Codex resumes that file, so turns recorded only there
 * must never be lost:
 * - "write": the local copy is an older prefix of the moved one (the normal
 *   move back), so the moved copy replaces it.
 * - "keep-local": the local copy already holds every line of the moved one
 *   (identical, or newer by extra turns), so it stays as it is.
 * - throws: the local copy has turns the moved one lacks and they diverged, or
 *   it is compressed or too large to compare. Nothing is written; the caller
 *   starts the CLI fresh with a brief instead.
 */
async function codexRolloutPlacement(existingPath: string, before: fs.Stats, moved: Buffer, targetCwd: string): Promise<"write" | "keep-local"> {
  if (existingPath.endsWith(".zst")) {
    throw new Error("this thread's copy here is stored compressed, and it is kept as it is");
  }
  if (!before.isFile() || before.size > CROSS_MACHINE_FORK_MAIN_MAX_UNCOMPRESSED) {
    throw new Error("this thread's copy here is too large to compare, and it is kept as it is");
  }
  const local = rolloutLines(await fs.promises.readFile(existingPath), targetCwd);
  const incoming = moved.toString("utf8").trimEnd().split(/\r?\n/);
  const common = Math.min(local.length, incoming.length);
  for (let index = 0; index < common; index += 1) {
    if (local[index] !== incoming[index]) {
      throw new Error("this thread has turns here that the moved copy doesn't have, and it is kept as it is");
    }
  }
  return local.length >= incoming.length ? "keep-local" : "write";
}

async function placeRollout(targetPath: string, content: Buffer, before: fs.Stats | null): Promise<void> {
  await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
  // A sibling first, then rename: a CLI that starts meanwhile never reads half a file.
  const staging = `${targetPath}.ade-move-${randomUUID()}`;
  try {
    await fs.promises.writeFile(staging, content, { flag: "wx", mode: 0o600 });
    if (!before) {
      // Publish without replacing a file another process created while we staged.
      await fs.promises.link(staging, targetPath);
      return;
    }
    // Another move or the provider may have appended while we compared and
    // staged the incoming history. Do not yield between this check and rename.
    const now = fs.lstatSync(targetPath);
    if (now.ino !== before.ino || now.dev !== before.dev || now.size !== before.size || now.ctimeMs !== before.ctimeMs) {
      throw new Error("the local conversation changed during the move and was kept as it is");
    }
    fs.renameSync(staging, targetPath);
  } finally {
    await fs.promises.rm(staging, { force: true });
  }
}


/**
 * Writes a moved CLI's conversation where its agent looks on this machine,
 * for a CLI that runs in `targetCwd` under `configHome` (the account's home,
 * else the default). Returns the conversation id the CLI resumes.
 */
export async function placeCliConversation(args: {
  conversation: AgentChatCrossMachineForkTransport;
  mainContent: Buffer;
  sideFiles: Array<{ relPath: string; content: Buffer }>;
  targetCwd: string;
  /** Claude: `CLAUDE_CONFIG_DIR` of the account; Codex: its `CODEX_HOME`. */
  configHome: string;
  /** For tests of a fixed day; the rollout goes under today's date folder. */
  now?: Date;
}): Promise<{ conversationId: string; targetPath: string }> {
  const { conversation } = args;
  if (conversation.provider === "claude" && conversation.kind === "claude-jsonl") {
    // A new id in the project folder named after the destination lane's path,
    // with each record's cwd set to it: `claude --resume <id>` looks there.
    const placed = await placeClaudeForkFromTransport({
      mainContent: args.mainContent,
      mainSessionIdHint: conversation.nativeSessionId,
      sideFiles: args.sideFiles,
      targetCwd: args.targetCwd,
      configDir: args.configHome,
    });
    return { conversationId: placed.newSessionId, targetPath: placed.targetPath };
  }
  if (conversation.provider === "codex" && conversation.kind === "codex-rollout") {
    const threadId = conversation.nativeSessionId;
    const content = rewriteCodexRolloutCwd(args.mainContent, args.targetCwd);
    // A thread that was here before (moved away and back) is replaced where it
    // is, because Codex resumes the first file named for the id. That is only
    // safe when the moved copy holds everything this one has (see below).
    const existing = findCodexRolloutPathBySessionId(threadId, { env: { CODEX_HOME: args.configHome } });
    const before = existing ? await fs.promises.lstat(existing) : null;
    if (existing && before && await codexRolloutPlacement(existing, before, content, args.targetCwd) === "keep-local") {
      return { conversationId: threadId, targetPath: existing };
    }
    const day = args.now ?? new Date();
    const targetPath = existing ?? path.join(
      args.configHome,
      "sessions",
      String(day.getFullYear()).padStart(4, "0"),
      String(day.getMonth() + 1).padStart(2, "0"),
      String(day.getDate()).padStart(2, "0"),
      conversation.mainFile.name,
    );
    await placeRollout(targetPath, content, before);
    return { conversationId: threadId, targetPath };
  }
  throw new Error(`${cliProviderName(conversation.provider)} conversations can't be carried between machines.`);
}
