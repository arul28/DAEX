import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ATTACHMENT_APPEND_WINDOW_CHUNKS,
  ATTACHMENT_CHUNK_BYTES,
  ATTACHMENT_CHUNK_OFFSET_MISMATCH_CODE,
  attachmentMimeTypeForPath,
  createChunkedAttachmentStagingRegistry,
  readAttachmentChunk,
} from "./fileAttachment";
import { saveImageTempAttachment } from "./imageAttachment";

function tempProjectRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ade-file-attachment-"));
}

describe("chunked attachment staging", () => {
  it("keeps partial files private to the uploader and never publishes a short or conflicting paste", async () => {
    const projectRoot = tempProjectRoot();
    const registry = createChunkedAttachmentStagingRegistry();
    const filename = "pasted-123456789.txt";
    const base64 = Buffer.from("one").toString("base64");
    const owner = "project/device";
    const { uploadId } = registry.begin({ projectRoot, filename, owner, totalBytes: 4 });
    await expect(registry.append({ uploadId, base64, owner: "other" })).rejects.toThrow();
    await registry.append({ uploadId, base64, owner });
    await expect(registry.abort({ uploadId, owner: "other" })).resolves.toEqual({ aborted: false });
    await expect(registry.finish({ uploadId, owner: "other" })).rejects.toThrow();
    await expect(registry.finish({ uploadId, owner })).rejects.toThrow(/length/);
    const retry = registry.begin({ projectRoot, filename, owner, totalBytes: 3 });
    await registry.append({ uploadId: retry.uploadId, base64, owner });
    const dest = path.join(projectRoot, ".daex", "attachments", filename);
    fs.writeFileSync(dest, "another paste");
    await expect(registry.finish({ uploadId: retry.uploadId, owner })).rejects.toThrow();
    expect(fs.readFileSync(dest, "utf8")).toBe("another paste");
    expect(fs.readdirSync(path.dirname(dest))).toEqual([filename]);
  });

  it("reassembles a multi-chunk upload into one staged file", async () => {
    const projectRoot = tempProjectRoot();
    let now = 0;
    const registry = createChunkedAttachmentStagingRegistry({ now: () => now, ttlMs: 1000 });
    const owner = "project/device";
    const begun = registry.begin({ projectRoot, owner, filename: "clip.mov" });
    const body = Buffer.from("0123456789".repeat(64));

    const request = { owner, uploadId: begun.uploadId };
    await registry.append({ ...request, base64: body.subarray(0, 300).toString("base64") });
    await registry.append({ ...request, base64: body.subarray(300).toString("base64") });
    const [finished, concurrent] = await Promise.all([registry.finish(request), registry.finish(request)]);
    expect(concurrent).toEqual(finished);
    await expect(registry.finish(request)).resolves.toEqual(finished);
    await expect(registry.finish({ ...request, owner: "other" })).rejects.toThrow();
    now += 1001;
    await expect(registry.finish(request)).rejects.toThrow();

    expect(finished.mimeType).toBe("video/quicktime");
    expect(finished.byteLength).toBe(body.byteLength);
    expect(fs.readFileSync(finished.path)).toEqual(body);
    // The basename is a fresh UUID; only the extension comes from the client.
    expect(path.extname(finished.path)).toBe(".mov");
    expect(path.dirname(finished.path)).toBe(path.join(projectRoot, ".daex", "attachments"));
    expect(registry.pendingCount()).toBe(0);
  });

  it("enforces the 50 MB ceiling on the running total, not the declared size", async () => {
    const projectRoot = tempProjectRoot();
    const registry = createChunkedAttachmentStagingRegistry({ maxBytes: 64 });
    const begun = registry.begin({ projectRoot, filename: "big.bin" });

    await registry.append({ uploadId: begun.uploadId, base64: Buffer.alloc(48).toString("base64") });
    await expect(
      registry.append({ uploadId: begun.uploadId, base64: Buffer.alloc(48).toString("base64") }),
    ).rejects.toThrow(/too large/i);
    // The session is dropped and its partial bytes removed, so a client cannot
    // resume past the cap.
    expect(registry.pendingCount()).toBe(0);
  });

  it("rejects an oversize declared total before any bytes move", () => {
    const projectRoot = tempProjectRoot();
    const registry = createChunkedAttachmentStagingRegistry({ maxBytes: 64 });
    expect(() => registry.begin({ projectRoot, filename: "big.bin", totalBytes: 1_000 })).toThrow(/too large/i);
  });

  it("leaves nothing at the final path when an upload is abandoned", async () => {
    const projectRoot = tempProjectRoot();
    const registry = createChunkedAttachmentStagingRegistry();
    const begun = registry.begin({ projectRoot, filename: "torn.pdf" });
    await registry.append({ uploadId: begun.uploadId, base64: Buffer.from("partial").toString("base64") });

    expect(await registry.abort({ uploadId: begun.uploadId })).toEqual({ aborted: true });
    const dir = path.join(projectRoot, ".daex", "attachments");
    expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
  });

  it("refuses chunks for an unknown or expired upload", async () => {
    await expect(
      createChunkedAttachmentStagingRegistry().append({ uploadId: "nope", base64: "AAAA" }),
    ).rejects.toThrow(/expired/i);
  });

  /**
   * A host restart (or a client that begins and vanishes) leaves a `.part` file
   * with nothing in memory that names it. The mtime sweep on `begin` is the
   * only thing that can reclaim those, so it is pinned here.
   */
  it("sweeps orphaned .part files older than the session TTL on begin", async () => {
    const projectRoot = tempProjectRoot();
    const dir = path.join(projectRoot, ".daex", "attachments");
    fs.mkdirSync(dir, { recursive: true });
    const orphan = path.join(dir, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.pdf.part");
    const fresh = path.join(dir, "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee.pdf.part");
    const keeper = path.join(dir, "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeff.pdf");
    fs.writeFileSync(orphan, "stale");
    fs.writeFileSync(fresh, "recent");
    fs.writeFileSync(keeper, "finished");
    const old = new Date(Date.now() - 600_000);
    fs.utimesSync(orphan, old, old);

    const registry = createChunkedAttachmentStagingRegistry({ ttlMs: 60_000 });
    registry.begin({ projectRoot, filename: "next.pdf" });
    // Fire-and-forget so it cannot fail a user's upload; wait on the sweep's own
    // completion signal rather than a wall-clock sleep.
    await registry.whenSweepSettled();

    expect(fs.existsSync(orphan)).toBe(false);
    // A `.part` inside the TTL may still belong to a live session on another
    // host process, and a finished attachment is never a sweep candidate.
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(keeper)).toBe(true);
  });

  /**
   * The ceiling is reserved before the write, so two appends that interleave on
   * one upload id cannot both read the pre-write counter and overshoot.
   */
  it("accounts for concurrent appends against the ceiling before writing", async () => {
    const projectRoot = tempProjectRoot();
    const registry = createChunkedAttachmentStagingRegistry({ maxBytes: 64 });
    const begun = registry.begin({ projectRoot, filename: "race.bin" });
    const chunk = Buffer.alloc(48).toString("base64");

    const results = await Promise.allSettled([
      registry.append({ uploadId: begun.uploadId, base64: chunk }),
      registry.append({ uploadId: begun.uploadId, base64: chunk }),
    ]);

    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(registry.pendingCount()).toBe(0);
  });

  /**
   * `appendFile` can write part of a chunk before throwing, so the `.part` is
   * left holding an unknown number of bytes. Rolling the counter back would
   * under-count what is on disk and publish a silently corrupt file, so the
   * whole upload is failed instead.
   */
  it("fails the whole upload when a chunk write throws", async () => {
    const projectRoot = tempProjectRoot();
    const registry = createChunkedAttachmentStagingRegistry();
    const begun = registry.begin({ projectRoot, filename: "torn.bin" });
    await registry.append({ uploadId: begun.uploadId, base64: Buffer.from("good").toString("base64") });

    const realAppend = fs.promises.appendFile;
    try {
      // @ts-expect-error test seam
      fs.promises.appendFile = async (target: string, chunk: Buffer) => {
        // A partial write, then the failure: exactly the state the rollback
        // used to mis-account for.
        await realAppend(target, chunk.subarray(0, 2));
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      };
      await expect(
        registry.append({ uploadId: begun.uploadId, base64: Buffer.from("more").toString("base64") }),
      ).rejects.toThrow(/could not be written/i);
    } finally {
      fs.promises.appendFile = realAppend;
    }

    expect(registry.pendingCount()).toBe(0);
    const dir = path.join(projectRoot, ".daex", "attachments");
    expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
    // The upload id is gone, so a client cannot resume onto the torn file.
    await expect(
      registry.append({ uploadId: begun.uploadId, base64: "AAAA" }),
    ).rejects.toThrow(/expired/i);
  });

  /** A 0-byte attachment is rejected rather than staged as an empty path. */
  it("serializes an append that overlaps a finish on the same upload id", async () => {
    const projectRoot = tempProjectRoot();
    const registry = createChunkedAttachmentStagingRegistry();
    const begun = registry.begin({ projectRoot, filename: "race.bin" });
    await registry.append({ uploadId: begun.uploadId, base64: Buffer.from("first").toString("base64") });

    // Both commands are in flight at once — nothing upstream orders them. The
    // append must either land BEFORE the commit or be refused outright; what it
    // must never do is write into a `.part` the finish already renamed away and
    // still report success.
    const finish = registry.finish({ uploadId: begun.uploadId });
    const late = registry.append({ uploadId: begun.uploadId, base64: Buffer.from("second").toString("base64") });
    const finished = await finish;
    await expect(late).rejects.toThrow(/expired/i);

    expect(fs.readFileSync(finished.path).toString()).toBe("first");
    expect(fs.existsSync(`${finished.path}.part`)).toBe(false);
  });

  it("bounds the bytes every upload stages at once, not just each one", async () => {
    const projectRoot = tempProjectRoot();
    const registry = createChunkedAttachmentStagingRegistry({ maxBytes: 64 });
    const sessions = ["a", "b", "c", "d", "e"].map((name) =>
      registry.begin({ projectRoot, filename: `${name}.bin` }));

    for (const session of sessions.slice(0, 4)) {
      await registry.append({ uploadId: session.uploadId, base64: Buffer.alloc(64).toString("base64") });
    }
    // Each session is still under its own ceiling; the aggregate is not.
    await expect(
      registry.append({ uploadId: sessions[4]!.uploadId, base64: Buffer.alloc(64).toString("base64") }),
    ).rejects.toThrow(/too many attachments/i);
  });

  it("rejects a finish with no bytes and leaves nothing on disk", async () => {
    const projectRoot = tempProjectRoot();
    const registry = createChunkedAttachmentStagingRegistry();
    const begun = registry.begin({ projectRoot, filename: "empty.txt" });

    await expect(registry.finish({ uploadId: begun.uploadId })).rejects.toThrow(/empty/i);
    const dir = path.join(projectRoot, ".daex", "attachments");
    expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
    expect(registry.pendingCount()).toBe(0);
  });

  it("advertises a bounded append window and verifies explicit offsets inside runExclusive", async () => {
    const projectRoot = tempProjectRoot();
    const registry = createChunkedAttachmentStagingRegistry();
    const owner = "project/device";
    const begun = registry.begin({ projectRoot, owner, filename: "clip.mp4", totalBytes: 12 });
    expect(begun.maxInFlightChunks).toBe(ATTACHMENT_APPEND_WINDOW_CHUNKS);

    // Reject excess work before decoding it. A refused chunk and a decode
    // failure must both leave room for the next pair of writes.
    const request = { uploadId: begun.uploadId, owner, offset: 0, base64: "!" };
    const rejected = await Promise.allSettled([
      registry.append(request), registry.append(request), registry.append(request),
    ]);
    expect(rejected.map((item) => item.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(rejected[2]).toMatchObject({ reason: { code: "attachment_window_full" } });
    await expect(registry.append({ ...request, base64: Buffer.alloc(begun.chunkBytes + 1).toString("base64") }))
      .rejects.toThrow(/too large/i);

    // Two concurrent in-order appends with explicit offsets serialize and publish exact bytes.
    const [first, second] = await Promise.all([
      registry.append({ uploadId: begun.uploadId, owner, offset: 0, base64: Buffer.from("hello ").toString("base64") }),
      registry.append({ uploadId: begun.uploadId, owner, offset: 6, base64: Buffer.from("world!").toString("base64") }),
    ]);
    expect(first).toEqual({ uploadId: begun.uploadId, receivedBytes: 6 });
    expect(second).toEqual({ uploadId: begun.uploadId, receivedBytes: 12 });

    const finished = await registry.finish({ uploadId: begun.uploadId, owner });
    expect(fs.readFileSync(finished.path, "utf8")).toBe("hello world!");
  });

  it("aborts and unlinks on out-of-order chunk offsets, never resurrects or publishes corrupted data", async () => {
    const projectRoot = tempProjectRoot();
    const registry = createChunkedAttachmentStagingRegistry({ maxBytes: 16 });
    const owner = "project/device";
    const begun = registry.begin({ projectRoot, owner, filename: "video.mp4", totalBytes: 12 });

    // Chunk 0 lands on disk first.
    await expect(
      registry.append({ uploadId: begun.uploadId, owner, offset: 0, base64: Buffer.from("aaaa").toString("base64") }),
    ).resolves.toEqual({ uploadId: begun.uploadId, receivedBytes: 4 });

    // Chunk 2 arrives before chunk 1: must reject with mismatch code, drop session, and unlink .part.
    const mismatch = registry.append({
      uploadId: begun.uploadId,
      owner,
      offset: 8,
      base64: Buffer.from("cccc").toString("base64"),
    });
    const trailing = registry.append({
      uploadId: begun.uploadId,
      owner,
      offset: 4,
      base64: Buffer.from("bbbb").toString("base64"),
    });
    const [r1, r2] = await Promise.allSettled([mismatch, trailing]);
    expect(r1.status).toBe("rejected");
    expect(r2.status).toBe("rejected");
    expect((r1 as PromiseRejectedResult).reason).toMatchObject({ code: ATTACHMENT_CHUNK_OFFSET_MISMATCH_CODE });
    expect((r2 as PromiseRejectedResult).reason).toMatchObject({ code: ATTACHMENT_CHUNK_OFFSET_MISMATCH_CODE });

    // Foreign owner does not learn the mismatch reason; finish never publishes; zero files on disk.
    await expect(registry.append({ uploadId: begun.uploadId, owner: "other", offset: 4, base64: "AAAA" }))
      .rejects.toThrow(/expired/i);
    await expect(registry.finish({ uploadId: begun.uploadId, owner }))
      .rejects.toMatchObject({ code: ATTACHMENT_CHUNK_OFFSET_MISMATCH_CODE });
    expect(registry.pendingCount()).toBe(0);
    const dir = path.join(projectRoot, ".daex", "attachments");
    expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);

    // Mixed mode (omitting offset after offset mode started) and invalid offsets fail safely too.
    const second = registry.begin({ projectRoot, owner, filename: "video.mp4", totalBytes: 8 });
    await expect(registry.append({ uploadId: second.uploadId, owner, offset: -1, base64: "AAAA" }))
      .rejects.toThrow(/invalid attachment chunk offset/i);
    await registry.append({ uploadId: second.uploadId, owner, offset: 0, base64: Buffer.from("aaaa").toString("base64") });
    await expect(registry.append({ uploadId: second.uploadId, owner, base64: Buffer.from("bbbb").toString("base64") }))
      .rejects.toMatchObject({ code: ATTACHMENT_CHUNK_OFFSET_MISMATCH_CODE });
    expect(registry.pendingCount()).toBe(0);
    expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
  });
});

describe("single image save", () => {
  it("gives a repeated upload the same file, and never another upload's", async () => {
    const dir = tempProjectRoot();
    const png = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    const save = async (key: string | undefined, bytes: Buffer) =>
      (await saveImageTempAttachment(dir, { base64: bytes.toString("base64"), filename: "a.png" }, key)).path;
    const first = await save("phone:1", png);
    expect(await save("phone:1", png)).toBe(first);
    // Another key, other bytes under the same key, and two saves without a key.
    await save("tablet:1", png);
    await save("phone:1", Buffer.concat([png, png]));
    await save(undefined, png);
    await save(undefined, png);
    expect(fs.readdirSync(dir)).toHaveLength(5);
    expect(fs.readFileSync(first)).toEqual(png);
  });

  it("never damages a stored image when a repeat fails or races, and leaves no partial file", async () => {
    const dir = tempProjectRoot();
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.alloc(64 * 1024, 7)]);
    const save = async (key: string) =>
      (await saveImageTempAttachment(dir, { base64: png.toString("base64"), filename: "a.png" }, key)).path;
    const realWrite = fs.promises.writeFile;
    /** When set, the next write runs it, stores the start of the image, then finds the disk full. */
    let beforeFailure: (() => Promise<void>) | null = null;
    const write = vi.spyOn(fs.promises, "writeFile").mockImplementation(async (target, data, options) => {
      const before = beforeFailure;
      beforeFailure = null;
      if (!before) return realWrite(target, data, options);
      await before();
      await realWrite(target, png.subarray(0, 100), options);
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });
    try {
      beforeFailure = async () => {};
      await expect(save("never stored")).rejects.toMatchObject({ code: "ENOSPC" });
      expect(fs.readdirSync(dir)).toEqual([]);

      // Concurrent repeats agree on one whole file.
      const paths = await Promise.all(Array.from({ length: 8 }, () => save("one")));
      expect(new Set(paths).size).toBe(1);
      expect(fs.readFileSync(paths[0]!)).toEqual(png);

      // A repeat after the success, with a disk that no longer takes writes.
      beforeFailure = async () => {};
      await expect(save("one")).resolves.toBe(paths[0]);
      expect(fs.readFileSync(paths[0]!)).toEqual(png);

      // A repeat whose own write fails after another one stored the image.
      let winner = "";
      beforeFailure = async () => { winner = await save("two"); };
      const loser = await save("two");
      expect(loser).toBe(winner);
      expect(fs.readFileSync(winner)).toEqual(png);
      expect(fs.readdirSync(dir).sort()).toEqual([paths[0]!, winner].map((file) => path.basename(file)).sort());
    } finally {
      write.mockRestore();
    }
  });

  it("sniffs image bytes when mime is omitted for converted, mismatched, or extensionless filenames", async () => {
    const dir = tempProjectRoot();
    const jpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46]);
    const png = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

    const fromTiff = await saveImageTempAttachment(dir, { data: jpeg.toString("base64"), filename: "converted.tiff" });
    const fromHeic = await saveImageTempAttachment(dir, { data: jpeg.toString("base64"), filename: "photo.heic" });
    const pngAsJpg = await saveImageTempAttachment(dir, { data: png.toString("base64"), filename: "wrong.jpg" });
    const noExt = await saveImageTempAttachment(dir, { data: png.toString("base64"), filename: "clipboard" });

    expect(fromTiff.mimeType).toBe("image/jpeg");
    expect(path.extname(fromTiff.path)).toBe(".jpg");
    expect(fromHeic.mimeType).toBe("image/jpeg");
    expect(path.extname(fromHeic.path)).toBe(".jpg");
    expect(pngAsJpg.mimeType).toBe("image/png");
    expect(path.extname(pngAsJpg.path)).toBe(".png");
    expect(noExt.mimeType).toBe("image/png");
    expect(path.extname(noExt.path)).toBe(".png");

    // Explicit mime mismatch and non-image payloads remain rejected.
    await expect(saveImageTempAttachment(dir, {
      data: png.toString("base64"),
      mime: "image/jpeg",
      filename: "wrong.jpg",
    })).rejects.toThrow(/MIME type does not match/);
    await expect(saveImageTempAttachment(dir, {
      data: Buffer.from("plain text").toString("base64"),
      filename: "fake.png",
    })).rejects.toThrow(/supported image type/i);
  });
});

