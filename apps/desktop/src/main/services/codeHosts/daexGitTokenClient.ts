import { DAEX_SLUG_PATTERN, daexSlugFromRemote } from "../../../shared/codeHost";
import { parseTrustedAccountDirectoryBaseUrl } from "../../../shared/accountDirectory";
import { BRAND } from "../../../shared/brand";

/**
 * In-memory client and cache for short-lived (1-hour) `daex_git_v1_` Git proxy
 * tokens minted by `POST /account/projects/:id/git-token`.
 *
 * Security invariants:
 * - Tokens are kept strictly in process memory (`Map`), NEVER written to disk,
 *   OS keychain, account vault, or `.git/config`.
 * - Tokens are refreshed when fewer than 5 minutes remain.
 * - `clear()` wipes the entire cache on sign-out or account switch.
 */

export type DaexGitTokenScope = "read" | "write";

export type DaexGitTokenResult = {
  token: string;
  expiresAtMs: number;
  remoteUrl: string;
  scope: DaexGitTokenScope;
};

/** Why there is no token, in a closed set that is safe to log and to count. */
export type DaexGitTokenRefusalCode =
  | "signed_out"
  | "sign_in_changed"
  | "unknown_project"
  | "unknown_machine"
  | "unreachable"
  | "refused";

export type DaexGitTokenRefusal = {
  code: DaexGitTokenRefusalCode;
  /** One sentence for the person. */
  message: string;
};

export type DaexGitTokenAnswer =
  | { ok: true; token: DaexGitTokenResult }
  | { ok: false; refusal: DaexGitTokenRefusal };

const REFUSAL_MESSAGES: Record<DaexGitTokenRefusalCode, string> = {
  signed_out: `This computer isn't signed in to your ${BRAND.NAME} account. Sign in, then try again.`,
  sign_in_changed: `The ${BRAND.NAME} sign-in on this computer changed. Try again.`,
  unknown_project: `This project isn't on the ${BRAND.NAME} account that is signed in on this computer.`,
  unknown_machine: `This computer isn't on your ${BRAND.NAME} account yet. Try again in a moment.`,
  unreachable: `This computer couldn't reach ${BRAND.NAME}. Check its connection, then try again.`,
  refused: `${BRAND.NAME} didn't give this computer access to the project. Try again in a moment.`,
};

export function daexGitTokenRefusal(code: DaexGitTokenRefusalCode, message?: string | null): DaexGitTokenRefusal {
  return { code, message: message?.trim() || REFUSAL_MESSAGES[code] };
}

const refuse = (code: DaexGitTokenRefusalCode, message?: string | null): DaexGitTokenAnswer =>
  ({ ok: false, refusal: daexGitTokenRefusal(code, message) });

/** `ADE_ACCOUNT_TOKEN` can't give a sign-in, and a later try fails the same way. */
class EnvTokenUnusableError extends Error {}

/** Why the account gave no token: nobody can sign in where `ADE_ACCOUNT_TOKEN` is set, so that token is the advice. */
const accountRefusal = (error: unknown): DaexGitTokenRefusal => error instanceof EnvTokenUnusableError
  ? daexGitTokenRefusal("signed_out", `This computer signs in to ${BRAND.NAME} with ADE_ACCOUNT_TOKEN, and that token doesn't work any more. Replace it, then try again.`)
  : daexGitTokenRefusal("unreachable");

type CachedEntry = {
  result: DaexGitTokenResult;
  slug: string;
  projectId: string;
};

const REFRESH_MARGIN_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const DAEX_GIT_TOKEN_PATTERN = /^daex_git_v\d+_[A-Za-z0-9_-]{24,}$/;

export type DaexGitTokenClientDeps = {
  /** Null when signed out. Rejects when the account can't be reached. */
  getAccountAccessToken: (options?: { forceRefresh?: boolean }) => Promise<string | null>;
  getAccountDirectoryBaseUrl: () => string | null | undefined;
  getMachineKey: () => string | null | undefined;
  /** Resolve a DAEX repository slug (`^[a-z0-9]{24}$`) to its `ap_...` account project id. */
  resolveProjectIdBySlug: (slug: string) => Promise<string | null> | string | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  logger?: {
    info?(event: string, meta?: Record<string, unknown>): void;
    warn?(event: string, meta?: Record<string, unknown>): void;
  };
};

