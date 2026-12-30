import { createWorkToolShowRequests } from "../workTools/workToolShowRequests";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SyncCommandPayload, SyncPairingConnectInfo, SyncWebPairingInfo } from "../../../../desktop/src/shared/types";
import { openKvDb } from "../../../../desktop/src/main/services/state/kvDb";
import { createApplePlanPrefsStore } from "../../../../desktop/src/main/services/apple/applePlanPrefs";
import { parsePairingQrText } from "../../../../desktop/src/shared/pairingQr";
import {
  LEGACY_MAX_CHAT_ATTACHMENT_BYTES,
  legacyAttachmentCapMessage,
} from "../../../../desktop/src/shared/chatAttachmentLimits";
import {
  createSyncRemoteCommandService,
  isLiveSessionCommand,
  ShowConnection,
  evaluateRemoteCommandPolicy,
  SyncRemoteCommandResultTooLargeError,
} from "./syncRemoteCommandService";
import { createBrainRoutedCommandHandler } from "./brainRoutedCommands";
import { isLaneShareGuestCommand, LANE_SHARE_GUEST_COMMANDS } from "./laneShareGuestPolicy";
import {
  ATTACHMENT_UPLOAD_PATH,
  createAttachmentUploadRegistry,
  type AttachmentUploadRegistry,
} from "./attachmentUploadService";
import { resetSharedProviderInstanceStoresForTests } from "../providerInstances/providerInstanceStore";

function makePayload(
  action: string,
  args: Record<string, unknown> = {},
): SyncCommandPayload {
  return { commandId: "cmd-1", action, args };
}

function createService(options?: {
  agentChatService?: Record<string, unknown>;
  chatLaunchService?: Record<string, unknown>;
  aiIntegrationService?: Record<string, unknown>;
  ctoStateService?: Record<string, unknown>;
  cursorCloudFleetService?: Record<string, unknown>;
  conflictService?: Record<string, unknown>;
  diffService?: Record<string, unknown>;
  externalSessionsService?: Record<string, unknown>;
  gitService?: Record<string, unknown>;
  githubService?: Record<string, unknown>;
  laneService?: Record<string, unknown>;
  operationService?: Record<string, unknown>;
  prService?: Record<string, unknown>;
  projectRoot?: string;
  runtimeProjectId?: string;
  ptyService?: Record<string, unknown>;
  sessionActivityReportingEnabled?: boolean;
  sessionDeltaService?: Record<string, unknown>;
  sessionService?: Record<string, unknown>;
  projectConfigService?: Record<string, unknown>;
  db?: Record<string, unknown>;
  syncPinStore?: Record<string, unknown>;
  getPairingConnectInfo?: () => SyncPairingConnectInfo | null;
  issueRuntimeHostPairingGrant?: () => string;
  isCloudRelayEnabled?: () => boolean;
  linearCredentialService?: Record<string, unknown>;
  linearOAuthService?: Record<string, unknown>;
  laneEnvironmentService?: Record<string, unknown>;
  portAllocationService?: Record<string, unknown>;
  getLinearIssueTracker?: () => Record<string, unknown> | null;
  getJiraService?: () => Record<string, unknown> | null;
  usageTrackingService?: Record<string, unknown>;
  productAnalyticsService?: Record<string, unknown>;
  accountSettingsStore?: Record<string, unknown>;
  getProxyService?: () => { status: ReturnType<typeof vi.fn> } | null;
  pushPublisherService?: Record<string, unknown>;
  attachmentUploads?: AttachmentUploadRegistry | null;
  personalChatScope?: {
    call: ReturnType<typeof vi.fn>;
    streamEvents?: ReturnType<typeof vi.fn>;
    answerCloudTierRequest?: ReturnType<typeof vi.fn>;
  };
  remoteCommandResultMaxBytes?: number;
  workToolsStateService?: Record<string, unknown>;
  builtInBrowserService?: Record<string, unknown>;
  cloudPhoneActions?: () => Record<string, unknown> | null;
}) {
  const ptyService = {
    resumeSession: vi.fn().mockResolvedValue({
      sessionId: "session-1",
      ptyId: "pty-1",
      session: { id: "session-1", status: "running" },
    }),
    ensureResumeTargets: vi.fn().mockResolvedValue(undefined),
    enrichSessions: vi.fn((sessions: unknown[]) => sessions),
    getRuntimeState: vi.fn(() => "idle"),
    setSessionRuntimeState: vi.fn(),
    listTerminals: vi.fn().mockReturnValue([]),
    activeForChat: vi.fn().mockReturnValue(null),
    ...options?.ptyService,
  };
  const sessionService = {
    list: vi.fn().mockReturnValue([]),
    get: vi.fn().mockReturnValue(null),
    updateMeta: vi.fn(),
    ...options?.sessionService,
  };
  const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() };
  const service = createSyncRemoteCommandService({
    runtimeProjectId: options?.runtimeProjectId,
    ...(options?.db ? { db: options.db } : {}),
    ...(options?.projectRoot ? { projectRoot: options.projectRoot } : {}),
    laneService: options?.laneService ?? {},
    prService: options?.prService ?? {},
    ptyService,
    sessionActivityReportingEnabled: options?.sessionActivityReportingEnabled,
    sessionService,
    ...(options?.sessionDeltaService ? { sessionDeltaService: options.sessionDeltaService } : {}),
    fileService: {},
    ...(options?.gitService ? { gitService: options.gitService } : {}),
    ...(options?.githubService ? { githubService: options.githubService } : {}),
    ...(options?.diffService ? { diffService: options.diffService } : {}),
    ...(options?.conflictService ? { conflictService: options.conflictService } : {}),
    ...(options?.operationService ? { operationService: options.operationService } : {}),
    ...(options?.projectConfigService ? { projectConfigService: options.projectConfigService } : {}),
    ...(options?.agentChatService ? { agentChatService: options.agentChatService } : {}),
    ...(options?.chatLaunchService ? { chatLaunchService: options.chatLaunchService } : {}),
    ...(options?.aiIntegrationService ? { aiIntegrationService: options.aiIntegrationService } : {}),
    ...(options?.ctoStateService ? { ctoStateService: options.ctoStateService } : {}),
    ...(options?.cursorCloudFleetService ? { cursorCloudFleetService: options.cursorCloudFleetService } : {}),
    ...(options?.externalSessionsService ? { externalSessionsService: options.externalSessionsService } : {}),
    ...(options?.syncPinStore ? { syncPinStore: options.syncPinStore } : {}),
    ...(options?.getPairingConnectInfo ? { getPairingConnectInfo: options.getPairingConnectInfo } : {}),
    ...(options?.issueRuntimeHostPairingGrant
      ? { issueRuntimeHostPairingGrant: options.issueRuntimeHostPairingGrant }
      : {}),
    ...(options?.isCloudRelayEnabled ? { isCloudRelayEnabled: options.isCloudRelayEnabled } : {}),
    ...(options?.linearCredentialService ? { linearCredentialService: options.linearCredentialService } : {}),
    ...(options?.linearOAuthService ? { linearOAuthService: options.linearOAuthService } : {}),
    ...(options?.laneEnvironmentService ? { laneEnvironmentService: options.laneEnvironmentService } : {}),
    ...(options?.portAllocationService ? { portAllocationService: options.portAllocationService } : {}),
    ...(options?.getLinearIssueTracker ? { getLinearIssueTracker: options.getLinearIssueTracker } : {}),
    ...(options?.getJiraService ? { getJiraService: options.getJiraService } : {}),
    ...(options?.usageTrackingService ? { usageTrackingService: options.usageTrackingService } : {}),
    ...(options?.productAnalyticsService ? { productAnalyticsService: options.productAnalyticsService } : {}),
    ...(options?.accountSettingsStore ? { accountSettingsStore: options.accountSettingsStore } : {}),
    ...(options?.getProxyService ? { getProxyService: options.getProxyService } : {}),
    ...(options?.pushPublisherService ? { pushPublisherService: options.pushPublisherService } : {}),
    ...(options?.personalChatScope ? { personalChatScope: options.personalChatScope } : {}),
    ...(options?.attachmentUploads ? { attachmentUploads: options.attachmentUploads } : {}),
    ...(options?.workToolsStateService ? { workToolsStateService: options.workToolsStateService } : {}),
    ...(options?.builtInBrowserService ? { builtInBrowserService: options.builtInBrowserService } : {}),
    ...(options?.cloudPhoneActions ? { cloudPhoneActions: options.cloudPhoneActions } : {}),
    ...(options?.remoteCommandResultMaxBytes != null
      ? { remoteCommandResultMaxBytes: options.remoteCommandResultMaxBytes }
      : {}),
    logger,
  } as any);
  return { service, ptyService, sessionService, externalSessionsService: options?.externalSessionsService, logger };
}

function makePairingConnectInfo(
  addressCandidates: SyncPairingConnectInfo["addressCandidates"] = [{ host: "10.0.0.2", kind: "lan" }],
): SyncPairingConnectInfo {
  return {
    hostIdentity: {
      deviceId: "host-device",
      siteId: "host-site",
      name: "Arul's Mac Studio",
      platform: "macOS",
      deviceType: "desktop",
    },
    port: 8787,
    addressCandidates,
  };
}

