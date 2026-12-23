import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpBackgroundEvent } from "../acpHostTypes";
import { createAntigravityBackgroundWork } from "./antigravityChildWork";
import { readAntigravitySubagentTranscript } from "./antigravitySubagentTranscript";

// A static `node:sqlite` import is rewritten by the test bundler into a missing
// `sqlite` URL; load it at runtime, as readOnlySqlite.ts does.
type TestDatabase = {
  exec: (sql: string) => void;
  prepare: (sql: string) => { run: (...args: unknown[]) => unknown };
  close: () => void;
};
const requireForTest = createRequire(path.join(process.cwd(), "antigravity-child-work-test.cjs"));
const { DatabaseSync } = requireForTest("node:sqlite") as {
  DatabaseSync: new (dbPath: string) => TestDatabase;
};

const RUNNING = 2;
const DONE = 3;
const CANCELLED = 6;
const FAILED = 7;
const WAITING = 9;
const RUN_COMMAND = 132;

function varint(value: number): number[] {
  const out: number[] = [];
  while (value >= 0x80) {
    out.push((value & 0x7f) | 0x80);
    value >>>= 7;
  }
  out.push(value);
  return out;
}

/** A length-delimited protobuf field. */
function field(number: number, body: Uint8Array): Uint8Array {
  return Uint8Array.from([...varint((number << 3) | 2), ...varint(body.length), ...body]);
}

const utf8 = (value: string) => new TextEncoder().encode(value);
const join = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((part) => [...part]));

/** A tool call: {1 id, 2 name, 3 args JSON}. */
function callBytes(id: string, name: string, args: object): Uint8Array {
  return join(field(1, utf8(id)), field(2, utf8(name)), field(3, utf8(JSON.stringify(args))));
}

/** A reply step (15): field 20 → {1 text, 3 thinking, 7 tool calls}. */
function replyPayload(text: string, thinking = "", calls: Uint8Array[] = []): Uint8Array {
  return field(20, join(field(1, utf8(text)), ...(thinking ? [field(3, utf8(thinking))] : []), ...calls.map((call) => field(7, call))));
}

/** A message from another conversation (101): 114.2.1 title, 114.2.10.1 content, 114.4.3 sender. */
function messagePayload(senderId: string, content: string): Uint8Array {
  return field(114, join(field(2, join(field(1, utf8("Message")), field(10, field(1, utf8(content))))), field(4, field(3, utf8(senderId)))));
}

/** A tool step with its result at 140.2.1, which agy opens with two time lines. */
function toolResultPayload(id: string, name: string, args: object, result: string): Uint8Array {
  return join(field(5, field(4, callBytes(id, name, args))), field(140, field(2, field(1, utf8(`Created At: 1\nCompleted At: 2\n${result}`)))));
}

const MESSAGE = 101;
const REPLY = 15;
const VIEW_FILE = 8;

/** A tool step's payload: field 5 → field 4 → {1 id, 2 name, 3 args}, as agy writes it. */
function toolPayload(id: string, name: string, args: object): Uint8Array {
  const call = Uint8Array.from([...field(1, utf8(id)), ...field(2, utf8(name)), ...field(3, utf8(JSON.stringify(args)))]);
  return field(5, field(4, call));
}

/** The same step stamped with its own time (5.6.1, seconds), as agy stamps every tool step. */
function toolPayloadAt(atMs: number, id: string, name: string, args: object): Uint8Array {
  const stamp = field(6, Uint8Array.from([1 << 3, ...varint(Math.floor(atMs / 1000))]));
  return field(5, join(field(4, callBytes(id, name, args)), stamp));
}

let dir = "";
let db: TestDatabase | null = null;
const extraDbs: TestDatabase[] = [];
let disposeWork: (() => void) | null = null;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  disposeWork?.();
  disposeWork = null;
  for (const extra of extraDbs.splice(0)) extra.close();
  db?.close();
  db = null;
  vi.useRealTimers();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = "";
});

