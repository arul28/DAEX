import { describe, expect, it, vi } from "vitest";
import {
  type AgentChatEventEnvelope, claudeSdkCreateSessionCompat, claudeSdkResumeSessionCompat, createMockSessionService, createService,
  fs, makeLaneLinearIssue, makeLinearIssueContextAttachment, path, tmpRoot,
} from "./agentChatService.testHarness";
import { createDefaultLeadConfig } from "../../../shared/lead";
import type { AgentChatSpawnKind } from "../../../shared/types";
import {
  ChildCardNotWaitingError,
  rememberExternalChat,
  setExternalParentRouter,
  type ExternalChildPendingInputEvent,
} from "./externalChats";
import * as loginSources from "../ai/providerCredentialSources";
import { claudeCloudSignInRequest, mirroredChildCardItemId } from "./scoutMirroredChildCards";

/**
 * A card of any chat under a Lead shows once, at the nearest Lead, and closes
 * everywhere with the first answer.
 */
describe("cards of a Lead's crew", () => {
  function crew(overrides: Record<string, unknown> = {}) {
    vi.mocked(claudeSdkCreateSessionCompat).mockImplementation(() => ({
      send: vi.fn().mockResolvedValue(undefined),
      stream: vi.fn(async function* () { return; }),
      close: vi.fn(),
      sessionId: "sdk-crew",
      setPermissionMode: vi.fn().mockResolvedValue(undefined),
    }) as never);
    const events: AgentChatEventEnvelope[] = [];
    const { service, sessionService } = createService({ ...overrides, onEvent: (env: AgentChatEventEnvelope) => events.push(env) });
    const chat = async (title: string, parent?: string, spawnKind: AgentChatSpawnKind = "subagent"): Promise<string> =>
      (await service.createSession({
        laneId: "lane-1", provider: "claude", model: "sonnet", title,
        ...(parent ? { orchestrationParentSessionId: parent, spawnKind } : {}),
      })).id;
    const setLead = (sessionId: string, on: boolean) =>
      service.setSessionLead({ sessionId, lead: on ? createDefaultLeadConfig({ seed: sessionId }) : null });
    const lead = async (title: string, parent?: string): Promise<string> => {
      const id = await chat(title, parent);
      await setLead(id, true);
      return id;
    };
    const cards = (sessionId: string) => service.listPendingInputs({ sessionId }).requests;
    /** Raises a question in a chat and returns its item id there, with the answer the agent gets. */
    const ask = async (sessionId: string) => {
      const known = new Set(cards(sessionId).map((card) => card.itemId));
      const answer = service.requestChatInput({
        chatSessionId: sessionId, title: "Which target?", body: "Which target?",
        questions: [{ id: "target", question: "Which target?" }],
      });
      await vi.waitFor(() => expect(cards(sessionId).some((card) => !known.has(card.itemId))).toBe(true));
      return { itemId: cards(sessionId).find((card) => !known.has(card.itemId))!.itemId!, answer };
    };
    /** What a page that has this chat open was told, in order. */
    const told = (sessionId: string, itemId: string): string[] => events.flatMap(({ sessionId: id, event }) =>
      id !== sessionId ? []
        : event.type === "approval_request" && event.itemId === itemId ? ["open"]
          : event.type === "pending_input_resolved" && event.itemId === itemId ? [event.resolution] : []);
    return { service, sessionService, events, chat, lead, setLead, cards, ask, told };
  }

  it("routes a held Cloud CLI to its Lead and only releases it for a person's sign-in", async () => {
    let changed!: (event: { sessionId: string; reason: "meta-updated" }) => void;
    let need: { provider: string; since: string } | null = null;
    const announce = (sessionId: string, signIn: typeof need) => {
      need = signIn;
      changed({ sessionId, reason: "meta-updated" });
    };
    const releaseSignInHold = vi.fn(async ({ sessionId }: { sessionId: string }) => {
      announce(sessionId, null);
      return { released: true };
    });
    const sessionService = {
      ...createMockSessionService(),
      onChanged: (listener: typeof changed) => { changed = listener; return () => {}; },
      requestAttention: vi.fn(),
    };
    const { lead, service, cards } = crew({ sessionService, ptyService: {
      enrichSessions: (rows: object[]) => rows.map(row => ({ ...row, signInNeeded: need })),
      releaseSignInHold,
    } });
    const top = await lead("Lead");
    sessionService.create({ sessionId: "held-cli", laneId: "lane-1", toolType: "claude", title: "Worker" });
    Object.assign(sessionService.get("held-cli"), { orchestrationParentSessionId: top, spawnKind: "subagent" });
    const saved = vi.spyOn(loginSources, "readClaudeFileLogin").mockResolvedValue(null);
    const keychain = vi.spyOn(loginSources, "probeClaudeKeychainLogin").mockResolvedValue("absent");
    vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "cloud-computer");
    try {
      const running = service.waitForCliTurn({ sessionId: "held-cli", timeoutMs: 1000 });
      announce("held-cli", { provider: "claude", since: "first" });
      await expect(running).resolves.toMatchObject({ status: "needs_input" });
      expect(cards(top)).toMatchObject([{ providerMetadata: { claude_cloud_sign_in: { instanceId: "cloud-computer" } } }]);
      const itemId = cards(top)[0]!.itemId!;
      await expect(service.approveToolUse({ sessionId: top, itemId, decision: "accept" })).rejects.toThrow();
      await expect(service.respondToInput({ sessionId: top, itemId, decision: "accept" })).rejects.toThrow(/confirmed sign-in/);
      expect(releaseSignInHold).not.toHaveBeenCalled();
      saved.mockResolvedValue({ source: "claude-credentials-file" });
      await service.respondToInput({ sessionId: top, itemId, decision: "accept" });
      expect(releaseSignInHold).toHaveBeenCalledWith({ sessionId: "held-cli", action: "signed-in" });
      expect(cards(top)).toEqual([]);
      announce("held-cli", { provider: "claude", since: "second" });
      await expect(service.respondToInput({ sessionId: top, itemId, decision: "accept" })).rejects.toThrow();
      expect(cards(top)).toHaveLength(1);
      // A cross-project or remote parent forwards the original id directly
      // to the child's public handler, with no local mirror prefix.
      const forwarded = { sessionId: "held-cli", itemId: "cli-login:second", decision: "accept" as const };
      await expect(service.respondToInput({ ...forwarded, unattributed: true })).rejects.toThrow();
      await expect(service.respondToInput({ ...forwarded, itemId: "cli-login:first" })).rejects.toThrow();
      saved.mockResolvedValueOnce(null);
      await expect(service.respondToInput(forwarded)).rejects.toThrow(/confirmed sign-in/);
      expect(releaseSignInHold).toHaveBeenCalledOnce();
      await service.respondToInput(forwarded);
      expect(releaseSignInHold).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(cards(top)).toEqual([]));
    } finally {
      saved.mockRestore();
      keychain.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["codex", "codex"], ["codex", "claude"], ["claude", "codex"],
  ] as const)("keeps a %s CLI with a %s hold on the ordinary card path", async (toolType, provider) => {
    const releaseSignInHold = vi.fn();
    const { service, sessionService } = crew({ ptyService: {
      enrichSessions: (rows: object[]) => rows.map(row => ({ ...row, signInNeeded: { provider, since: "held" } })),
      releaseSignInHold,
    } });
    const sessionId = "held-cli";
    sessionService.create({ sessionId, laneId: "lane-1", toolType });
    // A child-gone signal would close the mirror on the parent's machine.
    const answer = service.respondToInput({ sessionId, itemId: "cli-login:held", decision: "accept" });
    await expect(answer).rejects.toBeInstanceOf(Error);
    await expect(answer).rejects.not.toBeInstanceOf(ChildCardNotWaitingError);
    expect(releaseSignInHold).not.toHaveBeenCalled();
  });

  it("resends a Claude child's files, context and send options after its Lead confirms sign-in", async () => {
    const { service, lead, chat, cards, events } = crew();
    const parent = await lead("Lead");
    const file = path.join(tmpRoot, "notes.txt");
    fs.writeFileSync(file, "Verify this attachment.");
    const message = {
      text: "Use the attached notes.", displayText: "Review notes",
      attachments: [{ type: "file" as const, path: file }],
      contextAttachments: [makeLinearIssueContextAttachment(makeLaneLinearIssue(), "manual")],
      metadata: { plainPrompt: true as const },
    };
    const saved = vi.spyOn(loginSources, "readClaudeFileLogin").mockResolvedValue({ source: "claude-credentials-file" });
    const keychain = vi.spyOn(loginSources, "probeClaudeKeychainLogin").mockResolvedValue("absent");
    vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "cloud-computer");
    let authenticated = false;
    const worker = {
      send: vi.fn().mockResolvedValue(undefined),
      stream: async function* () {
        yield { type: "system", subtype: "init", session_id: "sdk-worker", slash_commands: [] };
        if (!authenticated) yield { type: "assistant", error: "authentication_failed", message: { content: [{ type: "text", text: "Not logged in" }] } };
        else yield { type: "result", subtype: "success", is_error: false };
      },
      sessionId: "sdk-worker", close: vi.fn(), setPermissionMode: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue(worker);
    vi.mocked(claudeSdkResumeSessionCompat).mockReturnValue(worker);
    try {
      const sessionId = await chat("Worker", parent);
      await service.sendMessage({ sessionId, ...message, clientSendId: "original", interactionMode: "plan", reasoningEffort: "high" });
      await vi.waitFor(() => expect(cards(parent)).toMatchObject([{ providerMetadata: { claude_cloud_sign_in: { instanceId: "cloud-computer" } } }]));
      authenticated = true;
      // Prove the retry uses the send's own options, even if defaults changed.
      await service.updateSession({ sessionId, interactionMode: "default", reasoningEffort: "low" });
      await service.respondToInput({ sessionId: parent, itemId: cards(parent)[0]!.itemId!, decision: "accept", answers: { login: ["verified"] } });
      const messages = () => events.filter(entry => entry.sessionId === sessionId && entry.event.type === "user_message").map(entry => entry.event);
      await vi.waitFor(() => expect(events.some(entry =>
        entry.sessionId === sessionId && entry.event.type === "done" && entry.event.status === "completed",
      )).toBe(true));
      expect(messages()).toHaveLength(2);
      expect(messages()[1]).toMatchObject(message);
      await expect(service.getSessionSummary(sessionId)).resolves.toMatchObject({ interactionMode: "plan", reasoningEffort: "high" });
    } finally {
      saved.mockRestore();
      keychain.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("replays a remote Claude sign-in on an ordinary parent before and after the first card read", async () => {
    const { chat, cards } = crew();
    const parentSessionId = await chat("Manager");
    const childItemId = "cli-login:held";
    const itemId = mirroredChildCardItemId("child", childItemId);
    const request = claudeCloudSignInRequest("vm", { itemId });
    const restore = setExternalParentRouter({
      route: () => true,
      collectExternalChildPendingInputs: id => id === parentSessionId
        ? [{ parentSessionId, childSessionId: "child", childProjectRoot: "/away", childItemId, request }] : [],
    });
    try {
      expect(cards(parentSessionId)).toEqual([request]);
      expect(cards(parentSessionId)).toEqual([request]);
    } finally {
      restore();
    }
  });

  it("shows a nested card once at the Lead, takes only the person's answer, and closes it everywhere with the first one", async () => {
    const { service, chat, lead, cards, ask, told } = crew();
    const top = await lead("Lead");
    const middle = await chat("Middle", top);
    const deep = await chat("Deep", middle);
    const { itemId, answer } = await ask(deep);
    const id = mirroredChildCardItemId(deep, itemId);

    expect(cards(top)).toMatchObject([{ itemId: id, title: "Which target?", subagent: { key: deep, name: "Deep" } }]);
    expect(cards(middle)).toEqual([]);
    expect(told(top, id)).toEqual(["open"]);
    expect((await service.getSessionSummary(top))?.pendingInputItemId).toBe(id);
    expect((await service.getSessionSummary(middle))?.pendingInputItemId ?? null).toBeNull();

    await expect(service.approveToolUse({ sessionId: top, itemId: id, decision: "accept" })).rejects.toThrow(/person|user/i);
    expect(cards(deep)).toHaveLength(1);

    // Two windows answer at the same moment, one in the Lead and one in the chat itself.
    await Promise.allSettled([
      service.respondToInput({ sessionId: top, itemId: id, decision: "accept", answers: { target: "prod" } }),
      service.respondToInput({ sessionId: deep, itemId, decision: "accept", answers: { target: "staging" } }),
    ]);
    expect(await answer).toMatchObject({ decision: "accept", answers: { target: ["prod"] } });
    expect([cards(top), cards(deep)]).toEqual([[], []]);
    // The second answer only repeats the end, for a page that missed it.
    expect([...new Set(told(top, id))]).toEqual(["open", "accepted"]);
    await service.respondToInput({ sessionId: top, itemId: id, decision: "accept", answers: { target: "late" } }).catch(() => undefined);
    expect(told(deep, itemId).filter((step) => step !== "open")).toEqual(["accepted"]);
  });

  it("keeps a tracked CLI child's approval under its nearest Lead and never turns a late answer into a terminal key", async () => {
    const { service, sessionService, lead, chat, cards, ask } = crew();
    const top = await lead("Lead");
    const middle = await chat("Middle", top);
    const id = "terminal-worker";
    sessionService.create({ sessionId: id, laneId: "lane-1", toolType: "codex", title: "Worker" });
    Object.assign(sessionService.get(id)!, { orchestrationParentSessionId: middle, spawnKind: "subagent" });
    Object.assign(sessionService, { requestAttention: () => true });
    expect(() => service.setSpawnKind({ sessionId: id, spawnKind: "peer", expectedParentSessionId: top })).toThrow(/parent changed/);
    const { itemId, answer } = await ask(id);
    const mirrored = mirroredChildCardItemId(id, itemId);
    expect(cards(top)).toMatchObject([{ itemId: mirrored, subagent: { key: id }, providerMetadata: { cliChildCard: true } }]);
    expect(cards(middle)).toEqual([]);
    await expect(service.approveToolUse({ sessionId: top, itemId: mirrored, decision: "accept" })).rejects.toThrow(/person|user/i);
    await service.respondToInput({ sessionId: top, itemId: mirrored, decision: "accept", answers: { target: "prod" } });
    expect(await answer).toMatchObject({ decision: "accept", answers: { target: ["prod"] } });
    expect([cards(top), cards(id)]).toEqual([[], []]);
    await expect(service.respondToInput({ sessionId: id, itemId, decision: "accept" })).rejects.toThrow(/closed/);
  });

  it.each(["chat", "cli"])("lets a person answer a %s child's blocking question from its CLI manager", async (kind) => {
    const { service, sessionService, chat, cards, ask, told } = crew();
    const parent = "terminal-manager";
    sessionService.create({ sessionId: parent, laneId: "lane-1", toolType: "codex" });
    const child = kind === "chat" ? await chat("Worker", parent) : "terminal-worker";
    if (kind === "cli") {
      sessionService.create({ sessionId: child, laneId: "lane-1", toolType: "claude" });
      Object.assign(sessionService.get(child)!, { orchestrationParentSessionId: parent, spawnKind: "subagent" });
      Object.assign(sessionService, { requestAttention: () => true });
    }
    const { itemId, answer } = await ask(child);
    const mirrored = mirroredChildCardItemId(child, itemId);
    expect(cards(parent)).toMatchObject([{ itemId: mirrored, subagent: { key: child } }]);
    expect(told(parent, mirrored)).toEqual(["open"]);
    const response = { sessionId: parent, itemId: mirrored, decision: "accept", answers: { target: "dev" } } as const;
    await expect(service.approveToolUse(response)).rejects.toThrow(/person|user/i);
    await expect(service.respondToInput({ ...response, runtimeActor: { kind: "cto" } })).rejects.toThrow(/person|user/i);
    await service.respondToInput(response);
    expect(await answer).toMatchObject({ answers: { target: ["dev"] } });
    expect([cards(parent), cards(child)]).toEqual([[], []]);
    // A chat can replay the receipt. A closed CLI card has no waiter.
    if (kind === "cli") await expect(service.respondToInput(response)).rejects.toThrow(/no longer waiting/);
    else {
      await service.respondToInput(response);
      expect(told(child, itemId).filter((step) => step === "accepted")).toEqual(["accepted"]);
    }
  });

  it("restores a terminal wait in its manager without an update and only answers in the child's PTY", async () => {
    const { sessionService, service } = crew();
    const parent = "cli-manager";
    const child = "waiting-cli";
    for (const sessionId of [parent, child]) sessionService.create({ sessionId, laneId: "lane-1", toolType: "codex" });
    Object.assign(sessionService.get(child)!, {
      orchestrationParentSessionId: parent, spawnKind: "subagent",
      attentionRequestedAt: new Date().toISOString(), attentionSource: "cli_prompt",
    });
    service.forceDisposeAll();
    const writeBySessionId = vi.fn(() => true);
    const restored = createService({ sessionService, ptyService: { writeBySessionId, enrichSessions: (rows: unknown[]) => rows } }).service;
    const [jump] = restored.listPendingInputs({ sessionId: parent }).requests;
    expect(jump?.providerMetadata?.cliWaitSessionId).toBe(child);
    await expect(restored.respondToInput({ sessionId: parent, itemId: jump!.itemId!, decision: "accept" })).rejects.toThrow(/Open the child/);
    expect(writeBySessionId).not.toHaveBeenCalled();
    // Legacy callers omit the item id to answer the current terminal prompt.
    await restored.respondToInput({ sessionId: child, decision: "accept" } as Parameters<typeof restored.respondToInput>[0]);
    expect(writeBySessionId.mock.calls).toMatchObject([[child, "y", "host"]]);
    restored.forceDisposeAll();
  });

  it("moves an open card with the nearest Lead, and takes it down with the chat that asks", async () => {
    const { service, chat, lead, setLead, cards, ask, told } = crew();
    const top = await lead("Lead");
    const middle = await chat("Middle", top);
    const deep = await chat("Deep", middle);
    const { itemId, answer } = await ask(deep);
    const id = mirroredChildCardItemId(deep, itemId);

    await setLead(middle, true);
    expect([cards(top).length, cards(middle).length]).toEqual([0, 1]);
    expect(told(top, id)).toEqual(["open", "cancelled"]);
    expect(told(middle, id)).toEqual(["open"]);
    await setLead(middle, false);
    expect([cards(top).length, cards(middle).length]).toEqual([1, 0]);
    expect(told(middle, id)).toEqual(["open", "cancelled"]);

    // The chat between is taken out by the person: what is below it leaves with it.
    service.setParent({ sessionId: middle, parentSessionId: null });
    expect(cards(top)).toEqual([]);
    service.setParent({ sessionId: middle, parentSessionId: top });
    expect(cards(top).map((card) => card.itemId)).toEqual([id]);

    await service.deleteSession({ sessionId: deep });
    await answer.catch(() => undefined);
    expect(cards(top)).toEqual([]);
    expect(told(top, id).at(-1)).toBe("cancelled");
    await expect(service.respondToInput({ sessionId: top, itemId: id, decision: "accept" })).rejects.toThrow();
  });

  it("copies a peer's card to a Lead only, and nothing to a chat that is none", async () => {
    const { service, chat, lead, cards, ask } = crew();
    const top = await lead("Lead");
    const peer = await chat("Peer", top, "peer");
    const plain = await chat("Plain");
    const helper = await chat("Helper", plain);
    const plainPeer = await chat("Plain peer", plain, "peer");
    const asked = await Promise.all([peer, helper, plainPeer].map(async (id) => ({ id, ...(await ask(id)) })));

    expect(cards(top).map((card) => card.subagent?.key)).toEqual([peer]);
    expect(cards(plain)).toEqual([]);
    // Taken out of the Lead by the person: the card stays with its own chat.
    service.setParent({ sessionId: peer, parentSessionId: null });
    expect(cards(top)).toEqual([]);
    expect(cards(peer)).toHaveLength(1);
    await Promise.all(asked.map(({ id, itemId }) => service.respondToInput({ sessionId: id, itemId, decision: "cancel" })));
    await Promise.all(asked.map(({ answer }) => answer));
  });

  it("brings a card from a helper's helper on another computer to the Lead, and the answer back", async () => {
    const here = crew();
    const there = crew();
    const top = await here.lead("Lead");
    const middle = await here.chat("Middle", top);
    // The harness keeps one store for both: the other computer does not have these two.
    const rowThere = there.sessionService.get.bind(there.sessionService);
    there.sessionService.get = ((id: string) => (id === top || id === middle ? null : rowThere(id))) as typeof rowThere;
    let open: Extract<ExternalChildPendingInputEvent, { kind: "open" }>[] = [];
    const restore = setExternalParentRouter({
      route: () => true,
      externalChildCardParentIds: () => open.map((card) => card.parentSessionId),
      collectExternalChildPendingInputs: (parentId) => open.filter((card) => card.parentSessionId === parentId),
      mirrorChildPendingInput: (event) => {
        open = open.filter((card) => card.childItemId !== event.childItemId);
        if (event.kind === "open") open.push(event);
        here.service.receiveExternalChildPendingInput(event);
      },
      respondToExternalChildPendingInput: ({ childSessionId, childItemId, response }) =>
        there.service.respondToInput({ ...response, sessionId: childSessionId, itemId: childItemId }),
    });
    try {
      rememberExternalChat(middle, { scope: null, machineKey: "mac-lead", machineName: "Mac", permissionLevel: "full-auto" });
      const far = await there.chat("Far", middle);
      const deep = await there.chat("Deep", far);
      const { itemId, answer } = await there.ask(deep);
      const id = mirroredChildCardItemId(far, mirroredChildCardItemId(deep, itemId));

      expect(here.cards(top)).toMatchObject([{ itemId: id, subagent: { key: deep, name: "Deep" } }]);
      expect([here.cards(middle), there.cards(far)]).toEqual([[], []]);
      // The turn of the chat that passes it on says nothing about it.
      expect(open[0]?.childTurnId).toMatch(/^card:/);

      await here.service.respondToInput({ sessionId: top, itemId: id, decision: "accept", answers: { target: "prod" } });
      expect(await answer).toMatchObject({ decision: "accept", answers: { target: ["prod"] } });
      expect([here.cards(top), there.cards(deep), open]).toEqual([[], [], []]);
      expect(here.told(top, id)).toEqual(["open", "accepted"]);
    } finally {
      restore();
    }
  });

  it("keeps no copy in a chat that does not show the card, also after that chat was asked about it", async () => {
    const { service, chat, cards, told } = crew();
    rememberExternalChat("lead-far", { scope: null, machineKey: "mac-lead", machineName: "Mac", permissionLevel: "full-auto" });
    const middle = await chat("Middle", "lead-far");
    const scout = (await service.ensureIdentitySession({ identityKey: "cto", laneId: "lane-1" })).id;
    const itemId = mirroredChildCardItemId("deep-far", "item-1");
    let open: Extract<ExternalChildPendingInputEvent, { kind: "open" }>[] = [];
    const sent: Array<Pick<ExternalChildPendingInputEvent, "kind" | "parentSessionId" | "childSessionId" | "childItemId">> = [];
    const respond = vi.fn(async () => undefined);
    const restore = setExternalParentRouter({
      route: () => true,
      externalChildCardParentIds: () => open.map((card) => card.parentSessionId),
      collectExternalChildPendingInputs: (parentId) => open.filter((card) => card.parentSessionId === parentId),
      mirrorChildPendingInput: ({ kind, parentSessionId, childSessionId, childItemId }) => {
        sent.push({ kind, parentSessionId, childSessionId, childItemId });
      },
      respondToExternalChildPendingInput: respond,
    });
    try {
      const card: (typeof open)[number] = {
        kind: "open", parentSessionId: middle, childSessionId: "deep-far", childProjectRoot: "/far", childItemId: "item-1",
        eventKind: "tool_call", description: "Which target?",
        request: {
          requestId: itemId, itemId, source: "claude", kind: "approval", title: "Which target?", description: "Which target?",
          questions: [], allowsFreeform: false, blocking: true, canProceedWithoutAnswer: false, turnId: null,
        },
      };
      open = [card];
      expect(service.receiveExternalChildPendingInput(card)).toBe(true);
      expect(sent).toEqual([{ kind: "open", parentSessionId: "lead-far", childSessionId: middle, childItemId: itemId }]);
      // Its project was closed as the card came: opening it passes the card on, once.
      sent.length = 0;
      service.passOnWaitingChildCards();
      expect(sent).toEqual([{ kind: "open", parentSessionId: "lead-far", childSessionId: middle, childItemId: itemId }]);
      open = [card, { ...card, parentSessionId: "lead-far", childSessionId: middle, childItemId: itemId }];
      service.passOnWaitingChildCards();
      expect(sent).toHaveLength(1);
      open = [card];

      // Both ask the chat between about the card, as an answer from the Lead does.
      expect(service.isUserOnlyPendingInput({ sessionId: middle, itemId })).toBe(false);
      await expect(service.dismissPendingInput({ sessionId: middle, itemId })).rejects.toThrow();
      await service.respondToInput({ sessionId: middle, itemId, decision: "accept" });
      expect(respond).toHaveBeenCalledWith(expect.objectContaining({ childSessionId: "deep-far", childItemId: "item-1" }));
      // It never opened there, so nothing closes there.
      expect([cards(middle), told(middle, itemId)]).toEqual([[], []]);

      // The question ended while this project was closed: opening it brings nothing back, and a late answer goes nowhere.
      open = [];
      sent.length = 0;
      respond.mockClear();
      service.passOnWaitingChildCards();
      await expect(service.respondToInput({ sessionId: middle, itemId, decision: "accept" })).rejects.toThrow();
      expect([sent, respond.mock.calls, cards(middle)]).toEqual([[], [], []]);

      // A scout shows only its own subagents' cards, not a peer's.
      open = [{ ...card, parentSessionId: scout, fromPeer: true }];
      expect(service.receiveExternalChildPendingInput(open[0]!)).toBe(false);
      expect(service.isUserOnlyPendingInput({ sessionId: scout, itemId })).toBe(false);
      expect(cards(scout)).toEqual([]);
    } finally {
      restore();
    }
  });

  it("keeps the card at its Lead when the chat between is replaced and then deleted", async () => {
    const { service, chat, lead, cards, ask, told } = crew();
    const top = await lead("Lead");
    const first = await chat("First", top);
    const second = await chat("Second", top);
    const deep = await chat("Deep", first);
    const { itemId, answer } = await ask(deep);
    const id = mirroredChildCardItemId(deep, itemId);
    service.setParent({ sessionId: deep, parentSessionId: second });
    await service.deleteSession({ sessionId: first });
    expect(cards(top).map((card) => card.itemId)).toEqual([id]);
    expect(told(top, id)).toEqual(["open"]);
    await service.respondToInput({ sessionId: top, itemId: id, decision: "accept", answers: { target: "prod" } });
    expect(await answer).toMatchObject({ decision: "accept" });
    expect(told(top, id)).toEqual(["open", "accepted"]);
  });

  it("tells a parent elsewhere when the chat becomes a peer and a subagent again: a scout follows, a Lead keeps its one card", async () => {
    const { service, chat, lead, cards, ask, told } = crew();
    const top = await lead("Lead");
    const scout = (await service.ensureIdentitySession({ identityKey: "cto", laneId: "lane-1" })).id;
    const sent: ExternalChildPendingInputEvent[] = [];
    const restore = setExternalParentRouter({
      route: () => true,
      respondToExternalChildPendingInput: async () => undefined,
      mirrorChildPendingInput: (event) => { sent.push(event); },
    });
    try {
      rememberExternalChat("parent-far", { scope: null, machineKey: "mac-far", machineName: "Mac", permissionLevel: "full-auto" });
      const helper = await chat("Helper", "parent-far");
      const { itemId, answer } = await ask(helper);
      service.setSpawnKind({ sessionId: helper, spawnKind: "peer", actingAgentSessionId: "parent-far" });
      service.setSpawnKind({ sessionId: helper, spawnKind: "subagent", actingAgentSessionId: "parent-far" });
      expect(sent.map((event) => [event.kind, event.kind === "open" && event.fromPeer === true])).toEqual([["open", false], ["open", true], ["open", false]]);

      // The same three events, as a scout and a Lead on that side get them.
      const steps = (parentSessionId: string) => sent.map((event) => {
        service.receiveExternalChildPendingInput({ ...event, parentSessionId, childSessionId: "helper-far" });
        return cards(parentSessionId).length;
      });
      const id = mirroredChildCardItemId("helper-far", itemId);
      expect(steps(scout)).toEqual([1, 0, 1]);
      expect(told(scout, id)).toEqual(["open", "cancelled", "open"]);
      service.receiveExternalChildPendingInput({ kind: "resolved", parentSessionId: scout, childSessionId: "helper-far", childItemId: itemId, resolution: "cancelled" });
      expect(steps(top)).toEqual([1, 1, 1]);
      expect(told(top, id)).toEqual(["open"]);
      await service.respondToInput({ sessionId: helper, itemId, decision: "cancel" });
      await answer;
    } finally {
      restore();
    }
  });
});
