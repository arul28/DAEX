/**
 * Strict allow-list scrub script + 12 s clean-room verification gate for
 * Agent 37 per-repo snapshots.
 *
 * Adapted directly from the Lab 1 torture-tested scrub script, upgraded with:
 * - Dedicated `$ADE_HOME/brain.snapshot-hold` marker (never auto-cleared by
 *   `brain.paused`'s 120-minute timer; cleared once automatically on a fresh
 *   container/VM boot by `ade-entrypoint.sh`).
 * - Full compatibility with Lane 3's lean primary checkouts (`daex.leanPrimary`),
 *   harvesting installed `node_modules` from `.ade/worktrees/*` before removing
 *   `.ade/` and resetting lean primary folders without network fetches.
 * - Mandatory 12-second post-scrub clean-room gate verifying `~/.ade` holds
 *   ONLY `brain.snapshot-hold`, 0 brain processes are running, and no secrets,
 *   `.gitconfig`, `.env`, or machine-id files remain.
 *
 * Never runs on the user's live computer — runs ONLY on a temporary fork that
 * is deleted immediately after `POST /v1/instances/{forkId}/snapshot` (or on
 * any gate/scrub error).
 */

import { harvestDependencies, SNAPSHOT_DEPS, verifySnapshotStore } from "./snapshotDependencies";
import { SNAPSHOT_LOCKFILE_NAMES } from "./contract";

/** Marker file in `$ADE_HOME` that holds the entrypoint supervisor during scrub. */
export const SNAPSHOT_HOLD_MARKER = "brain.snapshot-hold";

/** Required clean-room gate wait after scrub before verifying zero restarts/writes. */
export const SNAPSHOT_GATE_WAIT_SECONDS = 12;

/** Required stdout marker proving the 12 s clean-room verification gate passed. */
export const SNAPSHOT_GATE_OK_MARKER = "scrub: gate ok: ~/.ade holds only brain.snapshot-hold, no brain running";

export type ScrubCommandOptions = {
  /** Canonical credential-free clone URL from the snapshot job. */
  expectedOrigin?: string;
  /** Override home directory (tests only; production always uses `/home/node`). */
  homeDir?: string;
  /** Override entrypoint path checked for `brain.snapshot-hold` support (tests only). */
  entrypointPath?: string;
  /** Override gate wait seconds (tests only; production always uses `SNAPSHOT_GATE_WAIT_SECONDS` = 12). */
  gateWaitSeconds?: number;
  /** Skip system-layer root deletes (`/etc/machine-id`, `/var/log`, `/root`, `/tmp`) — tests only. */
  skipSystemLayer?: boolean;
  /** Explicit repo directories under `homeDir` to scrub; omitted discovers `$HOME/Projects/*` with `.git`. */
  repoDirs?: readonly string[];
  /**
   * Whether to harvest verified npm dependency inventories into `.git/daex-snapshot-deps`
   * and publish the inventory SHA-256 as the snapshot fingerprint. Production jobs set this
   * only when the source computer advertises `snapshot_deps`, keeping older images on
   * root lockfile hashes without refresh loops. Defaults to `true`.
   */
  verifiedDeps?: boolean;
};

export type SnapshotScrubGateCategory =
  | "ade_dir"
  | "brain_running"
  | "home_secret"
  | "machine_id"
  | "repo_node_modules_env"
  | "repo_ade_state"
  | "repo_env"
  | "unknown_leak";

export type SnapshotScrubGateReason = SnapshotScrubGateCategory | "multiple";

export type SnapshotScrubFailureCode =
  | "gate_failed"
  | "missing_snapshot_hold"
  | "no_repo_found"
  | "git_scrub_failed"
  | "restore_failed"
  | "scrub_error";

export type ParsedScrubOutput =
  | {
      gateOk: true;
      commitSha: string | null;
      lockfileFingerprint: string | null;
      branch: string | null;
      leanPrimary: boolean;
      failureCode: null;
      reason: null;
      gateReason: null;
      gateCategories: [];
    }
  | {
      gateOk: false;
      commitSha: string | null;
      lockfileFingerprint: string | null;
      branch: string | null;
      leanPrimary: boolean;
      failureCode: SnapshotScrubFailureCode;
      reason: string;
      /** Closed leak-class tag for Sentry `failure_reason` (exit 3 / gate failures only). */
      gateReason: SnapshotScrubGateReason | null;
      /** Ordered unique closed leak categories detected by the clean-room gate (no raw paths or secrets). */
      gateCategories: SnapshotScrubGateCategory[];
    };

