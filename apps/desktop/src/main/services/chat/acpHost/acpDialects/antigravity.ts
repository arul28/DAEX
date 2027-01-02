/**
 * Antigravity dialect. Google's Antigravity CLI (`agy`) run as an ACP agent
 * (`agy acp`), from ADE's pinned copy (tools cache `antigravity`, version in
 * the manifest). The pin is one binary: `antigravity` (`antigravity.exe` on
 * Windows). Google stopped the standalone `agy-acp-server` at 1.4.5 and moved
 * ACP into this CLI at 1.5.0; the same binary is the Antigravity terminal.
 *
 * Sign-in belongs to the CLI and is the user's own `agy` login: the default
 * `~/.gemini/antigravity-cli` folder and the OS keyring (Credential Manager,
 * Keychain, Secret Service; a file where none works). Only a chat bound to
 * its own Gemini key uses a separate `--gemini-dir` for its selector.
 * Google sign-in uses agy login locally and agy acp --login remotely.
 *
 * ## Spawn
 *
 * - `agy acp --disable-telemetry`.
 * - `AGY_CLI_DISABLE_AUTO_UPDATE=true` (from `pinnedToolSpawnEnv.ts`, through
 *   the chat runtime env): the CLI must not replace ADE's pinned bytes. Only
 *   the TUI runs the updater; `agy acp` does not.
 * - TMPDIR (TEMP and TMP on Windows) = an ADE-owned per-launch directory, so
 *   anything the CLI unpacks is removed on exit (`acpScratchDirs.ts`).
 * - BROWSER = a command that exits 0 and opens nothing, so a sign-in the
 *   agent starts by itself never opens a browser on a machine with no user.
 * - Google credential variables are removed and only the recorded method's
 *   are put back (`antigravityCredentialEnv`).
 *
 * ## Verified (2026-11-11, agy 1.5.6; re-checked 1.5.19/1.5.20; 1.5.27 on 2026-12-09;
 * 1.5.32 on 2026-12-16; 1.6.4 on 2026-12-26)
 *
 * `fixtures/antigravity.initialize.json` holds the captured `initialize`
 * (1.6.4, 2026-12-26, Linux x64, signed in; the same as 1.5.32 but for the
 * version).
 * Since 1.5.20 it has gained `promptCapabilities.audio: true` (1.5.27), `sessionCapabilities.fork` (1.5.23), `mcpCapabilities.http: true`
 * in default single-process mode (1.5.26), and `_meta.antigravity.autoReview`
 * (1.5.25).
 *
 * 1.5.20 (checked 2026-11-29 without a sign-in: `initialize`, `--help`, and
 * `session/resume` and `session/load` of an unknown id): `session/load` and
 * `session/resume` refuse a session another app saved (the Antigravity
 * desktop app, a different `--app-data-dir`) with -32002 "Session not found:
 * … belongs to another app (app data dir …)". DAEX never passes
 * `--app-data-dir`, so the sessions its chats open are the CLI's own and
 * resume as before. A resume of a session agy cannot read (gone, or never
 * saved) is -32603 "Failed to read session …; retry, or load it with
 * session/load" (1.5.19 too); `acpSession.ts` then tries `session/load`,
 * whose -32002 or -32603, or agy exiting during it, opens a new session
 * (on a fresh process after an exit) with the earlier turns summarized; the
 * last two only because this dialect sets `loadFailureOpensNewSession`. New:
 * `agy conversations compact` dedupes idle conversations' repeated turn
 * metadata and keeps the originals in `conversations_precompact/`. The
 * session log reader reads only `steps` and `trajectory_metadata_blob`; a
 * compacted log is not verified yet (copies of real logs had nothing to
 * reclaim).
 *
 * 1.5.32 (checked signed in, 2026-12-16): an edit, a command, a subagent, a
 * steer and the terminal's trust dialog behave as before. A model picked with
 * no effort opens on Google's default for it (Gemini high, Claude medium;
 * before 1.5.31 always medium). agy answers -32601 to ACP's `session/options`,
 * `auth/status`, `session/set_title` and `session/delete`, so the model list
 * and the sign-in check read one saved session (`acpProbeSession.ts`). Before
 * 1.5.32, an `--add-dir` folder that sorted ahead of the launch folder became the
 * terminal's main folder.
 *
 * 1. ACP v1 (1.5.32). `authMethods`: oauth-personal, gemini-api-key,
 *    agent-platform. `authenticate` opens the OS browser by itself and waits
 *    on a `localhost` listener without printing the link, so ADE does not use
 *    it for the Google account.
 * 2. `sessionCapabilities`: resume, close, load, list, additionalDirectories,
 *    fork (1.5.23+). With `session/close`, sharing is possible only without chat-scoped env.
 * 3. `mcpCapabilities`: `{ http: true }` (1.5.26+ in default single-process
 *    mode, with per-session header isolation; SSE still bridges over stdio via
 *    `daex mcp stdio-bridge`). Client MCP servers load tools lazily through
 *    `call_mcp_tool` by default; DAEX passes `_meta.antigravity.eagerMcpServers`
 *    only for compact servers (`daex-apps`), while `daex-cto` marks its hot
 *    core with per-tool `_meta["antigravity/alwaysLoad"]: true` so its 155
 *    tools never overflow agy's 20k-token customization budget. Terminals
 *    still use `.agents/mcp_config.json` (`mcp/antigravityWorkspaceMcp.ts`).
 * 4. Session modes `default`, `accept-edits`, `plan`, and `auto` (1.5.4+,
 *    not for Gemini Enterprise accounts). There is no full-access mode: a
 *    Full access chat runs in `default` and ADE answers each request. A new
 *    ACP session opens in `default` even where the terminal's default is Auto
 *    (1.5.7+) and with `agentMode: "auto"` saved (1.5.19).
 * 5. Unauthenticated `session/new` is -32000 "Authentication required" (1.5.6).
 * 6. 1.5.1+ offers every model on the account to every ACP client.
 *
 * Signed in (Google account):
 *
 * 7. Config options `model` (Gemini, Claude and GPT-OSS models on the
 *    account), `thought_level` (1.5.19: low, medium, high, xhigh) and `mode`.
 *    `thought_level` lists the current model's levels; it is absent for a
 *    model with none (an Orchestrator). Claude used to take none, but 1.5.27's
 *    Opus 5.5 and Sonnet 5.5 take low, medium and high. `session/new` also
 *    lists every full id under `models` (`gemini-3.8-flash-low`,
 *    `claude-opus-5-5-high`), which is where each model's levels come from
 *    (`antigravityModelEfforts`).
 * 8. `_meta.antigravity.systemPrompt.append` reaches the model (1.5.6).
 * 9. The prompt result carries `usage`; `inputTokens` leaves out the cached
 *    tokens (`antigravityUsage`; 1.5.19 the same). Since 1.5.8 `usage_update`
 *    (`used`, `size`) also comes, at session start and after each model call,
 *    the last one before the prompt result (so `usageUpdateAfterTurn` is false).
 * 10. `plan` does not edit (1.5.6); `default` asks before an edit and a
 *     command (1.5.19).
 * 11. A quota or Google API error ends the turn as `end_turn` with the error
 *     as text (1.5.19: empty text); the session log's last step is the error
 *     (`antigravityTurnOutcome.ts`). An exhausted quota is `refusal` (1.5.6).
 * 12. Tool calls: the permission options are only `allow` (allow_once) and
 *     `deny` (reject_once) (1.5.19). Edit and command quirks are corrected in
 *     `antigravitySessionUpdates.ts`. `ask_question` ends the turn with the
 *     question and its options as text; the next message is the answer.
 * 13. `invoke_subagent` returns at once, but since 1.5.15 the turn stays open
 *     until non-daemon subagents and background tasks finish, and agy's reply
 *     to a result streams in that turn. Work after a turn (a daemon task
 *     waking the agent) comes over ACP as it happens (1.5.10). A subagent's
 *     own steps never reach ACP, only its tool calls that need approval, on
 *     the parent's session; subagent cards and their transcripts come from
 *     the logs (`antigravityChildWork.ts`, `antigravitySubagentTranscript.ts`).
 */

