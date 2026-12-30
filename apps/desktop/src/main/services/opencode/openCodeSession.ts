import fs from "node:fs";
import { adeEnvNameFor, withDaexEnvAliases } from "../../../shared/envAliases";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { pinnedToolDownload } from "../../../../../ade-cli/src/services/tools/onDemand";
import type { OpenCodeClient, OpenCodeEvent } from "@opencode/client";
import { resolveOpenCodeFastEffortSelection, type ModelDescriptor } from "../../../shared/modelRegistry";
import { resolveUserOpenCodeDataRoot } from "../../../shared/opencodeDataHome";
import type { Logger } from "../logging/logger";
import { ADE_OPENCODE_LAUNCH_ENV } from "../../../shared/cliLaunch";
import { resolveOpenCodeBinaryPath } from "./openCodeBinaryManager";
import { pinnedToolNotReadyError } from "../ai/pinnedProviderTools";
import { readOpenCodeDb } from "./openCodeCredentials";
import { ensureOpenCodeApiConnectionsForLaunch } from "./openCodeApiConnections";
import {
  buildOpenCodeConfig,
  openCodeProfileFor,
  resolveOpenCodeModelRef,
  type BuildOpenCodeConfigArgs,
  type OpenCodeAgentProfile,
  type OpenCodePermissionRule,
  sharedOpenCodeProfileFor,
} from "./openCodeConfig";
import { acquireOpenCodeServer, type OpenCodeServerLease, type OpenCodeServerOwnerKind } from "./openCodeServer";
import { resolveOpenCodeLaunchBinding } from "./openCodeLaunchBinding";
import { BRAND } from "../../../shared/brand";

/**
 * OpenCode 2.0 sessions as ADE uses them: create or resume a chat session on
 * the right server, attach ADE's per-session context, send prompts, and run
 * one-shot helper prompts.
 */

/** A file part of an OpenCode prompt. */
export type OpenCodePromptFile = { uri: string; name?: string };

export type OpenCodeModelRef = { providerID: string; id: string; variant?: string };

export function sameOpenCodeModelRef(a: OpenCodeModelRef | null | undefined, b: OpenCodeModelRef): boolean {
  return Boolean(a && a.providerID === b.providerID && a.id === b.id && (a.variant ?? null) === (b.variant ?? null));
}

/**
 * Marks a session an ADE chat owns. A terminal's `--continue` picks the newest
 * session in its directory, and a chat's session there must never be taken:
 * the terminal would change its agent and rules under the chat.
 */
const ADE_CHAT_SESSION_METADATA = { adeSurface: "chat" } as const;

export function isAdeChatOpenCodeSession(info: { metadata?: Record<string, unknown> }): boolean {
  return info.metadata?.adeSurface === ADE_CHAT_SESSION_METADATA.adeSurface;
}

type OpenCodeRule = { action: string; resource: string; effect: string };

function sameRules(a: readonly OpenCodeRule[] | undefined, b: readonly OpenCodeRule[]): boolean {
  const flat = (rules: readonly OpenCodeRule[]) => JSON.stringify(rules.map((rule) => [rule.action, rule.resource, rule.effect]));
  return flat(a ?? []) === flat(b);
}

/** The user's configured `default_agent` (the last config layer that sets one), else OpenCode's `build`. */
async function openCodeDefaultAgent(client: OpenCodeClient, directory: string | undefined): Promise<string> {
  // A failed read must be retried before switching away from the saved agent.
  const entries = await client.config.get(directory ? { location: { directory } } : undefined);
  let agent = "build";
  for (const entry of entries) {
    const value = entry.type === "document" ? entry.info.default_agent?.trim() : undefined;
    if (value && !value.startsWith("ade-")) agent = value;
  }
  return agent;
}

/**
 * Bring a session to the agent, model, and session rules ADE wants, judged
 * against what the server reports, not a cache: something else (another ADE
 * surface, the user in a TUI) may have changed them. `agent: null` keeps the
 * session's own agent (`config-toml`).
 */
