import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newInlineMediaBudget } from "./attachmentInlineGuard";
import {
  codexAudioAttachmentDecision,
  copilotAudioDecision,
  droidPdfDocuments,
  openCodeAudioTypes,
  openCodeMediaFiles,
} from "./attachmentMediaRouting";
import { retainedBytesForInline } from "./claudeInlineDocument";
import { materializeWorkerPdfDocuments } from "./workerAttachmentDocuments";

/**
 * Droid PDFs: the main process decides which PDFs go as native documents
 * (the chat's retained-media budget), and the worker reads them (the inline
 * limits). OpenCode gets file parts for what its server passes on. An
 * attachment never silently disappears: it goes inline or as a path hint.
 */

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-droid-pdfs-"));
  tempDirs.push(dir);
  return dir;
}

/** A PDF whose page tree says it has `pages` pages. */
function writePdf(filePath: string, pages: number): void {
  fs.writeFileSync(
    filePath,
    `%PDF-1.7\n2 0 obj <</Type /Pages /Kids [3 0 R] /Count ${pages}>> endobj\n3 0 obj <</Type /Page /Parent 2 0 R>> endobj\n%%EOF`,
    "latin1",
  );
}

describe("droidPdfDocuments", () => {
  it("sends a PDF only while the chat's page budget holds, spends it, and gives the rest a path hint", () => {
    const root = makeTempDir();
    const small = path.join(root, "small.pdf");
    const large = path.join(root, "large.pdf");
    writePdf(small, 3);
    writePdf(large, 10);
    const image = path.join(root, "shot.png");
    fs.writeFileSync(image, Buffer.alloc(3000, 1));
    const attachment = (file: string) => ({ type: "file" as const, path: file, _resolvedPath: file, _rootPath: root });
    const attachments = [attachment(large), attachment(small), { ...attachment(image), type: "image" as const }];
    // A Factory session resends its history every turn: 95 pages are already in it.
    const budget = { pages: 95, bytes: 0 };
    const spent = { pages: 0, bytes: 0 };
    const skipped: string[] = [];

    const routed = droidPdfDocuments({
      attachments,
      modelId: "claude-sonnet-4-5",
      budget,
      spent,
      byteSize: (entry) => fs.statSync(entry._resolvedPath).size,
      onSkip: (_entry, skip) => skipped.push(skip.reason),
    });

    expect(routed.documents).toEqual([{ path: small, rootPath: root, pages: 3 }]);
    expect(budget.pages).toBe(98);
    expect(spent.pages).toBe(3);
    // The image stays in the history too, so its bytes count with the PDF's.
    expect(spent.bytes).toBe(retainedBytesForInline(3000) + retainedBytesForInline(fs.statSync(small).size));
    expect(skipped).toEqual(["over_page_budget"]);
    expect(routed.mediaText.get(attachments[0]!)).toContain(`[File attached (application/pdf): ${large}] Not sent inline:`);
    expect(routed.mediaText.get(attachments[1]!)).toBe(`[File attached (application/pdf): ${small}]`);

    // A model that cannot read a PDF document gets none, and spends nothing.
    const other = droidPdfDocuments({
      attachments,
      modelId: "gpt-5.2",
      budget,
      spent,
      byteSize: (entry) => fs.statSync(entry._resolvedPath).size,
      onSkip: () => {},
    });
    expect(other.documents).toEqual([]);
    expect(budget.pages).toBe(98);
  });
});