import fs from "node:fs";
import path from "node:path";
import {
  capability,
  capabilityAbsent,
  defineAcpDialect,
  type AcpAccountReader,
  type AcpAsyncQuestion,
  type AcpSpawnContext,
  type AcpUsageBehavior,
  type AcpSpawnPlan,
} from "../acpHostTypes";
import {
  ACP_EFFORT_LADDER,
  ADE_CLIENT_INFO,
  inlineImagePrompt,
  readAcpPromptUsage,
  standardAcpUsage,
  standardClose,
  standardLoad,
  standardResume,
  standardSetConfigOption,
  transportGatedMcpInjection,
} from "./shared";
import { allocateAcpScratchDir } from "../acpScratchDirs";
import { ANTIGRAVITY_PROMPT_MAX_BYTES } from "../../crossProviderReplayFork";
import { watchAntigravityTurnOutcome } from "./antigravityTurnOutcome";
import { normalizeAntigravitySessionUpdate } from "./antigravitySessionUpdates";
import { antigravityChildQuestions } from "../antigravityChildToolFilter";
import { createAntigravityBackgroundWork } from "./antigravityChildWork";
import { antigravityStoredSubagentTranscript } from "./antigravitySubagentTranscript";
import { ensurePrivateDirectory } from "../../../shared/trustedWindowsTools";
import { antigravityCredentialEnv, antigravityMachineLaunchMethod, readAntigravitySettings } from "../../../ai/antigravityAuth";
import { antigravityAccountLabel } from "../../../ai/antigravityStatusEmail";
import type { AntigravityAuthMethod } from "../../../../../shared/types/config";
import { gitCommonDirOf } from "../../../projects/worktreeParent";
import { pathsEqual } from "../../../shared/pathCompare";

