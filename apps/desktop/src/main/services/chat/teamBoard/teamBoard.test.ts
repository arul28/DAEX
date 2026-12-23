import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAntigravitySwarmBoard } from "../acpHost/acpDialects/antigravitySwarmBoard";
import { readClaudeTeamBoard } from "./claudeTeamBoard";
import { decodeTeamBoardCursor, encodeTeamBoardCursor, readJsonlDelta } from "./teamBoardTail";

// The team board keeps only a byte position between reads. A post lost or read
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
    const torn = await readJsonlDelta(file, first!.next, options);
    expect(torn!.lines).toEqual([]);
    expect(torn!.next.offset).toBe(first!.next.offset);

    fs.appendFileSync(file, third.slice(10) + line(4));
    const rest = await readJsonlDelta(file, torn!.next, options);
    expect(seqs(rest!.lines)).toEqual([3, 4]);
    expect(rest!.next.offset).toBe(fs.statSync(file).size);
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

    // A window that starts exactly on a line keeps that line.
    const width = line(10).length;
    const aligned = await readJsonlDelta(file, null, { initialBytes: width * 3, maxBytes: 1024 });
    expect(seqs(aligned!.lines)).toEqual([18, 19, 20]);
  });

  it.each([
    ["shorter than the held offset", [9]],
    ["past the held offset before the next read", [9, 10, 11, 12]],
  ])("reports a reset when the file was rewritten %s", async (_case, rewritten) => {
    fs.writeFileSync(file, line(1) + line(2) + line(3));
    const held = (await readJsonlDelta(file, null, { initialBytes: 4096, maxBytes: 1024 }))!.next;
    fs.writeFileSync(file, rewritten.map(line).join(""));
    const read = await readJsonlDelta(file, held, { initialBytes: 4096, maxBytes: 1024 });
    expect(read!.reset).toBe(true);
    expect(seqs(read!.lines)).toEqual(rewritten);
  });

  it("returns null for a board that does not exist", async () => {
    expect(await readJsonlDelta(path.join(dir, "missing.jsonl"), null, options)).toBeNull();
  });
});

describe("team board readers", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "team-board-readers-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const writeJson = (file: string, value: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  };

  // The view drops the posts it holds when the team changes, so a cursor
  // carried over from another team would silently hide the new team's
  // earlier posts for good.
  it("reads a swarm's new posts after its own cursor, and reads it fresh after another team's cursor", async () => {
    const coordinatorId = "11111111-2222-3333-4444-555555555555";
    const swarmDir = path.join(root, "brain", coordinatorId, ".system_generated", "swarm");
    writeJson(path.join(swarmDir, "members.json"), {
      title: "Test swarm",
      members: { alpha: { conversation_id: "aaaaaaaa-0000-0000-0000-000000000000", role: "worker", wake_mode: "mentions", killed: false } },
    });
    const board = path.join(swarmDir, "board.jsonl");
    const post = (seq: number, text: string) => `${JSON.stringify({ seq, agent: "alpha", text, time: "2026-12-09 15:56:20" })}\n`;
    fs.writeFileSync(board, post(1, "@coordinator started") + post(2, "@coordinator [done] wrote a.txt"));

    const first = await readAntigravitySwarmBoard({ coordinatorId, cursor: null, cliDir: root, activeSince: 0 });
    expect(first?.posts.map((entry) => entry.seq)).toEqual([1, 2]);

    fs.appendFileSync(board, post(3, "one more"));
    const next = await readAntigravitySwarmBoard({ coordinatorId, cursor: decodeTeamBoardCursor(first!.cursor), cliDir: root, activeSince: 0 });
    expect(next?.posts.map((entry) => entry.seq)).toEqual([3]);

    // The same positions, read for another team.
    const otherTeam = decodeTeamBoardCursor(encodeTeamBoardCursor("another-team", decodeTeamBoardCursor(first!.cursor)!.files));
    const fresh = await readAntigravitySwarmBoard({ coordinatorId, cursor: otherTeam, cliDir: root, activeSince: 0 });
    expect(fresh?.posts.map((entry) => entry.seq)).toEqual([1, 2, 3]);
  });

  // A team's roster file must belong to this chat, and a team name from a
  // teammate's metadata must not name a file outside Claude's teams folder.
  it("takes a Claude team's live roster only from this chat's lead session, and never a '..' team", async () => {
    const lead = "lead-session-0001";
    const projectDir = path.join(root, "projects", "-tmp-project");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, `${lead}.jsonl`), "");
    const subagents = path.join(projectDir, lead, "subagents");
    const teammate = (agentId: string, name: string, teamName: string, lastLine: unknown) => {
      writeJson(path.join(subagents, `agent-${agentId}.meta.json`), { name, teamName, model: "opus" });
      fs.writeFileSync(path.join(subagents, `agent-${agentId}.jsonl`), `${JSON.stringify({ type: "user", timestamp: "2026-12-09T10:00:00.000Z", message: { content: "brief" } })}\n${JSON.stringify(lastLine)}\n`);
    };
    const idleReply = { type: "assistant", timestamp: "2026-12-09T10:01:00.000Z", message: { content: [{ type: "text", text: "done" }] } };
    teammate("amig", "migration", "orders", idleReply);
    // The newest teammate, so a reader that took any team name would pick this one.
    teammate("aescape", "escapee", "..", idleReply);
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(subagents, "agent-aescape.meta.json"), later, later);
    // `teams/../config.json` is this file: it must never be read as a roster.
    writeJson(path.join(root, "config.json"), { leadSessionId: lead, members: [{ name: "escapee" }] });
    writeJson(path.join(root, "teams", "orders", "config.json"), { leadSessionId: "someone-else", members: [{ name: "migration" }] });

    const read = () => readClaudeTeamBoard({ claudeSessionId: lead, cwd: null, configHomes: [root], cursor: null, activeSince: 0, leadWorking: true });
    const stale = await read();
    expect(stale?.teamId).toBe("orders");
    expect(stale?.members.map((member) => member.name)).toEqual(["team-lead", "migration"]);
    expect(stale?.members.find((member) => member.name === "migration")?.state).toBe("retired");

    writeJson(path.join(root, "teams", "orders", "config.json"), { leadSessionId: lead, members: [{ name: "migration" }, { name: "x" }] });
    const live = await read();
    expect(live?.members.find((member) => member.name === "migration")?.state).toBe("waiting");
    expect(live?.members.find((member) => member.name === "team-lead")?.state).toBe("working");
  });
});
