import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_CHAT_ATTACHMENT_BYTES, legacyAttachmentCapMessage } from "../../../shared/chatAttachmentLimits";
import {
  stageAttachmentBytes,
  stageAttachmentCopy,
  stagedAttachmentDestPath,
} from "../../../shared/chatAttachmentStagingFs";
import type { AgentChatFileRef, OpenProjectBinding } from "../../../shared/types";
import { readImageFile } from "../../../main/services/chat/imageAttachmentConverter";
import { claimDraft, createDraft } from "../../../main/services/chat/draftService";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { browserAttachmentUploader } from "../../webclient/adapter/attachmentUpload";
import type { AdapterInfra } from "../../webclient/adapter/types";
import { NO_CHAT_MACHINE_MESSAGE } from "./chatMachinePin";
import {
  attachmentMachine,
  draftAttachmentSource,
  rememberAttachmentMachine,
  rememberDraftAttachmentSource,
} from "./draftAttachmentSources";
import {
  areDraftAttachmentsConfirmed,
  confirmOrRollbackCreatedDraftAttachments,
  hasClaimedAttachmentPathConflict,
  isAlreadyStagedProjectImagePath,
  preflightClaimedDraftAttachments,
  prepareDraftAttachmentsForSave,
  prepareSavedDraftAttachmentsForDuplicate,
  rememberClaimedDraftAttachmentMachine,
  resolveClaimedDraftAttachmentsForComposer,
  type DraftImageClaimPreflightApi,
  type DraftImageStagingApi,
} from "./draftImageStaging";
import {
  heldAttachmentImageDataUrl,
  holdAttachmentBytes,
  isHeldAttachmentPath,
  releaseHeldAttachments,
} from "./heldChatAttachments";

const PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const SMALL_PNG = Buffer.concat([PNG_HEADER, Buffer.from("synthetic-small-png-payload")]);

function makeSyntheticPng(totalBytes: number, seedByte: number): Buffer {
  const buf = Buffer.allocUnsafe(totalBytes);
  PNG_HEADER.copy(buf, 0);
  buf.fill(seedByte, PNG_HEADER.length);
  return buf;
}

