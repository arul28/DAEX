/**
 * Where a file sent from the owner's phone goes: `<home>/DAEX Inbox`, one fixed
 * folder of the user who runs the brain. It is not in Downloads, because macOS
 * holds `open()` there until a person answers a privacy prompt at the Mac.
 *
 * The phone gives a name, never a path. A save never replaces a file, never
 * goes through a link, and shows the file only when it is whole: the bytes go
 * to a hidden file first, and a hard link, which fails when the name is taken,
 * gives it its name. Before that it gets the system's "downloaded" mark, so
 * Gatekeeper and SmartScreen check it like any download. Nothing here opens or
 * runs a file.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { MACHINE_DESKTOP_ERROR_CODES as CODES, MACHINE_DESKTOP_INBOX_FOLDER } from "../../../../desktop/src/shared/types/machineDesktop";
import { MachineDesktopError } from "./machineDesktopError";
import { fail } from "./machineDesktopInput";

/** Left free on the disk after a save, like a tool install's headroom. */
const FREE_HEADROOM_BYTES = 256 * 1024 * 1024;
const RAW_NAME_MAX = 1024;
/** Below every file system's 255, with room for ` (99)` and a Windows path. */
const NAME_MAX_BYTES = 180;
const EXTENSION_MAX_BYTES = 16;
const NAME_TRIES = 100;
const MARK_TIMEOUT_MS = 5_000;
/** Windows devices, with or without an extension. Refused on every host, so a file can move between them. */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(\.|$)/iu;

export type MachineDesktopInbox = {
  /** Makes the folder and checks it and the free space, before any bytes arrive. */
  prepare(bytes: number): Promise<void>;
  /** Saves whole bytes. `stillAllowed` is asked again just before the file appears. */
  save(args: { name: string; data: Buffer; stillAllowed: () => boolean }): Promise<{ name: string; path: string }>;
};

function splitName(name: string): { stem: string; extension: string } {
  const extension = path.posix.extname(name);
  return extension.length > 1 && Buffer.byteLength(extension) <= EXTENSION_MAX_BYTES
    ? { stem: name.slice(0, -extension.length), extension }
    : { stem: name, extension: "" };
}

/** A plain visible file name, safe on every host: no path, control or direction character, or device name. */
export function machineDesktopInboxName(value: unknown): string {
  if (typeof value !== "string" || value.length > RAW_NAME_MAX) fail(CODES.invalidArgs, "The file needs a shorter name.");
  const cleaned = value
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]/gu, "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/^[.\s]+|[.\s]+$/gu, "") || "file";
  const { stem, extension } = splitName(WINDOWS_RESERVED.test(cleaned) ? `_${cleaned}` : cleaned);
  let short = "";
  let bytes = Buffer.byteLength(extension);
  for (const character of stem) {
    bytes += Buffer.byteLength(character);
    if (bytes > NAME_MAX_BYTES) break;
    short += character;
  }
  return `${short.replace(/[.\s]+$/gu, "")}${extension}`;
}

const errnoOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | null)?.code;

/** For people, without the system's text: that names paths. */
function notSaved(error: unknown): MachineDesktopError {
  if (error instanceof MachineDesktopError) return error;
  const code = errnoOf(error);
  const why = code === "ENOSPC" || code === "EDQUOT"
    ? "There is not enough free space on the computer."
    : code === "EACCES" || code === "EPERM" || code === "EROFS"
      ? `The computer does not let DAEX write to the ${MACHINE_DESKTOP_INBOX_FOLDER} folder.`
      : "The computer could not save the file.";
  return new MachineDesktopError(CODES.fileNotSaved, why);
}

/**
 * The mark a browser puts on a download. It belongs to the file, not to its
 * name, so the hard link that shows the file has it from the start. Linux has
 * no such mark.
 */
async function markDownloaded(file: string): Promise<void> {
  if (process.platform === "darwin") {
    const seconds = Math.floor(Date.now() / 1000).toString(16);
    await promisify(execFile)("/usr/bin/xattr", ["-w", "com.apple.quarantine", `0081;${seconds};DAEX;`, file], { timeout: MARK_TIMEOUT_MS });
  } else if (process.platform === "win32") {
    // Zone 3 is the internet.
    await fs.promises.writeFile(`${file}:Zone.Identifier`, "[ZoneTransfer]\r\nZoneId=3\r\n");
  }
}

