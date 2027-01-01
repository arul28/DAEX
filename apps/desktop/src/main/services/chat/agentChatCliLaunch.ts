import { assertCliModelAllowed } from "../../../shared/adeFreeModels";
import { createHash, randomUUID } from "node:crypto";
import {
  buildCliIdentityResumeMetadata,
  buildClaudeForkLaunchCommand,
  buildTrackedCliResumeLaunchCommand,
  buildTrackedCliLaunchCommand,
  isLaunchProfile,
  LAUNCH_PROFILE_TITLE,
  LAUNCH_PROFILE_TOOL_TYPE,
  trackedCliNativeModes,
} from "../../../shared/cliLaunch";
import type { AgentChatLaunchCliArgs, AgentChatLaunchCliResult } from "../../../shared/types/chat";
import type { createLaneService } from "../lanes/laneService";
import { cloudMacCliGuidance, isAdeCloudComputer, laneForNewWork } from "../adeCloud/cloudComputerRules";
import type { createPtyService } from "../pty/ptyService";
import { awaitCliProviderLogin } from "../providerLogins/providerLoginHooks";
import { resolveProviderInstanceForLaunch } from "../../../../../ade-cli/src/services/providerInstances/providerInstanceStore";
import { harnessPreflightEnv } from "./harnessPresetLaunch";
import { readPresetLaunchTarget } from "./chatLaunchRoute";
import { clampEffortToLadder, type HarnessPresetBody } from "../../../shared/harnessPresets";
import { resolveMachineAdeDir } from "../../../../../ade-cli/src/services/projects/machineLayout";
import { admitNewCliConnection, prepareTrackedCliPreset, trackedCliSelection } from "./trackedCliSelection";
import { grokSignedOutFallback } from "../ai/grokKeyFallback";
import { isConnectionRoute } from "../../../shared/connectionRoute";
import { resolveCodexComputerUseMcpConfig } from "../../utils/codexComputerUse";
import { resolveTrackedCliUserMcp } from "../mcp/trackedCliUserMcp";
import { markFeatureFound } from "../onboarding/featureFound";

type LaneServiceForCliLaunch = Pick<
  ReturnType<typeof createLaneService>,
  "getLaneWorktreePath" | "getLaneBaseAndBranch"
> & Partial<Pick<ReturnType<typeof createLaneService>, "getArchivedCloudComputerLane" | "getCloudComputerLane" | "getPrimaryLane">>;

type PtyServiceForCliLaunch = Pick<ReturnType<typeof createPtyService>, "create">
  & Partial<Pick<ReturnType<typeof createPtyService>, "getLaneRuntimeEnv">>;

type LoggerForCliLaunch = {
  info: (message: string, meta?: Record<string, unknown>) => void;
};

export type AgentChatCliLaunchDeps = {
  laneService: LaneServiceForCliLaunch;
  resolveNativeChat?: (source: { sessionId: string; provider: string; instanceId: string; laneId: string; mode: "resume" | "fork" }) => string | Promise<string>;
  resolveChatHistory?: (source: { sessionId: string; laneId: string; modelId?: string | null }) => string;
  ptyService: PtyServiceForCliLaunch;
  openingSubmit?: import("../../../shared/sessionInputOrigin").CliOpeningSubmit;
  /** Canonical project root for MCP scoping (falls back to the primary lane's worktree). */
  projectRoot?: string | null;
  /** False when this runtime has no RPC endpoint that accepts activity reports. */
  sessionActivityReportingEnabled?: boolean;
  logger?: LoggerForCliLaunch | null;
  /**
   * The account a new session starts on when the launch names none: smart
   * balance's pick, else the default, the same rule a new chat follows
   * (`agentChatService.pickNewCliSessionAccount`). Absent where this runtime
   * has no chat service; the CLI then runs on the machine's own login.
   */
  pickAccount?: (provider: string, modelId: string | null) => string | null | undefined;
  /**
   * Like `pickAccount`, with a rollback handle so failed launches (e.g. disk
   * pressure refusing `ptyService.create`) release their pending balance load.
   */
  reserveAccount?: (
    provider: string,
    modelId: string | null,
  ) => { instanceId: string | null | undefined; release: () => void } | null | undefined;
};

