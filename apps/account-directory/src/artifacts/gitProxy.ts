import { discardBody, readBoundedBytes } from "../sinkUtils";
import { captureArtifactsEvent, type CloudWaitUntil } from "../cloud/analytics";
import { reportCloudFailure, takeRequest, type CloudEnv } from "../cloud/store";
import { artifacts, artifactsGitHost, type ArtifactsRepoHandle, type Refs } from "./binding";
import type { GitScope } from "./contract";
import { denied, verifyToken, type HostedRow } from "./tokens";
import { meter, reservePush } from "./usage";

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
  if (response.status !== 200) { discardBody(response); throw new Error("Git request failed"); }
  const body = await readBoundedBytes(response, MAX_COMMANDS);
  if (!body.ok) throw new RangeError("Git response exceeds limit");
  return decodePackets(body.bytes);
}

function decodePackets(bytes: Uint8Array, sideband = false): string[] {
  let written = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const packets: string[] = [];
  for (let pos = 0; pos < bytes.length;) {
    const hex = decoder.decode(bytes.subarray(pos, pos + 4));
    const size = parseInt(hex, 16);
    if (!/^[0-9a-fA-F]{4}$/.test(hex) || (size && size < 5) || size > 65520 || pos + size > bytes.length) {
      throw new Error("Invalid Git packet");
    }
    if (sideband && size) {
      // Channel 2 is progress. Channel 1 carries another pkt-line stream,
      // possibly split in the middle of a length or a UTF-8 character.
      const channel = bytes[pos + 4];
      if (channel === 1) {
        bytes.copyWithin(written, pos + 5, pos + size);
        written += size - 5;
      } else if (channel !== 2) throw new Error("Git receive failed");
      pos += size;
      continue;
    }
    const line = size ? decoder.decode(bytes.subarray(pos + 4, pos + size)).replace(/\n$/, "") : "";
    if (size && !line) throw new Error("Invalid empty Git packet");
    packets.push(line);
    pos += size || 4;
  }
  if (packets.at(-1) !== "") throw new Error("Incomplete Git response");
  return sideband ? decodePackets(bytes.subarray(0, written)) : packets;
}

export async function parseAdvertisement(response: Response, service = "git-upload-pack"): Promise<Refs & { capabilities?: string[] }> {
  const lines = await gitPackets(response);
  if (lines.shift() !== "# service=" + service || lines.shift() !== "" || lines.pop() !== "") {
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
  const capabilities = lines[0]?.split("\0")[1]?.split(" ");
  return { ...result, ...(capabilities ? { capabilities } : {}) };
}

type MainUpdate = { old: string; next: string };
const invalid = () => plain(400, "Invalid Git update commands.");

// Inspect only pkt-lines. The raw tee branch replays what the parser consumed,
// then streams the PACK unchanged. Never await tee cancellation before replay.
async function commands(stream: ReadableStream<Uint8Array>, branch: string): Promise<{ update: MainUpdate | null; report: boolean; probe: boolean }> {
  const reader = stream.getReader();
  const bytes = new Uint8Array(MAX_COMMANDS);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let end = 0, pos = 0;
  let update: MainUpdate | null = null;
  let report = false;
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
          return { update, report, probe: pos === 0 };
        }
        if (size < 5 || size > 65520) throw invalid();
        if (pos + size > end) break;
        const line = decoder.decode(bytes.subarray(pos + 4, pos + size)).replace(/\n$/, "");
        const command = /^([a-f0-9]{40}) ([a-f0-9]{40}) (refs\/[^\s\0]+)(?:\0[^\0\r\n]*)?$/.exec(line);
        if (!command || (pos && line.includes("\0"))) throw invalid();
        if (!pos) report = !!line.split("\0")[1]?.split(" ").some((cap) => cap === "report-status" || cap === "report-status-v2");
        if (!/^refs\/(?:heads|tags|daex\/save)\/.+$/.test(command[3])) {
          throw plain(403, "Only branches, tags and DAEX save refs are writable.");
        }
        if (command[3].startsWith("refs/heads/") && new TextEncoder().encode(command[3].slice(11)).length > 240) {
          throw plain(400, "Branch names cannot exceed 240 UTF-8 bytes.");
        }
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

const RECOVERY = "refs/daex/recovery/main/";
type Pin = { name: string; hash: string };

async function updatePins(upstream: string, token: string, pins: Pin[], remove: boolean) {
  const commands = pins.map(({ name, hash }, i) => {
    const cmd = (remove ? hash + " " + ZERO : ZERO + " " + hash) + " " + name + (i ? "" : "\0report-status") + "\n";
    return (new TextEncoder().encode(cmd).length + 4).toString(16).padStart(4, "0") + cmd;
  }).join("") + "0000";
  // The old tip exists upstream. Creation needs an empty pack, deletions none.
  const pack = new Uint8Array([80, 65, 67, 75, 0, 0, 0, 2, 0, 0, 0, 0]);
  const response = await fetch(upstream, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(15_000),
    headers: { authorization: "Bearer " + token, "content-type": "application/x-git-receive-pack-request" },
    body: remove ? commands : new Blob([commands, pack, await crypto.subtle.digest("SHA-1", pack)]),
  });
  const lines = await gitPackets(response);
  const accepted = new Set(lines.slice(1, -1));
  if (lines[0] !== "unpack ok" || lines.length !== pins.length + 2 || pins.some(({ name }) => !accepted.has("ok " + name))) {
    throw plain(409, "Cannot protect the previous default branch tip. Fetch and retry.");
  }
}

