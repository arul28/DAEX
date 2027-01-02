/**
 * A prompt typed on daex.dev, from the moment DAEX Web opens with it until
 * Home's prompt box takes it (`shared/sitePrompt.ts` is the link's contract).
 *
 * - `takeSitePromptFromAddress` runs before anything else reads the address,
 *   and decides once whether the prompt may act by itself: only when the
 *   browser says daex.dev opened this page. Any other site can link here with
 *   words of its own, so those only wait in Home's box for the person.
 * - It waits in localStorage, so a sign-in that leaves and comes back (also in
 *   another tab) finds it. The first account that signs in owns it; another
 *   account never gets it, and a sign-out drops it.
 * - `claimSitePrompt` hands it over once, whatever tabs and reloads do.
 *
 * Small on purpose: the signed-out page loads it.
 */
import {
  hasSitePromptHash,
  isDaexSiteReferrer,
  parseSitePrompt,
  readSitePromptHash,
  SITE_PROMPT_KEEP_MS,
  sitePromptHash,
  type SitePrompt,
} from "../../shared/sitePrompt";

const WAITING_KEY = "ade-web:site-prompt";
const CLAIMED_KEY = "ade-web:site-prompt-claimed";
const CLAIM_LOCK = "ade-web:site-prompt";
const CLAIMED_IDS_MAX = 30;
/** Older than this, a prompt waits in the box for a press: it no longer sends, and its sign-in no longer starts, by itself. */
const SEND_BY_ITSELF_MS = 24 * 60 * 60_000;
const SIGN_IN_BY_ITSELF_MS = 10 * 60_000;
/** The claiming tab holds the lock this long, so its write has reached every other tab before one reads. */
const CLAIM_SETTLE_MS = 150;

export type WaitingSitePrompt = SitePrompt & {
  /** daex.dev itself opened DAEX Web with it. */
  trusted: boolean;
  arrivedAt: number;
  /** Its sign-in started by itself once. Never a second time. */
  signInStarted: boolean;
  /** The account it belongs to; null until one signs in. */
  owner: string | null;
};

// Used when the browser refuses storage: the prompt then lives as long as this page.
let memory: WaitingSitePrompt[] = [];
let memoryClaimed: string[] = [];

function stores(): Storage[] {
  const found: Storage[] = [];
  for (const name of ["localStorage", "sessionStorage"] as const) {
    try {
      found.push(window[name]);
    } catch {
      // Blocked: the next one, or memory.
    }
  }
  return found;
}

function readRows(key: string): unknown[] {
  return stores().flatMap((store) => {
    try {
      const rows: unknown = JSON.parse(store.getItem(key) ?? "[]");
      return Array.isArray(rows) ? rows : [];
    } catch {
      return [];
    }
  });
}

/** Writes to the first storage that takes it and clears the other. False when none does. */
function writeRows(key: string, rows: readonly unknown[]): boolean {
  let written = false;
  for (const store of stores()) {
    try {
      if (written || rows.length === 0) store.removeItem(key);
      else {
        store.setItem(key, JSON.stringify(rows));
        written = true;
      }
    } catch {
      // Full or blocked.
    }
  }
  return written || rows.length === 0;
}

function parseWaiting(value: unknown, now: number): WaitingSitePrompt | null {
  const prompt = parseSitePrompt(value);
  const row = value as Partial<WaitingSitePrompt>;
  if (!prompt || typeof row.arrivedAt !== "number") return null;
  const age = now - row.arrivedAt;
  if (!(age >= -60_000 && age <= SITE_PROMPT_KEEP_MS)) return null;
  return {
    ...prompt,
    trusted: row.trusted === true,
    arrivedAt: row.arrivedAt,
    signInStarted: row.signInStarted === true,
    owner: typeof row.owner === "string" && row.owner ? row.owner : null,
  };
}

function readWaiting(now = Date.now()): WaitingSitePrompt[] {
  const claimed = new Set(claimedIds());
  const seen = new Set<string>();
  return [...readRows(WAITING_KEY), ...memory]
    .map((row) => parseWaiting(row, now))
    .filter((row): row is WaitingSitePrompt => {
      if (!row || claimed.has(row.id) || seen.has(row.id)) return false;
      seen.add(row.id);
      return true;
    });
}

function writeWaiting(rows: readonly WaitingSitePrompt[]): void {
  memory = writeRows(WAITING_KEY, rows) ? [] : [...rows];
}

function claimedIds(): string[] {
  return [...readRows(CLAIMED_KEY), ...memoryClaimed].filter((id): id is string => typeof id === "string");
}

function noteClaimed(id: string): void {
  const ids = [...new Set([...claimedIds(), id])].slice(-CLAIMED_IDS_MAX);
  memoryClaimed = writeRows(CLAIMED_KEY, ids) ? [] : ids;
}

const arrivalListeners = new Set<() => void>();
let arrivedOnThisLoad: { trusted: boolean } | null = null;