export async function applyOpenCodeSessionMode(
  client: OpenCodeClient,
  current: {
    id: string;
    agent?: string;
    model?: OpenCodeModelRef;
    permissions?: readonly OpenCodeRule[];
    location?: { directory?: string };
  },
  mode: { agent: OpenCodeAgentProfile | null; model?: OpenCodeModelRef; rules?: readonly OpenCodePermissionRule[] | null },
): Promise<void> {
  if (mode.agent && current.agent !== mode.agent) {
    await client.session.switchAgent({ sessionID: current.id, agent: mode.agent });
  } else if (!mode.agent && current.agent?.startsWith("ade-")) {
    // `config-toml` means the user's own configuration: a session left on an
    // ADE agent (full-auto allows everything) must go back to their default.
    await client.session.switchAgent({
      sessionID: current.id,
      agent: await openCodeDefaultAgent(client, current.location?.directory),
    });
  }
  if (mode.model && !sameOpenCodeModelRef(current.model, mode.model)) {
    await client.session.switchModel({ sessionID: current.id, model: mode.model });
  }
  if (mode.rules && !sameRules(current.permissions, mode.rules)) {
    await client.session.update({ sessionID: current.id, permissions: [...mode.rules] });
  }
}

export type OpenCodeSessionHandle = {
  lease: OpenCodeServerLease;
  client: OpenCodeClient;
  sessionId: string;
  directory: string;
  initialTitle: string | null;
  /** The session existed before this start (a reopened chat). */
  resumed: boolean;
  /** `keepServer` keeps a `stopServerOnClose` server for its idle window. */
  close(options?: { keepServer?: boolean }): void;
};

/** Instruction-entry key for ADE's per-session context. */
export const OPENCODE_ADE_INSTRUCTION_KEY = "ade";

/**
 * A chat whose OpenCode session lives in the user's personal store. OpenCode
 * 2.0 migrates any v1 store it opens in place, so ADE never opens that one: the
 * chat stays readable in ADE and cannot take new turns.
 */
export class OpenCodeSessionInPersonalStoreError extends Error {
  constructor(readonly sessionId: string) {
    super(
      `This chat's OpenCode history is in your personal OpenCode store, which ${BRAND.NAME} no longer opens. `
      + "Its transcript stays readable here; start a new chat to continue the work.",
    );
    this.name = "OpenCodeSessionInPersonalStoreError";
  }
}

/** Recovery needs the original thread. Only the caller can offer a context fork. */
export class OpenCodeResumeUnavailableError extends Error {
  constructor(readonly sessionId: string | null = null) {
    super(
      "The original OpenCode session is unavailable on this computer. "
      + "Fork with context to continue in a new chat. Your original chat stays intact.",
    );
    this.name = "OpenCodeResumeUnavailableError";
  }
}

export function isOpenCodeTaggedError(error: unknown, tag: string): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { _tag?: unknown; name?: unknown };
  return record._tag === tag || record.name === tag;
}

/** Only a matching provider error proves a particular rewind point is gone. */
export function isMissingOpenCodeMessage(error: unknown, sessionId: string, messageId: string): boolean {
  if (!isOpenCodeTaggedError(error, "MessageNotFoundError")) return false;
  const missing = error as { sessionID?: unknown; messageID?: unknown };
  return missing.sessionID === sessionId && missing.messageID === messageId;
}

export function isOpenCodeNotFoundError(error: unknown): boolean {
  return isOpenCodeTaggedError(error, "SessionNotFoundError");
}

/**
 * Download ADE's pinned OpenCode when this machine never used it, then require
 * a binary. `onDownload` runs only when this call waits for that download.
 */
export async function ensureOpenCodeAvailable(onDownload?: () => void): Promise<void> {
  const download = pinnedToolDownload("opencode");
  if (download) {
    onDownload?.();
    await download;
  }
  if (!resolveOpenCodeBinaryPath()) {
    throw pinnedToolNotReadyError("opencode", "OpenCode");
  }
}

/** Whether the user's personal (v1) OpenCode store holds this session id. Read-only. */
function personalStoreHasSession(sessionId: string): boolean {
  const root = resolveUserOpenCodeDataRoot();
  if (!root) return false;
  return readOpenCodeDb(path.join(root, "opencode.db"), false, (db) => {
    for (const table of ["session", "session_v2"]) {
      try {
        const row = db.prepare(`SELECT 1 AS hit FROM ${table} WHERE id = ? LIMIT 1`).get(sessionId) as { hit?: number } | undefined;
        if (row?.hit) return true;
      } catch {
        // The table does not exist in this store's schema.
      }
    }
    return false;
  });
}