type Recovery = { upstream: string; token: string; pin: Pin };

async function prunePins(env: CloudEnv, row: HostedRow, repo: ArtifactsRepoHandle, recovery: Recovery) {
  const pins = new Map<string, string>([[recovery.pin.name, recovery.pin.hash]]);
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = repo.listRefs
      ? await repo.listRefs({ prefix: RECOVERY, ...(cursor ? { cursor } : {}) })
      : await advertisedRefs(env, row, repo);
    for (const { name, hash } of page.refs) {
      if (name.startsWith(RECOVERY) && !/[\s\0]/.test(name) && /^[a-f0-9]{40}$/.test(hash)) pins.set(name, hash);
    }
    cursor = page.cursor;
    if (cursor && seen.has(cursor)) throw new Error("Invalid Artifacts cursor");
    if (cursor) seen.add(cursor);
  } while (cursor);
  const timestamp = (name: string) => parseInt(name.slice(RECOVERY.length), 10) || 0;
  const oldest = [...pins.keys()].sort((a, b) => timestamp(b) - timestamp(a) || b.localeCompare(a)).slice(10).map((name) => ({ name, hash: pins.get(name)! }));
  if (oldest.length) await updatePins(recovery.upstream, recovery.token, oldest, true);
}

const UNKNOWN_PUSH_SETTLE_MS = 30_000;

async function confirmPush(env: CloudEnv, row: HostedRow, change: MainUpdate, outcome: PushOutcome, recovery?: Recovery): Promise<boolean> {
  const repo = await artifacts(env)!.get(row.slug);
  try {
    // A failed or cancelled response can mean the provider is still applying
    // the pack. Only undo the recovery pin on a confirmed rejection when the
    // authoritative branch still points at the old commit.
    const current = await tip(repo, row.default_branch);
    if (recovery) {
      if (outcome === "rejected" && current === change.old) await updatePins(recovery.upstream, recovery.token, [recovery.pin], true);
      else await prunePins(env, row, repo, recovery);
    }
    if (current !== change.next) return false;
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
    return true;
  } finally { repo[Symbol.dispose]?.(); }
}

