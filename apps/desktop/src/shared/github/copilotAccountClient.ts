/**
 * Isomorphic client for DAEX's multi-account GitHub Copilot OAuth endpoints
 * (`apps/account-directory/src/copilotGithub/`).
 *
 * Keeps short-lived `ghu_` access tokens in memory only (never written to disk,
 * never logged, never carrying refresh tokens). Automatically respects
 * `useForSec - 30s` and Copilot SDK's 1-hour floor (`> 3600s` remaining).
 */

import {
  COPILOT_GITHUB_CLIENT_SAFETY_SEC,
  COPILOT_GITHUB_PATHS,
  copilotGithubAccountPath,
  copilotGithubAccountWherePath,
  copilotGithubSignInPath,
  type CopilotGithubAccountsResponse,
  type CopilotGithubSignInReadResponse,
  type CopilotGithubSignInStartRequest,
  type CopilotGithubSignInStartResponse,
  type CopilotGithubTokenResponse,
} from "../../../../account-directory/src/copilotGithub/contract";
import { sha256Hex } from "./accountAppTokenClient";
import type { CopilotWhereTarget } from "../types/copilotAccounts";
import type { WhereScope } from "../whereScope";

export type CopilotAccountClientDeps = {
  getBaseUrl: () => string | null | undefined;
  getAccountUserId: () => string | null;
  getBearerToken: (options?: { forceRefresh?: boolean }) => Promise<string | null>;
  getMachineKey?: () => string | null | undefined;
  isCloud?: () => boolean;
  fetchImpl?: typeof fetch;
};

type CachedToken = {
  token: CopilotGithubTokenResponse;
  receivedAt: number;
  stopAt: number;
  expiresAtMs: number;
};

/** Copilot SDK `github.tokenProvider` requires > 3600 s remaining after validation. */
const COPILOT_SDK_MIN_REMAINING_MS = 3_720_000; // 62 minutes safety buffer

export class CopilotAccountClientError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "CopilotAccountClientError";
    this.code = code;
    this.status = status;
  }
}

