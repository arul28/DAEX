/**
 * What goes up to a cloud iPhone, packed on this machine: a checkout's files
 * (what git tracks or would track, minus build output, dependencies and key
 * files) or one Simulator `.app`, as a `.tar.gz` made with the system's tar;
 * the folder inside it to build; and where a capture or a log may be saved
 * here. `cloudPhoneService.ts` uses these for every provider.
 */

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { resolveTrustedWindowsTool } from "../../../../../ade-cli/src/lib/trustedWindowsTools";
import { isPathInside, pathComparisonKey, pathsEqual } from "../shared/pathCompare";
import { isPathEscapeError, resolvePathWithinRoot } from "../shared/utils";
import { CloudPhoneError, type CloudPhonePacked as Packed } from "./cloudPhoneDriver";
import { ADE_DIR_NAMES } from "../../../shared/adeDirNames";
import { CLOUD_PHONE_NODE_LOCKFILES } from "../../../../../account-directory/src/cloud/contract";
import { ZIP_MODE_DIRECTORY, ZIP_MODE_FILE, ZIP_MODE_SYMLINK, createZipWriter } from "./zipWriter";

const UPLOAD_LIMIT_BYTES = 2 * 1024 ** 3;
/** NoMac's own list of what never goes up (`simulator-use` sync): build output, dependencies, version control, keys. */
const SKIP_DIRS = new Set([".git", ".hg", ".svn", "DerivedData", "build", ".build", "node_modules", "Pods", "xcuserdata", ".swiftpm", ".expo", ".gradle", ...ADE_DIR_NAMES]);
const isSecretFile = (name: string): boolean =>
  (/^\.env(\..+)?$/.test(name) && !/\.(example|sample|template)$/.test(name))
  || /\.(p8|p12|pfx|pem|key|mobileprovision|provisionprofile|keystore|jks)$/i.test(name)
  || /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/.test(name)
  || name === ".netrc";
const skipFile = (name: string): boolean => name === ".DS_Store" || name.endsWith(".xcuserstate") || isSecretFile(name);

function cloudPhoneSkipsPath(relative: string): boolean {
  const parts = relative.split(/[\\/]/);
  const name = parts[parts.length - 1] ?? "";
  return parts.slice(0, -1).some((part) => SKIP_DIRS.has(part)) || SKIP_DIRS.has(name) || skipFile(name);
}


function run(command: string, args: string[], options: { cwd: string; input?: Buffer; env?: NodeJS.ProcessEnv }): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], ...(options.env ? { env: options.env } : {}) });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr: err.slice(-2000) }));
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? undefined);
  });
}

/** The system's tar: on Windows System32's bsdtar by its absolute path (a GNU tar earlier on PATH, Git's, reads `C:\…` as a remote host). */
const systemTar = (): string => (process.platform === "win32" ? resolveTrustedWindowsTool("tar") : "tar");

/** Runs tar with its archive on stdout (`-f -`), written to `out` as it comes; never held in memory. */
function runTarTo(out: string, args: string[], options: { cwd: string; input: Buffer }): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(systemTar(), args, { cwd: options.cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString("utf8"); });
    child.on("error", reject);
    const written = pipeline(child.stdout, fs.createWriteStream(out));
    child.on("close", (code) => { written.then(() => resolve({ code: code ?? 1, stderr: err.slice(-2000) }), reject); });
    // A tar that stops early closes its stdin: its own exit code says why, never an EPIPE thrown here.
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input);
  });
}

/** Copies `from` to `to` with every CRLF as LF, as a stream (a CR at a chunk's end waits for the next chunk). */
async function copyWithLf(from: string, to: string): Promise<void> {
  let carry = false;
  const toLf = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      let bytes = carry ? Buffer.concat([Buffer.from([13]), chunk]) : chunk;
      carry = bytes.length > 0 && bytes[bytes.length - 1] === 13;
      if (carry) bytes = bytes.subarray(0, -1);
      done(null, Buffer.from(bytes.toString("latin1").replace(/\r\n/g, "\n"), "latin1"));
    },
    flush(done) {
      done(null, carry ? Buffer.from([13]) : Buffer.alloc(0));
    },
  });
  await pipeline(fs.createReadStream(from), toLf, fs.createWriteStream(to));
}

/** One `git ls-files --eol` entry: its index and working-tree line endings, its attributes, its path. */
const EOL_ENTRY = /^i\/(\S*)\s+w\/(\S*)\s+attr\/(.*?)\t(.*)$/s;

/**
 * Whether git would hand this file to a Mac with LF where this checkout has
 * CRLF: a text file git stores with LF (or would, for one it doesn't track
 * yet) that this machine has with CRLF (`core.autocrlf=true`, a Windows
 * default), every line or some (`mixed`: `git add` stores those with LF too).
 * A Mac's checkout has LF, so a build there must get LF: a shell script with
 * CRLF fails (`/bin/bash^M`). A file the repository keeps with CRLF (stored
 * so, or `eol=crlf`) and a binary stay as they are.
 */
function checkedOutWithCrlf(index: string, worktree: string, attr: string, autocrlf: boolean): boolean {
  if ((worktree !== "crlf" && worktree !== "mixed") || /(^|\s)-text\b/.test(attr) || /\beol=crlf\b/.test(attr)) return false;
  if (index === "lf") return true;
  // Not tracked yet: what `git add` would store, its `text` attribute's or `core.autocrlf`'s.
  return index === "" && (/(^|\s)text(=auto)?\b/.test(attr) || autocrlf);
}

/** `core.autocrlf` of the checkout at `cwd` normalizes text on add (`true` or `input`). */
async function normalizesOnAdd(cwd: string): Promise<boolean> {
  const read = await run("git", ["config", "--get", "core.autocrlf"], { cwd });
  return /^(true|input)$/i.test(read.stdout.toString("utf8").trim());
}

type ProjectFiles = {
  files: string[];
  stats: Map<string, { size: number; mtimeMs: number }>;
  /** Files that go up with LF where this checkout has CRLF (`checkedOutWithCrlf`). */
  lf: Set<string>;
  /** Each tracked file's mode in git's index: `100755` (executable) or `120000` (a symlink); the rest are plain. */
  modes: Map<string, string>;
};

