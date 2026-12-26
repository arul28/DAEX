import { describe, expect, it, vi } from "vitest";
import { runBotsRemoteCommand, type BotsSyncHost } from "./botRemoteCommands";

const HERE = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const RESTING = "bot_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const ELSEWHERE = "bot_cccccccccccccccccccccccccc";

function makeHost() {
  const subscribe = vi.fn(async (args: { subscriptionId: string; connectionId: string }) => ({ subscriptionId: args.subscriptionId, connectionId: args.connectionId }));
  const stop = vi.fn(async () => ({ stopped: true }));
  const runTool = vi.fn(async () => ({ ok: true }));
  const host: BotsSyncHost = {
    list: () => ({ bots: [], deleted: [], skipped: [] }),
    available: () => true,
    call: vi.fn(async () => null),
    writeRegistry: vi.fn(async () => undefined),
    chatTarget: (botId) => (botId === HERE || botId === RESTING ? { projectId: "daex-bots-scope" } : null),
    screen: (botId) => (botId === HERE ? { subscribe: subscribe as never, stop } : null),
    tools: async (botId) => (botId === HERE ? { chatSessionId: "scout-chat", run: runTool } : null),
    unsubscribeScreen: vi.fn(() => ({ ok: true })),
  };
  return { host, subscribe, stop, runTool };
}

const sink = (connectionId: string) => ({ connectionId, sendRecord: () => true, sendEnded: () => {}, pendingBytes: () => 0 });

describe("a scout's screen over sync", () => {
  it("streams only to the socket that asked, only to the person's own devices, and only a screen the scout has open", async () => {
    const { host, subscribe, stop } = makeHost();
    // The connection is the socket's, never one the payload names.
    await expect(runBotsRemoteCommand(host, "bots.screenSubscribe", { botId: HERE, subscriptionId: "s1", connectionId: "forged" }, { controller: true, macDesktopStream: sink("socket-1") }))
      .resolves.toMatchObject({ connectionId: "socket-1" });
    expect(subscribe).toHaveBeenCalledWith(expect.objectContaining({ subscriptionId: "s1", connectionId: "socket-1" }));
    await runBotsRemoteCommand(host, "bots.screenUnsubscribe", { subscriptionId: "s1", connectionId: "forged" }, { controller: true, macDesktopStream: sink("socket-2") });
    expect(host.unsubscribeScreen).toHaveBeenCalledWith("s1", "socket-2");

    // A lane-sharing guest's read-only connection, or a peer that is not the person's own device, never watches or stops one.
    for (const action of ["bots.screenSubscribe", "bots.screenStop"] as const) {
      for (const context of [{ readOnly: true, controller: true }, {}]) {
        await expect(runBotsRemoteCommand(host, action, { botId: HERE, subscriptionId: "s2" }, { ...context, macDesktopStream: sink("guest") }))
          .rejects.toThrow(/your own devices/);
      }
    }
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();

    // A scout with nothing open here, or living elsewhere, gets a sentence; no stream starts.
    await expect(runBotsRemoteCommand(host, "bots.screenSubscribe", { botId: RESTING, subscriptionId: "s3" }, { controller: true, macDesktopStream: sink("socket-1") }))
      .rejects.toThrow(/has no screen open/);
    await expect(runBotsRemoteCommand(host, "bots.screenStop", { botId: ELSEWHERE }, { controller: true })).rejects.toThrow(/doesn't live on this computer/);
    await expect(runBotsRemoteCommand(host, "bots.screenStop", { botId: HERE }, { controller: true })).resolves.toEqual({ stopped: true });
  });
});

describe("a scout's tools over sync", () => {
  it("runs only its tool commands, only for the person's own devices, and only on the scout the call names", async () => {
    const { host, runTool } = makeHost();
    const own = { controller: true, connectionId: "socket-1" };
    const call = (action: string, args: Record<string, unknown> = {}, botId = HERE) => ({ botId, action, args });

    // Whatever screen or chat the arguments name, it is the scout's own.
    await runBotsRemoteCommand(host, "bots.toolCall", call("macDesktop.input", { laneId: "lane-of-a-project", chatSessionId: "someone-else", x: 1, y: 2 }), own);
    expect(runTool).toHaveBeenCalledWith("macDesktop.input", { laneId: HERE, chatSessionId: "scout-chat", x: 1, y: 2 }, { connectionId: "socket-1", controller: true });

    // Control of a tab's live video is one device's: which one is the pairing's word, never the call's.
    await runBotsRemoteCommand(host, "bots.toolCall", { ...call("workTools.browserControlGrant", { tabId: "t", viewerId: "v", attachmentOwner: "forged" }), attachmentOwner: "forged" }, { ...own, attachmentOwner: "phone-1" });
    expect(runTool).toHaveBeenLastCalledWith("workTools.browserControlGrant", expect.anything(), { connectionId: "socket-1", attachmentOwner: "phone-1", controller: true });

    for (const context of [{ readOnly: true, controller: true }, {}]) {
      await expect(runBotsRemoteCommand(host, "bots.toolCall", call("macDesktop.input"), context)).rejects.toThrow(/your own devices/);
      await expect(runBotsRemoteCommand(host, "bots.toolCall", call("workTools.browserControlGrant", { tabId: "t", viewerId: "v" }), context)).rejects.toThrow(/your own devices/);
    }
    for (const action of ["chat.send", "bots.call", "files.writeText", "terminal.write", "toString", ""]) {
      await expect(runBotsRemoteCommand(host, "bots.toolCall", call(action), own)).rejects.toThrow(/isn't one of/);
    }
    await expect(runBotsRemoteCommand(host, "bots.toolCall", call("macDesktop.input", {}, ELSEWHERE), own)).rejects.toThrow(/doesn't live on this computer/);
    expect(runTool).toHaveBeenCalledTimes(2);
  });
});

describe("who may change a scout over sync", () => {
  it("lets the person's own device (the host's controller) write, and holds any other peer to reads and asks", async () => {
    const { host } = makeHost();
    const write = { part: "pins", value: { v: 1, ids: [] } };

    // A viewer peer (no host-derived controller): reads and asks reach the host as another machine, never as the person.
    await runBotsRemoteCommand(host, "bots.call", { botId: HERE, method: "getState" }, {});
    await runBotsRemoteCommand(host, "bots.call", { botId: HERE, method: "ask", args: { text: "hi" } }, {});
    expect(host.call).toHaveBeenCalledTimes(2);
    expect(host.call).toHaveBeenLastCalledWith(expect.anything(), { role: "cto", userClient: false, remoteBrain: true });
    for (const method of ["chat.delete", "chat.approve", "chat.send"]) {
      await expect(runBotsRemoteCommand(host, "bots.call", { botId: HERE, method }, {})).rejects.toThrow(/only read/);
    }
    await expect(runBotsRemoteCommand(host, "bots.registryWrite", { write }, {})).rejects.toThrow(/can't change/);
    expect(host.call).toHaveBeenCalledTimes(2);
    expect(host.writeRegistry).not.toHaveBeenCalled();

    // The person's phone or browser: the same calls go through as the person.
    await runBotsRemoteCommand(host, "bots.call", { botId: HERE, method: "chat.delete" }, { controller: true });
    expect(host.call).toHaveBeenLastCalledWith(expect.anything(), { role: "cto", userClient: true, remoteBrain: false });
    await expect(runBotsRemoteCommand(host, "bots.registryWrite", { write }, { controller: true })).resolves.toEqual({ ok: true });
    expect(host.writeRegistry).toHaveBeenCalledTimes(1);
  });
});
