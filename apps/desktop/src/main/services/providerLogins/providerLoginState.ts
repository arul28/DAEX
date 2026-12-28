/**
 * The local marks of the sign-in sync: what each login file looked like on
 * the last pass, and what this computer last put into the account. Marks and
 * short hashes only; never a token, a key or a file's content.
 *
 * `<adeDir>/provider-logins/state.json`, mode 600. A different account at
 * load starts it over, so marks never cross accounts.
 */

import fs from "node:fs";
import path from "node:path";

import { writeFileAtomic } from "../state/durableFile";
import { isRecord } from "../shared/utils";
import type { ProviderLoginOrigin, ProviderLoginProvider } from "../../../shared/types/providerLogins";
import type { WhereScope } from "../../../shared/whereScope";

export type FileMark = { rel: string; mtimeMs: number; size: number; ino: number } | { rel: string; missing: true };

export type BundleMarks = {
  files: FileMark[];
};

export type PushedLogin = {
  /** `contentHash` of the copy this computer last wrote to the account. */
  pushedHash: string;
  /** Short hash of the token family, so a sign-in the person removed stays removed until a new sign-in. */
  familyHash: string;
  pushedAt: number;
  /** The file was gone at this time; two passes 60 s apart remove the sign-in. */
  absentSince: number | null;
  absentPasses: number;
  /** The account the pushed login names, hashed (`accountHash`); absent on an older mark or when it names none. */
  accountHash?: string;
};

/**
 * An account turned off on this computer (Settings › Providers), by the vault
 * key of the copy that was here. It tells a CLI that writes its login file
 * again after the removal from a new sign-in, and names the account for the page.
 */
export type OffHereMark = {
  provider: ProviderLoginProvider;
  slot: string;
  account: { email: string | null; id: string | null } | null;
  familyHash: string;
  contentHash: string;
  at: number;
  /** The computer the sign-in was made on. */
  origin?: ProviderLoginOrigin;
};

/** Only the copy flag and local hash are needed to retire a legacy Codex login. */
type CodexAccountMark = { copy: boolean; localContent: string };

function pendingCodexCopies(value: unknown): Record<string, CodexAccountMark> | undefined {
  if (!isRecord(value)) return undefined;
  const pending: Record<string, CodexAccountMark> = Object.create(null);
  for (const [id, mark] of Object.entries(value)) {
    if (id === "codex" || !isRecord(mark) || mark.copy !== true) continue;
    if (typeof mark.localContent !== "string" || !mark.localContent) continue;
    pending[id] = { copy: true, localContent: mark.localContent };
  }
  return Object.keys(pending).length ? pending : undefined;
}

export type ProviderLoginStateFile = {
  v: 1;
  accountUserId: string | null;
  bundles: Record<string, BundleMarks>;
  pushed: Record<string, PushedLogin>;
  /** The person's last Allow of an OS keyring read, by provider (a desktop only): when, the slot, the key it wrote, and which login it was. */
  keychain?: Record<string, { allowedAt: number; slot: string; key: string; familyHash?: string }>;
  /**
   * The write-back (step 3b), by vault key: the newer copy a cloud computer
   * renewed, which ADE wrote into this computer's login file. `contentHash`
   * is what capture reads back from it, so capture never pushes it again.
   */
  writtenBack?: Record<string, WrittenBack>;
  /**
   * This computer's sign-ins it removed from the account because the person
   * signed out here, by vault key, with the time. A copy that comes back into
   * the account while the person is still signed out here is removed again.
   */
  signedOut?: Record<string, number>;
  offHere?: Record<string, OffHereMark>;
  /** "Use it on", chosen before a sign-in here: the computers the next new sign-in of the provider is for. */
  nextWhere?: Partial<Record<ProviderLoginProvider, { where: WhereScope; at: number }>>;
  /**
   * The providers a pass has looked at since a sign-in had a where. What that
   * first pass found was there before, and stays where it is.
   */
  whereSeen?: ProviderLoginProvider[];
  /** The "turn it on there" requests of other computers that this one took, by vault key, with the time each names. */
  turnedOnSeen?: Record<string, number>;
  codexAccounts?: Record<string, CodexAccountMark>;
};

