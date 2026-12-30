import { createHash, randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Logger } from "../logging/logger";
import { captureWorkerFailure } from "../../sentry/workerFailures";
import { reportCopilotProblem } from "./copilotSentry";
import { markExpected } from "../../../shared/expectedError";
import { resolveCopilotSdkRuntime } from "../ai/acpExecutables";
import { copilotRuntimeVersion, noteCopilotRuntimeStatus, pinnedToolNotReadyError } from "../ai/pinnedProviderTools";
import { copilotVersionRejectionMessage, detectCopilotVersionRejection } from "../ai/providerVersionRejection";
import { getPinnedToolStatus } from "../../../../../ade-cli/src/services/tools/pinnedTool";
import { pinnedToolSelfUpdateEnv } from "../../../shared/pinnedToolSpawnEnv";
import { terminateChildProcessTree } from "../shared/utils";
import { cursorSdkOwnerPidArg } from "./cursorSdkWorkerGuards";
import { startSdkWorker } from "./sdkWorkerProcess";
import type {
  AgentChatCopilotAutoTier,
  AgentChatCopilotContextTier,
} from "../../../shared/types/chat";
import type {
  CopilotSdkAgentMode,
  CopilotSdkGithubAuth,
  CopilotSlashCommandInfo,
  CopilotSlashCommandResult,
  CopilotSdkSessionConfig,
  CopilotSdkAttachment,
  CopilotSdkImportedMessage,
  CopilotSdkUtilityRequest,
  CopilotSdkWorkerInit,
  CopilotSdkWorkerRequest,
  CopilotSdkWorkerResponse,
} from "./copilotSdkProtocol";
import { COPILOT_PERSON_ATTRIBUTED_WAITERS, COPILOT_SDK_WAITERS, isCopilotAssistedAnswer, isCopilotPersonAnswer, type CopilotSdkWaiterType } from "./copilotSdkProtocol";
import { withCopilotCarriedEnv } from "../providerLogins/providerLoginCopilotEnv";
import { COPILOT_TOKEN_ENV_KEYS } from "../shared/providerConfigHomes";
import { resolveCopilotSessionAuth } from "../ai/copilotAccountAuth";

type Waiter = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  type: string;
  timer?: NodeJS.Timeout;
};

const DEFAULT_COPILOT_INIT_LIMIT_MS = 45_000;
const COPILOT_RPC_TIMEOUT_MS: Partial<Record<CopilotSdkWorkerRequest["type"], number>> = {
  auth: 20_000,
  models: 30_000,
  current_auth: 30_000,
  account_logout: 20_000,
  commands: 15_000,
  set_model: 20_000,
  set_auto_tier: 20_000,
  set_permission_mode: 20_000,
  fork_session: 30_000,
  abort: 10_000,
  disconnect: 10_000,
};
export type CopilotSdkBridge = {
  onEvent: ((chatId: string, event: unknown) => void) | null;
  onWorkerExit: ((chatId: string, error: Error) => void) | null;
  onPermissionRequest: ((chatId: string, waiterId: string, request: unknown) => Promise<unknown>) | null;
  onExitPlanRequest: ((chatId: string, waiterId: string, request: unknown) => Promise<unknown>) | null;
  onUserInputRequest: ((chatId: string, waiterId: string, request: unknown) => Promise<unknown>) | null;
  onMcpAuthRequest: ((chatId: string, waiterId: string, request: unknown) => Promise<unknown>) | null;
  onAutoModeSwitchRequest: ((chatId: string, waiterId: string, request: unknown) => Promise<unknown>) | null;
  onElicitationRequest: ((chatId: string, waiterId: string, request: unknown) => Promise<unknown>) | null;
  /** A shell command's password prompt. The answer it resolves to is a secret: never log it. */
  onShellAuthRequest: ((chatId: string, waiterId: string, request: unknown) => Promise<unknown>) | null;
  /** Runtime requesting initial or refreshed rotating GitHub OAuth token. Never log the answer. */
  onGithubTokenRequest: ((chatId: string, waiterId: string, request: unknown) => Promise<unknown>) | null;
  /** Copilot withdrew that prompt (the command ended or timed out). */
  onShellAuthCancelled: ((chatId: string, waiterId: string) => void) | null;
};
/** The bridge handler that answers each kind of worker request. */
const WAITER_HANDLERS = {
  permission_request: "onPermissionRequest",
  exit_plan_request: "onExitPlanRequest",
  user_input_request: "onUserInputRequest",
  mcp_auth_request: "onMcpAuthRequest",
  auto_mode_switch_request: "onAutoModeSwitchRequest",
  elicitation_request: "onElicitationRequest",
  shell_auth_request: "onShellAuthRequest",
  github_token_request: "onGithubTokenRequest",
} as const satisfies Record<CopilotSdkWaiterType, keyof CopilotSdkBridge>;

