import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ADE_DIR_NAMES } from "../../../shared/adeDirNames";
import { runGit } from "./git";

const MAX_MATCHES = 20;
/**
 * The ignored files people keep secrets in: `.env`, `.env.local`, `.envrc`,
 * keys and certificates, and credential or secret files.
 */
const ENV_FILE = /(^|\/)(\.env(rc|\..+)?|[^/]+\.(pem|key|p12|pfx|jks|keystore)|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|secrets?\.(json|ya?ml|toml))$/i;
/** Entries one checkout's walk of its ignored folders reads, at most. */
const MAX_IGNORED_WALK_ENTRIES = 5_000;
/**
 * Ignored folders the walk does not open: dependencies, build output and
 * caches, which are large and hold no secrets of the person. `.ade` holds the
 * lanes, which are checkouts of their own.
 */
const SKIPPED_IGNORED_DIRS = new Set([
  "node_modules", ".git", ...ADE_DIR_NAMES, "dist", "build", "out", "target", "vendor", "coverage",
  ".next", ".nuxt", ".turbo", ".cache", ".parcel-cache", ".gradle", ".venv", "venv",
  "__pycache__", ".pytest_cache", ".mypy_cache", "Pods", "DerivedData", "bower_components",
]);

// Git collapses an ignored directory to one entry. Look inside those directories
// for user files by name only. Don't follow links or enumerate dependency trees.
async function scanIgnoredFiles(cwd: string, lines: string[], matches: (name: string) => boolean) {
  const files = new Set<string>();
  const folders: string[] = [];
  let incomplete = false;
  for (const line of lines) {
    if (!line) continue;
    // Git may list children individually when a generated folder also has tracked entries.
    if (line.split("/").slice(0, -1).some((part) => SKIPPED_IGNORED_DIRS.has(part))) continue;
    if (line.endsWith("/")) {
      const folder = line.slice(0, -1);
      if (!SKIPPED_IGNORED_DIRS.has(path.posix.basename(folder))) folders.push(folder);
    } else if (matches(line)) {
      files.add(line);
    }
  }
  let budget = MAX_IGNORED_WALK_ENTRIES;
  for (const folder of folders) {
    if (files.size >= MAX_MATCHES || --budget < 0) {
      incomplete = true;
      break;
    }
    const dir = path.join(cwd, folder);
    try {
      if (!(await fs.lstat(dir)).isDirectory()) continue;
      for await (const entry of await fs.opendir(dir)) {
        if (--budget < 0 || files.size >= MAX_MATCHES) {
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
  return { files: [...files].sort().slice(0, MAX_MATCHES), incomplete: incomplete || files.size > MAX_MATCHES };
}

export async function findIgnoredEnvFiles(cwd: string, lines: string[]): Promise<string[]> {
  return (await scanIgnoredFiles(cwd, lines, (name) => ENV_FILE.test(name))).files;
}

const LOCAL_DATA = /\.(?:db|db3|sqlite|sqlite3|duckdb|sql|dump|local\.(?:json|toml|ya?ml))$/i;
const TEMPLATE = /\.(?:example|sample|template|dist|defaults?)$/i;

/** Only a reclaim preview or an actual reclaim pays for this scan. */
export async function reviewIgnoredLaneFiles(cwd: string) {
  const result = await runGit(
    ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
    { cwd, timeoutMs: 8_000, maxOutputBytes: 512 * 1024 },
  );
  const paths = result.stdout.split("\0");
  if (result.stdoutTruncated) paths.pop();
  const scan = await scanIgnoredFiles(cwd, paths, (name) =>
    !TEMPLATE.test(name) && (ENV_FILE.test(name) || LOCAL_DATA.test(name)));
  const incomplete = scan.incomplete || result.exitCode !== 0 || Boolean(result.stdoutTruncated);
  if (!scan.files.length && !incomplete) return null;
  // A confirmation applies to these names on this lane only. No contents or
  // absolute paths cross the bridge. Batch and scheduled callers have no review.
  const review = createHash("sha256").update(JSON.stringify([cwd, scan.files, incomplete])).digest("hex");
  const examples = scan.files.slice(0, 3).map((file) => {
    const name = file.replace(/[\p{Cc}\p{Cf}]/gu, "�");
    return name.length > 70 ? "…" + name.slice(-69) : name;
  });
  return {
    review,
    title: examples.length ? "These local files won’t be restored" : "Some ignored files couldn’t be checked",
    detail: [
      examples.length ? examples.join(", ") + (scan.files.length > examples.length ? " and more." : ".") : "",
      incomplete && examples.length ? "Some files could not be checked." : "",
      "Copy anything you need out of this lane first. Git won’t restore ignored files.",
    ].filter(Boolean).join(" "),
  };
}
