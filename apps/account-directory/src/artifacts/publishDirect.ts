import { appGrantAllowsCapability, appInstallationGrantForOwner } from "../../../desktop/src/shared/github/githubAppGrant";
import type { AccountProjectMetadataResponse } from "../accountProjects/contract";
import type { CloudWaitUntil } from "../cloud/analytics";
import { fail, json } from "../cloud/http";
import type { CloudEnv } from "../cloud/store";
import { githubAppRuntime, serveToken } from "../githubApp/grants";
import { readBoundedBytes } from "../sinkUtils";
import { artifacts, type ArtifactsRepoHandle, type Refs } from "./binding";
import type { HostedAction } from "./contract";
import { advertisedRefs, gitPackets, parseAdvertisement, readUpstream } from "./gitProxy";
import { publishMove } from "./publishMove";
import type { HostedRow } from "./tokens";

const encoder = new TextEncoder();
const MAX_PACK = 40 * 1024 * 1024;
const tooLarge = () => fail("publish_direct_too_large", "Publish this project from a computer or DAEX Cloud.", 413, { fallback: "machine" });

function packet(line: string) {
  const size = encoder.encode(line).byteLength + 4;
  if (size > 65520) throw new Error("Git packet too long");
  return size.toString(16).padStart(4, "0") + line;
}

export function publishableRefs(advertisement: Refs) {
  const refs = new Map<string, string>();
  for (const { name, hash } of advertisement.refs) {
    if (!/^refs\/(heads|tags)\//.test(name)) continue;
    if (!/^[a-f0-9]{40}$/.test(hash) || /^0+$/.test(hash) || refs.has(name)
      || /[\p{Cc}\p{Cf}\s~^:?*\[\\]|\.\.|@\{|\/\.|\/\/|\.lock(?:\/|$)|[./]$/u.test(name)) {
      throw fail("invalid_ref", "Rename the invalid branch or tag before publishing.", 409);
    }
    refs.set(name, hash);
  }
  return refs;
}

// Git v0, no haves and no sideband. Strip the NAK across arbitrary chunks
// and relay the pack under backpressure. Never buffer a whole project.
export async function fetchArtifactsPack(env: CloudEnv, row: HostedRow, repo: ArtifactsRepoHandle, refs: Map<string, string>) {
  const wants = [...new Set(refs.values())].map((oid, i) => packet("want " + oid + (i ? "" : " ofs-delta") + "\n"));
  const response = await readUpstream(env, row, repo, "git-upload-pack", wants.join("") + "00000009done\n");
  if (!response.ok || !response.body) throw new Error("Git upload failed");
  if (Number(response.headers.get("content-length")) > MAX_PACK + 8) {
    void response.body.cancel();
    throw tooLarge();
  }
  const prefix = encoder.encode("0008NAK\nPACK");
  let received = 0;
  const reader = response.body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          if (received < 8 + 32) throw new Error("Truncated Git pack");
          controller.close();
          return;
        }
        const start = received;
        received += value.byteLength;
        if (received > MAX_PACK + 8) {
          // Stop before the pack trailer. The receiver cannot commit a partial
          // pack. Closing avoids an unhandled request stream error in workerd.
          controller.close();
          void reader.cancel().catch(() => {});
          return;
        }
        for (let i = start; i < Math.min(received, prefix.length); i++) {
          if (value[i - start] !== prefix[i]) {
            void reader.cancel().catch(() => {});
            throw new Error("Invalid Git pack");
          }
        }
        if (received > 8) {
          controller.enqueue(value.subarray(Math.max(0, 8 - start)));
          return;
        }
      }
    },
    cancel() { return reader.cancel(); },
  });
  return { stream, oversized: () => received > MAX_PACK + 8 };
}

type Target = { owner: string; name: string; description: string; isPrivate: boolean };
type Github = { apiBase: string; webBase: string; login: string; token: string };
const ownerPattern = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;
const connect = () => fail("github_not_connected", "Connect GitHub again to publish this project.", 403);
const unavailable = () => fail("publish_direct_failed", "Could not verify the transfer to GitHub. Check the repository and try again.", 502);

