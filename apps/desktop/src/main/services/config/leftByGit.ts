import fs from "node:fs";
import path from "node:path";
import { FILE_TIME_GRAIN_MS } from "../shared/fileTimes";
import { ANSWER_MAX_BYTES, ask, askIfThere, TOO_LONG, tooLong, Unanswered, type Answer, type Asking } from "./gitAsk";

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

/** A commit where a ref stood, and from when until when by this computer's clock. `isMade`: it came to be there and then. */
type Position = { commit: string; tree: string; from: number; until: number; isMade: boolean };

/** Where a ref stood, the latest first, by the log git keeps of it. */
function* positionsOf(root: string, ref: string): Asking<Position[]> {
  const log = yield* askIfThere(root, ["log", "-g", "-n", "1000", "--date=unix", "--format=%H %T %gd %gs", ref, "--"]);
  let until = Infinity;
  return log.split("\n").flatMap((line) => {
    const [, commit, tree, at, made] = /^(\w+) (\w+) \S*?@\{(\d+)\}( commit(?: \((?:initial|amend)\))?:)?/.exec(line) ?? [];
    if (!commit || !tree) return [];
    const position = { commit, tree, from: Number(at) * 1000, until, isMade: made !== undefined };
    until = position.from;
    return [position];
  });
}

/**
 * Where git can have been asked to take files from: the branch this one
 * follows, the main one of each remote, and what was fetched last.
 */
function* positionsToPull(root: string, gitDir: string, heads: readonly Position[], clockIsBehind: number): Asking<Position[]> {
  const positions: Position[] = [];
  const refs = yield* ask(root, ["for-each-ref", "--format=%(if)%(HEAD)%(then)%(upstream)%(end)%0a%(symref)", "refs/heads", "refs/remotes/*/HEAD"]);
  for (const ref of new Set(refs.split("\n").filter(Boolean))) positions.push(...yield* positionsOf(root, ref));
  // Another fetch can move the ref while a pull is still writing files. That one ends when HEAD moves.
  const moves = heads.map(({ from }) => from);
  for (const position of positions) position.until = Math.min(...moves.filter((move) => move >= position.until));
  // No log says when it stood at what. The file is from before the pull wrote anything.
  const [commit, tree] = (yield* askIfThere(root, ["log", "--no-walk", "--ignore-missing", "--format=%H %T", "FETCH_HEAD", "--"])).split(/\s/);
  const fetchedAt = fs.statSync(path.join(gitDir, "FETCH_HEAD"), { throwIfNoEntry: false })?.mtimeMs;
  if (commit && tree && fetchedAt !== undefined && !positions.some((position) => position.commit === commit && position.until === Infinity)) {
    positions.push({ commit, tree, from: Math.floor((fetchedAt + clockIsBehind) / 1000) * 1000, until: Infinity, isMade: false });
  }
  return positions;
}

/** Git's id for a tree with nothing in it, by the length of the ids a repository has. */
const EMPTY_TREES: Record<number, string> = {
  40: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  64: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};

/** The files that any of these trees has in the places `specs` names. */
function* namesIn(root: string, specs: readonly string[], trees: readonly string[]): Asking<Set<string>> {
  const all = [...new Set(trees)];
  const names = new Set<string>();
  const listed = new Set<string>();
  const compare = function* (pairs: ReadonlyArray<readonly [from: string, to: string]>): Asking<void> {
    if (pairs.length === 0) return;
    const input = pairs.map(([from, to]) => `${from} ${to}\n`).join("");
    // Each pair on a line, and after it the names, each with a NUL.
    const answer = yield* ask(root, ["diff-tree", "--stdin", "-r", "-z", "--name-only", "--no-renames", "--", ...specs], input);
    for (const field of answer.split("\0")) {
      const [heads] = /^(?:[0-9a-f]{40,64} [0-9a-f]{40,64}\n)*/.exec(field)!;
      for (const head of heads.split("\n")) if (head) listed.add(head.split(" ")[1]!);
      if (field.length > heads.length) names.add(field.slice(heads.length));
    }
  };
  // Each against the one before it: git skips the folders that two trees share.
  yield* compare(all.map((tree, at) => [all[at - 1] ?? EMPTY_TREES[tree.length]!, tree]));
  // Git says nothing for a pair when it lacks one of the two.
  yield* compare(all.filter((tree) => !listed.has(tree)).map((tree) => [EMPTY_TREES[tree.length]!, tree]));
  return names;
}

