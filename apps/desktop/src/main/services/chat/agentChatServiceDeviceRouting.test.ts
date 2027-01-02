import { expect, it, vi } from "vitest";
import { createService } from "./agentChatService.testHarness";
import { createDevicePicks } from "../devicePicks/devicePickRuntime";

const studio = { kind: "machine" as const, machineKey: "a".repeat(32), machineName: "Studio" };

async function conversation() {
  const first = createService();
  const create = () => first.service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
  const main = (await create()).id;
  const helper = (await create()).id;
  const bind = (chats: typeof first.service) => createDevicePicks({
    projectId: "device-restart", db: null, chats, requestChatInput: null,
    session: (id) => ({ toolType: "codex-chat", laneId: "lane-1", orchestrationParentSessionId: id === helper ? main : null }),
    accountSettings: null, selfKey: () => null,
    computers: async () => [], cloudStatus: async () => null, ownCloud: async () => ({ linux: null, mac: null }),
    androidHere: async () => null, iphonePlaces: async () => [], analytics: null, warn: () => {},
  });
  const restart = () => {
    const chats = createService({ sessionService: first.sessionService, laneService: first.laneService }).service;
    return { chats, picks: bind(chats) };
  };
  return { main, helper, chats: first.service, picks: bind(first.service), restart };
}

it("retires a persisted automatic route when switching to here with no previous explicit source", async () => {
  const { main, chats, picks, restart } = await conversation();
  const target = { chatSessionId: main, kind: "ios" as const, laneId: "lane-1" };
  picks.noteUse(target, { place: `machine:${studio.machineKey}`, label: "Studio", scope: null });
  await vi.waitFor(() => expect(chats.getDevicePickLine(main, "ios")).toBeTruthy());
  expect(restart().picks.lastAutomaticPeer(target)?.label).toBe("Studio");
  await restart().chats.setDeviceSource({ sessionId: main, kind: "ios", source: { kind: "here" } });
  expect(restart().picks.lastAutomaticPeer(target)).toBeNull();
});

it("rejects conflicting helper switches without storing a hidden fallback", async () => {
  const { main, helper, chats } = await conversation();
  await chats.setDeviceSource({ sessionId: main, kind: "ios", source: studio });
  expect(chats.getDeviceSources({ sessionId: helper }).sources.ios).toMatchObject(studio);
  await expect(chats.setDeviceSource({ sessionId: helper, kind: "ios", source: { kind: "cloud" } })).rejects.toThrow(/parent chat/);
  await chats.setDeviceSource({ sessionId: main, kind: "ios", source: { kind: "here" } });
  expect(chats.getDeviceSources({ sessionId: helper }).sources.ios).toBeUndefined();
});

it("keeps agent-selected routes separate from permission across restarts", async () => {
  const { main, helper, chats, restart } = await conversation();
  await chats.setDeviceSource({ sessionId: main, kind: "ios", source: studio });
  const after = restart();
  expect(after.chats.getDeviceSources({ sessionId: helper }).sources.ios).toMatchObject(studio);
  expect(after.picks.approvedPeers({ chatSessionId: helper, laneId: "lane-1", kind: "ios" })).toEqual([]);
});
