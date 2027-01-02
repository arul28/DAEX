/**
 * Zero-Token Disposable DAEX Cloud Verify Runner + Shared Snapshot Piggyback.
 *
 * Security & correctness invariants (NON-NEGOTIABLE):
 * 1. **Zero-Token Hydration**: Every Verify box lives in `cloud_verify_runners` (NEVER
 *    `cloud_computers`), receives NO `ADE_LAUNCH_ID`, NO `ADE_LAUNCH_JOIN`, NO personal
 *    GitHub OAuth token (`github.token.v1`), NO personal password vault, and NO user AI
 *    provider keys. `ade-entrypoint.sh` stays dormant when `ADE_VERIFY_RUNNER=1`,
 *    `assertZeroTokenVerifyEnv` fails closed before create, and `buildZeroTokenPreludeScript`
 *    fails closed (exit 42) inside the box if any brain process, personal credential file,
 *    or forbidden env var exists.
 * 2. **Short-Lived Single-Repo Read-Only GitHub Token**: `BASE` and `HEAD` are fetched
 *    using a GitHub App installation token scoped strictly to `contents: read` on that
 *    one repository via `webhook-relay` (`/github/verify/read-token`), passed through an
 *    ephemeral `0600` `GIT_CONFIG_GLOBAL` wiped in `trap` (and immediately after `git fetch`),
 *    and explicitly revoked via `/github/verify/revoke-token` (fail-closed!) BEFORE any
 *    `git checkout`, `bootRecipe.install`, or PR script executes.
 * 3. **Clean-Default-Branch-Only Shared Snapshot Piggyback**: On Linux/VM, boots from the
 *    account's ONE shared scrubbed disk snapshot (`repoSnapshots.ts`) or clean base template.
 *    ONLY when `base_ref === repo.default_branch` and `untrusted_code_seen === 0`, installs
 *    deps as unprivileged `node`, re-verifies clean tree, updates `snapshot_health`, and runs
 *    `refreshSnapshotFromVerify(..., { eagerFork: true })` synchronously (cancelling the
 *    snapshot job if fork did not complete immediately — NEVER leaving `step='fork'` pending).
 * 4. **Fork Zero-Secret & Unprivileged Isolation**: External fork PRs (`isFork`) NEVER check
 *    out the fork working tree and run strictly with `runsCode: false` and ZERO secrets.
 *    Untrusted install/PR commands drop privileges from `root` to `node`, disable git hooks/LFS,
 *    unset all AI/GitHub/DAEX auth env vars, and strip secrets from all logs/errors.
 * 5. **Guaranteed Immediate Cleanup + Non-Starving Minute Sweeper**: Destroyed immediately on
 *    completion, cancellation, error, timeout, supersede, PR close, repo disable, account block,
 *    or account deletion. `cloud_jobs` runs ONLY short bounded setup steps (never starving
 *    `JOBS_PER_TICK`), while `sweepOrphanVerifyRunners` monitors live async drivers and reaps
 *    all D1/Agent 37/NoMac orphans every minute even when `cloud_computers` is empty.
 */

import { constantTimeEqual, sha256Hex } from "../../../worker-common/src/crypto";
import { verifySandboxPolicy } from "../../../desktop/src/shared/verify/verifyPolicy";
import {
  VERIFY_ID,
  VERIFY_SHA,
  parseVerifyRepoConfig,
  parseVerifySteps,
  type VerifyBootRecipe,
  type VerifyCloudShape,
  type VerifyMachineTarget,
  type VerifyRepoConfig,
  type VerifyRunStep,
  type VerifySnapshotHealth,
  type VerifySnapshotPiggyback,
} from "../../../desktop/src/shared/verify/verifyTypes";
import { DEFAULT_ONLINE_WINDOW_MS } from "../directory";
import type { CloudWaitUntil } from "./analytics";
import { ACCOUNT_BLOCKED_MESSAGE, blockedUsersAmong, isCloudBlocked } from "./blocks";
import {
  CLOUD_EVENT_WAKE_HEADER,
  CLOUD_REPO_SNAPSHOT_METADATA,
  CLOUD_SNAPSHOT_ENV,
  SNAPSHOT_LOCKFILE_NAMES,
  SNAPSHOT_REFRESH_COMMIT_DRIFT,
  type CloudInstance,
  type CloudRepoSnapshotRefreshResult,
  type CloudUpdateChannel,
} from "./contract";
import { isUnverifiedFreeAccount } from "./freePlanGithub";
import { badRequest, clippedText, fail, readJson, tooManyRequests, UNREADABLE_REQUEST_MESSAGE } from "./http";
import {
  END_STEP,
  JOB_RECORD_TTL_MS,
  UNDO_STEP,
  registerJobKind,
  requestJobCancel,
  runJob,
  type CloudJobDeps,
  type JobContext,
  type JobRow,
  type StepResult,
} from "./jobs";
import { isLiveSession, isoMs, macCall, macLabelPrefix, macSessionOf, readSession, waitTimeoutMs } from "./macNomac";
import { MAC_RUN_MINUTES } from "./macProvider";
import { macMode, macReaches } from "./macSwitch";
import { DISK_ON_CREATE_GB, computeCostMicrosFor, sizeOfKey, snapshotStartDiskGb } from "./plans";
import { CloudProviderError, isTransientProviderError, type CloudProvider } from "./provider";
import { REPO_SNAPSHOT_JOB_KIND, deleteEphemeralInstance } from "./repoSnapshotJob";
import { SNAPSHOT_HOLD_MARKER } from "./repoSnapshotScrub";
import { markSnapshotMissing, refreshSnapshotFromVerify, resolveLaunchSnapshot } from "./repoSnapshots";
import {
  CLOUD_ENV_METADATA,
  cloudEnvironmentOf,
  loadAccount,
  logCloud,
  readForTick,
  reportCloudFailure,
  takeRequest,
  type CloudEnv,
} from "./store";
import { spendStatements } from "./unverifiedBackstop";
import { accountOnBeta, channelTemplate, readUpdateTargets } from "./updates";
import {
  CHARGE_ENDED_RUN_SQL,
  MAX_CONCURRENT_VERIFY_RUNNERS_PER_ACCOUNT,
  checkVerifyAccountCredits,
  checkVerifyCloudEligibility,
  finalizeVerifyStepsSql,
  settleUserVerifyCreditsStatements,
  settleVerifyRunCreditsStatements,
  verifyCloudSizeOf,
  verifyCreditsMilli,
  verifyReservation,
} from "./verifyCredits";
import { verifyPushAccess } from "./verifyGithubAccess";
import type { GithubAppEnv } from "../githubApp/grants";

const VERIFY_PUSH_ACCESS_MS = 24 * 60 * 60_000;

export const VERIFY_CLOUD_JOB_KIND = "verify_cloud_run";
export const VERIFY_RUNNER_METADATA_KEY = "ade_verify_runner";
export const VERIFY_RUN_ID_METADATA_KEY = "ade_verify_run_id";
export const VERIFY_ZERO_TOKEN_METADATA_KEY = "ade_verify_zero_token";
export const VERIFY_REPO_METADATA_KEY = "ade_verify_repo";
export const VERIFY_RUNNER_ROUTE_PREFIX = "/cloud/verify/runner/";

/** How long a queued `own_machine` run with `cloudFallback` waits before falling back if the machine never claimed it. */
export const OWN_MACHINE_FALLBACK_GRACE_MS = 2 * 60_000;
/** Extra wall-clock slack above `timeCapMinutes` before the orphan reaper force-destroys a runner. */
export const VERIFY_RUNNER_GRACE_MS = 3 * 60_000;
/** Grace window protecting a just-created provider instance whose DB row has not committed yet. */
export const ORPHAN_PROVIDER_GRACE_MS = 2 * 60_000;
const LINUX_BOOT_MAX_MS = 5 * 60_000;
const MAC_BOOT_MAX_MS = 10 * 60_000;
const BOOT_POLL_MS = 5_000;
const MAC_BOOT_POLL_MS = 10_000;
const SILENT_RUNNER_MAX_MS = 10 * 60_000;
const FETCH_EXEC_TIMEOUT_MS = 180_000;
const CHECKOUT_EXEC_TIMEOUT_MS = 60_000;
const INSTALL_EXEC_TIMEOUT_MS = 240_000;
const PRELUDE_EXEC_TIMEOUT_MS = 30_000;
const RUN_EXEC_TIMEOUT_MS = 180_000;
const READ_TOKEN_TIMEOUT_MS = 20_000;
const MAC_SPEND_CAP_MICROS_PER_MINUTE = 15_000;
const SWEEP_BATCH_LIMIT = 25;

/** Safe git flags disabling hooks, LFS filters, fsmonitor, and dubious ownership errors. */
const SAFE_GIT_FLAGS = "-c safe.directory='*' -c core.hooksPath=/dev/null -c filter.lfs.smudge= -c filter.lfs.process= -c filter.lfs.required=false -c core.fsmonitor=false";

export class VerifyZeroTokenViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerifyZeroTokenViolationError";
  }
}

export class VerifyTokenRevokeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerifyTokenRevokeError";
  }
}

/** Exact allow-list of env keys permitted on a disposable Cloud Verify box. */
const VERIFY_ALLOWED_ENV_KEYS: ReadonlySet<string> = new Set([
  "ADE_VERIFY_RUNNER",
  "ADE_VERIFY_ZERO_TOKEN",
  "ADE_VERIFY_RUN_ID",
  "ADE_VERIFY_IS_FORK",
  CLOUD_SNAPSHOT_ENV.used,
  CLOUD_SNAPSHOT_ENV.commitSha,
  CLOUD_SNAPSHOT_ENV.lockfileFingerprint,
]);

/** Forbidden env keys (always rejected even if someone attempts to extend the allowlist). */
const FORBIDDEN_VERIFY_ENV_PATTERN = /^(?:ADE_LAUNCH_ID|ADE_LAUNCH_JOIN|GITHUB_TOKEN|GH_TOKEN|GITHUB_OAUTH_TOKEN|GITHUB_PAT|ADE_GITHUB_TOKEN|GIT_ASKPASS|ADE_ACCOUNT_TOKEN|ADE_CLERK_TOKEN|ADE_VAULT_.*|ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|OPENROUTER_API_KEY|XAI_API_KEY|CLAUDE_.*|CODEX_.*)$/i;
const SENSITIVE_ENV_KEY_PATTERN = /(?:token|secret|password|passwd|vault|credential|auth|api_?key|cookie|session|private_?key)/i;
const SECRET_VALUE_PATTERN = /(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|art_v[12]_[A-Za-z0-9_-]{12,}|daex_git_v\d+_[A-Za-z0-9_-]{12,}|(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,})/g;

/** Forbidden metadata keys that must NEVER appear on a Verify runner. */
const FORBIDDEN_VERIFY_METADATA_KEYS: ReadonlySet<string> = new Set([
  "ade_launch_id",
  "ade_launch_join",
  "ade_machine_key",
  "ade_made_by_agent",
  "github_token",
]);

/**
 * Fail-closed zero-token assertion executed right before provisioning any disposable
 * Verify box (Linux, Full VM, or Mac). Throws `VerifyZeroTokenViolationError` if any
 * personal token, launch join credential, vault reference, or AI key is present.
 */
export function assertZeroTokenVerifyEnv(
  env: Record<string, string>,
  metadata: Record<string, string>,
  runId: string,
): void {
  for (const [key, value] of Object.entries(env)) {
    if (FORBIDDEN_VERIFY_ENV_PATTERN.test(key)) {
      throw new VerifyZeroTokenViolationError(`Forbidden env key on Verify runner: ${key}`);
    }
    if (!VERIFY_ALLOWED_ENV_KEYS.has(key)) {
      throw new VerifyZeroTokenViolationError(`Disallowed env key on Verify runner: ${key}`);
    }
    if (key !== "ADE_VERIFY_ZERO_TOKEN" && SENSITIVE_ENV_KEY_PATTERN.test(key)) {
      throw new VerifyZeroTokenViolationError(`Sensitive env key on Verify runner: ${key}`);
    }
    if (SECRET_VALUE_PATTERN.test(value)) {
      SECRET_VALUE_PATTERN.lastIndex = 0;
      throw new VerifyZeroTokenViolationError(`Credential-shaped value detected in Verify env key: ${key}`);
    }
    SECRET_VALUE_PATTERN.lastIndex = 0;
  }
  if (env.ADE_VERIFY_RUNNER !== "1" || env.ADE_VERIFY_ZERO_TOKEN !== "1" || env.ADE_VERIFY_RUN_ID !== runId) {
    throw new VerifyZeroTokenViolationError("Verify runner env is missing mandatory zero-token markers.");
  }
  if (metadata[VERIFY_RUNNER_METADATA_KEY] !== "1" || metadata[VERIFY_ZERO_TOKEN_METADATA_KEY] !== "1" || metadata[VERIFY_RUN_ID_METADATA_KEY] !== runId) {
    throw new VerifyZeroTokenViolationError("Verify runner metadata is missing mandatory zero-token markers.");
  }
  for (const [key, value] of Object.entries(metadata)) {
    const lower = key.toLowerCase();
    if (FORBIDDEN_VERIFY_METADATA_KEYS.has(lower)) {
      throw new VerifyZeroTokenViolationError(`Forbidden metadata key on Verify runner: ${key}`);
    }
    if (lower !== VERIFY_ZERO_TOKEN_METADATA_KEY && SENSITIVE_ENV_KEY_PATTERN.test(lower)) {
      throw new VerifyZeroTokenViolationError(`Sensitive metadata key on Verify runner: ${key}`);
    }
    if (SECRET_VALUE_PATTERN.test(value)) {
      SECRET_VALUE_PATTERN.lastIndex = 0;
      throw new VerifyZeroTokenViolationError(`Credential-shaped value detected in Verify metadata key: ${key}`);
    }
    SECRET_VALUE_PATTERN.lastIndex = 0;
  }
}

/**
 * Strips known secret values (raw, JSON-escaped, URL-encoded, base64) and common
 * token/credential shapes (including `Bearer` and `Basic` auth headers) from logs/outputs.
 */
export function stripVerifySecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  const variants = new Set<string>();
  for (const raw of secrets) {
    if (!raw || raw.length < 4) continue;
    variants.add(raw);
    try {
      const encoded = encodeURIComponent(raw);
      if (encoded !== raw) variants.add(encoded);
    } catch { /* ignore */ }
    try {
      const b64 = btoa(raw);
      if (b64.length >= 6) variants.add(b64);
    } catch { /* ignore */ }
    try {
      const basicB64 = btoa(`x-access-token:${raw}`);
      if (basicB64.length >= 6) variants.add(basicB64);
    } catch { /* ignore */ }
    const jsonEscaped = JSON.stringify(raw).slice(1, -1);
    if (jsonEscaped !== raw) variants.add(jsonEscaped);
  }
  const ordered = [...variants].sort((a, b) => b.length - a.length);
  for (const needle of ordered) {
    if (needle && out.includes(needle)) out = out.split(needle).join("[REDACTED]");
  }
  out = out.replace(SECRET_VALUE_PATTERN, "[REDACTED]");
  SECRET_VALUE_PATTERN.lastIndex = 0;
  return out;
}

/** Safe git branch/ref name validator (blocks shell metacharacters, leading `-`, `..`, NUL, whitespace). */
const SAFE_GIT_REF = /^(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\/\/)(?!.*\\)[A-Za-z0-9._/-]{1,250}$/;
export function isSafeVerifyGitRef(ref: string): boolean {
  return Boolean(ref) && !ref.endsWith(".") && !ref.endsWith("/") && !ref.startsWith("/") && SAFE_GIT_REF.test(ref);
}

/** Safe POSIX single-quote wrapper. */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Safe env var name for Verify-scoped project secrets (uppercase ASCII identifier). */
const SAFE_SECRET_ENV_NAME = /^[A-Z][A-Z0-9_]{0,127}$/;

/**
 * Prelude script executed immediately after a disposable Verify box boots, BEFORE
 * any git fetch, dependency install, or PR code runs:
 * - Holds the entrypoint supervisor dormant (`$ADE_HOME/brain.snapshot-hold`).
 * - Fails closed (exit 42) if any CTO brain process is running, or if ANY personal
 *   credential file (`~/.ade`, `~/.daex`, `~/drive/.ade`, gh/git/ssh/AI auth) or
 *   forbidden env var exists on the box.
 */
