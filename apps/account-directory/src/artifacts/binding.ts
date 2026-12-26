import { discardBody } from "../sinkUtils";
import type { GitScope } from "./contract";

// The pinned Workers types predate repository capabilities and object reads.
export type Commit = { hash: string; parents: string[]; treeHash: string };
export type Entry = { hash: string; name: string; type: string; mode: string };
export type Refs = { head: { hash: string } | null; refs: { name: string; hash: string }[]; cursor?: string };
export interface ArtifactsRepoHandle {
  createToken(scope: GitScope, ttl: number): Promise<{ plaintext: string; expiresAt?: string }>;
  readonly remote?: string;
  info(): Promise<{ remote?: string; sizeBytes?: number; size_bytes?: number; storageBytes?: number }>;
  listRefs?(options?: { prefix?: string; cursor?: string }): Promise<Refs>;
  log(options: { ref: string; limit: number; offset?: number }): Promise<Commit[]>;
  readTree(hash: string): Promise<Entry[] | null>;
  readFile(args: { ref: string; path: string }): Promise<Blob | null>;
  [Symbol.dispose]?(): void;
}
export interface ArtifactsNamespace {
  create(name: string, opts: { setDefaultBranch: string }): Promise<unknown>;
  get(name: string): Promise<ArtifactsRepoHandle>;
  delete(name: string): Promise<boolean>;
}
export type ArtifactsEnv = {
  ARTIFACTS?: ArtifactsNamespace;
  ARTIFACTS_GIT_HOST?: string;
  ARTIFACTS_NAMESPACE?: string;
  ARTIFACTS_ACCOUNT_ID?: string;
  CLOUDFLARE_ARTIFACTS_TOKEN?: string;
};

export const artifactsGitHost = (env: ArtifactsEnv) => env.ARTIFACTS_GIT_HOST?.toLowerCase() || "git.ade-app.dev";
export const remoteUrl = (env: ArtifactsEnv, slug: string) => "https://" + artifactsGitHost(env) + "/p/" + slug + ".git";
export const missing = (error: unknown) => (error as { code?: string })?.code === "NOT_FOUND";

export function artifacts(env: ArtifactsEnv): ArtifactsNamespace | null {
  if (env.ARTIFACTS) return env.ARTIFACTS;
  if (!env.CLOUDFLARE_ARTIFACTS_TOKEN || !env.ARTIFACTS_ACCOUNT_ID || !env.ARTIFACTS_NAMESPACE) return null;
  const base = `https://api.cloudflare.com/client/v4/accounts/${env.ARTIFACTS_ACCOUNT_ID}/artifacts/namespaces/${env.ARTIFACTS_NAMESPACE}`;
  async function call<T>(path: string, method = "GET", body?: object, binary = false): Promise<T> {
    const response = await fetch(base + path, { redirect: "manual", method, signal: AbortSignal.timeout(10_000),
      headers: { authorization: "Bearer " + env.CLOUDFLARE_ARTIFACTS_TOKEN, "content-type": "application/json" },
      body: body && JSON.stringify(body) });
    if (!response.ok) discardBody(response);
    if (method === "DELETE" && response.status === 202) {
      discardBody(response);
      // Only NOT_FOUND confirms completion. A pending deletion cannot be restored.
      await call(path);
      throw new Error("Artifacts deletion still in progress");
    }
    if (response.status === 404) throw Object.assign(new Error("Repository object not found"), { code: "NOT_FOUND" });
    if (!response.ok) throw new Error("Artifacts request failed");
    if (binary) return await response.blob() as T;
    if (method === "DELETE" && response.status === 204) return true as T;
    const data = await response.json() as { result: T; success: boolean; result_info?: { cursor?: string } };
    if (!data.success) throw new Error("Artifacts operation failed");
    if (method === "DELETE") return (data.result !== false) as T;
    if (data.result_info?.cursor) Object.assign(data.result as object, { cursor: data.result_info.cursor });
    return data.result;
  }
  return {
    create: (name, opts) => call("/repos", "POST", { name, default_branch: opts.setDefaultBranch }),
    delete: (name) => call("/repos/" + name, "DELETE"),
    async get(name) {
      const path = "/repos/" + name;
      return {
        async createToken(scope, ttl) {
          const token = await call<{ plaintext: string; expires_at?: string; expiresAt?: string }>(
            "/tokens", "POST", { repo: name, scope, ttl });
          return { plaintext: token.plaintext, expiresAt: token.expiresAt ?? token.expires_at };
        },
        info: () => call(path),
        listRefs: ({ prefix, cursor } = {}) => call(path + "/refs?" + new URLSearchParams({
          ...(prefix != null ? { prefix } : {}), ...(cursor != null ? { cursor } : {}),
        })),
        log: async ({ ref, limit, offset = 0 }) => {
          const commits = await call<(Commit & { tree_hash: string })[]>(path + "/log?" + new URLSearchParams({ ref, limit: String(limit), offset: String(offset) }));
          return commits.map((c) => ({ ...c, treeHash: c.treeHash ?? c.tree_hash }));
        },
        readTree: (hash) => call(path + "/tree/" + hash),
        readFile: (args) => call(path + "/file?" + new URLSearchParams(args), "GET", undefined, true),
      };
    },
  };
}

export class DeletionRefusedError extends Error {}

export async function deleteRepository(env: ArtifactsEnv, slug: string) {
  const namespace = artifacts(env);
  if (!namespace) throw new Error("artifacts_not_configured");
  try {
    if (await namespace.delete(slug)) return;
    // A retry after a lost acknowledgement may find an already absent repo.
    const repo = await namespace.get(slug);
    try { await repo.info(); } finally { repo[Symbol.dispose]?.(); }
    throw new DeletionRefusedError("Artifacts did not confirm repository deletion");
  } catch (error) {
    if (missing(error)) return;
    console.warn("artifacts.delete_failed", { reason: "deletion_unconfirmed" });
    throw error;
  }
}
