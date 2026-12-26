import { appGrantAllowsCapability, appInstallationGrantForOwner } from "../../../desktop/src/shared/github/githubAppGrant";
import { GITHUB_APP_INSTALL_URL } from "../../../desktop/src/shared/github/githubAppIdentity";
import type { AccountProjectMetadataResponse } from "../accountProjects/contract";
import type { CloudWaitUntil } from "../cloud/analytics";
import { fail, json } from "../cloud/http";
import { reportCloudFailure, type CloudEnv } from "../cloud/store";
import { githubAppRuntime, serveToken } from "../githubApp/grants";
import { discardBody, readBoundedBytes } from "../sinkUtils";
import { artifacts } from "./binding";
import type { HostedAction } from "./contract";
import { gitPackets, parseAdvertisement, readUpstream } from "./gitProxy";
import { githubGit, inventory, isManifest, tooLarge, type Github, type Manifest } from "./manifest";
import { latestMove, publishMove } from "./publishMove";
import type { HostedRow } from "./tokens";

const encoder = new TextEncoder();
let publishing = false;
const MAX_PACK = 40 * 1024 * 1024;
function packet(line: string) {
  const size = encoder.encode(line).byteLength + 4;
  if (size > 65520) throw tooLarge();
  return size.toString(16).padStart(4, "0") + line;
}

// Preflight even chunked responses before creating a GitHub repository.
// Keep bounded chunks and stream them once without allocating a second pack.
async function preflight(env: CloudEnv, row: HostedRow, refs: Manifest) {
  // Preflight can precede the destination advertisement. Use portable REF_DELTA.
  const wants = [...new Set(Object.values(refs))].map((oid) => packet("want " + oid + "\n"));
  const repo = await artifacts(env)!.get(row.slug);
  try {
    const response = await readUpstream(env, row, repo, "git-upload-pack", wants.join("") + "00000009done\n");
    if (response.status !== 200) discardBody(response);
    if (response.status === 413) throw tooLarge();
    if (response.status !== 200 || !response.body) throw unavailable();
    const reader = response.body.getReader();
    const prefix = encoder.encode("0008NAK\nPACK");
    const chunks: Uint8Array[] = [];
    let received = 0;
    try {
      if (Number(response.headers.get("content-length")) > MAX_PACK + 8) throw tooLarge();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const start = received;
        received += value.length;
        if (received > MAX_PACK + 8) throw tooLarge();
        for (let i = start; i < Math.min(received, prefix.length); i++) {
          if (value[i - start] !== prefix[i]) throw unavailable();
        }
        if (received > 8) chunks.push(value.subarray(Math.max(0, 8 - start)));
      }
      if (received < 40) throw unavailable();
      return chunks;
    } finally { void reader.cancel().catch(() => {}); }
  } finally { repo[Symbol.dispose]?.(); }
}

type Target = { owner: string; name: string; description: string; isPrivate: boolean; existing: boolean };
const ownerPattern = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;
const connect = () => fail("github_not_connected", "Connect GitHub again to publish this project.", 403);
const unavailable = () => fail("publish_direct_failed", "Could not verify the transfer to GitHub. Check the repository and try again.", 502);