/** Config option ids the agent implements (`set_config_option`). */
export const ANTIGRAVITY_CONFIG_OPTION_IDS = ["mode", "model", "thought_level"] as const;

/**
 * Each model's effort levels, from the full ids `session/new` lists under
 * `models.availableModels`: `gemini-4-neon` takes the levels whose
 * `gemini-4-neon-<level>` is listed, Claude Opus 5.5 takes low/medium/high,
 * and a model with none listed (an Orchestrator) takes no effort. That
 * matters: `agy --effort` on such a model makes agy drop the model and run the
 * account's default (1.5.6 and 1.5.19). Empty when the field is missing, so
 * the caller keeps what it knew.
 */
export function antigravityModelEfforts(models: readonly string[], availableModels: unknown): Map<string, string[]> {
  const fullIds = new Set<string>();
  if (Array.isArray(availableModels)) {
    for (const entry of availableModels) {
      const id = (entry as { modelId?: unknown } | null)?.modelId;
      if (typeof id === "string" && id.trim()) fullIds.add(id.trim());
    }
  }
  const efforts = new Map<string, string[]>();
  if (!fullIds.size) return efforts;
  for (const model of models) {
    efforts.set(model, ACP_EFFORT_LADDER.filter((level) => fullIds.has(`${model}-${level}`)));
  }
  return efforts;
}

// agy 1.5.30 serializes the same six integer Usage fields in
// _meta.antigravity.turnUsage and the prompt result. Only publish a snapshot
// when the total verifies the cache split. The ledger keeps the latest tokens
// event as a fallback and prefers the prompt's done usage over it.
function antigravityTurnSnapshot(value: unknown) {
  const row = plainMetaRecord(value);
  if (!row) return null;
  const { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens } = row;
  const count = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (!count(inputTokens) || !count(outputTokens) || !count(cachedReadTokens)
    || !count(cachedWriteTokens) || !count(thoughtTokens) || !count(totalTokens)
    || totalTokens === 0 || thoughtTokens > outputTokens) return null;
  const cache = cachedReadTokens + cachedWriteTokens;
  const inclusiveInput = totalTokens - outputTokens;
  if (inclusiveInput < cache || (inclusiveInput !== inputTokens && inclusiveInput !== inputTokens + cache)) return null;
  return readAcpPromptUsage({
    inputTokens: inclusiveInput, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens,
  });
}

const antigravityUsage: AcpUsageBehavior = ({ usageUpdate, promptUsage }) => {
  if (usageUpdate) {
    const context = standardAcpUsage({ usageUpdate });
    const snapshot = antigravityTurnSnapshot(plainMetaRecord(usageUpdate._meta?.antigravity)?.turnUsage);
    return snapshot ? { ...context, ...snapshot } : context;
  }
  if (!promptUsage) return null;
  const snapshot = antigravityTurnSnapshot(promptUsage);
  if (snapshot) return snapshot;
  // agy 1.5.6 and 1.5.19 report prompt input without the cached part.
  // The shared ACP reader expects inclusive input, so add it back first.
  const input = promptUsage.inputTokens;
  if (typeof input !== "number" || !Number.isFinite(input)) return readAcpPromptUsage(promptUsage);
  const cached = (promptUsage.cachedReadTokens ?? 0) + (promptUsage.cachedWriteTokens ?? 0);
  return readAcpPromptUsage({ ...promptUsage, inputTokens: input + cached });
};

/**
 * How agy says a `/goal` ended. Its goal prompt (1.5.20 binary) tells the
 * model: "Once complete, include <!-- GOAL_COMPLETE --> in your response. If
 * the user explicitly asked to stop or cancel this goal, include
 * <!-- GOAL_CANCELLED --> in your response to cancel the goal", and a stop
 * hook keeps the turn going until one appears. The reply text reaches DAEX
 * over ACP, so the last marker in a turn's reply is agy's own goal status.
 * Null when the text carries neither.
 */
