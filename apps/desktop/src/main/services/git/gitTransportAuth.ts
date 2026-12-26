import { DAEX_GIT_HOSTS } from "../../../shared/codeHost";
import fs from "node:fs";
import path from "node:path";
import { pathKey } from "../shared/pathCompare";
import { GIT_ENGLISH_MESSAGES_ENV, GIT_HEADLESS_PROMPT_ENV } from "./gitReadEnv";
import type { GitHubGitTransportStatus } from "../../../shared/types";
import type { Logger } from "../logging/logger";
import { gitCommonDirFor, gitStdoutOrThrow, runGit, runGitOrThrow, type GitRunOptions, type GitRunResult } from "./git";
import { codeHostCredentialGitEnv, codeHostRegistry } from "../codeHosts/codeHostRegistry";
import { createGithubCodeHostDriver } from "../codeHosts/githubCodeHostDriver";
import { createDaexCodeHostDriver } from "../codeHosts/daexCodeHostDriver";
import { getDefaultDaexGitTokenClient } from "../codeHosts/daexGitTokenClient";

/**
 * Git transport sign-in for GitHub: push, fetch and pull.
 *
 * ADE's GitHub credential ladder (environment, App, gh, PAT) covers API calls
 * only. Git is a subprocess and signs in with this machine's own credential
 * (keychain, gh's helper, SSH). When that is missing, a push fails with
 * "could not read Username" even though ADE holds a working token. So ADE's
 * pushes and fetches go through {@link runGitWithGithubAuthFallback}:
 * git's own credential first, and on a sign-in failure the same command again
 * with ADE's token, passed through git's config environment and never written
 * anywhere. The outcome is remembered per repository and reported as
 * `GitHubStatus.gitTransport`, which drives the "Git can't sign in" banner.
 */

/**
 * Resolves ADE's GitHub credential for git, or null when it has none.
 * `owner` is the GitHub owner of the remote the command talks to, when ADE
 * knows it: the account's GitHub App sign-in may push only where the App
 * installation on that owner allows it.
 */
export type GitTransportTokenReader = (context?: { owner?: string | null }) => Promise<string | null | undefined>;

/**
 * The reader every remote git call falls back to. ADE's GitHub credentials
 * (environment, gh, the stored PAT) belong to the machine, not to a project,
 * so one reader serves every repository in this process. Each GitHub service
 * registers its own when it is built; any of them gives the same answer.
 */
let registeredTokenReader: GitTransportTokenReader | null = null;
let transportLogger: Logger | null = null;

export function getRegisteredGitTransportTokenReader(): GitTransportTokenReader | null {
  return registeredTokenReader;
}

export function setGitTransportTokenReader(reader: GitTransportTokenReader | null, logger?: Logger | null): void {
  registeredTokenReader = reader;
  if (logger !== undefined) transportLogger = logger;
}

// Register the two built-in HTTPS code host drivers once on module load.
if (!codeHostRegistry.getDriver("github")) {
  codeHostRegistry.register(createGithubCodeHostDriver(getRegisteredGitTransportTokenReader));
}
if (!codeHostRegistry.getDriver("daex")) {
  codeHostRegistry.register(createDaexCodeHostDriver());
}

/** Fallback options: `readToken` overrides the registered reader; `null` turns the fallback off. */
export type GitAuthFallbackOptions = GitRunOptions & { readToken?: GitTransportTokenReader | null };

/**
 * Git environment for a headless fetch or push to GitHub with ADE's own token:
 * prompts off, and the token as an extraheader through Git's config
 * environment, so it stays out of command arguments, remote URLs and anything
 * persisted. extraheader is multi-valued: the empty entry first resets any
 * header a clone left in .git/config, so GitHub never sees two Authorization
 * headers ("Duplicate header"). Without a token, a credential helper may still
 * authorize Git, and a missing one fails clearly instead of hanging.
 */
