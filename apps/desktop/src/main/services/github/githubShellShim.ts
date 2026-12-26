import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { GIT_TOKEN_DISCOVERY_FILE, type GitTokenDiscovery } from "../git/gitTokenDiscovery";
import { localIpcListenOptions } from "../../../../../ade-cli/src/services/runtime/localIpcListenOptions";
import { resolveMachineAdeLayout } from "../../../../../ade-cli/src/services/projects/machineLayout";
import { getPathEnvKey } from "../ai/cliExecutableResolver";
import { installWindowsCliLauncher, resolveWindowsCliLauncherSource } from "../cli/windowsCliLauncher";
import { defaultCliShimsRoot } from "../shared/cliShimsRoot";
import { isEmbeddedAdeRuntime } from "../shared/processExecution";
import { pathKey } from "../shared/pathCompare";
import { isPersonAuthoredUserMessage } from "../chat/crossMachineHandoffSource";
import { runGit } from "../git/git";
import { readGitOriginUrlWithoutGit } from "../projects/recentProjectSummary";
import { GIT_ORIGIN_READ_ENV } from "./gitConfigOrigin";
import { DAEX_GIT_HOSTS, DAEX_SLUG_PATTERN, parseCodeHostRemote, type CodeHostKind } from "../../../shared/codeHost";
import { isLaneShareGuestSend } from "../../../shared/messageAuthor";
import type { AgentChatEvent } from "../../../shared/types/chat";
import { getDefaultDaexGitTokenClient } from "../codeHosts/daexGitTokenClient";

/**
 * `gh` and `git` in agent shells, chats and CLI sessions with the ADE
 * account's CURRENT GitHub App token, asked for on every call.
 *
 * A token frozen into `GH_TOKEN` when a shell starts dies at the server's
 * renewal (8 hours at most), and an agent that runs for days then gets "Bad
 * credentials" in the middle of a task. So when ADE supplies the token
 * (githubSessionEnv.ts decides when), it puts a small `gh` first on the
 * session's PATH and a git credential helper in the session's git config
 * environment. Each run asks this process for the token over a private local
 * endpoint, then runs the real `gh` with `GH_TOKEN` in the child's
 * environment only (never in arguments, history or logs).
 *
 * - The endpoint: a Unix socket in `<ADE home>/sock` (a 0700 folder) on
 *   macOS and Linux; a named pipe scoped by ADE home and Windows user (quirk
 *   5) on Windows. One per process that starts shells (the brain; desktop
 *   main only with an in-process project runtime), named by its pid. Desktop
 *   main keeps none otherwise, so macOS App Nap on the app never holds a
 *   `gh` waiting.
 *   `GET /v1/token?owner=<owner>` answers 200 with the token, or 204 when
 *   ADE has none for that owner (the shim then steps aside).
 *   `GET /v1/token?use=upload` asks for a token that can upload files (`gh
 *   --attach`): only the account's copy of a `gh` login, never the App token
 *   (see {@link GH_TOKEN_USE_UPLOAD}). `ade proof publish` asks it directly.
 *   `GET /v1/daex-git-token?slug=<slug>&scope=<read|write>` answers a DAEX
 *   project's Git token; this process decides who may have it
 *   ({@link authorizeDaexGitRequest}). `POST` on the same path with a token
 *   Git refused as the body forgets that token.
 * - The shims, written to `<tmp>/ade-cli-shims[-<uid>]/github-<hash>` (beside the
 *   `ade` shims), refusing a folder another user owns or can write:
 *   - macOS/Linux: `gh` is a `#!/bin/sh` script. It asks with `curl`
 *     (about 10 ms) and `exec`s the real `gh`, so stdin, stdout, stderr,
 *     signals and the exit code are the real `gh`'s. Without `curl` it runs
 *     the Node form below.
 *   - Windows: `gh.exe` is ADE's native launcher (the one `ade.exe` uses),
 *     which passes its command line on verbatim to `gh-shim.cjs` under the
 *     app's Node; that runs the real `gh.exe` with the arguments as an array.
 *     No batch file, so cmd.exe never re-parses an argument; PowerShell,
 *     cmd.exe and Git Bash all find `gh.exe` through PATH and PATHEXT.
 *   - `git-credential-ade-github` (sh) or `git-credential-ade-github.exe`
 *     (launcher) answers git's `get` for https://github.com with the same
 *     token, so a `git push` typed in the shell works after a renewal. The
 *     session also gets `credential.https://github.com.interactive=false`,
 *     so a Git Credential Manager configured before it declines for
 *     github.com instead of opening a sign-in window (other hosts keep theirs).
 * - The shim steps aside (runs the real `gh` with the environment as it is)
 *   when the shell has its own GitHub token, `gh` has its own login, the
 *   endpoint is gone, ADE has no token for the owner, or the command is `gh
 *   auth login`, `logout`, `refresh` or `switch` ({@link GH_LOGIN_COMMANDS}). With no real `gh`
 *   installed it prints the shell's usual "not found" and exits 127 (on
 *   Windows: 9009 as cmd.exe does, 127 under Git Bash). PowerShell's own
 *   not-found error cannot be copied; it gets cmd.exe's text.
 *
 * Off by default: a process turns it on with `configureGithubShellShim`
 * (the brain at start; desktop main when an in-process project runtime opens). Until then, and wherever the shim
 * cannot be written, githubSessionEnv.ts falls back to the frozen `GH_TOKEN`.
 */

export const GITHUB_SHIM_MARKER_FILE = ".ade-github-shim";
export const GH_TOKEN_ENDPOINT_ENV = "ADE_GH_TOKEN_ENDPOINT";
export const GH_SHIM_OWNER_ENV = "ADE_GH_SHIM_OWNER";
export const GH_SHIM_CODE_HOST_ENV = "ADE_GH_SHIM_CODE_HOST";
export const GH_SHIM_PROJECT_ENV = "ADE_GH_SHIM_PROJECT";
const DAEX_GIT_TOKEN_PATTERN = /^daex_git_v\d+_[A-Za-z0-9_-]{24,}$/;
const NON_GITHUB_GH_REFUSAL = "gh: this project has no pull requests or GitHub repository. Stop here, run `daex lanes finish <lane>` if asked to merge, or run `daex projects publish-github --reason \"...\"` to move to GitHub (or pass --repo owner/name to target another GitHub repo).";
/**
 * The endpoint's `use` for a file upload. GitHub's upload endpoint
 * (`uploads.github.com/user-attachments/assets`, behind `gh --attach`)
 * refuses most GitHub App tokens, whatever the App's permissions: it answers
 * 404, which gh words as "attaching files requires write access to the
 * repository" (cli/cli#14309, #14495). So an upload gets only the account's
 * copy of a `gh` login.
 */
export const GH_TOKEN_USE_UPLOAD = "upload";
/**
 * The endpoint's `use` for git HTTPS credentials (`git-credential-ade-github`).
 * Unlike `gh` (where read rights are enough for read commands), git pushes need
 * `contents: write` on the owner's App installation, else the account's `gh`
 * login copy or saved PAT.
 */
export const GH_TOKEN_USE_GIT = "git";
export type GithubShellTokenUse = typeof GH_TOKEN_USE_UPLOAD | typeof GH_TOKEN_USE_GIT;
/**
 * `gh auth` commands the shims run without ADE's token:
 * gh refuses to save, switch or remove a login while `GH_TOKEN` is set, and
 * `gh auth login` is what ADE tells a person to run when the App token
 * cannot do the job (a file upload).
 */