export function buildZeroTokenPreludeScript(homeDir?: string): string {
  const homeAssign = homeDir ? `HOME_DIR=${shQuote(homeDir)}` : 'HOME_DIR="${HOME:-/home/node}"';
  const hold = shQuote(SNAPSHOT_HOLD_MARKER);
  return [
    "set -eu",
    homeAssign,
    'ADE_DIR="${ADE_HOME:-$HOME_DIR/.ade}"',
    'mkdir -p "$ADE_DIR"',
    `: > "$ADE_DIR/"${hold}`,
    'if [ "$(id -u)" -eq 0 ] && id -u node >/dev/null 2>&1; then chown node:node "$ADE_DIR/"' + hold + ' 2>/dev/null || true; fi',
    "# Fail closed if a persistent CTO brain daemon is running inside a Verify sandbox.",
    'if command -v pgrep >/dev/null 2>&1 && pgrep -f -- "[-]-role cto serve" >/dev/null 2>&1; then echo "DAEX_VERIFY_ZERO_TOKEN_LEAK:brain_running" >&2; exit 42; fi',
    "# Fail closed if any personal token or AI credential env var leaked into the sandbox.",
    'for _v in ADE_LAUNCH_ID ADE_LAUNCH_JOIN GITHUB_TOKEN GH_TOKEN GITHUB_OAUTH_TOKEN GITHUB_PAT ADE_GITHUB_TOKEN GIT_ASKPASS ADE_ACCOUNT_TOKEN ADE_CLERK_TOKEN ANTHROPIC_API_KEY OPENAI_API_KEY GEMINI_API_KEY GOOGLE_API_KEY OPENROUTER_API_KEY XAI_API_KEY CLAUDE_CODE_OAUTH_TOKEN; do',
    '  eval "_val=\\${$_v:-}"',
    '  if [ -n "$_val" ]; then echo "DAEX_VERIFY_ZERO_TOKEN_LEAK:env:$_v" >&2; exit 42; fi',
    "done",
    "# Fail closed if any personal credential or vault artifact exists on disk (Linux, macOS, ~/.daex, ~/drive/.ade).",
    'for _p in "$ADE_DIR/secrets" "$ADE_DIR/vault" "$ADE_DIR/vault.db" "$ADE_DIR/github.token.v1" "$HOME_DIR/.daex/secrets" "$HOME_DIR/.daex/vault" "$HOME_DIR/drive/.ade/secrets" "$HOME_DIR/drive/.ade/vault" "$HOME_DIR/.git-credentials" "$HOME_DIR/.gitconfig" "$HOME_DIR/.config/gh" "$HOME_DIR/.netrc" "$HOME_DIR/.claude" "$HOME_DIR/.codex" "$HOME_DIR/.gemini" "$HOME_DIR/.opencode"; do',
    '  if [ -e "$_p" ]; then echo "DAEX_VERIFY_ZERO_TOKEN_LEAK:path:$_p" >&2; exit 42; fi',
    "done",
    'if ls "$HOME_DIR/.ssh"/id_* >/dev/null 2>&1; then echo "DAEX_VERIFY_ZERO_TOKEN_LEAK:ssh" >&2; exit 42; fi',
    'if find "$ADE_DIR" -maxdepth 3 -name "*github.token.v1*" 2>/dev/null | grep -q .; then echo "DAEX_VERIFY_ZERO_TOKEN_LEAK:github_token_file" >&2; exit 42; fi',
    'echo "DAEX_VERIFY_ZERO_TOKEN_OK=1"',
  ].join("\n");
}

/**
 * Fetches clean `BASE` (`baseRef`) into the repo directory using a short-lived
 * single-repo `contents: read` token passed ONLY via an ephemeral `0600`
 * `GIT_CONFIG_GLOBAL` wiped IMMEDIATELY after `git fetch` (BEFORE `git checkout`)
 * and in `trap`. Disables hooks/LFS/fsmonitor, sets `refs/remotes/origin/HEAD`,
 * materializes lean-primary checkouts, and computes lockfile hash in exact
 * `repoSnapshotScrub.ts:lockhash()` format.
 */
export function buildCleanMainFetchScript(args: {
  repo: string;
  baseRef: string;
  repoDir?: string;
  readToken?: string;
  useEnvToken?: boolean;
  snapshotCommitSha?: string | null;
}): string {
  if (!isSafeVerifyGitRef(args.baseRef)) throw new Error("Unsafe baseRef");
  const repoDir = args.repoDir ?? `/home/node/Projects/${args.repo.split("/")[1] ?? "repo"}`;
  const originUrl = `https://github.com/${args.repo}.git`;
  const basic = args.useEnvToken ? null : btoa(`x-access-token:${args.readToken ?? ""}`);
  const lockfileList = SNAPSHOT_LOCKFILE_NAMES.map((name) => shQuote(name)).join(" ");
  return [
    "set -eu",
    `REPO_DIR=${shQuote(repoDir)}`,
    `ORIGIN_URL=${shQuote(originUrl)}`,
    `BASE_REF=${shQuote(args.baseRef)}`,
    `SNAP_SHA=${shQuote(args.snapshotCommitSha ?? "")}`,
    'TMP_DIR=$(mktemp -d)',
    'cleanup() { rm -rf "$TMP_DIR"; unset GIT_CONFIG_GLOBAL DAEX_VERIFY_GIT_AUTH_B64 2>/dev/null || true; }',
    "trap cleanup EXIT INT TERM",
    'chmod 700 "$TMP_DIR"',
    'TMP_CFG="$TMP_DIR/gitconfig"',
    basic !== null
      ? `(umask 077; printf '[http "https://github.com/"]\\n\\textraHeader = AUTHORIZATION: Basic %s\\n' ${shQuote(basic)} > "$TMP_CFG")`
      : '(umask 077; printf \'[http "https://github.com/"]\\n\\textraHeader = AUTHORIZATION: Basic %s\\n\' "${DAEX_VERIFY_GIT_AUTH_B64:?}" > "$TMP_CFG"); unset DAEX_VERIFY_GIT_AUTH_B64',
    'export GIT_CONFIG_GLOBAL="$TMP_CFG"',
    'export GIT_TERMINAL_PROMPT=0',
    'if [ ! -d "$REPO_DIR/.git" ]; then',
    '  mkdir -p "$(dirname "$REPO_DIR")"',
    `  git ${SAFE_GIT_FLAGS} init -q "$REPO_DIR"`,
    `  git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} remote add origin "$ORIGIN_URL"`,
    "else",
    `  git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} remote set-url origin "$ORIGIN_URL"`,
    "fi",
    `git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} config --local --unset-all remote.origin.partialclonefilter 2>/dev/null || true`,
    `git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} fetch --no-tags --no-write-fetch-head --prune origin "+refs/heads/$BASE_REF:refs/remotes/origin/$BASE_REF"`,
    "# Prefetch missing blobs on partial-clone snapshots while the read-only token is valid (zero checkout/hooks).",
    `if [ "$(git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} config --local --get remote.origin.promisor 2>/dev/null || true)" = "true" ]; then`,
    `  git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} ls-tree -r --object-only "refs/remotes/origin/$BASE_REF" | git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} cat-file --batch-check >/dev/null 2>&1 || true`,
    "fi",
    'rm -f "$REPO_DIR/.git/FETCH_HEAD"',
    "# Wipe ephemeral auth config IMMEDIATELY after fetch & blob prefetch, BEFORE checkout/reset/inspection.",
    'rm -rf "$TMP_DIR"; unset GIT_CONFIG_GLOBAL',
    `git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} symbolic-ref refs/remotes/origin/HEAD "refs/remotes/origin/$BASE_REF"`,
    `if [ "$(git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} config --local --get daex.leanPrimary 2>/dev/null || true)" = "true" ]; then`,
    `  git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} ls-files -z | git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} update-index -z --no-skip-worktree --stdin 2>/dev/null || true`,
    `  git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} config --local --unset daex.leanPrimary 2>/dev/null || true`,
    "fi",
    `git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} checkout -q -B "$BASE_REF" "refs/remotes/origin/$BASE_REF"`,
    `git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} reset --hard -q "refs/remotes/origin/$BASE_REF"`,
    'if [ "$(id -u)" -eq 0 ] && id -u node >/dev/null 2>&1; then chown -R node:node "$REPO_DIR" 2>/dev/null || true; fi',
    `CLEAN_HEAD=$(git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} rev-parse HEAD)`,
    'COMMITS_BEHIND=0',
    'LOCKFILE_DIFF=""',
    `if [ -n "$SNAP_SHA" ] && git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} cat-file -e "$SNAP_SHA^{commit}" 2>/dev/null; then`,
    `  COMMITS_BEHIND=$(git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} rev-list --count "$SNAP_SHA..HEAD" 2>/dev/null || echo 0)`,
    `  if [ -n "$(git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} diff --name-only "$SNAP_SHA" HEAD -- ${lockfileList} 2>/dev/null || true)" ]; then LOCKFILE_DIFF=1; else LOCKFILE_DIFF=0; fi`,
    "fi",
    "# Exact match with repoSnapshotScrub.ts:lockhash() (semicolon-delimited lf:sha256;).",
    '_lh_in=""',
    `for _lf in ${lockfileList}; do`,
    '  if [ -f "$REPO_DIR/$_lf" ]; then',
    '    _lh_h=$(sha256sum "$REPO_DIR/$_lf" 2>/dev/null | awk \'{print $1}\' || shasum -a 256 "$REPO_DIR/$_lf" | awk \'{print $1}\')',
    '    _lh_in="${_lh_in}${_lf}:${_lh_h};"',
    "  fi",
    "done",
    'LOCK_HASH=""',
    'if [ -n "$_lh_in" ]; then LOCK_HASH=$(printf "%s" "$_lh_in" | (sha256sum 2>/dev/null || shasum -a 256) | awk \'{print $1}\'); fi',
    'DEPS_PRESENT=1',
    'if [ -f "$REPO_DIR/package.json" ] && [ ! -d "$REPO_DIR/node_modules" ]; then DEPS_PRESENT=0; fi',
    `if [ -z "$(git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} status --porcelain --untracked-files=no)" ]; then CLEAN_TREE=1; else CLEAN_TREE=0; fi`,
    'echo "DAEX_VERIFY_CLEAN_HEAD=$CLEAN_HEAD"',
    'echo "DAEX_VERIFY_COMMITS_BEHIND=$COMMITS_BEHIND"',
    'echo "DAEX_VERIFY_LOCKFILE_HASH=$LOCK_HASH"',
    'echo "DAEX_VERIFY_LOCKFILE_DIFF=$LOCKFILE_DIFF"',
    'echo "DAEX_VERIFY_DEPS_PRESENT=$DEPS_PRESENT"',
    'echo "DAEX_VERIFY_CLEAN_TREE=$CLEAN_TREE"',
  ].join("\n");
}

/** Wraps a command script to drop root privileges to `node` when running as uid 0 on Linux. */
function runUnprivilegedShell(innerLines: readonly string[]): string {
  const inner = innerLines.join("\n");
  return [
    "set -eu",
    'if [ "$(id -u)" -eq 0 ] && id -u node >/dev/null 2>&1; then',
    `  exec su -s /bin/sh node -c ${shQuote(inner)}`,
    "else",
    `  exec /bin/sh -eu -c ${shQuote(inner)}`,
    "fi",
  ].join("\n");
}

/**
 * Runs clean-`main` dependency installation commands as unprivileged `node` BEFORE
 * untrusted PR code touches disk and BEFORE triggering the shared scrubbed snapshot fork.
 * Runs with ZERO secrets, ZERO GitHub tokens, and ZERO AI provider keys, and re-checks
 * git working tree cleanliness after install.
 */
export function buildCleanMainInstallScript(repoDir: string, installCommands: readonly string[]): string {
  const inner = [
    "set -eu",
    `REPO_DIR=${shQuote(repoDir)}`,
    'cd "$REPO_DIR"',
    "unset GITHUB_TOKEN GH_TOKEN GITHUB_OAUTH_TOKEN GITHUB_PAT ADE_GITHUB_TOKEN GIT_ASKPASS ADE_ACCOUNT_TOKEN ADE_CLERK_TOKEN ADE_LAUNCH_ID ADE_LAUNCH_JOIN ANTHROPIC_API_KEY OPENAI_API_KEY GEMINI_API_KEY GOOGLE_API_KEY OPENROUTER_API_KEY XAI_API_KEY CLAUDE_CODE_OAUTH_TOKEN DAEX_VERIFY_GIT_AUTH_B64",
    ...installCommands,
    `if [ -z "$(git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} status --porcelain --untracked-files=no)" ]; then POST_CLEAN=1; else POST_CLEAN=0; fi`,
    'echo "DAEX_VERIFY_POST_INSTALL_CLEAN=$POST_CLEAN"',
    'echo "DAEX_VERIFY_CLEAN_INSTALL_OK=1"',
  ];
  return runUnprivilegedShell(inner);
}

/**
 * Fetches `refs/pull/<prNumber>/head` into a private ref using an ephemeral `0600`
 * read-only token (wiped in `trap`). Verifies fetched SHA matches GitHub's authoritative
 * `headSha`. NEVER runs `git checkout` while the token exists!
 */
export function buildPrFetchScript(args: {
  repo: string;
  runId: string;
  prNumber: number;
  headSha: string;
  repoDir?: string;
  readToken?: string;
  useEnvToken?: boolean;
}): string {
  if (!VERIFY_ID.test(args.runId) || !VERIFY_SHA.test(args.headSha)) throw new Error("Unsafe PR fetch parameters");
  const repoDir = args.repoDir ?? `/home/node/Projects/${args.repo.split("/")[1] ?? "repo"}`;
  const basic = args.useEnvToken ? null : btoa(`x-access-token:${args.readToken ?? ""}`);
  const prRef = `refs/daex/verify/${args.runId}/head`;
  return [
    "set -eu",
    `REPO_DIR=${shQuote(repoDir)}`,
    `PR_REF=${shQuote(prRef)}`,
    `EXPECTED_SHA=${shQuote(args.headSha)}`,
    'TMP_DIR=$(mktemp -d)',
    'cleanup() { rm -rf "$TMP_DIR"; unset GIT_CONFIG_GLOBAL DAEX_VERIFY_GIT_AUTH_B64 2>/dev/null || true; }',
    "trap cleanup EXIT INT TERM",
    'chmod 700 "$TMP_DIR"',
    'TMP_CFG="$TMP_DIR/gitconfig"',
    basic !== null
      ? `(umask 077; printf '[http "https://github.com/"]\\n\\textraHeader = AUTHORIZATION: Basic %s\\n' ${shQuote(basic)} > "$TMP_CFG")`
      : '(umask 077; printf \'[http "https://github.com/"]\\n\\textraHeader = AUTHORIZATION: Basic %s\\n\' "${DAEX_VERIFY_GIT_AUTH_B64:?}" > "$TMP_CFG"); unset DAEX_VERIFY_GIT_AUTH_B64',
    'export GIT_CONFIG_GLOBAL="$TMP_CFG"',
    'export GIT_TERMINAL_PROMPT=0',
    `git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} config --local --unset-all remote.origin.partialclonefilter 2>/dev/null || true`,
    `git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} fetch --no-tags --no-write-fetch-head origin "+refs/pull/${args.prNumber}/head:$PR_REF" || true`,
    `if [ "$(git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} rev-parse "$PR_REF" 2>/dev/null || true)" != "$EXPECTED_SHA" ]; then`,
    `  git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} fetch --no-tags --no-write-fetch-head origin "$EXPECTED_SHA"`,
    `  git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} update-ref "$PR_REF" "$EXPECTED_SHA"`,
    "fi",
    `if [ "$(git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} config --local --get remote.origin.promisor 2>/dev/null || true)" = "true" ]; then`,
    `  git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} ls-tree -r --object-only "$PR_REF" | git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} cat-file --batch-check >/dev/null 2>&1 || true`,
    "fi",
    'rm -f "$REPO_DIR/.git/FETCH_HEAD"',
    'rm -rf "$TMP_DIR"; unset GIT_CONFIG_GLOBAL',
    `ACTUAL_SHA=$(git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} rev-parse "$PR_REF")`,
    'if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then echo "DAEX_VERIFY_SHA_MISMATCH:$ACTUAL_SHA" >&2; exit 43; fi',
    'echo "DAEX_VERIFY_PR_FETCHED=$ACTUAL_SHA"',
  ].join("\n");
}

/**
 * Checks out the already-fetched PR commit strictly AFTER the read-only GitHub token
 * has been revoked on GitHub. Runs with hooks/LFS/fsmonitor disabled, drops ownership
 * to `node:node`, and NEVER checks out external fork PRs (`isFork`).
 */
export function buildPrCheckoutScript(args: {
  runId: string;
  isFork: boolean;
  repoDir: string;
}): string {
  if (!VERIFY_ID.test(args.runId)) throw new Error("Unsafe PR checkout parameters");
  if (args.isFork) {
    return [
      "set -eu",
      "# Fork PR: NEVER check out untrusted fork code into an executable working tree.",
      'echo "DAEX_VERIFY_PR_CHECKOUT=fork_skipped"',
    ].join("\n");
  }
  const prRef = `refs/daex/verify/${args.runId}/head`;
  return [
    "set -eu",
    `REPO_DIR=${shQuote(args.repoDir)}`,
    `PR_REF=${shQuote(prRef)}`,
    `git -C "$REPO_DIR" ${SAFE_GIT_FLAGS} checkout -q --detach "$PR_REF"`,
    'if [ "$(id -u)" -eq 0 ] && id -u node >/dev/null 2>&1; then chown -R node:node "$REPO_DIR" 2>/dev/null || true; fi',
    'echo "DAEX_VERIFY_PR_CHECKOUT=ok"',
  ].join("\n");
}

/**
 * Builds the isolated unprivileged execution script for untrusted PR verification:
 * - Strictly enforces fork zero-secret + no-code-execution isolation (`isFork || !runsCode`
 *   -> ZERO Verify secrets injected and ZERO PR commands executed).
 * - Drops root privileges to `node` and scrubs all personal GitHub / DAEX / AI provider
 *   credentials from the child env so untrusted PR scripts can NEVER read AI keys.
 * - Injects ONLY Verify-scoped secrets (`verifySecrets`) into the trusted same-repo child
 *   process (never written to disk or snapshot).
 */
