import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CodexPlanToken } from "../../../shared/providerPlans";
import { codexCustomProviderRouteConfiguredSync } from "../ai/codexCustomProviderRoute";
import { codexCredentialsStore } from "../ai/codexKeyringAuth";
import { pathKey, pathsEqual } from "../shared/pathCompare";
import { writeTextAtomic } from "../shared/utils";
import { refreshProviderPlan, type SavedPlans } from "./providerPlanSwitch";

/**
 * Codex on a Cloud computer, signed in by the DAEX account. The account server
 * holds the ChatGPT sign-in and renews it; this writes the current access
 * token into the account's Codex home, in the form Codex has for a host that
 * supplies tokens, and replaces it before it ends. A running Codex reads the
 * file again when ChatGPT refuses its token. A login made on this computer is
 * never touched, and only a file this wrote is ever removed.
 */

/** In the refresh token's place: marks the file as ours, and keeps the real one off this computer. */
const MARKER = "daex-cloud-managed";
const AUTH_MODE = "chatgptAuthTokens";
/** A start waits for a new token only when the one in the file ends within this. */
const USABLE_MS = 5 * 60_000;
/** After a failed request for a token that is still good, the next try waits this long. */
const RETRY_MS = 60_000;

/** `id`: the account in the sign-in route. `home`: the `CODEX_HOME` it signs in. */
export type CodexPlanHome = { id: string; home: string; savedAt: number | null };

type Held = { accessToken: string; savedAt: number | null; renewAt: number; expiresAt: number };

const authFile = (home: string) => path.join(home, "auth.json");

