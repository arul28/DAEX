import { withDaexEnvAliases } from "../../../shared/envAliases";
import { expectedErrorKind, markExpected } from "../../../shared/expectedError";
import { captureError, captureProblem, isSentryActive, markReportedToSentry } from "../../../shared/sentry/capture";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { pinnedToolDownload } from "../../../../../ade-cli/src/services/tools/onDemand";
import { holdToolInstalls } from "../../../../../ade-cli/src/services/tools/inUse";
import { OpenCode, type OpenCodeClient, type OpenCodeEvent } from "@opencode/client";
import type { Logger } from "../logging/logger";
import { OffThreadChild, offThreadSpawnEnabled, spawnOffThread } from "../shared/offThreadSpawn";
import { userProcessEnv } from "../shared/hostRuntimeEnv";
import { isPathInside } from "../shared/pathCompare";
import { loadNodeSqlite } from "../projects/readOnlySqlite";
import { resolveAdeOpenCodeIsolationPaths, type OpenCodeIsolationPaths } from "../../../shared/opencodeDataHome";
import {
  quoteWindowsCmdArg,
  resolveWindowsCmdLineInvocation,
  shouldUseWindowsCmdWrapper,
} from "../shared/processExecution";
import { probeOpenCodeBinaryQuarantine, resolveOpenCodeBinaryPath } from "./openCodeBinaryManager";
import { pinnedToolNotReadyError } from "../ai/pinnedProviderTools";
import { resolveClaudeCodeExecutable } from "../ai/claudeCodeExecutable";
import { pinnedToolSelfUpdateEnv } from "../../../shared/pinnedToolSpawnEnv";
import { getOpenCodeApiConnectionProviders, isOpenCodeApiConnectionProviderId, registerApiConnectionServerSync } from "./openCodeApiConnections";
import type { OpenCodeProviderMap } from "./openCodeConfig";
import {
  ADE_OPENCODE_MANAGED_ENV,
  ADE_OPENCODE_OWNER_PID_ENV,
  lastOpenCodeOrphanRecovery,
  recoverManagedOpenCodeOrphans as recoverOrphans,
  removeManagedServerRecord,
  removeProfileConfig,
  resolveOpenCodeListenerPidAsync,
  stopChildProcess,
  terminateOpenCodeServerProcesses,
  writeManagedServerRecord,
  type OpenCodeOrphanRecoveryResult,
} from "./openCodeServerOrphans";

/**
 * ADE's OpenCode 2.0 servers.
 *
 * One long-lived `opencode serve` per *profile*. Every ordinary chat, the model
 * inventory, auth, and one-shot tasks share the `shared` profile. A chat whose
 * OpenCode config must differ from everyone else's (its own MCP servers, a
 * harness preset provider, a strict MCP surface) gets a profile of its own,
 * because OpenCode config is per server.
 *
 * Config reaches the server as a file named by `OPENCODE_CONFIG`, which
 * OpenCode 2.0 watches and hot-reloads, so an API key or a local model added
 * while a server runs applies without a restart.
 *
 * The server writes ADE's owned data home, never the user's personal store:
 * OpenCode 2.0 migrates a v1 database in place when it opens one, and the
 * user's own OpenCode may still be 1.x.
 */

/**
 * Typed classification of an OpenCode binary/server launch failure. Surfaced to
 * the UI (via a stable, single-line error message; see
 * {@link renderOpenCodeDiagnostic}) so it can offer a precise fix instead of a
 * generic error.
 */
export type OpenCodeDiagnostic =
  | { kind: "not-installed" }
  | { kind: "quarantined"; binaryPath: string; fixCommand: string }
  | { kind: "bad-signature"; binaryPath: string }
  | { kind: "port-conflict"; port: number }
  | { kind: "launch-timeout" }
  | { kind: "unknown"; message: string };

/** The generated config ADE hands a server. Opaque here; built by `openCodeConfig.ts`. */
export type OpenCodeServerConfig = Record<string, unknown>;

/**
 * Which server a caller needs. `key` names the profile; callers with the same
 * key share one process. `isolated` hides the user's global config (and with it
 * their MCP servers, agents, and skills) behind ADE's own config.
 */
export type OpenCodeServerProfile = {
  nativeIntegration?: string;
  key: string;
  isolated: boolean;
  /** A long-lived server many chats and helpers use, rather than one chat's own. */
  shared: boolean;
};


export type OpenCodeServerOwnerKind = "inventory" | "oneshot" | "chat" | "auth" | "terminal";

export type OpenCodeEventListener = {
  /** Every event the server publishes. Listeners filter by session id themselves. */
  onEvent(event: OpenCodeEvent): void;
  /**
   * The event stream dropped and came back. OpenCode streams are live-only:
   * whatever was published during the gap is gone, so a listener with an open
   * turn must reconcile against the server (`session.active`, messages).
   */
  onReconnected?(): void;
  /** The server process exited. Every listener of that server gets this once. */
  onServerExit?(error: Error): void;
};

export type OpenCodeServerLease = {
  readonly key: string;
  readonly url: string;
  /** The server password a separate client (the terminal app) authenticates with. */
  readonly password: string;
  readonly client: OpenCodeClient;
  /** When the server began listening (ms); its catalog can still change for a few seconds after. */
  readonly startedAt: number;
  /** False once the process exited or was shut down. */
  isAlive(): boolean;
  /** Hold this lease through an operation, or return null without calling it if already released or closed. */
  withClient<T>(fn: (client: OpenCodeClient) => Promise<T>): Promise<T> | null;
  listen(listener: OpenCodeEventListener): () => void;
  /** Rewrite the server's config file; OpenCode hot-reloads it. */
  updateConfig(config: OpenCodeServerConfig): void;
  /**
   * `stopIfUnused`: when no other lease holds the server, stop it now instead
   * of after its idle window. For a server no later acquire can reuse (its
   * config holds this runtime's own keys) or one a one-off task started.
   */
  release(options?: { stopIfUnused?: boolean }): void;
};

export type OpenCodeRuntimeDiagnosticsEntry = {
  key: string;
  url: string;
  pid: number | null;
  isolated: boolean;
  shared: boolean;
  refCount: number;
  listenerCount: number;
  startedAt: number;
  lastUsedAt: number;
};

type OpenCodeServerInstance = {
  url: string;
  pid: number | null;
  close(): void;
  onExit(handler: (error: Error) => void): void;
};

type OpenCodeServerLaunchArgs = {
  port: number;
  env: NodeJS.ProcessEnv;
  startTimeoutMs: number;
};

type OpenCodeServeLaunchSpec = {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  useShell: boolean;
  windowsVerbatimArguments: boolean;
  /** True only when spawning an intermediate wrapper (Windows `.cmd`/`.bat`) whose child holds the listening socket. */
  wrapped: boolean;
};

type OpenCodeServerEntry = {
  key: string;
  isolated: boolean;
  shared: boolean;
  server: OpenCodeServerInstance;
  password: string;
  client: OpenCodeClient;
  configFile: string;
  configJson: string;
  refCount: number;
  /** Something other than one-off work has used this server, so it stays warm for the next use. */
  keepWarm: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  listeners: Set<OpenCodeEventListener>;
  streamAbort: AbortController | null;
  streamRunning: boolean;
  reportedStallIssue: boolean;
  startedAt: number;
  lastUsedAt: number;
};

const PORT_RETRY_ATTEMPTS = 3;
const OPEN_CODE_SERVER_START_TIMEOUT_MS = 20_000;
/**
 * A start that missed the first deadline gets one more, longer try. A computer
 * still busy booting, or an old server still letting go of OpenCode's database,
 * can hold a cold start past 20 s; the same start a minute later takes ~2 s.
 */
const OPEN_CODE_SERVER_SLOW_START_TIMEOUT_MS = 45_000;
/** How much of a timed-out server's own output the retry log keeps. */
const START_OUTPUT_TAIL_CHARS = 1_500;
/** How long a wrapped launcher's listener-PID lookup may take before falling back to the wrapper PID. */
const LISTENER_LOOKUP_GRACE_MS = 5_000;
/** How long a server start waits for startup orphan recovery before launching in parallel. */
const ORPHAN_RECOVERY_START_WAIT_MS = 2_000;
/** How long the slow-start retry waits for the timed-out server to let go of OpenCode's database. */
const TIMED_OUT_SERVER_EXIT_WAIT_MS = 3_000;
/** Consecutive event-stream stalls with active listeners before raising one warning issue per server. */
const EVENT_STREAM_STALL_REPORT_THRESHOLD = 3;

