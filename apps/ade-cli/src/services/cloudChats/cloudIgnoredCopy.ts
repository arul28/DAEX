/**
 * The files of a cloud lane that git ignores (`.env`, a small local database),
 * in the lane's saved copy. No push and no commit carries them, so without
 * this they go with the computer.
 *
 * - **What:** every ignored file outside the folders a build or an install
 *   makes again (`ignoredEntryKind`), with its path and mode. A file over
 *   `CLOUD_IGNORED_FILE_MAX_BYTES`, or files over `CLOUD_IGNORED_FILES_MAX_BYTES`
 *   together, are not saved in part: the lane then counts as not saved, and its
 *   computer is kept.
 * - **Where:** an entry of its own beside the lane's backup
 *   (`IGNORED_FILES_ID_PREFIX`), sealed with the account's key like any backup.
 *   Its "bundle" is a gzipped list, not a git bundle, so the files never touch
 *   git's objects. After a delete of the lane it stays with the lane's other
 *   saved work for the 30 days that the delete can be undone.
 * - **Back:** into the lane before its setup runs. A file that is there with
 *   other content stays. A path that git would not ignore on this computer (the
 *   old one had its own exclude list) is excluded here first, so no commit and
 *   no push can pick it up.
 *
 * No path and no content goes into a log, an error or an event: only counts.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  CLOUD_BACKUP_IGNORED_FILES_SENTENCE,
  CLOUD_IGNORED_FILE_MAX_BYTES,
  CLOUD_IGNORED_FILES_MAX_BYTES,
  IGNORED_FILES_ID_PREFIX,
} from "../../../../account-directory/src/cloud/contract";
import { runGit } from "../../../../desktop/src/main/services/git/git";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { ignoredEntryKind } from "../power/cloudIgnoredFiles";

const GIT_TIMEOUT_MS = 60_000;
/** Entries looked at in the folders git ignores whole. More than this is no list of small files. */
const MAX_ENTRIES = 5_000;

type IgnoredFile = { path: string; mode: number; data: string } | { path: string; link: string };

const idOf = (text: string): string => `${IGNORED_FILES_ID_PREFIX}${createHash("sha256").update(text, "utf8").digest("hex").slice(0, 32)}`;
export const ignoredCopyId = (laneId: string): string => idOf(laneId);
/** The project's main folder is a different lane on each computer, so its entry goes by the project. */
export const mainFolderIgnoredCopyId = (projectKey: string | null, rootPath: string): string => idOf(`main\0${projectKey ?? path.resolve(rootPath)}`);

/** Files that can't be in the saved copy: the computer is kept. */
export class IgnoredFilesDontFit extends Error {
  constructor(readonly reason: "ignored_entries" | "ignored_name" | "ignored_file" | "ignored_total" | "ignored_combined") {
    super(CLOUD_BACKUP_IGNORED_FILES_SENTENCE);
    this.name = "IgnoredFilesDontFit";
  }
}

/** The error's code alone: its message names the path. */
const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException | null)?.code ?? "unknown";

async function listTheirs(cwd: string): Promise<string[]> {
  const listed = await runGit(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], { cwd, timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes: 16 * 1024 * 1024 });
  if (listed.exitCode !== 0 || listed.stdoutTruncated) throw new Error(`${BRAND.NAME} couldn't list the files that Git ignores.`);
  const files: string[] = [];
  let looked = 0;
  const next = listed.stdout.split("\0").filter(Boolean);
  for (let entry = next.pop(); entry !== undefined; entry = next.pop()) {
    if (ignoredEntryKind(entry) !== "theirs") continue;
    // A name that isn't UTF-8 can't be asked for by name.
    if ((looked += 1) > MAX_ENTRIES) throw new IgnoredFilesDontFit("ignored_entries");
    if (entry.includes("\uFFFD")) throw new IgnoredFilesDontFit("ignored_name");
    if (!entry.endsWith("/")) {
      files.push(entry);
      continue;
    }
    for (const child of await fs.promises.readdir(path.join(cwd, entry), { withFileTypes: true })) next.push(`${entry}${child.name}${child.isDirectory() ? "/" : ""}`);
  }
  return files.sort();
}

