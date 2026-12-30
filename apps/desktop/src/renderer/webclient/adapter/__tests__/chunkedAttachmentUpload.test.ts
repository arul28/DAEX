import { describe, expect, it } from "vitest";
import { browserAttachmentUploader } from "../attachmentUpload";
import { createAgentChatNamespace } from "../agentChat";
import type { AdapterInfra } from "../types";

const BEGIN = "chat.beginTempFileAttachment";
const APPEND = "chat.appendTempFileAttachmentChunk";
const FINISH = "chat.finishTempFileAttachment";
const ABORT = "chat.abortTempFileAttachment";
const ACTIONS = new Set([BEGIN, APPEND, FINISH, ABORT, "chat.getImageDataUrl", "chat.getAttachmentChunk"]);
const CHUNK = 524_288;

const PIN = {
  kind: "remote" as const,
  key: "remote:env-1:project-1",
  targetId: "env-1",
  runtimeName: "host",
  projectId: "project-1",
  rootPath: "/repo",
  displayName: "Repo",
};

function makeUploader(send: (action: string, args: Record<string, unknown>, opts?: { projectId?: string | null }) => Promise<unknown>) {
  let selectedEnvId = "env-1";
  let projectId: string | null = "project-1";
  const infra = {
    events: { on: () => () => {} },
    addDispose: () => {},
    client: {
      onChatEvent: () => () => {},
      getStatus: () => ({ selectedEnvId }),
      getLinkEpoch: () => 1,
      sendCommand: (action: string, args: Record<string, unknown>, opts?: { projectId?: string | null }) =>
        send(action, args, opts),
    },
    commands: {
      knowsActions: () => true,
      hasAction: (action: string) => ACTIONS.has(action),
      call: (action: string, args: Record<string, unknown>) => send(action, args, { projectId }),
    },
    state: {
      getProjectId: () => projectId,
      getProject: () => ({ rootPath: "/repo", displayName: "Repo", baseRef: "main" }),
    },
  } as unknown as AdapterInfra;

  return {
    infra,
    stage: browserAttachmentUploader(infra),
    setEnv: (envId: string) => { selectedEnvId = envId; },
    setProject: (next: string | null) => { projectId = next; },
  };
}

it("never combines staged image bytes from two projects or accepts a truncated last slice", async () => {
  const first = "\x89PNG\r\n\x1a\n".padEnd(CHUNK, "a");
  const path = "/repo/.ade/attachments/card.png";
  let mode: "complete" | "short" | "switch" = "complete";
  const machine = makeUploader(async (action, args) => {
    if (action === "chat.getImageDataUrl") throw Object.assign(new Error(), { code: "result_too_large" });
    if (mode === "switch") machine.setProject("project-2");
    const last = args.offset === CHUNK;
    return {
      offset: args.offset, byteLength: last ? 1 : CHUNK, totalBytes: CHUNK + 1, eof: last,
      base64: btoa(last ? (mode === "short" ? "" : "z") : first),
    };
  });
  const read = createAgentChatNamespace(machine.infra).getImageDataUrl!;
  expect((await read(path, PIN)).dataUrl).toBe("data:image/png;base64," + btoa(first + "z"));
  mode = "short";
  await expect(read(path, PIN)).rejects.toThrow();
  mode = "switch";
  await expect(read(path, PIN)).rejects.toThrow();
});

function threeChunkFile(): File {
  const bytes = new Uint8Array(CHUNK * 2 + 64);
  bytes.fill(1, 0, CHUNK);
  bytes.fill(2, CHUNK, CHUNK * 2);
  bytes.fill(3, CHUNK * 2);
  return new File([bytes], "clip.mp4", { type: "video/mp4" });
}