const GH_LOGIN_COMMANDS = ["login", "logout", "refresh", "switch"] as const;
const GIT_CREDENTIAL_HELPER_NAME = "git-credential-ade-github";
const GIT_HELPER_CONFIG_KEY = "credential.https://github.com.helper";
/** Git Credential Manager's switch for its sign-in prompts, for github.com only. */
const GIT_INTERACTIVE_CONFIG_KEY = "credential.https://github.com.interactive";
const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/**
 * How long the endpoint waits for a token. Normally a cache hit
 * (milliseconds). At a renewal the token client may wait up to 45 s (the
 * server's closing wait plus the renewal at GitHub, `REQUEST_TIMEOUT_MS` in
 * accountAppTokenClient.ts), so this is longer: a `gh` that lands in that
 * window waits instead of running without a token.
 */
const ANSWER_TIMEOUT_MS = 48_000;
/** The shims' own limit (curl, Node): longer than the endpoint's, so its answer always arrives. */
const SHIM_CLIENT_TIMEOUT_SEC = 52;

// ---------------------------------------------------------------------------
// Shim bodies
// ---------------------------------------------------------------------------

/** A value one single-quoted sh word can carry. */
function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The POSIX `gh`. Every name it sets is `ade_`-prefixed and not exported, so
 * the real `gh` sees the caller's environment unchanged unless ADE adds the
 * token. `-q` comes first so a `~/.curlrc` cannot change curl's output.
 */
export function renderGhShimSh(args: { nodeExecPath: string | null }): string {
  return `#!/bin/sh
# ADE: runs the real gh with the ADE account's current GitHub token.
# Written by ADE (githubShellShim.ts); rewritten on the next session start.
ade_self=$0
case $ade_self in */*) ade_dir=\${ade_self%/*} ;; *) ade_dir=. ;; esac
ade_real=
ade_ifs=$IFS
set -f
IFS=:
for ade_d in $PATH; do
  [ -n "$ade_d" ] || ade_d=.
  [ "$ade_d" -ef "$ade_dir" ] && continue
  [ -f "$ade_d/${GITHUB_SHIM_MARKER_FILE}" ] && continue
  if [ -f "$ade_d/gh" ] && [ -x "$ade_d/gh" ]; then
    ade_real=$ade_d/gh
    break
  fi
done
IFS=$ade_ifs
set +f
ade_step_aside() {
  if [ -z "$ade_real" ]; then
    printf '%s\\n' "gh: command not found" >&2
    exit 127
  fi
  exec "$ade_real" "$@"
}
# Intercept repo-scoped gh commands on non-GitHub projects unless -R/--repo is passed.
case "\${${GH_SHIM_CODE_HOST_ENV}:-}" in
  daex|local)
    ade_repo_scoped=
    case "\${1:-}" in
      pr|issue|run|workflow|release) ade_repo_scoped=1 ;;
      repo) [ "\${2:-}" = view ] && ade_repo_scoped=1 ;;
    esac
    if [ -n "$ade_repo_scoped" ]; then
      ade_has_repo_flag=
      for ade_arg in "$@"; do
        case "$ade_arg" in -R|--repo|--repo=*) ade_has_repo_flag=1; break ;; esac
      done
      if [ -z "$ade_has_repo_flag" ]; then
        printf '%s\\n' ${shSingleQuote(NON_GITHUB_GH_REFUSAL)} >&2
        exit 1
      fi
    fi
    ;;
esac
# gh will not save, switch or remove a login while GH_TOKEN is set, so these
# run without ADE's token (GH_LOGIN_COMMANDS in githubShellShim.ts).
case \${1:-} in auth) case \${2:-} in login|logout|refresh|switch) ade_step_aside "$@" ;; esac ;; esac
if [ "\${ADE_GH_TOKEN_SOURCE:-}" = account_app ]; then
  [ -n "\${GITHUB_TOKEN:-}\${GH_ENTERPRISE_TOKEN:-}\${GITHUB_ENTERPRISE_TOKEN:-}" ] && ade_step_aside "$@"
else
  [ -n "\${GH_TOKEN:-}\${GITHUB_TOKEN:-}\${GH_ENTERPRISE_TOKEN:-}\${GITHUB_ENTERPRISE_TOKEN:-}" ] && ade_step_aside "$@"
fi
if [ -n "\${GH_CONFIG_DIR:-}" ]; then ade_cfg=$GH_CONFIG_DIR
elif [ -n "\${XDG_CONFIG_HOME:-}" ]; then ade_cfg=$XDG_CONFIG_HOME/gh
else ade_cfg=\${HOME:-}/.config/gh
fi
if [ -f "$ade_cfg/hosts.yml" ]; then
  while IFS= read -r ade_line || [ -n "$ade_line" ]; do
    case $ade_line in
      github.com:*|github.com\\ *:*|'"github.com":'*|"'github.com':"*) ade_step_aside "$@" ;;
    esac
  done < "$ade_cfg/hosts.yml"
fi
[ -n "\${${GH_TOKEN_ENDPOINT_ENV}:-}" ] || ade_step_aside "$@"
[ -n "$ade_real" ] || ade_step_aside "$@"
if ! command -v curl >/dev/null 2>&1; then
  ${args.nodeExecPath ? `ELECTRON_RUN_AS_NODE=1 exec ${shSingleQuote(args.nodeExecPath)} "$ade_dir/gh-shim.cjs" gh "$@"` : `ade_step_aside "$@"`}
fi
ade_project=\${${GH_SHIM_PROJECT_ENV}:-}
case $ade_project in *[!a-f0-9-]*) ade_project= ;; esac
ade_owner=\${${GH_SHIM_OWNER_ENV}:-}
case $ade_owner in *[!A-Za-z0-9-]*) ade_owner= ;; esac
ade_use=
for ade_arg in "$@"; do
  case $ade_arg in --attach|--attach=*) ade_use="&use=${GH_TOKEN_USE_UPLOAD}"; break ;; esac
done
ade_unreached=
ade_tok=$(curl -q -sf --noproxy '*' --max-time ${SHIM_CLIENT_TIMEOUT_SEC} --unix-socket "$${GH_TOKEN_ENDPOINT_ENV}" "http://localhost/v1/token?project=$ade_project&owner=$ade_owner$ade_use" </dev/null 2>/dev/null) || { ade_tok=; ade_unreached=1; }
# A sandbox that blocks the endpoint (Codex plan mode, for one) would leave
# only gh's own "run gh auth login" message, which is the wrong fix.
[ -n "$ade_unreached" ] && printf '%s\\n' "gh: DAEX could not reach its GitHub token from here (this command's sandbox may block it); running gh without it. Do not run gh auth login." >&2
[ -z "$ade_unreached" ] && [ -n "$ade_use" ] && [ -z "$ade_tok" ] && printf '%s\\n' "gh: DAEX has no GitHub CLI or token sign-in for --attach uploads (GitHub refuses --attach with DAEX's GitHub App). Use \`daex proof publish\`, \`daex prs create\`, or \`daex prs body\` instead, or connect GitHub CLI / a token in Settings › Integrations › GitHub (ade://settings/integrations.github)." >&2
case $ade_tok in ''|*[!A-Za-z0-9_.-]*) ade_step_aside "$@" ;; esac
GH_TOKEN=$ade_tok
ADE_GH_TOKEN_SOURCE=account_app
export GH_TOKEN ADE_GH_TOKEN_SOURCE
ade_tok=
exec "$ade_real" "$@"
`;
}

/**
 * The POSIX git credential helper. Git runs it as `<path> get|store|erase`
 * with the request on stdin; it answers `get` for https://github.com only and
 * prints nothing otherwise, so git goes on to its other helpers or prompt.
 */