// Relay bytes under downstream backpressure. Keep only a bounded status
// report for accounting, never a second branch of the request or response.
type PushOutcome = "accepted" | "rejected" | "unknown";
function receiveBody(body: ReadableStream<Uint8Array>, report: boolean, finish: (outcome: PushOutcome) => Promise<void>) {
  const reader = body.getReader();
  let status = new Uint8Array(0), size = 0;
  let finished: Promise<void> | undefined;
  const complete = (outcome: PushOutcome) => finished ??= finish(outcome);
  function outcome(): PushOutcome {
    if (!size && !report) return "accepted";
    if (!size || size > MAX_COMMANDS) return "unknown";
    try {
      const lines = decodePackets(status.subarray(0, size), status[4] <= 3);
      const unpack = lines.shift();
      lines.pop(); // decodePackets requires the terminal flush.
      if (unpack !== "unpack ok") return unpack?.startsWith("unpack ") ? "rejected" : "unknown";
      // Without atomic, one successful ref can retain the entire pack.
      if (lines.some((line) => line.startsWith("ok "))) return "accepted";
      if (lines.length && lines.every((line) => line.startsWith("ng "))) return "rejected";
    } catch {
      reportCloudFailure("artifacts.push_status_invalid", { surface: "worker", component: "artifacts-proxy" }, "artifacts");
    }
    return "unknown";
  }
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (finished) return;
        if (chunk.done) {
          await complete(outcome());
          controller.close();
          return;
        }
        const next = size + chunk.value.length;
        if (next <= MAX_COMMANDS) {
          if (next > status.length) {
            const grown = new Uint8Array(Math.min(MAX_COMMANDS, Math.max(next, status.length * 2)));
            grown.set(status);
            status = grown;
          }
          status.set(chunk.value, size);
        }
        size = next;
        controller.enqueue(chunk.value as Uint8Array<ArrayBuffer>);
      } catch (error) {
        await complete("unknown");
        controller.error(error);
      }
    },
    async cancel(reason) {
      void reader.cancel(reason).catch(() => {});
      await complete("unknown");
    },
  }, { highWaterMark: 0 });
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
  const refusal = await denied(env, request, row, write, now, row.scope === "read");
  if (refusal) return plain(refusal.status, refusal.message);
  if (!await takeRequest(env, row.user_id, row.blocked_at != null ? "hosted_git_grace" : "hosted_git_ops", now)) {
    return plain(429, "Too many git requests. Try again in a minute.");
  }
  const waitUntil: CloudWaitUntil = ctx ? (promise) => ctx.waitUntil(promise) : undefined;
  const reportProxyFailure = (
    status: number,
    reason: "push_too_large" | "commands_too_large" | "upstream_413" | "storage_unavailable" | "upstream_5xx" | "upstream_error",
    upstreamStatus?: number,
  ): void => {
    const action = status === 413 ? "proxy_push_limit" : "proxy_upstream_error";
    captureArtifactsEvent(env, waitUntil, row.user_id, { action, httpStatus: status, reason }, row.project_id, now);
    reportCloudFailure(
      "artifacts." + action,
      { surface: "worker", component: "artifacts-proxy", code: reason },
      "artifacts",
      { status, ...(upstreamStatus != null ? { upstreamStatus } : {}) },
    );
  };
  const namespace = artifacts(env);
  if (!namespace || row.namespace !== env.ARTIFACTS_NAMESPACE) {
    reportProxyFailure(503, "storage_unavailable");
    return plain(503, "Storage unavailable.");
  }
  let body = request.body;
  let received = 0;
  let change: MainUpdate | null = null;
  let repo: ArtifactsRepoHandle | undefined;
  let lease: string | undefined;
  let recovery: Recovery | undefined;
  let report = false, probe = false;
  let allowance = Infinity;
  let fallback: PushOutcome = "rejected";
  const quotaExceeded = () => plain(413, "storage_quota_exceeded: Project or account storage limit exceeded.");
  const record = (push?: { leaseId: string; ambiguous: boolean }) =>
    meter(env, row, now, !!push, Math.min(received, allowance), waitUntil, push)
      .then(() => true)
      .catch(() => {
        reportCloudFailure("artifacts.meter_or_tip_failed",
          { projectId: row.project_id, surface: "worker", component: "artifacts-proxy" }, "artifacts");
        return false;
      });
  const finish = async (id: string, outcome: PushOutcome) => {
    let metered = outcome === "rejected" || probe;
    let settledMain = false;
    try {
      if (outcome !== "rejected" && !probe) metered = await record({ leaseId: id, ambiguous: outcome === "unknown" });
      if (change && (recovery || outcome !== "rejected")) {
        settledMain = await confirmPush(env, row, change, outcome, recovery).catch(() => {
          reportCloudFailure(
            "artifacts.confirm_push_failed", { projectId: row.project_id, surface: "worker", component: "artifacts-proxy" }, "artifacts",
          );
          return false;
        });
      }
    } finally {
      if (!metered) {
        // Keep the reservation row intact so uncommitted bytes stay counted
        // and publish freeze stays blocked until reconciliation or expiry.
      } else if (outcome === "unknown" && !probe && !settledMain) {
        // Metering already cleared reserved_bytes; keep a short settle window
        // so publish/freeze does not race an in-flight provider update.
        await env.DB.prepare("update daex_hosted_pushes set expires_at = min(expires_at, ?) where lease_id = ?")
          .bind(Date.now() + UNKNOWN_PUSH_SETTLE_MS, id).run()
          .catch(() => reportCloudFailure("artifacts.lease_release_failed",
            { surface: "worker", component: "artifacts-proxy" }, "artifacts"));
      } else {
        await env.DB.prepare("delete from daex_hosted_pushes where lease_id = ?").bind(id).run()
          .catch(() => reportCloudFailure("artifacts.lease_release_failed",
            { surface: "worker", component: "artifacts-proxy" }, "artifacts"));
      }
    }
  };
  try {
    if (!get && write) {
      const length = request.headers.get("content-length");
      const declared = length == null ? null : Number(length);
      if (declared != null && (!Number.isSafeInteger(declared) || declared <= 0)) return invalid();
      if (declared != null && declared > MAX_PUSH) {
        reportProxyFailure(413, "push_too_large");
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
          if (received > allowance || received > MAX_PUSH || (inspecting && received - value.length > MAX_COMMANDS)) {
            void source.cancel().catch(() => {});
            throw plain(413, "Git push too large.");
          }
          controller.enqueue(value);
        },
        cancel: () => source.cancel(),
      }).tee();
      body = replay;
      const decoded = encoding === "gzip"
        ? inspect.pipeThrough(new DecompressionStream("gzip") as ReadableWritablePair<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>)
        : inspect;
      ({ update: change, report, probe } = await commands(decoded, row.default_branch));
      inspecting = false;
      if (declared != null && received > declared) throw invalid();
      const claim = await reservePush(env, row, declared ?? received, declared ?? (probe ? received : MAX_PUSH));
      if (!claim) {
        void replay.cancel().catch(() => {});
        return quotaExceeded();
      }
      lease = claim.id;
      allowance = claim.bytes;
      if (received > allowance) throw quotaExceeded();
    }
    repo = await namespace.get(slug);
    if (change && row.last_known_main_oid !== change.old) {
      if (await tip(repo, row.default_branch) !== change.old) throw plain(403, "Fetch the current main branch before pushing.");
      // A previous confirmation may have failed. Do not overwrite a concurrent confirmation.
      await env.DB.prepare("update daex_hosted_repos set last_known_main_oid = ? where project_id = ? and last_known_main_oid is ?")
        .bind(change.old, row.project_id, row.last_known_main_oid).run();
    }
    const upstream = await upstreamUrl(env, row, repo) + action + (get ? "?service=" + service : "");
    const headers = new Headers();
    for (const name of ["content-type", "content-encoding", "accept", "git-protocol"]) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const key = tokenKey(env, row, scope);
    for (let attempt = 0; attempt <= 1; attempt++) {
      const token = await upstreamToken(repo, key, scope);
      headers.set("authorization", "Bearer " + token);
      if (change && change.old !== ZERO && change.next !== change.old) {
        const pin = { name: RECOVERY + Date.now() + "-" + crypto.randomUUID(), hash: change.old };
        await updatePins(upstream, token, [pin], false);
        recovery = { upstream, token, pin };
      }
      // After dispatch, a lost acknowledgement cannot prove that no refs moved.
      fallback = "unknown";
      const response = await fetch(upstream, { method: request.method, headers, body, redirect: "manual",
        signal: AbortSignal.timeout(lease ? 840_000 : get ? 15_000 : 120_000) });
      if (response.status === 401) cache.delete(key);
      if (response.status === 401 && get && !attempt) {
        discardBody(response);
        continue;
      }
      if (!response.ok) {
        if (response.status < 500) fallback = "rejected";
        discardBody(response);
        if (response.status === 413) {
          reportProxyFailure(413, "upstream_413");
          return plain(413, "Git storage refused this request.");
        }
        reportProxyFailure(502, response.status >= 500 ? "upstream_5xx" : "upstream_error", response.status);
        return plain(502, "Git storage refused this request.");
      }
      const safe = new Headers({ "cache-control": "private, no-store" });
      for (const name of ["content-type", "content-encoding"]) {
        const value = response.headers.get(name);
        if (value) safe.set(name, value);
      }
      if (lease && response.body) {
        const id = lease;
        const stream = receiveBody(response.body, report, (outcome) => {
          const work = finish(id, response.status === 200 ? outcome : "unknown");
          ctx?.waitUntil(work);
          return work;
        });
        const result = new Response(stream, { status: response.status, headers: safe });
        lease = undefined; // The response now owns release, including cancellation.
        return result;
      }
      if (!lease) {
        const work = record();
        if (ctx) ctx.waitUntil(work);
        else await work;
      }
      return new Response(response.body, { status: response.status, headers: safe });
    }
  } catch (error) {
    if (body && !body.locked) void body.cancel().catch(() => {});
    if (received > allowance) {
      if (error instanceof Response) discardBody(error);
      return quotaExceeded();
    }
    if (received > MAX_PUSH) {
      if (error instanceof Response) discardBody(error);
      reportProxyFailure(413, "push_too_large");
      return plain(413, "Push exceeds 64 MiB.");
    }
    if (error instanceof Response) {
      if (error.status === 413) {
        reportProxyFailure(413, "commands_too_large");
      }
      return error;
    }
    if (!repo && write && !get && error instanceof TypeError) return invalid();
    reportProxyFailure(502, "upstream_error");
  } finally {
    repo?.[Symbol.dispose]?.();
    if (lease) {
      const work = finish(lease, fallback);
      ctx?.waitUntil(work);
      await work;
    }
  }
  return plain(502, "Git storage unavailable.");
}