describe("chunked web attachment pipelining", () => {
  it("keeps two offset-checked appends within one serial chunk of bytes on capable hosts and stays serial without offset on old hosts", async () => {
    const file = threeChunkFile();

    // Capable host advertising window > 2 is clamped to 2 and receives explicit offsets.
    let inFlight = 0;
    let maxInFlight = 0;
    let bytesInFlight = 0;
    let maxBytesInFlight = 0;
    const offsets: Array<unknown> = [];
    const held: Array<() => void> = [];
    const capable = makeUploader((action, args) => {
      if (action === BEGIN) {
        return Promise.resolve({ uploadId: "u-pipe", chunkBytes: CHUNK, maxBytes: 52_428_800, maxInFlightChunks: 8 });
      }
      if (action === APPEND) {
        const offset = Number(args.offset);
        const size = atob(String(args.base64)).length;
        offsets.push(args.offset);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        bytesInFlight += size;
        maxBytesInFlight = Math.max(maxBytesInFlight, bytesInFlight);
        return new Promise((resolve) => {
          held.push(() => {
            inFlight -= 1;
            bytesInFlight -= size;
            resolve({ uploadId: args.uploadId, receivedBytes: offset + size });
          });
          if (held.length >= 2 || offset === CHUNK * 2) {
            while (held.length > 0) held.shift()!();
          }
        });
      }
      if (action === FINISH) return Promise.resolve({ path: "/clip.mp4", byteLength: file.size, mimeType: "video/mp4" });
      return Promise.resolve(null);
    });

    await expect(capable.stage({ file, filename: file.name }, PIN)).resolves.toMatchObject({ byteLength: file.size });
    expect(maxInFlight).toBe(2);
    // Saves and interrupts on the same socket wait behind these bytes.
    expect(maxBytesInFlight).toBe(CHUNK);
    expect(offsets).toEqual([0, CHUNK / 2, CHUNK, CHUNK * 1.5, CHUNK * 2]);

    // Old host omits maxInFlightChunks: stays strictly serial and omits offset.
    let oldInFlight = 0;
    let oldMaxInFlight = 0;
    let oldReceived = 0;
    const oldHasOffset: boolean[] = [];
    const oldHost = makeUploader(async (action, args) => {
      if (action === BEGIN) return { uploadId: "u-old", chunkBytes: CHUNK, maxBytes: 52_428_800 };
      if (action === APPEND) {
        oldInFlight += 1;
        oldMaxInFlight = Math.max(oldMaxInFlight, oldInFlight);
        oldHasOffset.push("offset" in args);
        const size = atob(String(args.base64)).length;
        await Promise.resolve();
        oldReceived += size;
        oldInFlight -= 1;
        return { uploadId: args.uploadId, receivedBytes: oldReceived };
      }
      if (action === FINISH) return { path: "/clip.mp4", byteLength: oldReceived, mimeType: "video/mp4" };
      return null;
    });

    await expect(oldHost.stage({ file, filename: file.name }, PIN)).resolves.toMatchObject({ byteLength: file.size });
    expect(oldMaxInFlight).toBe(1);
    expect(oldHasOffset).toEqual([false, false, false]);
  });

  it("aborts and restarts once in strict serial order on out-of-order offset mismatch", async () => {
    const file = threeChunkFile();
    let attempt = 0;
    let secondInFlight = 0;
    let secondMaxInFlight = 0;
    const aborted: string[] = [];
    let finishes = 0;
    const firstBatch: Array<(error: Error) => void> = [];

    const uploader = makeUploader((action, args) => {
      if (action === BEGIN) {
        return Promise.resolve({ uploadId: `reorder-${++attempt}`, chunkBytes: CHUNK, maxBytes: 52_428_800, maxInFlightChunks: 2 });
      }
      if (action === ABORT) {
        aborted.push(String(args.uploadId));
        return Promise.resolve({ aborted: true });
      }
      if (action === APPEND) {
        const offset = Number(args.offset);
        const size = atob(String(args.base64)).length;
        if (attempt === 1) {
          return new Promise((_, reject) => {
            firstBatch.push(reject);
            if (firstBatch.length === 2) {
              const err = Object.assign(new Error("Attachment chunk offset mismatch (expected 0, received 524288)."), {
                code: "attachment_chunk_offset_mismatch",
              });
              firstBatch[1]!(err);
              firstBatch[0]!(err);
            }
          });
        }
        secondInFlight += 1;
        secondMaxInFlight = Math.max(secondMaxInFlight, secondInFlight);
        return Promise.resolve().then(() => {
          secondInFlight -= 1;
          return { uploadId: args.uploadId, receivedBytes: offset + size };
        });
      }
      if (action === FINISH) {
        finishes += 1;
        return Promise.resolve({ path: "/clip.mp4", byteLength: file.size, mimeType: "video/mp4" });
      }
      return Promise.resolve(null);
    });

    await expect(uploader.stage({ file, filename: file.name }, PIN)).resolves.toMatchObject({ byteLength: file.size });
    expect(attempt).toBe(2);
    expect(secondMaxInFlight).toBe(1);
    expect(aborted).toEqual(["reorder-1"]);
    expect(finishes).toBe(1);
  });

  it("aborts cleanly on cancel or bad ack and suppresses abort after switching environments", async () => {
    const file = threeChunkFile();

    // Cancel mid-pipeline while two chunks are in flight: aborts original project, never finishes.
    let cancelled = false;
    const aborted: Array<{ uploadId: string; projectId?: string | null }> = [];
    let finishes = 0;
    const held: Array<() => void> = [];
    const cancelling = makeUploader((action, args, opts) => {
      if (action === BEGIN) return Promise.resolve({ uploadId: "u-cancel", chunkBytes: CHUNK, maxBytes: 52_428_800, maxInFlightChunks: 2 });
      if (action === ABORT) {
        aborted.push({ uploadId: String(args.uploadId), projectId: opts?.projectId });
        return Promise.resolve({ aborted: true });
      }
      if (action === APPEND) {
        const offset = Number(args.offset);
        const size = atob(String(args.base64)).length;
        return new Promise((resolve) => {
          held.push(() => resolve({ uploadId: args.uploadId, receivedBytes: offset + size }));
          if (held.length === 2) {
            cancelled = true;
            held.shift()!();
            held.shift()!();
          }
        });
      }
      if (action === FINISH) {
        finishes += 1;
        return Promise.resolve({ path: "/clip.mp4", byteLength: file.size, mimeType: "video/mp4" });
      }
      return Promise.resolve(null);
    });
    await expect(cancelling.stage({ file, filename: file.name, cancelled: () => cancelled }, PIN)).rejects.toThrow(/cancelled/i);
    expect(aborted).toEqual([{ uploadId: "u-cancel", projectId: "project-1" }]);
    expect(finishes).toBe(0);

    // Environment switch mid-pipeline: rejects and does NOT send abort to the new environment.
    const envAborts: string[] = [];
    const envHeld: Array<() => void> = [];
    const switching = makeUploader((action, args) => {
      if (action === BEGIN) return Promise.resolve({ uploadId: "u-env", chunkBytes: CHUNK, maxBytes: 52_428_800, maxInFlightChunks: 2 });
      if (action === ABORT) {
        envAborts.push(String(args.uploadId));
        return Promise.resolve({ aborted: true });
      }
      if (action === APPEND) {
        const offset = Number(args.offset);
        const size = atob(String(args.base64)).length;
        return new Promise((resolve) => {
          envHeld.push(() => resolve({ uploadId: args.uploadId, receivedBytes: offset + size }));
          if (envHeld.length === 2) {
            switching.setEnv("env-2");
            envHeld.shift()!();
            envHeld.shift()!();
          }
        });
      }
      return Promise.resolve(null);
    });
    await expect(switching.stage({ file, filename: file.name }, PIN)).rejects.toThrow(/another machine|cancelled/i);
    expect(envAborts).toEqual([]);
  });
});
