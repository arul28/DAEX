import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_API_CREDENTIAL_ID } from "../../../shared/types/apiCredentials";
import { getMachineMainLogger } from "../logging/machineLogger";
import { ensurePrivateDirectory } from "../shared/trustedWindowsTools";
import { withTimeout } from "../shared/withTimeout";
import { loadNodeSqlite } from "../projects/readOnlySqlite";
import { isAgentConversationId } from "../../../shared/types/teamBoard";

// Neither a caller-supplied path nor a provider conversation id can name the
// directory removed on delete. Reject junctions as well as POSIX symlinks.
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function managedHome(machineDir: string, sessionId: string): string {
  return checkedHome(machineDir, digest(sessionId));
}

function checkedHome(machineDir: string, hash: string): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("Invalid Antigravity chat directory.");
  const homes = path.join(machineDir, "provider-homes");
  const root = path.join(homes, "antigravity");
  const home = path.join(root, hash);
  for (const dir of [homes, root, home, path.join(home, "antigravity-cli")]) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error("Unsafe Antigravity chat directory.");
  }
  return home;
}

export function antigravityKeyHome(machineDir: string, sessionId: string, credentialId?: string | null): string | undefined {
  return credentialId === DEFAULT_API_CREDENTIAL_ID ? managedHome(machineDir, sessionId) : undefined;
}

export function antigravityChatCliDir(machineDir: string, sessionId: string, credentialId?: string | null): string | undefined {
  const home = antigravityKeyHome(machineDir, sessionId, credentialId);
  return home && path.join(home, "antigravity-cli");
}

// Multiple projects share this machine root. Only a project that tagged a
// home can infer its chat is gone from the absence of a local database row.
function ownerMarker(projectRoot: string): string {
  return ".daex-project-" + digest(path.resolve(projectRoot));
}

export function prepareAntigravityChatHome(machineDir: string, sessionId: string, projectRoot: string): string {
  const home = managedHome(machineDir, sessionId);
  ensurePrivateDirectory(home);
  const marker = path.join(home, ownerMarker(projectRoot));
  if (!fs.lstatSync(marker, { throwIfNoEntry: false })) {
    fs.writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
  }
  return home;
}

// The pool can release a session before its process exits. Track all processes
// for a private home, including one being replaced or still opening.
const exits = new Map<string, Set<Promise<unknown>>>();
export function trackAntigravityExit(cliDir: string, exit: Promise<unknown>): void {
  const home = path.dirname(cliDir);
  const pending = exits.get(home) ?? new Set();
  exits.set(home, pending);
  pending.add(exit);
  void exit.then(() => {
    pending.delete(exit);
    if (!pending.size) exits.delete(home);
  });
}

// A recursive delete of the whole home can unlink the project marker before
// hitting a locked database. Keep the marker so a later sweep can retry.
async function removeCheckedHome(machineDir: string, hash: string): Promise<void> {
  const home = checkedHome(machineDir, hash);
  const options = { force: true, recursive: true, maxRetries: 3 };
  await fs.promises.rm(path.join(home, "antigravity-cli"), options);
  if (exits.has(home)) throw new Error("Antigravity reopened the chat directory.");
  await fs.promises.rm(checkedHome(machineDir, hash), options);
}

export async function removeAntigravityChatHome(machineDir: string, sessionId: string): Promise<void> {
  const home = managedHome(machineDir, sessionId);
  const pending = exits.get(home);
  if (pending) {
    await withTimeout(Promise.all(pending), 3000);
    // A hung or newly opened writer is left for a later sweep.
    if (exits.has(home)) throw new Error("Antigravity is still using the chat directory.");
  }
  await removeCheckedHome(machineDir, digest(sessionId));
}

export async function sweepAntigravityChatHomes(
  machineDir: string, projectRoot: string, sessionIds: () => Iterable<string>,
): Promise<void> {
  const root = path.join(machineDir, "provider-homes", "antigravity");
  for (const dir of [path.dirname(root), root]) {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  }
  const marker = ownerMarker(projectRoot);
  const candidates = await fs.promises.readdir(root, { withFileTypes: true });
  let live: Set<string> | undefined;
  for (const entry of candidates) {
    if (!entry.isDirectory() || !/^[0-9a-f]{64}$/.test(entry.name)) continue;
    live ??= new Set(Array.from(sessionIds(), digest));
    if (live.has(entry.name)) continue;
    try {
      const home = path.join(root, entry.name);
      if (exits.has(home) || !fs.lstatSync(home, { throwIfNoEntry: false })?.isDirectory()) continue;
      const tag = fs.lstatSync(path.join(home, marker), { throwIfNoEntry: false });
      // Skip fresh directories while a new chat or fork is being published.
      if (!tag?.isFile() || Date.now() - tag.mtimeMs < 60 * 60_000) continue;
      await removeCheckedHome(machineDir, entry.name);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const reason = code === "EACCES" || code === "EPERM" || code === "EBUSY" ? code : "cleanup_failed";
      getMachineMainLogger().warn("agent_chat.antigravity_home_sweep_entry_failed", { reason });
    }
  }
}

// session/fork writes its new conversation under the parent's --gemini-dir.
// Snapshot the history (including live SQLite WAL contents), never credentials,
// settings or links. The two homes can then be deleted independently.
export async function copyAntigravityForkHistory(machineDir: string, sourceId: string, targetId: string, forkId: string, projectRoot: string): Promise<void> {
  const source = path.join(managedHome(machineDir, sourceId), "antigravity-cli");
  const home = prepareAntigravityChatHome(machineDir, targetId, projectRoot);
  const target = path.join(home, "antigravity-cli");
  if (!isAgentConversationId(forkId) || source === target) throw new Error("Invalid Antigravity fork.");
  const fork = path.join(target, "conversations", forkId + ".db");
  ensurePrivateDirectory(target);
  for (const name of ["conversations", "conversations_precompact", "brain"]) {
    const from = path.join(source, name);
    const to = path.join(target, name);
    if (!fs.lstatSync(from, { throwIfNoEntry: false })?.isDirectory()) continue;
    if (fs.lstatSync(to, { throwIfNoEntry: false })) throw new Error("Antigravity fork already has history.");
    await fs.promises.cp(from, to, {
      recursive: true,
      filter: async (file, destination) => {
        const stat = await fs.promises.lstat(file);
        if (stat.isDirectory()) return true;
        if (!stat.isFile()) return false;
        if (name === "brain") return true;
        if (/\.db-(wal|shm|journal)$/.test(file)) return false;
        if (!file.endsWith(".db")) return true;
        const { DatabaseSync, backup } = loadNodeSqlite();
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          await backup(db, destination);
        } finally {
          db.close();
        }
        return false;
      },
    });
  }
  if (!fs.existsSync(fork)) throw new Error("Antigravity did not save the forked conversation.");
}
