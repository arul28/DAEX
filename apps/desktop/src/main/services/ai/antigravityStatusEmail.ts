/**
 * Passive status reads use only a token-file label or the current login's
 * cached label. Only a background warm or explicit check may ask pinned agy.
 */
import os from "node:os";
import { providerSelfUpdateEnv } from "../../../shared/pinnedToolSpawnEnv";
import { captureProblem } from "../../../shared/sentry/capture";
import { notifyProviderLoginsChanged } from "../providerLogins/providerLoginHooks";
import { runReapedCommand } from "../shared/runReapedCommand";
import { pathsEqual } from "../shared/pathCompare";
import { withTimeout } from "../shared/withTimeout";
import { probeMacosLoginKeychainUnlockState } from "./providerCredentialSources";
import { noteProviderIdentityChanged } from "./providerLoginChanged";
import { resolveAcpExecutable } from "./acpExecutables";
import {
  antigravityAuthGeneration,
  antigravityTokenFileFingerprint,
  normalizeAntigravityEmail,
  peekAntigravityKeyringPresent,
  probeAntigravityKeyringStatus,
  readAntigravityTokenFileEmail,
  type AntigravityCredentialState,
  antigravityCredentialEnv,
  antigravityKeyringReadsQuietly,
  peekAntigravityKeyringCreatedAtMs,
  readAntigravitySettings,
} from "./antigravityAuth";

const CACHE_MS = 10 * 60_000;
/**
 * A minute: for a lookup agy gave no answer to (none pinned yet, a timeout, a
 * crash), and where the keyring item has no creation time (Windows, Linux), so
 * a login changed outside DAEX can't be told apart from the one asked about.
 */
const SHORT_MS = 60_000;
const TIMEOUT_MS = 8_000;
/** How long a status read waits for agy's first answer about a login. */
const WAIT_MS = 3_000;
const SIGNED_IN_AS = /^\s*(?:signed|logged)\s+in\s+as\s*:?\s*([^\s()]+?)\.?(?:\s+\([^\r\n]*\)\.?)?\s*$/im;

function parseAntigravityStatusEmail(stdout: string): string | null {
  return normalizeAntigravityEmail(SIGNED_IN_AS.exec(stdout)?.[1]);
}

type Login = {
  generation: number;
  itemAt: number | null;
  method: AntigravityCredentialState["effectiveMethod"];
  token: string | null;
};
type LookupAnswer = { email: string | null; answered: boolean };
type Entry = Login & LookupAnswer & { at: number; ttlMs: number };
type Lookup = Login & { call: Promise<LookupAnswer> };
let cache: Entry | null = null;
let inFlight: Lookup | null = null;

function currentLogin(): Login {
  const token = antigravityTokenFileFingerprint();
  return {
    generation: antigravityAuthGeneration(),
    itemAt: peekAntigravityKeyringCreatedAtMs(),
    method: readAntigravitySettings().method ?? (token || peekAntigravityKeyringPresent() ? "oauth-personal" : null),
    token,
  };
}

function sameLogin(left: Login, right: Login): boolean {
  return left.generation === right.generation && left.itemAt === right.itemAt
    && left.method === right.method && left.token === right.token;
}

function isKeyMethod(method: Login["method"]): boolean {
  return method === "gemini-api-key" || method === "agent-platform";
}

/** A fresh attribute check cannot prove that the macOS login keychain is unlocked. */
export async function canProbeAntigravityLogin(): Promise<boolean> {
  if (isKeyMethod(readAntigravitySettings().method)) return true;
  const status = await probeAntigravityKeyringStatus(process.env, process.platform, { fresh: true });
  return status !== "unreadable" && await probeMacosLoginKeychainUnlockState() === "unlocked";
}

/** agy's answer: the address, or null, and whether agy answered at all ("not signed in" is an answer). */
async function askAgy(login: Login): Promise<{ email: string | null; answered: boolean }> {
  const method = login.method;
  // A Gemini API key or Agent Platform login has no Google account.
  if (isKeyMethod(method)) return { email: null, answered: true };
  const resolved = resolveAcpExecutable("antigravity");
  if (resolved.source === "fallback-command" || !resolved.path) return { email: null, answered: false };
  if (!(await antigravityKeyringReadsQuietly({ fresh: true }))
    || await probeMacosLoginKeychainUnlockState() !== "unlocked"
    || !sameLogin(login, currentLogin())) return { email: null, answered: false };
  const result = await runReapedCommand(resolved.path, [...(resolved.args ?? []), "login", "--status"], {
    cwd: os.tmpdir(),
    env: { ...antigravityCredentialEnv(process.env, method), ...providerSelfUpdateEnv("antigravity") },
    timeoutMs: TIMEOUT_MS,
    maxBuffer: 64 * 1024,
  });
  // A null exit code: agy never started, timed out or overran the buffer.
  if (result.exitCode === null) return { email: null, answered: false };
  return { email: result.exitCode === 0 ? parseAntigravityStatusEmail(result.stdout) : null, answered: true };
}