export function renderGitCredentialShimSh(args: { nodeExecPath: string | null }): string {
  return `#!/bin/sh
# ADE: git credential helper with the ADE account's current GitHub token.
# Written by ADE (githubShellShim.ts); rewritten on the next session start.
case $0 in */*) ade_dir=\${0%/*} ;; *) ade_dir=. ;; esac
ade_protocol=
ade_host=
ade_path=
ade_password=
while IFS= read -r ade_line; do
  [ -n "$ade_line" ] || break
  case $ade_line in
    protocol=*) ade_protocol=\${ade_line#protocol=} ;;
    host=*) ade_host=\${ade_line#host=} ;;
    path=*) ade_path=\${ade_line#path=} ;;
    password=*) ade_password=\${ade_line#password=} ;;
  esac
done
case \${1:-} in get|erase) ;; *) exit 0 ;; esac
if [ "$ade_protocol" = https ] && { [ "$ade_host" = git.ade-app.dev ] || [ "$ade_host" = git-dev.ade-app.dev ]; }; then
  [ -n "\${${GH_TOKEN_ENDPOINT_ENV}:-}" ] || exit 0
  ade_p=\${ade_path#/}
  ade_slug=
  case "$ade_p" in
    p/*)
      ade_rest=\${ade_p#p/}
      ade_rest=\${ade_rest%%/*}
      ade_slug=\${ade_rest%.git}
      ;;
  esac
  case "$ade_slug" in ''|*[!a-z0-9]*) exit 0 ;; esac
  ade_project=\${${GH_SHIM_PROJECT_ENV}:-}
  case $ade_project in *[!a-f0-9-]*) ade_project= ;; esac
  ade_chat=\${ADE_CHAT_SESSION_ID:-}
  case $ade_chat in *[!A-Za-z0-9_.:-]*) ade_chat= ;; esac
  ade_url="http://localhost/v1/daex-git-token?slug=$ade_slug&project=$ade_project&chat=$ade_chat"
  if [ "$1" = erase ]; then
    # The token goes through stdin: an argument shows in the process list.
    case $ade_password in ''|*[!A-Za-z0-9_-]*) exit 0 ;; esac
    if command -v curl >/dev/null 2>&1; then
      printf '%s' "$ade_password" | curl -q -sf --noproxy '*' --max-time ${SHIM_CLIENT_TIMEOUT_SEC} --unix-socket "$${GH_TOKEN_ENDPOINT_ENV}" --data-binary @- "$ade_url" >/dev/null 2>&1
    ${args.nodeExecPath ? `else
      printf '%s' "$ade_password" | ELECTRON_RUN_AS_NODE=1 ${shSingleQuote(args.nodeExecPath)} "$ade_dir/gh-shim.cjs" daex-git-credential-erase "$ade_slug"
    ` : ""}fi
    exit 0
  fi
  if ! command -v curl >/dev/null 2>&1; then
    ${args.nodeExecPath ? `ELECTRON_RUN_AS_NODE=1 exec ${shSingleQuote(args.nodeExecPath)} "$ade_dir/gh-shim.cjs" daex-git-credential-answer "$ade_slug"` : "exit 0"}
  fi
  # Git asks before it says push or fetch. With no write token (writes are
  # frozen while a project moves to GitHub), a read token still fetches.
  for ade_scope in write read; do
    ade_tok=$(curl -q -sf --noproxy '*' --max-time ${SHIM_CLIENT_TIMEOUT_SEC} --unix-socket "$${GH_TOKEN_ENDPOINT_ENV}" "$ade_url&scope=$ade_scope" </dev/null 2>/dev/null) || exit 0
    [ -n "$ade_tok" ] && break
  done
  case $ade_tok in ''|*[!A-Za-z0-9_-]*) exit 0 ;; esac
  printf 'username=x\\npassword=%s\\n' "$ade_tok"
  exit 0
fi
[ "$1" = get ] || exit 0
[ "$ade_protocol" = https ] && [ "$ade_host" = github.com ] || exit 0
if [ "\${ADE_GH_TOKEN_SOURCE:-}" = account_app ]; then
  [ -n "\${GITHUB_TOKEN:-}" ] && exit 0
else
  [ -n "\${GH_TOKEN:-}\${GITHUB_TOKEN:-}" ] && exit 0
fi
if [ -n "\${GH_CONFIG_DIR:-}" ]; then ade_cfg=$GH_CONFIG_DIR
elif [ -n "\${XDG_CONFIG_HOME:-}" ]; then ade_cfg=$XDG_CONFIG_HOME/gh
else ade_cfg=\${HOME:-}/.config/gh
fi
if [ -f "$ade_cfg/hosts.yml" ]; then
  while IFS= read -r ade_line || [ -n "$ade_line" ]; do
    case $ade_line in
      github.com:*|github.com\\ *:*|'"github.com":'*|"'github.com':"*) exit 0 ;;
    esac
  done < "$ade_cfg/hosts.yml"
fi
[ -n "\${${GH_TOKEN_ENDPOINT_ENV}:-}" ] || exit 0
ade_project=\${${GH_SHIM_PROJECT_ENV}:-}
case $ade_project in *[!a-f0-9-]*) ade_project= ;; esac
ade_owner=\${${GH_SHIM_OWNER_ENV}:-}
if [ -z "$ade_owner" ] && [ -n "$ade_path" ]; then
  ade_p=\${ade_path#/}
  ade_owner=\${ade_p%%/*}
fi
case $ade_owner in *[!A-Za-z0-9-]*) ade_owner= ;; esac
if ! command -v curl >/dev/null 2>&1; then
  ${args.nodeExecPath ? `ELECTRON_RUN_AS_NODE=1 exec ${shSingleQuote(args.nodeExecPath)} "$ade_dir/gh-shim.cjs" git-credential-answer "$ade_owner"` : "exit 0"}
fi
ade_tok=$(curl -q -sf --noproxy '*' --max-time ${SHIM_CLIENT_TIMEOUT_SEC} --unix-socket "$${GH_TOKEN_ENDPOINT_ENV}" "http://localhost/v1/token?project=$ade_project&owner=$ade_owner&use=${GH_TOKEN_USE_GIT}" </dev/null 2>/dev/null) || exit 0
case $ade_tok in ''|*[!A-Za-z0-9_.-]*) exit 0 ;; esac
printf 'username=x-access-token\\npassword=%s\\n' "$ade_tok"
`;
}

/**
 * The Node form: the Windows shim (behind the launcher) and the POSIX
 * fallback without curl. Modes:
 * - `gh <args...>`: run the real gh.
 * - `git-credential <get|store|erase>`: git's helper protocol on stdin.
 * - `git-credential-answer`: the POSIX helper already read stdin and checked
 *   the request; just print the answer.
 */
