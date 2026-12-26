import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openReadOnlyDatabase } from "../projects/readOnlySqlite";
import { parseJsonc } from "../../../shared/theme/jsonc";
import { BUILT_IN_BROWSER_SEARCH_ENGINES } from "../../../shared/types/builtInBrowser";
import type { T3Preferences, T3Project } from "../../../shared/t3Import";
import { parseT3ModelSelection, type T3Model } from "../../../shared/t3Model";
import { resolveOnboardingFolder } from "./onboardingProjectDiscovery";

export type T3Ticket = { id: string; project: string };
export type T3Plan = {
  source: string;
  projects: (T3Project & { canonical: string; tickets: T3Ticket[] })[];
  preferences: T3Preferences;
  warnings: string[];
  /** T3 Code now keeps chats in a way this reader does not know. */
  unknownFormat?: true;
};
export type T3History = {
  id: string;
  title: string;
  startedAt: string;
  lastActivityAt: string;
  pinned: boolean;
  settledAt: string | null;
  snoozedUntil: string | null;
  /** Shape-checked only; the main process keeps it only on an exact DAEX catalog match. */
  model?: T3Model;
  messages: { role: "user" | "assistant"; text: string; at: string }[];
};
export type T3Page = { histories: T3History[]; processed: number };
export type T3Read =
  | { mode: "preview"; knownRoots: string[] }
  | { mode: "page"; source: string; tickets: T3Ticket[]; root: string };

export function t3Directory(): string {
  const home = process.env.T3CODE_HOME?.trim().replace(/^~(?=$|[/\\])/, os.homedir());
  return path.join(home || path.join(os.homedir(), ".t3"), "userdata");
}