/** The lane's ignored files as one entry, or null with none. `of`: whose they are; the same files of another lane, project or branch are another entry. Throws when they don't fit or can't be read. */
export async function packIgnoredFiles(cwd: string, of: unknown): Promise<{ fingerprint: string; bundle: Buffer; files: number } | null> {
  try {
    const files: IgnoredFile[] = [];
    let total = 0;
    for (const file of await listTheirs(cwd)) {
      const at = path.join(cwd, file);
      const stat = await fs.promises.lstat(at).catch((error: unknown) => {
        // Gone since the list was read.
        if (codeOf(error) === "ENOENT") return null;
        throw error;
      });
      if (stat?.isSymbolicLink()) files.push({ path: file, link: await fs.promises.readlink(at) });
      // A socket or a pipe holds nothing to save.
      if (!stat?.isFile()) continue;
      total += stat.size;
      if (stat.size > CLOUD_IGNORED_FILE_MAX_BYTES) throw new IgnoredFilesDontFit("ignored_file");
      if (total > CLOUD_IGNORED_FILES_MAX_BYTES) throw new IgnoredFilesDontFit("ignored_total");
      files.push({ path: file, mode: stat.mode & 0o777, data: (await fs.promises.readFile(at)).toString("base64") });
    }
    if (files.length === 0) return null;
    const list = JSON.stringify({ v: 1, files });
    return { fingerprint: createHash("sha256").update(JSON.stringify(of)).update(list).digest("hex"), bundle: gzipSync(list), files: files.length };
  } catch (error) {
    if (error instanceof IgnoredFilesDontFit) throw error;
    throw new Error(`${BRAND.NAME} couldn't read the files that Git ignores (${codeOf(error)}).`);
  }
}

function readList(bundle: Buffer): IgnoredFile[] {
  const parsed = JSON.parse(gunzipSync(bundle, { maxOutputLength: 2 * CLOUD_IGNORED_FILES_MAX_BYTES }).toString("utf8")) as { files?: unknown };
  if (!Array.isArray(parsed.files)) throw new Error("no files");
  return parsed.files as IgnoredFile[];
}

/** Where a saved path goes in `root`, or null when it is no plain path below it, or a link is on the way. */
function placeOf(root: string, file: string): string | null {
  const segments = file.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === ".." || segment.includes("\\") || (process.platform === "win32" && segment.includes(":")))
    || ignoredEntryKind(file) !== "theirs") return null;
  // A Mac or Windows disk reads these names as git's or DAEX's own folder too.
  const first = segments[0]!.replace(/[. ]+$/, "").toLowerCase();
  if (first === "git~1" || ignoredEntryKind(`${first}/`) === "not_theirs") return null;
  let at = root;
  for (const segment of segments.slice(0, -1)) {
    at = path.join(at, segment);
    const stat = fs.lstatSync(at, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) return null;
  }
  return path.join(at, segments[segments.length - 1]!);
}

/** Whether the file at `target` is the saved one: the same bytes, or the same link. */
function isSaved(target: string, there: fs.Stats, file: IgnoredFile): boolean {
  if ("link" in file) return there.isSymbolicLink() && fs.readlinkSync(target) === file.link;
  const data = Buffer.from(file.data, "base64");
  return there.isFile() && there.size === data.byteLength && fs.readFileSync(target).equals(data);
}

/** Windows keeps no such mode. */
const hasSavedMode = (there: fs.Stats, file: IgnoredFile): boolean => process.platform === "win32" || !("mode" in file) || (there.mode & 0o777) === file.mode;

