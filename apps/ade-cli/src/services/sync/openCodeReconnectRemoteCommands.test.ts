import { describe, expect, it, vi } from "vitest";
import { createBrainRoutedCommandHandler } from "./brainRoutedCommands";
import { createSyncRemoteCommandService, isLiveSessionCommand } from "./syncRemoteCommandService";

function createHost() {
  const updateAgentCliSession = vi.fn(async () => ({ id: "cli" }));
  const updateSession = vi.fn(async () => ({ id: "old" }));
  const handoffSession = vi.fn(async () => ({ session: { id: "fork" } }));
  const personalChatCall = vi.fn();
  const botCall = vi.fn();
  const service = createSyncRemoteCommandService({
    agentChatService: { updateAgentCliSession, updateSession, handoffSession },
    personalChatScope: { call: personalChatCall },
    bots: () => ({ call: botCall }),
    logger: { debug: vi.fn(), warn: vi.fn() },
  } as unknown as Parameters<typeof createSyncRemoteCommandService>[0]);
  return { service, updateAgentCliSession, updateSession, handoffSession, personalChatCall, botCall };
}

describe("OpenCode reconnect over sync", () => {
  it.each([
    { action: "chat.updateSession", source: "opencode", previousKeyVersion: null },
    { action: "chat.handoff", source: "opencode-go", previousKeyVersion: "prior" },
  ])("accepts a live controller's payer choice only once for $action", async ({ action, source, previousKeyVersion }) => {
    const { service, updateAgentCliSession, updateSession, handoffSession } = createHost();
    const controller = { controller: true, attachmentOwner: "phone" };
    const id = "api:12345678-1234-4123-8123-123456789abc";
    const keyVersion = "revision:+/=_~.1-";
    const fork = action === "chat.handoff";
    const modelId = `opencode/${source}/provider%2Fmodel`;
    const target = fork ? { sourceSessionId: "old", targetModelId: modelId, mode: "fork" } : { sessionId: "old", modelId };
    const openCodeReconnect = {
      openCodeSelection: { source, id, keyVersion }, connectionKeyVersion: keyVersion, previousKeyVersion,
    };
    const args = { ...target, openCodeReconnect };
    const command = { action, args, commandId: action };
    expect(isLiveSessionCommand(action)).toBe(true);
    expect(isLiveSessionCommand(action, target)).toBe(false);
    expect(isLiveSessionCommand(action, args)).toBe(true);
    await expect(service.execute(command)).rejects.toThrow();
    await expect(service.execute(command, { ...controller, readOnly: true })).rejects.toThrow();
    await expect(service.execute(command, { ...controller, signal: AbortSignal.abort() })).rejects.toThrow();
    await expect(service.execute(command, { ...controller, author: { kind: "guest", userId: "guest", name: "Guest" } })).rejects.toThrow();
    const first = service.execute(command, controller);
    await expect(service.execute(command, controller)).rejects.toThrow();
    await first;
    await expect(service.execute(command, controller)).rejects.toThrow();
    expect(fork ? handoffSession : updateSession).toHaveBeenCalledWith(args);
    expect(fork ? handoffSession : updateSession).toHaveBeenCalledOnce();
    expect(fork ? updateSession : handoffSession).not.toHaveBeenCalled();
    expect(updateAgentCliSession).not.toHaveBeenCalled();
  });

  it.each(["chat.updateSession", "chat.handoff"])("replays only ordinary %s replies through the brain", async (action) => {
    const { service } = createHost();
    const execute = vi.fn(service.execute);
    const results: unknown[] = [];
    const ingress = createBrainRoutedCommandHandler({
      router: {
        resolveProjectId: () => "project", listDescriptors: async () => [],
        getDescriptor: async (_, name) => service.getDescriptor(name), execute,
      },
      send: (_, type, payload) => {
        if (type === "command_result") results.push(payload);
        return true;
      },
      onRosterDirty: () => {},
    });
    const peer = { ws: {} as never, metadata: { deviceId: "phone" } as never, pairingRecord: { peerDeviceType: "phone" } as never };
    const modelId = "opencode/opencode/model";
    const target = action === "chat.handoff" ? { sourceSessionId: "old", targetModelId: modelId, mode: "fork" } : { sessionId: "old", modelId };
    const retry = async (commandId: string, args: Record<string, unknown>) => {
      const payload = { commandId, args, action, projectId: "project" };
      for (const request of ["first", "duplicate"]) await ingress.handle(peer, request, payload, null, () => true);
    };
    // Handoffs require a live request. Ordinary replies can still be replayed on duplicate delivery.
    expect(service.getPolicy(action)?.queueable).toBe(action === "chat.updateSession");
    await retry("ordinary", action === "chat.updateSession" ? { ...target, reasoningEffort: "high" } : target);
    expect(execute).toHaveBeenCalledOnce();
    expect(results).toMatchObject([{ ok: true }, { ok: true }]);
    await retry("reconnect", { ...target, openCodeReconnect: {
      openCodeSelection: { source: "opencode", id: "api:12345678-1234-4123-8123-123456789abc", keyVersion: "v2" },
      connectionKeyVersion: "v2", previousKeyVersion: null,
    } });
    // A duplicate must reach the one-use check, never a cached success.
    expect(results.slice(2)).toMatchObject([{ ok: true }, { ok: false }]);
  });

  it("refuses malformed or mixed reconnects before any ordinary update or handoff", async () => {
    const { service, updateAgentCliSession, updateSession, handoffSession, personalChatCall, botCall } = createHost();
    const modelId = "opencode/opencode/model";
    const selection = { source: "opencode", id: "api:12345678-1234-4123-8123-123456789abc", keyVersion: "v2" };
    const choice = { openCodeSelection: selection, connectionKeyVersion: "v2", previousKeyVersion: null };
    const update = { sessionId: "old", modelId, openCodeReconnect: choice };
    const fork = { sourceSessionId: "old", targetModelId: modelId, mode: "fork", openCodeReconnect: choice };
    let request = 0;
    const reject = (action: string, args: Record<string, unknown>) =>
      expect(service.execute({ action, args, commandId: String(++request) }, { controller: true })).rejects.toThrow();
    for (const openCodeReconnect of [
      null, [], {}, { openCodeSelection: selection, connectionKeyVersion: "v2" },
      { ...choice, previousKeyVersion: " " }, { ...choice, previousKeyVersion: "x".repeat(257) },
      { ...choice, connectionKeyVersion: "v1" }, { ...choice, key: "private" },
      { ...choice, openCodeSelection: { ...selection, id: "api:" + selection.id.slice(4).toUpperCase() } },
      { ...choice, openCodeSelection: { ...selection, id: "account:local" } },
      { ...choice, openCodeSelection: { ...selection, source: "opencode-go" } },
      { ...choice, openCodeSelection: { ...selection, source: "openai" } },
      { ...choice, openCodeSelection: { ...selection, keyVersion: "v2 " }, connectionKeyVersion: "v2 " },
      { ...choice, openCodeSelection: { ...selection, token: "private" } },
    ]) {
      await reject("chat.updateSession", { ...update, openCodeReconnect });
      await reject("chat.handoff", { ...fork, openCodeReconnect });
    }
    for (const payer of [{ presetId: "other" }, { cloudApiKey: "codex" }, { openCodeSelection: selection }, { model: "legacy" }]) {
      await reject("chat.updateSession", { ...update, ...payer });
      await reject("chat.handoff", { ...fork, ...payer });
    }
    for (const bad of ["", " ", "model", "opencode/opencode/big-pickle", "opencode/opencode/a/b"]) {
      await reject("chat.updateSession", { ...update, modelId: bad });
      await reject("chat.handoff", { ...fork, targetModelId: bad });
    }
    await reject("chat.handoff", { ...fork, mode: "brief" });
    await reject("chat.handoff", { sourceSessionId: "old", targetModelId: modelId, openCodeReconnect: choice });
    await reject("chat.handoff", { ...fork, sourceSessionId: "  " });
    await reject("chat.updateSession", { ...update, sessionId: "  " });
    await reject("chat.updateSession", { sessionId: "old", openCodeReconnect: choice });
    await reject("personalChats.updateSession", update);
    await reject("bots.call", { method: "chat.updateSession", args: update });
    expect(isLiveSessionCommand("personalChats.updateSession", update)).toBe(true);
    expect(isLiveSessionCommand("bots.call", { method: "chat.updateSession", args: update })).toBe(true);
    expect(isLiveSessionCommand("bots.call", { method: "chat.updateSession", args: { modelId } })).toBe(false);
    expect(botCall).not.toHaveBeenCalled();
    expect(updateAgentCliSession).not.toHaveBeenCalled();
    expect(updateSession).not.toHaveBeenCalled();
    expect(handoffSession).not.toHaveBeenCalled();
    expect(personalChatCall).not.toHaveBeenCalled();
  });
});