export function buildIsolatedVerifyRunScript(args: {
  repoDir: string;
  isFork: boolean;
  runsCode: boolean;
  bootRecipe: VerifyBootRecipe | null;
  verifySecrets: Record<string, string>;
  runId?: string;
  callbackToken?: string;
}): { script: string; injectedSecretNames: string[]; runsUntrustedCode: boolean } {
  const effectiveRunsCode = !args.isFork && args.runsCode;
  const effectiveSecrets: Record<string, string> = {};
  if (effectiveRunsCode) {
    for (const [name, value] of Object.entries(args.verifySecrets)) {
      if (SAFE_SECRET_ENV_NAME.test(name) && !FORBIDDEN_VERIFY_ENV_PATTERN.test(name)) {
        effectiveSecrets[name] = value;
      }
    }
  }
  const inner = [
    "set -eu",
    `cd ${shQuote(args.repoDir)}`,
    "# Strip any AI subscription/API keys, personal GitHub tokens, or DAEX launch/vault vars before untrusted code.",
    "unset GITHUB_TOKEN GH_TOKEN GITHUB_OAUTH_TOKEN GITHUB_PAT ADE_GITHUB_TOKEN GIT_ASKPASS ADE_ACCOUNT_TOKEN ADE_CLERK_TOKEN ADE_LAUNCH_ID ADE_LAUNCH_JOIN ANTHROPIC_API_KEY OPENAI_API_KEY GEMINI_API_KEY GOOGLE_API_KEY OPENROUTER_API_KEY XAI_API_KEY CLAUDE_CODE_OAUTH_TOKEN DAEX_VERIFY_GIT_AUTH_B64 DAEX_VERIFY_CALLBACK_TOKEN",
  ];
  if (!effectiveRunsCode) {
    if (args.runId && args.callbackToken) {
      inner.push(
        `if command -v daex-verify-driver >/dev/null 2>&1; then env DAEX_VERIFY_RUN_ID=${shQuote(args.runId)} DAEX_VERIFY_CALLBACK_TOKEN=${shQuote(args.callbackToken)} daex-verify-driver --read-only & echo "DAEX_VERIFY_DRIVER_PID=$!"; fi`,
      );
    }
    inner.push('echo "DAEX_VERIFY_MODE=code_only_no_secrets"');
    return { script: runUnprivilegedShell(inner), injectedSecretNames: [], runsUntrustedCode: false };
  }
  const envPrefix = Object.entries(effectiveSecrets)
    .map(([k, v]) => `${k}=${shQuote(v)}`)
    .join(" ");
  const lockfileList = SNAPSHOT_LOCKFILE_NAMES.map((name) => shQuote(name)).join(" ");
  // Only run standalone smoke commands when no app start command is required (smoke commands
  // paired with `bootRecipe.start` require the full review driver to boot the app and port).
  const smokeCommands = args.bootRecipe?.start ? [] : (args.bootRecipe?.smoke ?? []);
  const installCommands = args.bootRecipe?.install ?? [];
  if (smokeCommands.length > 0 && installCommands.length > 0) {
    // Re-run install on the PR checkout if PR changed a lockfile or node_modules is missing,
    // strictly after token revocation and outside the shared snapshot.
    inner.push(
      `if [ -f package.json ] && [ ! -d node_modules ] || [ -n "$(git ${SAFE_GIT_FLAGS} diff --name-only HEAD~1 HEAD -- ${lockfileList} 2>/dev/null || true)" ]; then`,
      ...installCommands.map((cmd) => `  sh -eu -c ${shQuote(cmd)}`),
      "fi",
    );
  }
  for (const cmd of smokeCommands) {
    inner.push(envPrefix ? `env ${envPrefix} sh -eu -c ${shQuote(cmd)}` : `sh -eu -c ${shQuote(cmd)}`);
  }
  if (args.runId && args.callbackToken) {
    inner.push(
      `if command -v daex-verify-driver >/dev/null 2>&1; then env DAEX_VERIFY_RUN_ID=${shQuote(args.runId)} DAEX_VERIFY_CALLBACK_TOKEN=${shQuote(args.callbackToken)} daex-verify-driver & echo "DAEX_VERIFY_DRIVER_PID=$!"; fi`,
    );
  }
  inner.push('echo "DAEX_VERIFY_ISOLATED_RUN_OK=1"');
  return {
    script: runUnprivilegedShell(inner),
    injectedSecretNames: Object.keys(effectiveSecrets),
    runsUntrustedCode: true,
  };
}

/* ---- Short-Lived Single-Repo Read-Only GitHub Token via Webhook Relay ---- */

export type VerifyReadTokenEnv = Pick<CloudEnv, "WEBHOOK_RELAY"> & { CLOUD_EVENT_WAKE_SECRET?: string };

export async function mintVerifyReadOnlyToken(
  env: VerifyReadTokenEnv,
  repo: string,
): Promise<{ token: string; expiresAt: string | null }> {
  const secret = env.CLOUD_EVENT_WAKE_SECRET?.trim();
  if (!env.WEBHOOK_RELAY || !secret) {
    throw new Error("GitHub read-only token relay is not configured on this server.");
  }
  const response = await env.WEBHOOK_RELAY.fetch("https://webhook-relay.internal/github/verify/read-token", {
    method: "POST",
    headers: { "content-type": "application/json", [CLOUD_EVENT_WAKE_HEADER]: secret },
    body: JSON.stringify({ repo }),
    signal: AbortSignal.timeout(READ_TOKEN_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => null) as {
    token?: unknown;
    expiresAt?: unknown;
    permissions?: Record<string, unknown>;
    error?: unknown;
  } | null;
  if (!response.ok || typeof body?.token !== "string" || !body.token.trim()) {
    throw new Error(clippedText(body?.error, 200) ?? `Failed to mint read-only GitHub token (${response.status}).`);
  }
  // Fail closed (M5): require explicit permissions object containing ONLY contents:read (and optional metadata:read).
  const perms = body.permissions;
  const unexpected = perms && typeof perms === "object" && !Array.isArray(perms)
    ? Object.entries(perms).filter(([k, v]) => !((k === "contents" || k === "metadata") && v === "read"))
    : null;
  if (!perms || typeof perms !== "object" || Array.isArray(perms) || perms.contents !== "read" || !unexpected || unexpected.length > 0) {
    await revokeVerifyReadOnlyToken(env, body.token);
    throw new VerifyZeroTokenViolationError("GitHub read-only token carried missing or unexpected permissions.");
  }
  return { token: body.token, expiresAt: typeof body.expiresAt === "string" ? body.expiresAt : null };
}

export async function revokeVerifyReadOnlyToken(env: VerifyReadTokenEnv, token: string): Promise<boolean> {
  const secret = env.CLOUD_EVENT_WAKE_SECRET?.trim();
  if (!env.WEBHOOK_RELAY || !secret || !token) return false;
  try {
    const response = await env.WEBHOOK_RELAY.fetch("https://webhook-relay.internal/github/verify/revoke-token", {
      method: "POST",
      headers: { "content-type": "application/json", [CLOUD_EVENT_WAKE_HEADER]: secret },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(READ_TOKEN_TIMEOUT_MS),
    });
    if (!response.ok) {
      reportCloudFailure("cloud.verify_read_token_revoke_refused", { status: response.status });
      return false;
    }
    return true;
  } catch (error) {
    reportCloudFailure("cloud.verify_read_token_revoke_failed", {
      message: error instanceof Error ? error.message.slice(0, 160) : "unknown",
    });
    return false;
  }
}

/**
 * Mints a short-lived single-repo `contents: read` token, runs `fn(token)`, scrubs
 * any thrown error of the token value, and ALWAYS revokes the token in `finally` —
 * failing closed with `VerifyTokenRevokeError` if revocation does not succeed so
 * install/PR code NEVER runs with an unrevoked GitHub token.
 */
export async function withVerifyReadOnlyToken<T>(
  env: VerifyReadTokenEnv,
  repo: string,
  fn: (token: string) => Promise<T>,
): Promise<T> {
  const { token } = await mintVerifyReadOnlyToken(env, repo);
  let primaryError: unknown = null;
  let result: T | undefined;
  try {
    result = await fn(token);
  } catch (error) {
    primaryError = error instanceof Error
      ? new Error(stripVerifySecrets(error.message, [token]))
      : new Error(stripVerifySecrets(String(error), [token]));
  } finally {
    const revoked = await revokeVerifyReadOnlyToken(env, token);
    if (!revoked && primaryError === null) {
      primaryError = new VerifyTokenRevokeError("Failed to revoke short-lived GitHub read-only token before running repository code.");
    }
  }
  if (primaryError !== null) throw primaryError;
  return result as T;
}

/* ---- Runner Row Types & Helpers ---- */

export type VerifyRunnerRow = {
  run_id: string;
  user_id: string;
  repo_key: string;
  repo: string;
  instance_id: string;
  shape_kind: "linux" | "full_vm" | "mac";
  instance_type: "default" | "vm" | "mac";
  size_id: string;
  snapshot_id: string | null;
  snapshot_commit_sha: string | null;
  snapshot_lockfile_fingerprint: string | null;
  base_template_version: string | null;
  channel: string;
  disk_gb: number;
  state: string;
  untrusted_code_seen: number;
  async_driver: number;
  runner_token_hash: string;
  destroy_requested_at: number | null;
  destroyed_at: number | null;
  expires_at: number;
  error: string | null;
  created_at: number;
  updated_at: number;
};

type VerifyCloudJobParams = {
  runId: string;
  userId: string;
  repoKey: string;
  repo: string;
  shape: VerifyCloudShape;
  timeCapMinutes: number;
};

/** Stored in `cloud_jobs.facts_json` — NEVER stores plaintext `runnerToken` or any secret! */
type VerifyCloudJobFacts = {
  instanceId?: string;
  instanceType?: "default" | "vm" | "mac";
  repoDir?: string;
  snapshotId?: string | null;
  snapshotCommitSha?: string | null;
  snapshotLockfileFingerprint?: string | null;
  baseTemplateVersion?: string | null;
  channel?: CloudUpdateChannel;
  cleanHeadSha?: string | null;
  commitsBehind?: number;
  lockfileHash?: string | null;
  lockfileDiff?: boolean | null;
  depsPresent?: boolean;
  cleanTree?: boolean;
};

export type VerifyCloudRunnerDeps = {
  provider: CloudProvider | null;
  waitUntil?: CloudWaitUntil;
  jobDeps?: CloudJobDeps;
  onlineWindowMs?: number;
};

type VerifyRunRowLite = {
  run_id: string;
  user_id: string;
  repo_key: string;
  repo: string;
  pr_number: number;
  is_fork: number;
  head_sha: string;
  base_sha: string;
  head_ref: string;
  base_ref: string;
  status: string;
  target_json: string;
  steps_json: string;
  runner_instance_id: string | null;
  rate_milli: number;
  reserved_milli: number;
  credits_milli: number;
  billed_milli: number;
  started_at: number | null;
  created_at: number;
  updated_at: number;
};

type VerifyRepoRowLite = {
  user_id: string;
  repo_key: string;
  repo: string;
  enabled: number;
  config_json: string;
  default_branch: string | null;
  access_checked_at: number;
  snapshot_refreshed_at: number | null;
};

const MAC_VERIFY_ID_PREFIX = "macverify:";
const verifyMacLabelOf = (env: Pick<CloudEnv, "MAC_LABEL_PREFIX">, runId: string): string => `${macLabelPrefix(env)}verify:${runId}`;
const macSessionIdOfRunnerInstance = (instanceId: string): string =>
  instanceId.startsWith(MAC_VERIFY_ID_PREFIX) ? instanceId.slice(MAC_VERIFY_ID_PREFIX.length) : instanceId;

function randomTokenHex(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function repoDirFor(repo: string, isMac: boolean): string {
  const rawName = repo.split("/")[1] ?? "repo";
  const safeName = rawName.replace(/[^A-Za-z0-9._-]/g, "_") || "repo";
  return isMac ? `/tmp/daex-verify/${safeName}` : `/home/node/Projects/${safeName}`;
}

function parseStepMarker(stdout: string, key: string): string | null {
  const prefix = `${key}=`;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith(prefix)) return line.slice(prefix.length).trim();
  }
  return null;
}

function updateRunStepList(stepsJson: string, id: VerifyRunStep["id"], status: VerifyRunStep["status"], now: number, detail?: string | null): string {
  const parsed = parseVerifySteps(JSON.parse(stepsJson)) ?? [];
  const next = parsed.map((step) => {
    if (step.id !== id) return step;
    return {
      ...step,
      status,
      startedAt: step.startedAt ?? now,
      endedAt: status === "done" || status === "failed" || status === "skipped" || status === "cancelled" ? now : null,
      detail: detail === undefined ? step.detail : detail,
    };
  });
  return JSON.stringify(next);
}

/**
 * Executes a shell command on a disposable Verify runner (Agent 37 `exec` for Linux/VM,
 * NoMac session jobs API with polling up to `timeoutMs` for Cloud Mac).
 * Optional `ephemeralEnv` passes single-use auth (e.g. `DAEX_VERIFY_GIT_AUTH_B64`) on
 * NoMac without embedding it in persisted `argv`.
 */
async function execOnRunner(
  env: CloudEnv,
  provider: CloudProvider,
  instanceType: "default" | "vm" | "mac",
  instanceId: string,
  script: string,
  timeoutMs: number,
  jobKey: string,
  ephemeralEnv?: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (instanceType !== "mac") {
    return await provider.exec(instanceId, script, timeoutMs);
  }
  const sessionId = macSessionIdOfRunnerInstance(instanceId);
  const deadline = Date.now() + timeoutMs;
  const firstWait = Math.max(5, Math.min(50, Math.floor(timeoutMs / 1000)));
  let answer = await macCall(
    env,
    "POST",
    `/mac/sessions/${encodeURIComponent(sessionId)}/jobs?wait=${firstWait}`,
    {
      argv: ["/bin/bash", "-lc", script],
      env: { ADE_VERIFY_RUNNER: "1", ADE_VERIFY_ZERO_TOKEN: "1", ...(ephemeralEnv ?? {}) },
      timeout_seconds: Math.max(30, Math.ceil(timeoutMs / 1000)),
    },
    jobKey,
    waitTimeoutMs(firstWait),
  );
  let job = (answer.body?.job ?? answer.body) as { id?: unknown; state?: unknown; exit_code?: unknown; stdout?: unknown; stderr?: unknown } | null;
  // Poll NoMac job to completion up to `timeoutMs` (handles commands > 50s cleanly, H3).
  while (
    answer.status < 400
    && typeof job?.exit_code !== "number"
    && typeof job?.id === "string"
    && Date.now() < deadline
  ) {
    const remainingSec = Math.max(1, Math.min(50, Math.ceil((deadline - Date.now()) / 1000)));
    answer = await macCall(
      env,
      "GET",
      `/mac/sessions/${encodeURIComponent(sessionId)}/jobs/${encodeURIComponent(job.id)}?wait=${remainingSec}`,
      undefined,
      undefined,
      waitTimeoutMs(remainingSec),
    );
    job = (answer.body?.job ?? answer.body) as { id?: unknown; state?: unknown; exit_code?: unknown; stdout?: unknown; stderr?: unknown } | null;
  }
  if (answer.status >= 400 || typeof job?.exit_code !== "number") {
    return {
      exitCode: typeof job?.exit_code === "number" ? job.exit_code : 1,
      stdout: typeof job?.stdout === "string" ? job.stdout : "",
      stderr: typeof job?.stderr === "string" ? job.stderr : `NoMac exec failed (${answer.status})`,
    };
  }
  return {
    exitCode: job.exit_code,
    stdout: typeof job.stdout === "string" ? job.stdout : "",
    stderr: typeof job.stderr === "string" ? job.stderr : "",
  };
}

/**
 * Destroys a disposable Verify provider instance (Agent 37 via `deleteEphemeralInstance`,
 * NoMac via `DELETE /mac/sessions/:id?confirm=true`). Idempotent on 404/410 (already gone).
 */
async function destroyVerifyInstance(
  env: CloudEnv,
  provider: Pick<CloudProvider, "deleteInstance"> | null,
  instanceType: "default" | "vm" | "mac",
  instanceId: string,
  runId: string,
  reason: string,
): Promise<boolean> {
  if (instanceType === "mac") {
    if (!env.NOMAC_API_KEY?.trim()) return false;
    const sessionId = macSessionIdOfRunnerInstance(instanceId);
    const answer = await macCall(env, "DELETE", `/mac/sessions/${encodeURIComponent(sessionId)}?confirm=true`);
    if (answer.status === 404 || answer.status === 410 || (answer.status >= 200 && answer.status < 300)) return true;
    reportCloudFailure("cloud.verify_mac_destroy_failed", { runId, sessionId, reason, status: answer.status }, "cloud-mac");
    return false;
  }
  if (!provider) return false;
  return await deleteEphemeralInstance(
    provider,
    instanceId,
    { kind: "verify_runner", ownerId: runId, reason },
    env,
  );
}

/** Records unverified-free compute spend for a Verify runner so free-plan spend backstops stay accurate (B6). */
async function unverifiedSpendStatementsForRunner(
  env: CloudEnv,
  runner: Pick<VerifyRunnerRow, "run_id" | "user_id" | "instance_type" | "size_id" | "created_at">,
  now: number,
): Promise<D1PreparedStatement[]> {
  try {
    const account = await loadAccount(env, runner.user_id, now);
    // Never write raw deleted `user_id` rows back into `cloud_unverified_meters` after erasure (M1).
    if (account.deleted_at != null) return [];
    if (!(await isUnverifiedFreeAccount(env, account))) return [];
    const size = runner.instance_type === "mac" ? { type: "mac", cpu: 6, memoryGb: 8 } : (sizeOfKey(runner.size_id) ?? { type: runner.instance_type, cpu: 2, memoryGb: 4 });
    const micros = computeCostMicrosFor(Math.max(0, now - runner.created_at), size);
    return micros > 0 ? spendStatements(env, runner.user_id, "compute", micros, now, `verify:${runner.run_id}`) : [];
  } catch (error) {
    reportCloudFailure("cloud.verify_spend_meter_failed", {
      runId: runner.run_id,
      message: error instanceof Error ? error.message.slice(0, 160) : "unknown",
    });
    return [];
  }
}

/** Marks a Verify runner destroying, destroys its provider box, settles credits & unverified spend, and closes the row if confirmed deleted. */
async function destroyRunnerRow(
  env: CloudEnv,
  provider: Pick<CloudProvider, "deleteInstance"> | null,
  runner: Pick<VerifyRunnerRow, "run_id" | "user_id" | "instance_id" | "instance_type" | "size_id" | "created_at" | "destroyed_at">,
  now: number,
  reason: string,
  options?: { deleteRowOnConfirm?: boolean },
): Promise<boolean> {
  if (runner.destroyed_at != null) return true;
  await env.DB.prepare(`
    update cloud_verify_runners
    set state = 'destroying', destroy_requested_at = coalesce(destroy_requested_at, ?1), updated_at = ?1
    where run_id = ?2 and destroyed_at is null
  `).bind(now, runner.run_id).run();
  const deleted = await destroyVerifyInstance(env, provider, runner.instance_type, runner.instance_id, runner.run_id, reason);
  if (!deleted) return false;
  const spendStmts = await unverifiedSpendStatementsForRunner(env, runner, now);
  await env.DB.batch([
    options?.deleteRowOnConfirm
      ? env.DB.prepare("delete from cloud_verify_runners where run_id = ?").bind(runner.run_id)
      : env.DB.prepare(`
          update cloud_verify_runners
          set state = 'destroyed', destroyed_at = coalesce(destroyed_at, ?1), updated_at = ?1
          where run_id = ?2
        `).bind(now, runner.run_id),
    ...settleVerifyRunCreditsStatements(env, runner.user_id, runner.run_id, now),
    ...spendStmts,
  ]);
  logCloud("cloud.verify_runner_destroyed", { runId: runner.run_id, instanceId: runner.instance_id, reason });
  return true;
}

/** Immediately requests cancellation of the runner job and destroys the disposable Verify box for `runId`. */
export async function destroyVerifyRunnerForRun(
  env: CloudEnv,
  provider: Pick<CloudProvider, "deleteInstance"> | null,
  runId: string,
  now: number,
  reason: string,
  deps?: { waitUntil?: CloudWaitUntil; jobDeps?: CloudJobDeps },
): Promise<boolean> {
  const job = await env.DB.prepare(
    "select job_id from cloud_jobs where kind = ? and source_instance_id = ? and state not in ('done', 'failed', 'cancelled') limit 1",
  ).bind(VERIFY_CLOUD_JOB_KIND, runId).first<{ job_id: string }>();
  if (job) {
    await requestJobCancel(env, job.job_id, now).catch((error: unknown) => {
      reportCloudFailure("cloud.verify_job_cancel_failed", {
        runId,
        jobId: job.job_id,
        message: error instanceof Error ? error.message.slice(0, 160) : "unknown",
      });
    });
  }
  const runner = await env.DB.prepare(
    "select run_id, user_id, instance_id, instance_type, size_id, created_at, destroyed_at from cloud_verify_runners where run_id = ?",
  ).bind(runId).first<Pick<VerifyRunnerRow, "run_id" | "user_id" | "instance_id" | "instance_type" | "size_id" | "created_at" | "destroyed_at">>();
  if (!runner) return true;
  const ok = await destroyRunnerRow(env, provider, runner, now, reason);
  if (ok && deps?.jobDeps) {
    const dispatch = dispatchQueuedCloudVerifyRuns(env, { provider: deps.jobDeps.provider, waitUntil: deps.waitUntil, jobDeps: deps.jobDeps }, now).catch((error: unknown) => {
      reportCloudFailure("cloud.verify_dispatch_after_destroy_failed", {
        runId,
        message: error instanceof Error ? error.message.slice(0, 160) : "unknown",
      });
      return 0;
    });
    if (deps.waitUntil) deps.waitUntil(dispatch);
  }
  return ok;
}

/** Destroys all live Verify runners for a repository (or a specific PR when `prNumber` is provided). */
export async function destroyVerifyRunnersForRepo(
  env: CloudEnv,
  provider: Pick<CloudProvider, "deleteInstance"> | null,
  userId: string,
  repoKey: string,
  now: number,
  reason: string,
  options?: { prNumber?: number; exceptRunId?: string },
): Promise<number> {
  const rows = (await env.DB.prepare(`
    select vr.run_id, vr.user_id, vr.instance_id, vr.instance_type, vr.size_id, vr.created_at, vr.destroyed_at
    from cloud_verify_runners vr
    join cloud_verify_runs r on r.run_id = vr.run_id
    where vr.user_id = ?1 and vr.repo_key = ?2 and vr.destroyed_at is null
      and (?3 is null or r.pr_number = ?3)
      and (?4 is null or vr.run_id <> ?4)
      and r.status not in ('running')
  `).bind(userId, repoKey.toLowerCase(), options?.prNumber ?? null, options?.exceptRunId ?? null).all<Pick<VerifyRunnerRow, "run_id" | "user_id" | "instance_id" | "instance_type" | "size_id" | "created_at" | "destroyed_at">>()).results ?? [];
  let destroyed = 0;
  for (const runner of rows) {
    if (await destroyVerifyRunnerForRun(env, provider, runner.run_id, now, reason)) destroyed += 1;
  }
  return destroyed;
}

/** Destroys every disposable Verify runner belonging to an account (`accountDeletion.ts`, `safety.ts`). Throws if any delete failed so Clerk retries. */
export async function destroyAccountVerifyRunners(
  env: CloudEnv,
  provider: Pick<CloudProvider, "deleteInstance"> | null,
  userId: string,
  now: number,
): Promise<void> {
  const rows = (await env.DB.prepare(
    "select run_id, user_id, instance_id, instance_type, size_id, created_at, destroyed_at from cloud_verify_runners where user_id = ? and destroyed_at is null",
  ).bind(userId).all<Pick<VerifyRunnerRow, "run_id" | "user_id" | "instance_id" | "instance_type" | "size_id" | "created_at" | "destroyed_at">>()).results ?? [];
  let failed = 0;
  for (const runner of rows) {
    const ok = await destroyVerifyRunnerForRun(env, provider, runner.run_id, now, "account_deleted");
    if (!ok) failed += 1;
  }
  if (failed > 0) throw new Error(`verify_runner_delete_failed:${failed}`);
}

/* ---- Cloud Verify Dispatch & Queueing ---- */

function makeMinimalJobDeps(provider: CloudProvider | null, existing?: CloudJobDeps): CloudJobDeps {
  return existing ?? {
    provider,
    createComputer: async () => {
      throw new VerifyZeroTokenViolationError("Verify runners never use createComputer.");
    },
  };
}

/**
 * Transitions a queued Cloud Verify run to `running` (respecting `maxConcurrentRuns`,
 * free-plan eligibility, and credit balance) and starts its `cloud_jobs` state machine.
 */
export async function enqueueCloudVerifyRun(
  env: CloudEnv,
  runId: string,
  deps: VerifyCloudRunnerDeps,
  now: number,
): Promise<{ started: boolean; jobId?: string; reason?: string }> {
  const run = await env.DB.prepare("select * from cloud_verify_runs where run_id = ?").bind(runId).first<VerifyRunRowLite>();
  if (!run || run.status !== "queued") return { started: false, reason: "not_queued" };
  let target: VerifyMachineTarget;
  try {
    target = JSON.parse(run.target_json) as VerifyMachineTarget;
  } catch {
    return { started: false, reason: "invalid_target" };
  }
  if (target.kind !== "cloud") return { started: false, reason: "not_cloud_target" };
  const repoRow = await env.DB.prepare("select * from cloud_verify_repos where user_id = ? and repo_key = ?")
    .bind(run.user_id, run.repo_key).first<VerifyRepoRowLite>();
  if (!repoRow || repoRow.enabled !== 1) return { started: false, reason: "repo_disabled" };
  const parsed = parseVerifyRepoConfig(JSON.parse(repoRow.config_json));
  if (!parsed.ok) return { started: false, reason: "invalid_config" };
  const config = parsed.value;
  if (await isCloudBlocked(env, run.user_id)) return { started: false, reason: "account_blocked" };
  if (env.CLOUD_CREATES_PAUSED?.trim() === "1") return { started: false, reason: "creates_paused" };
  const size = verifyCloudSizeOf(target.shape);
  if (!size) return { started: false, reason: "unsupported_shape" };
  if (target.shape.kind === "mac" && !(await macReaches(env, run.user_id))) {
    return { started: false, reason: "mac_unavailable" };
  }
  // Verify GitHub push access freshness (and backfill missing `default_branch`) BEFORE
  // Cloud admission so expired/revoked accounts can never fetch private repos via installation token!
  if (now - repoRow.access_checked_at > VERIFY_PUSH_ACCESS_MS || !repoRow.default_branch?.trim()) {
    const access = await verifyPushAccess(env as unknown as GithubAppEnv, run.user_id, repoRow.repo);
    if (access.state === "missing" || (access.state === "ok" && !access.value.push)) {
      await env.DB.batch([
        env.DB.prepare("update cloud_verify_repos set enabled = 0, updated_at = ? where user_id = ? and repo_key = ?")
          .bind(now, run.user_id, run.repo_key),
        env.DB.prepare(`
          update cloud_verify_runs
          set status = 'cancelled', error = 'You can no longer push to this repository.', ${finalizeVerifyStepsSql("?1", "cancelled")}, ${CHARGE_ENDED_RUN_SQL.replace("?", "?1")}, ended_at = ?1, updated_at = ?1
          where user_id = ?2 and repo_key = ?3 and status in ('queued', 'running')
        `).bind(now, run.user_id, run.repo_key),
        ...settleUserVerifyCreditsStatements(env, run.user_id, now),
      ]);
      await destroyVerifyRunnersForRepo(env, deps.provider ?? null, run.user_id, run.repo_key, now, "push_access_lost");
      logCloud("cloud.verify_access_lost");
      return { started: false, reason: "push_access_lost" };
    }
    if (access.state !== "ok") {
      return { started: false, reason: access.state === "not_connected" ? "github_not_connected" : "push_access_unavailable" };
    }
    await env.DB.prepare(
      "update cloud_verify_repos set access_checked_at = ?, default_branch = coalesce(?, default_branch) where user_id = ? and repo_key = ?",
    ).bind(now, access.value.defaultBranch, run.user_id, run.repo_key).run();
  }
  const eligible = await checkVerifyCloudEligibility(env, run.user_id, now, { waitUntil: deps.waitUntil, checkConcurrency: true });
  if (!eligible.ok) {
    if (eligible.status === 403) {
      await env.DB.prepare(
        `update cloud_verify_runs set status = 'failed', error = ?1, ${finalizeVerifyStepsSql("?2", "failed")}, ended_at = ?2, updated_at = ?2 where run_id = ?3 and status = 'queued'`,
      ).bind(eligible.message, now, run.run_id).run();
    }
    return { started: false, reason: eligible.code };
  }
  // Admit using FIFO order so two concurrent queued runs never mutually self-DoS (H4).
  const creditCheck = await checkVerifyAccountCredits(env, run.user_id, run.reserved_milli, now, run.run_id, {
    createdAt: run.created_at,
    runId: run.run_id,
  });
  if (!creditCheck.ok) {
    await env.DB.prepare(
      `update cloud_verify_runs set status = 'failed', error = ?1, ${finalizeVerifyStepsSql("?2", "failed")}, ended_at = ?2, updated_at = ?2 where run_id = ?3 and status = 'queued'`,
    ).bind(creditCheck.message, now, run.run_id).run();
    return { started: false, reason: "out_of_credits" };
  }
  const scope = JSON.stringify([config.filters.pathInclude, config.filters.pathExclude]);
  const steps = updateRunStepList(run.steps_json, "snapshot_boot", "running", now, "Provisioning zero-token Verify sandbox…");
  const jobId = crypto.randomUUID();
  const params: VerifyCloudJobParams = {
    runId: run.run_id,
    userId: run.user_id,
    repoKey: run.repo_key,
    repo: run.repo,
    shape: target.shape,
    timeCapMinutes: config.computeConfig.timeCapMinutes,
  };
  // Atomically claim the run AND insert its `cloud_jobs` row in ONE D1 batch so a failed
  // job insert can never orphan a `running` run without a job!
  const [claimed] = await env.DB.batch([
    env.DB.prepare(`
      update cloud_verify_runs
      set status = 'running', started_at = ?1, updated_at = ?1, scope_json = ?2, steps_json = ?3
      where run_id = ?4 and status = 'queued'
        and (select count(*) from cloud_verify_runs where user_id = ?5 and repo_key = ?6 and status = 'running') < ?7
        and (
          select count(*) from (
            select run_id from cloud_verify_runs
            where user_id = ?5 and status = 'running' and json_extract(target_json, '$.kind') = 'cloud'
            union
            select run_id from cloud_verify_runners
            where user_id = ?5 and destroyed_at is null and state <> 'destroying'
          )
        ) < ?8
    `).bind(now, scope, steps, run.run_id, run.user_id, run.repo_key, config.computeConfig.maxConcurrentRuns, MAX_CONCURRENT_VERIFY_RUNNERS_PER_ACCOUNT),
    env.DB.prepare(`
      insert into cloud_jobs (
        job_id, kind, user_id, source_instance_id, source_name, params_json,
        state, step, message, next_at, step_started_at, created_at, updated_at, expires_at
      )
      select ?1, ?2, ?3, ?4, ?5, ?6, 'running', 'provision', ?7, ?8, ?8, ?8, ?8, ?9
      where exists (
        select 1 from cloud_verify_runs
        where run_id = ?4 and status = 'running' and started_at = ?8
      )
    `).bind(
      jobId,
      VERIFY_CLOUD_JOB_KIND,
      run.user_id,
      run.run_id,
      run.repo,
      JSON.stringify(params),
      `Running Verify on DAEX Cloud for ${run.repo}#${run.pr_number}…`,
      now,
      now + JOB_RECORD_TTL_MS,
    ),
  ]);
  if ((claimed?.meta?.changes ?? 0) !== 1) return { started: false, reason: "concurrency_limit" };

  const jobDeps = makeMinimalJobDeps(deps.provider, deps.jobDeps);
  if (jobDeps.provider && deps.waitUntil) {
    deps.waitUntil(runJob(env, jobId, jobDeps, { fromRequest: true }).catch((error) => {
      reportCloudFailure("cloud.verify_cloud_job_nudge_failed", {
        runId: run.run_id,
        jobId,
        message: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160),
      });
    }));
  }
  return { started: true, jobId };
}

