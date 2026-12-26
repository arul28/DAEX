import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentChatEventEnvelope } from "../../../../desktop/src/shared/types";
import { readChatTranscriptEventsSince, readFileBackedChatSnapshot, readSubscribedTranscriptHistoryPage } from "./syncChatTranscriptReads";
import { readChatEventsAfterSequence, readTurnAlignedTranscriptTail } from "./chatLogResume";

const SESSION = "chat-log";
let dir = "";
let file = "";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-chat-log-"));
  file = path.join(dir, `${SESSION}.jsonl`);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function row(sequence: number | null, event: Record<string, unknown>, extra: Partial<AgentChatEventEnvelope> = {}): string {
  return `${JSON.stringify({
    sessionId: SESSION,
    timestamp: `2026-09-23T10:00:00.${String(sequence ?? 0).padStart(3, "0")}Z`,
    ...(sequence != null ? { sequence } : {}),
    event,
    ...extra,
  })}\n`;
}
const text = (sequence: number, size = 0) => row(sequence, { type: "text", text: `t${sequence}${"x".repeat(size)}` });

describe("readChatEventsAfterSequence", () => {
  it("isolates child rows across file-backed subscriptions while preserving physical cursors", async () => {
    const hidden = (seq: number) => row(seq, { type: "text", text: "private" }, { provenance: { targetKind: "codex_subagent" } });
    const prefix = text(1) + hidden(2);
    const content = prefix + text(3) + hidden(4);
    fs.writeFileSync(file, content);
    const args = { transcriptPath: file, sessionId: SESSION, maxBytes: 4096 };
    for (const chatLogV2 of [false, true]) {
      const snapshot = await readFileBackedChatSnapshot({ ...args, chatLogV2, logger: { warn: () => {} }, logPrefix: "test" });
      expect(snapshot.events.map((event) => event.sequence)).toEqual([1, 3]);
    }
    const end = Buffer.byteLength(content);
    for (const beforeSequence of [null, 5]) {
      const page = await readSubscribedTranscriptHistoryPage({ ...args, beforeOffset: end, beforeSequence });
      expect(page.events.map((event) => event.sequence)).toEqual([1, 3]);
      expect(page.envelopeStartOffsets).toEqual([0, Buffer.byteLength(prefix)]);
    }
    const live = await readChatTranscriptEventsSince(file, Buffer.byteLength(text(1)), null);
    expect(live.events.map((event) => event.sequence)).toEqual([3]);
    expect(live.nextOffset).toBe(end);
    expect(await readChatEventsAfterSequence({ ...args, sinceSequence: 3 })).toMatchObject({ status: "ok", events: [], maxSequence: 4 });

    const oversized = text(1) + row(2, { type: "text", text: "x".repeat(128_000) }, { provenance: { targetKind: "codex_subagent" } });
    fs.writeFileSync(file, oversized);
    for (const chatLogV2 of [false, true]) {
      const snapshot = await readFileBackedChatSnapshot({ ...args, chatLogV2, logger: { warn: () => {} }, logPrefix: "test" });
      expect(snapshot.events.map((event) => event.sequence)).toEqual([1]);
      expect(snapshot.transcriptSize).toBe(Buffer.byteLength(oversized));
      expect(snapshot.tailStartOffset).toBe(0);
    }
    // A private suffix longer than a request can scan still yields a usable
    // byte cursor. Following it must reach the parent without leaking a row.
    const deep = text(1) + oversized.slice(text(1).length).repeat(4);
    fs.writeFileSync(file, deep);
    let cursor = Buffer.byteLength(deep);
    const visible: number[] = [];
    for (let step = 0; step < 5 && cursor > 0; step++) {
      const page = await readSubscribedTranscriptHistoryPage({ ...args, beforeOffset: cursor, beforeSequence: null });
      if (!step) expect(page).toMatchObject({ events: [], hasMore: true });
      expect(page.startOffset).toBeLessThan(cursor);
      cursor = page.startOffset;
      visible.push(...page.events.map((event) => event.sequence!));
    }
    expect(visible).toEqual([1]);

    fs.writeFileSync(file, oversized.slice(text(1).length));
    for (const chatLogV2 of [false, true]) {
      const empty = await readFileBackedChatSnapshot({ ...args, chatLogV2, logger: { warn: () => {} }, logPrefix: "test" });
      expect(empty).toMatchObject({ events: [], tailStartOffset: 0, truncated: false, hasOlderHistory: false });
    }
  });

  it("returns every persisted event after the client's last sequence, in order, skipping unsequenced rows", async () => {
    fs.writeFileSync(file, [
      text(1), text(2), text(3),
      row(null, { type: "session_meta_updated" }),
      text(4), text(5),
      row(6, { type: "text", text: "nested" }, { provenance: { targetKind: "codex_subagent" } }),
      text(7),
    ].join(""));
    const read = await readChatEventsAfterSequence({ transcriptPath: file, sessionId: SESSION, sinceSequence: 3 });
    expect(read).toMatchObject({ status: "ok", maxSequence: 7 });
    expect(read.status === "ok" && read.events.map((event) => event.sequence)).toEqual([4, 5, 7]);
  });

  it("serves a fresh client from the head, and a current client nothing", async () => {
    fs.writeFileSync(file, [text(1), text(2)].join(""));
    const fresh = await readChatEventsAfterSequence({ transcriptPath: file, sessionId: SESSION, sinceSequence: 0 });
    expect(fresh.status === "ok" && fresh.events.map((event) => event.sequence)).toEqual([1, 2]);
    const current = await readChatEventsAfterSequence({ transcriptPath: file, sessionId: SESSION, sinceSequence: 2 });
    expect(current).toEqual({ status: "ok", events: [], maxSequence: 2 });
  });

  it("reads an old chat that is stored compressed", async () => {
    fs.writeFileSync(`${file}.gz`, gzipSync([text(1), text(2)].join("")));
    const args = { transcriptPath: file, sessionId: SESSION };
    expect(await readChatEventsAfterSequence({ ...args, sinceSequence: 1 }))
      .toMatchObject({ status: "ok", events: [{ sequence: 2 }], maxSequence: 2 });
    expect((await readTurnAlignedTranscriptTail({ ...args, maxBytes: 4096 })).events.map((event) => event.sequence)).toEqual([1, 2]);
  });

  it("reports a gap when the missed span exceeds the cap", async () => {
    const lines = [text(1)];
    for (let sequence = 2; sequence <= 200; sequence += 1) lines.push(text(sequence, 1_000));
    fs.writeFileSync(file, lines.join(""));
    const read = await readChatEventsAfterSequence({
      transcriptPath: file,
      sessionId: SESSION,
      sinceSequence: 1,
      maxBytes: 64 * 1024,
    });
    expect(read).toEqual({ status: "gap", reason: "resume_too_large" });
  });

  it("reports a gap for a sequence ahead of the log, a missing file, or restarted numbering", async () => {
    fs.writeFileSync(file, [text(1), text(2)].join(""));
    expect(await readChatEventsAfterSequence({ transcriptPath: file, sessionId: SESSION, sinceSequence: 9 }))
      .toEqual({ status: "gap", reason: "ahead_of_log" });
    expect(await readChatEventsAfterSequence({ transcriptPath: path.join(dir, "missing.jsonl"), sessionId: SESSION, sinceSequence: 4 }))
      .toEqual({ status: "gap", reason: "unknown_sequence" });
    // Legacy numbering restarted: a scan that crosses the seam is refused,
    // and a client from the older epoch is ahead of the newest numbering.
    fs.writeFileSync(file, [text(1), text(2), text(3), text(1), text(2)].join(""));
    expect(await readChatEventsAfterSequence({ transcriptPath: file, sessionId: SESSION, sinceSequence: 0 }))
      .toEqual({ status: "gap", reason: "non_monotonic" });
    expect(await readChatEventsAfterSequence({ transcriptPath: file, sessionId: SESSION, sinceSequence: 3 }))
      .toEqual({ status: "gap", reason: "ahead_of_log" });
  });

  it("reports a gap when the log starts after the client's sequence", async () => {
    fs.writeFileSync(file, [text(5), text(6)].join(""));
    expect(await readChatEventsAfterSequence({ transcriptPath: file, sessionId: SESSION, sinceSequence: 2 }))
      .toEqual({ status: "gap", reason: "unknown_sequence" });
    const exact = await readChatEventsAfterSequence({ transcriptPath: file, sessionId: SESSION, sinceSequence: 4 });
    expect(exact.status === "ok" && exact.events.map((event) => event.sequence)).toEqual([5, 6]);
  });

  // A row too large to page reaches the reader as a display-only stand-in
  // with no sequence. "ok" is allowed only when the rows read prove the client
  // holds everything up to the newest row; any doubt is a gap (the client
  // takes a snapshot), never an "ok" with a silent hole. `budget` lifts the
  // byte cap where the cap would otherwise decide first; by default only the
  // first big row is free of it.
  const BIG = 64 * 1024 * 1024;
  it.each([
    { name: "client before one big row", rows: [1, 2, "big3", 4], since: 2, expected: "row_too_large" },
    { name: "client before a run of big rows", rows: [1, "big2", "big3", 4], since: 1, budget: BIG, expected: "row_too_large" },
    { name: "client inside a run of big rows", rows: [1, "big2", "big3", 4], since: 2, budget: BIG, expected: "row_too_large" },
    { name: "a run of big rows within the default budget", rows: [1, "big2", "big3", 4], since: 1, expected: "resume_too_large" },
    { name: "fresh client, big first row", rows: ["big1", 2], since: 0, expected: "row_too_large" },
    { name: "client past a big first row", rows: ["big1", 2, 3], since: 2, expected: [3] },
    { name: "client before a big newest row", rows: [1, "big2"], since: 1, expected: "row_too_large" },
    { name: "client current with a big newest row (unprovable)", rows: [1, "big2"], since: 2, expected: "row_too_large" },
    { name: "client just past the big row", rows: [1, "big2", 3], since: 2, expected: [3] },
    { name: "client well past the big row", rows: [1, "big2", 3, 4], since: 3, expected: [4] },
    { name: "legacy numbering with holes", rows: [2, 4, "big6", 8], since: 4, budget: BIG, expected: "row_too_large" },
  ])("resumes across a row too large to page: $name", async ({ rows, since, budget, expected }) => {
    fs.writeFileSync(file, rows.map((entry) => typeof entry === "number"
      ? text(entry)
      : text(Number(entry.slice(3)), 3_000_000)).join(""));
    const read = await readChatEventsAfterSequence({
      transcriptPath: file,
      sessionId: SESSION,
      sinceSequence: since,
      ...(budget ? { maxBytes: budget } : {}),
    });
    if (typeof expected === "string") {
      expect(read).toEqual({ status: "gap", reason: expected });
    } else {
      expect(read.status === "ok" && read.events.map((event) => event.sequence)).toEqual(expected);
    }
  });
});