function submoduleCheckedOut(gitPath: string, relisting: boolean): boolean {
  if (!relisting) return fs.existsSync(gitPath);
  // On retry, only a missing .git means we can omit the submodule.
  try {
    fs.statSync(gitPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * The files a build needs: what git tracks or would track (its ignores kept),
 * minus NoMac's skip list, and those that go up with LF where this checkout
 * has CRLF (`lf`, `checkedOutWithCrlf`). Only files go to tar, never a folder:
 * git lists a submodule as its folder, so its own files are listed the same
 * way, under its path, and each passes the same filter (a folder whole would
 * carry its keys).
 */
async function projectFiles(
  root: string,
  prefix = "",
  into: ProjectFiles = { files: [], stats: new Map(), lf: new Set(), modes: new Map() },
  scratchGitDir: string | null = null,
  relisting = false,
): Promise<ProjectFiles> {
  const cwd = prefix ? path.join(root, prefix) : root;
  const git = scratchGitDir ? ["--git-dir", scratchGitDir, "--work-tree", cwd] : [];
  const [listed, staged, autocrlf] = await Promise.all([
    // In English, so "not a git repository" reads the same on a localized Git.
    run("git", [...git, "ls-files", "--eol", "-co", "--exclude-standard", "-z"], { cwd, env: { ...process.env, LC_ALL: "C", LANGUAGE: "C" } }),
    run("git", [...git, "ls-files", "-s", "-z"], { cwd }),
    normalizesOnAdd(cwd),
  ]);
  // A person's own app folder with no repository (`daex expo init` outside
  // one, a copied folder): listed by git through a throwaway, empty git
  // folder, so its `.gitignore` holds as in a repository and a repository
  // inside it is never sent.
  if (listed.code !== 0 && !prefix && !scratchGitDir && /not a git repository/i.test(listed.stderr)) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-phone-list-"));
    try {
      const made = await run("git", ["init", "-q", "--bare", scratch], { cwd: root });
      if (made.code !== 0) throw new CloudPhoneError(`Could not list the project's files: ${made.stderr.trim() || "git failed"}.`, "pack_failed");
      return await projectFiles(root, "", into, scratch, relisting);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
  if (listed.code !== 0) throw new CloudPhoneError(`Could not list the project's files: ${listed.stderr.trim() || "git failed"}.`, "pack_failed");
  // `<mode> <object> <stage>\t<path>`: only the modes a Windows checkout can't show (an executable, a symlink).
  for (const line of staged.stdout.toString("utf8").split("\0")) {
    const entry = /^(100755|120000) \S+ \d\t(.*)$/s.exec(line);
    if (entry) into.modes.set(prefix ? `${prefix}/${entry[2]}` : entry[2]!, entry[1]!);
  }
  for (const line of listed.stdout.toString("utf8").split("\0")) {
    const entry = EOL_ENTRY.exec(line);
    if (!entry) continue;
    const [, index = "", worktree = "", attr = "", name = ""] = entry;
    const relative = prefix ? `${prefix}/${name}` : name;
    if (cloudPhoneSkipsPath(relative)) continue;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(path.join(root, relative));
    } catch (error) {
      // A replan must never mistake a permission or I/O failure for a deletion.
      if (relisting && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      continue; // Tracked but deleted here.
    }
    if (!stat.isDirectory()) {
      // Not in a repository, a symbolic link is never sent: it could name a file outside the folder.
      if (scratchGitDir && stat.isSymbolicLink()) continue;
      into.files.push(relative);
      into.stats.set(relative, { size: stat.size, mtimeMs: stat.mtimeMs });
      if (stat.isFile() && checkedOutWithCrlf(index, worktree, attr.trim(), autocrlf)) into.lf.add(relative);
      // No index to read an executable bit from: the file's own (none on Windows).
      if (scratchGitDir && process.platform !== "win32" && stat.isFile() && (stat.mode & 0o111) !== 0) into.modes.set(relative, "100755");
    }
    // A submodule that is checked out; one that isn't has no files to send.
    // Outside a repository, a repository inside the folder is someone else's: not sent.
    else if (!scratchGitDir && submoduleCheckedOut(path.join(root, relative, ".git"), relisting)) {
      await projectFiles(root, relative, into, null, relisting);
    }
  }
  return into;
}

/**
 * Makes a temp `.tar.gz` with `make` (it writes the archive to the path it is
 * given, or throws), then reads its size and sha256 as a stream: an archive up
 * to 2 GB is never held in memory. The file is removed when packing fails or
 * it is over the limit.
 */
async function packWithTar(noun: "project" | "app", make: (out: string) => Promise<void>): Promise<Packed> {
  const out = path.join(os.tmpdir(), `ade-cloud-phone-${noun === "app" ? "app-" : ""}${randomUUID()}.tar.gz`);
  try {
    await make(out);
    const { size } = await fs.promises.stat(out);
    if (size > UPLOAD_LIMIT_BYTES) throw new CloudPhoneError(`The ${noun} is over 2 GB packed, more than a cloud iPhone takes.`, "pack_too_large");
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream(out)) hash.update(chunk as Buffer);
    return { file: out, size, sha256: hash.digest("hex") };
  } catch (error) {
    fs.rmSync(out, { force: true });
    throw error;
  }
}

/** Runs the system's tar to make the `.tar.gz` at `out`, or throws a sentence. */
async function tarInto(noun: "project" | "app", args: string[], options: { cwd: string; input?: Buffer }): Promise<void> {
  const packed = await run(systemTar(), args, options);
  if (packed.code !== 0) throw new CloudPhoneError(`Could not pack the ${noun}: ${packed.stderr.trim() || "tar failed"}.`, "pack_failed");
}

/** A name in an mtree file: every byte that isn't plain printable ASCII, and `#`, `\` and `=`, as `\ooo`. */
function mtreeName(name: string): string {
  let out = "";
  for (const byte of Buffer.from(name, "utf8")) {
    out += byte <= 0x20 || byte >= 0x7f || byte === 0x23 || byte === 0x5c || byte === 0x3d ? `\\${byte.toString(8).padStart(3, "0")}` : String.fromCharCode(byte);
  }
  return out;
}

/** A path Windows' tar can open: plain ASCII only (it opens files by the ANSI code page, so `Résumé/naïve.swift` fails). */
const tarCanOpen = (name: string): boolean => /^[\x20-\x7e]*$/.test(name);

/** One entry of a Windows archive (`packWithMtree`): a file read from `contents` (`MtreeFiles`), or a symlink. */
type MtreeEntry = { name: string; mode: "0644" | "0755"; contents: string } | { name: string; link: string };

/** Where an mtree entry's bytes come from: the source file by its path inside the folder, or a copy (LF, or a name tar can't open). */
type MtreeFiles = { source: (relative: string) => string; stage: (from: string, lf: boolean, expectedStat?: fs.Stats) => Promise<string> };

function createCrLfToLfTransform(): Transform {
  let carry = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      let bytes = carry ? Buffer.concat([Buffer.from([13]), chunk]) : chunk;
      carry = bytes.length > 0 && bytes[bytes.length - 1] === 13;
      if (carry) bytes = bytes.subarray(0, -1);
      callback(null, Buffer.from(bytes.toString("latin1").replace(/\r\n/g, "\n"), "latin1"));
    },
    flush(callback) {
      if (carry) this.push(Buffer.from([13]));
      callback();
    },
  });
}

