import { readBoundedBytes } from "../sinkUtils";
import { captureArtifactsEvent, type CloudWaitUntil } from "../cloud/analytics";
import { reportCloudFailure, type CloudEnv } from "../cloud/store";
import { artifacts, artifactsGitHost, type ArtifactsRepoHandle, type Refs } from "./binding";
import type { GitScope } from "./contract";
import { denied, verifyToken, type HostedRow } from "./tokens";
import { meter } from "./usage";

export const isGitProxyRequest = (url: URL, env: CloudEnv) => url.hostname === artifactsGitHost(env);
const MAX_PUSH = 64 * 1024 * 1024;
const MAX_COMMANDS = 1024 * 1024;
const ZERO = "0".repeat(40);
const cache = new Map<string, { plaintext: string; expires: number }>();
const plain = (status: number, message: string) => new Response(message + "\n", {
  status, headers: { "cache-control": "no-store", ...(status === 401 ? { "www-authenticate": 'Basic realm="DAEX Git"' } : {}) },
});

function credential(request: Request) {
  const auth = request.headers.get("authorization") ?? "";
  if (/^Bearer /i.test(auth)) return auth.slice(7);
  if (/^Basic /i.test(auth)) {
    try {
      const decoded = atob(auth.slice(6));
      if (decoded.includes(":")) return decoded.slice(decoded.indexOf(":") + 1);
    } catch { /* bad credentials */ }
  }
  return "";
}

async function upstreamToken(repo: ArtifactsRepoHandle, key: string, scope: GitScope) {
  const cached = cache.get(key);
  cache.delete(key);
  const now = Date.now();
  if (cached && cached.expires > now + 60_000) {
    cache.set(key, cached);
    return cached.plaintext;
  }
  const token = await repo.createToken(scope, 300);
  if (!token.plaintext) throw new Error("Missing repository credential");
  if (cache.size >= 500) cache.delete(cache.keys().next().value!);
  cache.set(key, { plaintext: token.plaintext, expires: Math.min(now + 300_000, Date.parse(token.expiresAt ?? "") || Infinity) });
  return token.plaintext;
}

const tokenKey = (env: CloudEnv, row: HostedRow, scope: GitScope) =>
  [env.ARTIFACTS_ACCOUNT_ID, row.namespace, row.slug, scope].join(":");
export async function upstreamUrl(
  env: CloudEnv, row: Pick<HostedRow, "namespace" | "slug">, repo: ArtifactsRepoHandle, createdRemote?: string,
): Promise<string> {
  const path = `/git/${row.namespace}/${row.slug}.git`;
  function checked(remote?: string): string | null {
    if (!remote || typeof remote !== "string") return null;
    let url: URL;
    try { url = new URL(remote); } catch { return null; }
    if (url.username || url.password || url.search || url.hash || url.pathname.replace(/\/+$/, "") !== path) return null;
    const cloud = url.protocol === "https:" && !url.port && url.hostname.endsWith(".artifacts.cloudflare.net");
    const local = env.CLOUD_ENVIRONMENT !== "production" && ["http:", "https:"].includes(url.protocol)
      && ["127.0.0.1", "localhost"].includes(url.hostname);
    return cloud || local ? url.origin + path + "/" : null;
  }
  const direct = checked(createdRemote) ?? checked(repo.remote);
  if (direct) return direct;
  try {
    const remote = checked((await repo.info()).remote);
    if (remote) return remote;
  } catch { /* Older bindings may not expose repository information. */ }
  if (!env.ARTIFACTS_ACCOUNT_ID) throw new Error("Repository upstream unavailable");
  return `https://${env.ARTIFACTS_ACCOUNT_ID}.artifacts.cloudflare.net${path}/`;
}

// Older repository bindings can read objects but lack listRefs. Git v0
// advertises the same refs in a single response, with no pack or client token.
export async function advertisedRefs(env: CloudEnv, row: HostedRow, repo: ArtifactsRepoHandle): Promise<Refs> {
  return parseAdvertisement(await readUpstream(env, row, repo, "info/refs?service=git-upload-pack"));
}

export async function readUpstream(env: CloudEnv, row: HostedRow, repo: ArtifactsRepoHandle,
  path: "info/refs?service=git-upload-pack" | "git-upload-pack", body?: string) {
  const key = tokenKey(env, row, "read");
  const response = await fetch(await upstreamUrl(env, row, repo) + path, {
    method: body ? "POST" : "GET", body,
    headers: { authorization: "Bearer " + await upstreamToken(repo, key, "read"),
      ...(body ? { "content-type": "application/x-git-upload-pack-request" } : {}) },
    redirect: "manual", signal: AbortSignal.timeout(body ? 60_000 : 10_000),
  });
  if (response.status === 401) cache.delete(key);
  return response;
}