describe("readTurnAlignedTranscriptTail", () => {
  it("starts the window at the turn boundary and reports old unresolved approvals as pinned", async () => {
    const lines = [
      row(1, { type: "approval_request", itemId: "old-approval", kind: "command", description: "Run it" }),
      row(2, { type: "user_message", text: "Go" }),
      ...[3, 4, 5, 6, 7, 8].map((sequence) => text(sequence, 150)),
    ];
    fs.writeFileSync(file, lines.join(""));
    const tail = await readTurnAlignedTranscriptTail({ transcriptPath: file, sessionId: SESSION, maxBytes: 1_024 });
    expect(tail.events.map((event) => event.sequence)).toEqual([2, 3, 4, 5, 6, 7, 8]);
    expect(tail.pinnedEvents.map((event) => event.sequence)).toEqual([1]);
    expect(tail.tailStartOffset).toBe(Buffer.byteLength(lines[0]!));
    expect(tail.truncated).toBe(true);
  });

  it("keeps a newest row larger than the budget instead of answering with an empty window", async () => {
    const lines = [text(1, 200), text(2, 200), text(3, 1_500)];
    fs.writeFileSync(file, lines.join(""));
    const tail = await readTurnAlignedTranscriptTail({ transcriptPath: file, sessionId: SESSION, maxBytes: 1_024 });
    expect(tail.events.map((event) => event.sequence)).toEqual([3]);
    expect(tail.tailStartOffset).toBe(Buffer.byteLength(lines[0]! + lines[1]!));
    expect(tail.truncated).toBe(true);
  });

  it("leaves a card from before the bytes it read out of the snapshot for a phone that would save it as its oldest row", async () => {
    const card = row(1, { type: "approval_request", itemId: "far-open", kind: "command", description: "Approve deploy" });
    fs.writeFileSync(file, [card, ...Array.from({ length: 200 }, (_, index) => text(index + 2, 1_000))].join(""));
    const args = { transcriptPath: file, sessionId: SESSION, maxBytes: 1_024 };
    expect((await readTurnAlignedTranscriptTail(args)).pinnedEvents.map((event) => event.sequence)).toEqual([1]);
    expect((await readTurnAlignedTranscriptTail({ ...args, omitOlderPinnedEvents: true })).pinnedEvents).toEqual([]);
    // A card inside the bytes read comes with every row after it.
    const near = row(202, { type: "approval_request", itemId: "near-open", kind: "command", description: "Approve deploy" });
    fs.appendFileSync(file, [near, ...Array.from({ length: 10 }, (_, index) => text(index + 203, 1_000))].join(""));
    const reaching = await readTurnAlignedTranscriptTail({ ...args, omitOlderPinnedEvents: true });
    expect(reaching.pinnedEvents).toEqual([]);
    expect(reaching.events.map((event) => event.sequence)).toEqual(Array.from({ length: 11 }, (_, index) => index + 202));
  });

  it("pins an unresolved approval sitting further back than 2x maxBytes and drops it once resolved in the tail", async () => {
    const unresolved = row(1, { type: "approval_request", itemId: "far-open", kind: "command", description: "Approve deploy" });
    const laterResolved = row(2, { type: "approval_request", itemId: "far-closed", kind: "command", description: "Old check" });
    const filler = Array.from({ length: 18 }, (_, index) => text(index + 3, 250));
    const receipt = row(21, { type: "pending_input_resolved", itemId: "far-closed", resolution: "accepted" });
    fs.writeFileSync(file, [unresolved, laterResolved, ...filler, receipt].join(""));

    const tail = await readTurnAlignedTranscriptTail({ transcriptPath: file, sessionId: SESSION, maxBytes: 1_024 });
    expect(tail.pinnedEvents.map((event) => event.sequence)).toEqual([1]);
    expect(tail.events.some((event) => event.sequence === 1)).toBe(false);
    expect(tail.truncated).toBe(true);
  });
});