export function antigravityGoalOutcome(text: string | null | undefined): "reached" | "cancelled" | null {
  if (!text) return null;
  let outcome: "reached" | "cancelled" | null = null;
  for (const match of text.matchAll(ANTIGRAVITY_GOAL_MARKER)) {
    outcome = match[1] === "COMPLETE" ? "reached" : "cancelled";
  }
  return outcome;
}

const ANTIGRAVITY_GOAL_MARKER = /[ \t]*<!--\s*GOAL_(COMPLETE|CANCELLED)\s*-->[ \t]*/g;
const ANTIGRAVITY_GOAL_MARKER_FORMS = ["<!--GOAL_COMPLETE-->", "<!--GOAL_CANCELLED-->"] as const;

/**
 * One streamed reply chunk with agy's goal markers taken out: the markers are
 * agy's bookkeeping, not words for the person. `carry` is the end of the
 * chunks so far that may be the start of a marker split across chunks; it is
 * held and joined to the next chunk (shown as is when no chunk follows).
 * `outcome` is the last marker found, as `antigravityGoalOutcome` reads it.
 */
export function takeAntigravityGoalMarkers(
  carry: string,
  text: string,
): { text: string; carry: string; outcome: "reached" | "cancelled" | null } {
  let outcome: "reached" | "cancelled" | null = null;
  let shown = `${carry}${text}`.replace(ANTIGRAVITY_GOAL_MARKER, (_match, kind: string) => {
    outcome = kind === "COMPLETE" ? "reached" : "cancelled";
    return "";
  });
  let nextCarry = "";
  const open = shown.lastIndexOf("<");
  if (open >= 0 && shown.length - open <= 48) {
    const tail = shown.slice(open);
    const squeezed = tail.replace(/\s+/g, "");
    if (ANTIGRAVITY_GOAL_MARKER_FORMS.some((form) => form !== squeezed && form.startsWith(squeezed))) {
      nextCarry = tail;
      shown = shown.slice(0, open);
    }
  }
  return { text: shown, carry: nextCarry, outcome };
}

/**
 * What asks agy to drop its goal. agy's `/goal` has no clear form (a `/goal
 * clear` would set the goal "clear"); its docs say to ask the agent to stop
 * ("Stop the current goal. I'll take it from here."), and the agent then
 * answers with `<!-- GOAL_CANCELLED -->`.
 */
export const ANTIGRAVITY_GOAL_STOP_MESSAGE = "Stop the current goal. I'll take it from here.";

/**
 * How git runs in a lane that is a linked worktree. In Auto, agy runs commands
 * in its terminal sandbox, which opens only the workspace folders; the lane's
 * Git data is in the main checkout, so git there fails with "not a git
 * repository" and agy runs it again outside, through Auto's own review. With
 * this it goes outside on the first try. agy gives `run_command` the
 * `BypassSandbox` option in Auto only (all four checked live, 1.5.32), so the
 * text names that condition and stays true when the chat changes its mode or
 * the account refuses Auto.
 *
 * Keep the part about settings and hooks. Auto's review lets `git config` run
 * outside the sandbox without a question, and the lane shares its config with
 * the main checkout: a `core.hooksPath` or `core.fsmonitor` set there makes the
 * next git command in any lane run a file that a sandboxed command can write.
 * Without that part (or this note) agy set it; with it, agy asked first in
 * all of 6 live runs.
 *
 * Never pass the shared `.git` as an `additionalDirectories` folder instead.
 * agy keeps `hooks`, `config` and `info` read-only only in a workspace folder's
 * own `.git`: with the shared one added, a sandboxed command could write all
 * three, and the next git command runs what they name outside the sandbox. agy
 * also loads the main checkout's `AGENTS.md` and skills for that folder.
 *
 * Null for a main checkout, whose `.git` is in the workspace, and outside a
 * repository.
 */
export function antigravityWorktreeGitGuidance(laneWorktreePath: string): string | null {
  const commonGitDir = gitCommonDirOf(laneWorktreePath);
  if (!commonGitDir || pathsEqual(commonGitDir, path.join(laneWorktreePath, ".git"))) return null;
  return "This folder is a linked Git worktree: its Git data is outside the folders the terminal sandbox can open, so git in the sandbox fails with `not a git repository`. If your `run_command` tool has a `BypassSandbox` option now, run everyday git commands (status, diff, log, add, commit, fetch, push) with it set to true on the first try, in a command of their own, and keep every other command in the sandbox. Never do that for a git command that changes Git settings or hooks (`git config`, `git -c`): the change applies to the main checkout and every other lane, so ask the person first and wait for the answer. If the tool has no such option, there is no sandbox: ignore this and run commands as usual.";
}