/** Single-quote one shell argument safely. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Generates the POSIX `sh` snippet that terminates leftover `node`-user processes
 * while preserving PID 1, the running shell's ancestor chain, Agent 37 exec wrappers,
 * and `ade-entrypoint.sh`. Exported for direct behavioral testing against synthetic `/proc`.
 */
export function buildSnapshotNodeProcessCleanupSnippet(procRoot = "/proc"): string[] {
  const proc = shellQuote(procRoot);
  return [
    "# Preserve PID 1, our own shell, every ancestor up to PID 1, and Agent 37 / entrypoint runners.",
    `PROC_ROOT=${proc}`,
    'KEEP_PIDS=" 1 $$ "',
    '_cur="$$"; _depth=0',
    'while [ -n "$_cur" ] && [ "$_cur" -gt 1 ] 2>/dev/null && [ "$_depth" -lt 32 ]; do',
    "  _depth=$((_depth + 1))",
    '  _pp=$(awk \'/^PPid:/ { print $2; exit }\' "$PROC_ROOT/$_cur/status" 2>/dev/null || true)',
    '  [ -n "$_pp" ] || break',
    '  case "$KEEP_PIDS" in *" $_pp "*) break;; esac',
    '  KEEP_PIDS="${KEEP_PIDS}${_pp} "',
    '  _cur="$_pp"',
    "done",
    '[ -n "${PPID:-}" ] && case "$KEEP_PIDS" in *" $PPID "*) ;; *) KEEP_PIDS="${KEEP_PIDS}${PPID} ";; esac',
    "for p in $(pgrep -u node 2>/dev/null || true); do",
    '  case "$KEEP_PIDS" in *" $p "*) continue;; esac',
    '  [ -r "$PROC_ROOT/$p/cmdline" ] || continue',
    '  c=$(cat "$PROC_ROOT/$p/cmdline" 2>/dev/null | tr \'\\0\' \' \' || true)',
    '  exe=${c%% *}; exe_base=${exe##*/}',
    '  case "$exe_base" in tini|agent37-init|sshd) continue;; esac',
    '  case "$exe" in /.agent37/*) continue;; esac',
    '  case "$c" in ""|*"/ade-entrypoint.sh"*|"sleep "[0-9]*|*"__a37c="*|*"scrub: "*) continue;; esac',
    '  kill -KILL "$p" 2>/dev/null && say "killed $p $c"',
    "done",
  ];
}

/**
 * Generates the POSIX `sh` scrub script for a temporary snapshot fork.
 * Production callers pass no overrides (defaults: `/home/node`,
 * `/usr/local/bin/ade-entrypoint.sh`, 12 s gate wait, full system layer scrub).
 */
