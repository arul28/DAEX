import {
  AgentChatEventEnvelope,
  claudeSdkCreateSessionCompat,
  createAgentChatService,
  createService,
  flushAllQueuedTranscriptWrites,
  fs,
  installRealTranscriptParser,
  mockState,
  path,
  readPersistedChatState,
  tmpRoot,
  waitForEvent,
  writePersistedChatState,
} from "./agentChatService.testHarness";
import { addBrainRunStopIntent } from "../runtime/brainUnplannedRestart";
import { describe, expect, it, test, vi } from "vitest";
import { answerProjectSecretRequestWithSaved, requestProjectSecretFromUser } from "../secrets/projectSecretRequest";
import { PROJECT_SECRET_VALUE_QUESTION_ID } from "../../../shared/projectSecretRequest";
import { connectSentry, wasReportedToSentry, type SentryApi } from "../../../shared/sentry/capture";
import { forwardLogToSentry } from "../../../shared/sentry/logBridge";
import {
  LIVE_QUESTION_DECLINED_MODEL_MESSAGE,
  QUESTION_DECLINED_MODEL_MESSAGE,
} from "../../../shared/pendingInputAnswers";

describe("createAgentChatService", () => {
  describe("pending input", () => {
    async function startOpenCode(plan = false) {
      const events: AgentChatEventEnvelope[] = [];
      const { service, logger } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await service.createSession({
        laneId: "lane-1", provider: "opencode", model: "", modelId: "opencode/openai/gpt-5.4",
        ...(plan ? { opencodePermissionMode: "plan" as const } : {}),
      });
      await service.sendMessage({ sessionId: session.id, text: "hello" }, { awaitDispatch: true });
      await vi.waitFor(() => expect(events.some((entry) => entry.event.type === "done")).toBe(true));
      const { client, publish } = mockState.openCodeServer!;
      const openCodeSessionId = (await client.session.create.mock.results[0]!.value).id as string;
      return { events, service, session, logger, client, publish, openCodeSessionId };
    }

    it("keeps rejected OpenCode answers retryable without copying private form details into warnings or breadcrumbs", async () => {
      const { events, service, session, logger, client, publish, openCodeSessionId } = await startOpenCode();
      const fields = [{
        key: "private-choice", type: "string", title: "private-title", required: true, custom: false,
        options: [{ label: "UI", value: "private-ui" }, { label: "API", value: "private-api" }],
      }];
      publish({ type: "form.created", data: { form: { id: "private-form", sessionID: openCodeSessionId, fields } } });
      const pending = () => service.listPendingInputs({ sessionId: session.id }).requests;
      await vi.waitFor(() => expect(pending()).toHaveLength(1));
      const card = pending()[0]!;
      const itemId = card.itemId ?? card.requestId;
      const reply = (answers?: Record<string, string>) => service.respondToInput({ sessionId: session.id, itemId, decision: "accept", answers });
      const logs = vi.fn();
      const crumbs = vi.fn();
      const captureException = vi.fn();
      const warnings = ["agent_chat.opencode_question_reply_failed", "agent_chat.pending_input_delivery_failed"];
      connectSentry({
        withScope: (run) => run({ setTag() {}, setExtras() {}, setFingerprint() {}, setLevel() {} }),
        captureException, addBreadcrumb: crumbs, logger: { warn: logs, error: vi.fn() },
      });
      logger.warn.mockImplementation((event, meta) => {
        if (warnings.includes(event)) forwardLogToSentry("warn", event, meta);
      });
      try {
        for (const [error, answers] of [
          [Object.assign(new Error("Missing required form field: private-choice"), { _tag: "FormInvalidAnswerError" }), { "private-choice": "private-api" }],
          [new Error("form expired private-provider private-ui"), { "private-choice": "private-ui" }],
        ] as const) {
          client.session.form.reply.mockRejectedValueOnce(error);
          const failure = await reply(answers).catch((caught) => caught);
          expect(failure).toEqual(new Error("OpenCode couldn’t accept this answer. Check your answers and try again."));
          expect(failure).not.toHaveProperty("adeExpected");
          expect(wasReportedToSentry(failure)).toBe(false);
          expect(client.session.form.reply).toHaveBeenLastCalledWith(expect.objectContaining({ answer: answers }));
          expect(pending().map((request) => request.itemId)).toEqual([itemId]);
          expect(events.filter((entry) => entry.event.type === "pending_input_resolved")).toEqual([]);
        }
        const delivery = [warnings[1], { source: "opencode", stage: "form", outcome: "retryable" }];
        const expected = [
          [warnings[0], { operation: "reply", reason: "missing_required", fieldKind: "visible", inputState: "submitted" }],
          delivery,
          [warnings[0], { operation: "reply", reason: "other" }],
          delivery,
        ];
        expect(logger.warn.mock.calls.filter(([event]) => warnings.includes(event))).toEqual(expected);
        expect(logs.mock.calls).toEqual(expected);
        expect(crumbs.mock.calls).toEqual(expected.map(([message, data]) => [{ category: "log", level: "warning", message, data }]));
        expect(captureException).not.toHaveBeenCalled();
      } finally {
        logger.warn.mockReset();
        connectSentry(null as unknown as SentryApi);
      }

      // OpenCode announces the reply before its own call returns: that event
      // must not cancel the card the reply is about to close as answered.
      client.session.form.reply.mockImplementationOnce(async () => {
        publish({ type: "form.replied", data: { id: "private-form", sessionID: openCodeSessionId } });
        return {};
      });
      await reply({ "private-choice": "private-api" });
      expect(client.session.form.reply).toHaveBeenCalledTimes(3);
      expect(client.session.form.reply).toHaveBeenLastCalledWith(expect.objectContaining({ formID: "private-form", answer: { "private-choice": "private-api" } }));
      expect(client.session.form.cancel).not.toHaveBeenCalled();
      expect(pending()).toEqual([]);
      expect(events.filter((entry) => entry.event.type === "pending_input_resolved").map((entry) => entry.event))
        .toEqual([expect.objectContaining({ itemId, resolution: "accepted" })]);
    });

    it("keeps an OpenCode approval open when OpenCode refuses the reply, and a second answer reaches it", async () => {
      const { events, service, session, client, publish, openCodeSessionId } = await startOpenCode();
      publish({
        type: "permission.asked",
        data: { id: "perm-1", sessionID: openCodeSessionId, action: "shell", resources: ["rm -rf build"], message: "Run rm -rf build" },
      });
      await vi.waitFor(() => {
        expect(service.listPendingInputs({ sessionId: session.id }).requests.map((request) => request.itemId)).toEqual(["perm-1"]);
      });

      client.permission.reply.mockRejectedValueOnce(new Error("socket hang up"));
      await expect(service.respondToInput({ sessionId: session.id, itemId: "perm-1", decision: "accept" }))
        .rejects.toThrow(/socket hang up/);
      expect(service.listPendingInputs({ sessionId: session.id }).requests.map((request) => request.itemId)).toEqual(["perm-1"]);
      expect(events.filter((entry) => entry.event.type === "pending_input_resolved")).toEqual([]);

      await service.respondToInput({ sessionId: session.id, itemId: "perm-1", decision: "accept" });
      expect(client.permission.reply).toHaveBeenCalledTimes(2);
      expect(client.permission.reply).toHaveBeenLastCalledWith(expect.objectContaining({ requestID: "perm-1", decision: "once" }));
      expect(service.listPendingInputs({ sessionId: session.id }).requests).toEqual([]);
      expect(events.filter((entry) => entry.event.type === "pending_input_resolved").map((entry) => entry.event))
        .toEqual([expect.objectContaining({ itemId: "perm-1", resolution: "accepted" })]);
    });

    it("respects OpenCode policy changes after a chat-wide grant and a mandatory read-only ask in Plan", async () => {
      const { service, session: { id: sessionId }, client, publish, openCodeSessionId: sessionID } = await startOpenCode(true);
      const ask = async (id: string, command: string, policy: { save?: string[]; metadata?: { required: boolean } }) => {
        publish({ type: "permission.asked", data: { id, sessionID, action: "shell", resources: [command], ...policy } });
        await vi.waitFor(() => {
          expect(service.listPendingInputs({ sessionId }).requests.map((request) => request.itemId)).toEqual([id]);
        });
      };
      await ask("saved", "npm run build", { save: ["npm run build"] });
      await service.respondToInput({ sessionId, itemId: "saved", decision: "accept_for_session" });
      await ask("no-save", "npm run build", {});
      await expect(service.respondToInput({ sessionId, itemId: "no-save", decision: "accept_for_session" })).rejects.toThrow();
      await service.respondToInput({ sessionId, itemId: "no-save", decision: "decline" });
      await ask("required", "git log", { metadata: { required: true } });
      await expect(service.respondToInput({
        sessionId, itemId: "required", decision: "accept", runtimeActor: { kind: "agent", chatSessionId: null },
      } as never)).rejects.toThrow();
      expect(client.permission.reply).toHaveBeenCalledTimes(2);
      expect(client.permission.reply).toHaveBeenLastCalledWith(expect.objectContaining({ requestID: "no-save", decision: "reject" }));
      await service.respondToInput({ sessionId, itemId: "required", decision: "accept" });
      expect(client.permission.reply).toHaveBeenLastCalledWith(expect.objectContaining({ requestID: "required", decision: "once" }));
    });

    // The answer Claude receives is what it acts on: picks verbatim, a typed
    // reply marked as the user talking back, and a decline as "stop and ask",
    // never as licence to pick for them.
    it.each([
      {
        name: "picks",
        response: { decision: "accept" as const, answers: { question_1: "Keep both, improve summary", question_2: "Yes, pin while active" } },
        typedQuestion: null,
      },
      {
        name: "a typed reply instead of a pick",
        response: { decision: "accept" as const, answers: { question_1: "eli5 please", question_2: "Yes, pin while active" } },
        typedQuestion: "What should we do about the two task list views?",
      },
      {
        name: "a decline",
        response: { decision: "decline" as const },
        typedQuestion: null,
      },
    ])("bridges Claude AskUserQuestion through ADE's question UI: $name", async ({ response, typedQuestion }) => {
      const events: AgentChatEventEnvelope[] = [];
      const setPermissionMode = vi.fn().mockResolvedValue(undefined);
      const send = vi.fn().mockResolvedValue(undefined);
      let streamCall = 0;
      let permissionResult: Record<string, unknown> | null = null;

      const askInput = {
        questions: [
          {
            question: "What should we do about the two task list views?",
            header: "Task views",
            options: [
              {
                label: "Remove the TurnSummaryCard tasks",
                description: "Keep only the inline task list.",
                preview: "<div><strong>Inline only</strong><p>Compact stream, no bottom summary card.</p></div>",
              },
              {
                label: "Keep both, improve summary",
                description: "Keep both task views, but make the summary less intrusive.",
                preview: "<div><strong>Hybrid</strong><p>Inline progress plus a compact summary card.</p></div>",
              },
            ],
            multiSelect: false,
          },
          {
            question: "Should the inline task list pin while tasks are active?",
            header: "Inline pinning",
            options: [
              { label: "Yes, pin while active" },
              { label: "No, let it scroll" },
            ],
            multiSelect: false,
          },
        ],
      };

      const stream = vi.fn(() => (async function* () {
        streamCall += 1;
        if (streamCall === 1) {
          yield {
            type: "system",
            subtype: "init",
            session_id: "sdk-session-ask-user",
            slash_commands: [],
          };
          return;
        }

        const sessionOpts = vi.mocked(claudeSdkCreateSessionCompat).mock.calls.at(-1)?.[0] as any;
        permissionResult = await sessionOpts.canUseTool("AskUserQuestion", askInput, {
          signal: new AbortController().signal,
          toolUseID: "tool-ask-user-1",
        });

        yield {
          type: "assistant",
          message: {
            content: [{ type: "text", text: "Thanks, I can continue now." }],
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        };
        yield {
          type: "result",
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      })());

      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
        send,
        stream,
        close: vi.fn(),
        sessionId: "sdk-session-ask-user",
        setPermissionMode,
      } as any);

      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });

      const session = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "claude-sonnet-5",
        modelId: "anthropic/claude-sonnet-5",
        permissionMode: "plan",
      });

      const sendPromise = service.sendMessage({
        sessionId: session.id,
        text: "Figure out the task list UX and ask any clarifying questions you need.",
      });

      const approvalEvent = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
        } =>
          event.event.type === "approval_request"
          && typeof (event.event.detail as { request?: { providerMetadata?: { tool?: string } } } | undefined)?.request?.providerMetadata?.tool === "string"
          && ((event.event.detail as { request?: { providerMetadata?: { tool?: string } } }).request?.providerMetadata?.tool === "AskUserQuestion"),
      );

      const request = (approvalEvent.event.detail as {
        request: {
          kind: string;
          questions: Array<{
            id: string;
            question: string;
            options?: Array<{ preview?: string; previewFormat?: string }>;
          }>;
        };
      }).request;
      expect(request.kind).toBe("structured_question");
      expect(request.questions.map((question) => question.question)).toEqual([
        "What should we do about the two task list views?",
        "Should the inline task list pin while tasks are active?",
      ]);
      expect(request.questions[0]?.options?.[0]).toMatchObject({
        preview: "<div><strong>Inline only</strong><p>Compact stream, no bottom summary card.</p></div>",
        previewFormat: "html",
      });

      await service.respondToInput({
        sessionId: session.id,
        itemId: approvalEvent.event.itemId,
        ...response,
      });

      await sendPromise;
      // The answer reaches canUseTool through the shared card path a few
      // microtasks after the send settles.
      await vi.waitFor(() => expect(permissionResult).not.toBeNull());

      if (response.decision === "decline") {
        expect(permissionResult).toEqual({ behavior: "deny", message: QUESTION_DECLINED_MODEL_MESSAGE });
      } else {
        const sent = (permissionResult as unknown as { behavior: string; updatedInput: { answers: Record<string, string> } });
        expect(sent.behavior).toBe("allow");
        expect(sent.updatedInput.answers["Should the inline task list pin while tasks are active?"]).toBe("Yes, pin while active");
        const first = sent.updatedInput.answers["What should we do about the two task list views?"];
        if (typedQuestion) {
          expect(first).toContain("eli5 please");
          expect(first).not.toBe("eli5 please");
        } else {
          expect(first).toBe("Keep both, improve summary");
        }
      }
      // What the model is told never becomes the user's recorded answer.
      const resolved = events.find((event) => event.event.type === "pending_input_resolved");
      expect(resolved, "pending_input_resolved emitted").toBeTruthy();
      const recordedAnswers = (resolved?.event as { answers?: Record<string, string | string[]> }).answers ?? {};
      const userSent = new Set<string>("answers" in response && response.answers ? Object.values(response.answers) : []);
      expect(Object.values(recordedAnswers).flat().every((value) => userSent.has(value))).toBe(true);
      expect(JSON.stringify(resolved?.event)).not.toContain(QUESTION_DECLINED_MODEL_MESSAGE);
    });

    it("keeps standalone ask_user declines explicit without emitting a fake cleanup tool_result", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });

      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });

      const requestPromise = service.requestChatInput({
        chatSessionId: session.id,
        title: "Planning question",
        body: "Which part of the planning UI should we test first?",
        questions: [{
          id: "answer",
          header: "Question 1",
          question: "Which part of the planning UI should we test first?",
          options: [
            { label: "Question flow", value: "question_flow" },
            { label: "Plan updates", value: "plan_updates" },
          ],
          allowsFreeform: true,
        }],
      });

      const approvalEvent = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
        } => {
          const detail = event.event.type === "approval_request"
            ? (event.event.detail as { request?: { title?: string } } | undefined)
            : undefined;
          return event.event.type === "approval_request" && detail?.request?.title === "Planning question";
        },
      );

      await service.respondToInput({
        sessionId: session.id,
        itemId: approvalEvent.event.itemId,
        decision: "decline",
      });

      const result = await requestPromise;
      expect(result.decision).toBe("decline");
      expect(events.filter((event) => event.event.type === "tool_result")).toHaveLength(0);
    });

    it("saves a requested project secret before the card closes, keeps it open when the save fails, and never records the value", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      const stored = new Map<string, string>();
      let failNextSave = true;
      const projectSecrets = {
        listFresh: async () => ({ secrets: [...stored.keys()].map((name) => ({ name })) }) as never,
        set: async ({ name, value }: { name: string; value: string }) => {
          if (failNextSave) {
            failNextSave = false;
            throw new Error("the secrets store is locked");
          }
          stored.set(name, value);
          return { name } as never;
        },
      };

      const resultPromise = requestProjectSecretFromUser(
        { requestChatInput: service.requestChatInput, projectSecrets },
        { chatSessionId: session.id, name: "STRIPE_KEY", reason: "Verifies Stripe deliveries" },
      );
      const card = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
        } => event.event.type === "approval_request",
      );
      const answer = {
        sessionId: session.id,
        itemId: card.event.itemId,
        decision: "accept" as const,
        answers: { [PROJECT_SECRET_VALUE_QUESTION_ID]: ["  whsec_kept_exactly  "] },
      };

      // The first save fails: the answer is refused and the card stays open.
      await expect(service.respondToInput(answer)).rejects.toThrow(/could not save STRIPE_KEY/);
      expect(stored.has("STRIPE_KEY")).toBe(false);
      expect(events.some((event) => event.event.type === "pending_input_resolved")).toBe(false);

      // Answering again saves the value untrimmed and resolves the request.
      await service.respondToInput(answer);
      await expect(resultPromise).resolves.toEqual({ name: "STRIPE_KEY", saved: true, replaced: false });
      expect(stored.get("STRIPE_KEY")).toBe("  whsec_kept_exactly  ");
      expect(JSON.stringify(events)).not.toContain("whsec_kept_exactly");
    });

    it.each(["chat", "terminal CLI"] as const)("answers the secret card in a %s with a saved secret through the card's own save, keeping a this-computer-only secret on this computer", async (kind) => {
      const { service, sessionService } = createService();
      Object.assign(sessionService, { requestAttention: vi.fn(), clearAttentionRequest: vi.fn() });
      const sessionId = kind === "chat"
        ? (await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" })).id
        : "cli-saved-pick";
      if (kind === "terminal CLI") sessionService.create({ sessionId, laneId: "lane-1", ptyId: "pty-cli", toolType: "claude" });
      const saves: Array<{ name: string; value: string; storage?: string }> = [];
      const projectSecrets = {
        listFresh: async () => ({ secrets: [] }) as never,
        set: async (args: { name: string; value: string; storage?: string }) => {
          saves.push(args);
          return { name: args.name } as never;
        },
      };
      // The chat's computer's vault: one secret kept on this computer only, and a website login.
      const vault = { dev_local: "sk_local_only", login_1: "website-password" };
      const summary = (id: string, kind: "secret" | "login", deviceOnly: boolean) => ({
        id, kind, title: id, sites: [], username: null, hasPassword: kind === "login", hasTotp: false, projectScope: null, deviceOnly, updatedAt: "",
      });
      const passwords = {
        listSummaries: async () => [summary("dev_local", "secret", true), summary("login_1", "login", false)],
        revealValue: async ({ itemId }: { itemId: string }) => vault[itemId as keyof typeof vault] ?? null,
        recordUse: vi.fn(async () => undefined),
      };
      const pickDeps = {
        listPendingInputs: service.listPendingInputs,
        respondToDaexCard: service.respondToDaexCard,
        passwords,
        logger: { warn: vi.fn() },
      };
      const outcome = requestProjectSecretFromUser(
        { requestChatInput: service.requestChatInput, projectSecrets },
        { chatSessionId: sessionId, name: "STRIPE_KEY", reason: "Verifies Stripe deliveries" },
      );
      await vi.waitFor(() => expect(service.listPendingInputs({ sessionId }).requests).toHaveLength(1));
      const card = service.listPendingInputs({ sessionId }).requests[0]!;
      const pick = (savedItemId: string) => answerProjectSecretRequestWithSaved(pickDeps, { sessionId, itemId: card.itemId ?? card.requestId, savedItemId });

      // A website password never becomes a project secret the agent can use.
      await expect(pick("login_1")).rejects.toThrow(/isn't in Passwords & Secrets/);
      expect(service.listPendingInputs({ sessionId }).requests).toHaveLength(1);

      await expect(pick("dev_local")).resolves.toEqual({ name: "STRIPE_KEY" });
      await expect(outcome).resolves.toEqual({ name: "STRIPE_KEY", saved: true, replaced: false });
      expect(saves).toEqual([{ name: "STRIPE_KEY", value: "sk_local_only", storage: "device" }]);
      expect(service.listPendingInputs({ sessionId }).requests).toHaveLength(0);

      // The card is gone: a late pick is refused, never sent on as some other answer.
      await expect(pick("dev_local")).rejects.toThrow(/already answered or closed/);
      await expect(service.respondToDaexCard({ sessionId, itemId: card.itemId ?? card.requestId, decision: "accept", answers: {} }))
        .rejects.toThrow(/already answered or closed/);
      expect(saves).toHaveLength(1);
    });

    it.each(["chat", "terminal CLI"] as const)("closes a card only the person can answer when the %s is archived, so the agent stops waiting", async (kind) => {
      const { service, sessionService } = createService();
      // A terminal CLI's card marks the row for attention in the sessions table.
      Object.assign(sessionService, { requestAttention: vi.fn(), clearAttentionRequest: vi.fn() });
      const sessionId = kind === "chat"
        ? (await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" })).id
        : "cli-archived";
      if (kind === "terminal CLI") sessionService.create({ sessionId, laneId: "lane-1", ptyId: "pty-cli", toolType: "claude" });
      const saved: string[] = [];
      const projectSecrets = {
        listFresh: async () => ({ secrets: [] }) as never,
        set: async ({ name }: { name: string }) => {
          saved.push(name);
          return { name } as never;
        },
      };
      const outcome = requestProjectSecretFromUser(
        { requestChatInput: service.requestChatInput, projectSecrets },
        { chatSessionId: sessionId, name: "STRIPE_KEY", reason: "Verifies Stripe deliveries" },
      );
      await vi.waitFor(() => expect(service.listPendingInputs({ sessionId }).requests).toHaveLength(1));

      await service.archiveSession({ sessionId });

      await expect(outcome).resolves.toMatchObject({ saved: false, declined: true });
      expect(saved).toEqual([]);
      expect(service.listPendingInputs({ sessionId }).requests).toHaveLength(0);
    });

    it("keeps a tracked CLI's consent card for the person: the user-only rule covers CLI cards", async () => {
      const { service, sessionService } = createService();
      // A Claude Code CLI running in a terminal asks for a secret from its shell.
      sessionService.create({ sessionId: "cli-asking", laneId: "lane-1", ptyId: "pty-cli", toolType: "claude" });
      const projectSecrets = { listFresh: async () => ({ secrets: [] }) as never, set: async () => ({ name: "STRIPE_KEY" }) as never };
      void requestProjectSecretFromUser(
        { requestChatInput: service.requestChatInput, projectSecrets },
        { chatSessionId: "cli-asking", name: "STRIPE_KEY", reason: "Verifies Stripe deliveries" },
      ).catch(() => undefined);
      await vi.waitFor(() => expect(service.listPendingInputs({ sessionId: "cli-asking" }).requests).toHaveLength(1));
      const card = service.listPendingInputs({ sessionId: "cli-asking" }).requests[0]!;

      // The RPC server refuses an agent's answer when this says true.
      expect(service.isUserOnlyPendingInput({ sessionId: "cli-asking", itemId: card.itemId ?? card.requestId })).toBe(true);
      expect(service.isUserOnlyPendingInput({ sessionId: "cli-asking", itemId: "not-a-card" })).toBe(false);
    });

    it("replaces blank question text with the body rather than publishing an empty prompt", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });

      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });

      // OpenCode and Droid hand over an EMPTY question rather than omitting it,
      // which every caller's `??` fallback misses — and `questions` outranks
      // `body` here, so the card rendered with no prompt on it and a blank
      // description underneath.
      const requestPromise = service.requestChatInput({
        chatSessionId: session.id,
        title: "Blank question",
        body: "Which database should the worker read from?",
        questions: [{
          id: "answer",
          header: "Question 1",
          question: "   ",
          allowsFreeform: true,
        }],
      });

      const approvalEvent = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
        } => {
          const detail = event.event.type === "approval_request"
            ? (event.event.detail as { request?: { title?: string } } | undefined)
            : undefined;
          return event.event.type === "approval_request" && detail?.request?.title === "Blank question";
        },
      );

      const request = (approvalEvent.event.detail as {
        request: { description?: string; questions: Array<{ question: string }> };
      }).request;
      expect(request.questions[0]?.question).toBe("Which database should the worker read from?");
      expect(request.description).toBe("Which database should the worker read from?");

      await service.respondToInput({
        sessionId: session.id,
        itemId: approvalEvent.event.itemId,
        decision: "decline",
      });
      await requestPromise;
    });

    it("persists awaitingInput while chat input is pending and clears it after resolution", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });

      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });

      const requestPromise = service.requestChatInput({
        chatSessionId: session.id,
        title: "Pending question",
        body: "Which path should we take?",
        questions: [{
          id: "__proto__",
          header: "Question 1",
          question: "Which path should we take?",
          allowsFreeform: true,
        }],
      });

      const approvalEvent = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
        } => {
          const detail = event.event.type === "approval_request"
            ? (event.event.detail as { request?: { title?: string } } | undefined)
            : undefined;
          return event.event.type === "approval_request" && detail?.request?.title === "Pending question";
        },
      );

      expect(readPersistedChatState(session.id).awaitingInput).toBe(true);
      await expect(service.getSessionSummary(session.id)).resolves.toMatchObject({
        awaitingInput: true,
        pendingInputItemId: approvalEvent.event.itemId,
      });

      await service.respondToInput({
        sessionId: session.id,
        itemId: approvalEvent.event.itemId,
        decision: "accept",
        responseText: "Take the safe path.",
      });

      const result = await requestPromise;
      expect(result).toMatchObject({
        decision: "accept",
        responseText: "Take the safe path.",
      });
      expect(Object.prototype.hasOwnProperty.call(result.answers, "__proto__")).toBe(true);
      expect(result.answers.__proto__).toEqual(["Take the safe path."]);
      const resolutionEvent = events.find((event) =>
        event.sessionId === session.id
        && event.event.type === "pending_input_resolved"
        && event.event.itemId === approvalEvent.event.itemId,
      );
      expect(resolutionEvent?.event).toMatchObject({
        type: "pending_input_resolved",
        itemId: approvalEvent.event.itemId,
        resolution: "accepted",
      });
      const recorded = resolutionEvent?.event.type === "pending_input_resolved"
        ? resolutionEvent.event.answers
        : undefined;
      expect(Object.prototype.hasOwnProperty.call(recorded, "__proto__")).toBe(true);
      expect(recorded?.__proto__).toBe("Take the safe path.");
      expect(readPersistedChatState(session.id).awaitingInput).toBeUndefined();
    });

    it.each([
      ["claude", "sonnet", undefined],
      ["codex", "gpt-5.4", undefined],
      ["opencode", "", "opencode/anthropic/claude-sonnet-5"],
      ["cursor", "composer-2", "cursor/composer-2"],
      ["droid", "claude-opus-4-6", "droid/claude-opus-4-6"],
    ] as const)(
      "clears pending input and persisted awaitingInput when a %s session is settled",
      async (provider, model, modelId) => {
        const events: AgentChatEventEnvelope[] = [];
        const { service } = createService({
          onEvent: (event: AgentChatEventEnvelope) => events.push(event),
        });
        const session = await service.createSession({
          laneId: "lane-1",
          provider,
          model,
          ...(modelId ? { modelId } : {}),
        });
        const requestPromise = service.requestChatInput({
          chatSessionId: session.id,
          title: "Pending settlement question",
          body: "Should this session remain open?",
          questions: [{
            id: "answer",
            header: "Question",
            question: "Should this session remain open?",
            allowsFreeform: true,
          }],
        });
        const approvalEvent = await waitForEvent(
          events,
          (event): event is AgentChatEventEnvelope & {
            event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
          } =>
            event.event.type === "approval_request"
            && ((event.event.detail as { request?: { title?: string } } | undefined)?.request?.title === "Pending settlement question"),
        );

        expect(readPersistedChatState(session.id).awaitingInput).toBe(true);
        await service.dismissPendingInputForSettlement({ sessionId: session.id });

        await expect(requestPromise).resolves.toMatchObject({ decision: "cancel" });
        expect(readPersistedChatState(session.id).awaitingInput).toBeUndefined();
        await expect(service.getSessionSummary(session.id)).resolves.not.toMatchObject({
          awaitingInput: true,
          pendingInputItemId: approvalEvent.event.itemId,
        });
      },
    );

    it.each([
      ["claude", "sonnet", undefined],
      ["codex", "gpt-5.4", undefined],
      ["opencode", "", "opencode/anthropic/claude-sonnet-5"],
      ["cursor", "composer-2", "cursor/composer-2"],
      ["droid", "claude-opus-4-6", "droid/claude-opus-4-6"],
    ] as const)(
      "clears a restored stale awaitingInput marker for %s without a live provider waiter",
      async (provider, model, modelId) => {
        const { service } = createService();
        const session = await service.createSession({
          laneId: "lane-1",
          provider,
          model,
          ...(modelId ? { modelId } : {}),
        });
        writePersistedChatState(session.id, {
          ...readPersistedChatState(session.id),
          awaitingInput: true,
        });

        await service.dismissPendingInputForSettlement({ sessionId: session.id });

        expect(readPersistedChatState(session.id).awaitingInput).toBeUndefined();
        await expect(service.getSessionSummary(session.id)).resolves.not.toMatchObject({
          awaitingInput: true,
        });
      },
    );

    // The card outlives the process, its waiter does not: a DAEX Cloud computer
    // sleeps while an approval waits, and a brain can crash on any computer.
    // To the person nothing stopped: the card keeps their choice, the agent
    // hears it in a message no client draws (`pendingInputAnswer`), and no
    // restart notice or "Interrupted" turn shows.
    it.each([
      { decision: "accept" as const, resolution: "accepted" },
      { decision: "decline" as const, resolution: "declined" },
    ])("continues a chat whose card a restart cut off, once, on $decision", async ({ decision, resolution }) => {
      const events: AgentChatEventEnvelope[] = [];
      const first = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      await first.service.sendMessage({ sessionId: session.id, text: "Run the checks." }, { awaitDispatch: true });
      await waitForEvent(events, (event): event is AgentChatEventEnvelope =>
        event.event.type === "status" && event.event.turnStatus === "started" && event.event.turnId === "turn-1");
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        id: "cut-off-approval",
        method: "item/commandExecution/requestApproval",
        params: { itemId: "cut-off-approval", turnId: "turn-1", command: "npm test" },
      });
      await waitForEvent(events, (event): event is AgentChatEventEnvelope => event.event.type === "approval_request");
      await flushAllQueuedTranscriptWrites();
      installRealTranscriptParser();

      // A second service over the same files, with no clean shutdown of the
      // first: the restart's rescan closed the dead owner's row.
      first.sessionService.end({ sessionId: session.id, status: "detached" });
      const after: AgentChatEventEnvelope[] = [];
      const restarted = createService({
        laneService: first.laneService,
        sessionService: first.sessionService,
        onEvent: (event: AgentChatEventEnvelope) => after.push(event),
      }).service;
      const sent = () => after.filter((event) => event.event.type === "user_message");
      const answer = () => restarted.respondToInput({ sessionId: session.id, itemId: "cut-off-approval", decision });
      await answer();
      expect(sent()).toHaveLength(1);
      expect(sent()[0]?.event).toMatchObject({ metadata: { pendingInputAnswer: { itemId: "cut-off-approval" } } });
      expect(after).toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: "pending_input_resolved", itemId: "cut-off-approval", resolution }) }));
      expect(after.filter((event) => event.event.type === "system_notice")).toEqual([]);
      expect(after).toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: "done", turnId: "turn-1", status: "completed", waitedOnPerson: true }) }));
      await answer();
      expect(sent()).toHaveLength(1);
      restarted.forceDisposeAll();
      first.service.forceDisposeAll();
    });

    it("sends a question's answer after a restart as a hidden message, with no notice", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const first = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      await first.service.sendMessage({ sessionId: session.id, text: "Find the missing usage row." }, { awaitDispatch: true });
      await waitForEvent(events, (event): event is AgentChatEventEnvelope => event.event.type === "status" && event.event.turnStatus === "started" && event.event.turnId === "turn-1");
      void first.service.requestChatInput({
        chatSessionId: session.id, title: "Sign-in", body: "How did you sign in?",
        questions: [{ id: "how", header: "Sign-in", question: "How did you sign in?", allowsFreeform: true }],
      }).catch(() => {});
      const card = await waitForEvent(events, (event): event is AgentChatEventEnvelope & { event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }> } => event.event.type === "approval_request");
      await flushAllQueuedTranscriptWrites();
      installRealTranscriptParser();

      first.sessionService.end({ sessionId: session.id, status: "detached" });
      const between = createService({ laneService: first.laneService, sessionService: first.sessionService }).service;
      await between.getChatTranscript({ sessionId: session.id });
      await expect(between.getSessionSummary(session.id)).resolves.toMatchObject({ awaitingInput: true });
      first.sessionService.end({ sessionId: session.id, status: "detached" });
      const after: AgentChatEventEnvelope[] = [];
      const restarted = createService({ laneService: first.laneService, sessionService: first.sessionService, onEvent: (event: AgentChatEventEnvelope) => after.push(event) }).service;
      await restarted.getChatTranscript({ sessionId: session.id });
      await expect(restarted.getSessionSummary(session.id)).resolves.toMatchObject({ awaitingInput: true });
      expect(readPersistedChatState(session.id).awaitingInput).toBe(true);
      await restarted.respondToInput({ sessionId: session.id, itemId: card.event.itemId, decision: "accept", answers: { how: "Inside DAEX" } });
      const sent = after.filter((event) => event.event.type === "user_message");
      expect(sent).toHaveLength(1);
      expect(sent[0]?.event).toMatchObject({ text: expect.stringContaining("Inside DAEX"), metadata: { pendingInputAnswer: { itemId: card.event.itemId } } });
      expect(after).toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: "pending_input_resolved", itemId: card.event.itemId, resolution: "accepted" }) }));
      expect(after.filter((event) => event.event.type === "system_notice")).toEqual([]);
      await expect(restarted.getSessionSummary(session.id)).resolves.not.toMatchObject({ awaitingInput: true });
      restarted.forceDisposeAll();
      between.forceDisposeAll();
      first.service.forceDisposeAll();
    });

    it("keeps a device card over a restart, takes one answer to it, and reads only the person's own messages", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const host = () => ({ pickFor: () => null, rootOf: (id: string) => id, onPersonMessage: vi.fn(), answerAfterRestart: vi.fn(async () => {}), panel: vi.fn(), set: vi.fn(), getDeviceDefaults: vi.fn(), setDeviceDefault: vi.fn(), askNow: vi.fn(), personChose: vi.fn(), refuseAgainstPick: vi.fn(async () => {}) });
      const first = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      void first.service.requestChatInput({
        chatSessionId: session.id, title: "Where should iPhone work run?", body: "Where should iPhone work run?", blocking: false,
        providerMetadata: { applePlanChoice: { v: 1, planId: "where:1", intent: "preview", question: "Where should iPhone work run?", options: [{ id: "machine:57d1000000000000", label: "Mac Studio", costKind: "free" }], where: { kind: "ios", scopes: ["chat"], defaultScope: "chat" } } },
        questions: [{ id: "apple_plan_option", header: "Where", question: "Where should iPhone work run?", options: [{ label: "Mac Studio", value: "machine:57d1000000000000" }] }],
      }).catch(() => {});
      const card = await waitForEvent(events, (event): event is AgentChatEventEnvelope & { event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }> } => event.event.type === "approval_request");
      await flushAllQueuedTranscriptWrites();
      installRealTranscriptParser();

      first.sessionService.end({ sessionId: session.id, status: "detached" });
      const restarted = createService({ laneService: first.laneService, sessionService: first.sessionService }).service;
      const picks = host();
      restarted.setDevicePickHost(picks);
      await expect(restarted.getSessionSummary(session.id)).resolves.toMatchObject({ awaitingInput: true });
      expect(restarted.openDeviceCards(session.id).map((request) => request.itemId)).toEqual([card.event.itemId]);
      expect(restarted.listPendingInputs({ sessionId: session.id }).requests.map((request) => request.itemId)).toEqual([card.event.itemId]);

      await restarted.sendMessage({ sessionId: session.id, text: "use the mac studio" }, { awaitDispatch: true, author: { kind: "guest", userId: "u2", name: "Guest" } });
      await Promise.resolve();
      expect(picks.onPersonMessage).not.toHaveBeenCalled();

      const answer = { sessionId: session.id, itemId: card.event.itemId };
      expect(restarted.isUserOnlyPendingInput({ sessionId: session.id, itemId: card.event.itemId })).toBe(true);
      await expect(restarted.approveToolUseAsAgent({ ...answer, decision: "accept" })).rejects.toThrow(/only the user/i);
      await expect(restarted.approveToolUse({ ...answer, decision: "accept" })).rejects.toThrow(/only the user/i);
      expect(restarted.openDeviceCards(session.id)).toHaveLength(1);
      await restarted.respondToDaexCard({ ...answer, decision: "decline" });
      await restarted.respondToInput({ ...answer, decision: "accept", answers: { apple_plan_option: ["machine:57d1000000000000"] } });
      expect(picks.answerAfterRestart.mock.calls).toEqual([[session.id, expect.objectContaining({ itemId: card.event.itemId }), "no"]]);
      expect(restarted.openDeviceCards(session.id)).toEqual([]);
      restarted.forceDisposeAll();
      first.service.forceDisposeAll();
    });

    it("counts work past or behind an open card as busy, and a card with nothing running as waiting", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      await service.sendMessage({ sessionId: session.id, text: "Run the checks." }, { awaitDispatch: true });
      await waitForEvent(events, (event): event is AgentChatEventEnvelope => event.event.type === "status" && event.event.turnStatus === "started" && event.event.turnId === "turn-1");
      const clock = vi.spyOn(Date, "now");
      const start = Date.now();
      const agentRuns = async (itemId: string, at: number) => {
        clock.mockReturnValue(at);
        mockState.emitCodexPayload({ jsonrpc: "2.0", method: "item/started", params: { turnId: "turn-1", item: { id: itemId, type: "commandExecution", command: "npm test", cwd: "/tmp", status: "inProgress" } } });
        await waitForEvent(events, (event): event is AgentChatEventEnvelope => event.event.type === "command" && event.event.itemId === itemId);
      };
      try {
        clock.mockReturnValue(start);
        const asked = service.requestChatInput({ chatSessionId: session.id, title: "Secret needed", body: "To run the checks." });
        await waitForEvent(events, (event): event is AgentChatEventEnvelope => event.event.type === "approval_request");
        await agentRuns("same-step", start + 1_000);
        expect(service.listBusyFacts()).toMatchObject([{ waitingOnPerson: true, backgroundWork: false }]);
        expect(service.hasKeepAwakeWorkloads()).toBe(false);
        const subagent = (method: string, item: Record<string, unknown>) => mockState.emitCodexPayload({ jsonrpc: "2.0", method, params: { turnId: "turn-1", item: { type: "collabAgentToolCall", senderThreadId: "thread-1", receiverThreadIds: ["child-1"], ...item } } });
        subagent("item/started", { id: "spawn", tool: "spawnAgent", status: "inProgress", prompt: "Look into it", agentsStates: {} });
        expect(service.listBusyFacts()).toMatchObject([{ waitingOnPerson: true, backgroundWork: true }]);
        // The person's Sleep stops running turns, and never answers an open question for them.
        const kept: string[] = [];
        expect(await service.interruptRunningTurns({ keepWaitingOnPerson: (sessionId) => kept.push(sessionId) })).toBe(0);
        expect(kept).toEqual([session.id]);
        expect(service.hasKeepAwakeWorkloads()).toBe(true);
        subagent("item/completed", { id: "wait", tool: "wait", status: "completed", prompt: null, agentsStates: { "child-1": { status: "completed", message: "Done." } } });
        expect(service.listBusyFacts()).toMatchObject([{ waitingOnPerson: true, backgroundWork: false }]);
        await agentRuns("next-step", start + 60_000);
        expect(service.listBusyFacts()).toMatchObject([{ waitingOnPerson: false }]);
        service.forceDisposeAll();
        await asked.catch(() => undefined);
      } finally {
        clock.mockRestore();
      }
    });

    it("keeps child notes behind the person’s card through an update, then sends them once in order", async () => {
      installRealTranscriptParser();
      const events: AgentChatEventEnvelope[] = [];
      const onEvent = (event: AgentChatEventEnvelope) => events.push(event);
      const first = createService({ onEvent });
      const parent = await first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      const child = await first.service.createSession({
        laneId: parent.laneId, provider: "codex", model: "gpt-5.4", orchestrationParentSessionId: parent.id,
      });
      const sessionId = parent.id;
      await first.service.sendMessage({ sessionId, text: "Check the deployment." }, { awaitDispatch: true });
      void first.service.requestChatInput({
        chatSessionId: sessionId, title: "Target", body: "Which environment?",
        questions: [{ id: "target", header: "Target", question: "Which environment?", allowsFreeform: true }],
      });
      const card = await waitForEvent(events, (event): event is AgentChatEventEnvelope & {
        event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
      } => event.sessionId === sessionId && event.event.type === "approval_request");
      const note = { sessionId, text: "Report one", clientSendId: "one", metadata: { agentRelay: { fromSessionId: child.id } } };
      await expect(first.service.messageSession(note)).resolves.toMatchObject({ delivery: "queued" });
      await expect(first.service.messageSession({ ...note, metadata: undefined, clientSendId: "person" })).rejects.toThrow(/pending/i);
      addBrainRunStopIntent("accepted_update");
      try {
        first.service.forceDisposeAll();
      } finally {
        addBrainRunStopIntent(null);
      }
      await flushAllQueuedTranscriptWrites();
      first.sessionService.end({ sessionId, status: "detached" });
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      let lowDisk = false;
      const canPerform = vi.fn(() => ({ allowed: !lowDisk, state: lowDisk ? "exhausted" : "ok" }));
      const restarted = createService({
        onEvent, sessionService: first.sessionService, laneService: first.laneService, diskPressureMonitor: { canPerform },
      }).service;
      await expect(restarted.messageSession(note)).resolves.toMatchObject({ delivery: "queued" });
      await restarted.messageSession({ ...note, kind: "queue", clientSendId: "two", text: "Report two" });
      const messages = () => events.flatMap(({ sessionId: id, event }) =>
        id === sessionId && event.type === "user_message" ? [event] : []);
      expect(messages()).toHaveLength(1);
      expect(events.some(({ event }) => event.type === "pending_input_resolved")).toBe(false);
      await expect(restarted.getSessionSummary(sessionId)).resolves.toMatchObject({ awaitingInput: true });
      await restarted.respondToInput({ sessionId, itemId: card.event.itemId, decision: "accept", answers: { target: "staging" } });
      expect(messages()[1]).toMatchObject({ text: expect.stringContaining("staging"), metadata: { pendingInputAnswer: { itemId: card.event.itemId } } });
      for (const [index, text] of ["Report one", "Report two"].entries()) {
        await waitForEvent(events, (event): event is AgentChatEventEnvelope =>
          event.sessionId === sessionId && event.event.type === "status" && event.event.turnStatus === "started" && event.event.turnId === `turn-${index + 2}`);
        canPerform.mockClear();
        lowDisk = index === 0;
        mockState.emitCodexPayload({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: `turn-${index + 2}`, status: "completed" } } });
        if (lowDisk) {
          await vi.waitFor(() => expect(canPerform).toHaveBeenCalledWith("chat_turn"));
          expect(messages()).toHaveLength(2);
          lowDisk = false;
          // The parent stays idle. No new message or turn end triggers a retry.
          await vi.advanceTimersByTimeAsync(30_000);
        }
        await vi.waitFor(() => expect(messages()[index + 2]).toMatchObject({
          text: expect.stringContaining(text), metadata: note.metadata, clientSendId: expect.stringMatching(/^child-note:/),
        }));
      }
      await vi.waitFor(() => expect(readPersistedChatState(sessionId).deferredChildNotes).toBeUndefined());
      restarted.forceDisposeAll();
      await flushAllQueuedTranscriptWrites();
      const again = createService({ onEvent, sessionService: first.sessionService, laneService: first.laneService }).service;
      await expect(again.messageSession(note)).resolves.toMatchObject({ delivery: "sent" });
      expect(messages()).toHaveLength(4);
      again.forceDisposeAll();
    });

    it("rejects normal chat sends while a pending input request is waiting", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });

      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });

      const requestPromise = service.requestChatInput({
        chatSessionId: session.id,
        title: "Pending question",
        body: "Which path should we take?",
        questions: [{
          id: "answer",
          header: "Question 1",
          question: "Which path should we take?",
          allowsFreeform: true,
        }],
      });

      const approvalEvent = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
        } => {
          const detail = event.event.type === "approval_request"
            ? (event.event.detail as { request?: { title?: string } } | undefined)
            : undefined;
          return event.event.type === "approval_request" && detail?.request?.title === "Pending question";
        },
      );

      await expect(service.sendMessage({
        sessionId: session.id,
        text: "Treat this as the answer even though it came through chat.send.",
      })).rejects.toThrow("Answer or decline the pending request before sending another message.");

      await service.respondToInput({
        sessionId: session.id,
        itemId: approvalEvent.event.itemId,
        decision: "decline",
      });

      await expect(requestPromise).resolves.toMatchObject({ decision: "decline" });
    });

    it("maps freeform replies to the single pending question when only one answer is needed", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });

      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });

      const requestPromise = service.requestChatInput({
        chatSessionId: session.id,
        title: "Single question",
        body: "Which area should we test first?",
        questions: [{
          id: "answer",
          header: "Question 1",
          question: "Which area should we test first?",
          allowsFreeform: true,
        }],
      });

      const approvalEvent = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
        } => {
          const detail = event.event.type === "approval_request"
            ? (event.event.detail as { request?: { title?: string } } | undefined)
            : undefined;
          return event.event.type === "approval_request" && detail?.request?.title === "Single question";
        },
      );

      await service.respondToInput({
        sessionId: session.id,
        itemId: approvalEvent.event.itemId,
        decision: "accept",
        responseText: "Question flow",
      });

      await expect(requestPromise).resolves.toMatchObject({
        decision: "accept",
        answers: { answer: ["Question flow"] },
        responseText: "Question flow",
      });
    });

    // The reply must not be copied into every question — that is the fan-out this
    // test was written for. It must also not land under a synthetic "response"
    // key, which is where it used to go: Claude's `question.reply` takes one
    // answer array per ASKED question, so that key matched nothing and the user's
    // reply never reached the model. It answers the first question, and only the
    // first, which is what the desktop composer produces for the same input.
    it("lands a single freeform reply on one question rather than fanning it out", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });

      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
      });

      const requestPromise = service.requestChatInput({
        chatSessionId: session.id,
        title: "Multiple questions",
        body: "Tell me which plan we should use and whether to pin tasks.",
        questions: [
          {
            id: "plan_focus",
            header: "Plan focus",
            question: "What kind of planning scenario should I use?",
            allowsFreeform: true,
          },
          {
            id: "task_pinning",
            header: "Task pinning",
            question: "Should the inline task list stay pinned?",
            allowsFreeform: true,
          },
        ],
      });

      const approvalEvent = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
        } => {
          const detail = event.event.type === "approval_request"
            ? (event.event.detail as { request?: { title?: string } } | undefined)
            : undefined;
          return event.event.type === "approval_request" && detail?.request?.title === "Multiple questions";
        },
      );

      await service.respondToInput({
        sessionId: session.id,
        itemId: approvalEvent.event.itemId,
        decision: "accept",
        responseText: "Start with the UI planning case.",
      });

      const resolved = await requestPromise;
      expect(resolved).toMatchObject({
        decision: "accept",
        answers: { plan_focus: ["Start with the UI planning case."] },
        responseText: "Start with the UI planning case.",
      });
      expect(Object.keys(resolved.answers ?? {})).toEqual(["plan_focus"]);
    });

    // A blocking question is told to stop and ask in plain text; a live one
    // (isBlocking: false) never paused the turn, so it is told to keep working.
    // Neither interrupts the turn, and an empty map (which reads as "no
    // preference") is never sent.
    it.each([
      { name: "blocking", isBlocking: undefined, expected: QUESTION_DECLINED_MODEL_MESSAGE, decision: "cancel" as const },
      { name: "live", isBlocking: false, expected: LIVE_QUESTION_DECLINED_MODEL_MESSAGE, decision: "decline" as const },
    ])("answers a declined $name Codex requestUserInput without interrupting the turn", async ({ isBlocking, expected, decision }) => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });

      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
        codexApprovalPolicy: "untrusted",
        codexSandbox: "read-only",
        codexConfigSource: "flags",
      });

      await service.sendMessage({
        sessionId: session.id,
        text: "Ask one planning question before coding.",
      }, { awaitDispatch: true });

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        id: "native-request-1",
        method: "item/tool/requestUserInput",
        params: {
          itemId: "codex-question-1",
          threadId: "thread-1",
          turnId: "turn-1",
          ...(isBlocking === false ? { isBlocking: false } : {}),
          questions: [
            {
              id: "plan_focus",
              header: "Plan focus",
              question: "What kind of planning scenario should I use?",
              isOther: true,
              options: [
                { label: "UI planning" },
                { label: "Bug fix planning" },
              ],
            },
          ],
        },
      });

      const approvalEvent = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
        } =>
          event.event.type === "approval_request"
          && event.event.itemId === "codex-question-1",
      );

      await service.respondToInput({
        sessionId: session.id,
        itemId: approvalEvent.event.itemId,
        decision,
      });

      expect(
        mockState.codexRequestPayloads.some((payload) => payload.method === "turn/interrupt"),
      ).toBe(false);
      expect(
        mockState.codexRequestPayloads.find((payload) => payload.id === "native-request-1"),
      ).toEqual({
        id: "native-request-1",
        result: {
          answers: { plan_focus: { answers: [expected] } },
        },
      });
      expect((await service.getSessionSummary(session.id))?.awaitingInput).toBeUndefined();
    });

    // An automation's own turn has nobody behind it, so a card would hold the
    // run forever. A Linear delegator and a person in the chat can answer.
    it.each([
      {
        name: "an automation's own turn",
        metadata: { automationRun: { automationId: "rule-1", runId: "run-1", name: "Rule" } },
        refused: true,
      },
      {
        name: "a Linear run, whose delegator answers",
        metadata: { automationRun: { automationId: "rule-1", runId: "run-1", name: "Rule", attended: true as const } },
        refused: false,
      },
      { name: "a person's turn", metadata: undefined, refused: false },
    ])("settles a Codex approval correctly during $name", async ({ metadata, refused }) => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
        codexApprovalPolicy: "on-request",
        codexSandbox: "workspace-write",
        codexConfigSource: "flags",
      });

      const turn = service.runSessionTurn({
        sessionId: session.id,
        text: "Run the tests.",
        ...(metadata ? { metadata } : {}),
      });
      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(true);
      });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "turn/started",
        params: { turn: { id: "turn-1", status: "inProgress" } },
      });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        id: "cmd-1",
        method: "item/commandExecution/requestApproval",
        params: { itemId: "cmd-1", turnId: "turn-1", command: "npm test", reason: "Run tests" },
      });

      if (refused) {
        await vi.waitFor(() => expect(events.some((event) => event.event.type === "pending_input_resolved" && event.event.itemId === "cmd-1")).toBe(true));
        await vi.waitFor(() => expect(events.some((event) => event.event.type === "system_notice" && event.event.message.includes("nobody can answer"))).toBe(true));
      } else {
        await vi.waitFor(() => expect(events.some((event) => event.event.type === "approval_request" && event.event.itemId === "cmd-1")).toBe(true));
        await service.respondToInput({ sessionId: session.id, itemId: "cmd-1", decision: "accept" });
      }
      expect(mockState.codexRequestPayloads.find((payload) => payload.id === "cmd-1")).toMatchObject({
        result: { decision: refused ? "decline" : "accept" },
      });

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { turn: { id: "turn-1", status: "completed" } },
      });
      await turn;
    });

    it("keeps Codex isBlocking:false as live steering instead of awaiting you", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      await service.sendMessage({
        sessionId: session.id,
        text: "Keep going while I answer.",
      }, { awaitDispatch: true });

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        id: "steering-request-1",
        method: "item/tool/requestUserInput",
        params: {
          itemId: "codex-steer-1",
          threadId: "thread-1",
          turnId: "turn-1",
          isBlocking: false,
          questions: [{
            id: "steer",
            header: "Steer",
            question: "Want a tighter plan?",
            isOther: true,
            options: [{ label: "Yes" }, { label: "No" }],
          }],
        },
      });
      const approvalEvent = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
        } =>
          event.event.type === "approval_request"
          && event.event.itemId === "codex-steer-1",
      );
      expect((approvalEvent.event.detail as { request?: { blocking?: boolean } } | undefined)?.request?.blocking)
        .toBe(false);

      await service.sendMessage({
        sessionId: session.id,
        text: "Keep coding; I'll answer in the card.",
      }, { awaitDispatch: true, routeActiveToSteer: true });

      const summary = await service.getSessionSummary(session.id);
      expect(summary?.awaitingInput).toBeUndefined();
      expect(summary?.pendingInputItemId).toBeUndefined();
      expect(summary?.steeringInput).toBe(true);
      expect(readPersistedChatState(session.id).awaitingInput).toBeUndefined();
      expect(readPersistedChatState(session.id).steeringInput).toBeUndefined();
      // It blocks nothing, but a phone that reconnects must still get the card.
      expect((await service.listUnresolvedPendingInputEnvelopes(session.id)).envelopes.map((entry) => entry.event))
        .toEqual([expect.objectContaining({ type: "approval_request", itemId: "codex-steer-1" })]);
    });

    it("points pendingInputItemId at a blocking Codex request when a steering card is already live", async () => {
      const events: AgentChatEventEnvelope[] = [];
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
        text: "Keep going.",
      }, { awaitDispatch: true });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        id: "steer-then-block-1",
        method: "item/tool/requestUserInput",
        params: {
          itemId: "codex-steer-first",
          isBlocking: false,
          questions: [{ id: "steer", question: "Want more tests?", options: [{ label: "Yes" }] }],
        },
      });
      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope =>
          event.event.type === "approval_request" && event.event.itemId === "codex-steer-first",
      );
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        id: "steer-then-block-2",
        method: "item/tool/requestUserInput",
        params: {
          itemId: "codex-block-second",
          questions: [{ id: "block", question: "Approve this command?", options: [{ label: "Allow" }] }],
        },
      });
      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope =>
          event.event.type === "approval_request" && event.event.itemId === "codex-block-second",
      );

      const summary = await service.getSessionSummary(session.id);
      expect(summary?.awaitingInput).toBe(true);
      expect(summary?.pendingInputItemId).toBe("codex-block-second");
      expect(summary?.steeringInput).toBe(true);
    });

    it("still blocks Codex requestUserInput when isBlocking is omitted", async () => {
      const events: AgentChatEventEnvelope[] = [];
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
        text: "Ask before coding.",
      }, { awaitDispatch: true });

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        id: "blocking-request-1",
        method: "item/tool/requestUserInput",
        params: {
          itemId: "codex-block-1",
          questions: [{
            id: "plan",
            header: "Plan",
            question: "Which plan?",
            options: [{ label: "A" }],
          }],
        },
      });
      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope =>
          event.event.type === "approval_request"
          && event.event.itemId === "codex-block-1",
      );

      await expect(service.sendMessage({
        sessionId: session.id,
        text: "Treat this as the answer.",
      })).rejects.toThrow("Answer or decline the pending request before sending another message.");

      const summary = await service.getSessionSummary(session.id);
      expect(summary?.awaitingInput).toBe(true);
      expect(summary?.pendingInputItemId).toBe("codex-block-1");
      expect(summary?.steeringInput).toBeUndefined();
    });

    it("keeps an Apple plan card open after the Codex turn completes, so the person's later pick still lands", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      await service.sendMessage({ sessionId: session.id, text: "Open my app." }, { awaitDispatch: true });
      const answer = service.requestChatInput({
        chatSessionId: session.id,
        title: "Where should I open your app?",
        body: "Where should I open your app?",
        allowsFreeform: false,
        providerMetadata: { applePlanChoice: { v: 1, planId: "ap_1", intent: "preview", question: "Where should I open your app?", options: [] } },
        questions: [{
          id: "apple_plan_option",
          header: "Apple target",
          question: "Where should I open your app?",
          options: [{ label: "Mac Studio", value: "peer-mac:studio" }],
        }],
      });
      const card = await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope & {
          event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
        } => event.event.type === "approval_request" && event.event.description === "Where should I open your app?",
      );

      // The agent ends its turn with "Waiting for your answer below."
      mockState.emitCodexPayload({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } });
      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope => event.event.type === "status" && event.event.turnStatus === "completed",
      );
      expect(events.some((event) => event.event.type === "pending_input_resolved" && event.event.itemId === card.event.itemId)).toBe(false);
      expect((await service.getSessionSummary(session.id))?.awaitingInput).toBe(true);

      await service.respondToInput({
        sessionId: session.id,
        itemId: card.event.itemId,
        decision: "accept",
        answers: { apple_plan_option: ["peer-mac:studio"] },
      });
      await expect(answer).resolves.toMatchObject({ decision: "accept", answers: { apple_plan_option: ["peer-mac:studio"] } });
    });

    it("cancels a Codex steering card when the turn completes", async () => {
      const events: AgentChatEventEnvelope[] = [];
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
        text: "Keep going.",
      }, { awaitDispatch: true });
      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        id: "steering-request-done",
        method: "item/tool/requestUserInput",
        params: {
          itemId: "codex-steer-done",
          isBlocking: false,
          questions: [{ id: "steer", question: "Want more tests?", options: [{ label: "Yes" }] }],
        },
      });
      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope =>
          event.event.type === "approval_request" && event.event.itemId === "codex-steer-done",
      );

      mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { turn: { id: "turn-1", status: "completed" } },
      });
      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope =>
          event.event.type === "pending_input_resolved"
          && event.event.itemId === "codex-steer-done",
      );
      const summary = await service.getSessionSummary(session.id);
      expect(summary?.steeringInput).not.toBe(true);
      expect(summary?.awaitingInput).not.toBe(true);
    });

    it("recovers and answers a restart-preserved question buried >2MB behind subagent traffic across desktop, web, and iOS snapshots", async () => {
      installRealTranscriptParser();
      const first = createService();
      const session = await first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      const cardItemId = "deep-question-card-1";
      const transcriptDir = path.join(tmpRoot, ".ade", "transcripts", "chat");
      fs.mkdirSync(transcriptDir, { recursive: true });
      const baseMs = Date.parse("2026-12-23T08:15:00.000Z");
      const padding = "p".repeat(650);
      const lines: string[] = [
        JSON.stringify({
          sessionId: session.id,
          timestamp: new Date(baseMs).toISOString(),
          sequence: 1,
          event: { type: "user_message", text: "Audit audio", turnId: "turn-deep-1" },
        }),
        JSON.stringify({
          sessionId: session.id,
          timestamp: new Date(baseMs + 1_000).toISOString(),
          sequence: 2,
          event: { type: "status", turnStatus: "started", turnId: "turn-deep-1" },
        }),
        JSON.stringify({
          sessionId: session.id,
          timestamp: new Date(baseMs + 2_000).toISOString(),
          sequence: 3,
          event: {
            type: "approval_request",
            itemId: cardItemId,
            kind: "tool_call",
            requestKind: "structured_question",
            description: "Which fix should land first?",
            detail: {
              request: {
                requestId: cardItemId,
                itemId: cardItemId,
                source: "codex",
                kind: "structured_question",
                title: "Questions",
                description: "Which fix should land first?",
                questions: [{ id: "scope", header: "Scope", question: "Which fix should land first?", allowsFreeform: true }],
                allowsFreeform: true,
                blocking: true,
                canProceedWithoutAnswer: false,
                turnId: "turn-deep-1",
              },
            },
            turnId: "turn-deep-1",
          },
        }),
      ];
      // >2.4 MB of subagent_progress after the card — past both the 256 KB
      // desktop/web/iOS snapshot window and the 2 MB transcript tail cap.
      for (let i = 0; i < 3_000; i += 1) {
        lines.push(JSON.stringify({
          sessionId: session.id,
          timestamp: new Date(baseMs + (i + 3) * 1_000).toISOString(),
          sequence: i + 4,
          event: {
            type: "subagent_progress",
            taskId: "wf-audit",
            summary: `step ${i}: ${padding}`,
            turnId: "turn-deep-1",
          },
        }));
      }
      lines.push(
        JSON.stringify({
          sessionId: session.id,
          timestamp: new Date(baseMs + 3_005_000).toISOString(),
          sequence: 3_004,
          event: { type: "status", turnStatus: "completed", turnId: "turn-deep-1" },
        }),
        JSON.stringify({
          sessionId: session.id,
          timestamp: new Date(baseMs + 3_006_000).toISOString(),
          sequence: 3_005,
          event: { type: "done", status: "completed", turnId: "turn-deep-1", waitedOnPerson: true },
        }),
      );
      fs.writeFileSync(path.join(transcriptDir, `${session.id}.jsonl`), `${lines.join("\n")}\n`, "utf8");
      writePersistedChatState(session.id, {
        ...readPersistedChatState(session.id),
        awaitingInput: true,
        eventSequence: 3_005,
      });
      first.sessionService.end({ sessionId: session.id, status: "detached" });

      const afterEvents: AgentChatEventEnvelope[] = [];
      const restarted = createService({
        laneService: first.laneService,
        sessionService: first.sessionService,
        onEvent: (event: AgentChatEventEnvelope) => afterEvents.push(event),
      }).service;

      // Summary, Desktop (256 KB), Web (128 KB), and iOS (220 KB, separatePinnedEvents)
      // all agree on the open card immediately after restart.
      await expect(restarted.getSessionSummary(session.id)).resolves.toMatchObject({
        awaitingInput: true,
        pendingInputItemId: cardItemId,
      });
      const desktopSnap = await restarted.getChatEventHistory(session.id, {
        maxEvents: 250,
        maxBytes: 256 * 1024,
        includeLeadingMessage: true,
      });
      expect(desktopSnap.events.some((e) => e.event.type === "approval_request" && e.event.itemId === cardItemId)).toBe(true);
      const webSnap = await restarted.getChatEventHistory(session.id, {
        maxEvents: 512,
        maxBytes: 128 * 1024,
        includeLeadingMessage: true,
      });
      expect(webSnap.events.some((e) => e.event.type === "approval_request" && e.event.itemId === cardItemId)).toBe(true);
      const iosSnap = await restarted.getChatEventHistory(session.id, {
        maxEvents: 2_000,
        maxBytes: 220 * 1024,
        turnBoundaryAligned: true,
        separatePinnedEvents: true,
      });
      expect(iosSnap.pinnedEvents?.some((e) => e.event.type === "approval_request" && e.event.itemId === cardItemId)).toBe(true);
      expect(iosSnap.events.some((e) => e.event.type === "approval_request" && e.event.itemId === cardItemId)).toBe(false);

      // Answering the card after restart reaches the agent as a hidden message
      // with an accepted receipt and clears awaitingInput.
      await restarted.respondToInput({
        sessionId: session.id,
        itemId: cardItemId,
        decision: "accept",
        answers: { scope: "Audio route first" },
      });
      expect(afterEvents).toContainEqual(expect.objectContaining({
        event: expect.objectContaining({
          type: "user_message",
          text: expect.stringContaining("Audio route first"),
          metadata: { pendingInputAnswer: { itemId: cardItemId } },
        }),
      }));
      expect(afterEvents).toContainEqual(expect.objectContaining({
        event: expect.objectContaining({ type: "pending_input_resolved", itemId: cardItemId, resolution: "accepted" }),
      }));
      await expect(restarted.getSessionSummary(session.id)).resolves.not.toMatchObject({ awaitingInput: true });

      restarted.forceDisposeAll();
      first.service.forceDisposeAll();
    });

    it("closes a superseded restart-preserved card with a receipt when a new turn starts, and clears stale awaitingInput when no card exists", async () => {
      installRealTranscriptParser();
      const first = createService();
      const superseded = await first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      const gone = await first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      const unreadableAtLoad = await first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      const transcriptDir = path.join(tmpRoot, ".ade", "transcripts", "chat");
      fs.mkdirSync(transcriptDir, { recursive: true });
      const cardId = "superseded-card-1";
      fs.writeFileSync(
        path.join(transcriptDir, `${superseded.id}.jsonl`),
        [
          {
            sessionId: superseded.id,
            timestamp: "2026-12-23T08:15:00.000Z",
            sequence: 1,
            event: { type: "approval_request", itemId: cardId, kind: "tool_call", requestKind: "structured_question", description: "Pick one", turnId: "turn-1" },
          },
          {
            sessionId: superseded.id,
            timestamp: "2026-12-23T08:15:05.000Z",
            sequence: 2,
            event: { type: "done", status: "completed", turnId: "turn-1", waitedOnPerson: true },
          },
        ].map((row) => JSON.stringify(row)).join("\n") + "\n",
        "utf8",
      );
      writePersistedChatState(superseded.id, { ...readPersistedChatState(superseded.id), awaitingInput: true, eventSequence: 2 });

      // Gone card: already resolved, yet persisted state and DB attention still claim awaitingInput.
      fs.writeFileSync(
        path.join(transcriptDir, `${gone.id}.jsonl`),
        [
          {
            sessionId: gone.id,
            timestamp: "2026-12-23T08:15:00.000Z",
            sequence: 1,
            event: { type: "approval_request", itemId: "already-gone", kind: "tool_call", description: "Done", turnId: "turn-1" },
          },
          {
            sessionId: gone.id,
            timestamp: "2026-12-23T08:15:02.000Z",
            sequence: 2,
            event: { type: "pending_input_resolved", itemId: "already-gone", resolution: "accepted", turnId: "turn-1" },
          },
        ].map((row) => JSON.stringify(row)).join("\n") + "\n",
        "utf8",
      );
      writePersistedChatState(gone.id, { ...readPersistedChatState(gone.id), awaitingInput: true, eventSequence: 2 });
      const goneRow = first.sessionService.get(gone.id);
      if (goneRow) {
        goneRow.attentionSource = "provider_structured";
        goneRow.attentionMessage = "Waiting on you";
        goneRow.attentionRequestedAt = "2026-12-23T08:15:00.000Z";
      }

      const unreadableGzPath = path.join(transcriptDir, `${unreadableAtLoad.id}.jsonl.gz`);
      fs.rmSync(path.join(transcriptDir, `${unreadableAtLoad.id}.jsonl`), { force: true });
      fs.writeFileSync(unreadableGzPath, Buffer.from("not-valid-gzip"));
      writePersistedChatState(unreadableAtLoad.id, { ...readPersistedChatState(unreadableAtLoad.id), awaitingInput: true, eventSequence: 2 });

      const afterEvents: AgentChatEventEnvelope[] = [];
      const restarted = createService({
        laneService: first.laneService,
        sessionService: first.sessionService,
        onEvent: (event: AgentChatEventEnvelope) => afterEvents.push(event),
      }).service;

      // Stale awaitingInput with no unresolved card clears immediately across summary, roster, and attention.
      await expect(restarted.getSessionSummary(gone.id)).resolves.not.toMatchObject({ awaitingInput: true });
      const roster = await restarted.listRosterLiveSessions();
      expect(roster.find((entry) => entry.sessionId === gone.id)?.awaitingInput).not.toBe(true);
      expect(first.sessionService.get(gone.id)?.attentionSource).not.toBe("provider_structured");

      // An unreadable transcript at load keeps awaitingInput in memory, then clears both
      // summary and roster once the transcript becomes readable with no open card.
      restarted.listPendingInputs({ sessionId: unreadableAtLoad.id });
      await expect(restarted.getSessionSummary(unreadableAtLoad.id)).resolves.toMatchObject({ awaitingInput: true });
      expect((await restarted.listRosterLiveSessions()).find((entry) => entry.sessionId === unreadableAtLoad.id)?.awaitingInput).toBe(true);
      fs.rmSync(unreadableGzPath, { force: true });
      fs.writeFileSync(
        path.join(transcriptDir, `${unreadableAtLoad.id}.jsonl`),
        [
          { sessionId: unreadableAtLoad.id, timestamp: "2026-12-23T08:15:00.000Z", sequence: 1, event: { type: "approval_request", itemId: "resolved-later", kind: "tool_call", description: "Done", turnId: "turn-1" } },
          { sessionId: unreadableAtLoad.id, timestamp: "2026-12-23T08:15:02.000Z", sequence: 2, event: { type: "pending_input_resolved", itemId: "resolved-later", resolution: "accepted", turnId: "turn-1" } },
        ].map((row) => JSON.stringify(row)).join("\n") + "\n",
        "utf8",
      );
      await expect(restarted.getSessionSummary(unreadableAtLoad.id)).resolves.not.toMatchObject({ awaitingInput: true });
      expect((await restarted.listRosterLiveSessions()).find((entry) => entry.sessionId === unreadableAtLoad.id)?.awaitingInput).not.toBe(true);

      // Starting a new turn (e.g. side-chat delivery) closes the superseded card cleanly with a receipt.
      await restarted.sendMessage({ sessionId: superseded.id, text: "Side chat update: proceed anyway." }, { awaitDispatch: true });
      await waitForEvent(afterEvents, (event): event is AgentChatEventEnvelope =>
        event.sessionId === superseded.id && event.event.type === "status" && event.event.turnStatus === "started");
      expect(afterEvents).toContainEqual(expect.objectContaining({
        sessionId: superseded.id,
        event: expect.objectContaining({ type: "pending_input_resolved", itemId: cardId, resolution: "cancelled" }),
      }));
      await expect(restarted.getSessionSummary(superseded.id)).resolves.not.toMatchObject({ awaitingInput: true });

      restarted.forceDisposeAll();
      first.service.forceDisposeAll();
    });

    it("tracks multiple restart-preserved cards independently: cancelling one keeps the other, answering one closes the superseded one, and a new turn closes both", async () => {
      installRealTranscriptParser();
      const first = createService();
      const transcriptDir = path.join(tmpRoot, ".ade", "transcripts", "chat");
      fs.mkdirSync(transcriptDir, { recursive: true });
      const makeQuestionCard = (sessionId: string, seq: number, itemId: string, question: string) => ({
        sessionId,
        timestamp: `2026-12-23T08:15:0${seq}.000Z`,
        sequence: seq,
        event: {
          type: "approval_request",
          itemId,
          kind: "tool_call",
          requestKind: "structured_question",
          description: question,
          detail: {
            request: {
              requestId: itemId,
              itemId,
              source: "codex",
              kind: "structured_question",
              title: "Questions",
              description: question,
              questions: [{ id: "q1", header: "Choice", question, allowsFreeform: true }],
              allowsFreeform: true,
              blocking: true,
              canProceedWithoutAnswer: false,
              turnId: "turn-multi-1",
            },
          },
          turnId: "turn-multi-1",
        },
      });
      const seedTwoCards = async (prefix: string) => {
        const session = await first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
        const olderId = `${prefix}-older`;
        const newerId = `${prefix}-newer`;
        fs.writeFileSync(
          path.join(transcriptDir, `${session.id}.jsonl`),
          [
            makeQuestionCard(session.id, 1, olderId, "First question?"),
            makeQuestionCard(session.id, 2, newerId, "Second question?"),
            {
              sessionId: session.id,
              timestamp: "2026-12-23T08:15:05.000Z",
              sequence: 3,
              event: { type: "done", status: "completed", turnId: "turn-multi-1", waitedOnPerson: true },
            },
          ].map((row) => JSON.stringify(row)).join("\n") + "\n",
          "utf8",
        );
        writePersistedChatState(session.id, { ...readPersistedChatState(session.id), awaitingInput: true, eventSequence: 3 });
        return { session, olderId, newerId };
      };

      const cancelOne = await seedTwoCards("cancel");
      const answerOlder = await seedTwoCards("answer");
      const newTurn = await seedTwoCards("newturn");

      const afterEvents: AgentChatEventEnvelope[] = [];
      const restarted = createService({
        laneService: first.laneService,
        sessionService: first.sessionService,
        onEvent: (event: AgentChatEventEnvelope) => afterEvents.push(event),
      }).service;

      // 1. Cancelling the older card keeps the newer card's wait intact.
      await restarted.respondToInput({ sessionId: cancelOne.session.id, itemId: cancelOne.olderId, decision: "cancel" });
      await expect(restarted.getSessionSummary(cancelOne.session.id)).resolves.toMatchObject({
        awaitingInput: true,
        pendingInputItemId: cancelOne.newerId,
      });

      // 2. Answering the older card writes its accepted receipt and closes the superseded newer card as cancelled.
      await restarted.respondToInput({
        sessionId: answerOlder.session.id,
        itemId: answerOlder.olderId,
        decision: "accept",
        answers: { q1: "Proceed with option A" },
      });
      await waitForEvent(afterEvents, (event): event is AgentChatEventEnvelope =>
        event.sessionId === answerOlder.session.id
        && event.event.type === "pending_input_resolved"
        && event.event.itemId === answerOlder.olderId);
      expect(afterEvents).toContainEqual(expect.objectContaining({
        sessionId: answerOlder.session.id,
        event: expect.objectContaining({ type: "pending_input_resolved", itemId: answerOlder.olderId, resolution: "accepted" }),
      }));
      expect(afterEvents).toContainEqual(expect.objectContaining({
        sessionId: answerOlder.session.id,
        event: expect.objectContaining({ type: "pending_input_resolved", itemId: answerOlder.newerId, resolution: "cancelled" }),
      }));

      // 3. Starting a new turn directly closes BOTH open cards with cancelled receipts.
      await restarted.sendMessage({ sessionId: newTurn.session.id, text: "Skip both questions and continue." }, { awaitDispatch: true });
      await waitForEvent(afterEvents, (event): event is AgentChatEventEnvelope =>
        event.sessionId === newTurn.session.id && event.event.type === "status" && event.event.turnStatus === "started");
      expect(afterEvents).toContainEqual(expect.objectContaining({
        sessionId: newTurn.session.id,
        event: expect.objectContaining({ type: "pending_input_resolved", itemId: newTurn.olderId, resolution: "cancelled" }),
      }));
      expect(afterEvents).toContainEqual(expect.objectContaining({
        sessionId: newTurn.session.id,
        event: expect.objectContaining({ type: "pending_input_resolved", itemId: newTurn.newerId, resolution: "cancelled" }),
      }));

      restarted.forceDisposeAll();
      first.service.forceDisposeAll();
    });

    it("preserves a live DAEX question card across a Claude idle turn, window trimming, sync resume, and restart", async () => {
      installRealTranscriptParser();
      const events: AgentChatEventEnvelope[] = [];
      let resolveInit!: () => void;
      const initYielded = new Promise<void>((resolve) => { resolveInit = resolve; });
      let finishTurn1!: () => void;
      const turn1Gate = new Promise<void>((resolve) => { finishTurn1 = resolve; });
      let startIdle!: () => void;
      const idleGate = new Promise<void>((resolve) => { startIdle = resolve; });
      let closeStream!: () => void;
      const streamDone = new Promise<void>((resolve) => { closeStream = resolve; });
      const usage = { input_tokens: 1, output_tokens: 1 };

      const stream = vi.fn(() => (async function* () {
        yield { type: "system", subtype: "init", session_id: "sdk-live-idle-1", slash_commands: [] };
        resolveInit();
        await turn1Gate;
        yield { type: "assistant", uuid: "a1", message: { id: "m1", content: [{ type: "text", text: "Asked; ending turn 1" }], usage } };
        yield { type: "result", subtype: "success", is_error: false, session_id: "sdk-live-idle-1", usage };
        await idleGate;
        for (let i = 0; i < 12; i += 1) {
          yield { type: "assistant", uuid: `idle-${i}`, message: { id: `idle-m${i}`, content: [{ type: "tool_use", id: `tool-${i}`, name: "Bash", input: { command: `echo ${i}` } }], usage } };
          yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `tool-${i}`, content: `ok-${i}` }] } };
        }
        yield { type: "assistant", uuid: "idle-end", message: { id: "idle-m-end", content: [{ type: "text", text: "Finished idle work" }], usage } };
        yield { type: "result", subtype: "success", is_error: false, session_id: "sdk-live-idle-1", usage };
        await streamDone;
      })());
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
        send: vi.fn().mockResolvedValue(undefined),
        stream,
        close: vi.fn(() => closeStream()),
        sessionId: "sdk-live-idle-1",
        setPermissionMode: vi.fn().mockResolvedValue(undefined),
      } as never);

      const first = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await first.service.createSession({ laneId: "lane-1", provider: "claude", model: "claude-sonnet-5" });
      const turnPromise = first.service.runSessionTurn({ sessionId: session.id, text: "Start work" });
      await initYielded;
      await waitForEvent(events, (entry): entry is AgentChatEventEnvelope => entry.event.type === "status" && entry.event.turnStatus === "started");

      const askPromise = first.service.requestChatInput({ chatSessionId: session.id, title: "Choose route", body: "Which approach?" });
      const cardEvent = await waitForEvent(
        events,
        (entry): entry is AgentChatEventEnvelope & { event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }> } =>
          entry.event.type === "approval_request",
      );
      const cardItemId = cardEvent.event.itemId;
      finishTurn1();
      await turnPromise;
      expect(first.service.listPendingInputs({ sessionId: session.id }).requests.map((r) => r.itemId)).toEqual([cardItemId]);

      startIdle();
      await waitForEvent(events, (entry): entry is AgentChatEventEnvelope =>
        entry.event.type === "done" && typeof entry.event.turnId === "string" && entry.event.turnId.startsWith("claude-idle-"));

      const idleStarted = events.find((entry) =>
        entry.event.type === "status" && entry.event.turnStatus === "started" && String(entry.event.turnId ?? "").startsWith("claude-idle-"));
      expect(idleStarted?.event.type === "status" ? idleStarted.event.openPendingInputItemIds : undefined).toEqual([cardItemId]);

      const hasCard = (list: readonly AgentChatEventEnvelope[] | undefined): boolean =>
        Boolean(list?.some((entry) => entry.event.type === "approval_request" && entry.event.itemId === cardItemId));
      await expect(first.service.getSessionSummary(session.id)).resolves.toMatchObject({ awaitingInput: true, pendingInputItemId: cardItemId });
      expect(hasCard((await first.service.getChatEventHistory(session.id, { maxEvents: 10 })).events)).toBe(true);
      expect(hasCard((await first.service.getChatEventHistory(session.id, { maxEvents: 10, separatePinnedEvents: true })).pinnedEvents)).toBe(true);
      expect(hasCard((await first.service.listUnresolvedPendingInputEnvelopes(session.id)).envelopes)).toBe(true);

      // Simulate brain restart with the flushed transcript & awaitingInput:true still on disk.
      await flushAllQueuedTranscriptWrites();
      expect(readPersistedChatState(session.id)?.awaitingInput).toBe(true);

      const afterEvents: AgentChatEventEnvelope[] = [];
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
        send: vi.fn().mockResolvedValue(undefined),
        stream: vi.fn(() => (async function* () {
          yield { type: "system", subtype: "init", session_id: "sdk-live-idle-1", slash_commands: [] };
          yield { type: "assistant", uuid: "after-1", message: { id: "after-m1", content: [{ type: "text", text: "Got your answer." }], usage } };
          yield { type: "result", subtype: "success", is_error: false, session_id: "sdk-live-idle-1", usage };
        })()),
        close: vi.fn(),
        sessionId: "sdk-live-idle-1",
        setPermissionMode: vi.fn().mockResolvedValue(undefined),
      } as never);

      const restarted = createService({ laneService: first.laneService, sessionService: first.sessionService, onEvent: (e: AgentChatEventEnvelope) => afterEvents.push(e) }).service;
      await expect(restarted.getSessionSummary(session.id)).resolves.toMatchObject({ awaitingInput: true, pendingInputItemId: cardItemId });
      await restarted.respondToInput({ sessionId: session.id, itemId: cardItemId, decision: "accept", answers: { answer: "Option A" } });
      expect(afterEvents).toContainEqual(expect.objectContaining({
        event: expect.objectContaining({ type: "user_message", text: expect.stringContaining("Option A"), metadata: { pendingInputAnswer: { itemId: cardItemId } } }),
      }));
      expect(afterEvents).toContainEqual(expect.objectContaining({
        event: expect.objectContaining({ type: "pending_input_resolved", itemId: cardItemId, resolution: "accepted" }),
      }));
      restarted.forceDisposeAll();
      closeStream();
      first.service.forceDisposeAll();
      await askPromise.catch(() => {});
    });
  });
});