/** The flags every `agy acp` launch takes. */
export const ANTIGRAVITY_ACP_ARGS: readonly string[] = ["acp", "--disable-telemetry"];

/**
 * A BROWSER entry that succeeds and opens nothing. Python splits BROWSER on
 * the path separator and runs the entry with the URL only where `%s` appears,
 * so neither entry receives the URL.
 */
export function antigravityNoopBrowser(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === "win32") {
    const systemRoot = (env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows").replace(/\\/g, "/");
    return `${systemRoot}/System32/cmd.exe /d /c exit 0`;
  }
  return "/usr/bin/true";
}

/** Local Google sign-in lets agy open the user's browser and own the callback. */
export function antigravityLoopbackEnv(baseEnv: NodeJS.ProcessEnv, scratchDir: string): NodeJS.ProcessEnv {
  const env = antigravityCredentialEnv(baseEnv, "oauth-personal");
  for (const key of Object.keys(env)) {
    if (/^(ANTIGRAVITY_HARNESS_PATH|TMPDIR|TEMP|TMP)$/i.test(key)) delete env[key];
  }
  return { ...env, TMPDIR: scratchDir, TEMP: scratchDir, TMP: scratchDir };
}

export function antigravitySpawnEnv(args: {
  baseEnv: NodeJS.ProcessEnv;
  scratchDir: string;
  method: AntigravityAuthMethod | null;
  platform?: NodeJS.Platform;
}): NodeJS.ProcessEnv {
  const platform = args.platform ?? process.platform;
  const env = antigravityCredentialEnv(args.baseEnv, args.method);
  // An inherited browser, temp dir or 1.4.x harness path must not win.
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === "ANTIGRAVITY_HARNESS_PATH" || upper === "BROWSER") delete env[key];
    if (platform === "win32" && (upper === "TEMP" || upper === "TMP")) delete env[key];
    if (platform !== "win32" && upper === "TMPDIR") delete env[key];
  }
  return {
    ...env,
    BROWSER: antigravityNoopBrowser(platform, args.baseEnv),
    ...(platform === "win32" ? { TEMP: args.scratchDir, TMP: args.scratchDir } : { TMPDIR: args.scratchDir }),
  };
}

/**
 * The spawn plan. `method` is the sign-in method whose credentials the agent
 * may see; a chat uses the one the CLI recorded, and the sign-in runner passes
 * the method the user is signing in with.
 */
export function buildAntigravitySpawnPlan(
  context: AcpSpawnContext,
  method?: AntigravityAuthMethod | null,
  extraArgs: readonly string[] = [],
): AcpSpawnPlan {
  // Keep the selector stable for resume, separate from Google, probes and unattended sessions.
  if (context.geminiKeyDir) {
    method = "gemini-api-key";
    const dir = path.join(context.geminiKeyDir, "antigravity-cli");
    ensurePrivateDirectory(context.geminiKeyDir);
    ensurePrivateDirectory(dir);
    const settings = fs.lstatSync(path.join(dir, "settings.json"), { throwIfNoEntry: false });
    if (settings && (!settings.isFile() || settings.nlink !== 1)) throw new Error("Unsafe Antigravity settings file.");
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ auth: { type: method } }), { mode: 0o600 });
    extraArgs = [...extraArgs, "--gemini-dir", context.geminiKeyDir];
  } else if (method === undefined) {
    method = antigravityMachineLaunchMethod(context.baseEnv, context.antigravityGoogle ? "google" : "machine");
  }
  const scratchDir = allocateAcpScratchDir("antigravity");
  return {
    ...(context.geminiKeyDir ? { cliDir: path.join(context.geminiKeyDir, "antigravity-cli") } : {}),
    command: context.binaryPath,
    args: [...(context.binaryArgs ?? []), ...ANTIGRAVITY_ACP_ARGS, ...extraArgs],
    cwd: context.cwd,
    scratchDir,
    env: antigravitySpawnEnv({ baseEnv: context.baseEnv, scratchDir, method }),
  };
}

function buildSpawnPlan(context: AcpSpawnContext): AcpSpawnPlan {
  return buildAntigravitySpawnPlan(context);
}