export function buildSnapshotScrubScript(options: ScrubCommandOptions = {}): string {
  const homeDir = options.homeDir ?? "/home/node";
  const entrypointPath = options.entrypointPath ?? "/usr/local/bin/ade-entrypoint.sh";
  const gateWaitSeconds = options.gateWaitSeconds ?? SNAPSHOT_GATE_WAIT_SECONDS;
  const skipSystem = options.skipSystemLayer === true;
  const verifiedDeps = options.verifiedDeps !== false;
  const lockfilesList = SNAPSHOT_LOCKFILE_NAMES.join(" ");
  const explicitRepos = (options.repoDirs ?? []).filter((dir) => dir.startsWith(`${homeDir}/`) && !dir.includes(".."));

  const lines: string[] = [
    "#!/bin/sh",
    "# DAEX per-repo snapshot scrub. Runs ONLY on a temporary fork (never the live computer).",
    "# Strict allow-list: keep only scrubbed repo checkouts (with node_modules) and rebuildable caches.",
    "set -u",
    `H=${shellQuote(homeDir)}`,
    'A="$H/.ade"',
    `HOLD=${shellQuote(SNAPSHOT_HOLD_MARKER)}`,
    `ENTRYPOINT=${shellQuote(entrypointPath)}`,
    `GATE_WAIT=${Math.max(0, Math.floor(gateWaitSeconds))}`,
    'say() { echo "scrub: $*"; }',
    "",
    "# Pre-flight: require an image whose entrypoint supports brain.snapshot-hold so we never",
    "# risk brain.paused's 120-minute auto-delete timer or a mid-scrub brain restart.",
    'if [ ! -f "$ENTRYPOINT" ] || ! grep -q "brain\\.snapshot-hold" "$ENTRYPOINT" 2>/dev/null; then',
    '  say "ABORT: image entrypoint lacks brain.snapshot-hold support"',
    "  exit 4",
    "fi",
    "",
    "# Discover repos to scrub (strictly under $H).",
  ];

  if (explicitRepos.length > 0) {
    lines.push(`set -- ${explicitRepos.map(shellQuote).join(" ")}`);
  } else {
    lines.push(
      'set --',
      'for cand in "$H"/Projects/*; do',
      '  [ -d "$cand/.git" ] && set -- "$@" "$cand"',
      "done",
    );
  }

  lines.push(
    'if [ "$#" -eq 0 ]; then',
    '  say "ABORT: no git repository found under $H/Projects"',
    "  exit 5",
    "fi",
    "",
    "# 0. Quiesce the brain under brain.snapshot-hold (never moved or removed during scrub).",
    'mkdir -p "$A"',
    'touch "$A/$HOLD"',
    'chown node:node "$A/$HOLD" 2>/dev/null || true',
    ...(skipSystem
      ? []
      : [
          "for p in $(pgrep -f -- '[-]-role cto serve' 2>/dev/null || true); do kill -TERM \"$p\" 2>/dev/null || true; done",
          "i=0; while pgrep -f -- '[-]-role cto serve' >/dev/null 2>&1 && [ $i -lt 20 ]; do sleep 0.5; i=$((i+1)); done",
          "for p in $(pgrep -f -- '[-]-role cto serve' 2>/dev/null || true); do kill -KILL \"$p\" 2>/dev/null || true; done",
          ...buildSnapshotNodeProcessCleanupSnippet(),
          "# Stop dockerd/containerd on VM forks so /home/node/.docker-data is not busy during scrub.",
          "for svc in dockerd containerd; do pkill -TERM -x \"$svc\" 2>/dev/null || true; done",
          "sleep 1",
          "for svc in dockerd containerd; do pkill -KILL -x \"$svc\" 2>/dev/null || true; done",
        ]),
    "",
    "# 1. Repos: identity-free, clean checkout at origin/<default>, node_modules preserved.",
    "lockhash() {",
    '  _lh_dir="$1"; _lh_in=""',
    `  for lf in ${lockfilesList}; do`,
    '    if [ -f "$_lh_dir/$lf" ]; then',
    '      _lh_h=$(sha256sum "$_lh_dir/$lf" 2>/dev/null | awk \'{print $1}\' || shasum -a 256 "$_lh_dir/$lf" 2>/dev/null | awk \'{print $1}\')',
    '      _lh_in="${_lh_in}${lf}:${_lh_h};"',
    "    fi",
    "  done",
    '  if [ -n "$_lh_in" ]; then',
    '    printf "%s" "$_lh_in" | (sha256sum 2>/dev/null || shasum -a 256) | awk \'{print $1}\'',
    "  fi",
    "}",
    "META_SHA=''",
    "META_LOCK=''",
    "META_BRANCH=''",
    "META_LEAN='false'",
    'for R in "$@"; do',
    '  [ -d "$R/.git" ] || { say "no repo $R"; continue; }',
    "  g() { GIT_NO_LAZY_FETCH=1 git -C \"$R\" -c safe.directory='*' \"$@\"; }",
    "  DEF=$(g symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##')",
    '  [ -n "$DEF" ] || DEF=$(g rev-parse --abbrev-ref HEAD 2>/dev/null || true)',
    '  [ -n "$DEF" ] && [ "$DEF" != "HEAD" ] || DEF=main',
    '  [ ! -L "$R" ] && [ ! -L "$R/.git" ] && [ ! -L "$R/.daex" ] || exit 6',
    '  if [ -L "$R/.ade" ]; then',
    '    [ -d "$R/.daex" ] && [ "$(readlink "$R/.ade")" = .daex ] && rm "$R/.ade" || exit 6',
    '  fi',
    '  LEAN=$(g config --local --get daex.leanPrimary 2>/dev/null || true)',
    `  STORE="$R/.git/${SNAPSHOT_DEPS}"`,
    '  rm -rf "$STORE" || exit 6',
    '  BASE=$(g rev-parse --verify --quiet "refs/remotes/origin/HEAD^{commit}" || true)',
    ...(verifiedDeps
      ? [
          '  if [ -z "$META_SHA" ] && [ -n "$BASE" ] && g ls-files -- ":(glob)**/package-lock.json" ":(glob)**/npm-shrinkwrap.json" | grep -q .; then',
          '    mkdir "$STORE" || exit 6',
          '    GIT_NO_LAZY_FETCH=1 /usr/bin/python3 -I - "$R" "$H" "$STORE" "$BASE" "$LEAN" <<\'DAEX_DEPS\' || { rm -rf "$STORE" || exit 6; }',
          harvestDependencies,
          "DAEX_DEPS",
          "  fi",
        ]
      : []),
    '  rm -rf "$R/.ade"',
    '  rm -rf "$R/.daex/worktrees" "$R/.daex/attachments" "$R/.daex/local.yaml" "$R/.daex/sync-site-id" "$R/.daex"/*.db "$R/.daex"/*.db-* 2>/dev/null || true',
    "  g worktree prune 2>/dev/null || true",
    '  if [ "$LEAN" = "true" ]; then',
    "    g clean -ffdxq || exit 6",
    // A previously materialized tracked file can still be dirty. Remove
    // nested files before replacing the index and setting skip-worktree.
    '    /usr/bin/python3 -I - "$R" <<\'DAEX_LEAN\' || exit 6',
    String.raw`
import os, stat, subprocess, sys
from pathlib import Path
base = Path(sys.argv[1])
tracked = subprocess.check_output(['git','-C',base,'-c','safe.directory=*','ls-files','-z','--','*/*',':(exclude).daex/**',':(exclude).ade/**'])
for raw in tracked.split(b'\0'):
    if not raw: continue
    rel = Path(os.fsdecode(raw))
    if rel.is_absolute() or '..' in rel.parts or '.git' in rel.parts: sys.exit(1)
    p = base
    for part in rel.parts[:-1]:
        p = p/part
        if not os.path.lexists(p): break
        if not stat.S_ISDIR(p.lstat().st_mode) or os.path.lexists(p/'.git'): sys.exit(1)
    else:
        p = base/rel
        if not os.path.lexists(p): continue
        if stat.S_ISDIR(p.lstat().st_mode):
            if any(p.iterdir()): sys.exit(1)
        else: p.unlink()
`,
    "DAEX_LEAN",
    '    if g rev-parse --verify --quiet "refs/remotes/origin/$DEF^{commit}" >/dev/null 2>&1; then',
    '      TARGET=$(g rev-parse "refs/remotes/origin/$DEF")',
    "      # Only advance to origin/$DEF if every kept top-level/.daex blob is already present locally (never lazy-fetch).",
    '      MISSING=$(g ls-tree -r "$TARGET" | awk \'$2 == "blob" && (index($4, "/") == 0 || $4 ~ /^\\.(daex|ade)\\//) { print $3 }\' | g cat-file --batch-check="%(objectname) %(objecttype)" 2>/dev/null | grep -c " missing$" || true)',
    '      if [ "${MISSING:-0}" -eq 0 ]; then',
    '        g update-ref "refs/heads/$DEF" "$TARGET" || { say "ABORT: update-ref failed in $R"; exit 6; }',
    '        g symbolic-ref HEAD "refs/heads/$DEF" || { say "ABORT: symbolic-ref failed in $R"; exit 6; }',
    "      fi",
    "    fi",
    '    g read-tree --reset HEAD || { say "ABORT: read-tree failed in $R"; exit 6; }',
    "    # Keep top-level files and .daex/ on disk; mark everything deeper skip-worktree.",
    "    g ls-files -z -- ':(glob)*/**' ':(exclude).ade/**' ':(exclude).daex/**' | g update-index -z --skip-worktree --stdin || exit 6",
    '    g checkout-index --all --force || { say "ABORT: checkout-index failed in $R"; exit 6; }',
    "    g clean -ffdxq || exit 6",
    "    g config --local daex.leanPrimary true",
    "  else",
    '    g reset -q --hard || { say "ABORT: git reset failed in $R"; exit 6; }',
    "    g clean -ffdxq || exit 6",
    '    if g rev-parse --verify --quiet "refs/remotes/origin/$DEF^{commit}" >/dev/null 2>&1; then',
    '      TARGET=$(g rev-parse "refs/remotes/origin/$DEF")',
    '      MISSING=$(g ls-tree -r "$TARGET" | awk \'$2 == "blob" { print $3 }\' | g cat-file --batch-check="%(objectname) %(objecttype)" 2>/dev/null | grep -c " missing$" || true)',
    '      if [ "${MISSING:-0}" -eq 0 ]; then',
    '        g checkout -q -B "$DEF" "$TARGET" || { say "ABORT: git checkout failed in $R"; exit 6; }',
    '        g reset -q --hard "$TARGET" || { say "ABORT: git reset target failed in $R"; exit 6; }',
    "      else",
    '        g checkout -q "$DEF" 2>/dev/null || true',
    "      fi",
    "    else",
    '      g checkout -q "$DEF" 2>/dev/null || true',
    "    fi",
    "    g clean -ffdxq || exit 6",
    "  fi",
    '  for b in $(g for-each-ref --format=\'%(refname:short)\' refs/heads 2>/dev/null || true); do',
    '    [ "$b" = "$DEF" ] || g branch -q -D "$b" 2>/dev/null || true',
    "  done",
    '  for r in $(g remote 2>/dev/null || true); do',
    '    [ "$r" = origin ] || g remote remove "$r" 2>/dev/null || true',
    "  done",
    "  URL=$(g remote get-url origin 2>/dev/null | sed -E 's#^(https?://)[^@/]+@#\\1#')",
    '  [ -n "$URL" ] && g remote set-url origin "$URL" 2>/dev/null || true',
    "  g config --local --unset-all remote.origin.pushurl 2>/dev/null || true",
    "  g config --local --name-only --list 2>/dev/null | grep -Ei '^(credential\\.|http\\..*(extraheader|proxy|cookiefile)|url\\..*insteadof|user\\.|include\\.|includeif\\.|core\\.hookspath|core\\.sshcommand|gpg\\.|commit\\.gpgsign)' | sort -u | while IFS= read -r k; do",
    '    [ -n "$k" ] && g config --local --unset-all "$k" 2>/dev/null || true',
    "  done",
    '  find "$R/.git/hooks" -type f ! -name \'*.sample\' -delete 2>/dev/null || true',
    '  rm -f "$R/.git/FETCH_HEAD" "$R/.git/ORIG_HEAD" "$R/.git/COMMIT_EDITMSG" "$R/.git/gc.log"',
    '  rm -rf "$R/.git/ade" "$R/.git/daex" "$R/.git/logs/refs/stash"',
    "  g stash clear 2>/dev/null || true",
    "  g reflog expire --expire=now --all 2>/dev/null || true",
    "  g gc -q --prune=now 2>/dev/null || true",
    '  CUR_LOCK=$(lockhash "$R")',
    '  if [ -f "$STORE/inventory" ] && [ "$(g rev-parse HEAD)" = "$BASE" ]; then',
    '    CUR_LOCK=$(/usr/bin/python3 -I -c \'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())\' "$STORE/inventory") || exit 6',
    '  else',
    '    rm -rf "$STORE" || exit 6',
    '  fi',
    '  if [ -z "$META_SHA" ]; then',
    '    META_SHA=$(g rev-parse HEAD 2>/dev/null || true)',
    '    META_BRANCH="$DEF"',
    '    META_LEAN=$([ "$LEAN" = "true" ] && echo true || echo false)',
    '    META_LOCK="$CUR_LOCK"',
    "  fi",
    ...(skipSystem ? [] : ['  chown -R node:node "$R" 2>/dev/null || true']),
    '  say "repo $R at $(g rev-parse --short HEAD 2>/dev/null || echo unknown) on $DEF"',
    "done",
    "",
    "# 2. Strict allow-list on $H: keep ONLY scrubbed repos + rebuildable package caches.",
    "# Everything else (~/.ade/* except brain.snapshot-hold, gh/claude/codex/opencode/ssh/gitconfig/npmrc/history) is deleted.",
    'K="$H/.snapkeep.$$"; mkdir -p "$K"',
    'keep() { [ -e "$1" ] || return 0; rel=${1#"$H/"}; mkdir -p "$K/$(dirname "$rel")"; mv "$1" "$K/$rel"; }',
    'for R in "$@"; do keep "$R"; done',
    "for c in .npm/_cacache .cache/node-gyp .cache/ms-playwright .cache/puppeteer .cache/Cypress .cache/pip .cache/yarn .cache/electron \\",
    '         .local/share/pnpm .bun/install/cache .cargo/registry .rustup; do keep "$H/$c"; done',
    "# brain.snapshot-hold NEVER moves: the entrypoint polls it and stays quiet while it exists.",
    'find "$A" -mindepth 1 -maxdepth 1 ! -name "$HOLD" -exec rm -rf {} +',
    'find "$H" -mindepth 1 -maxdepth 1 ! -path "$K" ! -path "$A" -exec rm -rf {} +',
    "# Move kept entries back on the same filesystem in O(1) (no 2x tar copy / ENOSPC risk).",
    'for entry in "$K"/* "$K"/.[!.]* "$K"/..?*; do',
    '  [ -e "$entry" ] || continue',
    '  mv "$entry" "$H/" || { say "ABORT: failed to restore $entry from $K"; exit 7; }',
    "done",
    'rmdir "$K" 2>/dev/null || rm -rf "$K"',
    ...(skipSystem ? [] : ['chown -R node:node "$H" 2>/dev/null || true']),
    "",
    "# 3. System layer scrub.",
    ...(skipSystem
      ? ['say "system layer skipped (test mode)"']
      : [
          "rm -f /etc/machine-id /var/lib/dbus/machine-id 2>/dev/null || true",
          "rm -rf /tmp/* /tmp/.[!.]* /var/tmp/* /var/tmp/.[!.]* /dev/shm/* 2>/dev/null || true",
          "rm -rf /root/* /root/.[!.]* 2>/dev/null || true",
          "find /var/log -type f -exec truncate -s0 {} + 2>/dev/null || true",
          "rm -rf /var/cache/ade/tools/*/.*auth* 2>/dev/null || true",
        ]),
    "sync",
    "",
    "# 4. Mandatory clean-room verification gate: wait past entrypoint poll & brain start, then verify.",
    'sleep "$GATE_WAIT"',
    'left=$(ls -A "$A" 2>/dev/null | tr \'\\n\' \' \' | sed \'s/ *$//\' || true)',
    ...(skipSystem ? ['procs=""'] : ['procs=$(pgrep -fa -- \'[-]-role cto serve\' 2>/dev/null | tr \'\\n\' \' \' | sed \'s/ *$//\' || true)']),
    "leak=''",
    'for f in .gitconfig .git-credentials .npmrc .ssh .config .claude .codex .gemini .opencode .aws .netrc .env; do',
    '  [ -e "$H/$f" ] && leak="${leak}home/$f "',
    "done",
    ...(skipSystem
      ? []
      : [
          '[ -e /etc/machine-id ] && leak="${leak}etc/machine-id "',
          '[ -e /var/lib/dbus/machine-id ] && leak="${leak}dbus/machine-id "',
        ]),
    'for R in "$@"; do',
    '  [ -d "$R/.git" ] || continue',
    `  STORE="$R/.git/${SNAPSHOT_DEPS}"`,
    '  if [ -e "$STORE" ] || [ -L "$STORE" ]; then',
    '    /usr/bin/python3 -I - "$STORE" "$META_LOCK" 2>/dev/null <<\'DAEX_VERIFY\' || leak="${leak}repo/node_modules/.env "',
    verifySnapshotStore,
    "DAEX_VERIFY",
    "  fi",
    '  # Allow git-tracked repo files under .ade/.daex (e.g. shared templates/skills), but reject any untracked/gitignored runtime state.',
    '  if [ -e "$R/.ade" ] && [ -z "$(GIT_NO_LAZY_FETCH=1 git -C "$R" -c safe.directory=\'*\' ls-files -- .ade 2>/dev/null | head -n 1 || true)" ]; then',
    '    leak="${leak}repo/.ade "',
    '  fi',
    // A populated submodule can hide state from the parent git clean.
    '  submodules=$(cd "$R" && find . -name .git -prune ! -path ./.git -print) || exit 6',
    '  [ -n "$submodules" ] && leak="${leak}repo/.git "',
    '  ade_leaks=$(GIT_NO_LAZY_FETCH=1 git -C "$R" -c safe.directory=\'*\' ls-files --others -- .ade .daex 2>/dev/null | head -n 1 || true)',
    '  [ -n "$ade_leaks" ] && leak="${leak}repo/$ade_leaks "',
    '  for rt in .ade/worktrees .ade/attachments .daex/worktrees .daex/attachments; do',
    '    [ -e "$R/$rt" ] && leak="${leak}repo/$rt "',
    '  done',
    '  envleaks=$(GIT_NO_LAZY_FETCH=1 git -C "$R" -c safe.directory=\'*\' ls-files --others -- \':!node_modules\' \':!*/node_modules\' 2>/dev/null | grep -E \'(^|/)\\.env($|\\.)\' | head -n 1 || true)',
    '  [ -n "$envleaks" ] && leak="${leak}repo/$envleaks "',
    // git clean left no installation in the checkout. Fail on any
    // reappearing dependency root (even a dangling link) outside the store.
    `  unexpected=$(cd "$R" && find . -path "./.git/${SNAPSHOT_DEPS}" -prune -o -name node_modules -print -prune) || exit 6`,
    '  [ -n "$unexpected" ] && leak="${leak}repo/node_modules/.env "',
    "done",
    'if [ "$left" != "$HOLD" ] || [ -n "$procs" ] || [ -n "$leak" ]; then',
    '  say "GATE FAILED: ade=[$left] brain=[$procs] leak=[$leak]"',
    "  exit 3",
    "fi",
    // Only mint provenance after every leak check. Never follow a checkout's
    // symlink or overwrite tracked content, even on a disposable fork.
    `EXPECTED=${shellQuote(options.expectedOrigin ?? "")}`,
    'for R in "$@"; do',
    '  [ ! -L "$R" ] && [ ! -L "$R/.git" ] && [ ! -L "$R/.git/config" ] && [ ! -L "$R/.git/info" ] && [ ! -L "$R/.git/info/exclude" ] && [ ! -L "$R/.daex" ] || exit 6',
    '  SHA=$(g rev-parse --verify HEAD) || exit 6',
    '  printf "%s" "$SHA" | grep -Eq "^[0-9a-f]{40}$" || exit 6',
    "  ORIGIN=$(g remote get-url origin | tr '[:upper:]' '[:lower:]' | sed -E 's#/$##;s#[.]git$##')",
    '  ORIGIN="$ORIGIN.git"',
    '  printf "%s" "$ORIGIN" | grep -Eq "^https://(github[.]com|git(-dev)?[.]ade-app[.]dev)/[a-z0-9_.-]+/[a-z0-9_.-]+[.]git$" || exit 6',
    '  [ -z "$EXPECTED" ] || [ "$ORIGIN" = "$EXPECTED" ] || exit 6',
    '  g config --local --replace-all remote.origin.url "$ORIGIN" || exit 6',
    '  MARKER=.daex/snapshot-provenance.json',
    '  [ ! -L "$R/$MARKER" ] && [ ! -e "$R/$MARKER" ] && [ -z "$(g ls-files -- "$MARKER")" ] || exit 6',
    '  mkdir -p "$R/.daex" "$R/.git/info" || exit 6',
    '  printf "\\n/%s\\n" "$MARKER" >> "$R/.git/info/exclude" || exit 6',
    '  (set -C; printf \'{"commitSha":"%s","originUrl":"%s"}\\n\' "$SHA" "$ORIGIN" > "$R/$MARKER") || exit 6',
    '  g check-ignore -q -- "$MARKER" || exit 6',
    ...(skipSystem ? [] : ['  chown node:node "$R/.daex" "$R/$MARKER" "$R/.git/config" "$R/.git/info" "$R/.git/info/exclude" || exit 6']),
    "done",
    'say "meta sha=$META_SHA lockfile=$META_LOCK branch=$META_BRANCH lean=$META_LEAN"',
    `say "gate ok: ~/.ade holds only ${SNAPSHOT_HOLD_MARKER}, no brain running"`,
    'say "done"',
  );

  return lines.join("\n");
}

