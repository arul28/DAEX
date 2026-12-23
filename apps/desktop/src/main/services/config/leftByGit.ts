import fs from "node:fs";
import path from "node:path";
import { FILE_TIME_GRAIN_MS } from "../shared/fileTimes";
import { ANSWER_MAX_BYTES, ask, askIfThere, TOO_LONG, tooLong, Unanswered, type Asking } from "./gitAsk";

/**
 * Files that git wrote and never came to name in its index. A pull, a merge or
 * a rebase can stop halfway, on its own or because the repository has something
 * this disk or git can't handle, and a later one can finish without them.
 *
 * Such a file says what git writes for a commit that was there to be pulled at
 * that moment, or for the merge of that commit with the person's own. A
 * person's own file can have the same name as one in the repository, but not
 * the same text.
 */

/** A commit where a ref stood, and from when until when by this computer's clock. */
type Position = { commit: string; tree: string; from: number; until: number };

/** Where a ref stood, the latest first, by the log git keeps of it. */
function* positionsOf(root: string, ref: string, most: number): Asking<Position[]> {
  const log = yield* askIfThere(root, ["log", "-g", "-n", String(most), "--date=unix", "--format=%H %T %gd", ref, "--"]);
  let until = Infinity;
  return log.split("\n").flatMap((line) => {
    const [, commit, tree, at] = /^(\w+) (\w+) .*@\{(\d+)\}$/.exec(line) ?? [];
    if (!commit || !tree) return [];
    const position = { commit, tree, from: Number(at) * 1000, until };
    until = position.from;
    return [position];
  });
}

/** Where git can have been asked to take files from: the branch this one follows, the main one of each remote, and what was fetched last. */
function* positionsToPull(root: string): Asking<Position[]> {
  const positions: Position[] = [];
  const refs = yield* ask(root, ["for-each-ref", "--format=%(if)%(HEAD)%(then)%(upstream)%(end)%0a%(symref)", "refs/heads", "refs/remotes/*/HEAD"]);
  for (const ref of new Set(refs.split("\n").filter(Boolean))) positions.push(...yield* positionsOf(root, ref, 50));
  // There is no log of when it stood at what. A pull that finished has it in HEAD.
  const last = yield* askIfThere(root, ["log", "-n", "1", "--ignore-missing", "--format=%H %T", "FETCH_HEAD", "^HEAD", "--"]);
  const [commit, tree] = last.trim().split(" ");
  if (commit && tree) positions.push({ commit, tree, from: -Infinity, until: Infinity });
  return positions;
}

/** Git's id for a tree with nothing in it, by the length of the ids a repository has. */
const EMPTY_TREES: Record<number, string> = {
  40: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  64: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};
const emptyTreeLike = (tree: string): string => EMPTY_TREES[tree.length]!;
/** Names copied from one tree to the next, for all trees together. */
const MOST_COPIED = 1_000_000;

/** By tree: the files it has, by name, and whether each is a link. */
type NamesInTrees = ReadonlyMap<string, ReadonlyMap<string, boolean>>;