export type CopilotSdkPooled = {
  process: ChildProcess;
  bridge: CopilotSdkBridge;
  request<T = unknown>(type: CopilotSdkWorkerRequest["type"], payload?: unknown): Promise<T>;
  openSession(config: CopilotSdkSessionConfig, resume: boolean): Promise<{ sessionId: string; events: unknown[]; permissionMode?: string; permissionError?: string | null; autoModeRecovery?: boolean; mcpApps?: boolean }>;
  send(chatId: string, prompt: string, attachments?: CopilotSdkAttachment[], mode?: "enqueue" | "immediate", agentMode?: CopilotSdkAgentMode, displayPrompt?: string): Promise<unknown>;
  listCommands(chatId: string): Promise<CopilotSlashCommandInfo[]>;
  invokeCommand(chatId: string, name: string, input?: string): Promise<CopilotSlashCommandResult>;
  setModel(chatId: string, model: string, reasoningEffort?: string | null, options?: { contextTier?: AgentChatCopilotContextTier; autoTier?: AgentChatCopilotAutoTier | null; compactionDecision?: "compact" }): Promise<{ needsConfirmation: boolean }>;
  /** A Fusion tier goes through `setFusionTier`, Intelligence through `setAutoTier`. */
  setAutoTier(chatId: string, autoTier: AgentChatCopilotAutoTier | null): Promise<{ status: "unchanged" | "pending"; [key: string]: unknown }>;
  setPermissionMode(chatId: string, permissionMode: string): Promise<{ mode: string; error?: string | null }>;
  forkSession(chatId: string, sessionId: string, options?: { throughEventId?: string; throughMessageText?: string; throughMessageOrdinal?: number }): Promise<string>;
  /** Copilot's quick question on the chat's session: answered from its conversation, kept out of its history. */
  ephemeralQuery(chatId: string, question: string): Promise<{ answer: string }>;
  /** Appends earlier messages to the session's history without a model turn. */
  importConversation(chatId: string, messages: CopilotSdkImportedMessage[]): Promise<void>;
  /** `stopBackground`: also cancel the session's running background agents. `keepQueue`: Copilot keeps its queue. */
  abort(chatId: string, options?: { stopBackground?: boolean; keepQueue?: boolean }): Promise<void>;
  disconnect(chatId: string): Promise<void>;
  utility(args: CopilotSdkUtilityRequest): Promise<unknown>;
  currentAuth(): Promise<unknown>;
  dispose(): void;
};

type PoolEntry = { generation: number; refs: number; pooled: CopilotSdkPooled };
const pools = new Map<string, PoolEntry>();
const pending = new Map<string, Promise<CopilotSdkPooled>>();
let generationCounter = 0;
const moduleDir = typeof __dirname === "string" ? __dirname : path.dirname(fileURLToPath(import.meta.url));
const DISPOSE_GRACE_MS = 4_000;

function resolveWorkerPath(): string {
  const candidates = [
    path.join(moduleDir, "copilotSdkWorker.cjs"),
    path.join(process.cwd(), "dist", "main", "copilotSdkWorker.cjs"),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0]!;
}

