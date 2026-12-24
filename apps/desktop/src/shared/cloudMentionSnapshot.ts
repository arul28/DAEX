import { CHAT_MENTION_KINDS, isChatMentionId, rankChatMentionMenu } from "./chatMentions";
import { rankQuickOpenPaths } from "./quickOpenScore";
import type { AgentChatModelCatalog, AgentChatModelCatalogGroup, AgentChatModelCatalogModel } from "./types/chat";
import type { FilesQuickOpenItem } from "./types/files";
import type { ChatMentionKind, ChatMentionSuggestion } from "./types/chatMentions";

/**
 * The `@` menu of an ADE Cloud computer, saved when it goes to rest, so the
 * menu of one of its chats reads the same asleep as awake (README, "The @
 * menu while a computer rests").
 *
 * Awake, the computer answers the menu itself: each kind's candidates
 * (`chatMentionService` builders) ranked by `rankChatMentionMenu`, and files
 * from its index ranked by `rankQuickOpenPaths`. Asleep it can't be asked (a
 * read never wakes it), so before it sleeps it saves those same candidates
 * and each lane's file names to the account (`/cloud/mentions`), sealed like
 * its saved chats and Git summaries. A client then answers each query from
 * the saved copy with the same two rankers. Machines are the one kind not
 * saved: they come live from the account, as the computer's own menu reads
 * them. The models it offers are saved too, as its model list names them: a
 * device that never saw the computer awake knows them only from here.
 */

export const CLOUD_MENTION_SNAPSHOT_VERSION = 1;
/** The saved copy as JSON, before sealing. File names fill what rows leave. */
export const CLOUD_MENTION_SNAPSHOT_MAX_BYTES = 900_000;
/** Rows kept per kind: far past what a menu ranks from, short of a runaway roster. */
export const CLOUD_MENTION_SNAPSHOT_MAX_ROWS_PER_KIND = 500;
const MAX_ID = 300;
const MAX_LABEL = 300;
const MAX_PATH = 1_000;
const MAX_LANES = 20;
/** Providers a copy says were asked for their models: far more than DAEX has. */
const MAX_ASKED = 64;
/** The models' share of a copy. A real list of 320 models takes about 200 KB. */
const MODELS_MAX_BYTES = 250_000;
const MAX_MODELS = 2_000;

export type CloudMentionSnapshotFiles = {
  files: string[];
  directories: string[];
  /** The lane has more files than were saved: the shallowest are kept, as an empty query browses. */
  truncated: boolean;
};

export type CloudMentionSnapshotModels = {
  /** The computer's own model list, only the models it can run now. */
  groups: AgentChatModelCatalogGroup[];
  /** It has more models than were saved, or may have. */
  truncated: boolean;
  /**
   * The providers (group keys, sorted) that the computer asked for their
   * models since it started. Another provider's rows are only what it knew
   * before that. Left out by an older computer.
   */
  asked?: string[];
};

export type CloudMentionSnapshot = {
  version: typeof CLOUD_MENTION_SNAPSHOT_VERSION;
  savedAt: number;
  /** Every kind's candidates but machines, as the computer's menu builds them. */
  rows: ChatMentionSuggestion[];
  /** File and folder names by lane id, as its file index lists them. */
  files: Record<string, CloudMentionSnapshotFiles>;
  /** Left out by an older computer, which saved none. */
  models?: CloudMentionSnapshotModels;
};

const SAVED_KINDS: ReadonlySet<ChatMentionKind> = new Set(CHAT_MENTION_KINDS.filter((kind) => kind !== "machine"));

const label = (value: unknown, max = MAX_LABEL): string | null =>
  typeof value === "string" && value.trim() ? value.slice(0, max) : null;
const finite = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

function readRow(value: unknown): ChatMentionSuggestion | null {
  const row = record(value);
  const kind = row?.kind;
  if (!row || typeof kind !== "string" || !SAVED_KINDS.has(kind as ChatMentionKind)) return null;
  const id = label(row.id, MAX_ID);
  const title = label(row.title);
  if (!id || !title || (kind !== "person" && kind !== "mcp" && !isChatMentionId(id))) return null;
  const out: ChatMentionSuggestion = { kind: kind as ChatMentionKind, id, title };
  const subtitle = label(row.subtitle);
  if (subtitle) out.subtitle = subtitle;
  const at = finite(row.lastActivityAt);
  if (at != null) out.lastActivityAt = at;
  const pr = record(row.pr);
  if (kind === "pr" && pr && finite(pr.number) != null && typeof pr.state === "string" && typeof pr.checks === "string") {
    out.pr = { number: pr.number as number, state: pr.state as never, checks: pr.checks as never };
  }
  const person = record(row.person);
  if (kind === "person" && person && (person.source === "linear" || person.source === "github")) {
    out.person = { source: person.source, handle: label(person.handle) };
  }
  const mcp = record(row.mcp);
  if (kind === "mcp" && mcp && typeof mcp.state === "string" && typeof mcp.transport === "string") {
    out.mcp = {
      state: mcp.state,
      transport: mcp.transport,
      toolNames: Array.isArray(mcp.toolNames) ? mcp.toolNames.filter((name): name is string => typeof name === "string").slice(0, 32) : [],
      ...(finite(mcp.toolCount) != null ? { toolCount: mcp.toolCount as number } : {}),
      lastError: label(mcp.lastError),
      ...(finite(mcp.lastErrorAt) != null ? { lastErrorAt: mcp.lastErrorAt as number } : {}),
    };
  }
  return out;
}