/** A turn that leaves a daemon `run_command` running (agy 1.5.19: status 2 after the turn ends). */
function turnWithDaemonCommand() {
  const sessionId = crypto.randomUUID();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-agy-child-work-"));
  fs.mkdirSync(path.join(dir, "conversations"));
  const file = path.join(dir, "conversations", `${sessionId}.db`);
  const log = new DatabaseSync(file);
  db = log;
  log.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)");
  const insert = (idx: number, type: number, status: number, payload: Uint8Array) =>
    log.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)").run(idx, type, status, payload);
  insert(0, 14, DONE, utf8("earlier turn"));

  const work = createAntigravityBackgroundWork({ sessionId, emit: () => {}, cliDir: dir });
  disposeWork = () => work.dispose();
  work.turnStarting();
  insert(1, RUN_COMMAND, RUNNING, toolPayload("call-1", "run_command", { CommandLine: "sleep 40 && echo bg-done" }));
  work.turnEnded();

  const finishCommand = () => {
    log.prepare("UPDATE steps SET status = ? WHERE idx = 1").run(DONE);
    // A distinct mtime, so the change is seen whatever the file system's clock resolution.
    const at = new Date(Date.now() + 1_000);
    fs.utimesSync(file, at, at);
  };
  return { work, finishCommand };
}

