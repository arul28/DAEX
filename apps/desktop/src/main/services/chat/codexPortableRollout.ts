import { randomUUID } from "node:crypto";
import { lstatSync, renameSync, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { verifiedCodexResumePath } from "../externalSessions/discoverCodex";
import { uuidV7TimestampMs } from "./codexSubagentUsage";
import { CROSS_MACHINE_FORK_MAIN_MAX_UNCOMPRESSED, crossMachineForkOversizeError } from "./crossMachineForkTransport";

const incomplete = () => new Error("Codex couldn't verify the complete conversation in the original account.");
export const CODEX_HEADER_MAX = 512 * 1024;

type Header = {
  ordinal?: number;
  type: string;
  payload: {
    id?: string;
    session_id?: string;
    sessionId?: string;
    cwd?: string;
    history_mode?: string;
    forked_from_id?: string;
    forked_from_ordinal_exclusive?: number;
    history_base?: { thread_id: string; end_byte_offset: number; end_ordinal_exclusive: number } | null;
  };
};

// JSON.parse failures can include transcript fragments in the error text.
function parseLine(content: Buffer, start: number, end: number): Header {
  try {
    return JSON.parse(content.toString("utf8", start, end)) as Header;
  } catch {
    throw incomplete();
  }
}

export function codexHistoryHeader(content: Buffer, threadId: string) {
  const end = content.indexOf(10);
  if (end < 0 || end > CODEX_HEADER_MAX) throw incomplete();
  const header = parseLine(content, 0, end);
  const meta = header?.payload;
  if (!meta || header.type !== "session_meta" || (meta.id ?? meta.session_id ?? meta.sessionId) !== threadId) throw incomplete();
  if (meta.history_mode != null && meta.history_mode !== "legacy" && meta.history_mode !== "paginated") throw incomplete();
  if (meta.history_mode === "paginated" && (!Number.isSafeInteger(header.ordinal) || header.ordinal == null || header.ordinal < 0)) throw incomplete();
  if (meta.history_base && meta.history_mode !== "paginated") throw incomplete();
  if (!meta.history_base && ((header.ordinal ?? 0) !== 0 || (meta.forked_from_ordinal_exclusive ?? 0) !== 0)) throw incomplete();
  return { header, end };
}

export function nextCodexOrdinal(content: Buffer, start: number, end: number, previous: number): number {
  const record = parseLine(content, start, end);
  const ordinal = record?.ordinal;
  if (!Number.isSafeInteger(ordinal) || ordinal == null || ordinal <= previous || !record.type) throw incomplete();
  return ordinal;
}

function splitRollout(content: Buffer, threadId: string) {
  const { header, end } = codexHistoryHeader(content, threadId);
  const meta = header.payload;
  let lastOrdinal = header.ordinal;
  if (meta.history_mode === "paginated") {
    // Codex can acknowledge thread/read even if an interrupted write left
    // the last record incomplete. Gaps are legitimate after removing headers.
    for (let start = end + 1; start < content.length;) {
      const next = content.indexOf(10, start);
      if (next === -1) throw incomplete();
      lastOrdinal = nextCodexOrdinal(content, start, next, lastOrdinal!);
      start = next + 1;
    }
  }
  return { header, records: content.subarray(end + 1), lastOrdinal };
}

/** Read exactly the inherited prefix. A parent can have later, unrelated turns. */
async function inheritedPrefix(home: string, id: string, bytes: number, endOrdinal: number) {
  const createdAt = uuidV7TimestampMs(id);
  if (createdAt === null) throw incomplete();
  const file = await verifiedCodexResumePath(id, home, createdAt);
  if (!file || file.endsWith(".zst")) throw incomplete();
  const handle = await fs.open(file, "r");
  const prefix = Buffer.allocUnsafe(bytes);
  try {
    let offset = 0;
    while (offset < bytes) {
      const { bytesRead } = await handle.read(prefix, offset, bytes - offset, offset);
      if (!bytesRead) throw incomplete();
      offset += bytesRead;
    }
  } finally {
    await handle.close();
  }
  // A different copy of the same id may have different line lengths. Both
  // the byte boundary and the native ordinal must identify the same cut.
  const split = splitRollout(prefix, id);
  if (split.header.payload.history_mode !== "paginated" || split.lastOrdinal !== endOrdinal - 1) throw incomplete();
  return split;
}

/** Only the sending computer resolves dependencies, inside this account's home. */
export async function portableCodexRollout(content: Buffer, threadId: string, home: string, maxBytes = CROSS_MACHINE_FORK_MAIN_MAX_UNCOMPRESSED) {
  const checkSize = (size: number) => {
    if (size <= maxBytes) return;
    if (maxBytes === CROSS_MACHINE_FORK_MAIN_MAX_UNCOMPRESSED) throw crossMachineForkOversizeError(size);
    throw new Error("This Codex fork is too large to copy safely. Continue it on its original account.");
  };
  checkSize(content.length);
  const leaf = splitRollout(content, threadId);
  const paginated = leaf.header.payload.history_mode === "paginated";
  if (!leaf.header.payload.history_base) return { content, paginated };

  const seen = new Set([threadId]);
  const parts = [leaf.records];
  let cursor = leaf.header;
  let total = content.length;
  while (cursor.payload.history_base) {
    const { thread_id: parent, end_byte_offset: bytes, end_ordinal_exclusive: ordinal } = cursor.payload.history_base;
    if (cursor.payload.history_mode !== "paginated" || typeof parent !== "string" || seen.has(parent) || seen.size >= 32
      || !Number.isSafeInteger(bytes) || bytes <= 0 || !Number.isSafeInteger(ordinal) || ordinal <= 0
      || cursor.ordinal !== ordinal || (cursor.payload.forked_from_ordinal_exclusive ?? ordinal) !== ordinal) {
      throw incomplete();
    }
    seen.add(parent);
    checkSize(total + bytes);
    const inherited = await inheritedPrefix(home, parent, bytes, ordinal);
    parts.push(inherited.records);
    total += inherited.records.length;
    cursor = inherited.header;
  }
  if (cursor.ordinal !== 0) throw incomplete();
  // A standalone root begins at zero. Leaving the leaf's ordinal here makes
  // the inherited messages available to the model but invisible in Codex.
  leaf.header.ordinal = 0;
  delete leaf.header.payload.history_base;
  delete leaf.header.payload.forked_from_ordinal_exclusive;
  return { content: Buffer.concat([Buffer.from(JSON.stringify(leaf.header) + "\n"), ...parts.reverse()]), paginated };
}

/**
 * A return must extend the original file, even if the incoming history is
 * independent. Other forks point at byte offsets in that exact file.
 * Callers supply the same normalization for both comparable copies.
 */
export function extendCodexRollout(threadId: string, original: Buffer, local: Buffer, incoming: Buffer): Buffer | null {
  const common = Math.min(local.length, incoming.length);
  if (!local.subarray(0, common).equals(incoming.subarray(0, common))) {
    throw new Error("This thread has turns here that the moved copy doesn't have. The local history was kept.");
  }
  if (local.length >= incoming.length) return null;
  const separator = original.at(-1) === 10 ? Buffer.alloc(0) : Buffer.from("\n");
  const extended = Buffer.concat([original, separator, incoming.subarray(common)]);
  // A header-only fork can end at an ordinal omitted from its portable copy.
  // Verify the new suffix does not reuse that ordinal on the original file.
  if (original.indexOf(10) === original.length - 1) splitRollout(extended, threadId);
  return extended;
}

function rolloutChanged(file: string, before: Stats): boolean {
  const now = lstatSync(file);
  return now.ino !== before.ino || now.dev !== before.dev || now.size !== before.size || now.ctimeMs !== before.ctimeMs;
}

export async function publishCodexRollout(
  targetPath: string,
  content: Buffer | ((staging: string) => Promise<void>),
  before: Stats | null,
  source?: { file: string; stat: Stats },
): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  // A sibling first, then rename: a CLI that starts meanwhile never reads half a file.
  const staging = `${targetPath}.ade-move-${randomUUID()}`;
  try {
    if (typeof content === "function") await content(staging);
    else await fs.writeFile(staging, content, { flag: "wx", mode: 0o600 });
    // Flattening the parents or encoding an archive can take long enough
    // for another turn to finish on the source account.
    if (source && rolloutChanged(source.file, source.stat)) {
      throw new Error("The Codex conversation changed during the switch. Try again.");
    }
    if (!before) {
      // Publish without replacing a file another process created while we staged.
      await fs.link(staging, targetPath);
      return;
    }
    // Another move or the provider may have appended while we compared and
    // staged the incoming history. Do not yield between this check and rename.
    if (rolloutChanged(targetPath, before)) {
      throw new Error("the local conversation changed during the move and was kept as it is");
    }
    renameSync(staging, targetPath);
  } finally {
    await fs.rm(staging, { force: true });
  }
}