export function createMachineDesktopInbox(args: {
  /** Separates this brain's unfinished file from another DAEX install's. */
  adeDir: string;
  /** The user's home; tests pass their own. */
  home?: string;
  freeBytes?: (dir: string) => Promise<number>;
  markDownloaded?: (file: string) => Promise<void>;
}): MachineDesktopInbox {
  const folder = path.join(args.home ?? os.homedir(), MACHINE_DESKTOP_INBOX_FOLDER);
  // One fixed name, so the next save clears what a crash left behind. No sent
  // name starts with a dot, so none can take it.
  const tempName = `.daex-${createHash("sha256").update(path.resolve(args.adeDir)).digest("hex").slice(0, 12)}.part`;
  // Windows shows dot files. Hide the staging directory, never the file itself:
  // hard links share the file's attributes, including the hidden bit.
  const staging = process.platform === "win32" ? path.join(folder, tempName) : null;
  const unfinished = staging ? path.join(staging, "pending") : path.join(folder, tempName);
  const freeBytes = args.freeBytes ?? (async (dir: string) => {
    const stats = await fs.promises.statfs(dir);
    return stats.bavail * stats.bsize;
  });

  const mark = args.markDownloaded ?? markDownloaded;

  /** The folder's identity, when it is a real folder (no link, no junction) that only this user owns. */
  const checkFolder = async (dir = folder): Promise<string> => {
    const stat = await fs.promises.lstat(dir, { bigint: true });
    const uid = process.getuid?.();
    const foreign = uid !== undefined && (stat.uid !== BigInt(uid) || (stat.mode & 0o002n) !== 0n);
    if (!stat.isDirectory() || foreign) {
      fail(CODES.fileNotSaved, `${MACHINE_DESKTOP_INBOX_FOLDER} in the home folder is not a private folder of this user. Rename it at the computer first.`);
    }
    return `${stat.dev}:${stat.ino}`;
  };

  const save: MachineDesktopInbox["save"] = async ({ name, data, stillAllowed }) => {
    const requireAllowed = (): void => {
      if (!stillAllowed()) fail(CODES.fileLost, "Control of the desktop changed, so the file was not saved.");
    };
    const before = await checkFolder();
    if (staging) {
      await fs.promises.mkdir(staging).catch((error: unknown) => {
        if (errnoOf(error) !== "EEXIST") throw error;
      });
      await checkFolder(staging);
      const attrib = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "attrib.exe");
      await promisify(execFile)(attrib, ["+H", staging], { windowsHide: true, timeout: MARK_TIMEOUT_MS });
    }
    // Unlinks a planted link itself; `wx` then never follows one.
    await fs.promises.rm(unfinished, { force: true });
    try {
      const handle = await fs.promises.open(unfinished, "wx", 0o600);
      let written: bigint;
      try {
        await handle.writeFile(data);
        await handle.sync();
        // Only the inode: Windows can give another device number for a handle than for a path.
        written = (await handle.stat({ bigint: true })).ino;
      } finally {
        await handle.close();
      }
      // A file that cannot be marked is not saved.
      await mark(unfinished);
      // The folder and the file are still the ones checked and written.
      const there = await fs.promises.lstat(unfinished, { bigint: true });
      if (await checkFolder() !== before || there.ino !== written) {
        fail(CODES.fileNotSaved, `The ${MACHINE_DESKTOP_INBOX_FOLDER} folder changed while the file was saved.`);
      }
      const { stem, extension } = splitName(name);
      for (let index = 0; index < NAME_TRIES; index += 1) {
        const finalName = index === 0 ? name : `${stem} (${index})${extension}`;
        const target = path.join(folder, finalName);
        requireAllowed();
        try {
          await fs.promises.link(unfinished, target);
          return { name: finalName, path: target };
        } catch (error) {
          if (errnoOf(error) !== "EEXIST") throw error;
        }
      }
      return fail(CODES.fileNotSaved, `${MACHINE_DESKTOP_INBOX_FOLDER} already has too many files with this name.`);
    } finally {
      // Scanners can briefly keep the Windows file busy after publication.
      for (let attempt = 0; ; ++attempt) {
        try {
          await fs.promises.rm(unfinished, { force: true });
          break;
        } catch (error) {
          if (!staging || attempt >= 3 || !["EPERM", "EBUSY", "EACCES"].includes(errnoOf(error) ?? "")) break;
          await new Promise<void>((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
        }
      }
      if (staging) await fs.promises.rmdir(staging).catch(() => undefined);
    }
  };

  // Saves share the one unfinished file, so they run one after another.
  let last: Promise<unknown> = Promise.resolve();
  return {
    async prepare(bytes) {
      try {
        await fs.promises.mkdir(folder, { mode: 0o700 }).catch((error: unknown) => {
          if (errnoOf(error) !== "EEXIST") throw error;
        });
        await checkFolder();
        if (await freeBytes(folder) < bytes + FREE_HEADROOM_BYTES) {
          fail(CODES.fileNotSaved, "There is not enough free space on the computer.");
        }
      } catch (error) {
        throw notSaved(error);
      }
    },
    save(file) {
      const work = last.then(() => save(file)).catch((error: unknown) => {
        throw notSaved(error);
      });
      last = work.catch(() => undefined);
      return work;
    },
  };
}