type LaunchStage = "worker_pending" | "worker_started" | "wrapper_started" | "direct_started" | "unknown";

/** A start that printed no listen line in time; keeps what the server did print. */
class OpenCodeStartTimeoutError extends Error {
  readonly outputTail: string;
  readonly outputChars: number;
  readonly sawListenLine: boolean;
  /** Settles once the timed-out server process has exited. */
  readonly exited: Promise<void>;
  constructor(timeoutMs: number, output: string, exited: Promise<void>, readonly stage: LaunchStage, sawListenLine: boolean) {
    super(`Timeout waiting for server to start after ${timeoutMs}ms`);
    this.name = "OpenCodeStartTimeoutError";
    const trimmed = output.trim();
    this.outputChars = trimmed.length;
    this.outputTail = trimmed.slice(-START_OUTPUT_TAIL_CHARS);
    this.sawListenLine = sawListenLine;
    this.exited = exited;
  }
}
/** The shared server outlives a quiet spell; restarting it costs a cold boot. */
const SHARED_SERVER_IDLE_MS = 10 * 60_000;
/**
 * A shared server only one-off work has used (`oneOff`): about 600 MB that no
 * chat asked for, so it goes soon. Not at once: OpenCode renews an expiring
 * login in the background after it has answered (2.5.1 sent the token request
 * ~1.6 s after `integration.list` returned), and a stop in between can lose a
 * rotated refresh token, which signs the person out. The wait also lets the
 * next step (a second credential write, the chat being launched) reuse it.
 */
const ONE_OFF_SERVER_IDLE_MS = 30_000;
/** A per-chat profile has no other users; free its memory soon after release. */
const PROFILE_SERVER_IDLE_MS = 60_000;
const EVENT_STREAM_RETRY_MIN_MS = 250;
const EVENT_STREAM_RETRY_MAX_MS = 5_000;
/** The server accepts a subscription at once, so this long with no bytes is a hung connect. */
const EVENT_STREAM_FIRST_ACTIVITY_MS = 10_000;
/** The stream carries a keepalive comment every 15 s even on an idle server. */
const EVENT_STREAM_SILENCE_MS = 45_000;
const EVENT_STREAM_WATCHDOG_TICK_MS = 2_000;
const OPENCODE_BASIC_AUTH_USER = "opencode";
const CATALOG_SETTLE_POLL_MS = 250;
const CATALOG_SETTLE_TIMEOUT_MS = 10_000;

/**
 * Wait, bounded, until a location's plugins have loaded. Since 2.4 OpenCode
 * answers the model, provider and integration lists at once with whatever has
 * loaded so far (verified on 2.4.2: 10 of 88 models right after a start), and
 * `plugin.list` stays empty until the plugins, the built-in providers among
 * them, have settled. `waited` is true when the first answer was not settled.
 */
export async function waitForOpenCodeCatalog(
  client: OpenCodeClient,
  location?: { directory: string },
): Promise<{ settled: boolean; waited: boolean }> {
  const deadline = Date.now() + CATALOG_SETTLE_TIMEOUT_MS;
  for (let attempt = 0; ; attempt += 1) {
    const plugins = await client.plugin.list(location ? { location } : undefined);
    if (plugins.data.length > 0) return { settled: true, waited: attempt > 0 };
    if (Date.now() >= deadline) return { settled: false, waited: true };
    await new Promise((resolve) => setTimeout(resolve, CATALOG_SETTLE_POLL_MS));
  }
}

const serverEntries = new Map<string, OpenCodeServerEntry>();
const inFlightEntries = new Map<string, Promise<OpenCodeServerEntry>>();
const protectedLaunchPorts = new Set<number>();
const activeManagedPids = new Set<number>();
// Leases miss both ends of the lifetime: a spawn without a PID and a server
// whose last lease already queued a kill on the worker.
const workerServers = new Map<OffThreadChild, Promise<void>>();
let exiting = false;

async function findAvailablePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Unable to allocate an OpenCode port.")));
        return;
      }
      const port = address.port;
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(port);
      });
    });
  });
}

function isPortConflict(error: unknown): boolean {
  if (error && typeof error === "object") {
    if ("code" in error && error.code === "EADDRINUSE") return true;
    if (error instanceof Error) {
      return error.message.includes("EADDRINUSE") || error.message.includes("address already in use");
    }
  }
  return false;
}

function errorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "";
}

/**
 * Classify a raw OpenCode launch/probe failure into a typed diagnostic. See the
 * task heuristics: ENOENT / no resolved binary → not-installed; EADDRINUSE →
 * port-conflict; startup deadline → launch-timeout; explicit darwin
 * signature/developer-verification evidence → quarantined or bad-signature
 * only when the quarantine probe is conclusive; anything else → unknown.
 */
export function classifyOpenCodeLaunchFailure(
  error: unknown,
  context: { port: number; binaryPath: string | null },
): OpenCodeDiagnostic {
  const binaryPath = context.binaryPath;
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : String(error ?? "");
  const lower = message.toLowerCase();

  if (!binaryPath || code === "ENOENT" || lower.includes("enoent") || lower.includes("executable is not available")) {
    return { kind: "not-installed" };
  }
  if (isPortConflict(error)) {
    return { kind: "port-conflict", port: context.port };
  }
  if (lower.includes("timeout waiting for server to start")) {
    return { kind: "launch-timeout" };
  }
  const hasExplicitSignatureEvidence = lower.includes("code signature")
    || lower.includes("developer cannot be verified");
  if (process.platform === "darwin" && hasExplicitSignatureEvidence) {
    const quarantine = probeOpenCodeBinaryQuarantine(binaryPath);
    if (quarantine === "quarantined") {
      return {
        kind: "quarantined",
        binaryPath,
        fixCommand: `xattr -d com.apple.quarantine "${binaryPath}"`,
      };
    }
    if (quarantine === "clean") {
      return { kind: "bad-signature", binaryPath };
    }
  }
  return { kind: "unknown", message: message || "OpenCode server failed to launch." };
}

/**
 * Render a diagnostic into a stable, single-line, actionable message. The
 * `OpenCode: <kind>:` prefix is contract-stable — UI surfaces may key off it.
 */
export function renderOpenCodeDiagnostic(diagnostic: OpenCodeDiagnostic): string {
  switch (diagnostic.kind) {
    case "not-installed":
      return "OpenCode: not-installed: OpenCode binary could not be found. Install OpenCode or ensure it is on your PATH.";
    case "quarantined":
      return `OpenCode: quarantined: OpenCode binary is quarantined by macOS Gatekeeper. Fix: ${diagnostic.fixCommand}`;
    case "bad-signature":
      return `OpenCode: bad-signature: OpenCode binary at "${diagnostic.binaryPath}" failed macOS code-signature verification. Reinstall OpenCode from a trusted source.`;
    case "port-conflict":
      return `OpenCode: port-conflict: Port ${diagnostic.port} is already in use. Free the port or retry.`;
    case "launch-timeout":
      return "OpenCode: launch-timeout: OpenCode server did not become ready in time. Retry, or kill any hung opencode process and try again.";
    case "unknown":
      return `OpenCode: unknown: ${diagnostic.message}`;
  }
}

/** Launch failure carrying its typed {@link OpenCodeDiagnostic} for callers that can key off it. */
export class OpenCodeLaunchError extends Error {
  readonly diagnostic: OpenCodeDiagnostic;
  /**
   * @param options.binaryMissing the launch proved there is no OpenCode
   *   binary at all (`not-installed` also covers an ENOENT that is not the
   *   binary, such as a missing working folder).
   */
  constructor(diagnostic: OpenCodeDiagnostic, options?: { binaryMissing?: boolean }) {
    super(renderOpenCodeDiagnostic(diagnostic));
    this.name = "OpenCodeLaunchError";
    this.diagnostic = diagnostic;
    // Marked only where the person's machine is the cause and the message
    // names the fix: no OpenCode binary, or macOS Gatekeeper blocking it. A
    // launch timeout, a busy port, a bad signature on a binary ADE installed,
    // another ENOENT, and anything unclassified stay Sentry issues: ADE can
    // cause each of them (its pinned OpenCode, the config it writes, the
    // ports it picks).
    if (diagnostic.kind === "quarantined" || (diagnostic.kind === "not-installed" && options?.binaryMissing)) {
      markExpected(this, "environment");
    }
  }
}

