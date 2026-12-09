#!/usr/bin/env node
// Deletes old beta and preview releases, and their tags.
//
//   node scripts/beta/prune.mjs --current <tag> [--dry-run] [--pinned-tags <csv-or-json>]
//   node scripts/beta/prune.mjs --fixture <file.json> --current <tag>   (always a dry run)
//
// Keeps the newest 25 published betas, every published beta younger than 7
// days, every tag pinned to an active rollout ring (ADE_PINNED_RELEASE_TAGS
// and/or ADE_RING_PINS_URL), every beta whose commit is also a stable
// release's commit, the beta this run published, and previews younger than 7
// days (beta-lib.mjs prunePlan).
//
// Fail-closed ring-pin fetch: when ADE_RING_PINS_URL is configured, an
// unreachable endpoint, non-2xx response, or unreadable payload skips pruning
// completely instead of risking deletion of pinned builds.
//
// Stable releases and beta-feed are out of reach by construction: only names
// matching the beta and preview tag patterns are ever considered.
//
// Fixture shape: { "now": "<iso>", "tags": { "<tag>": "<sha>" },
//   "pinnedTags": ["v1.2.3-beta.1"],
//   "releases": [{ "tag", "draft", "prerelease", "publishedAt", "createdAt" }] }
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { isBetaTag, isDirectExecution, isPreviewTag, normalizePinnedTags, prunePlan, readReleases, readTagCommits } from "./beta-lib.mjs";

const PIN_FETCH_TIMEOUT_MS = 15_000;
const PIN_OBJECT_KEYS = ["tag", "targetTag", "targetVersion", "target_version", "version"];
const VALID_PIN_TAG = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function run(args) {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

function parseArgs(argv) {
  const options = { dryRun: false, current: "", fixture: "", pinnedTags: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--current") options.current = argv[++index] ?? "";
    else if (arg === "--fixture") options.fixture = argv[++index] ?? "";
    else if (arg === "--pinned-tags") options.pinnedTags = argv[++index] ?? "";
    else throw new Error(`Unknown argument ${arg}`);
  }
  return options;
}

function extractTagsFromValue(value) {
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (!VALID_PIN_TAG.test(trimmed)) return null;
        out.push(trimmed);
        continue;
      }
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const matchedKey = PIN_OBJECT_KEYS.find((key) => Object.prototype.hasOwnProperty.call(item, key));
      if (!matchedKey) return null;
      const candidate = item[matchedKey];
      if (candidate === null || candidate === undefined) continue;
      if (typeof candidate !== "string") return null;
      const trimmed = candidate.trim();
      if (!VALID_PIN_TAG.test(trimmed)) return null;
      out.push(trimmed);
    }
    return out;
  }
  if (value && typeof value === "object") {
    for (const key of ["pinnedTags", "pinned_tags", "tags", "pins", "rings"]) {
      if (Array.isArray(value[key])) return extractTagsFromValue(value[key]);
    }
  }
  return null;
}

/**
 * Parses pinned tags from JSON (array or `{ pinnedTags / tags / pins }`) or a
 * comma/whitespace-separated list. Throws on invalid JSON or malformed tag strings.
 */
export function parsePinnedTagsText(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return [];
  if (text.startsWith("[") || text.startsWith("{")) {
    const parsed = JSON.parse(text);
    const tags = extractTagsFromValue(parsed);
    if (!tags) throw new Error("Pinned tags JSON must be an array or object with valid version/tag strings.");
    return [...normalizePinnedTags(tags)];
  }
  const parts = text.split(/[\s,]+/).filter(Boolean);
  for (const part of parts) {
    if (!VALID_PIN_TAG.test(part)) throw new Error(`Invalid pinned release tag: ${part}`);
  }
  return [...normalizePinnedTags(parts)];
}

/**
 * Fetches ring-pinned release tags from the account-directory endpoint.
 * Throws on any transport, HTTP, timeout, or schema error so callers fail closed.
 */