/** Puts one file in its place. `replace`: over what a setup wrote there. False when another one stays there. */
function putFile(root: string, file: IgnoredFile, replace: boolean): boolean {
  const target = placeOf(root, file.path);
  if (!target) return false;
  const there = fs.lstatSync(target, { throwIfNoEntry: false });
  if (there) {
    if (isSaved(target, there, file)) {
      if ("mode" in file && !hasSavedMode(there, file)) fs.chmodSync(target, file.mode);
      return true;
    }
    if (!replace || there.isDirectory()) return false;
    fs.rmSync(target);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // `wx`: never through a link, or over a file, that appeared meanwhile.
  if ("mode" in file) {
    fs.writeFileSync(target, Buffer.from(file.data, "base64"), { mode: file.mode, flag: "wx" });
    // The mode of a new file is cut by the process's umask.
    fs.chmodSync(target, file.mode);
  } else if ("link" in file) {
    fs.symlinkSync(file.link, target);
  }
  return true;
}

/** Of `files`, those that git ignores here; null when git can't say. */
async function ignoredHere(cwd: string, files: readonly string[]): Promise<Set<string> | null> {
  const result = await runGit(["check-ignore", "--no-index", "-z", "--stdin"], { cwd, timeoutMs: GIT_TIMEOUT_MS, stdin: files.map((file) => `${file}\0`).join("") });
  // 1: it ignores none of them.
  return result.exitCode === 0 || result.exitCode === 1 ? new Set(result.stdout.split("\0").filter(Boolean)) : null;
}

/** Excludes the files that git would not ignore here, for every worktree of this clone. Throws when it can't: nothing is written then. */
async function excludeHere(cwd: string, files: readonly string[]): Promise<void> {
  const ignored = await ignoredHere(cwd, files);
  const asked = ignored ? files.filter((file) => !ignored.has(file)) : files;
  if (asked.length === 0) return;
  // The exclude list has one path a line.
  if (asked.some((file) => /[\r\n]/.test(file))) throw new Error("not excluded");
  const common = await runGit(["rev-parse", "--git-path", "info/exclude"], { cwd, timeoutMs: GIT_TIMEOUT_MS });
  if (common.exitCode !== 0) throw new Error("no exclude file");
  const exclude = path.resolve(cwd, common.stdout.trim());
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  const before = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
  const lines = asked.map((file) => `/${file.replace(/[\\*?[\] ]/g, "\\$&")}`);
  fs.appendFileSync(exclude, `${before && !before.endsWith("\n") ? "\n" : ""}${lines.join("\n")}\n`);
  const now = await ignoredHere(cwd, asked);
  if (!now || asked.some((file) => !now.has(file))) throw new Error("not excluded");
}

/**
 * Puts the saved files back in `cwd` (the top of a checkout). `left` counts
 * those that another file, or a tracked one, is in the way of; `failed` those
 * that this computer couldn't write (a link on Windows). One of them never
 * stops the others. `atSetupStart` looks at the restored ones as a setup
 * begins, and answers how to write them again over what it made of them: only
 * those that are still as they were saved, never one that was edited since.
 */
export async function restoreIgnoredFiles(cwd: string, bundle: Buffer): Promise<{ files: number; left: number; failed: number; atSetupStart: () => () => void }> {
  try {
    const files = readList(bundle);
    const index = await runGit(["ls-files", "-z", "--cached"], { cwd, timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes: 64 * 1024 * 1024 });
    if (index.exitCode !== 0 || index.stdoutTruncated) throw new Error("no index");
    const tracked = new Set(index.stdout.split("\0"));
    const wanted = files.filter((file) => !tracked.has(file.path) && placeOf(cwd, file.path) !== null);
    if (wanted.length > 0) await excludeHere(cwd, wanted.map((file) => file.path));
    let failed = 0;
    // Two paths from a case-sensitive source can be one file here, even with identical bytes.
    const destinations = new Set<string>();
    const put = wanted.filter((file) => {
      try {
        if (!putFile(cwd, file, false)) return false;
        // Verify the actual contents before the caller can acknowledge the copy.
        const target = placeOf(cwd, file.path);
        const there = target ? fs.lstatSync(target, { throwIfNoEntry: false }) : undefined;
        if (target && there && isSaved(target, there, file) && hasSavedMode(there, file)) {
          const { dev, ino } = fs.lstatSync(target, { bigint: true });
          const id = `${dev}:${ino}`;
          if (destinations.has(id)) return false;
          destinations.add(id);
          return true;
        }
        failed += 1;
        return false;
      } catch {
        failed += 1;
        return false;
      }
    });
    return { files: put.length, left: files.length - put.length - failed, failed, atSetupStart: () => {
      const asSaved = put.filter((file) => {
        const target = placeOf(cwd, file.path);
        const there = target ? fs.lstatSync(target, { throwIfNoEntry: false }) : undefined;
        return target != null && there != null && isSaved(target, there, file) && hasSavedMode(there, file);
      });
      return () => asSaved.forEach((file) => putFile(cwd, file, true));
    } };
  } catch (error) {
    throw new Error(`${BRAND.NAME} couldn't put back the files that Git ignores (${codeOf(error)}).`);
  }
}
