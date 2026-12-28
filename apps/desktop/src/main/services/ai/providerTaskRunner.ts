import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentPermissionMode } from "./agentExecutor";
import type { DetectedAuth } from "./authDetector";
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";
import { resolveClaudeCodeExecutable } from "./claudeCodeExecutable";
import { claudeFallForwardNotice, handleClaudeVersionRejection } from "./claudeFallForward";
import { resolveClaudeCliModel } from "./claudeModelUtils";
import { claudeReplacedModelFallback } from "../../../shared/claudeCliModels";
import { resolveCodexExecutable } from "./codexExecutable";
import { codexPersonReviewerArgs } from "./codexPersonReviewer";
import { codexFallForwardNotice, handleCodexVersionRejection } from "./codexFallForward";
import {
  detectClaudeVersionRejectionInMessage,
  detectClaudeVersionRejectionInOutput,
  detectCodexVersionRejectionInOutput,
  type ClaudeVersionRejection,
} from "./providerVersionRejection";
import { requirePinnedProviderExecutable } from "./pinnedProviderTools";
import { CODEX_NO_UPDATE_CHECK_ARGS, codexLinuxShellArgs, codexSandboxCliArgs, providerSelfUpdateEnv } from "../../../shared/pinnedToolSpawnEnv";
import { resolveCopilotSdkRuntime } from "./acpExecutables";
import { getApiKey } from "./apiKeyStore";
import { parseStructuredOutput } from "./utils";
import { runOpenCodeTextPrompt } from "../opencode/openCodeSession";
import { HELPER_RUN_FOLDERS } from "../shared/helperRunFolders";
import { userProcessEnv } from "../shared/hostRuntimeEnv";

import { assertCursorSdkSupportedOnThisPlatform } from "./cursorSdkLoader";
import { runCursorSdkLocalPrompt } from "../chat/cursorSdkPool";
import { resolveCursorSdkModelSelectionParams } from "../chat/cursorModelSelection";
import { claudeBackgroundUtilityEnv, claudeBackgroundUtilityFlags, codexStandardSpeedFlags } from "../../../shared/backgroundUtilityModel";
import { codexDisableConfiguredMcpArgs } from "../mcp/codexMcpOff";
import { openProviderTaskMcpOff } from "../mcp/providerTaskMcpOff";
import {
  claudeRuntimeEffortFlags,
  codexReasoningEffortFlags,
  resolveCodexCliModelForLaunch,
} from "../../../shared/cliLaunch";
import { resolveCliProviderForModel } from "../../../shared/modelRegistry";
import type { Item } from "@muse-code/sdk/dist/src/msp.js";
import { isMuseKnownNotification, startPinnedMuseHost } from "../chat/museSdkHost";
import { museAccessServeArgs } from "../chat/museSessionSupport";
import { addUsage, museCompletionUsage, type MuseTurnUsage } from "../chat/museSdkEventMapper";
import { acquireCopilotSdkConnection, releaseCopilotSdkConnection } from "../chat/copilotSdkPool";
import { copilotConfigHome } from "../shared/providerConfigHomes";
import {
  appendStructuredOutputInstruction,
  describeCliFailure,
  resolveTaskReasoningEffort,
  runCommand,
  type ProviderTaskRunnerArgs,
  type ProviderTaskRunnerResult,
  type SpawnResult,
} from "./providerTaskCommon";
import {
  rejectUnsupportedAcpTaskImages,
  runAntigravityTask,
  runDevinTask,
  runDroidTask,
  runGrokTask,
  runKimiTask,
  runPiTask,
  runQwenTask,
} from "./pinnedCliTaskRunners";
import { BRAND } from "../../../shared/brand";
import { extractClaudeCliUsage, extractCodexExecUsage } from "./cliUsage";

export type { ProviderTaskRunnerArgs, ProviderTaskRunnerResult } from "./providerTaskCommon";
export { extractCodexExecUsage } from "./cliUsage";

