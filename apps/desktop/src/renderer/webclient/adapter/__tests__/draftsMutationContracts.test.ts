import { describe, expect, it, vi } from "vitest";
import type { DraftEntry, OpenProjectBinding } from "../../../../shared/types";
import type { SyncRemoteCommandDescriptor } from "../../../../shared/types/sync";
import type { AdeSyncClient } from "../../sync";
import { createAgentChatNamespace } from "../agentChat";
import { CommandCaller } from "../infra/commandCaller";
import { EventBus } from "../infra/eventBus";
import { TerminalRegistry } from "../infra/registries";
import type { AdapterEvents, AdapterInfra } from "../types";

const TEST_PIN: OpenProjectBinding = {
  kind: "remote",
  key: "remote:env-1:project-1",
  targetId: "env-1",
  runtimeName: "Machine 1",
  projectId: "project-1",
  rootPath: "/repo",
  displayName: "Repo",
};

const SAMPLE_DRAFT: DraftEntry = {
  id: "draft-img-1",
  text: "check screenshot",
  attachments: [{ path: "/repo/.daex/attachments/a.png", type: "image" }],
  attachmentCount: 1,
  attachmentsAvailable: true,
  provider: null,
  modelId: null,
  createdAt: "2026-07-20T00:00:00.000Z",
};

function makeDescriptors(actions: string[]): SyncRemoteCommandDescriptor[] {
  return actions.map((action) => ({
    action,
    scope: "project",
    policy: { viewerAllowed: true },
  }));
}

function createFixture(actions: string[]) {
  let descriptors = makeDescriptors(actions);
  const sendCommand = vi.fn(async (_action: string, _args?: Record<string, unknown>) => null as unknown);
  const client = {
    getStatus: () => ({ selectedEnvId: "env-1", state: "connected", readiness: "ready", activeProjectId: "project-1" }),
    getCommandDescriptors: () => descriptors,
    sendCommand,
    subscribeChat: () => () => {},
    onChatEvent: () => () => {},
    onActiveProjectChanged: () => () => {},
  } as unknown as AdeSyncClient;
  const state = {
    getProjectId: () => "project-1",
    getBoundProjectId: () => "project-1",
    getProject: () => null,
  } as unknown as AdapterInfra["state"];
  const commands = new CommandCaller(client, state);
  const events = new EventBus<AdapterEvents>();
  const infra: AdapterInfra = {
    client,
    commands,
    events,
    state,
    localState: {} as AdapterInfra["localState"],
    terminalRegistry: new TerminalRegistry(),
    addDispose: () => {},
  };
  const agentChat = createAgentChatNamespace(infra);
  if (!agentChat.drafts) throw new Error("Expected agentChat.drafts namespace.");
  return {
    drafts: agentChat.drafts,
    sendCommand,
    setDescriptors: (next: string[]) => { descriptors = makeDescriptors(next); },
  };
}

describe("webclient agentChat drafts mutation contracts", () => {
  it("does not coalesce concurrent drafts.claim calls so single-claim semantics hold", async () => {
    const { drafts, sendCommand } = createFixture(["chat.claimDraft"]);
    let calls = 0;
    sendCommand.mockImplementation(async (action) => {
      if (action === "chat.claimDraft") {
        calls += 1;
        return calls === 1 ? SAMPLE_DRAFT : null;
      }
      return null;
    });

    const [first, second] = await Promise.all([
      drafts.claim({ id: SAMPLE_DRAFT.id }, TEST_PIN),
      drafts.claim({ id: SAMPLE_DRAFT.id }, TEST_PIN),
    ]);

    expect([first, second]).toEqual([SAMPLE_DRAFT, null]);
    expect(calls).toBe(2);
  });

  it("requires a host reply for drafts.list and never replays a cached claim while offline", async () => {
    const { drafts, sendCommand, setDescriptors } = createFixture(["chat.listDrafts", "chat.claimDraft"]);
    sendCommand.mockImplementation(async (action) => {
      if (action === "chat.listDrafts") return [SAMPLE_DRAFT];
      if (action === "chat.claimDraft") return SAMPLE_DRAFT;
      return null;
    });

    await expect(drafts.list(TEST_PIN)).resolves.toEqual([SAMPLE_DRAFT]);
    await expect(drafts.claim({ id: SAMPLE_DRAFT.id }, TEST_PIN)).resolves.toEqual(SAMPLE_DRAFT);

    const offline = Object.assign(new Error("Connection lost."), { code: "disconnected" });
    sendCommand.mockRejectedValue(offline);

    await expect(drafts.list(TEST_PIN)).rejects.toThrow("Connection lost.");
    await expect(drafts.claim({ id: SAMPLE_DRAFT.id }, TEST_PIN)).rejects.toThrow("Connection lost.");
    setDescriptors([]);
    await expect(drafts.list(TEST_PIN)).rejects.toThrow(/chat\.listDrafts/);
    setDescriptors(["chat.listDrafts"]);
    sendCommand.mockResolvedValueOnce(null).mockResolvedValueOnce([]);
    await expect(drafts.list(TEST_PIN)).rejects.toThrow(/Invalid draft list/);
    await expect(drafts.list(TEST_PIN)).resolves.toEqual([]);
  });

  it("rejects drafts.claim and drafts.update on hosts that do not advertise them", async () => {
    const { drafts, setDescriptors } = createFixture(["chat.listDrafts"]);
    setDescriptors(["chat.listDrafts"]);

    await expect(drafts.claim({ id: SAMPLE_DRAFT.id }, TEST_PIN)).rejects.toThrow(/chat\.claimDraft/);
    await expect(drafts.update({ id: SAMPLE_DRAFT.id, text: "edited" }, TEST_PIN))
      .rejects.toThrow(/chat\.updateDraft/);
  });
});
