import fs from "node:fs";
import path from "node:path";
import { decodeGitVarint } from "../lanes/gitIndexStatPatcher";
import { resolveGitMetadataDirectory } from "../projects/worktreeParent";

/** The links and the submodules that git tracks in a checkout, as paths from its top. For a split index, `links` can also name ordinary files. */
export type GitIndexLinks = { links: string[]; submodules: string[] };
/** A split index names the file that it goes on from, and leaves out the name of an entry that it replaces there. */
type IndexFile = GitIndexLinks & { shared?: string; replacesLink?: boolean };

const MODE_OFFSET = 24;
const HASH_OFFSET = 40;
/** SHA-1, then SHA-256: only the length of the whole file tells which one a repository uses. */
const HASH_SIZES = [20, 32];

/** One index file, with every name as a link for `allNames`. Null when the file does not have this form. */
function parse(index: Buffer, hashSize: number, allNames: boolean): IndexFile | null {
  const end = index.length - hashSize;
  if (end < 12 || index.toString("latin1", 0, 4) !== "DIRC") return null;
  const version = index.readUInt32BE(4);
  if (version < 2 || version > 4) return null;
  const found: IndexFile = { links: [], submodules: [] };
  let at = 12;
  let name: Buffer = Buffer.alloc(0);
  for (let left = index.readUInt32BE(8); left > 0; left -= 1) {
    const start = at;
    const flags = start + HASH_OFFSET + hashSize;
    if (flags + 2 > end) return null;
    at = flags + ((index.readUInt16BE(flags) & 0x4000) !== 0 ? 4 : 2);
    let kept: Buffer | null = null;
    if (version === 4) {
      const cut = decodeGitVarint(index, at, end);
      if (!cut || cut.value > name.length) return null;
      kept = name.subarray(0, name.length - cut.value);
      at = cut.nextOffset;
    }
    const nul = index.indexOf(0, at);
    if (nul < 0 || nul >= end) return null;
    name = kept ? Buffer.concat([kept, index.subarray(at, nul)]) : index.subarray(at, nul);
    // Up to version 3, zeros fill an entry to a multiple of 8.
    at = kept ? nul + 1 : start + ((nul - start + 8) & ~7);
    const type = index.readUInt32BE(start + MODE_OFFSET) & 0o170000;
    const list = type === 0o160000 ? found.submodules : type === 0o120000 || allNames ? found.links : null;
    if (!list) continue;
    const text = name.toString("utf8");
    // Nobody can look up a name that is no UTF-8.
    if (text.includes("\uFFFD")) return null;
    if (text) list.push(text);
    else found.replacesLink = true;
  }
  while (at + 8 <= end) {
    if (index.toString("latin1", at, at + 4) === "link") found.shared = index.toString("hex", at + 8, at + 8 + hashSize);
    at += 8 + index.readUInt32BE(at + 4);
  }
  return at === end ? found : null;
}

function read(file: string, allNames = false): IndexFile | null {
  const index = fs.readFileSync(file);
  for (const hashSize of HASH_SIZES) {
    const found = parse(index, hashSize, allNames);
    if (found) return found;
  }
  return null;
}

/**
 * Reads the links that git tracks from its index file. No program starts, so a
 * check that cannot wait stays short, and a `git.exe` of the project cannot run.
 * Null when the file has a form that this reader does not know.
 */
export function readGitIndexLinks(top: string): GitIndexLinks | null {
  const gitDir = resolveGitMetadataDirectory(top);
  if (!gitDir) return null;
  const file = path.join(gitDir, "index");
  try {
    // A new repository has no index.
    if (!fs.statSync(file, { throwIfNoEntry: false })) return { links: [], submodules: [] };
    const found = read(file);
    if (!found?.shared || /^0+$/.test(found.shared)) return found;
    const shared = read(path.join(gitDir, `sharedindex.${found.shared}`), found.replacesLink);
    return shared && { links: [...found.links, ...shared.links], submodules: [...found.submodules, ...shared.submodules] };
  } catch {
    return null;
  }
}