async function api(github: Github, path: string, body?: object) {
  const response = await fetch(github.apiBase + path, {
    method: body ? "POST" : "GET", redirect: "manual", signal: AbortSignal.timeout(15_000),
    headers: { authorization: "Bearer " + github.token, "user-agent": "DAEX", "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) discardBody(response);
  if (response.status === 401) throw connect();
  if (response.status === 429 || (response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0"
    || response.headers.has("retry-after")))) throw fail("github_rate_limited", "GitHub is busy. Try again later.", 429);
  if (response.status >= 500) throw unavailable();
  if (!response.ok) return { status: response.status, data: null };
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

async function prepareTarget(github: Github, { owner, name, description, isPrivate, existing: useExisting }: Target) {
  const grant = useExisting ? null : await installation(github, owner);
  const approval = () => fail("github_app_repo_create_needs_approval",
    "Approve repository creation on GitHub or create an empty repository and retry.", 403, {
      manageUrl: grant?.manageUrl ?? (grant?.installed === false
        ? GITHUB_APP_INSTALL_URL : "https://github.com/settings/installations"),
      githubNewUrl: "https://github.com/new?name=" + encodeURIComponent(name),
    });
  const fullName = owner + "/" + name;
  const endpoint = owner.toLowerCase() === github.login.toLowerCase() ? "/user/repos" : "/orgs/" + owner + "/repos";
  const created = !useExisting && appGrantAllowsCapability(grant, "repo-create")
    ? await api(github, endpoint, { name, description, private: isPrivate, auto_init: false })
    : null;
  if (!useExisting && (!created || created.status === 403)) throw approval();
  if (created?.status === 422) throw fail("repo_name_taken",
    "Choose another name or explicitly select an existing empty GitHub repository.", 409);
  if (created && created.status !== 201) throw unavailable();
  const result = created ?? await api(github, "/repos/" + fullName);
  if (useExisting && result.status !== 200) throw approval();
  const repo = result.data;
  const login = (repo?.owner as { login?: string })?.login;
  if (!repo || typeof repo.id !== "number" || !Number.isSafeInteger(repo.id) || repo.id <= 0
    || typeof login !== "string" || login.toLowerCase() !== owner.toLowerCase()
    || typeof repo.name !== "string" || repo.name.toLowerCase() !== name.toLowerCase()) throw unavailable();
  if (repo.private !== isPrivate) throw fail("github_visibility_mismatch", "Choose a repository with the requested visibility.", 409);
  if (useExisting && (repo.permissions as { push?: boolean })?.push === false) throw approval();
  return { repoId: repo.id, fullName, approval };
}

const conflict = () => fail("publish_conflict", "The source or destination changed. Refresh the project and retry.", 409);

async function phase(env: CloudEnv, moveId: string, repoId: number, next: "pushing" | "switching") {
  const now = Date.now();
  const [, updated] = await env.DB.batch([
    env.DB.prepare(`update daex_hosted_repo_publish_moves set target_github_repo_id = ?, updated_at = ?
      where move_id = ? and state = 'frozen' and frozen_at > ? and (target_github_repo_id is null or target_github_repo_id = ?)`)
      .bind(repoId, now, moveId, now - 900_000, repoId),
    env.DB.prepare("update daex_hosted_publish_manifests set transfer_phase = ? where move_id = ? and changes() = 1")
      .bind(next, moveId),
  ]);
  if (!updated.meta.changes) throw conflict();
}

async function transfer(env: CloudEnv, moveId: string, github: Github, target: Awaited<ReturnType<typeof prepareTarget>>,
  refs: Manifest, names: string[], pack: (() => Promise<Uint8Array[]>) | null, resume: boolean) {
  const response = await githubGit(github, target.fullName, "git-receive-pack");
  if (response.status === 403) { discardBody(response); throw target.approval(); }
  const ad = await parseAdvertisement(response, "git-receive-pack");
  const remote = new Map(ad.refs.map(({ name, hash }) => [name, hash]));
  if (ad.head || ad.refs.length) {
    if (!resume) throw fail("destination_not_empty",
      "Choose an empty GitHub repository with no README, commits, branches or tags.", 409);
    if (remote.size !== ad.refs.length || ad.refs.some(({ name, hash }) => refs[name] !== hash)
      || (ad.head && !ad.refs.some(({ hash }) => hash === ad.head!.hash))) throw conflict();
  }
  const missing = names.filter((name) => !remote.has(name));
  if (!missing.length) return;
  if (!pack) throw conflict();
  const chunks = await pack();
  const capabilities = ["report-status", "atomic", "ofs-delta"].filter((cap) => ad.capabilities?.includes(cap));
  const commands = missing.map((name, i) =>
    packet("0".repeat(40) + " " + refs[name] + " " + name + (i ? "" : "\0" + capabilities.join(" ")) + "\n"));
  await phase(env, moveId, target.repoId, "pushing");
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(encoder.encode(commands.join("") + "0000")); },
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  });
  const result = await githubGit(github, target.fullName, "git-receive-pack", body);
  if (result.status === 403) { discardBody(result); throw target.approval(); }
  if (!capabilities.includes("report-status")) {
    // Without a status report, require EOF and rely on switch's independent ref verification.
    const read = await readBoundedBytes(result, 1024 * 1024);
    if (!read.ok || result.status !== 200 || read.bytes.length) throw unavailable();
    return;
  }
  const status = await gitPackets(result);
  const pending = new Set(missing);
  if (status.shift() !== "unpack ok" || status.pop() !== ""
    || status.some((line) => !line.startsWith("ok ") || !pending.delete(line.slice(3))) || pending.size) {
    throw fail("github_push_rejected", "GitHub rejected the push. Check branch rules and write access.", 409);
  }
}

