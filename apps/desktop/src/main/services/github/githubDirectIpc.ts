import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ipcMain } from "electron";
import { IPC } from "../../../shared/ipc";
import type { GithubDirectClientState, GithubDirectRequest, GithubDirectRequestOptions, GithubDirectResult } from "../../../shared/types";
import type { AccountAppTokenClient } from "../../../shared/github/accountAppTokenClient";
import { accountAppDirectCredential, createGithubDirectClient, type GithubDirectCredential } from "../../../shared/github/directClient";
import { isTrustedAdeRendererSender } from "../ipc/trustedRendererSender";
import { acquireGithubRequestSlot } from "./githubRequestGate";
import { parseGhHostsFileToken, runGhAuthTokenCommand } from "./ghCliAuth";
import { readOwnEnvironmentGithubToken } from "./githubSessionEnv";
import { BRAND } from "../../../shared/brand";

const FALLBACK_TOKEN_TTL_MS = 30_000;

type DirectCredentialStoreReader = {
  getSync(key: string): string | null;
};

function resolveGhHostsPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.GH_CONFIG_DIR?.trim();
  if (explicit) return path.join(explicit, "hosts.yml");
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return path.join(xdg, "gh", "hosts.yml");
  if (process.platform === "win32") {
    const appData = env.APPDATA?.trim();
    if (appData) return path.join(appData, "GitHub CLI", "hosts.yml");
  }
  return path.join(os.homedir(), ".config", "gh", "hosts.yml");
}

/**
 * Desktop fallback token reader (`env -> gh -> stored PAT`) for direct GitHub
 * operations when no project machine is online and the account GitHub App is
 * missing or lacks write/bypass permission on a repository. Cached for 30 s so
 * it never spawns `gh auth token` repeatedly.
 */
function createDesktopDirectFallbackTokenReader(args: {
  getAccountUserId: () => string | null;
  credentialStore?: DirectCredentialStoreReader | null;
  logger: { warn(message: string, meta?: Record<string, unknown>): void };
}): {
  getFallbackToken: NonNullable<GithubDirectCredential["getFallbackToken"]>;
  clearCache: () => void;
} {
  let cached: { at: number; scope: string; token: string | null } | null = null;
  let inFlight: { scope: string; promise: Promise<string | null> } | null = null;

  const isGhFallbackDisabled = (): boolean => {
    const raw = (process.env.ADE_DISABLE_GH_AUTH_FALLBACK ?? "").trim().toLowerCase();
    return raw === "1" || raw === "true" || raw === "yes";
  };

  const resolve = async (): Promise<string | null> => {
    const envToken = readOwnEnvironmentGithubToken()?.trim();
    if (envToken) return envToken;
    if (!isGhFallbackDisabled()) {
      // Fast path: non-expiring token in gh hosts.yml (no subprocess).
      try {
        const hostsRaw = await fs.promises.readFile(resolveGhHostsPath(process.env), "utf8");
        const hostsToken = parseGhHostsFileToken(hostsRaw);
        if (hostsToken) return hostsToken;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code && code !== "ENOENT") {
          args.logger.warn("github.direct_fallback_hosts_read_failed", { code });
        }
      }
      try {
        const outcome = await runGhAuthTokenCommand();
        if (outcome.token) return outcome.token;
      } catch (error) {
        args.logger.warn("github.direct_fallback_gh_auth_failed", {
          reason: error instanceof Error ? error.name : "unknown",
        });
      }
    }
    try {
      const pat = args.credentialStore?.getSync("github.token.v1")?.trim();
      if (pat) return pat;
    } catch {
      args.logger.warn("github.direct_fallback_credential_store_failed", { reason: "read_failed" });
    }
    return null;
  };

  return {
    clearCache: () => {
      cached = null;
    },
    getFallbackToken: async () => {
      const scope = args.getAccountUserId() ?? "anonymous";
      if (cached && cached.scope === scope && Date.now() - cached.at < FALLBACK_TOKEN_TTL_MS) {
        return cached.token;
      }
      if (inFlight && inFlight.scope === scope) return inFlight.promise;
      const promise = resolve()
        .then((token) => {
          if ((args.getAccountUserId() ?? "anonymous") === scope) {
            cached = { at: Date.now(), scope, token };
          }
          return token;
        })
        .finally(() => {
          if (inFlight?.promise === promise) inFlight = null;
        });
      inFlight = { scope, promise };
      return promise;
    },
  };
}

/**
 * `window.ade.githubDirect`: direct GitHub reads & PR actions sent from this
 * window's main process straight to api.github.com.
 *
 * These calls take no machine pin, on purpose. They use the ADE account's
 * GitHub App sign-in first (matching web & iOS), and on desktop seamlessly
 * fall back to local `env -> gh -> stored PAT` if the App isn't connected or
 * lacks write/bypass permission on the repository. The token stays in this
 * process (the renderer never holds it), and the renderer can only ask for the
 * operations `buildGithubDirectRequest` allows, with checked arguments.
 *
 * Requests share the process's six-slot GitHub gate with the machine path.
 */
export function registerGithubDirectIpc(args: {
  tokenClient: AccountAppTokenClient;
  getAccountUserId: () => string | null;
  credentialStore?: DirectCredentialStoreReader | null;
  logger: { warn(message: string, meta?: Record<string, unknown>): void };
}): void {
  const baseCredential = accountAppDirectCredential(args.tokenClient, args.getAccountUserId);
  const fallback = createDesktopDirectFallbackTokenReader({
    getAccountUserId: args.getAccountUserId,
    credentialStore: args.credentialStore,
    logger: args.logger,
  });
  const credential: GithubDirectCredential = {
    ...baseCredential,
    getFallbackToken: fallback.getFallbackToken,
    onFallbackRejected: fallback.clearCache,
  };
  const client = createGithubDirectClient({
    credential,
    acquireSlot: acquireGithubRequestSlot,
  });

  ipcMain.handle(IPC.githubDirectRequest, async (event, request: unknown, options: unknown): Promise<GithubDirectResult<unknown>> => {
    if (!isTrustedAdeRendererSender(event)) throw new Error(`GitHub access is only available to the ${BRAND.NAME} window.`);
    const requestOptions: GithubDirectRequestOptions = {
      background: Boolean(options && typeof options === "object" && (options as { background?: unknown }).background === true),
      force: Boolean(options && typeof options === "object" && (options as { force?: unknown }).force === true),
    };
    const result = await client.request(request as GithubDirectRequest, requestOptions);
    if (!result.ok && result.error.kind === "github_unavailable") {
      const op = (request as { op?: unknown } | null)?.op;
      args.logger.warn("github.direct_read_unavailable", { op: typeof op === "string" ? op.slice(0, 40) : null });
    }
    return result;
  });

  ipcMain.handle(IPC.githubDirectGetState, async (event): Promise<GithubDirectClientState> => {
    if (!isTrustedAdeRendererSender(event)) throw new Error(`GitHub access is only available to the ${BRAND.NAME} window.`);
    return client.state();
  });
}