const readPaths = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((path): path is string => typeof path === "string" && path.length > 0 && path.length <= MAX_PATH) : [];

const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.map(record).filter((entry) => entry != null) : [];

/**
 * One model as saved: without its empty fields, and without the texts that no
 * menu row shows. Its other fields go as they are, also ones this build does
 * not know: a picker reads a model's whole catalog row.
 */
function readModel(value: Record<string, unknown>): AgentChatModelCatalogModel | null {
  const id = label(value.id, MAX_ID);
  const displayName = label(value.displayName);
  if (!id || !displayName || value.isAvailable !== true) return null;
  const { description: _description, color: _color, reasoningEfforts, ...rest } = value;
  const efforts = list(reasoningEfforts).flatMap(({ effort }) => (typeof effort === "string" && effort ? [{ effort, description: "" }] : []));
  return {
    ...Object.fromEntries(Object.entries(rest).filter(([, field]) => field != null)),
    id,
    displayName,
    ...(efforts.length ? { reasoningEfforts: efforts } : {}),
  } as AgentChatModelCatalogModel;
}

/** The groups with only the models `keep` takes (asked once per model, in order), and no empty group. */
function modelGroups(value: unknown, keep: (model: AgentChatModelCatalogModel, groupKey: string) => boolean): AgentChatModelCatalogGroup[] {
  return list(value).flatMap((group) => {
    const key = label(group.key, MAX_ID);
    if (!key) return [];
    const providers = list(group.providers).flatMap((provider) => {
      const subsections = list(provider.subsections).flatMap((subsection) => {
        const models = list(subsection.models).flatMap((raw) => {
          const model = readModel(raw);
          return model && keep(model, key) ? [model] : [];
        });
        return models.length ? [{ key: String(subsection.key ?? ""), label: String(subsection.label ?? ""), models }] : [];
      });
      if (!subsections.length) return [];
      return [{
        key: String(provider.key ?? ""),
        displayName: String(provider.displayName ?? ""),
        badgeColor: String(provider.badgeColor ?? ""),
        modelCount: subsections.reduce((sum, subsection) => sum + subsection.models.length, 0),
        subsections,
      }];
    });
    return providers.length ? [{ key: key as AgentChatModelCatalogGroup["key"], displayName: String(group.displayName ?? key), providers }] : [];
  });
}

/** A copy's models as stored or received, or null when it has none. Unknown fields and bad rows are dropped. */
export function readCloudMentionSnapshotModels(value: unknown): CloudMentionSnapshotModels | null {
  const input = record(value);
  if (!input) return null;
  let count = 0;
  let truncated = input.truncated === true;
  const groups = modelGroups(input.groups, () => {
    count += 1;
    if (count > MAX_MODELS) truncated = true;
    return count <= MAX_MODELS;
  });
  if (!groups.length) return null;
  const asked = Array.isArray(input.asked)
    ? [...new Set(input.asked.filter((provider): provider is string => label(provider, MAX_ID) === provider))].sort().slice(0, MAX_ASKED)
    : null;
  return { groups, truncated, ...(asked ? { asked } : {}) };
}

/** A saved copy as stored or received, or null when it isn't one. Unknown fields and bad rows are dropped. */
export function readCloudMentionSnapshot(value: unknown): CloudMentionSnapshot | null {
  const input = record(value);
  if (!input || input.version !== CLOUD_MENTION_SNAPSHOT_VERSION) return null;
  const savedAt = finite(input.savedAt);
  if (savedAt == null || !Array.isArray(input.rows)) return null;
  const perKind = new Map<string, number>();
  const rows: ChatMentionSuggestion[] = [];
  for (const raw of input.rows) {
    const row = readRow(raw);
    if (!row) continue;
    const seen = perKind.get(row.kind) ?? 0;
    if (seen >= CLOUD_MENTION_SNAPSHOT_MAX_ROWS_PER_KIND) continue;
    perKind.set(row.kind, seen + 1);
    rows.push(row);
  }
  const files: Record<string, CloudMentionSnapshotFiles> = {};
  for (const [laneId, entry] of Object.entries(record(input.files) ?? {}).slice(0, MAX_LANES)) {
    const lane = record(entry);
    if (!lane || !isChatMentionId(laneId)) continue;
    files[laneId] = { files: readPaths(lane.files), directories: readPaths(lane.directories), truncated: lane.truncated === true };
  }
  const models = readCloudMentionSnapshotModels(input.models);
  return { version: CLOUD_MENTION_SNAPSHOT_VERSION, savedAt, rows, files, ...(models ? { models } : {}) };
}