/** A capsule from an older sender may still name a parent on that computer. */
export function standaloneCodexRollout(content: Buffer, id: string) {
  const split = splitRollout(content, id);
  if (split.header.payload.history_base) throw incomplete();
  return split;
}

/**
 * A Codex rollout with its recorded working folder set to `targetCwd`: the
 * `session_meta` header and each `turn_context` record carry the folder the
 * thread ran in, and a resumed CLI or chat runs in its destination lane. Other
 * records retain their content.
 */
export function rewriteCodexRolloutCwd(content: Buffer, targetCwd: string): Buffer {
  const raw = content.toString("utf8");
  const lines = raw.split(/\r?\n/);
  const hadTrailingNewline = /\r?\n$/.test(raw);
  if (hadTrailingNewline) lines.pop();
  const rewritten = lines.map((line) => {
    if (!line.includes("\"cwd\"")) return line;
    try {
      const record = JSON.parse(line) as { type?: unknown; payload?: unknown };
      if (
        (record.type === "session_meta" || record.type === "turn_context")
        && record.payload
        && typeof record.payload === "object"
        && typeof (record.payload as { cwd?: unknown }).cwd === "string"
      ) {
        return JSON.stringify({ ...record, payload: { ...(record.payload as object), cwd: targetCwd } });
      }
    } catch {
      // Not JSON: keep it as it is; Codex reads its own rollouts tolerantly.
    }
    return line;
  });
  return Buffer.from(`${rewritten.join("\n")}${hadTrailingNewline ? "\n" : ""}`, "utf8");
}