/** Dispatches queued Cloud Verify runs fairly across accounts/repos so blocked rows can never starve others. */
export async function dispatchQueuedCloudVerifyRuns(
  env: CloudEnv,
  deps: VerifyCloudRunnerDeps,
  now: number,
  limit = 10,
): Promise<number> {
  const scanLimit = Math.max(limit * 5, 50);
  const rows = (await env.DB.prepare(`
    select run_id from (
      select r.run_id, r.created_at,
             row_number() over (partition by r.user_id, r.repo_key order by r.created_at asc, r.run_id asc) as rn
      from cloud_verify_runs r
      where r.status = 'queued' and json_extract(r.target_json, '$.kind') = 'cloud'
        and (
          select count(*) from (
            select run_id from cloud_verify_runs
            where user_id = r.user_id and status = 'running' and json_extract(target_json, '$.kind') = 'cloud'
            union
            select run_id from cloud_verify_runners
            where user_id = r.user_id and destroyed_at is null and state <> 'destroying'
          )
        ) < ?1
    )
    order by rn asc, created_at asc
    limit ?2
  `).bind(MAX_CONCURRENT_VERIFY_RUNNERS_PER_ACCOUNT, scanLimit).all<{ run_id: string }>()).results ?? [];
  let started = 0;
  for (const row of rows) {
    if (started >= limit) break;
    const res = await enqueueCloudVerifyRun(env, row.run_id, deps, now);
    if (res.started) started += 1;
  }
  return started;
}

/* ---- Cloud Verify Job State Machine (`verify_cloud_run`) ----
 * Bounded steps (all well within 7-min LEASE_MS; zero `monitor` polling in `cloud_jobs`!):
 * `provision` -> `wait_boot` -> `clean_base` -> `install_and_snapshot` -> `prepare_pr` -> (`destroy` | `end` if async driver)
 */

function paramsOfJob(job: JobRow): VerifyCloudJobParams | null {
  try {
    const raw = JSON.parse(job.params_json ?? "{}") as Partial<VerifyCloudJobParams>;
    if (typeof raw.runId !== "string" || typeof raw.userId !== "string" || typeof raw.repoKey !== "string" || typeof raw.repo !== "string" || !raw.shape) {
      return null;
    }
    return {
      runId: raw.runId,
      userId: raw.userId,
      repoKey: raw.repoKey,
      repo: raw.repo,
      shape: raw.shape,
      timeCapMinutes: typeof raw.timeCapMinutes === "number" && raw.timeCapMinutes > 0 ? raw.timeCapMinutes : 7,
    };
  } catch {
    return null;
  }
}

function factsOfJob(job: JobRow): VerifyCloudJobFacts {
  try {
    return JSON.parse(job.facts_json ?? "{}") as VerifyCloudJobFacts;
  } catch {
    return {};
  }
}

function patchFacts(job: JobRow, patch: Partial<VerifyCloudJobFacts>): string {
  return JSON.stringify({ ...factsOfJob(job), ...patch });
}

async function loadRunAndConfig(env: CloudEnv, userId: string, runId: string): Promise<{ run: VerifyRunRowLite; repoRow: VerifyRepoRowLite; config: VerifyRepoConfig } | null> {
  const run = await env.DB.prepare("select * from cloud_verify_runs where run_id = ? and user_id = ?")
    .bind(runId, userId).first<VerifyRunRowLite>();
  if (!run) return null;
  const repoRow = await env.DB.prepare("select * from cloud_verify_repos where user_id = ? and repo_key = ?")
    .bind(userId, run.repo_key).first<VerifyRepoRowLite>();
  if (!repoRow) return null;
  const parsed = parseVerifyRepoConfig(JSON.parse(repoRow.config_json));
  if (!parsed.ok) return null;
  return { run, repoRow, config: parsed.value };
}