export function renderGhShimNode(): string {
  return `"use strict";
// ADE: runs the real gh (or answers git) with the ADE account's current GitHub
// token. Written by ADE (githubShellShim.ts); rewritten on the next session start.
const fs = require("fs");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const isWin = process.platform === "win32";
const MARKER = ${JSON.stringify(GITHUB_SHIM_MARKER_FILE)};
const ENDPOINT_ENV = ${JSON.stringify(GH_TOKEN_ENDPOINT_ENV)};
const OWNER_ENV = ${JSON.stringify(GH_SHIM_OWNER_ENV)};
const CODE_HOST_ENV = ${JSON.stringify(GH_SHIM_CODE_HOST_ENV)};
const NON_GITHUB_REFUSAL = ${JSON.stringify(NON_GITHUB_GH_REFUSAL)};
const DAEX_HOSTS = new Set(${JSON.stringify([...DAEX_GIT_HOSTS])});
const DAEX_SLUG = /^[a-z0-9]{24}$/;
const DAEX_TOKEN = /^daex_git_v\\d+_[A-Za-z0-9_-]{24,}$/;
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const TOKEN = /^[A-Za-z0-9_.-]+$/;
const env = process.env;

function envValue(name) {
  if (!isWin) return env[name];
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

function realDir(dir) {
  try {
    const real = fs.realpathSync.native(path.resolve(dir));
    return isWin ? real.toLowerCase() : real;
  } catch {
    return null;
  }
}

// PATH entries as cmd.exe, Git Bash and gh's own Go runtime read them: on
// Windows an entry may be quoted ("C:\\some dir"), and ";" inside quotes does
// not split.
function pathEntries(value) {
  if (!isWin) return value.split(path.delimiter);
  const entries = [];
  let current = "";
  let quoted = false;
  for (const ch of value) {
    if (ch === '"') quoted = !quoted;
    else if (ch === ";" && !quoted) {
      entries.push(current);
      current = "";
    } else current += ch;
  }
  entries.push(current);
  return entries;
}

function findRealGh() {
  const entries = pathEntries(envValue("PATH") || "");
  const names = isWin
    ? (envValue("PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").map((ext) => ext.trim().toLowerCase())
      .filter((ext) => ext === ".exe" || ext === ".com").map((ext) => "gh" + ext)
    : ["gh"];
  const self = realDir(__dirname);
  for (const raw of entries) {
    // An empty entry is the current folder, which can have a \`gh.exe\` of the project.
    if (isWin && !raw) continue;
    const dir = raw || ".";
    if (realDir(dir) === self) continue;
    if (fs.existsSync(path.join(dir, MARKER))) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        if (!isWin) fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Not here.
      }
    }
  }
  return null;
}

function hasOwnToken() {
  const own = (name) => Boolean((envValue(name) || "").trim());
  const others = own("GITHUB_TOKEN") || own("GH_ENTERPRISE_TOKEN") || own("GITHUB_ENTERPRISE_TOKEN");
  return envValue("ADE_GH_TOKEN_SOURCE") === "account_app" ? others : others || own("GH_TOKEN");
}

function ghConfigDir() {
  const configured = (envValue("GH_CONFIG_DIR") || "").trim();
  if (configured) return configured;
  const xdg = (envValue("XDG_CONFIG_HOME") || "").trim();
  if (xdg) return path.join(xdg, "gh");
  const appData = (envValue("APPDATA") || "").trim();
  if (isWin && appData) return path.join(appData, "GitHub CLI");
  return path.join(require("os").homedir(), ".config", "gh");
}

function hasOwnGhLogin() {
  try {
    const raw = fs.readFileSync(path.join(ghConfigDir(), "hosts.yml"), "utf8");
    return raw.split(/\\r?\\n/).some((line) => /^["']?github\\.com["']?\\s*:/.test(line));
  } catch {
    return false;
  }
}

const UNREACHED = { unreached: true };

function askToken(use, ownerOverride) {
  const endpoint = (envValue(ENDPOINT_ENV) || "").trim();
  if (!endpoint) return Promise.resolve(null);
  const ownerValue = (envValue(OWNER_ENV) || ownerOverride || "").trim();
  const owner = OWNER.test(ownerValue) ? ownerValue : "";
  const project = envValue(${JSON.stringify(GH_SHIM_PROJECT_ENV)}) || "";
  const query = "/v1/token?project=" + encodeURIComponent(project) + "&owner=" + owner + (use ? "&use=" + use : "");
  return new Promise((resolve) => {
    const request = http.request({ socketPath: endpoint, path: query, method: "GET", agent: false, timeout: ${SHIM_CLIENT_TIMEOUT_SEC * 1000} }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { if (body.length < 4096) body += chunk; });
      response.on("end", () => resolve(response.statusCode === 200 && TOKEN.test(body) ? body : null));
      response.on("error", () => resolve(null));
    });
    request.on("timeout", () => request.destroy());
    // Unreached, not "no token": a sandbox may block the endpoint.
    request.on("error", () => resolve(UNREACHED));
    request.end();
  });
}

/** One request about a DAEX project's token. Null when the endpoint does not answer. */
function daexGitRequest(method, slug, extra, body) {
  const endpoint = (envValue(ENDPOINT_ENV) || "").trim();
  if (!endpoint || !DAEX_SLUG.test(slug)) return Promise.resolve(null);
  const query = "/v1/daex-git-token?slug=" + slug
    + "&project=" + encodeURIComponent(envValue(${JSON.stringify(GH_SHIM_PROJECT_ENV)}) || "")
    + "&chat=" + encodeURIComponent(envValue("ADE_CHAT_SESSION_ID") || "") + extra;
  return new Promise((resolve) => {
    const request = http.request({ socketPath: endpoint, path: query, method, agent: false, timeout: ${SHIM_CLIENT_TIMEOUT_SEC * 1000} }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { if (text.length < 4096) text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, text }));
      response.on("error", () => resolve(null));
    });
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve(null));
    request.end(body);
  });
}

async function askDaexGitToken(slug) {
  // Git asks before it says push or fetch. With no write token (writes are
  // frozen while a project moves to GitHub), a read token still fetches.
  for (const scope of ["write", "read"]) {
    const answer = await daexGitRequest("GET", slug, "&scope=" + scope);
    if (!answer || (answer.status !== 200 && answer.status !== 204)) return null;
    if (answer.status === 200 && DAEX_TOKEN.test(answer.text)) return answer.text;
  }
  return null;
}

function isRepoScopedGhCommand(args) {
  const cmd = args[0] || "";
  if (cmd === "pr" || cmd === "issue" || cmd === "run" || cmd === "workflow" || cmd === "release") return true;
  if (cmd === "repo" && args[1] === "view") return true;
  return false;
}

function hasExplicitRepoFlag(args) {
  return args.some((arg) => arg === "-R" || arg === "--repo" || arg.startsWith("--repo="));
}

function notFound() {
  // Git Bash / MSYS2 (MSYSTEM set) reports a missing command as bash does.
  if (isWin && !envValue("MSYSTEM")) {
    process.stderr.write("'gh' is not recognized as an internal or external command,\\r\\noperable program or batch file.\\r\\n");
    process.exit(9009);
  }
  process.stderr.write("gh: command not found\\n");
  process.exit(127);
}

function runGh(real, args, baseEnv) {
  // ELECTRON_RUN_AS_NODE is set only to run this script under the app's
  // runtime (the Windows launcher, the POSIX fallback). ADE keeps it out of
  // terminals; gh and what gh starts (an editor, a browser) must not get it.
  const childEnv = Object.assign({}, baseEnv);
  for (const key of Object.keys(childEnv)) {
    if (key.toUpperCase() === "ELECTRON_RUN_AS_NODE") delete childEnv[key];
  }
  const child = spawn(real, args, { stdio: "inherit", env: childEnv, windowsHide: true });
  // The terminal sends Ctrl+C to the whole group (the console on Windows):
  // the real gh decides, this wrapper only waits. Signals sent to this
  // process alone go on to gh.
  const ignore = () => {};
  process.on("SIGINT", ignore);
  if (!isWin) {
    process.on("SIGQUIT", ignore);
    for (const signal of ["SIGTERM", "SIGHUP", "SIGUSR1", "SIGUSR2", "SIGWINCH"]) {
      process.on(signal, () => { try { child.kill(signal); } catch {} });
    }
  }
  child.on("error", () => notFound());
  child.on("exit", (code, signal) => {
    if (signal && !isWin) {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code === null ? 1 : code);
  });
}

async function ghMode(args) {
  const codeHost = (envValue(CODE_HOST_ENV) || "").trim().toLowerCase();
  if ((codeHost === "daex" || codeHost === "local") && isRepoScopedGhCommand(args) && !hasExplicitRepoFlag(args)) {
    process.stderr.write(NON_GITHUB_REFUSAL + "\\n");
    process.exit(1);
    return;
  }
  const real = findRealGh();
  if (!real) return notFound();
  if (hasOwnToken() || hasOwnGhLogin()) return runGh(real, args, env);
  // gh will not save, switch or remove a login while GH_TOKEN is set.
  if (args[0] === "auth" && ${JSON.stringify(GH_LOGIN_COMMANDS)}.includes(args[1])) return runGh(real, args, env);
  const wantsUpload = args.some((arg) => arg === "--attach" || arg.startsWith("--attach="));
  const token = await askToken(wantsUpload ? ${JSON.stringify(GH_TOKEN_USE_UPLOAD)} : "");
  if (token === UNREACHED) {
    // A sandbox that blocks the endpoint (Codex plan mode, for one) would
    // leave only gh's own "run gh auth login" message, which is the wrong fix.
    process.stderr.write("gh: DAEX could not reach its GitHub token from here (this command's sandbox may block it); running gh without it. Do not run gh auth login.\\n");
  } else if (wantsUpload && typeof token !== "string") {
    process.stderr.write("gh: DAEX has no GitHub CLI or token sign-in for --attach uploads (GitHub refuses --attach with DAEX's GitHub App). Use \`daex proof publish\`, \`daex prs create\`, or \`daex prs body\` instead, or connect GitHub CLI / a token in Settings › Integrations › GitHub (ade://settings/integrations.github).\\n");
  }
  if (typeof token !== "string") return runGh(real, args, env);
  runGh(real, args, Object.assign({}, env, { GH_TOKEN: token, ADE_GH_TOKEN_SOURCE: "account_app" }));
}

function readStdin() {
  return new Promise((resolve) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { if (text.length < 65536) text += chunk; });
    process.stdin.on("end", () => resolve(text));
    process.stdin.on("error", () => resolve(text));
  });
}

async function answerGit(ownerOverride) {
  if (hasOwnToken() || hasOwnGhLogin()) return;
  const token = await askToken(${JSON.stringify(GH_TOKEN_USE_GIT)}, ownerOverride);
  if (typeof token === "string") process.stdout.write("username=x-access-token\\npassword=" + token + "\\n");
}

async function answerDaexGit(slug) {
  const token = await askDaexGitToken(slug);
  if (typeof token === "string") process.stdout.write("username=x\\npassword=" + token + "\\n");
}

async function eraseDaexGit(slug, token) {
  if (DAEX_TOKEN.test(token)) await daexGitRequest("POST", slug, "", token);
}

async function gitCredentialMode(action) {
  const request = await readStdin();
  if (action !== "get" && action !== "erase") return;
  const fields = {};
  for (const line of request.split(/\\r?\\n/)) {
    const at = line.indexOf("=");
    if (at > 0) fields[line.slice(0, at)] = line.slice(at + 1);
  }
  if (fields.protocol !== "https") return;
  const host = (fields.host || "").trim().toLowerCase().replace(/:\\d+$/, "");
  if (DAEX_HOSTS.has(host)) {
    const match = /^\\/?p\\/([a-z0-9]{24})(?:\\.git)?(?:\\/.*)?$/i.exec(String(fields.path || "").trim());
    const slug = match && match[1] ? match[1].toLowerCase() : "";
    if (slug && action === "erase") await eraseDaexGit(slug, String(fields.password || "").trim());
    else if (slug) await answerDaexGit(slug);
    return;
  }
  if (host !== "github.com" || action !== "get") return;
  const pathOwner = typeof fields.path === "string" ? fields.path.replace(/^\\/+/, "").split("/")[0] || "" : "";
  await answerGit(pathOwner);
}

const mode = process.argv[2];
if (mode === "gh") ghMode(process.argv.slice(3));
else if (mode === "git-credential") gitCredentialMode(process.argv[3]);
else if (mode === "git-credential-answer") answerGit(process.argv[3] || "");
else if (mode === "daex-git-credential-answer") answerDaexGit((process.argv[3] || "").toLowerCase());
else if (mode === "daex-git-credential-erase") readStdin().then((token) => eraseDaexGit((process.argv[3] || "").toLowerCase(), token.trim()));
else process.exit(2);
`;
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

export type GithubShellShimInstall = {
  dir: string;
  /** The value for git's `credential.https://github.com.helper`. */
  credentialHelper: string;
};

function writeIfChanged(filePath: string, body: string, mode?: number): void {
  let current: string | null = null;
  try {
    current = fs.readFileSync(filePath, "utf8");
  } catch {
    current = null;
  }
  if (current !== body) {
    const temporary = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, body, { encoding: "utf8", mode: mode ?? 0o644 });
    fs.renameSync(temporary, filePath);
  }
  if (mode !== undefined && process.platform !== "win32") fs.chmodSync(filePath, mode);
}

