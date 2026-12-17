import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentChatFileRef } from "../../../shared/types";
import { copyLaunchFilesFromSource, launchFileName } from "./cloudLaunchFileCopies";

/**
 * An ADE Cloud launch from this computer, with files the composer saved on the
 * machine the project is open on: each image is read from that machine, so the
 * file at the same path here (another file, or none) is never what goes up.
 */
describe("ADE Cloud launch files from another machine", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  type File = {
    /** Relative to a scratch root, the same on both machines. */
    at: string;
    type: "image" | "file";
    /** Bytes at that path on this computer, if any. */
    here?: string;
    /** Bytes the other machine sends back, if it has the image; with the type it sends. */
    there?: { bytes: string; mime?: string };
  };
  type Expected =
    | { copies: Array<{ at: string; bytes: string; uploadName: string }> }
    | { throws: RegExp };

  it.each<[string, File[], Expected]>([
    [
      "an image that is there and a different file at the same path here: the other machine's bytes go up",
      [{ at: "shots/screen.png", type: "image", here: "an old screenshot here", there: { bytes: "the screenshot there" } }],
      { copies: [{ at: "shots/screen.png", bytes: "the screenshot there", uploadName: "screen.png" }] },
    ],
    [
      "an image attached from this computer (the other machine doesn't have it): the file here, no copy",
      [{ at: "mine.png", type: "image", here: "attached here" }],
      { copies: [] },
    ],
    [
      "an image on neither machine: the launch stops with what to do",
      [{ at: "gone.png", type: "image" }],
      { throws: /gone\.png.*Send again/ },
    ],
    [
      "a file that isn't an image, not here: the launch stops with what to do",
      [{ at: "notes.pdf", type: "file" }],
      { throws: /notes\.pdf.*attach it again from this computer/ },
    ],
    [
      "two images with one name from two folders: two copies, each with its own bytes",
      [
        { at: "one/screen.png", type: "image", there: { bytes: "first" } },
        { at: "two/screen.png", type: "image", there: { bytes: "second" } },
      ],
      {
        copies: [
          { at: "one/screen.png", bytes: "first", uploadName: "screen.png" },
          { at: "two/screen.png", bytes: "second", uploadName: "screen.png" },
        ],
      },
    ],
    [
      "a HEIC the other machine sends as JPEG, with a name Windows can't hold: goes up as a JPEG",
      [{ at: "a:b.heic", type: "image", there: { bytes: "jpeg bytes", mime: "image/jpeg" } }],
      { copies: [{ at: "a:b.heic", bytes: "jpeg bytes", uploadName: "a:b.jpg" }] },
    ],
  ])("%s", async (_label, files, expected) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-launch-files-"));
    roots.push(root);
    const abs = (at: string) => path.join(root, at);
    for (const file of files) {
      if (file.here == null) continue;
      fs.mkdirSync(path.dirname(abs(file.at)), { recursive: true });
      fs.writeFileSync(abs(file.at), file.here);
    }
    const dir = path.join(root, "copies");
    const run = copyLaunchFilesFromSource({
      attachments: files.map((file) => ({ type: file.type, path: abs(file.at) }) as AgentChatFileRef),
      dir,
      readSourceImage: async (filePath) => {
        const there = files.find((file) => abs(file.at) === filePath)?.there;
        if (!there) throw new Error("the file was not found");
        return `data:${there.mime ?? "image/png"};base64,${Buffer.from(there.bytes).toString("base64")}`;
      },
    });

    if ("throws" in expected) {
      await expect(run).rejects.toThrow(expected.throws);
      return;
    }
    const copies = await run;
    expect(Object.keys(copies).sort()).toEqual(expected.copies.map((copy) => abs(copy.at)).sort());
    for (const copy of expected.copies) {
      const local = copies[abs(copy.at)]!;
      // The copy is in the launch's folder, named so Windows can write it, and holds the other machine's bytes.
      expect(path.dirname(local)).toBe(dir);
      expect(path.basename(local)).not.toMatch(/[<>:"|?*]/);
      expect(fs.readFileSync(local, "utf8")).toBe(copy.bytes);
      expect(launchFileName(abs(copy.at), local)).toBe(copy.uploadName);
    }
    // Files the copy left alone stay what they were.
    for (const file of files) {
      if (file.here != null) expect(fs.readFileSync(abs(file.at), "utf8")).toBe(file.here);
    }
  });

  it("materializes held device bytes, local snapshots, and per-attachment remote images even on a local tab", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-launch-sources-"));
    roots.push(root);
    const dir = path.join(root, "copies");
    const localOriginal = path.join(root, "spec.md");
    fs.writeFileSync(localOriginal, "# original spec");

    const heldPath = "ade-held:abc123/pasted-prompt.txt";
    const emptyHeldPath = "ade-held:abc123/empty.txt";
    const longCjkHeldPath = `ade-held:abc123/${"漢".repeat(90)}.txt`;
    const winPastedPath = "C:\\Users\\arul2\\Documents\\Programming\\ADE\\.ade\\attachments\\pasted.txt";
    const winDroppedPath = "C:\\Users\\arul2\\Documents\\Programming\\ADE\\.ade\\attachments\\spec.md";
    const winRemoteImage = "C:\\Users\\arul2\\Documents\\Programming\\ADE\\.ade\\attachments\\shot.png";

    const copies = await copyLaunchFilesFromSource({
      attachments: [
        { type: "file", path: heldPath, intent: "user_prompt" },
        { type: "file", path: emptyHeldPath },
        { type: "file", path: longCjkHeldPath },
        { type: "file", path: winPastedPath, intent: "user_prompt" },
        { type: "file", path: winDroppedPath },
        { type: "image", path: winRemoteImage },
      ],
      dir,
      attachmentSources: {
        [heldPath]: { kind: "bytes", data: Buffer.from("long pasted prompt").toString("base64"), filename: "pasted-prompt.txt", mimeType: "text/plain" },
        [emptyHeldPath]: { kind: "bytes", data: "", filename: "empty.txt", mimeType: "text/plain" },
        [longCjkHeldPath]: { kind: "bytes", data: Buffer.from("cjk").toString("base64"), filename: `${"漢".repeat(90)}.txt`, mimeType: "text/plain" },
        [winPastedPath]: { kind: "bytes", data: Buffer.from("pasted while on windows").toString("base64"), filename: "pasted.txt" },
        [winDroppedPath]: { kind: "local", sourcePath: localOriginal, filename: "spec.md" },
        [winRemoteImage]: { kind: "remote", targetId: "win-1", projectId: "proj-1", rootPath: "C:\\Users\\arul2\\Documents\\Programming\\ADE" },
      },
      // Local tab: no tab-level remote reader.
      readSourceImage: null,
      readRemoteImage: async (remote, filePath) => {
        expect(remote.targetId).toBe("win-1");
        expect(filePath).toBe(winRemoteImage);
        return `data:image/png;base64,${Buffer.from("png-from-windows").toString("base64")}`;
      },
    });

    expect(fs.readFileSync(copies[heldPath]!, "utf8")).toBe("long pasted prompt");
    expect(launchFileName(heldPath, copies[heldPath]!)).toBe("pasted-prompt.txt");
    expect(fs.readFileSync(copies[emptyHeldPath]!, "utf8")).toBe("");
    expect(fs.readFileSync(copies[longCjkHeldPath]!, "utf8")).toBe("cjk");
    expect(Buffer.byteLength(path.basename(copies[longCjkHeldPath]!), "utf8")).toBeLessThanOrEqual(200);
    expect(fs.readFileSync(copies[winPastedPath]!, "utf8")).toBe("pasted while on windows");
    expect(launchFileName(winPastedPath, copies[winPastedPath]!)).toBe("pasted.txt");
    // Deleting the original local file after Send must not break the snapshot copy.
    fs.rmSync(localOriginal);
    expect(fs.readFileSync(copies[winDroppedPath]!, "utf8")).toBe("# original spec");
    expect(fs.readFileSync(copies[winRemoteImage]!, "utf8")).toBe("png-from-windows");
  });

  it("fails fast on evicted held paths, invalid base64, relative paths, and never falls back to local disk for explicit remote hints", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-launch-missing-"));
    roots.push(root);
    const dir = path.join(root, "copies");
    const samePathHere = path.join(root, "secret.png");
    fs.writeFileSync(samePathHere, "local-secret-image");

    await expect(copyLaunchFilesFromSource({
      attachments: [{ type: "file", path: "ade-held:gone/prompt.txt" }],
      dir,
      readSourceImage: null,
    })).rejects.toThrow(/prompt\.txt.*kept on this device.*attach it again/);

    await expect(copyLaunchFilesFromSource({
      attachments: [{ type: "file", path: "C:\\Users\\arul2\\Documents\\Programming\\ADE\\.ade\\attachments\\missing.txt" }],
      dir,
      readSourceImage: null,
    })).rejects.toThrow(/missing\.txt isn't on this computer/);

    // Security boundary: an explicitly remote attachment must never upload an unrelated local file at the same path.
    await expect(copyLaunchFilesFromSource({
      attachments: [{ type: "image", path: samePathHere }],
      dir,
      attachmentSources: {
        [samePathHere]: { kind: "remote", targetId: "mac-2", projectId: "proj-1", rootPath: root },
      },
      readSourceImage: null,
      readRemoteImage: async () => {
        throw new Error("remote host offline");
      },
    })).rejects.toThrow(/remote host offline/);

    // Invalid base64 (including malformed padding like "a=") & relative local paths are refused before decoding/reading.
    await expect(copyLaunchFilesFromSource({
      attachments: [{ type: "file", path: "ade-held:bad/broken.txt" }],
      dir,
      attachmentSources: {
        "ade-held:bad/broken.txt": { kind: "bytes", data: "!!!not-base64!!!", filename: "broken.txt" },
      },
      readSourceImage: null,
    })).rejects.toThrow(/couldn't read broken\.txt/);

    await expect(copyLaunchFilesFromSource({
      attachments: [{ type: "file", path: "ade-held:bad/padded.txt" }],
      dir,
      attachmentSources: {
        "ade-held:bad/padded.txt": { kind: "bytes", data: "a=", filename: "padded.txt" },
      },
      readSourceImage: null,
    })).rejects.toThrow(/couldn't read padded\.txt/);

    // Partial failure rolls back only files created by the failed attempt, leaving earlier copies in `dir` intact.
    fs.mkdirSync(dir, { recursive: true });
    const existingCopy = path.join(dir, "earlier-accepted.txt");
    fs.writeFileSync(existingCopy, "keep-me");
    await expect(copyLaunchFilesFromSource({
      attachments: [
        { type: "file", path: "ade-held:ok/first.txt" },
        { type: "file", path: "ade-held:gone/second.txt" },
      ],
      dir,
      attachmentSources: {
        "ade-held:ok/first.txt": { kind: "bytes", data: Buffer.from("temp").toString("base64"), filename: "first.txt" },
      },
      readSourceImage: null,
    })).rejects.toThrow(/second\.txt/);
    expect(fs.readdirSync(dir)).toEqual(["earlier-accepted.txt"]);

    await expect(copyLaunchFilesFromSource({
      attachments: [{ type: "file", path: "relative/path.txt" }],
      dir,
      readSourceImage: null,
    })).rejects.toThrow(/path\.txt isn't on this computer/);
  });
});