/** UTF-8 bytes of a string, as the upload counts them, without encoding it. */
function utf8Bytes(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code < 0xdc00 && i + 1 < value.length) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/** What one value adds to the JSON body: its escaped form and a comma. */
const jsonBytes = (value: unknown): number => utf8Bytes(JSON.stringify(value)) + 1;

/** The rows' share of a copy past the cap, unless the file names leave them more. */
const ROW_BUDGET_BYTES = Math.floor(CLOUD_MENTION_SNAPSHOT_MAX_BYTES * 0.4);
/** A lane entry's own JSON (`"id":{"files":[],"directories":[],"truncated":false}`) past its names. */
const LANE_ENTRY_BYTES = 64;

/**
 * Rows that fit `budget`, in their order. Past it, kinds take turns (each in
 * its own order), so one long kind can't push the others out.
 */
function fitRows<T>(rows: T[], kindOf: (row: T) => string, budget: number): T[] {
  const costs = rows.map(jsonBytes);
  if (costs.reduce((sum, cost) => sum + cost, 0) <= budget) return rows;
  const byKind = new Map<string, number[]>();
  rows.forEach((row, index) => byKind.set(kindOf(row), [...(byKind.get(kindOf(row)) ?? []), index]));
  const queues = [...byKind.values()];
  const keep = new Set<number>();
  let used = 0;
  for (let turn = 0; queues.some((queue) => turn < queue.length); turn += 1) {
    for (const queue of queues) {
      const index = queue[turn];
      if (index === undefined || used + costs[index]! > budget) continue;
      used += costs[index]!;
      keep.add(index);
    }
  }
  return rows.filter((_, index) => keep.has(index));
}

/**
 * A computer's model list as its copy keeps it: the models it can run now, as
 * many as fit their share, each agent's first ones first. Null: it can run
 * none now (its agents did not start yet), so there is nothing to keep.
 */
export function savedMentionModels({ groups, mayLackSome, asked }: {
  /** `AgentChatModelCatalog.groups`. */
  groups: AgentChatModelCatalogGroup[];
  /** The computer did not ask its agents yet. */
  mayLackSome: boolean;
  /** The providers it asked (`CloudMentionSnapshotModels.asked`). */
  asked?: string[];
}): CloudMentionSnapshotModels | null {
  const all: Array<{ group: string; model: AgentChatModelCatalogModel }> = [];
  modelGroups(groups, (model, group) => all.push({ group, model }) > 0);
  const fitted = fitRows(all, (entry) => entry.group, MODELS_MAX_BYTES);
  const kept = new Set(fitted.map(({ group, model }) => `${group}\n${model.id}`));
  return readCloudMentionSnapshotModels({
    groups: modelGroups(groups, (model, group) => kept.has(`${group}\n${model.id}`)),
    truncated: mayLackSome || fitted.length < all.length,
    asked,
  });
}

/** A lane's names in browse order, up to `budget` bytes of JSON. */
function laneFiles(laneId: string, items: FilesQuickOpenItem[], budget: number): CloudMentionSnapshotFiles {
  const entry: CloudMentionSnapshotFiles = { files: [], directories: [], truncated: false };
  let used = LANE_ENTRY_BYTES + jsonBytes(laneId);
  for (const item of items) {
    const cost = jsonBytes(item.path);
    if (used + cost > budget) {
      entry.truncated = true;
      break;
    }
    used += cost;
    (item.isDirectory ? entry.directories : entry.files).push(item.path);
  }
  return entry;
}

/**
 * The copy a computer saves: its rows (capped per kind) and each lane's file
 * names in browse order (shallowest first, folders with them). A copy whose
 * JSON fits `CLOUD_MENTION_SNAPSHOT_MAX_BYTES` as UTF-8 keeps all of them.
 * Past it, rows keep `ROW_BUDGET_BYTES` (more when the names need less), and
 * lanes share the rest: a small lane keeps all its names and leaves what it
 * doesn't use to the others. Its models have a share of their own
 * (`MODELS_MAX_BYTES`).
 */