function settingsFile(dir: string, name: string): Record<string, unknown> {
  const file = path.join(dir, name);
  // T3 follows a linked settings file, as dotfile managers make them.
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return {};
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error();
  const raw = parseJsonc(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
  const value = raw.settings ?? raw;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  return value as Record<string, unknown>;
}

// Local and portable settings go through the same allowlist. Only the mapped
// fields cross the worker boundary, never the source documents.
export function readT3Preferences(prefs: Record<string, unknown>): T3Preferences {
  const result: T3Preferences = {};
  const size = prefs.fontSizeTerminal;
  if (typeof size === "number" && Number.isInteger(size) && size >= 10 && size <= 18) result.fontSize = size;
  const engine = BUILT_IN_BROWSER_SEARCH_ENGINES.find(({ id }) => id === prefs.browserSearchEngine);
  if (engine) result.searchEngine = engine.id;
  if (Array.isArray(prefs.favorites)) {
    const mapped = prefs.favorites.slice(0, 500).map(parseT3ModelSelection).filter((model): model is T3Model => model !== null);
    if (mapped.length) result.favorites = mapped.map(({ provider, model }) => ({ provider, model }));
  }
  return result;
}

function preferences(dir: string, warnings: string[]): T3Preferences {
  let client: Record<string, unknown> = {};
  try { client = settingsFile(dir, "client-settings.json"); }
  catch { warnings.push("Couldn’t read device preferences. You can still add projects."); }
  try {
    // [] on the server clears old client favorites. Only null/absent falls back.
    const server = settingsFile(dir, "settings.json");
    return readT3Preferences({ ...client, favorites: server.favorites ?? client.favorites });
  } catch {
    warnings.push("Couldn’t check model favorites. They’ll stay unchanged.");
    return readT3Preferences({ ...client, favorites: undefined });
  }
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function date(value: unknown, future = false): string | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 && (future || ms <= Date.now() + 60_000) ? new Date(ms).toISOString() : null;
}

type Row = Record<string, unknown>;
function resolveProjects(row: Row, knownRoots: string[]) {
  const candidates = new Map<string, ReturnType<typeof resolveOnboardingFolder>>();
  const folders: unknown[] = [row.workspace_root];
  if (typeof row.tracked === "string") {
    const tracked = JSON.parse(row.tracked);
    if (!Array.isArray(tracked) || tracked.length > 512) throw new Error("Unexpected tracked folders");
    for (const entry of tracked) folders.push(entry?.path);
  }
  let unresolved = false;
  // The native call, as `fs.promises.realpath` is: on a case-insensitive disk
  // only it returns the folder's real spelling, and the import compares both.
  for (const folder of folders) {
    if (typeof folder !== "string" || !path.isAbsolute(folder) || /^[/\\]{2}/.test(folder) || /[\x00-\x1f]/.test(folder)) {
      unresolved = true;
      continue;
    }
    try {
      const candidate = resolveOnboardingFolder({ folder: fs.realpathSync.native(folder), knownRoots });
      if (candidate) candidates.set(fs.realpathSync.native(candidate.rootPath), candidate);
      else unresolved = true;
    } catch { unresolved = true; }
  }
  const matches = Array.from(candidates.values()).filter((item) => item !== null);
  // If part of a workspace is gone or was never a checkout, its one repo
  // cannot safely stand in for the other folder a chat may have run in.
  return { matches, ambiguous: matches.length > 1 || (unresolved && folders.length > 1) };
}

function table(db: DatabaseSync, name: string, required: string[]) {
  if (!db.prepare("select 1 from sqlite_master where type='table' and name=? and sql like 'CREATE TABLE%'").get(name)) {
    throw new Error("Unknown table");
  }
  const columns = new Set(db.prepare("select name from pragma_table_info(?)").all(name).map(row => row.name));
  if (!required.every(key => columns.has(key))) throw new Error("Unknown columns");
  return columns;
}

function active(columns: Set<unknown>) {
  return "deleted_at is null" + (columns.has("archived_at") ? " and archived_at is null" : "");
}

/** Null for a thread that can't be copied. Undefined for one T3 itself never lists as a chat. */
function stateOf(row: Row) {
  const data = typeof row.state === "string" ? JSON.parse(row.state) : {};
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (data.lineage?.sideChat || data.lineage?.workflowStep || data.lineage?.relationshipToParent === "subagent" || data.delegatedFrom) return undefined;
  if (data.guestShare ||
      (data.historyOrigin != null && !["native", "v1_import"].includes(data.historyOrigin))) return null;
  const lastActivityAt = date(row.updated_at);
  const startedAt = date(row.created_at);
  if (!lastActivityAt || !startedAt || startedAt > lastActivityAt) return null;
  const override = data.settledOverride ?? row.settled_override;
  const until = date(data.snoozedUntil ?? row.snoozed_until, true);
  const model = parseT3ModelSelection(data.modelSelection);
  return {
    ...(model ? { model } : {}),
    startedAt, lastActivityAt,
    pinned: !!date(data.pinnedAt ?? row.pinned_at),
    settledAt: override === "active" ? null :
      date(data.settledAt ?? row.settled_at) ?? (override === "settled" ? lastActivityAt : null),
    snoozedUntil: until && Date.parse(until) > Date.now() ? until : null,
  };
}

type Message = { role: unknown; created_at: unknown; streaming: unknown; body: unknown };

/** What a person saw in the thread, oldest first. The same rules as T3's own timeline. */
function messageReader(db: DatabaseSync, v2: boolean): (thread: string) => Iterable<Message> {
  // Ties keep the order they were written in.
  const v1 = (name: string) => db.prepare(`select role,created_at,is_streaming as streaming,
      case when length(cast(text as blob)) <= 2000000 then text end as body
    from ${name} where thread_id=? and role in ('user','assistant') order by created_at,rowid limit 10001`);
  if (!v2) {
    const read = v1("projection_thread_messages");
    return thread => read.iterate(thread) as Iterable<Message>;
  }
  table(db, "orchestration_v2_projection_runs", ["run_id", "status", "payload_json"]);
  const columns = table(db, "orchestration_v2_projection_threads", ["thread_id"]);
  const text = (key: string) => `json_extract(m.payload_json,'$.${key}')`;
  // T3 writes its own wake-ups, status notes and workflow scripts as user
  // messages. A prompt whose run never started was never sent. `$runs` lists
  // the runs a fork kept, which T3 still shows there after a rewind.
  const own = db.prepare(`select m.role,m.created_at,m.streaming,
      case when length(cast(m.payload_json as blob)) <= 8388608 then ${text("text")} end as body
    from orchestration_v2_projection_messages m left join orchestration_v2_projection_runs r on r.run_id=m.run_id
    where m.thread_id=$thread and m.role in ('user','assistant') and json_valid(m.payload_json)
      and ${["notification", "delegatedCompletion", "idleCompaction"].map(key => `${text(key)} is null`).join(" and ")}
      and coalesce(${text("workflowScript")},0)=0
      and coalesce(r.status,'')<>'queued'
      and not (coalesce(r.status,'')='cancelled' and json_extract(r.payload_json,'$.startedAt') is null)
      and case when $runs is null then coalesce(r.status,'')<>'rolled_back'
        else m.run_id is null or m.run_id in (select value from json_each($runs)) end
    order by m.created_at,m.rowid limit 10001`);
  const lineage = db.prepare(`select json_extract(payload_json,'$.forkedFrom.threadId') as source,
      ${columns.has("fork_run_ids_json") ? "fork_run_ids_json" : "null"} as runs
    from orchestration_v2_projection_threads where thread_id=? and json_valid(payload_json)
      and json_extract(payload_json,'$.forkedFrom.type')='run'`);
  // T3 moves an older chat's messages over only when the person opens it.
  let waiting: ReturnType<typeof db.prepare> | undefined;
  let older: ReturnType<typeof db.prepare> | undefined;
  try {
    table(db, "orchestration_v2_legacy_imports", ["thread_id", "transcript_imported_at"]);
    table(db, "projection_thread_messages", ["thread_id", "role", "text", "created_at", "is_streaming"]);
    waiting = db.prepare("select 1 from orchestration_v2_legacy_imports where thread_id=? and transcript_imported_at is null");
    older = v1("projection_thread_messages");
  } catch { /* A T3 that never held version 1 chats. */ }
  function* timeline(thread: string, runs: string | null, depth: number): Generator<Message> {
    const fork = lineage.get(thread) as { source: unknown; runs: unknown } | undefined;
    if (fork) {
      // Without the list of kept runs the copy would silently miss its start.
      if (depth >= 16 || typeof fork.source !== "string" || typeof fork.runs !== "string") throw new Error("Unreadable fork");
      yield* timeline(fork.source, fork.runs, depth + 1);
    }
    yield* (waiting?.get(thread) && older ? older.iterate(thread) : own.iterate({ thread, runs })) as Iterable<Message>;
  }
  return thread => timeline(thread, null, 0);
}

const countOf = (n: number, noun: string) => `${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;

// Run exclusively in the bounded discovery child. A page rechecks the source,
// destination and each thread's state inside one read transaction.
export function readT3Source(request: T3Read, dir = t3Directory()): T3Plan | T3Page {
  const plan: T3Plan = { source: "", projects: [], preferences: {}, warnings: [] };
  if (request.mode === "preview") plan.preferences = preferences(dir, plan.warnings);
  const filename = ["statev2.sqlite", "state.sqlite"].find(name => fs.statSync(path.join(dir, name), { throwIfNoEntry: false }));
  if (!filename && request.mode === "preview") {
    plan.warnings.push("No local T3 Code database found on this computer.");
    return plan;
  }
  if (!filename) throw new Error("Source missing");
  const file = path.join(dir, filename);
  const stat = fs.statSync(file);
  if (!stat.isFile() || !stat.size) throw new Error("Invalid database");
  plan.source = hash(JSON.stringify([file, stat.dev, stat.ino, stat.birthtimeMs]));
  if (request.mode === "page" && request.source !== plan.source) throw new Error("Source changed");
  const db = openReadOnlyDatabase(file);
  try {
    db.exec("pragma query_only=on; pragma trusted_schema=off; pragma busy_timeout=2000; begin");
    const p = table(db, "projection_projects", ["project_id", "workspace_root", "deleted_at"]);
    const projects = db.prepare(`select project_id,workspace_root,${p.has("tracked_folders_json") ? "tracked_folders_json" : "null"} as tracked
      from projection_projects where ${active(p)}`);
    const byProject = new Map<string, T3Plan["projects"][number]>();
    const roots = new Map<string, T3Plan["projects"][number]>();
    const needed = request.mode === "page" ? new Set(request.tickets.map(item => item.project)) : null;
    let missing = 0;
    let multiple = 0;
    for (const row of projects.iterate()) {
      if (typeof row.project_id !== "string" || (needed && !needed.has(row.project_id))) continue;
      let resolution;
      try {
        resolution = resolveProjects(row, request.mode === "preview" ? request.knownRoots : [request.root]);
      } catch {
        missing++;
        continue;
      }
      const { matches, ambiguous } = resolution;
      if (!matches.length) missing++;
      else if (ambiguous) multiple++;
      for (const match of matches) {
        const root = match.rootPath;
        const canonical = fs.realpathSync.native(root);
        const project = roots.get(canonical) ?? { root, canonical, existing: match.inAde, tickets: [], active: 0, settled: 0, snoozed: 0 };
        roots.set(canonical, project);
        if (!ambiguous && (request.mode === "preview" || root === request.root)) byProject.set(row.project_id, project);
      }
    }
    plan.projects = [...roots.values()];
    if (missing) plan.warnings.push(`${countOf(missing, "project")} could not be matched to a local Git checkout.`);
    if (multiple) plan.warnings.push(`${countOf(multiple, "workspace")} with multiple or missing repositories. Add the repositories individually. Shared chats stay in T3 Code.`);
    const v2 = filename === "statev2.sqlite";
    const threads = v2 ? "orchestration_v2_projection_threads" : "projection_threads";
    const messages = v2 ? "orchestration_v2_projection_messages" : "projection_thread_messages";
    const stream = v2 ? "streaming" : "is_streaming";
    let t: ReturnType<typeof table>;
    let read: ReturnType<typeof messageReader>;
    try {
      t = table(db, threads, ["thread_id", "project_id", "title", "created_at", "updated_at", "deleted_at", ...(v2 ? ["payload_json"] : [])]);
      table(db, messages, ["message_id", "thread_id", "role", "created_at", stream, ...(v2 ? ["run_id", "payload_json"] : ["text"])]);
      read = messageReader(db, v2);
    } catch (error) {
      if (request.mode === "page") throw error;
      plan.unknownFormat = true;
      plan.warnings.push("This T3 Code chat format isn’t supported. Only projects and preferences are available.");
      return plan;
    }
    const state = v2 ? "case when json_valid(payload_json) then payload_json else 'null' end as state" :
      ["settled_at", "settled_override", "snoozed_until", "pinned_at"].map(key => t.has(key) ? key : "null as " + key).join(",");
    const query = `select thread_id,project_id,created_at,updated_at,substr(title,1,180) as title,${state}
      from ${threads} where ${active(t)}`;
    if (request.mode === "preview") {
      let skipped = 0;
      for (const row of db.prepare(query).iterate()) {
        const target = byProject.get(String(row.project_id));
        const info = stateOf(row);
        if (info === undefined) continue;
        if (!target || !info || typeof row.thread_id !== "string" || !row.thread_id || row.thread_id.length > 512) {
          skipped++;
          continue;
        }
        target.tickets.push({ id: row.thread_id, project: String(row.project_id) });
        target[info.snoozedUntil ? "snoozed" : info.settledAt ? "settled" : "active"]++;
      }
      if (skipped) plan.warnings.push(`${countOf(skipped, "chat")} left out: unassigned, shared, incomplete or from a project not listed here.`);
      return plan;
    }
    const thread = db.prepare(query + " and thread_id=? and project_id=?");
    const page: T3Page = { histories: [], processed: 0 };
    let bytes = 0;
    for (const item of request.tickets) {
      const row = thread.get(item.id, item.project);
      const info = row && stateOf(row);
      page.processed++;
      if (!row || !info || !byProject.has(item.project)) continue;
      const history: T3History = {
        ...info, id: "t3-" + hash(item.id),
        title: String(row.title ?? "").replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "").trim() || "T3 Code chat",
        messages: [],
      };
      let size = 0;
      let valid = true;
      try {
        for (const message of read(item.id)) {
          const at = date(message.created_at);
          if (message.streaming !== 0 || !at || typeof message.body !== "string" || history.messages.length >= 10000) { valid = false; break; }
          size += Buffer.byteLength(message.body);
          if (size > 4 * 1024 * 1024 || Buffer.byteLength(JSON.stringify(message.body)) > 1_990_000) { valid = false; break; }
          if (message.body.trim()) history.messages.push({ role: message.role === "user" ? "user" : "assistant", text: message.body, at });
        }
      } catch { valid = false; }
      if (!valid || !history.messages.length) continue;
      bytes += Buffer.byteLength(JSON.stringify(history));
      if (bytes > 5 * 1024 * 1024 && page.histories.length) { page.processed--; break; }
      page.histories.push(history);
      if (bytes >= 5 * 1024 * 1024) break;
    }
    return page;
  } finally { db.close(); }
}
