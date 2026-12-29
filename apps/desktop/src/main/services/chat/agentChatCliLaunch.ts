import { assertCliModelAllowed } from "../../../shared/adeFreeModels";
import { randomUUID } from "node:crypto";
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
import { harnessPreflightEnv, resolveTrackedCliPreset } from "./harnessPresetLaunch";
import { readPresetLaunchTarget } from "./chatLaunchRoute";
import { clampEffortToLadder, type HarnessPresetBody } from "../../../shared/harnessPresets";
import { resolveMachineAdeDir } from "../../../../../ade-cli/src/services/projects/machineLayout";
import { prepareHarnessLaunch } from "./harnessLaunchPrepare";
import { resolveCodexComputerUseMcpConfig } from "../../utils/codexComputerUse";
import { resolveTrackedCliUserMcp } from "../mcp/trackedCliUserMcp";
import { markFeatureFound } from "../onboarding/featureFound";

type LaneServiceForCliLaunch = Pick<
  ReturnType<typeof createLaneService>,
  "getLaneWorktreePath" | "getLaneBaseAndBranch"
> & Partial<Pick<ReturnType<typeof createLaneService>, "getArchivedCloudComputerLane" | "getCloudComputerLane" | "getPrimaryLane">>;

type PtyServiceForCliLaunch = Pick<ReturnType<typeof createPtyService>, "create">;

type LoggerForCliLaunch = {
  info: (message: string, meta?: Record<string, unknown>) => void;
};

export type AgentChatCliLaunchDeps = {
  laneService: LaneServiceForCliLaunch;
  resolveNativeChat?: (source: { sessionId: string; provider: string; instanceId: string; laneId: string; mode: "resume" | "fork" }) => string;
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

export async function launchAgentChatCli(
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
  assertCliModelAllowed(arg.model);
  if (!isLaunchProfile(providerKey) || providerKey === "shell") {
    throw new Error(`agentChat.launchCli: unsupported provider '${providerKey}'.`);
  }
  // On a cloud computer, the account's sign-in for this provider is written
  // before the CLI starts (P5 §4.4). On a person's own computer this checks the
  // base login; non-base accounts run below.
  await awaitCliProviderLogin(providerKey, { event: "agentChat.launchCli.provider_login", logger: deps.logger });
  const kickoffPrompt =
    typeof arg?.kickoffPrompt === "string" ? arg.kickoffPrompt : "";
  const native = arg.nativeChat;
  if (native !== undefined) {
    if (!native || !deps.resolveNativeChat || arg.runtimeActor || arg.presetId || arg.credentialId
      || arg.automationId || arg.automationRunId || !arg.instanceId?.trim() || kickoffPrompt
      || (provider !== "claude" && provider !== "codex") || typeof native.sessionId !== "string" || !native.sessionId.trim()
      || (native.mode !== "resume" && native.mode !== "fork")) {
      throw new Error("Choose an idle chat and its original account to resume or fork in CLI.");
    }
  } else if (!kickoffPrompt.trim().length) {
    throw new Error("agentChat.launchCli requires a kickoff prompt.");
  }

  const worktreePath = resolveLaneWorktreePath(deps.laneService, laneId);

  // The terminal session id is the Linear link key. For Claude, reuse it as
  // the CLI `--session-id` so resume stays consistent.
  const sessionId = randomUUID();
  const permissionMode = arg.permissionMode ?? (native ? "plan" : "full-auto");
  // A provider's own mode, when the caller picked one the word cannot carry
  // (Droid AGI, Devin Ask). Raw action args are checked here, not trusted.
  const nativeModes = trackedCliNativeModes(provider, arg);

  await prepareHarnessLaunch({
    provider: providerKey,
    presetId: arg.presetId ?? null,
    credentialId: arg.credentialId ?? null,
  });
  const trackedPreset = resolveTrackedCliPreset(providerKey, {
    presetId: arg.presetId ?? null,
    credentialId: arg.credentialId ?? null,
  });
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
  const accountModelId = trackedPreset?.model || arg.model || null;
  const accountReservation = !namedInstanceId && !presetPlan && !arg.credentialId
    ? deps.reserveAccount?.(providerKey, accountModelId) ?? null
    : null;
  const pickedInstanceId = accountReservation
    ? (accountReservation.instanceId ?? null)
    : (!namedInstanceId && !presetPlan && !arg.credentialId
        ? deps.pickAccount?.(providerKey, accountModelId) ?? null
        : null);
  const requestedInstanceId = presetPlan ? null : (namedInstanceId || pickedInstanceId);
  let accountCommitted = false;
  try {
  const resolveLaunchAccount = () => {
    const account = presetPlan ? null : resolveProviderInstanceForLaunch(providerKey, requestedInstanceId);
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
  if (arg.automationId && (provider === "claude" || provider === "codex")) {
    const { unattendedSubscriptionTurnRefusal } = await import("../bots/unattendedClaude");
    // The reservation or login renewal may have selected a different home.
    const env = harnessPreflightEnv(provider, presetPlan?.env, instance?.id);
    const refusal = await unattendedSubscriptionTurnRefusal(provider, env, worktreePath);
    if (refusal) throw new Error(refusal);
  }
  const presetTarget = arg.presetId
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
  const nativeId = native ? deps.resolveNativeChat!({
    sessionId: native.sessionId, provider, laneId, instanceId: namedInstanceId, mode: native.mode,
  }) : null;
  if (native && !nativeId) throw new Error("The original session is unavailable. Choose Handoff instead.");
  const resumeMetadata = buildCliIdentityResumeMetadata({
    provider,
    targetId: native?.mode === "resume" ? nativeId : provider === "claude" ? sessionId : null,
    permissionMode,
    ...nativeModes,
    model: trackedPreset?.model || arg.model || null,
    reasoningEffort,
    fastMode: arg.fastMode ?? arg.codexFastMode ?? null,
    ...(provider === "codex" && arg.fastTier === "ultrafast" ? { fastTier: "ultrafast" as const } : {}),
    ...(instance ? { instanceId: instance.id } : {}),
    ...(arg.presetId ? { presetId: arg.presetId } : {}),
    ...(arg.credentialId ? { credentialId: arg.credentialId } : {}),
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
        model: trackedPreset?.model || arg.model || null,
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
  const result = await deps.ptyService.create({
    sessionId,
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
    firstPrompt: kickoffPrompt,
    ...(issues.length ? { linearIssues: issues } : {}),
    ...(launch.command !== undefined ? { command: launch.command } : {}),
    ...(launch.args !== undefined ? { args: launch.args } : {}),
    ...(launch.initialInput !== undefined
      ? { initialInput: launch.initialInput }
      : {}),
    ...(launch.initialInputDelayMs !== undefined
      ? { initialInputDelayMs: launch.initialInputDelayMs }
      : {}),
    ...(launch.env ? { env: launch.env } : {}),
    ...(launch.customInstructions ? { customInstructions: launch.customInstructions } : {}),
    ...(launch.droidSettings ? { droidSettings: launch.droidSettings } : {}),
    ...(resumeMetadata ? { resumeMetadata } : {}),
  }, deps.openingSubmit && !launchedBySessionId ? { openingSubmit: deps.openingSubmit } : undefined);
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
