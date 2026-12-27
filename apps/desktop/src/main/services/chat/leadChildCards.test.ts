import { describe, expect, it, vi } from "vitest";
import { type AgentChatEventEnvelope, claudeSdkCreateSessionCompat, createService } from "./agentChatService.testHarness";
import { createDefaultLeadConfig } from "../../../shared/lead";
import type { AgentChatSpawnKind } from "../../../shared/types";
import {
  rememberExternalChat,
  setExternalParentRouter,
  type ExternalChildPendingInputEvent,
} from "./externalChats";
import { mirroredChildCardItemId } from "./scoutMirroredChildCards";

/**
 * A card of any chat under a Lead shows once, at the nearest Lead, and closes
 * everywhere with the first answer.
 */
describe("cards of a Lead's crew", () => {
  function crew() {
    vi.mocked(claudeSdkCreateSessionCompat).mockImplementation(() => ({
      send: vi.fn().mockResolvedValue(undefined),
      stream: vi.fn(async function* () { return; }),
      close: vi.fn(),
      sessionId: "sdk-crew",
      setPermissionMode: vi.fn().mockResolvedValue(undefined),
    }) as never);
    const events: AgentChatEventEnvelope[] = [];
    const { service, sessionService } = createService({ onEvent: (env: AgentChatEventEnvelope) => events.push(env) });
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
});