/** Whether a launch failure proves there is no OpenCode binary to run. */
function isOpenCodeBinaryMissing(error: unknown, binaryPath: string | null): boolean {
  if (!binaryPath) return true;
  const message = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  if (message.includes("executable is not available")) return true;
  // A spawn ENOENT also names a missing working folder; only a binary that
  // is really absent counts.
  return errorCode(error) === "ENOENT" && !fs.existsSync(binaryPath);
}

function toOpenCodeLaunchError(
  error: unknown,
  context: { port: number; binaryPath: string | null },
): OpenCodeLaunchError {
  if (error instanceof OpenCodeLaunchError) return error;
  return new OpenCodeLaunchError(classifyOpenCodeLaunchFailure(error, context), {
    binaryMissing: isOpenCodeBinaryMissing(error, context.binaryPath),
  });
}

function activeManagedOpenCodePorts(): Set<number> {
  const ports = new Set<number>(protectedLaunchPorts);
  for (const entry of serverEntries.values()) {
    try {
      const parsed = new URL(entry.server.url);
      const port = Number(parsed.port);
      if (Number.isInteger(port) && port > 0) {
        ports.add(port);
      }
    } catch {
      // Ignore malformed diagnostic URLs from test doubles or future remotes.
    }
  }
  return ports;
}

function activeManagedOpenCodePids(): Set<number> {
  const pids = new Set<number>(activeManagedPids);
  for (const entry of serverEntries.values()) {
    if (!entry.closed && entry.server.pid != null) pids.add(entry.server.pid);
  }
  return pids;
}

/** Reap servers a dead ADE left behind, never this process's live ones. */
export async function recoverManagedOpenCodeOrphans(args: {
  force?: boolean;
  logger?: Logger | null;
} = {}): Promise<OpenCodeOrphanRecoveryResult> {
  return await recoverOrphans({
    ...args,
    activePorts: activeManagedOpenCodePorts,
    activePids: activeManagedOpenCodePids,
  });
}

function unprotectLaunchPortForUrl(url: string): void {
  try {
    const port = Number(new URL(url).port);
    if (Number.isInteger(port) && port > 0) {
      protectedLaunchPorts.delete(port);
    }
  } catch {
    // Ignore malformed diagnostic URLs from test doubles or future remotes.
  }
}

function ensureOpenCodeIsolationDirs(paths: OpenCodeIsolationPaths): void {
  for (const dir of [
    paths.root,
    paths.configHome,
    paths.dataHome,
    paths.stateHome,
    paths.cacheHome,
    paths.runtimeDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * Where a profile's generated config file lives: one file per profile and
 * process. The file holds provider keys, so it lives only as long as its
 * server, and two brains on one ADE home never share (or delete) one file.
 */
function profileConfigFile(paths: OpenCodeIsolationPaths, key: string): string {
  const safe = createHash("sha256").update(key).digest("hex").slice(0, 24);
  // Unique per start: a server that is still exiting (idle close, then a quick
  // re-acquire) must never delete the file of its successor.
  return path.join(paths.root, "config-ade", `${safe}.${process.pid}.${randomUUID()}.json`);
}

const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

/**
 * Write the config atomically: OpenCode watches the file, and a reader that
 * lands between truncate and write would load an empty config. The directory
 * and file are private to the user, because the config holds provider keys.
 */
function writeProfileConfig(file: string, json: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, json, { encoding: "utf8", mode: 0o600 });
    // Windows refuses a rename onto a file another process (OpenCode's
    // watcher) has open for a moment; retry briefly instead of failing.
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(tmp, file);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (process.platform !== "win32" || !RENAME_RETRY_CODES.has(code) || attempt >= 4) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
      }
    }
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    throw error;
  }
}

function providerEnvKeys(...prefixes: string[]): string[] {
  const suffixes = ["API_KEY", "AUTH_TOKEN", "TOKEN", "OAUTH_TOKEN", "BASE_URL", "API_BASE"];
  return prefixes.flatMap((prefix) => suffixes.map((suffix) => `${prefix}_${suffix}`));
}

// Only remove competitors for the selected login. Keep native discovery paths
// (Claude and Azure config dirs, AWS profile files and Vertex's ADC file).
const claudeEnvKeys = [
  ...providerEnvKeys("ANTHROPIC", "CLAUDE", "CLAUDE_CODE"),
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
];
const googleEnvKeys = [...providerEnvKeys("GOOGLE", "GEMINI"), "GOOGLE_GENERATIVE_AI_API_KEY"];
const googleLoginEnvKeys = [...googleEnvKeys, "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_GENAI_USE_VERTEXAI"];
// Both Vertex integrations use the selected profile's project and location.
// An ambient quota project can charge a different project even with the same ADC file.
const vertexEnvKeys = [
  ...googleEnvKeys, ...providerEnvKeys("GOOGLE_VERTEX"), "GOOGLE_VERTEX_ENDPOINT",
  "GOOGLE_GENAI_USE_VERTEXAI", "CLOUDSDK_CORE_PROJECT",
  "GOOGLE_VERTEX_PROJECT", "GOOGLE_VERTEX_LOCATION", "VERTEX_LOCATION", "CLOUD_ML_REGION",
  "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GOOGLE_CLOUD_QUOTA_PROJECT", "GCP_PROJECT", "GCLOUD_PROJECT",
];
const copilotEnvKeys = [
  ...providerEnvKeys("GITHUB", "COPILOT", "GH"),
  "COPILOT_GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN",
];
const azureEnvKeys = [
  ...providerEnvKeys("AZURE", "AZURE_OPENAI", "AZURE_COGNITIVE_SERVICES"),
  "AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_AD_TOKEN", "AZURE_CLIENT_SECRET",
];
const nativeAccountEnvKeys = new Map<string, string[]>([
  ["openai", [
    ...providerEnvKeys("OPENAI"),
    "OPENAI_ORG_ID", "OPENAI_ORGANIZATION", "OPENAI_ORGANIZATION_ID", "OPENAI_PROJECT", "OPENAI_PROJECT_ID",
  ]],
  ["claude-agent", claudeEnvKeys],
  ["anthropic", claudeEnvKeys],
  ["google", googleLoginEnvKeys],
  ["google-ai-plan", googleLoginEnvKeys],
  ["google-vertex", vertexEnvKeys],
  ["google-vertex-anthropic", [
    ...vertexEnvKeys, ...claudeEnvKeys,
    "CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH",
    "ANTHROPIC_VERTEX_BASE_URL", "ANTHROPIC_VERTEX_PROJECT_ID", "CLAUDE_CODE_SKIP_VERTEX_AUTH",
    "ANTHROPIC_GOOGLE_CLOUD_BASE_URL", "ANTHROPIC_GOOGLE_CLOUD_PROJECT", "ANTHROPIC_GOOGLE_CLOUD_LOCATION",
  ]],
  ["github-copilot", copilotEnvKeys],
  ["github-copilot-enterprise", copilotEnvKeys],
  ["xai", providerEnvKeys("XAI", "GROK")],
  ["amazon-bedrock", [
    ...providerEnvKeys("AWS", "BEDROCK"),
    "AWS_BEARER_TOKEN_BEDROCK", "AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_SECURITY_TOKEN", "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_ROLE_ARN", "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "AWS_ENDPOINT_URL", "AWS_ENDPOINT_URL_BEDROCK", "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
  ]],
  ["azure", azureEnvKeys],
  ["azure-cognitive-services", azureEnvKeys],
]);

/**
 * The env of an ADE-owned server.
 *
 * - Data/state/cache are forced into ADE's runtime root. These three ARE the
 *   ownership guarantee; inheriting a user `XDG_DATA_HOME` would open (and
 *   migrate in place) the user's own OpenCode store.
 * - The user's config home still loads for an ordinary profile, so their
 *   providers, agents, skills, and MCP servers work in ADE. An isolated profile
 *   points it at an empty ADE directory and disables project config.
 * - `OPENCODE_CONFIG` carries ADE's generated config; it layers over the user's
 *   global config and hot-reloads.
 */