describe("materializeWorkerPdfDocuments", () => {
  it("sends a real PDF inline and turns a renamed or oversized file into a path hint, never dropping it", () => {
    const root = makeTempDir();
    const real = path.join(root, "spec.pdf");
    const renamed = path.join(root, "notes.pdf");
    const big = path.join(root, "big.pdf");
    const changed = path.join(root, "changed.pdf");
    writePdf(real, 1);
    writePdf(changed, 5);
    fs.writeFileSync(renamed, "just text");
    fs.writeFileSync(big, Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(10 * 1024 * 1024 + 1)]));

    const result = materializeWorkerPdfDocuments([
      { path: real, rootPath: root, pages: 1 },
      { path: renamed, rootPath: root, pages: 1 },
      { path: big, rootPath: root, pages: 1 },
      // Checked at one page, then replaced by a longer file.
      { path: changed, rootPath: root, pages: 1 },
    ]);

    expect(result.documents).toEqual([
      { data: fs.readFileSync(real).toString("base64"), mediaType: "application/pdf" },
    ]);
    expect(result.omittedHints).toHaveLength(3);
    expect(result.omittedHints[0]).toContain(`[File attached (application/pdf): ${renamed}] Not sent inline: its bytes are not a readable PDF file.`);
    expect(result.omittedHints[1]).toContain(`[File attached (application/pdf): ${big}]`);
    expect(result.omittedHints[1]).toContain("inline limit");
    expect(result.omittedHints[2]).toContain(`[File attached (application/pdf): ${changed}] Not sent inline: it changed after it was checked.`);
    expect(result.failures).toEqual([]);
  });
});

describe("openCodeMediaFiles", () => {
  it("hands OpenCode an audio file part only on a route that carries it, in a type it takes; video and the rest keep their path", () => {
    const root = makeTempDir();
    const write = (name: string, bytes: Buffer) => {
      const file = path.join(root, name);
      fs.writeFileSync(file, bytes);
      return file;
    };
    const ftyp = (brand: string) => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from(`ftyp${brand}`), Buffer.alloc(64)]);
    const pdf = path.join(root, "spec.pdf");
    writePdf(pdf, 1);
    const video = write("clip.mp4", ftyp("isom"));
    const mp3 = write("voice.mp3", Buffer.concat([Buffer.from("ID3"), Buffer.alloc(64)]));
    const flac = write("music.flac", Buffer.concat([Buffer.from("fLaC"), Buffer.alloc(64)]));
    // OpenCode reads this brand as video, whatever the file is called.
    const mp4Brand = write("memo.m4a", ftyp("isom"));
    const big = write("long.mp3", Buffer.from("ID3"));
    const route = (modelPackage: string, mediaInput: Array<"audio" | "video" | "pdf"> = ["audio", "video", "pdf"]) => openCodeMediaFiles({
      attachments: [pdf, video, mp3, flac, mp4Brand, big].map((file) => ({ type: "file" as const, path: file, _resolvedPath: file, _rootPath: root })),
      mediaInput,
      audioTypes: openCodeAudioTypes(modelPackage),
      byteSize: (entry) => entry._resolvedPath === big ? 12 * 1024 * 1024 : fs.statSync(entry._resolvedPath).size,
    });

    const openai = route("@opencode/ai/providers/openai/responses");
    expect(openai.filePaths).toEqual([pdf, mp3]);
    expect(openai.hints).toHaveLength(4);
    expect(openai.hints.join("\n")).toContain(`${flac}] Not sent inline: OpenCode sends this model WAV, MP3, M4A and OGG audio only.`);
    expect(openai.hints[3]).toContain(`${big}] Not sent inline: it is 12 MB, over the 10 MB inline limit.`);
    expect(route("@opencode/ai/providers/google/interactions").filePaths).toEqual([pdf, mp3, flac]);
    // The model lists audio, but OpenCode blocks it on this API.
    expect(route("@opencode/ai/providers/openai-compatible").filePaths).toEqual([pdf]);
    expect(route("@opencode/ai/providers/openai/responses", ["pdf"]).filePaths).toEqual([pdf]);
  });
});