async function api(github: Github, path: string, body?: object) {
  const response = await fetch(github.apiBase + path, {
    method: body ? "POST" : "GET", redirect: "manual", signal: AbortSignal.timeout(15_000),
    headers: { authorization: "Bearer " + github.token, "user-agent": "DAEX", "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  if (response.status === 401) throw connect();
  if (response.status === 429 || (response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0"
    || response.headers.has("retry-after")))) throw fail("github_rate_limited", "GitHub is busy. Try again later.", 429);
  if (response.status >= 500) throw unavailable();
  if (!response.ok) {
    void response.body?.cancel();
    return { status: response.status, data: null };
  }
  const read = await readBoundedBytes(response, 2 * 1024 * 1024);
  if (!read.ok) throw unavailable();
  const data = JSON.parse(new TextDecoder().decode(read.bytes)) as Record<string, unknown> | null;
  return { status: response.status, data };
}

async function installation(github: Github, owner: string) {
  for (let page = 1; page <= 10; page++) {
    const { status, data } = await api(github, "/user/installations?per_page=100&page=" + page);
    if (status === 403) return null;
    if (status !== 200 || !Array.isArray(data?.installations)) throw unavailable();
    const grant = appInstallationGrantForOwner(data, owner);
    if (grant.installed || data.installations.length < 100) return grant;
  }
  return null;
}

function githubGit(github: Github, fullName: string, body?: ReadableStream<Uint8Array>) {
  const path = body ? "git-receive-pack" : "info/refs?service=git-upload-pack";
  return fetch(github.webBase + "/" + fullName + ".git/" + path, {
    method: body ? "POST" : "GET", body, redirect: "manual", signal: AbortSignal.timeout(body ? 60_000 : 15_000),
    headers: { authorization: "Basic " + btoa("x-access-token:" + github.token), "user-agent": "DAEX",
      ...(body ? { "content-type": "application/x-git-receive-pack-request" } : {}) },
  });
}

async function prepareTarget(github: Github, { owner, name, description, isPrivate }: Target) {
  const grant = await installation(github, owner);
  const approval = () => fail("github_app_repo_create_needs_approval",
    "Approve repository creation on GitHub or create an empty repository and retry.", 403, {
      manageUrl: grant?.manageUrl ?? (grant?.installed === false
        ? "https://github.com/apps/daex-dev/installations/new" : "https://github.com/settings/installations"),
      githubNewUrl: "https://github.com/new?name=" + encodeURIComponent(name),
    });
  const fullName = owner + "/" + name;
  const endpoint = owner.toLowerCase() === github.login.toLowerCase() ? "/user/repos" : "/orgs/" + owner + "/repos";
  const created = appGrantAllowsCapability(grant, "repo-create")
    ? await api(github, endpoint, { name, description, private: isPrivate, auto_init: false })
    : null;
  const refused = !created || created.status === 403;
  if (created && !refused && created.status !== 422 && created.status !== 201) throw unavailable();
  const existing = created?.status !== 201;
  const result = existing ? await api(github, "/repos/" + fullName) : created;
  if (existing && result.status !== 200) {
    if (refused) throw approval();
    throw fail("github_repo_create_failed", "Check the repository name and your access to it.", 422);
  }
  const repo = result.data;
  const login = (repo?.owner as { login?: string })?.login;
  if (!repo || typeof repo.id !== "number" || !Number.isSafeInteger(repo.id) || repo.id <= 0
    || typeof login !== "string" || login.toLowerCase() !== owner.toLowerCase()
    || typeof repo.name !== "string" || repo.name.toLowerCase() !== name.toLowerCase()) throw unavailable();
  if (repo.private !== isPrivate) throw fail("github_visibility_mismatch", "Choose a repository with the requested visibility.", 409);
  if (existing) {
    if ((repo.permissions as { push?: boolean })?.push === false) throw approval();
    // REST size is rounded and can lag. Even a single tag makes this a
    // non-empty destination. Zero old OIDs also guard against concurrent writes.
    const response = await githubGit(github, fullName);
    if (response.status === 403) throw approval();
    const ad = await parseAdvertisement(response);
    if (ad.head || ad.refs.length) throw fail("remote_already_exists", "Choose an empty GitHub repository.", 409);
  }
  return { repoId: repo.id, fullName, approval };
}

async function transfer(env: CloudEnv, row: HostedRow, github: Github, target: Awaited<ReturnType<typeof prepareTarget>>) {
  const repo = await artifacts(env)!.get(row.slug);
  try {
    const refs = publishableRefs(await advertisedRefs(env, row, repo));
    const main = "refs/heads/" + row.default_branch;
    if (!refs.has(main)) throw fail("publish_no_branch", "Commit to the default branch before publishing.", 409);
    // Send the default branch first when GitHub chooses HEAD for the first push.
    const names = [main, ...[...refs.keys()].filter((name) => name !== main)];
    const commands = names.map((name, i) =>
      packet("0".repeat(40) + " " + refs.get(name) + " " + name + (i ? "" : "\0report-status") + "\n"));
    const prefix = encoder.encode(commands.join("") + "0000");
    const verifiedRefs = Object.fromEntries(refs);
    // Bound both the command packet list and the move's D1 verification record.
    if (prefix.length > 1024 * 1024 || encoder.encode(JSON.stringify(verifiedRefs)).length > 90_000) throw tooLarge();
    const pack = await fetchArtifactsPack(env, row, repo, refs);
    const body = pack.stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      start(controller) { controller.enqueue(prefix); },
    }));
    const pending = new Set(names);
    try {
      const response = await githubGit(github, target.fullName, body);
      if (pack.oversized()) throw tooLarge();
      if (response.status === 403) throw target.approval();
      const status = await gitPackets(response);
      if (status.shift() !== "unpack ok" || status.pop() !== ""
        || status.some((line) => !line.startsWith("ok ") || !pending.delete(line.slice(3))) || pending.size) {
        throw fail("github_push_rejected", "GitHub rejected the push. Check branch rules and write access.", 409);
      }
    } catch (error) {
      if (pack.oversized()) throw tooLarge();
      throw error;
    }
    const remote = await parseAdvertisement(await githubGit(github, target.fullName));
    const actual = new Map(remote.refs.map((ref) => [ref.name, ref.hash]));
    if (names.some((name) => actual.get(name) !== refs.get(name))) throw unavailable();
    return {
      verifiedRefs,
      pushedBranches: names.filter((name) => name.startsWith("refs/heads/")).map((name) => name.slice(11)),
      pushedTags: names.filter((name) => name.startsWith("refs/tags/")).map((name) => name.slice(10)),
    };
  } finally { repo[Symbol.dispose]?.(); }
}