function buildOpenCodeServerEnv(args: {
  nativeIntegration?: string;
  paths: OpenCodeIsolationPaths;
  isolated: boolean;
  configFile: string;
  password: string;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = userProcessEnv();
  const managed = {
    XDG_DATA_HOME: args.paths.dataHome,
    XDG_STATE_HOME: args.paths.stateHome,
    XDG_CACHE_HOME: args.paths.cacheHome,
    ...(args.isolated ? { XDG_CONFIG_HOME: args.paths.configHome, OPENCODE_DISABLE_PROJECT_CONFIG: "1" } : {}),
    OPENCODE_CONFIG: args.configFile,
    OPENCODE_SERVER_PASSWORD: args.password,
    ...pinnedToolSelfUpdateEnv("opencode"),
    [ADE_OPENCODE_MANAGED_ENV]: "1",
    [ADE_OPENCODE_OWNER_PID_ENV]: String(process.pid),
  };
  // userProcessEnv returns a plain object. Windows folds case when spawning
  // the child, so remove every spelling before setting the managed values.
  const integration = args.nativeIntegration?.trim().toLowerCase() ?? "";
  const remove = new Set([
    ...Object.keys(managed),
    "OPENCODE_DB", "OPENCODE_PASSWORD", "OPENCODE_API_KEY", "OPENCODE_GO_API_KEY",
    ...(args.isolated ? ["OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT"] : []),
    ...(nativeAccountEnvKeys.get(integration) ?? []),
  ]);
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (remove.has(name) || (integration === "google-vertex-anthropic" && name.startsWith("VERTEX_REGION_CLAUDE_"))) {
      delete env[key];
    }
  }
  Object.assign(env, managed);
  // OpenCode's Claude Agent provider runs Claude Code. Point it at this
  // machine's pinned copy unless the person named one; with none downloaded
  // yet it looks on PATH as it would on its own.
  if (!env.OPENCODE_CLAUDE_PATH?.trim()) {
    const claude = resolveClaudeCodeExecutable({ env });
    if (claude.source !== "fallback-command" && claude.path) env.OPENCODE_CLAUDE_PATH = claude.path;
  }
  return env;
}

function buildOpenCodeServeLaunchSpec(args: OpenCodeServerLaunchArgs): OpenCodeServeLaunchSpec {
  const executable = resolveOpenCodeBinaryPath();
  if (!executable) {
    throw pinnedToolNotReadyError("opencode", "OpenCode");
  }
  const serveArgs = ["serve", "--hostname=127.0.0.1", `--port=${args.port}`];
  // Only shim through cmd.exe when the resolved target actually needs it (a
  // `.cmd`/`.bat` shim, or an extensionless file), matching
  // {@link shouldUseWindowsCmdWrapper}. The bundled runtime is a real `.exe`, so
  // wrapping it would add a cmd.exe parent that owns the server; when that
  // parent died without its tree, the surviving `opencode.exe` carried no
  // managed markers on its command line and orphan recovery could not reap it.
  if (process.platform === "win32" && shouldUseWindowsCmdWrapper(executable)) {
    const serveCmdLine = [executable, ...serveArgs].map(quoteWindowsCmdArg).join(" ");
    const assignments = [
      `set ${quoteWindowsCmdArg(`${ADE_OPENCODE_MANAGED_ENV}=1`)}`,
      `set ${quoteWindowsCmdArg(`${ADE_OPENCODE_OWNER_PID_ENV}=${process.pid}`)}`,
    ];
    const cmdLine = `${assignments.join("&&")}&&${serveCmdLine}`;
    const invocation = resolveWindowsCmdLineInvocation(cmdLine, args.env);
    return {
      executable: invocation.command,
      args: invocation.args,
      env: args.env,
      useShell: false,
      windowsVerbatimArguments: true,
      wrapped: true,
    };
  }
  return {
    executable,
    args: serveArgs,
    env: args.env,
    useShell: false,
    windowsVerbatimArguments: false,
    wrapped: false,
  };
}

/** `server listening on http://127.0.0.1:<port>` (2.0); older builds prefixed `opencode`. */
function parseOpenCodeServerListenUrl(line: string): string | null {
  const normalized = line.trim();
  if (!/\bserver\s+listening\b/i.test(normalized)) return null;
  const match = normalized.match(/\bon\s+(https?:\/\/[^\s]+)/i)
    ?? normalized.match(/\b(https?:\/\/[^\s]+)/i);
  return match?.[1] ?? null;
}