describe("copilotAudioDecision", () => {
  it("sends sound Copilot reads, and keeps the path in the note either way", async () => {
    const mp3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(64)]);
    const decide = (name: string, type: string, bytes: Buffer, byteLength = bytes.byteLength) => copilotAudioDecision({
      media: { kind: "audio", type }, agentPath: `/workspace/${name}`, byteLength, readBytes: async () => bytes, budget: newInlineMediaBudget(),
    });

    const sent = await decide("memo.mp3", "audio/mpeg", mp3);
    expect(sent.bytes).toEqual(mp3);
    expect(sent.note).toContain("/workspace/memo.mp3");
    for (const [skipped, reason] of [
      [await decide("a.flac", "audio/flac", Buffer.concat([Buffer.from("fLaC"), Buffer.alloc(64)])), "Copilot reads WAV, MP3, M4A, OGG and WebM audio inline"],
      [await decide("a.mp3", "audio/mpeg", Buffer.from("just plain text!")), "not a readable audio file"],
      [await decide("a.mp3", "audio/mpeg", mp3, 12 * 1024 * 1024), "it is 12 MB, over the 10 MB inline limit"],
    ] as const) {
      expect(skipped.bytes).toBeNull();
      expect(skipped.note).toContain(reason);
    }
  });
});

describe("codexAudioAttachmentDecision", () => {
  it("routes supported audio bytes inline only on audio-capable models and gives path hints for every skip", async () => {
    const mp3Bytes = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(64)]);
    const oggBytes = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(64)]);

    const okMp3 = await codexAudioAttachmentDecision({
      attachment: { type: "file" },
      agentPath: "/workspace/memo.mp3",
      supportsAudioInput: true,
      byteLength: mp3Bytes.byteLength,
      readBytes: () => mp3Bytes,
    });
    expect(okMp3).toMatchObject({ inline: true, extension: ".mp3", pathText: expect.stringContaining("/workspace/memo.mp3") });

    // `.opus` is `audio/ogg` (even when declared as `audio/opus`); Codex checks extension strictly, so staging rewrites to `.ogg`.
    const okOpus = await codexAudioAttachmentDecision({
      attachment: { type: "file", mimeType: "audio/opus" },
      agentPath: "/workspace/clip.opus",
      supportsAudioInput: true,
      byteLength: oggBytes.byteLength,
      readBytes: () => oggBytes,
    });
    expect(okOpus).toMatchObject({ inline: true, extension: ".ogg" });

    // Non-audio model (e.g. GPT-6.2 Sol) gets a path hint without reading disk bytes.
    let readCalled = false;
    const unsupportedModel = await codexAudioAttachmentDecision({
      attachment: { type: "file" },
      agentPath: "/workspace/memo.mp3",
      supportsAudioInput: false,
      byteLength: mp3Bytes.byteLength,
      readBytes: () => {
        readCalled = true;
        return mp3Bytes;
      },
    });
    expect(unsupportedModel).toMatchObject({ inline: false, reason: "unsupported_model" });
    expect(readCalled).toBe(false);

    // Unsupported format (FLAC) and fake text bytes never go as `localAudio`.
    const flac = await codexAudioAttachmentDecision({
      attachment: { type: "file" },
      agentPath: "/workspace/lossless.flac",
      supportsAudioInput: true,
      byteLength: 1024,
      readBytes: () => Buffer.concat([Buffer.from("fLaC"), Buffer.alloc(64)]),
    });
    expect(flac).toMatchObject({ inline: false, reason: "unsupported_format" });

    const fakeMp3 = await codexAudioAttachmentDecision({
      attachment: { type: "file" },
      agentPath: "/workspace/notes.mp3",
      supportsAudioInput: true,
      byteLength: 16,
      readBytes: () => Buffer.from("just plain text!"),
    });
    expect(fakeMp3).toMatchObject({ inline: false, reason: "invalid_bytes" });

    // FLAC bytes renamed to `.mp3` must not pass as MP3 `localAudio`.
    const flacAsMp3 = await codexAudioAttachmentDecision({
      attachment: { type: "file" },
      agentPath: "/workspace/disguised.mp3",
      supportsAudioInput: true,
      byteLength: 68,
      readBytes: () => Buffer.concat([Buffer.from("fLaC"), Buffer.alloc(64)]),
    });
    expect(flacAsMp3).toMatchObject({ inline: false, reason: "invalid_bytes" });
  });
});