export function githubExtraHeaderGitEnv(token: string | null | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...GIT_HEADLESS_PROMPT_ENV, GCM_INTERACTIVE: "Never" };
  const trimmed = token?.trim();
  if (!trimmed) return env;
  const basic = Buffer.from(`x-access-token:${trimmed}`, "utf8").toString("base64");
  return { ...env, ...githubAuthHeaderGitEnv(`basic ${basic}`) };
}

/**
 * One GitHub Authorization header (`basic …`) for one git command, through
 * Git's config environment (Git 2.31+): the empty entry first resets any
 * header from .git/config or a global config, then ADE's. Never in command
 * arguments, remote URLs or anything persisted.
 */
export function githubAuthHeaderGitEnv(authHeader: string): NodeJS.ProcessEnv {
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_1: `AUTHORIZATION: ${authHeader}`,
  };
}


/** Git had no credential, or GitHub rejected the one it sent. */
const GIT_SIGN_IN_FAILURE_PATTERNS = [
  /could not read (username|password)/i,
  /terminal prompts disabled/i,
  /authentication failed/i,
  /invalid username or (password|token)/i,
  /the requested url returned error: 401/i,
  /support for password authentication was removed/i,
];

/**
 * Git signed in, but that account may not write here (a clone of someone
 * else's repository). Worth retrying with ADE's credential, which may be a
 * different account; never reported as "can't sign in", because pulls work.
 */
const GIT_ACCESS_DENIED_PATTERNS = [
  /permission to \S+ denied/i,
  /the requested url returned error: 403/i,
];

/** True when git's output says it could not sign in, as opposed to any other failure. */
export function isGitAuthFailure(output: string): boolean {
  return GIT_SIGN_IN_FAILURE_PATTERNS.some((pattern) => pattern.test(output));
}

function isGitAccessDenied(output: string): boolean {
  return GIT_ACCESS_DENIED_PATTERNS.some((pattern) => pattern.test(output));
}

function resultOutput(result: GitRunResult): string {
  return `${result.stderr}\n${result.stdout}`;
}

/** The owner in an https GitHub remote URL (`https://github.com/<owner>/<repo>`), or null. */
export function githubHttpsRemoteOwner(url: string | null | undefined): string | null {
  if (!isGithubHttpsRemote(url)) return null;
  try {
    const owner = new URL(String(url).trim()).pathname.split("/").filter(Boolean)[0] ?? "";
    return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner) ? owner : null;
  } catch {
    return null;
  }
}

/** Only an https GitHub remote can take ADE's token; SSH signs in with keys. */
export function isGithubHttpsRemote(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === "https:" && parsed.hostname.toLowerCase() === "github.com";
  } catch {
    return false;
  }
}

/**
 * Push, pull and fetch failures are read by their wording, so they come back
 * in English whatever the user's language. Only the message language changes:
 * hooks these commands run keep the rest of the user's locale.
 */
function withEnglishGitMessages<T extends GitRunOptions>(opts: T): T {
  return { ...opts, env: { ...GIT_ENGLISH_MESSAGES_ENV, ...opts.env } };
}

/** How long a known-broken machine credential is skipped before git's own is tried again. */
const SYSTEM_CREDENTIAL_FAILED_TTL_MS = 10 * 60_000;
/** How long a check is trusted: long while healthy (or unknowable), short while broken. */
const PROBE_OK_TTL_MS = 10 * 60_000;
const PROBE_FAILED_TTL_MS = 2 * 60_000;
const PROBE_TIMEOUT_MS = 20_000;
/** How long a status read waits on a running check before answering with the last known state. */
const PROBE_STATUS_WAIT_MS = 4_000;
/** How long the origin's push URL is remembered; it rarely changes. */
const ORIGIN_TTL_MS = 10 * 60_000;

