import { QUESTION_SKIPPED_FOR_REPLY_ANSWER as skipped } from "../../../shared/pendingInputAnswers";
import {
  AgentChatEventEnvelope,
  codexComputerUseClientCandidates,
  createAgentChatService,
  createService,
  mockState,
  path,
  readPersistedChatState,
  writePersistedChatState,
  tmpHomeRoot,
  tmpRoot,
  waitFor,
  waitForEvent,
} from "./agentChatService.testHarness";
import { describe, expect, it, test, vi } from "vitest";
import { noteProviderLoginChanged } from "../ai/providerLoginChanged";
import { createUsageTrackingService, _testing as usageTesting } from "../usage/usageTrackingService";
import { getMachineProviderInstanceStore } from "../../../../../ade-cli/src/services/providerInstances/providerInstanceStore";

describe("createAgentChatService", () => {
  describe("Codex app-server requests and commands", () => {
    it("awaits and injects the opted-in signed Computer Use MCP client into Codex threads", async () => {
      const signedClient = codexComputerUseClientCandidates(path.join(tmpHomeRoot, ".codex"))[0]!;

      const { service } = createService({
        resolveCodexComputerUseMcp: async () => ({ command: signedClient, args: ["mcp"], enabled: true }),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.6-sol",
      });
      await service.sendMessage({ sessionId: session.id, text: "List visible apps." }, { awaitDispatch: true });

      const threadStart = mockState.codexRequestPayloads.find((payload) => payload.method === "thread/start");
      expect(threadStart?.params).toMatchObject({
        config: {
          model_reasoning_effort: "low",
          mcp_servers: {
            computer_use: {
              command: signedClient,
              args: ["mcp"],
              enabled: true,
            },
          },
        },
      });
    });

    it("answers a side chat's requests itself: a read runs, everything else is refused, and no card shows", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      await service.dispose({ sessionId });
      // As an older DAEX saved it: `never` refused even the reads.
      writePersistedChatState(sessionId, {
        ...readPersistedChatState(sessionId), sideChatParentSessionId: "main-chat",
        codexApprovalPolicy: "never", codexSandbox: "read-only", codexConfigSource: "flags",
      });
      await service.sendMessage({ sessionId, text: "Why?" }, { awaitDispatch: true });
      const opened = mockState.codexRequestPayloads.find(({ method }) => method === "thread/start" || method === "thread/resume");
      expect(opened?.params).toMatchObject({ approvalPolicy: "on-request", sandbox: "read-only" });
      mockState.emitCodexPayload({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "turn-1" } } });

      const command = "item/commandExecution/requestApproval";
      const inShell = (line: string) => process.platform === "win32"
        ? `'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' -NoProfile -Command '${line}'`
        : `/bin/zsh -lc '${line}'`;
      for (const [id, method, params] of [
        ["read", command, { command: inShell("ade linear issue ADE-296") }],
        ["write", command, { command: inShell("ade lanes create x") }],
        ["status", command, { command: inShell("ade chat note hi") }],
        ["edit", "item/fileChange/requestApproval", { reason: "Edit a.ts" }],
      ] as const) mockState.emitCodexPayload({ jsonrpc: "2.0", id, method, params: { itemId: id, turnId: "turn-1", ...params } });

      const decision = (id: string) => (mockState.codexRequestPayloads.find((payload) => payload.id === id)?.result as { decision?: string } | undefined)?.decision;
      await vi.waitFor(() => expect(decision("edit")).toBeDefined());
      expect(["read", "write", "status", "edit"].map(decision)).toEqual(["accept", "decline", "decline", "decline"]);
      expect(events.some(({ event }) => event.type === "approval_request")).toBe(false);
    });

    it("answers the app-server external clock request with Unix seconds", async () => {
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.6-sol",
      });
      await service.sendMessage({ sessionId: session.id, text: "Check the time." }, { awaitDispatch: true });

      const before = Math.floor(Date.now() / 1_000);
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        id: "clock-1",
        method: "currentTime/read",
        params: { threadId: "thread-1" },
      });
      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.find((payload) => payload.id === "clock-1")).toEqual({
          id: "clock-1",
          result: {
            currentTimeAt: expect.any(Number),
          },
        });
      });
      const response = mockState.codexRequestPayloads.find((payload) => payload.id === "clock-1");
      expect((response?.result as { currentTimeAt?: number })?.currentTimeAt).toBeGreaterThanOrEqual(before);
    });

    it("keeps an invalid MCP form open until Codex can receive the exact typed answers once", async () => {
      const { service } = createService();
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      await service.sendMessage({ sessionId, text: "Ask." }, { awaitDispatch: true });
      const properties = {
        enabled: { type: "boolean", default: true }, count: { type: "integer" }, price: { type: "number" },
        sizes: { type: "array", items: { enum: ["S", " L "] } }, optional: { type: "boolean" },
        text: { type: "string", format: "password" }, choice: { anyOf: [{ const: false }, { const: true }] },
      };
      mockState.emitCodexPayload({
        jsonrpc: "2.0", id: "form", method: "mcpServer/elicitation/request",
        params: { threadId: "thread-1", turnId: "turn-1", serverName: "orders", mode: "openai/form",
          requestedSchema: { type: "object", properties, required: ["enabled", "count", "price", "sizes", "text"] } },
      });
      const itemId = "mcp-elicitation:orders:form";
      const pending = () => service.listPendingInputs({ sessionId }).requests.map((request) => request.itemId);
      await vi.waitFor(() => expect(pending()).toEqual([itemId]));
      const valid = { enabled: "false", count: "0", price: "1.2e-1", sizes: ["S", " L "], optional: skipped, text: " padded ", choice: "false" };
      const submit = (answers: Record<string, string | string[]>) => service.respondToInput({ sessionId, itemId, decision: "accept", answers });
      const replies = () => mockState.codexRequestPayloads.filter(({ id }) => id === "form");
      for (const invalid of [
        { enabled: skipped }, { enabled: [skipped, "false"] }, { choice: "no" }, { enabled: "maybe" }, { enabled: ["true", "false"] }, { count: "2px" }, { count: "1.5" },
        { count: "9007199254740992" }, { price: "0x10" }, { price: "1e500" }, { sizes: [] }, { sizes: ["S", "L"] }, { text: " " },
      ]) {
        await expect(submit({ ...valid, ...invalid })).rejects.toMatchObject({ adeExpected: "user" });
        expect(pending()).toEqual([itemId]);
        expect(replies()).toHaveLength(0);
      }
      await submit(valid);
      expect(replies()).toEqual([{ id: "form", result: { action: "accept", _meta: null,
        content: { enabled: false, count: 0, price: 0.12, sizes: ["S", " L "], text: " padded ", choice: false } } }]);
    });

    it("keeps Computer Use per-app elicitation user-controlled in full-auto sessions", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.6-sol",
        permissionMode: "full-auto",
        codexApprovalPolicy: "never",
        codexSandbox: "danger-full-access",
      });
      await service.sendMessage({ sessionId: session.id, text: "Inspect Calculator." }, { awaitDispatch: true });

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        id: "cu-approval-1",
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          serverName: "computer_use",
          mode: "form",
          _meta: { persist: ["always"] },
          message: "Allow Codex to use Calculator?",
          requestedSchema: { type: "object", properties: {} },
        },
      });

      const approval = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
        } => event.event.type === "approval_request"
          && event.event.itemId === "mcp-elicitation:computer_use:cu-approval-1",
      );
      expect((approval.event.detail as any)?.request).toMatchObject({
        kind: "approval",
        description: "Allow Codex to use Calculator?",
        providerMetadata: {
          mcpElicitation: true,
          persistenceSupported: true,
        },
      });
      expect(mockState.codexRequestPayloads.some((payload) => payload.id === "cu-approval-1")).toBe(false);

      await service.respondToInput({
        sessionId: session.id,
        itemId: approval.event.itemId,
        decision: "accept_for_session",
      });
      expect(mockState.codexRequestPayloads.find((payload) => payload.id === "cu-approval-1")).toEqual({
        id: "cu-approval-1",
        result: {
          action: "accept",
          content: {},
          _meta: { persist: "always" },
        },
      });

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        id: "cu-approval-2",
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          serverName: "computer_use",
          mode: "form",
          meta: { persist: ["always"] },
          message: "Allow Codex to use Preview?",
          requestedSchema: { type: "object", properties: {} },
        },
      });
      await waitForEvent(events, (event): event is AgentChatEventEnvelope =>
        event.event.type === "approval_request"
        && event.event.itemId === "mcp-elicitation:computer_use:cu-approval-2");
      await service.respondToInput({
        sessionId: session.id,
        itemId: "mcp-elicitation:computer_use:cu-approval-2",
        decision: "accept",
      });
      expect(mockState.codexRequestPayloads.find((payload) => payload.id === "cu-approval-2")).toEqual({
        id: "cu-approval-2",
        result: { action: "accept", content: {}, _meta: null },
      });

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        id: "cu-approval-3",
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          serverName: "computer_use",
          mode: "form",
          message: "Allow Codex to use Notes?",
          requestedSchema: { type: "object", properties: {} },
        },
      });
      await waitForEvent(events, (event): event is AgentChatEventEnvelope =>
        event.event.type === "approval_request"
        && event.event.itemId === "mcp-elicitation:computer_use:cu-approval-3");
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "serverRequest/resolved",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          requestId: "cu-approval-3",
        },
      });
      const resolved = await waitForEvent(events, (event): event is AgentChatEventEnvelope & {
        event: Extract<AgentChatEventEnvelope["event"], { type: "pending_input_resolved" }>;
      } => event.event.type === "pending_input_resolved"
        && event.event.itemId === "mcp-elicitation:computer_use:cu-approval-3");
      expect(resolved.event.resolution).toBe("cancelled");
    });

    it("allows an MCP call in plan mode once, also when the answer is for the whole chat", async () => {
      const { service } = createService();
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", permissionMode: "plan" });
      await service.sendMessage({ sessionId, text: "Plan it." }, { awaitDispatch: true });
      for (const persist of ["session", "always"]) {
        mockState.emitCodexPayload({
          jsonrpc: "2.0", id: `plan-${persist}`, method: "mcpServer/elicitation/request",
          params: { threadId: "thread-1", turnId: "turn-1", serverName: "github", mode: "form", _meta: { persist: [persist] }, message: "Allow?", requestedSchema: { type: "object", properties: {} } },
        });
        const itemId = `mcp-elicitation:github:plan-${persist}`;
        await vi.waitFor(() => expect(service.listPendingInputs({ sessionId }).requests.map((request) => request.itemId)).toEqual([itemId]));
        await service.respondToInput({ sessionId, itemId, decision: "accept_for_session" });
        expect(mockState.codexRequestPayloads.find(({ id }) => id === `plan-${persist}`)?.result).toEqual({ action: "accept", content: {}, _meta: null });
      }
    });

    it("grants permissions for one turn when the chat enters plan mode while the card is open", async () => {
      const { service } = createService();
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", permissionMode: "full-auto", codexApprovalPolicy: "never", codexSandbox: "danger-full-access" });
      await service.sendMessage({ sessionId, text: "Do it." }, { awaitDispatch: true });
      // Outside the lane, so Full access asks too.
      const permissions = { fileSystem: { write: [path.join(path.dirname(tmpRoot), "escape.txt")] } };
      const ask = async (id: string) => {
        mockState.emitCodexPayload({ jsonrpc: "2.0", id, method: "item/permissions/requestApproval", params: { itemId: id, turnId: "turn-1", permissions } });
        await vi.waitFor(() => expect(service.listPendingInputs({ sessionId }).requests.map((request) => request.itemId)).toEqual([id]));
      };
      const answer = async (id: string) => {
        await service.respondToInput({ sessionId, itemId: id, decision: "accept_for_session" });
        return mockState.codexRequestPayloads.find((payload) => payload.id === id)?.result;
      };
      await ask("perm-before");
      expect(await answer("perm-before")).toEqual({ permissions, scope: "session" });
      await ask("perm-open");
      await service.updateSession({ sessionId, permissionMode: "plan" });
      expect(await answer("perm-open")).toEqual({ permissions, scope: "turn" });
    });

    it("allows an MCP call once when the chat enters plan mode during the turn, and offers no more", async () => {
      const { service } = createService();
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", permissionMode: "full-auto", codexApprovalPolicy: "never", codexSandbox: "danger-full-access" });
      await service.sendMessage({ sessionId, text: "Do it." }, { awaitDispatch: true });
      const ask = async (id: string) => {
        mockState.emitCodexPayload({
          jsonrpc: "2.0", id, method: "mcpServer/elicitation/request",
          params: { threadId: "thread-1", turnId: "turn-1", serverName: "github", mode: "form", _meta: { persist: ["session"] }, message: "Allow?", requestedSchema: { type: "object", properties: {} } },
        });
        await vi.waitFor(() => expect(service.listPendingInputs({ sessionId }).requests.map((request) => request.itemId)).toEqual([`mcp-elicitation:github:${id}`]));
        return service.listPendingInputs({ sessionId }).requests[0]?.providerMetadata;
      };
      const answer = async (id: string) => {
        await service.respondToInput({ sessionId, itemId: `mcp-elicitation:github:${id}`, decision: "accept_for_session" });
        return mockState.codexRequestPayloads.find((payload) => payload.id === id)?.result;
      };
      expect(await ask("before")).toMatchObject({ persistenceSupported: true });
      expect(await answer("before")).toEqual({ action: "accept", content: {}, _meta: { persist: "session" } });
      // The card is open when the plan starts.
      await ask("open");
      await service.updateSession({ sessionId, permissionMode: "plan" });
      expect(await answer("open")).toEqual({ action: "accept", content: {}, _meta: null });
      expect(await ask("after")).not.toMatchObject({ persistenceSupported: true });
      expect(await answer("after")).toEqual({ action: "accept", content: {}, _meta: null });
    });

    it("routes Codex /inject to thread/inject_items and emits a notice", async () => {
      mockState.codexResponseOverrides.set("thread/inject_items", () => ({}));
      const onEvent = vi.fn();
      const { service } = createService({ onEvent });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "/inject Remember this for the rest of the thread.\nSecond line here.",
      }, { awaitDispatch: true });

      const injectRequest = mockState.codexRequestPayloads.find((payload) => payload.method === "thread/inject_items");
      // ThreadInjectItemsParams.items takes raw Responses API items
      // (ResponseItem::Message), not a synthetic { type: "user_message" } shape.
      expect(injectRequest?.params).toMatchObject({
        threadId: expect.any(String),
        items: [
          {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "Remember this for the rest of the thread.\nSecond line here." },
            ],
          },
        ],
      });
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(false);
      const injectedNotice = onEvent.mock.calls
        .map((call) => call[0])
        .find((env: any) => env?.event?.type === "system_notice" && typeof env.event.message === "string" && env.event.message.startsWith("[injected]"));
      const completionNotice = onEvent.mock.calls
        .map((call) => call[0])
        .find((env: any) => env?.event?.type === "system_notice" && env.event.message === "Context injected into Codex chat history.");
      expect(injectedNotice?.event.message).toContain("Remember this for the rest of the thread.");
      expect(injectedNotice?.event.turnId).toBe(completionNotice?.event.turnId);
    });

    it("completes Codex /inject when the app-server RPC fails", async () => {
      mockState.delayedCodexMethods.add("thread/inject_items");
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => {
          events.push(event);
        },
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      const sendPromise = service.sendMessage({
        sessionId: session.id,
        text: "/inject Save this context.",
      }, { awaitDispatch: true });

      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/inject_items")).toBe(true);
      });
      const injectRequest = mockState.codexRequestPayloads.find((payload) => payload.method === "thread/inject_items");
      expect(injectRequest?.id).toBeTruthy();

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        id: injectRequest?.id,
        error: { code: -32001, message: "inject RPC failed" },
      });
      await sendPromise;

      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(false);
      expect(events.some((event) =>
        event.event.type === "system_notice"
        && event.event.message === "Codex context injection failed: inject RPC failed"
      )).toBe(true);
      expect(events.some((event) =>
        event.event.type === "status"
        && event.event.turnStatus === "completed"
      )).toBe(true);
      expect(events.some((event) =>
        event.event.type === "done"
        && event.event.status === "completed"
      )).toBe(true);
    });

    it("rejects /inject without context body", async () => {
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "/inject   ",
      }, { awaitDispatch: true });

      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/inject_items")).toBe(false);
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(false);
    });

    it("does not classify compaction items as manual before /compact is accepted", async () => {
      mockState.delayedCodexMethods.add("thread/compact/start");
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      const sendPromise = service.sendMessage({
        sessionId: session.id,
        text: "/compact",
      }, { awaitDispatch: true });

      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/compact/start")).toBe(true);
      });

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "item/started",
        params: {
          turnId: "turn-1",
          item: {
            id: "compact-before-ack",
            type: "contextCompaction",
          },
        },
      });

      const compactionEvent = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "context_compact" }>;
        } =>
          event.event.type === "context_compact"
          && event.event.state === "started",
      );
      expect(compactionEvent.event.trigger).toBe("auto");

      mockState.flushCodexResponses();
      await sendPromise;
    });

    it("routes /review with no args to review/start with target type=uncommittedChanges", async () => {
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "/review",
      }, { awaitDispatch: true });

      // ReviewTarget union (codex v2 protocol): uncommittedChanges | baseBranch | commit | custom.
      const reviewRequest = mockState.codexRequestPayloads.find((payload) => payload.method === "review/start");
      expect(reviewRequest?.params).toMatchObject({
        threadId: expect.any(String),
        target: { type: "uncommittedChanges" },
      });
    });

    // Codex 0.164 and 0.167: `review/start`, the items and `turn/completed` use
    // one id; `turn/started` and `turn/interrupt` use the inner task's id.
    it.each([
      ["finishes", false],
      ["is interrupted", true],
    ] as const)("keeps following a review that %s under the id review/start answered", async (_label, interrupt) => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5" });
      await service.sendMessage({ sessionId: session.id, text: "/review" }, { awaitDispatch: true });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "turn/started",
        params: { turn: { id: "review-task", status: "inProgress" } },
      });

      if (interrupt) {
        mockState.codexResponseOverrides.set("turn/interrupt", (payload) =>
          (payload.params as { turnId?: unknown }).turnId === "review-task"
            ? {}
            : { error: { code: -32000, message: "expected active turn id turn-1 but found review-task" } });
        await service.interrupt({ sessionId: session.id });
        expect(mockState.codexRequestPayloads.filter((payload) => payload.method === "turn/interrupt")
          .map((payload) => (payload.params as { turnId?: unknown }).turnId).at(-1)).toBe("review-task");
      }

      const status = interrupt ? "interrupted" : "completed";
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { turn: { id: "turn-1", status } },
      });
      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope =>
          event.event.type === "status" && event.event.turnStatus === status && event.event.turnId === "turn-1",
      );
    });

    it("routes /review branch <name> to review/start with target type=baseBranch", async () => {
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "/review branch feature/foo",
      }, { awaitDispatch: true });

      const reviewRequest = mockState.codexRequestPayloads.find((payload) => payload.method === "review/start");
      expect(reviewRequest?.params).toMatchObject({
        target: { type: "baseBranch", branch: "feature/foo" },
      });
    });

    it("routes /review prompt <text> to review/start with target type=custom", async () => {
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "/review prompt audit the auth middleware",
      }, { awaitDispatch: true });

      const reviewRequest = mockState.codexRequestPayloads.find((payload) => payload.method === "review/start");
      expect(reviewRequest?.params).toMatchObject({
        target: { type: "custom", instructions: "audit the auth middleware" },
      });
    });

    it("rejects /review branch with no name and does not call review/start", async () => {
      const onEvent = vi.fn();
      const { service } = createService({ onEvent });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "/review branch   ",
      }, { awaitDispatch: true });

      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "review/start")).toBe(false);
      const usageNotice = onEvent.mock.calls
        .map((call) => call[0])
        .find((env: any) => env?.event?.type === "system_notice"
          && typeof env.event.message === "string"
          && env.event.message.includes("/review branch"));
      expect(usageNotice).toBeDefined();
    });

    it("rejects /review prompt with no text and does not call review/start", async () => {
      const onEvent = vi.fn();
      const { service } = createService({ onEvent });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "/review prompt   ",
      }, { awaitDispatch: true });

      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "review/start")).toBe(false);
      const usageNotice = onEvent.mock.calls
        .map((call) => call[0])
        .find((env: any) => env?.event?.type === "system_notice"
          && typeof env.event.message === "string"
          && env.event.message.includes("/review prompt"));
      expect(usageNotice).toBeDefined();
    });

    it("routes /review diff to target.uncommittedChanges", async () => {
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "/review diff",
      }, { awaitDispatch: true });

      const reviewRequest = mockState.codexRequestPayloads.find((payload) => payload.method === "review/start");
      expect(reviewRequest?.params).toMatchObject({
        target: { type: "uncommittedChanges" },
      });
    });

    it("logs Codex config/deprecation diagnostics without flooding chat while surfacing warning and guardianWarning", async () => {
      const onEvent = vi.fn();
      const { service, logger } = createService({ onEvent });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "Kick off codex.",
      });
      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/start")).toBe(true);
      });

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "deprecationNotice",
        params: { message: "old feature gone" },
      });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "warning",
        params: { message: "watch out" },
      });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "warning",
        params: { message: "Project instructions truncated at project_doc_max_bytes (32768 bytes)" },
      });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "warning",
        params: {
          message: "`[features].multi_agent` is deprecated. It still controls the V1 fallback. `[agents].enabled = false` disables subagent tools even when the model selects a subagent version, unless `[features].multi_agent_v2` is enabled.",
        },
      });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "warning",
        params: {
          message: "Codex is ignoring 1 unrecognized configuration setting. Check for typos or deprecated settings.\n  user (/Users/example/.codex/config.toml): `features.rmcp_client` is ignored.",
        },
      });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "warning",
        params: { message: "Model endpoint is deprecated and will disconnect soon" },
      });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "guardianWarning",
        params: { message: "sandbox tripped on project_doc_max_bytes" },
      });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "configWarning",
        params: { message: "config layer stale" },
      });

      await vi.waitFor(() => {
        const notices = onEvent.mock.calls
          .map((call) => call[0])
          .filter((env: any) => env?.event?.type === "system_notice");
        const messages = notices.map((env: any) => env.event.message);
        expect(messages).toEqual(expect.arrayContaining([
          "⚠ watch out",
          "⚠ Model endpoint is deprecated and will disconnect soon",
          "🛡 guardian: sandbox tripped on project_doc_max_bytes",
        ]));
      });

      const allNoticeMessages = onEvent.mock.calls
        .map((call) => call[0])
        .filter((env: any) => env?.event?.type === "system_notice")
        .map((env: any) => env.event.message);
      expect(allNoticeMessages.some((m: string) => m.includes("old feature gone"))).toBe(false);
      expect(allNoticeMessages.some((m: string) => m.includes("config layer stale"))).toBe(false);
      expect(allNoticeMessages.some((m: string) => m.includes("project_doc_max_bytes") && !m.startsWith("🛡 guardian:"))).toBe(false);
      expect(allNoticeMessages.some((m: string) => m.includes("[features].multi_agent"))).toBe(false);
      expect(allNoticeMessages.some((m: string) => m.includes("unrecognized configuration setting"))).toBe(false);

      const diagnosticLogs = logger.info.mock.calls
        .filter((call) => call[0] === "agent_chat.codex_startup_diagnostic")
        .map((call) => call[1]);
      expect(diagnosticLogs).toEqual(expect.arrayContaining([
        expect.objectContaining({ method: "deprecationNotice", message: "old feature gone" }),
        expect.objectContaining({ method: "configWarning", message: "config layer stale" }),
        expect.objectContaining({ method: "warning", message: expect.stringContaining("project_doc_max_bytes") }),
        expect.objectContaining({ method: "warning", message: expect.stringContaining("[features].multi_agent") }),
        expect.objectContaining({ method: "warning", message: expect.stringContaining("unrecognized configuration setting") }),
      ]));

      const guardianNotice = onEvent.mock.calls
        .map((call) => call[0])
        .find((env: any) => env?.event?.type === "system_notice" && env.event.message.startsWith("🛡 guardian:"));
      // A guardian warning that isn't a verdict echo (a failed review, too many
      // denials) is a caution, not an error.
      expect(guardianNotice?.event.noticeKind).toBe("warning");
    });

    it("dispatches Codex notifications with top-level emittedAtMs normally", async () => {
      const { service, logger } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({ sessionId: session.id, text: "Start Codex." });
      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/start")).toBe(true);
      });
      logger.warn.mockClear();
      logger.info.mockClear();

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "account/updated",
        params: {},
        emittedAtMs: 1_783_891_200_000,
      });

      await vi.waitFor(() => {
        expect(logger.info).toHaveBeenCalledWith("agent_chat.codex_account_updated", { sessionId: session.id });
      });
      expect(logger.warn).not.toHaveBeenCalledWith(
        "agent_chat.codex_unhandled_notification",
        expect.anything(),
      );
    });

    it("populates optOutNotificationMethods in initialize when runtimeMode is 'print'", async () => {
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        runtimeMode: "print",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "Hello.",
      });
      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "initialize")).toBe(true);
      });

      const initializeRequest = mockState.codexRequestPayloads.find((payload) => payload.method === "initialize");
      const capabilities = (initializeRequest?.params as { capabilities?: { optOutNotificationMethods?: string[] } })
        ?.capabilities;
      const expectedOptOut = [
        "item/agentMessage/delta",
        "item/reasoning/summaryTextDelta",
        "item/reasoning/textDelta",
        "item/commandExecution/outputDelta",
      ];
      expect(capabilities?.optOutNotificationMethods).toEqual(expect.arrayContaining(expectedOptOut));
      expect(capabilities?.optOutNotificationMethods).toHaveLength(expectedOptOut.length);
    });

    it("sends an empty optOutNotificationMethods list when runtimeMode is undefined (default interactive)", async () => {
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "Hello.",
      });
      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "initialize")).toBe(true);
      });

      const initializeRequest = mockState.codexRequestPayloads.find((payload) => payload.method === "initialize");
      const capabilities = (initializeRequest?.params as { capabilities?: { optOutNotificationMethods?: string[] } })
        ?.capabilities;
      expect(capabilities?.optOutNotificationMethods).toEqual([]);
    });

    it("compacts large Codex command output before storing chat history", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "Run a noisy command.",
      }, { awaitDispatch: true });
      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "status" }>;
        } =>
          event.event.type === "status"
          && event.event.turnStatus === "started"
          && event.event.turnId === "turn-1",
      );

      const output = `head-marker\n${"x".repeat(96 * 1024)}\ntail-marker`;
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          turnId: "turn-1",
          item: {
            id: "cmd-large-output",
            type: "commandExecution",
            command: "npm test",
            cwd: tmpRoot,
            status: "completed",
            aggregatedOutput: output,
            exitCode: 0,
            durationMs: 1234,
          },
        },
      });

      const commandEvent = await waitForEvent(events, (event): event is AgentChatEventEnvelope & {
        event: Extract<AgentChatEventEnvelope["event"], { type: "command" }>;
      } => event.event.type === "command" && event.event.itemId === "cmd-large-output");

      expect(commandEvent.event.output).toBe(output);
      expect(commandEvent.event.outputOriginalBytes).toBeUndefined();
      expect(commandEvent.event.outputOmittedBytes).toBeUndefined();

      const historyEvent = (await service.getChatEventHistory(session.id)).events.find((event) =>
        event.event.type === "command" && event.event.itemId === "cmd-large-output"
      );
      expect(historyEvent?.event.type).toBe("command");
      if (historyEvent?.event.type !== "command") throw new Error("Expected command history event");
      expect(historyEvent.event.output).toContain("Large command output was shortened");
      expect(historyEvent.event.output).toContain("head-marker");
      expect(historyEvent.event.output).toContain("tail-marker");
      expect(historyEvent.event.output).not.toContain("x".repeat(80 * 1024));
      expect(historyEvent.event.outputOriginalBytes).toBe(Buffer.byteLength(output, "utf8"));
      expect(historyEvent.event.outputOmittedBytes).toBeGreaterThan(0);
      expect(Buffer.byteLength(historyEvent.event.output, "utf8")).toBeLessThan(20 * 1024);
    });

    it("shows a running tool's progress live, last line only, never stored and never after its result", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5" });
      await service.sendMessage({ sessionId: session.id, text: "Export the issues." }, { awaitDispatch: true });
      await vi.waitFor(() => expect(events.some(({ event }) => event.type === "status" && event.turnId === "turn-1")).toBe(true));

      const item = { type: "mcpToolCall", id: "mcp-1", server: "linear", tool: "export_issues", arguments: {} };
      const emit = (method: string, params: Record<string, unknown>) => mockState.emitCodexPayload({ jsonrpc: "2.0", method, params: { turnId: "turn-1", ...params } });
      const say = (message: string) => emit("item/mcpToolCall/progress", { itemId: "mcp-1", message });
      const results = (from: AgentChatEventEnvelope[]) => from.flatMap(({ event }) => event.type === "tool_result" ? [[event.tool, event.status, event.result]] : []);
      emit("item/started", { item: { ...item, status: "inProgress" } });
      say("Exported 10 of 400");
      say("Exported 120 of 400");
      await vi.waitFor(() => expect(results(events)).toEqual([["linear:export_issues", "running", "Exported 120 of 400"]]));
      say("Exported 400 of 400");
      emit("item/completed", { item: { ...item, status: "completed", result: "issues.csv" } });
      say("Too late");
      await vi.waitFor(() => expect(results(events).at(-1)).toEqual(["linear:export_issues", "completed", "issues.csv"]));
      await new Promise((resolve) => setImmediate(resolve));
      expect(results(events).slice(1)).toEqual([["linear:export_issues", "running", "Exported 400 of 400"], ["linear:export_issues", "completed", "issues.csv"]]);
      expect(results((await service.getChatEventHistory(session.id)).events)).toEqual([["linear:export_issues", "completed", "issues.csv"]]);
    });

    it("joins Codex command output deltas in order and bounds the stored copy", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "Run a streaming noisy command.",
      }, { awaitDispatch: true });
      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "status" }>;
        } =>
          event.event.type === "status"
          && event.event.turnStatus === "started"
          && event.event.turnId === "turn-1",
      );

      const chunks = [
        `stream-head\n${"a".repeat(2048)}`,
        `${"b".repeat(2048)}\nstream-tail`,
        `${"z".repeat(4096)}\nafter-close-1`,
        `${"z".repeat(4096)}\nafter-close-2`,
      ];
      const emitDelta = (itemId: string, delta: string) => mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "item/commandExecution/outputDelta",
        params: { turnId: "turn-1", itemId, delta },
      });
      const liveOutputs = (itemId: string) => events
        .filter((event) => event.event.type === "command" && event.event.itemId === itemId)
        .map((event) => (event.event.type === "command" ? event.event.output : ""));

      // One burst crosses the stored cap, so the stored copy closes; the next
      // burst is live only.
      emitDelta("cmd-stream-output", chunks[0]!);
      emitDelta("cmd-stream-output", chunks[1]!);
      await vi.waitFor(() => expect(liveOutputs("cmd-stream-output")).toHaveLength(1));
      emitDelta("cmd-stream-output", chunks[2]!);
      emitDelta("cmd-stream-output", chunks[3]!);
      await vi.waitFor(() => expect(liveOutputs("cmd-stream-output")).toHaveLength(2));

      // A burst goes out live as one event, in order, with nothing lost.
      expect(liveOutputs("cmd-stream-output")).toEqual([`${chunks[0]}${chunks[1]}`, `${chunks[2]}${chunks[3]}`]);
      // Streaming deltas are live-only (never bloat .jsonl); item/completed stores the final compacted output.
      const storedCmds = async () => (await service.getChatEventHistory(session.id)).events
        .filter((event) => event.event.type === "command" && event.event.itemId === "cmd-stream-output");
      expect(await storedCmds()).toHaveLength(0);
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "item/completed",
        params: { turnId: "turn-1", item: { id: "cmd-stream-output", type: "commandExecution", command: "echo stream", status: "completed", exitCode: 0 } },
      });
      await vi.waitFor(async () => expect(await storedCmds()).toHaveLength(1));
      const compactedEvent = (await storedCmds()).at(-1);
      if (compactedEvent?.event.type !== "command") throw new Error("Expected compacted command event");
      expect(compactedEvent.event.output).toContain("Large command output was shortened");
      expect(compactedEvent.event.output).toContain("stream-head");
      expect(compactedEvent.event.output).toContain("stream-tail");
      expect(compactedEvent.event.output).not.toContain("after-close");
      expect(Buffer.byteLength(compactedEvent.event.output, "utf8")).toBeLessThan(12 * 1024);

      // Output buffered before another event goes out ahead of it.
      emitDelta("cmd-ordered", "one\n");
      emitDelta("cmd-ordered", "two\n");
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { turnId: "turn-1", itemId: "msg-between", delta: "Between the outputs." },
      });
      emitDelta("cmd-ordered", "three\n");
      await vi.waitFor(() => expect(liveOutputs("cmd-ordered")).toHaveLength(2));
      await vi.waitFor(() => expect(events.some((event) => event.event.type === "text" && event.event.itemId === "msg-between")).toBe(true));
      expect(liveOutputs("cmd-ordered")).toEqual(["one\ntwo\n", "three\n"]);
      const orderOf = (match: (event: AgentChatEventEnvelope) => boolean) => events.findIndex(match);
      const firstOutput = orderOf((event) => event.event.type === "command" && event.event.itemId === "cmd-ordered");
      const between = orderOf((event) => event.event.type === "text" && event.event.itemId === "msg-between");
      const lastOutput = events.map((event) => event.event.type === "command" && event.event.itemId === "cmd-ordered").lastIndexOf(true);
      expect(firstOutput).toBeLessThan(between);
      expect(between).toBeLessThan(lastOutput);
    });

    it("omits oversized inline Codex image data from history without changing live previews", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });
      await service.sendMessage({
        sessionId: session.id,
        text: "Generate two icons.",
      }, { awaitDispatch: true });
      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope =>
          event.event.type === "status"
          && event.event.turnStatus === "started"
          && event.event.turnId === "turn-1",
      );

      const smallData = "data:image/png;base64,AAAA";
      const largeData = `data:image/png;base64,${"B".repeat(80 * 1024)}`;
      for (const [id, result] of [["image-small", smallData], ["image-large", largeData]] as const) {
        mockState.emitCodexPayload({
          jsonrpc: "2.0",
          method: "item/completed",
          params: {
            turnId: "turn-1",
            item: {
              id,
              type: "imageGeneration",
              prompt: "A tiny icon",
              status: "completed",
              result,
            },
          },
        });
      }
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          turnId: "turn-1",
          item: {
            id: "image-view-large",
            type: "imageView",
            title: "Inline preview",
            status: "completed",
            url: largeData,
          },
        },
      });

      const liveLarge = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & { event: Extract<AgentChatEventEnvelope["event"], { type: "codex_image_generation" }> } =>
          event.event.type === "codex_image_generation" && event.event.itemId === "image-large",
      );
      expect(liveLarge.event.result).toBe(largeData);
      expect(liveLarge.event.resultOriginalBytes).toBeUndefined();

      const history = (await service.getChatEventHistory(session.id)).events;
      const storedSmall = history.find((event) =>
        event.event.type === "codex_image_generation" && event.event.itemId === "image-small"
      );
      expect(storedSmall?.event.type).toBe("codex_image_generation");
      if (storedSmall?.event.type !== "codex_image_generation") throw new Error("Expected small stored image");
      expect(storedSmall.event.result).toBe(smallData);
      expect(storedSmall.event.resultOmittedBytes).toBeUndefined();

      const storedLarge = history.find((event) =>
        event.event.type === "codex_image_generation" && event.event.itemId === "image-large"
      );
      expect(storedLarge?.event.type).toBe("codex_image_generation");
      if (storedLarge?.event.type !== "codex_image_generation") throw new Error("Expected large stored image");
      expect(storedLarge.event.result).toBeNull();
      expect(storedLarge.event.resultOriginalBytes).toBe(Buffer.byteLength(largeData, "utf8"));
      expect(storedLarge.event.resultOmittedBytes).toBe(Buffer.byteLength(largeData, "utf8"));
      expect(JSON.stringify(storedLarge.event)).not.toContain("B".repeat(1024));

      const storedView = history.find((event) =>
        event.event.type === "codex_image_view" && event.event.itemId === "image-view-large"
      );
      expect(storedView?.event.type).toBe("codex_image_view");
      if (storedView?.event.type !== "codex_image_view") throw new Error("Expected stored image view");
      expect(storedView.event.url).toBeNull();
      expect(storedView.event.urlOriginalBytes).toBe(Buffer.byteLength(largeData, "utf8"));
      expect(storedView.event.urlOmittedBytes).toBe(Buffer.byteLength(largeData, "utf8"));
    });

    it("compacts large tool result and file diff payloads before storing chat history", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "Run tools.",
      }, { awaitDispatch: true });
      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "status" }>;
        } =>
          event.event.type === "status"
          && event.event.turnStatus === "started"
          && event.event.turnId === "turn-1",
      );

      const toolResult = {
        stdout: `tool-head\n${"a".repeat(80 * 1024)}\ntool-tail`,
        metadata: { useful: true },
      };
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          turnId: "turn-1",
          item: {
            id: "tool-large-result",
            type: "toolCall",
            tool: "largeTool",
            status: "completed",
            result: toolResult,
          },
        },
      });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          turnId: "turn-1",
          item: {
            id: "tool-empty-result",
            type: "toolCall",
            tool: "emptyTool",
            status: "completed",
          },
        },
      });

      const diff = `diff --git a/file.ts b/file.ts\n${"+".repeat(1)}diff-head\n${"+x\n".repeat(40 * 1024)}+diff-tail\n`;
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          turnId: "turn-1",
          item: {
            id: "file-large-diff",
            type: "fileChange",
            status: "completed",
            changes: [{ path: "src/file.ts", kind: "modify", diff }],
          },
        },
      });

      const toolEvent = await waitForEvent(events, (event): event is AgentChatEventEnvelope & {
        event: Extract<AgentChatEventEnvelope["event"], { type: "tool_result" }>;
      } => event.event.type === "tool_result" && event.event.itemId === "tool-large-result");
      expect(toolEvent.event.result).toStrictEqual(toolResult);
      expect(toolEvent.event.resultOriginalBytes).toBeUndefined();
      expect(toolEvent.event.resultOmittedBytes).toBeUndefined();

      const emptyToolEvent = await waitForEvent(events, (event): event is AgentChatEventEnvelope & {
        event: Extract<AgentChatEventEnvelope["event"], { type: "tool_result" }>;
      } => event.event.type === "tool_result" && event.event.itemId === "tool-empty-result");
      expect(emptyToolEvent.event.result).toBeUndefined();
      expect(emptyToolEvent.event.resultOmittedBytes).toBeUndefined();

      const fileEvent = await waitForEvent(events, (event): event is AgentChatEventEnvelope & {
        event: Extract<AgentChatEventEnvelope["event"], { type: "file_change" }>;
      } => event.event.type === "file_change" && event.event.itemId === "file-large-diff");
      expect(fileEvent.event.diff).toBe(diff);
      expect(fileEvent.event.diffOriginalBytes).toBeUndefined();
      expect(fileEvent.event.diffOmittedBytes).toBeUndefined();

      const history = (await service.getChatEventHistory(session.id)).events;
      const storedToolEvent = history.find((event) =>
        event.event.type === "tool_result" && event.event.itemId === "tool-large-result"
      );
      expect(storedToolEvent?.event.type).toBe("tool_result");
      if (storedToolEvent?.event.type !== "tool_result") throw new Error("Expected stored tool event");
      expect(storedToolEvent.event.resultOriginalBytes).toBeGreaterThan(80 * 1024);
      expect(storedToolEvent.event.resultOmittedBytes).toBeGreaterThan(0);
      expect(storedToolEvent.event.result).toMatchObject({
        summary: expect.stringContaining("Large tool result was shortened"),
        preview: expect.stringContaining("tool-tail"),
      });
      expect(JSON.stringify(storedToolEvent.event.result)).not.toContain("a".repeat(64 * 1024));

      const storedFileEvent = history.find((event) =>
        event.event.type === "file_change" && event.event.itemId === "file-large-diff"
      );
      expect(storedFileEvent?.event.type).toBe("file_change");
      if (storedFileEvent?.event.type !== "file_change") throw new Error("Expected stored file event");
      expect(storedFileEvent.event.diff).toContain("Large file diff was shortened");
      expect(storedFileEvent.event.diff).toContain("diff-head");
      expect(storedFileEvent.event.diff).toContain("diff-tail");
      expect(storedFileEvent.event.diffOriginalBytes).toBe(Buffer.byteLength(diff, "utf8"));
      expect(storedFileEvent.event.diffOmittedBytes).toBeGreaterThan(0);
      expect(Buffer.byteLength(storedFileEvent.event.diff, "utf8")).toBeLessThan(36 * 1024);
    });

    it("ignores deprecation/warning notifications with missing or empty message", async () => {
      const onEvent = vi.fn();
      const { service } = createService({ onEvent });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "Kick off codex.",
      });
      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/start")).toBe(true);
      });

      const beforeNoticeCount = onEvent.mock.calls
        .map((call) => call[0])
        .filter((env: any) => env?.event?.type === "system_notice").length;

      // Missing payload entirely.
      mockState.emitCodexPayload({ jsonrpc: "2.0", method: "deprecationNotice" });
      // Empty params.
      mockState.emitCodexPayload({ jsonrpc: "2.0", method: "warning", params: {} });
      // Wrong field name (handler should silently no-op).
      mockState.emitCodexPayload({ jsonrpc: "2.0", method: "configWarning", params: { note: "ignored" } });
      // Whitespace-only.
      mockState.emitCodexPayload({ jsonrpc: "2.0", method: "guardianWarning", params: { message: "   " } });

      // Settle: emit a real notice so vi.waitFor has something to wait on.
      mockState.emitCodexPayload({ jsonrpc: "2.0", method: "warning", params: { message: "real one" } });
      await vi.waitFor(() => {
        const messages = onEvent.mock.calls
          .map((call) => call[0])
          .filter((env: any) => env?.event?.type === "system_notice")
          .map((env: any) => env.event.message);
        expect(messages).toContain("⚠ real one");
      });

      const afterMessages = onEvent.mock.calls
        .map((call) => call[0])
        .filter((env: any) => env?.event?.type === "system_notice")
        .map((env: any) => env.event.message);
      // Only the real notice should have been added beyond the baseline.
      expect(afterMessages.length).toBe(beforeNoticeCount + 1);
    });
  });
});

