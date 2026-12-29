import { describe, expect, it, vi } from "vitest";
import type { DraftEntry, DraftScheduleInput, DraftUpdateArgs } from "../../../shared/types";
import type { SyncRemoteCommandDescriptor } from "../../../shared/types/sync";
import type { AdeSyncClient } from "../../webclient/sync";
import { createAgentChatNamespace } from "../../webclient/adapter/agentChat";
import { CommandCaller, UnsupportedRemoteCommandError } from "../../webclient/adapter/infra/commandCaller";
import { EventBus } from "../../webclient/adapter/infra/eventBus";
import { createProjectState } from "../../webclient/adapter/infra/projectState";
import { TerminalRegistry } from "../../webclient/adapter/infra/registries";
import type { AdapterEvents, AdapterInfra } from "../../webclient/adapter/types";
import {
  draftVersionGuard,
  formatDraftActionError,
  rescheduleDraftWithGuards,
} from "./draftUpdateGuard";

const PIN = {
  kind: "remote",
  key: "remote:env-1:project-1",
  targetId: "env-1",
  runtimeName: "Mac Studio",
  projectId: "project-1",
  rootPath: "/repo",
  displayName: "repo",
} as const;

function makeDraft(overrides: Partial<DraftEntry> = {}): DraftEntry {
  return {
    id: "draft-1",
    text: "Ship at 9:00",
    provider: "codex",
    modelId: "openai/gpt-5.4",
    createdAt: "2026-12-29T08:50:00.000Z",
    updatedAt: "2026-12-29T08:58:00.000Z",
    kind: "scheduled",
    status: "scheduled",
    scheduledAt: "2026-12-29T09:00:00.000Z",
    targetKind: "existing",
    targetSessionId: "chat-1",
    ...overrides,
  };
}

function makeSchedule(scheduledAt = "2026-12-29T09:30:00.000Z"): DraftScheduleInput {
  return {
    scheduledAt,
    targetKind: "existing",
    targetSessionId: "chat-1",
    deliveryPolicy: "wait",
  };
}

function webAgentChatFixture(sendCommand: AdeSyncClient["sendCommand"]) {
  const descriptors: SyncRemoteCommandDescriptor[] = [
    { action: "chat.listDrafts", scope: "project", policy: { viewerAllowed: true } },
    { action: "chat.updateDraft", scope: "project", policy: { viewerAllowed: true } },
  ];
  const client = {
    getStatus: () => ({ selectedEnvId: "env-1", activeProjectId: "project-1", state: "connected" }),
    getCommandDescriptors: () => descriptors,
    sendCommand,
    onProjectCatalog: () => () => {},
    onChatEvent: () => () => {},
    onActiveProjectChanged: () => () => {},
    subscribeChat: () => () => {},
    hasChatSubscription: () => false,
  } as unknown as AdeSyncClient;
  const state = createProjectState(client);
  state.bindProject({ rootPath: "/repo", displayName: "repo", baseRef: "main" }, "project-1");
  const commands = new CommandCaller(client, state);
  const events = new EventBus<AdapterEvents>();
  const infra = {
    client,
    commands,
    events,
    state,
    localState: {} as AdapterInfra["localState"],
    terminalRegistry: new TerminalRegistry(),
    addDispose: () => {},
  } as unknown as AdapterInfra;
  return createAgentChatNamespace(infra);
}