describe("createSyncRemoteCommandService", () => {
  it("routes model and unpin edits to the tracked CLI before the chat updater", async () => {
    const updateAgentCliSession = vi.fn(async () => ({ id: "cli" }));
    const updateSession = vi.fn();
    const { service } = createService({ agentChatService: { updateAgentCliSession, updateSession } });
    const args = { sessionId: "cli", model: "openai/gpt-5.6-sol", pinned: false };
    await service.execute(makePayload("chat.updateSession", args));
    expect(updateAgentCliSession).toHaveBeenCalledWith(args);
    expect(updateSession).not.toHaveBeenCalled();
  });

  it("attributes CLI typing to the paired phone or browser and ignores origin claims on the wire", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-origin-"));
    const typeIntoAgentCliWhenFree = vi.fn(async () => ({ outcome: "delivered" }));
    const { service, logger } = createService({ agentChatService: { typeIntoAgentCliWhenFree } });
    const ingress = createBrainRoutedCommandHandler({
      router: {
        resolveProjectId: () => "project-1", listDescriptors: async () => [],
        getDescriptor: async (_id, action) => service.getDescriptor(action),
        execute: (payload, context) => service.execute(payload, context),
      },
      send: () => true, onRosterDirty: () => {}, ledgerPath: path.join(dir, "ledger.json"), logger,
    });
    try {
      const args = { sessionId: "s", text: "review", cliOrigin: "desktop", inputOrigin: { clientId: "claimed" } };
      for (const peerDeviceType of ["phone", "browser", "desktop"]) {
        const peer = { ws: {} as never, metadata: { deviceId: peerDeviceType } as never, pairingRecord: { peerDeviceType } as never };
        await ingress.handle(peer, peerDeviceType, {
          commandId: peerDeviceType, projectId: "project-1", action: "chat.typeIntoCli", args,
        }, null, () => true);
      }
      expect(typeIntoAgentCliWhenFree.mock.calls).toEqual(["mobile", "desktop", undefined].map((origin) => [
        { sessionId: "s", text: "review", holdUntilFree: true }, origin ? { trustedOrigin: origin } : undefined,
      ]));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires a live controller and the brain token for remote voice mutations", async () => {
    const stopGeminiVoice = vi.fn();
    const stopCodexRealtime = vi.fn();
    const startCodexRealtime = vi.fn();
    const syncGeminiVoiceState = vi.fn();
    const { service } = createService({
      agentChatService: { stopGeminiVoice, stopCodexRealtime, startCodexRealtime, syncGeminiVoiceState },
    });
    for (const action of [
      "chat.executeGeminiVoiceTool", "chat.syncGeminiVoiceState", "chat.stopGeminiVoice",
      "chat.getCodexRealtimeState", "chat.stopCodexRealtime",
    ]) {
      expect(service.getDescriptor(action)?.policy).toMatchObject({ viewerAllowed: false, controllerAllowed: true, queueable: false });
      const payload = makePayload(action, { sessionId: "s", controller: true, name: "read", callId: "c" });
      await expect(service.execute(payload)).rejects.toThrow(/voice request/);
      await expect(service.execute(payload, { controller: true })).rejects.toThrow(/Missing voice/);
    }
    expect(stopGeminiVoice).not.toHaveBeenCalled();
    expect(stopCodexRealtime).not.toHaveBeenCalled();
    // OpenAI's parser rejects an offer whose last CRLF was trimmed.
    const sdp = "v=0\r\ns=-\r\n";
    await service.execute(makePayload("chat.startCodexRealtime", { sessionId: "s", sdp }), { controller: true });
    expect(startCodexRealtime).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "s", sdp }));
    // Phones already shipped mark "talking, no words yet" with a blank; refusing it ended their calls.
    await service.execute(makePayload("chat.syncGeminiVoiceState", { sessionId: "s", token: "t", userSpokeText: " " }), { controller: true });
    expect(syncGeminiVoiceState).toHaveBeenCalledWith(expect.objectContaining({ userSpokeText: " " }));
    const stop = { sessionId: "s", token: "t", endReason: "idle_timeout" };
    await service.execute(makePayload("chat.stopCodexRealtime", stop), { controller: true });
    expect(stopCodexRealtime).toHaveBeenCalledWith(expect.objectContaining(stop));
    await expect(service.execute(makePayload("chat.stopCodexRealtime", { ...stop, endReason: "x" }), { controller: true }))
      .rejects.toThrow(/stop reason/);
  });

  it("excludes private sign-in terminal replies from replay and their arguments from remote-use notifications", () => {
    expect(isLiveSessionCommand("pty.createAuthTerminal")).toBe(true);
    expect(isLiveSessionCommand("pty.authTerminal")).toBe(true);
  });

  it("keeps every voice call command out of the replay ledger, a scout's included", () => {
    expect(isLiveSessionCommand("chat.getCodexRealtimeState")).toBe(true);
    expect(isLiveSessionCommand("bots.call", { method: "chat.syncGeminiVoiceState" })).toBe(true);
    expect(isLiveSessionCommand("bots.call", { method: "chat.send" })).toBe(false);
  });

  it("restricts show acknowledgements to the socket that received the pending request", async () => {
    const show = createWorkToolShowRequests({ emitEvent: () => {} });
    const { service } = createService({ workToolsStateService: { subscribeShowRequests: show.subscribeShowRequests.bind(show) } });
    const connection = new ShowConnection();
    const ids: string[] = [];
    const showSink = { projectId: "p", connection, send: (event: { request: { requestId: string } }) => {
      ids.push(event.request.requestId);
      return true;
    } };
    const subscribe = makePayload("workTools.subscribeShow", { subscriptionId: "sub" });
    const context = { controller: true, showSink };
    await service.execute(subscribe, context);
    const result = show.show({ surface: "browser", chatSessionId: "s" });
    const other = { ...context, showSink: { ...showSink, connection: new ShowConnection() } };
    await service.execute(subscribe, other);
    expect(ids).toHaveLength(1);
    const ack = makePayload("workTools.acknowledgeShow", { subscriptionId: "sub", requestId: ids[0], status: "shown" });
    expect(await service.execute(ack, other)).toEqual({ ok: false });
    expect(await service.execute(ack, context)).toEqual({ ok: true });
    expect((await result).status).toBe("shown");
    expect(await service.execute(ack, context)).toEqual({ ok: false });
    connection.dispose();
    other.showSink.connection.dispose();
    show.dispose();
  });

  it("keeps usage triggers off viewer summaries even when the request claims controller access", async () => {
    const getTurnUsageSummary = vi.fn().mockResolvedValue({ turns: 1, recent: [{ turnId: "t", trigger: "pr_watch" }] });
    const { service } = createService({ usageTrackingService: { getTurnUsageSummary } });
    const grouped = makePayload("usage.getTurnUsageSummary", { groupBy: "trigger", controller: true });
    const recent = makePayload("usage.getTurnUsageSummary", { recent: 1 });
    for (const context of [{}, { controller: true, readOnly: true }]) {
      await expect(service.execute(grouped, context)).rejects.toThrow(/owner/);
      await expect(service.execute(recent, context)).resolves.toEqual({ turns: 1, recent: [{ turnId: "t" }] });
    }
    await expect(service.execute(grouped, { controller: true })).resolves.toMatchObject({ recent: [{ trigger: "pr_watch" }] });
  });

  it("revokes only the host project's selected Apple spending scope and exposes inherited grants", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "apple-revoke-"));
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const db = await openKvDb(path.join(projectRoot, "test.db"), logger as Parameters<typeof openKvDb>[1]);
    try {
      const projectId = "runtime-project";
      const { service } = createService({ db, projectRoot, runtimeProjectId: projectId });
      const store = createApplePlanPrefsStore({ db });
      const scope = { projectId, resource: "cloud_iphone", laneId: "lane" } as const;
      for (const grant of [scope, { ...scope, laneId: null }, { ...scope, projectId: "other" }]) {
        store.setSpendConsent({ ...grant, capMinutesPerDay: 30 }, { writer: "plan-ask-card" });
      }
      const revoke = (laneId: string | null) => service.execute(makePayload("apple.clearSpendConsent", {
        resource: scope.resource, laneId, projectId: "other",
      }));
      await expect(revoke(scope.laneId)).resolves.toMatchObject({ cleared: true, inheritedProjectGrant: true });
      expect(store.getSpendConsent(scope).scope).toBe("project");
      await revoke(null);
      expect(store.getSpendConsent(scope).consent).toBeNull();
      expect(store.getSpendConsent({ ...scope, projectId: "other" }).scope).toBe("lane");
    } finally {
      db.close();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("requires an explicit batch approval decision instead of turning malformed input into a denial", async () => {
    const resolveCrossMachineBatchMoveApproval = vi.fn();
    const { service } = createService({ agentChatService: { resolveCrossMachineBatchMoveApproval } });

    for (const approve of [undefined, null, "yes"]) {
      await expect(service.execute(makePayload("chat.resolveCrossMachineBatchMoveApproval", {
        batchId: "batch-1",
        ...(approve === undefined ? {} : { approve }),
      }))).rejects.toThrow(/requires a boolean approve value/);
    }
    expect(resolveCrossMachineBatchMoveApproval).not.toHaveBeenCalled();

    await service.execute(makePayload("chat.resolveCrossMachineBatchMoveApproval", {
      batchId: "batch-1",
      approve: false,
    }));
    expect(resolveCrossMachineBatchMoveApproval).toHaveBeenCalledWith({ batchId: "batch-1", approve: false });
  });

  it("restricts credential-backed CLI launches to paired controllers", () => {
    const { service } = createService();

    expect(service.getDescriptor("work.startCliSession")?.policy).toEqual({
      viewerAllowed: false,
      controllerAllowed: true,
      queueable: true,
    });
  });

  it("strips a client-sent runtimeActor from chat.create and chat.startLaunch before the chat service sees it", async () => {
    const createSession = vi.fn(async (_args: Record<string, unknown>) => ({ id: "chat-1", laneId: "lane-1", provider: "codex", model: "openai/gpt-5.5" }));
    const getSessionSummary = vi.fn().mockResolvedValue({ sessionId: "chat-1", laneId: "lane-1" });
    const start = vi.fn(async (args: unknown) => ({ launchId: (args as { launchId: string }).launchId, phase: "running" }));
    const { service } = createService({
      agentChatService: { createSession, getSessionSummary, getAvailableModels: vi.fn().mockResolvedValue([]) },
      chatLaunchService: { start, list: vi.fn(() => []) },
    });

    await service.execute(makePayload("chat.create", {
      laneId: "lane-1",
      provider: "codex",
      model: "openai/gpt-5.5",
      runtimeActor: { kind: "cto" },
    }));
    expect(createSession).toHaveBeenCalledTimes(1);
    const created = createSession.mock.calls[0]![0] as Record<string, unknown>;
    expect(created).toMatchObject({ laneId: "lane-1", provider: "codex", model: "openai/gpt-5.5" });
    expect(created).not.toHaveProperty("runtimeActor");

    await service.execute(makePayload("chat.startLaunch", {
      kind: "chat",
      mode: "foreground",
      launchId: "6f1c2a4e-1b2c-4d5e-8f90-123456789abc",
      laneId: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      laneName: "fix-flaky-test",
      prompt: "fix the flaky test",
      runtimeActor: { kind: "cto" },
      chat: {
        create: { provider: "codex", model: "openai/gpt-5.5", runtimeActor: { kind: "cto" } },
        message: { text: "fix the flaky test" },
      },
    }));
    expect(start).toHaveBeenCalledTimes(1);
    const launch = start.mock.calls[0]![0] as Record<string, any>;
    expect(launch).not.toHaveProperty("runtimeActor");
    expect(launch.chat.create).toMatchObject({ provider: "codex", model: "openai/gpt-5.5" });
    expect(launch.chat.create).not.toHaveProperty("runtimeActor");
  });

  it("advertises Cursor Cloud writes as controller-only and invalidates fleet reads", async () => {
    const invalidateCache = vi.fn();
    const createCursorCloudRun = vi.fn().mockResolvedValue({ agent: { agentId: "agent-1" }, run: { runId: "run-1" } });
    const cursorCloudFollowUp = vi.fn().mockResolvedValue({ runId: "run-2", status: "running" });
    const { service } = createService({
      aiIntegrationService: { createCursorCloudRun },
      agentChatService: { cursorCloudFollowUp },
      cursorCloudFleetService: { invalidateCache },
    });

    for (const action of [
      "ai.createCursorCloudRun",
      "ai.archiveCursorCloudAgent",
      "ai.unarchiveCursorCloudAgent",
      "ai.deleteCursorCloudAgent",
      "ai.cancelCursorCloudRun",
      "ai.cursorCloudFollowUp",
      "ai.cursorCloudResolveLane",
      "ai.cursorCloudPullIntoLane",
      "ai.cursorCloudStopRun",
    ]) {
      expect(service.getDescriptor(action)).toEqual(expect.objectContaining({
        policy: expect.objectContaining({ viewerAllowed: false, controllerAllowed: true }),
      }));
    }

    await service.execute(makePayload("ai.createCursorCloudRun", {
      promptText: "launch",
      repoUrl: "https://github.com/acme/project",
    }));
    await service.execute(makePayload("ai.cursorCloudFollowUp", {
      agentId: "agent-1",
      prompt: "continue",
    }));
    expect(invalidateCache).toHaveBeenCalledTimes(2);
  });

  it("stops waiting for transcript pulls when the execution signal aborts", async () => {
    const getChatTranscriptPage = vi.fn(() => new Promise<never>(() => {}));
    const { service } = createService({
      agentChatService: { getChatTranscriptPage },
    });
    const controller = new AbortController();
    const pending = service.execute(
      makePayload("chat.getTranscript", { sessionId: "chat-1", cursorKind: "byte" }),
      { signal: controller.signal },
    );
    controller.abort(new Error("peer closed"));
    await expect(pending).rejects.toThrow("peer closed");
    expect(getChatTranscriptPage).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "chat-1",
      signal: controller.signal,
    }));
  });

  it("takes the answer to a personal chat's size request in the chat's own runtime, never in the open project", async () => {
    const answerCloudTierRequest = vi.fn(async () => ({ answered: true, toldAgent: true }));
    const { service } = createService({
      agentChatService: { getSessionSummary: async (sessionId: string) => (sessionId === "project-chat" ? { sessionId } : null) },
      personalChatScope: { call: vi.fn(), answerCloudTierRequest },
    });
    const answer = (chatSessionId: string) => service.execute(makePayload("cloud.write", {
      action: "tier_request_answer",
      args: { chatSessionId, requestId: "req-1", answer: "now", outcome: "online" },
    }));
    await expect(answer("personal-chat")).resolves.toEqual({ answered: true, toldAgent: true });
    // The project's own chat stays with its project (which has no DAEX Cloud here).
    await expect(answer("project-chat")).rejects.toThrow(/tier_request_answer/);
    expect(answerCloudTierRequest).toHaveBeenCalledTimes(1);
  });

  it("lets a paired phone set the folder for new lanes, answered by the publishing brain only", async () => {
    const { service } = createService();

    // The phone shows "Use for new lanes" only when this descriptor allows a
    // controller, and sends it to the computer that holds the folder.
    expect(service.getDescriptor("projects.setMainCheckout")).toEqual({
      action: "projects.setMainCheckout",
      scope: "runtime",
      policy: { viewerAllowed: false, controllerAllowed: true, queueable: false },
    });
    // A brain that does not publish this computer's projects says so.
    await expect(service.execute(makePayload("projects.setMainCheckout", { checkoutId: "project-1" })))
      .resolves.toMatchObject({ ok: false, code: "not_publishing" });
  });

  it("registers CTO-gated Linear credential commands and refreshes status after each mutation", async () => {
    let token: string | null = null;
    let authMode: "manual" | "oauth" | null = null;
    let tokenExpiresAt: string | null = null;
    const linearCredentialService = {
      getStatus: vi.fn(() => ({
        tokenStored: token != null,
        authMode,
        tokenExpiresAt,
        oauthConfigured: true,
      })),
      setToken: vi.fn((nextToken: string) => {
        token = nextToken;
        authMode = "manual";
        tokenExpiresAt = null;
      }),
      setOAuthToken: vi.fn((next: { accessToken: string; expiresAt?: string | null }) => {
        token = next.accessToken;
        authMode = "oauth";
        tokenExpiresAt = next.expiresAt ?? null;
      }),
      clearToken: vi.fn(() => {
        token = null;
        authMode = null;
        tokenExpiresAt = null;
      }),
    };
    const getConnectionStatus = vi.fn(async () => token === "invalid-token"
      ? {
          connected: false,
          viewerId: null,
          viewerName: null,
          organizationId: null,
          organizationName: null,
          organizationUrlKey: null,
          organizationLogoUrl: null,
          message: "Linear rejected the API key.",
        }
      : {
          connected: true,
          viewerId: "viewer-1",
          viewerName: "Ada",
          organizationId: "org-1",
          organizationName: "Acme",
          organizationUrlKey: "acme",
          organizationLogoUrl: "https://example.com/acme.png",
          message: null,
        });
    const startExternalSession = vi.fn(async () => ({
      sessionId: "linear-oauth-mobile-1",
      authorizeUrl: "https://linear.app/oauth/authorize?state=state-1",
      expiresAt: "2026-07-18T12:05:00.000Z",
    }));
    const completeExternalSession = vi.fn(async () => {
      linearCredentialService.setOAuthToken({
        accessToken: "oauth-access-token",
        expiresAt: "2026-07-18T14:00:00.000Z",
      });
      return { ok: true as const };
    });
    const { service } = createService({
      linearCredentialService,
      linearOAuthService: { startExternalSession, completeExternalSession },
      getLinearIssueTracker: () => ({ getConnectionStatus }),
    });
    // The interactive OAuth pair stays open to paired viewers. Who may save a
    // key or disconnect is in the test below.
    const viewerMutationActions = [
      "cto.startLinearMobileOAuth",
      "cto.startLinearWebOAuth",
      "cto.completeLinearMobileOAuth",
    ] as const;
    for (const action of viewerMutationActions) {
      expect(service.getDescriptor(action)).toEqual({
        action,
        scope: "project",
        policy: { viewerAllowed: true },
      });
    }
    await expect(service.execute(makePayload("cto.startLinearMobileOAuth"))).resolves.toEqual({
      sessionId: "linear-oauth-mobile-1",
      authorizeUrl: "https://linear.app/oauth/authorize?state=state-1",
      expiresAt: "2026-07-18T12:05:00.000Z",
    });
    expect(startExternalSession).toHaveBeenCalledWith({
      redirectUri: "https://ade-github-webhook-relay.arulsharma1028.workers.dev/linear/oauth/callback",
    });

    // DAEX Web says which address it runs on; only its own addresses get a state that returns there.
    await service.execute(makePayload("cto.startLinearWebOAuth", { returnOrigin: "https://app.daex.dev" }));
    expect(startExternalSession).toHaveBeenLastCalledWith({
      redirectUri: "https://ade-github-webhook-relay.arulsharma1028.workers.dev/linear/oauth/callback",
      stateMark: "web-daex",
    });
    await expect(service.execute(makePayload("cto.startLinearWebOAuth", { returnOrigin: "https://app.daex.dev.example" })))
      .rejects.toThrow("can't come back");
    expect(startExternalSession).toHaveBeenCalledTimes(2);

    await expect(service.execute(makePayload("cto.completeLinearMobileOAuth", {
      sessionId: "linear-oauth-mobile-1",
      code: "authorization-code",
      state: "state-1",
    }))).resolves.toMatchObject({
      tokenStored: true,
      connected: true,
      authMode: "oauth",
      viewerName: "Ada",
      organizationName: "Acme",
    });
    expect(completeExternalSession).toHaveBeenCalledWith({
      sessionId: "linear-oauth-mobile-1",
      code: "authorization-code",
      state: "state-1",
    });

    await expect(service.execute(makePayload("cto.setLinearToken", {
      token: "manual-token",
    }))).resolves.toMatchObject({
      tokenStored: true,
      connected: true,
      authMode: "manual",
    });
    expect(linearCredentialService.setToken).toHaveBeenLastCalledWith("manual-token");

    await expect(service.execute(makePayload("cto.setLinearToken", {
      token: "invalid-token",
    }))).resolves.toMatchObject({
      tokenStored: true,
      connected: false,
      authMode: "manual",
      message: "Linear rejected the API key.",
    });

    await expect(service.execute(makePayload("cto.clearLinearToken"))).resolves.toMatchObject({
      tokenStored: false,
      connected: false,
      authMode: null,
      message: "Linear token not configured.",
    });
    expect(linearCredentialService.clearToken).toHaveBeenCalledTimes(1);
  });

  it("lets only the person's own phone or browser change a connection or a Jira issue, and keeps no copy of a key", async () => {
    const connect = vi.fn(async (_key: { apiToken: string }) => ({ connected: true }));
    const addComment = vi.fn(async () => ({ id: "comment-1" }));
    const setToken = vi.fn();
    const { service, logger } = createService({
      getJiraService: () => ({ connect, addComment }),
      linearCredentialService: { setToken, getStatus: () => ({ tokenStored: true, authMode: "manual", tokenExpiresAt: null, oauthConfigured: true }) },
    });
    const personOnly = [
      "cto.setLinearToken", "cto.clearLinearToken", "jira.connect", "jira.disconnect",
      "jira.addComment", "jira.updateIssue", "jira.transitionIssue", "jira.createIssue",
    ];
    for (const action of personOnly) {
      expect(service.getDescriptor(action)).toEqual({
        action,
        scope: "project",
        policy: { viewerAllowed: false, controllerAllowed: true, queueable: false },
      });
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-connection-writes-"));
    const ledgerPath = path.join(dir, "ledger.json");
    const sent: string[] = [];
    // The brain with no project host open. The project host asks the same gate (`evaluateRemoteCommandPolicy`).
    const ingress = createBrainRoutedCommandHandler({
      router: {
        resolveProjectId: () => "project-1",
        listDescriptors: async () => [],
        getDescriptor: async (_projectId, action) => service.getDescriptor(action),
        execute: (payload) => service.execute(payload),
      },
      send: (_ws, type, payload) => sent.push(`${type} ${JSON.stringify(payload)}`) > 0,
      onRosterDirty: () => {},
      ledgerPath,
      logger,
    });
    const run = async (device: string, record: object | null, commandId: string, action: string) => {
      sent.length = 0;
      const peer = { ws: {} as never, metadata: { deviceId: device } as never, pairingRecord: record as never };
      const args = {
        "jira.connect": { siteUrl: "https://a.atlassian.net", email: "a@example.test", apiToken: "secret-key" },
        "cto.setLinearToken": { token: "secret-key" },
        "jira.addComment": { key: "A-1", body: "Hello" },
      }[action] ?? {};
      await ingress.handle(peer, commandId, { commandId, projectId: "project-1", action, args }, null, () => true);
      return sent.at(-1);
    };
    try {
      for (const action of personOnly) {
        // Another desktop, a VPS, a peer with the computer's own token, and a guest of a shared lane.
        for (const [index, record] of [{ peerDeviceType: "desktop" }, { peerDeviceType: "vps" }, null].entries()) {
          expect(await run(`other-${index}`, record, `${action}-${index}`, action)).toContain("forbidden_command");
        }
        expect(evaluateRemoteCommandPolicy({
          action,
          descriptor: service.getDescriptor(action),
          peer: { pairingRecord: { peerDeviceType: "browser" } as never, laneShareGuest: {} },
          requestedProjectId: "project-1",
          hostProjectId: "project-1",
        })?.code).toBe("forbidden_command");
      }
      for (const write of [connect, addComment, setToken]) expect(write).not.toHaveBeenCalled();

      const answers = [];
      for (const [device, record] of [["phone", { peerPlatform: "iOS", peerDeviceType: "phone" }], ["browser", { peerDeviceType: "browser" }]] as const) {
        // The second one is the same command after a lost answer: it runs once.
        answers.push(await run(device, record, "connect-1", "jira.connect"), await run(device, record, "connect-1", "jira.connect"));
      }
      expect(answers.every((answer) => answer?.includes('"connected":true'))).toBe(true);
      expect(connect).toHaveBeenCalledTimes(2);
      for (const action of ["cto.setLinearToken", "jira.addComment"]) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const answer = await run("browser", { peerDeviceType: "browser" }, `${action}-1`, action);
          expect(answer).toContain('"ok":true');
          answers.push(answer);
        }
      }
      expect(setToken.mock.calls).toEqual([["secret-key"]]);
      expect(addComment).toHaveBeenCalledTimes(1);
      connect.mockRejectedValueOnce(new Error("Jira refused this key."));
      const refused = await run("browser", { peerDeviceType: "browser" }, "connect-2", "jira.connect");
      expect(refused).toContain("Jira refused this key.");
      expect([...answers, refused].join()).not.toContain("secret-key");
      expect(fs.existsSync(ledgerPath)).toBe(false);
      expect(JSON.stringify([logger.debug, logger.info, logger.warn, logger.error].map((log) => log.mock.calls))).not.toContain("secret-key");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the existing Linear connection when a mobile OAuth reconnect fails", async () => {
    // Regression for the /quality F4 finding: an already-connected user taps
    // Reconnect and the fresh exchange fails (state mismatch / transient). The
    // stored token is untouched, so the command must report the ACTUAL status
    // (still connected) with the failure reason attached — never a false
    // disconnected status that wipes the connected UI.
    const linearCredentialService = {
      getStatus: vi.fn(() => ({
        tokenStored: true,
        authMode: "oauth" as const,
        tokenExpiresAt: "2026-07-18T14:00:00.000Z",
        oauthConfigured: true,
      })),
      setToken: vi.fn(),
      setOAuthToken: vi.fn(),
      clearToken: vi.fn(),
    };
    const getConnectionStatus = vi.fn(async () => ({
      connected: true,
      viewerId: "viewer-1",
      viewerName: "Ada",
      organizationId: "org-1",
      organizationName: "Acme",
      organizationUrlKey: "acme",
      organizationLogoUrl: "https://example.com/acme.png",
      message: null,
    }));
    const startExternalSession = vi.fn(async () => ({
      sessionId: "linear-oauth-mobile-2",
      authorizeUrl: "https://linear.app/oauth/authorize?state=state-2",
      expiresAt: "2026-07-18T12:05:00.000Z",
    }));
    const completeExternalSession = vi.fn(async () => ({
      ok: false as const,
      message: "Linear OAuth state did not match the active sign-in. Start a new sign-in and try again.",
    }));
    const { service } = createService({
      linearCredentialService,
      linearOAuthService: { startExternalSession, completeExternalSession },
      getLinearIssueTracker: () => ({ getConnectionStatus }),
    });

    const result = await service.execute(makePayload("cto.completeLinearMobileOAuth", {
      sessionId: "linear-oauth-mobile-2",
      code: "authorization-code",
      state: "stale-state",
    }));

    expect(result).toMatchObject({
      tokenStored: true,
      connected: true,
      authMode: "oauth",
      viewerName: "Ada",
      organizationName: "Acme",
      message: "Linear OAuth state did not match the active sign-in. Start a new sign-in and try again.",
    });
    expect(linearCredentialService.clearToken).not.toHaveBeenCalled();
  });

  it("issues a desktop-only server grant in sync.getDesktopPairingInfo", async () => {
    const issueRuntimeHostPairingGrant = vi.fn(() => "runtime-grant-1");
    const { service } = createService({
      syncPinStore: {
        getPin: vi.fn(() => "428193"),
        hasPin: vi.fn(() => true),
      },
      getPairingConnectInfo: () => makePairingConnectInfo(),
      issueRuntimeHostPairingGrant,
    });

    expect(service.getDescriptor("sync.getDesktopPairingInfo")).toEqual({
      action: "sync.getDesktopPairingInfo",
      scope: "runtime",
      policy: { viewerAllowed: false },
    });
    const result = await service.execute(
      makePayload("sync.getDesktopPairingInfo"),
    ) as SyncWebPairingInfo;

    expect(result.pairingUrl).toContain("https://app.ade-app.dev/pair#");
    expect(issueRuntimeHostPairingGrant).toHaveBeenCalledTimes(1);
    expect(parsePairingQrText(result.pairingUrl)?.runtimeHostGrant).toBe("runtime-grant-1");
  });

  it("registers chat.resumeUsageLimitNow as an owner-only session-bound command", async () => {
    const resumeUsageLimitNow = vi.fn(async ({ sessionId }: { sessionId: string }) => ({
      ok: true,
      turnId: `turn-for-${sessionId}`,
    }));
    const { service } = createService({ agentChatService: { resumeUsageLimitNow } });

    // Viewer-forbidden on purpose: cancelling a row costs nothing, but resuming
    // now spends a provider turn against the owner's quota.
    expect(service.getDescriptor("chat.resumeUsageLimitNow")).toEqual({
      action: "chat.resumeUsageLimitNow",
      scope: "project",
      policy: { viewerAllowed: false, queueable: false },
    });
    await expect(service.execute(makePayload("chat.resumeUsageLimitNow", {
      sessionId: "chat-1",
    }))).resolves.toMatchObject({ ok: true, turnId: "turn-for-chat-1" });
    expect(resumeUsageLimitNow).toHaveBeenCalledWith({ sessionId: "chat-1" });

    await expect(service.execute(makePayload("chat.resumeUsageLimitNow", {})))
      .rejects.toThrow("chat.resumeUsageLimitNow requires sessionId.");
    expect(resumeUsageLimitNow).toHaveBeenCalledTimes(1);
  });

  it("registers chat.continueUsageLimitOnAlternate as an owner-only session-bound command", async () => {
    const continueUsageLimitOnAlternate = vi.fn(async ({ sessionId }: { sessionId: string }) => ({
      ok: true,
      sessionId: `next-${sessionId}`,
    }));
    const { service } = createService({ agentChatService: { continueUsageLimitOnAlternate } });

    expect(service.getDescriptor("chat.continueUsageLimitOnAlternate")).toEqual({
      action: "chat.continueUsageLimitOnAlternate",
      scope: "project",
      policy: { viewerAllowed: false, queueable: false },
    });
    await expect(service.execute(makePayload("chat.continueUsageLimitOnAlternate", {
      sessionId: "chat-1",
    }))).resolves.toMatchObject({ ok: true, sessionId: "next-chat-1" });
    expect(continueUsageLimitOnAlternate).toHaveBeenCalledWith({ sessionId: "chat-1" });

    await expect(service.execute(makePayload("chat.continueUsageLimitOnAlternate", {})))
      .rejects.toThrow("chat.continueUsageLimitOnAlternate requires sessionId.");
    expect(continueUsageLimitOnAlternate).toHaveBeenCalledTimes(1);
  });

  it("keeps scheduled-work creation owner-only while allowing mobile pause control", async () => {
    const createScheduledWork = vi.fn(async (args: Record<string, unknown>) => ({ item: args }));
    const listScheduledWork = vi.fn(async (args: Record<string, unknown>) => [{ id: "cron-1", ...args }]);
    const setScheduledWorkPaused = vi.fn(async (args: { sessionId: string; paused: boolean }) => ({
      ...args,
      nextWakeAt: null,
    }));
    const { service } = createService({
      agentChatService: { createScheduledWork, listScheduledWork, setScheduledWorkPaused },
    });

    expect(service.getDescriptor("chat.createScheduledWork")).toEqual({
      action: "chat.createScheduledWork",
      scope: "project",
      policy: { viewerAllowed: false, queueable: false },
    });
    expect(service.getDescriptor("chat.listScheduledWork")).toEqual({
      action: "chat.listScheduledWork",
      scope: "project",
      policy: { viewerAllowed: true, queueable: false },
    });
    expect(service.getDescriptor("chat.setScheduledWorkPaused")).toEqual({
      action: "chat.setScheduledWorkPaused",
      scope: "project",
      policy: { viewerAllowed: true, queueable: false },
    });
    await service.execute(makePayload("chat.createScheduledWork", {
      sessionId: "chat-1",
      cron: "0 * * * *",
      prompt: "Check CI.",
      recurring: false,
      reason: "CI watcher",
    }));
    expect(createScheduledWork).toHaveBeenCalledWith({
      sessionId: "chat-1",
      cron: "0 * * * *",
      prompt: "Check CI.",
      recurring: false,
      reason: "CI watcher",
    });
    await service.execute(makePayload("chat.createScheduledWork", {
      sessionId: "chat-1",
      delaySeconds: 720,
      prompt: "Check CI again.",
    }));
    expect(createScheduledWork).toHaveBeenLastCalledWith({
      sessionId: "chat-1",
      delaySeconds: 720,
      prompt: "Check CI again.",
      recurring: false,
    });
    await service.execute(makePayload("chat.createScheduledWork", {
      sessionId: "chat-1",
      runAt: "2026-07-23T01:05:00-04:00",
      prompt: "Check CI at the requested time.",
    }));
    expect(createScheduledWork).toHaveBeenLastCalledWith({
      sessionId: "chat-1",
      runAt: "2026-07-23T01:05:00-04:00",
      prompt: "Check CI at the requested time.",
      recurring: false,
    });
    await expect(service.execute(makePayload("chat.createScheduledWork", {
      sessionId: "chat-1",
      runAt: "2026-07-23T01:05:00-04:00",
      prompt: "Invalid recurring run time.",
      recurring: true,
    }))).rejects.toThrow(/runAt schedules cannot recur/i);
    await expect(service.execute(makePayload("chat.createScheduledWork", {
      sessionId: "chat-1",
      delaySeconds: "720",
      prompt: "Invalid delay.",
    }))).rejects.toThrow(/delaySeconds must be a number/i);
    await expect(service.execute(makePayload("chat.createScheduledWork", {
      sessionId: "chat-1",
      cron: 15,
      delaySeconds: 720,
      prompt: "Invalid cron.",
    }))).rejects.toThrow(/cron must be a non-empty string/i);
    await expect(service.execute(makePayload("chat.createScheduledWork", {
      sessionId: "chat-1",
      runAt: { iso: "2026-07-23T01:00:00Z" },
      delaySeconds: 720,
      prompt: "Invalid run time.",
    }))).rejects.toThrow(/runAt must be a non-empty string/i);
    await expect(service.execute(makePayload("chat.createScheduledWork", {
      sessionId: "chat-1",
      cron: "   ",
      delaySeconds: 720,
      prompt: "Blank cron.",
    }))).rejects.toThrow(/cron must be a non-empty string/i);
    expect(createScheduledWork).toHaveBeenCalledTimes(3);
    await expect(service.execute(makePayload("chat.listScheduledWork", {
      sessionId: "chat-1",
    }))).resolves.toEqual([{ id: "cron-1", sessionId: "chat-1" }]);
    expect(listScheduledWork).toHaveBeenCalledWith({ sessionId: "chat-1" });
    await service.execute(makePayload("chat.setScheduledWorkPaused", {
      sessionId: "chat-1",
      paused: true,
    }));
    expect(setScheduledWorkPaused).toHaveBeenCalledWith({ sessionId: "chat-1", paused: true });
  });

  it("keeps provider credentials out of remote projectConfig reads and writes", async () => {
    const onDisk = () => ({
      shared: { version: 1, providers: { legacy: { apiKey: "shared-secret" } } },
      local: { version: 1, ai: { defaultProvider: "openai", apiKeys: { openai: "sk-real" } } },
      effective: { version: 1, ai: { apiKeys: { openai: "sk-real" } }, providers: { legacy: {} } },
      trust: {},
      validation: {},
      paths: { sharedPath: "/p/.ade/config.yaml", localPath: "/p/.ade/config.local.yaml" },
    });
    const get = vi.fn(onDisk);
    const save = vi.fn(onDisk);
    const { service } = createService({ projectConfigService: { get, save } });

    const read = await service.execute(makePayload("projectConfig.get")) as Record<string, any>;
    expect(read.local.ai).toEqual({ defaultProvider: "openai" });
    expect(read.effective.ai).toEqual({});
    expect(read.shared.providers).toBeUndefined();
    expect(read.effective.providers).toBeUndefined();
    expect(read.paths).toEqual(onDisk().paths);

    // A viewer round-tripping that redacted read must neither erase the host's
    // keys nor smuggle its own in.
    await service.execute(makePayload("projectConfig.save", {
      candidate: {
        shared: { version: 1, providers: { legacy: { apiKey: "injected" } } },
        local: { version: 1, ai: { defaultProvider: "anthropic", apiKeys: { openai: "sk-attacker" } } },
      },
    }));

    expect(save).toHaveBeenCalledWith({
      shared: { version: 1, providers: { legacy: { apiKey: "shared-secret" } } },
      local: { version: 1, ai: { defaultProvider: "anthropic", apiKeys: { openai: "sk-real" } } },
    });
  });

  it("saves browser-provided temporary image attachments inside the project .ade directory", async () => {
    const projectRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ade-sync-remote-"));
    const png = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    const { service } = createService({ projectRoot });

    try {
      const result = await service.execute(makePayload("chat.savePrivateTempAttachment", {
        dataUrl: `data:image/png;base64,${png.toString("base64")}`,
        filename: "pasted.png",
      })) as { path: string };

      expect(result).toMatchObject({ mimeType: "image/png", byteLength: png.length, previewDataUrl: null });
      if (process.platform !== "win32") expect((await fs.promises.stat(result.path)).mode & 0o777).toBe(0o600);
      expect(result.path.startsWith(path.join(projectRoot, ".daex", "attachments"))).toBe(true);
      await expect(fs.promises.readFile(result.path)).resolves.toEqual(png);
    } finally {
      await fs.promises.rm(projectRoot, { recursive: true, force: true });
    }
  });

  it("never lets a remote display name choose the staged temp attachment's extension", async () => {
    // `filename` is fully remote-controlled on this route. The bytes are a real
    // PNG (the MIME sniff is what gates the write), but the name claims `.cmd`
    // — and before this went through the shared staging helpers, `path.extname`
    // put that straight into the on-disk name.
    const projectRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ade-sync-remote-"));
    const png = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    const { service } = createService({ projectRoot });

    try {
      const executable = await service.execute(makePayload("chat.saveTempAttachment", {
        base64: png.toString("base64"),
        mime: "image/png",
        filename: "run.cmd",
      })) as { path: string };
      // `.cmd` is a syntactically valid extension, so the guard that matters is
      // the MIME table: the sniffed type owns the name, not the caller's.
      expect(path.extname(executable.path)).toBe(".png");

      // A traversal-shaped name cannot escape the attachments directory or
      // smuggle a separator into the basename either.
      const traversal = await service.execute(makePayload("chat.saveTempAttachment", {
        base64: png.toString("base64"),
        mime: "image/png",
        filename: "../../escape.png",
      })) as { path: string };
      expect(path.dirname(traversal.path)).toBe(path.join(projectRoot, ".daex", "attachments"));

      // An extension the validator rejects outright falls back to the sniffed
      // MIME rather than reaching the destination raw.
      const overlong = await service.execute(makePayload("chat.saveTempAttachment", {
        base64: png.toString("base64"),
        mime: "image/png",
        filename: `weird.${"a".repeat(40)}`,
      })) as { path: string };
      expect(path.extname(overlong.path)).toBe(".png");
    } finally {
      await fs.promises.rm(projectRoot, { recursive: true, force: true });
    }
  });

  it("rejects temporary attachments with mismatched MIME or oversized payloads", async () => {
    const projectRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ade-sync-remote-"));
    const png = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    const maxEncodedLength = Math.ceil(LEGACY_MAX_CHAT_ATTACHMENT_BYTES / 3) * 4;
    const { service } = createService({ projectRoot });

    try {
      await expect(service.execute(makePayload("chat.saveTempAttachment", {
        dataUrl: `data:image/jpeg;base64,${png.toString("base64")}`,
        filename: "wrong.jpg",
      }))).rejects.toThrow("MIME type does not match");
      await expect(service.execute(makePayload("chat.saveTempAttachment", {
        base64: "A".repeat(maxEncodedLength + 4),
        mime: "image/png",
        filename: "too-large.png",
      }))).rejects.toThrow(legacyAttachmentCapMessage("Temporary attachments"));
      await expect(fs.promises.readdir(path.join(projectRoot, ".daex", "attachments"))).rejects.toThrow();
    } finally {
      await fs.promises.rm(projectRoot, { recursive: true, force: true });
    }
  });

  it("mints a single-use upload ticket for the streamed attachment route", async () => {
    const projectRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ade-sync-remote-"));
    const attachmentUploads = createAttachmentUploadRegistry();
    const { service } = createService({ projectRoot, attachmentUploads });

    try {
      const ticket = await service.execute(makePayload("chat.createAttachmentUpload", {
        filename: "recording.mov",
      })) as { ticket: string; path: string; maxBytes: number; expiresAtMs: number };

      expect(ticket.path).toBe(ATTACHMENT_UPLOAD_PATH);
      expect(ticket.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(ticket.maxBytes).toBe(50 * 1024 * 1024);
      expect(ticket.expiresAtMs).toBeGreaterThan(Date.now());
      expect(attachmentUploads.pendingCount()).toBe(1);
    } finally {
      attachmentUploads.dispose();
      await fs.promises.rm(projectRoot, { recursive: true, force: true });
    }
  });

  it("does not expose the same-machine attachment copy as a remote command", async () => {
    // `chat.copyTempAttachment` takes an UNCONSTRAINED absolute source path and
    // copies it into `.ade/attachments`, which `chat.getImageDataUrl` will then
    // read back. Reachable over sync that is an arbitrary-file-read primitive
    // for any paired peer, so it lives only on the local ADE action registry.
    // Remote peers stage files via `chat.createAttachmentUpload` or base64.
    const { service } = createService();

    expect(service.getSupportedActions()).not.toContain("chat.copyTempAttachment");
    await expect(
      service.execute(makePayload("chat.copyTempAttachment" as never, { sourcePath: "/etc/passwd" })),
    ).rejects.toThrow(/Unsupported remote command/);
  });

  it("keeps destructive PR commands controller-only", () => {
    const { service } = createService();

    expect(service.getDescriptor("prs.delete")?.policy).toEqual({ viewerAllowed: false, queueable: true });
    expect(service.getDescriptor("prs.cleanupBranch")?.policy).toEqual({ viewerAllowed: false, queueable: true });
  });

  it("serves Sources favicons machine-wide and never resolves a local host", async () => {
    const { service } = createService();
    // Runtime scope: a personal (projectless) chat's Sources list can ask too.
    expect(service.getDescriptor("chat.resolveSourceFavicons")).toEqual({
      action: "chat.resolveSourceFavicons",
      scope: "runtime",
      policy: { viewerAllowed: true },
    });
    await expect(service.execute(makePayload("chat.resolveSourceFavicons", {
      domains: ["localhost", "10.0.0.1", "router"],
    }))).resolves.toEqual({ icons: { localhost: null, "10.0.0.1": null, router: null } });
  });
});

