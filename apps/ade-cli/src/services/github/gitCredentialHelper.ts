/**
 * Git reads GitHub or repository-scoped DAEX credentials on demand. Reset
 * inherited helpers first so Git never sends the token to a credential store.
 * Cloud computers configure both globally and repair moved checkouts locally.
 * On personal computers only DAEX-hosted checkouts record a helper.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { GIT_TOKEN_DISCOVERY_FILE, type GitTokenDiscovery } from "../../../../desktop/src/main/services/git/gitTokenDiscovery";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { ADE_CLI_COMMAND_NAMES } from "../../../../desktop/src/shared/cliCommandNames";
import { DAEX_GIT_HOSTS, DAEX_SLUG_PATTERN } from "../../../../desktop/src/shared/codeHost";
import type { GitTransportMissingReason } from "../../../../desktop/src/shared/github/githubAppGrant";

// Git requests credentials before disclosing whether this is a push or a fetch.
export async function readHostedCredential(read: (scope: "write" | "read") => Promise<string | null>) {
  return await read("write") ?? await read("read");
}

export const ADE_GIT_CREDENTIAL_HELPER_KEY = "credential.https://github.com.helper";
const GITHUB_OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const ADE_GIT_CREDENTIAL_HELPER_VALUE_PATTERN = /^!['"]?(.+?)['"]?\s+git\s+credential\s*$/;
const DAEX_CREDENTIAL_PATH_PATTERN = /^\/?p\/([a-z0-9]{24})(?:\.git)?(?:\/.*)?$/i;

/** Local `.git/config` keys required for DAEX-hosted repositories on all platforms. */
export function daexGitCredentialConfigKeys(gitHost: string): {
  useHttpPathKey: string;
  interactiveKey: string;
  helperKey: string;
} {
  const cleanHost = gitHost.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return {
    useHttpPathKey: `credential.https://${cleanHost}.useHttpPath`,
    interactiveKey: `credential.https://${cleanHost}.interactive`,
    helperKey: `credential.https://${cleanHost}.helper`,
  };
}

/**
 * The CLI this process runs from, or null. Inside Electron (the app, or its
 * brain under ELECTRON_RUN_AS_NODE) `process.execPath` is the app itself:
 * `DAEX` matches the CLI name when case is ignored, but it opens a window and
 * never answers Git.
 */
function runningCliExecutable(runningExecutable: string): string | null {
  if ((process.versions as Record<string, string | undefined>).electron) return null;
  const base = path.posix
    .basename(runningExecutable.replace(/\\/g, "/"))
    .replace(/\.(?:exe|cmd|ps1)$/i, "")
    .toLowerCase();
  return (ADE_CLI_COMMAND_NAMES as readonly string[]).includes(base) ? runningExecutable : null;
}

/** Launchers named `names` in `dir`, in the order Windows or a POSIX system prefers them. */
function launchersIn(dir: string, names: readonly string[], platform: NodeJS.Platform): string[] {
  return platform === "win32"
    ? [".exe", ".cmd"].flatMap((extension) => names.map((name) => path.win32.join(dir, `${name}${extension}`)))
    : names.map((name) => path.posix.join(dir, name));
}

/**
 * The launcher an ADE Cloud computer's clone records. First the ADE this
 * brain runs: the entrypoint starts the newer of the image's ADE and the ADE
 * home's (`pick_ade`), so `process.execPath` is the one that knows
 * `ade git credential`. Then the ADE home's `bin/ade` (`ade brain update`),
 * and last the image's `/usr/local/bin/ade`, which can be older. Null when
 * none is an executable file; then no helper is recorded.
 */
export function cloudAdeLauncherPath(
  adeHome: string,
  isExecutable: (file: string) => boolean = isExecutableFile,
  runningExecutable: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  const candidates = [
    runningCliExecutable(runningExecutable),
    ...launchersIn(join(adeHome, "bin"), ADE_CLI_COMMAND_NAMES, platform),
    ...(platform === "win32" ? [] : launchersIn("/usr/local/bin", ADE_CLI_COMMAND_NAMES, platform)),
  ];
  return candidates.find((candidate) => candidate !== null && isExecutable(candidate)) ?? null;
}