/** Git's id for each of these (`<commit>:<name>`), or null for what it does not have. */
function* idsOf(root: string, objects: readonly string[]): Asking<Map<string, string | null>> {
  const all = [...new Set(objects)];
  const ids = new Map<string, string | null>();
  // One on a line. What has a line end of its own has to be asked for by itself, which `isAsGitWrites` does.
  const plain = all.filter((object) => !object.includes("\n"));
  const answer = plain.length > 0 ? yield* ask(root, ["cat-file", "--batch-check=%(objectname)"], `${plain.join("\n")}\n`) : "";
  const lines = answer.split("\n");
  plain.forEach((object, at) => ids.set(object, /^[0-9a-f]{40,64}$/.exec(lines[at] ?? "")?.[0] ?? null));
  for (const object of all) if (!ids.has(object)) ids.set(object, object);
  return ids;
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

/** By checkout and the two commits: the tree git makes of them. */
const merged = new Map<string, string>();

/** The tree git makes when it merges `theirs` into `ours`; null for a git from before 2.38, which can't say; or git's error. */
function* mergeOf(cwd: string, ours: string, theirs: string): Asking<string | null | { error: Answer }> {
  const key = `${cwd}\0${ours} ${theirs}`;
  const known = merged.get(key);
  if (known) return known;
  const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", "--allow-unrelated-histories", ours, theirs];
  // By the rules that were checked out before it, not by those it brought.
  let answer = yield { cwd, args: [`--attr-source=${ours}`, ...args] };
  if (answer?.status === 129) answer = yield { cwd, args };
  if (answer?.status === 129) return null;
  // 1: with conflicts, which are in the tree as git writes them.
  const tree = answer?.status === 0 || answer?.status === 1 ? /^\w+/.exec(answer.stdout)?.[0] : undefined;
  if (!tree) return { error: answer };
  if (merged.size > 1_000) merged.clear();
  merged.set(key, tree);
  return tree;
}

/** A refusal names this many of them at most. */
export const ENOUGH_LEFT = 20;
/** Files of a person's own that have the name of one in the repository are few. */
const MOST_COMPARED = 200;
/** The latest ones. HEAD and the branch it follows seldom move apart more often than this between two looks. */
const MOST_MERGED = 100;

/** What git can have been writing to disk: a commit or a merge, and since when `pulled` was there to be pulled. */
type Source = { rev: string; pulled: Position; from: number; until: number; isMerge: boolean; error?: Answer };

/** The rules that say how git writes this file. */
const attributesFor = (gitName: string): string[] =>
  gitName.split("/").map((_, depth, parts) => [...parts.slice(0, depth), ".gitattributes"].join("/"));

/**
 * The files that a stopped pull left in the places `specs` names. `newFile`:
 * the one by that name, when it is there and may be git's. `since`: all that
 * git wrote before it was looked at then. `allIsHere`: hardly anything can be
 * git's, so merges are not worth making.
 */
export function* leftByGit<Entry extends NamedByGit>(
  { root, gitDir }: { root: string; gitDir: string },
  specs: readonly string[],
  newFile: (gitName: string) => NewFile<Entry> | null,
  { since, clockIsBehind, allIsHere }: { since: number; clockIsBehind: number; allIsHere: boolean },
): Asking<Entry[]> {
  /** When git wrote a file, if it did. The disk dates it, and `cp -p` or a `chmod` since then changes only the other time. */
  const writtenAt = ({ stat }: NewFile<Entry>): number => Number(stat.mtimeMs) + clockIsBehind;
  /** The log of a ref has whole seconds. */
  const isBefore = (until: number, at: number): boolean => at <= until + FILE_TIME_GRAIN_MS + 1_000;
  const isFrom = ({ from, until }: Source, at: number): boolean => at >= from - FILE_TIME_GRAIN_MS && isBefore(until, at);

  const heads = yield* positionsOf(root, "HEAD");
  const positions = (yield* positionsToPull(root, gitDir, heads, clockIsBehind)).filter(({ until }) => isBefore(until, since));
  const sources: Source[] = positions.map((pulled) => ({ rev: pulled.commit, pulled, from: pulled.from, until: pulled.until, isMerge: false }));
  // A pull that merges can put lines of the person's own in a file, and give it
  // a name that neither side has: git moves files along with a renamed folder.
  const pairs = (allIsHere ? [] : positions).flatMap((pulled) => heads.flatMap((head) => {
    const both = { pulled, head, from: Math.max(pulled.from, head.from), until: Math.min(pulled.until, head.until) };
    return pulled.commit !== head.commit && both.from <= both.until && isBefore(both.until, since) ? [both] : [];
  }));
  const trees = positions.map(({ tree }) => tree);
  for (const { pulled, head, from, until } of pairs.sort((one, other) => other.from - one.from).slice(0, MOST_MERGED)) {
    const tree = yield* mergeOf(root, head.commit, pulled.commit);
    if (tree === null || tree === pulled.tree || tree === head.tree) continue;
    if (typeof tree === "string") trees.push(tree);
    sources.push({ rev: typeof tree === "string" ? tree : pulled.commit, pulled, from, until, isMerge: true, ...(typeof tree === "string" ? {} : tree) });
  }

  // There can be very many names, and hardly any is that of a new file.
  const files = [...yield* namesIn(root, specs, trees)].flatMap((gitName) => newFile(gitName) ?? []);
  const cases = sources.flatMap((source) => files.filter((file) => isFrom(source, writtenAt(file))).map((file) => ({ source, file })));
  if (cases.length === 0) return [];

  const later = new Map([...new Set(cases.map(({ file }) => file))].map((file) => [file, heads.filter(({ until }) => isBefore(until, writtenAt(file)))]));
  const had = yield* idsOf(root, [...later].flatMap(([{ entry }, at]) => at.map(({ commit }) => `${commit}:${entry.gitName}`)));
  const inHead = new Map<string, boolean>();
  const isInHead = function* (commit: string): Asking<boolean> {
    let isIn = inHead.get(commit);
    if (isIn === undefined) {
      const answer = yield { cwd: root, args: ["merge-base", "--is-ancestor", commit, "HEAD"] };
      isIn = answer?.status === 0;
      // An error with no log either is a branch before its first commit.
      if (!isIn && answer?.status !== 1 && !(answer?.status === 128 && heads.length === 0)) throw new Unanswered(answer);
      inHead.set(commit, isIn);
    }
    return isIn;
  };
  /**
   * Git named it once it was there: the person took it out of the repository
   * and kept it. They can have undone the commit that had it, too, when that
   * was their own, and not a pull.
   */
  const isTakenOut = function* (file: NewFile<Entry>, { pulled }: Source): Asking<boolean> {
    for (const head of later.get(file)!) {
      if (!had.get(`${head.commit}:${file.entry.gitName}`)) continue;
      if (head.from < pulled.from || (head.isMade && head.from === pulled.from) || (yield* isInHead(head.commit))) return true;
    }
    return false;
  };

  const partsOf = (source: Source, { entry }: NewFile<Entry>): string[] =>
    [entry.gitName, ...attributesFor(entry.gitName)].map((name) => `${source.rev}:${name}`);
  const ids = yield* idsOf(root, cases.flatMap(({ source, file }) => partsOf(source, file)));
  const left = new Map<string, Entry>();
  /** By the file, what git has for it, and the rules for writing that. */
  const compared = new Map<string, boolean>();
  for (const { source, file } of cases) {
    const { entry, stat } = file;
    if (left.size >= ENOUGH_LEFT) break;
    const [id, ...rules] = partsOf(source, file).map((part) => ids.get(part));
    if (!id || left.has(entry.gitName) || (yield* isTakenOut(file, source))) continue;
    // A pull that finished has all of it in HEAD.
    if (source.until === Infinity && (yield* isInHead(source.pulled.commit))) continue;
    // Git has a file by this name for the person, and can't say what their two versions make.
    if (source.error !== undefined) throw new Unanswered(source.error);
    const question = [entry.gitName, id, ...rules].join("\0");
    let isGits = compared.get(question);
    if (isGits === undefined) {
      if (compared.size >= MOST_COMPARED) throw tooLong(files.map((one) => path.join(root, one.entry.at)));
      isGits = yield* isAsGitWrites(root, source.rev, path.join(root, entry.at), entry.gitName, stat, source.isMerge);
      compared.set(question, isGits);
    }
    if (isGits) left.set(entry.gitName, entry);
  }
  return [...left.values()];
}