/** The last agent message in `codex exec --json` output, for a run that wrote no last-message file. */
function extractCodexExecFinalMessage(jsonl: string): string | null {
  let text: string | null = null;
  for (const line of jsonl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const event = JSON.parse(trimmed) as Record<string, unknown>;
      if (event.type !== "item.completed") continue;
      const item = event.item && typeof event.item === "object" ? event.item as Record<string, unknown> : null;
      if (item?.type === "agent_message" && typeof item.text === "string") text = item.text;
    } catch {
      continue;
    }
  }
  return text;
}


/**
 * What failed a `codex exec --json` run: its last top-level `turn.failed` or
 * `error` event. stderr can hold only Codex's own warnings then. A warning in
 * the events is an `error` item, so it never counts, and neither does the
 * "Reconnecting..." Codex reports before each retry.
 */
function extractCodexExecError(jsonl: string): string | null {
  let message: string | null = null;
  for (const line of jsonl.split(/\r?\n/)) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as { type?: unknown; message?: unknown; error?: { message?: unknown } | null };
      const text = event.type === "error" ? event.message : event.type === "turn.failed" ? event.error?.message : null;
      if (typeof text === "string" && text.trim() && !text.startsWith("Reconnecting...")) message = text.trim();
    } catch {
      continue;
    }
  }
  return message;
}

function isSchemaRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function nullableSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const next = { ...schema };
  const type = next.type;
  if (Array.isArray(type)) {
    next.type = type.includes("null") ? type : [...type, "null"];
  } else if (typeof type === "string") {
    next.type = type === "null" ? type : [type, "null"];
  } else if (!("anyOf" in next) && !("oneOf" in next)) {
    next.type = ["null"];
  }

  if (Array.isArray(next.enum) && !next.enum.includes(null)) {
    next.enum = [...next.enum, null];
  }
  return next;
}

function strictifyJsonSchema(value: unknown, optionalProperty: boolean): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => strictifyJsonSchema(entry, false));
  }
  if (!isSchemaRecord(value)) return value;

  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "properties" || key === "items" || key === "anyOf" || key === "oneOf" || key === "allOf") continue;
    next[key] = strictifyJsonSchema(entry, false);
  }

  if (isSchemaRecord(value.properties)) {
    const originalRequired = new Set(
      Array.isArray(value.required)
        ? value.required.filter((entry): entry is string => typeof entry === "string")
        : [],
    );
    const properties: Record<string, unknown> = {};
    for (const [propertyName, propertySchema] of Object.entries(value.properties)) {
      properties[propertyName] = strictifyJsonSchema(propertySchema, !originalRequired.has(propertyName));
    }
    next.properties = properties;
    next.required = Object.keys(properties);
    next.additionalProperties = false;
  }

  if (value.items !== undefined) {
    next.items = strictifyJsonSchema(value.items, false);
  }
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    if (Array.isArray(value[key])) {
      next[key] = value[key].map((entry) => strictifyJsonSchema(entry, false));
    }
  }

  const isObjectSchema = next.type === "object"
    || (Array.isArray(next.type) && next.type.includes("object"))
    || isSchemaRecord(next.properties);
  if (isObjectSchema && next.additionalProperties !== false) {
    next.additionalProperties = false;
  }

  return optionalProperty ? nullableSchema(next) : next;
}

export function makeCodexCompatibleJsonSchema(schema: unknown): unknown {
  return strictifyJsonSchema(schema, false);
}

function buildClaudePermissionMode(mode: AgentPermissionMode | undefined): string {
  if (mode === "full-auto") return "bypassPermissions";
  if (mode === "edit") return "acceptEdits";
  return "plan";
}

function buildCodexSandbox(mode: AgentPermissionMode | undefined): "read-only" | "workspace-write" | "danger-full-access" {
  if (mode === "full-auto") return "danger-full-access";
  if (mode === "edit") return "workspace-write";
  return "read-only";
}