/** A folder this user owns and nobody else can write (POSIX). Windows: exists. */
function ensurePrivateDir(dir: string, platform: NodeJS.Platform): boolean {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform === "win32") return true;
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return false;
  return (stat.mode & 0o022) === 0;
}

/**
 * Write the shims for this runtime (`execPath` runs the Node form). Null, with
 * no partial result, when the folder is unsafe or a file cannot be written.
 */
/** Whether `curl` is an executable on this PATH (the shims' token fetch). */
function curlOnPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  const pathValue = env[getPathEnvKey(env, platform)] ?? "";
  return pathValue.split(platform === "win32" ? ";" : ":").some((dir) => {
    if (!dir) return false;
    try {
      fs.accessSync(path.join(dir, "curl"), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

export function installGithubShellShim(args: {
  shimsRoot: string;
  execPath: string;
  platform?: NodeJS.Platform;
  /** Windows: the native launcher to copy as `gh.exe`; resolved from the app when omitted. */
  launcherSource?: string | null;
  resourcesPath?: string | null;
  /** The CLI entry a brain runs, so a dev brain finds `apps/desktop/resources/native` (`resolveWindowsCliLauncherSource`). */
  cliEntry?: string | null;
  /** macOS/Linux: `execPath` cannot run a script (a Node SEA), so the shims use curl only, with no Node fallback. */
  noNodeFallback?: boolean;
}): { install: GithubShellShimInstall | null; reason: string | null } {
  const platform = args.platform ?? process.platform;
  const hash = createHash("sha256").update(args.execPath).digest("hex").slice(0, 16);
  const dir = path.join(args.shimsRoot, `github-${hash}`);
  try {
    if (!ensurePrivateDir(dir, platform)) return { install: null, reason: `${dir} is not a private folder of this user` };
    writeIfChanged(path.join(dir, "gh-shim.cjs"), renderGhShimNode());
    if (platform !== "win32") {
      if (/[\r\n\0]/.test(args.execPath)) return { install: null, reason: "the runtime path holds a line break" };
      const nodeExecPath = args.noNodeFallback ? null : args.execPath;
      writeIfChanged(path.join(dir, "gh"), renderGhShimSh({ nodeExecPath }), 0o755);
      const helper = path.join(dir, GIT_CREDENTIAL_HELPER_NAME);
      writeIfChanged(helper, renderGitCredentialShimSh({ nodeExecPath }), 0o755);
      writeIfChanged(path.join(dir, GITHUB_SHIM_MARKER_FILE), "ADE GitHub shim folder\n");
      return { install: { dir, credentialHelper: `!${shSingleQuote(helper)}` }, reason: null };
    }
    const launcherSource = args.launcherSource !== undefined
      ? args.launcherSource
      : resolveWindowsCliLauncherSource({
        resourcesPath: args.resourcesPath ?? process.resourcesPath ?? null,
        cliEntry: args.cliEntry ?? null,
      });
    const script = path.join(dir, "gh-shim.cjs");
    const spec = (mode: string) => ({
      exe: args.execPath,
      args: [script, mode],
      env: [["ELECTRON_RUN_AS_NODE", "1"]] as Array<[string, string]>,
    });
    const gh = installWindowsCliLauncher({ launcherSource, dir, spec: spec("gh"), name: "gh" });
    if (!gh.exePath) return { install: null, reason: gh.reason };
    const helper = installWindowsCliLauncher({ launcherSource, dir, spec: spec("git-credential"), name: GIT_CREDENTIAL_HELPER_NAME });
    if (!helper.exePath) return { install: null, reason: helper.reason };
    // Git runs a helper through its own sh: forward slashes, single-quoted.
    writeIfChanged(path.join(dir, GITHUB_SHIM_MARKER_FILE), "ADE GitHub shim folder\r\n");
    return { install: { dir, credentialHelper: `!${shSingleQuote(helper.exePath.replace(/\\/g, "/"))}` }, reason: null };
  } catch (error) {
    return { install: null, reason: `writing ${dir} failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

// ---------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------

/**
 * Answers the shims: the token for `owner`, or null to make them step aside.
 * With `use: "upload"`, only a token that can upload files, or null.
 */
export type GithubShellTokenAnswer = (owner: string | null, options?: { use?: GithubShellTokenUse }) => Promise<string | null>;

/** Who asks for a DAEX project's token, in the caller's own words. */
export type DaexGitTokenRequest = { slug: string; project: string; chat: string; key: string };
/**
 * `refuse`: a guest's session; the caller must not try another way. `skip`:
 * this endpoint gives nothing, and the caller can sign in by itself.
 */
export type DaexGitTokenDecision = "allow" | "skip" | "refuse";

/** This process's endpoint: a Unix socket in the ADE sock folder, or a named pipe. */
export function githubShellTokenEndpointPath(args: {
  sockDir: string;
  adeDir: string;
  pid: number;
  platform?: NodeJS.Platform;
  userIdentity?: string;
}): string {
  const platform = args.platform ?? process.platform;
  if (platform !== "win32") return path.join(args.sockDir, `gh-token-${args.pid}.sock`);
  // Scoped like the brain's pipes (quirk 5): ADE home, user, and this process.
  const hash = createHash("sha256")
    .update(`${args.adeDir.toLowerCase()}\0${args.userIdentity ?? os.homedir().toLowerCase()}\0${args.pid}`)
    .digest("hex")
    .slice(0, 16);
  return `\\\\.\\pipe\\ade-gh-token-${hash}`;
}

function sweepDeadEndpoints(sockDir: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(sockDir);
  } catch {
    return;
  }
  for (const name of names) {
    const match = /^gh-token-(\d+)\.sock$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") fs.rmSync(path.join(sockDir, name), { force: true });
    }
  }
}

export function createGithubShellTokenServer(args: {
  endpoint: string;
  answer: (project: string) => GithubShellTokenAnswer | null;
  /** Without it, no request gets a DAEX project's token. */
  authorizeDaexGit?: (request: DaexGitTokenRequest) => Promise<DaexGitTokenDecision>;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  platform?: NodeJS.Platform;
}) {
  const platform = args.platform ?? process.platform;
  let server: http.Server | null = null;
  let listening = false;
  let failed = false;

  const handle = async (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> => {
    const finish = (status: number, body = ""): void => {
      response.writeHead(status, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "content-length": Buffer.byteLength(body),
      });
      response.end(body);
    };
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://localhost");
    } catch {
      return finish(400);
    }
    const isDaexGit = url.pathname === "/v1/daex-git-token";
    if (request.method !== "GET" && !(isDaexGit && request.method === "POST")) return finish(405);

    if (isDaexGit) {
      const param = (name: string) => (url.searchParams.get(name) ?? "").trim();
      const slug = param("slug").toLowerCase();
      if (!DAEX_SLUG_PATTERN.test(slug)) return finish(400);
      if (request.method === "POST") {
        // No check of the caller: only someone who has the token can make this process forget it.
        let refused = "";
        for await (const chunk of request) {
          refused += String(chunk);
          if (refused.length > 4096) return finish(413);
        }
        getDefaultDaexGitTokenClient()?.forgetToken(slug, refused.trim());
        return finish(204);
      }
      const decision = await args.authorizeDaexGit?.({ slug, project: param("project"), chat: param("chat"), key: param("key") }) ?? "skip";
      if (decision !== "allow") return finish(decision === "refuse" ? 403 : 204);
      const scope = param("scope") === "read" ? "read" : "write";
      let token: string | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        const lookup = getDefaultDaexGitTokenClient()?.getTokenForSlug(slug, scope).then((res) => res?.token ?? null) ?? Promise.resolve(null);
        token = await Promise.race([
          lookup,
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), ANSWER_TIMEOUT_MS);
          }),
        ]);
      } catch {
        args.logger?.warn("github.shell_daex_token_lookup_failed");
        token = null;
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (!token || !DAEX_GIT_TOKEN_PATTERN.test(token)) return finish(204);
      return finish(200, token);
    }

    if (url.pathname !== "/v1/token") return finish(404);
    const rawOwner = url.searchParams.get("owner")?.trim() ?? "";
    const owner = OWNER_PATTERN.test(rawOwner) ? rawOwner : null;
    const rawUse = url.searchParams.get("use");
    const use: GithubShellTokenUse | undefined = rawUse === GH_TOKEN_USE_UPLOAD
      ? GH_TOKEN_USE_UPLOAD
      : rawUse === GH_TOKEN_USE_GIT
        ? GH_TOKEN_USE_GIT
        : undefined;
    const answer = args.answer(url.searchParams.get("project") ?? "");
    if (!answer) return finish(204);
    let token: string | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      token = await Promise.race([
        use ? answer(owner, { use }) : answer(owner),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), ANSWER_TIMEOUT_MS);
        }),
      ]);
    } catch {
      args.logger?.warn("github.shell_token_lookup_failed");
      token = null;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!token || !/^[A-Za-z0-9_.-]+$/.test(token)) return finish(204);
    finish(200, token);
  };

  /** Starts listening (once). The path is usable a moment later; a shim that asks first steps aside. */
  const start = (): string | null => {
    if (failed) return null;
    if (server) return args.endpoint;
    try {
      if (platform !== "win32") {
        const dir = path.dirname(args.endpoint);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.chmodSync(dir, 0o700);
        sweepDeadEndpoints(dir);
        fs.rmSync(args.endpoint, { force: true });
      }
      server = http.createServer((request, response) => {
        void handle(request, response).catch(() => {
          args.logger?.warn("github.shell_token_request_failed");
          if (!response.headersSent) {
            response.writeHead(500);
            response.end();
          }
        });
      });
      server.on("error", (error) => {
        failed = true;
        listening = false;
        args.logger?.warn("github.shell_token_endpoint_failed", { code: (error as NodeJS.ErrnoException).code ?? null });
      });
      server.listen(localIpcListenOptions(args.endpoint), () => {
        listening = true;
        if (platform !== "win32") {
          try {
            fs.chmodSync(args.endpoint, 0o600);
          } catch {
            // The 0700 folder already keeps other users out.
          }
        }
      });
      server.unref();
      if (platform !== "win32") {
        process.once("exit", () => {
          try {
            fs.rmSync(args.endpoint, { force: true });
          } catch {
            // Gone already.
          }
        });
      }
      return args.endpoint;
    } catch (error) {
      failed = true;
      args.logger?.warn("github.shell_token_endpoint_failed", { code: (error as NodeJS.ErrnoException).code ?? null });
      return null;
    }
  };

  const close = async (): Promise<void> => {
    const current = server;
    server = null;
    listening = false;
    if (current) await new Promise<void>((resolve) => current.close(() => resolve()));
    if (platform !== "win32") fs.rmSync(args.endpoint, { force: true });
  };

  return { start, close, isListening: () => listening, endpoint: args.endpoint };
}

// ---------------------------------------------------------------------------
// Process-wide configuration
// ---------------------------------------------------------------------------

type ShimState = {
  install: GithubShellShimInstall;
  server: ReturnType<typeof createGithubShellTokenServer>;
  removeDiscovery: () => void;
};

let shimState: ShimState | null = null;
let registeredAnswer: GithubShellTokenAnswer | null = null;
/** For terminals and editors DAEX did not start (`GIT_TOKEN_DISCOVERY_FILE`). */
const externalKey = randomBytes(32).toString("hex");
let disabledReason: string | null = "not configured";

// A first chat can start before Git has resolved its owner. Several projects
// share the endpoint, so that lookup must go back to the service that started
// this chat. Never substitute the last opened project for a closed one.
const projectAnswers = new Map<string, WeakRef<GithubShellTokenAnswer>>();
const closedProjects = new FinalizationRegistry<string>((key) => {
  projectAnswers.delete(key);
  projectRoots.delete(key);
});
/** The folder of each project key, as this process set it when it started a session. */
const projectRoots = new Map<string, string>();
/** Chats whose last person's message came from a guest: the project's folder, and whether that turn still runs. */
const guestChats = new Map<string, { root: string; turnOpen: boolean }>();

/**
 * Keeps which chats a guest drives, from the host's own chat events. A guest's
 * message marks the chat before its turn starts. The mark stays after the turn
 * (a command it left running, a wake it set) until the host's user writes
 * there with no guest turn open.
 */
export function noteGuestTurnForGitTokens(projectRoot: string, sessionId: string, event: AgentChatEvent): void {
  const guest = guestChats.get(sessionId);
  if (event.type === "done") {
    if (guest) guest.turnOpen = false;
    return;
  }
  // A queued message has not reached the agent. It comes again when it starts.
  if (event.type !== "user_message" || event.deliveryState === "queued") return;
  if (isLaneShareGuestSend(event.metadata as Record<string, unknown> | null | undefined)) {
    guestChats.set(sessionId, { root: pathKey(path.resolve(projectRoot)), turnOpen: true });
  } else if (guest && !guest.turnOpen && isPersonAuthoredUserMessage(event.metadata)) {
    guestChats.delete(sessionId);
  }
}

/** The callers wait 12 s at the least. */
const ORIGIN_READ_TIMEOUT_MS = 3_000;

/**
 * The address a project's Git talks to. The config file when it settles it,
 * else Git itself, for this folder. Null when Git gives no clear answer.
 */
async function readOriginForToken(root: string): Promise<string | null> {
  const fromFile = readGitOriginUrlWithoutGit(root);
  if (fromFile !== undefined) return fromFile;
  // The limit covers the wait for a free git slot too, which `timeoutMs` does not.
  const limit = AbortSignal.timeout(ORIGIN_READ_TIMEOUT_MS);
  const result = await Promise.race([
    runGit(["remote", "get-url", "origin"], { cwd: root, timeoutMs: ORIGIN_READ_TIMEOUT_MS, env: GIT_ORIGIN_READ_ENV, signal: limit }),
    new Promise<null>((resolve) => limit.addEventListener("abort", () => resolve(null), { once: true })),
  ]);
  return result && result.exitCode === 0 && !result.timedOut && !result.stdoutTruncated ? result.stdout.trim() : null;
}

/**
 * Whether a caller may have the token of project `slug` from this process.
 * Everything a caller sends can be made up by the agent in a guest's turn,
 * except the two keys this process made. So a chat id can only refuse, and
 * while a guest drives any chat of the project, nobody gets the token here:
 * the request cannot be told from the guest's own. Refuse every fallback.
 */
async function authorizeDaexGitRequest(request: DaexGitTokenRequest): Promise<DaexGitTokenDecision> {
  if (request.chat && guestChats.has(request.chat)) return "refuse";
  if (request.key && request.key === externalKey) return [...guestChats.values()].some((guest) => guest.turnOpen) ? "refuse" : "allow";
  const root = request.project ? projectRoots.get(request.project) : undefined;
  if (!root) return "skip";
  const folder = pathKey(path.resolve(root));
  const guestDrivesProject = () => [...guestChats.values()].some((guest) => guest.root === folder && guest.turnOpen);
  if (guestDrivesProject()) return "refuse";
  // An origin that could not be read gets no token.
  const origin = parseCodeHostRemote(await readOriginForToken(root).catch(() => null));
  // A guest's turn can start while Git answers.
  if (guestDrivesProject() || (request.chat && guestChats.has(request.chat))) return "refuse";
  return origin?.kind === "daex" && origin.stableId === request.slug ? "allow" : "skip";
}

function writeGitTokenDiscovery(sockDir: string, endpoint: string, logger?: { warn(event: string): void }): () => void {
  const file = path.join(sockDir, GIT_TOKEN_DISCOVERY_FILE);
  const discovery: GitTokenDiscovery = { endpoint, pid: process.pid, key: externalKey };
  const temp = `${file}.${process.pid}.tmp`;
  const remove = () => {
    try {
      // Another process of this home may have written its own since.
      if ((JSON.parse(fs.readFileSync(file, "utf8")) as Partial<GitTokenDiscovery>).pid === process.pid) fs.rmSync(file, { force: true });
    } catch {
      // Gone already.
    }
  };
  try {
    fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(temp, JSON.stringify(discovery) + "\n", { mode: 0o600 });
    fs.renameSync(temp, file);
    process.once("exit", remove);
  } catch {
    logger?.warn("github.shell_token_discovery_failed");
    fs.rmSync(temp, { force: true });
  }
  return remove;
}

export function setGithubShellTokenAnswer(answer: GithubShellTokenAnswer | null): string | null {
  registeredAnswer = answer;
  if (!answer) return null;
  const key = randomUUID();
  projectAnswers.set(key, new WeakRef(answer));
  closedProjects.register(answer, key);
  return key;
}

/**
 * Turns the per-call shim on for this process: writes the shims and starts the
 * token endpoint (listening only, no timer). Returns why it is off, or null.
 */
export function configureGithubShellShim(args: {
  execPath?: string;
  shimsRoot?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  launcherSource?: string | null;
  /**
   * The folder holding `native/ade-cli-launcher.exe`. Defaults to
   * `process.resourcesPath`, which in a dev desktop app is Electron's own
   * (`node_modules/electron/dist/resources`), so the dev app passes its own.
   */
  resourcesPath?: string | null;
  /** A brain's CLI entry (`resolveWindowsCliLauncherSource`). */
  cliEntry?: string | null;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}): string | null {
  if (shimState) return null;
  // The shims can run `gh-shim.cjs` with this runtime as Node. The standalone
  // runtime (a CLI-only install: `install.sh`, `install.ps1`) is one Node SEA
  // executable, which does not run a script it is handed: it re-enters this
  // CLI, which refuses the path as an unknown command. macOS and Linux shims
  // ask with curl and need Node only without curl, so there they install
  // with no Node fallback (no curl: the real gh, git asks as usual). Windows
  // shims always run the script: off there, and agents keep the real gh with
  // the token their session started with.
  const platform = args.platform ?? process.platform;
  const env = args.env ?? process.env;
  const standalone = !args.execPath && isEmbeddedAdeRuntime();
  // With no curl either, the shims could fetch no token at all: off, so
  // sessions get GH_TOKEN as before.
  if (standalone && (platform === "win32" || !curlOnPath(env, platform))) {
    disabledReason = platform === "win32"
      ? "the standalone runtime (one Node SEA executable) cannot run the shim script"
      : "the standalone runtime cannot run the shim script, and curl is not on PATH";
    args.logger?.warn("github.shell_shim_unavailable", { reason: disabledReason });
    return disabledReason;
  }
  const layout = resolveMachineAdeLayout(env, platform);
  const installed = installGithubShellShim({
    shimsRoot: args.shimsRoot ?? defaultCliShimsRoot(platform),
    execPath: args.execPath ?? process.execPath,
    platform,
    launcherSource: args.launcherSource,
    resourcesPath: args.resourcesPath,
    cliEntry: args.cliEntry,
    noNodeFallback: standalone,
  });
  if (!installed.install) {
    disabledReason = installed.reason ?? "the shim could not be written";
    args.logger?.warn("github.shell_shim_unavailable", { reason: disabledReason });
    return disabledReason;
  }
  const endpoint = githubShellTokenEndpointPath({ sockDir: layout.sockDir, adeDir: layout.adeDir, pid: process.pid, platform });
  if (platform !== "win32" && Buffer.byteLength(endpoint) > 100) {
    disabledReason = "the socket path is too long";
    return disabledReason;
  }
  const server = createGithubShellTokenServer({
    endpoint,
    answer: (project) => project ? projectAnswers.get(project)?.deref() ?? null : registeredAnswer,
    authorizeDaexGit: authorizeDaexGitRequest,
    logger: args.logger,
    platform,
  });
  if (!server.start()) {
    disabledReason = "the token endpoint could not start";
    return disabledReason;
  }
  shimState = { install: installed.install, server, removeDiscovery: writeGitTokenDiscovery(layout.sockDir, endpoint, args.logger) };
  disabledReason = null;
  return null;
}

/** Turns it off again (tests, harnesses, shutdown). */
export async function resetGithubShellShim(): Promise<void> {
  const current = shimState;
  shimState = null;
  disabledReason = "not configured";
  guestChats.clear();
  current?.removeDiscovery();
  if (current) await current.server.close();
}

export function githubShellShimStatus(): { enabled: boolean; reason: string | null; dir: string | null; endpoint: string | null } {
  return {
    enabled: Boolean(shimState),
    reason: disabledReason,
    dir: shimState?.install.dir ?? null,
    endpoint: shimState?.server.endpoint ?? null,
  };
}

function splitPath(value: string | undefined, platform: NodeJS.Platform): string[] {
  return (value ?? "").split(platform === "win32" ? ";" : ":");
}

/**
 * The variables that put the shim in front of `env`, or null when the shim is
 * off (the caller then falls back to the frozen token). Removes an earlier
 * ADE shim folder from PATH and reuses an earlier helper slot, so a session
 * started from a session does not stack them.
 */
export function githubShellShimEnv(
  env: NodeJS.ProcessEnv,
  owner: string | null,
  platform: NodeJS.Platform = process.platform,
  projectKey: string | null = null,
  options?: { codeHostKind?: CodeHostKind; daexGitHost?: string | null },
): Record<string, string> | null {
  const state = shimState;
  // Not listening (yet, or the endpoint failed): a shim would find no answer, so
  // the caller uses the frozen token instead.
  const cleanOwner = owner?.trim() ?? "";
  if (!state || !state.server.isListening() || (cleanOwner.length > 0 && !OWNER_PATTERN.test(cleanOwner))) return null;
  const delimiter = platform === "win32" ? ";" : ":";
  const projectRoot = env.ADE_PROJECT_ROOT?.trim();
  if (projectKey && projectRoot) projectRoots.set(projectKey, projectRoot);
  const pathEnvKey = getPathEnvKey(env);
  const current = env[pathEnvKey] ?? "";
  const keptEntries = (current ? splitPath(current, platform) : []).filter((entry) => {
    if (!entry) return true;
    if (entry === state.install.dir) return false;
    try {
      return !fs.existsSync(path.join(entry, GITHUB_SHIM_MARKER_FILE));
    } catch {
      return true;
    }
  });
  const result: Record<string, string> = {
    [pathEnvKey]: [state.install.dir, ...keptEntries].join(delimiter),
    [GH_TOKEN_ENDPOINT_ENV]: state.server.endpoint,
    [GH_SHIM_OWNER_ENV]: cleanOwner,
    [GH_SHIM_PROJECT_ENV]: projectKey ?? "",
    ...(options?.codeHostKind ? { [GH_SHIM_CODE_HOST_ENV]: options.codeHostKind } : {}),
  };
  // git's config environment: each entry reuses the slot an earlier ADE shim
  // took for it, else appends, so a session started from a session does not
  // stack them.
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  let total = Number.isFinite(count) && count > 0 ? count : 0;
  const setGitConfig = (key: string, value: string, isOurs: (current: string) => boolean): void => {
    let slot = total;
    for (let index = 0; index < total; index += 1) {
      if (env[`GIT_CONFIG_KEY_${index}`] === key && isOurs(env[`GIT_CONFIG_VALUE_${index}`] ?? "")) {
        slot = index;
        break;
      }
    }
    result[`GIT_CONFIG_KEY_${slot}`] = key;
    result[`GIT_CONFIG_VALUE_${slot}`] = value;
    total = Math.max(total, slot + 1);
  };
  setGitConfig(GIT_HELPER_CONFIG_KEY, state.install.credentialHelper, (current) => current.includes(GIT_CREDENTIAL_HELPER_NAME));
  setGitConfig(GIT_INTERACTIVE_CONFIG_KEY, "false", () => true);

  // For DAEX-hosted sessions, inject useHttpPath=true + non-interactive + reset/helper
  // so `git` commands in agent shells authenticate per project slug cleanly.
  if (options?.codeHostKind === "daex" || options?.daexGitHost) {
    const daexHosts = options?.daexGitHost ? [options.daexGitHost] : [...DAEX_GIT_HOSTS];
    for (const host of daexHosts) {
      const cleanHost = host.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
      if (!cleanHost) continue;
      const prefix = `credential.https://${cleanHost}`;
      setGitConfig(`${prefix}.useHttpPath`, "true", () => true);
      setGitConfig(`${prefix}.interactive`, "false", () => true);
      setGitConfig(`${prefix}.helper`, "", (val) => val === "");
      setGitConfig(`${prefix}.helper`, state.install.credentialHelper, (val) => val.includes(GIT_CREDENTIAL_HELPER_NAME));
    }
  }

  result.GIT_CONFIG_COUNT = String(total);
  return result;
}
