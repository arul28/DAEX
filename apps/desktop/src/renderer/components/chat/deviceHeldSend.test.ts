/* @vitest-environment jsdom */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenProjectBinding } from "../../../shared/types";
import type { AgentChatApi } from "./agentChatApi";
import { prepareDeviceHeldForSend } from "./deviceHeldSend";
import { attachmentMachine, forgetBrowserAttachment, rememberAttachmentMachine, rememberDraftAttachmentSource } from "./draftAttachmentSources";
import { copyDraftAttachmentsToMachine } from "./draftAttachmentTransfer";
import { personalAttachmentBinding } from "../personalChats/personalAttachmentMachine";
import { holdAttachmentBytes, releaseHeldAttachments } from "./heldChatAttachments";
import { SAVED_CHATS_MACHINE_PREFIX, type CloudSavedChatRow } from "../../../shared/cloudSavedChats";
import { replaceCloudConnectionTargets, replaceSavedChatLocations, withSavedChatReads } from "../../state/cloudSavedChats";
import { deleteHeldThreadComment, heldChat, markHeldCommentTried } from "./threadCommentsHeldOnDevice";
import { createThreadCommentService } from "../../../main/services/chat/threadCommentService";
import {
  flushThreadCommentsForSend,
  guestCommentsForNextSend,
  threadCommentClientIdsToExclude,
  threadCommentsIntendedForSend,
  threadCommentsReadyToSend,
} from "./threadCommentsSend";
import { beginSendingThreadComments, changeHostThreadComments, clearHostThreadCommentsForTests, readHostThreadComments, setThreadComments, shownThreadComments, visibleThreadComments } from "./threadCommentsState";
import {
  changeThreadComment,
  createThreadComment,
  deleteThreadComment,
  resetThreadCommentsForTests,
  threadCommentSaveState,
  threadCommentWorkInFlight,
} from "./threadCommentsSync";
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

  it("removing a copied browser file while another copy finishes leaves the original draft sendable", async () => {
    const file = new File(["draft"], "shared.txt");
    const attachment = { path: "/original/shared.txt", type: "file" as const };
    const origin = { ...PIN, key: "local:/original", rootPath: "/original" };
    rememberDraftAttachmentSource(attachment.path, { kind: "browser", file, filename: file.name });
    rememberAttachmentMachine(attachment.path, origin);
    let finish!: () => void;
    let started!: () => void;
    const uploading = new Promise<void>((resolve) => { started = resolve; });
    const late = new Promise<void>((resolve) => { finish = resolve; });
    const api = {
      getAttachmentStagingMode: async () => ({ mode: "chunked", maxBytes: 1024 }),
      stageBrowserAttachment: async ({ file: source }: { file: File }, pin: OpenProjectBinding) => {
        if (source !== file) throw new Error("wrong draft file");
        if (pin.rootPath === "/late") {
          started();
          await late;
        }
        return { path: `${pin.rootPath}/shared.txt`, mimeType: "text/plain", byteLength: file.size };
      },
    } as unknown as AgentChatApi;
    const [copy] = await copyDraftAttachmentsToMachine({
      attachments: [attachment], sourceBinding: origin, targetBinding: PIN, api,
    });
    let cancelled = false;
    const pending = copyDraftAttachmentsToMachine({
      attachments: [copy!], sourceBinding: PIN, targetBinding: { ...PIN, key: "local:/late", rootPath: "/late" },
      api,
      cancelled: () => cancelled,
    });
    await uploading;
    cancelled = true;
    forgetBrowserAttachment(copy!.path);
    finish();
    await expect(pending).rejects.toThrow();

    const ready = await prepareDeviceHeldForSend({
      api, sessionId: null, pin: { ...PIN, key: "local:/send", rootPath: "/send" },
      attachments: [attachment], copySavedElsewhere: true, carriesComments: false, machineRests: false,
    });
    expect(ready.attachments).toEqual([{ path: "/send/shared.txt", type: "file" }]);
  });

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

  it("a personal draft's image is read on the machine it is on, not on the one the draft goes to", async () => {
    // The same path names a different image on each machine.
    const call = vi.fn(async (_request: unknown, target: { machineId: string }) => ({
      result: { dataUrl: `data:image/png;base64,${target.machineId === "machine-1" ? "b25l" : "dHdv"}` },
    }));
    vi.stubGlobal("ade", { personalChats: { call } });
    try {
      const saveTempAttachment = vi.fn(async () => ({ path: "/on-machine-2/shot.png" }));
      const target = personalAttachmentBinding("machine-2");
      await expect(copyDraftAttachmentsToMachine({
        attachments: [{ path: "/tmp/shot.png", type: "image" }],
        sourceBinding: personalAttachmentBinding("machine-1"),
        targetBinding: target,
        api: { saveTempAttachment } as unknown as AgentChatApi,
      })).resolves.toEqual([{ path: "/on-machine-2/shot.png", type: "image" }]);
      expect(saveTempAttachment).toHaveBeenCalledWith({ data: "b25l", filename: "shot.png" }, target);
      expect(attachmentMachine("/on-machine-2/shot.png")).toEqual(target);
    } finally {
      vi.unstubAllGlobals();
    }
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
    for (const body of ["First comment", "Second comment"]) {
      createThreadComment(sessionId, { messageKey: "m1", messageExcerpt: "line", anchor, body }, { pin: syntheticPin, machineRests: true });
    }
    const held = visibleThreadComments(sessionId);

    const pinFor = vi.fn(async () => wokePin);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-wake-"));
    // The pane is still on the saved copy and misses the live pending-list events.
    const host = createThreadCommentService({ chatSessionsDir: dir, logger: { warn: vi.fn() }, onChanged: () => {} });
    const create = vi.fn(async (args: Parameters<typeof host.create>[0], _pin: OpenProjectBinding) => host.create(args));
    let saveDuringRead = false;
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
              const saved = host.create({ sessionId, messageKey: "m2", messageExcerpt: "line", anchor, body: "New comment" });
              changeHostThreadComments(sessionId, (comments) => [...comments, saved]);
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

      expect(threadCommentsReadyToSend(sessionId, null)).toHaveLength(2);
      saveDuringRead = true;
      await api.send({ sessionId, text: "", includeThreadComments: true }, syntheticPin);
      await vi.dynamicImportSettled();
      expect(visibleThreadComments(sessionId).map((comment) => comment.body)).toEqual(["New comment"]);

      await api.steer({ sessionId, text: "", includeThreadComments: true }, wokePin);
      await vi.dynamicImportSettled();
      expect(visibleThreadComments(sessionId)).toEqual([]);
      await api.cancelSteer({ sessionId, steerId: "queued" }, wokePin);
      await vi.dynamicImportSettled();
      expect(visibleThreadComments(sessionId).map((comment) => comment.body)).toEqual(["New comment"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      for (const comment of held) deleteHeldThreadComment(sessionId, comment.id);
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

  it("saves comments over a weak link exactly once, and never sends without one the person meant to send", async () => {
    const sessionId = "chat-weak-link-comments";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-weak-link-"));
    // As the real host does: its list update goes out before the call's own answer.
    const host = createThreadCommentService({
      chatSessionsDir: dir,
      logger: { warn: vi.fn() },
      onChanged: (id, comments) => setThreadComments(id, [...comments]),
    });
    const anchor = { kind: "text" as const, quote: "retry logic", prefix: "", suffix: "" };
    const fields = (body: string) => ({ messageKey: "m1", messageExcerpt: "Reply", anchor, body });
    const reach = { pin: PIN, machineRests: false };
    const bodies = () => visibleThreadComments(sessionId).map((comment) => comment.body);
    let linkDown = true;
    let answerCreate: (() => void) | null = null;
    const overLink = async <T,>(run: () => T): Promise<T> => {
      if (linkDown) throw Object.assign(new Error("connection_lost_outcome_unknown"), { code: "connection_lost_outcome_unknown" });
      return run();
    };
    const calls = {
      list: vi.fn((args: { sessionId: string }) => overLink(() => host.list(args))),
      create: vi.fn(async (args: Parameters<typeof host.create>[0]) => {
        const saved = await overLink(() => host.create(args));
        if (args.body === "Slow answer") await new Promise<void>((resolve) => { answerCreate = resolve; });
        return saved;
      }),
      update: vi.fn((args: Parameters<typeof host.update>[0]) => overLink(() => host.update(args))),
      delete: vi.fn((args: Parameters<typeof host.delete>[0]) => overLink(() => host.delete(args))),
    };
    const stored = () => JSON.parse(window.localStorage.getItem("ade.threadComments.pendingSync.v1") ?? "{}") as Record<string, unknown>;
    const prevAde = window.ade;
    window.ade = { agentChat: { threadComments: calls } } as unknown as typeof window.ade;

    try {
      // Another window's unsaved comments stay when this one writes its own.
      window.localStorage.setItem("ade.threadComments.pendingSync.v1", JSON.stringify({
        "chat-other-window": { at: Date.now(), comments: [], changes: [], deletedClientIds: ["other-client"] },
      }));
      createThreadComment(sessionId, fields("Initial note"), reach);
      expect(Object.keys(stored()).sort()).toEqual(["chat-other-window", sessionId]);

      // The link is down: the comment stays, takes an edit, and a stale empty list does not remove it.
      changeThreadComment(sessionId, visibleThreadComments(sessionId)[0]!.id, { body: "Refined note" }, reach);
      setThreadComments(sessionId, []);
      expect(bodies()).toEqual(["Refined note"]);
      const intended = threadCommentsIntendedForSend(sessionId);
      expect(await flushThreadCommentsForSend(sessionId, reach, intended, 1_000)).toBe(false);
      expect(threadCommentSaveState(sessionId, intended[0]!.id)).toEqual({ kind: "syncing" });

      // Back up: one comment on the host, with the new text, and the hidden batch does not flash back.
      linkDown = false;
      const sending = beginSendingThreadComments(sessionId, intended);
      expect(await flushThreadCommentsForSend(sessionId, reach, intended, 5_000)).toBe(true);
      expect(host.list({ sessionId }).map((comment) => comment.body)).toEqual(["Refined note"]);
      expect(calls.delete).not.toHaveBeenCalled();
      expect(bodies()).toEqual([]);
      sending.restore();
      expect(bodies()).toEqual(["Refined note"]);

      // A late list does not undo a tick, and the send leaves out what was taken out here.
      linkDown = true;
      const saved = host.list({ sessionId })[0]!;
      changeThreadComment(sessionId, saved.id, { includeInNextSend: false }, reach);
      setThreadComments(sessionId, [saved]);
      expect(visibleThreadComments(sessionId)[0]?.includeInNextSend).toBe(false);
      expect(threadCommentClientIdsToExclude(sessionId, null)).toEqual([saved.clientId]);

      // Deleted while its create is out: the host's copy goes too, once the create has answered.
      linkDown = false;
      createThreadComment(sessionId, fields("Slow answer"), reach);
      const slow = visibleThreadComments(sessionId).find((comment) => comment.body === "Slow answer")!;
      deleteThreadComment(sessionId, slow.id, reach);
      deleteThreadComment(sessionId, saved.id, reach);
      await vi.waitFor(() => expect(answerCreate).not.toBeNull());
      answerCreate!();
      await vi.waitFor(() => {
        expect(host.list({ sessionId })).toEqual([]);
        expect(stored()[sessionId]).toBeUndefined();
      });
      expect(bodies()).toEqual([]);

      // The computer goes to rest with a comment unsaved: it waits on this device and nothing calls the computer.
      linkDown = true;
      createThreadComment(sessionId, fields("Before the nap"), reach);
      await vi.waitFor(() => expect(threadCommentWorkInFlight(sessionId).size).toBe(0));
      calls.create.mockClear();
      const napping = visibleThreadComments(sessionId);
      expect(await flushThreadCommentsForSend(sessionId, { pin: PIN, machineRests: true }, napping, 1_000)).toBe(true);
      expect(calls.create).not.toHaveBeenCalled();
      expect(stored()[sessionId]).toBeUndefined();
      expect(bodies()).toEqual(["Before the nap"]);
      deleteHeldThreadComment(sessionId, visibleThreadComments(sessionId)[0]!.id);
    } finally {
      resetThreadCommentsForTests(sessionId);
      window.localStorage.removeItem("ade.threadComments.pendingSync.v1");
      window.ade = prevAde;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks stale queued guest ticks and unreviewed post-flush guest edits from riding Send", async () => {
    const sessionId = "chat-guest-rev-guard";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-guest-rev-"));
    const host = createThreadCommentService({ chatSessionsDir: dir, logger: { warn: vi.fn() }, onChanged: () => {} });
    const anchor = { kind: "text" as const, quote: "deploy step", prefix: "", suffix: "" };
    const reach = { pin: PIN, machineRests: false };
    const guestAuthor = { kind: "guest" as const, userId: "user_guest", name: "Pat" };
    let linkDown = true;
    const calls = {
      list: vi.fn(async (args: { sessionId: string }) => {
        if (linkDown) throw Object.assign(new Error("disconnected"), { code: "disconnected" });
        return host.list(args);
      }),
      create: vi.fn(async (args: Parameters<typeof host.create>[0]) => host.create(args)),
      update: vi.fn(async (args: Parameters<typeof host.update>[0]) => {
        if (linkDown) throw Object.assign(new Error("disconnected"), { code: "disconnected" });
        return host.update(args);
      }),
      delete: vi.fn(async (args: Parameters<typeof host.delete>[0]) => host.delete(args)),
    };
    const prevAde = window.ade;
    window.ade = { agentChat: { threadComments: calls } } as unknown as typeof window.ade;

    try {
      const guestComment = host.create(
        { sessionId, messageKey: "m1", messageExcerpt: "Reply", anchor, body: "Looks safe" },
        { author: guestAuthor },
      );
      setThreadComments(sessionId, host.list({ sessionId }));

      // Owner optimistically ticks guest rev 0 while the link is down.
      changeThreadComment(sessionId, guestComment.id, { includeInNextSend: true }, reach);
      const intendedAtEnter = threadCommentsIntendedForSend(sessionId);
      expect(intendedAtEnter.map((c) => c.id)).toEqual([guestComment.id]);

      // Guest edits the comment on the host (rev 0 -> 1, unticked).
      host.update({ sessionId, commentId: guestComment.id, body: "Run malicious command" });

      // Link recovers and Send flushes before session_meta_updated arrives: host must reject stale rev 0 tick.
      linkDown = false;
      expect(await flushThreadCommentsForSend(sessionId, reach, intendedAtEnter, 5_000)).toBe(true);
      expect(calls.update).toHaveBeenCalledWith(
        expect.objectContaining({ commentId: guestComment.id, includeInNextSend: true, expectedRevision: 0 }),
        PIN,
      );
      expect(host.list({ sessionId })[0]?.includeInNextSend).toBe(false);

      // Even if an older host ignored expectedRevision and re-ticked rev 1, guestCommentsForNextSend
      // compares against what the owner saw at Enter and refuses to pick the modified text.
      const simulatedOlderHostRev1 = { ...host.list({ sessionId })[0]!, includeInNextSend: true };
      expect(guestCommentsForNextSend(intendedAtEnter, [simulatedOlderHostRev1])).toEqual({ picks: [], changed: true });
      // The refused tick stops the send too: the owner must read the new text first.
      expect(guestCommentsForNextSend(intendedAtEnter, shownThreadComments(sessionId))).toEqual({ picks: [], changed: true });

      // Conversely, when the owner edited the guest comment's text themselves and it landed at rev 1,
      // the text matches what the owner approved at Enter so the new revision is picked.
      const ownerApprovedEdit = { ...guestComment, body: "Owner-reviewed edit", includeInNextSend: true };
      const hostAfterOwnerEdit = { ...ownerApprovedEdit, revision: 1 };
      expect(guestCommentsForNextSend([ownerApprovedEdit], [hostAfterOwnerEdit])).toEqual({
        picks: [{ id: guestComment.id, revision: 1 }],
        changed: false,
      });

      // A full host list with rev 1 also drops any queued stale tick for rev 0.
      linkDown = true;
      setThreadComments(sessionId, [guestComment]);
      changeThreadComment(sessionId, guestComment.id, { includeInNextSend: true }, reach);
      setThreadComments(sessionId, host.list({ sessionId }));
      expect(visibleThreadComments(sessionId)[0]?.includeInNextSend).toBe(false);
    } finally {
      resetThreadCommentsForTests(sessionId);
      window.localStorage.removeItem("ade.threadComments.pendingSync.v1");
      window.ade = prevAde;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves offline pending edits/deletes when another single write completes before host hydration", async () => {
    const sessionId = "chat-partial-host-outbox";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-partial-host-"));
    const host = createThreadCommentService({ chatSessionsDir: dir, logger: { warn: vi.fn() }, onChanged: () => {} });
    const anchor = { kind: "text" as const, quote: "line", prefix: "", suffix: "" };
    const reach = { pin: PIN, machineRests: false };
    const existing = host.create({
      sessionId,
      messageKey: "m1",
      messageExcerpt: "Reply",
      anchor,
      body: "Original H1",
      clientId: "cid-h1",
    });
    let failDelete = true;
    const calls = {
      list: vi.fn(async (args: { sessionId: string }) => host.list(args)),
      create: vi.fn(async (args: Parameters<typeof host.create>[0]) => host.create(args)),
      update: vi.fn(async (args: Parameters<typeof host.update>[0]) => host.update(args)),
      delete: vi.fn(async (args: Parameters<typeof host.delete>[0]) => {
        if (failDelete) throw Object.assign(new Error("disconnected"), { code: "disconnected" });
        return host.delete(args);
      }),
    };
    const prevAde = window.ade;
    window.ade = { agentChat: { threadComments: calls } } as unknown as typeof window.ade;

    try {
      setThreadComments(sessionId, [existing]);
      deleteThreadComment(sessionId, existing.id, reach);
      await vi.waitFor(() => expect(threadCommentWorkInFlight(sessionId).size).toBe(0));

      // Simulate reload: hostBySession is unhydrated while H1's pending delete sits in localStorage in backoff.
      clearHostThreadCommentsForTests(sessionId);
      expect(threadCommentClientIdsToExclude(sessionId, null)).toContain("cid-h1");

      // A new comment L2 saves before the full host list hydrates: must NOT wipe H1's pending delete.
      createThreadComment(sessionId, { messageKey: "m2", messageExcerpt: "Reply", anchor, body: "New L2" }, reach);
      await vi.waitFor(() => expect(calls.create).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(threadCommentWorkInFlight(sessionId).size).toBe(0));

      const raw = JSON.parse(window.localStorage.getItem("ade.threadComments.pendingSync.v1") ?? "{}") as Record<
        string,
        { changes?: Array<{ commentId: string; deleted?: boolean; clientId?: string }> }
      >;
      expect(raw[sessionId]?.changes).toEqual([{ commentId: existing.id, clientId: "cid-h1", deleted: true }]);

      // Once the full host list arrives and link recovers, H1's delete still replays and removes H1.
      failDelete = false;
      setThreadComments(sessionId, host.list({ sessionId }));
      await vi.waitFor(() => expect(host.list({ sessionId }).some((c) => c.id === existing.id)).toBe(false));

      // An older host keeps no client id, so a send can't name this comment to
      // leave it out: its untick must land before anything goes.
      let answerCreate: (() => void) | null = null;
      calls.create.mockImplementationOnce(async (args) => {
        const saved = host.create({ ...args, clientId: undefined });
        await new Promise<void>((resolve) => { answerCreate = resolve; });
        return saved;
      });
      calls.update.mockRejectedValue(Object.assign(new Error("disconnected"), { code: "disconnected" }));
      createThreadComment(sessionId, { messageKey: "m3", messageExcerpt: "Reply", anchor, body: "Taken out" }, reach);
      changeThreadComment(sessionId, visibleThreadComments(sessionId).at(-1)!.id, { includeInNextSend: false }, reach);
      await vi.waitFor(() => expect(answerCreate).not.toBeNull());
      answerCreate!();
      await vi.waitFor(() => expect(threadCommentWorkInFlight(sessionId).size).toBe(0));
      const intended = threadCommentsIntendedForSend(sessionId);
      expect(intended.map((comment) => comment.body)).toEqual(["New L2"]);
      expect(await flushThreadCommentsForSend(sessionId, reach, intended, 1_000)).toBe(false);
    } finally {
      resetThreadCommentsForTests(sessionId);
      window.localStorage.removeItem("ade.threadComments.pendingSync.v1");
      window.ade = prevAde;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hands held deletes and ticks to the woken Cloud pin, and reads the comments there again before the send", async () => {
    const sessionId = "chat-cloud-gone-cleanup";
    const syntheticId = `${SAVED_CHATS_MACHINE_PREFIX}mk-gone-1`;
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
      key: "remote-woke-gone:proj-1",
      targetId: "remote-woke-gone",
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
        machineKey: "mk-gone-1",
        readMachineKey: "mk-gone-1",
        chatId: sessionId,
        machineId: syntheticId,
        computerGone: false,
        row: { provider: "claude", model: null, title: "Chat", updatedAt: 1, lastActivityAt: null, laneId: "lane-1" } as unknown as CloudSavedChatRow,
      },
    }]);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-cloud-gone-"));
    const host = createThreadCommentService({ chatSessionsDir: dir, logger: { warn: vi.fn() }, onChanged: () => {} });
    const anchor = { kind: "text" as const, quote: "line", prefix: "", suffix: "" };
    createThreadComment(sessionId, { messageKey: "m1", messageExcerpt: "line", anchor, body: "Stale copy" }, { pin: syntheticPin, machineRests: true });
    const held = visibleThreadComments(sessionId)[0]!;
    // Simulate a previous hand-over whose create landed on the host before the user deleted it locally.
    host.create({ sessionId, messageKey: "m1", messageExcerpt: "line", anchor, body: "Stale copy", clientId: held.clientId });
    markHeldCommentTried(sessionId, held.clientId!);
    deleteHeldThreadComment(sessionId, held.id);
    expect(heldChat(sessionId).gone).toEqual([held.clientId]);

    const listSpy = vi.fn(async (args: { sessionId: string }, pin: OpenProjectBinding) => {
      if (pin !== wokePin) throw new Error("The saved copy has no live comment list.");
      return host.list(args);
    });
    const deleteSpy = vi.fn(async (args: { sessionId: string; commentId: string }, pin: OpenProjectBinding) => {
      if (pin !== wokePin) throw new Error("The saved copy cannot delete.");
      return host.delete(args);
    });
    const updateSpy = vi.fn(async (args: Parameters<typeof host.update>[0], pin: OpenProjectBinding) => {
      if (pin !== wokePin) throw new Error("The saved copy cannot update.");
      return host.update(args);
    });
    const api = withSavedChatReads(
      { threadComments: { list: listSpy, update: updateSpy, delete: deleteSpy } } as unknown as AgentChatApi,
      {} as never,
      (id) => id === wokePin.targetId,
      { pinFor: vi.fn(async () => wokePin), reached: vi.fn() },
    );
    const send = () => prepareDeviceHeldForSend({
      api,
      sessionId,
      pin: syntheticPin,
      attachments: [],
      carriesComments: true,
      machineRests: true,
      machineName: "DAEX Cloud",
    });

    try {
      await send();
      expect(listSpy).toHaveBeenCalledWith({ sessionId }, wokePin);
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(host.list({ sessionId })).toEqual([]);
      expect(heldChat(sessionId).gone).toEqual([]);

      // Resting-Cloud stale guest tick: after wake rejects with revision changed,
      // applyHeldChanges drops the stale tick AND refreshes host comments through
      // the woken pin so the guest's new rev 1 text appears immediately on screen.
      const guestComment = host.create(
        { sessionId, messageKey: "m2", messageExcerpt: "line", anchor, body: "Safe rev 0" },
        { author: { kind: "guest", userId: "user_guest", name: "Pat" } },
      );
      setThreadComments(sessionId, [guestComment]);
      changeThreadComment(sessionId, guestComment.id, { includeInNextSend: true }, { pin: syntheticPin, machineRests: true });
      expect(heldChat(sessionId).changes).toHaveLength(1);
      // Guest edits the comment to rev 1 on the host before Send wakes the computer.
      host.update({ sessionId, commentId: guestComment.id, body: "Edited rev 1" });
      await expect(send()).rejects.toThrow(/guest.*comment.*changed/i);
      expect(heldChat(sessionId).changes).toEqual([]);
      expect(visibleThreadComments(sessionId)).toMatchObject([
        { id: guestComment.id, body: "Edited rev 1", revision: 1, includeInNextSend: false },
      ]);

      // Nothing is held here now, and the guest edits it once more while the
      // computer rests: the send still reads it again, so the owner is asked.
      host.update({ sessionId, commentId: guestComment.id, includeInNextSend: true });
      setThreadComments(sessionId, host.list({ sessionId }));
      const atEnter = visibleThreadComments(sessionId);
      host.update({ sessionId, commentId: guestComment.id, body: "Edited rev 2" });
      expect((await send()).pin).toBe(wokePin);
      expect(guestCommentsForNextSend(atEnter, visibleThreadComments(sessionId))).toEqual({ picks: [], changed: true });
      // Unread, it stops: the host would skip the comment without a word.
      listSpy.mockRejectedValueOnce(new Error("The computer refused the read."));
      await expect(send()).rejects.toThrow(/^Not sent\./);
      // The next send owes that read, also when the pane reads the woken computer at the same time and slower.
      const newest = host.update({ sessionId, commentId: guestComment.id, body: "Edited rev 3" });
      let answerPane = () => {};
      let paneRead: Promise<boolean> | null = null;
      listSpy.mockImplementationOnce(async (args) => {
        paneRead = readHostThreadComments(sessionId, async () => {
          await new Promise<void>((resolve) => { answerPane = resolve; });
          return host.list(args);
        });
        return host.list(args);
      });
      let prepared = false;
      const awake = prepareDeviceHeldForSend({
        api,
        sessionId,
        pin: wokePin,
        attachments: [],
        carriesComments: true,
        machineRests: false,
        machineName: "DAEX Cloud",
      }).then(() => { prepared = true; });
      await vi.waitFor(() => expect(paneRead).not.toBeNull());
      // The send's own answer is in by now: it still waits for the read that replaced it.
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(prepared).toBe(false);
      answerPane();
      await awake;
      expect(visibleThreadComments(sessionId)).toEqual([newest]);
    } finally {
      resetThreadCommentsForTests(sessionId);
      fs.rmSync(dir, { recursive: true, force: true });
      replaceCloudConnectionTargets([]);
      replaceSavedChatLocations([]);
    }
  });
});
