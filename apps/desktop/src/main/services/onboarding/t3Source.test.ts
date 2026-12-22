import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadNodeSqlite } from "../projects/readOnlySqlite";
import { readT3Source } from "./t3Source";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

// T3 keeps undone turns, unsent prompts and its own wake-ups in the table that
// holds the conversation. A copy must show what the person saw, and only that.
it("copies what T3 shows: no undone, unsent or T3-written messages, with forks and older chats whole", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-source-"));
  roots.push(dir);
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