type RepoTransportRecord = {
  status: GitHubGitTransportStatus | null;
  recordedAtMs: number;
  /** When git's own credential last failed to sign in, so the next command can go straight to ADE's. */
  systemFailedAtMs: number | null;
  /** When the last check ran, whatever it found, so a repo ADE cannot check is not re-checked on every read. */
  checkedAtMs: number;
  /** Whether origin pushes to https GitHub, the only remote ADE's token can sign in to. */
  githubOrigin: boolean | null;
  /** The same for origin's fetch URL, which can differ (https fetch, SSH push). */
  githubFetchOrigin: boolean | null;
  /** The GitHub owner in origin's push and fetch URLs, for the App installation check. */
  githubPushOwner?: string | null;
  githubFetchOwner?: string | null;
  /** Raw push and fetch URLs of origin, for host-agnostic driver dispatch. */
  pushUrl?: string | null;
  fetchUrl?: string | null;
  githubOriginCheckedAtMs: number;
};

const records = new Map<string, RepoTransportRecord>();
const probesInFlight = new Map<string, Promise<GitHubGitTransportStatus | null>>();

/** Clear cached remote classification for `cwd` (e.g. after Publish to GitHub rewrites `origin`). */
export async function invalidateRepoTransportCache(cwd: string): Promise<void> {
  const key = await repoKey(cwd);
  records.delete(key);
}

/** One key for one repository, however its path is spelled (a symlink, letter case, a Windows short name). */
async function repoKey(cwd: string): Promise<string> {
  const commonDir = path.resolve(cwd, (await gitCommonDirFor(cwd).catch(() => "")) || cwd);
  return pathKey(await fs.promises.realpath(commonDir).catch(() => commonDir));
}

// Linked worktrees share their remote configuration and must cross the same barrier.
const repositoryOperations = new Map<string, Promise<void>>();

export async function withRepositoryBarrier<T>(cwd: string, operation: () => Promise<T>): Promise<T> {
  const key = await repoKey(cwd);
  const previous = repositoryOperations.get(key);
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  repositoryOperations.set(key, current);
  try {
    await previous;
    return await operation();
  } finally {
    release();
    if (repositoryOperations.get(key) === current) repositoryOperations.delete(key);
  }
}

export async function privateSaveDestination(cwd: string, allowLegacySuffix = false): Promise<string | null> {
  const git = (args: string[]) => runGit(args, { cwd, timeoutMs: 5_000 });
  const fetchUrl = await git(["remote", "get-url", "--all", "origin"]);
  const url = fetchUrl.stdout.replace(/\r?\n$/, "");
  if (fetchUrl.exitCode !== 0 || fetchUrl.stdoutTruncated
    || !/^https:\/\/[a-z.-]+\/p\/[a-z0-9]{24}(?:\.git)?$/.test(url)
    || !DAEX_GIT_HOSTS.has(url.split("/")[2]!)
    || (!allowLegacySuffix && !url.endsWith(".git"))) return null;
  // A configured pushurl can mask pushInsteadOf when Git resolves origin.
  // Check the literal destination too, including system/global config.
  const [pushUrl, raw, rules, namedRemote] = await Promise.all([
    git(["remote", "get-url", "--push", "--all", "origin"]),
    git(["config", "--get-all", "remote.origin.url"]),
    git(["config", "--null", "--get-regexp", "^url\\..*\\.(pushinsteadof|insteadof)$"]),
    git(["remote"]),
  ]);
  if (namedRemote.exitCode !== 0 || namedRemote.stdoutTruncated || namedRemote.stdout.split(/\r?\n/).includes(url)) return null;
  if ([pushUrl, raw].some((result) => result.exitCode !== 0 || result.stdoutTruncated
    || result.stdout.replace(/\r?\n$/, "") !== url)) return null;
  if (rules.stdoutTruncated || (rules.exitCode !== 0 && rules.exitCode !== 1)) return null;
  for (const rule of rules.stdout.split("\0").filter(Boolean)) {
    const separator = rule.indexOf("\n");
    if (separator < 0 || url.startsWith(rule.slice(separator + 1))) return null;
  }
  return url;
}