describe("mobile CTO identity updates", () => {
  it("drops the desktop-only cross-machine access switch and preserves other identity fields", async () => {
    const updateIdentity = vi.fn(async (patch: Record<string, unknown>) => patch);
    const { service } = createService({ ctoStateService: { updateIdentity } });

    const result = await service.execute(makePayload("cto.updateIdentity", {
      patch: { name: "Operator", crossMachineEnabled: false },
    }));

    expect(updateIdentity).toHaveBeenCalledWith({ name: "Operator" });
    expect(result).toEqual({ name: "Operator" });
    expect(updateIdentity.mock.calls[0]?.[0]).not.toHaveProperty("crossMachineEnabled");
  });
});

describe("machine_stats remote commands", () => {
  // ADE Web and the phone read a machine's memory stress and close an app on
  // it over sync. Reads are any paired device's; a Close is the person's own
  // act, so only their phone or browser may send it, and it is never queued.
  it("serves the reads to any paired device and a Close only to the person's phone or browser", async () => {
    const { service } = createService();
    const browser = { pairingRecord: { peerDeviceType: "browser" } as never };
    const iphone = { pairingRecord: { peerPlatform: "iOS", peerDeviceType: "phone" } as never };
    const desktop = { pairingRecord: { peerDeviceType: "desktop" } as never };
    const gate = (action: string, peer: { pairingRecord: never }, hostProjectId: string | null) => evaluateRemoteCommandPolicy({
      action,
      descriptor: service.getDescriptor(action),
      peer,
      requestedProjectId: null,
      hostProjectId,
    });
    for (const action of ["machine_stats.get", "machine_stats.getMemoryPressure", "machine_stats.listMemoryHogs"]) {
      expect(service.getDescriptor(action)?.scope, action).toBe("runtime");
      for (const peer of [browser, iphone, desktop]) expect(gate(action, peer, "project-1"), action).toBeNull();
    }
    expect(service.getDescriptor("machine_stats.stopProcessGroup")).toEqual({
      action: "machine_stats.stopProcessGroup",
      scope: "runtime",
      policy: { viewerAllowed: false, controllerAllowed: true, queueable: false },
    });
    // Machine-level: no project needs to be named, whatever the host has open.
    expect(gate("machine_stats.stopProcessGroup", browser, "project-1")).toBeNull();
    expect(gate("machine_stats.stopProcessGroup", iphone, null)).toBeNull();
    expect(gate("machine_stats.stopProcessGroup", desktop, "project-1")?.code).toBe("forbidden_command");
    // The brain checks the arguments before it lists or signals anything.
    await expect(service.execute(makePayload("machine_stats.stopProcessGroup", {}))).rejects.toThrow(/groupKey/);
    await expect(service.execute(makePayload("machine_stats.stopProcessGroup", { groupKey: "user_app:chrome", force: "yes" })))
      .rejects.toThrow(/force/);
  });
});