export function createCopilotAccountClient(deps: CopilotAccountClientDeps) {
  const fetchFn = deps.fetchImpl ?? fetch;
  const tokenCache = new Map<number, CachedToken>();

  let owner: string | null = null;
  let cacheRevision = 0;

  function requireAccount(expected?: { userId: string; revision: number }, checkRevision = true) {
    const userId = deps.getAccountUserId()?.trim() || null;
    if (owner && userId !== owner) clearCache();
    owner = userId;
    if (!userId || (expected && userId !== expected.userId)) {
      throw new CopilotAccountClientError("unauthorized", "Sign in to DAEX first.", 401);
    }
    if (checkRevision && expected && expected.revision !== cacheRevision) {
      throw new CopilotAccountClientError("cache_invalidated", "Copilot accounts changed. Try again.", 409);
    }
    return { userId, revision: cacheRevision };
  }

  function clearCache(githubUserId?: number): void {
    cacheRevision++;
    if (githubUserId == null) tokenCache.clear();
    else tokenCache.delete(githubUserId);
  }

  async function requestJson<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const base = deps.getBaseUrl()?.trim().replace(/\/+$/, "");
    if (!base) throw new CopilotAccountClientError("unavailable", "DAEX account service is not configured.", 503);
    const account = requireAccount();
    // A second switch invalidates pending reads, but both edits must reach
    // the server as long as they still belong to this sign-in.
    const read = method === "GET" || path === COPILOT_GITHUB_PATHS.token;
    for (let retry = false; ; retry = true) {
      const bearer = await deps.getBearerToken(retry ? { forceRefresh: true } : undefined);
      requireAccount(account, read);
      if (!bearer) throw new CopilotAccountClientError("unauthorized", "Sign in to DAEX first.", 401);
      const headers: Record<string, string> = {
        authorization: `Bearer ${bearer}`,
        accept: "application/json",
      };
      const machineKey = deps.getMachineKey?.()?.trim();
      if (machineKey) headers["x-ade-machine-key"] = machineKey;
      if (body !== undefined) headers["content-type"] = "application/json";
      const response = await fetchFn(`${base}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
      const parsed = await response.json().catch(() => null) as Record<string, unknown> | null;
      requireAccount(account, read);
      if (response.ok) return parsed as T;
      const err = parsed && typeof parsed.error === "object" && parsed.error !== null
        ? parsed.error as { code?: unknown; message?: unknown }
        : null;
      const topCode = typeof parsed?.code === "string" ? parsed.code : null;
      const code = typeof err?.code === "string" ? err.code : topCode ?? `http_${response.status}`;
      if (!retry && response.status === 401 && (code === "unauthorized" || code === "account_token_stale")) continue;
      const message = typeof err?.message === "string"
        ? err.message
        : typeof parsed?.error === "string" ? parsed.error : `Request failed (${response.status}).`;
      throw new CopilotAccountClientError(code, message, response.status);
    }
  }

  async function listAccounts(options?: { machineKey?: string | null; isCloud?: boolean }): Promise<CopilotGithubAccountsResponse> {
    const machineKey = options?.machineKey !== undefined ? options.machineKey : deps.getMachineKey?.();
    const isCloud = options?.isCloud !== undefined ? options.isCloud : deps.isCloud?.() === true;
    const params = new URLSearchParams();
    if (machineKey) params.set("machineKey", machineKey);
    if (isCloud) params.set("isCloud", "1");
    const query = params.toString();
    return requestJson<CopilotGithubAccountsResponse>(
      "GET",
      query ? `${COPILOT_GITHUB_PATHS.accounts}?${query}` : COPILOT_GITHUB_PATHS.accounts,
    );
  }

  async function reuseGithub(): Promise<CopilotGithubAccountsResponse> {
    clearCache();
    return requestJson<CopilotGithubAccountsResponse>("POST", COPILOT_GITHUB_PATHS.reuseGithub, {});
  }

  async function startSignIn(args: CopilotGithubSignInStartRequest): Promise<CopilotGithubSignInStartResponse> {
    return requestJson<CopilotGithubSignInStartResponse>("POST", COPILOT_GITHUB_PATHS.signIn, args as Record<string, unknown>);
  }

  async function readSignIn(signInId: string): Promise<CopilotGithubSignInReadResponse> {
    return requestJson<CopilotGithubSignInReadResponse>("GET", copilotGithubSignInPath(signInId));
  }

  async function setWhere(githubUserId: number, change: WhereScope | CopilotWhereTarget): Promise<CopilotGithubAccountsResponse> {
    clearCache(githubUserId);
    return requestJson<CopilotGithubAccountsResponse>("PUT", copilotGithubAccountWherePath(githubUserId),
      "targetKey" in change ? change : { where: change });
  }

  async function setCloudDefault(githubUserId: number | null): Promise<CopilotGithubAccountsResponse> {
    return requestJson<CopilotGithubAccountsResponse>("PUT", COPILOT_GITHUB_PATHS.defaultCloud, { githubUserId });
  }

  async function removeAccount(githubUserId: number): Promise<CopilotGithubAccountsResponse & { revokedAtGitHub?: boolean }> {
    clearCache(githubUserId);
    return requestJson<CopilotGithubAccountsResponse & { revokedAtGitHub?: boolean }>(
      "DELETE",
      copilotGithubAccountPath(githubUserId),
    );
  }

  async function getToken(options?: {
    githubUserId?: number;
    forExistingChat?: boolean;
    forceRefresh?: boolean;
    rejectedSha256?: string;
  }): Promise<CopilotGithubTokenResponse & { expiresInSec: number }> {
    const account = requireAccount();
    const now = Date.now();
    const cached = options?.githubUserId != null ? tokenCache.get(options.githubUserId) : undefined;
    // A cached renewal is not authorization to start a new chat after a remote scope change.
    if (options?.forExistingChat && !options.forceRefresh && !options.rejectedSha256) {
      if (cached && now < cached.stopAt && cached.expiresAtMs - now > COPILOT_SDK_MIN_REMAINING_MS) {
        return {
          ...cached.token,
          expiresInSec: Math.max(3601, Math.floor((cached.expiresAtMs - now) / 1000)),
        };
      }
    }
    // An early SDK refresh means the nominally valid token may have been revoked.
    let rejectedSha256 = options?.rejectedSha256;
    if (!rejectedSha256 && options?.forceRefresh && cached && now < cached.stopAt) {
      rejectedSha256 = await sha256Hex(cached.token.accessToken);
      requireAccount(account);
    }
    const machineKey = deps.getMachineKey?.()?.trim() || undefined;
    const isCloud = deps.isCloud?.() === true;
    const token = await requestJson<CopilotGithubTokenResponse>("POST", COPILOT_GITHUB_PATHS.token, {
      ...(options?.githubUserId != null ? { githubUserId: options.githubUserId } : {}),
      purpose: options?.forExistingChat && options.githubUserId != null ? "existing_chat" : "new_chat",
      ...(machineKey ? { machineKey } : {}),
      ...(isCloud ? { isCloud: true } : {}),
      ...(rejectedSha256 ? { rejectedSha256 } : {}),
    });
    requireAccount(account);
    const receivedAt = Date.now();
    const expiresAtMs = Date.parse(token.expiresAt) || (receivedAt + Math.max(token.useForSec, 7200) * 1000);
    const stopAt = receivedAt + Math.max(0, token.useForSec - COPILOT_GITHUB_CLIENT_SAFETY_SEC) * 1000;
    tokenCache.set(token.githubUserId, { token, receivedAt, stopAt, expiresAtMs });
    return {
      ...token,
      expiresInSec: Math.max(3601, Math.floor((expiresAtMs - receivedAt) / 1000)),
    };
  }

  return {
    get cacheRevision() { return cacheRevision; },
    listAccounts,
    reuseGithub,
    startSignIn,
    readSignIn,
    setWhere,
    setCloudDefault,
    removeAccount,
    getToken,
    clearCache,
  };
}

export type CopilotAccountClient = ReturnType<typeof createCopilotAccountClient>;
