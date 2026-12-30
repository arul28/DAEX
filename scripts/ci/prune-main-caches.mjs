#!/usr/bin/env node
// Prunes superseded GitHub Actions cache entries on `refs/heads/main` so old
// lockfile-hash generations do not accumulate toward the 10 GB repo limit.
//
// Safety invariants:
//   1. Only inspects `refs/heads/main` (PR/branch caches are owned by the PR
//      close trigger in cache-cleanup.yml).
//   2. Only touches keys matching an explicit allowlist of single-active-entry
//      prefixes; unknown or newly introduced cache prefixes are never deleted.
//   3. Always keeps the newest 1 entry per prefix (by created_at, then id),
//      even if it has not been accessed recently.
//   4. Enforces a 6-hour grace window on superseded entries so an in-flight
//      run that started right before a lockfile change never loses its cache.
//   5. Fails closed on unparseable timestamps and warns (exit 0) on GitHub API
//      errors so a transient API blip never turns a scheduled cleanup red.
//
// Usage:
//   node scripts/ci/prune-main-caches.mjs [--repo owner/repo] [--dry-run] [--min-age-hours 6]

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MAIN_REF = "refs/heads/main";
export const DEFAULT_MIN_AGE_MS = 6 * 60 * 60 * 1000;

export const MAIN_CACHE_PREFIXES = [
  "nm-core-v4-Linux-",
  "nm-core-v4-Windows-",
  "nm-workers-v1-Linux-",
  "nm-web-v1-Linux-",
  "nm-chat-ui-v1-Linux-",
  "nm-sdk-v1-Linux-",
  "npm-dl-v1-Windows-X64-",
  "npm-dl-v1-macOS-X64-",
  "npm-dl-v1-macOS-ARM64-",
  "npm-dl-v1-Linux-X64-",
  "npm-dl-v1-Linux-ARM64-",
  "spm-v1-",
  "ci-react-v1-",
  "native-helpers-darwin-universal-",
  "transcribe-cli-darwin-universal-",
  "transcribe-cli-win32-x64-",
  "tsc-desktop-v2-Linux-",
  "tsc-cli-v2-Linux-",
  "eslint-desktop-v1-Linux-",
];

function parseIsoMs(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function compareNewestFirst(a, b) {
  // Rank by creation time (not last_accessed_at) so a rerun or older release
  // restoring a previous generation can never outrank the newest saved main
  // cache. Active older entries are still protected by the 6h last_accessed_at
  // grace window below.
  const aCreated = parseIsoMs(a.created_at) ?? -1;
  const bCreated = parseIsoMs(b.created_at) ?? -1;
  if (aCreated !== bCreated) return bCreated - aCreated;
  return Number(b.id ?? 0) - Number(a.id ?? 0);
}

/**
 * Pure planner: returns `{ kept, skippedRecent, toDelete }` for `refs/heads/main`
 * entries under `prefixes`. Unknown prefixes and non-main refs are ignored.
 */
export function planMainCachePrune(caches, {
  nowMs = Date.now(),
  minAgeMs = DEFAULT_MIN_AGE_MS,
  prefixes = MAIN_CACHE_PREFIXES,
} = {}) {
  const groups = new Map();
  for (const entry of caches) {
    if (!entry || entry.ref !== MAIN_REF || typeof entry.key !== "string") continue;
    const prefix = prefixes.find((p) => entry.key.startsWith(p));
    if (!prefix) continue;
    let list = groups.get(prefix);
    if (!list) {
      list = [];
      groups.set(prefix, list);
    }
    list.push(entry);
  }

  const kept = [];
  const skippedRecent = [];
  const toDelete = [];

  for (const [prefix, entries] of groups.entries()) {
    const sorted = [...entries].sort(compareNewestFirst);
    kept.push({ prefix, entry: sorted[0] });
    for (let index = 1; index < sorted.length; index += 1) {
      const candidate = sorted[index];
      const createdMs = parseIsoMs(candidate.created_at);
      const lastMs = parseIsoMs(candidate.last_accessed_at);
      // Fail closed: keep if either timestamp is missing/invalid or within grace window.
      if (createdMs === null || lastMs === null || nowMs - lastMs < minAgeMs) {
        skippedRecent.push({ prefix, entry: candidate });
      } else {
        toDelete.push({ prefix, entry: candidate });
      }
    }
  }

  return { kept, skippedRecent, toDelete };
}

function formatMb(bytes) {
  return `${(Number(bytes ?? 0) / (1024 * 1024)).toFixed(1)} MB`;
}

function parseArgs(argv) {
  const args = {
    repo: process.env.GITHUB_REPOSITORY ?? "",
    dryRun: process.env.DRY_RUN === "true",
    minAgeHours: 6,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      args.dryRun = true;
    } else if (arg === "--repo" && argv[i + 1]) {
      args.repo = argv[++i];
    } else if (arg === "--min-age-hours" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`Invalid --min-age-hours value: ${argv[i]}`);
      }
      args.minAgeHours = parsed;
    }
  }
  return args;
}

function listMainCaches(repo) {
  const raw = execFileSync(
    "gh",
    [
      "api",
      "--method",
      "GET",
      "--paginate",
      `repos/${repo}/actions/caches`,
      "-f",
      `ref=${MAIN_REF}`,
      "-f",
      "per_page=100",
      "--jq",
      ".actions_caches[] | @json",
    ],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function deleteCache(repo, id) {
  execFileSync("gh", ["api", "--method", "DELETE", `repos/${repo}/actions/caches/${id}`], {
    stdio: "ignore",
  });
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.repo) {
    console.error("::warning::Missing --repo / GITHUB_REPOSITORY; skipping main cache prune.");
    return;
  }

  let caches;
  try {
    caches = listMainCaches(args.repo);
  } catch (err) {
    console.log(`::warning::Could not list caches on ${MAIN_REF}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  const minAgeMs = args.minAgeHours * 60 * 60 * 1000;
  const { kept, skippedRecent, toDelete } = planMainCachePrune(caches, { minAgeMs });

  console.log(
    `Inspected ${caches.length} main caches: keeping ${kept.length} active, ` +
      `skipping ${skippedRecent.length} recent (<${args.minAgeHours}h), ` +
      `${args.dryRun ? "would delete" : "deleting"} ${toDelete.length} superseded.`,
  );

  for (const { entry } of skippedRecent) {
    console.log(`SKIP-RECENT ${entry.id} (${formatMb(entry.size_in_bytes)}, last=${entry.last_accessed_at}) ${entry.key}`);
  }

  let freedBytes = 0;
  let deleted = 0;
  for (const { entry } of toDelete) {
    if (args.dryRun) {
      console.log(`WOULD-DELETE ${entry.id} (${formatMb(entry.size_in_bytes)}, last=${entry.last_accessed_at}) ${entry.key}`);
      freedBytes += Number(entry.size_in_bytes ?? 0);
      continue;
    }
    try {
      deleteCache(args.repo, entry.id);
      deleted += 1;
      freedBytes += Number(entry.size_in_bytes ?? 0);
      console.log(`Deleted ${entry.key} (${formatMb(entry.size_in_bytes)}) of ${MAIN_REF}`);
    } catch (err) {
      console.log(`::warning::Could not delete ${entry.key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (args.dryRun) {
    console.log(`Dry run complete: would free ${formatMb(freedBytes)} across ${toDelete.length} entries.`);
  } else {
    console.log(`Prune complete: deleted ${deleted}/${toDelete.length} entries (${formatMb(freedBytes)} freed).`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