/**
 * The message Claude reports for a failed print-mode run. With
 * `--output-format json` an API failure (a 429 usage limit, an auth error)
 * arrives on stdout as `{"is_error":true,"result":"...","api_error_status":429}`
 * with an empty stderr, so the exit code alone hides the cause.
 */
function extractClaudeError(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed.is_error !== true) return null;
    const errors = Array.isArray(parsed.errors)
      ? parsed.errors.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0 && !entry.trim().startsWith("[ede_diagnostic]"))
      : [];
    const message = typeof parsed.result === "string" && parsed.result.trim()
      ? parsed.result.trim()
      : errors.length > 0
        ? errors.join("; ").trim()
        : "Claude reported an error";
    const status = typeof parsed.api_error_status === "number" ? parsed.api_error_status : null;
    return status ? `${message} (HTTP ${status})` : message;
  } catch {
    return null;
  }
}

/** Anthropic refusing the run's Claude Code as too old: the JSON result, or the exit and its output. */
function claudeTaskVersionRejection(result: SpawnResult): ClaudeVersionRejection | null {
  const trimmed = result.stdout.trim();
  if (trimmed.startsWith("{")) {
    try {
      const rejection = detectClaudeVersionRejectionInMessage(JSON.parse(trimmed));
      if (rejection) return rejection;
    } catch {
      // Not a JSON result; read it as text below.
    }
  }
  return detectClaudeVersionRejectionInOutput(result);
}

function extractClaudeText(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed.result === "string") {
      return parsed.result.trim();
    }
    if (parsed.result != null) {
      return JSON.stringify(parsed.result);
    }
  } catch {
    // Fall back to raw output.
  }
  return trimmed;
}

