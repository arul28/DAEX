/** Read-only summaries and removal of the account's retired Claude passes. */
import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import type {
  ClaudePassCheck,
  ClaudePassLabelSource,
  ClaudePassPayload,
  ClaudePassState,
  ClaudePassUpload,
  CloudClaudeLocalAccount,
  CloudClaudePass,
  CloudClaudePassUnreadable,
} from "../../../shared/cloudSignIns";
import {
  CLAUDE_PASS_LIFETIME_MS,
  CLAUDE_PASS_VAULT_KIND,
  CLAUDE_TOKEN_PATTERN,
  SIGN_IN_END_NOTICE_MS,
  claudePassPayload,
  parseCloudSignIn,
} from "../../../shared/cloudSignIns";
import { CLAUDE_PASS_KEY_PREFIX, CLAUDE_PASS_LEGACY_KEY } from "../../../shared/types/providerLogins";

// The pass's stored form is shared with the account server (shared/cloudSignIns.ts).
export { CLAUDE_PASS_LIFETIME_MS, CLAUDE_PASS_VAULT_KIND, type ClaudePassPayload };

const DAY_MS = 24 * 60 * 60_000;
/** The tile line starts here. */
export const CLAUDE_PASS_ENDING_SOON_MS = 14 * DAY_MS;

type Logger = { warn?(event: string, meta?: Record<string, unknown>): void } | null | undefined;

export type ClaudePassVault = {
  /** Every pass key the vault knows, with tombstones (a removed pass). */
  list(): Array<{ key: string; deleted: boolean; readable?: boolean; revision?: string }>;
  get(key: string): string | null;
  remove(key: string, options?: { expectedAccountUserId?: string }): boolean;
  /** Where a pass's last write is. Without it, every pass counts as in the account. */
  uploadState?(key: string): ClaudePassUpload;
};

/** The parts of the brain's account vault store that passes use. */
export type ClaudePassVaultStoreLike = {
  list(scope?: string): Array<{ kind: string; key: string; deleted?: boolean; readable?: boolean; revision?: string }>;
  get(scope: string, kind: typeof CLAUDE_PASS_VAULT_KIND, key: string): string | null;
  remove(scope: string, kind: typeof CLAUDE_PASS_VAULT_KIND, key: string, options?: { expectedAccountUserId?: string }): boolean;
  pendingKeys?(scope: string, kind: typeof CLAUDE_PASS_VAULT_KIND): string[];
  parkedKeys?(scope: string, kind: typeof CLAUDE_PASS_VAULT_KIND): string[];
};

export function claudePassVaultFromStore(store: ClaudePassVaultStoreLike): ClaudePassVault {
  return {
    list: () => store.list(ACCOUNT_SCOPE_ALL)
      .filter((row) => row.kind === CLAUDE_PASS_VAULT_KIND && row.key.startsWith(CLAUDE_PASS_KEY_PREFIX))
      .map((row) => ({
        key: row.key,
        deleted: row.deleted === true,
        readable: row.readable !== false,
        ...(row.revision !== undefined ? { revision: row.revision } : {}),
      })),
    get: (key) => store.get(ACCOUNT_SCOPE_ALL, CLAUDE_PASS_VAULT_KIND, key),
    remove: (key, options) => store.remove(ACCOUNT_SCOPE_ALL, CLAUDE_PASS_VAULT_KIND, key, options),
    uploadState: (key) => {
      if (store.parkedKeys?.(ACCOUNT_SCOPE_ALL, CLAUDE_PASS_VAULT_KIND).includes(key)) return "refused";
      if (store.pendingKeys?.(ACCOUNT_SCOPE_ALL, CLAUDE_PASS_VAULT_KIND).includes(key)) return "pending";
      return "account";
    },
  };
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function trimmedEmail(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  return text.includes("@") && text.length <= 320 ? text : null;
}

export function sameClaudeEmail(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
}

const CHECKS: readonly ClaudePassCheck[] = ["match", "kept_other", "unchecked"];
const LABEL_SOURCES: readonly ClaudePassLabelSource[] = ["checked", "pressed", "typed", "none"];

/** A stored pass, or null for anything that is not one (never an error with the value in it). */
export function parseClaudePass(raw: string | null | undefined): ClaudePassPayload | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const value = parsed as Record<string, unknown>;
  if (value.v !== 1 || value.kind !== "claude_pass") return null;
  if (typeof value.token !== "string" || !CLAUDE_TOKEN_PATTERN.test(value.token)) return null;
  const createdAt = finite(value.createdAt);
  const expiresAt = finite(value.expiresAt);
  if (createdAt == null || expiresAt == null) return null;
  const account = value.account && typeof value.account === "object" ? value.account as Record<string, unknown> : {};
  const madeOn = value.madeOn && typeof value.madeOn === "object" ? value.madeOn as Record<string, unknown> : null;
  return {
    v: 1,
    kind: "claude_pass",
    token: value.token,
    account: {
      email: trimmedEmail(account.email),
      check: CHECKS.includes(account.check as ClaudePassCheck) ? account.check as ClaudePassCheck : "unchecked",
      labelSource: LABEL_SOURCES.includes(account.labelSource as ClaudePassLabelSource)
        ? account.labelSource as ClaudePassLabelSource
        : "none",
    },
    createdAt,
    renewedAt: finite(value.renewedAt),
    madeOn: madeOn && typeof madeOn.machineKey12 === "string" && typeof madeOn.label === "string"
      ? { machineKey12: madeOn.machineKey12, label: madeOn.label }
      : null,
    expiresAt,
    expiresAtSource: value.expiresAtSource === "claude" ? "claude" : "estimate",
    ...(finite(value.endedAt) != null ? { endedAt: finite(value.endedAt)! } : {}),
  };
}

