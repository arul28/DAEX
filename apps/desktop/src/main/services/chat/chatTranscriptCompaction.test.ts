import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { COMPACT_MIN_FILE_BYTES, compactTranscriptFile } from "./chatTranscriptCompaction";
import { readTranscriptFileSync } from "./chatTranscriptFileRead";

const SESSION_ID = "session-compaction";
let root = "";
let file = "";

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-transcript-compaction-"));
  file = path.join(root, `${SESSION_ID}.jsonl`);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const row = (sequence: number, event: Record<string, unknown>): string =>
  `${JSON.stringify({ sessionId: SESSION_ID, timestamp: "2026-12-26T10:00:00.000Z", event, sequence })}\n`;
const progress = (sequence: number): string =>
  row(sequence, { type: "subagent_progress", taskId: "task-1", summary: `Step ${sequence} ${"é".repeat(500)}` });

/** Progress over the size limit, with rows between that must stay: talk, a row no parser knows, a broken line. */
function writeLargeChat(): { kept: string[]; lastSequence: number } {
  const kept: string[] = [];
  const all: string[] = [];
  const keep = (line: string) => { all.push(line); kept.push(line); };
  keep(row(1, { type: "user_message", text: "Start “the audit”" }));
  keep(progress(2));
  let sequence = 3;
  for (let bytes = 0; bytes < COMPACT_MIN_FILE_BYTES * 1.2; sequence += 1) {
    const line = progress(sequence);
    all.push(line);
    bytes += Buffer.byteLength(line);
    if (sequence % 1000 === 0) keep(row(++sequence, { type: "text", text: `Message ${sequence}` }));
    if (sequence % 1500 === 0) keep(sequence % 3000 === 0 ? "{\"not\": \"a chat row\"}\n" : "{broken\n");
  }
  keep(progress(sequence));
  fs.writeFileSync(file, all.join(""));
  return { kept, lastSequence: sequence };
}

it("takes only superseded progress out and keeps every other byte, also of rows added meanwhile", async () => {
  const { kept, lastSequence } = writeLargeChat();
  const late = row(lastSequence + 1, { type: "text", text: "Added by another process" });
  const loadedBefore = readTranscriptFileSync(file, SESSION_ID).envelopes;

  const compacting = compactTranscriptFile(file, SESSION_ID, () => {});
  fs.appendFileSync(file, late);
  expect(await compacting).not.toBeNull();

  expect(fs.readFileSync(file, "utf8")).toBe(kept.join("") + late);
  const after = readTranscriptFileSync(file, SESSION_ID);
  expect(after.envelopes.slice(0, -1)).toEqual(loadedBefore);
  expect(after.maxSequence).toBe(lastSequence + 1);
  expect(fs.readdirSync(root)).toEqual([path.basename(file)]);
});

it("leaves the file alone when the chat started to work again", async () => {
  writeLargeChat();
  const before = fs.readFileSync(file);
  await expect(compactTranscriptFile(file, SESSION_ID, () => { throw new Error("busy"); })).rejects.toThrow("busy");
  expect(fs.readFileSync(file).equals(before)).toBe(true);
  expect(fs.readdirSync(root)).toEqual([path.basename(file)]);
});