async function runClaudeTask(args: ProviderTaskRunnerArgs): Promise<ProviderTaskRunnerResult> {
  const prompt = appendStructuredOutputInstruction(args.prompt, args.jsonSchema);
  const sessionId = args.sessionId?.trim() || null;
  const backgroundUtility = args.backgroundUtility === true;
  const cliModel = resolveClaudeCliModel(args.descriptor.providerModelId);
  // As in chats: an account that can't run a 5.6 model gets the 5.5 it replaced.
  const fallbackModel = claudeReplacedModelFallback(cliModel);
  const cliArgs = [
    "--model",
    cliModel,
    ...(fallbackModel ? ["--fallback-model", fallbackModel] : []),
    "--output-format",
    // Always JSON: the result's `usage` is the only place the CLI reports
    // what the call spent, and `extractClaudeText` reads its `result`.
    "json",
    "--permission-mode",
    // With no tools there is nothing to permit; plan mode would only swap models.
    backgroundUtility ? "default" : buildClaudePermissionMode(args.permissionMode),
  ];
  if (backgroundUtility) cliArgs.push(...claudeBackgroundUtilityFlags());

  if (args.system?.trim()) {
    cliArgs.push("--system-prompt", args.system.trim());
  }
  if (args.jsonSchema && !backgroundUtility) {
    cliArgs.push("--json-schema", JSON.stringify(args.jsonSchema));
  }
  if (args.descriptor.capabilities?.reasoning !== false) {
    cliArgs.push(...claudeRuntimeEffortFlags(resolveTaskReasoningEffort(args)));
  }
  if (sessionId) {
    cliArgs.push("--session-id", sessionId);
  } else {
    cliArgs.push("--no-session-persistence");
  }
  cliArgs.push("-p");

  const baseEnv: NodeJS.ProcessEnv = {
    ...userProcessEnv(),
    ...providerSelfUpdateEnv("claude"),
    ...args.accountEnv,
    ...(backgroundUtility ? claudeBackgroundUtilityEnv() : {}),
  };
  // A new Cloud computer can have the CLI before the person has signed in.
  // Let naming try its next provider without starting a print-mode login.
  if (backgroundUtility && isAdeCloudComputer() && !args.accountEnv?.CLAUDE_CONFIG_DIR
    && !baseEnv.ANTHROPIC_API_KEY && !baseEnv.ANTHROPIC_AUTH_TOKEN && !baseEnv.ANTHROPIC_BASE_URL
    && !baseEnv.CLAUDE_CODE_OAUTH_TOKEN && !baseEnv.CLAUDE_CODE_USE_BEDROCK && !baseEnv.CLAUDE_CODE_USE_VERTEX
    && args.auth?.some((entry) => entry.type === "cli-subscription" && entry.cli === "claude" && entry.verified && !entry.authenticated)) {
    throw new Error("Claude Code is not logged in on this computer.");
  }
  const resolved = await requirePinnedProviderExecutable("claude", () => resolveClaudeCodeExecutable());
  const run = (command: string) => runCommand({
    command,
    argv: cliArgs,
    cwd: args.cwd,
    timeoutMs: args.timeoutMs,
    stdinText: prompt,
    baseEnv,
  });
  let result = await run(resolved.path);
  const versionRejection = claudeTaskVersionRejection(result);
  if (versionRejection) {
    // Anthropic refused this build as too old. Once ADE has moved to the
    // newest build the task runs again there, once: a refusal ran nothing,
    // except that an API refusal may have opened the named session already.
    const outcome = await handleClaudeVersionRejection({ rejection: versionRejection, rejected: resolved });
    const rerun = outcome.switched && (versionRejection.signal !== "api_min_version" || !sessionId);
    if (!rerun) {
      throw new Error(`Claude failed: ${versionRejection.message} ${claudeFallForwardNotice(outcome, { after: "retry" })}`);
    }
    result = await run(resolveClaudeCodeExecutable().path);
  }
  const reportedError = extractClaudeError(result.stdout);
  if (reportedError) {
    throw new Error(`Claude failed: ${reportedError}`);
  }
  if (result.exitCode !== 0) {
    throw new Error(describeCliFailure("Claude", result));
  }
  const text = extractClaudeText(result.stdout);
  const usage = extractClaudeCliUsage(result.stdout);
  return {
    text,
    structuredOutput: args.jsonSchema ? parseStructuredOutput(text) : null,
    sessionId,
    ...(usage ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } : {}),
  };
}

/**
 * An empty folder for Codex and OpenCode background helpers, so no project
 * instructions or skills load and no lane folder is held. Made once per process.
 */
let backgroundUtilityDirPath: string | null = null;
function backgroundUtilityDir(): string {
  if (backgroundUtilityDirPath && fs.existsSync(backgroundUtilityDirPath)) return backgroundUtilityDirPath;
  backgroundUtilityDirPath = fs.mkdtempSync(path.join(os.tmpdir(), HELPER_RUN_FOLDERS.codexHelper));
  return backgroundUtilityDirPath;
}