/**
 * Copilot refusing to run because the organisation's managed settings require
 * a newer client, in the precise words (required and pinned versions, and that
 * only an ADE update helps); null for every other text. ADE never moves
 * Copilot past its pin: the runtime is paired with @microsoft/copilot-sdk.
 */
export function copilotUpdateRequiredMessage(text: unknown, logger?: Logger): string | null {
  const rejection = detectCopilotVersionRejection(text);
  if (!rejection) return null;
  const pinned = getPinnedToolStatus("copilot");
  logger?.warn("agent_chat.copilot_client_update_required", {
    requiredVersion: rejection.requiredVersion,
    reportedVersion: rejection.reportedVersion,
    pinnedVersion: pinned.version,
  });
  // The pin is the SDK's version (2.0.4); the message names the runtime's.
  return copilotVersionRejectionMessage(rejection, copilotRuntimeVersion());
}

/**
 * A model Copilot will not run for this account, in words that point at the
 * picker; null for every other text. Runtime 1.0.112 says it two ways: at
 * create, when a reasoning effort is set, "Model 'x' does not support
 * reasoning effort configuration. Use models.list …"; at send,
 * `Execution failed: Model "x" is not available.` ADE only sends an effort
 * the model's row lists, so the first means the model is not in the list.
 */
export function copilotModelUnavailableMessage(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const match = text.match(/Model ['"]([^'"]+)['"] (?:does not support reasoning effort configuration|is not available)/);
  if (!match) return null;
  return `Copilot can't use ${match[1]} on this account. Pick another model in the model picker.`;
}

