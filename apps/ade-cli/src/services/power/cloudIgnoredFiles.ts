/**
 * The files git ignores in a cloud computer's lanes (`.env`, a local
 * database): no push carries them. The small ones go in the lane's saved copy
 * (`cloudIgnoredCopy.ts`, which goes by `ignoredEntryKind` too), and one that
 * doesn't fit keeps the computer. The brain counts them at its idle step, while it is awake
 * anyway, and sends the counts with its disk report; nothing wakes a
 * computer to look. No name leaves the computer: a name can say a secret. Whether
 * they are in the saved copy is the server's to say, from the save's own report.
 *
 * One `git ls-files --others --ignored --exclude-standard --directory` per
 * lane: a folder git ignores whole is one entry and is never walked.
 */

import { execFile } from "node:child_process";
import type { CloudIgnoredFiles } from "../../../../desktop/src/shared/adeCloud";
import { ADE_DIR_NAMES } from "../../../../desktop/src/shared/adeDirNames";

/** One lane's read gives up after this long: that lane is reported as unread (the summary says it may be incomplete), never held up. */
const GIT_TIMEOUT_MS = 15_000;
/** More entries than this in one lane are counted, not looked at. */
const MAX_ENTRIES_READ = 5_000;

/**
 * Folders a build or an install makes again: counted apart, so the
 * warning counts what the person would really lose.
 */
const REBUILDABLE = new Set([
  "node_modules", "dist", "build", "out", ".next", ".nuxt", ".output", ".svelte-kit", ".turbo", ".cache", ".parcel-cache", ".vite",
  "target", "coverage", "__pycache__", ".venv", "venv", ".tox", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".gradle",
  "DerivedData", "Pods", ".dart_tool", ".expo", ".angular", "obj",
  "bower_components", ".pnpm-store", ".nyc_output", "htmlcov", "test-results", "playwright-report", "storybook-static",
]);

/** Files a build writes again, wherever they are. */
const REBUILDABLE_FILE = /(?:^|\/)(?:[^/]+\.tsbuildinfo|\.eslintcache|\.DS_Store)$/;

/** ADE's own folder (its lanes' worktrees live there) and git's: never the person's files. */
const NOT_THE_PERSONS = new Set([...ADE_DIR_NAMES, ".git"]);

/** What an entry of git's list is: DAEX's own or git's, what a build or an install makes again, or the person's. A folder ends in "/". */
export function ignoredEntryKind(entry: string): "not_theirs" | "rebuildable" | "theirs" {
  const segments = entry.replace(/\/$/, "").split("/");
  if (NOT_THE_PERSONS.has(segments[0]!)) return "not_theirs";
  // Only folders count as rebuildable: a file named `build` is the person's.
  const folders = entry.endsWith("/") ? segments : segments.slice(0, -1);
  return folders.some((segment) => REBUILDABLE.has(segment)) || REBUILDABLE_FILE.test(entry) ? "rebuildable" : "theirs";
}

type Run = (cwd: string) => Promise<string>;

function defaultRun(cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
      { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

/** The counts from each lane's list. `skipped` entries (past the per-lane cap) count too; `incomplete` says some lane couldn't be read at all. */
function summarizeIgnoredFiles(lanes: ReadonlyArray<readonly string[]>, now: number, extra: { skipped: number; incomplete: boolean }): CloudIgnoredFiles {
  let theirs = extra.skipped;
  let rebuildable = 0;
  for (const entry of lanes.flat()) {
    const kind = ignoredEntryKind(entry);
    if (kind === "theirs") theirs += 1;
    else if (kind === "rebuildable") rebuildable += 1;
  }
  return { checkedAt: now, paths: [], more: theirs, rebuildable, ...(extra.incomplete ? { incomplete: true } : {}) };
}

/**
 * Reads every lane's ignored files and sums them up. A lane that can't be read
 * marks the summary `incomplete` (sent anyway, so an older "none found" never
 * stands for a lane nobody read). Null only with no lane.
 */
export async function readCloudIgnoredFiles(
  lanes: ReadonlyArray<{ worktreePath: string }>,
  options: { run?: Run; now?: () => number; logger?: { warn(event: string, data?: unknown): void }; incomplete?: boolean } = {},
): Promise<CloudIgnoredFiles | null> {
  const run = options.run ?? defaultRun;
  if (!lanes.length) return null;
  const read: string[][] = [];
  let skipped = 0;
  let unread = 0;
  for (const lane of lanes) {
    try {
      const entries = (await run(lane.worktreePath)).split("\0").filter(Boolean);
      skipped += Math.max(0, entries.length - MAX_ENTRIES_READ);
      read.push(entries.slice(0, MAX_ENTRIES_READ));
    } catch (error) {
      unread += 1;
      // Git's own message can name a file.
      options.logger?.warn("cloud.ignored_files_read_failed", { code: (error as { code?: unknown } | null)?.code ?? "unknown" });
    }
  }
  return summarizeIgnoredFiles(read, (options.now ?? Date.now)(), { skipped, incomplete: unread > 0 || options.incomplete === true });
}
