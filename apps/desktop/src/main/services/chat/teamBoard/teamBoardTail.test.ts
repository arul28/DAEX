import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readJsonlDelta } from "./teamBoardTail";

// The team board keeps only a byte offset between reads. A post lost or read
// twice at a read boundary would be silent: nothing else re-reads the board.
describe("readJsonlDelta", () => {
  let dir: string;
  let file: string;
  const options = { initialBytes: 64, maxBytes: 1024 };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "team-board-tail-"));
    file = path.join(dir, "board.jsonl");
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const line = (seq: number) => `${JSON.stringify({ seq, agent: "a", text: `post ${seq}` })}\n`;
  const seqs = (lines: string[]) => lines.map((entry) => (JSON.parse(entry) as { seq: number }).seq);

  it("reads every post exactly once across appends, holding back a line still being written", async () => {
    fs.writeFileSync(file, line(1) + line(2));
    const first = await readJsonlDelta(file, null, { initialBytes: 4096, maxBytes: 1024 });
    expect(seqs(first!.lines)).toEqual([1, 2]);
    expect(first!.truncatedBefore).toBe(false);

    // A torn write: the third post has no newline yet.
    const third = line(3);
    fs.appendFileSync(file, third.slice(0, 10));
    const torn = await readJsonlDelta(file, first!.nextOffset, options);
    expect(torn!.lines).toEqual([]);
    expect(torn!.nextOffset).toBe(first!.nextOffset);

    fs.appendFileSync(file, third.slice(10) + line(4));
    const rest = await readJsonlDelta(file, torn!.nextOffset, options);
    expect(seqs(rest!.lines)).toEqual([3, 4]);
    expect(rest!.nextOffset).toBe(fs.statSync(file).size);
  });

  it("starts a first read at a line boundary inside the newest window and says older posts exist", async () => {
    fs.writeFileSync(file, Array.from({ length: 20 }, (_, i) => line(i + 1)).join(""));
    const read = await readJsonlDelta(file, null, options);
    expect(read!.truncatedBefore).toBe(true);
    const got = seqs(read!.lines);
    expect(got.length).toBeGreaterThan(0);
    expect(got.at(-1)).toBe(20);
    // Consecutive, newest last: no torn first line was parsed or skipped mid-run.
    expect(got).toEqual(Array.from({ length: got.length }, (_, i) => 21 - got.length + i));
  });

  it("reports a reset when the file was rewritten shorter than the held offset", async () => {
    fs.writeFileSync(file, line(1) + line(2) + line(3));
    const held = (await readJsonlDelta(file, null, { initialBytes: 4096, maxBytes: 1024 }))!.nextOffset;
    fs.writeFileSync(file, line(9));
    const read = await readJsonlDelta(file, held, options);
    expect(read!.reset).toBe(true);
    expect(seqs(read!.lines)).toEqual([9]);
  });

  it("returns null for a board that does not exist", async () => {
    expect(await readJsonlDelta(path.join(dir, "missing.jsonl"), null, options)).toBeNull();
  });
});