/** What each of these trees has in the places `specs` names. There can be very many files: only the `wanted` ones are kept. */
function* namesInTrees(root: string, specs: readonly string[], trees: readonly string[], wanted: (gitName: string) => boolean): Asking<NamesInTrees> {
  const all = [...new Set(trees)];
  const found = new Map<string, Map<string, boolean>>();
  let copied = 0;
  const compare = function* (pairs: ReadonlyArray<readonly [from: string, to: string]>): Asking<void> {
    if (pairs.length === 0) return;
    const input = pairs.map(([from, to]) => `${from} ${to}\n`).join("");
    // Each pair on a line, and after it for each file `:<mode> <mode> <id> <id> <status>`, a NUL, the name, a NUL.
    const fields = (yield* ask(root, ["diff-tree", "--stdin", "-r", "-z", "--raw", "--no-renames", "--", ...specs], input)).split("\0");
    let tree = "";
    /** The names in `tree`: those in the one before it, copied at the first difference. */
    let names: Map<string, boolean> | undefined;
    let isOwn = false;
    for (let at = 0; at < fields.length; at += 2) {
      const heads = fields[at]!.split("\n");
      const change = heads.pop()!;
      for (const head of heads) {
        const [from, to] = head.split(" ") as [string, string];
        tree = to;
        isOwn = from === emptyTreeLike(to);
        names = isOwn ? new Map() : found.get(from);
        if (names) found.set(tree, names);
      }
      const mode = /^:\d+ (\d+) /.exec(change)?.[1];
      if (!mode || !names) continue;
      const name = fields[at + 1]!;
      // Gone, or a submodule: of that git makes an empty folder.
      const link = mode === "000000" || mode === "160000" ? undefined : mode === "120000";
      if (names.get(name) === link || (link !== undefined && !wanted(name))) continue;
      if (!isOwn) {
        copied += names.size;
        if (copied > MOST_COPIED) throw tooLong();
        names = new Map(names);
        found.set(tree, names);
        isOwn = true;
      }
      if (link === undefined) names.delete(name);
      else names.set(name, link);
    }
  };
  // Each against the one before it: git skips the folders that two trees share.
  yield* compare(all.map((tree, at) => [all[at - 1] ?? emptyTreeLike(tree), tree]));
  // Git says nothing for a pair when it lacks one of the two.
  yield* compare(all.filter((tree) => !found.has(tree)).map((tree) => [emptyTreeLike(tree), tree]));
  return found;
}

/** A file that is new here, and that git's index does not name. `at`: from the project's folder. `gitName`: from the checkout's. */
type NewFile<Entry> = { entry: Entry; stat: fs.BigIntStats };
type NamedByGit = { gitName: string; at: string };

/** What a file says, or where a link leads; null for more than git's answer can hold. */
function textOf(file: string, stat: fs.BigIntStats): string | null {
  try {
    if (stat.isSymbolicLink()) return fs.readlinkSync(file).split(path.sep).join("/");
    return stat.size > ANSWER_MAX_BYTES ? null : fs.readFileSync(file, "utf8");
  } catch {
    // Gone since, or another program has it to itself: a later look can tell.
    throw new Unanswered(null);
  }
}

/** The names git writes at the marks of a conflict: they say how the merge was asked for. */
const withoutMarkNames = (text: string): string => text.replace(/^([<>|]+) .*$/gm, "$1");

/** Whether this is, to the letter, what git writes to disk for that commit, or for the tree of a merge. Also true when git can't tell. */
function* isAsGitWrites(cwd: string, source: string, file: string, gitName: string, stat: fs.BigIntStats, isMerge: boolean): Asking<boolean> {
  const text = textOf(file, stat);
  const object = `${source}:${gitName}`;
  // The repository says how git writes a file: its line ends, its letters.
  let answer = yield { cwd, args: [`--attr-source=${source}`, "cat-file", "--filters", object] };
  if (answer?.status === 129) {
    // A git from before 2.41 goes by the rules that are checked out.
    const rules = yield { cwd, args: ["diff", "--name-only", "HEAD", source, "--", ":(top,glob)**/.gitattributes"] };
    if (rules?.status === 0 && !rules.stdout) answer = yield { cwd, args: ["cat-file", "--filters", object] };
  }
  if (answer?.status === 0) {
    return answer.stdout === text || (isMerge && text !== null && withoutMarkNames(answer.stdout) === withoutMarkNames(text));
  }
  if (answer?.status === TOO_LONG) return text === null;
  // What git does not have it can't have written.
  const has = yield { cwd, args: ["cat-file", "-e", object] };
  return !has || has.status === 0;
}

/** The tree that git makes when it merges `theirs` into `ours`. Null when it can't: a git from before 2.38, or two histories. */
function* mergeOf(cwd: string, ours: string, theirs: string): Asking<string | null> {
  const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", ours, theirs];
  // By the rules that were checked out before it, not by those it brought.
  let answer = yield { cwd, args: [`--attr-source=${ours}`, ...args] };
  if (answer?.status === 129) answer = yield { cwd, args };
  if (!answer || answer.status === TOO_LONG) throw new Unanswered(answer);
  // 1: with conflicts, which are in the tree as git writes them.
  return answer.status === 0 || answer.status === 1 ? /^\w+/.exec(answer.stdout)?.[0] ?? null : null;
}

