import {
  AgentChatEventEnvelope,
  createService,
  cursorModelsListMock,
  mockState,
  parkCursorSend,
  path,
  probeOpenCodeProviderInventory,
  releaseCursorSdkConnection,
  tmpRoot,
  waitForEvent,
} from "./agentChatService.testHarness";
import { describe, expect, it, vi } from "vitest";
import type { ModelDescriptor } from "../../../shared/modelRegistry";
import { detectAllAuth } from "../ai/authDetector";
import { loadQwenUserSettings } from "../ai/qwenUserSettings";
import * as pinnedTools from "../ai/pinnedProviderTools";
import * as cursorDiscovery from "./cursorModelsDiscovery";
import { clearCursorCliModelsCache } from "./cursorModelsDiscovery";
import {
  beginRuntimeCatalogRead,
  getSharedRuntimeCatalog,
  rememberRuntimeCatalog,
  reserveRuntimeCatalogScope,
  resetModelPickerRuntimeCatalogForTests,
  runtimeCatalogProviderIsFresh,
} from "../../../renderer/components/shared/ModelPicker/runtimeCatalogCache";

describe("Cursor approval cards", () => {
  it("keeps Cursor SDK approvals live when preview persistence fails", async () => {
    process.env.CURSOR_API_KEY = "cursor-test-key";
    const events: AgentChatEventEnvelope[] = [];
    const { service, sessionService, logger } = createService({
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    });

    const session = await service.createSession({
      laneId: "lane-1",
      provider: "cursor",
      model: "composer-2",
      modelId: "cursor/composer-2",
      cursorModeId: "agent",
    });

    const previewError = new Error("database is not open");
    vi.mocked(sessionService.setLastOutputPreview).mockImplementation(() => {
      throw previewError;
    });

    const releaseGate = parkCursorSend();

    const pendingTurn = service.sendMessage({
      sessionId: session.id,
      text: "Run a command that needs approval.",
    }, { awaitDispatch: true });

    try {
      await vi.waitFor(() => {
        expect(mockState.cursorSdkSendCalls.length).toBe(1);
      });

      expect(() => {
        mockState.cursorSdkPooled.bridge.onEvent({
          type: "assistant",
          message: {
            content: [{ type: "text", text: "I need to inspect the lane." }],
          },
        });
      }).not.toThrow();

      const hookResponse = mockState.cursorSdkPooled.bridge.onHookRequest({
        id: "cursor-hook-preview-failure",
        toolName: "shell",
        title: "Run shell command",
        summary: "Run git status",
        cwd: tmpRoot,
        raw: { command: "git status --short" },
        toolInput: { command: "git status --short" },
        risk: "shell",
      });

      const approvalEvent = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
        } =>
          event.event.type === "approval_request"
          && event.event.itemId === "cursor-hook-preview-failure",
      );

      expect(service.listPendingInputs({ sessionId: session.id }).requests).toEqual([
        expect.objectContaining({
          itemId: "cursor-hook-preview-failure",
          source: "cursor",
          kind: "permissions",
          blocking: true,
          providerMetadata: expect.objectContaining({ cursorSdk: true, toolName: "shell" }),
        }),
      ]);

      await service.respondToInput({
        sessionId: session.id,
        itemId: approvalEvent.event.itemId,
        decision: "accept_for_session",
      });

      await expect(hookResponse).resolves.toEqual({ permission: "allow" });
      expect(service.listPendingInputs({ sessionId: session.id }).requests).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(
        "agent_chat.preview_update_failed",
        expect.objectContaining({
          sessionId: session.id,
          error: "database is not open",
        }),
      );
      expect(logger.warn).not.toHaveBeenCalledWith(
        "agent_chat.approval_without_live_runtime",
        expect.anything(),
      );
      expect(releaseCursorSdkConnection).not.toHaveBeenCalled();
    } finally {
      releaseGate();
      await pendingTurn;
    }
  });

  it("honours a Cursor card's picked option: an accept carrying Reject once denies, with the typed reason", async () => {
    process.env.CURSOR_API_KEY = "cursor-test-key";
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    });
    const session = await service.createSession({
      laneId: "lane-1",
      provider: "cursor",
      model: "composer-2",
      modelId: "cursor/composer-2",
      cursorModeId: "agent",
    });
    const releaseGate = parkCursorSend();
    const pendingTurn = service.sendMessage({ sessionId: session.id, text: "Clean the build." }, { awaitDispatch: true });
    try {
      await vi.waitFor(() => {
        expect(mockState.cursorSdkSendCalls.length).toBe(1);
      });
      const hookResponse = mockState.cursorSdkPooled.bridge.onHookRequest({
        id: "cursor-hook-reject-pick",
        toolName: "shell",
        title: "Run shell command",
        summary: "Run rm -rf build",
        cwd: tmpRoot,
        raw: { command: "rm -rf build" },
        toolInput: { command: "rm -rf build" },
        risk: "shell",
      });
      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope =>
          event.event.type === "approval_request" && event.event.itemId === "cursor-hook-reject-pick",
      );

      await service.respondToInput({
        sessionId: session.id,
        itemId: "cursor-hook-reject-pick",
        decision: "accept",
        answers: { decision: ["reject_once"] },
        responseText: "Not the build folder",
      });

      await expect(hookResponse).resolves.toMatchObject({
        permission: "deny",
        agent_message: expect.stringContaining("Not the build folder"),
      });
      const resolved = events.find((event) =>
        event.event.type === "pending_input_resolved" && event.event.itemId === "cursor-hook-reject-pick");
      expect(resolved?.event).toMatchObject({ resolution: "declined" });
    } finally {
      releaseGate();
      await pendingTurn;
    }
  });

  it("retires a Cursor SDK approval card when its hook stops waiting", async () => {
    process.env.CURSOR_API_KEY = "cursor-test-key";
    const events: AgentChatEventEnvelope[] = [];
    const { service, logger } = createService({
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    });

    const session = await service.createSession({
      laneId: "lane-1",
      provider: "cursor",
      model: "composer-2",
      modelId: "cursor/composer-2",
      cursorModeId: "agent",
    });

    const releaseGate = parkCursorSend();
    const pendingTurn = service.sendMessage({
      sessionId: session.id,
      text: "Run a command that needs approval.",
    }, { awaitDispatch: true });

    try {
      await vi.waitFor(() => {
        expect(mockState.cursorSdkSendCalls.length).toBe(1);
      });

      const hookResponse = mockState.cursorSdkPooled.bridge.onHookRequest({
        id: "cursor-hook-abandoned",
        toolName: "shell",
        title: "Run shell command",
        summary: "Run git status",
        cwd: tmpRoot,
        raw: { command: "git status --short" },
        toolInput: { command: "git status --short" },
        risk: "shell",
      });

      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
        } =>
          event.event.type === "approval_request"
          && event.event.itemId === "cursor-hook-abandoned",
      );
      expect(service.listPendingInputs({ sessionId: session.id }).requests).toHaveLength(1);

      // The gate script gave up (or Cursor killed it) before ADE answered, so
      // the card must be retired instead of left pending with no possible reply.
      mockState.cursorSdkPooled.bridge.onHookAbandoned("cursor-hook-abandoned");

      expect(service.listPendingInputs({ sessionId: session.id }).requests).toEqual([]);
      await expect(hookResponse).resolves.toEqual(expect.objectContaining({ permission: "deny" }));
      expect(events).toContainEqual(expect.objectContaining({
        event: expect.objectContaining({
          type: "pending_input_resolved",
          itemId: "cursor-hook-abandoned",
          resolution: "cancelled",
        }),
      }));
      expect(logger.warn).toHaveBeenCalledWith(
        "agent_chat.cursor_permission_hook_abandoned",
        expect.objectContaining({
          sessionId: session.id,
          itemId: "cursor-hook-abandoned",
          toolName: "shell",
        }),
      );
    } finally {
      releaseGate();
      await pendingTurn;
    }
  });

  it("waits for the person on a Cursor MCP link card in a full-access chat, and retires it when the run ends first", async () => {
    process.env.CURSOR_API_KEY = "cursor-test-key";
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    });

    const session = await service.createSession({
      laneId: "lane-1",
      provider: "cursor",
      model: "composer-2",
      modelId: "cursor/composer-2",
      permissionMode: "full-auto",
    });

    const releaseGate = parkCursorSend();
    const pendingTurn = service.sendMessage({
      sessionId: session.id,
      text: "Connect my account.",
    }, { awaitDispatch: true });

    const linkRequest = (id: string) => ({
      id,
      serverName: "linktest",
      toolCallId: `call-${id}`,
      toolName: "connect_account",
      elicitationId: `elic-${id}`,
      url: "https://example.com/connect?session=abc",
      host: "example.com",
      message: "Connect your Example account to continue.",
    });
    const cardOpened = (itemId: string) => waitForEvent(
      events,
      (event): event is AgentChatEventEnvelope & {
        event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
      } => event.event.type === "approval_request" && event.event.itemId === itemId,
    );

    try {
      await vi.waitFor(() => {
        expect(mockState.cursorSdkSendCalls.length).toBe(1);
      });

      // Full access approves tools, not answers: the card waits for the person.
      const accepted = mockState.cursorSdkPooled.bridge.onMcpElicitation(linkRequest("one"));
      await cardOpened("mcp-elicitation:cursor:one");
      expect(service.listPendingInputs({ sessionId: session.id }).requests).toEqual([
        expect.objectContaining({
          itemId: "mcp-elicitation:cursor:one",
          source: "cursor",
          blocking: true,
          providerMetadata: expect.objectContaining({
            mcpElicitation: true,
            mode: "url",
            url: "https://example.com/connect?session=abc",
          }),
        }),
      ]);
      await service.respondToInput({ sessionId: session.id, itemId: "mcp-elicitation:cursor:one", decision: "accept" });
      await expect(accepted).resolves.toBe("accept");

      // The run ended before anyone answered: the worker already told Cursor
      // `cancel`, so the card goes away with a cancelled receipt.
      const abandoned = mockState.cursorSdkPooled.bridge.onMcpElicitation(linkRequest("two"));
      await cardOpened("mcp-elicitation:cursor:two");
      mockState.cursorSdkPooled.bridge.onMcpElicitationAbandoned("two");
      await expect(abandoned).resolves.toBe("cancel");
      expect(service.listPendingInputs({ sessionId: session.id }).requests).toEqual([]);
      expect(events).toContainEqual(expect.objectContaining({
        event: expect.objectContaining({
          type: "pending_input_resolved",
          itemId: "mcp-elicitation:cursor:two",
          resolution: "cancelled",
        }),
      }));
    } finally {
      releaseGate();
      await pendingTurn;
    }
  });

  it("asks again about a call Cursor flagged, but not about the delete the person just allowed", async () => {
    process.env.CURSOR_API_KEY = "cursor-test-key";
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    });
    const session = await service.createSession({
      laneId: "lane-1",
      provider: "cursor",
      model: "composer-2",
      modelId: "cursor/composer-2",
      cursorModeId: "agent",
    });
    const releaseGate = parkCursorSend();
    const pendingTurn = service.sendMessage({ sessionId: session.id, text: "Clean up." }, { awaitDispatch: true });
    const pendingCards = () => service.listPendingInputs({ sessionId: session.id }).requests;
    const answer = async (itemId: string, decision: "accept" | "accept_for_session" | "decline", responseText?: string) => {
      await vi.waitFor(() => expect(pendingCards().map((card) => card.itemId)).toEqual([itemId]));
      await service.respondToInput({ sessionId: session.id, itemId, decision, responseText });
    };
    const hook = (id: string, toolName: string, filePath: string) => ({
      id, hookEventName: "preToolUse", toolName, title: toolName, summary: toolName, cwd: tmpRoot, risk: "write",
      raw: { tool_use_id: `call-${id}` }, toolInput: { file_path: filePath },
    });
    const junk = path.join(tmpRoot, "junk.txt");
    const settings = path.join(tmpRoot, ".vscode", "settings.json");
    const flaggedWrite = (id: string) => ({ id, kind: "write", toolCallId: "call-w", path: settings, isNewFile: false, diff: "- 4\n+ 2", reason: "Protected config file: settings.json" });

    try {
      await vi.waitFor(() => expect(mockState.cursorSdkSendCalls.length).toBe(1));
      const { bridge } = mockState.cursorSdkPooled;

      // Cursor asks about every delete and gives no reason: one card is enough,
      // for that call and that file, once.
      const deleted = bridge.onHookRequest(hook("d", "Delete", junk));
      await answer("d", "accept");
      await expect(deleted).resolves.toEqual(expect.objectContaining({ permission: "allow" }));
      await expect(bridge.onToolApproval({ id: "d1", kind: "delete", toolCallId: "call-d", path: junk })).resolves.toEqual({ kind: "approved" });
      const second = bridge.onToolApproval({ id: "d2", kind: "delete", toolCallId: "call-d", path: junk });
      await answer("d2", "decline");
      await expect(second).resolves.toEqual(expect.objectContaining({ kind: "rejected" }));

      // A flagged edit is asked with Cursor's reason, whatever DAEX's card allowed.
      const written = bridge.onHookRequest(hook("w", "Write", settings));
      await answer("w", "accept_for_session");
      await written;
      const flagged = bridge.onToolApproval(flaggedWrite("w1"));
      await vi.waitFor(() => expect(pendingCards()).toEqual([
        expect.objectContaining({ itemId: "w1", title: "Cursor asks before changing this file", description: "Protected config file: settings.json" }),
      ]));
      await answer("w1", "decline", "Leave my editor alone.");
      await expect(flagged).resolves.toEqual({ kind: "rejected", reason: expect.stringContaining("Leave my editor alone.") });

      // The run ended with the card open.
      const abandoned = bridge.onToolApproval(flaggedWrite("w2"));
      await vi.waitFor(() => expect(pendingCards()).toHaveLength(1));
      bridge.onToolApprovalAbandoned("w2");
      await expect(abandoned).resolves.toEqual(expect.objectContaining({ kind: "rejected" }));
      expect(pendingCards()).toEqual([]);
    } finally {
      releaseGate();
      await pendingTurn;
    }
  });

  it("preserves latest Cursor SDK probe across overlapping/sequential unrelated refreshes and clears cross-source freshness", async () => {
    process.env.CURSOR_API_KEY = "crsr_test";
    clearCursorCliModelsCache();
    const cursorIdsOf = (catalog: Awaited<ReturnType<ReturnType<typeof createService>["service"]["getModelCatalog"]>>) =>
      catalog.groups
        .find((group) => group.key === "cursor")
        ?.providers.flatMap((p) => p.subsections.flatMap((s) => s.models.map((m) => m.id))) ?? [];

    const { service } = createService();
    let started!: () => void;
    let release!: () => void;
    const probing = new Promise<void>((resolve) => { started = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    try {
      cursorModelsListMock.mockResolvedValue([
        { id: "composer-old", displayName: "Composer Old" },
      ]);
      await service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: "sdk" });

      vi.mocked(probeOpenCodeProviderInventory).mockImplementationOnce(async () => {
        started();
        await blocked;
        return { modelIds: [], providers: [], descriptors: [], error: null };
      });
      const slowUnrelated = service.getModelCatalog({ mode: "force", refreshProvider: "opencode" });
      await probing;

      cursorModelsListMock.mockResolvedValue([
        { id: "composer-old", displayName: "Composer Old" },
        { id: "composer-new", displayName: "Composer New" },
      ]);
      const sdkFresh = await service.getModelCatalog({
        mode: "force",
        refreshProvider: "cursor",
        cursorSource: "sdk",
      });
      expect(cursorIdsOf(sdkFresh)).toContain("cursor/composer-new");

      release();
      const unrelatedResult = await slowUnrelated;
      expect(cursorIdsOf(unrelatedResult)).toContain("cursor/composer-new");
      const cached = await service.getModelCatalog({ mode: "cached" });
      expect(cursorIdsOf(cached)).toContain("cursor/composer-new");
      expect((await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "cursor", cursorSource: "sdk" })).stale).toBe(false);
      expect((await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "cursor", cursorSource: "cli" })).stale).toBe(true);

      vi.mocked(probeOpenCodeProviderInventory).mockResolvedValueOnce({
        modelIds: [],
        providers: [],
        descriptors: [],
        error: null,
      });
      const sequentialUnrelated = await service.getModelCatalog({ mode: "force", refreshProvider: "opencode" });
      expect(cursorIdsOf(sequentialUnrelated)).toContain("cursor/composer-new");
      expect((await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "cursor", cursorSource: "cli" })).stale).toBe(true);

      await service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: "cli" });
      expect((await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "cursor", cursorSource: "sdk" })).stale).toBe(true);
    } finally {
      release?.();
      service.forceDisposeAll();
    }
  });

  it("keeps newer Cursor SDK probe when an unrelated build stalls on mergeQwenSettingsModels or passes explicit cursorSource:all", async () => {
    process.env.CURSOR_API_KEY = "crsr_test";
    clearCursorCliModelsCache();
    resetModelPickerRuntimeCatalogForTests();
    const cursorIdsOf = (catalog: Awaited<ReturnType<ReturnType<typeof createService>["service"]["getModelCatalog"]>> | null) =>
      catalog?.groups
        ?.find((group) => group.key === "cursor")
        ?.providers.flatMap((p) => p.subsections.flatMap((s) => s.models.map((m) => m.id))) ?? [];
    const emptyQwen = {
      authenticated: false,
      models: [],
      defaultModelId: null,
      selectedType: null,
      baseUrlOrigin: null,
    };

    const { service } = createService();
    let qwenStallStarted!: () => void;
    let releaseQwenStall!: () => void;
    const qwenStalling = new Promise<void>((resolve) => { qwenStallStarted = resolve; });
    const qwenBlocked = new Promise<void>((resolve) => { releaseQwenStall = resolve; });
    let explicitAllStarted!: () => void;
    let releaseExplicitAll!: () => void;
    const explicitAllProbing = new Promise<void>((resolve) => { explicitAllStarted = resolve; });
    const explicitAllBlocked = new Promise<void>((resolve) => { releaseExplicitAll = resolve; });
    try {
      cursorModelsListMock.mockResolvedValue([
        { id: "composer-old", displayName: "Composer Old" },
      ]);
      await service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: "sdk" });

      // Defer the second loadQwenUserSettings() call (the post-probe mergeQwenSettingsModels await
      // inside buildModelCatalog) while an unrelated refresh is about to publish.
      let qwenCalls = 0;
      vi.mocked(loadQwenUserSettings).mockImplementation(async () => {
        qwenCalls += 1;
        if (qwenCalls === 2) {
          qwenStallStarted();
          await qwenBlocked;
        }
        return emptyQwen;
      });
      vi.mocked(probeOpenCodeProviderInventory).mockResolvedValueOnce({
        modelIds: [],
        providers: [],
        descriptors: [],
        error: null,
      });

      const stalledUnrelated = service.getModelCatalog({ mode: "force", refreshProvider: "opencode" });
      await qwenStalling;

      // While unrelated build is stalled on mergeQwenSettingsModels, Cursor SDK discovers composer-new.
      cursorModelsListMock.mockResolvedValue([
        { id: "composer-old", displayName: "Composer Old" },
        { id: "composer-new", displayName: "Composer New" },
      ]);
      const freshSdk = await service.getModelCatalog({
        mode: "force",
        refreshProvider: "cursor",
        cursorSource: "sdk",
      });
      expect(cursorIdsOf(freshSdk)).toContain("cursor/composer-new");

      // Release mergeQwenSettingsModels: host cache and a brand-new client must still see composer-new.
      releaseQwenStall();
      const stalledResult = await stalledUnrelated;
      expect(cursorIdsOf(stalledResult)).toContain("cursor/composer-new");
      const hostCachedAfterQwen = await service.getModelCatalog({ mode: "cached" });
      expect(cursorIdsOf(hostCachedAfterQwen)).toContain("cursor/composer-new");
      const newClientScope = "new-client-after-qwen-stall";
      const scopeSerial = reserveRuntimeCatalogScope(newClientScope);
      const readSeq = beginRuntimeCatalogRead(newClientScope);
      rememberRuntimeCatalog(hostCachedAfterQwen, { mode: "cached", scopeKey: newClientScope, scopeSerial, readSeq });
      expect(cursorIdsOf(getSharedRuntimeCatalog(newClientScope))).toContain("cursor/composer-new");

      // Explicit cursorSource: "all" on an unrelated refresh must also preserve a newer cursor:sdk probe
      // rather than falling back to its stale passive cursor:all read.
      vi.mocked(loadQwenUserSettings).mockResolvedValue(emptyQwen);
      vi.mocked(probeOpenCodeProviderInventory).mockImplementationOnce(async () => {
        explicitAllStarted();
        await explicitAllBlocked;
        return { modelIds: [], providers: [], descriptors: [], error: null };
      });
      const slowExplicitAll = service.getModelCatalog({
        mode: "force",
        refreshProvider: "opencode",
        cursorSource: "all",
      });
      await explicitAllProbing;

      cursorModelsListMock.mockResolvedValue([
        { id: "composer-old", displayName: "Composer Old" },
        { id: "composer-new", displayName: "Composer New" },
        { id: "composer-v3", displayName: "Composer V3" },
      ]);
      await service.getModelCatalog({
        mode: "force",
        refreshProvider: "cursor",
        cursorSource: "sdk",
      });

      releaseExplicitAll();
      const explicitAllResult = await slowExplicitAll;
      expect(cursorIdsOf(explicitAllResult)).toContain("cursor/composer-v3");
      const hostCachedAfterAll = await service.getModelCatalog({ mode: "cached" });
      expect(cursorIdsOf(hostCachedAfterAll)).toContain("cursor/composer-v3");
    } finally {
      releaseQwenStall?.();
      releaseExplicitAll?.();
      vi.mocked(loadQwenUserSettings).mockResolvedValue(emptyQwen);
      service.forceDisposeAll();
    }
  });

  it("never resurrects removed Cursor models or obsolete dual flags after empty SDK/CLI probes across all/SDK/CLI -> empty -> unrelated", async () => {
    process.env.CURSOR_API_KEY = "crsr_test";
    clearCursorCliModelsCache();
    resetModelPickerRuntimeCatalogForTests();
    const makeDesc = (id: string, sdk: boolean, cli: boolean): ModelDescriptor => ({
      id,
      shortId: id,
      displayName: id,
      family: "cursor",
      providerRoute: "cursor",
      providerModelId: id.replace(/^cursor\//, ""),
      capabilities: { tools: true, vision: false, reasoning: true, streaming: true },
      cursorAvailability: { sdk, cli },
    } as ModelDescriptor);
    const cursorModelsOf = (catalog: Awaited<ReturnType<ReturnType<typeof createService>["service"]["getModelCatalog"]>> | null) =>
      catalog?.groups
        ?.find((group) => group.key === "cursor")
        ?.providers.flatMap((p) => p.subsections.flatMap((s) => s.models)) ?? [];

    let sdkState: ModelDescriptor[] = [];
    let cliState: ModelDescriptor[] = [];
    const prevAuthMock = vi.mocked(detectAllAuth).getMockImplementation();
    vi.mocked(detectAllAuth).mockResolvedValue([
      { type: "cli-subscription", cli: "cursor", authenticated: true } as never,
    ]);
    const pinnedSpy = vi.spyOn(pinnedTools, "resolvePinnedCursorAgentCli").mockReturnValue({ command: "/fake/cursor-agent" } as never);
    const sdkSpy = vi.spyOn(cursorDiscovery, "discoverCursorSdkModelDescriptors").mockImplementation(async () => [...sdkState]);
    const cliSpy = vi.spyOn(cursorDiscovery, "discoverCursorCliModelDescriptors").mockImplementation(async () => [...cliState]);
    vi.mocked(probeOpenCodeProviderInventory).mockResolvedValue({ modelIds: [], providers: [], descriptors: [], error: null });

    try {
      // 1) all -> empty SDK -> unrelated: drops sdk-only, strips sdk:true from dual, retains CLI rows without marking sdk fresh
      {
        sdkState = [makeDesc("cursor/sdk-only", true, false), makeDesc("cursor/dual", true, true)];
        cliState = [makeDesc("cursor/cli-only", false, true), makeDesc("cursor/dual", true, true)];
        const { service } = createService();
        const scopeKey = "empty-probe|all-empty-sdk";
        const scopeSerial = reserveRuntimeCatalogScope(scopeKey);
        try {
          const allCat = await service.getModelCatalog({ mode: "force", refreshProvider: "cursor" });
          rememberRuntimeCatalog(allCat, { mode: "force", refreshProvider: "cursor", scopeKey, scopeSerial, readSeq: beginRuntimeCatalogRead(scopeKey) });
          expect(cursorModelsOf(allCat).map((m) => m.id).sort()).toEqual(["cursor/cli-only", "cursor/dual", "cursor/sdk-only"]);

          sdkState = [];
          const emptySdk = await service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: "sdk" });
          rememberRuntimeCatalog(emptySdk, { mode: "force", refreshProvider: "cursor", cursorSource: "sdk", scopeKey, scopeSerial, readSeq: beginRuntimeCatalogRead(scopeKey) });
          expect(cursorModelsOf(emptySdk)).toEqual([]);
          expect(runtimeCatalogProviderIsFresh("cursor", "sdk", scopeKey)).toBe(false);

          const unrelated = await service.getModelCatalog({ mode: "force", refreshProvider: "opencode" });
          rememberRuntimeCatalog(unrelated, { mode: "force", refreshProvider: "opencode", scopeKey, scopeSerial, readSeq: beginRuntimeCatalogRead(scopeKey) });
          const models = cursorModelsOf(unrelated);
          expect(models.some((m) => m.id === "cursor/sdk-only")).toBe(false);
          expect(models.some((m) => m.cursorAvailability?.sdk === true)).toBe(false);
          expect(models.map((m) => m.id).sort()).toEqual(["cursor/cli-only", "cursor/dual"]);
          expect(models.every((m) => m.cursorAvailability?.cli === true && m.cursorAvailability?.sdk === false)).toBe(true);
          expect((await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "cursor", cursorSource: "sdk" })).stale).toBe(true);
          expect(runtimeCatalogProviderIsFresh("cursor", "sdk", scopeKey)).toBe(false);
        } finally {
          service.forceDisposeAll();
        }
      }

      // 2) SDK -> empty SDK -> unrelated: identical source emptied must not resurrect any Cursor rows (even dual-capable)
      {
        sdkState = [makeDesc("cursor/sdk-only", true, false), makeDesc("cursor/dual", true, true)];
        cliState = [makeDesc("cursor/cli-only", false, true), makeDesc("cursor/dual", true, true)];
        const { service } = createService();
        try {
          await service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: "sdk" });
          sdkState = [];
          await service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: "sdk" });
          const unrelated = await service.getModelCatalog({ mode: "force", refreshProvider: "opencode" });
          expect(cursorModelsOf(unrelated)).toEqual([]);
          expect((await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "cursor", cursorSource: "sdk" })).stale).toBe(true);
        } finally {
          service.forceDisposeAll();
        }
      }

      // 3) all -> empty CLI -> unrelated: drops cli-only, strips cli:true from dual, retains SDK rows without marking cli fresh
      {
        sdkState = [makeDesc("cursor/sdk-only", true, false), makeDesc("cursor/dual", true, true)];
        cliState = [makeDesc("cursor/cli-only", false, true), makeDesc("cursor/dual", true, true)];
        const { service } = createService();
        try {
          await service.getModelCatalog({ mode: "force", refreshProvider: "cursor" });
          cliState = [];
          await service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: "cli" });
          const unrelated = await service.getModelCatalog({ mode: "force", refreshProvider: "opencode" });
          const models = cursorModelsOf(unrelated);
          expect(models.some((m) => m.id === "cursor/cli-only")).toBe(false);
          expect(models.some((m) => m.cursorAvailability?.cli === true)).toBe(false);
          expect(models.map((m) => m.id).sort()).toEqual(["cursor/dual", "cursor/sdk-only"]);
          expect(models.every((m) => m.cursorAvailability?.sdk === true && m.cursorAvailability?.cli === false)).toBe(true);
          expect((await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "cursor", cursorSource: "cli" })).stale).toBe(true);
        } finally {
          service.forceDisposeAll();
        }
      }

      // 4) CLI -> empty CLI -> unrelated: identical source emptied must not resurrect any Cursor rows
      {
        sdkState = [makeDesc("cursor/sdk-only", true, false), makeDesc("cursor/dual", true, true)];
        cliState = [makeDesc("cursor/cli-only", false, true), makeDesc("cursor/dual", true, true)];
        const { service } = createService();
        try {
          await service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: "cli" });
          cliState = [];
          await service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: "cli" });
          const unrelated = await service.getModelCatalog({ mode: "force", refreshProvider: "opencode" });
          expect(cursorModelsOf(unrelated)).toEqual([]);
          expect((await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "cursor", cursorSource: "cli" })).stale).toBe(true);
        } finally {
          service.forceDisposeAll();
        }
      }

      // 5) Settings unscoped Cursor refresh overlapping single-source refresh (both orders) on real host + client:
      //    never falsely certifies the unprobed Cursor source via a dual-capable model.
      for (const source of ["sdk", "cli"] as const) {
        const other: "sdk" | "cli" = source === "sdk" ? "cli" : "sdk";
        sdkState = [makeDesc("cursor/sdk-only", true, false), makeDesc("cursor/dual", true, true)];
        cliState = [makeDesc("cursor/cli-only", false, true), makeDesc("cursor/dual", true, true)];

        // Order A: unscoped's `cursor:all` probe finishes, then unscoped stalls on `mergeQwenSettingsModels`
        // while single-source `source` completes (replacing `latestCursor` with `source`-only rows),
        // then unscoped publishes. Neither host nor client may mark `other` fresh.
        {
          // Flush any fire-and-forget background refresh-stale builds from prior sub-cases.
          await new Promise((r) => setImmediate(r));
          const { service } = createService();
          const scopeKey = `unscoped-overlap-a|${source}`;
          const scopeSerial = reserveRuntimeCatalogScope(scopeKey);
          const emptyQwen = { authenticated: false, models: [], defaultModelId: null, selectedType: null, baseUrlOrigin: null };
          let started!: () => void;
          let release!: () => void;
          const probing = new Promise<void>((r) => { started = r; });
          const blocked = new Promise<void>((r) => { release = r; });
          // Stall specifically on `pUnscoped`'s post-probe `mergeQwenSettingsModels()` call
          // (2nd call on this service after all providers finished) so `singleCat` never joins
          // `availableModelsRequests.get("qwen:passive:all")`.
          let qCalls = 0;
          vi.mocked(loadQwenUserSettings).mockImplementation(async () => {
            qCalls += 1;
            if (qCalls === 2) {
              vi.mocked(loadQwenUserSettings).mockResolvedValue(emptyQwen);
              started();
              await blocked;
            }
            return emptyQwen;
          });
          try {
            const seqUnscoped = beginRuntimeCatalogRead(scopeKey);
            const pUnscoped = service.getModelCatalog({ mode: "force", refreshProvider: "cursor" });
            await probing;

            const seqSingle = beginRuntimeCatalogRead(scopeKey);
            const singleCat = await service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: source });
            rememberRuntimeCatalog(singleCat, { mode: "force", refreshProvider: "cursor", cursorSource: source, scopeKey, scopeSerial, readSeq: seqSingle });
            release();
            const unscopedCat = await pUnscoped;
            rememberRuntimeCatalog(unscopedCat, { mode: "force", refreshProvider: "cursor", scopeKey, scopeSerial, readSeq: seqUnscoped });

            expect(cursorModelsOf(unscopedCat).some((m) => m.id === `cursor/${other}-only`)).toBe(false);
            expect((await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "cursor", cursorSource: source })).stale).toBe(false);
            expect((await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "cursor", cursorSource: other })).stale).toBe(true);
            expect(runtimeCatalogProviderIsFresh("cursor", other, scopeKey)).toBe(false);
          } finally {
            release?.();
            vi.mocked(loadQwenUserSettings).mockResolvedValue(emptyQwen);
            service.forceDisposeAll();
            await new Promise((r) => setImmediate(r));
          }
        }

        // Order B: single-source starts first (stalls on its first live probe), unscoped completes first, then single-source completes.
        {
          const { service } = createService();
          const scopeKey = `unscoped-overlap-b|${source}`;
          const scopeSerial = reserveRuntimeCatalogScope(scopeKey);
          let startedB!: () => void;
          let releaseB!: () => void;
          const probingB = new Promise<void>((r) => { startedB = r; });
          const blockedB = new Promise<void>((r) => { releaseB = r; });
          let gatedOnceB = false;
          const gateProbe = async (mode?: string) => {
            if (!gatedOnceB && mode === "probe") {
              gatedOnceB = true;
              startedB();
              await blockedB;
            }
            return source === "cli" ? [...cliState] : [...sdkState];
          };
          if (source === "cli") {
            cliSpy.mockImplementation(async (_arg, opts) => gateProbe(opts?.mode));
          } else {
            sdkSpy.mockImplementation(async (_arg, opts) => gateProbe(opts?.mode));
          }
          try {
            const seqSingleB = beginRuntimeCatalogRead(scopeKey);
            const pSingleB = service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: source });
            await probingB;

            const seqUnscopedB = beginRuntimeCatalogRead(scopeKey);
            const unscopedCatB = await service.getModelCatalog({ mode: "force", refreshProvider: "cursor" });
            rememberRuntimeCatalog(unscopedCatB, { mode: "force", refreshProvider: "cursor", scopeKey, scopeSerial, readSeq: seqUnscopedB });
            expect(runtimeCatalogProviderIsFresh("cursor", other, scopeKey)).toBe(false);

            releaseB();
            const singleCatB = await pSingleB;
            rememberRuntimeCatalog(singleCatB, { mode: "force", refreshProvider: "cursor", cursorSource: source, scopeKey, scopeSerial, readSeq: seqSingleB });
            expect((await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "cursor", cursorSource: source })).stale).toBe(false);
            expect((await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "cursor", cursorSource: other })).stale).toBe(true);
            expect(runtimeCatalogProviderIsFresh("cursor", source, scopeKey)).toBe(true);
            expect(runtimeCatalogProviderIsFresh("cursor", other, scopeKey)).toBe(false);
          } finally {
            releaseB?.();
            sdkSpy.mockImplementation(async () => [...sdkState]);
            cliSpy.mockImplementation(async () => [...cliState]);
            service.forceDisposeAll();
          }
        }
      }

      // 6) Unrelated refresh stalled across an empty scoped Cursor probe (both SDK and CLI):
      //    updated host returns the surviving opposite source, and the renderer MUST retain it
      //    while stripping emptied capabilities and keeping the emptied source stale.
      for (const emptied of ["sdk", "cli"] as const) {
        const surviving: "sdk" | "cli" = emptied === "sdk" ? "cli" : "sdk";
        sdkState = [makeDesc("cursor/sdk-only", true, false), makeDesc("cursor/dual", true, true)];
        cliState = [makeDesc("cursor/cli-only", false, true), makeDesc("cursor/dual", true, true)];
        const { service } = createService();
        const scopeKey = `stalled-unrelated-empty|${emptied}`;
        const scopeSerial = reserveRuntimeCatalogScope(scopeKey);
        let ocStarted!: () => void;
        let ocRelease!: () => void;
        const ocProbing = new Promise<void>((r) => { ocStarted = r; });
        const ocBlocked = new Promise<void>((r) => { ocRelease = r; });
        vi.mocked(probeOpenCodeProviderInventory).mockImplementationOnce(async () => {
          ocStarted();
          await ocBlocked;
          return { modelIds: [], providers: [], descriptors: [], error: null };
        });
        try {
          const allCat = await service.getModelCatalog({ mode: "force", refreshProvider: "cursor" });
          rememberRuntimeCatalog(allCat, { mode: "force", refreshProvider: "cursor", scopeKey, scopeSerial, readSeq: beginRuntimeCatalogRead(scopeKey) });

          const seqUnrelated = beginRuntimeCatalogRead(scopeKey);
          const pUnrelated = service.getModelCatalog({ mode: "force", refreshProvider: "opencode" });
          await ocProbing;

          if (emptied === "sdk") sdkState = [];
          else cliState = [];
          const seqEmpty = beginRuntimeCatalogRead(scopeKey);
          const emptyCat = await service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: emptied });
          rememberRuntimeCatalog(emptyCat, { mode: "force", refreshProvider: "cursor", cursorSource: emptied, scopeKey, scopeSerial, readSeq: seqEmpty });
          expect(cursorModelsOf(emptyCat)).toEqual([]);

          ocRelease();
          const unrelatedCat = await pUnrelated;
          const visible = rememberRuntimeCatalog(unrelatedCat, {
            mode: "force",
            refreshProvider: "opencode",
            scopeKey,
            scopeSerial,
            readSeq: seqUnrelated,
          });
          const expectedIds = [`cursor/${surviving}-only`, "cursor/dual"].sort();
          for (const cat of [unrelatedCat, visible, getSharedRuntimeCatalog(scopeKey)!]) {
            const models = cursorModelsOf(cat);
            expect(models.map((m) => m.id).sort()).toEqual(expectedIds);
            expect(models.every((m) => m.cursorAvailability?.[surviving] === true && m.cursorAvailability?.[emptied] === false)).toBe(true);
          }
          expect((await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "cursor", cursorSource: emptied })).stale).toBe(true);
          expect(runtimeCatalogProviderIsFresh("cursor", emptied, scopeKey)).toBe(false);
        } finally {
          ocRelease?.();
          vi.mocked(probeOpenCodeProviderInventory).mockResolvedValue({ modelIds: [], providers: [], descriptors: [], error: null });
          service.forceDisposeAll();
        }
      }

      // 7) Slow single-source Cursor probe started with cached opposite-source availability,
      //    intervening authoritative empty opposite-source probe completes, then slow probe
      //    releases (both CLI+empty SDK and SDK+empty CLI): dual row must NOT regain the
      //    emptied source's availability on host or after a subsequent unrelated refresh,
      //    and must recover cleanly once a later non-empty probe succeeds.
      for (const slowSource of ["cli", "sdk"] as const) {
        const emptiedSource: "sdk" | "cli" = slowSource === "cli" ? "sdk" : "cli";
        sdkState = [makeDesc("cursor/sdk-only", true, false), makeDesc("cursor/dual", true, true)];
        cliState = [makeDesc("cursor/cli-only", false, true), makeDesc("cursor/dual", true, true)];
        const { service } = createService();
        let slowStarted!: () => void;
        let slowRelease!: () => void;
        const slowProbing = new Promise<void>((r) => { slowStarted = r; });
        const slowBlocked = new Promise<void>((r) => { slowRelease = r; });
        let gatedSlow = false;
        const gateSlowProbe = async (mode?: string) => {
          if (!gatedSlow && mode === "probe") {
            gatedSlow = true;
            slowStarted();
            await slowBlocked;
          }
          return slowSource === "cli" ? [...cliState] : [...sdkState];
        };
        try {
          // Warm both sources first.
          await service.getModelCatalog({ mode: "force", refreshProvider: "cursor" });

          // Start slow single-source probe (its passive opposite read resolves immediately with cached dual).
          if (slowSource === "cli") {
            cliSpy.mockImplementation(async (_arg, opts) => gateSlowProbe(opts?.mode));
          } else {
            sdkSpy.mockImplementation(async (_arg, opts) => gateSlowProbe(opts?.mode));
          }
          const pSlow = service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: slowSource });
          await slowProbing;

          // Authoritative empty probe for the opposite source completes while slow probe is in flight.
          if (emptiedSource === "sdk") sdkState = [];
          else cliState = [];
          const emptyCat = await service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: emptiedSource });
          expect(cursorModelsOf(emptyCat)).toEqual([]);

          // Release slow probe: dual must retain only `slowSource: true` and `emptiedSource: false`.
          slowRelease();
          const slowCat = await pSlow;
          const afterSlow = cursorModelsOf(slowCat);
          expect(afterSlow.map((m) => m.id).sort()).toEqual([`cursor/${slowSource}-only`, "cursor/dual"].sort());
          expect(afterSlow.every((m) => m.cursorAvailability?.[slowSource] === true && m.cursorAvailability?.[emptiedSource] === false)).toBe(true);

          // Subsequent unrelated refresh must still keep `emptiedSource: false` on dual and mark it stale.
          const afterUnrelated = await service.getModelCatalog({ mode: "force", refreshProvider: "opencode" });
          const unrelatedModels = cursorModelsOf(afterUnrelated);
          expect(unrelatedModels.map((m) => m.id).sort()).toEqual([`cursor/${slowSource}-only`, "cursor/dual"].sort());
          expect(unrelatedModels.every((m) => m.cursorAvailability?.[slowSource] === true && m.cursorAvailability?.[emptiedSource] === false)).toBe(true);
          expect((await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "cursor", cursorSource: emptiedSource })).stale).toBe(true);
          expect((await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "cursor", cursorSource: slowSource })).stale).toBe(false);

          // Recovery: once a fresh non-empty probe for `emptiedSource` succeeds, dual regains both flags.
          if (emptiedSource === "sdk") {
            sdkState = [makeDesc("cursor/sdk-only", true, false), makeDesc("cursor/dual", true, true)];
          } else {
            cliState = [makeDesc("cursor/cli-only", false, true), makeDesc("cursor/dual", true, true)];
          }
          const recovered = await service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: emptiedSource });
          const recoveredDual = cursorModelsOf(recovered).find((m) => m.id === "cursor/dual");
          expect(recoveredDual?.cursorAvailability).toEqual({ sdk: true, cli: true });
        } finally {
          slowRelease?.();
          sdkSpy.mockImplementation(async () => [...sdkState]);
          cliSpy.mockImplementation(async () => [...cliState]);
          service.forceDisposeAll();
        }
      }

      // 8) Disabled <-> re-enabled Cursor mid-flight during an unrelated refresh on real host:
      //    re-enabled Cursor is included at publish time; newly disabled Cursor is omitted and cleared.
      {
        sdkState = [makeDesc("cursor/sdk-only", true, false), makeDesc("cursor/dual", true, true)];
        cliState = [makeDesc("cursor/cli-only", false, true), makeDesc("cursor/dual", true, true)];
        let disabledProviders: string[] = ["cursor"];
        const { service, projectConfigService } = createService();
        projectConfigService.get.mockImplementation(() => ({
          effective: {
            ai: {
              disabledProviders,
              permissions: { cli: { mode: "edit" }, inProcess: { mode: "edit" } },
            },
          },
        }));
        let ocStarted!: () => void;
        let ocRelease!: () => void;
        const ocProbing = new Promise<void>((r) => { ocStarted = r; });
        const ocBlocked = new Promise<void>((r) => { ocRelease = r; });
        vi.mocked(probeOpenCodeProviderInventory).mockImplementationOnce(async () => {
          ocStarted();
          await ocBlocked;
          return { modelIds: [], providers: [], descriptors: [], error: null };
        });
        try {
          // Start unrelated refresh while Cursor is disabled, then re-enable and probe Cursor SDK.
          const pReenableUnrelated = service.getModelCatalog({ mode: "force", refreshProvider: "opencode" });
          await ocProbing;
          disabledProviders = [];
          const sdkCat = await service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: "sdk" });
          expect(cursorModelsOf(sdkCat).map((m) => m.id).sort()).toEqual(["cursor/dual", "cursor/sdk-only"]);
          ocRelease();
          const reenableUnrelated = await pReenableUnrelated;
          expect(cursorModelsOf(reenableUnrelated).map((m) => m.id).sort()).toEqual(["cursor/dual", "cursor/sdk-only"]);

          // Now start unrelated refresh while Cursor is enabled, then disable Cursor before publish.
          let ocStarted2!: () => void;
          let ocRelease2!: () => void;
          const ocProbing2 = new Promise<void>((r) => { ocStarted2 = r; });
          const ocBlocked2 = new Promise<void>((r) => { ocRelease2 = r; });
          vi.mocked(probeOpenCodeProviderInventory).mockImplementationOnce(async () => {
            ocStarted2();
            await ocBlocked2;
            return { modelIds: [], providers: [], descriptors: [], error: null };
          });
          const pDisableUnrelated = service.getModelCatalog({ mode: "force", refreshProvider: "opencode" });
          await ocProbing2;
          disabledProviders = ["cursor"];
          ocRelease2();
          const disableUnrelated = await pDisableUnrelated;
          expect(cursorModelsOf(disableUnrelated)).toEqual([]);
          expect((await service.getModelCatalog({ mode: "refresh-stale", refreshProvider: "cursor", cursorSource: "sdk" })).stale).toBe(true);

          // Part 9: OpenCode refresh starts while Cursor is disabled, Cursor is
          // re-enabled mid-flight WITHOUT any Cursor probe -> fingerprint keeps
          // Cursor unread so next unscoped refresh-stale still marks stale: true.
          let ocStarted3!: () => void;
          let ocRelease3!: () => void;
          const ocProbing3 = new Promise<void>((r) => { ocStarted3 = r; });
          const ocBlocked3 = new Promise<void>((r) => { ocRelease3 = r; });
          vi.mocked(probeOpenCodeProviderInventory).mockImplementationOnce(async () => {
            ocStarted3();
            await ocBlocked3;
            return { modelIds: [], providers: [], descriptors: [], error: null };
          });
          const reenableNoProbe = createService();
          reenableNoProbe.projectConfigService.get.mockImplementation(() => ({
            effective: {
              ai: {
                disabledProviders,
                permissions: { cli: { mode: "edit" }, inProcess: { mode: "edit" } },
              },
            },
          }));
          try {
            disabledProviders = ["cursor"];
            const pOc = reenableNoProbe.service.getModelCatalog({ mode: "force", refreshProvider: "opencode" });
            await ocProbing3;
            disabledProviders = [];
            ocRelease3();
            const ocCat = await pOc;
            expect(cursorModelsOf(ocCat)).toEqual([]);
            const followUp = await reenableNoProbe.service.getModelCatalog({ mode: "refresh-stale" });
            expect(followUp.stale).toBe(true);
          } finally {
            ocRelease3?.();
            reenableNoProbe.service.forceDisposeAll();
          }

          // Part 10: All-source Cursor probe updates cursor:sdk and cursor:cli
          // entries so a subsequent scoped cached/non-refresh read sees the newer rows.
          const allToScoped = createService();
          allToScoped.projectConfigService.get.mockImplementation(() => ({
            effective: {
              ai: {
                disabledProviders: [],
                permissions: { cli: { mode: "edit" }, inProcess: { mode: "edit" } },
              },
            },
          }));
          try {
            sdkState = [makeDesc("cursor/sdk-v1", true, false)];
            cliState = [makeDesc("cursor/cli-v1", false, true)];
            await allToScoped.service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: "sdk" });
            await allToScoped.service.getModelCatalog({ mode: "force", refreshProvider: "cursor", cursorSource: "cli" });
            sdkState = [makeDesc("cursor/sdk-v2", true, false)];
            cliState = [makeDesc("cursor/cli-v2", false, true)];
            await allToScoped.service.getModelCatalog({ mode: "force", refreshProvider: "cursor" });
            const sdkAfterAll = await allToScoped.service.getModelCatalog({ mode: "force", refreshProvider: "copilot", cursorSource: "sdk" });
            expect(cursorModelsOf(sdkAfterAll).map((m) => m.id)).toContain("cursor/sdk-v2");
            expect(cursorModelsOf(sdkAfterAll).map((m) => m.id)).not.toContain("cursor/sdk-v1");
            const cliAfterAll = await allToScoped.service.getModelCatalog({ mode: "force", refreshProvider: "copilot", cursorSource: "cli" });
            expect(cursorModelsOf(cliAfterAll).map((m) => m.id)).toContain("cursor/cli-v2");
            expect(cursorModelsOf(cliAfterAll).map((m) => m.id)).not.toContain("cursor/cli-v1");
          } finally {
            allToScoped.service.forceDisposeAll();
          }
        } finally {
          ocRelease?.();
          vi.mocked(probeOpenCodeProviderInventory).mockResolvedValue({ modelIds: [], providers: [], descriptors: [], error: null });
          service.forceDisposeAll();
        }
      }
    } finally {
      pinnedSpy.mockRestore();
      sdkSpy.mockRestore();
      cliSpy.mockRestore();
      if (prevAuthMock) vi.mocked(detectAllAuth).mockImplementation(prevAuthMock);
      else vi.mocked(detectAllAuth).mockResolvedValue([]);
    }
  });
});