function resolveLaneWorktreePath(
  laneService: LaneServiceForCliLaunch,
  laneId: string,
): string {
  try {
    const worktreePath = laneService.getLaneWorktreePath(laneId);
    const trimmed = typeof worktreePath === "string" ? worktreePath.trim() : "";
    if (trimmed) return trimmed;
  } catch {
    // Fall through to the row snapshot below for imported/attached lane shapes.
  }

  try {
    const lane = laneService.getLaneBaseAndBranch(laneId);
    const trimmed =
      typeof lane?.worktreePath === "string" ? lane.worktreePath.trim() : "";
    if (trimmed) return trimmed;
  } catch {
    // Surface one clear error below.
  }

  throw new Error(`Unable to resolve worktree path for lane '${laneId}'.`);
}

// The renderer can lose the answer after a successful PTY launch. Coalesce
// transport retries within this host, retaining neither the prompt nor history.
type Continuation = { intent: string; result: Promise<AgentChatLaunchCliResult>; completedAt?: number };
const continuations = new WeakMap<PtyServiceForCliLaunch, Map<string, Continuation>>();

export async function launchAgentChatCli(
  arg: AgentChatLaunchCliArgs,
  deps: AgentChatCliLaunchDeps,
): Promise<AgentChatLaunchCliResult> {
  const id = arg?.continuationRequestId;
  if (id == null) return startCli(arg, deps);
  if (typeof id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
    || arg.runtimeActor || arg.automationId || arg.automationRunId) {
    throw new Error("Invalid CLI continuation request.");
  }
  const intent = createHash("sha256").update(JSON.stringify(arg)).digest("hex");
  const recent = continuations.get(deps.ptyService) ?? new Map<string, Continuation>();
  continuations.set(deps.ptyService, recent);
  for (const [key, entry] of recent) {
    if (entry.completedAt && Date.now() - entry.completedAt > 15 * 60_000) recent.delete(key);
  }
  const existing = recent.get(id);
  if (existing) {
    if (existing.intent !== intent) throw new Error("The CLI options changed. Review them and start again.");
    return existing.result;
  }
  const entry: Continuation = { intent, result: startCli(arg, deps) };
  recent.set(id, entry);
  try {
    const result = await entry.result;
    entry.completedAt = Date.now();
    return result;
  } catch (error) {
    recent.delete(id);
    throw error;
  }
}

// No terminal controls (including a premature end to bracketed paste) from
// past turns. Feed history only through the PTY, never process arguments.
function terminalText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