async function failVerifyRunInDb(env: CloudEnv, userId: string, runId: string, error: string, now: number): Promise<void> {
  const cleanError = clippedText(stripVerifySecrets(error), 480) ?? "Verify failed on DAEX Cloud.";
  await env.DB.batch([
    env.DB.prepare(`
      update cloud_verify_runs
      set status = 'failed', error = ?1, ${finalizeVerifyStepsSql("?2", "failed")}, ${CHARGE_ENDED_RUN_SQL.replace("?", "?2")}, ended_at = ?2, updated_at = ?2
      where run_id = ?3 and user_id = ?4 and status in ('queued', 'running')
    `).bind(cleanError, now, runId, userId),
    ...settleVerifyRunCreditsStatements(env, userId, runId, now),
  ]);
}

async function stepProvision(env: CloudEnv, job: JobRow, params: VerifyCloudJobParams, ctx: JobContext): Promise<StepResult> {
  const loaded = await loadRunAndConfig(env, params.userId, params.runId);
  if (!loaded || loaded.run.status !== "running" || loaded.repoRow.enabled !== 1) {
    return { kind: "next", step: "destroy" };
  }
  if (await isCloudBlocked(env, params.userId)) {
    await failVerifyRunInDb(env, params.userId, params.runId, ACCOUNT_BLOCKED_MESSAGE, ctx.now);
    return { kind: "next", step: "destroy" };
  }
  if (env.CLOUD_CREATES_PAUSED?.trim() === "1") {
    await failVerifyRunInDb(env, params.userId, params.runId, "DAEX Cloud isn't making new computers right now. Try again later.", ctx.now);
    return { kind: "next", step: "destroy" };
  }
  const startedAt = loaded.run.started_at ?? ctx.now;
  // Enforce run time cap during provisioning retries so repeated 429/5xx never spin past the deadline.
  if (ctx.now >= startedAt + params.timeCapMinutes * 60_000) {
    await failVerifyRunInDb(env, params.userId, params.runId, "Verify reached its time cap before the sandbox became ready.", ctx.now);
    return { kind: "next", step: "destroy" };
  }
  const existingRunner = await env.DB.prepare("select * from cloud_verify_runners where run_id = ?")
    .bind(params.runId).first<VerifyRunnerRow>();
  if (existingRunner && existingRunner.destroyed_at == null) {
    return {
      kind: "next",
      step: "wait_boot",
      patch: {
        target_instance_id: existingRunner.instance_id,
        facts_json: patchFacts(job, {
          instanceId: existingRunner.instance_id,
          instanceType: existingRunner.instance_type,
          repoDir: repoDirFor(params.repo, existingRunner.instance_type === "mac"),
          snapshotId: existingRunner.snapshot_id,
          snapshotCommitSha: existingRunner.snapshot_commit_sha,
          snapshotLockfileFingerprint: existingRunner.snapshot_lockfile_fingerprint,
          baseTemplateVersion: existingRunner.base_template_version,
          channel: existingRunner.channel === "beta" ? "beta" : "stable",
        }),
      },
    };
  }

  const size = verifyCloudSizeOf(params.shape);
  if (!size) {
    await failVerifyRunInDb(env, params.userId, params.runId, "That DAEX Cloud size is not available for Verify.", ctx.now);
    return { kind: "end", patch: { state: "done" } };
  }
  // Never store plaintext runnerToken in D1; keep only its SHA-256 hash in `cloud_verify_runners` (H5).
  const runnerTokenHash = await sha256Hex(randomTokenHex());
  const expiresAt = startedAt + params.timeCapMinutes * 60_000 + VERIFY_RUNNER_GRACE_MS;
  const channel: CloudUpdateChannel = (await accountOnBeta(env, params.userId, ctx.now)) ? "beta" : "stable";

  // Branch A: Cloud Mac disposable NoMac session (`require_drive: false`, zero-token, no persistent label drive).
  if (params.shape.kind === "mac") {
    if (!env.NOMAC_API_KEY?.trim() || !(await macReaches(env, params.userId))) {
      await failVerifyRunInDb(env, params.userId, params.runId, "DAEX Cloud Mac is not available for this account.", ctx.now);
      return { kind: "end", patch: { state: "done" } };
    }
    const macEnv: Record<string, string> = {
      ADE_VERIFY_RUNNER: "1",
      ADE_VERIFY_ZERO_TOKEN: "1",
      ADE_VERIFY_RUN_ID: params.runId,
      ADE_VERIFY_IS_FORK: loaded.run.is_fork === 1 ? "1" : "0",
    };
    const macMetadata: Record<string, string> = {
      [CLOUD_ENV_METADATA]: cloudEnvironmentOf(env),
      [VERIFY_RUNNER_METADATA_KEY]: "1",
      [VERIFY_ZERO_TOKEN_METADATA_KEY]: "1",
      [VERIFY_RUN_ID_METADATA_KEY]: params.runId,
      [VERIFY_REPO_METADATA_KEY]: params.repoKey,
    };
    assertZeroTokenVerifyEnv(macEnv, macMetadata, params.runId);
    const macMinutes = Math.max(5, Math.min(MAC_RUN_MINUTES, params.timeCapMinutes + 5));
    const answer = await macCall(
      env,
      "POST",
      "/mac/sessions",
      {
        label: verifyMacLabelOf(env, params.runId),
        reuse: false,
        require_drive: false,
        queue_seconds: 300,
        limits: {
          max_duration_seconds: macMinutes * 60,
          // Clamp to NoMac's 3600s max idle timeout so timeCapMinutes 56..60 never 4xx (M2).
          idle_timeout_seconds: Math.min(macMinutes * 60, 3_600),
          spend_cap_microunits: String(macMinutes * MAC_SPEND_CAP_MICROS_PER_MINUTE),
        },
      },
      `ade-verify-mac-${params.runId}`,
    );
    const session = macSessionOf(answer.body?.session);
    if (answer.status >= 300 || !session) {
      if (answer.status === 429 || answer.status >= 500) {
        return { kind: "wait", delayMs: 15_000 };
      }
      reportCloudFailure("cloud.verify_mac_create_failed", { runId: params.runId, status: answer.status }, "cloud-mac");
      await failVerifyRunInDb(env, params.userId, params.runId, "DAEX Cloud Mac could not start for Verify.", ctx.now);
      return { kind: "end", patch: { state: "done" } };
    }
    const instanceId = `${MAC_VERIFY_ID_PREFIX}${session.id}`;
    return await persistProvisionedRunner(env, job, params, ctx, {
      instanceId,
      shapeKind: "mac",
      instanceType: "mac",
      sizeId: "mac",
      snapshotId: null,
      snapshotCommitSha: null,
      snapshotLockfileFingerprint: null,
      baseTemplateVersion: null,
      channel,
      diskGb: size.diskMaxGb,
      runnerTokenHash,
      expiresAt,
    });
  }

  // Branch B: Cloud Linux / Full VM disposable Agent 37 box booted from shared scrubbed snapshot (or clean base template).
  const instanceType: "default" | "vm" = size.type === "vm" ? "vm" : "default";
  const targets = await readUpdateTargets(env);
  const activeTemplateVersion = channelTemplate(targets, channel);
  if (!activeTemplateVersion) {
    reportCloudFailure("cloud.verify_template_unset", { runId: params.runId, channel });
    await failVerifyRunInDb(env, params.userId, params.runId, "DAEX Cloud template is not configured right now.", ctx.now);
    return { kind: "end", patch: { state: "done" } };
  }
  const snapshot = await resolveLaunchSnapshot(env, {
    userId: params.userId,
    repoOrigin: `github.com/${params.repoKey}`,
    setupKey: "",
    instanceType,
    channel,
    activeTemplateVersion,
    maxDiskGb: size.diskMaxGb,
  });

  // Idempotent adoption (B7): if a prior `waitUntil` was cut mid-`createInstance`, adopt the
  // existing box tagged for `params.runId` (and clean up any duplicates) instead of creating a second one!
  const deployEnv = cloudEnvironmentOf(env);
  let adopted: CloudInstance | null = null;
  try {
    const existingList = await ctx.provider.listInstances();
    const matches = existingList.filter((inst) =>
      inst.metadata[VERIFY_RUNNER_METADATA_KEY] === "1"
      && inst.metadata[VERIFY_RUN_ID_METADATA_KEY] === params.runId
      && (inst.metadata[CLOUD_ENV_METADATA] ?? "production") === deployEnv
      && inst.status !== "deleting" && inst.status !== "deleted",
    );
    if (matches.length > 0) {
      adopted = matches[0]!;
      for (const extra of matches.slice(1)) {
        await deleteEphemeralInstance(ctx.provider, extra.id, { kind: "verify_runner", ownerId: params.runId, reason: "duplicate_provision_cleanup" }, env);
      }
      logCloud("cloud.verify_runner_adopted", { runId: params.runId, instanceId: adopted.id, duplicates: matches.length - 1 });
    }
  } catch (error) {
    reportCloudFailure("cloud.verify_provision_adopt_scan_failed", {
      runId: params.runId,
      message: error instanceof Error ? error.message.slice(0, 160) : "unknown",
    });
  }

  let usedSnapshot = snapshot;
  let diskGb = usedSnapshot ? snapshotStartDiskGb(size, usedSnapshot) : DISK_ON_CREATE_GB;
  let instance: CloudInstance;

  if (adopted) {
    instance = adopted;
    const snapMeta = adopted.metadata[CLOUD_REPO_SNAPSHOT_METADATA];
    usedSnapshot = snapMeta && snapshot?.id === snapMeta ? snapshot : null;
    diskGb = Math.max(DISK_ON_CREATE_GB, Math.round(adopted.resources?.disk ?? diskGb));
  } else {
    const buildCreateInputs = (useSnapshot: typeof snapshot) => {
      const createEnv: Record<string, string> = {
        ADE_VERIFY_RUNNER: "1",
        ADE_VERIFY_ZERO_TOKEN: "1",
        ADE_VERIFY_RUN_ID: params.runId,
        ADE_VERIFY_IS_FORK: loaded.run.is_fork === 1 ? "1" : "0",
        ...(useSnapshot
          ? {
              [CLOUD_SNAPSHOT_ENV.used]: "1",
              ...(useSnapshot.commitSha ? { [CLOUD_SNAPSHOT_ENV.commitSha]: useSnapshot.commitSha } : {}),
              ...(useSnapshot.lockfileFingerprint ? { [CLOUD_SNAPSHOT_ENV.lockfileFingerprint]: useSnapshot.lockfileFingerprint } : {}),
            }
          : {}),
      };
      const metadata: Record<string, string> = {
        [CLOUD_ENV_METADATA]: deployEnv,
        [VERIFY_RUNNER_METADATA_KEY]: "1",
        [VERIFY_ZERO_TOKEN_METADATA_KEY]: "1",
        [VERIFY_RUN_ID_METADATA_KEY]: params.runId,
        [VERIFY_REPO_METADATA_KEY]: params.repoKey,
        ...(useSnapshot ? { [CLOUD_REPO_SNAPSHOT_METADATA]: useSnapshot.id } : {}),
      };
      assertZeroTokenVerifyEnv(createEnv, metadata, params.runId);
      const nextDiskGb = useSnapshot ? snapshotStartDiskGb(size, useSnapshot) : DISK_ON_CREATE_GB;
      return {
        template: useSnapshot ? useSnapshot.snapshotName : activeTemplateVersion,
        name: `daex-verify-${params.runId.slice(0, 12)}`,
        type: instanceType,
        ...(useSnapshot?.region ? { region: useSnapshot.region } : {}),
        resources: { cpu: size.cpu, memory: size.memoryGb, disk: nextDiskGb },
        env: createEnv,
        metadata,
        diskGb: nextDiskGb,
      };
    };

    let createInput = buildCreateInputs(usedSnapshot);
    diskGb = createInput.diskGb;
    try {
      instance = await ctx.provider.createInstance(createInput);
    } catch (error) {
      if (usedSnapshot && error instanceof CloudProviderError && (error.status === 404 || error.code === "not_found" || error.code === "template_not_found")) {
        await markSnapshotMissing(env, params.userId, usedSnapshot.id, ctx.now);
        usedSnapshot = null;
        createInput = buildCreateInputs(null);
        diskGb = createInput.diskGb;
        instance = await ctx.provider.createInstance(createInput);
      } else if (isTransientProviderError(error)) {
        throw error;
      } else {
        reportCloudFailure("cloud.verify_provision_failed", {
          runId: params.runId,
          code: error instanceof CloudProviderError ? error.code : "unknown",
          status: error instanceof CloudProviderError ? error.status : 0,
        });
        await failVerifyRunInDb(env, params.userId, params.runId, error instanceof Error ? error.message : "DAEX Cloud could not create the Verify box.", ctx.now);
        return { kind: "end", patch: { state: "done" } };
      }
    }
  }

  return await persistProvisionedRunner(env, job, params, ctx, {
    instanceId: instance.id,
    shapeKind: params.shape.kind,
    instanceType,
    sizeId: size.id,
    snapshotId: usedSnapshot?.id ?? null,
    snapshotCommitSha: usedSnapshot?.commitSha ?? null,
    snapshotLockfileFingerprint: usedSnapshot?.lockfileFingerprint ?? null,
    baseTemplateVersion: activeTemplateVersion,
    channel,
    diskGb,
    runnerTokenHash,
    expiresAt,
  });
}

/**
 * Atomically records the provisioned Verify runner AND verifies the run was not
 * cancelled/superseded/deleted while `createInstance` was in flight. If the run already ended,
 * immediately destroys the newly created box (and deletes the runner row if the account/run
 * was deleted so zero residual PII remains, M3).
 */
async function persistProvisionedRunner(
  env: CloudEnv,
  job: JobRow,
  params: VerifyCloudJobParams,
  ctx: JobContext,
  info: {
    instanceId: string;
    shapeKind: "linux" | "full_vm" | "mac";
    instanceType: "default" | "vm" | "mac";
    sizeId: string;
    snapshotId: string | null;
    snapshotCommitSha: string | null;
    snapshotLockfileFingerprint: string | null;
    baseTemplateVersion: string | null;
    channel: CloudUpdateChannel;
    diskGb: number;
    runnerTokenHash: string;
    expiresAt: number;
  },
): Promise<StepResult> {
  const [, attach] = await env.DB.batch([
    env.DB.prepare(`
      insert into cloud_verify_runners (
        run_id, user_id, repo_key, repo, instance_id, shape_kind, instance_type, size_id,
        snapshot_id, snapshot_commit_sha, snapshot_lockfile_fingerprint, base_template_version,
        channel, disk_gb, state, untrusted_code_seen, async_driver, runner_token_hash, expires_at, created_at, updated_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'booting', 0, 0, ?, ?, ?, ?)
      on conflict (run_id) do update set
        instance_id = excluded.instance_id,
        state = 'booting',
        updated_at = excluded.updated_at
    `).bind(
      params.runId,
      params.userId,
      params.repoKey,
      params.repo,
      info.instanceId,
      info.shapeKind,
      info.instanceType,
      info.sizeId,
      info.snapshotId,
      info.snapshotCommitSha,
      info.snapshotLockfileFingerprint,
      info.baseTemplateVersion,
      info.channel,
      info.diskGb,
      info.runnerTokenHash,
      info.expiresAt,
      ctx.now,
      ctx.now,
    ),
    env.DB.prepare(`
      update cloud_verify_runs
      set runner_instance_id = ?1, updated_at = ?2
      where run_id = ?3 and user_id = ?4 and status = 'running'
    `).bind(info.instanceId, ctx.now, params.runId, params.userId),
  ]);

  if ((attach?.meta?.changes ?? 0) !== 1) {
    // Check whether the parent run/account was deleted (M3) so we delete the runner row instead of leaving PII.
    const [runExists, accountRow] = await Promise.all([
      env.DB.prepare("select 1 as ok from cloud_verify_runs where run_id = ?").bind(params.runId).first<{ ok: number }>(),
      env.DB.prepare("select deleted_at from cloud_accounts where user_id = ?").bind(params.userId).first<{ deleted_at: number | null }>(),
    ]);
    const purgeRow = !runExists || accountRow?.deleted_at != null;
    const destroyed = await destroyRunnerRow(
      env,
      ctx.provider,
      { run_id: params.runId, user_id: params.userId, instance_id: info.instanceId, instance_type: info.instanceType, size_id: info.sizeId, created_at: ctx.now, destroyed_at: null },
      ctx.now,
      purgeRow ? "account_deleted_during_provision" : "cancelled_during_provision",
      { deleteRowOnConfirm: purgeRow },
    );
    logCloud("cloud.verify_runner_cancelled_during_provision", { runId: params.runId, instanceId: info.instanceId, destroyed, purgeRow });
    if (!destroyed) {
      return {
        kind: "next",
        step: "destroy",
        patch: { target_instance_id: info.instanceId, facts_json: patchFacts(job, { instanceId: info.instanceId, instanceType: info.instanceType }) },
      };
    }
    return { kind: "end", patch: { state: "done", target_instance_id: info.instanceId } };
  }

  return {
    kind: "next",
    step: "wait_boot",
    patch: {
      target_instance_id: info.instanceId,
      facts_json: patchFacts(job, {
        instanceId: info.instanceId,
        instanceType: info.instanceType,
        repoDir: repoDirFor(params.repo, info.instanceType === "mac"),
        snapshotId: info.snapshotId,
        snapshotCommitSha: info.snapshotCommitSha,
        snapshotLockfileFingerprint: info.snapshotLockfileFingerprint,
        baseTemplateVersion: info.baseTemplateVersion,
        channel: info.channel,
      }),
    },
  };
}