/** What the home's login file is: none, ours, or a login made on this computer. */
function readAuth(home: string): { kind: "none" | "own" } | { kind: "ours"; held: Held } {
  let text: string;
  try {
    text = fs.readFileSync(authFile(home), "utf8");
  } catch (error) {
    // One that can't be read is treated as the person's.
    return { kind: (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : "own" };
  }
  if (!text.trim()) return { kind: "none" };
  try {
    const auth = JSON.parse(text) as { tokens?: { refresh_token?: unknown; access_token?: unknown }; daex?: Partial<Held> };
    if (auth.tokens?.refresh_token !== MARKER) return { kind: "own" };
    return { kind: "ours", held: {
      accessToken: typeof auth.tokens.access_token === "string" ? auth.tokens.access_token : "",
      savedAt: auth.daex?.savedAt ?? null, renewAt: Number(auth.daex?.renewAt) || 0, expiresAt: Number(auth.daex?.expiresAt) || 0,
    } };
  } catch {
    return { kind: "own" };
  }
}

/** Whether the DAEX account signed this Codex home in. */
export function codexHomeSignedInByDaex(home: string): boolean {
  return readAuth(home).kind === "ours";
}

export type CloudCodexPlans = ReturnType<typeof createCloudCodexPlans>;

let active: CloudCodexPlans | null = null;
/** Set once by the brain of a Cloud computer. */
export function setCloudCodexPlans(plans: CloudCodexPlans | null): void {
  active = plans;
}

/**
 * Before Codex starts or takes a turn in this home. Waits when the sign-in there is missing or about to
 * end, and for a new process (`starting`), so a CLI never opens on an account that was disconnected.
 */
export async function readyCodexPlan(home: string, { starting = false } = {}): Promise<void> {
  const plans = active;
  if (!plans) return;
  const usable = !starting && plans.usable(home);
  // On a new start, check fresh so a recently disconnected or newly saved account is observed immediately.
  const ready = refreshProviderPlan("codex", undefined, usable ? undefined : (starting ? 0 : 3_000)).then(() => plans.renewDue()).catch(() => undefined);
  if (!usable) await ready;
}

/** ChatGPT refused this home's login. True when DAEX put a new one in its place. */
export async function replaceRejectedCodexPlan(home: string): Promise<boolean> {
  return await active?.replaceRejected(home) ?? false;
}

export function createCloudCodexPlans({ fetchToken, now = Date.now, onError, onSignedOut }: {
  /** Null when this computer is signed out of DAEX. */
  fetchToken: (accountId: string, rejectedSha256?: string) => Promise<CodexPlanToken | null>;
  now?: () => number;
  onError?: (error: unknown) => void;
  /** ChatGPT or the person ended this sign-in, so its home is signed out now. */
  onSignedOut?: (accountId: string) => void;
}) {
  let wanted: readonly CodexPlanHome[] = [];
  const retryAt = new Map<string, number>();
  /** Accounts the server reported disconnected / ended / switched off for a given `savedAt`, so polls stop hammering `/token`. */
  const endedAt = new Map<string, number | null>();
  let queue: Promise<unknown> = Promise.resolve();
  /** One change at a time: two writers could leave an older token in the file. */
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  };

  /** True when the home changed. */
  async function install(account: CodexPlanHome, rejected = false): Promise<boolean> {
    // Codex set to the system keyring never reads this file.
    if (codexCredentialsStore(account.home) === "keyring") return false;
    // Codex set to another provider or endpoint here goes on as it is: a ChatGPT token must never go there.
    if (codexCustomProviderRouteConfiguredSync({ ...process.env, CODEX_HOME: account.home })) return uninstall(account.home);
    const auth = readAuth(account.home);
    if (auth.kind === "own") return false;
    const held = auth.kind === "ours" ? auth.held : null;
    const homeKey = pathKey(account.home);
    if (!rejected && endedAt.has(account.id) && endedAt.get(account.id) === account.savedAt) return false;
    if (held && !rejected && held.savedAt === account.savedAt && now() < held.renewAt) return false;
    if (held && !rejected && now() < (retryAt.get(homeKey) ?? 0) && held.expiresAt - now() > USABLE_MS) return false;
    let token: CodexPlanToken | null;
    try {
      token = await fetchToken(account.id, rejected && held ? createHash("sha256").update(held.accessToken).digest("hex") : undefined);
    } catch (error) {
      // 404, 409 and 410: disconnected, ended by ChatGPT, or switched off. Anything else can pass.
      if ([404, 409, 410].includes((error as { status?: number }).status ?? 0)) {
        const newlyEnded = !endedAt.has(account.id) || endedAt.get(account.id) !== account.savedAt;
        endedAt.set(account.id, account.savedAt);
        const removed = uninstall(account.home);
        if (removed || newlyEnded) onSignedOut?.(account.id);
        return removed;
      }
      retryAt.set(homeKey, now() + RETRY_MS);
      onError?.(error);
      return false;
    }
    if (!token) return false;
    endedAt.delete(account.id);
    retryAt.delete(homeKey);
    // Someone may have signed in here while the answer was on its way.
    if (readAuth(account.home).kind === "own") return false;
    writeTextAtomic(authFile(account.home), `${JSON.stringify({
      auth_mode: AUTH_MODE,
      OPENAI_API_KEY: null,
      tokens: { id_token: token.idToken, access_token: token.accessToken, refresh_token: MARKER, account_id: token.chatgptAccountId },
      last_refresh: new Date(token.issuedAt).toISOString(),
      daex: { savedAt: account.savedAt, renewAt: token.renewAt, expiresAt: token.expiresAt },
    }, null, 2)}\n`, { mode: 0o600 });
    return token.accessToken !== held?.accessToken;
  }

  function uninstall(home: string): boolean {
    if (readAuth(home).kind !== "ours") return false;
    fs.rmSync(authFile(home), { force: true });
    return true;
  }

  return {
    /** Signs these homes out, where DAEX signed them in. True when one changed. */
    signOut: (homes: readonly string[]): Promise<boolean> => inTurn(async () => {
      wanted = wanted.filter((account) => {
        const drop = homes.some((home) => pathsEqual(home, account.home));
        if (drop) endedAt.delete(account.id);
        return !drop;
      });
      return homes.map(uninstall).some(Boolean);
    }),
    /** Signs these accounts in and keeps them signed in. True when one changed. */
    signIn: (accounts: readonly CodexPlanHome[]): Promise<boolean> => inTurn(async () => {
      wanted = accounts;
      const keepIds = new Set(accounts.map((account) => account.id));
      for (const id of endedAt.keys()) if (!keepIds.has(id)) endedAt.delete(id);
      return (await Promise.all(accounts.map((account) => install(account)))).some(Boolean);
    }),
    /** ChatGPT refused the token in this home. True when a different one is in place now. */
    replaceRejected: (home: string): Promise<boolean> => inTurn(async () => {
      const account = wanted.find((entry) => pathsEqual(entry.home, home));
      if (!account || readAuth(home).kind !== "ours") return false;
      return await install(account, true) && readAuth(home).kind === "ours";
    }),
    /** Renews the tokens that are due. Reads only local files when none is. */
    renewDue: (): Promise<boolean> => inTurn(async () => (await Promise.all(wanted.map((account) => install(account)))).some(Boolean)),
    /** Whether a start can use the token that is there, without waiting for the account server. */
    usable: (home: string): boolean => {
      const auth = readAuth(home);
      return auth.kind === "own" || (auth.kind === "ours" && auth.held.expiresAt - now() > USABLE_MS);
    },
  };
}

/** What is saved, with the home each account signs in to. One ChatGPT ended stays: its last token can work for a while, and the server says when it can't. */
export function codexPlanHomes(saved: SavedPlans, mainHome: string, homeOf: (accountId: string) => string | null): CodexPlanHome[] {
  return [...(saved.main ? [{ ...saved.main, home: mainHome as string | null }] : []), ...saved.accounts.map((account) => ({ ...account, home: homeOf(account.id) }))]
    .flatMap(({ id, home, savedAt }) => (home ? [{ id, home, savedAt }] : []));
}
