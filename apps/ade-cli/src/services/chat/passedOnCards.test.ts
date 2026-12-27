import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureExternalChatStore } from "../../../../desktop/src/main/services/chat/externalChats";
import { mirroredChildCardItemId } from "../../../../desktop/src/main/services/chat/scoutMirroredChildCards";
import { createCloudLaunchParents } from "./cloudLaunchParents";
import { createCrossScopeChats, type CrossScopeChatsDeps } from "./crossScopeChats";

const dirs: string[] = [];
afterEach(() => {
  configureExternalChatStore(null);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A chat on DAEX Cloud passes on the card of a chat it started there; both are known here only through it. */
describe("a card passed on by a chat on another computer", () => {
  it("outlives that chat's own turn, says nothing about its work, and goes with its computer", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-passed-on-"));
    dirs.push(stateDir);
    configureExternalChatStore(path.join(stateDir, "external-chats.json"));
    const receive = vi.fn(() => true);
    const runtime = {
      agentChatService: {
        permissionLevelOf: (id: string) => (id === "lead" ? "full-auto" : null),
        deliverExternalChildCompletion: vi.fn(async () => "delivered"),
        noteExternalParentUnreachable: vi.fn(),
        receiveExternalChildPendingInput: receive,
      },
    } as never;
    const chats = createCrossScopeChats({
      projectRegistry: { list: () => [{ projectId: "proj", rootPath: "/projects/a" }] },
      scopeRegistry: { get: async () => ({ runtime }), getIfBooted: () => Promise.resolve({ runtime }), isOpenBlocked: () => false },
      personalChatScope: null, botsScope: null, deliverRemote: null, deliverRemoteCard: null, callRemote: null, cancelCloudLaunch: null,
      stateDir,
    } as CrossScopeChatsDeps);
    chats.recordRemoteChild({
      parentChatSessionId: "lead", parentScope: { kind: "project", projectId: "proj" }, childSessionId: "helper",
      machineKey: "mk", machineName: "Cloud", wakeToken: "tok", cloud: true,
    });
    const report = (childTurnId: string) => chats.acceptRemoteWake({
      parentChatSessionId: "lead", wakeToken: "tok",
      wake: {
        childSessionId: "helper", childTitle: "Helper", childProvider: "claude", spawnKind: "subagent", resultStatus: "completed",
        wakeText: "done", spawnCompletion: { childSessionId: "helper", childTurnId, status: "completed" },
      },
    });
    const ask = (childItemId: string, childTurnId: string) => chats.acceptRemoteWake({
      parentChatSessionId: "lead", wakeToken: "tok", fromMachineKey: "mk",
      card: {
        kind: "open", childSessionId: "helper", childItemId, childTurnId, eventKind: "tool_call", description: "Which target?",
        request: { requestId: "r", source: "claude", kind: "approval", blocking: true, questions: [] },
      },
    });
    const open = () => chats.router.collectExternalChildPendingInputs?.("lead").map((card) => card.childItemId);

    const passedOn = mirroredChildCardItemId("deep", "item-2");
    expect(await ask("item-1", "turn-1")).toBe("delivered");
    expect(await ask(passedOn, `card:${passedOn}`)).toBe("delivered");
    expect(open()).toEqual(["item-1", passedOn]);

    await report("turn-1");
    expect(open()).toEqual([passedOn]);
    // Its own work is done, and the card of the other chat does not count as its work.
    await ask(passedOn, `card:${passedOn}`);
    expect(chats.countActiveRemoteChildren("lead")).toBe(0);

    receive.mockClear();
    const parents = createCloudLaunchParents({
      chats,
      thisMachine: async () => null,
      launchStatus: async () => ({ laneName: "Lane", updatedAt: "2026-12-27T00:00:00.000Z", computerDeletedBy: "person" }) as never,
    });
    await parents.checkLostComputers();
    expect(open()).toEqual([]);
    await vi.waitFor(() => expect(receive).toHaveBeenCalledWith(expect.objectContaining({
      kind: "resolved", parentSessionId: "lead", childSessionId: "helper", childItemId: passedOn, resolution: "cancelled",
    })));
    chats.stop();
  });
});