export async function publishDirect(env: CloudEnv, request: Request, row: HostedRow,
  body: Record<string, unknown>, waitUntil?: CloudWaitUntil) {
  const { user_id: userId, project_id: id } = row;
  const { name, owner, isPrivate, description = "" } = body;
  if (typeof name !== "string" || !/^[a-zA-Z0-9_.-]{1,100}$/.test(name) || /^\.{1,2}$|\.git$/i.test(name)
    || (owner !== undefined && (typeof owner !== "string" || !ownerPattern.test(owner)))
    || typeof isPrivate !== "boolean" || typeof description !== "string" || [...description.trim()].length > 350
    || /\p{Cc}/u.test(description.trim())) {
    return fail("bad_request", "Check the GitHub owner, repository name, visibility and description.", 400);
  }
  const moveId = "direct:" + crypto.randomUUID();
  const step = (action: Extract<HostedAction, `publish/${string}`>, fields?: object) =>
    publishMove(env, request, userId, id, action, { moveId, ...fields }, Date.now(), false, waitUntil, moveId);
  let started = false;
  try {
    const runtime = await githubAppRuntime(env);
    if (!runtime) return fail("github_app_not_configured", "GitHub is unavailable.", 503);
    const auth = await serveToken(runtime, userId, { rejectedSha256: null });
    if (auth.kind === "not_connected" || auth.kind === "needs_reauth") return connect();
    if (auth.kind !== "token") return fail("github_unavailable", "GitHub is reconnecting. Try again shortly.", 503);
    const github = { apiBase: runtime.config.apiBase, webBase: runtime.config.webBase,
      login: auth.token.githubLogin, token: auth.token.accessToken };
    const targetOwner = owner ?? github.login;
    if (!ownerPattern.test(targetOwner)) return connect();
    // A lost D1 acknowledgement may hide a successful insert. Cleanup is
    // scoped to our unique move ID even when start throws.
    started = true;
    const start = await step("publish/start", { targetOwner, targetName: name, targetPrivate: isPrivate });
    if (!start.ok) {
      started = false;
      return start;
    }
    const target = await prepareTarget(github, { owner: targetOwner, name, isPrivate, description: description.trim() });
    const frozen = await step("publish/freeze");
    if (!frozen.ok) return frozen;
    const { verifiedRefs, pushedBranches, pushedTags } = await transfer(env, row, github, target);
    const switched = await step("publish/switch", { targetRepoId: target.repoId, verifiedRefs });
    if (!switched.ok) return switched;
    started = false;
    const { project, cursor } = await switched.json() as AccountProjectMetadataResponse;
    const htmlUrl = "https://github.com/" + target.fullName;
    return json({ ok: true, state: "pushed", owner: targetOwner, name, fullName: target.fullName, repoId: target.repoId,
      htmlUrl, cloneUrl: htmlUrl + ".git", isPrivate, defaultBranch: row.default_branch, pushedBranches, pushedTags, project, cursor });
  } catch (error) {
    return error instanceof Response ? error : unavailable();
  } finally {
    if (started) {
      const aborted = await step("publish/abort").catch(() => null);
      if (!aborted?.ok) await step("publish/abort");
    }
  }
}