describe("cloudPhone.status", () => {
  // The phone's "In this chat" tile is `chatUse`, which `getStatus` answers only
  // for a call stamped with a chat. The asking chat must reach it; an older
  // caller with no chat must still get the account's status.
  it("forwards the asking chat to getStatus and still answers without one", async () => {
    const getStatus = vi.fn(async (args: unknown) => ({ access: "on", args }));
    const { service } = createService({ cloudPhoneActions: () => ({ getStatus }) });

    await service.execute(makePayload("cloudPhone.status", { chatSessionId: " chat-1 " }));
    await service.execute(makePayload("cloudPhone.status", { sessionId: "chat-2" }));
    await service.execute(makePayload("cloudPhone.status", {}));

    expect(getStatus.mock.calls.map(([args]) => args)).toEqual([
      { approval: { chatSessionId: "chat-1" } },
      { approval: { chatSessionId: "chat-2" } },
      {},
    ]);
  });
});

describe("lane share guest command policy", () => {
  // Default refuse: a guest may run only the listed reads, whatever a
  // command's descriptor allows a paired device, and every listed read must
  // be one this registry serves to a viewer with no approval.
  it("refuses every registered command a guest is not listed for", () => {
    const { service } = createService();
    const guest = { pairingRecord: null, laneShareGuest: { guest: true } };
    const actions = service.getSupportedActions();
    expect(actions.length).toBeGreaterThan(50);
    for (const action of actions) {
      const rejection = evaluateRemoteCommandPolicy({
        action,
        descriptor: service.getDescriptor(action),
        peer: guest,
        requestedProjectId: "project-1",
        hostProjectId: "project-1",
      });
      if (isLaneShareGuestCommand(action)) expect([action, rejection]).toEqual([action, null]);
      else expect([action, rejection?.code]).toEqual([action, "forbidden_command"]);
    }
    for (const action of Object.keys(LANE_SHARE_GUEST_COMMANDS)) {
      const policy = service.getDescriptor(action as never)?.policy;
      // A guest command is one a viewer or a paired controller may run; the
      // host's rights gate decides it for the guest.
      expect([action, Boolean(policy?.viewerAllowed || policy?.controllerAllowed)]).toEqual([action, true]);
      expect(policy).not.toMatchObject({ requiresApproval: true });
      expect(policy).not.toMatchObject({ localOnly: true });
    }
  });

  it("serves chat.openBundle with redacted projectConfig and capped slashCommands", async () => {
    const getChatEventHistory = vi.fn().mockResolvedValue({
      sessionId: "chat-bundle-1",
      events: [],
      truncated: false,
      sessionFound: true,
    });
    const getSessionSummary = vi.fn().mockResolvedValue({
      sessionId: "chat-bundle-1",
      title: "Bundled Chat",
    });
    const getSlashCommands = vi.fn().mockResolvedValue(
      Array.from({ length: 205 }, (_, i) => ({ name: `/cmd-${i}`, source: "project" })),
    );
    const listThreadComments = vi.fn().mockReturnValue([
      {
        id: "tc-1",
        sessionId: "chat-bundle-1",
        messageKey: "msg-1",
        messageExcerpt: "Plan",
        anchor: { kind: "text", quote: "step one", prefix: "", suffix: "" },
        body: "Clarify step one",
        includeInNextSend: true,
        createdAt: "2026-05-01T00:00:00.000Z",
        updatedAt: "2026-05-01T00:00:00.000Z",
      },
    ]);
    const projectConfigGet = vi.fn().mockReturnValue({
      shared: { ai: { apiKeys: { anthropic: "sk-ant-secret-123" }, defaultProvider: "claude" } },
      local: { ai: { apiKeys: { openai: "sk-openai-secret-456" } } },
      effective: { ai: { apiKeys: { anthropic: "sk-ant-secret-123" }, defaultProvider: "claude" } },
    });
    const { service } = createService({
      agentChatService: { getChatEventHistory, getSessionSummary, getSlashCommands, listThreadComments },
      projectConfigService: { get: projectConfigGet },
    });
    expect(service.getSupportedActions()).toContain("chat.openBundle");

    const result = await service.execute(makePayload("chat.openBundle", {
      sessionId: "chat-bundle-1",
      includeSummary: true,
      includeProjectConfig: true,
      includeSlashCommands: true,
      includeThreadComments: true,
    })) as {
      history: { sessionId: string };
      summary: { title: string } | null;
      projectConfig?: { effective?: { ai?: { defaultProvider?: string } } };
      slashCommands?: unknown[];
      threadComments?: Array<{ id: string }>;
    };

    expect(result.history.sessionId).toBe("chat-bundle-1");
    expect(result.summary?.title).toBe("Bundled Chat");
    expect(result.slashCommands).toHaveLength(200);
    expect(result.threadComments?.map((c) => c.id)).toEqual(["tc-1"]);
    expect(listThreadComments).toHaveBeenCalledWith({ sessionId: "chat-bundle-1" });
    expect(result.projectConfig?.effective?.ai?.defaultProvider).toBe("claude");
    const serializedConfig = JSON.stringify(result.projectConfig);
    expect(serializedConfig).not.toContain("sk-ant-secret-123");
    expect(serializedConfig).not.toContain("sk-openai-secret-456");
  });
});