/**
 * The account tier `session/new` names in `_meta.antigravity.tier`
 * (`{ name, id, upgradeUri }`, e.g. "Antigravity Starter Quota" on a Google
 * account, verified 1.5.6). Only the display name is kept.
 */
function antigravityTierName(sessionMeta: Readonly<Record<string, unknown>> | null | undefined): string | null {
  const antigravity = sessionMeta?.antigravity;
  if (!antigravity || typeof antigravity !== "object") return null;
  const tier = (antigravity as Record<string, unknown>).tier;
  if (!tier || typeof tier !== "object") return null;
  const name = (tier as Record<string, unknown>).name;
  return typeof name === "string" && name.trim() ? name.trim().slice(0, 80) : null;
}

const readAntigravityAccount: AcpAccountReader = ({ env, sessionMeta }) => {
  const method = readAntigravitySettings(env).method;
  const plan = antigravityTierName(sessionMeta);
  if (env.GEMINI_API_KEY || method === "gemini-api-key" || method === "agent-platform") return { provider: "antigravity", kind: "api_key" };
  if (method === "oauth-personal" || method === "oauth-business" || plan) {
    const homeDir = env.HOME?.trim() || env.USERPROFILE?.trim() || undefined;
    const email = antigravityAccountLabel(true, method, false, homeDir).accountEmail;
    return {
      provider: "antigravity",
      kind: "subscription",
      ...(email ? { email } : {}),
      ...(plan ? { plan } : {}),
    };
  }
  return { provider: "antigravity", kind: "unknown" };
};

/**
 * `ask_question` arguments (verified 1.5.6): `{ questions: [{ question,
 * options: string[], is_multi_select }] }`. The agent marks its pick with a
 * "(Recommended) " prefix on the option. Every question is kept, in the
 * array's order: the answer is the next message, and a question left off the
 * card would go unanswered with no sign it was asked. Only a runaway payload
 * is cut, at `ASK_QUESTION_LIMIT`, far past any real ask. A multi-select's own
 * answer ("Other") is the card's free text on the same step.
 */
const ASK_QUESTION_LIMIT = 50;

function antigravityAskQuestions(toolName: string, args: unknown): AcpAsyncQuestion[] | null {
  if (toolName !== "ask_question" || !args || typeof args !== "object") return null;
  const raw = (args as Record<string, unknown>).questions;
  if (!Array.isArray(raw)) return null;
  const questions = raw.flatMap((entry): AcpAsyncQuestion[] => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as Record<string, unknown>;
    const question = typeof record.question === "string" ? record.question.trim() : "";
    if (!question) return [];
    const options = (Array.isArray(record.options) ? record.options : []).flatMap((option) => {
      if (typeof option !== "string" || !option.trim()) return [];
      const label = option.trim();
      const recommended = /^\(recommended\)\s*/i.exec(label);
      return [recommended
        ? { label: label.slice(recommended[0].length) || label, recommended: true }
        : { label }];
    });
    return [{ question: question.slice(0, 2_000), options: options.slice(0, 20), multiSelect: record.is_multi_select === true }];
  });
  return questions.length ? questions.slice(0, ASK_QUESTION_LIMIT) : null;
}

function plainMetaRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * Antigravity 1.5.25+ attaches `autoReview` metadata under `_meta.antigravity`
 * (on either the `session/request_permission` params or its `toolCall`) when
 * `auto` or `accept-edits` mode escalates a call to the user.
 */
function extractAntigravityPermissionDecisionReason(pending: {
  meta?: Readonly<Record<string, unknown>>;
  toolCall: { _meta?: unknown };
}): { reason: string } | null {
  const candidates = [
    plainMetaRecord(plainMetaRecord(pending.meta?.antigravity)?.autoReview),
    plainMetaRecord(plainMetaRecord(plainMetaRecord(pending.toolCall._meta)?.antigravity)?.autoReview),
    plainMetaRecord(pending.meta?.autoReview),
    plainMetaRecord(plainMetaRecord(pending.toolCall._meta)?.autoReview),
  ];
  const autoReview = candidates.find((entry): entry is Record<string, unknown> => entry !== null);
  if (!autoReview) return null;
  const pick = (key: string): string | null => {
    const value = autoReview[key];
    return typeof value === "string" && value.trim() ? value.trim() : null;
  };
  const explicit = pick("reason") ?? pick("message") ?? pick("details") ?? pick("detail");
  if (explicit) return { reason: explicit.slice(0, 300) };
  const trigger = pick("trigger") ?? pick("permissionTrigger") ?? pick("triggerKind");
  if (!trigger) return null;
  const readable = trigger.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  return readable ? { reason: `Escalated from Auto (${readable})` } : null;
}

