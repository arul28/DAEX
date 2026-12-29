import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_CHAT_ATTACHMENT_BYTES } from "./chatAttachmentLimits";
import {
  projectAttachmentsDir,
  resolveStagedAttachmentExtension,
  safeAttachmentExtension,
  stageAttachmentBytes,
  stageAttachmentCopy,
  stagedAttachmentDestPath,
  stagedPastedAttachmentPath,
  commitStagedAttachmentPart,
} from "./chatAttachmentStagingFs";

describe("projectAttachmentsDir", () => {
  it("names the one location every process stages into", () => {
    // Six call sites across the desktop main process, the ADE action registry
    // and the CLI sync host used to spell this out by hand.
    expect(projectAttachmentsDir(path.join("/tmp", "proj")))
      .toBe(path.join("/tmp", "proj", ".daex", "attachments"));
  });
});

describe("safeAttachmentExtension", () => {
  it("keeps a plain extension and folds its case", () => {
    expect(safeAttachmentExtension("Screenshot.PNG")).toBe(".png");
    expect(safeAttachmentExtension("  notes.pdf  ")).toBe(".pdf");
  });

  it("drops anything a destination basename must not carry", () => {
    // A separator, a second dot, an over-long tail, or nothing at all: the
    // destination falls back to no extension rather than trusting the input.
    expect(safeAttachmentExtension("../../evil")).toBe("");
    expect(safeAttachmentExtension("archive.tar.gz")).toBe(".gz");
    expect(safeAttachmentExtension("payload.thisextensionistoolong")).toBe("");
    expect(safeAttachmentExtension("README")).toBe("");
    expect(safeAttachmentExtension(null)).toBe("");
  });
});

describe("resolveStagedAttachmentExtension", () => {
  it("prefers the display name, falling back to the source path", () => {
    expect(resolveStagedAttachmentExtension("report.csv", "/tmp/a.bin")).toBe(".csv");
    expect(resolveStagedAttachmentExtension("report", "/tmp/a.bin")).toBe(".bin");
    // Separator-agnostic, so a Windows source path resolves the same way.
    expect(resolveStagedAttachmentExtension("", "C:\\Users\\a\\shot.PNG")).toBe(".png");
  });
});