function record(key: string, patch: Partial<RepoTransportRecord>): void {
  const previous = records.get(key) ?? {
    status: null,
    recordedAtMs: 0,
    systemFailedAtMs: null,
    checkedAtMs: 0,
    githubOrigin: null,
    githubFetchOrigin: null,
    githubOriginCheckedAtMs: 0,
  };
  records.set(key, { ...previous, ...patch });
}

function statusFor(state: GitHubGitTransportStatus["state"], via: GitHubGitTransportStatus["via"], adeCredentialTried: boolean): GitHubGitTransportStatus {
  return { state, via, adeCredentialTried, checkedAt: new Date().toISOString() };
}

const GIT_GLOBAL_OPTIONS_WITH_VALUE = new Set([
  "-c", "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix",
]);

const SUBCOMMAND_OPTIONS_WITH_VALUE = new Set([
  "-o", "--push-option", "--receive-pack", "--exec", "--repo", "--signed",
  "--upload-pack", "--depth", "--deepen", "--shallow-since", "--shallow-exclude",
  "--negotiation-tip", "--filter", "--refmap", "--server-option", "-j", "--jobs",
  "--recurse-submodules", "--submodule-prefix",
]);

function parseGitSubcommand(args: string[]): { subcommand: string; subcommandIndex: number } {
  let index = 0;
  while (index < args.length) {
    const token = args[index] ?? "";
    if (!token.startsWith("-")) {
      return { subcommand: token, subcommandIndex: index };
    }
    index += GIT_GLOBAL_OPTIONS_WITH_VALUE.has(token) ? 2 : 1;
  }
  return { subcommand: "", subcommandIndex: -1 };
}

function commandDirection(args: string[]): "push" | "fetch" {
  const { subcommand } = parseGitSubcommand(args);
  return subcommand === "push" ? "push" : "fetch";
}

/**
 * Extract the explicit remote name or direct URL from git transport args
 * (`push`/`fetch`/`pull`/`ls-remote`), falling back to `"origin"`.
 */
function targetRemoteSpec(args: string[]): string {
  const { subcommand, subcommandIndex } = parseGitSubcommand(args);
  if (subcommandIndex < 0) return "origin";
  if (subcommand !== "push" && subcommand !== "fetch" && subcommand !== "pull" && subcommand !== "ls-remote") {
    return "origin";
  }
  for (let i = subcommandIndex + 1; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (token === "--") {
      return args[i + 1]?.trim() || "origin";
    }
    if (token.startsWith("-")) {
      if (SUBCOMMAND_OPTIONS_WITH_VALUE.has(token)) {
        i += 1;
      }
      continue;
    }
    return token.trim() || "origin";
  }
  return "origin";
}

type ResolvedRemoteInfo = {
  isGithubHttps: boolean;
  owner: string | null;
  url: string | null;
};

/**
 * Whether `origin` talks to https GitHub for this command, cached per
 * repository. A push uses origin's push URL and everything else its fetch URL:
 * an https-fetch / SSH-push setup takes ADE's token for fetches only.
 */