async function launchOpenCodeServer(args: OpenCodeServerLaunchArgs): Promise<OpenCodeServerInstance> {
  const launchSpec = buildOpenCodeServeLaunchSpec(args);
  const options = {
    env: withDaexEnvAliases({ ...launchSpec.env }),
    windowsVerbatimArguments: launchSpec.windowsVerbatimArguments,
  };
  // Windows process creation can block the Brain for seconds, even for a native .exe.
  // Keep cmd shims synchronous. Windows normally ends a non-detached child
  // with its parent, but the listener behind cmd can outlive it. Record the
  // wrapper PID before an immediate quit can interrupt the worker handoff.
  const proc = !launchSpec.wrapped && offThreadSpawnEnabled()
    ? spawnOffThread(launchSpec.executable, launchSpec.args, options)
    : spawn(launchSpec.executable, launchSpec.args, {
        ...options,
        stdio: ["ignore", "pipe", "pipe"],
        // Own a POSIX process group so stopping OpenCode ends its descendants too.
        detached: process.platform !== "win32",
        windowsHide: true,
        shell: launchSpec.useShell,
      });
  // Hold the install even while the worker is waiting for Windows to return a PID.
  const releaseInstall = holdToolInstalls([launchSpec.executable]);
  const registerProcess = () => {
    if (!proc.pid) return;
    activeManagedPids.add(proc.pid);
    const configFile = launchSpec.env.OPENCODE_CONFIG;
    writeManagedServerRecord({
      pid: proc.pid,
      port: args.port,
      ownerPid: process.pid,
      startedAt: Date.now(),
      ...(configFile ? { configFile } : {}),
    });
  };
  if (proc instanceof OffThreadChild) proc.once("spawn", registerProcess);
  else registerProcess();

  let output = "";
  let resolved = false;
  let handedOver = false;
  let trackedListenerPid: number | null = null;
  const exited = new Promise<void>((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) resolve();
    else proc.once("exit", () => resolve());
  });
  let finishWorker: (() => void) | undefined;
  if (proc instanceof OffThreadChild) {
    workerServers.set(proc, new Promise<void>((resolve) => { finishWorker = resolve; }));
  }
  const exitHandlers: Array<(error: Error) => void> = [];
  /** Set when the server exits after it started, for a handler added later. */
  let exitError: Error | null = null;

  return await new Promise<OpenCodeServerInstance>((resolve, reject) => {
    // Set once startup ended either way, so a deadline already in flight can't act after it.
    let startupEnded = false;
    let lookupTimer: ReturnType<typeof setTimeout> | null = null;
    let lookupAbort: AbortController | null = null;
    const clearLookup = (): void => {
      if (lookupTimer) {
        clearTimeout(lookupTimer);
        lookupTimer = null;
      }
      lookupAbort?.abort();
      lookupAbort = null;
    };
    const cleanupStartup = (): void => {
      startupEnded = true;
      clearTimeout(timeoutId);
      clearLookup();
      proc.stdout?.off("data", onStdout);
      proc.stderr?.off("data", onStderr);
      if (!(proc instanceof OffThreadChild)) proc.off("error", onError);
    };

    const completeStart = (url: string, listenerPid: number | null): void => {
      if (startupEnded) return;
      cleanupStartup();
      handedOver = true;
      if (listenerPid != null) {
        trackedListenerPid = listenerPid;
        activeManagedPids.add(listenerPid);
      }
      resolve({
        url,
        pid: listenerPid,
        close() {
          terminateOpenCodeServerProcesses(proc, listenerPid);
          // Leave the registry record until the child actually exits so an
          // incomplete async Windows tree-kill can still be reaped on next boot.
          if (proc.pid && (proc.exitCode !== null || proc.signalCode !== null)) {
            removeManagedServerRecord(proc.pid);
          }
        },
        onExit(handler) {
          if (exitError) {
            const error = exitError;
            queueMicrotask(() => handler(error));
            return;
          }
          exitHandlers.push(handler);
        },
      });
    };

    // A failed attempt keeps the config file: the port-conflict retry launches
    // with the same one, and startEntry removes it when every attempt fails.
    const fail = (error: Error): void => {
      cleanupStartup();
      stopChildProcess(proc);
      if (proc.pid && (proc.exitCode !== null || proc.signalCode !== null)) {
        removeManagedServerRecord(proc.pid, { keepConfig: true });
      }
      reject(error);
    };

    const timedOut = (): void => {
      // A worker can still deliver a PID during cleanup. Record only what we observed at the deadline.
      let stage: LaunchStage = "unknown";
      if (proc instanceof OffThreadChild) stage = proc.pid ? "worker_started" : "worker_pending";
      else if (proc.pid) stage = launchSpec.wrapped ? "wrapper_started" : "direct_started";
      fail(new OpenCodeStartTimeoutError(args.startTimeoutMs, output, exited, stage, resolved));
    };
    // After a frozen event loop the deadline timer runs before the poll phase
    // reads the pipe, so a server that printed its listen line during the
    // freeze would lose to it. One I/O turn first lets that line land.
    const timeoutId = setTimeout(() => {
      setImmediate(() => {
        if (startupEnded || resolved) return;
        timedOut();
      });
    }, args.startTimeoutMs);

    const onStdout = (chunk: Buffer): void => {
      if (resolved) return;
      output += chunk.toString();
      // Only complete lines: a chunk can end inside the URL, and a cut-off
      // port would resolve the start with the wrong address.
      const lines = output.split("\n");
      lines.pop();
      for (const line of lines) {
        const url = parseOpenCodeServerListenUrl(line);
        if (!url) continue;
        resolved = true;
        // The server is already listening: disarm the start deadline so a slow
        // listener-PID lookup can never kill a healthy server.
        clearTimeout(timeoutId);
        proc.stdout?.off("data", onStdout);
        proc.stderr?.off("data", onStderr);
        // Keep draining the pipes: a full stdout buffer blocks the server.
        proc.stdout?.resume();
        proc.stderr?.resume();
        // Direct native spawns (packaged opencode.exe on Windows, native
        // binaries on macOS/Linux) already own the listener PID in `proc.pid`;
        // only a Windows wrapper shim (`.cmd`/`.bat`) needs a child lookup.
        if (!launchSpec.wrapped) {
          completeStart(url, proc.pid ?? null);
          return;
        }
        lookupAbort = new AbortController();
        lookupTimer = setTimeout(() => {
          lookupAbort?.abort();
          completeStart(url, proc.pid ?? null);
        }, LISTENER_LOOKUP_GRACE_MS);
        lookupTimer.unref?.();
        void resolveOpenCodeListenerPidAsync(args.port, { signal: lookupAbort.signal })
          .catch(() => null)
          .then((found) => {
            completeStart(url, found ?? proc.pid ?? null);
          });
        return;
      }
    };

    const onStderr = (chunk: Buffer): void => {
      if (resolved) return;
      output += chunk.toString();
    };

    const clearProcess = () => {
      if (proc instanceof OffThreadChild) {
        workerServers.delete(proc);
        finishWorker?.();
      }
      releaseInstall();
      if (proc.pid) activeManagedPids.delete(proc.pid);
      if (trackedListenerPid != null) activeManagedPids.delete(trackedListenerPid);
    };
    const notifyExit = (error: Error) => {
      if (exitError) return;
      exitError = error;
      for (const handler of exitHandlers.splice(0)) handler(error);
    };
    proc.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      clearProcess();
      if (proc.pid) removeManagedServerRecord(proc.pid, { keepConfig: !handedOver });
      if (!handedOver) {
        cleanupStartup();
        // Windows taskkill can report a numeric exit without a signal.
        if (exiting && proc instanceof OffThreadChild && proc.killed) {
          reject(markExpected(new OpenCodeLaunchError({ kind: "unknown", message: "OpenCode is shutting down." }), "environment"));
          return;
        }
        let message = `Server exited with code ${code}`;
        if (output.trim()) message += `\nServer output: ${output}`;
        reject(new Error(message));
        return;
      }
      notifyExit(new Error(`OpenCode server exited (code ${code ?? "null"}, signal ${signal ?? "none"}).`));
    });

    const onError = (error: Error): void => {
      // Losing the worker can end the proxy without an exit event, even after
      // handoff. Invalidate the lease but keep the on-disk record for recovery.
      clearProcess();
      if (handedOver) {
        notifyExit(error);
        return;
      }
      cleanupStartup();
      reject(error);
    };

    proc.stdout?.on("data", onStdout);
    proc.stderr?.on("data", onStderr);
    proc.on("error", onError);
  });
}

async function launchOpenCodeServerWithRetry(
  env: NodeJS.ProcessEnv,
  logger?: Logger | null,
): Promise<OpenCodeServerInstance> {
  const binaryPath = resolveOpenCodeBinaryPath();
  let portConflicts = 0;
  let slowStartRetried = false;
  let firstTimeoutStage: LaunchStage | undefined;
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const port = await findAvailablePort();
    // Shutdown can start during a download, port allocation or retry.
    if (exiting) throw markExpected(new Error("OpenCode is shutting down."), "environment");
    protectedLaunchPorts.add(port);
    const startTimeoutMs = slowStartRetried ? OPEN_CODE_SERVER_SLOW_START_TIMEOUT_MS : OPEN_CODE_SERVER_START_TIMEOUT_MS;
    try {
      return await launchOpenCodeServer({ port, env, startTimeoutMs });
    } catch (error) {
      protectedLaunchPorts.delete(port);
      if (error instanceof OpenCodeStartTimeoutError) {
        logger?.warn("opencode.server_start_timeout", {
          port,
          timeoutMs: startTimeoutMs,
          willRetry: !slowStartRetried,
          sawListenLine: error.sawListenLine,
          outputChars: error.outputChars,
          output: error.outputTail || null,
        });
        // One longer try, not a failed turn: the slow start is almost always the machine, not OpenCode.
        if (!slowStartRetried) {
          firstTimeoutStage = error.stage;
          slowStartRetried = true;
          // The stopped server may still hold OpenCode's database: let it go first, briefly.
          let exitWaitTimer: ReturnType<typeof setTimeout> | null = null;
          await Promise.race([
            error.exited,
            new Promise<void>((resolve) => {
              exitWaitTimer = setTimeout(resolve, TIMED_OUT_SERVER_EXIT_WAIT_MS);
              exitWaitTimer.unref?.();
            }),
          ]);
          if (exitWaitTimer) clearTimeout(exitWaitTimer);
          continue;
        }
      }
      // A port taken meanwhile gets a fresh one, a few times; anything else ends the start.
      if (!isPortConflict(error) || ++portConflicts >= PORT_RETRY_ATTEMPTS) {
        const launchError = toOpenCodeLaunchError(error, { port, binaryPath });
        // Report actionable launch defects once here: detached chat sends and
        // background probes swallow errors without hitting RPC/IPC capture,
        // while `markReportedToSentry` prevents duplicate issues on RPC/IPC hops.
        if (!expectedErrorKind(launchError)) {
          captureError(launchError, {
            tags: {
              area: "opencode",
              "opencode.diagnostic": launchError.diagnostic.kind,
              ...(error instanceof OpenCodeStartTimeoutError && launchError.diagnostic.kind === "launch-timeout"
                ? { "opencode.first_timeout_stage": firstTimeoutStage, "opencode.final_timeout_stage": error.stage }
                : {}),
              platform: process.platform,
            },
            extra: {
              port,
              attempts,
              slowStartRetried,
              portConflicts,
              ...(error instanceof OpenCodeStartTimeoutError
                ? { sawListenLine: error.sawListenLine, outputChars: error.outputChars }
                : {}),
            },
            fingerprint: ["opencode", "server_launch", launchError.diagnostic.kind, process.platform],
          });
          if (isSentryActive()) markReportedToSentry(launchError);
        }
        throw launchError;
      }
    }
  }
}

