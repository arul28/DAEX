/* @vitest-environment jsdom */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenProjectBinding } from "../../../shared/types";
import type { AgentChatApi } from "./agentChatApi";
import { prepareDeviceHeldForSend } from "./deviceHeldSend";
import { rememberAttachmentMachine, rememberDraftAttachmentSource } from "./draftAttachmentSources";
import { holdAttachmentBytes, releaseHeldAttachments } from "./heldChatAttachments";
import { SAVED_CHATS_MACHINE_PREFIX, type CloudSavedChatRow } from "../../../shared/cloudSavedChats";
import { replaceCloudConnectionTargets, replaceSavedChatLocations, withSavedChatReads } from "../../state/cloudSavedChats";
import { deleteHeldThreadComment } from "./threadCommentsHeldOnDevice";
import { createThreadCommentService } from "../../../main/services/chat/threadCommentService";
import {
  addLocalThreadComment,
  beginSendingThreadComments,
  countThreadCommentsReadyToSend,
  currentThreadComments,
  deleteThreadCommentOptimistic,
  flushThreadCommentsForSend,
  hasUnsyncedThreadCommentsForSend,
  holdThreadCommentOnDevice,
  resetThreadCommentsSessionForTests,
  saveLocalThreadComment,
  setThreadComments,
  threadCommentIsSyncing,
  threadCommentsIntendedForSend,
  updateThreadCommentOptimistic,
} from "./threadCommentsStore";
import { outgoingMessageEnvelope } from "./outgoingMessages";
import { resolveUserMessageBody } from "./userMessageBody";
import { userMessageVisibleText } from "./chatRuntimeState";
import { sendArrivedInEnvelopes } from "./chatUnconfirmedSends";
import { buildOffChatNoticeToast, buildUnsentMessageToast, describeUnsentSendReason } from "./unsentMessageToast";
import { formatThreadReviewBlock, threadReviewBatchSignature } from "../../../shared/threadComments";
import type { AgentChatEventEnvelope } from "../../../shared/types";

const PIN: OpenProjectBinding = { kind: "local", key: "machine-a", rootPath: "/work/widgets", displayName: "Studio" };

