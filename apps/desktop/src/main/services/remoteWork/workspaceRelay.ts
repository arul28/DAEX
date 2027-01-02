import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isAtOwnPlace } from "../../../shared/adeDirNames";
import {
  WORKSPACE_CHUNK_BYTES, type WorkspaceChange, type WorkspaceDelta, type WorkspaceEntry,
  type WorkspacePeer, type WorkspaceRead, type WorkspaceScanOptions,
} from "../../../shared/types/workspaceSync";
const SCAN_PAGE_BYTES = 1024 * 1024;
const MAX_SCANS = 4;
const SCAN_TTL_MS = 2 * 60_000;
const STAGE_TTL_MS = 10 * 60_000;
const STAGE_PRUNE_MS = 30_000;
const INLINE_FILE_BYTES = 64 * 1024;
const READ_BATCH_FILES = 128;
const READ_BATCH_BYTES = 512 * 1024;
// Requests and replies stay well below the 12 MiB RPC JSON ceiling.
const APPLY_BATCH_BYTES = 2 * 1024 * 1024;
const APPLY_BATCH_CHANGES = 1024;
const HEX64 = /^[0-9a-f]{64}$/;
const SCAN_TOKEN = /^[0-9a-f]{32}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const NOFOLLOW = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
type StageProvider = { kind: "inline"; bytes: Buffer } | { kind: "stage"; file: string; size: number };
type ScanRecord = { dir: string; cursor: string; reset: boolean; pages: number; expiresAt: number };
type Page = { entries: WorkspaceEntry[]; deleted: string[]; excluded?: string[]; offset: number; done: boolean };
const rec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const obj = (v: unknown, message: string): Record<string, unknown> => { if (!rec(v)) throw new Error(message); return v; };
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
function intField(value: unknown, name: string, max?: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || (max !== undefined && value > max)) {
    throw new Error(`Invalid workspace ${name}.`);
  }
  return value;
}
function decodeBase64(value: unknown): Buffer { if (typeof value !== "string" || value.length % 4 !== 0 || !BASE64.test(value)) throw new Error("Invalid workspace bytes."); return Buffer.from(value, "base64"); }
function stageReply(reply: unknown): { size: number } {
  const value = obj(reply, "Invalid workspace staging reply.");
  if (typeof value.size !== "number" || !Number.isSafeInteger(value.size) || value.size < 0) throw new Error("Invalid workspace staging reply.");
  return { size: value.size };
}
function applyReply(reply: unknown): { applied: string[]; stale: string[] } {
  const value = obj(reply, "Invalid workspace apply reply.");
  const strings = (list: unknown): list is string[] => Array.isArray(list) && list.every((v) => typeof v === "string");
  if (!strings(value.applied) || !strings(value.stale)) throw new Error("Invalid workspace apply reply.");
  return value as { applied: string[]; stale: string[] };
}
async function ioAll(fd: fs.promises.FileHandle, data: Buffer, position: number, write: boolean): Promise<void> {
  for (let done = 0; done < data.length;) {
    const result = write
      ? await fd.write(data, done, data.length - done, position + done)
      : await fd.read(data, done, data.length - done, position + done);
    const moved = "bytesWritten" in result ? result.bytesWritten : result.bytesRead;
    if (moved <= 0) throw new Error("Workspace file I/O stopped early.");
    done += moved;
  }
}
function readPage(dir: string, index: number, pages: number): Page {
  if (index < 0 || index >= pages) throw new Error("Invalid workspace scan page offset.");
  const raw = obj(JSON.parse(fs.readFileSync(path.join(dir, `${index}.json`), "utf8")), "Unreadable workspace scan page.");
  if (!Array.isArray(raw.entries) || !Array.isArray(raw.deleted)) throw new Error("Unreadable workspace scan page.");
  const excluded = Array.isArray(raw.excluded) ? (raw.excluded as string[]) : [];
  return {
    entries: raw.entries as WorkspaceEntry[],
    deleted: raw.deleted as string[],
    ...(excluded.length > 0 ? { excluded } : {}),
    offset: index + 1,
    done: index + 1 >= pages,
  };
}
export function createWorkspaceRelayHost(peer: WorkspacePeer, stateDir: string, trustedRoot?: string): {
  handle(request: Record<string, unknown>): Promise<unknown>;
  close(): void;
} {
  if (!peer || typeof peer.scan !== "function" || typeof peer.read !== "function" || typeof peer.apply !== "function") throw new Error("A workspace peer is required.");
  if (typeof stateDir !== "string" || !stateDir) throw new Error("A workspace state directory is required.");
  const ownerRoot = path.resolve(trustedRoot ?? stateDir);
  const relayDir = path.join(path.resolve(stateDir), "workspace-relay");
  const scanDir = path.join(relayDir, "scans");
  const stageDir = path.join(relayDir, "stage");
  const safeRmDir = (target: string): void => {
    if (isAtOwnPlace(ownerRoot, target)) fs.rmSync(target, { recursive: true, force: true });
  };
  safeRmDir(scanDir);
  fs.mkdirSync(scanDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const scans = new Map<string, ScanRecord>();
  const stageUse = new Map<string, number>();
  let closed = false, lastPrune = 0;
  const stageFile = (raw: unknown): string => {
    if (typeof raw !== "string" || !HEX64.test(raw)) throw new Error("Invalid workspace stage id.");
    return path.join(stageDir, `${raw}.part`);
  };
  const deleteStage = async (id: string): Promise<void> => {
    try { await fs.promises.unlink(stageFile(id)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  };
  const dropScan = (token: string): void => {
    const record = scans.get(token);
    if (!record) return;
    scans.delete(token);
    safeRmDir(record.dir);
  };
  function prune(now: number): void {
    for (const [token, record] of scans) if (record.expiresAt <= now) dropScan(token);
    if (now - lastPrune < STAGE_PRUNE_MS) return;
    lastPrune = now;
    if (!isAtOwnPlace(ownerRoot, stageDir)) return;
    let names: fs.Dirent[];
    try { names = fs.readdirSync(stageDir, { withFileTypes: true }); } catch { return; }
    for (const dirent of names) {
      if (!dirent.isFile() || !/^[0-9a-f]{64}\.part$/.test(dirent.name) || stageUse.has(dirent.name.slice(0, 64))) continue;
      const file = path.join(stageDir, dirent.name);
      try { const stat = fs.lstatSync(file); if (stat.isFile() && now - stat.mtimeMs > STAGE_TTL_MS) fs.unlinkSync(file); } catch { /* raced */ }
    }
  }
  function writePages(token: string, delta: WorkspaceDelta): ScanRecord {
    const dir = path.join(scanDir, token);
    fs.mkdirSync(dir, { mode: 0o700 });
    let entries: WorkspaceEntry[] = [], deleted: string[] = [], excluded: string[] = [], bytes = 0, pages = 0;
    const flush = (): void => {
      if (entries.length === 0 && deleted.length === 0 && excluded.length === 0) return;
      fs.writeFileSync(
        path.join(dir, `${pages}.json`),
        JSON.stringify({ entries, deleted, ...(excluded.length > 0 ? { excluded } : {}) }),
        { mode: 0o600 },
      );
      pages += 1; entries = []; deleted = []; excluded = []; bytes = 0;
    };
    for (const entry of delta.entries) {
      const size = Buffer.byteLength(JSON.stringify(entry), "utf8");
      if ((entries.length || deleted.length || excluded.length) && bytes + size > SCAN_PAGE_BYTES) flush();
      entries.push(entry); bytes += size + 1;
    }
    for (const name of delta.deleted) {
      const size = Buffer.byteLength(JSON.stringify(name), "utf8");
      if ((entries.length || deleted.length || excluded.length) && bytes + size > SCAN_PAGE_BYTES) flush();
      deleted.push(name); bytes += size + 1;
    }
    for (const name of delta.excluded ?? []) {
      const size = Buffer.byteLength(JSON.stringify(name), "utf8");
      if ((entries.length || deleted.length || excluded.length) && bytes + size > SCAN_PAGE_BYTES) flush();
      excluded.push(name); bytes += size + 1;
    }
    flush();
    return { dir, cursor: delta.cursor, reset: delta.reset, pages, expiresAt: Date.now() + SCAN_TTL_MS };
  }
  async function handleScan(since: unknown, fresh: unknown): Promise<unknown> {
    if (since !== undefined && typeof since !== "string") throw new Error("Invalid workspace scan cursor.");
    if (fresh !== undefined && typeof fresh !== "boolean") throw new Error("Invalid workspace scan fresh flag.");
    const delta = await peer.scan(since, fresh === true ? { fresh: true } : undefined);
    if (!Array.isArray(delta.entries) || !Array.isArray(delta.deleted) || typeof delta.cursor !== "string" || typeof delta.reset !== "boolean") {
      throw new Error("The workspace peer returned an invalid inventory.");
    }
    // A one-page scan never needs a continuation. In particular, background
    // polls must not write to disk or evict an in-flight checkout's pages.
    const token = randomBytes(16).toString("hex");
    const count = delta.entries.length + delta.deleted.length + (delta.excluded?.length ?? 0);
    if (count === 0 || (count <= 1024 && Buffer.byteLength(JSON.stringify(delta)) < SCAN_PAGE_BYTES - 128)) {
      return { ...delta, readBatch: true, token, offset: 1, done: true };
    }
    while (scans.size >= MAX_SCANS) {
      const oldest = scans.keys().next().value;
      if (oldest === undefined) break;
      dropScan(oldest);
    }
    let record: ScanRecord;
    try { record = writePages(token, delta); } catch (error) {
      safeRmDir(path.join(scanDir, token));
      throw error;
    }
    scans.set(token, record);
    return { readBatch: true, token, cursor: record.cursor, reset: record.reset, ...readPage(record.dir, 0, record.pages) };
  }
  async function handleScanPage(tokenRaw: unknown, offsetRaw: unknown): Promise<unknown> {
    if (typeof tokenRaw !== "string" || !SCAN_TOKEN.test(tokenRaw)) throw new Error("Invalid workspace scan token.");
    const record = scans.get(tokenRaw);
    if (!record) throw new Error("The workspace scan has expired.");
    scans.delete(tokenRaw);
    record.expiresAt = Date.now() + SCAN_TTL_MS;
    scans.set(tokenRaw, record);
    return readPage(record.dir, intField(offsetRaw, "scan page offset"), record.pages);
  }
  async function handleRead(request: Record<string, unknown>): Promise<{ data: string }> {
    const entry = obj(request.entry, "A workspace entry is required.");
    if (typeof entry.path !== "string") throw new Error("A workspace entry is required.");
    const offset = intField(request.offset, "offset");
    const length = intField(request.length, "length", WORKSPACE_CHUNK_BYTES);
    const bytes = await peer.read(entry as unknown as WorkspaceEntry, offset, length);
    if (!Buffer.isBuffer(bytes) || bytes.length > WORKSPACE_CHUNK_BYTES) throw new Error("Invalid workspace chunk.");
    return { data: bytes.toString("base64") };
  }
  async function handleReadBatch(raw: unknown): Promise<{ chunks: string[] }> {
    if (!Array.isArray(raw) || !raw.length || raw.length > READ_BATCH_FILES) {
      throw new Error("Invalid workspace read batch.");
    }
    let total = 0;
    const entries = raw.map((item) => {
      const entry = obj(item, "A workspace entry is required.");
      const length = intField(entry.size, "file size", INLINE_FILE_BYTES);
      total += length;
      if (total > READ_BATCH_BYTES) throw new Error("Workspace read batch is too large.");
      return { entry, length };
    });
    const data: string[] = [];
    for (const { entry, length } of entries) {
      // Preserve the peer's path, policy and filesystem checks for every read.
      const part = await handleRead({ entry, offset: 0, length });
      data.push(part.data);
    }
    // Machine actions unwrap object-shaped structured content.
    return { chunks: data };
  }
  async function handleStageStat(idRaw: unknown): Promise<unknown> {
    const file = stageFile(idRaw);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Invalid staged workspace file.");
      return { size: stat.size };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { size: 0 };
      throw error;
    }
  }
  async function handleStage(request: Record<string, unknown>): Promise<unknown> {
    const file = stageFile(request.id);
    const offset = intField(request.offset, "stage offset");
    const data = decodeBase64(request.data);
    if (data.length === 0 || data.length > WORKSPACE_CHUNK_BYTES) throw new Error("Invalid workspace chunk size.");
    const fd = await fs.promises.open(file, fs.constants.O_RDWR | fs.constants.O_CREAT | NOFOLLOW, 0o600);
    try {
      const stat = await fd.stat();
      if (!stat.isFile()) throw new Error("Invalid staged workspace file.");
      const size = stat.size;
      if (offset > size && offset > 0) throw new Error("Workspace staging request has a gap.");
      const end = offset + data.length;
      if (offset === 0) {
        await fd.truncate(0);
        await ioAll(fd, data, 0, true);
      } else if (offset < size) {
        const overlap = Math.min(size, end) - offset;
        const existing = Buffer.allocUnsafe(overlap);
        await ioAll(fd, existing, offset, false);
        if (!existing.equals(data.subarray(0, overlap))) throw new Error("Workspace staging chunk conflicts.");
        if (end > size) await ioAll(fd, data.subarray(size - offset), size, true);
        else return { size };
      } else {
        await ioAll(fd, data, offset, true);
      }
      return { size: end };
    } finally {
      await fd.close().catch(() => undefined);
    }
  }
  async function handleApply(request: Record<string, unknown>): Promise<unknown> {
    if (!Array.isArray(request.changes)) throw new Error("Workspace changes are required.");
    const changes = request.changes as WorkspaceChange[];
    const resources = request.bytes ?? [];
    if (!Array.isArray(resources)) throw new Error("Workspace byte resources must be an array.");
    const providers = new Map<string, StageProvider>();
    const stagedIds = new Set<string>();
    const nextByPath = new Map<string, WorkspaceEntry>();
    for (const change of changes) {
      if (!rec(change) || typeof change.path !== "string" || !rec(change.next)) continue;
      const next = change.next as unknown as WorkspaceEntry;
      if ((next.kind === "file" || next.kind === "executable") && typeof next.path === "string") nextByPath.set(change.path, next);
    }
    for (const raw of resources) {
      const resource = obj(raw, "Invalid workspace byte resource.");
      if (typeof resource.path !== "string" || providers.has(resource.path)) throw new Error("Invalid workspace byte resource.");
      const next = nextByPath.get(resource.path);
      if (!next) throw new Error("Unexpected workspace byte resource.");
      if (typeof resource.id === "string") {
        if (typeof next.sha256 !== "string" || !HEX64.test(resource.id) || resource.id !== next.sha256.toLowerCase()) throw new Error("Staged workspace data does not match.");
        const file = stageFile(resource.id);
        let stat: fs.Stats;
        try { stat = fs.lstatSync(file); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("The staged workspace file is missing.");
          throw error;
        }
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== next.size) {
          await deleteStage(resource.id).catch(() => undefined);
          throw new Error("The staged workspace file does not match the entry.");
        }
        providers.set(resource.path, { kind: "stage", file, size: stat.size });
        stagedIds.add(resource.id);
      } else {
        const bytes = decodeBase64(resource.data);
        if (bytes.length !== next.size) throw new Error("Inline workspace file has the wrong size.");
        providers.set(resource.path, { kind: "inline", bytes });
      }
    }
    for (const path of nextByPath.keys()) if (!providers.has(path)) throw new Error(`Missing workspace bytes for ${path}.`);
    for (const id of stagedIds) stageUse.set(id, (stageUse.get(id) ?? 0) + 1);
    const handles = new Map<string, fs.promises.FileHandle>();
    let failure: unknown;
    try {
      const read = async (entry: WorkspaceEntry, offset: number, length: number): Promise<Buffer> => {
        if (!entry || typeof entry.path !== "string" || !Number.isSafeInteger(offset) || offset < 0
          || !Number.isSafeInteger(length) || length < 0 || length > WORKSPACE_CHUNK_BYTES) throw new Error("Invalid workspace read request.");
        const provider = providers.get(entry.path);
        if (!provider) throw new Error(`No workspace bytes were provided for ${entry.path}.`);
        if (provider.kind === "inline") {
          if (offset + length > provider.bytes.length) throw new Error("Workspace read is out of range.");
          return provider.bytes.subarray(offset, offset + length);
        }
        if (offset + length > provider.size) throw new Error("Workspace read is out of range.");
        let handle = handles.get(provider.file);
        if (!handle) { handle = await fs.promises.open(provider.file, fs.constants.O_RDONLY | NOFOLLOW); handles.set(provider.file, handle); }
        const buffer = Buffer.allocUnsafe(length);
        if (length > 0) await ioAll(handle, buffer, offset, false);
        return buffer;
      };
      const result = obj(await peer.apply(changes, read), "Invalid workspace apply result.");
      if (!Array.isArray(result.applied) || !Array.isArray(result.stale)) throw new Error("Invalid workspace apply result.");
      return { applied: result.applied, stale: result.stale };
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      for (const handle of handles.values()) await handle.close().catch(() => undefined);
      for (const id of stagedIds) {
        const remaining = (stageUse.get(id) ?? 1) - 1;
        if (remaining <= 0) stageUse.delete(id); else stageUse.set(id, remaining);
      }
      const code = rec(failure) && typeof failure.code === "string" ? failure.code : "";
      if (code === "hash_mismatch" || code === "size_mismatch") {
        for (const id of stagedIds) if (!stageUse.has(id)) await deleteStage(id).catch(() => undefined);
      }
    }
  }
  async function handleRelease(idsRaw: unknown): Promise<unknown> {
    if (!Array.isArray(idsRaw) || idsRaw.length > APPLY_BATCH_CHANGES * 2) throw new Error("Invalid workspace release request.");
    let released = 0;
    for (const raw of idsRaw) {
      if (typeof raw !== "string" || !HEX64.test(raw)) throw new Error("Invalid workspace stage id.");
      if (stageUse.has(raw)) continue;
      await deleteStage(raw);
      released += 1;
    }
    return { released };
  }
  async function handle(request: Record<string, unknown>): Promise<unknown> {
    if (closed) throw new Error("The workspace relay host is closed.");
    if (!rec(request)) throw new Error("A workspace relay request is required.");
    prune(Date.now());
    switch (request.type) {
      case "scan": return handleScan(request.since, request.fresh);
      case "scanPage": return handleScanPage(request.token, request.offset);
      case "read": return handleRead(request);
      case "readBatch": return handleReadBatch(request.entries);
      case "stageStat": return handleStageStat(request.id);
      case "stage": return handleStage(request);
      case "apply": return handleApply(request);
      case "release": return handleRelease(request.ids);
      default: throw new Error("Unsupported workspace relay request.");
    }
  }
  function close(): void {
    if (closed) return;
    closed = true;
    for (const token of [...scans.keys()]) dropScan(token);
    try { safeRmDir(relayDir); } catch { /* expiry cleans up */ }
    peer.close();
  }
  prune(Date.now());
  return { handle, close };
}
export function createRemoteWorkspacePeer(call: (request: Record<string, unknown>) => Promise<unknown>): WorkspacePeer {
  if (typeof call !== "function") throw new Error("A workspace relay call function is required.");
  let closed = false;
  let supportsReadBatch = false;
  let applyChain: Promise<void> = Promise.resolve();
  async function invoke<T>(request: Record<string, unknown>, decode: (reply: unknown) => T): Promise<T> {
    let last: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (closed) throw new Error("The remote workspace peer is closed.");
      let reply: unknown;
      try { reply = await call(request); } catch (error) {
        const code = (error as { code?: unknown })?.code;
        const transport = typeof code === "string"
          ? ["ECONNRESET", "ETIMEDOUT", "EPIPE", "EHOSTUNREACH"].includes(code)
          : error instanceof Error && /(?:connection|link|reply|network|timeout|timed out|socket|disconnected)/i.test(error.message);
        if (!transport) throw error;
        last = error;
        if (attempt < 2) await wait(20 * 2 ** attempt);
        continue;
      }
      return decode(reply);
    }
    throw last;
  }
  async function stageLarge(entry: WorkspaceEntry, read: WorkspaceRead, id: string, staged: Set<string>): Promise<void> {
    if (staged.has(id)) return;
    let size = (await invoke({ type: "stageStat", id }, stageReply)).size;
    if (size > entry.size) size = 0;
    while (size < entry.size) {
      const want = Math.min(WORKSPACE_CHUNK_BYTES, entry.size - size);
      const part = await read(entry, size, want);
      if (!Buffer.isBuffer(part) || part.length !== want) throw new Error(`Wrong byte count reading ${entry.path}.`);
      const reply = await invoke({ type: "stage", id, offset: size, data: part.toString("base64") }, stageReply);
      if (reply.size !== size + want) throw new Error("Workspace staging did not advance.");
      size = reply.size;
    }
    staged.add(id);
  }
  async function scan(since?: string, options?: WorkspaceScanOptions): Promise<WorkspaceDelta> {
    if (since !== undefined && typeof since !== "string") throw new Error("Invalid workspace scan cursor.");
    const fresh = options?.fresh === true;
    let last: unknown;
    for (let pass = 0; pass < 2; pass += 1) {
      try {
        const entries: WorkspaceEntry[] = [], deleted: string[] = [], excluded: string[] = [];
        let cursor = "", token: string | null = null, offset = 0, reset = false;
        for (;;) {
          const reply = await invoke(
            token === null
              ? { type: "scan", ...(since !== undefined ? { since } : {}), ...(fresh ? { fresh: true } : {}) }
              : { type: "scanPage", token, offset },
            (value) => {
              const page = obj(value, "Invalid workspace scan reply.");
              const pageExcluded = page.excluded === undefined ? [] : Array.isArray(page.excluded) ? (page.excluded as string[]) : null;
              if (!Array.isArray(page.entries) || !Array.isArray(page.deleted) || pageExcluded === null
                || page.offset !== offset + 1 || typeof page.done !== "boolean"
                || (!page.done && !page.entries.length && !page.deleted.length && !pageExcluded.length)) {
                throw new Error("Invalid workspace scan page.");
              }
              if (token === null) {
                if (typeof page.token !== "string" || !SCAN_TOKEN.test(page.token)
                  || typeof page.cursor !== "string" || typeof page.reset !== "boolean") throw new Error("Invalid workspace scan reply.");
                supportsReadBatch = page.readBatch === true;
                token = page.token; cursor = page.cursor; reset = page.reset;
              }
              return { entries: page.entries as WorkspaceEntry[], deleted: page.deleted as string[], excluded: pageExcluded, done: page.done };
            },
          );
          for (const entry of reply.entries) entries.push(entry);
          for (const name of reply.deleted) deleted.push(name);
          for (const name of reply.excluded) excluded.push(name);
          offset += 1;
          if (reply.done) return { cursor, reset, entries, deleted, ...(excluded.length > 0 ? { excluded } : {}) };
        }
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("workspace scan has expired")) throw error;
        last = error;
      }
    }
    throw last;
  }
  async function read(entry: WorkspaceEntry, offset: number, length: number): Promise<Buffer> {
    if (!entry || typeof entry.path !== "string") throw new Error("A workspace entry is required.");
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("A non-negative integer offset is required.");
    if (!Number.isSafeInteger(length) || length < 0) throw new Error("A non-negative integer length is required.");
    const chunks: Buffer[] = [];
    let done = 0;
    do {
      const want = Math.min(length - done, WORKSPACE_CHUNK_BYTES);
      const chunk = await invoke({ type: "read", entry, offset: offset + done, length: want }, (reply) => {
        const page = obj(reply, "Invalid workspace read reply.");
        const bytes = decodeBase64(page.data);
        if (bytes.length !== want) throw new Error("Workspace chunk has the wrong length.");
        return bytes;
      });
      chunks.push(chunk);
      done += want;
      if (want === 0) break;
    } while (done < length);
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, length);
  }
  // Read at most one batch ahead. Entries come from the pull list, never
  // the entire scan (which can include private, conflicting or unchanged files).
  function readerForChanges(changes: readonly WorkspaceChange[]): WorkspaceRead {
    if (!supportsReadBatch || changes.length < 2) return read;
    const entries: WorkspaceEntry[] = [];
    const positions = new Map<string, number>();
    for (const { next } of changes) {
      if (!next || next.kind === "symlink" || !next.size || next.size > INLINE_FILE_BYTES) continue;
      positions.set(next.path, entries.length);
      entries.push(next);
    }
    if (entries.length < 2) return read;
    let cache = new Map<string, Buffer>();
    return async (entry, offset, length) => {
      const start = positions.get(entry.path);
      if (start === undefined || offset !== 0 || length !== entry.size || entries[start]?.sha256 !== entry.sha256) {
        return read(entry, offset, length);
      }
      const cached = cache.get(entry.path);
      if (cached) return cached;
      let end = start, bytes = 0, metadata = 0;
      while (end < entries.length && end - start < READ_BATCH_FILES) {
        const next = entries[end]!;
        bytes += next.size;
        metadata += Buffer.byteLength(JSON.stringify(next)) + 1;
        if (bytes > READ_BATCH_BYTES || metadata > READ_BATCH_BYTES) break;
        end++;
      }
      if (end - start < 2) return read(entry, offset, length);
      const batch = entries.slice(start, end);
      cache = await invoke({ type: "readBatch", entries: batch }, (reply) => {
        const { chunks } = obj(reply, "Invalid workspace read batch reply.");
        if (!Array.isArray(chunks) || chunks.length !== batch.length) throw new Error("Invalid workspace read batch reply.");
        const files = new Map<string, Buffer>();
        for (const [index, file] of batch.entries()) {
          const data = decodeBase64(chunks[index]);
          if (data.length !== file.size) throw new Error("Workspace batch file has the wrong length.");
          files.set(file.path, data);
        }
        return files;
      });
      return cache.get(entry.path)!;
    };
  }
  async function apply(changes: readonly WorkspaceChange[], localRead: WorkspaceRead): Promise<{ applied: string[]; stale: string[] }> {
    if (!Array.isArray(changes)) throw new Error("Workspace changes must be an array.");
    const run = async (): Promise<{ applied: string[]; stale: string[] }> => {
      if (closed) throw new Error("The remote workspace peer is closed.");
      const applied: string[] = [], stale: string[] = [], staged = new Set<string>();
      let batchChanges: WorkspaceChange[] = [], batchBytes: Record<string, unknown>[] = [], batchCost = 0;
      const cost = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");
      const send = async (): Promise<void> => {
        if (batchChanges.length === 0) return;
        const reply = await invoke({ type: "apply", changes: batchChanges, bytes: batchBytes }, applyReply);
        applied.push(...reply.applied);
        stale.push(...reply.stale);
        batchChanges = []; batchBytes = []; batchCost = 0;
      };
      // Remove old spellings before writes even across page boundaries.
      const ordered = [...changes].sort((a, b) => Number(!!a.next) - Number(!!b.next));
      for (const change of ordered) {
        const next = change.next;
        let resource: Record<string, unknown> | null = null, extra = 0;
        if (next && next.kind !== "symlink") {
          if (next.size <= INLINE_FILE_BYTES) {
            const bytes = await localRead(next, 0, next.size);
            if (!Buffer.isBuffer(bytes) || bytes.length !== next.size) throw new Error(`Wrong byte count reading ${next.path}.`);
            const data = bytes.toString("base64");
            resource = { path: next.path, data };
            extra = data.length + next.path.length + 32;
          } else {
            const id = next.sha256.toLowerCase();
            await stageLarge(next, localRead, id, staged);
            resource = { path: next.path, id };
            extra = id.length + next.path.length + 32;
          }
        }
        const changeCost = cost(change) + extra;
        if (batchChanges.length > 0
          && (batchChanges.length >= APPLY_BATCH_CHANGES || batchCost + changeCost > APPLY_BATCH_BYTES)) await send();
        batchChanges.push(change);
        if (resource) batchBytes.push(resource);
        batchCost += changeCost;
      }
      await send();
      const ids = [...staged];
      for (let i = 0; i < ids.length; i += APPLY_BATCH_CHANGES) {
        await invoke({ type: "release", ids: ids.slice(i, i + APPLY_BATCH_CHANGES) }, () => undefined).catch(() => undefined);
      }
      return { applied, stale };
    };
    const queued = applyChain.then(run, run);
    applyChain = queued.then(() => undefined, () => undefined);
    return queued;
  }
  return { scan, read, readerForChanges, apply, close() { closed = true; } };
}