const SCRUB_EXIT_FAILURES: Readonly<Record<number, { code: SnapshotScrubFailureCode; reason: string }>> = {
  4: { code: "missing_snapshot_hold", reason: "Image entrypoint lacks brain.snapshot-hold support." },
  5: { code: "no_repo_found", reason: "No git repository found under home Projects directory." },
  6: { code: "git_scrub_failed", reason: "Git repository scrub failed." },
  7: { code: "restore_failed", reason: "Failed to restore scrubbed entries during snapshot cleanup." },
};

/** Maps raw gate stdout into a closed set of leak categories, never returning raw paths, repo names, cmdlines, or secrets. */
function classifySnapshotGateCategories(stdout: string): [SnapshotScrubGateCategory, ...SnapshotScrubGateCategory[]] {
  const match = /^scrub: GATE FAILED: ade=\[([^\r\n]*?)\] brain=\[([^\r\n]*?)\] leak=\[([^\r\n]*)\]\r?$/m.exec(stdout);
  if (!match) return ["unknown_leak"];
  const categories = new Set<SnapshotScrubGateCategory>();
  const ade = (match[1] ?? "").trim();
  const brain = (match[2] ?? "").trim();
  const leak = (match[3] ?? "").trim();
  if (ade !== SNAPSHOT_HOLD_MARKER) categories.add("ade_dir");
  if (brain.length > 0) categories.add("brain_running");
  if (leak.length > 0) {
    for (const token of leak.split(/\s+(?=(?:home|etc|dbus|repo)\/)/)) {
      if (!token) continue;
      if (/^home\/\./.test(token)) {
        categories.add("home_secret");
      } else if (token === "etc/machine-id" || token === "dbus/machine-id") {
        categories.add("machine_id");
      } else if (token === "repo/node_modules/.env") {
        categories.add("repo_node_modules_env");
      } else if (
        token === "repo/.ade"
        || token === "repo/.daex"
        || token.startsWith("repo/.ade/")
        || token.startsWith("repo/.daex/")
      ) {
        categories.add("repo_ade_state");
      } else if (token.startsWith("repo/")) {
        categories.add("repo_env");
      } else {
        categories.add("unknown_leak");
      }
    }
  }
  const list = [...categories];
  return list.length > 0 ? [list[0]!, ...list.slice(1)] : ["unknown_leak"];
}