describe("antigravityChildWork", () => {
  it("keeps a chat whose daemon command still runs attached past the idle window, and lets it go when the command ends", () => {
    const { work, finishCommand } = turnWithDaemonCommand();

    // Past the chat sweep's 3-minute idle window.
    vi.advanceTimersByTime(4 * 60_000);
    expect(work.hasOpenWork()).toBe(true);
    expect(work.runningCount()).toBe(1);

    finishCommand();
    vi.advanceTimersByTime(4_000);
    expect(work.hasOpenWork()).toBe(false);
    expect(work.runningCount()).toBe(0);
  });

  it("lets a command that never ends go after the stale bound", () => {
    const { work } = turnWithDaemonCommand();

    vi.advanceTimersByTime(2 * 60 * 60_000);
    expect(work.hasOpenWork()).toBe(true);

    vi.advanceTimersByTime(60 * 60_000 + 10_000);
    expect(work.hasOpenWork()).toBe(false);
  });

  it("keeps a child's card open until its closing reply lands after it reported back", () => {
    const sessionId = crypto.randomUUID();
    const childId = crypto.randomUUID();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-agy-child-work-"));
    fs.mkdirSync(path.join(dir, "conversations"));
    const parent = openLog(path.join(dir, "conversations", `${sessionId}.db`));
    const child = openLog(path.join(dir, "conversations", `${childId}.db`));
    child.insert(0, MESSAGE, DONE, messagePayload(sessionId, "Count the files"));
    child.insert(1, REPLY, DONE, replyPayload("", "", [callBytes("c1", "send_message", { Message: "42 files" })]));

    const events: AcpBackgroundEvent[] = [];
    const work = createAntigravityBackgroundWork({ sessionId, emit: (batch) => events.push(...batch), cliDir: dir });
    disposeWork = () => work.dispose();
    work.turnStarting();
    parent.insert(0, RUN_COMMAND, DONE, toolResultPayload("launch-1", "invoke_subagent", { Role: "Counter" }, `{"conversationId": "${childId}"}`));
    parent.insert(1, MESSAGE, DONE, messagePayload(childId, "42 files"));
    work.turnEnded();

    expect(events.map((event) => event.kind)).toEqual(["subagent_started"]);
    expect(work.hasOpenWork()).toBe(true);

    // agy settles the send and writes the child's closing reply just after.
    child.insert(2, REPLY, DONE, replyPayload("I counted 42 files."));
    child.touch();
    vi.advanceTimersByTime(2_000);
    expect(events.at(-1)).toMatchObject({ kind: "subagent_result", taskId: childId, status: "completed", summary: "42 files" });
    expect(work.hasOpenWork()).toBe(false);
  });

  it("settles a child agy stopped after a refused call at once, also when the refusal lands on a step already read as waiting", () => {
    // The shape agy 1.5.20 left on a refused subagent: the refused call
    // (status 7, "user denied permission" in error_details), its siblings
    // cancelled (6), and no result for the parent, ever.
    const sessionId = crypto.randomUUID();
    const childId = crypto.randomUUID();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-agy-child-work-"));
    fs.mkdirSync(path.join(dir, "conversations"));
    const parent = openLog(path.join(dir, "conversations", `${sessionId}.db`));
    const child = openLog(path.join(dir, "conversations", `${childId}.db`), { errorDetails: true });
    child.insert(0, MESSAGE, DONE, messagePayload(sessionId, "Find the permission bug"));
    child.insert(1, REPLY, DONE, replyPayload("Searching.", "", [callBytes("c1", "run_command", { CommandLine: "rg permission" })]));
    // The call waits on its approval card while DAEX polls.
    child.insert(2, RUN_COMMAND, WAITING, toolPayload("c1", "run_command", { CommandLine: "rg permission" }));

    const events: AcpBackgroundEvent[] = [];
    const work = createAntigravityBackgroundWork({ sessionId, emit: (batch) => events.push(...batch), cliDir: dir });
    disposeWork = () => work.dispose();
    work.turnStarting();
    parent.insert(0, RUN_COMMAND, DONE, toolResultPayload("launch-1", "invoke_subagent", { Role: "Researcher" }, `{"conversationId": "${childId}"}`));
    work.turnEnded();
    vi.advanceTimersByTime(2_000);
    expect(work.hasOpenWork()).toBe(true);

    // Refused: agy settles that same step in place, then cancels the rest.
    child.db.prepare("UPDATE steps SET status = ?, error_details = ? WHERE idx = 2").run(
      FAILED,
      utf8("\u0012permission check failed for unsandboxed \"rg permission\": user denied permission to run command:\nrg permission"),
    );
    child.insert(3, RUN_COMMAND, CANCELLED, toolPayload("c2", "run_command", { CommandLine: "ls" }));
    child.touch();
    vi.advanceTimersByTime(2_000);
    expect(events.at(-1)).toMatchObject({
      kind: "subagent_result",
      taskId: childId,
      status: "stopped",
      summary: "Antigravity stopped this subagent when its run_command call was refused.",
    });
    expect(work.hasOpenWork()).toBe(false);
  });

  it("projects a child's thinking, replies and tools from its log, running and finished", async () => {
    const childId = crypto.randomUUID();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-agy-child-work-"));
    fs.mkdirSync(path.join(dir, "conversations"));
    const child = openLog(path.join(dir, "conversations", `${childId}.db`));
    child.insert(0, MESSAGE, DONE, messagePayload("parent-id", "Read the README"));
    child.insert(1, REPLY, DONE, replyPayload("Reading it now.", "The task is a read.", [callBytes("c1", "view_file", { AbsolutePath: "/repo/README.md" })]));
    child.insert(2, VIEW_FILE, DONE, toolResultPayload("c1", "view_file", { AbsolutePath: "/repo/README.md" }, "# Title"));
    child.insert(3, RUN_COMMAND, RUNNING, toolResultPayload("c2", "run_command", { CommandLine: "ls" }, ""));

    const read = async () => (await readAntigravitySubagentTranscript(childId, dir)).map((row) => row.message as Record<string, unknown>);
    expect(await read()).toEqual([
      { type: "user_message", text: "Read the README", messageId: `${childId}:0` },
      { type: "reasoning", text: "The task is a read.", itemId: `${childId}:1:thinking` },
      { type: "text", text: "Reading it now.", messageId: `${childId}:1:text` },
      { type: "tool_call", tool: "view_file", args: { AbsolutePath: "/repo/README.md" }, itemId: "c1" },
      { type: "tool_result", tool: "view_file", result: "# Title", itemId: "c1", status: "completed" },
      // Still running: the call only, no result yet.
      { type: "tool_call", tool: "run_command", args: { CommandLine: "ls" }, itemId: "c2" },
    ]);

    // The child finishes: the command's step settles in place and its last reply lands.
    child.db.prepare("UPDATE steps SET status = ?, step_payload = ? WHERE idx = 3")
      .run(DONE, toolResultPayload("c2", "run_command", { CommandLine: "ls" }, "README.md"));
    child.insert(4, REPLY, DONE, replyPayload("The README has one heading."));
    expect((await read()).slice(5)).toEqual([
      { type: "tool_call", tool: "run_command", args: { CommandLine: "ls" }, itemId: "c2" },
      { type: "tool_result", tool: "run_command", result: "README.md", itemId: "c2", status: "completed" },
      { type: "text", text: "The README has one heading.", messageId: `${childId}:4:text` },
    ]);
  });

  it("serves no transcript for a conversation that is not a subagent's", async () => {
    const conversationId = crypto.randomUUID();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-agy-child-work-"));
    fs.mkdirSync(path.join(dir, "conversations"));
    const log = openLog(path.join(dir, "conversations", `${conversationId}.db`));
    log.insert(0, 14, DONE, field(19, field(2, utf8("a top-level chat"))));
    log.insert(1, REPLY, DONE, replyPayload("private reply"));
    expect(await readAntigravitySubagentTranscript(conversationId, dir)).toEqual([]);
    expect(await readAntigravitySubagentTranscript("../escape", dir)).toEqual([]);
  });

  // The roster's own words for a worker never change while it waits: every one
  // of six parked workers read RUNNING for 11 hours, and each new Antigravity
  // process announced all six again as started (agy 1.5.32).
  it("reads a /swarm worker's own log for whether it works, and never announces a parked one again", async () => {
    const sessionId = crypto.randomUUID();
    const workerId = crypto.randomUUID();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-agy-child-work-"));
    fs.mkdirSync(path.join(dir, "conversations"));
    const swarmDir = path.join(dir, "brain", sessionId, ".system_generated", "swarm");
    fs.mkdirSync(swarmDir, { recursive: true });
    const membersFile = path.join(swarmDir, "members.json");
    const writeMembers = (workerState: Record<string, unknown> = {}) => {
      fs.writeFileSync(membersFile, JSON.stringify({
        title: "Parallel audit",
        members: {
          coordinator: { conversation_id: sessionId, role: "coordinator", phase: "WAITING" },
          auditor: { conversation_id: workerId, role: "worker", phase: "RUNNING", desired_state: "RUNNING", wake_mode: "mentions", killed: false, ...workerState },
        },
      }));
      const at = new Date(Date.now() + 1_000);
      fs.utimesSync(membersFile, at, at);
    };

    const parent = openLog(path.join(dir, "conversations", `${sessionId}.db`));
    const worker = openLog(path.join(dir, "conversations", `${workerId}.db`));
    worker.insert(0, 14, DONE, field(19, field(2, utf8("Audit src/auth.ts"))));
    worker.insert(1, REPLY, DONE, replyPayload("Auditing auth module.", "", [callBytes("v1", "view_file", { AbsolutePath: "/repo/auth.ts" })]));

    const events: AcpBackgroundEvent[] = [];
    const open = () => {
      const work = createAntigravityBackgroundWork({ sessionId, emit: (batch) => events.push(...batch), cliDir: dir });
      disposeWork = () => work.dispose();
      return work;
    };
    let work = open();

    work.turnStarting();
    parent.insert(0, RUN_COMMAND, DONE, toolResultPayload("sw-1", "swarm", { action: "add", name: "auditor" }, "added"));
    worker.insert(2, VIEW_FILE, DONE, toolPayloadAt(Date.now(), "v1", "view_file", { AbsolutePath: "/repo/auth.ts" }));
    writeMembers();
    work.turnEnded();
    expect(events[0]).toMatchObject({ kind: "subagent_started", taskId: workerId, label: "@auditor", agentType: "swarm", parentToolUseId: "sw-1" });
    expect(events[0]).not.toHaveProperty("resumed");
    expect(work.hasOpenWork()).toBe(true);
    expect(work.runningCount()).toBe(1);

    // A post it makes on the board is not its end.
    parent.insert(1, MESSAGE, DONE, messagePayload(workerId, "[swarm] posted #2"));
    parent.touch();
    vi.advanceTimersByTime(4 * 60_000);
    expect(work.hasOpenWork()).toBe(true);
    expect(events.some((event) => event.kind === "subagent_result")).toBe(false);

    // Its transcript is this chat's to read, though its log starts like a chat of its own.
    const transcript = await readAntigravitySubagentTranscript(workerId, dir, undefined, sessionId);
    expect(transcript.slice(0, 2).map((row) => row.message)).toEqual([
      { type: "user_message", text: "Audit src/auth.ts", messageId: `${workerId}:0` },
      { type: "text", text: "Auditing auth module.", messageId: `${workerId}:1:text` },
    ]);

    // It parks in `swarm_wait`. The roster still says RUNNING.
    worker.insert(3, RUN_COMMAND, DONE, toolPayloadAt(Date.now(), "w1", "swarm_wait", {}));
    worker.touch();
    vi.advanceTimersByTime(2_000);
    expect(work.hasOpenWork()).toBe(false);
    expect(work.runningCount()).toBe(0);
    expect(events.at(-1)).toMatchObject({ kind: "subagent_progress", taskId: workerId, standby: true });

    // The process closes and another opens the same chat hours later: nothing is news.
    work.dispose();
    expect(events.at(-1)).toMatchObject({ kind: "subagent_result", taskId: workerId, status: "completed" });
    vi.advanceTimersByTime(3 * 60 * 60_000);
    events.length = 0;
    work = open();
    work.turnStarting();
    writeMembers();
    expect(work.hasOpenWork()).toBe(false);
    work.turnEnded();
    vi.advanceTimersByTime(10 * 60_000);
    expect(events).toEqual([]);
    expect(work.hasOpenWork()).toBe(false);
    expect(work.runningCount()).toBe(0);

    // A mention wakes it: the same worker goes on.
    worker.insert(4, REPLY, DONE, replyPayload("", "", [callBytes("v2", "view_file", { AbsolutePath: "/repo/b.ts" })]));
    worker.insert(5, VIEW_FILE, DONE, toolPayloadAt(Date.now(), "v2", "view_file", { AbsolutePath: "/repo/b.ts" }));
    worker.touch();
    work.turnStarting();
    work.turnEnded();
    vi.advanceTimersByTime(2_000);
    expect(events[0]).toMatchObject({ kind: "subagent_started", taskId: workerId, resumed: true });
    expect(work.hasOpenWork()).toBe(true);

    writeMembers({ phase: "KILLED", desired_state: "KILLED", killed: true });
    vi.advanceTimersByTime(2_000);
    expect(events.at(-1)).toMatchObject({ kind: "subagent_result", taskId: workerId, status: "stopped" });
  });

  it("discovers and settles nested subagent grandchildren even when their direct parent finishes first", () => {
    const sessionId = crypto.randomUUID();
    const childId = crypto.randomUUID();
    const grandchildId = crypto.randomUUID();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-agy-child-work-"));
    fs.mkdirSync(path.join(dir, "conversations"));
    const parent = openLog(path.join(dir, "conversations", `${sessionId}.db`));
    const child = openLog(path.join(dir, "conversations", `${childId}.db`));
    const grandchild = openLog(path.join(dir, "conversations", `${grandchildId}.db`));

    child.insert(0, MESSAGE, DONE, messagePayload(sessionId, "Coordinate milestone"));
    child.insert(1, RUN_COMMAND, DONE, toolResultPayload("nested-1", "invoke_subagent", { Role: "Critic" }, `{"conversationId": "${grandchildId}"}`));
    grandchild.insert(0, MESSAGE, DONE, messagePayload(childId, "Review diff"));

    const events: AcpBackgroundEvent[] = [];
    const work = createAntigravityBackgroundWork({ sessionId, emit: (batch) => events.push(...batch), cliDir: dir });
    disposeWork = () => work.dispose();

    work.turnStarting();
    parent.insert(0, RUN_COMMAND, DONE, toolResultPayload("top-1", "invoke_subagent", { Role: "Orchestrator" }, `{"conversationId": "${childId}"}`));
    work.turnEnded();

    vi.advanceTimersByTime(2_000);
    expect(events.filter((event) => event.kind === "subagent_started").map((event) => event.taskId)).toEqual([childId, grandchildId]);
    expect(work.runningCount()).toBe(2);

    // Direct parent finishes and reports back while its grandchild still runs.
    child.insert(2, REPLY, DONE, replyPayload("Handed off to critic."));
    child.touch();
    parent.insert(1, MESSAGE, DONE, messagePayload(childId, "Milestone handed off"));
    parent.touch();
    vi.advanceTimersByTime(2_000);
    expect(events).toContainEqual(expect.objectContaining({ kind: "subagent_result", taskId: childId, status: "completed" }));
    expect(work.runningCount()).toBe(1);

    // Grandchild finishes later and delivers its 101 completion into the already-settled parent's log.
    grandchild.insert(1, REPLY, DONE, replyPayload("Looks solid."));
    grandchild.touch();
    child.insert(3, MESSAGE, DONE, messagePayload(grandchildId, "Approved"));
    child.touch();
    vi.advanceTimersByTime(2_000);
    expect(events).toContainEqual(expect.objectContaining({ kind: "subagent_result", taskId: grandchildId, status: "completed", summary: "Approved" }));
    expect(work.runningCount()).toBe(0);
  });

  it("fails closed on unknown step status, ignores non-command running tools, and clears settled daemon commands on turnEnded", () => {
    const sessionId = crypto.randomUUID();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-agy-child-work-"));
    fs.mkdirSync(path.join(dir, "conversations"));
    const parent = openLog(path.join(dir, "conversations", `${sessionId}.db`));
    parent.insert(0, 14, DONE, utf8("earlier turn"));

    const work = createAntigravityBackgroundWork({ sessionId, emit: () => {}, cliDir: dir });
    disposeWork = () => work.dispose();

    // Unknown status code (e.g. 99) on run_command + non-command tool left at RUNNING must NOT pin hasOpenWork().
    work.turnStarting();
    parent.insert(1, RUN_COMMAND, 99, toolPayload("call-unknown", "run_command", { CommandLine: "echo hi" }));
    parent.insert(2, VIEW_FILE, RUNNING, toolPayload("call-view", "view_file", { AbsolutePath: "/repo/a.ts" }));
    work.turnEnded();
    expect(work.hasOpenWork()).toBe(false);
    expect(work.runningCount()).toBe(0);

    // Documented active QUEUED (11) and RUNNING (2) daemon run_commands pin open work, then clear immediately on turnEnded once settled.
    work.turnStarting();
    parent.insert(3, RUN_COMMAND, 11, toolPayload("call-queued", "run_command", { CommandLine: "sleep 30" }));
    parent.touch();
    work.turnEnded();
    expect(work.hasOpenWork()).toBe(true);
    expect(work.runningCount()).toBe(1);

    work.turnStarting();
    parent.db.prepare("UPDATE steps SET status = ? WHERE idx = 3").run(DONE);
    parent.touch();
    work.turnEnded();
    expect(work.hasOpenWork()).toBe(false);
    expect(work.runningCount()).toBe(0);
  });
});

/** A conversation log in the test's folder, closed after the test. `errorDetails`: agy 1.5.20's column. */
function openLog(file: string, options: { errorDetails?: boolean } = {}) {
  const log = new DatabaseSync(file);
  extraDbs.push(log);
  log.exec(`CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB${options.errorDetails ? ", error_details BLOB" : ""})`);
  return {
    db: log,
    insert: (idx: number, type: number, status: number, payload: Uint8Array, errorDetails: Uint8Array | null = null) => {
      if (!options.errorDetails) {
        return log.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)").run(idx, type, status, payload);
      }
      return log.prepare("INSERT INTO steps (idx, step_type, status, step_payload, error_details) VALUES (?, ?, ?, ?, ?)")
        .run(idx, type, status, payload, errorDetails);
    },
    touch: () => {
      // A distinct mtime, so the change is seen whatever the file system's clock resolution.
      const at = new Date(Date.now() + 1_000);
      fs.utimesSync(file, at, at);
    },
  };
}