/**
 * Local files as OpenCode prompt file parts. A path that is gone from disk
 * cannot be sent as a file part, so it is left out; the caller names every
 * attachment in the prompt text.
 */
export function openCodePromptFiles(filePaths: readonly string[]): OpenCodePromptFile[] {
  return filePaths
    .filter((filePath) => Boolean(filePath) && fs.existsSync(filePath))
    .map((filePath) => ({ uri: pathToFileURL(filePath).toString(), name: path.basename(filePath) }));
}

/** Keys that must never reach an agent's shell commands. */
const SESSION_ENV_EXCLUDED = new Set(["OPENCODE_SERVER_PASSWORD", "OPENCODE_PASSWORD", "OPENCODE_API_KEY", "OPENCODE_GO_API_KEY", ADE_OPENCODE_LAUNCH_ENV]);

/**
 * An environment as the variables OpenCode runs a session's shell commands
 * with: string values only, and never the server password or ADE's launch
 * intent.
 */
export function openCodeSessionEnvironment(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || SESSION_ENV_EXCLUDED.has(adeEnvNameFor(key) ?? key)) continue;
    out[key] = value;
  }
  // Every ADE_X the session's commands get also as DAEX_X (envAliases.ts).
  // DAEX-WINDOW: drop the alias calls here when envAliases.ts goes.
  return withDaexEnvAliases(out);
}

/**
 * Attach ADE's context to a session: the instruction entry (part of the real
 * system prompt; a later change reaches the model at the next step) and the
 * shell environment its commands run with.
 */
export async function applyOpenCodeSessionContext(
  handle: Pick<OpenCodeSessionHandle, "client" | "sessionId">,
  context: { instructions?: string | null; environment?: Record<string, string> | null },
): Promise<void> {
  const instructions = context.instructions?.trim();
  if (instructions) {
    await handle.client.experimental.session.instructions.entry.put({
      sessionID: handle.sessionId,
      key: OPENCODE_ADE_INSTRUCTION_KEY,
      value: instructions,
    });
  }
  if (context.environment && Object.keys(context.environment).length) {
    await handle.client.session.environment({ sessionID: handle.sessionId, variables: context.environment });
  }
}

/** Only a session.get miss for the requested ID permits the usual fresh start.
 * A later failure updating the session must leave its pointer available for retry. */
export async function lookupOpenCodeChatSession(client: OpenCodeClient, sessionId: string) {
  let existing;
  try {
    existing = await client.session.get({ sessionID: sessionId });
  } catch (error) {
    if (!isOpenCodeNotFoundError(error)) throw error;
    const missingId = (error as { sessionID?: unknown }).sessionID;
    if (missingId !== undefined && missingId !== sessionId) throw error;
    if (personalStoreHasSession(sessionId)) throw new OpenCodeSessionInPersonalStoreError(sessionId);
    return null;
  }
  if (existing?.id !== sessionId) throw new Error("OpenCode returned an unexpected session. Try again.");
  return existing;
}