/**
 * The `daex` / `ade` launcher a DAEX-hosted checkout records on any computer.
 * After the places a cloud computer uses: where the app installs its command
 * (`installTargetPath` in `adeCliService.ts`), then the command inside the
 * installed app. Null when this computer has no command yet.
 */
export function resolveDaexCredentialLauncherPath(
  adeHome: string,
  isExecutable: (file: string) => boolean = isExecutableFile,
  runningExecutable: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const home = (platform === "win32" ? env.USERPROFILE?.trim() || env.HOME?.trim() : env.HOME?.trim()) || os.homedir();
  // Alpha keeps its own home and sign-in, so its own command comes first.
  const alpha = env.ADE_PACKAGE_CHANNEL?.trim().toLowerCase() === "alpha";
  const names = [...(alpha ? ADE_CLI_COMMAND_NAMES.map((name) => `${name}-alpha`) : []), ...ADE_CLI_COMMAND_NAMES];
  const installDir = platform === "win32"
    ? paths.join(env.LOCALAPPDATA?.trim() || paths.join(home, "AppData", "Local"), "ADE", "bin")
    : paths.join(home, ".local", "bin");
  const installed = launchersIn(installDir, names, platform);
  const packaged = packagedCliBinDir(runningExecutable, platform);
  const candidates = [
    ...(alpha ? installed.slice(0, 2) : []),
    cloudAdeLauncherPath(adeHome, isExecutable, runningExecutable, platform),
    ...installed,
    ...(packaged ? launchersIn(packaged, names, platform) : []),
  ];
  return candidates.find((candidate) => candidate !== null && isExecutable(candidate)) ?? null;
}