/** Parses stdout/exitCode from a scrub exec run and verifies the clean-room gate passed. */
export function parseSnapshotScrubResult(result: { exitCode: number; stdout: string; stderr: string }): ParsedScrubOutput {
  const stdout = result.stdout ?? "";
  const gateOk = result.exitCode === 0 && stdout.includes(SNAPSHOT_GATE_OK_MARKER);
  const metaMatch = /^scrub: meta sha=([^\s]*) lockfile=([^\s]*) branch=([^\s]*) lean=(true|false)/m.exec(stdout);
  const sha = metaMatch?.[1] && /^[0-9a-f]{7,64}$/i.test(metaMatch[1]) ? metaMatch[1].toLowerCase() : null;
  const lockfile = metaMatch?.[2] && /^[0-9a-f]{64}$/i.test(metaMatch[2]) ? metaMatch[2].toLowerCase() : null;
  const branch = metaMatch?.[3]?.trim() || null;
  const leanPrimary = metaMatch?.[4] === "true";

  if (gateOk) {
    return {
      gateOk: true,
      commitSha: sha,
      lockfileFingerprint: lockfile,
      branch,
      leanPrimary,
      failureCode: null,
      reason: null,
      gateReason: null,
      gateCategories: [],
    };
  }

  if (result.exitCode === 3 || /^scrub: GATE FAILED:/m.test(stdout)) {
    const gateCategories = classifySnapshotGateCategories(stdout);
    const gateReason: SnapshotScrubGateReason = gateCategories.length === 1 ? gateCategories[0] : "multiple";
    return {
      gateOk: false,
      commitSha: sha,
      lockfileFingerprint: lockfile,
      branch,
      leanPrimary,
      failureCode: "gate_failed",
      reason: `Clean-room verification gate failed (${gateCategories.join(", ")}).`,
      gateReason,
      gateCategories,
    };
  }

  const mapped = SCRUB_EXIT_FAILURES[result.exitCode];
  const failureCode: SnapshotScrubFailureCode = mapped?.code ?? "scrub_error";
  const reason = mapped?.reason
    ?? (result.exitCode === 0
      ? "Clean-room verification gate marker missing."
      : `Scrub exited with code ${result.exitCode}.`);
  return {
    gateOk: false,
    commitSha: sha,
    lockfileFingerprint: lockfile,
    branch,
    leanPrimary,
    failureCode,
    reason,
    gateReason: null,
    gateCategories: [],
  };
}
