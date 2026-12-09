import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  materializeWorkerImages,
  materializeWorkerPdfDocuments,
  workerPathImagesFromAttachments,
} from "./workerAttachmentImages";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-worker-images-"));
  tempDirs.push(dir);
  return dir;
}

describe("workerPathImagesFromAttachments", () => {
  it("sends local screenshots as paths with a sandbox root, not inline bytes", () => {
    expect(workerPathImagesFromAttachments([
      { path: "shot.png", resolvedPath: "/repo/.ade/attachments/shot.png", rootPath: "/repo" },
    ])).toEqual([
      { path: "/repo/.ade/attachments/shot.png", mimeType: "image/png", rootPath: "/repo" },
    ]);
  });
});

describe("materializeWorkerImages", () => {
  it("reads path images inside the attachment root and keeps URLs remote", async () => {
    const root = makeTempDir();
    const filePath = path.join(root, "shot.png");
    fs.writeFileSync(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    await expect(materializeWorkerImages([
      { path: filePath, mimeType: "image/png", rootPath: root },
      { url: "https://example.com/ui.png" },
      { data: "abc", mimeType: "image/jpeg" },
    ])).resolves.toEqual({
      images: [
        { data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64"), mimeType: "image/png" },
        { url: "https://example.com/ui.png" },
        { data: "abc", mimeType: "image/jpeg" },
      ],
      omittedHints: [],
    });
  });

  it("omits an oversized screenshot as a hint instead of stuffing it onto the IPC pipe", async () => {
    const root = makeTempDir();
    const filePath = path.join(root, "huge.png");
    fs.writeFileSync(filePath, Buffer.alloc(8, 1));
    await expect(materializeWorkerImages(
      [{ path: filePath, mimeType: "image/png", rootPath: root }],
      { maxBytes: 4 },
    )).resolves.toEqual({
      images: [],
      omittedHints: [expect.stringContaining("too large to read")],
    });
  });

  it("refuses a path that escaped the attachment root", async () => {
    const root = makeTempDir();
    const outside = makeTempDir();
    const filePath = path.join(outside, "secret.png");
    fs.writeFileSync(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await expect(materializeWorkerImages([
      { path: filePath, mimeType: "image/png", rootPath: root },
    ])).rejects.toThrow(/could not be read/);
  });
});

describe("materializeWorkerPdfDocuments", () => {
  it("sends a real PDF inline and turns a renamed or oversized file into a path hint, never dropping it", () => {
    const root = makeTempDir();
    const real = path.join(root, "spec.pdf");
    const renamed = path.join(root, "notes.pdf");
    const big = path.join(root, "big.pdf");
    fs.writeFileSync(real, "%PDF-1.4\n1 0 obj\n<<>>\nendobj\n");
    fs.writeFileSync(renamed, "just text");
    fs.writeFileSync(big, Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(10 * 1024 * 1024 + 1)]));

    const result = materializeWorkerPdfDocuments([
      { path: real, rootPath: root },
      { path: renamed, rootPath: root },
      { path: big, rootPath: root },
    ]);

    expect(result.documents).toEqual([
      { data: fs.readFileSync(real).toString("base64"), mediaType: "application/pdf" },
    ]);
    expect(result.omittedHints).toHaveLength(2);
    expect(result.omittedHints[0]).toContain(`[File attached (application/pdf): ${renamed}] Not sent inline: its bytes are not a readable PDF file.`);
    expect(result.omittedHints[1]).toContain(`[File attached (application/pdf): ${big}]`);
    expect(result.omittedHints[1]).toContain("inline limit");
  });
});