async function originIsGithubHttps(key: string, cwd: string, direction: "push" | "fetch"): Promise<boolean> {
  const cached = records.get(key);
  if (
    cached?.githubOrigin != null
    && cached.githubFetchOrigin != null
    && Date.now() - cached.githubOriginCheckedAtMs < ORIGIN_TTL_MS
  ) {
    return direction === "push" ? cached.githubOrigin : cached.githubFetchOrigin;
  }
  const [pushUrl, fetchUrl] = await Promise.all([
    runGit(["remote", "get-url", "--push", "origin"], { cwd, timeoutMs: 5_000 }),
    // `ls-remote --get-url` prints the fetch URL (insteadOf applied) without
    // touching the network.
    runGit(["ls-remote", "--get-url", "origin"], { cwd, timeoutMs: 5_000 }),
  ]);
  const pushUrlText = pushUrl?.exitCode === 0 ? pushUrl.stdout.trim() : null;
  const fetchUrlText = fetchUrl?.exitCode === 0 ? fetchUrl.stdout.trim() : null;
  const githubOrigin = pushUrlText != null && isGithubHttpsRemote(pushUrlText);
  const githubFetchOrigin = fetchUrlText != null && isGithubHttpsRemote(fetchUrlText);
  record(key, {
    githubOrigin,
    githubFetchOrigin,
    githubPushOwner: githubOrigin ? githubHttpsRemoteOwner(pushUrlText) : null,
    githubFetchOwner: githubFetchOrigin ? githubHttpsRemoteOwner(fetchUrlText) : null,
    pushUrl: pushUrlText,
    fetchUrl: fetchUrlText,
    githubOriginCheckedAtMs: Date.now(),
  });
  return direction === "push" ? githubOrigin : githubFetchOrigin;
}

/** The remote owner recorded for this repository and direction, or null. */
function remoteOwner(key: string, direction: "push" | "fetch"): string | null {
  const cached = records.get(key);
  return (direction === "push" ? cached?.githubPushOwner : cached?.githubFetchOwner) ?? null;
}

function remoteUrlFor(key: string, direction: "push" | "fetch"): string | null {
  const cached = records.get(key);
  return (direction === "push" ? cached?.pushUrl : cached?.fetchUrl) ?? null;
}

async function resolveTargetRemoteInfo(
  key: string,
  cwd: string,
  direction: "push" | "fetch",
  remoteSpec: string,
): Promise<ResolvedRemoteInfo> {
  if (remoteSpec === "origin") {
    const isGithubHttps = await originIsGithubHttps(key, cwd, direction);
    return {
      isGithubHttps,
      owner: isGithubHttps ? remoteOwner(key, direction) : null,
      url: remoteUrlFor(key, direction),
    };
  }
  // Direct URL passed on the command line (e.g. `git fetch https://github.com/fork/repo.git ...`).
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remoteSpec) || /^[^/]+@[^:]+:/.test(remoteSpec)) {
    const isGithubHttps = isGithubHttpsRemote(remoteSpec);
    return { isGithubHttps, owner: isGithubHttps ? githubHttpsRemoteOwner(remoteSpec) : null, url: remoteSpec };
  }
  const urlRes = direction === "push"
    ? await runGit(["remote", "get-url", "--push", "--", remoteSpec], { cwd, timeoutMs: 5_000 })
    : await runGit(["ls-remote", "--get-url", "--", remoteSpec], { cwd, timeoutMs: 5_000 });
  const urlText = urlRes?.exitCode === 0 ? urlRes.stdout.trim() : null;
  const isGithubHttps = urlText != null && isGithubHttpsRemote(urlText);
  return { isGithubHttps, owner: isGithubHttps ? githubHttpsRemoteOwner(urlText) : null, url: urlText };
}

