import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  claudeJsonlToChatEvents,
  codexTurnsToChatEvents,
  deriveImportedChatTitle,
  readTailLines,
} from "./externalChatHistoryImport";
import { readT3Source } from "../onboarding/t3Source";
import { loadNodeSqlite } from "../projects/readOnlySqlite";

const baseOptions = {
  sessionId: "chat-1",
  provider: "claude" as const,
  externalSessionId: "11111111-2222-3333-4444-555555555555",
  importedAt: Date.parse("2026-07-06T12:00:00.000Z"),
  laneId: "lane-1",
};

describe("claudeJsonlToChatEvents", () => {
  it("tail-reads oversized JSONL and drops the first partial line", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-import-tail-"));
    try {
      const filePath = path.join(root, "session.jsonl");
      const first = JSON.stringify({ message: { role: "user", content: "first" } });
      const second = JSON.stringify({ message: { role: "user", content: "second" } });
      const third = JSON.stringify({ message: { role: "user", content: "third" } });
      fs.writeFileSync(filePath, `${first}\n${second}\n${third}\n`, "utf8");

      const maxBytes = Buffer.byteLength(`${second.slice(4)}\n${third}\n`, "utf8");
      const result = readTailLines(filePath, maxBytes);

      expect(result.truncated).toBe(true);
      expect(result.lines).toEqual([third]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("maps Claude JSONL user, assistant, and tool blocks into chat events", () => {
    const lines = [
      JSON.stringify({
        type: "user",
        uuid: "user-1",
        timestamp: "2026-07-06T10:00:00.000Z",
        cwd: "/Users/admin/Projects/ADE",
        sessionId: "11111111-2222-3333-4444-555555555555",
        message: {
          role: "user",
          content: [{ type: "text", text: "Please inspect the failing test." }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "assistant-1",
        timestamp: "2026-07-06T10:00:02.000Z",
        cwd: "/Users/admin/Projects/ADE",
        sessionId: "11111111-2222-3333-4444-555555555555",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "private reasoning omitted" },
            { type: "text", text: "I will check the test output." },
            { type: "tool_use", id: "toolu_01", name: "Bash", input: { command: "npm test" } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        uuid: "user-2",
        timestamp: "2026-07-06T10:00:04.000Z",
        cwd: "/Users/admin/Projects/ADE",
        sessionId: "11111111-2222-3333-4444-555555555555",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_01", content: "1 failed test" }],
        },
      }),
    ];

    const events = claudeJsonlToChatEvents(lines, baseOptions);
    // The notice heads the history in time too, not only in order: a view
    // sorted by time showed it under the whole conversation.
    expect(Date.parse(events[0]!.timestamp)).toBeLessThan(Date.parse("2026-07-06T10:00:00.000Z"));

    expect(events.map((envelope) => envelope.event.type)).toEqual([
      "system_notice",
      "user_message",
      "text",
      "tool_call",
      "tool_result",
    ]);
    expect(events[0]!.event).toMatchObject({
      type: "system_notice",
      message: "Imported from Claude (session 11111111)",
    });
    expect(events[1]!.event).toMatchObject({ type: "user_message", text: "Please inspect the failing test." });
    expect(events[2]!.event).toMatchObject({ type: "text", text: "I will check the test output." });
    expect(events[3]!.event).toMatchObject({ type: "tool_call", tool: "Bash", itemId: "toolu_01" });
    expect(events[4]!.event).toMatchObject({ type: "tool_result", itemId: "toolu_01", result: "1 failed test" });
  });

  it("filters Claude metadata while preserving real prompts, tool failures, and user-authored syntax", () => {
    const lines = [
      JSON.stringify({
        type: "user",
        isMeta: true,
        uuid: "meta-caveat",
        message: { role: "user", content: "<local-command-caveat>generated caveat</local-command-caveat>" },
      }),
      JSON.stringify({
        type: "user",
        isMeta: true,
        uuid: "meta-command",
        message: { role: "user", content: "<command-name>/model</command-name><command-args>opus</command-args>" },
      }),
      JSON.stringify({
        type: "user",
        isMeta: true,
        uuid: "meta-output",
        message: { role: "user", content: "<local-command-stdout>model changed</local-command-stdout>" },
      }),
      JSON.stringify({
        type: "user",
        uuid: "real-user",
        message: { role: "user", content: "this is a test message" },
      }),
    ];

    const events = claudeJsonlToChatEvents([
      ...lines,
      JSON.stringify({
        type: "user",
        uuid: "failed-result",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_failed", is_error: true, content: "command failed" }],
        },
      }),
      JSON.stringify({
        type: "user",
        uuid: "jsx-user",
        message: {
          role: "user",
          content: "Create <Button variant=\"primary\" />. The docs literally say User request: here.",
        },
      }),
    ], baseOptions);

    expect(events.slice(0, 2).map((envelope) => envelope.event)).toEqual([
      expect.objectContaining({ type: "system_notice" }),
      expect.objectContaining({ type: "user_message", text: "this is a test message" }),
    ]);
    expect(events.at(-2)?.event).toMatchObject({
      type: "tool_result",
      itemId: "toolu_failed",
      status: "failed",
      result: "command failed",
    });
    expect(events.at(-1)?.event).toMatchObject({
      type: "user_message",
      text: "Create <Button variant=\"primary\" />. The docs literally say User request: here.",
    });
  });

  it("drops Claude request-log records so a turn is not shown twice", () => {
    // Claude Code logs each API request it sends, and the request body carries
    // the user's turn again. Read as turns, every prompt appeared twice.
    const lines = [
      JSON.stringify({ type: "user", uuid: "user-1", message: { role: "user", content: "fix the build" } }),
      JSON.stringify({ type: "api-request", uuid: "request-1", message: { role: "user", content: "fix the build" } }),
      JSON.stringify({ type: "api-request-blob", uuid: "blob-1", message: { role: "user", content: "fix the build" } }),
    ];

    const events = claudeJsonlToChatEvents(lines, baseOptions);

    const userMessages = events.filter((envelope) => envelope.event.type === "user_message");
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]!.event).toMatchObject({ type: "user_message", text: "fix the build" });
  });

  it("keeps both truncation notices when byte and event caps both apply", () => {
    const lines = Array.from({ length: 6 }, (_, index) => JSON.stringify({
      type: "user",
      uuid: `user-${index}`,
      timestamp: `2026-07-06T10:00:0${index}.000Z`,
      message: { role: "user", content: [{ type: "text", text: `message ${index}` }] },
    }));

    const events = claudeJsonlToChatEvents(lines, {
      ...baseOptions,
      maxEvents: 3,
      transcriptBytesTruncated: true,
      transcriptByteLimit: 16,
    });

    expect(events.slice(0, 3).map((envelope) => envelope.event)).toEqual([
      expect.objectContaining({
        type: "system_notice",
        message: "Imported from Claude (session 11111111)",
      }),
      expect.objectContaining({
        type: "system_notice",
        message: "Imported: earlier transcript bytes truncated to the last 16 bytes",
      }),
      expect.objectContaining({
        type: "system_notice",
        message: "Imported: 3 earlier messages truncated",
      }),
    ]);
    const contentEvents = events.filter((envelope) => envelope.event.type !== "system_notice");
    expect(contentEvents).toHaveLength(3);
    expect(contentEvents.map((envelope) => envelope.event)).toEqual([
      expect.objectContaining({ type: "user_message", text: "message 3" }),
      expect.objectContaining({ type: "user_message", text: "message 4" }),
      expect.objectContaining({ type: "user_message", text: "message 5" }),
    ]);
  });
});

describe("codexTurnsToChatEvents", () => {
  it("maps Codex app-server ThreadItems into chat events", () => {
    const turns = [{
      id: "turn-1",
      startedAt: "2026-07-06T11:00:00.000Z",
      items: [
        { type: "userMessage", id: "item-user", content: [{ type: "input_text", text: "Run the focused test." }] },
        { type: "agentMessage", id: "item-agent", text: "I will run it now." },
        {
          type: "commandExecution",
          id: "item-cmd",
          command: "npm test -- externalChatHistoryImport.test.ts",
          cwd: "/repo/apps/desktop",
          aggregatedOutput: "PASS externalChatHistoryImport.test.ts",
          exitCode: 0,
          status: "completed",
        },
      ],
    }];

    const events = codexTurnsToChatEvents(turns, {
      ...baseOptions,
      provider: "codex",
      externalSessionId: "thread_abc123456789",
    });

    expect(events.map((envelope) => envelope.event.type)).toEqual([
      "system_notice",
      "user_message",
      "text",
      "command",
    ]);
    expect(events[0]!.event).toMatchObject({
      type: "system_notice",
      message: "Imported from Codex (session thread_…23456789)",
    });
    expect(events[3]!.event).toMatchObject({
      type: "command",
      command: "npm test -- externalChatHistoryImport.test.ts",
      status: "completed",
      output: "PASS externalChatHistoryImport.test.ts",
    });
  });

  it("keeps every Codex phase label on imported assistant text", () => {
    const events = codexTurnsToChatEvents([{
      id: "turn-phase",
      items: [
        { type: "agentMessage", id: "item-commentary", text: "Checking the tests.", phase: "commentary" },
        { type: "agentMessage", id: "item-partial", text: "The first result is ready.", phase: "partial_answer" },
        { type: "agentMessage", id: "item-unknown", text: "No label.", phase: null },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "All green." }], phase: "final_answer" },
        { type: "agentMessage", id: "item-bogus", text: "Odd label.", phase: "summary" },
      ],
    }], {
      ...baseOptions,
      provider: "codex",
      externalSessionId: "thread_phase",
    });

    const texts = events.flatMap((envelope) => envelope.event.type === "text" ? [envelope.event] : []);
    expect(texts.map((event) => [event.text, event.phase])).toEqual([
      ["Checking the tests.", "commentary"],
      // 0.162's third label. Unknown words and a missing label both stay
      // unlabelled; only the three codex defines are read.
      ["The first result is ready.", "partial_answer"],
      ["No label.", undefined],
      ["All green.", "final_answer"],
      ["Odd label.", undefined],
    ]);
    expect(texts.find((event) => event.text === "No label.")).not.toHaveProperty("phase");
  });

  it("maps rollout-style message and function call items", () => {
    const turns = [{
      id: "turn-2",
      items: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "List files." }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Sure." }] },
        { type: "function_call", call_id: "call-1", name: "shell", arguments: "{\"cmd\":\"ls\"}" },
        { type: "function_call_output", call_id: "call-1", output: "README.md" },
      ],
    }];

    const events = codexTurnsToChatEvents(turns, {
      ...baseOptions,
      provider: "codex",
      externalSessionId: "thread_def456789",
    });

    expect(events.map((envelope) => envelope.event.type)).toEqual([
      "system_notice",
      "user_message",
      "text",
      "tool_call",
      "tool_result",
    ]);
    expect(events[3]!.event).toMatchObject({ type: "tool_call", tool: "shell", args: { cmd: "ls" } });
    expect(events[4]!.event).toMatchObject({ type: "tool_result", result: "README.md" });
  });

  it("maps Codex tagged file-change kinds from app-server history", () => {
    const events = codexTurnsToChatEvents([
      {
        id: "turn-file-change",
        items: [
          {
            type: "fileChange",
            id: "item-file",
            status: "completed",
            changes: [
              { path: "src/new.ts", kind: { type: "add" }, diff: "new file diff" },
              { path: "src/old.ts", kind: { type: "delete" }, diff: "delete diff" },
              { path: "src/edit.ts", kind: { type: "update", movePath: null }, diff: "edit diff" },
            ],
          },
        ],
      },
    ], {
      ...baseOptions,
      provider: "codex",
      externalSessionId: "thread_file_change",
    });

    const fileChanges = events
      .map((event) => event.event)
      .filter((event) => event.type === "file_change");
    expect(fileChanges).toEqual([
      expect.objectContaining({ path: "src/new.ts", kind: "create" }),
      expect.objectContaining({ path: "src/old.ts", kind: "delete" }),
      expect.objectContaining({ path: "src/edit.ts", kind: "modify" }),
    ]);
  });

  it("carries normalized structured web-search results into imported history", () => {
    const events = codexTurnsToChatEvents([{
      id: "turn-web-search",
      items: [{
        type: "webSearch",
        id: "item-web-search",
        query: "ADE releases",
        status: "completed",
        results: [
          {
            link: " https://example.com/releases ",
            title: " Releases ",
            description: " Latest ADE releases ",
            unknownFutureField: true,
          },
          { title: "Title-only result", text: "Still valid" },
          { snippet: "Missing both URL and title" },
        ],
      }],
    }], {
      ...baseOptions,
      provider: "codex",
      externalSessionId: "thread_web_search",
    });

    const webSearch = events.find((event) => event.event.type === "web_search")?.event;
    expect(webSearch).toMatchObject({
      type: "web_search",
      resultsTotal: 2,
      results: [
        {
          url: "https://example.com/releases",
          title: "Releases",
          snippet: "Latest ADE releases",
        },
        { title: "Title-only result", snippet: "Still valid" },
      ],
    });
  });

  it("derives an imported chat title from the first user message", () => {
    const events = codexTurnsToChatEvents([
      { id: "turn-3", items: [{ type: "userMessage", id: "item-user", content: [{ type: "input_text", text: "Explain the lane status" }] }] },
    ], {
      ...baseOptions,
      provider: "codex",
      externalSessionId: "thread_title",
    });

    expect(deriveImportedChatTitle(events, "codex")).toBe("Explain the lane status");
  });
});