/**
 * Codex paginated forks refer back to the parent's file on every restart.
 * Give the independent copy a fresh identity in the selected account. Never
 * install or replace the source id, even if this computer has an older copy.
 */
export async function installPaginatedCodexFork(
  rollout: ReturnType<typeof standaloneCodexRollout>,
  home: string,
  cwd: string,
  sourceId: string,
  confirm: (threadId: string) => Promise<void>,
): Promise<string> {
  const now = new Date();
  // Codex and DAEX use the timestamp of a UUIDv7 to find the rollout's day.
  const ms = now.getTime().toString(16).padStart(12, "0");
  const id = ms.slice(0, 8) + "-" + ms.slice(8) + "-7" + randomUUID().slice(15);
  const { header, records } = rollout;
  Object.assign(header.payload, { id, session_id: id, forked_from_id: sourceId, cwd });
  if (header.payload.sessionId) header.payload.sessionId = id;
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = [String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate())];
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(pad).join("-");
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  let dir = await fs.realpath(home);
  for (const component of ["sessions", ...date]) {
    const child = path.join(dir, component);
    await fs.mkdir(child, { recursive: true, mode: 0o700 });
    const actual = await fs.realpath(child);
    // Keep the filesystem's casing, but never follow a link into another home.
    if (actual !== child && (path.dirname(actual) !== dir || !(await fs.lstat(child)).isDirectory())) throw incomplete();
    dir = actual;
  }
  const file = path.join(dir, "rollout-" + date.join("-") + "T" + time + "-" + id + ".jsonl");
  const staging = file + ".import";
  const copy = Buffer.concat([Buffer.from(JSON.stringify(header) + "\n"), rewriteCodexRolloutCwd(records, cwd)]);
  const handle = await fs.open(staging, "wx", 0o600);
  try {
    await handle.writeFile(copy);
    await handle.sync();
    await fs.link(staging, file);
    try {
      if (process.platform !== "win32") {
        // Some filesystems do not support syncing directories.
        const directory = await fs.open(dir, "r").catch(() => null);
        if (directory) {
          try { await directory.sync().catch(() => {}); } finally { await directory.close(); }
        }
      }
      await confirm(id);
    } catch (error) {
      const written = await handle.stat();
      const actual = await fs.lstat(file).catch(() => null);
      if (actual && actual.dev === written.dev && actual.ino === written.ino && actual.size === copy.length) {
        await fs.unlink(file);
      }
      throw error;
    }
  } finally {
    await handle.close();
    await fs.rm(staging, { force: true });
  }
  return id;
}