async function readTokenSafely(readToken: GitTransportTokenReader, owner: string | null = null): Promise<string> {
  try {
    return (await readToken({ owner }))?.trim() ?? "";
  } catch (error) {
    transportLogger?.warn("git.transport_token_read_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return "";
  }
}

function withTokenEnv(opts: GitRunOptions, token: string): GitRunOptions {
  return { ...opts, env: { ...(opts.env ?? {}), ...githubExtraHeaderGitEnv(token) } };
}

/** Git says only that it could not sign in; DAEX knows why it had no credential to give. */
function withRefusalReason(result: GitRunResult, refusal: { message: string } | undefined): GitRunResult {
  const output = resultOutput(result);
  if (!refusal || result.exitCode === 0 || !(isGitAuthFailure(output) || isGitAccessDenied(output))) return result;
  return { ...result, stderr: `${result.stderr.trimEnd()}\n${refusal.message}\n` };
}

/**
 * Runs a git command that talks to the remote. Git's own credential goes
 * first, so a machine that signs in on its own is never changed. On a sign-in
 * failure (or an access denial, which ADE's credential may get past) the
 * command runs once more with ADE's GitHub token, and after a sign-in failure
 * the next ten minutes go straight to the token. Only for an https GitHub
 * remote; anything else runs as plain `runGit`. Other failures are returned
 * untouched. The caller treats the result exactly like `runGit`'s.
 */
export async function runGitWithGithubAuthFallback(
  args: string[],
  opts: GitAuthFallbackOptions,
): Promise<GitRunResult> {
  const { readToken: explicitReader, ...callerOpts } = opts;
  const runOpts = withEnglishGitMessages(callerOpts);
  const readToken = explicitReader === undefined ? registeredTokenReader : explicitReader;
  if (!readToken && !getDefaultDaexGitTokenClient()) return await runGit(args, runOpts);
  const key = await repoKey(runOpts.cwd);
  const direction = commandDirection(args);
  const remoteSpec = targetRemoteSpec(args);
  const targetRemote = await resolveTargetRemoteInfo(key, runOpts.cwd, direction, remoteSpec);

  // Delegate DAEX-hosted HTTPS remotes strictly to the DAEX transport driver
  // (never sending GitHub tokens to non-GitHub hosts).
  const resolvedHost = targetRemote.url ? codeHostRegistry.resolveForUrl(targetRemote.url) : null;
  if (resolvedHost && resolvedHost.driver.kind === "daex") {
    const scope = direction === "push" ? "write" : "read";
    const answer = await resolvedHost.driver.getGitCredential(resolvedHost.ref, scope);
    const { credential } = answer;
    // The repository's own helper may still sign in (a terminal's DAEX command).
    if (!credential) return withRefusalReason(await runGit(args, runOpts), answer.refusal);
    const withDaexEnv = (base: GitRunOptions, cred: typeof credential): GitRunOptions => ({
      ...base,
      env: { ...(base.env ?? {}), ...codeHostCredentialGitEnv(cred) },
    });
    const firstAttempt = await runGit(args, withDaexEnv(runOpts, credential));
    if (firstAttempt.exitCode !== 0 && !firstAttempt.timedOut && !firstAttempt.cancelled && isGitAuthFailure(resultOutput(firstAttempt))) {
      if (resolvedHost.ref.stableId) getDefaultDaexGitTokenClient()?.forgetToken(resolvedHost.ref.stableId, credential.password);
      resolvedHost.driver.invalidateCredential?.(resolvedHost.ref, scope);
      const again = await resolvedHost.driver.getGitCredential(resolvedHost.ref, scope);
      if (!again.credential) return withRefusalReason(firstAttempt, again.refusal);
      if (again.credential.password !== credential.password) {
        return await runGit(args, withDaexEnv(runOpts, again.credential));
      }
    }
    return firstAttempt;
  }

  if (!readToken) return await runGit(args, runOpts);
  if (!targetRemote.isGithubHttps) return await runGit(args, runOpts);

  // One deadline for the whole call: a retry gets only the time the earlier
  // try left, so the caller's own budget still covers every attempt.
  const deadline = runOpts.timeoutMs != null ? Date.now() + runOpts.timeoutMs : null;
  const withinDeadline = (options: GitRunOptions): GitRunOptions | null => {
    if (deadline == null) return options;
    const leftMs = deadline - Date.now();
    return leftMs > 0 ? { ...options, timeoutMs: leftMs } : null;
  };

  // Set when ADE's token already failed to sign in during this call, so it is
  // not run a second time below.
  let refusedTokenResult: GitRunResult | null = null;
  const systemFailedAtMs = records.get(key)?.systemFailedAtMs ?? null;
  const owner = targetRemote.owner;
  if (systemFailedAtMs != null && Date.now() - systemFailedAtMs < SYSTEM_CREDENTIAL_FAILED_TTL_MS) {
    const token = await readTokenSafely(readToken, owner);
    if (token) {
      const result = await runGit(args, withTokenEnv(runOpts, token));
      if (!isGitAuthFailure(resultOutput(result))) {
        recordOutcome(key, result, "ade", true);
        return result;
      }
      // ADE's token failed too; git's own sign-in may have been fixed since,
      // so fall through and give it another try.
      refusedTokenResult = result;
      record(key, { systemFailedAtMs: null });
    }
  }

  const firstOptions = withinDeadline(runOpts);
  if (!firstOptions && refusedTokenResult) {
    recordOutcome(key, refusedTokenResult, "ade", true);
    return refusedTokenResult;
  }
  const first = await runGit(args, firstOptions ?? runOpts);
  const firstOutput = resultOutput(first);
  const signInFailed = isGitAuthFailure(firstOutput);
  if (first.exitCode === 0 || first.timedOut || first.cancelled || (!signInFailed && !isGitAccessDenied(firstOutput))) {
    recordOutcome(key, first, "system", false);
    return first;
  }
  if (signInFailed) record(key, { systemFailedAtMs: Date.now() });
  if (refusedTokenResult) {
    if (!signInFailed) {
      // Git's own sign-in works now and was only denied; ADE's refused token
      // says nothing about this machine signing in.
      recordOutcome(key, first, "system", false);
      return first;
    }
    recordOutcome(key, refusedTokenResult, "ade", true);
    return refusedTokenResult;
  }
  const token = await readTokenSafely(readToken, owner);
  const retryOptions = withinDeadline(runOpts);
  if (!token || !retryOptions) {
    recordOutcome(key, first, "system", false);
    return first;
  }
  const retried = await runGit(args, withTokenEnv(retryOptions, token));
  transportLogger?.info("git.transport_ade_credential_used", {
    command: args[0] ?? null,
    reason: signInFailed ? "sign_in_failed" : "access_denied",
    succeeded: retried.exitCode === 0,
  });
  if (!signInFailed && !retried.timedOut && !retried.cancelled && isGitAuthFailure(resultOutput(retried))) {
    // Git signed in and was denied; only ADE's token is broken. The denial is
    // the answer, and it is not a "can't sign in".
    recordOutcome(key, first, "system", false);
    return first;
  }
  recordOutcome(key, retried, "ade", true);
  return retried;
}

/** {@link runGitWithGithubAuthFallback} with `runGitOrThrow`'s errors. */
export async function runGitWithGithubAuthFallbackOrThrow(
  args: string[],
  opts: GitAuthFallbackOptions,
): Promise<string> {
  const { readToken: explicitReader, ...callerOpts } = opts;
  const runOpts = withEnglishGitMessages(callerOpts);
  if ((explicitReader === undefined ? registeredTokenReader : explicitReader) == null && !getDefaultDaexGitTokenClient()) {
    return await runGitOrThrow(args, runOpts);
  }
  return gitStdoutOrThrow(await runGitWithGithubAuthFallback(args, opts), args, runOpts);
}

function recordOutcome(key: string, result: GitRunResult, via: "system" | "ade", adeCredentialTried: boolean): void {
  if (result.timedOut || result.cancelled) return;
  if (result.exitCode === 0) {
    record(key, {
      status: statusFor("ok", via, adeCredentialTried),
      recordedAtMs: Date.now(),
      ...(via === "system" ? { systemFailedAtMs: null } : {}),
    });
    return;
  }
  if (isGitAuthFailure(resultOutput(result))) {
    record(key, { status: statusFor("auth_failed", null, adeCredentialTried), recordedAtMs: Date.now() });
  }
  // Any other failure (rejected, denied, no network) says nothing about sign-in.
}

/** The dry-run push behind a status check: HEAD to a branch that is never created. */
async function probeGitTransport(
  key: string,
  projectRoot: string,
  readToken: GitTransportTokenReader | null | undefined,
  forceRefresh: boolean,
): Promise<GitHubGitTransportStatus | null> {
  record(key, { checkedAtMs: Date.now(), ...(forceRefresh ? { githubOriginCheckedAtMs: 0 } : {}) });
  if (!(await originIsGithubHttps(key, projectRoot, "push"))) {
    record(key, { status: null });
    return null;
  }
  if (forceRefresh) record(key, { systemFailedAtMs: null });
  // `--dry-run` sends nothing and `--no-verify` skips the user's pre-push
  // hook. A background check must never open a sign-in window (Git Credential
  // Manager or an askpass helper would); a person's own push still may.
  await runGitWithGithubAuthFallback(
    ["push", "--dry-run", "--no-verify", "--porcelain", "origin", "HEAD:refs/heads/ade-push-sign-in-check"],
    { cwd: projectRoot, timeoutMs: PROBE_TIMEOUT_MS, env: { ...GIT_HEADLESS_PROMPT_ENV, GCM_INTERACTIVE: "Never" }, readToken: readToken ?? null },
  );
  // The run recorded its outcome. A non-auth failure (no network, no commits
  // yet) recorded nothing, which leaves the last known answer in place.
  return records.get(key)?.status ?? null;
}

/**
 * A status read should not wait on the network for long: past the cap the
 * last known answer goes back now and the check finishes in the background
 * for the next read.
 */
async function waitForProbe(
  probe: Promise<GitHubGitTransportStatus | null>,
  lastKnown: GitHubGitTransportStatus | null,
): Promise<GitHubGitTransportStatus | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<GitHubGitTransportStatus | null>((resolve) => {
    timer = setTimeout(() => resolve(lastKnown), PROBE_STATUS_WAIT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([probe, cap]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Whether git can sign in to push to this project's GitHub origin, from the
 * last real push/fetch/pull or, when that is stale, a dry-run push. Cached per
 * repository: ten minutes while healthy, two while broken, so the banner
 * clears soon after a fix, and at once when a credential appears. "Check
 * again" (`forceRefresh`) waits for the real answer.
 *
 * Null when ADE cannot say: no origin, an SSH or non-GitHub origin (ADE's
 * token cannot help there and SSH may block on a passphrase), or a check that
 * failed for a reason other than sign-in.
 */
export async function readGitTransportStatus(
  projectRoot: string,
  readToken: GitTransportTokenReader | null | undefined,
  opts: { forceRefresh?: boolean } = {},
): Promise<GitHubGitTransportStatus | null> {
  const key = await repoKey(projectRoot);
  const cached = records.get(key);
  if (!opts.forceRefresh && cached && cached.checkedAtMs > 0) {
    if (cached.githubOrigin === false && Date.now() - cached.githubOriginCheckedAtMs < ORIGIN_TTL_MS) return null;
    const ttl = cached.status?.state === "auth_failed" ? PROBE_FAILED_TTL_MS : PROBE_OK_TTL_MS;
    const fresh = Date.now() - Math.max(cached.recordedAtMs, cached.checkedAtMs) < ttl;
    // A failure from before ADE had a credential to try is stale the moment
    // one appears (a PAT just saved), so check again rather than wait it out.
    const credentialAppeared = cached.status?.state === "auth_failed"
      && !cached.status.adeCredentialTried
      && readToken != null
      && Boolean(await readTokenSafely(readToken, remoteOwner(key, "push")));
    if (fresh && !credentialAppeared) return cached.status;
  }
  const lastKnown = cached?.status ?? null;
  let probe = probesInFlight.get(key);
  if (!probe) {
    const started = probeGitTransport(key, projectRoot, readToken, opts.forceRefresh === true).finally(() => {
      if (probesInFlight.get(key) === started) probesInFlight.delete(key);
    });
    probesInFlight.set(key, started);
    probe = started;
  }
  return opts.forceRefresh ? await probe : await waitForProbe(probe, lastKnown);
}