export async function startOpenCodeChatSession(args: {
  config: BuildOpenCodeConfigArgs;
  directory: string;
  /** ADE's agent for the mode; null (`config-toml`) keeps a reopened session's own agent. */
  agent: OpenCodeAgentProfile | null;
  model: OpenCodeModelRef;
  /**
   * Session-level rules. A child session inherits its parent's rules, while
   * agent rules stop at the agent, so these keep a subagent inside ADE's mode.
   */
  permissions?: readonly OpenCodePermissionRule[] | null;
  title?: string | null;
  /** The chat's persisted OpenCode session id, when it has one. */
  sessionId?: string | null;
  /** Require the original native session when recovering an existing chat. */
  requireExistingSession?: boolean;
  instructions?: string | null;
  environment?: Record<string, string> | null;
  ownerKind?: OpenCodeServerOwnerKind;
  ownerId?: string | null;
  /**
   * The config holds keys or addresses that end with this runtime, so no
   * later acquire can match its profile: close stops the server at once,
   * unless it is called with `keepServer`.
   */
  stopServerOnClose?: boolean;
  logger?: Logger | null;
  /** Runs when the start waits for OpenCode to reach this machine. */
  onDownload?: () => void;
}): Promise<OpenCodeSessionHandle> {
  const persisted = args.sessionId?.trim();
  if (args.requireExistingSession && !persisted) throw new OpenCodeResumeUnavailableError();
  await ensureOpenCodeAvailable(args.onDownload);
  await ensureOpenCodeApiConnectionsForLaunch(args.model, args.logger);
  const lease = await acquireOpenCodeServer({
    profile: openCodeProfileFor({
      projectConfig: args.config.projectConfig,
      isolated: args.config.isolated,
      personal: args.config.personal,
      mcpServers: args.config.mcpServers,
      presetProviders: args.config.presetProviders,
      nativeAccount: args.config.nativeAccount,
    }),
    config: buildOpenCodeConfig(args.config),
    ownerKind: args.ownerKind ?? "chat",
    ownerId: args.ownerId ?? null,
    logger: args.logger,
  });
  const client = lease.client;
  const releaseLease = (options?: { keepServer?: boolean }) =>
    lease.release({ stopIfUnused: args.stopServerOnClose === true && !options?.keepServer });
  const handleFor = (sessionId: string, title: string | null | undefined, resumed: boolean): OpenCodeSessionHandle => ({
    lease,
    client,
    sessionId,
    directory: args.directory,
    initialTitle: title?.trim() || null,
    resumed,
    close: releaseLease,
  });

  try {
    if (persisted) {
      const existing = await lookupOpenCodeChatSession(client, persisted);
      if (existing) {
        const handle = handleFor(existing.id, existing.title, true);
        // Sessions from before the marker, forks, and imports open here; mark
        // them so a terminal's `--continue` never takes them.
        if (!isAdeChatOpenCodeSession(existing)) {
          await client.session.update({
            sessionID: existing.id,
            metadata: { ...existing.metadata, ...ADE_CHAT_SESSION_METADATA },
          });
        }
        // The saved session keeps the agent and model of its last turn; bring
        // it to what ADE shows now.
        await applyOpenCodeSessionMode(client, existing, { agent: args.agent, model: args.model, rules: args.permissions });
        await applyOpenCodeSessionContext(handle, args);
        return handle;
      }
      if (args.requireExistingSession) throw new OpenCodeResumeUnavailableError(persisted);
      args.logger?.warn("opencode.session_recreated_missing", { sessionId: persisted });
    }
    const title = args.title?.trim();
    const created = await client.session.create({
      location: { directory: args.directory },
      // `config-toml` has no ADE agent: the session starts on the user's own
      // default agent, as a terminal does.
      ...(args.agent ? { agent: args.agent } : {}),
      model: args.model,
      metadata: ADE_CHAT_SESSION_METADATA,
      ...(args.permissions ? { permissions: args.permissions } : {}),
      ...(title ? { title } : {}),
    });
    const handle = handleFor(created.id, created.title, false);
    await applyOpenCodeSessionContext(handle, args);
    return handle;
  } catch (error) {
    releaseLease();
    throw error;
  }
}

/** Text of the last assistant message in a session, answer text only. */
async function readLastAssistantText(client: OpenCodeClient, sessionId: string): Promise<{
  text: string;
  inputTokens: number | null;
  outputTokens: number | null;
}> {
  const page = await client.message.list({ sessionID: sessionId, limit: 20, order: "desc", type: "assistant" });
  for (const message of page.data) {
    if (message.type !== "assistant") continue;
    const text = message.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("")
      .trim();
    if (!text) continue;
    return {
      text,
      inputTokens: message.tokens?.input ?? null,
      outputTokens: message.tokens?.output ?? null,
    };
  }
  return { text: "", inputTokens: null, outputTokens: null };
}

/**
 * Why a helper session failed, as OpenCode recorded it on the reply (`: 429
 * RateLimitError: …`), or "" when it recorded nothing. Helper failures on
 * OpenCode's free models came back as a bare "OpenCode prompt failed." within
 * 100 ms of the chat's own turn (live pass 19), which named no cause. The
 * status code also lets naming treat a quota or sign-in failure as the
 * provider's (`isProviderLevelNamingFailure`).
 */
