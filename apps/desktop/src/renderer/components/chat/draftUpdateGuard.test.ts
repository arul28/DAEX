import { describe, expect, it, vi } from "vitest";
import type { DraftEntry, DraftScheduleInput, DraftSendNowArgs, DraftUpdateArgs } from "../../../shared/types";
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
  rescheduleDraftWithGuards,
  sendDraftNowWithGuards,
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

const SCHEDULE: DraftScheduleInput = {
  scheduledAt: "2026-12-29T09:30:00.000Z",
  targetKind: "existing",
  targetSessionId: "chat-1",
  deliveryPolicy: "wait",
};

function webAgentChatFixture(sendCommand: AdeSyncClient["sendCommand"]) {
  const descriptors: SyncRemoteCommandDescriptor[] = [
    { action: "chat.listDrafts", scope: "project", policy: { viewerAllowed: true } },
    { action: "chat.updateDraft", scope: "project", policy: { viewerAllowed: true } },
    { action: "chat.sendDraftNow", scope: "project", policy: { viewerAllowed: true } },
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
  const infra = {
    client,
    commands: new CommandCaller(client, state),
    events: new EventBus<AdapterEvents>(),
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
      ["edited elsewhere", makeDraft({ text: "Edited elsewhere", updatedAt: "2026-12-29T08:59:00.000Z" }), /updated elsewhere/i],
    ] as const) {
      const updateDraft = vi.fn(async (payload: DraftUpdateArgs) => makeDraft({ id: payload.id }));
      await expect(rescheduleDraftWithGuards({
        entryId: opened.id,
        expected,
        schedule: SCHEDULE,
        listDrafts: async () => [latestRow],
        updateDraft,
      }), label).rejects.toThrow(pattern);
      expect(updateDraft).not.toHaveBeenCalled();
    }
  });

  it("allows unchanged scheduled, intentional sent, missed, and legacy reschedules with version guards", async () => {
    for (const opened of [
      makeDraft({ status: "scheduled", updatedAt: "2026-12-29T08:58:00.000Z" }),
      makeDraft({ status: "sent", firedAt: "2026-12-29T09:00:00.000Z", updatedAt: "2026-12-29T09:00:01.000Z" }),
      makeDraft({ status: "missed", updatedAt: "2026-12-29T09:01:00.000Z" }),
      makeDraft({ kind: undefined, status: undefined, updatedAt: undefined }),
    ]) {
      const updatedEntry = makeDraft({ status: "scheduled", updatedAt: "2026-12-29T09:05:00.000Z" });
      const updateDraft = vi.fn(async () => updatedEntry);

      const result = await rescheduleDraftWithGuards({
        entryId: opened.id,
        expected: draftVersionGuard(opened),
        schedule: SCHEDULE,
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

  it("fails closed on authorization change or transport failure during pre-submit check while falling back on unsupported listDrafts", async () => {
    let authorized = true;
    const updateDraft = vi.fn(async () => makeDraft());
    expect(await rescheduleDraftWithGuards({
      entryId: "draft-1",
      expected: draftVersionGuard(makeDraft()),
      schedule: SCHEDULE,
      listDrafts: async () => {
        authorized = false;
        return [makeDraft()];
      },
      updateDraft,
      isStillAuthorized: () => authorized,
    })).toEqual({ status: "superseded" });
    expect(updateDraft).not.toHaveBeenCalled();

    await expect(rescheduleDraftWithGuards({
      entryId: "draft-1",
      expected: draftVersionGuard(makeDraft()),
      schedule: SCHEDULE,
      listDrafts: async () => { throw new Error("Host unavailable"); },
      updateDraft,
    })).rejects.toThrow("Host unavailable");
    expect(updateDraft).not.toHaveBeenCalled();

    const fallback = await rescheduleDraftWithGuards({
      entryId: "draft-1",
      expected: draftVersionGuard(makeDraft()),
      schedule: SCHEDULE,
      listDrafts: async () => { throw new UnsupportedRemoteCommandError("chat.listDrafts"); },
      updateDraft,
    });
    expect(fallback.status).toBe("updated");
    expect(updateDraft).toHaveBeenCalledTimes(1);
  });

  it("forwards version guards and propagates host command_rejected conflicts through webclient agentChat.drafts.update", async () => {
    const saved = makeDraft({ text: "Updated text", updatedAt: "2026-12-29T08:59:00.000Z" });
    let rejectNext = false;
    const sendCommand = vi.fn(async (_action: string, args: Record<string, unknown>) => {
      if (rejectNext) {
        throw Object.assign(
          new Error("This draft was already sent. Refresh drafts before scheduling it again."),
          { code: "command_rejected" },
        );
      }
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

    rejectNext = true;
    await expect(agentChat.drafts!.update({
      id: "draft-1",
      schedule: SCHEDULE,
      expectedUpdatedAt: "2026-12-29T08:58:00.000Z",
      expectedStatus: "scheduled",
    }, PIN)).rejects.toThrow(/already sent/i);
  });

  it("guards legacy-host Send now with preflight and forwards version guards over webclient drafts.sendNow", async () => {
    const opened = makeDraft();
    const expected = draftVersionGuard(opened);

    for (const [label, latestRow, pattern] of [
      ["sent", makeDraft({ status: "sent", firedAt: "2026-12-29T09:00:00.000Z", updatedAt: "2026-12-29T09:00:01.000Z" }), /already sent/i],
      ["sending", makeDraft({ status: "sending", updatedAt: "2026-12-29T09:00:00.000Z" }), /already going out/i],
      ["edited elsewhere", makeDraft({ text: "Changed text", updatedAt: "2026-12-29T08:59:00.000Z" }), /updated elsewhere/i],
    ] as const) {
      const sendNow = vi.fn(async (_payload: DraftSendNowArgs) => ({ ok: true }));
      await expect(sendDraftNowWithGuards({
        entryId: opened.id,
        expected,
        listDrafts: async () => [latestRow],
        sendNow,
      }), label).rejects.toThrow(pattern);
      expect(sendNow).not.toHaveBeenCalled();
    }

    // When unchanged, sends through webclient drafts.sendNow with version guards intact.
    const sendCommand = vi.fn(async (action: string, args: Record<string, unknown>) => {
      if (action === "chat.listDrafts") return [opened];
      expect(action).toBe("chat.sendDraftNow");
      expect(args).toMatchObject({
        id: opened.id,
        expectedUpdatedAt: opened.updatedAt,
        expectedStatus: "scheduled",
      });
      return { ok: true };
    }) as unknown as AdeSyncClient["sendCommand"];
    const agentChat = webAgentChatFixture(sendCommand);
    await expect(sendDraftNowWithGuards({
      entryId: opened.id,
      expected,
      listDrafts: () => agentChat.drafts!.list(PIN),
      sendNow: (payload) => agentChat.drafts!.sendNow(payload, PIN),
    })).resolves.toEqual({ status: "sent" });
  });
});