async function openRegularFileNoFollow(full: string, expectedStat?: fs.Stats): Promise<{ handle: fs.promises.FileHandle; stat: fs.Stats }> {
  const lst = await fs.promises.lstat(full);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new CloudPhoneError(`Refused to read non-regular file ${path.basename(full)}.`, "pack_failed");
  }
  const flags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);
  const handle = await fs.promises.open(full, flags);
  try {
    const fdStat = await handle.stat();
    const devMismatch = fdStat.dev !== 0 && lst.dev !== 0 && fdStat.dev !== lst.dev;
    if (!fdStat.isFile() || fdStat.ino !== lst.ino || devMismatch) {
      throw new CloudPhoneError(`File changed while reading ${path.basename(full)}.`, "pack_failed");
    }
    if (expectedStat) {
      const expectedDevMismatch = fdStat.dev !== 0 && expectedStat.dev !== 0 && fdStat.dev !== expectedStat.dev;
      if (fdStat.ino !== expectedStat.ino || expectedDevMismatch) {
        throw new CloudPhoneError(`File identity changed since classification for ${path.basename(full)}.`, "pack_failed");
      }
    }
    return { handle, stat: fdStat };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/** Streams a regular file from a verified O_NOFOLLOW handle (with optional streaming LF conversion) without buffering whole files in memory. */
async function copyRegularFileVerified(from: string, to: string, lf: boolean, expectedStat?: fs.Stats): Promise<void> {
  const { handle } = await openRegularFileNoFollow(from, expectedStat);
  try {
    const readStream = handle.createReadStream({ autoClose: false });
    const writeStream = fs.createWriteStream(to);
    if (lf) {
      await pipeline(readStream, createCrLfToLfTransform(), writeStream);
    } else {
      await pipeline(readStream, writeStream);
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function packWithMtree(noun: "project" | "app", folder: string, entries: (files: MtreeFiles) => Promise<MtreeEntry[]>): Promise<Packed> {
  const work = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ade-cloud-phone-pack-"));
  const junction = path.join(work, ".ade", "root");
  let linked = false;
  try {
    await fs.promises.mkdir(path.join(work, ".ade", "copies"), { recursive: true });
    await fs.promises.symlink(folder, junction, "junction");
    linked = true;
    let copies = 0;
    const files: MtreeFiles = {
      source: (relative) => `.ade/root/${relative}`,
      stage: async (from, lf, expectedStat) => {
        // Open with O_NOFOLLOW and verify handle identity so a symlink/swap can never leak target contents (#4).
        const copy = `.ade/copies/f${copies++}`;
        await copyRegularFileVerified(from, path.join(work, copy), lf, expectedStat);
        return copy;
      },
    };
    const lines = ["#mtree"];
    for (const entry of await entries(files)) {
      lines.push("link" in entry
        ? `./${mtreeName(entry.name)} type=link mode=0777 link=${mtreeName(entry.link)}`
        : `./${mtreeName(entry.name)} type=file mode=${entry.mode} contents=${mtreeName(entry.contents)}`);
    }
    return await packWithTar(noun, async (out) => {
      // pax with its names as bytes (`hdrcharset=BINARY`): bsdtar reads the list's names by the ANSI code page and
      // would store `Résumé` re-encoded as `RÃ©sumÃ©`; as bytes, a Mac reads the UTF-8 the list has.
      const made = await runTarTo(out, ["-czf", "-", "--format", "pax", "--options", "hdrcharset=BINARY", "@-"], { cwd: work, input: Buffer.from(`${lines.join("\n")}\n`, "utf8") });
      if (made.code !== 0) throw new CloudPhoneError(`Could not pack the ${noun}: ${made.stderr.trim() || "tar failed"}.`, "pack_failed");
    });
  } finally {
    // The junction first, as a link: the project behind it is never touched. If that fails, the temp folder stays.
    const unlinked = !linked || await fs.promises.unlink(junction).then(() => true, () => fs.promises.rmdir(junction).then(() => true, () => false));
    // Its staging folder left behind never fails a pack that worked (and loses its archive's path): retried, then kept.
    if (unlinked) {
      await fs.promises.rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch((error: unknown) => {
        console.warn(`[cloud_phone] staging folder ${work} left behind: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }
}

/**
 * Whether `folder` (`""` for the top) holds an Expo app: a `package.json`
 * that goes up and names `expo` among its dependencies. Its `ios/` is then
 * generated or completed where it builds (packages installed, `expo
 * prebuild` when `ios/` has no project, `pod install`), never built alone.
 */
function isExpoApp(root: string, files: ReadonlySet<string>, folder: string): boolean {
  const manifest = folder ? `${folder}/package.json` : "package.json";
  if (!files.has(manifest)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, ...manifest.split("/")), "utf8")) as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> } | null;
    return Boolean(parsed?.dependencies?.expo ?? parsed?.devDependencies?.expo);
  } catch (error) {
    // Unread, it builds as an Xcode project: the warning says why an Expo app wasn't taken as one.
    console.warn(`[cloud_phone] ${manifest} couldn't be read as JSON, so it isn't taken as an Expo app: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/**
 * The Expo app a build folder belongs to: the folder itself, or, for its
 * `ios/` (or a workspace or project in it), the folder above, since that
 * `ios/` builds only with the app's packages installed. Null for an Xcode
 * project of its own.
 */
function expoAppOf(root: string, files: ReadonlySet<string>, folder: string): string | null {
  if (isExpoApp(root, files, folder)) return folder;
  const parts = folder.split("/");
  const ios = parts.lastIndexOf("ios");
  if (ios < 0 || ios < parts.length - 2 || (ios === parts.length - 2 && !/\.(xcodeproj|xcworkspace)$/i.test(parts[parts.length - 1]!))) return null;
  const app = parts.slice(0, ios).join("/");
  return isExpoApp(root, files, app) ? app : null;
}

/**
 * The folder inside the upload to build, from the files that go up, and
 * whether it is an Expo app (`isExpoApp`). The phone looks only at the
 * folder it is given, so with no `path`, ADE finds the project where a Mac's
 * own `daex apple launch` looks (`discoverXcodeProjectPaths` in
 * `iosSimulatorService.ts`): the top, each folder at the top, and `apps/*`.
 * A `.xcodeproj`, `.xcworkspace` or XcodeGen `project.yml` marks a folder; a
 * `Package.swift` at the top leaves the choice to the phone; an Expo app's
 * `package.json` marks its folder, in place of its own `ios/`. A named
 * `path` must be something that goes up; one inside an Expo app's `ios/`
 * builds that app. Throws a sentence that names `--path`.
 */
/**
 * `folder` as the listed files spell it, where this platform's paths fold
 * case: its longest part that is a listed folder takes the listed spelling,
 * the rest (an Expo app's `ios/`, which may not go up) stays as typed. A
 * folder listed exactly as typed always wins; a part that matches two listed
 * spellings (`apps/Mobile` and `apps/mobile` on a case-sensitive volume)
 * keeps the typed one.
 */
function listedSpelling(files: readonly string[], folder: string): string {
  const typed = folder.split("/");
  for (let depth = typed.length; depth > 0; depth -= 1) {
    const exact = typed.slice(0, depth).join("/");
    const key = pathComparisonKey(exact);
    const spellings = new Set<string>();
    for (const file of files) {
      const parts = file.split("/");
      if (parts.length <= depth) continue;
      const prefix = parts.slice(0, depth).join("/");
      if (prefix === exact) return folder;
      if (pathComparisonKey(prefix) === key) spellings.add(prefix);
    }
    if (spellings.size === 1) return [...spellings][0] + (depth < typed.length ? `/${typed.slice(depth).join("/")}` : "");
    if (spellings.size > 1) return folder;
  }
  return folder;
}

function cloudPhoneBuildFolder(files: readonly string[], requested: string | undefined, root: string): { sub: string | undefined; expo: boolean } {
  const listed = new Set(files);
  const chosen = (folder: string): { sub: string | undefined; expo: boolean } => {
    const app = expoAppOf(root, listed, folder);
    const sub = app ?? folder;
    return { sub: sub || undefined, expo: app !== null };
  };
  if (requested) {
    // `ios/.`, `./ios/` and `ios` are one folder; `..` never gets here (`projectArgs`).
    const typed = path.posix.normalize(requested.replace(/\\/g, "/")).replace(/\/+$/, "");
    if (!typed || typed === ".") return chosen("");
    // As the listed files spell it (git keeps one spelling, and the build runs on a Mac that is told that one):
    // where paths fold case (Windows, macOS), `apps/Mobile` is the listed `apps/mobile`.
    const named = listedSpelling(files, typed);
    // An Expo app, or its `ios/` (a workspace or project in it): that app, whether or not `ios/` goes up (generated
    // where it builds, it is kept out of git).
    const app = expoAppOf(root, listed, named);
    if (app !== null) return { sub: app || undefined, expo: true };
    // A folder, or a .xcodeproj / .xcworkspace bundle, with files under it: never a file.
    if (!files.some((file) => file.startsWith(`${named}/`))) {
      throw new CloudPhoneError(`${requested} isn't a folder that goes up from ${root}: it isn't there, it's a file, or git doesn't track it. Pass --path <folder>: the folder inside the project with the .xcodeproj or .xcworkspace.`, "bad_request");
    }
    return { sub: named, expo: false };
  }
  // Each folder's build choices: its workspaces (a workspace carries its project), else its projects, else a project.yml.
  const folders = new Map<string, { workspaces: Set<string>; projects: Set<string>; spec: boolean }>();
  let packageAtTop = false;
  for (const file of files) {
    if (file === "Package.swift") packageAtTop = true;
    const parts = file.split("/");
    // The first bundle on the path: a project's own inner project.xcworkspace sits inside it and is never a choice.
    const marker = parts.findIndex((part, index) => /\.(xcodeproj|xcworkspace)$/i.test(part) || (part === "project.yml" && index === parts.length - 1));
    if (marker < 0) continue;
    const folder = parts.slice(0, marker);
    if (!(folder.length <= 1 || (folder.length === 2 && folder[0] === "apps"))) continue;
    const key = folder.join("/");
    const entry = folders.get(key) ?? { workspaces: new Set<string>(), projects: new Set<string>(), spec: false };
    folders.set(key, entry);
    const bundle = parts[marker]!;
    if (/\.xcworkspace$/i.test(bundle)) entry.workspaces.add(bundle);
    else if (/\.xcodeproj$/i.test(bundle)) entry.projects.add(bundle);
    else entry.spec = true;
  }
  // Expo apps where a project is looked for: each one choice, standing for its own `ios/` too.
  const expoApps = ["", ...new Set(files.flatMap((file) => {
    const parts = file.split("/");
    return parts[parts.length - 1] === "package.json" && (parts.length === 2 || (parts.length === 3 && parts[0] === "apps")) ? [parts.slice(0, -1).join("/")] : [];
  }))].filter((folder) => isExpoApp(root, listed, folder));
  const ofExpoApp = (folder: string): boolean => expoApps.some((app) => folder === (app ? `${app}/ios` : "ios"));
  const choices: string[] = [...expoApps];
  const within = (folder: string, bundle: string): string => (folder ? `${folder}/${bundle}` : bundle);
  for (const [folder, entry] of folders) {
    if (ofExpoApp(folder) || expoApps.includes(folder)) continue;
    const bundles = entry.workspaces.size ? entry.workspaces : entry.projects;
    if (bundles.size > 1) choices.push(...[...bundles].map((bundle) => within(folder, bundle)));
    else choices.push(folder);
  }
  // A Swift package at the top is a choice of its own when the top has no project.
  if (packageAtTop && !folders.has("") && !expoApps.includes("")) choices.push("");
  if (choices.length === 1) return { sub: choices[0] || undefined, expo: expoApps.includes(choices[0]!) };
  if (choices.length > 1) {
    const shown = choices.sort().map((choice) => choice || ".");
    throw new CloudPhoneError(`This project has ${shown.length} things to build (${shown.slice(0, 8).join(", ")}${shown.length > 8 ? ", …" : ""}). Pass --path to pick one, e.g. --path ${shown.find((choice) => choice !== ".") ?? shown[0]}.`, "bad_request");
  }
  throw new CloudPhoneError(`No Xcode project, workspace, XcodeGen project.yml or Expo app in ${root}, its folders, or apps/*. Pass --path <folder>: the folder inside the project with the .xcodeproj or .xcworkspace, or the Expo app's.`, "no_project");
}

/** The cache name of one project build (its workspace folder and the folder inside it), as the provider's build keeps it. */
export const cacheKeyOf = (name: string, sub: string | undefined): string =>
  createHash("sha256").update(`${name}\0${sub ?? ""}`).digest("hex").slice(0, 24);

/**
 * What a build's source is, without its archive: every file that goes up, by
 * path, size and change time, as listed before it was packed (a file saved
 * while tar runs reads as changed next time, never as the same source). Two
 * packs with one fingerprint build the same app (a tarball's own bytes differ
 * each time: its gzip header has a clock), so a build that worked is used
 * again rather than paid for twice.
 */
/**
 * Content-derived source fingerprint (#23): hashes every sorted file's path, kind/mode,
 * and normalized content SHA-256 (never relying solely on size + mtime) so same-length
 * edits with preserved timestamps always invalidate Release build reuse.
 */
async function sourceContentFingerprint(root: string, project: ProjectFiles): Promise<string> {
  const hash = createHash("sha256");
  const sorted = [...project.files].sort();
  for (const rel of sorted) {
    const classified = await classifyProjectEntry(root, rel, project.modes.get(rel), process.platform, project.modes);
    if (classified.kind === "symlink") {
      hash.update(`L\0${rel}\0${classified.target}\n`);
    } else {
      const full = path.join(root, ...rel.split("/"));
      await assertAncestorsNoSymlinks(root, rel);
      const hashed = await hashProjectFile(full, project.lf.has(rel), classified.stat);
      const execFlag = process.platform === "win32"
        ? (project.modes.get(rel) === "100755" ? "1" : "0")
        : ((classified.stat.mode & 0o111) ? "1" : "0");
      hash.update(`F\0${rel}\0${execFlag}\0${hashed.sha256}\n`);
    }
  }
  return hash.digest("hex");
}

/** Rejects any symlink or Windows directory junction in every ancestor directory segment under `root`. */
async function assertAncestorsNoSymlinks(root: string, relative: string): Promise<void> {
  const segments = relative.split("/").filter(Boolean);
  let cur = path.resolve(root);
  for (let i = 0; i < segments.length - 1; i += 1) {
    cur = path.join(cur, segments[i]!);
    const st = await fs.promises.lstat(cur);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new CloudPhoneError(`Refused to traverse symlinked directory ${segments.slice(0, i + 1).join("/")}.`, "pack_failed");
    }
  }
}

/** Reads a git `120000` placeholder target on Windows through a verified O_NOFOLLOW handle (#4). */
async function readPlaceholderTargetVerified(full: string, expectedStat: fs.Stats): Promise<string> {
  const { handle } = await openRegularFileNoFollow(full, expectedStat);
  try {
    const bytes = await handle.readFile();
    if (bytes.length > 4096) {
      throw new CloudPhoneError(`Refused oversized symlink placeholder ${path.basename(full)}.`, "pack_failed");
    }
    return bytes.toString("utf8");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Validates the complete reconstructed symlink graph component-by-component (including Windows
 * `core.symlinks=false` git `120000` placeholders!) so multi-hop chains like `dir/up -> ..` and
 * `escape -> dir/up/../outside` can never escape the project root (#4).
 */
async function assertSymlinkGraphInsideRoot(
  absRoot: string,
  startRelative: string,
  initialRawTarget: string,
  platform: NodeJS.Platform,
  allModes?: ReadonlyMap<string, string>,
): Promise<void> {
  const MAX_LINK_HOPS = 32;
  const checkRawTarget = (raw: string, label: string): string => {
    const posixTarget = raw.replace(/\\/g, "/");
    if (!posixTarget || posixTarget.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw) || path.isAbsolute(raw)) {
      throw new CloudPhoneError(`Refused to pack symlink ${label} pointing outside the project.`, "pack_failed");
    }
    return posixTarget;
  };

  const parentDir = path.posix.dirname(startRelative);
  const resolvedStack: string[] = parentDir === "." ? [] : parentDir.split("/").filter(Boolean);
  const queue: string[] = checkRawTarget(initialRawTarget, startRelative).split("/");
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (resolvedStack.length === 0) {
        throw new CloudPhoneError(`Refused to pack symlink chain ${startRelative} escaping the project root.`, "pack_failed");
      }
      resolvedStack.pop();
      continue;
    }
    resolvedStack.push(seg);
    const curRel = resolvedStack.join("/");
    const curFull = path.join(absRoot, ...resolvedStack);
    const curStat = await fs.promises.lstat(curFull).catch(() => null);
    let nextRawTarget: string | null = null;
    if (curStat?.isSymbolicLink()) {
      nextRawTarget = await fs.promises.readlink(curFull);
    } else if (platform === "win32" && curStat?.isFile() && allModes?.get(curRel) === "120000") {
      nextRawTarget = await readPlaceholderTargetVerified(curFull, curStat);
    }
    if (nextRawTarget !== null) {
      hops += 1;
      if (hops > MAX_LINK_HOPS) {
        throw new CloudPhoneError(`Refused to pack cyclic symlink chain at ${startRelative}.`, "pack_failed");
      }
      resolvedStack.pop();
      const targetSegs = checkRawTarget(nextRawTarget, curRel).split("/");
      queue.unshift(...targetSegs);
    }
  }
}

/**
 * Shared filesystem-aware symlink classification used by both hashing (`prepareNomacDeltaSync`)
 * and packing (`packProjectFiles`). Validates every ancestor directory (catching symlinks and
 * Windows junctions), recognizes real filesystem symlinks on every OS, and rejects escaping targets
 * or reconstructed symlink chains pointing outside `root`.
 */
export async function classifyProjectEntry(
  root: string,
  relative: string,
  gitMode: string | undefined,
  platform: NodeJS.Platform = process.platform,
  allModes?: ReadonlyMap<string, string>,
): Promise<{ kind: "symlink"; target: string; stat: fs.Stats } | { kind: "file"; stat: fs.Stats }> {
  await assertAncestorsNoSymlinks(root, relative);
  const absRoot = path.resolve(root);
  const full = path.join(absRoot, ...relative.split("/"));
  const stat = await fs.promises.lstat(full);
  const isLink = stat.isSymbolicLink() || (platform === "win32" && gitMode === "120000");
  if (isLink) {
    const rawTarget = stat.isSymbolicLink()
      ? await fs.promises.readlink(full)
      : await readPlaceholderTargetVerified(full, stat);
    const target = platform === "win32" ? rawTarget.replace(/\\/g, "/") : rawTarget;
    await assertSymlinkGraphInsideRoot(absRoot, relative, rawTarget, platform, allModes);
    // Also verify OS-level symlink chains do not escape `realRoot` when the target exists on disk.
    const realRoot = await fs.promises.realpath(absRoot).catch(() => absRoot);
    const resolvedRealTarget = await fs.promises.realpath(full).catch(() => null);
    if (resolvedRealTarget && !isPathInside(resolvedRealTarget, realRoot)) {
      throw new CloudPhoneError(`Refused to pack symlink chain ${relative} escaping the project root.`, "pack_failed");
    }
    return { kind: "symlink", target, stat };
  }
  if (!stat.isFile()) {
    throw new CloudPhoneError(`Refused to pack unsupported filesystem entry ${relative}.`, "pack_failed");
  }
  return { kind: "file", stat };
}

/**
 * A `.tar.gz` of the project's files as a Mac's checkout has them. On Windows
 * from an mtree list (`packWithMtree`): LF where git stores LF, executables
 * and symlinks from filesystem + git's index, any path. On macOS and Linux the
 * filesystem already shows modes and symlinks, so the system's tar reads the
 * files by name, in one pass, as before; escaping symlinks and ancestor links are rejected first.
 */
async function packProjectFiles(root: string, project: ProjectFiles): Promise<Packed> {
  const { files, lf, modes } = project;
  if (process.platform === "win32") {
    return packWithMtree("project", root, async ({ stage }) => {
      const entries: MtreeEntry[] = [];
      for (const file of files) {
        const classified = await classifyProjectEntry(root, file, modes.get(file), "win32", modes);
        if (classified.kind === "symlink") {
          entries.push({ name: file, link: classified.target });
          continue;
        }
        const full = path.join(root, ...file.split("/"));
        await assertAncestorsNoSymlinks(root, file);
        // Stage regular files through the verified O_NOFOLLOW handle pinned to `classified.stat` (#4).
        const contents = await stage(full, lf.has(file), classified.stat);
        entries.push({ name: file, mode: modes.get(file) === "100755" ? "0755" : "0644", contents });
      }
      return entries;
    });
  }
  // Reject escaping symlinks and ancestor links on POSIX too before tar archives them.
  const symlinkFiles = new Set<string>();
  const classifiedRegular = new Map<string, fs.Stats>();
  for (const file of files) {
    const classified = await classifyProjectEntry(root, file, modes.get(file), process.platform, modes);
    if (classified.kind === "symlink") symlinkFiles.add(file);
    else classifiedRegular.set(file, classified.stat);
  }
  const lfRegularFiles = [...lf].filter((file) => !symlinkFiles.has(file));
  const list = (names: readonly string[]): Buffer => Buffer.from(`${names.join("\0")}\0`, "utf8");
  if (!lfRegularFiles.length) return packWithTar("project", (out) => tarInto("project", ["--null", "-czf", out, "-T", "-"], { cwd: root, input: list(files) }));
  const work = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ade-cloud-phone-lf-"));
  try {
    const staged = path.join(work, "files");
    const lfSet = new Set(lfRegularFiles);
    for (const file of lfRegularFiles) {
      const target = path.join(staged, ...file.split("/"));
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      const src = path.join(root, ...file.split("/"));
      await assertAncestorsNoSymlinks(root, file);
      const expected = classifiedRegular.get(file);
      await copyRegularFileVerified(src, target, true, expected);
      if (expected) await fs.promises.chmod(target, expected.mode);
    }
    const plain = path.join(work, "project.tar");
    const rest = files.filter((file) => !lfSet.has(file));
    if (rest.length) await tarInto("project", ["--null", "-cf", plain, "-T", "-"], { cwd: root, input: list(rest) });
    await tarInto("project", ["--null", rest.length ? "-rf" : "-cf", plain, "-T", "-"], { cwd: staged, input: list(lfRegularFiles) });
    return await packWithTar("project", (out) => pipeline(fs.createReadStream(plain), createGzip(), fs.createWriteStream(out)));
  } finally {
    await fs.promises.rm(work, { recursive: true, force: true });
  }
}

export type PackedProject = Packed & { count: number; sub: string | undefined; expo: boolean; metal: boolean; lockfiles: string[]; fingerprint: string };

/**
 * The project's files and the folder that builds (`sub`, and whether it is an
 * Expo app), read before anything is packed: a project that can't build
 * spends no upload and starts no phone. `pack` makes its `.tar.gz`.
 */
export async function planProject(root: string, requested?: string): Promise<{ sub: string | undefined; expo: boolean; pack: () => Promise<PackedProject> }> {
  const project = await projectFiles(root);
  const { files } = project;
  if (!files.length) throw new CloudPhoneError("The project has no files to send.", "pack_failed");
  const { sub, expo } = cloudPhoneBuildFolder(files, requested, root);
  return { sub, expo, pack: () => packPlanned(root, project, sub, expo, requested) };
}

export type NomacManifestEntry = {
  path: string;
  size: number;
  mtime_ms: number;
  sha256: string;
  kind: "file" | "executable" | "symlink";
};

export type NomacProjectSyncPlan = {
  projectId: string;
  entries: NomacManifestEntry[];
  packSubset: (paths: readonly string[]) => Promise<Packed>;
};

const manifestHashCache = new Map<string, { scannedMs: number; files: Map<string, { size: number; mtimeMs: number; ctimeMs: number; ino: number; lf: boolean; sha256: string; normalizedSize: number }> }>();
const MANIFEST_CACHE_MAX_PROJECTS = 16;
const HASH_CONCURRENCY = 8;
const RACY_MTIME_MS = 2_000;

function normalizeRemoteUrl(remote: string): string {
  const scp = /^[\w.-]+@([^:/]+):(.+)$/.exec(remote);
  const candidate = scp ? `ssh://${scp[1]}/${scp[2]}` : remote;
  try {
    const parsed = new URL(candidate);
    return `${parsed.hostname.toLowerCase()}/${parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "")}`;
  } catch {
    return remote.replace(/^[^@]+@/, "").replace(/\.git$/, "");
  }
}

async function hashProjectFile(full: string, lf: boolean, expectedStat?: fs.Stats): Promise<{ sha256: string; size: number }> {
  const { handle } = await openRegularFileNoFollow(full, expectedStat);
  try {
    const hash = createHash("sha256");
    let size = 0;
    const stream = handle.createReadStream({ autoClose: false });
    if (!lf) {
      for await (const chunk of stream) {
        const buf = chunk as Buffer;
        hash.update(buf);
        size += buf.length;
      }
      return { sha256: hash.digest("hex"), size };
    }
    let carry = false;
    for await (const chunk of stream) {
      let bytes: Buffer = carry ? Buffer.concat([Buffer.from([13]), chunk as Buffer]) : (chunk as Buffer);
      carry = bytes.length > 0 && bytes[bytes.length - 1] === 13;
      if (carry) bytes = bytes.subarray(0, -1);
      const out = Buffer.from(bytes.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
      hash.update(out);
      size += out.length;
    }
    if (carry) {
      hash.update(Buffer.from([13]));
      size += 1;
    }
    return { sha256: hash.digest("hex"), size };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Computes NoMac's incremental sync manifest (`op: "manifest"`) and a subset
 * packer (`packSubset`) for only the missing paths. Reuses Windows-safe
 * `projectFiles` + `packProjectFiles` (LF normalization, git executable bits,
 * symlinks, mtree on Windows) and an in-memory mtime/size/inode hash cache so
 * repeat syncs hash only changed files.
 */
export async function prepareNomacDeltaSync(root: string): Promise<NomacProjectSyncPlan> {
  const realpath = fs.realpathSync.native ?? fs.realpathSync;
  const realRoot = realpath(root);
  const project = await projectFiles(root);
  if (!project.files.length) throw new CloudPhoneError("The project has no files to send.", "pack_failed");
  const sortedFiles = [...project.files].sort();

  // Derive stable project ID matching NoMac's CLI (`prj_<sha256(remote#rel)>` or path).
  let idKey = realRoot;
  try {
    const [remoteRes, topRes] = await Promise.all([
      run("git", ["config", "--get", "remote.origin.url"], { cwd: root }),
      run("git", ["rev-parse", "--show-toplevel"], { cwd: root }),
    ]);
    const remote = remoteRes.code === 0 ? remoteRes.stdout.toString("utf8").trim() : "";
    const top = topRes.code === 0 ? topRes.stdout.toString("utf8").trim() : "";
    if (remote && top) {
      const rel = path.relative(realpath(top), realRoot).split(path.sep).join("/");
      idKey = `${normalizeRemoteUrl(remote)}#${rel}`;
    }
  } catch {
    // Non-git or no origin remote: use realRoot.
  }
  const projectId = `prj_${createHash("sha256").update(idKey).digest("hex").slice(0, 32)}`;

  const cacheKey = pathComparisonKey(realRoot);
  const prevCache = manifestHashCache.get(cacheKey);
  const scannedMs = Date.now();
  const nextCache = new Map<string, { size: number; mtimeMs: number; ctimeMs: number; ino: number; lf: boolean; sha256: string; normalizedSize: number }>();
  const entries = new Array<NomacManifestEntry>(sortedFiles.length);

  let cursor = 0;
  const worker = async () => {
    while (cursor < sortedFiles.length) {
      const index = cursor++;
      const rel = sortedFiles[index]!;
      const full = path.join(root, ...rel.split("/"));
      const classified = await classifyProjectEntry(root, rel, project.modes.get(rel), process.platform, project.modes);
      const st = classified.stat;
      if (classified.kind === "symlink") {
        entries[index] = {
          path: rel,
          size: Buffer.byteLength(classified.target, "utf8"),
          mtime_ms: Math.floor(st.mtimeMs),
          sha256: createHash("sha256").update(classified.target, "utf8").digest("hex"),
          kind: "symlink",
        };
        continue;
      }
      const needsLf = project.lf.has(rel);
      const cached = prevCache?.files.get(rel);
      const cacheHit = Boolean(
        cached
        && cached.size === st.size
        && cached.mtimeMs === st.mtimeMs
        && cached.ctimeMs === st.ctimeMs
        && cached.ino === st.ino
        && cached.lf === needsLf
        && prevCache
        && st.mtimeMs < prevCache.scannedMs - RACY_MTIME_MS,
      );
      if (!cacheHit) await assertAncestorsNoSymlinks(root, rel);
      const hashed = cacheHit
        ? { sha256: cached!.sha256, size: cached!.normalizedSize }
        : await hashProjectFile(full, needsLf, st);
      nextCache.set(rel, {
        size: st.size,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        ino: st.ino,
        lf: needsLf,
        sha256: hashed.sha256,
        normalizedSize: hashed.size,
      });
      const executable = process.platform === "win32"
        ? project.modes.get(rel) === "100755"
        : Boolean(st.mode & 0o111);
      entries[index] = {
        path: rel,
        size: hashed.size,
        mtime_ms: Math.floor(st.mtimeMs),
        sha256: hashed.sha256,
        kind: executable ? "executable" : "file",
      };
    }
  };
  await Promise.all(Array.from({ length: Math.min(HASH_CONCURRENCY, sortedFiles.length) }, worker));
  manifestHashCache.delete(cacheKey);
  manifestHashCache.set(cacheKey, { scannedMs, files: nextCache });
  while (manifestHashCache.size > MANIFEST_CACHE_MAX_PROJECTS) {
    const oldest = manifestHashCache.keys().next().value;
    if (oldest === undefined) break;
    manifestHashCache.delete(oldest);
  }

  return {
    projectId,
    entries,
    packSubset: async (paths: readonly string[]): Promise<Packed> => {
      const wanted = new Set(paths);
      const filtered: ProjectFiles = {
        files: project.files.filter((file) => wanted.has(file)),
        stats: project.stats,
        lf: new Set([...project.lf].filter((file) => wanted.has(file))),
        modes: project.modes,
      };
      return packProjectFiles(root, filtered);
    },
  };
}

/**
 * When `root` is a clean git checkout at a commit already pushed to `origin`
 * on GitHub/GitLab/Bitbucket (no dirty files, no untracked files, top-level
 * repo), returns `{ url, ref }` for NoMac's zero-upload `/sync/git` fast path.
 * Returns null otherwise (caller falls back to incremental delta sync).
 */
/** Computes exact git blob SHA-1 (`sha1("blob " + len + "\0" + bytes)`) for a regular file without buffering in memory (#29). */
async function gitBlobSha1ForFile(full: string, expectedStat: fs.Stats, lf: boolean): Promise<string> {
  if (!lf) {
    const { handle, stat } = await openRegularFileNoFollow(full, expectedStat);
    try {
      const hash = createHash("sha1");
      hash.update(`blob ${stat.size}\0`);
      let readBytes = 0;
      for await (const chunk of handle.createReadStream({ autoClose: false })) {
        const buf = chunk as Buffer;
        readBytes += buf.length;
        hash.update(buf);
      }
      if (readBytes !== stat.size) throw new Error("size changed");
      return hash.digest("hex");
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
  // Streaming two-pass for LF-normalized files using error-propagating `pipeline` (#29).
  const measure = async (): Promise<number> => {
    const { handle } = await openRegularFileNoFollow(full, expectedStat);
    try {
      let size = 0;
      await pipeline(
        handle.createReadStream({ autoClose: false }),
        createCrLfToLfTransform(),
        async function (source) {
          for await (const chunk of source) size += (chunk as Buffer).length;
        },
      );
      return size;
    } finally {
      await handle.close().catch(() => undefined);
    }
  };
  const normalizedSize = await measure();
  const { handle } = await openRegularFileNoFollow(full, expectedStat);
  try {
    const hash = createHash("sha1");
    hash.update(`blob ${normalizedSize}\0`);
    let readBytes = 0;
    await pipeline(
      handle.createReadStream({ autoClose: false }),
      createCrLfToLfTransform(),
      async function (source) {
        for await (const chunk of source) {
          const buf = chunk as Buffer;
          readBytes += buf.length;
          hash.update(buf);
        }
      },
    );
    if (readBytes !== normalizedSize) throw new Error("size changed");
    return hash.digest("hex");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function detectCleanGitRemote(root: string): Promise<{ url: string; ref: string } | null> {
  try {
    // Pin HEAD SHA first so tree inspection and reachability checks reference one single commit (#29).
    const headRes = await run("git", ["rev-parse", "HEAD"], { cwd: root });
    if (headRes.code !== 0) return null;
    const sha = headRes.stdout.toString("utf8").trim();
    if (!/^[0-9a-f]{40}$/i.test(sha)) return null;

    const [topRes, statusRes, othersRes, verboseRes, treeRes, sparseRes, remoteRes] = await Promise.all([
      run("git", ["rev-parse", "--show-toplevel"], { cwd: root }),
      // Force full untracked-file, submodule, and (on POSIX) fileMode reporting regardless of user git config.
      // Windows NTFS has no POSIX execute bits so forcing core.fileMode=true produces spurious diffs on clean checkouts.
      run("git", [
        "-c", "status.showUntrackedFiles=all",
        "-c", "diff.ignoreSubmodules=none",
        ...(process.platform === "win32" ? [] : ["-c", "core.fileMode=true"]),
        "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none",
      ], { cwd: root }),
      run("git", ["ls-files", "--others", "--exclude-standard", "-z"], { cwd: root }),
      // `-v` exposes assume-unchanged (lowercase status) and skip-worktree (`S`) entries (#29).
      run("git", ["ls-files", "-v", "-z"], { cwd: root }),
      run("git", ["ls-tree", "-r", "-z", sha], { cwd: root }),
      run("git", ["config", "--bool", "--get", "core.sparseCheckout"], { cwd: root }),
      run("git", ["config", "--get", "remote.origin.url"], { cwd: root }),
    ]);
    if (topRes.code !== 0 || statusRes.code !== 0 || othersRes.code !== 0 || verboseRes.code !== 0 || treeRes.code !== 0 || remoteRes.code !== 0) return null;
    // Use realpathSync.native + pathsEqual so Windows 8.3 short paths (e.g. RUNNER~1) and `/` vs `\` match `git --show-toplevel`.
    const realpath = fs.realpathSync.native ?? fs.realpathSync;
    if (!pathsEqual(realpath(topRes.stdout.toString("utf8").trim()), realpath(root))) return null;
    if (sparseRes.code === 0 && sparseRes.stdout.toString("utf8").trim() === "true") return null;
    if (statusRes.stdout.toString("utf8").trim().length > 0) return null;
    if (othersRes.stdout.length > 0) return null;

    // Reject assume-unchanged, skip-worktree, or unmerged index entries.
    const indexPaths: string[] = [];
    for (const entry of verboseRes.stdout.toString("utf8").split("\0")) {
      if (!entry) continue;
      if (!entry.startsWith("H ")) return null;
      const rel = entry.slice(2);
      if (cloudPhoneSkipsPath(rel)) return null;
      indexPaths.push(rel);
    }

    // Reject checkout filters (smudge/clean) that can make working bytes diverge from committed HEAD blobs.
    if (indexPaths.length) {
      const attrs = await run("git", ["check-attr", "--stdin", "-z", "filter"], {
        cwd: root,
        input: Buffer.from(`${indexPaths.join("\0")}\0`, "utf8"),
      });
      if (attrs.code !== 0) return null;
      const tokens = attrs.stdout.toString("utf8").split("\0");
      for (let i = 0; i + 2 < tokens.length; i += 3) {
        const value = tokens[i + 2];
        if (value && value !== "unspecified" && value !== "unset") return null;
      }
    }

    // Verify exact committed HEAD tree + blob SHA-1 equivalence against working bytes so git configs
    // like `core.trustctime=false` or `core.checkStat=minimal` can NEVER conceal working-tree edits (#29).
    const headFiles = new Map<string, { mode: string; blobSha: string }>();
    for (const line of treeRes.stdout.toString("utf8").split("\0")) {
      if (!line) continue;
      const match = /^(\d{6}) (\S+) ([0-9a-f]{40})\t(.*)$/s.exec(line);
      if (!match) return null;
      const [, mode = "", , blobSha = "", rel = ""] = match;
      if (mode === "160000" || cloudPhoneSkipsPath(rel)) return null;
      headFiles.set(rel, { mode, blobSha: blobSha.toLowerCase() });
    }
    const localProject = await projectFiles(root);
    if (localProject.files.length !== headFiles.size) return null;
    for (const rel of localProject.files) {
      const headEntry = headFiles.get(rel);
      if (!headEntry) return null;
      const localMode = localProject.modes.get(rel) ?? "100644";
      if (localMode !== headEntry.mode) return null;
      const classified = await classifyProjectEntry(root, rel, localProject.modes.get(rel), process.platform, localProject.modes);
      if (classified.kind === "symlink") {
        if (headEntry.mode !== "120000") return null;
        const targetBuf = Buffer.from(classified.target, "utf8");
        const linkBlobSha = createHash("sha1").update(`blob ${targetBuf.length}\0`).update(targetBuf).digest("hex");
        if (linkBlobSha !== headEntry.blobSha) return null;
      } else {
        if (headEntry.mode === "120000") return null;
        const full = path.join(root, ...rel.split("/"));
        await assertAncestorsNoSymlinks(root, rel);
        const actualBlobSha = await gitBlobSha1ForFile(full, classified.stat, localProject.lf.has(rel));
        if (actualBlobSha !== headEntry.blobSha) return null;
      }
    }

    const rawRemote = remoteRes.stdout.toString("utf8").trim();
    const scp = /^(?:git@)?(github\.com|gitlab\.com|bitbucket\.org):(.+?)(?:\.git)?$/i.exec(rawRemote);
    let httpsUrl: string | null = null;
    if (scp) {
      httpsUrl = `https://${scp[1]!.toLowerCase()}/${scp[2]!.replace(/^\/+/, "")}`;
    } else {
      const parsed = URL.parse(rawRemote);
      if (parsed && (parsed.protocol === "https:" || parsed.protocol === "ssh:") && /^(github\.com|gitlab\.com|bitbucket\.org)$/i.test(parsed.hostname)) {
        httpsUrl = `https://${parsed.hostname.toLowerCase()}${parsed.pathname.replace(/\.git$/, "")}`;
      }
    }
    if (!httpsUrl) return null;
    // Verify HEAD is actually reachable on an origin remote-tracking branch (pushed).
    const contains = await run("git", ["branch", "-r", "--contains", sha, "origin/*"], { cwd: root });
    if (contains.code !== 0 || !contains.stdout.toString("utf8").trim()) return null;
    return { url: httpsUrl, ref: sha };
  } catch {
    return null;
  }
}

/** A `.tar.gz` of the project's files, made with the system's tar (Windows 10+, macOS and Linux all ship one that reads `--null -T -`). */
export async function packProject(root: string, requested?: string): Promise<PackedProject> {
  return (await planProject(root, requested)).pack();
}

/** Only retry reads of listed inputs or their parent directories, never tool or staging failures. */
function vanishedProjectSource(error: unknown, root: string, files: readonly string[]): boolean {
  if (!error || error instanceof CloudPhoneError) return false;
  const { code, syscall, path: missing } = error as NodeJS.ErrnoException & { path?: string };
  if (code !== "ENOENT" || typeof missing !== "string" || !missing || !["lstat", "open", "readlink"].includes(syscall ?? "")) return false;
  const target = path.resolve(missing);
  const folder = path.resolve(root);
  return isPathInside(target, folder) && !pathsEqual(target, folder)
    && files.some((file) => isPathInside(path.resolve(folder, file), target));
}

// Replacing the only Xcode project with another can leave the selected folder unchanged.
function buildMarkers(files: readonly string[], sub: string | undefined, expo: boolean): string {
  const prefix = sub ? sub + "/" : "";
  // Retain an explicitly selected bundle's name so its inner workspace isn't a separate target.
  const start = sub && /\.(xcodeproj|xcworkspace)$/i.test(sub) ? sub.lastIndexOf("/") + 1 : prefix.length;
  const markers = new Set<string>();
  for (const file of files) {
    if (!file.startsWith(prefix)) continue;
    const relative = file.slice(start);
    const ios = expo && relative.startsWith("ios/") ? "ios/" : "";
    const name = relative.slice(ios.length);
    const bundle = name.split("/", 1)[0]!;
    const definition = /\.xcodeproj$/i.test(bundle) ? "project.pbxproj"
      : /\.xcworkspace$/i.test(bundle) ? "contents.xcworkspacedata" : null;
    if (definition) {
      markers.add(ios + bundle);
      // Sibling metadata can survive the loss of the build definition.
      if (name === bundle + "/" + definition) markers.add(relative);
    } else if (name === "project.yml" || name === "Package.swift") {
      markers.add(relative);
    }
  }
  return [...markers].sort().join("\0");
}

async function packPlanned(root: string, project: ProjectFiles, sub: string | undefined, expo: boolean, requested?: string): Promise<PackedProject> {
  // One fresh listing for either a disappearing source or a content change. A second
  // change can still be sent without build reuse, but a missing input must fail.
  let current = project;
  for (let attempt = 0; ; attempt++) {
    let packed: Packed | undefined;
    let keep = false;
    try {
      const before = await sourceContentFingerprint(root, current);
      packed = await packProjectFiles(root, current);
      const after = await sourceContentFingerprint(root, current);
      if (before === after || attempt > 0) {
        const fingerprint = before === after ? after : `volatile-${randomUUID()}`;
        const result = packedProjectDetails(packed, current.files, sub, expo, fingerprint);
        keep = true;
        return result;
      }
    } catch (error) {
      if (attempt > 0 || !vanishedProjectSource(error, root, current.files)) throw error;
    } finally {
      if (packed && !keep) fs.rmSync(packed.file, { force: true });
    }
    current = await projectFiles(root, "", undefined, null, true);
    if (!current.files.length) throw new CloudPhoneError("The project has no files to send.", "pack_failed");
    const next = cloudPhoneBuildFolder(current.files, requested, root);
    if (next.sub !== sub || next.expo !== expo || buildMarkers(project.files, sub, expo) !== buildMarkers(current.files, sub, expo)) {
      throw new CloudPhoneError("The project's build target changed while it was being packed. Try again.", "pack_failed");
    }
  }
}

function packedProjectDetails(packed: Packed, files: readonly string[], sub: string | undefined, expo: boolean, fingerprint: string): PackedProject {
  // The project's own shaders (a Swift package's show only when it builds: `metalProjects` keeps those).
  const inside = sub ? `${sub.replace(/\\/g, "/").replace(/\/+$/, "").replace(/\/[^/]+\.(xcodeproj|xcworkspace)$/i, "")}/` : "";
  const metal = files.some((file) => file.startsWith(inside) && /\.metal$/i.test(file));
  // Its dependency lockfiles: the build's dependency caches are saved again only when one changes. An Expo app's
  // first: its packages' (in its folder and each folder above, as a workspace's app installs: the build takes the
  // nearest) and its `ios/Podfile.lock`.
  const listed = new Set(files);
  const above = inside.split("/").filter(Boolean).map((_, index, parts) => parts.slice(0, parts.length - index).join("/") + "/");
  const expoLocks = expo
    ? [...[...above, ""].flatMap((dir) => CLOUD_PHONE_NODE_LOCKFILES.map((file) => `${dir}${file}`)), `${inside}ios/Podfile.lock`].filter((file) => listed.has(file))
    : [];
  const lockfiles = [...new Set([...expoLocks, ...files.filter((file) => file.startsWith(inside) && (/(^|\/)Package\.resolved$/.test(file) || file === `${inside}Podfile.lock`))])].slice(0, 20);
  return { ...packed, count: files.length, sub, expo, metal, lockfiles, fingerprint };
}

/** Sent for a `.ipa` or a device build: the cloud iPhone runs Simulator builds. */
export const DEVICE_BUILD = "That is a device build (.ipa). The cloud iPhone needs a Simulator build: for Expo/EAS set \"simulator\": true; for Flutter run flutter build ios --simulator.";

/** What a bundle's Info.plist says it is for: "iPhoneSimulator", "iPhoneOS", or null when it can't be told. */
export function supportedPlatformOf(bundle: string): string | null {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(path.join(bundle, "Info.plist"));
  } catch {
    return null;
  }
  // XML and binary plists both keep these names as plain bytes.
  const text = bytes.toString("latin1");
  if (text.includes("iPhoneSimulator")) return "iPhoneSimulator";
  if (text.includes("iPhoneOS")) return "iPhoneOS";
  return null;
}

/** A bundle id as Apple allows it: letters, digits, `-` and `.`. */
const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;

const readUInt = (bytes: Buffer, offset: number, size: number): number => {
  if (offset < 0 || offset + size > bytes.length) throw new RangeError("outside the plist");
  let value = 0;
  for (let index = 0; index < size; index += 1) value = value * 256 + bytes[offset + index]!;
  return value;
};

/**
 * One string value of a binary plist's top dictionary (`bplist00`), or null.
 * Only what an Info.plist key needs: the trailer, the offset table, a dict, and
 * ASCII or UTF-16 strings. Anything else, or a malformed file, is null.
 */
function binaryPlistString(bytes: Buffer, key: string): string | null {
  if (bytes.length < 40 || bytes.toString("latin1", 0, 8) !== "bplist00") return null;
  const trailer = bytes.length - 32;
  const offsetSize = bytes[trailer + 6]!;
  const refSize = bytes[trailer + 7]!;
  const count = readUInt(bytes, trailer + 8, 8);
  const top = readUInt(bytes, trailer + 16, 8);
  const tableAt = readUInt(bytes, trailer + 24, 8);
  const offsetOf = (ref: number): number => {
    if (ref >= count) throw new RangeError("no such object");
    return readUInt(bytes, tableAt + ref * offsetSize, offsetSize);
  };
  // A length in the marker's low half, or (0xF) in the int object after it.
  const lengthAt = (at: number): { length: number; start: number } => {
    const low = readUInt(bytes, at, 1) & 0x0f;
    if (low !== 0x0f) return { length: low, start: at + 1 };
    const size = 1 << (readUInt(bytes, at + 1, 1) & 0x0f);
    return { length: readUInt(bytes, at + 2, size), start: at + 2 + size };
  };
  const stringOf = (ref: number): string | null => {
    const at = offsetOf(ref);
    const type = readUInt(bytes, at, 1) >> 4;
    if (type !== 0x5 && type !== 0x6) return null;
    const { length, start } = lengthAt(at);
    const end = start + (type === 0x6 ? length * 2 : length);
    if (end > bytes.length) throw new RangeError("outside the plist");
    return type === 0x5
      ? bytes.toString("latin1", start, end)
      : Buffer.from(bytes.subarray(start, end)).swap16().toString("utf16le");
  };
  const dictAt = offsetOf(top);
  if (readUInt(bytes, dictAt, 1) >> 4 !== 0xd) return null;
  const { length, start } = lengthAt(dictAt);
  for (let index = 0; index < length; index += 1) {
    if (stringOf(readUInt(bytes, start + index * refSize, refSize)) !== key) continue;
    return stringOf(readUInt(bytes, start + (length + index) * refSize, refSize));
  }
  return null;
}

/**
 * The bundle id a `.app` names in its Info.plist (XML or binary), read here
 * before upload, or null when it can't be told.
 */
export function bundleIdOfApp(bundle: string): string | null {
  try {
    const bytes = fs.readFileSync(path.join(bundle, "Info.plist"));
    const id = bytes.toString("latin1", 0, 6) === "bplist"
      ? binaryPlistString(bytes, "CFBundleIdentifier")
      : /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>\s*([^<]*?)\s*<\/string>/.exec(bytes.toString("utf8"))?.[1] ?? null;
    return id && BUNDLE_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** A Mach-O binary (thin or fat, either byte order): its first four bytes. */
const MACH_O = new Set(["feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "bebafeca"]);

/** Whether a file of a `.app` must stay executable: a Mach-O binary (the app's own, a framework's) or a `#!` script. */
async function runsAsProgram(file: string): Promise<boolean> {
  const handle = await fs.promises.open(file, "r");
  try {
    const head = Buffer.alloc(4);
    const { bytesRead } = await handle.read(head, 0, 4, 0);
    return bytesRead === 4 && (MACH_O.has(head.toString("hex")) || head.toString("latin1", 0, 2) === "#!");
  } finally {
    await handle.close();
  }
}

/**
 * What a `.app` is, by its contents alone: sha-256 over each entry's path in
 * the bundle, kind, and bytes (a file's) or target (a symlink's), in path
 * order. The same app (Expo Go of one SDK, say) has one digest on every
 * machine and after any copy, so a registered build of it is found again
 * (`buildApp`); a change to any file is a new app. Modes are left out: a
 * Windows copy loses them, and what runs is decided by the bytes.
 */
export async function appDigest(appPath: string): Promise<string> {
  const hash = createHash("sha256");
  const walk = async (folder: string): Promise<void> => {
    const items = (await fs.promises.readdir(path.join(appPath, folder), { withFileTypes: true }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of items) {
      const name = folder ? `${folder}/${item.name}` : item.name;
      const full = path.join(appPath, ...name.split("/"));
      if (item.isSymbolicLink()) hash.update(`l\0${name}\0${(await fs.promises.readlink(full)).replace(/\\/g, "/")}\0`);
      else if (item.isDirectory()) {
        hash.update(`d\0${name}\0`);
        await walk(name);
      } else if (item.isFile()) {
        hash.update(`f\0${name}\0${(await fs.promises.stat(full)).size}\0`);
        for await (const chunk of fs.createReadStream(full)) hash.update(chunk as Buffer);
      }
    }
  };
  await walk("");
  return hash.digest("hex");
}

/**
 * A `.tar.gz` of one `.app` folder, whole: a bundle's own folders and files
 * are part of it. On Windows from an mtree list (`packWithMtree`): a bundle
 * unpacked there lost its executables' mode, so each Mach-O binary and script
 * goes up executable (else the phone can't start the app), and its symlinks
 * (a framework's `Versions/Current`) as symlinks.
 */
export async function packApp(appPath: string): Promise<Packed> {
  const parent = path.dirname(appPath);
  if (process.platform !== "win32") return packWithTar("app", (out) => tarInto("app", ["-czf", out, "-C", parent, path.basename(appPath)], { cwd: parent }));
  return packWithMtree("app", parent, async ({ source, stage }) => {
    const entries: MtreeEntry[] = [];
    const walk = async (folder: string): Promise<void> => {
      for (const item of await fs.promises.readdir(path.join(parent, folder), { withFileTypes: true })) {
        const name = `${folder}/${item.name}`;
        const full = path.join(parent, ...name.split("/"));
        if (item.isSymbolicLink()) entries.push({ name, link: (await fs.promises.readlink(full)).replace(/\\/g, "/") });
        else if (item.isDirectory()) await walk(name);
        else if (item.isFile()) entries.push({ name, mode: (await runsAsProgram(full)) ? "0755" : "0644", contents: tarCanOpen(name) ? source(name) : await stage(full, false) });
      }
    };
    await walk(path.basename(appPath));
    return entries;
  });
}

/** A file up to this size is compressed in memory on the thread pool; a larger one streams through deflate. */
const ZIP_IN_MEMORY_BYTES = 4 * 1024 ** 2;

/**
 * A `.zip` of one Simulator `.app` the way Revyl's own CLI makes one
 * (`ZipAppBundle` in RevylAI/revyl-cli `internal/build/artifact.go`), for
 * registering it as a build (`build.app_upload`; Revyl takes only a `.zip`
 * there): every entry under `<Name>.app/` at the top (never `Payload/`, which
 * is a device `.ipa`), the bundle's folder itself left out, its subfolders
 * and files in path order, deflated, each with its Unix mode, and each
 * symlink as one (a framework's `Versions/Current`), its target as its bytes
 * (`zipWriter.ts`). On Windows, where an unpacked bundle lost its modes, each
 * Mach-O binary and script goes in executable (`runsAsProgram`). Streamed to
 * disk, never held whole in memory. Over 2 GB or zip's plain limits it
 * throws, and the app goes through a runner instead.
 */
export async function packAppZip(appPath: string): Promise<Packed> {
  const parent = path.dirname(appPath);
  const out = path.join(os.tmpdir(), `ade-cloud-phone-app-${randomUUID()}.zip`);
  const zip = await createZipWriter(out, { maxBytes: UPLOAD_LIMIT_BYTES, tooLarge: () => new CloudPhoneError("The app is too large to send as one archive (2 GB or 65,535 files at most).", "pack_too_large") });
  const walk = async (folder: string): Promise<void> => {
    const items = (await fs.promises.readdir(path.join(parent, ...folder.split("/")), { withFileTypes: true }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of items) {
      const name = `${folder}/${item.name}`;
      const full = path.join(parent, ...name.split("/"));
      const stat = await fs.promises.lstat(full);
      if (item.isSymbolicLink()) {
        await zip.addKnown(name, ZIP_MODE_SYMLINK | 0o777, stat.mtime, Buffer.from((await fs.promises.readlink(full)).replace(/\\/g, "/"), "utf8"), false);
      } else if (item.isDirectory()) {
        await zip.addKnown(`${name}/`, ZIP_MODE_DIRECTORY | 0o755, stat.mtime, Buffer.alloc(0), false);
        await walk(name);
      } else if (item.isFile()) {
        // Windows keeps no Unix mode: an executable is told by its bytes.
        const permissions = process.platform === "win32" ? ((await runsAsProgram(full)) ? 0o755 : 0o644) : stat.mode & 0o777;
        if (stat.size <= ZIP_IN_MEMORY_BYTES) await zip.addKnown(name, ZIP_MODE_FILE | permissions, stat.mtime, await fs.promises.readFile(full), true);
        else await zip.addStreamed(name, ZIP_MODE_FILE | permissions, stat.mtime, full);
      }
    }
  };
  try {
    await walk(path.basename(appPath));
    return { file: out, ...(await zip.finish()) };
  } catch (error) {
    await zip.abort();
    fs.rmSync(out, { force: true });
    throw error;
  }
}

/** Create or truncate, never through a symlink (no `O_NOFOLLOW` on Windows, where `/tmp` isn't allowed). */
const WRITE_NO_FOLLOW = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);

/** The temp folders: the OS's, and on macOS and Linux `/tmp` too (`/private/tmp` on macOS, its real path). */
const tempRoots = (): string[] => (process.platform === "win32" ? [os.tmpdir()] : [...new Set([os.tmpdir(), "/tmp"])]);

/**
 * Where a capture or a build log is saved (`fallback`, a file name in the
 * temp folder, when none is asked for). Like the local simulator, which
 * refuses an out path outside its build root, only inside the calling project
 * or a temp folder; a relative path resolves under the project. Both sides are
 * compared as real paths, so `/tmp` and `/private/tmp` match, and a symlink
 * inside an allowed folder that points out of it is caught.
 */
export function outputTarget(requested: string | undefined, projectRoot: string | null, fallback: string): string {
  const temp = os.tmpdir();
  if (!requested) return path.join(temp, fallback);
  const target = path.resolve(projectRoot ?? temp, requested);
  const allowed = [projectRoot, ...tempRoots()].filter((root): root is string => Boolean(root)).some((root) => {
    if (!fs.existsSync(root)) return isPathInside(target, root);
    try {
      resolvePathWithinRoot(root, target, { allowMissing: true });
      return true;
    } catch (error) {
      if (isPathEscapeError(error)) return false;
      throw error;
    }
  });
  if (!allowed) {
    throw new CloudPhoneError(
      `${target} is outside ${projectRoot ? `the project (${projectRoot}) and ` : ""}the temp folder. outPath must be a path inside ${projectRoot ? "one of them; a relative path resolves under the project" : "the temp folder"}.`,
      "out_path_outside_root",
    );
  }
  return target;
}


/** The workspace folder a project unpacks into: the same one each time, so builds stay incremental. */
export function cloudPhoneProjectName(root: string): string {
  const base = path.basename(root).replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 40) || "project";
  return `${base}-${createHash("sha256").update(path.resolve(root).toLowerCase()).digest("hex").slice(0, 12)}`;
}

/**
 * Writes a capture or a log to `outputTarget`'s answer, checked again first
 * (a link planted while the phone worked is refused), creating its folder and
 * never following a symlink.
 */
export function writeOutput(target: string, requested: string | undefined, projectRoot: string | null, data: Buffer | string): void {
  if (requested) outputTarget(requested, projectRoot, path.basename(target));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const fd = fs.openSync(target, WRITE_NO_FOLLOW, 0o600);
  try {
    fs.writeFileSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
}
