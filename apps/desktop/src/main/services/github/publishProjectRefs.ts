import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveTrustedAccountDirectoryBaseUrl } from "../../../shared/accountDirectory";
import { codedError } from "../../../shared/codedError";
import { containsSecretContent, forEachGitObject, isSecretFileName } from "../git/daexAutoSaveService";
import type { CodeHostRef } from "../../../shared/codeHost";
import { redactGitOutput } from "../../utils/redaction";
import { gitCommonDirFor, runGit } from "../git/git";
import { gitPushError } from "../git/gitPushFailure";
import { invalidateRepoTransportCache, runGitWithGithubAuthFallback, withRepositoryBarrier } from "../git/gitTransportAuth";
import { prepareHostedOriginSwitch, switchHostedOrigin } from "../projects/publishedOrigin";
import { daexRepoIdentityFromOrigin } from "../../../shared/accountProject";
import { getDefaultDaexGitTokenClient } from "../codeHosts/daexGitTokenClient";

type PublishOptions = {
  projectRoot: string;
  origin: CodeHostRef | null;
  accountProjectId: string | null;
  target: { owner: string; name: string; repoId?: number | null; cloneUrl: string; isPrivate: boolean };
  getAccountDirectoryBaseUrl?: (() => string | null | undefined) | null;
  getAccountAccessToken?: (() => Promise<string | null>) | null;
  getMachineKey?: (() => string | null | undefined) | null;
  fetchImpl?: typeof fetch;
  logger: { warn(event: string, data: Record<string, unknown>): void };
};

async function callAccountPublishEndpoint(options: PublishOptions,
  step: "start" | "freeze" | "switch" | "abort" | "confirm-computer", body: Record<string, unknown>) {
  const configured = options.getAccountDirectoryBaseUrl?.()?.trim();
  const base = configured && resolveTrustedAccountDirectoryBaseUrl(configured);
  const bearer = (await options.getAccountAccessToken?.())?.trim();
  const id = options.accountProjectId;
  if (!id || !base || !bearer) throw new Error("Sign in to your DAEX account before publishing.");
  const machineKey = options.getMachineKey?.()?.trim();
  const response = await (options.fetchImpl ?? fetch)(
    `${base.replace(/\/+$/, "")}/account/projects/${encodeURIComponent(id)}/publish/${step}`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json",
        ...(machineKey ? { "x-ade-machine-key": machineKey } : {}) },
      body: JSON.stringify(body),
    });
  if (!response.ok) throw new Error(`Account publish/${step} failed (${response.status}). Refresh the project and retry.`);
  const result = await response.json() as {
    moveId?: string; state?: string; ok?: boolean; targetRepoId?: number | null;
    sourceManifest?: Record<string, string>; privateSaveRefs?: string[]; retainedPrivateSaves?: string[];
  };
  if (step === "confirm-computer") {
    if (result?.ok !== true) throw new Error("Computer confirmation failed.");
  } else if (!result || typeof result.moveId !== "string" || !result.moveId.trim()
    || (step !== "start" && result.moveId !== body.moveId)
    || !(step === "start" ? ["checking", "frozen"].includes(result.state ?? "")
      : result.state === ({ freeze: "frozen", switch: "switched", abort: "aborted" } as const)[step])) {
    throw new Error(`The account did not acknowledge publish/${step}.`);
  }
  return result;
}

function parseRefs(output: string, prefix = "refs/") {
  const refs = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    const [sha, name] = line.split(/\s+/);
    if (!sha || !/^[0-9a-f]{40}$/.test(sha) || !name?.startsWith(prefix)) throw new Error("Invalid Git ref listing.");
    const ref = "refs/" + name.slice(prefix.length);
    if (!/^refs\/(heads|tags)\//.test(ref)) throw new Error("Unexpected Git ref during publish.");
    refs.set(ref, sha);
  }
  return refs;
}

/**
 * Names that can hold a secret but usually do not: committed defaults, public
 * certificates, Keynote files and npm settings. Their content decides.
 */
