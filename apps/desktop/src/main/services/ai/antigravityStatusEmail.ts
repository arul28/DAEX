/**
 * Which Google account agy's sign-in is, asked of agy itself:
 * `agy login --status` prints "Signed in as person@gmail.com (Google OAuth)."
 * and exits 0 (verified 1.5.32). agy reads its own login, from the OS keyring
 * or its file, as it does for every chat and `/usage` read, so DAEX learns the
 * address without reading a secret itself and without a macOS prompt.
 *
 * Only DAEX's pinned agy (never a download), one call at a time, about 0.2 s.
 * The answer is kept for the keyring item it describes (macOS: its creation
 * time) and the auth cache's generation (a sign-in or sign-out here), and for
 * ten minutes at most (a minute where the item has no creation time, and for
 * a lookup agy did not answer). Past that, the same login's address shows at
 * once while agy is asked again, so it never blinks out. A status read waits
 * for a first answer at most 3 s; an answer after that notifies this
 * computer's open pages. A page on another computer reads this one once, so it
 * shows a late address on its next read (its Refresh), not by itself: no page
 * keeps a change listener open on every computer for this.
 */
import os from "node:os";
import { providerSelfUpdateEnv } from "../../../shared/pinnedToolSpawnEnv";
import { captureProblem } from "../../../shared/sentry/capture";
import { notifyProviderLoginsChanged } from "../providerLogins/providerLoginHooks";
import { runReapedCommand } from "../shared/runReapedCommand";
import { withTimeout } from "../shared/withTimeout";
import { resolveAcpExecutable } from "./acpExecutables";
import {
  antigravityAuthGeneration,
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
const SIGNED_IN_AS = /^Signed in as (\S+?@\S+?)(?: \(|\.?\s*$)/m;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The address in `agy login --status`'s answer, or null when it names none. */
function parseAntigravityStatusEmail(stdout: string): string | null {
  const email = SIGNED_IN_AS.exec(stdout)?.[1]?.trim() ?? "";
  return EMAIL.test(email) ? email : null;
}

/** Which login an answer is about: the auth cache's generation and the keyring item's creation time. */
type Login = { generation: number; itemAt: number | null };
/** `answered`: whether agy answered at all. */
type Entry = Login & { at: number; ttlMs: number; email: string | null; answered: boolean };
/** `announce`: a caller stopped waiting with no address, so an address that comes later is news. */
type LookupAnswer = { email: string | null; answered: boolean };
type Lookup = Login & { call: Promise<LookupAnswer>; announce: boolean };
let cache: Entry | null = null;
let inFlight: Lookup | null = null;

function currentLogin(): Login {
  return { generation: antigravityAuthGeneration(), itemAt: peekAntigravityKeyringCreatedAtMs() };
}

function sameLogin(left: Login, right: Login): boolean {
  return left.generation === right.generation && left.itemAt === right.itemAt;
}

/** agy's answer: the address, or null, and whether agy answered at all ("not signed in" is an answer). */
async function askAgy(): Promise<{ email: string | null; answered: boolean }> {
  const method = readAntigravitySettings(process.env).method;
  // A Gemini API key or Agent Platform login has no Google account.
  if (method === "gemini-api-key" || method === "agent-platform") return { email: null, answered: true };
  const resolved = resolveAcpExecutable("antigravity");
  if (resolved.source === "fallback-command" || !resolved.path) return { email: null, answered: false };
  // A Linux keyring that locked since the status read checked it would ask the person: agy isn't started.
  if (!(await antigravityKeyringReadsQuietly({ fresh: true }))) return { email: null, answered: false };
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
function lookUp(login: Login, known: string | null): Lookup {
  const lookup: Lookup = { ...login, call: Promise.resolve({ email: null, answered: false }), announce: false };
  lookup.call = askAgy()
    .catch((error: unknown) => {
      captureProblem("Antigravity account lookup (agy login --status) failed", {
        tags: { provider: "antigravity" },
        fingerprint: ["antigravity", "status-email"],
        level: "warning",
        extra: { error: error instanceof Error ? error.message : String(error) },
      });
      return { email: null, answered: false };
    })
    .then((answer) => {
      if (inFlight === lookup) inFlight = null;
      if (!sameLogin(currentLogin(), login)) return { email: null, answered: false };
      // No answer proves nothing: the address agy last gave for this login stays.
      const email = answer.answered ? answer.email : known;
      cache = { ...login, at: Date.now(), ttlMs: answer.answered && login.itemAt !== null ? CACHE_MS : SHORT_MS, email, answered: answer.answered };
      // Callers had another address meanwhile, or stopped waiting for one: an open page reads again.
      if (email !== known && (known !== null || lookup.announce)) notifyProviderLoginsChanged();
      return { email, answered: answer.answered };
    });
  inFlight = lookup;
  return lookup;
}

/**
 * agy's name for the Antigravity login here. From the cache while it holds;
 * past its time, the same login's last address at once while agy is asked
 * again. With no address yet, waits for agy at most `WAIT_MS`, and not at all
 * when agy didn't answer last time; an address that comes later makes open
 * pages read again. Null: a key method, no pinned agy, or no address.
 *
 * Pass `{ fresh: true }` for quota attribution: outside macOS (where the OS
 * keyring has no creation timestamp to detect an external CLI account switch),
 * awaits a fresh `agy login --status` answer and returns null rather than a
 * cached previous address if agy does not answer in time.
 */
export async function antigravityStatusEmail(options?: { fresh?: boolean }): Promise<string | null> {
  const fresh = options?.fresh === true;
  const login = currentLogin();
  const last = cache && sameLogin(cache, login) ? cache : null;
  if (last && Date.now() - last.at < last.ttlMs && (!fresh || login.itemAt !== null)) return last.email;
  if (fresh && login.itemAt === null) {
    // Outside macOS (`itemAt === null`), an external CLI switch does not bump
    // `generation`. Do not reuse an older in-flight lookup that may have started
    // under the previous account: wait for it to settle so its cache write cannot
    // race, then start a new lookup within the same `WAIT_MS` budget.
    const deadline = Date.now() + WAIT_MS;
    const prior = inFlight;
    if (prior) {
      const settled = await withTimeout(prior.call, Math.max(0, deadline - Date.now()));
      if (!settled) return null;
    }
    const nextLogin = currentLogin();
    const nextLast = cache && sameLogin(cache, nextLogin) ? cache : null;
    const freshLookup = inFlight && sameLogin(inFlight, nextLogin)
      ? inFlight
      : lookUp(nextLogin, nextLast?.email ?? null);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      freshLookup.announce = true;
      return null;
    }
    const answer = await withTimeout(freshLookup.call, remaining);
    if (!answer) {
      freshLookup.announce = true;
      return null;
    }
    return answer.answered ? answer.email : null;
  }
  // A lookup started before a sign-in or sign-out here is about the old login.
  const lookup = inFlight && sameLogin(inFlight, login) ? inFlight : lookUp(login, last?.email ?? null);
  if (fresh) {
    const answer = await withTimeout(lookup.call, WAIT_MS);
    if (!answer) {
      lookup.announce = true;
      return null;
    }
    return answer.answered ? answer.email : (login.itemAt !== null ? answer.email : null);
  }
  if (last?.email != null) return last.email;
  const answer = last && !last.answered ? null : await withTimeout(lookup.call, WAIT_MS);
  if (!answer || answer.email === null) lookup.announce = true;
  return answer?.email ?? null;
}