function sha256(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function makeTempProjectDir(prefix: string): string {
  const tmpRoot = path.resolve(process.cwd(), "../../.ade/tmp");
  fs.mkdirSync(tmpRoot, { recursive: true });
  return fs.mkdtempSync(path.join(tmpRoot, `${prefix}-`));
}

const tempDirs: string[] = [];
const heldPathsToRelease: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  if (heldPathsToRelease.length > 0) {
    releaseHeldAttachments(heldPathsToRelease.splice(0));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("draftImageStaging", () => {
  it("proves 10–50 MiB images fail legacy readImageFile and survive copy-mode save/reopen byte-for-byte without lifting the 50 MiB cap", async () => {
    const projectRoot = makeTempProjectDir("draft-large-copy");
    tempDirs.push(projectRoot);
    const attachmentsDir = path.join(projectRoot, ".daex", "attachments");
    const externalDir = path.join(projectRoot, "user-files");
    fs.mkdirSync(externalDir, { recursive: true });

    const elevenMiB = 11 * 1024 * 1024;
    const pngBytes = makeSyntheticPng(elevenMiB, 0x5a);
    const expectedHash = sha256(pngBytes);
    const mutableSourcePath = path.join(externalDir, "large-capture.png");
    fs.writeFileSync(mutableSourcePath, pngBytes);

    // BEFORE: the legacy base64/readImageFile path ComposerDrafts used rejects 11 MiB images.
    await expect(readImageFile(mutableSourcePath)).rejects.toThrow(legacyAttachmentCapMessage("Image"));

    // AFTER: copy-mode staging copies via host-side stageAttachmentCopy up to 50 MiB,
    // creating an immutable UUID copy inside .daex/attachments.
    const binding: OpenProjectBinding = {
      kind: "local",
      key: `local:${projectRoot}`,
      rootPath: projectRoot,
      displayName: "Synthetic Project",
    };
    const api: DraftImageStagingApi = {
      getAttachmentStagingMode: vi.fn(async () => ({ mode: "copy" as const, maxBytes: MAX_CHAT_ATTACHMENT_BYTES })),
      stageFileAttachment: vi.fn(async ({ sourcePath, filename }) => (
        stageAttachmentCopy({ sourcePath, filename, attachmentsDir })
      )),
      saveTempAttachment: vi.fn(async () => {
        throw new Error("saveTempAttachment must not be used for copy-mode local files");
      }),
    };

    const prepared = await prepareDraftAttachmentsForSave({
      attachments: [{ path: mutableSourcePath, type: "image" }],
      operationBinding: binding,
      api,
      readImage: vi.fn(async () => {
        throw new Error("readImage must not be called for copy-mode local files");
      }),
    });

    expect(prepared).toHaveLength(1);
    const copiedPath = prepared![0]!.path;
    expect(copiedPath).not.toBe(mutableSourcePath);
    expect(isAlreadyStagedProjectImagePath(copiedPath, binding)).toBe(true);

    // Mutate and delete the original mutable file: the saved draft copy stays intact.
    fs.writeFileSync(mutableSourcePath, Buffer.from("mutated"));
    fs.unlinkSync(mutableSourcePath);

    // Persist through real draftService (SQLite) and reopen via claimDraft; verify bytes match 100%.
    const db = await openFreshKvDb(path.join(projectRoot, ".daex", "state.sqlite"), {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    });
    let claimed: ReturnType<typeof claimDraft>;
    try {
      const created = createDraft(db, {
        text: "Reopen 11 MiB screenshot",
        attachments: prepared!,
      });
      claimed = claimDraft(db, created.id);
    } finally {
      db.close();
    }
    expect(claimed?.attachments).toEqual([{ path: copiedPath, type: "image" }]);
    const restoredBytes = fs.readFileSync(claimed!.attachments![0]!.path);
    expect(restoredBytes.byteLength).toBe(elevenMiB);
    expect(sha256(restoredBytes)).toBe(expectedHash);

    // Re-saving the already-staged 11 MiB UUID image makes another independent copy.
    const rePrepared = await prepareDraftAttachmentsForSave({
      attachments: claimed!.attachments!,
      operationBinding: binding,
      api,
    });
    expect(rePrepared).toHaveLength(1);
    expect(rePrepared![0]!.path).not.toBe(copiedPath);
    expect(sha256(fs.readFileSync(rePrepared![0]!.path))).toBe(expectedHash);

    // Protocol cap (50 MiB) is NOT lifted: a >50 MiB file fails visibly.
    const overCapPath = path.join(externalDir, "over-cap.png");
    const fd = fs.openSync(overCapPath, "w");
    try {
      fs.writeSync(fd, PNG_HEADER, 0, PNG_HEADER.length, 0);
      fs.ftruncateSync(fd, MAX_CHAT_ATTACHMENT_BYTES + 1);
    } finally {
      fs.closeSync(fd);
    }
    await expect(prepareDraftAttachmentsForSave({
      attachments: [{ path: overCapPath, type: "image" }],
      operationBinding: binding,
      api,
    })).rejects.toThrow(/Maximum allowed size is 50 MB/i);
  });

  it("uses retry-safe web chunked and savePrivateTempAttachment APIs on lost replies with zero duplicated writes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const projectRoot = makeTempProjectDir("draft-web-retry");
    tempDirs.push(projectRoot);
    const attachmentsDir = path.join(projectRoot, ".daex", "attachments");
    fs.mkdirSync(attachmentsDir, { recursive: true });

    const binding: OpenProjectBinding = {
      kind: "remote",
      key: "remote:env-web:proj-web",
      targetId: "env-web",
      runtimeName: "host-web",
      projectId: "proj-web",
      rootPath: projectRoot,
      displayName: "Web Project",
    };

    // Host state faithfully modeling idempotent finish + uploadId-keyed savePrivateTempAttachment.
    const chunkedParts = new Map<string, { filename: string; chunks: Buffer[]; finished?: { path: string; byteLength: number; mimeType: string } }>();
    const privateSaved = new Map<string, { path: string; mimeType: string; byteLength: number }>();
    let finishCalls = 0;
    let privateSaveCalls = 0;
    let droppedFinishOnce = false;
    let droppedPrivateOnce = false;

    const supportedActions = new Set([
      "chat.beginTempFileAttachment",
      "chat.appendTempFileAttachmentChunk",
      "chat.finishTempFileAttachment",
      "chat.abortTempFileAttachment",
      "chat.savePrivateTempAttachment",
    ]);

    const sendHostCommand = async (action: string, args: Record<string, unknown>) => {
      if (action === "chat.beginTempFileAttachment") {
        const uploadId = `u-${crypto.randomUUID()}`;
        chunkedParts.set(uploadId, { filename: String(args.filename), chunks: [] });
        return { uploadId, chunkBytes: 524_288, maxBytes: MAX_CHAT_ATTACHMENT_BYTES };
      }
      if (action === "chat.appendTempFileAttachmentChunk") {
        const entry = chunkedParts.get(String(args.uploadId))!;
        const chunk = Buffer.from(String(args.base64), "base64");
        entry.chunks.push(chunk);
        return { uploadId: args.uploadId, receivedBytes: entry.chunks.reduce((n, b) => n + b.byteLength, 0) };
      }
      if (action === "chat.finishTempFileAttachment") {
        finishCalls += 1;
        const entry = chunkedParts.get(String(args.uploadId))!;
        if (!entry.finished) {
          const allBytes = Buffer.concat(entry.chunks);
          const { path: stagedPath } = await stageAttachmentBytes({
            content: allBytes,
            filename: entry.filename,
            attachmentsDir,
          });
          entry.finished = { path: stagedPath, byteLength: allBytes.byteLength, mimeType: "image/png" };
        }
        if (!droppedFinishOnce) {
          droppedFinishOnce = true;
          throw new Error("timeout");
        }
        return entry.finished;
      }
      if (action === "chat.savePrivateTempAttachment") {
        privateSaveCalls += 1;
        const uploadId = String(args.uploadId ?? "");
        let result = privateSaved.get(uploadId);
        if (!result) {
          const bytes = Buffer.from(String(args.base64), "base64");
          const deterministicName = crypto.createHash("sha256").update(uploadId).digest("hex").slice(0, 32);
          const destPath = stagedAttachmentDestPath(attachmentsDir, ".png", deterministicName);
          fs.writeFileSync(destPath, bytes);
          result = { path: destPath, mimeType: "image/png", byteLength: bytes.byteLength };
          privateSaved.set(uploadId, result);
        }
        if (!droppedPrivateOnce) {
          droppedPrivateOnce = true;
          throw new Error("timeout");
        }
        return result;
      }
      return null;
    };

    const infra = {
      client: {
        getStatus: () => ({ selectedEnvId: "env-web", readiness: "ready" }),
        getLinkEpoch: () => 1,
        willReconnect: () => true,
        sendCommand: (action: string, args: Record<string, unknown>) => sendHostCommand(action, args),
      },
      commands: {
        knowsActions: () => true,
        hasAction: (action: string) => supportedActions.has(action),
        call: (action: string, args: Record<string, unknown>) => sendHostCommand(action, args),
      },
      state: {
        getProjectId: () => "proj-web",
        getProject: () => ({ rootPath: projectRoot, displayName: "Web Project", baseRef: "main" }),
      },
    } as unknown as AdapterInfra;

    const api: DraftImageStagingApi = {
      getAttachmentStagingMode: vi.fn(async () => ({ mode: "chunked" as const, maxBytes: MAX_CHAT_ATTACHMENT_BYTES })),
      stageFileAttachment: vi.fn(async () => {
        throw new Error("Attachment upload is not available in the web client.");
      }),
      stageBrowserAttachment: browserAttachmentUploader(infra),
      saveTempAttachment: vi.fn(async () => {
        throw new Error("saveTempAttachment must not be used when chunked web upload is available");
      }),
    };

    const elevenMiBBytes = makeSyntheticPng(11 * 1024 * 1024, 0x33);
    const largeFile = new File([new Uint8Array(elevenMiBBytes)], "huge-web.png", { type: "image/png" });
    const largePath = path.join(attachmentsDir, `${crypto.randomUUID()}.png`);
    rememberDraftAttachmentSource(largePath, { kind: "browser", filename: "huge-web.png", file: largeFile });

    const heldPath = holdAttachmentBytes({
      data: SMALL_PNG.toString("base64"),
      filename: "pasted-held.png",
      mimeType: "image/png",
    })!;
    heldPathsToRelease.push(heldPath);

    let settled = false;
    const pending = prepareDraftAttachmentsForSave({
      attachments: [
        { path: largePath, type: "image" },
        { path: heldPath, type: "image" },
      ],
      operationBinding: binding,
      api,
      readImage: (p) => heldAttachmentImageDataUrl(p),
    }).finally(() => {
      settled = true;
    });

    // Advance fake timers only when linkSettled actually registers its reconnect timer.
    while (!settled) {
      if (vi.getTimerCount() > 0) {
        await vi.advanceTimersByTimeAsync(1_100);
      } else {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    const prepared = await pending;

    expect(prepared).toHaveLength(2);
    expect(finishCalls).toBe(2);
    expect(privateSaveCalls).toBe(2);
    expect(prepared!.some((item) => isHeldAttachmentPath(item.path))).toBe(false);

    // Exactly two files written on disk — lost replies produced ZERO duplicate files!
    const filesOnDisk = fs.readdirSync(attachmentsDir).sort();
    expect(filesOnDisk).toHaveLength(2);
    expect(sha256(fs.readFileSync(prepared![0]!.path))).toBe(sha256(elevenMiBBytes));
    expect(sha256(fs.readFileSync(prepared![1]!.path))).toBe(sha256(SMALL_PNG));
  });

  it("verifies already-staged 10–50 MiB UUID images on remote/web reload while rejecting arbitrary mutable paths and missing files", async () => {
    const projectRoot = makeTempProjectDir("draft-reopen-remote");
    tempDirs.push(projectRoot);
    const attachmentsDir = path.join(projectRoot, ".daex", "attachments");
    fs.mkdirSync(attachmentsDir, { recursive: true });

    const binding: OpenProjectBinding = {
      kind: "remote",
      key: `remote:env-1:${projectRoot}`,
      targetId: "env-1",
      runtimeName: "remote-mac",
      projectId: "proj-1",
      rootPath: projectRoot,
      displayName: "Remote Project",
    };

    const stagedUuidPath = path.join(attachmentsDir, `${crypto.randomUUID()}.png`);
    const mutableHugePath = path.join(projectRoot, "assets", "mutable-huge.png");
    const nonUuidInAttachments = path.join(attachmentsDir, "mutable-name.png");
    fs.mkdirSync(path.dirname(mutableHugePath), { recursive: true });

    const largeBytes = makeSyntheticPng(11 * 1024 * 1024, 0x77);
    fs.writeFileSync(stagedUuidPath, largeBytes);
    fs.writeFileSync(mutableHugePath, largeBytes);
    fs.writeFileSync(nonUuidInAttachments, largeBytes);

    const api: DraftImageStagingApi = {
      getAttachmentStagingMode: vi.fn(async () => ({ mode: "chunked" as const, maxBytes: MAX_CHAT_ATTACHMENT_BYTES })),
      stageFileAttachment: vi.fn(async () => {
        throw new Error("not used");
      }),
      stageBrowserAttachment: vi.fn(async () => {
        throw new Error("not used when source is absent after reload");
      }),
      saveTempAttachment: vi.fn(async () => {
        throw new Error("not used");
      }),
    };

    const readImage = async (filePath: string) => {
      const { data, mimeType } = await readImageFile(filePath);
      return { dataUrl: `data:${mimeType};base64,${data.toString("base64")}` };
    };

    // 1. Already-staged UUID >10 MiB image exists on host (readImageFile stat() passed before 10 MiB cap): preserved.
    const preserved = await prepareDraftAttachmentsForSave({
      attachments: [{ path: stagedUuidPath, type: "image" }],
      operationBinding: binding,
      api,
      readImage,
    });
    expect(preserved).toEqual([{ path: stagedUuidPath, type: "image" }]);

    // 2. Arbitrary mutable >10 MiB path outside .daex/attachments/<uuid>: MUST fail visibly.
    await expect(prepareDraftAttachmentsForSave({
      attachments: [{ path: mutableHugePath, type: "image" }],
      operationBinding: binding,
      api,
      readImage,
    })).rejects.toThrow(legacyAttachmentCapMessage("Image"));

    // 3. Mutable non-UUID name inside .daex/attachments: MUST fail visibly.
    await expect(prepareDraftAttachmentsForSave({
      attachments: [{ path: nonUuidInAttachments, type: "image" }],
      operationBinding: binding,
      api,
      readImage,
    })).rejects.toThrow(legacyAttachmentCapMessage("Image"));

    // 4. Traversal or foreign-root path: never considered already-staged.
    expect(isAlreadyStagedProjectImagePath(
      path.join(attachmentsDir, "..", "secrets", `${crypto.randomUUID()}.png`),
      binding,
    )).toBe(false);
    expect(isAlreadyStagedProjectImagePath(
      `/other-project/.daex/attachments/${crypto.randomUUID()}.png`,
      binding,
    )).toBe(false);

    // 5. Missing/deleted staged UUID file: fails visibly with ENOENT, never reused.
    fs.unlinkSync(stagedUuidPath);
    await expect(prepareDraftAttachmentsForSave({
      attachments: [{ path: stagedUuidPath, type: "image" }],
      operationBinding: binding,
      api,
      readImage,
    })).rejects.toThrow(/ENOENT/);
  });

  it("fails visibly on old hosts without retrying saveTempAttachment and falls back cleanly when copyTempAttachment is unavailable", async () => {
    const projectRoot = makeTempProjectDir("draft-old-host");
    tempDirs.push(projectRoot);
    const attachmentsDir = path.join(projectRoot, ".daex", "attachments");
    const binding: OpenProjectBinding = {
      kind: "local",
      key: `local:${projectRoot}`,
      rootPath: projectRoot,
      displayName: "Local Project",
    };

    const smallPath = path.join(projectRoot, "small.png");
    fs.writeFileSync(smallPath, SMALL_PNG);

    // Old host returning { path: "" } on base64 mode: fails visibly, single call (no blind retry).
    const emptySave = vi.fn(async () => ({ path: "" }));
    await expect(prepareDraftAttachmentsForSave({
      attachments: [{ path: smallPath, type: "image" }],
      operationBinding: binding,
      api: {
        getAttachmentStagingMode: vi.fn(async () => ({ mode: "base64" as const, maxBytes: 10 * 1024 * 1024 })),
        stageFileAttachment: vi.fn(async () => {
          throw new Error("unused");
        }),
        saveTempAttachment: emptySave,
      },
      readImage: async () => ({ dataUrl: `data:image/png;base64,${SMALL_PNG.toString("base64")}` }),
    })).rejects.toThrow(/did not return a path/i);
    expect(emptySave).toHaveBeenCalledTimes(1);

    // Old local daemon lacking chat.copyTempAttachment: falls back to readImage + saveTempAttachment for <=10 MiB.
    const fallbackSave = vi.fn(async ({ data, filename }: { data: string; filename?: string }) => (
      stageAttachmentBytes({ content: Buffer.from(data, "base64"), filename, attachmentsDir })
    ));
    const prepared = await prepareDraftAttachmentsForSave({
      attachments: [{ path: smallPath, type: "image" }],
      operationBinding: binding,
      api: {
        getAttachmentStagingMode: vi.fn(async () => ({ mode: "copy" as const, maxBytes: MAX_CHAT_ATTACHMENT_BYTES })),
        stageFileAttachment: vi.fn(async () => {
          throw new Error("Unknown action: chat.copyTempAttachment");
        }),
        saveTempAttachment: fallbackSave,
      },
      readImage: async () => ({ dataUrl: `data:image/png;base64,${SMALL_PNG.toString("base64")}` }),
    });
    expect(prepared).toHaveLength(1);
    expect(fallbackSave).toHaveBeenCalledTimes(1);
    expect(sha256(fs.readFileSync(prepared![0]!.path))).toBe(sha256(SMALL_PNG));

    // Desktop remote direct HTTP (mode: "upload"): streams 11 MiB local source; if local source is gone, falls back to remote readImage.
    const remoteBinding: OpenProjectBinding = {
      kind: "remote",
      key: `remote:env-upload:${projectRoot}`,
      targetId: "env-upload",
      runtimeName: "Remote Host",
      projectId: "proj-upload",
      rootPath: projectRoot,
      displayName: "Remote Upload Project",
    };
    const localLargeSource = path.join(projectRoot, "desktop-remote-11mib.png");
    const elevenMiB = makeSyntheticPng(11 * 1024 * 1024, 0x42);
    fs.writeFileSync(localLargeSource, elevenMiB);
    const remoteStagedPath = path.join(attachmentsDir, `${crypto.randomUUID()}.png`);
    rememberDraftAttachmentSource(remoteStagedPath, {
      kind: "local",
      sourcePath: localLargeSource,
      filename: "desktop-remote-11mib.png",
    });
    const uploadedViaHttp = await prepareDraftAttachmentsForSave({
      attachments: [{ path: remoteStagedPath, type: "image" }],
      operationBinding: remoteBinding,
      api: {
        getAttachmentStagingMode: vi.fn(async () => ({ mode: "upload" as const, maxBytes: MAX_CHAT_ATTACHMENT_BYTES })),
        stageFileAttachment: vi.fn(async ({ sourcePath, filename }) => (
          stageAttachmentCopy({ sourcePath, filename, attachmentsDir })
        )),
        saveTempAttachment: vi.fn(async () => {
          throw new Error("saveTempAttachment must not be used when HTTP upload succeeds");
        }),
      },
    });
    expect(uploadedViaHttp).toHaveLength(1);
    expect(sha256(fs.readFileSync(uploadedViaHttp![0]!.path))).toBe(sha256(elevenMiB));

    // When the original local file is deleted, mode: "upload" falls back to remote readImage (preserving existing remote copy).
    const missingSourceRemotePath = path.join(attachmentsDir, `${crypto.randomUUID()}.png`);
    rememberDraftAttachmentSource(missingSourceRemotePath, {
      kind: "local",
      sourcePath: path.join(projectRoot, "deleted-original.png"),
      filename: "deleted-original.png",
    });
    const remoteFallbackSave = vi.fn(async ({ data, filename }: { data: string; filename?: string }) => (
      stageAttachmentBytes({ content: Buffer.from(data, "base64"), filename, attachmentsDir })
    ));
    const fellBack = await prepareDraftAttachmentsForSave({
      attachments: [{ path: missingSourceRemotePath, type: "image" }],
      operationBinding: remoteBinding,
      api: {
        getAttachmentStagingMode: vi.fn(async () => ({ mode: "upload" as const, maxBytes: MAX_CHAT_ATTACHMENT_BYTES })),
        stageFileAttachment: vi.fn(async () => {
          throw new Error("Attachment path is not allowed.");
        }),
        saveTempAttachment: remoteFallbackSave,
      },
      readImage: async () => ({ dataUrl: `data:image/png;base64,${SMALL_PNG.toString("base64")}` }),
    });
    expect(fellBack).toHaveLength(1);
    expect(remoteFallbackSave).toHaveBeenCalledTimes(1);
  });

  it("handles mixed images, duplicate paths, missing binding, foreign machine owner, and concurrent switches safely", async () => {
    const projectRoot = makeTempProjectDir("draft-mixed");
    tempDirs.push(projectRoot);
    const attachmentsDir = path.join(projectRoot, ".daex", "attachments");
    const binding: OpenProjectBinding = {
      kind: "local",
      key: `local:${projectRoot}`,
      rootPath: projectRoot,
      displayName: "Local Project",
    };
    const foreignBinding: OpenProjectBinding = {
      kind: "remote",
      key: "remote:other-host:proj-2",
      targetId: "other-host",
      runtimeName: "Other Mac",
      projectId: "proj-2",
      rootPath: "/other/repo",
      displayName: "Other Project",
    };

    const imgA = path.join(projectRoot, "a.png");
    fs.writeFileSync(imgA, SMALL_PNG);
    const heldPath = holdAttachmentBytes({
      data: SMALL_PNG.toString("base64"),
      filename: "held.png",
      mimeType: "image/png",
    })!;
    heldPathsToRelease.push(heldPath);

    // 1. Missing binding fails closed BEFORE any staging mode probe or image read.
    const probeSpy = vi.fn(async () => ({ mode: "copy" as const, maxBytes: MAX_CHAT_ATTACHMENT_BYTES }));
    const readSpy = vi.fn(async () => ({ dataUrl: `data:image/png;base64,${SMALL_PNG.toString("base64")}` }));
    await expect(prepareDraftAttachmentsForSave({
      attachments: [{ path: imgA, type: "image" }],
      operationBinding: null,
      api: {
        getAttachmentStagingMode: probeSpy,
        stageFileAttachment: vi.fn(async () => ({ path: "" })),
        saveTempAttachment: vi.fn(async () => ({ path: "" })),
      },
      readImage: readSpy,
    })).rejects.toThrow(NO_CHAT_MACHINE_MESSAGE);
    expect(probeSpy).not.toHaveBeenCalled();
    expect(readSpy).not.toHaveBeenCalled();

    // 2. Foreign machine owner refuses before staging.
    const foreignImg = path.join(projectRoot, "foreign.png");
    rememberAttachmentMachine(foreignImg, foreignBinding);
    await expect(prepareDraftAttachmentsForSave({
      attachments: [{ path: foreignImg, type: "image" }],
      operationBinding: binding,
      api: {
        getAttachmentStagingMode: probeSpy,
        stageFileAttachment: vi.fn(async () => ({ path: "" })),
        saveTempAttachment: vi.fn(async () => ({ path: "" })),
      },
      readImage: readSpy,
    })).rejects.toThrow(/Finish moving the draft's images/i);

    // 3. Mixed batch (image-url + duplicate local path + held image) produces distinct durable copies.
    const copyApi: DraftImageStagingApi = {
      getAttachmentStagingMode: vi.fn(async () => ({ mode: "copy" as const, maxBytes: MAX_CHAT_ATTACHMENT_BYTES })),
      stageFileAttachment: vi.fn(async ({ sourcePath, filename }) => (
        stageAttachmentCopy({ sourcePath, filename, attachmentsDir })
      )),
      saveTempAttachment: vi.fn(async ({ data, filename }) => (
        stageAttachmentBytes({ content: Buffer.from(data, "base64"), filename, attachmentsDir })
      )),
    };
    const imageUrl: AgentChatFileRef = {
      path: "https://example.invalid/diagram.png",
      type: "image-url",
      url: "https://example.invalid/diagram.png",
    };
    const mixed = await prepareDraftAttachmentsForSave({
      attachments: [
        imageUrl,
        { path: imgA, type: "image" },
        { path: imgA, type: "image" },
        { path: heldPath, type: "image" },
      ],
      operationBinding: binding,
      api: copyApi,
      readImage: (p) => heldAttachmentImageDataUrl(p),
    });
    expect(mixed).toHaveLength(4);
    expect(mixed![0]).toEqual(imageUrl);
    expect(mixed![1]!.path).not.toBe(mixed![2]!.path);
    expect(isHeldAttachmentPath(mixed![3]!.path)).toBe(false);

    // 4. Mid-await switch (shouldContinue returning false or throwing superseded error) stops remaining uploads.
    let stagedCount = 0;
    let keepGoing = true;
    const abortingApi: DraftImageStagingApi = {
      getAttachmentStagingMode: vi.fn(async () => ({ mode: "copy" as const, maxBytes: MAX_CHAT_ATTACHMENT_BYTES })),
      stageFileAttachment: vi.fn(async ({ sourcePath, filename }) => {
        stagedCount += 1;
        keepGoing = false;
        return stageAttachmentCopy({ sourcePath, filename, attachmentsDir });
      }),
      saveTempAttachment: vi.fn(async () => ({ path: "" })),
    };
    const aborted = await prepareDraftAttachmentsForSave({
      attachments: [{ path: imgA, type: "image" }, { path: imgA, type: "image" }],
      operationBinding: binding,
      api: abortingApi,
      shouldContinue: () => keepGoing,
    });
    expect(aborted).toBeNull();
    expect(stagedCount).toBe(1);

    let throwAfterFirst = false;
    await expect(prepareDraftAttachmentsForSave({
      attachments: [{ path: imgA, type: "image" }, { path: imgA, type: "image" }],
      operationBinding: binding,
      api: {
        ...abortingApi,
        stageFileAttachment: vi.fn(async ({ sourcePath, filename }) => {
          throwAfterFirst = true;
          return stageAttachmentCopy({ sourcePath, filename, attachmentsDir });
        }),
      },
      shouldContinue: () => {
        if (throwAfterFirst) throw new Error("DraftOperationSupersededError");
        return true;
      },
    })).rejects.toThrow("DraftOperationSupersededError");
  });

  it("records claimed draft image machine ownership without clobbering existing owners or portable attachments", () => {
    const bindingA: OpenProjectBinding = {
      kind: "remote",
      key: "remote:env-a:proj-a",
      targetId: "env-a",
      runtimeName: "Mac A",
      projectId: "proj-a",
      rootPath: "/repo-a",
      displayName: "Repo A",
    };
    const bindingB: OpenProjectBinding = {
      kind: "local",
      key: "local:/repo-b",
      rootPath: "/repo-b",
      displayName: "Repo B",
    };

    const freshPath = `/repo-a/.daex/attachments/${crypto.randomUUID()}.png`;
    const preOwnedPath = `/repo-b/.daex/attachments/${crypto.randomUUID()}.png`;
    const urlRef: AgentChatFileRef = {
      path: "https://example.invalid/pic.png",
      type: "image-url",
      url: "https://example.invalid/pic.png",
    };
    const heldRef: AgentChatFileRef = {
      path: `ade-held:${crypto.randomUUID()}/held.png`,
      type: "image",
    };

    rememberAttachmentMachine(preOwnedPath, bindingB);
    rememberClaimedDraftAttachmentMachine({ path: freshPath, type: "image" }, bindingA);
    rememberClaimedDraftAttachmentMachine({ path: preOwnedPath, type: "image" }, bindingA);
    rememberClaimedDraftAttachmentMachine(urlRef, bindingA);
    rememberClaimedDraftAttachmentMachine(heldRef, bindingA);
    rememberClaimedDraftAttachmentMachine({ path: "relative/img.png", type: "image" }, bindingA);
    rememberClaimedDraftAttachmentMachine({ path: `/repo-a/notes-${crypto.randomUUID()}.txt`, type: "file" }, bindingA);

    expect(attachmentMachine(freshPath)?.key).toBe(bindingA.key);
    expect(attachmentMachine(preOwnedPath)?.key).toBe(bindingB.key);
    expect(attachmentMachine(urlRef.path)).toBeNull();
    expect(attachmentMachine(heldRef.path)).toBeNull();
    expect(attachmentMachine("relative/img.png")).toBeNull();
  });

  it("preflights colliding claimed paths strictly from B without touching A or issuing RPCs on ordinary reopens", async () => {
    const projectRoot = makeTempProjectDir("draft-claim-conflict");
    tempDirs.push(projectRoot);
    const attachmentsDir = path.join(projectRoot, ".daex", "attachments");
    fs.mkdirSync(attachmentsDir, { recursive: true });

    const bindingA: OpenProjectBinding = {
      kind: "remote",
      key: "remote:env-a:proj-shared",
      targetId: "env-a",
      runtimeName: "Mac A",
      projectId: "proj-shared",
      rootPath: projectRoot,
      displayName: "Shared Repo",
    };
    const bindingLocalB: OpenProjectBinding = {
      kind: "local",
      key: `local:${projectRoot}`,
      rootPath: projectRoot,
      displayName: "Shared Repo",
    };
    const bindingRemoteB: OpenProjectBinding = {
      kind: "remote",
      key: "remote:env-b:proj-shared",
      targetId: "env-b",
      runtimeName: "Mac B",
      projectId: "proj-shared",
      rootPath: projectRoot,
      displayName: "Shared Repo",
    };

    const pngA = Buffer.concat([PNG_HEADER, Buffer.from("machine-A-bytes")]);
    const pngB = Buffer.concat([PNG_HEADER, Buffer.from("machine-B-bytes")]);
    const elevenMiBB = makeSyntheticPng(11 * 1024 * 1024, 0x2c);

    // 1. Ordinary non-conflicting reopen issues ZERO preflight RPCs.
    const ordinaryPath = path.join(attachmentsDir, `${crypto.randomUUID()}.png`);
    const zeroRpcApi: DraftImageClaimPreflightApi = {
      getAttachmentStagingMode: vi.fn(async () => ({ mode: "copy" as const, maxBytes: MAX_CHAT_ATTACHMENT_BYTES })),
      stageFileAttachment: vi.fn(async () => ({ path: "" })),
      saveTempAttachment: vi.fn(async () => ({ path: "" })),
      getImageDataUrl: vi.fn(async () => ({ dataUrl: "" })),
    };
    const ordinary = await preflightClaimedDraftAttachments({
      attachments: [{ path: ordinaryPath, type: "image" }],
      operationBinding: bindingRemoteB,
      api: zeroRpcApi,
    });
    expect(ordinary?.resolvedPaths.size).toBe(0);
    expect(zeroRpcApi.getAttachmentStagingMode).not.toHaveBeenCalled();
    expect(zeroRpcApi.getImageDataUrl).not.toHaveBeenCalled();
    expect(zeroRpcApi.stageFileAttachment).not.toHaveBeenCalled();
    expect(zeroRpcApi.saveTempAttachment).not.toHaveBeenCalled();

    // 2. Local B (copy mode) with 11 MiB colliding path: stages distinct copy on B while preserving A's owner & bytes.
    const collidingLargePath = path.join(attachmentsDir, `${crypto.randomUUID()}.png`);
    fs.writeFileSync(collidingLargePath, elevenMiBB);
    rememberAttachmentMachine(collidingLargePath, bindingA);
    rememberDraftAttachmentSource(collidingLargePath, { kind: "bytes", data: pngA.toString("base64"), filename: "a.png" });

    const localCopyApi: DraftImageClaimPreflightApi = {
      getAttachmentStagingMode: vi.fn(async () => ({ mode: "copy" as const, maxBytes: MAX_CHAT_ATTACHMENT_BYTES })),
      stageFileAttachment: vi.fn(async ({ sourcePath, filename }) => (
        stageAttachmentCopy({ sourcePath, filename, attachmentsDir })
      )),
      saveTempAttachment: vi.fn(async () => {
        throw new Error("saveTempAttachment must not be used for copy-mode conflict");
      }),
      getImageDataUrl: vi.fn(async () => {
        throw new Error("getImageDataUrl must not be used for copy-mode conflict");
      }),
    };
    const localPreflight = await preflightClaimedDraftAttachments({
      attachments: [{ path: collidingLargePath, type: "image" }, { path: collidingLargePath, type: "image" }],
      operationBinding: bindingLocalB,
      api: localCopyApi,
    });
    expect(localCopyApi.stageFileAttachment).toHaveBeenCalledTimes(1);
    const localResolved = resolveClaimedDraftAttachmentsForComposer({
      attachments: [{ path: collidingLargePath, type: "image" }],
      operationBinding: bindingLocalB,
      preflightResolvedPaths: localPreflight!.resolvedPaths,
    });
    expect(localResolved.ok).toBe(true);
    if (localResolved.ok) {
      const distinctPath = localResolved.attachments[0]!.path;
      expect(distinctPath).not.toBe(collidingLargePath);
      expect(sha256(fs.readFileSync(distinctPath))).toBe(sha256(elevenMiBB));
    }
    // Machine A's owner & source bytes are completely untouched!
    expect(attachmentMachine(collidingLargePath)?.key).toBe(bindingA.key);
    expect(draftAttachmentSource(collidingLargePath)).toMatchObject({ kind: "bytes", data: pngA.toString("base64") });

    // 3. Remote B <=10 MiB colliding path AND unowned stale source: reads strictly from pinned B, never A or cached source!
    const collidingSmallPath = path.join(attachmentsDir, `${crypto.randomUUID()}.png`);
    const staleSourcePath = path.join(attachmentsDir, `${crypto.randomUUID()}.png`);
    fs.writeFileSync(collidingSmallPath, pngB);
    fs.writeFileSync(staleSourcePath, pngB);
    rememberAttachmentMachine(collidingSmallPath, bindingA);
    rememberDraftAttachmentSource(collidingSmallPath, { kind: "bytes", data: pngA.toString("base64"), filename: "a.png" });
    // Unowned stale source (no attachmentMachine entry, e.g. evicted non-image filename):
    rememberDraftAttachmentSource(staleSourcePath, { kind: "bytes", data: pngA.toString("base64"), filename: "stale-blob" });
    expect(hasClaimedAttachmentPathConflict(staleSourcePath, bindingRemoteB)).toBe(true);
    // rememberClaimedDraftAttachmentMachine must refuse to bind an unowned stale source.
    rememberClaimedDraftAttachmentMachine({ path: staleSourcePath, type: "image" }, bindingRemoteB);
    expect(attachmentMachine(staleSourcePath)).toBeNull();

    const remoteApi: DraftImageClaimPreflightApi = {
      getAttachmentStagingMode: vi.fn(async () => ({ mode: "base64" as const, maxBytes: 10 * 1024 * 1024 })),
      stageFileAttachment: vi.fn(async () => ({ path: "" })),
      getImageDataUrl: vi.fn(async (filePath: string, pin?: OpenProjectBinding | null) => {
        expect(pin?.key).toBe(bindingRemoteB.key);
        const { data, mimeType } = await readImageFile(filePath);
        return { dataUrl: `data:${mimeType};base64,${data.toString("base64")}` };
      }),
      saveTempAttachment: vi.fn(async ({ data, filename }: { data: string; filename?: string }) => (
        stageAttachmentBytes({ content: Buffer.from(data, "base64"), filename, attachmentsDir })
      )),
    };
    const remotePreflight = await preflightClaimedDraftAttachments({
      attachments: [{ path: collidingSmallPath, type: "image" }, { path: staleSourcePath, type: "image" }],
      operationBinding: bindingRemoteB,
      api: remoteApi,
    });
    const resolvedSmall = remotePreflight!.resolvedPaths.get(collidingSmallPath)!;
    const resolvedStale = remotePreflight!.resolvedPaths.get(staleSourcePath)!;
    expect(resolvedSmall).not.toBe(collidingSmallPath);
    expect(resolvedStale).not.toBe(staleSourcePath);
    expect(sha256(fs.readFileSync(resolvedSmall))).toBe(sha256(pngB));
    expect(sha256(fs.readFileSync(resolvedStale))).toBe(sha256(pngB));
    // A's cached bytes & owner remain intact.
    expect(attachmentMachine(collidingSmallPath)?.key).toBe(bindingA.key);
    expect(draftAttachmentSource(collidingSmallPath)).toMatchObject({ kind: "bytes", data: pngA.toString("base64") });

    // 4. Remote B >10 MiB colliding path fails visibly BEFORE claim (never reuses colliding path).
    await expect(preflightClaimedDraftAttachments({
      attachments: [{ path: collidingLargePath, type: "image" }],
      operationBinding: bindingRemoteB,
      api: remoteApi,
    })).rejects.toThrow(/conflicts with another machine and cannot be copied on this host/i);

    // 5. Post-claim recheck catches a NEW conflict that appeared after preflight (or different claimed path).
    const newConflictAfterClaim = resolveClaimedDraftAttachmentsForComposer({
      attachments: [{ path: collidingSmallPath, type: "image" }],
      operationBinding: bindingRemoteB,
      preflightResolvedPaths: new Map(),
    });
    expect(newConflictAfterClaim.ok).toBe(false);
  });

  it("validates duplicated draft attachments without trusting foreign caches and rolls back only broken newly created copies", async () => {
    const bindingA: OpenProjectBinding = {
      kind: "remote",
      key: "remote:env-a:proj-dup",
      targetId: "env-a",
      runtimeName: "Mac A",
      projectId: "proj-dup",
      rootPath: "/shared/repo",
      displayName: "Shared Repo",
    };
    const bindingB: OpenProjectBinding = {
      kind: "remote",
      key: "remote:env-b:proj-dup",
      targetId: "env-b",
      runtimeName: "Mac B",
      projectId: "proj-dup",
      rootPath: "/shared/repo",
      displayName: "Shared Repo",
    };

    const img1: AgentChatFileRef = { path: `/shared/repo/.daex/attachments/${crypto.randomUUID()}.png`, type: "image" };
    const img2: AgentChatFileRef = { path: `/shared/repo/.daex/attachments/${crypto.randomUUID()}.png`, type: "image" };
    const urlRef: AgentChatFileRef = { path: "https://example.invalid/pic.png", type: "image-url", url: "https://example.invalid/pic.png" };
    const baseEntry = {
      id: "orig-draft-1",
      text: "Original text",
      createdAt: "2026-12-29T10:00:00.000Z",
      provider: "codex",
      modelId: "gpt-5",
      attachments: [img1, img1, urlRef],
      attachmentCount: 3,
      attachmentsAvailable: true,
    };

    // Machine A happens to have an open composer at the exact same path string `img1.path`:
    // duplicating B's saved draft must neither fail nor touch A's owner/source bytes.
    const pngA = Buffer.concat([PNG_HEADER, Buffer.from("machine-A-unrelated-bytes")]).toString("base64");
    rememberAttachmentMachine(img1.path, bindingA);
    rememberDraftAttachmentSource(img1.path, { kind: "bytes", data: pngA, filename: "a.png" });

    // 1. Pre-create validation forwards saved paths (incl. duplicate paths) with zero mutations to A.
    const forwarded = prepareSavedDraftAttachmentsForDuplicate(baseEntry, bindingB);
    expect(forwarded).toEqual([img1, img1, urlRef]);
    expect(attachmentMachine(img1.path)?.key).toBe(bindingA.key);
    expect(draftAttachmentSource(img1.path)).toMatchObject({ kind: "bytes", data: pngA });

    // 2. Refusals before create: missing binding, foreign/unavailable, incomplete count, held, non-draftable.
    expect(() => prepareSavedDraftAttachmentsForDuplicate(baseEntry, null)).toThrow(NO_CHAT_MACHINE_MESSAGE);
    expect(() => prepareSavedDraftAttachmentsForDuplicate({
      ...baseEntry,
      attachments: [],
      attachmentCount: 2,
      attachmentsAvailable: false,
    }, bindingB)).toThrow(/live on the machine/i);
    expect(() => prepareSavedDraftAttachmentsForDuplicate({
      ...baseEntry,
      attachments: [img1],
      attachmentCount: 2,
      attachmentsAvailable: true,
    }, bindingB)).toThrow(/live on the machine/i);
    expect(() => prepareSavedDraftAttachmentsForDuplicate({
      ...baseEntry,
      attachments: [{ path: `ade-held:${crypto.randomUUID()}/temp.png`, type: "image" }],
      attachmentCount: 1,
    }, bindingB)).toThrow(/not saved to this computer/i);
    expect(() => prepareSavedDraftAttachmentsForDuplicate({
      ...baseEntry,
      attachments: [{ path: "/shared/repo/notes.txt", type: "file" }],
      attachmentCount: 1,
    }, bindingB)).toThrow(/unsupported attachment/i);

    // 3. Multiset confirmation catches partial drops on duplicate paths ([img1, img1] -> [img1]) and unavailable flags.
    expect(areDraftAttachmentsConfirmed([img1, img1, urlRef], {
      ...baseEntry,
      id: "copy-ok",
      attachments: [img1, urlRef, img1],
      attachmentCount: 3,
      attachmentsAvailable: true,
    })).toBe(true);
    expect(areDraftAttachmentsConfirmed([img1, img1], {
      ...baseEntry,
      id: "copy-deduped-drop",
      attachments: [img1],
      attachmentCount: 1,
      attachmentsAvailable: true,
    })).toBe(false);
    expect(areDraftAttachmentsConfirmed([img1], {
      ...baseEntry,
      id: "copy-unavail",
      attachments: [img1],
      attachmentCount: 1,
      attachmentsAvailable: false,
    })).toBe(false);

    // 4. Old host silently dropping images: narrowly rolls back ONLY created.id (never sourceEntryId), no retry.
    const deleteSpy = vi.fn(async () => true);
    await expect(confirmOrRollbackCreatedDraftAttachments({
      expectedAttachments: [img1, img2],
      created: { ...baseEntry, id: "broken-copy-1", attachments: [img1], attachmentCount: 1 },
      operationBinding: bindingB,
      sourceEntryId: baseEntry.id,
      draftsApi: { delete: deleteSpy },
    })).rejects.toThrow(/could not preserve the attached images/i);
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledWith({ id: "broken-copy-1" }, bindingB);

    // 5. Never deletes sourceEntryId even if a broken host echoes it, and never deletes after signout/account switch.
    deleteSpy.mockClear();
    await expect(confirmOrRollbackCreatedDraftAttachments({
      expectedAttachments: [img1],
      created: { ...baseEntry, id: baseEntry.id, attachments: [], attachmentCount: 0 },
      operationBinding: bindingB,
      sourceEntryId: baseEntry.id,
      draftsApi: { delete: deleteSpy },
    })).rejects.toThrow(/could not preserve the attached images/i);
    expect(deleteSpy).not.toHaveBeenCalled();

    await expect(confirmOrRollbackCreatedDraftAttachments({
      expectedAttachments: [img1],
      created: { ...baseEntry, id: "broken-copy-2", attachments: [], attachmentCount: 0 },
      operationBinding: bindingB,
      sourceEntryId: baseEntry.id,
      canRollback: () => false,
      draftsApi: { delete: deleteSpy },
    })).rejects.toThrow(/could not preserve the attached images/i);
    expect(deleteSpy).not.toHaveBeenCalled();

    // A false result or lost reply cannot establish that the scheduled send was removed.
    for (const result of [true, false, new Error("lost reply")]) {
      const remove = vi.fn(async () => {
        if (result instanceof Error) throw result;
        return result;
      });
      await expect(confirmOrRollbackCreatedDraftAttachments({
        expectedAttachments: [img1],
        created: { ...baseEntry, id: "incomplete-schedule", attachments: [], attachmentCount: 0 },
        operationBinding: bindingB,
        scheduled: true,
        draftsApi: { delete: remove },
      })).rejects.toMatchObject({ rollbackConfirmed: result === true });
      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledWith({ id: "incomplete-schedule" }, bindingB);
    }
  });
});
