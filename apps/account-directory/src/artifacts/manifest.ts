import { fail } from "../cloud/http";
import type { CloudEnv } from "../cloud/store";
import { githubAppRuntime, serveToken } from "../githubApp/grants";
import { discardBody, readBoundedBytes } from "../sinkUtils";
import { artifacts } from "./binding";
import { advertisedRefs, parseAdvertisement } from "./gitProxy";
import { hostedRow } from "./tokens";

export type Manifest = Record<string, string>;
export const tooLarge = () => fail("publish_too_large", "Publish this project from a computer.", 413, { fallback: "desktop_machine" });
export const validOid = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value);
export const isManifest = (refs: unknown): refs is Manifest =>
  !!refs && typeof refs === "object" && !Array.isArray(refs)
  && Object.entries(refs).every(([name, oid]) => /^refs\/(heads|tags)\/[^\s\0]+$/.test(name) && validOid(oid));

export function uniqueSaves(source: Manifest, saves: Manifest) {
  const transferred = new Set(Object.values(source));
  return Object.keys(saves).filter((name) => !transferred.has(saves[name]));
}

// Called only after the D1 freeze has excluded all receive-pack leases.
export async function inventory(env: CloudEnv, userId: string, id: string, direct: boolean,
  state: "frozen_for_publish" | "published_locked" = "frozen_for_publish") {
  const row = await hostedRow(env, userId, id);
  const storage = artifacts(env);
  if (!storage || row?.state !== state || row.namespace !== env.ARTIFACTS_NAMESPACE) throw new Error("Invalid source");
  const repo = await storage.get(row.slug);
  const source: Manifest = {}, saves: Manifest = {};
  try {
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = !direct && repo.listRefs ? await repo.listRefs(cursor ? { cursor } : {}) : await advertisedRefs(env, row, repo);
      for (const { name, hash } of page.refs) {
        const dest = /^refs\/(heads|tags)\//.test(name) ? source : /^refs\/daex\/(save|recovery)\//.test(name) ? saves : null;
        if (!dest) throw fail("invalid_ref", "Remove unsupported refs before publishing.", 409);
        if (!validOid(hash) || name in dest || /[\p{Cc}\p{Cf}\s~^:?*\[\\]|\.\.|@\{|\/\.|\/\/|\.lock(?:\/|$)|[./]$/u.test(name)) {
          throw fail("invalid_ref", "Rename the invalid ref before publishing.", 409);
        }
        dest[name] = hash;
      }
      cursor = page.cursor;
      if (cursor && seen.has(cursor)) throw new Error("Invalid Artifacts cursor");
      if (cursor) seen.add(cursor);
      if (new TextEncoder().encode(JSON.stringify([source, saves])).length > (direct ? 90_000 : 1_000_000)) throw tooLarge();
    } while (cursor);
    return { source, saves };
  } finally { repo[Symbol.dispose]?.(); }
}

export type Github = { apiBase: string; webBase: string; login: string; token: string };

export function githubGit(github: Github, fullName: string, service: "git-upload-pack" | "git-receive-pack", body?: ReadableStream<Uint8Array>) {
  const path = body ? service : "info/refs?service=" + service;
  return fetch(github.webBase + "/" + fullName + ".git/" + path, {
    method: body ? "POST" : "GET", body, redirect: "manual", signal: AbortSignal.timeout(body ? 60_000 : 15_000),
    headers: { authorization: "Basic " + btoa("x-access-token:" + github.token), "user-agent": "DAEX",
      ...(body ? { "content-type": "application/x-git-receive-pack-request" } : {}) },
  });
}

// Never rely on a reusable owner/name alone. Check the authenticated mapping
// after reading Git refs and reject redirects, truncation and missing objects.
export async function verifyDestination(env: CloudEnv, userId: string, now: number, repoId: number, fullName: string,
  source: Manifest, transferred: Manifest, recheckSource?: () => Promise<string | null>) {
  const runtime = await githubAppRuntime(env);
  if (!runtime) return "no_token";
  const auth = await serveToken(runtime, userId, { rejectedSha256: null }, now);
  if (auth.kind === "needs_reauth" || auth.kind === "not_connected") return "no_token";
  if (auth.kind !== "token") return "unavailable";
  const github = { ...runtime.config, token: auth.token.accessToken, login: auth.token.githubLogin };
  async function lookup(suffix: string) {
    const response = await fetch(github.apiBase + "/repos/" + fullName + suffix, {
      headers: { authorization: "Bearer " + github.token, "user-agent": "DAEX" },
      redirect: "manual", signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 200) { discardBody(response); throw new Error("GitHub lookup failed"); }
    const read = await readBoundedBytes(response, 2 * 1024 * 1024);
    if (!read.ok) throw new Error("GitHub response too large");
    return JSON.parse(new TextDecoder().decode(read.bytes)) as Record<string, unknown>;
  }
  const ad = await parseAdvertisement(await githubGit(github, fullName, "git-upload-pack"));
  const actual = new Map(ad.refs.map(({ name, hash }) => [name, hash]));
  if (actual.size !== ad.refs.length) return "ambiguous_refs";
  for (const [name, expected] of Object.entries({ ...source, ...transferred })) {
    const tip = actual.get(name);
    if (!validOid(tip) || (!recheckSource && tip !== expected)) return "missing_ref";
    // At cleanup a branch may have advanced again. Verify both the frozen
    // tip and the transferred tip remain ancestors. Tags must match exactly.
    for (const oid of new Set([source[name], expected])) {
      if (!oid || tip === oid) continue;
      if (!name.startsWith("refs/heads/")) return "tag_changed";
      const comparison = await lookup("/compare/" + oid + "..." + tip + "?per_page=1");
      if (comparison?.status !== "ahead" && comparison?.status !== "identical") return "diverged";
    }
  }
  const repo = await lookup("");
  if (repo?.id !== repoId) return "repo_changed";
  if (recheckSource) {
    const reason = await recheckSource();
    if (reason) return reason;
    // Compare calls can take seconds. Do not delete based on a superseded tip.
    const latest = await parseAdvertisement(await githubGit(github, fullName, "git-upload-pack"));
    const current = new Map(latest.refs.map(({ name, hash }) => [name, hash]));
    if (latest.head?.hash !== ad.head?.hash || current.size !== latest.refs.length || current.size !== actual.size
      || ad.refs.some(({ name, hash }) => current.get(name) !== hash)) return "refs_changed";
  }
  return "verified";
}