type StoredPass = { key: string; pass: ClaudePassPayload };

/** Every live pass the vault holds, newest first. */
export function listClaudePasses(vault: ClaudePassVault): StoredPass[] {
  const passes: StoredPass[] = [];
  for (const row of vault.list()) {
    if (row.deleted) continue;
    const pass = parseClaudePass(vault.get(row.key));
    if (pass) passes.push({ key: row.key, pass });
  }
  return passes.sort((a, b) => (b.pass.renewedAt ?? b.pass.createdAt) - (a.pass.renewedAt ?? a.pass.createdAt));
}

/** Removes every pass (the old Settings card's Remove). False when the account refused one. */
export function removeAllClaudePasses(vault: ClaudePassVault, logger?: Logger): boolean {
  let ok = true;
  for (const row of vault.list()) {
    if (row.deleted) continue;
    try {
      ok = vault.remove(row.key) && ok;
    } catch (error) {
      logger?.warn?.("claude_pass.remove_threw", { reason: error instanceof Error ? error.name : "unknown" });
      ok = false;
    }
  }
  return ok;
}

/** The value of the single item of older versions: `{v:1, token, savedAt}` (shared/cloudSignIns.ts). */
function parseLegacyItem(raw: string | null | undefined): { token: string; savedAt: number } | null {
  const stored = parseCloudSignIn(raw, (token) => CLAUDE_TOKEN_PATTERN.test(token));
  return stored ? { token: stored.token, savedAt: stored.savedAt ?? 0 } : null;
}

/**
 * The pass the single item of older versions becomes, or null when there is
 * nothing to adopt. Pure. The rule: adopt only when the vault has never had
 * `claude-pass/legacy` (a live row or a tombstone: a Renew or a Remove of the
 * legacy pass is the last word) and no pass carries that token already.
 */
function planLegacyClaudePass(args: {
  legacyRaw: string | null | undefined;
  passKeys: readonly { key: string; deleted: boolean }[];
  passes: readonly StoredPass[];
  now: number;
}): ClaudePassPayload | null {
  const legacy = parseLegacyItem(args.legacyRaw);
  if (!legacy) return null;
  if (args.passKeys.some((row) => row.key === CLAUDE_PASS_LEGACY_KEY)) return null;
  if (args.passes.some((entry) => entry.pass.token === legacy.token)) return null;
  const savedAt = legacy.savedAt > 0 ? legacy.savedAt : args.now;
  return claudePassPayload({ token: legacy.token, createdAt: savedAt });
}

function dateLabel(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** A pass as a window sees it: no token. */
export function summarizeClaudePass(
  key: string,
  pass: ClaudePassPayload,
  now: number,
  localAccounts: readonly CloudClaudeLocalAccount[] = [],
  upload: ClaudePassUpload = "account",
): CloudClaudePass {
  const left = pass.expiresAt - now;
  // Only Claude's refusal ends a pass; a past estimate is only a date.
  const state: ClaudePassState = pass.endedAt != null
    ? "ended"
    : left <= 0 ? "estimate_passed" : left <= CLAUDE_PASS_ENDING_SOON_MS ? "ending_soon" : "active";
  const email = pass.account.email;
  const local = email ? localAccounts.find((account) => sameClaudeEmail(account.email, email)) : undefined;
  return {
    key,
    label: email ?? `Claude pass from ${dateLabel(pass.createdAt)}`,
    email,
    check: pass.account.check,
    legacy: key === CLAUDE_PASS_LEGACY_KEY,
    madeOnLabel: pass.madeOn?.label ?? null,
    createdAt: pass.createdAt,
    renewedAt: pass.renewedAt,
    expiresAt: pass.expiresAt,
    expiresAtSource: pass.expiresAtSource,
    endsInDays: Math.max(0, Math.floor(left / DAY_MS)),
    state,
    endedAt: pass.endedAt ?? null,
    noticeDueAt: pass.expiresAt - SIGN_IN_END_NOTICE_MS,
    unreadable: false,
    localInstanceId: local?.instanceId ?? null,
    // The account side fills it from this computer's usage (cloudSignInActions.ts).
    use: { state: "none_seen" },
    upload,
  };
}

/** Show the single item from older releases without writing a replacement. */
export function readClaudePassSummaries(
  vault: ClaudePassVault,
  legacyRaw: string | null | undefined,
  localAccounts: readonly CloudClaudeLocalAccount[],
  now: number = Date.now(),
): Array<CloudClaudePass | CloudClaudePassUnreadable> {
  const passes = listClaudePasses(vault);
  const uploadOf = (key: string): ClaudePassUpload => {
    try {
      return vault.uploadState?.(key) ?? "account";
    } catch {
      return "pending";
    }
  };
  const summaries: Array<CloudClaudePass | CloudClaudePassUnreadable> = passes
    .map((entry) => summarizeClaudePass(entry.key, entry.pass, now, localAccounts, uploadOf(entry.key)));
  const rows = vault.list();
  const legacy = planLegacyClaudePass({ legacyRaw, passKeys: rows, passes, now });
  if (legacy) summaries.push(summarizeClaudePass(CLAUDE_PASS_LEGACY_KEY, legacy, now, localAccounts));
  // A live row that is not a pass here (the relay could not open it, or a
  // newer payload): shown as unknown, never hidden. No other data.
  const readKeys = new Set(passes.map((entry) => entry.key));
  for (const row of rows) {
    if (!row.deleted && !readKeys.has(row.key)) summaries.push({ key: row.key, unreadable: true });
  }
  return summaries;
}