describe("lanes.getDetail", () => {
  it("neither lists nor counts the CTO's chat and the terminal it opened", async () => {
    const row = (id: string, toolType: string, chatSessionId: string | null = null) =>
      ({ id, laneId: "lane-1", toolType, chatSessionId, status: "running", runtimeState: "running" });
    const { service } = createService({
      laneService: { getSummary: vi.fn().mockResolvedValue({ id: "lane-1" }), getStateSnapshot: vi.fn().mockReturnValue(null) },
      sessionService: {
        list: vi.fn().mockReturnValue([row("shell-1", "shell"), row("cto-chat", "claude-chat"), row("cto-shell", "shell", "cto-chat")]),
        listHiddenChatIds: vi.fn().mockReturnValue(["cto-chat"]),
      },
    });
    expect(await service.execute(makePayload("lanes.getDetail", { laneId: "lane-1" })))
      .toMatchObject({ sessions: [{ id: "shell-1" }], runtime: { sessionCount: 1, runningCount: 1 } });
  });
});

describe("remote CLI moves", () => {
  const cli = { id: "agent", laneId: "lane-1", toolType: "codex", status: "running", tracked: true };
  const shell = { ...cli, id: "shell", toolType: "shell" };
  const untracked = { ...cli, id: "untracked", tracked: false };

  it("projects Scout parents and moves on tracked CLI rows in Work lists and detail", async () => {
    const child = { ...cli, orchestrationParentSessionId: "parent", parentIdentityKey: "cto" };
    const moves = new Map([[cli.id, { state: "sending" }]]);
    const { service } = createService({
      sessionService: { list: () => [child, shell, untracked], get: () => child },
      agentChatService: {
        getHiddenChatMarker: async (id: string) => id === "parent" ? { identityKey: "cto", botId: "release" } : null,
        getCliCrossMachineMoves: (ids: string[]) => { expect(ids).toEqual([cli.id]); return moves; },
      },
    });
    for (const openOnly of [false, true]) {
      const list = await service.execute(makePayload("work.listSessions", { laneId: cli.laneId, openOnly }));
      expect(list).toMatchObject([{ ...child, parentBotId: "release", crossMachineHandoff: { state: "sending" } }, shell, untracked]);
    }
    moves.set(cli.id, { state: "failed" });
    const detail = await service.execute(makePayload("work.getSession", { sessionId: cli.id }));
    expect(detail).toMatchObject({ ...child, parentBotId: "release", crossMachineHandoff: { state: "failed" } });
  });

  it.each(["start", "prepare", "preview"])("allows only a tracked CLI to %s a move without a target model", async (verb) => {
    const method = `${verb}CrossMachineHandoff`;
    const rows = [cli, shell, untracked, { ...cli, id: "chat", toolType: "codex-chat" }];
    const { service } = createService({
      sessionService: { get: (id: string) => rows.find((row) => row.id === id) },
      agentChatService: { [method]: async () => ({ ok: true }) },
    });
    const move = (sourceSessionId: string, targetModelId?: string) => service.execute(makePayload(`chat.${method}`, {
      sourceSessionId, targetModelId, machine: "Laptop", handoffId: "move-1",
    }));
    await expect(move(cli.id)).resolves.toEqual({ ok: true });
    for (const id of ["chat", shell.id, untracked.id, "missing"]) await expect(move(id)).rejects.toThrow(/targetModelId/);
    await expect(move("chat", "openai/gpt-5.4")).resolves.toEqual({ ok: true });
  });
});