async function readLastAssistantFailure(client: OpenCodeClient, sessionId: string): Promise<string> {
  try {
    const page = await client.message.list({ sessionID: sessionId, limit: 5, order: "desc", type: "assistant" });
    for (const message of page.data) {
      const error = (message as { error?: { type?: string; message?: string; status?: number } }).error;
      if (!error) continue;
      const detail = [
        typeof error.status === "number" ? String(error.status) : null,
        error.type?.trim() || null,
      ].filter(Boolean).join(" ");
      const text = error.message?.replace(/\s+/gu, " ").trim().slice(0, 300) ?? "";
      const reason = [detail, text].filter(Boolean).join(": ");
      if (reason) return `: ${reason}`;
    }
  } catch {
    // The reason is a courtesy; the failure stands without it.
  }
  return "";
}

function helperModelRef(descriptor: ModelDescriptor, reasoningEffort: string | null | undefined): OpenCodeModelRef {
  const base = resolveOpenCodeModelRef(descriptor);
  const { variant } = resolveOpenCodeFastEffortSelection(descriptor, { fastMode: false, reasoningEffort });
  return variant ? { ...base, variant } : base;
}

/**
 * One-shot helper prompt (titles, lane names, summaries): an ephemeral session
 * on the shared server under the `ade-helper` agent, deleted afterwards so it
 * leaves no history. The helper denies every side-effecting action, and any ask
 * that still arrives is rejected at once — there is no UI to answer it.
 */
export async function runOpenCodeTextPrompt(args: {
  config: BuildOpenCodeConfigArgs;
  directory: string;
  modelDescriptor: ModelDescriptor;
  /** Sent as the model's effort variant; ignored when the model has no such tier. */
  reasoningEffort?: string | null;
  prompt: string;
  system?: string;
  agent?: OpenCodeAgentProfile;
  signal?: AbortSignal;
  logger?: Logger | null;
}): Promise<{ text: string; inputTokens: number | null; outputTokens: number | null }> {
  await ensureOpenCodeAvailable();
  // A first-use download can take minutes; a caller that gave up meanwhile
  // gets no session and no prompt.
  if (args.signal?.aborted) throw new Error("OpenCode prompt aborted.");
  const targetModel = helperModelRef(args.modelDescriptor, args.reasoningEffort);
  const binding = await resolveOpenCodeLaunchBinding({
    model: targetModel, pin: {}, sessionId: "helper", forNewSession: true,
  });
  await ensureOpenCodeApiConnectionsForLaunch(targetModel, args.logger);
  if (args.signal?.aborted) throw new Error("OpenCode prompt aborted.");
  const lease = await acquireOpenCodeServer({
    profile: binding ? openCodeProfileFor({ projectConfig: args.config.projectConfig, presetProviders: binding, isolated: true })
      : sharedOpenCodeProfileFor(args.config.projectConfig),
    config: buildOpenCodeConfig(binding ? { ...args.config, presetProviders: binding, isolated: true } : args.config),
    // A running shared server keeps the chats' fuller config (skills, local
    // models); a helper prompt only seeds a server that is starting.
    configMode: "if-starting",
    ownerKind: "oneshot",
    logger: args.logger,
  });
  const client = lease.client;
  let sessionId: string | null = null;
  const stopListening = lease.listen({
    onEvent(event: OpenCodeEvent) {
      if (event.type !== "permission.asked" || !sessionId || event.data.sessionID !== sessionId) return;
      void client.permission.reply({ sessionID: sessionId, requestID: event.data.id, decision: "reject" }).catch(() => {});
    },
  });
  const onAbort = (): void => {
    if (sessionId) void client.session.interrupt({ sessionID: sessionId }).catch(() => {});
  };
  args.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const created = await client.session.create({
      location: { directory: args.directory },
      agent: args.agent ?? "ade-helper",
      model: targetModel,
    });
    sessionId = created.id;
    await applyOpenCodeSessionContext({ client, sessionId }, { instructions: args.system });
    await client.session.prompt({
      sessionID: sessionId,
      text: args.prompt,
    });
    await client.experimental.session.wait({ sessionID: sessionId }, args.signal ? { signal: args.signal } : undefined);
    if (args.signal?.aborted) throw new Error("OpenCode prompt aborted.");
    const info = await client.session.get({ sessionID: sessionId });
    if (info.outcome === "failed") {
      throw new Error(`OpenCode prompt failed${await readLastAssistantFailure(client, sessionId)}.`);
    }
    return await readLastAssistantText(client, sessionId);
  } finally {
    args.signal?.removeEventListener("abort", onAbort);
    stopListening();
    if (sessionId) await client.session.remove({ sessionID: sessionId }).catch(() => {});
    lease.release();
  }
}