function logServerEvent(
  logger: Pick<Logger, "info"> | null | undefined,
  event: string,
  entry: OpenCodeServerEntry,
  extra: Record<string, unknown> = {},
): void {
  logger?.info(event, {
    profile: entry.key,
    isolated: entry.isolated,
    url: entry.server.url,
    pid: entry.server.pid,
    refCount: entry.refCount,
    ...extra,
  });
}

function clearIdleTimer(entry: OpenCodeServerEntry): void {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
}

/**
 * Mark an entry closed and drop everything that belongs to its process: the
 * idle timer, the event stream, the pool slot, the protected port, and the
 * config file (which holds provider keys). Shared by shutdown and exit.
 */
function detachEntry(entry: OpenCodeServerEntry): void {
  entry.closed = true;
  clearIdleTimer(entry);
  entry.streamAbort?.abort();
  if (serverEntries.get(entry.key) === entry) serverEntries.delete(entry.key);
  unprotectLaunchPortForUrl(entry.server.url);
  removeProfileConfig(entry.configFile);
}

function closeEntry(entry: OpenCodeServerEntry, reason: string, logger?: Logger | null): void {
  if (entry.closed) return;
  detachEntry(entry);
  try {
    entry.server.close();
  } catch {
    // ignore shutdown failures
  }
  logServerEvent(logger, "opencode.server_shutdown", entry, { reason });
}

function scheduleIdleShutdown(entry: OpenCodeServerEntry, logger?: Logger | null): void {
  clearIdleTimer(entry);
  if (entry.refCount > 0 || entry.closed) return;
  const sharedIdleMs = entry.keepWarm ? SHARED_SERVER_IDLE_MS : ONE_OFF_SERVER_IDLE_MS;
  const idleMs = entry.shared ? sharedIdleMs : PROFILE_SERVER_IDLE_MS;
  entry.idleTimer = setTimeout(() => {
    if (entry.refCount > 0) return;
    closeEntry(entry, "idle", logger);
  }, idleMs);
  entry.idleTimer.unref?.();
}

/**
 * The server's one event stream, fanned out to every listener.
 *
 * OpenCode 2.0 subscriptions are live-only and do not reconnect by themselves.
 * The loop resubscribes with backoff and tells listeners about the gap once the
 * new stream is up, so a chat with an open turn can reconcile what it missed.
 */
