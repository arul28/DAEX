// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import type { OpenProjectBinding } from "../../../shared/types";
import { runFileCopy } from "../files/v2/fileTransfer";
import { readStoredProof } from "./proofFileSource";

const URI = ".ade/artifacts/computer-use/long.mp4";
const PIN: OpenProjectBinding = {
  kind: "remote",
  key: "remote:mac",
  targetId: "mac",
  projectId: "proj-1",
  rootPath: "/remote/repo",
  runtimeName: "Mac",
  displayName: "Repo",
};

type RangeArgs = { uri: string; offset: number; length: number };

/** A computer that holds `file`, and this computer's clipboard. */
function installBridge(file: Buffer, overrides: {
  readArtifactRange?: (args: RangeArgs) => Promise<{ totalSize: number; offset: number; data: string }>;
  preview?: string | null;
} = {}) {
  const copied: Buffer[] = [];
  const aborted: string[] = [];
  const chunks: Buffer[] = [];
  const readArtifactRange = vi.fn(overrides.readArtifactRange ?? (async ({ offset, length }: RangeArgs) => ({
    totalSize: file.length,
    offset,
    data: file.subarray(offset, offset + length).toString("base64"),
  })));
  const readArtifactPreview = vi.fn(async () => overrides.preview ?? null);
  vi.stubGlobal("window", {
    ade: {
      computerUse: { readArtifactRange, readArtifactPreview },
      files: {
        beginLocalSave: async () => ({ canceled: false, saveId: "save-1", filePath: "/tmp/long.mp4" }),
        writeLocalSaveChunk: async ({ chunkBase64 }: { chunkBase64: string }) => {
          chunks.push(Buffer.from(chunkBase64, "base64"));
        },
        finishLocalSave: async () => {
          copied.push(Buffer.concat(chunks));
          return { path: "/tmp/long.mp4", bytesWritten: 0 };
        },
        abortLocalSave: async ({ saveId }: { saveId: string }) => {
          aborted.push(saveId);
        },
      },
    },
  });
  return { copied, aborted, readArtifactRange, readArtifactPreview };
}

const copy = () => runFileCopy((signal) => readStoredProof(URI, "long.mp4", PIN, signal));

afterEach(() => {
  vi.unstubAllGlobals();
});

it("copies a recording over the 10 MB preview cap whole, in slices from the pinned computer", async () => {
  const file = Buffer.alloc(11 * 1024 * 1024 + 7, 0);
  for (let at = 0; at < file.length; at += 4093) file[at] = at % 251;
  const bridge = installBridge(file);

  await copy();

  expect(bridge.copied).toHaveLength(1);
  expect(bridge.copied[0]!.equals(file)).toBe(true);
  expect(bridge.readArtifactPreview).not.toHaveBeenCalled();
  expect(bridge.readArtifactRange.mock.calls.every((call) => (call as unknown[])[1] === PIN)).toBe(true);
  expect(Math.max(...bridge.readArtifactRange.mock.calls.map(([args]) => args.length))).toBeLessThanOrEqual(1024 * 1024);
});

it("never puts a recording that changed during the read on the clipboard", async () => {
  const bridge = installBridge(Buffer.alloc(0), {
    readArtifactRange: async ({ offset, length }) => ({
      totalSize: offset === 0 ? 3 * length : 2 * length,
      offset,
      data: Buffer.alloc(length).toString("base64"),
    }),
  });

  await copy();

  expect(bridge.copied).toEqual([]);
  expect(bridge.aborted).toEqual(["save-1"]);
});

it("stops reading the first recording once a second copy is asked for", async () => {
  const file = Buffer.alloc(4 * 1024 * 1024, 3);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let reachedSecondSlice!: () => void;
  const secondSlice = new Promise<void>((resolve) => { reachedSecondSlice = resolve; });
  const bridge = installBridge(file, {
    readArtifactRange: async ({ offset, length }) => {
      if (offset > 0) {
        reachedSecondSlice();
        await held;
      }
      return { totalSize: file.length, offset, data: file.subarray(offset, offset + length).toString("base64") };
    },
  });

  const first = copy();
  await secondSlice;
  await runFileCopy({ bytes: new Uint8Array([1]), fileName: "newer.png" });
  release();
  await first;

  expect(bridge.copied).toHaveLength(1);
  expect(bridge.aborted).toEqual(["save-1"]);
  expect(bridge.readArtifactRange).toHaveBeenCalledTimes(2);
});

it("falls back to the preview read on a computer too old to send slices", async () => {
  const bridge = installBridge(Buffer.alloc(0), {
    readArtifactRange: async () => { throw new Error("Unknown action"); },
    preview: `data:video/mp4;base64,${Buffer.from("old").toString("base64")}`,
  });

  await copy();

  expect(bridge.copied.map(String)).toEqual(["old"]);
});