async function stepWaitBoot(env: CloudEnv, job: JobRow, params: VerifyCloudJobParams, ctx: JobContext): Promise<StepResult> {
  const loaded = await loadRunAndConfig(env, params.userId, params.runId);
  const facts = factsOfJob(job);
  if (!loaded || loaded.run.status !== "running" || !facts.instanceId || !facts.instanceType) {
    return { kind: "next", step: "destroy" };
  }
  if (loaded.run.started_at != null && ctx.now >= loaded.run.started_at + params.timeCapMinutes * 60_000) {
    await failVerifyRunInDb(env, params.userId, params.runId, "Verify reached its time cap while waiting for the sandbox to boot.", ctx.now);
    return { kind: "next", step: "destroy" };
  }
  const elapsedStep = ctx.now - (job.step_started_at ?? job.created_at);
  if (facts.instanceType === "mac") {
    const session = await readSession(env, macSessionIdOfRunnerInstance(facts.instanceId));
    if (session === "unreadable") {
      if (elapsedStep > MAC_BOOT_MAX_MS) {
        await failVerifyRunInDb(env, params.userId, params.runId, "DAEX Cloud Mac took too long to boot.", ctx.now);
        return { kind: "next", step: "destroy" };
      }
      return { kind: "wait", delayMs: MAC_BOOT_POLL_MS };
    }
    if (!session || !isLiveSession(session)) {
      await failVerifyRunInDb(env, params.userId, params.runId, "DAEX Cloud Mac stopped before Verify could start.", ctx.now);
      return { kind: "next", step: "destroy" };
    }
    if (session.state !== "ready") {
      if (elapsedStep > MAC_BOOT_MAX_MS) {
        await failVerifyRunInDb(env, params.userId, params.runId, "DAEX Cloud Mac did not become ready in time.", ctx.now);
        return { kind: "next", step: "destroy" };
      }
      return { kind: "wait", delayMs: MAC_BOOT_POLL_MS };
    }
  } else {
    const inst = await ctx.provider.getInstance(facts.instanceId);
    if (inst.status === "deleted" || inst.status === "deleting" || inst.status === "failed" || inst.status === "stopped") {
      await failVerifyRunInDb(env, params.userId, params.runId, "The Verify sandbox stopped before starting.", ctx.now);
      return { kind: "next", step: "destroy" };
    }
    if (inst.status !== "running") {
      if (elapsedStep > LINUX_BOOT_MAX_MS) {
        await failVerifyRunInDb(env, params.userId, params.runId, "The Verify sandbox took too long to boot.", ctx.now);
        return { kind: "next", step: "destroy" };
      }
      return { kind: "wait", delayMs: BOOT_POLL_MS };
    }
  }

  await env.DB.prepare("update cloud_verify_runners set state = 'running', updated_at = ? where run_id = ? and destroyed_at is null")
    .bind(ctx.now, params.runId).run();
  return { kind: "next", step: "clean_base" };
}

/**
 * Step 3 (`clean_base`): Strictly bounded step while `untrusted_code_seen === 0`.
 * 1. Runs zero-token prelude (exit 42 aborts immediately on any brain/credential leak).
 * 2. Fetches clean `BASE` (`base_ref`) under short-lived `contents: read` token and
 *    revokes it fail-closed in `finally` before advancing.
 */
async function stepCleanBase(env: CloudEnv, job: JobRow, params: VerifyCloudJobParams, ctx: JobContext): Promise<StepResult> {
  const loaded = await loadRunAndConfig(env, params.userId, params.runId);
  const facts = factsOfJob(job);
  if (!loaded || loaded.run.status !== "running" || !facts.instanceId || !facts.instanceType) {
    return { kind: "next", step: "destroy" };
  }
  const runner = await env.DB.prepare("select * from cloud_verify_runners where run_id = ?")
    .bind(params.runId).first<VerifyRunnerRow>();
  if (!runner || runner.destroyed_at != null) return { kind: "next", step: "destroy" };
  if (runner.untrusted_code_seen === 1) return { kind: "next", step: "prepare_pr" };

  if (!isSafeVerifyGitRef(loaded.run.base_ref)) {
    await failVerifyRunInDb(env, params.userId, params.runId, "The base branch name is not safe to check out.", ctx.now);
    return { kind: "next", step: "destroy" };
  }

  const repoDir = facts.repoDir ?? repoDirFor(params.repo, facts.instanceType === "mac");
  const homeDir = facts.instanceType === "mac" ? undefined : "/home/node";

  const prelude = await execOnRunner(
    env,
    ctx.provider,
    facts.instanceType,
    facts.instanceId,
    buildZeroTokenPreludeScript(homeDir),
    PRELUDE_EXEC_TIMEOUT_MS,
    `verify-prelude-${params.runId}`,
  );
  if (prelude.exitCode !== 0 || !prelude.stdout.includes("DAEX_VERIFY_ZERO_TOKEN_OK=1")) {
    reportCloudFailure("cloud.verify_zero_token_prelude_failed", {
      runId: params.runId,
      instanceId: facts.instanceId,
      exitCode: prelude.exitCode,
      stderr: stripVerifySecrets(prelude.stderr).slice(0, 200),
    });
    await failVerifyRunInDb(env, params.userId, params.runId, "Verify sandbox failed zero-token isolation check.", ctx.now);
    return { kind: "next", step: "destroy" };
  }

  let fetchResult: { exitCode: number; stdout: string; stderr: string };
  try {
    const isMac = facts.instanceType === "mac";
    fetchResult = await withVerifyReadOnlyToken(env as VerifyReadTokenEnv, params.repo, async (readToken) => {
      const script = buildCleanMainFetchScript({
        repo: params.repo,
        baseRef: loaded.run.base_ref,
        repoDir,
        ...(isMac ? { useEnvToken: true } : { readToken }),
        snapshotCommitSha: runner.snapshot_commit_sha,
      });
      const res = await execOnRunner(
        env,
        ctx.provider,
        facts.instanceType!,
        facts.instanceId!,
        script,
        FETCH_EXEC_TIMEOUT_MS,
        `verify-base-${params.runId}`,
        isMac ? { DAEX_VERIFY_GIT_AUTH_B64: btoa(`x-access-token:${readToken}`) } : undefined,
      );
      return {
        exitCode: res.exitCode,
        stdout: stripVerifySecrets(res.stdout, [readToken]),
        stderr: stripVerifySecrets(res.stderr, [readToken]),
      };
    });
  } catch (error) {
    await failVerifyRunInDb(env, params.userId, params.runId, error instanceof Error ? error.message : "Could not fetch base branch.", ctx.now);
    return { kind: "next", step: "destroy" };
  }

  if (fetchResult.exitCode !== 0) {
    await failVerifyRunInDb(env, params.userId, params.runId, `Failed to fetch clean ${loaded.run.base_ref}: ${stripVerifySecrets(fetchResult.stderr).slice(0, 200)}`, ctx.now);
    return { kind: "next", step: "destroy" };
  }

  const cleanHeadSha = parseStepMarker(fetchResult.stdout, "DAEX_VERIFY_CLEAN_HEAD");
  const commitsBehind = Number(parseStepMarker(fetchResult.stdout, "DAEX_VERIFY_COMMITS_BEHIND") ?? "0") || 0;
  const lockfileHash = parseStepMarker(fetchResult.stdout, "DAEX_VERIFY_LOCKFILE_HASH") || null;
  const rawLockfileDiff = parseStepMarker(fetchResult.stdout, "DAEX_VERIFY_LOCKFILE_DIFF");
  const lockfileDiff = rawLockfileDiff === "1" ? true : rawLockfileDiff === "0" ? false : null;
  const rawDepsPresent = parseStepMarker(fetchResult.stdout, "DAEX_VERIFY_DEPS_PRESENT");
  const depsPresent = rawDepsPresent !== "0";
  const cleanTree = parseStepMarker(fetchResult.stdout, "DAEX_VERIFY_CLEAN_TREE") === "1";
  const validCleanSha = cleanHeadSha && VERIFY_SHA.test(cleanHeadSha) ? cleanHeadSha : loaded.run.base_sha;

  return {
    kind: "next",
    step: "install_and_snapshot",
    patch: {
      facts_json: patchFacts(job, {
        cleanHeadSha: validCleanSha,
        commitsBehind,
        lockfileHash,
        lockfileDiff,
        depsPresent,
        cleanTree,
      }),
    },
  };
}

/**
 * Step 4 (`install_and_snapshot`): Strictly bounded step while `untrusted_code_seen === 0`.
 * 1. For non-fork runs, runs clean-default-branch dependency install as unprivileged `node` with ZERO secrets/tokens.
 * 2. Re-verifies working tree cleanliness AFTER install.
 * 3. ONLY for non-fork runs when `base_ref === repoRow.default_branch` (B2) and clean, triggers synchronous
 *    `refreshSnapshotFromVerify(..., { eagerFork: true })` BEFORE `prepare_pr` flips `untrusted_code_seen = 1`!
 */
async function stepInstallAndSnapshot(env: CloudEnv, job: JobRow, params: VerifyCloudJobParams, ctx: JobContext): Promise<StepResult> {
  const loaded = await loadRunAndConfig(env, params.userId, params.runId);
  const facts = factsOfJob(job);
  if (!loaded || loaded.run.status !== "running" || !facts.instanceId || !facts.instanceType) {
    return { kind: "next", step: "destroy" };
  }
  const runner = await env.DB.prepare("select * from cloud_verify_runners where run_id = ?")
    .bind(params.runId).first<VerifyRunnerRow>();
  if (!runner || runner.destroyed_at != null) return { kind: "next", step: "destroy" };
  if (runner.untrusted_code_seen === 1) return { kind: "next", step: "prepare_pr" };

  const repoDir = facts.repoDir ?? repoDirFor(params.repo, facts.instanceType === "mac");
  const validCleanSha = facts.cleanHeadSha ?? loaded.run.base_sha;
  const commitsBehind = facts.commitsBehind ?? 0;
  const lockfileHash = facts.lockfileHash ?? null;
  const depsPresent = facts.depsPresent !== false;
  let cleanTree = facts.cleanTree === true;

  // Enforce authoritative GitHub default_branch (B2) AND non-fork exclusion: stacked PRs and
  // external forks NEVER refresh the shared snapshot!
  const authoritativeDefaultBranch = loaded.repoRow.default_branch?.trim() || null;
  const isOnAuthoritativeDefaultBranch = authoritativeDefaultBranch !== null && loaded.run.base_ref === authoritativeDefaultBranch;
  const isFork = loaded.run.is_fork === 1;

  // Compare via git lockfile diff when snapshot SHA is reachable (handles both normal-launch
  // verified-deps inventory hashes and Verify root-lockfile hashes without false drift);
  // otherwise compare normalized nullable lockfile hashes symmetrically in both directions.
  const storedLockfile = runner.snapshot_lockfile_fingerprint?.trim() || null;
  const lockfileChanged = !runner.snapshot_id
    || (facts.lockfileDiff !== null && facts.lockfileDiff !== undefined
      ? facts.lockfileDiff
      : lockfileHash !== storedLockfile);
  const hasDrift = !runner.snapshot_id || lockfileChanged || commitsBehind >= SNAPSHOT_REFRESH_COMMIT_DRIFT;

  let snapshotHealth: VerifySnapshotHealth = "fresh";
  let snapshotDetail: string | null = null;
  let refreshOutcome: CloudRepoSnapshotRefreshResult | null = null;
  const installCommands = loaded.config.environmentConfig.bootRecipe?.install ?? [];

  if (!isFork && (hasDrift || !depsPresent) && installCommands.length > 0) {
    const installResult = await execOnRunner(
      env,
      ctx.provider,
      facts.instanceType,
      facts.instanceId,
      buildCleanMainInstallScript(repoDir, installCommands),
      INSTALL_EXEC_TIMEOUT_MS,
      `verify-install-${params.runId}`,
    );
    if (installResult.exitCode !== 0) {
      snapshotHealth = "boot_failed";
      snapshotDetail = clippedText(
        stripVerifySecrets(installResult.stderr || installResult.stdout || `Install exited with code ${installResult.exitCode}`),
        480,
      );
    } else {
      // Re-verify working tree stayed clean AFTER install before piggybacking a shared snapshot (H1).
      const postClean = parseStepMarker(installResult.stdout, "DAEX_VERIFY_POST_INSTALL_CLEAN");
      if (postClean !== null) cleanTree = cleanTree && postClean === "1";
    }
  }

  if (!isFork && snapshotHealth !== "boot_failed" && facts.instanceType !== "mac" && isOnAuthoritativeDefaultBranch && cleanTree) {
    const piggyback: VerifySnapshotPiggyback = {
      instanceId: facts.instanceId,
      branch: loaded.run.base_ref,
      defaultBranch: authoritativeDefaultBranch,
      lockfileChanged,
      commitsBehind,
      clean: true,
      untrustedCodeSeen: false,
    };
    refreshOutcome = await refreshSnapshotFromVerify(
      env,
      {
        userId: params.userId,
        repo: params.repo,
        at: piggyback,
        policy: loaded.config.environmentConfig.snapshotRefreshPolicy,
        lastRefreshAt: loaded.repoRow.snapshot_refreshed_at,
        now: ctx.now,
      },
      {
        provider: ctx.provider,
        jobDeps: ctx.deps,
        eagerFork: true,
      },
    );
    // If another worker already leased `step='fork'`, wait before advancing to PR checkout!
    if (!refreshOutcome.queued && refreshOutcome.reason === "fork_in_flight") {
      return { kind: "wait", delayMs: 5_000 };
    }
    if (hasDrift && !refreshOutcome.queued) {
      const policy = loaded.config.environmentConfig.snapshotRefreshPolicy;
      if (policy === "manual" || refreshOutcome.reason !== "already_in_flight") {
        snapshotHealth = "stale";
        snapshotDetail = policy === "manual"
          ? "Default branch drifted since the last snapshot (manual refresh policy)."
          : `Default branch drifted (${refreshOutcome.reason ?? "refresh_deferred"}).`;
      }
    }
  } else if (!isFork && snapshotHealth !== "boot_failed" && hasDrift && facts.instanceType !== "mac" && isOnAuthoritativeDefaultBranch) {
    snapshotHealth = "stale";
    snapshotDetail = "Clean default-branch checkout was not eligible for snapshot refresh.";
  }

  const stepDoneAt = (ctx.deps.clock ?? Date.now)();
  const bootDetail = snapshotHealth === "boot_failed"
    ? `Clean ${loaded.run.base_ref} install failed`
    : runner.snapshot_id
      ? (refreshOutcome?.queued ? "Booted shared snapshot · refreshing in background" : "Booted shared snapshot")
      : (refreshOutcome?.queued ? "Booted clean template · saving shared snapshot" : "Booted clean template");
  const nextSteps = updateRunStepList(loaded.run.steps_json, "snapshot_boot", "done", stepDoneAt, bootDetail);
  const accrued = verifyCreditsMilli(
    JSON.parse(loaded.run.target_json) as VerifyMachineTarget,
    stepDoneAt - (loaded.run.started_at ?? stepDoneAt),
  );

  await env.DB.batch([
    ...(isOnAuthoritativeDefaultBranch && !isFork
      ? [env.DB.prepare(`
          update cloud_verify_repos
          set snapshot_health = ?1, snapshot_sha = ?2, snapshot_detail = ?3, snapshot_checked_at = ?4,
              snapshot_refreshed_at = case when ?5 = 1 then ?4 else snapshot_refreshed_at end
          where user_id = ?6 and repo_key = ?7
        `).bind(snapshotHealth, validCleanSha, snapshotDetail, stepDoneAt, refreshOutcome?.queued ? 1 : 0, params.userId, params.repoKey)]
      : []),
    env.DB.prepare(`
      update cloud_verify_runs
      set base_sha = ?1, steps_json = ?2, credits_milli = max(credits_milli, min(reserved_milli, ?3)), updated_at = ?4
      where run_id = ?5 and user_id = ?6 and status = 'running'
    `).bind(validCleanSha, nextSteps, accrued, stepDoneAt, params.runId, params.userId),
    ...settleVerifyRunCreditsStatements(env, params.userId, params.runId, stepDoneAt),
  ]);

  return { kind: "next", step: "prepare_pr" };
}

/**
 * Step 5 (`prepare_pr`):
 * 1. Verifies ZERO `repo_snapshot` jobs remain at `step='fork'` for this sandbox (B1).
 * 2. IRREVERSIBLY sets `cloud_verify_runners.untrusted_code_seen = 1` BEFORE PR fetch!
 * 3. Fetches `refs/pull/<prNumber>/head` under short-lived `contents: read` token and
 *    explicitly revokes it fail-closed BEFORE checking out PR code (B5).
 * 4. Checks out PR head (non-fork only) with hooks/LFS disabled (B5).
 * 5. Runs isolated unprivileged verification (`node` user, zero fork secrets, zero AI keys).
 * 6. If an async sandbox driver started (`DAEX_VERIFY_DRIVER_PID=`), marks `async_driver = 1`
 *    and ends this `cloud_jobs` row (so minute cron monitors it without starving `JOBS_PER_TICK`!);
 *    otherwise completes the run immediately and advances straight to `destroy` (B4, B7)!
 */
