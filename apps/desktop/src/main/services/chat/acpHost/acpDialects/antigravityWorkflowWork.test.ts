import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isAgentChatWorkflowProgress } from "../../../../../shared/chatSubagents";
import { readWorkflowToolCallPlan } from "../../../../../shared/chatWorkflowScript";
import type { AcpBackgroundEvent } from "../acpHostTypes";
import { createAntigravityBackgroundWork } from "./antigravityChildWork";
import { readAntigravitySubagentTranscript } from "./antigravitySubagentTranscript";

type TestDatabase = {
  exec: (sql: string) => void;
  prepare: (sql: string) => { run: (...args: unknown[]) => unknown };
  close: () => void;
};
const requireForTest = createRequire(path.join(process.cwd(), "antigravity-workflow-work-test.cjs"));
const { DatabaseSync } = requireForTest("node:sqlite") as {
  DatabaseSync: new (dbPath: string) => TestDatabase;
};

const RUNNING = 2;
const DONE = 3;
const FAILED = 7;
const USER = 14;
const REPLY = 15;
const MESSAGE = 101;
const GENERIC = 132;

const utf8 = (value: string) => new TextEncoder().encode(value);
const join = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((part) => [...part]));

function encodeVarint(value: number): number[] {
  const out: number[] = [];
  let v = value;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}

function bytesField(number: number, body: Uint8Array): Uint8Array {
  return Uint8Array.from([...encodeVarint((number << 3) | 2), ...encodeVarint(body.length), ...body]);
}

function varintField(number: number, value: number): Uint8Array {
  return Uint8Array.from([...encodeVarint(number << 3), ...encodeVarint(value)]);
}

function callBytes(id: string, name: string, args: object): Uint8Array {
  return join(bytesField(1, utf8(id)), bytesField(2, utf8(name)), bytesField(3, utf8(JSON.stringify(args))));
}

function timestampBytes(seconds: number): Uint8Array {
  return varintField(1, seconds);
}

function workflowStepPayload(opts: {
  callId: string;
  description: string;
  script?: string;
  titlePrefix: string;
  resultText?: string;
  blocks?: Uint8Array[];
  startedAtSec?: number;
  completedAtSec?: number;
}): Uint8Array {
  const argsObj = {
    Description: opts.description,
    ...(opts.script ? { Script: opts.script } : {}),
  };
  const metaParts: Uint8Array[] = [bytesField(4, callBytes(opts.callId, "run_workflow", argsObj))];
  if (opts.startedAtSec) metaParts.push(bytesField(32, timestampBytes(opts.startedAtSec)));
  if (opts.completedAtSec) metaParts.push(bytesField(8, timestampBytes(opts.completedAtSec)));

  const renderParts: Uint8Array[] = [
    bytesField(5, utf8(opts.titlePrefix)),
    bytesField(6, utf8("account_tree")),
    bytesField(9, bytesField(1, utf8(`${opts.description} workflow`))),
    ...(opts.blocks ?? []).map((block) => bytesField(10, block)),
  ];

  const genericResultParts: Uint8Array[] = [bytesField(3, join(...renderParts))];
  if (opts.resultText !== undefined) {
    genericResultParts.unshift(bytesField(1, utf8(`Created At: 1\nCompleted At: 2\n${opts.resultText}`)));
  }

  return join(
    bytesField(5, join(...metaParts)),
    bytesField(140, join(
      bytesField(1, join(bytesField(1, utf8("Description")), bytesField(2, utf8(opts.description)))),
      bytesField(2, join(...genericResultParts)),
    )),
  );
}

function phaseBlock(title: string): Uint8Array {
  return bytesField(1, utf8(`### ${title}`));
}

function agentRefBlock(conversationId: string, title: string, subtitle = "self"): Uint8Array {
  return bytesField(4, join(
    bytesField(1, utf8(conversationId)),
    bytesField(2, utf8(title)),
    bytesField(3, utf8(subtitle)),
  ));
}