function poolKey(init: CopilotSdkWorkerInit): string {
  const authFingerprint = init.githubAuth?.mode === "token"
    ? `token:${createHash("sha256").update(init.githubAuth.token).digest("hex").slice(0, 16)}`
    : init.githubAuth?.mode === "session_provider"
      ? `provider:${init.githubAuth.accountKey}`
      : init.githubAuth?.mode ?? "logged_in";
  const envFingerprint = createHash("sha256")
    .update(Object.entries(init.baseEnv).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value ?? ""}`).join("\0"))
    .digest("hex");
  return `${init.cliPath}\0${init.baseDirectory}\0${authFingerprint}\0${envFingerprint}`;
}

/** `promise`, or a rejection with `message` once `ms` pass. */
function withinMs<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, limit]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function create(init: CopilotSdkWorkerInit, logger?: Logger, initLimitMs?: number): Promise<CopilotSdkPooled> {
  // The shared SDK orphan sweep reads this marker to distinguish a worker
  // whose owning brain died from one owned by another live ADE instance.
  const child = startSdkWorker({
    worker: "copilot",
    workerPath: resolveWorkerPath,
    argv: [cursorSdkOwnerPidArg(process.pid)],
    cwd: process.cwd(),
    env: { ...init.baseEnv },
  });
  const waiters = new Map<string, Waiter>();
  const errorClosed = () => new Error("Copilot SDK worker IPC channel is closed.");
  const normalizeSendError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));
  const send = (message: CopilotSdkWorkerRequest, onError?: (error: Error) => void): void => {
    if (child.exitCode != null || child.killed || child.connected === false) throw errorClosed();
    child.send(message, (error) => {
      if (error) onError?.(normalizeSendError(error));
    });
  };
  const bridge: CopilotSdkBridge = { onEvent: null, onWorkerExit: null, onPermissionRequest: null, onExitPlanRequest: null, onUserInputRequest: null, onMcpAuthRequest: null, onAutoModeSwitchRequest: null, onElicitationRequest: null, onShellAuthRequest: null, onGithubTokenRequest: null, onShellAuthCancelled: null };
  const rejectAll = (error: Error) => {
    for (const waiter of waiters.values()) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    waiters.clear();
  };
  const pooled: CopilotSdkPooled = {
    process: child,
    bridge,
    request: <T>(type: CopilotSdkWorkerRequest["type"], payload?: unknown) => {
      const requestId = randomUUID();
      return new Promise<T>((resolve, reject) => {
        // An approved conversion can run a full summarization request.
        const converting = type === "set_model" && payload && typeof payload === "object"
          && "compactionDecision" in payload && payload.compactionDecision === "compact";
        const timeoutMs = converting ? 180_000 : COPILOT_RPC_TIMEOUT_MS[type];
        const waiter: Waiter = { resolve: (value) => resolve(value as T), reject, type };
        if (timeoutMs != null) {
          waiter.timer = setTimeout(() => {
            const current = waiters.get(requestId);
            if (!current) return;
            waiters.delete(requestId);
            current.reject(new Error(`Copilot SDK ${type} timed out after ${Math.round(timeoutMs / 1000)}s.`));
          }, timeoutMs);
          waiter.timer.unref?.();
        }
        waiters.set(requestId, waiter);
        const failWaiter = (error: Error) => {
          const current = waiters.get(requestId);
          if (!current) return;
          if (current.timer) clearTimeout(current.timer);
          waiters.delete(requestId);
          current.reject(error);
        };
        try {
          send({ type, requestId, payload } as CopilotSdkWorkerRequest, failWaiter);
        } catch (error) {
          failWaiter(normalizeSendError(error));
        }
      });
    },
    openSession: (config, resume) => pooled.request(resume ? "resume" : "create", config),
    send: (chatId, prompt, attachments, mode, agentMode, displayPrompt) => pooled.request("send", { chatId, prompt, attachments, mode, agentMode, displayPrompt }),
    listCommands: async (chatId) => (await pooled.request<{ commands?: CopilotSlashCommandInfo[] }>("commands", { chatId }))?.commands ?? [],
    invokeCommand: (chatId, name, input) => pooled.request("command", { chatId, name, ...(input ? { input } : {}) }),
    setModel: async (chatId, model, reasoningEffort, options = {}) => pooled.request("set_model", { chatId, model, reasoningEffort, ...options }),
    setAutoTier: (chatId, autoTier) => pooled.request("set_auto_tier", { chatId, autoTier }),
    setPermissionMode: (chatId, permissionMode) => pooled.request("set_permission_mode", { chatId, permissionMode }),
    forkSession: async (chatId, sessionId, options = {}) => pooled.request("fork_session", { chatId, sessionId, ...options }),
    ephemeralQuery: (chatId, question) => pooled.request("ephemeral_query", { chatId, question }),
    importConversation: async (chatId, messages) => { await pooled.request("import_conversation", { chatId, messages }); },
    abort: async (chatId, options) => {
      await pooled.request("abort", {
        chatId,
        ...(options?.stopBackground ? { stopBackground: true } : {}),
        ...(options?.keepQueue ? { keepQueue: true } : {}),
      });
    },
    disconnect: async (chatId) => { await pooled.request("disconnect", { chatId }); },
    utility: (args) => pooled.request("utility", args),
    currentAuth: () => pooled.request("current_auth"),
    dispose: () => {
      rejectAll(new Error("Copilot SDK worker disposed."));
      try { send({ type: "dispose", requestId: randomUUID() }); } catch { /* worker already gone */ }
      const timer = setTimeout(() => {
        // Still running: exited on its own neither by code nor by signal.
        if (child.exitCode == null && child.signalCode == null) terminateChildProcessTree(child, null, 1_500).unref();
      }, DISPOSE_GRACE_MS);
      timer.unref();
    },
  };
  child.stdout?.on("data", (chunk) => { const text = String(chunk).trim(); if (text) logger?.debug("agent_chat.copilot_sdk_worker_stdout", { text }); });
  child.stderr?.on("data", (chunk) => {
    const text = String(chunk).trim();
    if (!text) return;
    logger?.warn("agent_chat.copilot_sdk_worker_stderr", { text });
    copilotUpdateRequiredMessage(text, logger);
  });
  child.on("message", (raw: unknown) => {
    const message = raw as CopilotSdkWorkerResponse;
    if (!message || typeof message !== "object" || !message.type) return;
    if (message.type === "response") {
      const waiter = waiters.get(message.requestId);
      if (!waiter) return;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiters.delete(message.requestId);
      if (message.ok) waiter.resolve(message.result);
      else {
        // A runtime GitHub no longer accepts needs an ADE update, not a bug report.
        const updateRequired = copilotUpdateRequiredMessage(message.error, logger);
        // A model the account cannot use is the person's pick to change, not a bug.
        const modelUnavailable = waiter.type === "create" || waiter.type === "resume" ? copilotModelUnavailableMessage(message.error) : null;
        waiter.reject(updateRequired ? markExpected(new Error(updateRequired), "environment")
          : modelUnavailable ? markExpected(new Error(modelUnavailable), "user")
            : new Error(`Copilot SDK ${waiter.type} failed: ${message.error}`));
      }
      return;
    }
    if (message.type === "event") { bridge.onEvent?.(message.chatId, message.event); return; }
    if (message.type === "shell_auth_cancelled") { bridge.onShellAuthCancelled?.(message.chatId, message.waiterId); return; }
    if (message.type === "log") {
      logger?.[message.level === "error" ? "warn" : message.level]?.(`agent_chat.copilot_sdk_worker_${message.level}`, { message: message.message, detail: message.detail });
      // The worker has no Sentry SDK; its unhandled failures become issues here.
      captureWorkerFailure("copilot", message);
      return;
    }
    const waiter = COPILOT_SDK_WAITERS[message.type];
    const callback = bridge[WAITER_HANDLERS[message.type]];
    const respond = (raw: unknown) => {
      // Only the four prompts Copilot attributes carry a person's label.
      const byPerson = isCopilotPersonAnswer(raw) && COPILOT_PERSON_ATTRIBUTED_WAITERS.has(message.type);
      const assisted = isCopilotAssistedAnswer(raw);
      const answer = isCopilotPersonAnswer(raw) || assisted ? raw.answer : raw;
      pooled.request(waiter.respondType, { waiterId: message.waiterId, [waiter.payloadKey]: answer, ...(byPerson ? { byPerson: true } : {}), ...(assisted ? { assisted: true } : {}) }).catch((error) => logger?.warn("agent_chat.copilot_sdk_callback_failed", { error: error instanceof Error ? error.message : String(error) }));
    };
    void Promise.resolve(callback ? callback(message.chatId, message.waiterId, message.request) : waiter.fallback)
      .then(respond, (error) => {
        // Copilot waits on every request until it gets an answer, so a failed
        // handler still answers, with the fallback that never approves.
        logger?.warn("agent_chat.copilot_sdk_handler_failed", { type: message.type, error: error instanceof Error ? error.message : String(error) });
        reportCopilotProblem("handler_failed", { error, tags: { "copilot.request": message.type } });
        respond(waiter.fallback);
      });
  });
  child.on("error", (error) => rejectAll(error));
  child.on("exit", (code, signal) => {
    const error = new Error(`Copilot SDK worker exited (${code ?? signal ?? "unknown"}).`);
    rejectAll(error);
    for (const [key, entry] of pools) if (entry.pooled === pooled) pools.delete(key);
    const chatId = typeof init.baseEnv.ADE_CHAT_SESSION_ID === "string" ? init.baseEnv.ADE_CHAT_SESSION_ID : null;
    if (chatId) bridge.onWorkerExit?.(chatId, error);
  });
  // A caller with a limit (the sign-in check) must not leave a worker whose
  // runtime never answers running: past the limit it is disposed, and the
  // dispose kills it after its grace.
  // The worker's init answers with the runtime's `getStatus` ({ version: "1.0.117", ... }).
  const initialized = pooled.request("init", init).then((status) => {
    noteCopilotRuntimeStatus(status);
    return status;
  });
  const effectiveInitLimitMs = initLimitMs ?? DEFAULT_COPILOT_INIT_LIMIT_MS;
  try {
    await withinMs(
      initialized,
      effectiveInitLimitMs,
      `The Copilot runtime did not start in ${Math.round(effectiveInitLimitMs / 1000)} seconds.`,
    );
  }
  catch (error) { pooled.dispose(); throw error; }
  return pooled;
}

type CopilotAccountCall = { env: NodeJS.ProcessEnv; baseDirectory: string; logger?: Logger };

/**
 * The account Copilot signs in with here, the one its chats use, without
 * opening a chat session: `account.getCurrentAuth`, whose `copilotUser` is
 * GitHub's Copilot user record (plan, quota snapshots, reset date). A runtime
 * reads that record once, when it signs in, and keeps it on disk for the next
 * one. So this drops the saved record and starts its own runtime: an open
 * chat's would answer with the quota from when the chat started.
 */
export async function readCopilotCurrentAuth(args: CopilotAccountCall): Promise<unknown> {
  const cliPath = installedCopilotRuntime(args.env);
  await fs.promises.rm(path.join(copilotCacheHome(args.env), "copilot-user-cache.json"), { force: true }).catch(() => undefined);
  const githubAuth = await resolveDefaultPoolGithubAuth(args.env);
  const pooled = await create(copilotRuntimeInit({ cliPath, baseDirectory: args.baseDirectory, baseEnv: args.env, githubAuth }), args.logger);
  try {
    return await pooled.currentAuth();
  } finally {
    pooled.dispose();
  }
}

/** Copilot's own cache folder (its `copilotCacheHome`). The record in it says it is safe to delete. */
function copilotCacheHome(env: NodeJS.ProcessEnv): string {
  if (env.COPILOT_CACHE_HOME) return env.COPILOT_CACHE_HOME;
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Caches", "copilot");
  const base = (process.platform === "win32" ? env.LOCALAPPDATA : env.XDG_CACHE_HOME) || path.join(os.homedir(), ".cache");
  return path.join(base, "copilot");
}

function installedCopilotRuntime(env: NodeJS.ProcessEnv): string {
  const executable = resolveCopilotSdkRuntime({ env });
  if (executable.source === "fallback-command") throw pinnedToolNotReadyError("copilot", "the Copilot runtime");
  return executable.path;
}

async function resolveDefaultPoolGithubAuth(baseEnv: NodeJS.ProcessEnv): Promise<CopilotSdkGithubAuth> {
  if (baseEnv.COPILOT_PROVIDER_BASE_URL?.trim()) return { mode: "none" };
  try {
    const resolved = await resolveCopilotSessionAuth({ env: baseEnv });
    if (resolved.kind === "oauth") {
      const tok = await resolved.acquireToken();
      return { mode: "token", token: tok.accessToken };
    }
    if (resolved.kind === "pat") return { mode: "token", token: resolved.token };
  } catch {
    // Fall back to logged-in check so status probes report cleanly rather than throwing.
  }
  return { mode: "logged_in" };
}

/**
 * The runtime gets this env; ADE's pinned copy must not update itself.
 */
function copilotRuntimeInit(args: { cliPath: string; baseDirectory: string; baseEnv: NodeJS.ProcessEnv; githubAuth?: CopilotSdkGithubAuth }): CopilotSdkWorkerInit {
  const customRoute = Boolean(args.baseEnv.COPILOT_PROVIDER_BASE_URL?.trim());
  const githubAuth = customRoute ? { mode: "none" as const } : args.githubAuth;
  const baseEnv = { ...(customRoute ? args.baseEnv : withCopilotCarriedEnv(args.baseEnv)), ...pinnedToolSelfUpdateEnv("copilot") };
  if (customRoute) {
    // Keep native credentials out of both the worker process and its spawned CLI.
    for (const name of Object.keys(baseEnv)) {
      if (COPILOT_TOKEN_ENV_KEYS.some(key => key === name.toUpperCase())) delete baseEnv[name];
    }
  }
  return {
    cliPath: args.cliPath,
    baseDirectory: args.baseDirectory,
    baseEnv,
    ...(githubAuth ? { githubAuth } : {}),
  };
}

/**
 * Copilot's own logout of one saved account: its token leaves this computer's
 * keychain and Copilot's config. GitHub keeps the token valid, and the GitHub
 * CLI's login is not touched.
 */
export async function signOutCopilotLogin({ host, login, ...args }: CopilotAccountCall & { host: string; login: string }): Promise<void> {
  const acquired = await acquireCopilotSdkConnection({
    cliPath: installedCopilotRuntime(args.env),
    baseDirectory: args.baseDirectory,
    baseEnv: args.env,
    logger: args.logger,
  });
  try {
    await acquired.pooled.request("account_logout", { host, login });
  } finally {
    releaseCopilotSdkConnection(acquired.poolKey, acquired.generation);
  }
}

/**
 * A worker can still be used. A child killed by a signal keeps `exitCode`
 * null, so the exit code alone reads a dead worker as live.
 */
export function isCopilotSdkWorkerLive(child: ChildProcess): boolean {
  // `killed` is set as soon as ADE sends a signal, before the child has exited.
  return child.exitCode == null && child.signalCode == null && !child.killed && child.connected;
}

export async function acquireCopilotSdkConnection(args: {
  cliPath: string;
  baseDirectory: string;
  baseEnv: NodeJS.ProcessEnv;
  githubAuth?: CopilotSdkGithubAuth;
  logger?: Logger;
  /** Dispose a new worker whose runtime has not answered `init` by then. */
  initLimitMs?: number;
}): Promise<{ pooled: CopilotSdkPooled; generation: number; poolKey: string }> {
  const githubAuth = args.githubAuth ?? await resolveDefaultPoolGithubAuth(args.baseEnv);
  const init = copilotRuntimeInit({ ...args, githubAuth });
  const key = poolKey(init);
  for (let staleInitRetries = 0; ; staleInitRetries += 1) {
    const active = pools.get(key);
    if (active && isCopilotSdkWorkerLive(active.pooled.process)) {
      active.refs += 1;
      return { pooled: active.pooled, generation: active.generation, poolKey: key };
    }
    if (active) {
      // Not usable, but its process may still be running (an IPC channel can
      // close first), so release it rather than orphan it and its CLI.
      pools.delete(key);
      active.pooled.dispose();
    }
    let promise = pending.get(key);
    if (!promise) {
      promise = create(init, args.logger, args.initLimitMs).finally(() => pending.delete(key));
      pending.set(key, promise);
    }
    const pooled = await promise;
    let entry = pools.get(key);
    const live = isCopilotSdkWorkerLive(pooled.process);
    if (!live) {
      pooled.dispose();
      if (staleInitRetries >= 2) throw new Error("Copilot SDK worker initialization did not settle after retries.");
      continue;
    }
    if (!entry || entry.pooled !== pooled) {
      entry = { pooled, generation: ++generationCounter, refs: 0 };
      pools.set(key, entry);
    }
    entry.refs += 1;
    return { pooled: entry.pooled, generation: entry.generation, poolKey: key };
  }
}

export function releaseCopilotSdkConnection(poolKey: string, generation: number): void {
  const entry = pools.get(poolKey);
  if (!entry || entry.generation !== generation) return;
  entry.refs = Math.max(0, entry.refs - 1);
  if (entry.refs === 0) { pools.delete(poolKey); entry.pooled.dispose(); }
}

/** Dispose every pooled Copilot SDK worker (called on app/brain shutdown). */
export function disposeAllCopilotSdkConnections(): void {
  const entries = [...pools.values()];
  pools.clear();
  for (const entry of entries) {
    entry.pooled.dispose();
  }
}