describe("readAttachmentChunk", () => {
  it("walks a file in bounded slices and reports eof", async () => {
    const projectRoot = tempProjectRoot();
    const filePath = path.join(projectRoot, "doc.pdf");
    const body = Buffer.from("abcdefghij".repeat(10));
    fs.writeFileSync(filePath, body);

    const first = await readAttachmentChunk(filePath, 0, 40);
    expect(first.byteLength).toBe(40);
    expect(first.totalBytes).toBe(body.byteLength);
    expect(first.mimeType).toBe("application/pdf");
    expect(first.eof).toBe(false);

    const rest = await readAttachmentChunk(filePath, first.byteLength, null);
    expect(rest.eof).toBe(true);
    expect(Buffer.concat([
      Buffer.from(first.base64, "base64"),
      Buffer.from(rest.base64, "base64"),
    ])).toEqual(body);
  });

  it("reports the bytes it actually read, never the size it asked for", async () => {
    const projectRoot = tempProjectRoot();
    const filePath = path.join(projectRoot, "short.bin");
    const body = Buffer.from("abcdefghij");
    fs.writeFileSync(filePath, body);

    // A tail slice is shorter than the requested length. Reporting the request
    // would hand the client zero-padding and advance its offset past bytes it
    // never received.
    const chunk = await readAttachmentChunk(filePath, 6, 64);
    expect(chunk.byteLength).toBe(4);
    expect(Buffer.from(chunk.base64, "base64").toString()).toBe("ghij");
    expect(chunk.eof).toBe(true);
  });

  it("clamps a caller-requested length to the chunk ceiling", async () => {
    const projectRoot = tempProjectRoot();
    const filePath = path.join(projectRoot, "big.bin");
    fs.writeFileSync(filePath, Buffer.alloc(ATTACHMENT_CHUNK_BYTES * 2));
    const chunk = await readAttachmentChunk(filePath, 0, ATTACHMENT_CHUNK_BYTES * 2);
    expect(chunk.byteLength).toBe(ATTACHMENT_CHUNK_BYTES);
    expect(chunk.eof).toBe(false);
  });

  it("names types it knows and falls back to octet-stream", () => {
    expect(attachmentMimeTypeForPath("/x/a.mp4")).toBe("video/mp4");
    expect(attachmentMimeTypeForPath("/x/a.weird")).toBe("application/octet-stream");
  });
});
