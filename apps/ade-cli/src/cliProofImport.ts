/**
 * `daex proof attach <path>` for a picture or video outside the workspace
 * (`~/Desktop/demo.mov`, `D:\captures\after.png`).
 *
 * The brain files proof only from its own import roots, and that stays so.
 * The CLI, which runs as the person's own shell, copies the file into the
 * project's proof cache first and attaches the copy. Proof is shown in the
 * app, synced to phones and posted to PRs, so only real pictures and videos
 * come in this way, judged by their bytes, and never through a link or from a
 * folder that holds credentials or an agent's own files.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveAdeLayout } from "../../desktop/src/shared/adeLayout";
import { ADE_DIR_NAMES } from "../../desktop/src/shared/adeDirNames";
import { HEIC_FTYP_BRANDS, sniffWebPictureType, WEB_PICTURE_EXTENSIONS } from "../../desktop/src/shared/imageSniff";
import { resolveTempImportRoots } from "../../desktop/src/main/services/computerUse/computerUseArtifactBrokerService";
import { validateAttachmentSourcePath } from "../../desktop/src/main/services/ipc/attachmentSourcePathGuard";
import { isPathInside } from "../../desktop/src/main/services/shared/pathCompare";
import { sameFileIdentity } from "../../desktop/src/main/services/shared/utils";
import { CliUsageError } from "./cli";

export const MAX_IMPORTED_PROOF_BYTES = 512 * 1024 * 1024;
/** Enough for an `ftyp` box with many brands and a WebM header's DocType. */
const HEAD_BYTES = 4_096;

const SENSITIVE_NAMES: ReadonlySet<string> = new Set([
  ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".gcloud", ".password-store",
  ".claude", ".codex", ".cursor", ".gemini",
  "keychains", "credentials", ".git-credentials", ".netrc", ".npmrc", ".pypirc",
]);
/** Any DAEX home or project folder, of every channel (`.ade`, `.daex-beta`), and any `.env*`. */
const SENSITIVE_PREFIXES: readonly string[] = [...ADE_DIR_NAMES.map((name) => name.toLowerCase()), ".env"];

/** Case never counts, on any system: a second spelling must not open the folder. */
function hasSensitiveName(target: string): boolean {
  return target.split(/[\\/]+/).some((segment) => {
    const name = segment.toLowerCase();
    return SENSITIVE_NAMES.has(name) || SENSITIVE_PREFIXES.some((prefix) => name.startsWith(prefix));
  });
}

const MP4_BRANDS = /^(?:isom|iso[2-9a-c]|mp4[12]|avc1|hvc1|hev1|av01|dash|msdh|MSNV|M4V[ HP]|3gp.|3g2.|f4v |cmf[cs2])$/;

/** The extension for the picture or video type an `ftyp` box names, or null (audio, or not known). */
function isoMediaExtension(head: Uint8Array): string | null {
  const ascii = (at: number): string => String.fromCharCode(...head.subarray(at, at + 4));
  if (head.length < 16 || ascii(4) !== "ftyp") return null;
  const size = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(0);
  const end = Math.min(size, head.length);
  const major = ascii(8);
  const brands = [major];
  // After the major brand and its version, the compatible brands.
  for (let at = 16; at + 4 <= end; at += 4) brands.push(ascii(at));
  if (major === "qt  ") return "mov";
  // A generic still-image brand first (`mif1`): the others name the codec.
  if (/^(?:mif1|msf1|avif|avis)$/.test(major) || HEIC_FTYP_BRANDS.has(major)) {
    if (brands.some((brand) => brand === "avif" || brand === "avis")) return "avif";
    return brands.some((brand) => HEIC_FTYP_BRANDS.has(brand)) ? "heic" : "heif";
  }
  return MP4_BRANDS.test(major) ? "mp4" : null;
}

/** The extension of the picture or video these leading bytes start, or null for anything else. */
export function proofMediaExtension(head: Uint8Array): string | null {
  const picture = sniffWebPictureType(head);
  if (picture) return WEB_PICTURE_EXTENSIONS[picture]!;
  // WebM is Matroska whose header says so; a plain `.mkv` is not played in the app.
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    return Buffer.from(head.subarray(0, 64)).includes("webm") ? "webm" : null;
  }
  return isoMediaExtension(head);
}

function readHead(file: string): Buffer {
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(HEAD_BYTES);
    return head.subarray(0, fs.readSync(fd, head, 0, HEAD_BYTES, 0));
  } finally {
    fs.closeSync(fd);
  }
}

const refuse = (reason: string): CliUsageError => new CliUsageError(reason);
const notMedia = (file: string): CliUsageError => refuse(
  `${file} is not a picture or video DAEX can file. From outside the workspace only images and videos can be attached (PNG, JPEG, WebP, GIF, HEIC, AVIF, MP4, MOV, WebM), and the file's contents decide, not its name. Move a log or other file into your lane worktree to attach it.`,
);