export const antigravityDialect = defineAcpDialect({
  providerId: "antigravity",
  displayName: "Antigravity",
  tier: "preview",
  binaryNames: ["agy", "antigravity"],
  buildSpawnPlan,

  // The CLI's modes are `default`, `accept-edits`, `plan` and `auto`. It has
  // no full-access mode, so Full access opens in `default` and ADE answers
  // every request (`hostAnswersFullAccess`). A mode the account does not
  // offer (`auto` on Gemini Enterprise) is refused and the chat stays in
  // `default`, which asks: never a broader posture than the user picked.
  // Plan is the exception: `default` lets edits through once approved, so a
  // refused Plan stops the chat instead of falling back.
  // Plan is required because `default` lets edits through once approved; on a
  // resumed/loaded session, `default` is also required because the stored
  // session may have previously run in `auto` or `accept-edits`, so failing
  // to downgrade back to `default` must never fail open.
  modeSetupRequired: (nativeMode, context) =>
    nativeMode === "plan" || (nativeMode === "default" && context?.entryMode !== "new"),
  nativeModeValue: (mode) => {
    switch (mode) {
      case "plan":
        return "plan";
      case "auto-edit":
        return "accept-edits";
      case "auto":
        return "auto";
      default:
        return "default";
    }
  },
  hostAnswersFullAccess: true,
  // `_meta.antigravity.systemPrompt.append` (advertised in `initialize`).
  systemPromptMeta: (append) => ({ antigravity: { systemPrompt: { append } } }),
  // 1.5.26+ loads client MCP servers lazily via `call_mcp_tool` by default.
  // Keep compact DAEX servers (such as `daex-apps`) eager while `daex-cto`
  // uses per-tool `_meta["antigravity/alwaysLoad"]: true` and user/registry
  // MCP servers benefit from lazy loading.
  eagerMcpServersMeta: (serverNames) => ({ antigravity: { eagerMcpServers: [...serverNames] } }),
  // 1.5.25+ attaches `_meta.antigravity.autoReview` on `session/request_permission`
  // when `auto` or `accept-edits` mode escalates a tool call to the user.
  permissionDecisionReason: extractAntigravityPermissionDecisionReason,
  // A quota or API error arrives as `end_turn`; the session log says it failed.
  turnOutcome: (args) => watchAntigravityTurnOutcome(args, args.cliDir),
  // Edit paths, a new file's text and command output (antigravitySessionUpdates.ts).
  normalizeSessionUpdate: normalizeAntigravitySessionUpdate,
  // 1.5.27 added media prompts and advertises `promptCapabilities.audio`; it
  // reads video and PDF resource blobs (audio has its own block). Before it a
  // resource never reached the model (1.5.6), so older builds get path hints.
  embeddedMediaKinds: (capabilities) => (capabilities.audio === true ? ["video", "pdf"] : []),
  // A session agy cannot read fails every `session/load` with -32603, and one
  // that takes agy down does so on every try: either opens a new session.
  loadFailureOpensNewSession: true,
  // Before it opens a session agy asks Google for its flags, with no time
  // limit. While Google's service has trouble (503s, calls left without an
  // answer; seen 2026-12-23 on 1.5.32), one lost call hangs that process for
  // good, and the next process gets its answer. A healthy open takes about
  // 3 s, the first one on a small cloud computer 8 s.
  sessionOpenTriesMs: [20_000, 20_000, 20_000, 60_000],
  // agy saves every session as a conversation, and has no ACP delete (1.5.32).
  probeReusesSession: true,
  // `ask_question` ends the turn; the answer is the next message.
  asyncQuestions: antigravityAskQuestions,
  // Subagent cards, read from agy's session logs (antigravityChildWork.ts).
  backgroundWork: createAntigravityBackgroundWork,
  // agy stops waiting on a subagent's permission question after 60 s (antigravityChildToolFilter.ts).
  childQuestions: antigravityChildQuestions,
  // A child's thinking, replies and tools, from its own log (antigravitySubagentTranscript.ts).
  storedSubagentTranscript: antigravityStoredSubagentTranscript,
  // A message typed during a turn steers it: agy's 1.5.0 release added
  // "steering a running turn by sending another prompt" to `agy acp`, and
  // 1.5.20 refuses that second prompt only while the running one waits on
  // an answer ("the running prompt is waiting for a permission or question
  // answer; answer it or send session/cancel, then send this prompt
  // again"). It advertises nothing for it at `initialize`, so it is always
  // offered; a refusal stages the message for after the turn and stops the
  // tries for the session (`AcpSession.sendMidTurn`). Checked live on
  // 1.5.20: the steer takes the turn over, so the running prompt answers
  // `end_turn` at once and the steer's answer ends the turn (`followSteers`).
  midTurnMessage: {
    style: "prompt",
    advertised: () => true,
  },
  // DAEX's bundled skills as agy workspace skills. agy scans
  // `<folder>/.agents/skills` in "the folder where you start `agy`, plus any
  // folder that you add with `--add-dir` or `/add-dir`", walking up to the
  // folder's repository root (antigravity.google/docs/customization-discovery);
  // `agy acp` takes such folders as `additionalDirectories` on `session/new`,
  // `session/resume`, and `session/load` (`handleSessionLoad` ->
  // `applySessionEnvironment`). The folder is the lane's skill
  // shim (`agentSkillShim.ts`), and agy lists its skills in the ACP `/`
  // menu, so `/daex-*` runs as agy's own skill. 1.5.20 also logs "Backend
  // already running with other MCP servers
  // or project directories; this session's are not added to its
  // configuration", so a chat that joins a lane process started without the
  // folder (a personal chat first) may not get it. Not yet checked live.
  nativeSkillDirs: {
    mechanism: "antigravity-additional-directories",
    params: (dirs) => ({ additionalDirectories: [...dirs] }),
  },

  cancelStyle: "notification",
  // The recorded method is read at spawn, so two chats share a process only
  // when they would start it with the same credentials.
  poolEnvKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"],
  oneProcessPerSession: false,
  advertiseFsCapability: false,
  advertiseTerminalCapability: false,
  initializeMeta: null,
  clientInfo: ADE_CLIENT_INFO,
  postSessionNewNotifications: () => [],
  // `/logout` signs the shared login out for every client on the machine;
  // Settings owns sign-in and sign-out, so the chat picker does not offer it.
  includeSlashCommand: (command) => command.name !== "logout",

  sessionIdPersistence: {
    assignableAtLaunch: false,
    sessionsDirName: null,
    idShape: "opaque",
  },

  authProbe: {
    // `authenticate` would open a browser sign-in. The probe only checks
    // `session/new` (see acpAuthProbe.ts); sign-in is the Settings action.
    methodId: null,
    loginCommand: null,
    signInHint: "Sign in from Settings > Providers > Antigravity",
    probeMayAuthenticate: false,
    // Ambient keys are removed from the agent's environment (the recorded
    // method decides), so none is offered as a way to sign in.
    apiKeyEnvVars: [],
  },

  degradationNotes: [
    "Antigravity cannot rewind or edit earlier turns. Undo on a message restores the files only; Antigravity still remembers what came after it.",
  ],

  extensionNotifications: {},
  usage: capability(antigravityUsage),
  localUsage: capabilityAbsent,
  readAccount: readAntigravityAccount,
  inferCompaction: true,
  usageUpdateAfterTurn: false,

  closeStyle: "close_request",
  closeSession: capability(standardClose),

  // `sessionCapabilities.resume` and `loadSession` are both advertised.
  loadPolicy: "resume_preferred",
  resumeSession: capability(standardResume),
  loadSession: capability(standardLoad),

  sessionConfig: capability(standardSetConfigOption),
  // The model is the `model` config option.
  modelSelection: capabilityAbsent,
  mcpInjection: capability(transportGatedMcpInjection),
  imagePrompts: capability(inlineImagePrompt),
  promptTextMaxBytes: ANTIGRAVITY_PROMPT_MAX_BYTES,
  configOptionIds: ANTIGRAVITY_CONFIG_OPTION_IDS,
  // `thought_level` lists the model's levels (1.5.19: low, medium, high, xhigh); only a level the session
  // offers is sent, and ADE's `none` has no equivalent.
  reasoningEffortOption: {
    configId: "thought_level",
    toAgentValue: (effort) => (effort === "none" ? null : effort),
  },
  // `thought_level` describes only the model currently selected. `session/new`
  // also names every model's full ids (`claude-opus-5-5-high`), so each
  // model's own levels are known before it is selected: Claude Opus 5.5 and
  // Sonnet 5.5 take low/medium/high, Gemini 4 Carbon stops at high, an
  // Orchestrator takes none (1.5.27). Without this, only the current model had
  // an effort picker in DAEX.
  modelEfforts: ({ models, sessionModels }) => {
    const availableModels = plainMetaRecord(sessionModels)?.availableModels;
    return antigravityModelEfforts(models, availableModels);
  },
});