async function runCodexTask(args: ProviderTaskRunnerArgs): Promise<ProviderTaskRunnerResult> {
  const codexJsonSchema = args.jsonSchema ? makeCodexCompatibleJsonSchema(args.jsonSchema) : undefined;
  const prompt = appendStructuredOutputInstruction(args.prompt, codexJsonSchema);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-codex-task-"));
  const outPath = path.join(tmpDir, "out.txt");
  const cliArgs = [
    "exec",
    ...CODEX_NO_UPDATE_CHECK_ARGS,
    ...codexLinuxShellArgs(process.platform),
    "--color",
    "never",
    ...codexSandboxCliArgs(buildCodexSandbox(args.permissionMode)),
    ...codexPersonReviewerArgs({ ...userProcessEnv(), ...args.accountEnv }),
    "--cd",
    // A background helper (a title, a status line) gets every word it needs in
    // its prompt; in the lane, Codex would also send the lane's AGENTS.md.
    args.backgroundUtility ? backgroundUtilityDir() : args.cwd,
    "--skip-git-repo-check",
    // JSONL events on stdout, so `turn.completed`'s usage can be recorded.
    // The answer itself still comes from `--output-last-message`.
    "--json",
    "--output-last-message",
    outPath,
  ];

  // Without these the CLI silently runs whatever ~/.codex/config.toml defaults
  // to, so every ADE model/effort selection on the Codex path was inert.
  const codexModel = resolveCodexCliModelForLaunch(args.descriptor.providerModelId);
  if (codexModel) {
    cliArgs.push("--model", codexModel);
  }
  cliArgs.push(...codexReasoningEffortFlags(resolveTaskReasoningEffort(args)));
  if (args.backgroundUtility) cliArgs.push(...codexStandardSpeedFlags(), ...codexDisableConfiguredMcpArgs({ ...process.env, ...args.accountEnv }, args.cwd));

  if (args.permissionMode === "full-auto") {
    cliArgs.push("--dangerously-bypass-approvals-and-sandbox");
  } else {
    cliArgs.push("--ephemeral");
  }

  if (codexJsonSchema) {
    const schemaPath = path.join(tmpDir, "schema.json");
    fs.writeFileSync(schemaPath, JSON.stringify(codexJsonSchema, null, 2), "utf8");
    cliArgs.push("--output-schema", schemaPath);
  }
  for (const imagePath of args.imagePaths ?? []) {
    cliArgs.push("--image", imagePath);
  }

  cliArgs.push("-");
  const combinedPrompt = args.system?.trim()
    ? `${args.system.trim()}\n\n${prompt}`
    : prompt;

  let resolved: ReturnType<typeof resolveCodexExecutable>;
  try {
    resolved = await requirePinnedProviderExecutable("codex", () => resolveCodexExecutable());
  } catch (error) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw error;
  }
  try {
    const run = (command: string) => runCommand({
      command,
      argv: cliArgs,
      cwd: args.cwd,
      timeoutMs: args.timeoutMs,
      stdinText: combinedPrompt,
      env: args.accountEnv,
    });
    let result = await run(resolved.path);
    const versionRejection = detectCodexVersionRejectionInOutput({ ...result, requestedModel: codexModel });
    if (versionRejection) {
      // OpenAI refused the model for this Codex. A refused request ran
      // nothing, so once ADE has moved to a newer Codex that OpenAI accepts
      // for it, the task runs again there, once.
      const outcome = await handleCodexVersionRejection({
        rejection: versionRejection,
        rejected: resolved,
        accountEnv: { ...userProcessEnv(), ...args.accountEnv },
      });
      if (!outcome.switched) {
        throw new Error(`Codex failed: ${versionRejection.message} ${codexFallForwardNotice(outcome, { after: "retry" })}`);
      }
      result = await run(resolveCodexExecutable().path);
    }
    const output = fs.existsSync(outPath)
      ? fs.readFileSync(outPath, "utf8").trim()
      : (extractCodexExecFinalMessage(result.stdout) ?? result.stdout).trim();
    if (result.exitCode !== 0) {
      const reportedError = extractCodexExecError(result.stdout);
      throw new Error(reportedError ? `Codex failed: ${reportedError}` : describeCliFailure("Codex", result));
    }
    const usage = extractCodexExecUsage(result.stdout);
    return {
      text: output,
      structuredOutput: args.jsonSchema ? parseStructuredOutput(output) : null,
      sessionId: null,
      ...(usage ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } : {}),
      ...(args.imagePaths?.length ? { imagesSent: true } : {}),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Run a one-off Cursor task on the same forked SDK worker pool every other
 * Cursor feature uses.
 *
 * Every Cursor one-off runs on the pooled worker: it gets worker isolation, the
 * sandbox-unsupported fallback, agent retries, trimmed setting sources, a
 * throwaway state root, and an agent that is closed instead of leaked. Never
 * call `Agent.create` in the host process.
 *
 * A one-shot is a tool-less text task, so it always runs under the pool's fixed
 * `CURSOR_SDK_ONESHOT_POLICY` and `args.permissionMode` decides nothing here.
 *
 * `args.sessionId` is deliberately ignored here. It exists for the Claude
 * branch's `--session-id`, no caller feeds a previous Cursor agent id back in,
 * and a one-shot must not resume a conversation.
 */
async function runCursorTask(args: ProviderTaskRunnerArgs): Promise<ProviderTaskRunnerResult> {
  const prompt = appendStructuredOutputInstruction(args.prompt, args.jsonSchema);
  const combinedPrompt = args.system?.trim()
    ? `${args.system.trim()}\n\n${prompt}`
    : prompt;
  const apiKey = args.auth?.find(
    (entry): entry is Extract<DetectedAuth, { type: "api-key" }> =>
      entry.type === "api-key" && entry.provider === "cursor",
  )?.key?.trim() || getApiKey("cursor")?.trim();
  if (!apiKey) {
    throw new Error("Cursor tasks require a Cursor API key. Add one in Settings > Providers.");
  }
  // The pool forks a worker before it can report an unsupported platform, so
  // keep the win32-arm64 blocker on the near side of the fork.
  assertCursorSdkSupportedOnThisPlatform();
  // Standard speed and lowest reasoning effort for background tasks. The
  // in-memory catalog maps them to the model's own parameters; a model without
  // them (or no catalog loaded yet) sends nothing, and a chat name never waits
  // on a catalog fetch.
  const effort = resolveTaskReasoningEffort(args);
  const modelParams = args.backgroundUtility || effort
    ? resolveCursorSdkModelSelectionParams({
      modelSdkId: args.descriptor.providerModelId,
      ...(effort ? { reasoningEffort: effort } : {}),
      ...(args.backgroundUtility ? { serviceTier: "standard" } : {}),
    })
    : undefined;
  const result = await runCursorSdkLocalPrompt({
    projectRoot: args.cwd,
    workspacePath: args.cwd,
    apiKey,
    modelSdkId: args.descriptor.providerModelId,
    ...(modelParams?.length ? { modelParams } : {}),
    promptText: combinedPrompt,
    feature: args.feature,
    timeoutMs: args.timeoutMs ?? 120_000,
  });
  return {
    text: result.text,
    structuredOutput: args.jsonSchema ? parseStructuredOutput(result.text) : null,
    sessionId: result.agentId,
  };
}

/**
 * One prompt through a short-lived `muse serve` host: start a session, run a
 * single turn, collect the reply, close. The host has no file-writing or shell
 * tools, so a title or summary can never touch the workspace.
 */
async function runMuseTask(args: ProviderTaskRunnerArgs): Promise<ProviderTaskRunnerResult> {
  const prompt = appendStructuredOutputInstruction(args.prompt, args.jsonSchema);
  const combinedPrompt = args.system?.trim() ? `${args.system.trim()}\n\n${prompt}` : prompt;
  const baseEnv = { ...userProcessEnv(), ...(args.accountEnv ?? {}) };
  // Muse starts its settings' MCP servers with every session; this job uses none.
  const mcpOff = openProviderTaskMcpOff("muse", baseEnv);
  const host = await startPinnedMuseHost({
    baseEnv: { ...baseEnv, ...mcpOff.env },
    noSessionLog: true,
    extraServeArgs: museAccessServeArgs("denyUnmatched"),
    cwd: args.cwd,
    clientVersion: "ade",
    userInputDialogs: false,
  }).catch((error: unknown) => {
    mcpOff.close();
    throw error;
  });
  try {
    // Nobody watches a one-shot task, so it can never answer an approval or a
    // question: Muse refuses anything its rules do not already allow, and the
    // host says it has no question dialogs (`userInputDialogs: false`).
    const started = await host.command<{ session: { sessionId: string } }>("session/start", {
      workspaceRoot: args.cwd,
      modelId: args.descriptor.providerModelId,
      approvalMode: "denyUnmatched",
    });
    const sessionId = started.session.sessionId;
    const texts = new Map<string, string>();
    const commentary = new Map<string, string>();
    // Filled in by the subscription callback below.
    const tally: { usage: MuseTurnUsage | null } = { usage: null };
    const turnId = host.mintCommandId();
    const completed = new Promise<{ terminal: string; message?: string }>((resolve) => {
      host.subscribe(sessionId, (notification) => {
        if (!isMuseKnownNotification(notification)) return;
        switch (notification.method) {
          case "item/completed": {
            const item: Item | undefined = notification.params.item;
            if (item?.kind === "agentMessage" && item.itemId && item.turnId === turnId) {
              // Muse marks narration between tool calls as commentary; it is not the answer.
              if (item.messagePhase === "commentary") commentary.set(item.itemId, item.text ?? "");
              else texts.set(item.itemId, item.text ?? "");
            }
            return;
          }
          case "session/tokenUsage": {
            if (notification.params.turnId !== turnId) return;
            // Uncached input from MSP's counted-once `promptTokens`.
            tally.usage = addUsage(tally.usage, museCompletionUsage(notification.params));
            return;
          }
          case "turn/completed": {
            if (notification.params.turnId !== turnId) return;
            const error = notification.params.error;
            resolve({ terminal: String(notification.params.terminal ?? "completed"), ...(error?.message ? { message: error.message } : {}) });
            return;
          }
          default:
            return;
        }
      });
      host.onExit(() => resolve({ terminal: "failed", message: host.stderrTail().slice(-4).join("\n") || "Muse stopped." }));
    });
    await host.command("turn/start", {
      sessionId,
      input: [{ type: "text", text: combinedPrompt }],
      ...(args.reasoningEffort ? { reasoningEffort: args.reasoningEffort } : {}),
    }, { commandId: turnId });
    const timeoutMs = args.timeoutMs ?? 120_000;
    let timer: NodeJS.Timeout | null = null;
    const outcome = await Promise.race([
      completed,
      new Promise<{ terminal: string; message: string }>((resolve) => {
        timer = setTimeout(() => resolve({ terminal: "failed", message: `Muse did not answer within ${timeoutMs} ms.` }), timeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (outcome.terminal !== "completed") throw new Error(outcome.message ?? `Muse turn ${outcome.terminal}.`);
    // Narration stands in only when the answer items hold no text at all.
    const joined = (items: Map<string, string>) => [...items.values()].join("\n").trim();
    const text = joined(texts) || joined(commentary);
    const counted = tally.usage;
    return {
      text,
      structuredOutput: args.jsonSchema ? parseStructuredOutput(text) : null,
      sessionId,
      inputTokens: counted?.inputTokens ?? null,
      outputTokens: counted?.outputTokens ?? null,
    };
  } finally {
    try {
      await host.close();
    } finally {
      mcpOff.close();
    }
  }
}

async function runCopilotTask(args: ProviderTaskRunnerArgs): Promise<ProviderTaskRunnerResult> {
  rejectUnsupportedAcpTaskImages(args, "Copilot");
  const prompt = appendStructuredOutputInstruction(args.prompt, args.jsonSchema);
  const combinedPrompt = args.system?.trim()
    ? `${args.system.trim()}\n\n${prompt}`
    : prompt;
  const resolved = await requirePinnedProviderExecutable("copilot", () => resolveCopilotSdkRuntime());
  const baseEnv = userProcessEnv({ ...process.env, ...providerSelfUpdateEnv("copilot"), ...(args.accountEnv ?? {}) });
  const baseDirectory = copilotConfigHome({ env: baseEnv });
  const acquired = await acquireCopilotSdkConnection({
    cliPath: resolved.path,
    baseDirectory,
    baseEnv,
  });
  try {
    const model = args.descriptor.providerModelId === "auto" ? undefined : args.descriptor.providerModelId;
    const effort = model !== undefined
      && args.descriptor.capabilities?.reasoning !== false
      && Boolean(args.descriptor.reasoningTiers?.length)
      ? resolveTaskReasoningEffort(args)
      : null;
    const response = await acquired.pooled.utility({
      cwd: args.cwd,
      prompt: combinedPrompt,
      model,
      ...(effort ? { reasoningEffort: effort } : {}),
      systemMessage: "Return only the requested metadata. Do not use tools or access external resources.",
    });
    const record = response && typeof response === "object" ? response as Record<string, unknown> : {};
    const data = record.data && typeof record.data === "object" ? record.data as Record<string, unknown> : {};
    const text = typeof data.content === "string"
      ? data.content
      : typeof record.content === "string"
        ? record.content
        : typeof record.message === "string" ? record.message : "";
    return { text: text.trim(), structuredOutput: args.jsonSchema ? parseStructuredOutput(text) : null, sessionId: null };
  } finally {
    releaseCopilotSdkConnection(acquired.poolKey, acquired.generation);
  }
}

async function runOpenCodeTask(args: ProviderTaskRunnerArgs): Promise<ProviderTaskRunnerResult> {
  const timeoutMs = args.timeoutMs ?? 120_000;
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(new Error(`OpenCode task timed out after ${timeoutMs}ms.`)), timeoutMs);
  try {
    const result = await runOpenCodeTextPrompt({
      config: { projectConfig: args.projectConfig },
      // A title or summary reads only its prompt. In the lane, the shared
      // server would load the lane's location and watch its `.claude/skills`
      // and `.agents/skills`, which held a deleted lane's folder on Windows
      // for 10-15 s after `debug.location.evict` (live pass 16).
      directory: args.backgroundUtility ? backgroundUtilityDir() : args.cwd,
      modelDescriptor: args.descriptor,
      ...(args.reasoningEffort ? { reasoningEffort: args.reasoningEffort } : {}),
      prompt: appendStructuredOutputInstruction(args.prompt, args.jsonSchema),
      system: args.system,
      signal: controller.signal,
    });
    return {
      text: result.text,
      structuredOutput: args.jsonSchema ? parseStructuredOutput(result.text) : null,
      sessionId: null,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
    };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

export async function runProviderTask(args: ProviderTaskRunnerArgs): Promise<ProviderTaskRunnerResult> {
  if (args.descriptor.family === "anthropic" && args.descriptor.isCliWrapped) {
    return await runClaudeTask(args);
  }
  if (args.descriptor.family === "openai" && args.descriptor.isCliWrapped) {
    return await runCodexTask(args);
  }
  if (args.descriptor.family === "cursor") {
    return await runCursorTask(args);
  }
  if (args.descriptor.family === "muse") {
    return await runMuseTask(args);
  }
  // Every provider runs its own models on its own pinned runtime. OpenCode
  // runs only what is OpenCode's: API-key, OpenRouter and local models.
  const cliProvider = resolveCliProviderForModel(args.descriptor);
  switch (cliProvider) {
    case null:
      return await runOpenCodeTask(args);
    case "qwen":
      return await runQwenTask(args);
    case "kimi":
      return await runKimiTask(args);
    case "grok":
      return await runGrokTask(args);
    case "copilot":
      return await runCopilotTask(args);
    case "droid":
      return await runDroidTask(args);
    case "devin":
      return await runDevinTask(args);
    case "pi":
      return await runPiTask(args);
    case "antigravity":
      return await runAntigravityTask(args);
    default:
      // Claude, Codex, Cursor and Muse were routed above by family.
      throw new Error(`${BRAND.NAME} has no one-shot runner for ${cliProvider} model '${args.descriptor.id}'.`);
  }
}