let t3Dir: string | undefined;
afterEach(() => {
  if (t3Dir) fs.rmSync(t3Dir, { recursive: true, force: true });
  t3Dir = undefined;
});

// T3 keeps undone turns, unsent prompts and its own wake-ups in the table that
// holds the conversation. A copy must show what the person saw, and only that.
it("copies what T3 shows: no undone, unsent or T3-written messages, with forks and older chats whole", () => {
  const dir = t3Dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-source-"));
  fs.mkdirSync(path.join(dir, "repo", ".git"), { recursive: true });
  const db = new (loadNodeSqlite().DatabaseSync)(path.join(dir, "statev2.sqlite"));
  const at = (second: number) => `2026-03-01T00:00:${String(second).padStart(2, "0")}.000Z`;
  db.exec(`
    pragma journal_mode=wal;
    create table projection_projects(project_id, workspace_root, deleted_at);
    create table orchestration_v2_projection_threads(thread_id, project_id, title, created_at, updated_at, deleted_at, archived_at, payload_json, fork_run_ids_json);
    create table orchestration_v2_projection_runs(run_id, status, payload_json);
    create table orchestration_v2_projection_messages(message_id, thread_id, run_id, role, created_at, streaming, payload_json);
    create table orchestration_v2_legacy_imports(thread_id, transcript_imported_at);
    create table projection_thread_messages(message_id, thread_id, role, text, created_at, is_streaming);
    insert into orchestration_v2_projection_runs values
      ('done','completed','{"startedAt":"x"}'), ('undone','rolled_back','{"startedAt":"x"}'), ('queued','queued','{}'),
      ('unsent','cancelled','{}'), ('stopped','cancelled','{"startedAt":"x"}'), ('own','completed','{"startedAt":"x"}');
    insert into orchestration_v2_legacy_imports values ('older', null);
    insert into projection_thread_messages values ('o1','older','user','from version 1','${at(1)}',0);
  `);
  db.prepare("insert into projection_projects values ('p',?,null)").run(path.join(dir, "repo"));
  const thread = db.prepare("insert into orchestration_v2_projection_threads values (?,'p',?,?,?,null,null,?,?)");
  const add = (id: string, state: object, runs: string | null = null) => thread.run(id, id, at(0), at(50), JSON.stringify(state), runs);
  add("main", {});
  add("fork", { forkedFrom: { type: "run", threadId: "main", runId: "undone" } }, '["done","undone"]');
  add("fork-unknown", { forkedFrom: { type: "run", threadId: "main", runId: "done" } });
  add("older", { historyOrigin: "v1_import" });
  add("agent", { lineage: { relationshipToParent: "subagent" } });
  const message = db.prepare("insert into orchestration_v2_projection_messages values (?,?,?,?,?,0,?)");
  let id = 0;
  const say = (on: string, run: string | null, role: string, text: string, second: number, extra = {}) =>
    message.run(String(100 - id++), on, run, role, at(second), JSON.stringify({ text, ...extra }));
  say("main", "done", "user", "one", 1);
  say("main", "done", "assistant", "two", 1); // Same instant, lower id: keeps the order it was written in.
  say("main", "undone", "user", "undone", 2);
  say("main", "queued", "user", "queued", 3);
  say("main", "unsent", "user", "unsent", 4);
  say("main", "stopped", "user", "stopped", 5);
  say("main", "done", "user", "wake", 6, { notification: { summary: "x" } });
  say("main", "done", "user", "report", 7, { delegatedCompletion: { taskIds: [] } });
  say("fork", "own", "user", "branch", 8);
  say("fork-unknown", "own", "user", "half", 9);
  say("agent", "own", "user", "agent", 9);
  db.close(); // T3 is closed: nothing else holds the database open.

  const plan = readT3Source({ mode: "preview", knownRoots: [] }, dir);
  if (!("projects" in plan)) throw new Error("Expected a preview");
  const [{ root, tickets }] = plan.projects;
  expect(plan.warnings).toEqual([]);
  const page = readT3Source({ mode: "page", source: plan.source, root, tickets }, dir);
  if (!("histories" in page)) throw new Error("Expected a page");
  expect(page.processed).toBe(4);
  expect(Object.fromEntries(page.histories.map((history) => [history.title, history.messages.map((entry) => entry.text)]))).toEqual({
    main: ["one", "two", "stopped"],
    fork: ["one", "two", "undone", "branch"],
    older: ["from version 1"],
  });
});