async function stepPreparePr(env: CloudEnv, job: JobRow, params: VerifyCloudJobParams, ctx: JobContext): Promise<StepResult> {
  const loaded = await loadRunAndConfig(env, params.userId, params.runId);
  const facts = factsOfJob(job);
  if (!loaded || loaded.run.status !== "running" || !facts.instanceId || !facts.instanceType) {
    return { kind: "next", step: "destroy" };
  }
  const repoDir = facts.repoDir ?? repoDirFor(params.repo, facts.instanceType === "mac");

  // B1 defense-in-depth: ensure NO `repo_snapshot` job is at `step='fork'` for this sandbox before PR code touches disk!
  const pendingForks = (await env.DB.prepare(`
    select job_id, lease_until from cloud_jobs
    where kind = ?1 and step = 'fork' and state not in ('done', 'failed', 'cancelled')
      and json_extract(params_json, '$.sourceInstanceId') = ?2
  `).bind(REPO_SNAPSHOT_JOB_KIND, facts.instanceId).all<{ job_id: string; lease_until: number | null }>()).results ?? [];
  for (const pending of pendingForks) {
    if (pending.lease_until != null && pending.lease_until > ctx.now) {
      return { kind: "wait", delayMs: 5_000 };
    }
    const cancelled = await env.DB.prepare(`
      update cloud_jobs set state = 'cancelled', step = ?1, error = 'Cancelled before untrusted PR checkout.', next_at = ?2, updated_at = ?2
      where job_id = ?3 and step = 'fork' and (lease_until is null or lease_until <= ?2)
    `).bind(UNDO_STEP, ctx.now, pending.job_id).run();
    // If another worker leased `step='fork'` in between SELECT and UPDATE, wait rather than racing forkInstance (H2)!
    if ((cancelled.meta?.changes ?? 0) !== 1) {
      return { kind: "wait", delayMs: 5_000 };
    }
  }

  // IRREVERSIBLE LATCH: mark untrusted_code_seen = 1 BEFORE minting PR token or fetching PR ref!
  const latched = await env.DB.prepare(`
    update cloud_verify_runners
    set untrusted_code_seen = 1, updated_at = ?1
    where run_id = ?2 and destroyed_at is null
    returning untrusted_code_seen
  `).bind(ctx.now, params.runId).first<{ untrusted_code_seen: number }>();
  if (latched?.untrusted_code_seen !== 1) {
    return { kind: "next", step: "destroy" };
  }

  // Fetch PR head SHA ONLY (NO checkout while token exists!) under short-lived read-only token, fail-closed revoke in finally (B5).
  const clockNow = () => (ctx.deps.clock ?? Date.now)();
  let prFetch: { exitCode: number; stdout: string; stderr: string };
  try {
    const isMac = facts.instanceType === "mac";
    prFetch = await withVerifyReadOnlyToken(env as VerifyReadTokenEnv, params.repo, async (readToken) => {
      const script = buildPrFetchScript({
        repo: params.repo,
        runId: params.runId,
        prNumber: loaded.run.pr_number,
        headSha: loaded.run.head_sha,
        repoDir,
        ...(isMac ? { useEnvToken: true } : { readToken }),
      });
      const res = await execOnRunner(
        env,
        ctx.provider,
        facts.instanceType!,
        facts.instanceId!,
        script,
        FETCH_EXEC_TIMEOUT_MS,
        `verify-pr-${params.runId}`,
        isMac ? { DAEX_VERIFY_GIT_AUTH_B64: btoa(`x-access-token:${readToken}`) } : undefined,
      );
      return {
        exitCode: res.exitCode,
        stdout: stripVerifySecrets(res.stdout, [readToken]),
        stderr: stripVerifySecrets(res.stderr, [readToken]),
      };
    });
  } catch (error) {
    await failVerifyRunInDb(env, params.userId, params.runId, error instanceof Error ? error.message : "Could not fetch pull request commits.", clockNow());
    return { kind: "next", step: "destroy" };
  }

  if (prFetch.exitCode !== 0 || !prFetch.stdout.includes(`DAEX_VERIFY_PR_FETCHED=${loaded.run.head_sha}`)) {
    await failVerifyRunInDb(env, params.userId, params.runId, `Pull request fetch failed: ${stripVerifySecrets(prFetch.stderr).slice(0, 200)}`, clockNow());
    return { kind: "next", step: "destroy" };
  }

  // Separate hook-free PR checkout strictly AFTER read-only token was revoked (skipped for forks, B5).
  const checkoutRes = await execOnRunner(
    env,
    ctx.provider,
    facts.instanceType,
    facts.instanceId,
    buildPrCheckoutScript({ runId: params.runId, isFork: loaded.run.is_fork === 1, repoDir }),
    CHECKOUT_EXEC_TIMEOUT_MS,
    `verify-pr-checkout-${params.runId}`,
  );
  if (checkoutRes.exitCode !== 0) {
    await failVerifyRunInDb(env, params.userId, params.runId, `Pull request checkout failed: ${stripVerifySecrets(checkoutRes.stderr).slice(0, 200)}`, clockNow());
    return { kind: "next", step: "destroy" };
  }

  // Mint fresh single-use callback token ONLY for the trusted review driver (NEVER persisted in D1/facts_json, NEVER exposed to PR smoke scripts).
  const callbackToken = randomTokenHex();
  const callbackTokenHash = await sha256Hex(callbackToken);
  await env.DB.prepare("update cloud_verify_runners set runner_token_hash = ?, updated_at = ? where run_id = ? and destroyed_at is null")
    .bind(callbackTokenHash, clockNow(), params.runId).run();

  // Enforce sandbox policy (fork => zero secrets, runsCode: false).
  const sandbox = verifySandboxPolicy(loaded.config, { isFork: loaded.run.is_fork === 1 });
  const isolated = buildIsolatedVerifyRunScript({
    repoDir,
    isFork: loaded.run.is_fork === 1,
    runsCode: sandbox.runsCode,
    bootRecipe: loaded.config.environmentConfig.bootRecipe,
    verifySecrets: {},
    runId: params.runId,
    callbackToken,
  });

  const runExec = await execOnRunner(
    env,
    ctx.provider,
    facts.instanceType,
    facts.instanceId,
    isolated.script,
    RUN_EXEC_TIMEOUT_MS,
    `verify-exec-${params.runId}`,
  );
  const doneNow = clockNow();
  if (runExec.exitCode !== 0) {
    await failVerifyRunInDb(
      env,
      params.userId,
      params.runId,
      `Isolated verification command failed: ${stripVerifySecrets(runExec.stderr || runExec.stdout, [callbackToken]).slice(0, 240)}`,
      doneNow,
    );
    return { kind: "next", step: "destroy" };
  }

  const hasAsyncDriver = parseStepMarker(runExec.stdout, "DAEX_VERIFY_DRIVER_PID") !== null;
  const accrued = verifyCreditsMilli(
    JSON.parse(loaded.run.target_json) as VerifyMachineTarget,
    doneNow - (loaded.run.started_at ?? doneNow),
  );

  if (hasAsyncDriver) {
    // Live async sandbox review driver started: hand monitoring off to `sweepOrphanVerifyRunners`
    // (minute cron) so `cloud_jobs` never starves `JOBS_PER_TICK` (B7).
    const nextSteps = updateRunStepList(loaded.run.steps_json, "detectives", "running", doneNow, null);
    await env.DB.batch([
      env.DB.prepare("update cloud_verify_runners set async_driver = 1, updated_at = ? where run_id = ? and destroyed_at is null")
        .bind(doneNow, params.runId),
      env.DB.prepare(`
        update cloud_verify_runs
        set steps_json = ?1, credits_milli = max(credits_milli, min(reserved_milli, ?2)), updated_at = ?3
        where run_id = ?4 and user_id = ?5 and status = 'running'
      `).bind(nextSteps, accrued, doneNow, params.runId, params.userId),
      ...settleVerifyRunCreditsStatements(env, params.userId, params.runId, doneNow),
    ]);
    return { kind: "end", patch: { state: "done" } };
  }

  // No review driver started in the sandbox: NEVER mark an unreviewed run `completed`
  // (which would hide prior open findings or advance `lastReviewedSha`). Fail cleanly with
  // full elapsed billing and destroy the disposable sandbox immediately!
  await failVerifyRunInDb(
    env,
    params.userId,
    params.runId,
    "The DAEX Cloud Verify review driver did not start in this sandbox image.",
    doneNow,
  );
  return { kind: "next", step: "destroy" };
}

async function stepDestroy(env: CloudEnv, job: JobRow, params: VerifyCloudJobParams, ctx: JobContext): Promise<StepResult> {
  const runner = await env.DB.prepare(
    "select run_id, user_id, instance_id, instance_type, size_id, created_at, destroyed_at from cloud_verify_runners where run_id = ?",
  ).bind(params.runId).first<Pick<VerifyRunnerRow, "run_id" | "user_id" | "instance_id" | "instance_type" | "size_id" | "created_at" | "destroyed_at">>();
  if (runner && runner.destroyed_at == null) {
    const destroyed = await destroyRunnerRow(env, ctx.provider, runner, ctx.now, "job_destroy");
    if (!destroyed) return { kind: "wait", delayMs: 30_000 };
  } else {
    const facts = factsOfJob(job);
    if (facts.instanceId && facts.instanceType && !runner) {
      const deleted = await destroyVerifyInstance(env, ctx.provider, facts.instanceType, facts.instanceId, params.runId, "job_destroy_untracked");
      if (!deleted) return { kind: "wait", delayMs: 30_000 };
    }
    await env.DB.batch(settleVerifyRunCreditsStatements(env, params.userId, params.runId, ctx.now));
  }
  await dispatchQueuedCloudVerifyRuns(env, { provider: ctx.provider, jobDeps: ctx.deps }, ctx.now).catch((error: unknown) => {
    reportCloudFailure("cloud.verify_dispatch_after_job_destroy_failed", {
      runId: params.runId,
      message: error instanceof Error ? error.message.slice(0, 160) : "unknown",
    });
  });
  return { kind: "end", patch: { state: "done" } };
}

registerJobKind(VERIFY_CLOUD_JOB_KIND, {
  stepExceptionCode: "verify_cloud_step_failed",
  async run(env, job, ctx) {
    const params = paramsOfJob(job);
    if (!params) return { kind: "fail", error: "Malformed Verify cloud job parameters.", code: "invalid_params" };
    switch (job.step) {
      case "provision": return await stepProvision(env, job, params, ctx);
      case "wait_boot": return await stepWaitBoot(env, job, params, ctx);
      case "clean_base": return await stepCleanBase(env, job, params, ctx);
      case "install_and_snapshot": return await stepInstallAndSnapshot(env, job, params, ctx);
      case "prepare_pr": return await stepPreparePr(env, job, params, ctx);
      case "destroy": return await stepDestroy(env, job, params, ctx);
      case END_STEP: return { kind: "end", patch: { state: "done" } };
      default: return { kind: "next", step: "destroy" };
    }
  },
  failed(_job, error) {
    return { state: "failed", error: clippedText(stripVerifySecrets(error), 480) ?? "Verify failed on DAEX Cloud." };
  },
  async undo(env, job, ctx, why) {
    const params = paramsOfJob(job);
    if (!params) return true;
    const reason = why === "cancelled" ? "job_cancelled" : "job_failed";
    if (why === "failed") {
      await failVerifyRunInDb(env, params.userId, params.runId, job.error ?? "Verify failed on DAEX Cloud.", ctx.now);
    } else {
      await env.DB.batch([
        env.DB.prepare(`
          update cloud_verify_runs
          set status = 'cancelled', ${finalizeVerifyStepsSql("?1", "cancelled")}, ${CHARGE_ENDED_RUN_SQL.replace("?", "?1")}, ended_at = ?1, updated_at = ?1
          where run_id = ?2 and user_id = ?3 and status in ('queued', 'running')
        `).bind(ctx.now, params.runId, params.userId),
        ...settleVerifyRunCreditsStatements(env, params.userId, params.runId, ctx.now),
      ]);
    }
    const runner = await env.DB.prepare(
      "select run_id, user_id, instance_id, instance_type, size_id, created_at, destroyed_at from cloud_verify_runners where run_id = ?",
    ).bind(params.runId).first<Pick<VerifyRunnerRow, "run_id" | "user_id" | "instance_id" | "instance_type" | "size_id" | "created_at" | "destroyed_at">>();
    if (runner && runner.destroyed_at == null) {
      const ok = await destroyRunnerRow(env, ctx.provider, runner, ctx.now, reason);
      if (!ok) return false;
    } else {
      const facts = factsOfJob(job);
      if (facts.instanceId && facts.instanceType && !runner) {
        const ok = await destroyVerifyInstance(env, ctx.provider, facts.instanceType, facts.instanceId, params.runId, reason);
        if (!ok) return false;
      }
    }
    await dispatchQueuedCloudVerifyRuns(env, { provider: ctx.provider, jobDeps: ctx.deps }, ctx.now).catch((error: unknown) => {
      reportCloudFailure("cloud.verify_dispatch_after_undo_failed", {
        runId: params.runId,
        message: error instanceof Error ? error.message.slice(0, 160) : "unknown",
      });
    });
    return true;
  },
  cancellable(step) {
    return step !== UNDO_STEP && step !== END_STEP;
  },
  cancelled() {
    return { state: "cancelled", message: "Verify run cancelled." };
  },
});

/* ---- Minute-Cron Monitor + Orphan Reaper + Offline Cloud Fallback Promoter ---- */

export type VerifyOrphanSweepResult = {
  d1Reaped: number;
  providerReaped: number;
  macReaped: number;
  fallbacksPromoted: number;
  dispatched: number;
};

/**
 * Minute-cron monitor & sweeper (called from `cron.ts` EVEN WHEN `cloud_computers` is empty!):
 * 1. Inspects ALL live `cloud_verify_runners` rows:
 *    - Enforces account blocks (`blockedUsersAmong`, H2) and account deletions.
 *    - Enforces hard `timeCapMinutes` (via `expires_at` and run config cap), metering live
 *      async drivers monotonically into `cloud_accounts.used_milli` and checking liveness.
 *    - Destroys destroying, expired, terminal-parent, silent-past-10m, or crashed runners.
 * 2. Scans Agent 37 for leaked `ade_verify_runner === "1"` instances older than grace.
 * 3. Scans NoMac for leaked `<prefix>verify:` sessions (only when Mac is enabled or Mac Verify rows exist, L2).
 * 4. Promotes queued `own_machine` runs with `cloudFallback` whose personal machine is offline
 *    or failed to claim within `OWN_MACHINE_FALLBACK_GRACE_MS` (respecting `CLOUD_CREATES_PAUSED`, M2).
 * 5. Dispatches queued Cloud Verify runs that now have capacity.
 */
