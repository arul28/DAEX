import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ADE_DIR_NAMES } from "../../../shared/adeDirNames";
import { runGit } from "./git";
import { GIT_PROJECT_ENV } from "./gitReadEnv";

const MAX_PROJECT_ENV_FILES = 20;
/**
 * The ignored files people keep secrets in: `.env`, `.env.local`, `.envrc`,
 * keys and certificates, and credential or secret files.
 */
const ENV_FILE = /(^|\/)(\.env(rc|\..+)?|[^/]+\.(pem|key|p12|pfx|jks|keystore)|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|secrets?\.(json|ya?ml|toml))$/i;
/** Entries one checkout's walk of its ignored folders reads, at most. */
const MAX_IGNORED_WALK_ENTRIES = 5_000;
/**
 * Ignored folders the walk does not open: dependencies, build output and
 * caches, which can be large. `.ade` holds the
 * lanes, which are checkouts of their own.
 */
const SKIPPED_IGNORED_DIRS = new Set([
  "node_modules", ".git", ...ADE_DIR_NAMES, "dist", "build", "out", "target", "vendor", "coverage",
  ".next", ".nuxt", ".turbo", ".cache", ".parcel-cache", ".gradle", ".venv", "venv",
  "__pycache__", ".pytest_cache", ".mypy_cache", "Pods", "DerivedData", "bower_components",
]);

// Git collapses an ignored directory to one entry. Look inside those directories
// for user files by name only. Don't follow links or enumerate dependency trees.
async function scanIgnoredFiles(cwd: string, lines: string[], matches: (name: string) => boolean, budget = MAX_IGNORED_WALK_ENTRIES) {
  const files = new Set<string>();
  const folders: string[] = [];
  let incomplete = false;
  for (const line of lines) {
    if (!line) continue;
    // Skip walking generated trees, but keep individual files Git already
    // named (for example, a local database beside a tracked build script).
    if (line.endsWith("/")) {
      const folder = line.slice(0, -1);
      if (!folder.split("/").some((part) => SKIPPED_IGNORED_DIRS.has(part))) folders.push(folder);
    } else if (matches(line)) {
      files.add(line);
    }
  }
  for (const folder of folders) {
    if (--budget < 0) {
      incomplete = true;
      break;
    }
    const dir = path.join(cwd, folder);
    try {
      if (!(await fs.lstat(dir)).isDirectory()) continue;
      for await (const entry of await fs.opendir(dir)) {
        if (--budget < 0) {
          incomplete = true;
          break;
        }
        const relative = folder + "/" + entry.name;
        if (entry.isDirectory()) {
          if (!SKIPPED_IGNORED_DIRS.has(entry.name)) folders.push(relative);
        } else if ((entry.isFile() || entry.isSymbolicLink()) && matches(relative)) {
          files.add(relative);
        }
      }
    } catch {
      incomplete = true;
    }
  }
  // Limit the displayed examples only. A newly discovered file anywhere
  // in the bounded scan must invalidate a previous reclaim confirmation.
  return { files: [...files].sort(), incomplete };
}

export async function findIgnoredEnvFiles(cwd: string, lines: string[]): Promise<string[]> {
  return (await scanIgnoredFiles(cwd, lines, (name) => ENV_FILE.test(name))).files.slice(0, MAX_PROJECT_ENV_FILES);
}

const LOCAL_DATA = /\.(?:db|db3|sqlite|sqlite3|duckdb|sql|dump|local\.(?:json|toml|ya?ml))$/i;
const TEMPLATE = /\.(?:example|sample|template|dist|defaults?)$/i;

/** Only a reclaim preview or an actual reclaim pays for this scan. */
export async function reviewIgnoredLaneFiles(cwd: string) {
  const result = await runGit(
    ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
    { cwd, env: GIT_PROJECT_ENV, timeoutMs: 8_000, maxOutputBytes: 4 * 1024 * 1024 },
  );
  const unchecked = {
    review: null,
    title: "Some ignored files couldn’t be checked",
    detail: "Check folder permissions or move large ignored folders out of the lane, then try again.",
  };
  if (result.exitCode !== 0 || result.stdoutTruncated) return unchecked;
  // Reclaim is destructive. Allow more entries than the project summary, but
  // never issue a confirmation from a partial scan.
  const scan = await scanIgnoredFiles(
    cwd, result.stdout.split("\0"),
    (name) => !TEMPLATE.test(name) && (ENV_FILE.test(name) || LOCAL_DATA.test(name)),
    50_000,
  );
  if (scan.incomplete) return unchecked;
  if (!scan.files.length) return null;
  // A confirmation applies to these names on this lane only. No contents or
  // absolute paths cross the bridge. Batch and scheduled callers have no review.
  const review = createHash("sha256").update(JSON.stringify([cwd, scan.files])).digest("hex");
  const examples = scan.files.slice(0, 3).map((file) => {
    const name = file.replace(/[\p{Cc}\p{Cf}]/gu, "�");
    return name.length > 70 ? "…" + name.slice(-69) : name;
  });
  return {
    review,
    title: "These local files won’t be restored",
    detail: examples.join(", ") + (scan.files.length > examples.length ? " and more." : ".")
      + " Copy anything you need out of this lane first. Git won’t restore ignored files.",
  };
}