export function buildCloudMentionSnapshot(args: {
  savedAt: number;
  rows: ChatMentionSuggestion[];
  /** By lane id; each list already in browse order (`quickOpen` with an empty query). */
  files: Record<string, FilesQuickOpenItem[]>;
  models?: CloudMentionSnapshotModels | null;
}): CloudMentionSnapshot {
  const rows = readCloudMentionSnapshot({ version: CLOUD_MENTION_SNAPSHOT_VERSION, savedAt: args.savedAt, rows: args.rows, files: {} })?.rows ?? [];
  const lanes = Object.entries(args.files)
    .filter(([laneId]) => isChatMentionId(laneId))
    .slice(0, MAX_LANES)
    .map(([laneId, items]) => ({ laneId, items: items.filter((item) => item.path && item.path.length <= MAX_PATH) }));
  const whole: CloudMentionSnapshot = {
    version: CLOUD_MENTION_SNAPSHOT_VERSION,
    savedAt: args.savedAt,
    rows,
    files: Object.fromEntries(lanes.map(({ laneId, items }) => [laneId, laneFiles(laneId, items, Infinity)])),
    ...(args.models ? { models: args.models } : {}),
  };
  if (utf8Bytes(JSON.stringify(whole)) <= CLOUD_MENTION_SNAPSHOT_MAX_BYTES) return whole;

  const needs = lanes.map(({ laneId, items }) => items.reduce((sum, item) => sum + jsonBytes(item.path), LANE_ENTRY_BYTES + jsonBytes(laneId)));
  const envelope = utf8Bytes(JSON.stringify({ ...whole, rows: [], files: {} }));
  const rowBudget = Math.max(ROW_BUDGET_BYTES, CLOUD_MENTION_SNAPSHOT_MAX_BYTES - envelope - needs.reduce((sum, need) => sum + need, 0));
  const snapshot: CloudMentionSnapshot = { ...whole, rows: fitRows(rows, (row) => row.kind, rowBudget), files: {} };
  // Smallest lane first: each takes what it needs, up to an even share of what is left.
  let left = CLOUD_MENTION_SNAPSHOT_MAX_BYTES - utf8Bytes(JSON.stringify(snapshot));
  const budgets = new Map<number, number>();
  const bySize = lanes.map((_, index) => index).sort((a, b) => needs[a]! - needs[b]!);
  bySize.forEach((index, turn) => {
    const budget = Math.min(needs[index]!, Math.floor(left / (bySize.length - turn)));
    budgets.set(index, budget);
    left -= budget;
  });
  lanes.forEach(({ laneId, items }, index) => {
    snapshot.files[laneId] = laneFiles(laneId, items, budgets.get(index) ?? 0);
  });
  return snapshot;
}

/**
 * The menu's entity rows for one query from a saved copy: the copy's rows
 * (the chat itself left out) and the account's machines, ranked as the
 * computer ranks its own menu.
 */
export function cloudMentionSnapshotRows(
  snapshot: Pick<CloudMentionSnapshot, "rows">,
  args: { query: string; excludeSessionId: string | null; machines: ChatMentionSuggestion[] },
): ChatMentionSuggestion[] {
  const byKind = new Map<ChatMentionKind, ChatMentionSuggestion[]>();
  for (const row of snapshot.rows) {
    if (row.kind === "machine" || (row.kind === "chat" && row.id === args.excludeSessionId)) continue;
    const list = byKind.get(row.kind) ?? [];
    list.push(row);
    byKind.set(row.kind, list);
  }
  if (args.machines.length) byKind.set("machine", args.machines.filter((row) => row.kind === "machine"));
  return rankChatMentionMenu([...byKind.values()], args.query.trim());
}

/** The computer's model list as it was when it saved this copy. Null: it saved none (an older DAEX). */
export function cloudMentionSnapshotCatalog(snapshot: Pick<CloudMentionSnapshot, "savedAt" | "models">): AgentChatModelCatalog | null {
  // Stale: once the computer is awake, the next reader asks the computer itself.
  return snapshot.models ? { groups: snapshot.models.groups, fetchedAt: new Date(snapshot.savedAt).toISOString(), stale: true } : null;
}

/** One lane's files for a composer `@` query from a saved copy, as `quickOpen` ranks them. */
export function cloudMentionSnapshotFiles(
  snapshot: Pick<CloudMentionSnapshot, "files">,
  args: { laneId: string; query: string; limit: number; includeDirectories?: boolean },
): FilesQuickOpenItem[] {
  const lane = snapshot.files[args.laneId];
  if (!lane) return [];
  return rankQuickOpenPaths({
    files: lane.files,
    directories: lane.directories,
    query: args.query,
    limit: args.limit,
    allowComposerPrefixFallback: true,
    includeDirectories: args.includeDirectories,
  });
}