function replyWithUsagePayload(opts: {
  text?: string;
  calls?: Uint8Array[];
  inputTokens?: number;
  outputTokens?: number;
  atSec?: number;
}): Uint8Array {
  const metaParts: Uint8Array[] = [];
  if (opts.atSec) metaParts.push(bytesField(6, timestampBytes(opts.atSec)));
  if (opts.inputTokens || opts.outputTokens) {
    metaParts.push(bytesField(9, join(
      ...(opts.inputTokens ? [varintField(2, opts.inputTokens)] : []),
      ...(opts.outputTokens ? [varintField(3, opts.outputTokens)] : []),
    )));
  }
  const replyParts: Uint8Array[] = [
    ...(opts.text ? [bytesField(1, utf8(opts.text))] : []),
    ...(opts.calls ?? []).map((call) => bytesField(7, call)),
  ];
  return join(
    ...(metaParts.length ? [bytesField(5, join(...metaParts))] : []),
    bytesField(20, join(...replyParts)),
  );
}

function toolStepPayload(id: string, name: string, args: object, result: string, atSec?: number): Uint8Array {
  const metaParts: Uint8Array[] = [bytesField(4, callBytes(id, name, args))];
  if (atSec) metaParts.push(bytesField(8, timestampBytes(atSec)));
  return join(
    bytesField(5, join(...metaParts)),
    bytesField(140, bytesField(2, bytesField(1, utf8(`Created At: 1\nCompleted At: 2\n${result}`)))),
  );
}

function messagePayload(senderId: string, content: string): Uint8Array {
  return bytesField(114, join(
    bytesField(2, join(bytesField(1, utf8("Task finished")), bytesField(10, bytesField(1, utf8(content))))),
    bytesField(4, bytesField(3, utf8(senderId))),
  ));
}

let dir = "";
const openDbs: TestDatabase[] = [];
let disposeWork: (() => void) | null = null;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  disposeWork?.();
  disposeWork = null;
  for (const db of openDbs.splice(0)) db.close();
  vi.useRealTimers();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = "";
});

function createLog(file: string, opts: { withMetaBlob?: Uint8Array } = {}) {
  const db = new DatabaseSync(file);
  openDbs.push(db);
  db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, error_details BLOB)");
  if (opts.withMetaBlob) {
    db.exec("CREATE TABLE trajectory_metadata_blob(data BLOB)");
    db.prepare("INSERT INTO trajectory_metadata_blob(data) VALUES (?)").run(opts.withMetaBlob);
  }
  let bump = 1;
  return {
    db,
    insert: (idx: number, type: number, status: number, payload: Uint8Array, errorDetails: Uint8Array | null = null) =>
      db.prepare("INSERT INTO steps (idx, step_type, status, step_payload, error_details) VALUES (?, ?, ?, ?, ?)")
        .run(idx, type, status, payload, errorDetails),
    update: (idx: number, status: number, payload: Uint8Array, errorDetails: Uint8Array | null = null) =>
      db.prepare("UPDATE steps SET status = ?, step_payload = ?, error_details = ? WHERE idx = ?")
        .run(status, payload, errorDetails, idx),
    touch: () => {
      const at = new Date(Date.now() + (bump++) * 1_000);
      fs.utimesSync(file, at, at);
    },
  };
}