export async function publishDirect(env: CloudEnv, request: Request, row: HostedRow,
  body: Record<string, unknown>, waitUntil?: CloudWaitUntil) {
  const { user_id: userId, project_id: id } = row;
  const { name, owner, isPrivate, description = "", existingEmptyRepo = false, resumeMoveId } = body;
  if (typeof name !== "string" || !/^[a-zA-Z0-9_.-]{1,100}$/.test(name) || /^\.{1,2}$|\.git$/i.test(name)
    || (owner !== undefined && (typeof owner !== "string" || !ownerPattern.test(owner)))
    || typeof existingEmptyRepo !== "boolean" || (resumeMoveId !== undefined && typeof resumeMoveId !== "string")
    || typeof isPrivate !== "boolean" || typeof description !== "string" || [...description.trim()].length > 350
    || /\p{Cc}/u.test(description.trim())) {
    return fail("bad_request", "Check the GitHub owner, repository name, visibility and description.", 400);
  }
  if (!isPrivate) return fail("public_publish_requires_desktop",
    "Publishing a public repository requires DAEX Desktop so full commit history can be scanned for secrets. You can publish privately from here and change visibility later.", 422);
  if (publishing) {
    const busy = fail("publish_busy", "Another publish is finishing. Try again in a few seconds.", 503);
    busy.headers.set("Retry-After", "5");
    return busy;
  }
  let moveId = "direct:" + crypto.randomUUID();
  const step = (action: Extract<HostedAction, `publish/${string}`>, fields?: object) =>
    publishMove(env, request, userId, id, action, { moveId, ...fields }, Date.now(), false, waitUntil, moveId);
  let started = false;
  publishing = true;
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
    const prior = await latestMove(env, userId, id);
    const fullName = targetOwner + "/" + name;
    const matching = prior?.moveId.startsWith("direct:") && prior.targetPrivate === isPrivate
      && (prior.targetOwner + "/" + prior.targetName).toLowerCase() === fullName.toLowerCase() ? prior : null;
    // A later failed preflight must not erase a prior lost acknowledgement.
    const previous = row.state === "active" ? await env.DB.prepare(`select target_github_repo_id as repoId, source_manifest_json
      from daex_hosted_repo_publish_moves m left join daex_hosted_publish_manifests using(move_id) where project_id = ? and user_id = ? and state = 'aborted'
        and move_id like 'direct:%' and target_github_repo_id is not null
        and target_owner = ? collate nocase and target_name = ? collate nocase and target_private = ?
        and (? is null or move_id = ?) order by created_at desc, m.rowid desc limit 1`)
      .bind(id, userId, targetOwner, name, Number(isPrivate), resumeMoveId ?? null, resumeMoveId ?? null)
      .first<{ repoId: number; source_manifest_json: string | null }>() : null;
    if (resumeMoveId !== undefined && !previous && resumeMoveId !== matching?.moveId) return conflict();
    // Never abort another request's freeze. Only an explicit resume can
    // send missing refs under an existing move, with zero-old-OID leases.
    const inFlight = row.state !== "active";
    let verifiedRefs: Manifest;
    if (inFlight) {
      if (!matching?.targetRepoId || !matching.sourceManifest || !["frozen", "switched"].includes(matching.state)) return conflict();
      moveId = matching.moveId;
      verifiedRefs = matching.sourceManifest;
    } else {
      started = true;
      const start = await step("publish/start", { targetOwner, targetName: name, targetPrivate: isPrivate });
      if (!start.ok) return start;
      discardBody(start);
      const frozen = await step("publish/freeze");
      if (!frozen.ok) return frozen;
      verifiedRefs = (await frozen.json() as { sourceManifest: Manifest }).sourceManifest;
    }
    const main = "refs/heads/" + row.default_branch;
    if (!verifiedRefs[main]) throw fail("publish_no_branch", "Commit to the default branch before publishing.", 409);
    const names = [main, ...Object.keys(verifiedRefs).filter((ref) => ref !== main)];
    if (names.some((ref) => encoder.encode(ref).length + 128 > 65520)) throw tooLarge();
    const priorId = inFlight ? matching?.targetRepoId : previous?.repoId;
    if (previous) {
      const original = previous.source_manifest_json && JSON.parse(previous.source_manifest_json);
      if (!isManifest(original) || Object.keys(original).length !== names.length
        || names.some((name) => original[name] !== verifiedRefs[name])) throw conflict();
    }
    const existing = existingEmptyRepo || !!priorId;
    const readPack = () => preflight(env, row, verifiedRefs);
    // A new destination requires size proof first. For an existing one, a
    // completed upload can converge without another download from Artifacts.
    const checked = existing ? null : await readPack();
    const target = await prepareTarget(github, { owner: targetOwner, name, isPrivate, description: description.trim(), existing });
    if (priorId && target.repoId !== priorId) throw conflict();
    if (matching?.state !== "switched") {
      const pack = async () => {
        if (inFlight) {
          const { source } = await inventory(env, userId, id, true);
          if (Object.keys(source).length !== names.length || names.some((name) => source[name] !== verifiedRefs[name])) throw conflict();
        }
        return checked ?? readPack();
      };
      await transfer(env, moveId, github, target, verifiedRefs, names, inFlight && resumeMoveId !== moveId ? null : pack, !!priorId);
      await phase(env, moveId, target.repoId, "switching");
    }
    const switched = await step("publish/switch", { targetRepoId: target.repoId, verifiedRefs });
    if (!switched.ok) return switched;
    started = false;
    const { project, cursor, retainedPrivateSaves } = await switched.json() as AccountProjectMetadataResponse & { retainedPrivateSaves: string[] };
    const htmlUrl = "https://github.com/" + fullName;
    return json({ ok: true, state: "pushed", moveId, owner: targetOwner, name, fullName, repoId: target.repoId,
      htmlUrl, cloneUrl: htmlUrl + ".git", isPrivate, defaultBranch: row.default_branch, retainedPrivateSaves,
      pushedBranches: names.filter((ref) => ref.startsWith("refs/heads/")).map((ref) => ref.slice(11)),
      pushedTags: names.filter((ref) => ref.startsWith("refs/tags/")).map((ref) => ref.slice(10)), project, cursor });
  } catch (error) {
    if (error instanceof RangeError) return tooLarge();
    if (!(error instanceof Response) || error.status >= 500) {
      reportCloudFailure("artifacts.publish_direct_failed", { surface: "worker", component: "publish-direct" }, "artifacts");
    }
    return error instanceof Response ? error : unavailable();
  } finally {
    try {
      if (started) {
        const abort = await step("publish/abort");
        if (abort.status >= 500) reportCloudFailure("artifacts.publish_abort_failed", { status: abort.status }, "artifacts");
        discardBody(abort);
      }
    } catch {
      reportCloudFailure("artifacts.publish_abort_failed", { surface: "worker", component: "publish-direct" }, "artifacts");
    } finally { publishing = false; }
  }
}