// Lengths count bytes, including the four hexadecimal digits. A missing
// terminal flush must not make a truncated advertisement look complete.
export async function gitPackets(response: Response): Promise<string[]> {
  if (!response.ok) throw new Error("Git request failed");
  const body = await readBoundedBytes(response, MAX_COMMANDS);
  if (!body.ok) throw new Error("Git response exceeds limit");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const packets: string[] = [];
  for (let pos = 0; pos < body.bytes.length;) {
    const hex = decoder.decode(body.bytes.subarray(pos, pos + 4));
    const size = parseInt(hex, 16);
    if (!/^[0-9a-fA-F]{4}$/.test(hex) || (size && size < 5) || size > 65520 || pos + size > body.bytes.length) {
      throw new Error("Invalid Git packet");
    }
    const line = size ? decoder.decode(body.bytes.subarray(pos + 4, pos + size)).replace(/\n$/, "") : "";
    if (size && !line) throw new Error("Invalid empty Git packet");
    packets.push(line);
    pos += size || 4;
  }
  if (packets.at(-1) !== "") throw new Error("Incomplete Git response");
  return packets;
}

export async function parseAdvertisement(response: Response): Promise<Refs> {
  const lines = await gitPackets(response);
  if (lines.shift() !== "# service=git-upload-pack" || lines.shift() !== "" || lines.pop() !== "") {
    throw new Error("Invalid Git advertisement");
  }
  const result: Refs = { head: null, refs: [] };
  for (const line of lines) {
    const ref = /^([a-f0-9]{40}) (HEAD|refs\/[^\s\0^]+)(?:\0.*)?$/.exec(line);
    if (!ref) {
      if (/^[a-f0-9]{40} refs\/tags\/[^\s\0^]+\^\{\}$/.test(line) || line.startsWith(ZERO + " capabilities^{}\0")) continue;
      throw new Error("Invalid Git ref");
    }
    if (ref[2] === "HEAD") result.head = { hash: ref[1] };
    else result.refs.push({ name: ref[2], hash: ref[1] });
  }
  return result;
}

type MainUpdate = { old: string; next: string };
const invalid = () => plain(400, "Invalid Git update commands.");

// Inspect only pkt-lines. The raw tee branch replays what the parser consumed,
// then streams the PACK unchanged. Never await tee cancellation before replay.
async function commands(stream: ReadableStream<Uint8Array>, branch: string): Promise<MainUpdate | null> {
  const reader = stream.getReader();
  const bytes = new Uint8Array(MAX_COMMANDS);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let end = 0, pos = 0;
  let update: MainUpdate | null = null;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) throw invalid();
      const part = chunk.value.subarray(0, MAX_COMMANDS - end);
      bytes.set(part, end);
      end += part.length;
      while (pos + 4 <= end) {
        const hex = decoder.decode(bytes.subarray(pos, pos + 4));
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw invalid();
        const size = parseInt(hex, 16);
        if (!size) {
          // Git sends a lone flush as an authentication probe before chunked pushes.
          if (!pos && (end !== 4 || !(await reader.read()).done)) throw invalid();
          return update;
        }
        if (size < 5 || size > 65520) throw invalid();
        if (pos + size > end) break;
        const line = decoder.decode(bytes.subarray(pos + 4, pos + size)).replace(/\n$/, "");
        const command = /^([a-f0-9]{40}) ([a-f0-9]{40}) (refs\/[^\s\0]+)(?:\0[^\0\r\n]*)?$/.exec(line);
        if (!command || (pos && line.includes("\0"))) throw invalid();
        if (command[3] === "refs/heads/" + branch) {
          if (update) throw invalid();
          if (command[2] === ZERO) throw plain(403, "Deleting the main branch is not allowed.");
          update = { old: command[1], next: command[2] };
        }
        pos += size;
      }
      if (end === MAX_COMMANDS) throw plain(413, "Too many Git update commands.");
    }
  } finally { void reader.cancel().catch(() => {}); }
}

export async function tip(repo: ArtifactsRepoHandle, branch: string) {
  const name = "refs/heads/" + branch;
  if (typeof repo.listRefs === "function") {
    const refs = await repo.listRefs({ prefix: name });
    return refs.refs.find((ref) => ref.name === name)?.hash ?? refs.head?.hash ?? ZERO;
  }
  return (await repo.log({ ref: branch, limit: 1 }))[0]?.hash ?? ZERO;
}