/** A refusal names this many of them at most. */
export const ENOUGH_LEFT = 20;
/** Files of a person's own that have the name of one in the repository are few. */
const MOST_COMPARED = 200;

/**
 * The files that a stopped pull left in the places `specs` names. `newFile`:
 * the one by that name, when it is there and may be git's.
 */
export function* leftByGit<Entry extends NamedByGit>(
  root: string,
  specs: readonly string[],
  newFile: (gitName: string) => NewFile<Entry> | null,
  clockIsBehind: number,
): Asking<Entry[]> {
  const positions = yield* positionsToPull(root);
  const seen = new Set<string>();
  const files = new Map<string, NewFile<Entry>>();
  const names = yield* namesInTrees(root, specs, positions.map(({ tree }) => tree), (gitName) => {
    const file = seen.has(gitName) ? null : newFile(gitName);
    seen.add(gitName);
    if (file) files.set(gitName, file);
    return files.has(gitName);
  });
  const left = new Map<string, Entry>();
  const pathOf = (entry: Entry): string => path.join(root, entry.at);
  /** When git wrote a file, if it did. The disk dates it, and `cp -p` or a `chmod` since then changes only the other time. */
  const writtenAt = (stat: fs.BigIntStats): number => Number(stat.mtimeMs) + clockIsBehind;
  /** The log of a ref has whole seconds. */
  const isBefore = (until: number, stat: fs.BigIntStats): boolean => writtenAt(stat) <= until + FILE_TIME_GRAIN_MS + 1_000;
  const isFrom = ({ from, until }: Position, stat: fs.BigIntStats): boolean => (
    writtenAt(stat) >= from - FILE_TIME_GRAIN_MS && isBefore(until, stat)
  );

  let heads: Position[] | null = null;
  /** Until when HEAD had each name. */
  const had = new Map<string, number>();
  const readHeads = function* (): Asking<Position[]> {
    if (heads) return heads;
    heads = yield* positionsOf(root, "HEAD", 1_000);
    const inHeads = yield* namesInTrees(root, specs, heads.map(({ tree }) => tree), (gitName) => files.has(gitName));
    for (const { tree, until } of heads) {
      for (const gitName of inHeads.get(tree)?.keys() ?? []) had.set(gitName, Math.max(until, had.get(gitName) ?? -Infinity));
    }
    return heads;
  };

  const compared = new Map<string, boolean>();
  const isWritten = function* (source: string, { entry, stat }: NewFile<Entry>, isMerge: boolean): Asking<boolean> {
    const question = `${source}:${entry.gitName}`;
    let answer = compared.get(question);
    if (answer === undefined) {
      if (compared.size >= MOST_COMPARED) throw tooLong([...files.values()].map((file) => pathOf(file.entry)));
      answer = yield* isAsGitWrites(root, source, pathOf(entry), entry.gitName, stat, isMerge);
      compared.set(question, answer);
    }
    return answer;
  };
  const merges = new Map<string, string | null>();
  const mergeWith = function* (head: Position, { commit }: Position): Asking<string | null> {
    const pair = `${head.commit} ${commit}`;
    if (!merges.has(pair)) merges.set(pair, yield* mergeOf(root, head.commit, commit));
    return merges.get(pair) ?? null;
  };

  for (const position of positions) {
    for (const [gitName, file] of files) {
      const { stat } = file;
      if (left.size >= ENOUGH_LEFT) return [...left.values()];
      const isLink = names.get(position.tree)?.get(gitName);
      if (isLink === undefined || left.has(gitName) || (stat.isSymbolicLink() && !isLink) || !isFrom(position, stat)) continue;
      const inHeads = yield* readHeads();
      // Git named it once it was there: the person took it out of the repository and kept it.
      if (isBefore(had.get(gitName) ?? -Infinity, stat)) continue;
      let isGits = yield* isWritten(position.commit, file, false);
      // A pull that merges can put lines of the person's in it, from a file that the repository gave this name.
      for (const head of inHeads) {
        if (isGits) break;
        if (!isFrom(head, stat)) continue;
        const merged = yield* mergeWith(head, position);
        if (merged && merged !== position.tree && merged !== head.tree) isGits = yield* isWritten(merged, file, true);
      }
      if (isGits) left.set(gitName, file.entry);
    }
  }
  return [...left.values()];
}