describe("work.getSession", () => {
  it.each(["running", "detached", "completed"])("keeps Work list and detail aligned on a %s PR watch", async (status) => {
    const row = { id: "watch", laneId: "lane-1", toolType: "codex-chat", status };
    const activePrWatch = { startedAt: "2026-12-09T11:55:00.000Z", githubPrNumber: 88, count: 3, shipCount: 1 };
    const work = {
      activeBackgroundTaskCount: 1, backgroundWork: { workingCount: 1, monitoringCount: 0 },
      backgroundWorkSince: "2026-12-09T11:56:00.000Z",
    };
    const chat = { sessionId: row.id, laneId: row.laneId, provider: "codex", status: "idle", activePrWatch, ...work };
    const { service } = createService({
      sessionService: { list: () => [row], get: () => row },
      agentChatService: { listSessions: async () => [chat], getSessionSummary: async () => chat },
    });
    const list = await service.execute(makePayload("work.listSessions", { laneId: row.laneId })) as unknown[];
    const detail = await service.execute(makePayload("work.getSession", { sessionId: row.id }));
    for (const reply of [list[0], detail]) {
      expect(reply).toMatchObject(row);
      if (status === "completed") {
        expect(reply).not.toHaveProperty("activePrWatch");
        expect(reply).not.toHaveProperty("backgroundWork");
      } else expect(reply).toMatchObject({ activePrWatch, ...work });
    }
    if (status !== "completed") {
      Object.assign(chat, { activePrWatch: null });
      const stopped = await service.execute(makePayload("work.getSession", { sessionId: row.id }));
      expect(stopped).not.toHaveProperty("activePrWatch");
      expect(stopped).toMatchObject(work);
    }
  });

  // DAEX Web lists Work from these replies, and no list returns these chats.
  it.each([
    { chat: "running", status: "running", summary: true },
    { chat: "closed", status: "completed", summary: true },
    { chat: "unreadable", status: "running", summary: false },
  ])("says whose chat a $chat scout chat is", async ({ status, summary }) => {
    const marker = { identityKey: "cto", botId: "scout-1" };
    const chat = { sessionId: "scout-chat", laneId: "lane-1", provider: "codex", status: "idle", ...marker };
    const { service } = createService({
      sessionService: { get: vi.fn().mockReturnValue({ id: "scout-chat", laneId: "lane-1", toolType: "codex-chat", status }) },
      agentChatService: {
        getSessionSummary: vi.fn().mockResolvedValue(summary ? chat : null),
        getHiddenChatMarker: vi.fn().mockResolvedValue(marker),
      },
    });
    expect(await service.execute(makePayload("work.getSession", { sessionId: "scout-chat" }))).toMatchObject(marker);
  });
});