export async function fetchPinnedTags({
  url,
  token = "",
  fetchImpl = fetch,
  timeoutMs = PIN_FETCH_TIMEOUT_MS,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { accept: "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    const response = await fetchImpl(url, { headers, signal: controller.signal });
    if (!response.ok) {
      throw new Error(`ring-pins endpoint answered HTTP ${response.status}`);
    }
    const body = await response.json();
    const tags = extractTagsFromValue(body);
    if (!tags) {
      throw new Error("ring-pins endpoint returned an unrecognized payload shape");
    }
    return [...normalizePinnedTags(tags)];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolves the full set of pinned tags from explicit inputs, env, and optional
 * remote ring-pins endpoint. Returns `{ ok: true, pinnedTags }` or
 * `{ ok: false, reason }` (fail-closed: caller must skip pruning).
 */
export async function resolvePinnedTags({
  explicit = [],
  envText = "",
  ringPinsUrl = "",
  ringPinsToken = "",
  fetchImpl = fetch,
  timeoutMs = PIN_FETCH_TIMEOUT_MS,
} = {}) {
  const combined = new Set(normalizePinnedTags(explicit));
  try {
    for (const tag of parsePinnedTagsText(envText)) combined.add(tag);
  } catch (error) {
    return {
      ok: false,
      pinnedTags: [],
      reason: `could not parse ADE_PINNED_RELEASE_TAGS (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  const url = String(ringPinsUrl ?? "").trim();
  if (url) {
    try {
      const remoteTags = await fetchPinnedTags({
        url,
        token: String(ringPinsToken ?? "").trim(),
        fetchImpl,
        timeoutMs,
      });
      for (const tag of remoteTags) combined.add(tag);
    } catch (error) {
      return {
        ok: false,
        pinnedTags: [],
        reason: `ring-pins fetch failed (${error instanceof Error ? error.message : String(error)}); skipping prune to protect pinned builds`,
      };
    }
  }
  return { ok: true, pinnedTags: [...combined], reason: null };
}

function liveInputs(repo) {
  const git = (args) => execFileSync("git", args, { encoding: "utf8" });
  return { tags: readTagCommits(git), releases: readReleases(run, repo), pinnedTags: [], now: Date.now() };
}

if (isDirectExecution(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2));
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || "arul28/DAEX";
  const inputs = options.fixture
    ? (({ tags = {}, releases = [], pinnedTags = [], now }) => ({ tags, releases, pinnedTags, now: Date.parse(now) }))(
      JSON.parse(fs.readFileSync(options.fixture, "utf8")),
    )
    : liveInputs(repo);

  const explicitPinned = [...(inputs.pinnedTags ?? [])];
  if (options.pinnedTags) explicitPinned.push(...parsePinnedTagsText(options.pinnedTags));

  const resolvedPins = await resolvePinnedTags({
    explicit: explicitPinned,
    envText: process.env.ADE_PINNED_RELEASE_TAGS ?? "",
    ringPinsUrl: options.fixture ? "" : (process.env.ADE_RING_PINS_URL ?? ""),
    ringPinsToken: process.env.ADE_RING_PINS_TOKEN ?? "",
  });
  if (!resolvedPins.ok) {
    console.warn(`::warning::[beta-prune] ${resolvedPins.reason}`);
    console.log("[beta-prune] skipped (fail-closed); 0 deleted.");
    process.exit(0);
  }

  const plan = prunePlan({
    releases: inputs.releases,
    tagCommits: inputs.tags,
    now: inputs.now,
    currentTag: options.current,
    pinnedTags: resolvedPins.pinnedTags,
  });
  const dryRun = options.dryRun || Boolean(options.fixture);
  let failed = 0;
  for (const { tag, hasRelease, reason } of plan) {
    // Belt and braces: prunePlan only returns these, but a delete is forever.
    if (!isBetaTag(tag) && !isPreviewTag(tag)) throw new Error(`Refusing to delete non-beta tag ${tag}.`);
    console.log(`${dryRun ? "[dry run] would delete" : "delete"} ${tag} (${reason})`);
    if (dryRun) continue;
    try {
      if (hasRelease) run(["release", "delete", tag, "--repo", repo, "--cleanup-tag", "--yes"]);
      else run(["api", "--method", "DELETE", `repos/${repo}/git/refs/tags/${tag}`]);
    } catch (error) {
      // One stuck delete must not keep the rest of the list alive forever.
      failed += 1;
      console.error(`::warning::Could not delete ${tag}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  console.log(`[beta-prune] ${plan.length} to delete, ${failed} failed (${resolvedPins.pinnedTags.length} pinned tag(s) protected).`);
  if (failed > 0) process.exitCode = 1;
}