/**
 * Asks agy about `login`. A sign-in or sign-out here meanwhile drops the
 * answer: it is neither kept nor returned. `known`: the address agy last gave
 * for this login, which callers have while this lookup runs.
 */
function lookUp(login: Login, last: Entry | null): Lookup {
  // An expired label is no longer visible to a synchronous peek. Refilling
  // the same address must notify those readers, too.
  const completed = last && Date.now() - last.at < last.ttlMs;
  const known = completed ? last.email : null;
  const lookup: Lookup = { ...login, call: Promise.resolve({ email: null, answered: false }) };
  lookup.call = askAgy(login)
    .catch(() => {
      captureProblem("Antigravity account lookup (agy login --status) failed", {
        tags: { provider: "antigravity" },
        fingerprint: ["antigravity", "status-email"],
        level: "warning",
      });
      return { email: null, answered: false };
    })
    .then((answer) => {
      if (inFlight === lookup) inFlight = null;
      if (!sameLogin(currentLogin(), login)) return { email: null, answered: false };
      // No answer proves nothing: the address agy last gave for this login stays.
      const email = answer.answered ? answer.email : known;
      cache = { ...login, at: Date.now(), ttlMs: answer.answered && login.itemAt !== null ? CACHE_MS : SHORT_MS, email, answered: answer.answered };
      if (email !== known) noteProviderIdentityChanged();
      // A completed lookup also clears the pending indicator on an open page.
      if (email !== known || !completed) notifyProviderLoginsChanged();
      return { email, answered: answer.answered };
    });
  inFlight = lookup;
  return lookup;
}

function cached(login: Login): Entry | null {
  return cache && sameLogin(cache, login) ? cache : null;
}

/** No process, wait, or keyring read. Expired answers require a new lookup. */
export function peekAntigravityStatusEmailCache(): string | null {
  const last = cached(currentLogin());
  return last && Date.now() - last.at < last.ttlMs ? last.email : null;
}

/** The login event on first fill refreshes callers even when nobody waits. */
export function warmAntigravityStatusEmail(): void {
  // Coalesce before attaching a waiter. Frequent status polls should not
  // create a timer apiece while one process is already answering.
  const login = currentLogin();
  const last = cached(login);
  if (isKeyMethod(login.method) || !peekAntigravityKeyringPresent()
    || (last && Date.now() - last.at < last.ttlMs)) return;
  if (inFlight) {
    if (!sameLogin(inFlight, login)) {
      void inFlight.call.then(() => {
        if (sameLogin(login, currentLogin())) warmAntigravityStatusEmail();
      });
    }
    return;
  }
  lookUp(login, last);
}

/** Synchronous identity shared by sign-in, connections and passive own-computer summaries. */
export function antigravityAccountLabel(
  authenticated: boolean,
  method: Login["method"],
  warm: boolean,
  homeDir = os.homedir(),
): { accountEmail: string | null; accountEmailPending: boolean } {
  if (!authenticated || isKeyMethod(method)) return { accountEmail: null, accountEmailPending: false };
  const file = readAntigravityTokenFileEmail(homeDir);
  const last = pathsEqual(homeDir, os.homedir()) ? cached(currentLogin()) : null;
  const completed = last && Date.now() - last.at < last.ttlMs;
  const accountEmail = (completed ? last.email : null) ?? file.email;
  const accountEmailPending = !accountEmail && !completed && peekAntigravityKeyringPresent() === true;
  if (warm && accountEmailPending) warmAntigravityStatusEmail();
  return { accountEmail, accountEmailPending };
}

/** Explicit checks can wait briefly. Quota must never reuse a pre-switch answer, even with the same cdat. */
export async function antigravityStatusEmail(options?: { fresh?: boolean }): Promise<string | null> {
  const deadline = Date.now() + WAIT_MS;
  if (isKeyMethod(readAntigravitySettings().method)) return null;
  // A direct Re-check can precede the first passive read. Establish cdat
  // before binding the lookup to a login, or its own probe invalidates it.
  if (peekAntigravityKeyringPresent() === null) {
    const status = await withTimeout(probeAntigravityKeyringStatus(), WAIT_MS);
    if (!status || status === "unreadable") return null;
  }
  const login = currentLogin();
  if (isKeyMethod(login.method)) return null;
  if (login.token && !peekAntigravityKeyringPresent()) return readAntigravityTokenFileEmail().email;
  if (inFlight && !sameLogin(inFlight, login)) {
    if (!await withTimeout(inFlight.call, Math.max(0, deadline - Date.now()))) return null;
    if (!sameLogin(login, currentLogin())) return null;
  }
  const last = cached(login);
  if (!options?.fresh && last && Date.now() - last.at < last.ttlMs) return last.email;
  const lookup = inFlight && sameLogin(inFlight, login) ? inFlight : lookUp(login, last);
  if (!options?.fresh && last && (last.email || !last.answered)) return last.email;
  const answer = await withTimeout(lookup.call, Math.max(0, deadline - Date.now()));
  return answer?.answered ? answer.email : null;
}