/** `<resources>/ade-cli/bin` of the installed app this Electron process belongs to, or null. */
function packagedCliBinDir(runningExecutable: string, platform: NodeJS.Platform): string | null {
  if (!(process.versions as Record<string, string | undefined>).electron) return null;
  // These copies of the app disappear (an AppImage mount, a macOS quarantine copy).
  if (/\/(?:\.mount_[^/]*|AppTranslocation)\//.test(runningExecutable)) return null;
  const paths = platform === "win32" ? path.win32 : path.posix;
  const appDir = paths.dirname(runningExecutable);
  return platform === "darwin"
    ? paths.join(paths.dirname(appDir), "Resources", "ade-cli", "bin")
    : paths.join(appDir, "resources", "ade-cli", "bin");
}

function isExecutableFile(file: string): boolean {
  try {
    if (process.platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The helper value for a launcher: `!'<path>' git credential`, quoted for `sh`.
 * On Windows, Git executes `!` helpers via bundled `sh.exe` (MSYS2/Git Bash), so
 * backslashes are converted to forward slashes before single-quoting.
 */
export function adeGitCredentialHelperValue(launcher: string): string {
  const normalized = launcher.replace(/\\/g, "/");
  return `!'${normalized.replace(/'/g, `'\\''`)}' git credential`;
}

/**
 * Extracts the launcher path from a DAEX git credential helper entry
 * (`!'/opt/ade/bin/ade' git credential`), or null for any other helper.
 */
export function parseAdeGitCredentialHelperLauncher(value: string): string | null {
  const match = ADE_GIT_CREDENTIAL_HELPER_VALUE_PATTERN.exec(value.trim());
  if (!match?.[1]) return null;
  const launcher = match[1].replace(/'\\''/g, "'");
  const base = path.posix.basename(launcher.replace(/\\/g, "/")).replace(/\.(?:exe|cmd|ps1)$/i, "").toLowerCase();
  return (ADE_CLI_COMMAND_NAMES as readonly string[]).includes(base) ? launcher : null;
}

function parseGitCredentialRequest(text: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line) break;
    const at = line.indexOf("=");
    if (at <= 0) continue;
    fields[line.slice(0, at)] = line.slice(at + 1);
  }
  return fields;
}

function isGithubHttpsRequest(fields: Record<string, string>): boolean {
  if ((fields.protocol ?? "https") !== "https") return false;
  return (fields.host ?? "").toLowerCase() === "github.com";
}

function isDaexHttpsRequest(fields: Record<string, string>): boolean {
  if ((fields.protocol ?? "https") !== "https") return false;
  const host = (fields.host ?? "").trim().toLowerCase().replace(/:\d+$/, "");
  if (!host) return false;
  return DAEX_GIT_HOSTS.has(host);
}

/** Extract the 24-character DAEX repository slug from git's `path=p/<slug>.git` field, or null. */
export function daexSlugFromCredentialPath(credentialPath: string | undefined): string | null {
  const match = DAEX_CREDENTIAL_PATH_PATTERN.exec((credentialPath ?? "").trim());
  const slug = match?.[1]?.toLowerCase() ?? "";
  return DAEX_SLUG_PATTERN.test(slug) ? slug : null;
}

/** GitHub owner from git's optional `path=owner/repo.git` credential field, or null. */
export function githubOwnerFromCredentialPath(credentialPath: string | undefined): string | null {
  const first = (credentialPath ?? "").trim().replace(/^\/+/, "").split("/")[0] ?? "";
  return GITHUB_OWNER_PATTERN.test(first) ? first : null;
}

/** The answer for one request: the token for GitHub over https, else nothing. */
function gitCredentialAnswer(fields: Record<string, string>, token: string | null): string {
  if (!token || !isGithubHttpsRequest(fields)) return "";
  return `username=x-access-token\npassword=${token}\n`;
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  let text = "";
  for await (const chunk of stream) {
    text += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
    if (/\n\r?\n/.test(text)) break;
  }
  return text;
}

/** Writes and waits until the stream took it, so the process can exit right after. */
function writeAndFlush(stream: NodeJS.WritableStream, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(text, (error?: Error | null) => (error ? reject(error) : resolve()));
  });
}

/** The brain knows this session and refuses it. Asking another way would go around that. */
export class GitTokenRefusedError extends Error {}

/**
 * Asks the running brain for a DAEX project's Git token, so every terminal and
 * editor shares the brain's one token instead of making its own at each fetch.
 * A session DAEX started sends the project key DAEX gave it; any other
 * terminal uses the key in the discovery file, which only this user can read.
 * Only a standalone terminal may mint its own token when the broker is unavailable.
 */
export function createBrainGitTokens(args: { env: NodeJS.ProcessEnv; sockDir: string; logger?: { warn(event: string): void } }) {
  const sessionEndpoint = args.env.ADE_GITHUB_SHIM_ENDPOINT?.trim() || args.env.ADE_GH_TOKEN_ENDPOINT?.trim();
  const required = args.env.ADE_GITHUB_SHIM_ENDPOINT !== undefined || args.env.ADE_GH_TOKEN_ENDPOINT !== undefined
    || args.env.ADE_CHAT_SESSION_ID !== undefined;
  const project = args.env.ADE_GH_SHIM_PROJECT?.trim();
  const chat = encodeURIComponent(args.env.ADE_CHAT_SESSION_ID?.trim() ?? "");
  let target: { endpoint: string; query: string } | null = null;
  if (sessionEndpoint && project) {
    target = { endpoint: sessionEndpoint, query: `project=${encodeURIComponent(project)}&chat=${chat}` };
  } else if (!required) {
    try {
      const found = JSON.parse(fs.readFileSync(path.join(args.sockDir, GIT_TOKEN_DISCOVERY_FILE), "utf8")) as Partial<GitTokenDiscovery>;
      if (typeof found.endpoint === "string" && typeof found.key === "string") {
        target = { endpoint: found.endpoint, query: `key=${encodeURIComponent(found.key)}&chat=${chat}` };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") args.logger?.warn("git_credential.discovery_failed");
    }
  }

  const ask = async (method: "GET" | "POST", query: string, body?: string): Promise<{ status: number; text: string } | null> => {
    if (!target) return null;
    const { endpoint } = target;
    const answer = await new Promise<{ status: number; text: string } | null>((resolve) => {
      const request = http.request({
        // The account server can take 7 s: it waits for a computer that is new on the account.
        socketPath: endpoint, path: `/v1/daex-git-token?${query}&${target!.query}`, method, agent: false, timeout: 12_000,
      }, (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => { if (text.length < 4096) text += chunk; });
        response.on("end", () => resolve({ status: response.statusCode ?? 0, text: text.trim() }));
        response.on("error", () => resolve(null));
      });
      request.on("timeout", () => request.destroy());
      request.on("error", () => resolve(null));
      request.end(body);
    });
    // Gone or stuck: do not make Git wait for it again.
    if (!answer) {
      args.logger?.warn("git_credential.broker_unavailable");
      target = null;
    }
    return answer;
  };

  return {
    required,
    async read(slug: string, scope: "read" | "write"): Promise<string | null> {
      const answer = await ask("GET", `slug=${encodeURIComponent(slug)}&scope=${scope}`);
      if (answer?.status === 403) {
        throw new GitTokenRefusedError("a guest started this turn, so it cannot use the project owner's Git sign-in.");
      }
      if (answer?.status === 200 && /^daex_git_v\d+_[A-Za-z0-9_-]{24,}$/.test(answer.text)) return answer.text;
      if (required && !(scope === "write" && answer?.status === 204)) {
        throw new GitTokenRefusedError("DAEX could not authorize this session. Retry from the project owner's terminal.");
      }
      return null;
    },
    async forget(slug: string, token: string): Promise<void> {
      await ask("POST", `slug=${encodeURIComponent(slug)}`, token);
    },
  };
}

export type GitCredentialMissingReason = GitTransportMissingReason;

/** Actionable stderr sentence when DAEX has no GitHub credential that can push here. */
export function formatGitCredentialMissingMessage(reason: GitCredentialMissingReason): string {
  switch (reason.kind) {
    case "app_not_installed":
      return `${BRAND.NAME}'s GitHub App isn't installed on ${reason.owner}. Install it on ${reason.owner}, or sign in with \`gh auth login -h github.com -s repo -s workflow\` (or add a personal access token) in Settings › Integrations › GitHub (ade://settings/integrations.github).`;
    case "app_write_not_approved":
      return `${BRAND.NAME}'s GitHub App on ${reason.owner} doesn't have write permission yet. Approve its permissions on GitHub, or connect GitHub CLI / add a token in Settings › Integrations › GitHub (ade://settings/integrations.github).`;
    case "app_needs_reauth":
      return `your ${BRAND.NAME} GitHub sign-in expired. Reconnect GitHub in Settings › Integrations › GitHub (ade://settings/integrations.github).`;
    case "cli_only":
      return `GitHub CLI only mode is on, and no gh sign-in is shared with your ${BRAND.NAME} account. Run \`gh auth login -h github.com -s repo -s workflow\` on your computer, or change it in Settings › Integrations › GitHub (ade://settings/integrations.github).`;
  }
}

/**
 * One line for git's output (git shows a helper's stderr). Only an error
 * code, never the error's message: a parse error can quote what it read.
 */
function failureLine(error: unknown, detail?: string | null): string {
  const cleanDetail = detail?.trim();
  if (cleanDetail) return `daex git credential: ${cleanDetail}\n`;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const why = typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : "";
  return `daex git credential: ${BRAND.NAME} has no GitHub sign-in it can use on this computer${why}. Connect GitHub in Settings › Integrations › GitHub (ade://settings/integrations.github).\n`;
}

export async function runGitCredentialHelper(
  operation: string | undefined,
  deps: {
    /** ADE's GitHub token for https://github.com; throws when it has none or can't read it. */
    readToken: (context: { owner: string | null }) => Promise<string | null>;
    /** Short-lived `daex_git_v1_` token reader for DAEX Git proxy hosts (`git.ade-app.dev`). */
    readDaexToken?: (context: { slug: string; host: string }) => Promise<string | null>;
    /** Git refused `token` for this repository (`erase`): forget it, so the next request gets a new one. */
    forgetDaexToken?: (context: { slug: string; host: string; token: string }) => Promise<void>;
    /** Optional plain explanation of why no credential could answer (no secrets). */
    describeFailure?: (context: { owner: string | null; error: unknown }) => Promise<string | null> | string | null;
    stdin?: NodeJS.ReadableStream;
    stdout?: NodeJS.WritableStream;
    stderr?: NodeJS.WritableStream;
  },
): Promise<number> {
  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const request = await readAll(stdin);
  if (operation !== "get" && operation !== "erase") return 0;
  const fields = parseGitCredentialRequest(request);
  if (operation === "erase") {
    const slug = isDaexHttpsRequest(fields) ? daexSlugFromCredentialPath(fields.path) : null;
    const token = fields.password?.trim() ?? "";
    // Git ignores a helper's failure here, and the refused token ends by itself.
    if (slug && token) await deps.forgetDaexToken?.({ slug, host: fields.host ?? "", token }).catch(() =>
      writeAndFlush(stderr, "daex git credential: could not invalidate the rejected credential.\n"));
    return 0;
  }

  if (isDaexHttpsRequest(fields)) {
    const host = (fields.host ?? "git.ade-app.dev").trim().toLowerCase();
    const slug = daexSlugFromCredentialPath(fields.path);
    if (!slug) {
      await writeAndFlush(
        stderr,
        `daex git credential: missing repository path; run git config credential.https://${host}.useHttpPath true\n`,
      );
      return 0;
    }
    if (!deps.readDaexToken) return 0;
    try {
      const token = (await deps.readDaexToken({ slug, host }))?.trim() ?? "";
      if (token) await writeAndFlush(stdout, `username=x\npassword=${token}\n`);
    } catch (error) {
      if (error instanceof GitTokenRefusedError) await writeAndFlush(stdout, "quit=true\n");
      await writeAndFlush(stderr, error instanceof GitTokenRefusedError
        ? `daex git credential: ${error.message}\n`
        : `daex git credential: sign in to ${BRAND.NAME} to access this project.\n`);
    }
    return 0;
  }

  if (!isGithubHttpsRequest(fields)) return 0;
  const owner = githubOwnerFromCredentialPath(fields.path);
  let token: string | null;
  try {
    token = await deps.readToken({ owner });
  } catch (error) {
    let detail: string | null = null;
    try {
      detail = (await deps.describeFailure?.({ owner, error })) ?? null;
    } catch {
      detail = null;
    }
    // Nothing for git: it tries its next helper, or says it couldn't sign in, after this line.
    await writeAndFlush(stderr, failureLine(error, detail));
    return 0;
  }
  const answer = gitCredentialAnswer(fields, token);
  if (answer) await writeAndFlush(stdout, answer);
  return 0;
}

// ---------------------------------------------------------------------------
// Global cloud credential helper + stale local helper repair
// ---------------------------------------------------------------------------

type CredentialHelperState = { v: 1; launcher: string };

export type CloudGitCredentialHelperOutcome =
  | { state: "kept" }
  | { state: "current"; launcher: string }
  | { state: "written"; launcher: string }
  | { state: "skipped"; reason: "no_launcher" }
  | { state: "failed"; error: string };

function runGitConfig(args: string[], cwd: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, timeout: 10_000, maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      const code = !error ? 0 : typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 127;
      resolve({ exitCode: code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

function helperStatePath(adeHome: string): string {
  return path.join(adeHome, "cloud", "git-credential-helper.json");
}

function readHelperState(adeHome: string): CredentialHelperState | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(helperStatePath(adeHome), "utf8")) as Partial<CredentialHelperState>;
    return parsed?.v === 1 && typeof parsed.launcher === "string" && parsed.launcher.length > 0
      ? { v: 1, launcher: parsed.launcher }
      : null;
  } catch {
    return null;
  }
}

function writeHelperState(adeHome: string, state: CredentialHelperState): void {
  const file = helperStatePath(adeHome);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw error;
  }
}

/** True when every non-empty helper entry in `entries` is DAEX's own helper. */
function entriesAreOnlyOurs(entries: readonly string[], recordedLauncher: string | null): boolean {
  const nonEmpty = entries.filter((entry) => entry.length > 0);
  if (nonEmpty.length === 0) return entries.length === 0;
  return nonEmpty.every((entry) => {
    const launcher = parseAdeGitCredentialHelperLauncher(entry);
    return launcher !== null || (recordedLauncher !== null && entry === adeGitCredentialHelperValue(recordedLauncher));
  });
}

const cloudCredentialHosts = [
  { helperKey: ADE_GIT_CREDENTIAL_HELPER_KEY },
  ...Array.from(DAEX_GIT_HOSTS, daexGitCredentialConfigKeys),
];

/** A local checkout without a helper inherits the global one. Only repair
 * local overrides, so a drive move cannot shadow a person's global helper. */
async function configureCloudCredentials(
  cwd: string,
  scope: "--global" | "--local",
  launcher: string,
  recordedLauncher: string | null,
  isExecutable: (file: string) => boolean,
) {
  const target = adeGitCredentialHelperValue(launcher);
  const read = await runGitConfig(["config", scope, "--null", "--get-regexp", "^credential\\.https://.*\\.(helper|usehttppath|interactive)$"], cwd);
  if (read.exitCode !== 0 && read.exitCode !== 1) throw new Error(`git config ${scope} read failed (${read.exitCode})`);
  const config = new Map<string, string[]>();
  for (const item of read.stdout.split("\0")) {
    const sep = item.indexOf("\n");
    if (sep < 0) continue;
    const key = item.slice(0, sep).toLowerCase();
    config.set(key, [...(config.get(key) ?? []), item.slice(sep + 1)]);
  }
  let kept = false;
  let changed = false;
  const write = async (option: string, key: string, value: string) => {
    const result = await runGitConfig(["config", scope, option, key, value], cwd);
    if (result.exitCode !== 0) throw new Error(`git config ${scope} ${option} failed (${result.exitCode})`);
    changed = true;
  };
  for (const host of cloudCredentialHosts) {
    const entries = config.get(host.helperKey) ?? [];
    if (!entriesAreOnlyOurs(entries, recordedLauncher)) {
      kept = true;
      continue;
    }
    if ("useHttpPathKey" in host) {
      for (const [key, value] of [[host.useHttpPathKey, "true"], [host.interactiveKey, "false"]] as const) {
        const current = config.get(key.toLowerCase());
        if (scope === "--local" && !entries.length && !current) continue;
        if (current?.length !== 1 || current[0] !== value) await write("--replace-all", key, value);
      }
    }
    if (scope === "--local" && !entries.length) continue;
    const live = scope === "--local" && entries[1] && parseAdeGitCredentialHelperLauncher(entries[1]);
    if (entries.length === 2 && entries[0] === "" && (entries[1] === target || (live && isExecutable(live)))) continue;
    await write("--replace-all", host.helperKey, "");
    try {
      await write("--add", host.helperKey, target);
    } catch (error) {
      // A lone reset would mask the global helper and look like a user override on the next boot.
      await runGitConfig(["config", scope, "--unset-all", host.helperKey, "^$"], cwd);
      throw error;
    }
  }
  return { kept, changed };
}

export async function ensureCloudGitCredentialHelper(deps: {
  adeHome: string;
  launcher?: string | null;
  isExecutable?: (file: string) => boolean;
  logger?: { info(event: string, data?: unknown): void; warn(event: string, data?: unknown): void };
}): Promise<CloudGitCredentialHelperOutcome> {
  const launcher = deps.launcher !== undefined
    ? deps.launcher
    : cloudAdeLauncherPath(deps.adeHome, deps.isExecutable);
  if (!launcher) return { state: "skipped", reason: "no_launcher" };
  try {
    const recorded = readHelperState(deps.adeHome);
    const { kept, changed } = await configureCloudCredentials(os.homedir(), "--global", launcher,
      recorded?.launcher ?? null, deps.isExecutable ?? isExecutableFile);
    if (kept) return { state: "kept" };
    if (recorded?.launcher !== launcher) writeHelperState(deps.adeHome, { v: 1, launcher });
    if (!changed) return { state: "current", launcher };
    deps.logger?.info("cloud.git_credential_helper_written", { launcher });
    return { state: "written", launcher };
  } catch {
    const message = "Git credential helper configuration failed.";
    deps.logger?.warn("cloud.git_credential_helper_failed");
    return { state: "failed", error: message };
  }
}

/**
 * Repairs a clone's local GitHub and DAEX helpers on a cloud
 * computer when it still names a DAEX launcher that no longer exists (for
 * example after moving a cloud computer whose `~/.ade/bin/ade` stayed behind).
 * Leaves any helper a person configured untouched. Never throws.
 */
export async function repairCloudLocalCredentialHelper(
  rootPath: string,
  deps: {
    launcher: string;
    isExecutable?: (file: string) => boolean;
    logger?: { info(event: string, data?: unknown): void; warn(event: string, data?: unknown): void };
  },
): Promise<"repaired" | "unchanged" | "failed"> {
  const isExec = deps.isExecutable ?? isExecutableFile;
  try {
    const { changed } = await configureCloudCredentials(rootPath, "--local", deps.launcher, null, isExec);
    if (!changed) return "unchanged";
    deps.logger?.info("cloud.git_local_credential_helper_repaired", { rootPath, launcher: deps.launcher });
    return "repaired";
  } catch {
    deps.logger?.warn("cloud.git_local_credential_helper_repair_failed");
    return "failed";
  }
}