function ensureEventStream(entry: OpenCodeServerEntry, logger?: Logger | null): void {
  if (entry.streamRunning || entry.closed || entry.listeners.size === 0) return;
  entry.streamRunning = true;
  void (async () => {
    let backoffMs = EVENT_STREAM_RETRY_MIN_MS;
    let hadGap = false;
    let consecutiveStalls = 0;
    let stallStreakSawActivity = false;
    const resetStalls = () => {
      consecutiveStalls = 0;
      stallStreakSawActivity = false;
    };
    try {
      while (!entry.closed && entry.listeners.size > 0) {
        const abort = new AbortController();
        entry.streamAbort = abort;
        let lastActivityAt = Date.now();
        let sawActivity = false;
        let sawConnected = false;
        let stalled = false;
        const watchdog = setInterval(() => {
          if (entry.closed || abort.signal.aborted || entry.listeners.size === 0) {
            clearInterval(watchdog);
            abort.abort();
            return;
          }
          if (Date.now() - lastActivityAt < (sawActivity ? EVENT_STREAM_SILENCE_MS : EVENT_STREAM_FIRST_ACTIVITY_MS)) return;
          clearInterval(watchdog);
          stalled = true;
          consecutiveStalls += 1;
          // Count only stalled attempts. Even a replayed server.connected counts as activity.
          stallStreakSawActivity ||= sawActivity;
          logger?.warn("opencode.event_stream_stalled", {
            profile: entry.key,
            sawActivity,
            consecutiveStalls,
          });
          if (consecutiveStalls >= EVENT_STREAM_STALL_REPORT_THRESHOLD && !entry.reportedStallIssue && !entry.closed && entry.listeners.size > 0) {
            entry.reportedStallIssue = true;
            captureProblem("OpenCode event stream stalled", {
              level: "warning",
              tags: { area: "opencode", platform: process.platform },
              extra: {
                profile: entry.key,
                consecutiveStalls,
                sawActivity,
                stallStreakActivity: stallStreakSawActivity ? "any_observed" : "none_observed",
              },
              fingerprint: ["opencode", "event_stream_stalled", process.platform],
            });
          }
          abort.abort();
        }, EVENT_STREAM_WATCHDOG_TICK_MS);
        watchdog.unref?.();
        const touchActivity = () => {
          sawActivity = true;
          lastActivityAt = Date.now();
        };
        const onActivity = () => {
          touchActivity();
          // Only post-connect traffic (keepalive comments or later frames) proves
          // the stream stayed healthy after reconnect; initial `server.connected`
          // must not reset a silence-stall loop.
          if (sawConnected) resetStalls();
        };
        try {
          for await (const event of entry.client.event.subscribe({ signal: abort.signal, onActivity })) {
            touchActivity();
            if (event.type === "server.connected") {
              sawConnected = true;
              backoffMs = EVENT_STREAM_RETRY_MIN_MS;
              if (hadGap) {
                hadGap = false;
                for (const listener of [...entry.listeners]) {
                  try {
                    listener.onReconnected?.();
                  } catch (error) {
                    logger?.warn("opencode.event_listener_failed", { phase: "reconnected", error: String(error) });
                  }
                }
              }
              continue;
            }
            resetStalls();
            for (const listener of [...entry.listeners]) {
              try {
                listener.onEvent(event);
              } catch (error) {
                logger?.warn("opencode.event_listener_failed", {
                  type: event.type,
                  error: error instanceof Error ? error.message : String(error),
                });
              }
            }
          }
        } catch (error) {
          if (entry.closed || (abort.signal.aborted && !stalled)) break;
          logger?.warn("opencode.event_stream_error", {
            profile: entry.key,
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          clearInterval(watchdog);
        }
        if (entry.closed || entry.listeners.size === 0) break;
        hadGap = true;
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        backoffMs = Math.min(backoffMs * 2, EVENT_STREAM_RETRY_MAX_MS);
      }
    } finally {
      entry.streamRunning = false;
      if (!entry.closed && entry.listeners.size > 0) {
        // A listener joined while the loop was tearing down.
        ensureEventStream(entry, logger);
      }
    }
  })();
}

/**
 * The built-in Console plugin refreshes the active connection at startup,
 * even on an unrelated provider. A saved key overrides the configured key
 * (including "public"), even when inactive if no other row is active.
 * Detach both credential kinds in DAEX's store only, leaving
 * every credential value, active flag and session intact. No upstream revoke.
 */
function isolateConsoleCredentials(paths: OpenCodeIsolationPaths): void {
  const file = path.join(paths.dataHome, "opencode", "opencode.db");
  if (!fs.existsSync(file)) return;
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='credential'").get()) return;
    db.exec(`
      UPDATE credential SET integration_id = 'daex-retired-' || lower(integration_id)
       WHERE lower(integration_id) IN ('opencode', 'opencode-go')
         AND json_valid(value)
         AND json_extract(value, '$.type') IN ('oauth', 'key')
    `);
  } finally {
    db.close();
  }
}

async function startEntry(args: {
  profile: OpenCodeServerProfile;
  config: OpenCodeServerConfig;
  logger?: Logger | null;
}): Promise<OpenCodeServerEntry> {
  // Let fast orphan recovery finish before spawning (avoiding DB lock contention),
  // but never stall server startup behind a slow Windows WMI query: recovery
  // continues in the background while `protectedLaunchPorts` guards this start.
  const recovery = recoverManagedOpenCodeOrphans({ logger: args.logger }).catch(() => undefined);
  let recoveryWaitTimer: ReturnType<typeof setTimeout> | null = null;
  await Promise.race([
    recovery,
    new Promise<void>((resolve) => {
      recoveryWaitTimer = setTimeout(resolve, ORPHAN_RECOVERY_START_WAIT_MS);
      recoveryWaitTimer.unref?.();
    }),
  ]);
  if (recoveryWaitTimer) clearTimeout(recoveryWaitTimer);
  const paths = resolveAdeOpenCodeIsolationPaths();
  ensureOpenCodeIsolationDirs(paths);
  isolateConsoleCredentials(paths);
  const configFile = profileConfigFile(paths, args.profile.key);
  const configJson = JSON.stringify(args.config);
  writeProfileConfig(configFile, configJson);
  const password = randomBytes(24).toString("base64url");
  const env = buildOpenCodeServerEnv({
    paths,
    isolated: args.profile.isolated,
    nativeIntegration: args.profile.nativeIntegration,
    configFile,
    password,
  });
  let server: OpenCodeServerInstance;
  try {
    server = await launchOpenCodeServerWithRetry(env, args.logger);
  } catch (error) {
    removeProfileConfig(configFile);
    throw error;
  }
  const authorization = `Basic ${Buffer.from(`${OPENCODE_BASIC_AUTH_USER}:${password}`).toString("base64")}`;
  const client = OpenCode.make({ baseUrl: server.url, headers: { authorization } });
  const entry: OpenCodeServerEntry = {
    key: args.profile.key,
    isolated: args.profile.isolated,
    shared: args.profile.shared,
    server,
    password,
    client,
    configFile,
    configJson,
    refCount: 0,
    keepWarm: false,
    idleTimer: null,
    closed: false,
    listeners: new Set(),
    streamAbort: null,
    streamRunning: false,
    reportedStallIssue: false,
    startedAt: Date.now(),
    lastUsedAt: Date.now(),
  };
  server.onExit((error) => {
    const wasClosed = entry.closed;
    detachEntry(entry);
    if (wasClosed) return;
    args.logger?.warn("opencode.server_exited", { profile: entry.key, error: error.message });
    for (const listener of [...entry.listeners]) {
      try {
        listener.onServerExit?.(error);
      } catch {
        // A listener failing to react must not stop the others.
      }
    }
  });
  // A new server answers before its model catalog has loaded; a session
  // created with a model in that window races it. `integration.list` stopped
  // waiting for the catalog in 2.2.7; the plugins settling is the signal now.
  await waitForOpenCodeCatalog(client).then((catalog) => {
    if (!catalog.settled) args.logger?.warn("opencode.server_catalog_wait_timed_out", { profile: args.profile.key });
  }, (error: unknown) => {
    args.logger?.warn("opencode.server_catalog_wait_failed", {
      profile: args.profile.key,
      error: error instanceof Error ? error.message : String(error),
    });
  });
  logServerEvent(args.logger, "opencode.server_started", entry);
  return entry;
}

function buildLease(
  entry: OpenCodeServerEntry,
  logger?: Logger | null,
  owner?: { kind: OpenCodeServerOwnerKind; id: string | null },
): OpenCodeServerLease {
  const ownListeners = new Set<OpenCodeEventListener>();
  let activeUses = 0;
  let released = false;
  let stopIfUnused = false;

  // Detach listeners immediately on release, but keep this server's profile
  // alive until the last operation finishes, even for a stop-on-close chat.
  const finishRelease = () => {
    if (!released || activeUses > 0) return;
    entry.refCount = Math.max(0, entry.refCount - 1);
    entry.lastUsedAt = Date.now();
    // Paired with `opencode.server_acquired`: without it, the start of the
    // idle-shutdown countdown is invisible in the logs.
    logServerEvent(logger, "opencode.server_released", entry, {
      ownerKind: owner?.kind ?? null,
      ownerId: owner?.id ?? null,
    });
    if (stopIfUnused && entry.refCount === 0) {
      closeEntry(entry, "released_unused", logger);
      return;
    }
    scheduleIdleShutdown(entry, logger);
  };
  const runWithClient = async <T>(fn: (client: OpenCodeClient) => Promise<T>): Promise<T> => {
    activeUses++;
    try {
      return await fn(entry.client);
    } finally {
      activeUses--;
      finishRelease();
    }
  };
  return {
    key: entry.key,
    url: entry.server.url,
    password: entry.password,
    client: entry.client,
    startedAt: entry.startedAt,
    isAlive: () => !entry.closed,
    withClient: (fn) => released || entry.closed ? null : runWithClient(fn),
    listen(listener) {
      entry.listeners.add(listener);
      ownListeners.add(listener);
      ensureEventStream(entry, logger);
      return () => {
        entry.listeners.delete(listener);
        ownListeners.delete(listener);
        if (entry.listeners.size === 0) entry.streamAbort?.abort();
      };
    },
    updateConfig(config) {
      if (entry.closed) return;
      const json = JSON.stringify(config);
      if (json === entry.configJson) return;
      // Recorded only once written, so a failed write is retried by the next identical config.
      writeProfileConfig(entry.configFile, json);
      entry.configJson = json;
      logServerEvent(logger, "opencode.server_config_updated", entry);
    },
    release(options) {
      if (released) return;
      released = true;
      for (const listener of ownListeners) entry.listeners.delete(listener);
      ownListeners.clear();
      if (entry.listeners.size === 0) entry.streamAbort?.abort();
      stopIfUnused = options?.stopIfUnused === true;
      finishRelease();
    },
  };
}

/**
 * A lease on the server for `profile`, starting it when none runs.
 *
 * A caller's config replaces the profile's config file when it differs, so
 * the running server hot-reloads it. Concurrent first acquires share one launch.
 */
export async function acquireOpenCodeServer(args: {
  /** Required: the shared server is per set of project settings (`sharedOpenCodeProfileFor`). */
  profile: OpenCodeServerProfile;
  /**
   * The profile's config. Omit it to use a running server as it is (a caller
   * that only needs a client); a server started without one gets ADE's
   * defaults until a caller with a config updates it.
   */
  config?: OpenCodeServerConfig;
  /**
   * "replace" (default) writes the caller's config to a running server.
   * "if-starting" uses it only to start one: callers that build a narrower
   * config (inventory, auth, terminal) must not overwrite the chats' fuller one.
   * "providers" replaces only the running config's `providers`: a key change
   * reaches a running server and leaves the chats' skills and agents alone.
   */
  configMode?: "replace" | "if-starting" | "providers";
  /**
   * Work no person is waiting to follow with a chat (a synced sign-in). A
   * server used only by such work stops after `ONE_OFF_SERVER_IDLE_MS`; one
   * that anything else has used keeps its normal idle window.
   */
  oneOff?: boolean;
  ownerKind: OpenCodeServerOwnerKind;
  ownerId?: string | null;
  logger?: Logger | null;
}): Promise<OpenCodeServerLease> {
  const profile = args.profile;
  let entry = serverEntries.get(profile.key);
  if (entry?.closed) {
    serverEntries.delete(profile.key);
    entry = undefined;
  }
  if (!entry) {
    let pending = inFlightEntries.get(profile.key);
    if (!pending) {
      // Terminals and sign-in reach the server without a chat; a machine that
      // never used OpenCode downloads it before the first launch. A live
      // server needs no download, and concurrent starts share this one.
      const download = pinnedToolDownload("opencode");
      pending = (download ?? Promise.resolve()).then(() => startEntry({
        profile,
        config: args.config ?? { share: "disabled", update: "disable", automations: false },
        logger: args.logger,
      })).finally(() => {
        inFlightEntries.delete(profile.key);
      });
      inFlightEntries.set(profile.key, pending);
    }
    entry = await pending;
    // The server can exit while it loads its catalog, or a shutdown can close
    // it; a lease on it would fail on its first request.
    if (entry.closed) throw new Error("The OpenCode server stopped while it was starting. Try again.");
    serverEntries.set(profile.key, entry);
  }
  clearIdleTimer(entry);
  entry.refCount += 1;
  if (!args.oneOff) entry.keepWarm = true;
  entry.lastUsedAt = Date.now();
  const lease = buildLease(entry, args.logger, { kind: args.ownerKind, id: args.ownerId ?? null });
  const configMode = args.configMode ?? "replace";
  try {
    if (args.config && configMode === "replace") lease.updateConfig(args.config);
    if (args.config && configMode === "providers") {
      const running = JSON.parse(entry.configJson) as OpenCodeServerConfig;
      const providers = (args.config as { providers?: unknown }).providers;
      const merged: Record<string, unknown> = { ...running };
      if (providers === undefined) delete merged.providers;
      else merged.providers = providers;
      lease.updateConfig(merged);
    }
  } catch (error) {
    // A failed config write must not leave a lease counted forever: the
    // server would never reach its idle shutdown.
    lease.release();
    throw error;
  }
  logServerEvent(args.logger, "opencode.server_acquired", entry, {
    ownerKind: args.ownerKind,
    ownerId: args.ownerId ?? null,
  });
  return lease;
}

/** The running server for `profile`, if any, without starting one. */
export function peekOpenCodeServerUrl(profile: OpenCodeServerProfile): string | null {
  const entry = serverEntries.get(profile.key);
  return entry && !entry.closed ? entry.server.url : null;
}

function applyApiConnectionProvidersToEntry(
  entry: OpenCodeServerEntry,
  apiConnectionProviders: OpenCodeProviderMap,
  logger?: Pick<Logger, "info" | "warn"> | null,
): boolean {
  if (entry.closed) return false;
  let running: OpenCodeServerConfig;
  try {
    running = JSON.parse(entry.configJson) as OpenCodeServerConfig;
  } catch {
    return false;
  }
  const existingProviders =
    running.providers && typeof running.providers === "object" && !Array.isArray(running.providers)
      ? (running.providers as Record<string, unknown>)
      : {};
  const nextProviders: Record<string, unknown> = {};
  for (const [id, block] of Object.entries(existingProviders)) {
    if (!isOpenCodeApiConnectionProviderId(id)) nextProviders[id] = block;
  }
  for (const [id, block] of Object.entries(apiConnectionProviders)) {
    if (isOpenCodeApiConnectionProviderId(id)) nextProviders[id] = block;
  }
  const nextConfig: Record<string, unknown> = { ...running };
  if (Object.keys(nextProviders).length > 0) nextConfig.providers = nextProviders;
  else delete nextConfig.providers;
  const nextJson = JSON.stringify(nextConfig);
  if (nextJson === entry.configJson) return false;
  writeProfileConfig(entry.configFile, nextJson);
  entry.configJson = nextJson;
  logServerEvent(logger, "opencode.server_config_updated", entry);
  return true;
}

/**
 * Reconcile synced account API connection providers (`daex-<uuid>`) in every
 * running (and in-flight starting) OpenCode server's config file so OpenCode
 * hot-reloads additions, rotations, deletions, withheld changes, and sign-outs
 * without starting any new server or disturbing other providers/agents/MCP.
 */
export function syncRunningOpenCodeServerApiConnections(
  apiConnectionProviders: OpenCodeProviderMap,
  logger?: Pick<Logger, "info" | "warn"> | null,
): number {
  let updated = 0;
  for (const entry of [...serverEntries.values()]) {
    if (entry.closed) continue;
    try {
      if (applyApiConnectionProvidersToEntry(entry, apiConnectionProviders, logger)) updated += 1;
    } catch (error) {
      logger?.warn("opencode.server_api_connections_sync_failed", {
        profile: entry.key,
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  }
  for (const pending of inFlightEntries.values()) {
    void pending.then((entry) => {
      if (entry.closed) return;
      try {
        // Re-read the latest synced providers when the server finishes starting.
        applyApiConnectionProvidersToEntry(entry, getOpenCodeApiConnectionProviders(), logger);
      } catch (error) {
        logger?.warn("opencode.server_api_connections_sync_failed", {
          profile: entry.key,
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    }, () => {});
  }
  return updated;
}

registerApiConnectionServerSync(syncRunningOpenCodeServerApiConnections);

export async function shutdownOpenCodeServers(filter: { key?: string; forExit?: boolean } = {}, logger?: Logger | null): Promise<void> {
  if (filter.forExit && !filter.key) exiting = true;
  for (const entry of [...serverEntries.values()]) {
    if (filter.key && entry.key !== filter.key) continue;
    closeEntry(entry, "shutdown", logger);
  }
  // A server still starting is closed as soon as it is up; otherwise it would
  // outlive this process and wait for the next start's orphan recovery.
  for (const [key, pending] of inFlightEntries) {
    if (filter.key && key !== filter.key) continue;
    void pending.then((entry) => closeEntry(entry, "shutdown", logger), () => {});
  }
  if (filter.key || !workerServers.size) return;

  // process.exit can discard a queued kill. Give the worker one shared
  // deadline to stop the trees by child identity, never by a cached PID.
  // A timeout or worker failure leaves the registry for orphan recovery.
  const pending = [...workerServers];
  for (const [child] of pending) {
    if (!child.killed) stopChildProcess(child);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(pending.map(([, finished]) => finished)),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          resolve();
          captureProblem("OpenCode worker shutdown timed out", {
            level: "warning",
            tags: { area: "opencode", platform: process.platform },
            fingerprint: ["opencode", "worker_shutdown_timeout", process.platform],
            extra: { pendingCount: pending.filter(([child]) => workerServers.has(child)).length },
          });
        }, 1_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const LANE_FOLDER_RELEASE_REQUEST_MS = 5_000;

/**
 * A lane folder is being deleted or reclaimed: make every running server let
 * go of it. A server keeps a location loaded (with file watchers on the folder
 * and its `.agents/skills`) after the chat that used it is gone, and on
 * Windows those handles held a deleted lane's folder for 50 s (live pass 15).
 *
 * A profile server nobody holds is closed: it would idle out a minute later
 * anyway. So is a shared server nobody holds that has the folder loaded. A
 * held server evicts the loaded locations at or under the folder
 * (`debug.location.evict` disposes that location's services; the next use
 * boots them fresh), though OpenCode's skill watcher lingers after it. A
 * server too old to evict, with no holder, is closed instead.
 */
export async function releaseOpenCodeDirectory(
  folder: string,
  logger?: Logger | null,
): Promise<{ evicted: number; closed: number }> {
  const root = path.resolve(folder);
  let evicted = 0;
  let closed = 0;
  await Promise.all([...serverEntries.values()].map(async (entry) => {
    if (entry.closed) return;
    if (!entry.shared && entry.refCount === 0) {
      closeEntry(entry, "lane_folder_released", logger);
      closed += 1;
      return;
    }
    try {
      const signal = AbortSignal.timeout(LANE_FOLDER_RELEASE_REQUEST_MS);
      const loaded = await entry.client.debug.location.list({ signal });
      const inside = loaded.filter((ref) => isPathInside(ref.directory, root));
      if (!inside.length) return;
      // An evict leaves the skill loader's watcher on `.claude/skills` open
      // for 10-15 s on Windows (live pass 16: lane deletes took 18-54 s). A
      // server nobody holds right now is closed instead, which lets go at once;
      // the next title or chat starts it again.
      if (entry.refCount === 0) {
        closeEntry(entry, "lane_folder_released", logger);
        closed += 1;
        return;
      }
      for (const ref of inside) {
        await entry.client.debug.location.evict({ location: { directory: ref.directory } }, { signal });
        evicted += 1;
      }
    } catch (error) {
      logger?.warn("opencode.lane_folder_release_failed", {
        profile: entry.key,
        error: error instanceof Error ? error.message : String(error),
      });
      if (entry.refCount === 0 && !entry.closed) {
        closeEntry(entry, "lane_folder_released", logger);
        closed += 1;
      }
    }
  }));
  if (evicted || closed) logger?.info("opencode.lane_folder_released", { evicted, closed });
  return { evicted, closed };
}

/**
 * Close every server no chat holds now, instead of after its idle window. The
 * brain calls this (through `releaseUnattendedRuntimes`) while no window and no
 * other machine is connected; the next OpenCode chat starts a server again.
 * A server something still holds, or one still starting, is left alone.
 */
export function releaseUnusedOpenCodeServers(logger?: Logger | null): number {
  let closed = 0;
  for (const entry of [...serverEntries.values()]) {
    if (entry.closed || entry.refCount > 0) continue;
    closeEntry(entry, "unattended", logger);
    closed += 1;
  }
  return closed;
}

export function getOpenCodeRuntimeDiagnostics(): {
  servers: OpenCodeRuntimeDiagnosticsEntry[];
  orphanRecovery: OpenCodeOrphanRecoveryResult;
} {
  return {
    servers: [...serverEntries.values()].map((entry) => ({
      key: entry.key,
      url: entry.server.url,
      pid: entry.server.pid,
      isolated: entry.isolated,
      shared: entry.shared,
      refCount: entry.refCount,
      listenerCount: entry.listeners.size,
      startedAt: entry.startedAt,
      lastUsedAt: entry.lastUsedAt,
    })),
    orphanRecovery: lastOpenCodeOrphanRecovery(),
  };
}