/**
 * On Windows a folder link can lead to a network share, and only looking
 * through it signs in to that server. So each part of the path is read as a
 * link, top down, before anything follows it.
 */
function leadsToNetworkShare(folder: string): boolean {
  if (process.platform !== "win32") return false;
  let pending = path.resolve(folder);
  for (let hops = 0; hops < 40; hops += 1) {
    if (/^[\\/]{2}(?![?.][\\/][a-z]:)/i.test(pending)) return true;
    const root = path.parse(pending).root;
    const parts = pending.slice(root.length).split(/[\\/]+/).filter(Boolean);
    let at = root;
    let next: string | null = null;
    for (const [index, part] of parts.entries()) {
      const entry = path.join(at, part);
      if (fs.lstatSync(entry).isSymbolicLink()) {
        const target = fs.readlinkSync(entry);
        next = path.resolve(at, target, ...parts.slice(index + 1));
        break;
      }
      at = entry;
    }
    if (next == null) return false;
    pending = next;
  }
  return true;
}

/** The folders the brain imports from itself: a file there is attached where it is. */
function workspaceRoots(roots: { projectRoot: string; workspaceRoot: string }): string[] {
  return [
    roots.projectRoot,
    roots.workspaceRoot,
    resolveAdeLayout(roots.projectRoot).worktreesDir,
    ...resolveTempImportRoots(),
    path.join(os.homedir(), ".agent-browser"),
  ].flatMap((root) => {
    try {
      return [fs.realpathSync.native(root)];
    } catch {
      return [];
    }
  });
}

/**
 * The path to attach for `file`: itself when the brain can read it where it
 * is, else a checked copy in the project's proof cache, which the caller
 * removes once filed. Throws the reason a file may not be imported.
 */
export function importExternalProofMedia(
  file: string,
  roots: { projectRoot: string; workspaceRoot: string },
): { path: string; imported: boolean } {
  // Before any read: looking up a UNC path signs in to that server.
  if (/^[\\/]{2}/.test(file)) throw refuse(`${file} is on a network share. Copy it to a local folder first.`);
  if (file.includes("\0") || (process.platform === "win32" && file.replace(/^[a-z]:/i, "").includes(":"))) {
    throw refuse(`${file} is not a plain file path.`);
  }
  let parent: string;
  let before: fs.Stats;
  let onNetwork: boolean;
  try {
    onNetwork = leadsToNetworkShare(path.dirname(file));
  } catch {
    throw refuse(`No file at ${file}.`);
  }
  if (onNetwork) throw refuse(`${file} is on a network share. Copy it to a local folder first.`);
  try {
    // The folder's own links are resolved (`/tmp` and `/var` are links on a
    // Mac); both spellings are checked below. The file itself may not be one.
    parent = fs.realpathSync.native(path.dirname(file));
    before = fs.lstatSync(file);
  } catch {
    throw refuse(`No file at ${file}.`);
  }
  const real = path.join(parent, path.basename(file));
  if (workspaceRoots(roots).some((root) => isPathInside(real, root))) return { path: file, imported: false };

  if (before.isSymbolicLink()) throw refuse(`${file} is a link. Attach the file it points to.`);
  if (!before.isFile()) throw refuse(`${file} is not a file.`);
  let canonical: string;
  try {
    canonical = validateAttachmentSourcePath(real, { projectRoot: roots.projectRoot });
  } catch {
    canonical = "";
  }
  if (!canonical || hasSensitiveName(file) || hasSensitiveName(canonical)) {
    throw refuse(`${file} is in a folder that holds credentials, settings or agent data, so it cannot be attached. If it is a picture or video you made, copy it to your lane worktree first.`);
  }
  if (before.size > MAX_IMPORTED_PROOF_BYTES) {
    throw refuse(`${file} is over ${MAX_IMPORTED_PROOF_BYTES / (1024 * 1024)} MiB, the most a file from outside the workspace can have.`);
  }
  const extension = proofMediaExtension(readHead(canonical));
  if (!extension) throw notMedia(file);

  const cache = path.join(resolveAdeLayout(roots.projectRoot).tmpDir, "proof-imports");
  fs.mkdirSync(cache, { recursive: true });
  const copy = path.join(cache, `${randomUUID()}.${extension}`);
  try {
    fs.copyFileSync(canonical, copy, fs.constants.COPYFILE_EXCL);
    // The file could have been swapped since it was checked: the copy is what
    // gets filed, so the copy is what has to be the picture or video.
    const after = fs.lstatSync(real);
    const copied = fs.lstatSync(copy);
    if (
      !after.isFile() || !sameFileIdentity(before, after)
      || copied.size !== before.size || proofMediaExtension(readHead(copy)) !== extension
    ) {
      throw refuse(`${file} changed while it was being copied. Try again.`);
    }
  } catch (error) {
    fs.rmSync(copy, { force: true });
    throw error;
  }
  return { path: copy, imported: true };
}