/** Hears a prompt that arrives while the app is already open (a link pasted into its own address bar). */
export function onSitePromptArrival(listener: () => void): () => void {
  arrivalListeners.add(listener);
  return () => {
    arrivalListeners.delete(listener);
  };
}

/** The prompt this page load brought, once. */
export function takeSitePromptArrival(): { trusted: boolean } | null {
  const arrived = arrivedOnThisLoad;
  arrivedOnThisLoad = null;
  return arrived;
}

/**
 * Takes the prompt off the address bar and keeps it. `landing` is false for a
 * change of hash in an open page: its referrer says who opened the page, not
 * who made this link, so that prompt never acts by itself.
 */
export function takeSitePromptFromAddress(landing: boolean, now = Date.now()): void {
  const { hash, pathname, search } = window.location;
  if (!hasSitePromptHash(hash)) return;
  const prompt = readSitePromptHash(hash);
  try {
    window.history.replaceState(window.history.state, "", `${pathname}${search}`);
  } catch {
    // The browser limits these calls; the hash then goes with the next one.
  }
  // The same link again (reopened, or Back): its prompt was already used, or already waits as it is.
  if (!prompt || claimedIds().includes(prompt.id)) return;
  const trusted = landing && isDaexSiteReferrer(document.referrer, import.meta.env.DEV);
  arrivedOnThisLoad = { trusted };
  const waiting = readWaiting(now);
  if (!waiting.some((row) => row.id === prompt.id)) {
    // The newest of each kind waits. Another site's words never replace the person's own.
    writeWaiting([
      ...waiting.filter((row) => row.trusted !== trusted),
      { ...prompt, trusted, arrivedAt: now, signInStarted: false, owner: null },
    ]);
  }
  for (const listener of arrivalListeners) listener();
}

/** The prompt that waits for this account, or for whoever signs in first (`owner` null). The person's own goes before a linked one. */
export function waitingSitePrompt(owner: string | null, now = Date.now()): WaitingSitePrompt | null {
  const mine = readWaiting(now).filter((row) => row.owner === owner);
  return mine.find((row) => row.trusted) ?? mine[0] ?? null;
}

export function sitePromptSendsByItself(prompt: WaitingSitePrompt, now = Date.now()): boolean {
  return prompt.trusted && now - prompt.arrivedAt <= SEND_BY_ITSELF_MS;
}

/** The sign-in picked on daex.dev, while it may still start by itself. */
export function sitePromptSignInDue(prompt: WaitingSitePrompt | null, now = Date.now()): SitePrompt["signIn"] {
  return prompt?.trusted && !prompt.signInStarted && now - prompt.arrivedAt <= SIGN_IN_BY_ITSELF_MS ? prompt.signIn : null;
}

/** Spends the one automatic sign-in, before the page leaves for it. False when it was already spent. */
export function spendSitePromptSignIn(id: string): boolean {
  const waiting = readWaiting();
  if (!waiting.some((row) => row.id === id && !row.signInStarted)) return false;
  writeWaiting(waiting.map((row) => (row.id === id ? { ...row, signInStarted: true } : row)));
  return true;
}

/** Gives what waits for nobody yet to the account signed in now, and drops another account's. */
export function bindSitePrompts(userId: string): void {
  const waiting = readWaiting();
  if (waiting.every((row) => row.owner === userId)) return;
  writeWaiting(waiting.filter((row) => row.owner === null || row.owner === userId).map((row) => ({ ...row, owner: userId })));
}

/** A sign-out: what waited for an account goes with it. */
export function dropOwnedSitePrompts(): void {
  const waiting = readWaiting();
  if (waiting.some((row) => row.owner !== null)) writeWaiting(waiting.filter((row) => row.owner === null));
}

/**
 * Hands the prompt to one caller, once for every tab and reload: it is off the
 * waiting list and its id is kept as used before `take` runs. `still` is asked
 * last, inside the lock: false leaves the prompt waiting.
 */
export async function claimSitePrompt(
  userId: string,
  id: string,
  still: () => boolean,
  take: (prompt: WaitingSitePrompt) => void,
): Promise<void> {
  const claim = (): boolean => {
    const waiting = readWaiting();
    const prompt = waiting.find((row) => row.id === id && row.owner === userId);
    if (!prompt || !still()) return false;
    noteClaimed(id);
    writeWaiting(waiting.filter((row) => row.id !== id));
    take(prompt);
    return true;
  };
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) {
    claim();
    return;
  }
  await locks.request(CLAIM_LOCK, async () => {
    if (claim()) await new Promise((resolve) => setTimeout(resolve, CLAIM_SETTLE_MS));
  });
}

/** The `#…` that takes the waiting prompt along to the person's other browser. There it only fills the box. */
export function waitingSitePromptHash(): string {
  const waiting = waitingSitePrompt(null);
  return waiting ? `#${sitePromptHash({ id: waiting.id, prompt: waiting.prompt, model: waiting.model, computer: waiting.computer, signIn: null })}` : "";
}