export async function sweepOrphanVerifyRunners(
  env: CloudEnv,
  provider: Pick<CloudProvider, "listInstances" | "deleteInstance"> & Partial<CloudProvider> | null,
  now: number,
  options: {
    instances?: readonly CloudInstance[] | null;
    waitUntil?: CloudWaitUntil;
    jobDeps?: CloudJobDeps;
    onlineWindowMs?: number;
  } = {},
): Promise<VerifyOrphanSweepResult> {
  let d1Reaped = 0;
  let providerReaped = 0;
  let macReaped = 0;
  let fallbacksPromoted = 0;
  let dispatched = 0;

  // 1. Inspect ALL live D1-tracked Verify runners (bounded batch): enforce blocks, time caps, liveness, and reap orphans.
  const liveRunners = (await env.DB.prepare(`
    select vr.run_id, vr.user_id, vr.repo_key, vr.instance_id, vr.instance_type, vr.size_id, vr.state,
           vr.async_driver, vr.destroy_requested_at, vr.destroyed_at, vr.expires_at, vr.created_at,
           r.status as run_status, r.target_json as run_target_json, r.started_at as run_started_at, r.updated_at as run_updated_at,
           repo.config_json as repo_config_json,
           a.deleted_at as account_deleted_at
    from cloud_verify_runners vr
    left join cloud_verify_runs r on r.run_id = vr.run_id
    left join cloud_verify_repos repo on repo.user_id = vr.user_id and repo.repo_key = vr.repo_key
    left join cloud_accounts a on a.user_id = vr.user_id
    where vr.destroyed_at is null
    order by vr.expires_at asc
    limit ?
  `).bind(SWEEP_BATCH_LIMIT).all<{
    run_id: string;
    user_id: string;
    repo_key: string;
    instance_id: string;
    instance_type: "default" | "vm" | "mac";
    size_id: string;
    state: string;
    async_driver: number;
    destroy_requested_at: number | null;
    destroyed_at: number | null;
    expires_at: number;
    created_at: number;
    run_status: string | null;
    run_target_json: string | null;
    run_started_at: number | null;
    run_updated_at: number | null;
    repo_config_json: string | null;
    account_deleted_at: number | null;
  }>()).results ?? [];

  const blockedUsers = liveRunners.length > 0
    ? await blockedUsersAmong(env, liveRunners.map((r) => r.user_id))
    : new Set<string>();
  const instancesById = new Map((options.instances ?? []).map((inst) => [inst.id, inst]));

  for (const row of liveRunners) {
    const isBlocked = blockedUsers.has(row.user_id);
    let timeCapMs: number | null = null;
    if (row.repo_config_json) {
      const parsed = parseVerifyRepoConfig(JSON.parse(row.repo_config_json));
      if (parsed.ok) timeCapMs = parsed.value.computeConfig.timeCapMinutes * 60_000;
    }
    const elapsedMs = row.run_started_at != null ? Math.max(0, now - row.run_started_at) : 0;
    const hitTimeCap = timeCapMs != null && row.run_started_at != null && elapsedMs >= timeCapMs;
    const expired = row.expires_at <= now || hitTimeCap;
    const silent = row.run_updated_at != null && row.run_updated_at < now - SILENT_RUNNER_MAX_MS;
    const needsDestroy =
      isBlocked
      || row.account_deleted_at != null
      || row.state === "destroying"
      || row.destroy_requested_at != null
      || expired
      || row.run_status !== "running"
      || silent;

    if (needsDestroy) {
      const reason = row.account_deleted_at != null
        ? "account_deleted"
        : isBlocked
          ? "account_blocked"
          : row.state === "destroying" || row.destroy_requested_at != null
            ? "destroy_retry"
            : expired
              ? "time_cap"
              : row.run_status === "running"
                ? "silent_timeout"
                : "run_terminal";
      if (row.run_status === "running") {
        await failVerifyRunInDb(
          env,
          row.user_id,
          row.run_id,
          isBlocked ? ACCOUNT_BLOCKED_MESSAGE : expired ? "Verify reached its time cap." : "The Verify sandbox stopped answering.",
          now,
        );
      }
      const ok = await destroyRunnerRow(env, provider, row, now, `orphan_sweep:${reason}`, {
        deleteRowOnConfirm: row.account_deleted_at != null,
      });
      if (ok) d1Reaped += 1;
      continue;
    }

    // Active live async-driver runner: meter live credits and check provider liveness (B7).
    // Do NOT bump `updated_at` here so `SILENT_RUNNER_MAX_MS` / `closeLost` still catches hung drivers (H3)!
    if (row.async_driver === 1 && row.run_target_json && row.run_started_at != null) {
      const target = JSON.parse(row.run_target_json) as VerifyMachineTarget;
      const accrued = verifyCreditsMilli(target, timeCapMs != null ? Math.min(elapsedMs, timeCapMs) : elapsedMs);
      await env.DB.batch([
        env.DB.prepare(`
          update cloud_verify_runs
          set credits_milli = max(credits_milli, min(reserved_milli, ?1))
          where run_id = ?2 and user_id = ?3 and status = 'running'
        `).bind(accrued, row.run_id, row.user_id),
        ...settleVerifyRunCreditsStatements(env, row.user_id, row.run_id, now),
      ]);
      // Check liveness on provider.
      let providerDead = false;
      if (row.instance_type === "mac") {
        const session = await readSession(env, macSessionIdOfRunnerInstance(row.instance_id));
        if (session !== "unreadable" && (!session || !isLiveSession(session))) providerDead = true;
      } else if (options.instances !== undefined && options.instances !== null) {
        const inst = instancesById.get(row.instance_id);
        if (!inst || inst.status === "deleted" || inst.status === "deleting" || inst.status === "stopped" || inst.status === "failed") {
          providerDead = true;
        }
      } else if (provider && typeof provider.getInstance === "function") {
        try {
          const inst = await provider.getInstance(row.instance_id);
          if (inst.status === "deleted" || inst.status === "deleting" || inst.status === "stopped" || inst.status === "failed") {
            providerDead = true;
          }
        } catch (error) {
          if (error instanceof CloudProviderError && error.status === 404) providerDead = true;
          else reportCloudFailure("cloud.verify_liveness_check_failed", { runId: row.run_id, message: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
        }
      }
      if (providerDead) {
        await failVerifyRunInDb(env, row.user_id, row.run_id, "The Verify sandbox stopped unexpectedly.", now);
        if (await destroyRunnerRow(env, provider, row, now, "provider_dead")) d1Reaped += 1;
      }
    }
  }

  // Gather active non-expired runner IDs for provider-side orphan scans.
  const activeRunners = (await env.DB.prepare(
    "select run_id, instance_id, instance_type from cloud_verify_runners where destroyed_at is null and state <> 'destroying'",
  ).all<{ run_id: string; instance_id: string; instance_type: string }>()).results ?? [];
  const activeInstanceIds = new Set(activeRunners.map((r) => r.instance_id));
  const activeRunIds = new Set(activeRunners.map((r) => r.run_id));

  // 2. Agent 37 provider-side scan for leaked Verify boxes.
  if (provider) {
    try {
      const deployEnv = cloudEnvironmentOf(env);
      const instances = options.instances !== undefined
        ? options.instances
        : await readForTick(env, "cloud.verify_orphan_list_failed", now, () => provider.listInstances());
      for (const inst of instances ?? []) {
        if (inst.metadata[VERIFY_RUNNER_METADATA_KEY] !== "1") continue;
        if ((inst.metadata[CLOUD_ENV_METADATA] ?? "production") !== deployEnv) continue;
        if (inst.status === "deleting" || inst.status === "deleted") continue;
        if (activeInstanceIds.has(inst.id)) continue;
        const createdMs = inst.created ? inst.created * 1000 : 0;
        if (createdMs && now - createdMs < ORPHAN_PROVIDER_GRACE_MS) continue;
        const runId = inst.metadata[VERIFY_RUN_ID_METADATA_KEY] ?? "unknown";
        const deleted = await deleteEphemeralInstance(
          provider,
          inst.id,
          { kind: "verify_runner", ownerId: runId, reason: "provider_orphan_sweep" },
          env,
        );
        if (deleted) {
          providerReaped += 1;
          reportCloudFailure("cloud.verify_runner_orphan_reaped", { instanceId: inst.id, runId });
        }
      }
    } catch (error) {
      reportCloudFailure("cloud.verify_orphan_scan_failed", {
        message: error instanceof Error ? error.message.slice(0, 160) : "unknown",
      });
    }
  }

  // 3. NoMac provider-side scan for leaked Verify Mac sessions (gated on Mac mode enabled OR Mac Verify rows existing, L2).
  if (env.NOMAC_API_KEY?.trim()) {
    const hasMacRow = activeRunners.some((r) => r.instance_type === "mac")
      || Boolean(await env.DB.prepare("select 1 as found from cloud_verify_runners where instance_type = 'mac' and updated_at > ? limit 1").bind(now - 24 * 60 * 60_000).first<{ found: number }>());
    if (hasMacRow || (await macMode(env)) !== "off") {
      try {
        const prefix = `${macLabelPrefix(env)}verify:`;
        const answer = await macCall(env, "GET", "/mac/sessions?labeled=true&limit=100");
        const sessions = answer.status === 200 && Array.isArray(answer.body?.sessions) ? answer.body.sessions : [];
        for (const raw of sessions) {
          const session = macSessionOf(raw);
          if (!session || !isLiveSession(session) || session.state === "stopping") continue;
          if (typeof session.label !== "string" || !session.label.startsWith(prefix)) continue;
          const runId = session.label.slice(prefix.length);
          if (activeInstanceIds.has(`${MAC_VERIFY_ID_PREFIX}${session.id}`) || activeRunIds.has(runId)) continue;
          const createdMs = isoMs(session.created_at) ?? 0;
          if (createdMs && now - createdMs < ORPHAN_PROVIDER_GRACE_MS) continue;
          const del = await macCall(env, "DELETE", `/mac/sessions/${encodeURIComponent(session.id)}?confirm=true`);
          if (del.status === 404 || del.status === 410 || (del.status >= 200 && del.status < 300)) {
            macReaped += 1;
            reportCloudFailure("cloud.verify_mac_orphan_reaped", { sessionId: session.id, runId }, "cloud-mac");
          }
        }
      } catch (error) {
        reportCloudFailure("cloud.verify_mac_orphan_scan_failed", {
          message: error instanceof Error ? error.message.slice(0, 160) : "unknown",
        }, "cloud-mac");
      }
    }
  }

  // 1b. Reap stuck pre-provision Cloud runs (running with no runner row past timeCapMinutes or silent window).
  const stuckPreProvision = (await env.DB.prepare(`
    select r.run_id, r.user_id, r.started_at, r.updated_at, repo.config_json as repo_config_json
    from cloud_verify_runs r
    left join cloud_verify_runners vr on vr.run_id = r.run_id
    left join cloud_verify_repos repo on repo.user_id = r.user_id and repo.repo_key = r.repo_key
    where r.status = 'running'
      and json_extract(r.target_json, '$.kind') = 'cloud'
      and vr.run_id is null
    limit ?
  `).bind(SWEEP_BATCH_LIMIT).all<{
    run_id: string;
    user_id: string;
    started_at: number | null;
    updated_at: number;
    repo_config_json: string | null;
  }>()).results ?? [];
  for (const stuck of stuckPreProvision) {
    let timeCapMs = 15 * 60_000;
    if (stuck.repo_config_json) {
      const parsed = parseVerifyRepoConfig(JSON.parse(stuck.repo_config_json));
      if (parsed.ok) timeCapMs = parsed.value.computeConfig.timeCapMinutes * 60_000;
    }
    const overCap = stuck.started_at != null && now - stuck.started_at >= timeCapMs;
    const silent = now - stuck.updated_at >= SILENT_RUNNER_MAX_MS;
    if (overCap || silent) {
      await failVerifyRunInDb(
        env,
        stuck.user_id,
        stuck.run_id,
        overCap ? "Verify reached its time cap before the sandbox became ready." : "The Verify sandbox stopped answering.",
        now,
      );
      await destroyVerifyRunnerForRun(env, provider, stuck.run_id, now, "pre_provision_timeout");
      d1Reaped += 1;
    }
  }

  // 4. Promote queued `own_machine` runs with `cloudFallback` when personal computer is offline.
  fallbacksPromoted = await promoteOfflineCloudFallbacks(env, now, options.onlineWindowMs ?? DEFAULT_ONLINE_WINDOW_MS, options.waitUntil);

  // 5. Dispatch queued Cloud Verify runs if provider is available.
  if (provider && typeof provider.createInstance === "function") {
    dispatched = await dispatchQueuedCloudVerifyRuns(
      env,
      { provider: provider as CloudProvider, waitUntil: options.waitUntil, jobDeps: options.jobDeps },
      now,
    );
  }

  return { d1Reaped, providerReaped, macReaped, fallbacksPromoted, dispatched };
}

/**
 * Checks queued `own_machine` runs that configured `cloudFallback`: if the target personal
 * machine is offline or has not claimed the run within `OWN_MACHINE_FALLBACK_GRACE_MS`,
 * atomically promotes the run to `{ kind: "cloud", shape }` with full non-ad credit metering,
 * monthly cap enforcement (counting live running runs at full `reserved_milli`, H4), free-plan
 * eligibility (B6), and `CLOUD_CREATES_PAUSED` respect (M2).
 */
async function promoteOfflineCloudFallbacks(
  env: CloudEnv,
  now: number,
  onlineWindowMs: number,
  waitUntil?: CloudWaitUntil,
): Promise<number> {
  if (env.CLOUD_CREATES_PAUSED?.trim() === "1") return 0;
  // Promote ONLY when the target personal machine is actually offline (never promote an online
  // machine that is merely waiting on concurrency capacity), and iterate fairly across accounts/repos.
  const candidates = (await env.DB.prepare(`
    select run_id, user_id, repo_key, target_json, created_at, last_seen_at from (
      select r.run_id, r.user_id, r.repo_key, r.target_json, r.created_at, m.last_seen_at,
             row_number() over (partition by r.user_id, r.repo_key order by r.created_at asc, r.run_id asc) as rn
      from cloud_verify_runs r
      left join machines m on m.user_id = r.user_id and m.machine_key = json_extract(r.target_json, '$.machineKey')
      where r.status = 'queued'
        and json_extract(r.target_json, '$.kind') = 'own_machine'
        and json_extract(r.target_json, '$.cloudFallback') is not null
        and (m.last_seen_at is null or m.last_seen_at < ?1)
    )
    order by rn asc, created_at asc
    limit 50
  `).bind(now - onlineWindowMs).all<{
    run_id: string;
    user_id: string;
    repo_key: string;
    target_json: string;
    created_at: number;
    last_seen_at: number | null;
  }>()).results ?? [];

  let promoted = 0;
  const monthStart = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1);
  for (const row of candidates) {
    if (promoted >= 10) break;
    let target: VerifyMachineTarget;
    try {
      target = JSON.parse(row.target_json) as VerifyMachineTarget;
    } catch {
      continue;
    }
    if (target.kind !== "own_machine" || !target.cloudFallback) continue;
    const repoRow = await env.DB.prepare("select config_json, enabled from cloud_verify_repos where user_id = ? and repo_key = ?")
      .bind(row.user_id, row.repo_key).first<{ config_json: string; enabled: number }>();
    if (!repoRow || repoRow.enabled !== 1) continue;
    const parsed = parseVerifyRepoConfig(JSON.parse(repoRow.config_json));
    if (!parsed.ok) continue;
    // Re-check CURRENT saved repo settings: if the owner removed `cloudFallback` for this machine,
    // NEVER promote to paid Cloud using a stale queued `target_json`!
    const currentTargets = [parsed.value.computeConfig.target, ...parsed.value.computeConfig.pathBasedMachines.map((p) => p.target)];
    const authorized = currentTargets.find((t) => t.kind === "own_machine" && t.machineKey === target.machineKey && t.cloudFallback != null);
    if (!authorized || authorized.kind !== "own_machine" || !authorized.cloudFallback) continue;
    const cloudTarget: VerifyMachineTarget = { kind: "cloud", shape: authorized.cloudFallback };
    if (!verifyCloudSizeOf(cloudTarget.shape)) continue;
    if (await isCloudBlocked(env, row.user_id)) continue;
    if (cloudTarget.shape.kind === "mac" && !(await macReaches(env, row.user_id))) continue;
    const eligible = await checkVerifyCloudEligibility(env, row.user_id, now, { waitUntil });
    if (!eligible.ok) continue;
    const { rateMilli, reservedMilli, capMilli } = verifyReservation(parsed.value.computeConfig, cloudTarget);
    const creditsOk = await checkVerifyAccountCredits(env, row.user_id, reservedMilli, now, row.run_id);
    if (!creditsOk.ok) continue;

    // Atomically promote while enforcing monthly credit cap — counting ALL live queued/running runs at `reserved_milli` (H4).
    const moved = await env.DB.prepare(`
      update cloud_verify_runs
      set target_json = ?1, rate_milli = ?2, reserved_milli = ?3, fallback_to_cloud = 1, updated_at = ?4
      where run_id = ?5 and status = 'queued'
        and (?3 = 0 or ?6 is null or ?3 + (
          select coalesce(sum(max(credits_milli, case when status in ('queued', 'running') then reserved_milli else 0 end)), 0)
          from cloud_verify_runs
          where user_id = ?7 and repo_key = ?8 and created_at >= ?9 and run_id <> ?5
        ) <= ?6)
    `).bind(
      JSON.stringify(cloudTarget),
      rateMilli,
      reservedMilli,
      now,
      row.run_id,
      capMilli,
      row.user_id,
      row.repo_key,
      monthStart,
    ).run();
    if ((moved.meta?.changes ?? 0) === 1) {
      promoted += 1;
      logCloud("cloud.verify_fallback_promoted", { runId: row.run_id, shape: cloudTarget.shape.kind });
    }
  }
  return promoted;
}

/* ---- Scoped Single-Run Runner Callback Routes (`/cloud/verify/runner/:runId/...`) ---- */

export type VerifyRunnerCallbacks = {
  updateRun: (userId: string, runId: string, body: Record<string, unknown> | null, now: number) => Promise<Response>;
  publishRun: (userId: string, runId: string, now: number) => Promise<Response>;
  reportSnapshot: (userId: string, repo: string, body: Record<string, unknown> | null, now: number) => Promise<Response>;
};

export function isVerifyRunnerRequest(path: string): boolean {
  return path.startsWith(VERIFY_RUNNER_ROUTE_PREFIX);
}

/**
 * Handles callbacks from a live disposable Verify box (`/cloud/verify/runner/:runId/(update|publish|snapshot-health)`).
 * Authenticated STRICTLY by single-run bearer token hash matching `cloud_verify_runners.runner_token_hash`
 * while `state === 'running' && destroy_requested_at is null && destroyed_at is null && expires_at > now`,
 * rate-limited per account, blocked-account gated (H2), and pinning `/snapshot-health` to clean pre-PR state.
 */
export async function handleVerifyRunnerRequest(
  request: Request,
  env: CloudEnv,
  path: string,
  now: number,
  callbacks: VerifyRunnerCallbacks,
  provider: Pick<CloudProvider, "deleteInstance"> | null,
): Promise<Response> {
  if (request.method !== "POST") return fail("not_found", "DAEX Cloud has no such route.", 404);
  const rest = path.slice(VERIFY_RUNNER_ROUTE_PREFIX.length).split("/");
  const [runId, action, ...extra] = rest;
  if (!runId || !VERIFY_ID.test(runId) || extra.length > 0 || (action !== "update" && action !== "publish" && action !== "snapshot-health")) {
    return fail("not_found", "DAEX Cloud has no such route.", 404);
  }
  const auth = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+([a-f0-9]{32,128})$/i.exec(auth.trim());
  if (!match) return fail("unauthorized", "Invalid Verify runner token.", 401);
  const runner = await env.DB.prepare("select * from cloud_verify_runners where run_id = ?").bind(runId).first<VerifyRunnerRow>();
  if (
    !runner
    || runner.destroyed_at != null
    || runner.destroy_requested_at != null
    || runner.state !== "running"
    || runner.expires_at <= now
  ) {
    return fail("unauthorized", "Verify runner token expired or revoked.", 401);
  }
  const presentedHash = await sha256Hex(match[1]!);
  if (!constantTimeEqual(presentedHash, runner.runner_token_hash)) {
    return fail("unauthorized", "Invalid Verify runner token.", 401);
  }
  if (await isCloudBlocked(env, runner.user_id)) {
    return fail("account_blocked", ACCOUNT_BLOCKED_MESSAGE, 403);
  }
  if (!await takeRequest(env, runner.user_id, "verify_writes", now)) {
    return tooManyRequests();
  }

  if (action === "publish") {
    return await callbacks.publishRun(runner.user_id, runId, now);
  }
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);

  if (action === "snapshot-health") {
    if (runner.untrusted_code_seen === 1) {
      return fail("forbidden", "Snapshot refresh is forbidden after untrusted pull request code has touched this sandbox.", 403);
    }
    const rawPiggyback = body.piggyback && typeof body.piggyback === "object" && !Array.isArray(body.piggyback)
      ? body.piggyback as Record<string, unknown>
      : null;
    if (rawPiggyback && typeof rawPiggyback.instanceId === "string" && rawPiggyback.instanceId !== runner.instance_id) {
      return fail("forbidden", "A Verify runner may only report snapshot health for its own sandbox.", 403);
    }
    const scopedBody = rawPiggyback
      ? { ...body, piggyback: { ...rawPiggyback, instanceId: runner.instance_id } }
      : body;
    return await callbacks.reportSnapshot(runner.user_id, runner.repo, scopedBody, now);
  }

  // action === "update": strip secrets from error strings; only destroy when updateRun accepted a terminal transition (H5).
  const sanitized = typeof body.error === "string" ? { ...body, error: stripVerifySecrets(body.error) } : body;
  const response = await callbacks.updateRun(runner.user_id, runId, sanitized, now);
  const terminal = body.status === "completed" || body.status === "failed" || body.status === "skipped";
  if (response.ok && terminal) {
    await destroyVerifyRunnerForRun(env, provider, runId, now, `runner_reported_${String(body.status)}`);
  }
  return response;
}