describe("antigravityWorkflowWork", () => {
  it("streams live phased workflow progress during an open turn, links child transcripts, and protects background workflows from idle close", async () => {
    const parentId = crypto.randomUUID();
    const childA = crypto.randomUUID();
    const childB = crypto.randomUUID();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-agy-wf-work-"));
    fs.mkdirSync(path.join(dir, "conversations"));

    const parent = createLog(path.join(dir, "conversations", `${parentId}.db`));
    parent.insert(0, USER, DONE, bytesField(19, bytesField(2, utf8("Run audit workflow"))));

    // Workflow children open with USER_INPUT (14) and carry source_metadata (12.1.1 = parentId, 12.3 = 1).
    const childMeta = (role: string) => bytesField(12, join(
      varintField(3, 1),
      bytesField(1, join(bytesField(1, utf8(parentId)), varintField(2, 1), bytesField(4, utf8(role)))),
    ));
    const logA = createLog(path.join(dir, "conversations", `${childA}.db`), { withMetaBlob: childMeta("Discoverer") });
    logA.insert(0, USER, DONE, bytesField(19, bytesField(2, utf8("Find files"))));
    logA.insert(1, REPLY, DONE, replyWithUsagePayload({
      calls: [callBytes("c1", "read_file", { Path: "a.ts" })],
      inputTokens: 1_000,
      outputTokens: 200,
      atSec: 1_700_000_001,
    }));
    logA.insert(2, GENERIC, DONE, toolStepPayload("c1", "read_file", { Path: "a.ts" }, "content", 1_700_000_002));

    const events: AcpBackgroundEvent[] = [];
    const work = createAntigravityBackgroundWork({ sessionId: parentId, emit: (batch) => events.push(...batch), cliDir: dir });
    disposeWork = () => work.dispose();

    work.turnStarting();
    work.onToolCall?.("run_workflow");

    // In-flight workflow during the open turn (Phase 1 running).
    parent.insert(1, GENERIC, RUNNING, workflowStepPayload({
      callId: "wf-call-1",
      description: "Repo audit",
      titlePrefix: "Running",
      blocks: [phaseBlock("Discover"), agentRefBlock(childA, "Discoverer", "self")],
      startedAtSec: 1_700_000_000,
    }));
    parent.touch();
    vi.advanceTimersByTime(2_000);

    const parentStart = events.find((event) => event.kind === "subagent_started" && event.taskType === "local_workflow");
    expect(parentStart).toBeDefined();
    if (!parentStart || parentStart.kind !== "subagent_started") throw new Error("missing workflow start");
    expect(parentStart.taskId).toBe("wf:wf-call-1");
    expect(parentStart.workflowName).toBe("Repo audit");
    expect(parentStart.parentToolUseId).toBe("wf-call-1");
    expect(isAgentChatWorkflowProgress(parentStart.workflowProgress)).toBe(true);
    expect(parentStart.workflowProgress?.phases).toEqual([{ index: 0, title: "Discover" }]);
    expect(parentStart.workflowProgress?.agents[0]).toMatchObject({
      index: 0,
      name: "Discoverer",
      agentId: childA,
      phaseTitle: "Discover",
      status: "running",
      lastToolName: "read_file",
      tokens: 1_200,
      toolCalls: 1,
    });

    const childAStart = events.find((event) => event.kind === "subagent_started" && event.agentId === childA);
    expect(childAStart).toMatchObject({
      kind: "subagent_started",
      taskId: "wf:wf-call-1::a0",
      agentId: childA,
      parentToolUseId: null,
    });
    expect(childAStart && "workflowName" in childAStart ? childAStart.workflowName : undefined).toBeUndefined();

    // Workflow child transcript is readable via storedSubagentTranscript even though step 0 is USER_INPUT (14).
    const transcriptA = await readAntigravitySubagentTranscript(childA, dir);
    expect(transcriptA.map((row) => (row.message as { type?: string }).type)).toEqual(["user_message", "tool_call", "tool_result"]);

    // A quiet poll tick with no DB changes must not spam `subagent_progress` for running children.
    const eventsBeforeQuietPoll = events.length;
    vi.advanceTimersByTime(2_000);
    expect(events.length).toBe(eventsBeforeQuietPoll);

    // Turn ends while workflow continues running as a background task -> idle protection stays active.
    parent.update(1, DONE, workflowStepPayload({
      callId: "wf-call-1",
      description: "Repo audit",
      titlePrefix: "Running",
      resultText: `Tool is running as a background task with task id: ${parentId}/task-1`,
      blocks: [phaseBlock("Discover"), agentRefBlock(childA, "Discoverer", "self")],
      startedAtSec: 1_700_000_000,
    }));
    parent.touch();
    work.turnEnded();
    expect(work.hasOpenWork()).toBe(true);
    expect(work.runningCount()).toBe(1);

    // Phase 1 child finishes via `finish`, Phase 2 child starts and finishes, and workflow completes.
    logA.insert(3, REPLY, DONE, replyWithUsagePayload({
      calls: [callBytes("c2", "finish", { result: "found-2-files" })],
      inputTokens: 500,
      outputTokens: 100,
      atSec: 1_700_000_004,
    }));
    logA.insert(4, GENERIC, DONE, toolStepPayload("c2", "finish", { result: "found-2-files" }, "Task is complete.", 1_700_000_005));
    logA.insert(5, REPLY, DONE, replyWithUsagePayload({ text: "Done summarizing.", atSec: 1_700_000_006 }));
    logA.touch();

    const logB = createLog(path.join(dir, "conversations", `${childB}.db`), { withMetaBlob: childMeta("Reviewer") });
    logB.insert(0, USER, DONE, bytesField(19, bytesField(2, utf8("Review files"))));
    logB.insert(1, REPLY, DONE, replyWithUsagePayload({
      calls: [callBytes("c3", "finish", { result: "all-clean" })],
      inputTokens: 800,
      outputTokens: 150,
      atSec: 1_700_000_008,
    }));
    logB.insert(2, GENERIC, DONE, toolStepPayload("c3", "finish", { result: "all-clean" }, "Task is complete.", 1_700_000_009));

    parent.update(1, DONE, workflowStepPayload({
      callId: "wf-call-1",
      description: "Repo audit",
      titlePrefix: "Ran",
      resultText: [
        `Workflow "Repo audit" completed.`,
        "Logs:",
        "- [phase] Discover",
        `- [agent:self] Discoverer: done (${childA}): "found-2-files"`,
        "- [phase] Review",
        `- [agent:self] Reviewer: done (${childB}): "all-clean"`,
      ].join("\n"),
      blocks: [
        phaseBlock("Discover"),
        agentRefBlock(childA, "Discoverer", "self"),
        phaseBlock("Review"),
        agentRefBlock(childB, "Reviewer", "self"),
      ],
      startedAtSec: 1_700_000_000,
      completedAtSec: 1_700_000_010,
    }));
    parent.touch();
    vi.advanceTimersByTime(2_000);

    expect(work.hasOpenWork()).toBe(false);
    expect(work.runningCount()).toBe(0);

    const parentResult = events.find((event) => event.kind === "subagent_result" && event.taskId === "wf:wf-call-1");
    expect(parentResult).toMatchObject({
      kind: "subagent_result",
      taskId: "wf:wf-call-1",
      taskType: "local_workflow",
      status: "completed",
      workflowName: "Repo audit",
    });
    if (parentResult?.kind === "subagent_result") {
      expect(isAgentChatWorkflowProgress(parentResult.workflowProgress)).toBe(true);
      expect(parentResult.workflowProgress?.phases).toEqual([
        { index: 0, title: "Discover" },
        { index: 1, title: "Review" },
      ]);
      expect(parentResult.workflowProgress?.doneCount).toBe(2);
      expect(parentResult.workflowProgress?.runningCount).toBe(0);
      expect(parentResult.usage?.totalTokens).toBe(2_750);
      expect(parentResult.usage?.toolUses).toBe(1);
      expect(parentResult.usage?.durationMs).toBe(10_000);
    }

    // Completed workflow child surfaces its `finish(result=...)` return as assistant text.
    const transcriptB = await readAntigravitySubagentTranscript(childB, dir);
    expect(transcriptB.map((row) => (row.message as { type?: string }).type)).toEqual([
      "user_message",
      "tool_call",
      "tool_result",
      "text",
    ]);
    expect(transcriptB.at(-1)?.text).toBe("all-clean");

    expect(events.find((event) => event.kind === "subagent_result" && event.taskId === "wf:wf-call-1::a0")).toMatchObject({
      agentId: childA,
      status: "completed",
      summary: "found-2-files",
    });
    expect(events.find((event) => event.kind === "subagent_result" && event.taskId === "wf:wf-call-1::a1")).toMatchObject({
      agentId: childB,
      status: "completed",
      summary: "all-clean",
    });

    // Inline Python `run_workflow` scripts populate phase plans (ignoring strings/comments, supporting apostrophes and multiline calls); ScriptPath-only calls do not.
    expect(readWorkflowToolCallPlan("run_workflow", {
      Description: "Scan and review",
      Script: [
        "# phase('CommentedOut')",
        "x = \"phase('Ghost')\"",
        "phase('Discover')",
        "phase(\"Review user's changes\")",
        "phase(\n  'Ship',\n)",
      ].join("\n"),
    })).toEqual({
      name: "Scan and review",
      phases: ["Discover", "Review user's changes", "Ship"],
      lines: 7,
      script: expect.stringContaining("phase('Discover')"),
    });
    expect(readWorkflowToolCallPlan("run_workflow", { ScriptPath: "/abs/flow.py", Description: "From file" })).toBeNull();
  });

  it("settles a failed workflow and stops unfinished children when the task fails or process disposes", () => {
    const parentId = crypto.randomUUID();
    const childRunning = crypto.randomUUID();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-agy-wf-fail-"));
    fs.mkdirSync(path.join(dir, "conversations"));

    const parent = createLog(path.join(dir, "conversations", `${parentId}.db`));
    const events: AcpBackgroundEvent[] = [];
    const work = createAntigravityBackgroundWork({ sessionId: parentId, emit: (batch) => events.push(...batch), cliDir: dir });
    disposeWork = () => work.dispose();

    work.turnStarting();
    parent.insert(0, GENERIC, RUNNING, workflowStepPayload({
      callId: "wf-fail",
      description: "Broken flow",
      titlePrefix: "Running",
      blocks: [phaseBlock("Execute"), agentRefBlock(childRunning, "Worker", "self")],
      startedAtSec: 1_700_000_000,
    }));
    work.turnEnded();
    expect(work.hasOpenWork()).toBe(true);

    // A foreign conversation's task notification must not settle this workflow.
    parent.insert(1, MESSAGE, DONE, messagePayload(
      `${crypto.randomUUID()}/task-0`,
      `Task id "other/task-0" finished with result:\nWorkflow "Other" completed.`,
    ));
    parent.touch();
    vi.advanceTimersByTime(2_000);
    expect(work.hasOpenWork()).toBe(true);

    // Background failure arrives via task notification message and failed step status.
    parent.update(
      0,
      FAILED,
      workflowStepPayload({
        callId: "wf-fail",
        description: "Broken flow",
        titlePrefix: "Failed",
        blocks: [phaseBlock("Execute"), agentRefBlock(childRunning, "Worker", "self")],
        startedAtSec: 1_700_000_000,
      }),
      utf8("\u0012workflow execution failed (line 7): RuntimeError: boom"),
    );
    parent.insert(2, MESSAGE, DONE, messagePayload(
      `${parentId}/task-0`,
      `Task id "${parentId}/task-0" failed with result:\nworkflow execution failed (line 7): RuntimeError: boom`,
    ));
    parent.touch();
    vi.advanceTimersByTime(2_000);

    expect(work.hasOpenWork()).toBe(false);
    expect(events.find((event) => event.kind === "subagent_result" && event.taskId === "wf:wf-fail::a0")).toMatchObject({
      agentId: childRunning,
      status: "stopped",
    });
    const wfResult = events.find((event) => event.kind === "subagent_result" && event.taskId === "wf:wf-fail");
    expect(wfResult).toMatchObject({
      status: "failed",
      taskType: "local_workflow",
    });
    if (wfResult?.kind === "subagent_result") {
      expect(wfResult.summary).toContain("RuntimeError: boom");
      expect(wfResult.workflowProgress?.runningCount).toBe(0);
    }
  });
});