const CONTENT_DECIDES_NAME_PATTERN =
  /(?:^|\/)(?:\.env\.(?:development|dev|test|testing|ci|example|sample|template|dist|defaults?)|\.npmrc|debug\.keystore|[^/]*\.(?:key|pem|p8))$/i;
/** An npm password or token in the file itself, not a reference to a variable. */
const NPMRC_CREDENTIAL_PATTERN = /(?:_authToken|_auth|_password)\s*=\s*(?!\$\{|\s)\S/;

// Only inspect objects reachable from branches and tags. In particular a private
// save must never enter either the publish payload or the public preflight.
export async function checkPublishHistory(cwd: string, isPrivate: boolean, tips?: string[]) {
  const checked = async (args: string[], stdin?: string) => {
    const result = await runGit(args, { cwd, stdin, timeoutMs: 60_000, maxOutputBytes: 128 * 1024 * 1024 });
    if (result.exitCode !== 0 || result.stdoutTruncated) throw new Error("Could not inspect all outgoing Git objects. Retry publishing.");
    return result.stdout;
  };
  const revisions = tips ? ["--stdin"] : ["--branches", "--tags"];
  const revisionInput = tips ? tips.join("\n") + "\n" : undefined;
  const objects = await checked(["rev-list", "--objects", ...revisions], revisionInput);
  const ids: string[] = [];
  const pathById = new Map<string, string>();
  let blockedName: { id: string; file: string } | null = null;
  for (const line of objects.split("\n").filter(Boolean)) {
    if (!/^[a-f0-9]{40}(?: |$)/.test(line)) throw new Error("Invalid Git object listing.");
    const id = line.slice(0, 40);
    const file = line.slice(41);
    ids.push(id);
    pathById.set(id, file);
    if (isSecretFileName(file) && !CONTENT_DECIDES_NAME_PATTERN.test(file)) blockedName ??= { id, file };
  }
  if (!ids.length) return;
  /** The commit that added an object, as ` (commit abc1234)`. Empty when Git can't say (a change made in a merge). */
  const addedIn = async (id: string) => {
    const log = await runGit(["log", "--format=%h", "--find-object=" + id, ...revisions], {
      cwd, stdin: revisionInput, timeoutMs: 60_000, maxOutputBytes: 1024 * 1024,
    }).catch(() => null);
    const commit = log?.exitCode === 0 && !log.stdoutTruncated ? log.stdout.trim().split(/\r?\n/).at(-1) : "";
    return commit ? ` (commit ${commit})` : "";
  };
  const refuse = (message: string) => codedError(message, "secret_detected_public_publish");
  const info = await checked(["cat-file", "--batch-check"], ids.join("\n") + "\n");
  const lines = info.trimEnd().split("\n");
  if (lines.length !== ids.length) throw new Error("Incomplete Git object listing.");
  const typeById = new Map<string, string>();
  for (const [index, line] of lines.entries()) {
    const [id, type, size] = line.trim().split(" ");
    if (!id || id !== ids[index] || !type || !size || !/^\d+$/.test(size)) throw new Error("Cannot read outgoing Git object.");
    if (type === "blob" && Number(size) > 100 * 1024 * 1024) {
      throw codedError(`Remove '${pathById.get(id)}'${await addedIn(id)} from Git history before publishing. GitHub takes files up to 100 MB.`, "file_too_large_for_github");
    }
    // A key pasted in a commit or tag message is as public as one in a file.
    if (type !== "tree") typeById.set(id, type);
  }
  if (isPrivate) return;
  if (blockedName && typeById.get(blockedName.id) === "blob") {
    throw refuse(`'${blockedName.file}'${await addedIn(blockedName.id)} can hold a secret. Remove it from Git history, or publish to a private repository.`);
  }
  let found: string | null = null;
  await forEachGitObject(cwd, [...typeById.keys()], (id, content) => {
    if (found || content === "too_large") return;
    const text = content.toString("utf8");
    if (containsSecretContent(text) || (/(?:^|\/)\.npmrc$/i.test(pathById.get(id) ?? "") && NPMRC_CREDENTIAL_PATTERN.test(text))) found = id;
  }, { maxObjectBytes: 100 * 1024 * 1024 + 1, maxBatchBytes: 8 * 1024 * 1024 });
  if (found) {
    const type = typeById.get(found);
    const where = type === "blob" ? `'${pathById.get(found)}'${await addedIn(found)}`
      : `The message of ${type} ${String(found).slice(0, 7)}`;
    throw refuse(`${where} contains a secret. Remove it from Git history and replace the key before you publish publicly.`);
  }
}

/**
 * What an interrupted publish sent to GitHub, so a retry can tell its own
 * branches from those of a repository that is in use. `sent` holds
 * `<ref> <commit>` for each push that was started, not only a finished one.
 */
type PendingPublish = { target: string; sent: string[] };

async function pendingPublishPath(cwd: string): Promise<string> {
  const commonDir = await gitCommonDirFor(cwd);
  if (!commonDir) throw new Error("Could not find this project's Git folder.");
  return path.join(commonDir, "daex-pending-publish.json");
}

async function readPendingPublish(cwd: string, target: string): Promise<Set<string> | null> {
  try {
    const saved = JSON.parse(await fs.promises.readFile(await pendingPublishPath(cwd), "utf8")) as Partial<PendingPublish>;
    return saved?.target === target && Array.isArray(saved.sent) ? new Set(saved.sent.map(String)) : null;
  } catch {
    return null;
  }
}

async function writePendingPublish(cwd: string, pending: PendingPublish): Promise<void> {
  try {
    await fs.promises.writeFile(await pendingPublishPath(cwd), JSON.stringify(pending) + "\n", { mode: 0o600 });
  } catch (cause) {
    throw new Error("Could not record a resumable publish. Check the permissions of the .git folder.", { cause });
  }
}

async function copyRefs(options: PublishOptions, staging: string, manifest?: Record<string, string>) {
  const { projectRoot: cwd, target, origin } = options;
  const opts = { cwd, timeoutMs: 60_000, maxOutputBytes: 32 * 1024 * 1024 };
  if (origin?.kind === "daex") {
    // Freeze revoked all write credentials, including ones cached for reads.
    getDefaultDaexGitTokenClient()?.invalidateSlug(origin.stableId!);
    const fetched = await runGitWithGithubAuthFallback(["fetch", "--no-tags", "--no-write-fetch-head", "origin",
      `refs/heads/*:${staging}heads/*`, `refs/tags/*:${staging}tags/*`], opts);
    if (fetched.exitCode !== 0) throw new Error("Could not fetch the frozen DAEX repository. Retry publishing.");
  }
  const readRefs = async (prefix: string) => {
    const result = await runGit(["for-each-ref", "--format=%(objectname) %(refname)", prefix + "heads", prefix + "tags"], opts);
    if (result.exitCode !== 0 || result.stdoutTruncated) throw new Error("Could not enumerate all branches and tags.");
    return parseRefs(result.stdout, prefix);
  };
  const expected = await readRefs(staging);
  if (manifest && (Object.keys(manifest).length !== expected.size
    || Object.entries(manifest).some(([ref, oid]) => expected.get(ref) !== oid))) {
    throw new Error("The frozen source does not match the fetched branches and tags. Retry publishing.");
  }
  /** Null when Git can't compare them, for example when a commit is not here. */
  const isAncestor = async (a: string, b: string) => {
    const result = await runGit(["merge-base", "--is-ancestor", a, b], opts);
    return result.exitCode === 0 ? true : result.exitCode === 1 ? false : null;
  };
  const fastForwardedFrom: Record<string, string> = {};
  const local = await readRefs("refs/");
  for (const [ref, sha] of local) {
    const remote = expected.get(ref);
    if (remote === sha) continue;
    if (remote) {
      const ancestor = async (a: string, b: string) => {
        const answer = await isAncestor(a, b);
        if (answer === null) throw new Error(`Cannot compare ${ref}.`);
        return answer;
      };
      const branch = ref.startsWith("refs/heads/");
      if (branch && await ancestor(sha, remote)) continue;
      if (!branch || !await ancestor(remote, sha)) throw new Error(`Resolve divergent ${ref} before publishing.`);
      fastForwardedFrom[ref] = remote;
    }
    expected.set(ref, sha);
  }
  if (!expected.size && options.accountProjectId) throw new Error("Commit your project before publishing.");
  if (expected.size && !target.isPrivate) await checkPublishHistory(cwd, false, [...new Set(expected.values())]);
  const advertised = async () => {
    const result = await runGitWithGithubAuthFallback(["ls-remote", "--refs", "--heads", "--tags", target.cloneUrl], opts);
    if (result.exitCode !== 0 || result.stdoutTruncated) throw new Error("Could not verify the GitHub repository.");
    return parseRefs(result.stdout);
  };
  const actual = await advertised();
  // A durable record distinguishes our own interrupted transfer from an
  // unrelated, nonempty repository (including a new repo under the same name).
  // It names the target only: this project's branches can move on before the retry.
  const fingerprint = target.repoId ? createHash("sha256").update(JSON.stringify([
    options.accountProjectId, target.repoId, target.cloneUrl, target.isPrivate,
  ])).digest("hex") : null;
  const sent = (fingerprint ? await readPendingPublish(cwd, fingerprint) : null) ?? new Set<string>();
  if (actual.size) {
    const taken = () => codedError("The GitHub repository already contains branches or tags. Choose an empty repository.", "repo_name_taken");
    if (!sent.size) throw taken();
    for (const [ref, sha] of actual) {
      const wanted = expected.get(ref);
      const ours = sent.has(ref + " " + sha);
      if (wanted === sha) continue;
      // Sent before, and deleted here since: it stays on GitHub.
      if (!wanted && ours) expected.set(ref, sha);
      else if (!wanted || (!ours && !(ref.startsWith("refs/heads/") && await isAncestor(sha, wanted)))) throw taken();
    }
  }
  const missing = [...expected].filter(([ref, sha]) => actual.get(ref) !== sha);
  if (missing.length) {
    if (fingerprint) {
      for (const [ref, sha] of missing) sent.add(ref + " " + sha);
      await writePendingPublish(cwd, { target: fingerprint, sent: [...sent] });
    }
    // The leases protect against a concurrent initializer. Explicit OIDs
    // keep the push identical to the preflight even if another ref appears.
    const push = (atomic: boolean) => runGitWithGithubAuthFallback([
      "push", ...(atomic ? ["--atomic"] : []), "--no-follow-tags",
      ...missing.map(([ref]) => "--force-with-lease=" + ref + ":" + (actual.get(ref) ?? "")), target.cloneUrl,
      ...missing.map(([ref, sha]) => sha + ":" + ref),
    ], { ...opts, timeoutMs: 300_000 });
    let result = await push(true);
    if (result.exitCode !== 0 && /does not support (?:--)?atomic push|atomic push (?:is )?not supported/i.test(result.stderr)) {
      result = await push(false);
    }
    if (result.exitCode !== 0) throw gitPushError(result.stderr.trim(), { prefix: "Failed to copy branches and tags to GitHub:" });
    const verified = await advertised();
    if (verified.size !== expected.size || [...expected].some(([ref, sha]) => verified.get(ref) !== sha)) {
      throw new Error("GitHub verification failed. Retry with the same repository.");
    }
  }
  // A branch made meanwhile (a new lane) is not part of this publish. It stays local.
  const latest = await readRefs("refs/");
  if ([...local].some(([ref, sha]) => latest.get(ref) !== sha)) {
    throw new Error("Local branches or tags changed during publishing. Check the repository before retrying.");
  }
  return { verifiedRefs: Object.fromEntries(expected), fastForwardedFrom };
}

export function publishProjectRefs(options: PublishOptions) {
  return withRepositoryBarrier(options.projectRoot, () => publishLocked(options));
}

async function publishLocked(options: PublishOptions) {
  const { projectRoot: cwd, target, origin, accountProjectId, logger } = options;
  const hosted = origin?.kind === "daex";
  if (hosted && !accountProjectId) throw new Error("Refresh the DAEX project before publishing.");
  const hostedCloneUrl = hosted ? daexRepoIdentityFromOrigin(origin.repoKey)?.cloneUrl : null;
  if (hosted && !hostedCloneUrl) throw new Error("Cannot verify the original DAEX repository.");
  // Before the freeze: remotes that can't be switched must stop the publish while the project still syncs.
  if (hostedCloneUrl) await prepareHostedOriginSwitch(cwd, hostedCloneUrl);
  const staging = `refs/daex-publish-src/${randomUUID()}/`;
  const opts = { cwd, timeoutMs: 15_000 };
  let moveId: string | undefined;
  let switched = false;
  let manifest: Record<string, string> | undefined;
  let retainedPrivateSaves: string[] = [];
  try {
    if (accountProjectId) {
      if (!target.repoId) throw new Error("Could not verify the destination GitHub repository id.");
      const start = await callAccountPublishEndpoint(options, "start", {
        targetOwner: target.owner, targetName: target.name, targetPrivate: target.isPrivate,
      });
      moveId = start.moveId;
      if (start.targetRepoId && start.targetRepoId !== target.repoId) throw new Error("The destination repository has changed.");
      const freeze = await callAccountPublishEndpoint(options, "freeze", { moveId });
      manifest = freeze.sourceManifest;
      retainedPrivateSaves = freeze.retainedPrivateSaves ?? freeze.privateSaveRefs ?? [];
    }
    const { verifiedRefs, fastForwardedFrom } = await copyRefs(options, staging, manifest);
    const [dirty, saves] = await Promise.all([
      runGit(["status", "--porcelain", "-z"], opts),
      runGit(["for-each-ref", "--format=%(refname)", "refs/daex/save", "refs/daex/local-save"], opts),
    ]);
    if (accountProjectId) {
      const result = await callAccountPublishEndpoint(options, "switch", {
        moveId, targetRepoId: target.repoId, verifiedRefs, fastForwardedFrom,
      });
      if (result.retainedPrivateSaves?.length) retainedPrivateSaves = result.retainedPrivateSaves;
      switched = true;
    }
    if (hostedCloneUrl) {
      await switchHostedOrigin(cwd, hostedCloneUrl, target.cloneUrl);
    } else {
      const update = await runGit(["remote", "add", "origin", target.cloneUrl], opts);
      if (update.exitCode !== 0) throw new Error("Could not update origin: " + redactGitOutput(update.stderr.trim()));
      await invalidateRepoTransportCache(cwd);
    }
    if (target.repoId) await fs.promises.rm(await pendingPublishPath(cwd), { force: true }).catch(() => undefined);
    if (switched) {
      await callAccountPublishEndpoint(options, "confirm-computer", { moveId, machineKey: options.getMachineKey?.() })
        .catch(() => logger.warn("github.publish.confirm_computer_failed", { moveId }));
    }
    const state = Object.keys(verifiedRefs).length ? "pushed" as const : "remote_added" as const;
    return {
      state,
      ...(retainedPrivateSaves.length ? { retainedPrivateSaves } : {}),
      ...(dirty.stdout || saves.stdout || retainedPrivateSaves.length ? {
        recoveryNote: "Uncommitted changes stay on this computer. Private autosaves remain available for recovery and were not pushed to GitHub.",
      } : {}),
    };
  } catch (error) {
    if (moveId && !switched) await callAccountPublishEndpoint(options, "abort", { moveId })
      .catch(() => logger.warn("github.publish.abort_failed", { moveId }));
    throw error;
  } finally {
    const refs = await runGit(["for-each-ref", "--format=delete %(refname)", staging], { ...opts, maxOutputBytes: 32 * 1024 * 1024 }).catch(() => null);
    if (refs?.exitCode === 0 && !refs.stdoutTruncated && refs.stdout) {
      await runGit(["update-ref", "--stdin"], { ...opts, stdin: refs.stdout }).catch(() => undefined);
    }
  }
}