describe("prepareDeviceHeldForSend", () => {
  const heldPaths: string[] = [];
  afterEach(() => releaseHeldAttachments(heldPaths.splice(0)));

  const hold = (data: string, filename: string): string => {
    const path = holdAttachmentBytes({ data, filename, mimeType: "text/plain" });
    if (!path) throw new Error("no room to hold the file");
    heldPaths.push(path);
    return path;
  };

  it("a send whose second file fails sends nothing; its retry copies only that file and sends both machine paths in order", async () => {
    const first = hold("Zmlyc3Q=", "notes.txt");
    const second = hold("c2Vjb25k", "log.txt");
    let secondTries = 0;
    // The IPC boundary: the copy to the chat's machine. The second file fails the first time.
    const saveTempAttachment = vi.fn(async (file: { data: string; filename: string }, _pin: OpenProjectBinding) => {
      if (file.filename === "log.txt" && secondTries++ === 0) throw new Error("Error invoking remote method 'ade.agentChat.saveTempAttachment': Error: disk full");
      return { path: `/home/node/.ade/attachments/${file.filename}` };
    });
    const send = () => prepareDeviceHeldForSend({
      api: { saveTempAttachment } as unknown as AgentChatApi,
      sessionId: "chat-1",
      pin: PIN,
      attachments: [
        { path: first, type: "file" },
        { path: second, type: "file" },
      ],
      carriesComments: false,
      machineRests: true,
    });

    // Nothing went: the send refuses, and the sentence names no transport detail.
    const refused = await send().then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).not.toContain("disk full");

    await expect(send()).resolves.toEqual({
      attachments: [
        { path: "/home/node/.ade/attachments/notes.txt", type: "file" },
        { path: "/home/node/.ade/attachments/log.txt", type: "file" },
      ],
      stagedHeldPaths: [first, second],
      pin: PIN,
    });
    // Each file went to the chat's machine once, by its pin; the retry copied only the one that failed.
    expect(saveTempAttachment.mock.calls).toEqual([
      [{ data: "Zmlyc3Q=", filename: "notes.txt" }, PIN],
      [{ data: "c2Vjb25k", filename: "log.txt" }, PIN],
      [{ data: "c2Vjb25k", filename: "log.txt" }, PIN],
    ]);
  });

  it("a chat's files saved on the tab's machine go to the chat's machine before the send; a copy that fails sends nothing, and its retry copies only that file", async () => {
    // The chat runs on another computer. The composer saved the paste and the
    // long text on the tab's machine while the chat's machine was not known
    // yet (a new DAEX Cloud lane still being set up).
    const TAB: OpenProjectBinding = { kind: "local", key: "local:/work/widgets", rootPath: "/work/widgets", displayName: "This Mac" };
    const CHAT: OpenProjectBinding = {
      kind: "remote",
      key: "remote:target-studio:project-a",
      targetId: "target-studio",
      runtimeName: "Studio",
      projectId: "project-a",
      rootPath: "/home/node/widgets",
      displayName: "widgets",
    };
    const pasted = "/work/widgets/.ade/attachments/shot.png";
    const longText = "/work/widgets/.ade/attachments/pasted-1.txt";
    const there = "/home/node/widgets/.ade/attachments/notes.txt";
    rememberAttachmentMachine(pasted, TAB);
    rememberAttachmentMachine(longText, TAB);
    rememberDraftAttachmentSource(longText, { kind: "bytes", data: "bG9uZw==", filename: "pasted-1.txt" });
    rememberAttachmentMachine(there, CHAT);
    const url = { path: "https://example.com/a.png", type: "image-url" as const, url: "https://example.com/a.png" };
    // The IPC boundary: reading the image where it was saved, and saving each file on the chat's machine.
    const getImageDataUrl = vi.fn(async (_path: string, _pin: OpenProjectBinding) => ({ dataUrl: "data:image/png;base64,aW1n" }));
    window.ade = { agentChat: { getImageDataUrl } } as unknown as typeof window.ade;
    let textTries = 0;
    const saveTempAttachment = vi.fn(async (file: { data: string; filename: string }, _pin: OpenProjectBinding) => {
      if (file.filename === "pasted-1.txt" && textTries++ === 0) {
        throw new Error("Error invoking remote method 'ade.agentChat.saveTempAttachment': Error: relay closed");
      }
      return { path: `/home/node/widgets/.ade/attachments/copy-${file.filename}` };
    });
    const send = (attachments: Parameters<typeof prepareDeviceHeldForSend>[0]["attachments"]) => prepareDeviceHeldForSend({
      api: { saveTempAttachment } as unknown as AgentChatApi,
      sessionId: "chat-1",
      pin: CHAT,
      attachments,
      carriesComments: false,
      machineRests: false,
      machineName: "Studio",
    });
    const box = [{ path: pasted, type: "image" as const }, { path: longText, type: "file" as const }, { path: there, type: "file" as const }, url];

    // One copy fails: the send refuses in plain words, naming the machine, before any message goes.
    const refused = await send(box).then(() => null, (error: unknown) => error);
    expect((refused as Error).message).toMatch(/^Not sent\..*Studio/);
    expect((refused as Error).message).not.toContain("relay closed");

    // Send again: both files go by their paths on the chat's machine; the rest pass as they are.
    const ready = await send(box);
    expect(ready.attachments).toEqual([
      { path: "/home/node/widgets/.ade/attachments/copy-shot.png", type: "image" },
      { path: "/home/node/widgets/.ade/attachments/copy-pasted-1.txt", type: "file" },
      { path: there, type: "file" },
      url,
    ]);
    expect(getImageDataUrl).toHaveBeenCalledWith(pasted, TAB);
    // Each file reached the chat's machine once: the image that went on the first try was not copied again.
    const savesOf = (filename: string) => saveTempAttachment.mock.calls.filter(([file]) => file.filename === filename);
    expect(savesOf("shot.png")).toEqual([[{ data: "aW1n", filename: "shot.png" }, CHAT]]);
    expect(savesOf("pasted-1.txt")).toHaveLength(2);

    // A send of the copies (the put-back after a later failure) copies nothing again.
    saveTempAttachment.mockClear();
    await expect(send(ready.attachments)).resolves.toMatchObject({ attachments: ready.attachments });
    expect(saveTempAttachment).not.toHaveBeenCalled();

    // A draft's first send leaves them alone (its own files follow its machine),
    // unless the launch asks: files Home handed over go to the chat's machine too.
    const draftSend = (copySavedElsewhere: boolean) => prepareDeviceHeldForSend({
      api: { saveTempAttachment } as unknown as AgentChatApi,
      sessionId: null,
      pin: CHAT,
      attachments: box,
      carriesComments: false,
      machineRests: false,
      machineName: "Studio",
      copySavedElsewhere,
    });
    await expect(draftSend(false)).resolves.toMatchObject({ attachments: box });
    expect(saveTempAttachment).not.toHaveBeenCalled();
    await expect(draftSend(true)).resolves.toMatchObject({ attachments: ready.attachments });
  });

  it("uses the woken computer for held comments and reconciles a send before its live feed attaches", async () => {
    const sessionId = "chat-sleep-comments";
    const syntheticId = `${SAVED_CHATS_MACHINE_PREFIX}mk-synth-1`;
    const syntheticPin: OpenProjectBinding = {
      kind: "remote",
      key: `${syntheticId}:proj-1`,
      targetId: syntheticId,
      runtimeName: "DAEX Cloud",
      transport: "paired",
      projectId: "proj-1",
      rootPath: "/repo",
      displayName: "DAEX",
    };
    const wokePin: OpenProjectBinding = {
      kind: "remote",
      key: "remote-woke-1:proj-1",
      targetId: "remote-woke-1",
      runtimeName: "DAEX Cloud",
      transport: "paired",
      projectId: "proj-1",
      rootPath: "/repo",
      displayName: "DAEX",
    };
    replaceCloudConnectionTargets([]);
    replaceSavedChatLocations([{
      pinKey: syntheticPin.key,
      location: {
        machineKey: "mk-synth-1",
        readMachineKey: "mk-synth-1",
        chatId: sessionId,
        machineId: syntheticId,
        computerGone: false,
        row: { provider: "claude", model: null, title: "Chat", updatedAt: 1, lastActivityAt: null, laneId: "lane-1" } as unknown as CloudSavedChatRow,
      },
    }]);
    const anchor = { kind: "text" as const, quote: "line", prefix: "", suffix: "" };
    const held1 = holdThreadCommentOnDevice(sessionId, { messageKey: "m1", messageExcerpt: "line", anchor, body: "First comment" });
    const held2 = holdThreadCommentOnDevice(sessionId, { messageKey: "m1", messageExcerpt: "line", anchor, body: "Second comment" });

    const pinFor = vi.fn(async () => wokePin);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-wake-"));
    // The pane is still on the saved copy and misses the live pending-list events.
    const host = createThreadCommentService({ chatSessionsDir: dir, logger: { warn: vi.fn() }, onChanged: () => {} });
    const create = vi.fn(async (args: Parameters<typeof host.create>[0], _pin: OpenProjectBinding) => host.create(args));
    let saveDuringRead = true;
    let queuedReview: ReturnType<typeof host.takeForSend> | undefined;
    const api = withSavedChatReads(
      {
        threadComments: {
          create,
          list: async (args: { sessionId: string }, pin: OpenProjectBinding) => {
            if (pin !== wokePin) throw new Error("The saved copy has no live comment list.");
            const snapshot = host.list(args);
            if (saveDuringRead) {
              saveDuringRead = false;
              const fields = { messageKey: "m2", messageExcerpt: "line", anchor, body: "New comment" };
              const settle = addLocalThreadComment(sessionId, fields);
              settle(host.create({ sessionId, ...fields, clientId: settle.clientId }));
            }
            return snapshot;
          },
        },
        send: async () => {
          // A sidebar refresh started before wake can still report the computer offline.
          replaceCloudConnectionTargets([]);
          expect(host.takeForSend(sessionId).count).toBe(2);
        },
        steer: async () => {
          queuedReview = host.takeForSend(sessionId);
          return { steerId: "queued", queued: true };
        },
        cancelSteer: async () => {
          queuedReview?.restore();
        },
      } as unknown as AgentChatApi,
      {} as never,
      (id) => id === wokePin.targetId,
      { pinFor, reached: vi.fn() },
    );

    try {
      // Even when machineRests is briefly false, the synthetic cloud-saved pin must still route via chatSendReach.
      const prepared = await prepareDeviceHeldForSend({
        api,
        sessionId,
        pin: syntheticPin,
        attachments: [],
        carriesComments: true,
        machineRests: false,
        machineName: "DAEX Cloud",
      });
      expect(prepared.pin).toBe(wokePin);
      expect(pinFor).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.calls.every(([, callPin]) => callPin === wokePin)).toBe(true);

      expect(countThreadCommentsReadyToSend(sessionId)).toBe(2);
      await api.send({ sessionId, text: "", includeThreadComments: true }, syntheticPin);
      await vi.dynamicImportSettled();
      expect(currentThreadComments(sessionId).map((comment) => comment.body)).toEqual(["New comment"]);

      await api.steer({ sessionId, text: "", includeThreadComments: true }, wokePin);
      await vi.dynamicImportSettled();
      expect(currentThreadComments(sessionId)).toEqual([]);
      await api.cancelSteer({ sessionId, steerId: "queued" }, wokePin);
      await vi.dynamicImportSettled();
      expect(currentThreadComments(sessionId).map((comment) => comment.body)).toEqual(["New comment"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      deleteHeldThreadComment(sessionId, held1.id);
      deleteHeldThreadComment(sessionId, held2.id);
      replaceCloudConnectionTargets([]);
      replaceSavedChatLocations([]);
    }
  });

  it("dedupes overlapping transcript tails for unconfirmed sends and masks replay-sensitive unsent toast text", () => {
    const sentAt = "2026-12-23T03:00:00.000Z";
    const priorCopy: AgentChatEventEnvelope = {
      sessionId: "chat-1",
      timestamp: "2026-12-23T02:59:00.000Z",
      event: { type: "user_message", text: "retry me", turnId: "t-old" },
    };
    const otherComment = {
      messageExcerpt: "Plan",
      anchor: { kind: "text" as const, quote: "step one", prefix: "", suffix: "" },
      body: "Other comment",
    };
    const sentComment = {
      messageExcerpt: "Plan",
      anchor: { kind: "text" as const, quote: "step two", prefix: "", suffix: "" },
      body: "Fix step two",
    };
    const otherBatchEvent: AgentChatEventEnvelope = {
      sessionId: "chat-1",
      timestamp: "2026-12-23T03:00:05.000Z",
      event: { type: "user_message", text: formatThreadReviewBlock([otherComment])!, turnId: "t-other" },
    };
    const sentBatchEvent: AgentChatEventEnvelope = {
      sessionId: "chat-1",
      timestamp: "2026-12-23T03:00:08.000Z",
      event: { type: "user_message", text: formatThreadReviewBlock([sentComment])!, turnId: "t-sent" },
    };

    // Overlapping local + fetched host tails must not double-count a baseline copy as a new arrival.
    expect(sendArrivedInEnvelopes([[priorCopy], [priorCopy]], {
      texts: ["retry me"],
      submittedAt: sentAt,
      alreadyThere: 1,
    })).toBe(false);

    const expectedSig = threadReviewBatchSignature([sentComment]);
    expect(sendArrivedInEnvelopes([[otherBatchEvent]], {
      texts: [],
      submittedAt: sentAt,
      alreadyThere: 0,
      threadReviewSignature: expectedSig,
    })).toBe(false);
    expect(sendArrivedInEnvelopes([[otherBatchEvent], [otherBatchEvent, sentBatchEvent]], {
      texts: [],
      submittedAt: sentAt,
      alreadyThere: 0,
      threadReviewSignature: expectedSig,
    })).toBe(true);

    // Privacy & action contract: mask interpolated machine/reason/user text in replay, never copy synthetic comment labels.
    const reason = describeUnsentSendReason(new Error("RPC timeout after 25000ms"), "Mac Studio");
    const commentToast = buildUnsentMessageToast({
      context: {
        sessionId: "chat-1",
        chatTitle: "Release fix",
        machineName: "Mac Studio",
        openTarget: { kind: "work", sessionId: "chat-1", laneId: "lane-1" },
      },
      commentCount: 1,
      unconfirmed: true,
      reason,
      technicalDetail: "RPC timeout after 25000ms",
    });
    expect(commentToast.replayMask).toEqual({ message: true });
    expect(commentToast.actions?.map((a) => a.label)).toEqual(["Open chat"]);
    expect(commentToast.report && typeof commentToast.report === "object" ? commentToast.report.technicalDetail : "").not.toContain("Release fix");

    const offChatToast = buildOffChatNoticeToast({
      context: { sessionId: "chat-1", chatTitle: "Secret chat", openTarget: { kind: "work", sessionId: "chat-1" } },
      title: "Compact failed",
      message: "Backend rejected on Mac Studio",
    });
    expect(offChatToast.replayMask).toEqual({ message: true });
    expect(offChatToast.actions?.map((a) => a.label)).toEqual(["Open chat"]);
  });

  it("keeps comment creates/edits/toggles instant across weak links, protects against stale snapshots, and imprints review cards immediately", async () => {
    const sessionId = "chat-weak-link-comments";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-weak-link-"));
    const host = createThreadCommentService({ chatSessionsDir: dir, logger: { warn: vi.fn() }, onChanged: () => {} });
    const anchor = { kind: "text" as const, quote: "retry logic", prefix: "", suffix: "" };
    let failCreates = true;
    let failUpdates = false;
    const prevAde = window.ade;
    window.ade = {
      agentChat: {
        threadComments: {
          list: async (args: { sessionId: string }) => host.list(args),
          create: async (args: Parameters<typeof host.create>[0]) => {
            if (failCreates) throw Object.assign(new Error("connection_lost_outcome_unknown"), { code: "connection_lost_outcome_unknown" });
            return host.create(args);
          },
          update: async (args: Parameters<typeof host.update>[0]) => {
            if (failUpdates) throw Object.assign(new Error("RPC timeout after 25000ms"), { code: "timeout" });
            return host.update(args);
          },
          delete: async (args: Parameters<typeof host.delete>[0]) => host.delete(args),
        },
      },
    } as unknown as typeof window.ade;

    try {
      resetThreadCommentsSessionForTests(sessionId);

      // 1. Transient drop during create keeps comment visible, editable, and syncing (not lost/failed).
      await saveLocalThreadComment(sessionId, { messageKey: "m1", messageExcerpt: "Reply", anchor, body: "Initial note" }, PIN);
      const createdLocal = currentThreadComments(sessionId)[0]!;
      expect(createdLocal.body).toBe("Initial note");
      expect(threadCommentIsSyncing(sessionId, createdLocal.id)).toBe(true);

      // 2. Editing a still-syncing local comment works at 0ms and survives stale empty host snapshots.
      expect(updateThreadCommentOptimistic(sessionId, createdLocal.id, { body: "Refined note" }, PIN).ok).toBe(true);
      setThreadComments(sessionId, []);
      expect(currentThreadComments(sessionId).map((c) => c.body)).toEqual(["Refined note"]);

      // 3. Before the link recovers, send guard detects unsynced intended comments instead of silently dropping them.
      const intended = threadCommentsIntendedForSend(sessionId);
      expect(intended).toHaveLength(1);
      expect(hasUnsyncedThreadCommentsForSend(sessionId, intended)).toBe(true);

      // 4. Optimistic send hide clears visible list at 0ms and imprints review card into outgoing bubble.
      const reviewBlock = formatThreadReviewBlock(intended)!;
      const sendHide = beginSendingThreadComments(sessionId, intended);
      expect(currentThreadComments(sessionId)).toEqual([]);
      const envelope = outgoingMessageEnvelope({
        clientSendId: "send-1",
        sessionId,
        timestamp: "2026-12-25T00:00:00.000Z",
        place: "conversation",
        text: "1 comment",
        reviewBlock,
        typedDisplayText: "",
        attachments: [],
        contextAttachments: [],
        turnId: null,
        state: "sending",
        steerId: null,
        takenBackBy: null,
      });
      const userEvent = envelope.event as Extract<AgentChatEventEnvelope["event"], { type: "user_message" }>;
      expect(resolveUserMessageBody(userEvent)).toMatchObject({ kind: "review", typed: "" });
      expect(userMessageVisibleText(userEvent)).toBe("1 comment");

      // 5. Link recovers: pre-send flush delivers the edited comment cleanly, and hidden state never flashes back.
      failCreates = false;
      expect(await flushThreadCommentsForSend(sessionId, PIN, 5_000)).toBe(true);
      expect(hasUnsyncedThreadCommentsForSend(sessionId, intended)).toBe(false);
      expect(host.list({ sessionId }).map((c) => c.body)).toEqual(["Refined note"]);
      expect(currentThreadComments(sessionId)).toEqual([]);
      sendHide.restore();

      // 6. Out-of-order host snapshots never snap back a newer in-flight toggle/delete on a host comment.
      const hostComment = host.list({ sessionId })[0]!;
      failUpdates = true;
      updateThreadCommentOptimistic(sessionId, hostComment.id, { includeInNextSend: false }, PIN);
      await flushThreadCommentsForSend(sessionId, PIN, 1_000);
      setThreadComments(sessionId, [{ ...hostComment, includeInNextSend: true }]);
      expect(currentThreadComments(sessionId)[0]?.includeInNextSend).toBe(false);

      failUpdates = false;
      deleteThreadCommentOptimistic(sessionId, hostComment.id, PIN);
      await flushThreadCommentsForSend(sessionId, PIN, 5_000);
      expect(host.list({ sessionId })).toEqual([]);
      expect(currentThreadComments(sessionId)).toEqual([]);
    } finally {
      resetThreadCommentsSessionForTests(sessionId);
      window.ade = prevAde;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