export function createDaexGitTokenClient(deps: DaexGitTokenClientDeps) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const now = deps.now ?? (() => Date.now());
  const cache = new Map<string, CachedEntry>();
  const inFlight = new Map<string, Promise<DaexGitTokenAnswer>>();
  // A request that was sent before a sign-out or an invalidation must not put
  // its token back: `signIn` drops the answer, `cacheAge` only keeps it uncached.
  let signIn = 0;
  let cacheAge = 0;

  const cacheKey = (projectId: string, scope: DaexGitTokenScope): string => `${projectId}:${scope}`;

  const isFresh = (entry: CachedEntry): boolean => entry.result.expiresAtMs - now() > REFRESH_MARGIN_MS;

  const readServerRefusal = async (response: Response): Promise<{ code: string; message: string }> => {
    const body = await response.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
    // `{ error: { code, message } }`, or `{ error: "<message>", code }` for a computer that was signed out.
    const detail: { code?: unknown; message?: unknown } | null = body?.error && typeof body.error === "object"
      ? body.error
      : body && { code: body.code, message: body.error };
    return {
      code: typeof detail?.code === "string" && /^[a-z_]{1,64}$/.test(detail.code) ? detail.code : "",
      message: typeof detail?.message === "string" ? detail.message.trim().slice(0, 240) : "",
    };
  };

  const requestToken = async (
    projectId: string,
    slug: string,
    scope: DaexGitTokenScope,
  ): Promise<DaexGitTokenAnswer> => {
    const sentIn = { signIn, cacheAge };
    let baseUrl: string | null = null;
    try {
      baseUrl = parseTrustedAccountDirectoryBaseUrl(deps.getAccountDirectoryBaseUrl());
    } catch {
      baseUrl = null;
    }
    if (!baseUrl) {
      deps.logger?.warn?.("daex_git_token.base_unavailable");
      return refuse("unreachable");
    }

    let bearer: string;
    try {
      bearer = (await deps.getAccountAccessToken())?.trim() ?? "";
    } catch (error) {
      const refusal = accountRefusal(error);
      deps.logger?.warn?.("daex_git_token.account_unavailable", { code: refusal.code });
      return { ok: false, refusal };
    }
    if (!bearer) return refuse("signed_out");
    if (sentIn.signIn !== signIn) return refuse("sign_in_changed");

    let machineKey = "";
    try {
      machineKey = deps.getMachineKey()?.trim() ?? "";
    } catch {
      deps.logger?.warn?.("daex_git_token.machine_key_unreadable");
    }
    if (!machineKey) return refuse("unknown_machine");
    const url = `${baseUrl.replace(/\/+$/, "")}/account/projects/${encodeURIComponent(projectId)}/git-token`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    timer.unref?.();

    try {
      const ask = (accountToken: string) => fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accountToken}`,
          "content-type": "application/json",
          "x-ade-machine-key": machineKey,
        },
        body: JSON.stringify({ scope, machineKey }),
        // A redirect would send the account's bearer token to another address.
        redirect: "error",
        signal: controller.signal,
      });
      let response = await ask(bearer);
      if (response.status === 401) {
        // Its time can be over for the server and not here, on a computer whose clock is behind: once more with a new one.
        const renewed = (await deps.getAccountAccessToken({ forceRefresh: true }).catch(() => null))?.trim();
        if (sentIn.signIn !== signIn) return refuse("sign_in_changed");
        if (renewed && renewed !== bearer) response = await ask(renewed);
      }

      if (!response.ok) {
        const refusal = await readServerRefusal(response);
        deps.logger?.warn?.("daex_git_token.mint_rejected", {
          status: response.status,
          code: refusal.code || null,
          scope,
        });
        if (sentIn.signIn !== signIn) return refuse("sign_in_changed");
        if (response.status === 401) return refuse("signed_out", refusal.message);
        return refusal.code === "unknown_machine" ? refuse("unknown_machine") : refuse("refused", refusal.message);
      }

      const payload = (await response.json()) as Record<string, unknown> | null;
      const token = typeof payload?.token === "string" ? payload.token.trim() : "";
      if (!token || !DAEX_GIT_TOKEN_PATTERN.test(token)) {
        deps.logger?.warn?.("daex_git_token.mint_unreadable", { scope });
        return refuse("refused");
      }

      const rawExpiresAt = typeof payload?.expiresAt === "number" && Number.isFinite(payload.expiresAt)
        ? payload.expiresAt
        : typeof payload?.useForSec === "number" && Number.isFinite(payload.useForSec)
          ? now() + payload.useForSec * 1_000
          : now() + 3_600_000;
      const remoteUrl = typeof payload?.remoteUrl === "string" ? payload.remoteUrl : "";
      const grantedScope: DaexGitTokenScope = payload?.scope === "read" ? "read" : scope;

      const result: DaexGitTokenResult = {
        token,
        expiresAtMs: rawExpiresAt,
        remoteUrl,
        scope: grantedScope,
      };
      if (sentIn.signIn !== signIn) return refuse("sign_in_changed");
      if (sentIn.cacheAge === cacheAge) cache.set(cacheKey(projectId, scope), { result, slug, projectId });
      return { ok: true, token: result };
    } catch {
      deps.logger?.warn?.("daex_git_token.mint_failed", {
        scope,
        timedOut: controller.signal.aborted,
      });
      return refuse("unreachable");
    } finally {
      clearTimeout(timer);
    }
  };

  const requestTokenForProject = async (
    projectId: string,
    scope: DaexGitTokenScope,
    options: { slug?: string; forceRefresh?: boolean } = {},
  ): Promise<DaexGitTokenAnswer> => {
    const cleanProjectId = projectId.trim();
    if (!cleanProjectId) return refuse("unknown_project");
    const key = cacheKey(cleanProjectId, scope);

    if (!options.forceRefresh) {
      const existing = cache.get(key);
      if (existing && isFresh(existing)) return { ok: true, token: existing.result };
      // A fresh write token also satisfies a read request without an extra mint.
      if (scope === "read") {
        const writeEntry = cache.get(cacheKey(cleanProjectId, "write"));
        if (writeEntry && isFresh(writeEntry)) return { ok: true, token: writeEntry.result };
      }
    } else {
      cache.delete(key);
    }

    const pending = inFlight.get(key);
    if (pending) return await pending;

    const promise = requestToken(cleanProjectId, options.slug ?? "", scope).finally(() => {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    });
    inFlight.set(key, promise);
    return await promise;
  };

  // A just-created hosted project may not have reached the local sync cache.
  const resolveProjectId = async (slug: string): Promise<{ id: string } | { refusal: DaexGitTokenRefusal }> => {
    if (!DAEX_SLUG_PATTERN.test(slug)) return { refusal: daexGitTokenRefusal("unknown_project") };
    const cached = (await deps.resolveProjectIdBySlug(slug))?.trim();
    if (cached) return { id: cached };
    const base = parseTrustedAccountDirectoryBaseUrl(deps.getAccountDirectoryBaseUrl());
    if (!base) return { refusal: daexGitTokenRefusal("unreachable") };
    const bearer = await deps.getAccountAccessToken();
    if (!bearer) return { refusal: daexGitTokenRefusal("signed_out") };
    const response = await fetchImpl(new URL("/account/projects?hosted=1", base), {
      headers: { authorization: `Bearer ${bearer}` }, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      const { code, message } = await readServerRefusal(response);
      deps.logger?.warn?.("daex_git_token.project_lookup_rejected", { status: response.status, code: code || null });
      return { refusal: daexGitTokenRefusal(response.status === 401 ? "signed_out" : "refused", message) };
    }
    const page = await response.json() as { projects?: Array<{ id: string; host: string; stableId: string; aliases?: string[]; removedAt: number | null; mergedInto: string | null }> };
    const id = page.projects?.find((p) => p.mergedInto == null
      && ((p.host === "daex" && p.stableId === slug) || p.aliases?.some((key) => daexSlugFromRemote(key) === slug)))?.id;
    return id ? { id } : { refusal: daexGitTokenRefusal("unknown_project") };
  };

  const resolveProjectIdBySlug = async (slug: string): Promise<string | null> => {
    const found = await resolveProjectId(slug).catch(() => null);
    return found && "id" in found ? found.id : null;
  };

  /** The token, or why there is none. Never rejects. */
  const requestTokenForSlug = async (
    slug: string,
    scope: DaexGitTokenScope,
    options: { forceRefresh?: boolean } = {},
  ): Promise<DaexGitTokenAnswer> => {
    const cleanSlug = slug.trim().toLowerCase();
    if (!DAEX_SLUG_PATTERN.test(cleanSlug)) return refuse("unknown_project");

    if (!options.forceRefresh) {
      for (const entry of cache.values()) {
        if (entry.slug !== cleanSlug || !isFresh(entry)) continue;
        if (entry.result.scope === scope || (scope === "read" && entry.result.scope === "write")) {
          return { ok: true, token: entry.result };
        }
      }
    }

    const started = signIn;
    let project: Awaited<ReturnType<typeof resolveProjectId>>;
    try {
      project = await resolveProjectId(cleanSlug);
    } catch (error) {
      project = { refusal: accountRefusal(error) };
      deps.logger?.warn?.("daex_git_token.project_lookup_failed", { scope, code: project.refusal.code });
    }
    if ("refusal" in project) return { ok: false, refusal: project.refusal };
    if (signIn !== started) return refuse("sign_in_changed");
    return await requestTokenForProject(project.id, scope, { slug: cleanSlug, forceRefresh: options.forceRefresh });
  };

  const getTokenForSlug = async (
    slug: string,
    scope: DaexGitTokenScope,
    options: { forceRefresh?: boolean } = {},
  ): Promise<DaexGitTokenResult | null> => {
    const answer = await requestTokenForSlug(slug, scope, options);
    return answer.ok ? answer.token : null;
  };

  const startNewCacheAge = (): void => {
    cacheAge += 1;
    // The next caller sends its own request instead of joining an older one.
    inFlight.clear();
  };

  const invalidate = (projectId: string, scope?: DaexGitTokenScope): void => {
    startNewCacheAge();
    if (scope) {
      cache.delete(cacheKey(projectId, scope));
      return;
    }
    cache.delete(cacheKey(projectId, "read"));
    cache.delete(cacheKey(projectId, "write"));
  };

  const invalidateSlug = (slug: string, scope?: DaexGitTokenScope): void => {
    startNewCacheAge();
    const cleanSlug = slug.trim().toLowerCase();
    for (const [key, entry] of cache.entries()) {
      if (entry.slug !== cleanSlug) continue;
      if (!scope || entry.result.scope === scope) cache.delete(key);
    }
  };

  /** Git refused this exact token. A newer one for the same project stays. */
  const forgetToken = (slug: string, token: string): void => {
    for (const [key, entry] of cache.entries()) {
      if (entry.slug === slug && entry.result.token === token) cache.delete(key);
    }
  };

  const clear = (): void => {
    signIn += 1;
    startNewCacheAge();
    cache.clear();
  };

  return {
    requestTokenForSlug,
    getTokenForSlug,
    resolveProjectIdBySlug,
    invalidate,
    invalidateSlug,
    forgetToken,
    clear,
  };
}

export type DaexGitTokenClient = ReturnType<typeof createDaexGitTokenClient>;

type MachineAuth = {
  onSignedIn?(listener: () => void): () => void;
  onSignedOut?(listener: () => void): () => void;
  getStatus?(): { signedIn: boolean; source?: string | null };
};

let machineAuth: MachineAuth | null = null;
let detachAuth: (() => void) | null = null;
let defaultClient: DaexGitTokenClient | null = null;

/** Register this process's in-memory DAEX Git token client (cleared on sign-out). */
export function setDefaultDaexGitTokenClient(client: DaexGitTokenClient | null): void {
  if (defaultClient && defaultClient !== client) {
    detachAuth?.();
    detachAuth = null;
    machineAuth = null;
    defaultClient.clear();
  }
  defaultClient = client;
}

/** Current process-wide DAEX Git token client, or null when signed out / unconfigured. */
export function getDefaultDaexGitTokenClient(): DaexGitTokenClient | null {
  return defaultClient;
}


// The credential broker survives closing any individual project runtime.
export function machineGitTokenClient(auth: MachineAuth, deps: DaexGitTokenClientDeps & {
  /** Whether a failed token read can work on a later try (`isTransientAccountTokenError`). */
  isTemporaryAccountError: (error: unknown) => boolean;
}): DaexGitTokenClient {
  if (machineAuth === auth && defaultClient) return defaultClient;
  const client = createDaexGitTokenClient({
    ...deps,
    getAccountAccessToken: async (options) => {
      try {
        return await deps.getAccountAccessToken(options);
      } catch (error) {
        // This very request can find out that the sign-in ended: that is signed out, not a lost network.
        const status = auth.getStatus?.();
        // `ADE_ACCOUNT_TOKEN` reads as signed out until its first refresh, so there the error tells the two apart.
        if (status?.source === "env-token") {
          if (!deps.isTemporaryAccountError(error)) throw new EnvTokenUnusableError();
        } else if (status && !status.signedIn) return null;
        throw error;
      }
    },
  });
  setDefaultDaexGitTokenClient(client);
  machineAuth = auth;
  const stopSignIn = auth.onSignedIn?.(client.clear);
  const stopSignOut = auth.onSignedOut?.(client.clear);
  detachAuth = () => {
    stopSignIn?.();
    stopSignOut?.();
  };
  return client;
}
