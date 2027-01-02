import { createHash } from "node:crypto";
import { verifyCommentableLines } from "../../../shared/verify/verifyGithubFormat";

/** One file of a pull request's diff. */
export type VerifyDiffFile = {
  path: string;
  patch: string;
  /** Lines of the new file that the diff shows: a comment can go on these. */
  lines: ReadonlySet<number>;
};

/** More diff than this in one prompt and a model starts to skim. */
export const VERIFY_SHARD_CHARS = 30_000;
const MAX_SHARDS = 4;

const ESCAPES: Readonly<Record<string, string>> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };
/** A name as git writes it when it has a quote, a backslash or a control character: in quotes, with C's escapes. */
const unquoted = (raw: string): string => (raw.startsWith('"') && raw.endsWith('"')
  ? raw.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, code: string) => (code.length === 3 ? String.fromCharCode(parseInt(code, 8)) : ESCAPES[code] ?? code)) : raw);

/** The file of a patch without lines: moved, given another mode, or empty. Null for a binary file, which has nothing to read. */
function fileWithoutLines(patch: string): VerifyDiffFile | null {
  if (!/^(?:rename to|new mode|new file mode|deleted file mode) /m.test(patch) || /^(?:Binary files|GIT binary patch)/m.test(patch)) return null;
  const moved = /^rename to (.+)$/m.exec(patch)?.[1];
  // Without a move both names in the header are the same one.
  const header = /^diff --git (.+)$/m.exec(patch)?.[1]?.replace(/\r$/, "") ?? "";
  const path = moved ? unquoted(moved.replace(/\r$/, "")) : unquoted(header.slice((header.length + 1) / 2)).replace(/^b\//, "");
  return path ? { path, patch, lines: new Set() } : null;
}

/** The files of `git diff --no-color --no-ext-diff` output. A binary file has no lines to read and is left out. */
export function parseVerifyDiff(text: string): VerifyDiffFile[] {
  return text.split(/^(?=diff --git )/m).flatMap((patch) => {
    const named = /^\+\+\+ (.+)$/m.exec(patch)?.[1]?.replace(/[\t\r]+$/, "");
    const old = /^--- (.+)$/m.exec(patch)?.[1]?.replace(/[\t\r]+$/, "");
    const hunks = patch.search(/^@@ /m);
    if (!named || !old || hunks < 0) return [fileWithoutLines(patch)].filter((file) => file !== null);
    const path = unquoted(named === "/dev/null" ? old : named).replace(/^[ab]\//, "");
    return [{ path, patch, lines: named === "/dev/null" ? new Set<number>() : verifyCommentableLines(patch.slice(hunks)) }];
  });
}

export type VerifyShard = {
  files: VerifyDiffFile[];
  /** The diff to show. */
  text: string;
  /** Files that did not fit: the reviewer reads these itself. */
  unshown: string[];
};

/**
 * The diff in parts of at most `VERIFY_SHARD_CHARS`, files kept whole and in the order given. A diff
 * too large for four parts names its remaining files instead of showing them, so nothing is dropped unsaid.
 */
export function shardVerifyDiff(files: readonly VerifyDiffFile[]): VerifyShard[] {
  const shards: VerifyShard[] = [];
  let room = 0;
  const spill: VerifyDiffFile[] = [];
  for (const file of files) {
    const size = file.patch.length;
    if (size <= room) {
      const shard = shards[shards.length - 1]!;
      shard.files.push(file);
      shard.text += file.patch;
      room -= size;
    } else if (shards.length < MAX_SHARDS) {
      const fits = size <= VERIFY_SHARD_CHARS;
      shards.push({ files: [file], text: fits ? file.patch : file.patch.slice(0, VERIFY_SHARD_CHARS), unshown: fits ? [] : [file.path] });
      room = VERIFY_SHARD_CHARS - size;
    } else {
      spill.push(file);
    }
  }
  spill.forEach((file, at) => {
    const shard = shards[at % shards.length]!;
    shard.files.push(file);
    shard.unshown.push(file.path);
  });
  return shards;
}

/** The same order for the same seed, so a review can be read again the way it ran. */
export function shuffledFor<T extends { path: string }>(files: readonly T[], seed: string): T[] {
  const rank = (file: T) => createHash("sha256").update(`${seed}\0${file.path}`).digest("hex");
  return files.map((file) => ({ file, at: rank(file) })).sort((a, b) => (a.at < b.at ? -1 : 1)).map(({ file }) => file);
}

const TEST_FILE_RE = /(?:^|\/)(?:__tests__|__mocks__|tests?|fixtures?|mocks?|stories)\/|\.(?:test|spec|stories|story)\.[a-z0-9]+$|_test\.(?:go|py)$|(?:^|\/)test_[^/]+\.py$/i;
/** Case-sensitive Swift test suffix so production files like `Latest.swift` or `Contest.swift` stay Tier 0. */
const SWIFT_TEST_FILE_RE = /Tests?\.swift$/;
const LOW_PRIORITY_FILE_RE = /(?:^|\/)docs\/|(?:^|\/)(?:changelog|license|copying|notice)(?:\.(?:md|txt|rst))?$|(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|Podfile\.lock|Gemfile\.lock|poetry\.lock|uv\.lock|go\.sum|composer\.lock|Package\.resolved|vitest\.durations\.json)$|\.(?:md|txt|rst|snap|lock|min\.js|min\.css)$/i;

/** 0 = production code, 1 = tests/fixtures/stories, 2 = docs/lockfiles/snapshots. */
export function verifyDiffFilePriority(filePath: string): 0 | 1 | 2 {
  const normalized = filePath.replace(/\\/g, "/").trim();
  if (LOW_PRIORITY_FILE_RE.test(normalized)) return 2;
  if (TEST_FILE_RE.test(normalized) || SWIFT_TEST_FILE_RE.test(normalized)) return 1;
  return 0;
}

/**
 * Orders diff files so production code is sharded and reviewed before tests, docs, and lockfiles.
 * Preserves the caller's chosen intra-tier order (`forward`, `reversed`, or deterministic `shuffled`)
 * so large PRs never starve production code behind lockfiles or doc churn.
 */
export function prioritizeVerifyDiffFiles<T extends { path: string }>(
  files: readonly T[],
  withinTier: (tierFiles: T[]) => T[] = (tierFiles) => tierFiles,
): T[] {
  const tiers: [T[], T[], T[]] = [[], [], []];
  for (const file of files) tiers[verifyDiffFilePriority(file.path)].push(file);
  return [...withinTier(tiers[0]), ...withinTier(tiers[1]), ...withinTier(tiers[2])];
}