describe("web-reachable settings and lane-risk commands", () => {
  it("answers lane delete/reclaim risk from the brain instead of an all-clear default", async () => {
    // With no handler the web client fell back to dirty:false /
    // hasUnpushedCommits:false and under-reported what a delete would destroy.
    const getDeleteRisk = vi.fn().mockResolvedValue({
      laneId: "lane-1",
      dirty: true,
      hasUnpushedCommits: true,
      unpushedCommitCount: 3,
    });
    const getReclaimRisk = vi.fn().mockResolvedValue({ laneId: "lane-1", dirty: true });
    const { service } = createService({ laneService: { getDeleteRisk, getReclaimRisk } });

    const risk = await service.execute(makePayload("lanes.getDeleteRisk", { laneId: "lane-1" }));

    expect(getDeleteRisk).toHaveBeenCalledWith("lane-1");
    expect(risk).toEqual(expect.objectContaining({ dirty: true, unpushedCommitCount: 3 }));
    await expect(service.execute(makePayload("lanes.getReclaimRisk", { laneId: "lane-1" })))
      .resolves.toEqual(expect.objectContaining({ dirty: true }));
  });

  it("lets a remote client manage the host's provider accounts, with changes reserved for a controller", async () => {
    const previous = { ADE_HOME: process.env.ADE_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-sync-provider-accounts-"));
    process.env.ADE_HOME = path.join(tempRoot, ".ade");
    process.env.CLAUDE_CONFIG_DIR = path.join(tempRoot, ".claude");
    resetSharedProviderInstanceStoresForTests();

    try {
      const { service } = createService();
      const descriptor = (action: string) => service.getDescriptors().find((entry) => entry.action === action);
      // Viewers can inspect accounts. Only controllers can manage keys or
      // access sign-in links and device codes. Neither role needs a project.
      for (const action of ["providerAccounts.list", "providerAccounts.getSettings"]) {
        expect(descriptor(action)).toMatchObject({ scope: "runtime", policy: { viewerAllowed: true } });
      }
      for (const action of [
        "providerAccounts.setDefault", "providerAccounts.loginStart", "providerAccounts.loginStatus",
        "ai.getMachineStatus", "ai.getProviderMachineSettings", "ai.setProviderMachineSettings",
        "ai.listAccountProviderApiKeys", "ai.saveAccountProviderApiKey", "ai.setProviderApiKeyWhere", "ai.testProviderApiKey",
        "ai.listClaudeApiKeys", "ai.listProviderApiKeys", "ai.addProviderApiKey", "ai.removeProviderApiKey", "ai.verifyProviderSignIn",
        "ai.cliLoginStart", "ai.cliLoginStatus", "ai.cliLoginSubmitCode", "ai.cliLoginCancel",
        "ai.antigravitySignInStart", "ai.antigravitySignInStatus", "ai.antigravitySignInComplete", "ai.antigravitySignInCancel",
      ]) {
        expect(descriptor(action)).toMatchObject({
          scope: "runtime",
          policy: { viewerAllowed: false, controllerAllowed: true },
        });
      }
      expect(descriptor("providerAccounts.setAccent")).toBeUndefined();
      expect(descriptor("ai.getProviderContextInventory")).toMatchObject({
        scope: "project", policy: { viewerAllowed: false, controllerAllowed: true },
      });
      await service.execute(makePayload("ai.setProviderMachineSettings", { patch: { claudeAllowOwnWorktrees: true } }));
      await expect(service.execute(makePayload("ai.getProviderMachineSettings", {})))
        .resolves.toMatchObject({ settings: { claudeAllowOwnWorktrees: true } });
      await expect(service.execute(makePayload("ai.setProviderMachineSettings", {
        patch: { claudeAllowOwnWorktrees: false, piCacheWarmBetweenMessages: true },
      }))).rejects.toThrow("Claude history or worktree");

      const run = (action: string, args: Record<string, unknown>) =>
        service.execute(makePayload(`providerAccounts.${action}`, args)) as Promise<any>;
      const created = await run("create", { provider: "claude", label: "Work" });
      await run("setDefault", { id: created.instance.id });
      await run("setSettings", { provider: "claude", settings: { smartBalance: true, preferApiKey: true } });

      const listed = await run("list", { provider: "claude" });
      expect(listed.instances.find((instance: any) => instance.isDefault)?.id).toBe("work");
      await expect(run("getSettings", { provider: "claude" })).resolves.toMatchObject({ settings: { smartBalance: true, preferApiKey: true } });

      // The default cannot be removed; the base login takes the default back first.
      await run("setDefault", { id: "claude" });
      await expect(run("remove", { id: created.instance.id })).resolves.toMatchObject({ removed: true });
      expect((await run("list", { provider: "claude" })).instances.map((instance: any) => instance.id)).toEqual(["claude"]);
      await expect(service.execute(makePayload("ai.listProviderApiKeys", { provider: "openai" }))).rejects.toThrow("API key store not initialized");
      for (const provider of ["codex", "antigravity", "pi", "muse", "opencode", "cursor", "droid", "qwen", "kimi", "copilot", "grok", "devin"]) {
        await expect(service.execute(makePayload("ai.verifyProviderSignIn", { provider }))).rejects.toThrow("AI integration service not available.");
        await expect(service.execute(makePayload("ai.getProviderContextInventory", { provider }))).rejects.toThrow("project root");
      }
      const login = await import("../../../../desktop/src/main/services/ai/antigravitySignIn");
      const start = vi.spyOn(login, "startAntigravitySignIn").mockRejectedValue(new Error("intercepted"));
      await expect(service.execute(makePayload("ai.antigravitySignInStart", { method: "oauth-personal", transport: "browser-loopback" }))).rejects.toThrow("intercepted");
      expect(start).toHaveBeenCalledWith({ method: "oauth-personal", transport: "paste" });
      start.mockRestore();
      await expect(run("loginStatus", { loginId: "no-such-login" })).rejects.toThrow();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      resetSharedProviderInstanceStoresForTests();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("remote command reply bounds", () => {
  it("fails any command whose result is over the size limit with result_too_large", async () => {
    const { service, logger } = createService({
      remoteCommandResultMaxBytes: 1024,
      prService: { listAll: vi.fn().mockResolvedValue([{ id: "pr-1", title: "x".repeat(4096) }]) },
    });

    const failure = await service.execute(makePayload("prs.list")).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SyncRemoteCommandResultTooLargeError);
    const details = (failure as SyncRemoteCommandResultTooLargeError).details;
    expect(details).toMatchObject({ code: "result_too_large", limitBytes: 1024 });
    expect(details.bytes).toBeGreaterThan(4096);
    expect(details.message).toContain("prs.list");
    expect(logger.warn).toHaveBeenCalledWith("sync.remote_command.result_too_large", expect.objectContaining({ action: "prs.list" }));
  });
});