describe("draftUpdateGuard and webclient drafts.update seam", () => {
  it("blocks stale reschedule against an old host before calling updateDraft when row became sent, sending, or edited", async () => {
    const opened = makeDraft();
    const expected = draftVersionGuard(opened);

    for (const [label, latestRow, pattern] of [
      ["sent", makeDraft({ status: "sent", firedAt: "2026-12-29T09:00:00.000Z", updatedAt: "2026-12-29T09:00:01.000Z" }), /already sent/i],
      ["sending", makeDraft({ status: "sending", updatedAt: "2026-12-29T09:00:00.000Z" }), /currently being sent/i],
      ["edited by second editor", makeDraft({ text: "Edited elsewhere", updatedAt: "2026-12-29T08:59:00.000Z" }), /updated elsewhere/i],
    ] as const) {
      const updateDraft = vi.fn(async (payload: DraftUpdateArgs) => makeDraft({ id: payload.id }));
      await expect(rescheduleDraftWithGuards({
        entryId: opened.id,
        expected,
        schedule: makeSchedule(),
        listDrafts: async () => [latestRow],
        updateDraft,
      }), label).rejects.toThrow(pattern);
      // An older host would ignore expectedUpdatedAt/expectedStatus; stopping
      // pre-submit ensures updateDraft is never issued at all.
      expect(updateDraft).not.toHaveBeenCalled();
    }
  });

  it("allows normal reschedule and explicit intentional reschedule of an already-sent row with version guards", async () => {
    for (const opened of [
      makeDraft({ status: "scheduled", updatedAt: "2026-12-29T08:58:00.000Z" }),
      makeDraft({ status: "sent", firedAt: "2026-12-29T09:00:00.000Z", updatedAt: "2026-12-29T09:00:01.000Z" }),
      makeDraft({ status: "missed", updatedAt: "2026-12-29T09:01:00.000Z" }),
      makeDraft({ kind: undefined, status: undefined, updatedAt: undefined }),
    ]) {
      const expected = draftVersionGuard(opened);
      const updatedEntry = makeDraft({ status: "scheduled", updatedAt: "2026-12-29T09:05:00.000Z" });
      const updateDraft = vi.fn(async () => updatedEntry);

      const result = await rescheduleDraftWithGuards({
        entryId: opened.id,
        expected,
        schedule: makeSchedule(),
        listDrafts: async () => [opened],
        updateDraft,
      });

      expect(result).toEqual({ status: "updated", entry: updatedEntry });
      expect(updateDraft).toHaveBeenCalledWith(expect.objectContaining({
        id: opened.id,
        expectedUpdatedAt: opened.updatedAt ?? opened.createdAt,
        expectedStatus: opened.status ?? "draft",
      }));
    }
  });

  it("aborts without calling updateDraft when ownership or authorization changes during the pre-submit check", async () => {
    let authorized = true;
    const updateDraft = vi.fn(async () => makeDraft());
    const result = await rescheduleDraftWithGuards({
      entryId: "draft-1",
      expected: draftVersionGuard(makeDraft()),
      schedule: makeSchedule(),
      listDrafts: async () => {
        authorized = false;
        return [makeDraft()];
      },
      updateDraft,
      isStillAuthorized: () => authorized,
    });

    expect(result).toEqual({ status: "superseded" });
    expect(updateDraft).not.toHaveBeenCalled();
  });

  it("fails closed on pre-submit list transport errors while falling back to updateDraft when listDrafts is unsupported", async () => {
    const updateDraft = vi.fn(async () => makeDraft());
    await expect(rescheduleDraftWithGuards({
      entryId: "draft-1",
      expected: draftVersionGuard(makeDraft()),
      schedule: makeSchedule(),
      listDrafts: async () => {
        throw new Error("Host unavailable");
      },
      updateDraft,
    })).rejects.toThrow("Host unavailable");
    expect(updateDraft).not.toHaveBeenCalled();

    const fallbackResult = await rescheduleDraftWithGuards({
      entryId: "draft-1",
      expected: draftVersionGuard(makeDraft()),
      schedule: makeSchedule(),
      listDrafts: async () => {
        throw new UnsupportedRemoteCommandError("chat.listDrafts");
      },
      updateDraft,
    });
    expect(fallbackResult.status).toBe("updated");
    expect(updateDraft).toHaveBeenCalledTimes(1);
  });

  it("propagates host command_rejected conflict errors from webclient agentChat.drafts.update instead of returning null", async () => {
    const sendCommand = vi.fn(async (action: string) => {
      if (action === "chat.updateDraft") {
        const rejection = Object.assign(
          new Error("This draft was already sent. Refresh drafts before scheduling it again."),
          { code: "command_rejected" },
        );
        throw rejection;
      }
      return [];
    }) as unknown as AdeSyncClient["sendCommand"];

    const agentChat = webAgentChatFixture(sendCommand);
    await expect(agentChat.drafts!.update({
      id: "draft-1",
      schedule: makeSchedule(),
      expectedUpdatedAt: "2026-12-29T08:58:00.000Z",
      expectedStatus: "scheduled",
    }, PIN)).rejects.toThrow(/already sent/i);
  });

  it("forwards version guards on webclient agentChat.drafts.update and strips IPC wrapper prefixes for display", async () => {
    const saved = makeDraft({ text: "Updated text", updatedAt: "2026-12-29T08:59:00.000Z" });
    const sendCommand = vi.fn(async (_action: string, args: Record<string, unknown>) => {
      expect(args).toMatchObject({
        id: "draft-1",
        text: "Updated text",
        expectedUpdatedAt: "2026-12-29T08:58:00.000Z",
        expectedStatus: "scheduled",
      });
      return saved;
    }) as unknown as AdeSyncClient["sendCommand"];

    const agentChat = webAgentChatFixture(sendCommand);
    await expect(agentChat.drafts!.update({
      id: "draft-1",
      text: "Updated text",
      expectedUpdatedAt: "2026-12-29T08:58:00.000Z",
      expectedStatus: "scheduled",
    }, PIN)).resolves.toEqual(saved);

    expect(formatDraftActionError(
      new Error("Error invoking remote method 'ade.agentChat.drafts.update': Error: This draft was already sent."),
      "Fallback",
    )).toBe("This draft was already sent.");
  });
});
