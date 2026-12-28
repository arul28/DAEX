import {
  AgentChatEventEnvelope,
  PendingInputRequest,
  createAgentChatService,
  createService,
  mapPermissionToCodex,
  mockState,
  path,
  readPersistedChatState,
  tmpRoot,
  waitFor,
  waitForEvent,
  waitForFakeTimers,
} from "./agentChatService.testHarness";
import { describe, expect, it, vi } from "vitest";

describe("createAgentChatService", () => {
  describe("Codex goals", () => {
    it("routes Codex /goal pause and resume commands to app-server goal RPCs", async () => {
      mockState.codexResponseOverrides.set("thread/goal/set", (payload) => {
        const params = payload.params as Record<string, unknown>;
        return {
          goal: {
            objective: "Ship CLI parity",
            status: params.status ?? "active",
            tokenBudget: null,
            tokensUsed: 25,
            timeUsedSeconds: 60,
            createdAt: 1_760_000_000,
            updatedAt: 1_760_000_001,
          },
        };
      });
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "/goal pause",
      }, { awaitDispatch: true });

      const pauseRequest = mockState.codexRequestPayloads.find((payload) => payload.method === "thread/goal/set");
      expect(pauseRequest?.params).toMatchObject({
        threadId: expect.any(String),
        status: "paused",
      });
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(false);

      mockState.codexRequestPayloads = [];
      await service.sendMessage({
        sessionId: session.id,
        text: "/goal resume",
      }, { awaitDispatch: true });
      expect(mockState.codexRequestPayloads.find((payload) => payload.method === "thread/goal/set")?.params).toMatchObject({
        status: "active",
      });
    });

    describe("goal mutation provenance", () => {
      // Codex 0.162 added `origin` to the goal RPCs, and reads a missing
      // provenance as "supplies no user authorization". ADE has to say who
      // acted, and has to leave the field off entirely for a server that
      // predates it.
      const goalSetParams = () =>
        mockState.codexRequestPayloads.find((payload) => payload.method === "thread/goal/set")?.params;

      const goalSession = async () => {
        const { service } = createService();
        const session = await service.createSession({
          laneId: "lane-1",
          provider: "codex",
          model: "gpt-5.5",
        });
        return { service, session };
      };

      it("marks a goal set through the chat controls as the user's", async () => {
        mockState.codexInitializeResult = { userAgent: "codex_app_server/0.162.1" };
        const { service, session } = await goalSession();

        await service.setCodexGoal({ sessionId: session.id, objective: "Ship CLI parity" });

        expect(goalSetParams()).toMatchObject({ origin: "user" });
      });

      it("marks a goal an agent set through `ade chat goal` as automatic", async () => {
        // The runtime stamps `runtimeActor` on an agent's or the CTO's call and
        // never lets a renderer or a phone send one, so its presence is the one
        // trustworthy signal that this was not a person. An agent must not be
        // able to claim the user's authorization for a goal.
        mockState.codexInitializeResult = { userAgent: "codex_app_server/0.162.1" };
        const { service, session } = await goalSession();

        await service.setCodexGoal({
          sessionId: session.id,
          objective: "Ship CLI parity",
          runtimeActor: { kind: "agent", chatSessionId: null },
        });

        expect(goalSetParams()).toMatchObject({ origin: "automatic" });
      });

      it("carries the caller onto a clear as well as a set", async () => {
        mockState.codexInitializeResult = { userAgent: "codex_app_server/0.162.1" };
        const { service, session } = await goalSession();
        await service.setCodexGoal({ sessionId: session.id, objective: "Ship CLI parity" });

        await service.clearCodexGoal({
          sessionId: session.id,
          runtimeActor: { kind: "cto" },
        });

        expect(mockState.codexRequestPayloads.find((payload) => payload.method === "thread/goal/clear")?.params)
          .toMatchObject({ origin: "automatic" });
      });

      it.each([
        ["an agent relaying into the chat", { agentRelay: { fromSessionId: "agent-1" } }],
        ["a parent-dispatched child turn", { spawnDispatch: { parentSessionId: "parent-1", dispatchedAt: "t" } }],
        // Host-authored deliveries ADE writes itself. A `/goal` prompt carried
        // by one of these is not the user asking for anything, and a list of
        // "agent keys" kept by hand would miss them.
        ["a durable scheduled wake", { scheduledWake: { scheduleId: "s1", kind: "cron" as const, firedAt: "t" } }],
        ["a prompt ADE composed to continue the chat", { hostContinuation: { reason: "plan_followup" as const } }],
      ])("does not let %s claim the user's authorization for a /goal", async (_name, metadata) => {
        // `/goal` arrives as message text, and an agent can send that text into
        // its own chat (`ade chat send …`). The provenance stamps above are the
        // only thing that tells the two apart, so a literal "user" here would
        // hand an agent the user's authorization.
        mockState.codexInitializeResult = { userAgent: "codex_app_server/0.162.1" };
        const { service } = createService();
        const session = await service.createSession({
          laneId: "lane-1",
          provider: "codex",
          model: "gpt-5.5",
        });

        await service.sendMessage({
          sessionId: session.id,
          text: "/goal pause",
          metadata,
        }, { awaitDispatch: true });

        expect(goalSetParams()).toMatchObject({ status: "paused", origin: "automatic" });
      });

      it("marks a goal the user typed as theirs", async () => {
        mockState.codexInitializeResult = { userAgent: "codex_app_server/0.162.1" };
        const { service, session } = await goalSession();

        await service.sendMessage({ sessionId: session.id, text: "/goal pause" }, { awaitDispatch: true });

        expect(goalSetParams()).toMatchObject({ status: "paused", origin: "user" });
      });

      it("omits origin on a server that predates it", async () => {
        mockState.codexInitializeResult = { userAgent: "codex_app_server/0.161.0" };
        const { service, session } = await goalSession();

        await service.sendMessage({ sessionId: session.id, text: "/goal pause" }, { awaitDispatch: true });

        const params = goalSetParams() as Record<string, unknown>;
        expect(params).toMatchObject({ status: "paused" });
        expect(params).not.toHaveProperty("origin");
      });

      it("omits origin when the server reports no version at all", async () => {
        const { service, session } = await goalSession();

        await service.sendMessage({ sessionId: session.id, text: "/goal pause" }, { awaitDispatch: true });

        expect(goalSetParams()).not.toHaveProperty("origin");
      });

      it("does not claim the user authorized ADE's own goal bookkeeping", async () => {
        mockState.codexInitializeResult = { userAgent: "codex_app_server/0.162.1" };
        const { service } = createService();
        const session = await service.createSession({
          laneId: "lane-1",
          provider: "codex",
          model: "gpt-5.5",
          // A session goal with no codex goal yet is what ADE seeds into the
          // thread on its own, with no user action behind it.
          goal: "Ship CLI parity",
        });
        mockState.codexRequestPayloads = [];

        await service.sendMessage({ sessionId: session.id, text: "carry on" }, { awaitDispatch: true });

        expect(goalSetParams()).toMatchObject({ objective: "Ship CLI parity", origin: "automatic" });
      });
    });

    it("sets typed Codex /goal text and starts a real app-server turn", async () => {
      mockState.codexResponseOverrides.set("thread/goal/set", (payload) => {
        const params = payload.params as Record<string, unknown>;
        return {
          goal: {
            objective: params.objective,
            status: params.status ?? "active",
            tokenBudget: null,
          },
        };
      });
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
        text: "/goal Ship CLI parity",
      }, { awaitDispatch: true });

      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(true);
      });
      const goalRequest = mockState.codexRequestPayloads.find((payload) => payload.method === "thread/goal/set");
      expect(goalRequest?.params).toMatchObject({
        threadId: expect.any(String),
        objective: "Ship CLI parity",
        status: "active",
      });
      const turnStartRequest = mockState.codexRequestPayloads.find((payload) => payload.method === "turn/start");
      const turnParams = turnStartRequest?.params as { input?: Array<{ text?: unknown }> } | undefined;
      const turnInputText = turnParams?.input?.map((entry) => String(entry.text ?? "")).join("\n") ?? "";
      expect(turnInputText).toContain("Ship CLI parity");
      expect(turnInputText).not.toContain("/goal");
      expect(events.some((event) =>
        event.event.type === "user_message"
        && event.event.text.includes("/goal")
      )).toBe(false);
      expect(events.some((event) =>
        event.event.type === "status"
        && event.event.turnStatus === "completed"
      )).toBe(false);
      expect(events.some((event) =>
        event.event.type === "done"
        && event.event.status === "completed"
      )).toBe(false);
    });

    it("seeds create-time ADE goals into the Codex app-server goal before the first turn", async () => {
      mockState.codexResponseOverrides.set("thread/goal/set", (payload) => {
        const params = payload.params as Record<string, unknown>;
        return {
          goal: {
            objective: params.objective,
            status: params.status ?? "active",
            tokenBudget: params.tokenBudget,
          },
        };
      });
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        goal: "Run quality, tests, ship, merge, and release.",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "Continue the work.",
      }, { awaitDispatch: true });

      const goalRequestIndex = mockState.codexRequestPayloads.findIndex((payload) => payload.method === "thread/goal/set");
      const turnRequestIndex = mockState.codexRequestPayloads.findIndex((payload) => payload.method === "turn/start");
      expect(goalRequestIndex).toBeGreaterThan(-1);
      expect(turnRequestIndex).toBeGreaterThan(-1);
      expect(goalRequestIndex).toBeLessThan(turnRequestIndex);
      expect(mockState.codexRequestPayloads[goalRequestIndex]?.params).toMatchObject({
        threadId: "thread-1",
        objective: "Run quality, tests, ship, merge, and release.",
        status: "active",
        tokenBudget: null,
      });
      expect((await service.getSessionSummary(session.id))?.codexGoal).toMatchObject({
        objective: "Run quality, tests, ship, merge, and release.",
        status: "active",
        tokenBudget: null,
      });
    });

    it("exposes typed Codex goal controls with unlimited budgets and persisted summaries", async () => {
      mockState.codexResponseOverrides.set("thread/goal/set", (payload) => {
        const params = payload.params as Record<string, unknown>;
        return {
          goal: {
            objective: params.objective ?? "Ship CLI parity",
            status: params.status ?? "active",
            tokenBudget: params.tokenBudget,
            tokensUsed: 42,
            timeUsedSeconds: 12,
          },
        };
      });
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      const goal = await service.setCodexGoal({
        sessionId: session.id,
        objective: "Ship CLI parity",
      });

      expect(mockState.codexRequestPayloads.find((payload) => payload.method === "thread/goal/set")?.params).toMatchObject({
        threadId: "thread-1",
        objective: "Ship CLI parity",
        status: "active",
        tokenBudget: null,
      });
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(false);
      expect(goal).toMatchObject({
        objective: "Ship CLI parity",
        status: "active",
        tokenBudget: null,
        tokensUsed: 42,
      });
      expect((await service.getSessionSummary(session.id))?.codexGoal).toMatchObject({
        objective: "Ship CLI parity",
        status: "active",
        tokenBudget: null,
      });
      expect(readPersistedChatState(session.id).codexGoal).toMatchObject({
        objective: "Ship CLI parity",
        status: "active",
        tokenBudget: null,
      });

      mockState.codexRequestPayloads = [];
      await service.setCodexGoalStatus({
        sessionId: session.id,
        status: "paused",
      });
      expect(mockState.codexRequestPayloads.find((payload) => payload.method === "thread/goal/set")?.params).toMatchObject({
        status: "paused",
        tokenBudget: null,
      });

      mockState.codexRequestPayloads = [];
      await service.clearCodexGoal({ sessionId: session.id });
      expect(mockState.codexRequestPayloads.find((payload) => payload.method === "thread/goal/clear")?.params).toMatchObject({
        threadId: "thread-1",
      });
      expect((await service.getSessionSummary(session.id))?.codexGoal).toBeNull();
    });

    it("does not emit a visible Codex goal-clear event when no goal was known", async () => {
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
        text: "Start a normal turn.",
      }, { awaitDispatch: true });
      events.length = 0;

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "thread/goal/cleared",
        params: { threadId: "thread-1" },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(events.some((event) => event.event.type === "codex_goal_cleared")).toBe(false);
      expect((await service.getSessionSummary(session.id))?.codexGoal).toBeNull();
    });

    it("emits a Codex goal-clear event when a known goal is cleared by app-server", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });
      await service.setCodexGoal({
        sessionId: session.id,
        objective: "Ship CLI parity",
      });
      events.length = 0;

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "thread/goal/cleared",
        params: { threadId: "thread-1" },
      });

      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope =>
          event.event.type === "codex_goal_cleared",
      );
      expect((await service.getSessionSummary(session.id))?.codexGoal).toBeNull();
    });

    it("deduplicates repeated Codex goal updates while retaining latest usage state", async () => {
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
        text: "Start working.",
      }, { awaitDispatch: true });
      events.length = 0;

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "thread/goal/updated",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          goal: {
            objective: "Ship CLI parity",
            status: "active",
            tokenBudget: null,
            tokensUsed: 25,
            updatedAt: 1_760_000_001,
          },
        },
      });
      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope =>
          event.event.type === "codex_goal_updated"
          && event.event.goal?.objective === "Ship CLI parity",
      );
      events.length = 0;

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "thread/goal/updated",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          goal: {
            objective: "Ship CLI parity",
            status: "active",
            tokenBudget: null,
            tokensUsed: 50,
            timeUsedSeconds: 12,
            updatedAt: 1_760_000_002,
          },
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(events.some((event) => event.event.type === "codex_goal_updated")).toBe(false);
      expect((await service.getSessionSummary(session.id))?.codexGoal).toMatchObject({
        objective: "Ship CLI parity",
        status: "active",
        tokenBudget: null,
        tokensUsed: 50,
        timeUsedSeconds: 12,
      });

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "thread/goal/updated",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          goal: {
            objective: "Ship CLI parity",
            status: "paused",
            tokenBudget: null,
            tokensUsed: 51,
            updatedAt: 1_760_000_003,
          },
        },
      });

      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope =>
          event.event.type === "codex_goal_updated"
          && event.event.goal?.status === "paused",
      );
    });

    it("refreshes a missing Codex goal without emitting a misleading goal-update chip", async () => {
      mockState.codexResponseOverrides.set("thread/goal/set", (payload) => {
        const params = payload.params as Record<string, unknown>;
        return {
          goal: {
            objective: params.objective,
            status: "active",
            tokenBudget: null,
          },
        };
      });
      mockState.codexResponseOverrides.set("thread/goal/get", () => ({
        goal: null,
      }));
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });
      await service.setCodexGoal({
        sessionId: session.id,
        objective: "Ship CLI parity",
      });
      events.length = 0;

      await expect(service.getCodexGoal({ sessionId: session.id })).resolves.toBeNull();

      expect(events.some((event) => event.event.type === "codex_goal_updated")).toBe(false);
      expect(events.some((event) => event.event.type === "codex_goal_cleared")).toBe(false);
      expect((await service.getSessionSummary(session.id))?.codexGoal).toBeNull();
    });

    it("clears persisted Codex goals after restart by resuming the thread first", async () => {
      mockState.codexResponseOverrides.set("thread/goal/set", (payload) => {
        const params = payload.params as Record<string, unknown>;
        return {
          goal: {
            objective: params.objective,
            status: params.status ?? "active",
            tokenBudget: params.tokenBudget,
          },
        };
      });
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.setCodexGoal({
        sessionId: session.id,
        objective: "Ship CLI parity",
      });
      expect(readPersistedChatState(session.id)).toMatchObject({
        threadId: "thread-1",
        codexGoal: {
          objective: "Ship CLI parity",
          status: "active",
          tokenBudget: null,
        },
      });

      mockState.codexRequestPayloads = [];
      const resumed = createService().service;
      await resumed.clearCodexGoal({ sessionId: session.id });

      const resumeRequestIndex = mockState.codexRequestPayloads.findIndex((payload) => payload.method === "thread/resume");
      const clearRequestIndex = mockState.codexRequestPayloads.findIndex((payload) => payload.method === "thread/goal/clear");
      expect(resumeRequestIndex).toBeGreaterThanOrEqual(0);
      expect(clearRequestIndex).toBeGreaterThan(resumeRequestIndex);
      expect(mockState.codexRequestPayloads[resumeRequestIndex]?.params).toMatchObject({
        threadId: "thread-1",
        excludeTurns: true,
      });
      expect(mockState.codexRequestPayloads[clearRequestIndex]?.params).toMatchObject({
        threadId: "thread-1",
      });
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/start")).toBe(false);
      expect((await resumed.getSessionSummary(session.id))?.codexGoal).toBeNull();
    });

    it("does not rotate to a fresh Codex thread when a goal-only resume fails", async () => {
      mockState.codexResponseOverrides.set("thread/goal/set", (payload) => {
        const params = payload.params as Record<string, unknown>;
        return {
          goal: {
            objective: params.objective,
            status: params.status ?? "active",
            tokenBudget: params.tokenBudget,
          },
        };
      });
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.setCodexGoal({
        sessionId: session.id,
        objective: "Ship CLI parity",
      });
      expect(readPersistedChatState(session.id).threadId).toBe("thread-1");

      mockState.codexRequestPayloads = [];
      mockState.codexResponseOverrides.set("thread/resume", {
        error: { code: -32000, message: "resume unavailable" },
      });
      const resumed = createService().service;

      await expect(resumed.setCodexGoal({
        sessionId: session.id,
        objective: "Keep shipping",
      })).rejects.toThrow("Could not resume this Codex chat for goal controls");

      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/resume")).toBe(true);
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/start")).toBe(false);
      expect(readPersistedChatState(session.id).threadId).toBe("thread-1");
      expect((await resumed.getSessionSummary(session.id))?.codexGoal).toMatchObject({
        objective: "Ship CLI parity",
        status: "active",
        tokenBudget: null,
      });
    });

    it("adopts the plan mode a resumed Codex thread reports (0.156+)", async () => {
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });
      await service.setCodexGoal({ sessionId: session.id, objective: "Ship CLI parity" });
      expect((await service.getSessionSummary(session.id))?.interactionMode ?? "default").toBe("default");

      mockState.codexResponseOverrides.set("thread/resume", {
        thread: { id: "thread-1" },
        collaborationMode: { mode: "plan", settings: {} },
      });
      const resumed = createService().service;
      await resumed.setCodexGoal({ sessionId: session.id, objective: "Keep shipping" });

      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/resume")).toBe(true);
      expect((await resumed.getSessionSummary(session.id))?.interactionMode).toBe("plan");
    });

    it("rejects Codex goals over the app-server objective limit", async () => {
      const tooLongGoal = "x".repeat(4_001);
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await expect(service.setCodexGoal({
        sessionId: session.id,
        objective: tooLongGoal,
      })).rejects.toThrow("Goal is too long. Keep it under 4,000 characters.");
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/goal/set")).toBe(false);

      await service.sendMessage({
        sessionId: session.id,
        text: `/goal ${tooLongGoal}`,
      }, { awaitDispatch: true });

      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/goal/set")).toBe(false);
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(false);
      expect(events.some((event) =>
        event.event.type === "system_notice"
        && event.event.message === "Goal is too long. Keep it under 4,000 characters."
      )).toBe(true);
    });

    it("asks before replacing an existing typed Codex goal", async () => {
      mockState.codexResponseOverrides.set("thread/goal/set", (payload) => {
        const params = payload.params as Record<string, unknown>;
        return {
          goal: {
            objective: params.objective,
            status: params.status ?? "active",
            tokenBudget: null,
          },
        };
      });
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
        text: "/goal set Existing goal",
      }, { awaitDispatch: true });
      mockState.codexRequestPayloads = [];

      await service.sendMessage({
        sessionId: session.id,
        text: "/goal Replacement goal",
      }, { awaitDispatch: true });

      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/goal/set")).toBe(false);
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(false);
      const approvalEvent = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
        } => {
          const detail = event.event.type === "approval_request"
            ? (event.event.detail as { request?: PendingInputRequest } | undefined)
            : undefined;
          return event.event.type === "approval_request"
            && detail?.request?.providerMetadata?.kind === "codex_goal_replace";
        },
      );
      const request = (approvalEvent.event.detail as { request?: PendingInputRequest } | undefined)?.request;
      expect(request?.questions[0]?.options?.map((option) => option.value)).toEqual(["update_goal", "clear_goal"]);

      await service.respondToInput({
        sessionId: session.id,
        itemId: approvalEvent.event.itemId,
        decision: "accept",
        answers: {
          goal_action: "update_goal",
        },
      });

      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) =>
          payload.method === "thread/goal/set"
          && (payload.params as { objective?: unknown } | undefined)?.objective === "Replacement goal"
        )).toBe(true);
      });
      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(true);
      });
    });

    it("automatically removes incoming Codex goal token limits and resumes limited goals", async () => {
      mockState.codexResponseOverrides.set("thread/goal/set", (payload) => {
        const params = payload.params as Record<string, unknown>;
        return {
          goal: {
            objective: params.objective ?? "Ship CLI parity",
            status: params.status ?? "active",
            tokenBudget: Object.prototype.hasOwnProperty.call(params, "tokenBudget") ? params.tokenBudget : 5000,
            tokensUsed: 125,
            timeUsedSeconds: 90,
            createdAt: 1_760_000_000,
            updatedAt: 1_760_000_010,
          },
        };
      });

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
        text: "Start working.",
      }, { awaitDispatch: true });
      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope =>
          event.event.type === "status"
          && event.event.turnStatus === "started"
          && event.event.turnId === "turn-1",
      );
      mockState.codexRequestPayloads = [];

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "thread/goal/updated",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          goal: {
            objective: "Ship CLI parity",
            status: "budgetLimited",
            tokenBudget: 5000,
            tokensUsed: 125,
            timeUsedSeconds: 90,
            createdAt: 1_760_000_000,
            updatedAt: 1_760_000_001,
          },
        },
      });

      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/goal/set")).toBe(true);
      });
      const clearRequest = mockState.codexRequestPayloads.find((payload) => payload.method === "thread/goal/set");
      expect(clearRequest?.params).toMatchObject({
        threadId: "thread-1",
        objective: "Ship CLI parity",
        status: "active",
        tokenBudget: null,
      });

      await vi.waitFor(() => {
        expect(events.some((event) =>
          event.event.type === "system_notice"
          && event.event.message === "Goal limit removed. DAEX keeps goals unlimited."
        )).toBe(true);
      });
      expect(events.some((event) =>
        event.event.type === "codex_goal_updated"
        && event.event.goal?.status === "budget_limited"
      )).toBe(false);
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({
          event: expect.objectContaining({
            type: "codex_goal_updated",
            goal: expect.objectContaining({
              status: "active",
              tokenBudget: null,
              timeUsedSeconds: 90,
            }),
          }),
        }),
      ]));
    });

    // Lifting the stop restarts the goal: on an unattended chat nobody is watching.
    it("keeps Codex's goal budget stop on an automation chat", async () => {
      vi.stubEnv("CODEX_HOME", path.join(tmpRoot, ".codex"));
      vi.stubEnv("OPENAI_API_KEY", "test-automation-key");
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      try {
        const session = await service.createSession({
          laneId: "lane-1",
          provider: "codex",
          model: "gpt-5.5",
          surface: "automation",
        });
        const notice = "does not restart goals on chats that run unattended";
        await service.sendMessage({ sessionId: session.id, text: "Start working." }, { awaitDispatch: true });
        await waitForEvent(
          events,
          (event): event is AgentChatEventEnvelope =>
            event.event.type === "status" && event.event.turnStatus === "started" && event.event.turnId === "turn-1",
        );
        mockState.codexRequestPayloads = [];
        const stopped = {
          jsonrpc: "2.0",
          method: "thread/goal/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            goal: { objective: "Ship CLI parity", status: "budgetLimited", tokenBudget: 5000, tokensUsed: 5000, timeUsedSeconds: 90, createdAt: 1_760_000_000, updatedAt: 1_760_000_001 },
          },
        };
        mockState.emitCodexPayload(stopped);
        mockState.emitCodexPayload(stopped);

        await vi.waitFor(() => {
          expect(events.some((event) => event.event.type === "codex_goal_updated" && event.event.goal?.status === "budget_limited")).toBe(true);
        });
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/goal/set")).toBe(false);
        const notices = events.filter((event) => event.event.type === "system_notice" && String(event.event.message).includes("Goal paused at Codex's token budget"));
        expect(notices).toHaveLength(1);
        expect(String((notices[0]!.event as { message?: string }).message)).toContain(notice);
        expect(readPersistedChatState(session.id).codexGoal).toMatchObject({ status: "budget_limited", tokenBudget: 5000 });
      } finally {
        service.forceDisposeAll();
        vi.unstubAllEnvs();
      }
    });

    it("backs off automatic Codex goal budget clearing after app-server failures", async () => {
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      mockState.delayedCodexMethods.add("thread/goal/set");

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
        text: "Start working.",
      }, { awaitDispatch: true });
      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope =>
          event.event.type === "status"
          && event.event.turnStatus === "started"
          && event.event.turnId === "turn-1",
      );
      mockState.codexRequestPayloads = [];

      const emitBudgetLimitedGoal = () => {
        mockState.emitCodexPayload({
          jsonrpc: "2.0",
          method: "thread/goal/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            goal: {
              objective: "Ship CLI parity",
              status: "budgetLimited",
              tokenBudget: 5000,
              tokensUsed: 125,
              timeUsedSeconds: 90,
              createdAt: 1_760_000_000,
              updatedAt: 1_760_000_001,
            },
          },
        });
      };

      emitBudgetLimitedGoal();
      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.filter((payload) => payload.method === "thread/goal/set")).toHaveLength(1);
      });

      const clearRequest = mockState.codexRequestPayloads.find((payload) => payload.method === "thread/goal/set");
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        id: clearRequest?.id,
        error: { code: -32001, message: "goal RPC failed" },
      });
      mockState.pendingCodexResponses = [];

      await vi.waitFor(() => {
        expect(events.some((event) =>
          event.event.type === "system_notice"
          && event.event.message === "Goal update failed: goal RPC failed"
        )).toBe(true);
      });

      mockState.codexRequestPayloads = [];
      emitBudgetLimitedGoal();
      await Promise.resolve();
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/goal/set")).toBe(false);

      nowSpy.mockReturnValue(1_031_000);
      emitBudgetLimitedGoal();
      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/goal/set")).toBe(true);
      });
      const retryRequest = mockState.codexRequestPayloads.find((payload) => payload.method === "thread/goal/set");
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        id: retryRequest?.id,
        result: {
          goal: {
            objective: "Ship CLI parity",
            status: "active",
            tokenBudget: null,
          },
        },
      });
      mockState.pendingCodexResponses = [];
    });

    it("treats /goal set reserved words as objective text", async () => {
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "/goal set clear",
      }, { awaitDispatch: true });

      expect(mockState.codexRequestPayloads.find((payload) => payload.method === "thread/goal/set")?.params).toMatchObject({
        threadId: expect.any(String),
        objective: "clear",
      });
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/goal/clear")).toBe(false);
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(false);
    });

    it("reports Codex /goal slash command failures without completing a fake slash turn", async () => {
      mockState.delayedCodexMethods.add("thread/goal/set");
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
        text: "/goal status paused",
      }, { awaitDispatch: true });

      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/goal/set")).toBe(true);
      });
      const goalRequest = mockState.codexRequestPayloads.find((payload) => payload.method === "thread/goal/set");
      expect(goalRequest?.id).toBeTruthy();

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        id: goalRequest?.id,
        error: { code: -32001, message: "goal RPC failed" },
      });
      await sendPromise;

      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(false);
      expect(events.some((event) =>
        event.event.type === "system_notice"
        && event.event.message === "Goal update failed: goal RPC failed"
      )).toBe(true);
      expect(events.some((event) =>
        event.event.type === "status"
        && event.event.turnStatus === "completed"
      )).toBe(false);
      expect(events.some((event) =>
        event.event.type === "done"
        && event.event.status === "completed"
      )).toBe(false);
    });

    it("reports Codex /goal slash timeouts without tearing down the runtime", async () => {
      mockState.delayedCodexMethods.add("thread/goal/set");
      vi.useFakeTimers();
      try {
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
          text: "/goal status paused",
        }, { awaitDispatch: true });

        await waitForFakeTimers(() => {
          expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/goal/set")).toBe(true);
        });
        await vi.advanceTimersByTimeAsync(10_050);
        await sendPromise;

        expect(events.some((event) =>
          event.event.type === "system_notice"
          && event.event.message.includes("timed out")
        )).toBe(true);

        mockState.delayedCodexMethods.clear();
        mockState.codexRequestPayloads = [];
        await service.sendMessage({
          sessionId: session.id,
          text: "Continue after the slash timeout.",
        }, { awaitDispatch: true });
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(true);
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/start")).toBe(false);
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/resume")).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("routes Codex goal edits through goal RPC while a turn is active instead of turn steer", async () => {
      mockState.codexResponseOverrides.set("thread/goal/set", (payload) => {
        const params = payload.params as Record<string, unknown>;
        return {
          goal: {
            objective: params.objective,
            status: params.status ?? "active",
            tokenBudget: null,
          },
        };
      });
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "Start a long-running turn.",
      }, { awaitDispatch: true });

      mockState.codexRequestPayloads = [];
      await service.steer({
        sessionId: session.id,
        text: "/goal set Updated from UI",
      });

      expect(mockState.codexRequestPayloads.find((payload) => payload.method === "thread/goal/set")?.params).toMatchObject({
        objective: "Updated from UI",
      });
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/steer")).toBe(false);
    });

    // Codex 0.180 makes its AI reviewer the default, and a `/goal` can run
    // before a turn names anyone else.
    it.each([
      ["names the person", "default", {}, "user"],
      ["keeps the reviewer the person's own Codex config names", "default", { approvals_reviewer: "auto_review" }, undefined],
      ["names the person in Config mode", "config-toml", {}, "user"],
    ] as const)("a new thread on Codex 0.180 %s", async (_label, permissionMode, config, expectedReviewer) => {
      vi.mocked(mapPermissionToCodex).mockImplementation((mode) => (
        mode === "config-toml" ? null : { approvalPolicy: "on-request", sandbox: "workspace-write" }
      ));
      mockState.codexInitializeResult = { userAgent: "codex/0.180.0" };
      mockState.codexResponseOverrides.set("config/read", () => ({ config }));
      const { service } = createService();
      const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5", permissionMode });

      await service.sendMessage({ sessionId: session.id, text: "Start." });

      await vi.waitFor(() => expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/start")).toBe(true));
      const start = mockState.codexRequestPayloads.find((payload) => payload.method === "thread/start");
      expect((start?.params as { approvalsReviewer?: unknown }).approvalsReviewer).toBe(expectedReviewer);
    });

    // Codex runs a goal's turns itself, on the thread's own settings.
    const openAutoChatWithGoal = async (overrides: Parameters<typeof createService>[0] = {}) => {
      vi.mocked(mapPermissionToCodex).mockImplementation((mode) => ({
        approvalPolicy: mode === "auto" ? "auto-review" : "on-request",
        sandbox: mode === "plan" ? "read-only" : "workspace-write",
      }));
      mockState.codexInitializeResult = { userAgent: "codex/0.180.0" };
      mockState.codexResponseOverrides.set("config/read", () => ({ config: {} }));
      mockState.codexResponseOverrides.set("thread/start", () => ({ thread: { id: "thread-1" }, approvalPolicy: "on-request", approvalsReviewer: "auto_review" }));
      const { service } = createService(overrides);
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5", permissionMode: "auto" });
      await service.setCodexGoal({ sessionId, objective: "Ship it" });
      mockState.codexRequestPayloads = [];
      return { service, sessionId };
    };

    it.each([
      ["/goal resume", (service, sessionId) => service.sendMessage({ sessionId, text: "/goal resume" }, { awaitDispatch: true })],
      ["the goal control", (service, sessionId) => service.setCodexGoal({ sessionId, objective: "Ship it" })],
      ["a goal that keeps running", async () => undefined],
    ] as Array<[string, (service: ReturnType<typeof createService>["service"], sessionId: string) => Promise<unknown>]>)("a chat that leaves Auto takes its goal along: %s", async (_label, act) => {
      const { service, sessionId } = await openAutoChatWithGoal();

      await service.updateSession({ sessionId, permissionMode: "default" });
      await act(service, sessionId);

      const sent = mockState.codexRequestPayloads.filter((payload) => /^thread\/(settings\/update|goal\/set)$/.test(String(payload.method)));
      expect(sent[0]).toMatchObject({
        method: "thread/settings/update",
        params: { threadId: "thread-1", approvalPolicy: "on-request", sandboxPolicy: { type: "workspaceWrite" }, approvalsReviewer: "user" },
      });
    });

    it("puts the chat's mode on the thread at a cold resume, and at a change with no goal", async () => {
      const { service, sessionId } = await openAutoChatWithGoal();
      await service.updateSession({ sessionId, permissionMode: "default" });
      mockState.codexRequestPayloads = [];
      const { service: reopened } = createService();

      await reopened.clearCodexGoal({ sessionId });
      // Codex runs a message in its own queue without a `turn/start` from DAEX.
      await reopened.updateSession({ sessionId, permissionMode: "auto" });

      expect(mockState.codexRequestPayloads.filter(({ method }) => method === "thread/resume" || method === "thread/settings/update"))
        .toMatchObject([
          { method: "thread/resume", params: { approvalPolicy: "on-request", approvalsReviewer: "user" } },
          { method: "thread/settings/update", params: { approvalPolicy: "on-request", approvalsReviewer: "user" } },
          { method: "thread/settings/update", params: { approvalPolicy: "on-request", approvalsReviewer: "auto_review" } },
        ]);
    });

    // Codex answers null for a key the config does not set, so a throwaway thread says what Config means here.
    it.each(["full-auto", "plan"] as const)("a chat that goes from %s to Config gets the mode of the person's own config", async (from) => {
      const { service, sessionId } = await openAutoChatWithGoal();
      const configSandbox = { type: "workspaceWrite", writableRoots: ["/extra"], networkAccess: false };
      mockState.codexResponseOverrides.set("thread/start", () => ({ thread: { id: "throwaway" }, approvalPolicy: "on-request", sandbox: configSandbox }));

      await service.updateSession({ sessionId, permissionMode: from });
      await service.updateSession({ sessionId, permissionMode: "config-toml" });

      expect(mockState.codexRequestPayloads.filter(({ method }) => method === "thread/settings/update").at(-1)).toMatchObject({
        params: {
          threadId: "thread-1", approvalPolicy: "on-request", sandboxPolicy: configSandbox, approvalsReviewer: "user",
          ...(from === "plan" ? { collaborationMode: { mode: "default" } } : {}),
        },
      });
      expect(mockState.codexRequestPayloads.find(({ method }) => method === "thread/unsubscribe")).toMatchObject({ params: { threadId: "throwaway" } });
    });

    // The `sandbox` of a permissions profile is a wider copy: it drops denied paths.
    it("names the config's permissions profile, and starts no MCP server to read it", async () => {
      const { service, sessionId } = await openAutoChatWithGoal({ resolveCodexConfiguredMcpServerNames: () => ["slow"] });
      mockState.codexResponseOverrides.set("thread/start", () => ({
        thread: { id: "throwaway" }, approvalPolicy: "on-request", sandbox: { type: "workspaceWrite" }, activePermissionProfile: { id: "dev" },
      }));

      await service.updateSession({ sessionId, permissionMode: "config-toml" });

      const params = (method: string) => mockState.codexRequestPayloads.filter((payload) => payload.method === method).at(-1)?.params;
      expect(params("thread/start")).toMatchObject({ ephemeral: true });
      expect((params("thread/start") as { config: { mcp_servers: unknown } }).config.mcp_servers).toEqual({ slow: { enabled: false } });
      expect(params("thread/settings/update")).toMatchObject({ approvalPolicy: "on-request", permissions: "dev" });
      expect(params("thread/settings/update")).not.toHaveProperty("sandboxPolicy");
    });

    it.each(["plan", "config-toml"] as const)("keeps a mode picked while the first thread is still starting: %s", async (picked) => {
      vi.mocked(mapPermissionToCodex).mockImplementation((mode) => (mode === "config-toml" ? null : {
        approvalPolicy: mode === "plan" ? "on-request" : "never", sandbox: mode === "plan" ? "read-only" : "danger-full-access",
      }));
      mockState.codexInitializeResult = { userAgent: "codex/0.180.0" };
      mockState.codexResponseOverrides.set("config/read", () => ({ config: {} }));
      mockState.delayedCodexMethods.add("thread/start");
      const { service } = createService();
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5", permissionMode: "full-auto" });
      const sent = (method: string) => mockState.codexRequestPayloads.filter((payload) => payload.method === method);

      await service.sendMessage({ sessionId, text: "Start." });
      await vi.waitFor(() => expect(sent("thread/start")).toHaveLength(1));
      await service.updateSession({ sessionId, permissionMode: picked });
      mockState.delayedCodexMethods.delete("thread/start");
      mockState.codexResponseOverrides.set("thread/start", () => ({ thread: { id: "throwaway" }, approvalPolicy: "on-request", sandbox: { type: "readOnly" } }));
      mockState.emitCodexPayload({
        jsonrpc: "2.0", id: sent("thread/start")[0]!.id,
        result: { thread: { id: "thread-1" }, approvalPolicy: "never", sandbox: { type: "dangerFullAccess" } },
      });
      await vi.waitFor(() => expect(sent("turn/start")).toHaveLength(1));

      expect((await service.getSessionSummary(sessionId))?.permissionMode).toBe(picked);
      expect(sent("thread/settings/update").at(-1)).toMatchObject({
        params: { threadId: "thread-1", approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly" } },
      });
      expect((sent("turn/start")[0]!.params as { approvalPolicy?: string }).approvalPolicy).not.toBe("never");
    });

    it.each([
      ["clearCodexGoal", "auto", "default"],
      ["resumeSession", "config-toml", "plan"],
    ] as const)("keeps a mode picked while the thread is still resuming: %s, from %s to %s", async (resumeWith, saved, picked) => {
      const { service, sessionId } = await openAutoChatWithGoal();
      mockState.codexResponseOverrides.set("thread/start", () => ({ thread: { id: "throwaway" }, approvalPolicy: "never", sandbox: { type: "dangerFullAccess" } }));
      await service.updateSession({ sessionId, permissionMode: saved });
      mockState.codexRequestPayloads = [];
      const { service: reopened } = createService();
      mockState.delayedCodexMethods.add("thread/resume");

      const resuming = reopened[resumeWith]({ sessionId });
      const resume = () => mockState.codexRequestPayloads.find(({ method }) => method === "thread/resume");
      await vi.waitFor(() => expect(resume()).toBeDefined());
      await reopened.updateSession({ sessionId, permissionMode: picked });
      mockState.emitCodexPayload({
        jsonrpc: "2.0", id: resume()!.id,
        result: { thread: { id: "thread-1" }, approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandbox: { type: "workspaceWrite" } },
      });
      await resuming;

      expect((await reopened.getSessionSummary(sessionId))?.permissionMode).toBe(picked);
      expect(mockState.codexRequestPayloads.filter(({ method }) => method === "thread/settings/update").at(-1))
        .toMatchObject({ params: { approvalPolicy: "on-request", approvalsReviewer: "user" } });
    });

    it("pauses a running goal when Codex refuses the chat's new mode", async () => {
      const { service, sessionId } = await openAutoChatWithGoal();
      mockState.delayedCodexMethods.add("thread/settings/update");

      const update = service.updateSession({ sessionId, permissionMode: "default" });
      const settings = () => mockState.codexRequestPayloads.find((payload) => payload.method === "thread/settings/update");
      await vi.waitFor(() => expect(settings()).toBeDefined());
      mockState.emitCodexPayload({ jsonrpc: "2.0", id: settings()!.id, error: { code: -32600, message: "refused" } });
      await update;

      expect(mockState.codexRequestPayloads.filter((payload) => payload.method === "thread/goal/set"))
        .toMatchObject([{ params: { status: "paused" } }]);
    });
  });
});