async function confirmPush(env: CloudEnv, row: HostedRow, change: MainUpdate) {
  const repo = await artifacts(env)!.get(row.slug);
  try {
    // HTTP 200 also carries receive-pack refusals. Only record a confirmed tip.
    if (await tip(repo, row.default_branch) !== change.next) return;
    if (change.old !== ZERO) {
      const log = await repo.log({ ref: change.next, limit: 64 });
      // A full page cannot prove divergence. Long fast-forwards are common.
      if (log.length < 64 && !log.some((c) => c.hash === change.old || c.parents.includes(change.old))) {
        reportCloudFailure(
          "artifacts.main_non_ff_detected",
          { projectId: row.project_id, surface: "worker", component: "artifacts-proxy" },
          "artifacts",
        );
      }
    }
    await env.DB.prepare(`update daex_hosted_repos set previous_main_oid = ?, last_known_main_oid = ?
      where project_id = ? and (last_known_main_oid is null or last_known_main_oid = ?)`)
      .bind(change.old === ZERO ? null : change.old, change.next, row.project_id, change.old).run();
  } finally { repo[Symbol.dispose]?.(); }
}

export async function gitProxy(request: Request, env: CloudEnv, ctx?: ExecutionContext): Promise<Response> {
  if (request.headers.has("origin")) return plain(403, "Browser requests are not allowed.");
  const url = new URL(request.url);
  const match = /^\/p\/([a-z0-9]{24})(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(url.pathname);
  const get = request.method === "GET";
  if (!match || !(get || request.method === "POST") || get !== (match[2] === "info/refs")) return plain(404, "Not found.");
  const [, slug, action] = match;
  const service = get ? url.searchParams.get("service") : action;
  if (service !== "git-upload-pack" && service !== "git-receive-pack") return plain(404, "Not found.");
  const write = service === "git-receive-pack";
  const scope = write ? "write" : "read";
  const now = Date.now();
  const row = await verifyToken(env, credential(request), now);
  if (!row) return plain(401, "Sign in to DAEX to access this project, or download/move it from https://app.ade-app.dev.");
  if (row.slug !== slug || (write && row.scope !== "write")) return plain(403, "Credential scope mismatch.");
  const refusal = await denied(env, request, row, write, now);
  if (refusal) return plain(refusal.status, refusal.message);
  const waitUntil: CloudWaitUntil = ctx ? (promise) => ctx.waitUntil(promise) : undefined;
  const reportProxyPushLimit = (reason: "push_too_large" | "commands_too_large" | "upstream_413"): void => {
    captureArtifactsEvent(
      env,
      waitUntil,
      row.user_id,
      { action: "proxy_push_limit", httpStatus: 413, reason },
      row.project_id,
      now,
    );
    reportCloudFailure(
      "artifacts.proxy_push_limit",
      { surface: "worker", component: "artifacts-proxy", code: reason },
      "artifacts",
      { status: 413 },
    );
  };
  const reportProxyUpstreamError = (
    status: number,
    reason: "storage_unavailable" | "upstream_5xx" | "upstream_error",
    upstreamStatus?: number,
  ): void => {
    captureArtifactsEvent(
      env,
      waitUntil,
      row.user_id,
      { action: "proxy_upstream_error", httpStatus: status, reason },
      row.project_id,
      now,
    );
    reportCloudFailure(
      "artifacts.proxy_upstream_error",
      { surface: "worker", component: "artifacts-proxy", code: reason },
      "artifacts",
      { status, ...(upstreamStatus != null ? { upstreamStatus } : {}) },
    );
  };
  const namespace = artifacts(env);
  if (!namespace || row.namespace !== env.ARTIFACTS_NAMESPACE) {
    reportProxyUpstreamError(503, "storage_unavailable");
    return plain(503, "Storage unavailable.");
  }
  let body = request.body;
  let received = 0;
  let change: MainUpdate | null = null;
  let repo: ArtifactsRepoHandle | undefined;
  let lease: string | undefined;
  try {
    if (!get && write) {
      if (Number(request.headers.get("content-length")) > MAX_PUSH) {
        reportProxyPushLimit("push_too_large");
        return plain(413, "Push exceeds 64 MiB.");
      }
      if (!body) return invalid();
      const encoding = request.headers.get("content-encoding")?.toLowerCase() ?? "identity";
      if (encoding !== "identity" && encoding !== "gzip") return plain(415, "Unsupported encoding.");
      let inspecting = true;
      const source = body.getReader();
      const [inspect, replay] = new ReadableStream<Uint8Array<ArrayBuffer>>({
        async pull(controller) {
          const { done, value } = await source.read();
          if (done) return controller.close();
          received += value.length;
          if (received > MAX_PUSH || (inspecting && received - value.length > MAX_COMMANDS)) {
            void source.cancel().catch(() => {});
            throw plain(413, "Git push too large.");
          }
          controller.enqueue(value);
        },
        cancel: () => source.cancel(),
      }).tee();
      body = replay;
      change = await commands(encoding === "gzip" ? inspect.pipeThrough(new DecompressionStream("gzip") as ReadableWritablePair<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>) : inspect, row.default_branch);
      inspecting = false;
    }
    repo = await namespace.get(slug);
    if (change && row.last_known_main_oid !== change.old) {
      if (await tip(repo, row.default_branch) !== change.old) throw plain(403, "Fetch the current main branch before pushing.");
      // A previous confirmation may have failed. Do not overwrite a concurrent confirmation.
      await env.DB.prepare("update daex_hosted_repos set last_known_main_oid = ? where project_id = ? and last_known_main_oid is ?")
        .bind(change.old, row.project_id, row.last_known_main_oid).run();
    }
    if (write && !get) {
      const id = crypto.randomUUID();
      const at = Date.now();
      const claim = await env.DB.prepare(`insert into daex_hosted_pushes
        select ?, project_id, user_id, ? from daex_hosted_repos r where project_id = ? and state = 'active'
        and hard_locked_at is null and not exists(select 1 from account_erasures where user_id = r.user_id)
        and not exists(select 1 from cloud_blocks where user_id = r.user_id)`).bind(id, at + 900_000, row.project_id).run();
      if (!claim.meta.changes) throw plain(403, "The project is read-only.");
      lease = id;
    }
    const upstream = await upstreamUrl(env, row, repo) + action + (get ? "?service=" + service : "");
    const headers = new Headers();
    for (const name of ["content-type", "content-encoding", "accept", "git-protocol"]) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const key = tokenKey(env, row, scope);
    for (let attempt = 0; attempt <= 1; attempt++) {
      headers.set("authorization", "Bearer " + await upstreamToken(repo, key, scope));
      const response = await fetch(upstream, { method: request.method, headers, body, redirect: "manual",
        ...(lease ? { signal: AbortSignal.timeout(840_000) } : {}) });
      if (response.status === 401) cache.delete(key);
      if (response.status === 401 && get && !attempt) {
        void response.body?.cancel();
        continue;
      }
      if (!response.ok) {
        void response.body?.cancel();
        if (response.status === 413) {
          reportProxyPushLimit("upstream_413");
          return plain(413, "Git storage refused this request.");
        }
        reportProxyUpstreamError(502, response.status >= 500 ? "upstream_5xx" : "upstream_error", response.status);
        return plain(502, "Git storage refused this request.");
      }
      // Hold the lease until the authoritative tip has been checked, even
      // when the Worker has no execution context or metering fails.
      if (change) await confirmPush(env, row, change).catch(() => reportCloudFailure(
        "artifacts.confirm_push_failed", { projectId: row.project_id, surface: "worker", component: "artifacts-proxy" }, "artifacts",
      ));
      const work = meter(env, row, now, write && !get, received, waitUntil)
        .catch(() => reportCloudFailure(
          "artifacts.meter_or_tip_failed",
          { projectId: row.project_id, surface: "worker", component: "artifacts-proxy" },
          "artifacts",
        ));
      if (ctx) ctx.waitUntil(work);
      else await work;
      const safe = new Headers({ "cache-control": "private, no-store" });
      for (const name of ["content-type", "content-encoding"]) {
        const value = response.headers.get(name);
        if (value) safe.set(name, value);
      }
      return new Response(response.body, { status: response.status, headers: safe });
    }
  } catch (error) {
    if (body && !body.locked) void body.cancel().catch(() => {});
    if (received > MAX_PUSH) {
      reportProxyPushLimit("push_too_large");
      return plain(413, "Push exceeds 64 MiB.");
    }
    if (error instanceof Response) {
      if (error.status === 413) {
        reportProxyPushLimit("commands_too_large");
      }
      return error;
    }
    if (!repo && write && !get && error instanceof TypeError) return invalid();
    reportProxyUpstreamError(502, "upstream_error");
  } finally {
    repo?.[Symbol.dispose]?.();
    if (lease) {
      const release = env.DB.prepare("delete from daex_hosted_pushes where lease_id = ?").bind(lease).run()
        .catch(() => reportCloudFailure(
          "artifacts.lease_release_failed",
          { surface: "worker", component: "artifacts-proxy" },
          "artifacts",
        ));
      if (ctx) ctx.waitUntil(release);
      else await release;
    }
  }
  return plain(502, "Git storage unavailable.");
}