describe("stagedAttachmentDestPath", () => {
  it("always names a UUID basename inside the attachments directory", () => {
    const dir = path.join(os.tmpdir(), "ade-attachments-unit");
    const dest = stagedAttachmentDestPath(dir, ".pdf");
    expect(path.dirname(dest)).toBe(path.resolve(dir));
    expect(path.basename(dest, ".pdf")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it("drops an extension that was never validated", () => {
    const dir = path.join(os.tmpdir(), "ade-attachments-unit");
    expect(path.extname(stagedAttachmentDestPath(dir, "../../evil.sh"))).toBe("");
  });

  it("accepts an attachments directory that is itself a filesystem root", () => {
    // The previous `startsWith(baseDir + path.sep)` check looked for `//` (or
    // `C:\\` on Windows) here and refused a destination that is plainly
    // contained. Nothing is written: this is pure path arithmetic.
    const root = path.parse(os.tmpdir()).root;
    expect(path.dirname(stagedAttachmentDestPath(root, ".png"))).toBe(root);
  });

  it("resolves valid pasted-text names inside the attachments dir and rejects others", () => {
    const dir = path.join(os.tmpdir(), "ade-attachments-unit");
    expect(stagedPastedAttachmentPath(dir, "pasted-1792109142144.txt"))
      .toBe(path.join(path.resolve(dir), "pasted-1792109142144.txt"));
    expect(stagedPastedAttachmentPath(dir, "../pasted-1792109142144.txt")).toBeNull();
    expect(stagedPastedAttachmentPath(dir, "notes.txt")).toBeNull();
  });

  it("throws instead of returning a destination outside the attachments directory", async () => {
    // Unreachable while the basename is a UUID, which is exactly the point:
    // this recheck is the tripwire for someone loosening that rule, so the only
    // way to prove it is live is to break the rule.
    vi.resetModules();
    vi.doMock("node:crypto", async () => ({
      ...(await vi.importActual<typeof import("node:crypto")>("node:crypto")),
      randomUUID: () => "../escaped",
    }));
    try {
      const { stagedAttachmentDestPath: withBrokenBasename } =
        await import("./chatAttachmentStagingFs");
      expect(() => withBrokenBasename(path.join(os.tmpdir(), "ade-attachments-unit"), ".png"))
        .toThrow("Invalid attachment destination.");
    } finally {
      vi.doUnmock("node:crypto");
      vi.resetModules();
    }
  });
});

describe("stageAttachmentBytes", () => {
  let attachmentsDir = "";

  beforeEach(async () => {
    attachmentsDir = path.join(
      await fs.promises.mkdtemp(path.join(os.tmpdir(), "ade-stage-bytes-")),
      ".daex",
      "attachments",
    );
  });

  it("writes the bytes under a UUID basename, creating the directory", async () => {
    const content = Buffer.from("\u0089PNG bytes");
    const result = await stageAttachmentBytes({ content, filename: "shot.PNG", attachmentsDir });

    expect(path.dirname(result.path)).toBe(attachmentsDir);
    expect(path.extname(result.path)).toBe(".png");
    expect(path.basename(result.path, ".png")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    await expect(fs.promises.readFile(result.path)).resolves.toEqual(content);
  });

  it("falls back to .png for a missing or unusable extension", async () => {
    // Hardening over the two hand-rolled writers this replaced: they used
    // `path.extname(filename)` unvalidated, so a display name could name its
    // own on-disk extension. A rejected extension now takes the fallback.
    for (const filename of [null, "", "clipboard", "payload.thisextensionistoolong"]) {
      const result = await stageAttachmentBytes({
        content: Buffer.from("x"),
        filename,
        attachmentsDir,
      });
      expect(path.extname(result.path)).toBe(".png");
    }
  });

  it("keeps a traversal-shaped filename off the destination", async () => {
    const result = await stageAttachmentBytes({
      content: Buffer.from("payload"),
      filename: "../../evil.sh",
      attachmentsDir,
    });

    expect(path.dirname(result.path)).toBe(attachmentsDir);
    const projectRoot = path.dirname(path.dirname(attachmentsDir));
    expect(fs.existsSync(path.join(projectRoot, "evil.sh"))).toBe(false);
  });

  it("keeps a pasted-text name, so the agent's `[File #k: name]` label matches", async () => {
    const content = Buffer.from("line one\nline two\n");
    const result = await stageAttachmentBytes({
      content,
      filename: "pasted-1792109142144.log",
      attachmentsDir,
    });

    expect(path.basename(result.path)).toBe("pasted-1792109142144.log");
    await expect(fs.promises.readFile(result.path)).resolves.toEqual(content);
  });

  it("falls back to a UUID name when the pasted name is already taken", async () => {
    const first = await stageAttachmentBytes({
      content: Buffer.from("first"),
      filename: "pasted-42.txt",
      attachmentsDir,
    });
    const second = await stageAttachmentBytes({
      content: Buffer.from("second"),
      filename: "pasted-42.txt",
      attachmentsDir,
    });

    // The `wx` write refuses to overwrite, so the second paste takes a fresh
    // UUID name rather than clobbering the first paste's bytes.
    expect(path.basename(first.path)).toBe("pasted-42.txt");
    expect(second.path).not.toBe(first.path);
    expect(path.basename(second.path)).not.toBe("pasted-42.txt");
    await expect(fs.promises.readFile(first.path)).resolves.toEqual(Buffer.from("first"));
    await expect(fs.promises.readFile(second.path)).resolves.toEqual(Buffer.from("second"));
  });

  it("does not keep a name that only looks like a pasted-text file", async () => {
    // Anything the pattern rejects is a UUID under a validated extension: the
    // name is a display string the caller chose, never a path.
    for (const filename of ["pasted-42.exe", "pasted-x.txt", "PASTED-42.TXT", "pasted-42.txt.exe"]) {
      const result = await stageAttachmentBytes({
        content: Buffer.from("x"),
        filename,
        attachmentsDir,
      });
      expect(path.basename(result.path)).not.toBe(filename);
    }
  });

  it("rejects empty image payloads while allowing ordinary 0-byte non-image files", async () => {
    await expect(stageAttachmentBytes({
      content: Buffer.alloc(0),
      filename: "empty.png",
      attachmentsDir,
    })).rejects.toThrow(/empty/i);
    await expect(stageAttachmentBytes({
      content: Buffer.alloc(0),
      filename: "clipboard",
      attachmentsDir,
    })).rejects.toThrow(/empty/i);
    expect(fs.existsSync(attachmentsDir)).toBe(false);

    for (const filename of ["empty.txt", ".gitkeep", "README"]) {
      const staged = await stageAttachmentBytes({ content: Buffer.alloc(0), filename, attachmentsDir });
      expect(path.extname(staged.path)).toBe(path.extname(filename));
      expect(fs.statSync(staged.path).size).toBe(0);
    }
  });

  it("aligns staged image extensions to sniffed bytes without rewriting non-image extensions", async () => {
    const jpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46]);
    const png = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    const svgText = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>");

    const fromTiff = await stageAttachmentBytes({ content: jpeg, filename: "converted.tiff", attachmentsDir });
    const fromHeic = await stageAttachmentBytes({ content: jpeg, filename: "photo.heic", attachmentsDir });
    const fromNoExt = await stageAttachmentBytes({ content: jpeg, filename: "clipboard", attachmentsDir });
    const keepJpeg = await stageAttachmentBytes({ content: jpeg, filename: "photo.jpeg", attachmentsDir });
    const pngAsJpg = await stageAttachmentBytes({ content: png, filename: "wrong.jpg", attachmentsDir });
    const svgInTxt = await stageAttachmentBytes({ content: svgText, filename: "snippet.txt", attachmentsDir });

    expect(path.extname(fromTiff.path)).toBe(".jpg");
    expect(path.extname(fromHeic.path)).toBe(".jpg");
    expect(path.extname(fromNoExt.path)).toBe(".jpg");
    expect(path.extname(keepJpeg.path)).toBe(".jpeg");
    expect(path.extname(pngAsJpg.path)).toBe(".png");
    expect(path.extname(svgInTxt.path)).toBe(".txt");
  });
});

describe("stageAttachmentCopy", () => {
  let attachmentsDir = "";
  let sourceDir = "";

  beforeEach(async () => {
    attachmentsDir = path.join(
      await fs.promises.mkdtemp(path.join(os.tmpdir(), "ade-stage-dest-")),
      ".daex",
      "attachments",
    );
    sourceDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ade-stage-src-"));
  });

  it("copies a file from outside the project and leaves the original in place", async () => {
    // The source lives outside the project on purpose (Downloads/Desktop).
    const sourcePath = path.join(sourceDir, "notes.pdf");
    const content = Buffer.from("%PDF-1.7 body bytes");
    await fs.promises.writeFile(sourcePath, content);

    const result = await stageAttachmentCopy({ sourcePath, attachmentsDir });

    expect(path.dirname(result.path)).toBe(attachmentsDir);
    expect(path.extname(result.path)).toBe(".pdf");
    await expect(fs.promises.readFile(result.path)).resolves.toEqual(content);
    expect(fs.existsSync(sourcePath)).toBe(true);
  });

  it("keeps a traversal-shaped filename on a UUID basename inside the attachments dir", async () => {
    const sourcePath = path.join(sourceDir, "innocent.txt");
    await fs.promises.writeFile(sourcePath, "payload");

    const result = await stageAttachmentCopy({
      sourcePath,
      filename: "../../evil.sh",
      attachmentsDir,
    });

    expect(path.dirname(result.path)).toBe(attachmentsDir);
    expect(path.basename(result.path, path.extname(result.path))).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    const projectRoot = path.dirname(path.dirname(attachmentsDir));
    expect(fs.existsSync(path.join(projectRoot, "evil.sh"))).toBe(false);
    expect(fs.existsSync(path.join(projectRoot, ".daex", "evil.sh"))).toBe(false);
  });

  it("refuses an empty image before copying but keeps empty non-image files", async () => {
    const sourcePath = path.join(sourceDir, "empty.PNG");
    await fs.promises.writeFile(sourcePath, "");
    await expect(stageAttachmentCopy({ sourcePath, attachmentsDir })).rejects.toThrow(/empty/i);
    const placeholder = path.join(sourceDir, ".gitkeep");
    await fs.promises.writeFile(placeholder, "");
    await expect(stageAttachmentCopy({ sourcePath: placeholder, filename: "picture.jpeg", attachmentsDir }))
      .rejects.toThrow(/empty/i);
    expect(fs.existsSync(attachmentsDir)).toBe(false);
    const copy = await stageAttachmentCopy({ sourcePath: placeholder, attachmentsDir });
    expect(fs.statSync(copy.path).size).toBe(0);
  });

  it("rejects a source above the file attachment ceiling before copying a byte", async () => {
    const sourcePath = path.join(sourceDir, "huge.bin");
    // Sparse: no 50 MB of real bytes are written.
    const handle = await fs.promises.open(sourcePath, "w");
    await handle.truncate(MAX_CHAT_ATTACHMENT_BYTES + 1);
    await handle.close();

    await expect(stageAttachmentCopy({ sourcePath, attachmentsDir })).rejects.toThrow(/too large/i);
    await expect(fs.promises.readdir(attachmentsDir)).rejects.toThrow();
  });

  it("rejects an empty, whitespace-only, or NUL-bearing source path", async () => {
    await expect(stageAttachmentCopy({ sourcePath: "   ", attachmentsDir }))
      .rejects.toThrow("Missing attachment source path.");
    await expect(stageAttachmentCopy({ sourcePath: "/tmp/a\0b", attachmentsDir }))
      .rejects.toThrow("Missing attachment source path.");
  });

  it("rejects a directory handed in as a source", async () => {
    await expect(stageAttachmentCopy({ sourcePath: sourceDir, attachmentsDir }))
      .rejects.toThrow("Attachment source is not a file.");
  });
});

describe("commitStagedAttachmentPart", () => {
  function tempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "ade-stage-commit-"));
  }

  it("publishes the .part file at its final name", async () => {
    const dir = tempDir();
    const partPath = path.join(dir, "a.pdf.part");
    const destPath = path.join(dir, "a.pdf");
    fs.writeFileSync(partPath, "body");

    await commitStagedAttachmentPart(partPath, destPath);

    expect(fs.existsSync(partPath)).toBe(false);
    expect(fs.readFileSync(destPath, "utf8")).toBe("body");
  });

  /**
   * Windows surfaces an AV scanner holding a just-closed `.part` as
   * EPERM/EACCES/EBUSY (windows-quirks §6). Those clear on their own, so the
   * commit retries a bounded number of times rather than losing the upload.
   */
  it("retries the Windows sharing-violation codes and rethrows anything else", async () => {
    const dir = tempDir();
    const partPath = path.join(dir, "b.pdf.part");
    const destPath = path.join(dir, "b.pdf");
    fs.writeFileSync(partPath, "body");
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    const realRename = fs.promises.rename;
    try {
      let calls = 0;
      const busy = Object.assign(new Error("busy"), { code: "EBUSY" });
      // @ts-expect-error test seam
      fs.promises.rename = async (from: string, to: string) => {
        calls += 1;
        if (calls < 3) throw busy;
        return realRename(from, to);
      };
      await commitStagedAttachmentPart(partPath, destPath, { delayMs: 0 });
      expect(calls).toBe(3);
      expect(fs.existsSync(destPath)).toBe(true);

      fs.promises.rename = async () => {
        throw Object.assign(new Error("nope"), { code: "ENOSPC" });
      };
      await expect(
        commitStagedAttachmentPart(partPath, destPath, { delayMs: 0 }),
      ).rejects.toThrow(/nope/);
    } finally {
      fs.promises.rename = realRename;
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
    }
  });
});
