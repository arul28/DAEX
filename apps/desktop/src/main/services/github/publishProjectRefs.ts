import { randomUUID } from "node:crypto";
import { resolveTrustedAccountDirectoryBaseUrl } from "../../../shared/accountDirectory";
import { daexGitCredentialConfigKeys, daexGitHostFromRef, type CodeHostRef } from "../../../shared/codeHost";
import { redactGitOutput } from "../../utils/redaction";
import { runGit } from "../git/git";
import { gitPushError } from "../git/gitPushFailure";
import { invalidateRepoTransportCache, runGitWithGithubAuthFallback } from "../git/gitTransportAuth";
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
  const result = await response.json() as { moveId?: string; state?: string; ok?: boolean };
  if (step === "confirm-computer") {
    if (result?.ok !== true) throw new Error("Computer confirmation failed.");
  } else if (!result || typeof result.moveId !== "string" || !result.moveId.trim()
    || (step !== "start" && result.moveId !== body.moveId)
    || !(step === "start" ? ["checking", "frozen"].includes(result.state ?? "")
      : result.state === ({ freeze: "frozen", switch: "switched", abort: "aborted" } as const)[step])) {
    throw new Error(`The account did not acknowledge publish/${step}.`);
  }
  return result.moveId;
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

async function copyRefs(options: PublishOptions, staging: string) {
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
  const local = await readRefs("refs/");
  const updates: string[] = [];
  for (const [ref, sha] of local) {
    const remote = expected.get(ref);
    if (remote === sha) continue;
    if (remote) {
      const ancestor = async (a: string, b: string) => {
        const result = await runGit(["merge-base", "--is-ancestor", a, b], opts);
        if (result.exitCode !== 0 && result.exitCode !== 1) throw new Error(`Cannot compare ${ref}.`);
        return result.exitCode === 0;
      };
      const branch = ref.startsWith("refs/heads/");
      if (branch && await ancestor(sha, remote)) continue;
      if (!branch || !await ancestor(remote, sha)) throw new Error(`Resolve divergent ${ref} before publishing.`);
    }
    updates.push(`update ${staging}${ref.slice(5)} ${sha}`);
    expected.set(ref, sha);
  }
  if (updates.length) {
    const result = await runGit(["update-ref", "--stdin"], { ...opts, stdin: updates.join("\n") + "\n" });
    if (result.exitCode !== 0) throw new Error("Failed to stage the branches and tags for GitHub.");
  }
  if (expected.size) {
    const push = await runGitWithGithubAuthFallback(["push", "--atomic", "--no-follow-tags", target.cloneUrl,
      `${staging}heads/*:refs/heads/*`, `${staging}tags/*:refs/tags/*`], { ...opts, timeoutMs: 300_000 });
    if (push.exitCode !== 0) throw gitPushError(push.stderr.trim(), { prefix: "Failed to copy branches and tags to GitHub:" });
    const verify = await runGitWithGithubAuthFallback(["ls-remote", "--refs", "--heads", "--tags", target.cloneUrl], opts);
    if (verify.exitCode !== 0 || verify.stdoutTruncated) throw new Error("Could not verify the GitHub repository.");
    const actual = parseRefs(verify.stdout);
    for (const [ref, sha] of expected) {
      if (actual.get(ref) !== sha) throw new Error(`GitHub verification failed for ${ref}.`);
    }
  }
  const latest = await readRefs("refs/");
  if (local.size !== latest.size || [...local].some(([ref, sha]) => latest.get(ref) !== sha)) {
    throw new Error("Local branches or tags changed during publishing. Check the repository before retrying.");
  }
  return Object.fromEntries(expected);
}

export async function publishProjectRefs(options: PublishOptions): Promise<"pushed" | "remote_added"> {
  const { projectRoot: cwd, target, origin, accountProjectId, logger } = options;
  const hosted = origin?.kind === "daex";
  if (hosted && !accountProjectId) throw new Error("Refresh the DAEX project before publishing.");
  const staging = `refs/daex-publish-src/${randomUUID()}/`;
  const opts = { cwd, timeoutMs: 15_000 };
  let moveId: string | undefined;
  let switched = false;
  try {
    if (accountProjectId) {
      if (!target.repoId) throw new Error("Could not verify the destination GitHub repository id.");
      moveId = await callAccountPublishEndpoint(options, "start", {
        targetOwner: target.owner, targetName: target.name, targetPrivate: target.isPrivate,
      });
      await callAccountPublishEndpoint(options, "freeze", { moveId });
    }
    const verifiedRefs = await copyRefs(options, staging);
    if (accountProjectId) {
      await callAccountPublishEndpoint(options, "switch", { moveId, targetRepoId: target.repoId, verifiedRefs });
      switched = true;
    }
    const update = await runGit(["remote", hosted ? "set-url" : "add", "origin", target.cloneUrl], opts);
    if (update.exitCode !== 0) throw new Error(`Could not update origin: ${redactGitOutput(update.stderr.trim())}`);
    if (hosted) {
      const keys = daexGitCredentialConfigKeys(daexGitHostFromRef(origin) ?? undefined);
      for (const key of [keys.useHttpPathKey, keys.interactiveKey, keys.helperKey]) {
        await runGit(["config", "--local", "--unset-all", key], opts).catch(() => undefined);
      }
    }
    await invalidateRepoTransportCache(cwd).catch(() => undefined);
    if (switched) {
      await callAccountPublishEndpoint(options, "confirm-computer", { moveId, machineKey: options.getMachineKey?.() })
        .catch(() => logger.warn("github.publish.confirm_computer_failed", { moveId }));
    }
    return Object.keys(verifiedRefs).length ? "pushed" : "remote_added";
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
