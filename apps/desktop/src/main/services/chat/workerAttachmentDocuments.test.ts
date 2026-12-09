import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { materializeWorkerPdfDocuments } from "./workerAttachmentDocuments";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-worker-documents-"));
  tempDirs.push(dir);
  return dir;
}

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
    expect(result.failures).toEqual([]);
  });
});