/**
 * One write-back: `contentHash` is the file here as read back, `accountHash`
 * the account copy it came from (they can differ: Kimi's config part).
 */
export type WrittenBack = { contentHash: string; familyHash: string; at: number; renewedBy: string; accountHash?: string };

export function emptyState(accountUserId: string | null): ProviderLoginStateFile {
  return { v: 1, accountUserId, bundles: {}, pushed: {} };
}

function providerLoginStatePath(adeDir: string): string {
  return path.join(adeDir, "provider-logins", "state.json");
}

export function readProviderLoginState(adeDir: string, accountUserId: string | null): ProviderLoginStateFile {
  const saved = readSavedLoginState(adeDir);
  if (saved?.accountUserId === accountUserId) return saved;
  // Cleanup belongs to the machine, even if the next pass is for another user.
  const state = emptyState(accountUserId);
  if (saved?.codexAccounts) state.codexAccounts = saved.codexAccounts;
  return state;
}

/** What the file holds, whichever account it is of. */
export function readSavedLoginState(adeDir: string): ProviderLoginStateFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(providerLoginStatePath(adeDir), "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.v !== 1) return null;
  return {
    v: 1,
    accountUserId: typeof parsed.accountUserId === "string" ? parsed.accountUserId : null,
    bundles: isRecord(parsed.bundles) ? parsed.bundles as Record<string, BundleMarks> : {},
    pushed: isRecord(parsed.pushed) ? parsed.pushed as Record<string, PushedLogin> : {},
    ...(isRecord(parsed.keychain) ? { keychain: parsed.keychain as NonNullable<ProviderLoginStateFile["keychain"]> } : {}),
    ...(isRecord(parsed.writtenBack) ? { writtenBack: parsed.writtenBack as Record<string, WrittenBack> } : {}),
    ...(isRecord(parsed.signedOut) ? { signedOut: parsed.signedOut as Record<string, number> } : {}),
    ...(isRecord(parsed.offHere) ? { offHere: parsed.offHere as Record<string, OffHereMark> } : {}),
    ...(isRecord(parsed.nextWhere) ? { nextWhere: parsed.nextWhere as NonNullable<ProviderLoginStateFile["nextWhere"]> } : {}),
    ...(isRecord(parsed.turnedOnSeen) ? { turnedOnSeen: parsed.turnedOnSeen as Record<string, number> } : {}),
    codexAccounts: pendingCodexCopies(parsed.codexAccounts),
    ...(Array.isArray(parsed.whereSeen) ? { whereSeen: parsed.whereSeen as ProviderLoginProvider[] } : {}),
  };
}

export function writeProviderLoginState(adeDir: string, state: ProviderLoginStateFile): void {
  const filePath = providerLoginStatePath(adeDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileAtomic(filePath, `${JSON.stringify(state)}\n`, { mode: 0o600 });
}

/** Forget the account without losing the hashes needed to retry locked copies. */
export function clearProviderLoginState(adeDir: string, remaining: ProviderLoginStateFile["codexAccounts"]): void {
  const codexAccounts = pendingCodexCopies(remaining);
  const file = providerLoginStatePath(adeDir);
  if (codexAccounts) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileAtomic(file, JSON.stringify({ v: 1, codexAccounts }) + "\n", { mode: 0o600 });
  } else {
    fs.rmSync(file, { force: true });
  }
}

export function sameMarks(left: readonly FileMark[] | undefined, right: readonly FileMark[]): boolean {
  if (!left || left.length !== right.length) return false;
  return left.every((mark, index) => JSON.stringify(mark) === JSON.stringify(right[index]));
}