async function startCli(
  arg: AgentChatLaunchCliArgs,
  deps: AgentChatCliLaunchDeps,
): Promise<AgentChatLaunchCliResult> {
  const laneId = laneForNewWork(deps.laneService, typeof arg?.laneId === "string" ? arg.laneId : "");
  if (!laneId) throw new Error("agentChat.launchCli requires a laneId.");
  const provider = arg?.provider;
  if (!provider) throw new Error("agentChat.launchCli requires a provider.");
  // Validate at the runtime boundary: the renderer always passes a known CLI
  // provider, but the run_ade_action / IPC surfaces accept raw args. An unknown
  // provider would otherwise fall through to an OpenCode launch with an
  // undefined tool type/title (a silent misclassification or a cryptic DB error).
  // "shell" is a launch profile but not an agent provider, so reject it too.
  const providerKey = String(provider);
  if (!isLaunchProfile(providerKey) || providerKey === "shell") {
    throw new Error(`agentChat.launchCli: unsupported provider '${providerKey}'.`);
  }
  // On a cloud computer, the account's sign-in for this provider is written
  // before the CLI starts (P5 §4.4). On a person's own computer this checks the
  // base login; non-base accounts run below.
  let selection = trackedCliSelection(arg);
  assertCliModelAllowed(selection.model);
  const direct = isConnectionRoute(selection.presetId);
  if (!direct && !selection.openCodeSelection && !selection.connectionKeyVersion && !selection.cloudKeyVersion) {
    await awaitCliProviderLogin(providerKey, { event: "agentChat.launchCli.provider_login", logger: deps.logger });
  }
  const kickoffPrompt =
    typeof arg?.kickoffPrompt === "string" ? arg.kickoffPrompt : "";
  const native = arg.nativeChat;
  const history = arg.transcriptChat;
  if (history !== undefined) {
    if (!history || !deps.resolveChatHistory || native !== undefined || arg.runtimeActor || arg.presetId || arg.credentialId
      || arg.automationId || arg.automationRunId || !arg.instanceId?.trim() || kickoffPrompt
      || (provider !== "claude" && provider !== "codex") || typeof history.sessionId !== "string" || !history.sessionId.trim()
      || typeof history.message !== "string" || !terminalText(history.message).trim()) {
      throw new Error("Choose a chat, an account and a first message to start a CLI with chat history.");
    }
    if (Buffer.byteLength(history.message, "utf8") > 32 * 1024) throw new Error("Shorten the first CLI message and try again.");
  } else if (native !== undefined) {
    if (!native || !deps.resolveNativeChat || arg.runtimeActor || arg.presetId || arg.credentialId
      || arg.automationId || arg.automationRunId || !arg.instanceId?.trim() || kickoffPrompt
      || (provider !== "claude" && provider !== "codex") || typeof native.sessionId !== "string" || !native.sessionId.trim()
      || (native.mode !== "resume" && native.mode !== "fork")) {
      throw new Error("Choose an idle chat and its original account to resume or fork in CLI.");
    }
  } else if (!kickoffPrompt.trim().length) {
    throw new Error("agentChat.launchCli requires a kickoff prompt.");
  }

  let implicitGrokKeyFallback = false;
  if (provider === "grok" && !native && !history
    && !arg.runtimeActor && !arg.inheritedUnattended && !arg.automationId && !arg.automationRunId && arg.surface !== "automation"
    && !selection.disableAutomaticApiKey && !selection.presetId && !selection.credentialId
    && !selection.instanceId && !selection.connectionKeyVersion && !selection.cloudKeyVersion) {
    const laneEnv = (await deps.ptyService.getLaneRuntimeEnv?.(laneId)) ?? {};
    const fallbackVersion = await grokSignedOutFallback({ ...process.env, ...laneEnv });
    if (fallbackVersion) {
      implicitGrokKeyFallback = true;
      selection = trackedCliSelection({ ...arg, credentialId: "default", connectionKeyVersion: fallbackVersion });
    }
  }

  const worktreePath = resolveLaneWorktreePath(deps.laneService, laneId);

  // The terminal session id is the Linear link key. For Claude, reuse it as
  // the CLI `--session-id` so resume stays consistent.
  const sessionId = randomUUID();
  const permissionMode = arg.permissionMode ?? (native || history ? "plan" : "full-auto");
  // A provider's own mode, when the caller picked one the word cannot carry
  // (Droid AGI, Devin Ask). Raw action args are checked here, not trusted.
  const nativeModes = trackedCliNativeModes(provider, arg);

  const trackedPreset = await prepareTrackedCliPreset(selection);
  assertCliModelAllowed(trackedPreset?.model);
  const presetPlan = trackedPreset?.preset;
  if (trackedPreset?.gateReason) {
    deps.logger?.info("agentChat.launchCli.preset_gated", {
      provider: providerKey,
      reason: trackedPreset.gateReason,
    });
  }

  const issues = Array.isArray(arg.linearIssues) ? arg.linearIssues : [];
  const attachedLinearIssueIds = issues
    .map((issue) => issue?.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);

  // A harness preset or a stored key brings its own sign-in, so any conflicting
  // caller-supplied `instanceId` is discarded when a preset plan controls the
  // launch; otherwise a named account wins, or a new-chat pick runs.
  const namedInstanceId = presetPlan ? "" : (typeof arg.instanceId === "string" ? arg.instanceId.trim() : "");
  const accountModelId = trackedPreset?.model || selection.model;
  const pickAccount = !namedInstanceId && !presetPlan && !selection.credentialId && !selection.openCodeSelection && !selection.connectionKeyVersion;
  const accountReservation = pickAccount
    ? deps.reserveAccount?.(providerKey, accountModelId) ?? null
    : null;
  const pickedInstanceId = accountReservation
    ? (accountReservation.instanceId ?? null)
    : (pickAccount
        ? deps.pickAccount?.(providerKey, accountModelId) ?? null
        : null);
  const requestedInstanceId = presetPlan ? null : (namedInstanceId || pickedInstanceId);
  let accountCommitted = false;
  try {
  const connectionAdmission = native?.mode === "resume"
    ? undefined
    : await admitNewCliConnection(
        selection,
        pickedInstanceId,
        implicitGrokKeyFallback ? { implicitKeyFallback: true } : undefined,
      );
  const resolveLaunchAccount = () => {
    const account = presetPlan || selection.openCodeSelection || selection.connectionKeyVersion ? null : resolveProviderInstanceForLaunch(providerKey, requestedInstanceId);
    // A named account is a billing choice. If it disappeared after the picker
    // opened, don't launch a different subscription or use ambient credentials.
    if (namedInstanceId && (provider === "claude" || provider === "codex") && account?.id !== namedInstanceId) {
      throw new Error("The selected account is no longer available on this computer. Choose another account.");
    }
    return account;
  };
  let instance = resolveLaunchAccount();
  if (instance?.id && instance.id !== providerKey && !isAdeCloudComputer()) {
    await awaitCliProviderLogin(providerKey, {
      event: "agentChat.launchCli.provider_login",
      logger: deps.logger,
      instanceId: instance.id,
    });
    // Re-resolve after renewal without counting a second smart balance assignment.
    instance = resolveLaunchAccount();
  }
  const unattended = arg.inheritedUnattended || arg.automationId || arg.automationRunId || arg.surface === "automation";
  if (unattended && (provider === "claude" || provider === "codex")) {
    const { unattendedSubscriptionTurnRefusal } = await import("../bots/unattendedClaude");
    // The reservation or login renewal may have selected a different home.
    const env = harnessPreflightEnv(provider, presetPlan?.env, instance?.id);
    const refusal = await unattendedSubscriptionTurnRefusal(provider, env, worktreePath);
    if (refusal) throw new Error(refusal);
  }
  const presetTarget = arg.presetId && !direct
    ? readPresetLaunchTarget(arg.presetId, resolveMachineAdeDir())
    : null;
  // An explicit null means "the model default" after the renderer rejected a
  // stale level; only an omitted value takes the preset's saved level.
  const requestedReasoningEffort = arg.reasoningEffort !== undefined
    ? arg.reasoningEffort
    : presetTarget?.reasoningEffort ?? null;
  // A CLI is launched with a level the source model offers AND the harness can
  // send. A stale preset, an old draft, or a route with no saved ladder must
  // not put an unsupported level on the command line.
  const reasoningEffort = clampEffortToLadder(
    requestedReasoningEffort,
    (presetTarget?.harness ?? providerKey) as HarnessPresetBody,
    presetTarget?.reasoningTiers,
  ) ?? null;
  const common = {
    ...(provider === "codex" ? { codexComputerUse: await resolveCodexComputerUseMcpConfig() } : {}),
    // The user's own MCP servers: the machine login's when this account's
    // config home lacks them, and `npx` ones without npm's launcher.
    userMcp: await resolveTrackedCliUserMcp({
      provider,
      cwd: worktreePath,
      projectRoot: deps.projectRoot,
      primaryRoot: () => deps.laneService.getPrimaryLane?.()?.worktreePath,
      instance,
      presetEnv: presetPlan?.env ?? null,
    }),
    instance,
  };
  // Resolve after all asynchronous setup. The owning chat service checks the
  // actual account, lane, idle state and history, never a client-supplied UUID.
  const transcript = history ? terminalText(deps.resolveChatHistory!({
    sessionId: history.sessionId, laneId, modelId: arg.model,
  })) : null;
  if (history && !transcript?.trim()) throw new Error("No chat history was found. Start with a message instead.");
  const message = history ? terminalText(history.message).trim() : kickoffPrompt;
  const nativeId = native ? await deps.resolveNativeChat!({
    sessionId: native.sessionId, provider, laneId, instanceId: namedInstanceId, mode: native.mode,
  }) : null;
  if (native && !nativeId) throw new Error("The original session is unavailable. Start with chat history instead.");
  const resumeMetadata = buildCliIdentityResumeMetadata({
    provider,
    targetId: native?.mode === "resume" ? nativeId : provider === "claude" ? sessionId : null,
    permissionMode,
    ...nativeModes,
    model: accountModelId,
    reasoningEffort,
    fastMode: arg.fastMode ?? arg.codexFastMode ?? null,
    ...(provider === "codex" && arg.fastTier === "ultrafast" ? { fastTier: "ultrafast" as const } : {}),
    ...(instance ? { instanceId: instance.id } : {}),
    ...(arg.presetId ? { presetId: arg.presetId } : {}),
    ...(selection.credentialId ? { credentialId: selection.credentialId } : {}),
    disableAutomaticApiKey: selection.disableAutomaticApiKey,
    ...(selection.openCodeSelection ? { openCodeSelection: selection.openCodeSelection } : {}),
    ...(selection.connectionKeyVersion ? { connectionKeyVersion: selection.connectionKeyVersion } : {}),
  });

  if (native && !resumeMetadata) throw new Error("The original account is unavailable.");
  const source = native && nativeId && resumeMetadata ? { ...resumeMetadata, targetId: nativeId } : null;
  const launch = source
    ? (native?.mode === "fork" && provider === "claude"
      ? buildClaudeForkLaunchCommand(source, sessionId, common, { platform: process.platform })
      : buildTrackedCliResumeLaunchCommand(source, common, { platform: process.platform, fork: native?.mode === "fork" }))
    : buildTrackedCliLaunchCommand({
        ...common,
        provider,
        permissionMode,
        ...nativeModes,
        sessionActivityReportingEnabled: deps.sessionActivityReportingEnabled,
        ...(provider === "claude" ? { sessionId } : {}),
        model: accountModelId,
        reasoningEffort,
        ...((provider === "codex" || provider === "claude" || provider === "opencode") && (arg.fastMode ?? arg.codexFastMode) !== undefined
          ? { fastMode: arg.fastMode ?? arg.codexFastMode }
          : {}),
        ...(provider === "codex" && arg.fastTier === "ultrafast" ? { fastTier: "ultrafast" as const } : {}),
        initialPrompt: kickoffPrompt,
        laneWorktreePath: worktreePath,
        // A harness preset for a tracked CLI. The gate is locked: on a harness
        // whose CLI cannot take a key from outside, ADE launches the NATIVE CLI
        // rather than a half-configured one — the preset is dropped with a reason,
        // not silently ignored and not turned into a launch failure.
        ...(presetPlan ? { preset: presetPlan } : {}),
        machineGuidance: cloudMacCliGuidance(),
      });

  const launchedBySessionId = arg.runtimeActor?.kind === "agent"
    ? arg.runtimeActor.chatSessionId?.trim() || null
    : null;
  connectionAdmission?.recheck();
  const result = await deps.ptyService.create({
    sessionId,
    ...(unattended ? { inheritedUnattended: true } : {}),
    ...(launchedBySessionId ? { launchedBySessionId } : {}),
    allowNewSessionId: true,
    chatSessionId: sessionId,
    laneId,
    cols: 100,
    rows: 30,
    title: arg.title?.trim() || LAUNCH_PROFILE_TITLE[provider],
    tracked: true,
    toolType: LAUNCH_PROFILE_TOOL_TYPE[provider],
    startupCommand: launch.startupCommand,
    firstPrompt: message,
    ...(issues.length ? { linearIssues: issues } : {}),
    ...(launch.command !== undefined ? { command: launch.command } : {}),
    ...(launch.args !== undefined ? { args: launch.args } : {}),
    ...(transcript ? {
      initialInput: `${transcript}\n\n--- End of prior conversation ---\n\n${message}`,
      initialInputDelayMs: 750,
    } : {
      ...(launch.initialInput !== undefined ? { initialInput: launch.initialInput } : {}),
      ...(launch.initialInputDelayMs !== undefined ? { initialInputDelayMs: launch.initialInputDelayMs } : {}),
    }),
    ...(launch.env ? { env: launch.env } : {}),
    ...(launch.customInstructions ? { customInstructions: launch.customInstructions } : {}),
    ...(launch.droidSettings ? { droidSettings: launch.droidSettings } : {}),
    ...(resumeMetadata ? { resumeMetadata } : {}),
  }, {
    connectionAdmission,
    ...(native?.mode === "resume" ? { restoringCli: true } : {}),
    ...(deps.openingSubmit && !launchedBySessionId ? { openingSubmit: deps.openingSubmit } : {}),
  });
  accountCommitted = true;

  deps.logger?.info("agentChat.launchCli.created", {
    laneId,
    sessionId: result.sessionId,
    provider,
    attachedLinearIssueCount: attachedLinearIssueIds.length,
  });
  markFeatureFound("cli-chats");

  return {
    sessionId: result.sessionId,
    ptyId: result.ptyId,
    pid: result.pid,
    attachedLinearIssueIds,
  };
  } finally {
    if (!accountCommitted) accountReservation?.release();
  }
}