describe("createAgentChatService", () => {
  describe("Codex app-server state", () => {
    it("enables Codex update_plan on every thread/start", async () => {
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });
      await service.sendMessage({
        sessionId: session.id,
        text: "Plan then patch.",
      }, { awaitDispatch: true });
      const startPayload = mockState.codexRequestPayloads.find((payload) => payload.method === "thread/start");
      expect(startPayload?.params).toMatchObject({
        config: { tools: { update_plan: { enabled: true } } },
      });
    });

    it.each(["base", "secondary", "apiKey"])("warns on five-hour usage and meters only the launched subscription (%s)", async (source) => {
      const instanceId = source === "base" ? "codex"
        : getMachineProviderInstanceStore().create({ provider: "codex", label: "Scoped" }).instance.id;
      const type = source === "apiKey" ? "apiKey" : "chatgpt";
      mockState.codexResponseOverrides.set("account/read", { account: { type } });
      mockState.codexResponseOverrides.set("account/rateLimits/read", {
        rateLimits: { primary: { usedPercent: 11 }, secondary: { usedPercent: 22 } },
      });
      const events: AgentChatEventEnvelope[] = [];
      const { service, logger } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const usage = createUsageTrackingService({ logger });
      const warnings = () => events.filter(({ event }) => event.type === "system_notice"
        && event.noticeKind === "rate_limit" && event.status === "allowed_warning").length;
      const push = (params: unknown) => mockState.emitCodexPayload({ jsonrpc: "2.0", method: "account/rateLimits/updated", params });
      try {
        const session = await service.createSession({ laneId: "lane-1", provider: "codex", instanceId, model: "gpt-5.4" });
        await service.sendMessage({ sessionId: session.id, text: "Keep working." }, { awaitDispatch: true });
        push({ remaining: 10, limit: 100 });
        await Promise.resolve();
        expect(warnings()).toBe(0);
        const changeLogin = (id: string) => noteProviderLoginChanged("codex", { restart: { instanceIds: [id] } });
        changeLogin(instanceId === "codex" ? "sibling" : "codex");
        push({ rateLimits: { primary: { used_percent: 50 } } });
        await vi.waitFor(() => expect(warnings()).toBe(1));
        const meters = () => usage.getOwnLiveQuota().windows.map((w) => [w.accountId, w.percentUsed]);
        const beforeSwitch = meters();
        expect(beforeSwitch).toEqual(type === "chatgpt" ? [[`codex:${instanceId}`, 50], [`codex:${instanceId}`, 22]] : []);
        changeLogin(instanceId);
        push({ rateLimits: { primary: { usedPercent: 1 } } });
        push({ rateLimits: { primary: { usedPercent: 81 } } });
        await vi.waitFor(() => expect(warnings()).toBe(2));
        expect(meters()).toEqual(beforeSwitch);
      } finally {
        service.forceDisposeAll();
        usage.dispose();
        usageTesting.resetAccountRateLimitsForTest();
      }
    });

    it("omits Computer Use readiness and folds MCP live events into the working row", async () => {
      const originalPlatform = process.platform;
      const events: AgentChatEventEnvelope[] = [];
      try {
        const { service } = createService({
          onEvent: (event: AgentChatEventEnvelope) => events.push(event),
        });
        const session = await service.createSession({
          laneId: "lane-1",
          provider: "codex",
          model: "gpt-5.4",
        });
        await service.sendMessage({
          sessionId: session.id,
          text: "Keep working.",
        }, { awaitDispatch: true });

        Object.defineProperty(process, "platform", { value: "linux", configurable: true });
        mockState.emitCodexPayload({
          method: "mcpServer/startupStatus/updated",
          params: { serverName: "computer_use", status: "ok" },
        });
        await Promise.resolve();
        expect(events.some((event) =>
          event.event.type === "tool_call" && event.event.tool === "computer_use"
        )).toBe(false);

        Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
        mockState.emitCodexPayload({
          method: "mcpServer/startupStatus/updated",
          params: { serverName: "computer_use", status: "ok" },
        });
        await Promise.resolve();
        expect(events.some((event) =>
          event.event.type === "tool_call" && event.event.tool === "computer_use"
        )).toBe(false);

        mockState.emitCodexPayload({
          jsonrpc: "2.0",
          id: "mcp-stream-1",
          method: "mcpServer/event/stream/start",
          params: { serverName: "docs" },
        });
        mockState.emitCodexPayload({
          method: "mcpServer/event/resource/updated",
          params: { serverName: "docs", message: "file changed" },
        });
        await vi.waitFor(() => {
          expect(events.some((event) =>
            event.event.type === "tool_call"
            && event.event.tool === "mcp_event"
            && (event.event.args as { event?: string } | undefined)?.event === "file changed"
          )).toBe(true);
        });
        expect(mockState.codexRequestPayloads.some((payload) =>
          payload.id === "mcp-stream-1" && payload.result && typeof payload.result === "object"
        )).toBe(true);
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      }
    });

    it("lists installed Codex plugins from a live runtime without toggling them", async () => {
      mockState.codexResponseOverrides.set("plugin/list", () => ({
        marketplaces: [{
          name: "openai-bundled",
          plugins: [{
            id: "bundled.docs",
            name: "docs",
            enabled: true,
            installed: true,
            source: { type: "local" },
            installPolicy: "INSTALLED_BY_DEFAULT",
          }],
        }],
      }));
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });
      await service.sendMessage({
        sessionId: session.id,
        text: "Open Codex.",
      }, { awaitDispatch: true });
      await expect(service.listCodexPlugins({})).resolves.toEqual([
        expect.objectContaining({
          id: "bundled.docs",
          name: "docs",
          enabled: true,
          origin: "bundled",
        }),
      ]);
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "plugin/reconcile")).toBe(true);
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "plugin/list")).toBe(true);
    });

    it("lists Codex plugins from the requested lane when sessionId is omitted", async () => {
      mockState.codexResponseOverrides.set("plugin/list", () => ({
        marketplaces: [{
          name: "openai-bundled",
          plugins: [{
            id: "bundled.docs",
            name: "docs",
            enabled: true,
            installed: true,
            source: { type: "local" },
            installPolicy: "INSTALLED_BY_DEFAULT",
          }],
        }],
      }));
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });
      await service.sendMessage({
        sessionId: session.id,
        text: "Open Codex.",
      }, { awaitDispatch: true });
      await expect(service.listCodexPlugins({ laneId: "lane-missing" })).resolves.toEqual([]);
      await expect(service.listCodexPlugins({ laneId: "lane-1" })).resolves.toEqual([
        expect.objectContaining({ id: "bundled.docs", origin: "bundled" }),
      ]);
    });

    it("fails open on Codex plugin method-not-found and surfaces other plugin errors", async () => {
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });
      await service.sendMessage({
        sessionId: session.id,
        text: "Open Codex.",
      }, { awaitDispatch: true });

      mockState.codexResponseOverrides.set("plugin/list", {
        error: { code: -32601, message: "Method not found" },
      });
      await expect(service.listCodexPlugins({ sessionId: session.id })).resolves.toEqual([]);

      mockState.codexResponseOverrides.set("plugin/list", {
        error: { code: -32000, message: "auth failed" },
      });
      await expect(service.listCodexPlugins({ sessionId: session.id })).rejects.toThrow(/auth failed/);
    });

    it("clears Codex modelId when the runtime reports an unregistered thread model", async () => {
      mockState.codexResponseOverrides.set("thread/start", () => ({
        thread: { id: "thread-unknown-model", model: "gpt-unknown-preview" },
      }));
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
        modelId: "openai/gpt-5.4",
      });
      await service.sendMessage({
        sessionId: session.id,
        text: "Open Codex.",
      }, { awaitDispatch: true });
      const summary = await service.getSessionSummary(session.id);
      expect(summary?.model).toBe("gpt-unknown-preview");
      expect(summary?.modelId).toBeUndefined();
    });
  });
});
