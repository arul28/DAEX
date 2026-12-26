// Pure helpers for the Beta track's CI (.github/workflows/beta.yml). Nothing
// here touches git, gh or the network, so every decision the beta workflow
// makes (which commit, which version, which notes, which releases to prune,
// how the feed manifests are rewritten) can be checked with plain node against
// fixture JSON. The I/O lives in resolve.mjs, feed.mjs and prune.mjs.
//
// The contracts are in docs/plans/beta-track.md: stable is vX.Y.Z, beta is
// vX.Y.Z-beta.N with X.Y.Z = latest stable + one patch, and the one-off test
// builds are vX.Y.Z-beta.0.preview.<run>, which sort below every real beta of
// the same base and still read as Beta (updateTrack.ts looks only at the first
// prerelease identifier).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const STABLE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
export const BETA_TAG = /^v(\d+)\.(\d+)\.(\d+)-beta\.(\d+)$/;
export const PREVIEW_TAG = /^v(\d+)\.(\d+)\.(\d+)-beta\.0\.preview\.(\d+)$/;
export const BETA_FEED_TAG = "beta-feed";

/** Minimum gap between two scheduled betas, so a busy day yields a few builds, not dozens. */
export const BETA_MIN_GAP_MS = 3 * 60 * 60 * 1000;
/** Keep at least this many published betas AND anything published within BETA_MIN_AGE_MS. */
export const BETA_KEEP = 25;
export const BETA_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const PREVIEW_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * What a desktop build is made of. A main commit that touches none of these
 * (docs, changelog, the SDK, the website) cannot change a beta, so it does not
 * earn one. It covers the desktop app and the brain, and the workflows that
 * build them.
 */
export const PRODUCT_PATHS = [
  "apps/desktop",
  "apps/ade-cli",
  "packages",
  ".github/workflows/release.yml",
  ".github/workflows/release-core.yml",
  ".github/workflows/release-publish.yml",
  ".github/workflows/beta.yml",
  "package.json",
  "package-lock.json",
];

function numbers(match) {
  return match.slice(1).map(Number);
}

function compareNumberLists(a, b) {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

export function isStableTag(tag) {
  return STABLE_TAG.test(tag);
}

export function isBetaTag(tag) {
  return BETA_TAG.test(tag);
}

export function isPreviewTag(tag) {
  return PREVIEW_TAG.test(tag);
}

/** Same rule as updateTrackOfVersion() in apps/desktop/src/shared/updateTrack.ts. */
export function trackOfTag(tag) {
  const version = String(tag ?? "").trim().replace(/^v/i, "").split("+")[0];
  const dash = version.indexOf("-");
  if (dash < 0) return "stable";
  return version.slice(dash + 1).split(".")[0].toLowerCase() === "beta" ? "beta" : "stable";
}

/** Newest stable tag by version, or null. */
export function latestStableTag(tags) {
  let best = null;
  for (const tag of tags) {
    const match = STABLE_TAG.exec(tag);
    if (match && (!best || compareNumberLists(numbers(match), best.parts) > 0)) {
      best = { tag, parts: numbers(match) };
    }
  }
  return best?.tag ?? null;
}

/** Real betas (not previews), newest first. */
export function sortBetaTagsDescending(tags) {
  return tags
    .filter(isBetaTag)
    .sort((a, b) => compareNumberLists(numbers(BETA_TAG.exec(b)), numbers(BETA_TAG.exec(a))));
}

/** X.Y.(Z+1) of the newest stable tag. */
export function betaBaseVersion(tags) {
  const stable = latestStableTag(tags);
  if (!stable) throw new Error("No stable vX.Y.Z tag exists, so there is no base for a beta version.");
  const [major, minor, patch] = numbers(STABLE_TAG.exec(stable));
  return `${major}.${minor}.${patch + 1}`;
}

/** vX.Y.Z-beta.N with N one above the highest beta of that base (drafts and orphan tags included). */
export function nextBetaTag(tags) {
  const base = betaBaseVersion(tags);
  let highest = 0;
  for (const tag of tags) {
    const match = BETA_TAG.exec(tag);
    if (match && `${match[1]}.${match[2]}.${match[3]}` === base) {
      highest = Math.max(highest, Number(match[4]));
    }
  }
  return `v${base}-beta.${highest + 1}`;
}

export function previewTag(tags, runNumber) {
  if (!/^\d+$/.test(String(runNumber))) throw new Error(`Preview run number must be digits, got ${runNumber}.`);
  return `v${betaBaseVersion(tags)}-beta.0.preview.${runNumber}`;
}

/**
 * The newest PUBLISHED real beta. A draft is a beta whose run failed before it
 * went public; it never reached anyone, so it is neither the gap's start nor
 * the notes' base, and its commit simply gets built again under the next N.
 */
export function lastPublishedBeta(releases, tagCommits) {
  const published = new Map(
    releases.filter((release) => !release.draft && isBetaTag(release.tag)).map((release) => [release.tag, release]),
  );
  for (const tag of sortBetaTagsDescending([...published.keys()])) {
    const commit = tagCommits[tag];
    if (commit) return { tag, commit, publishedAt: published.get(tag).publishedAt };
  }
  return null;
}

/**
 * How long a newer main commit's unfinished CI holds the pick. Main CI takes
 * about 10-25 minutes; a commit whose CI never reports (cancelled before it
 * started, an outage) stops holding the beta after this.
 */
export const BETA_PENDING_WAIT_MS = 60 * 60 * 1000;

/**
 * The newest main commit with a green ci-pass that is newer than `stopAt`.
 * `commits` is newest first, each `{ sha, time? }` (commit time in ms).
 * `ciPassOf(sha)` answers the ci-pass conclusion ("success", "failure", null
 * when it has not finished). Stops at the first green commit, so a normal run
 * costs one or two check-run lookups.
 *
 * A newer commit whose CI is still running holds the pick: building the older
 * green commit now would start the 3 h gap on it, and the newer commit would
 * wait hours for its beta. beta.yml runs again when that CI finishes. Such a
 * commit comes back as `waitingFor` with `sha: null`; past
 * BETA_PENDING_WAIT_MS (or with no known time) it no longer holds anything.
 * Nor does one older than a commit whose CI finished: main runs one CI at a
 * time and skips to the newest merge (ci.yml), so its own run never comes.
 * With `force`, nothing holds and the older green commit comes back as `sha`:
 * the run after that CI finishes would not carry the force, so waiting would
 * drop the person's request. `waitingFor` still names the newer commit then,
 * so a forced run that builds nothing can say why (`decide`).
 */
export async function pickCandidate({ commits, stopAt, ciPassOf, now = Date.now(), force = false }) {
  const checked = [];
  let waitingFor = null;
  let newerFinished = false;
  for (const { sha, time } of commits) {
    // The last beta's commit: nothing older can be new, but a newer commit may still wait for CI.
    if (stopAt && sha === stopAt) return { sha: null, waitingFor, checked };
    const conclusion = await ciPassOf(sha);
    checked.push({ sha, conclusion: conclusion ?? "pending" });
    if (conclusion === "success") return waitingFor && !force ? { sha: null, waitingFor, checked } : { sha, waitingFor, checked };
    if (conclusion) newerFinished = true;
    if (!conclusion && !newerFinished && !waitingFor && Number.isFinite(time) && now - time < BETA_PENDING_WAIT_MS) waitingFor = sha;
  }
  return { sha: null, waitingFor: null, checked };
}

/**
 * The scheduling decision, in the order the plan states it. Returns
 * { skip: true, reason } or { skip: false }.
 */
export function decide({ now, lastBeta, candidate, productChanged, force, waitingFor = null }) {
  if (!candidate && waitingFor) {
    // A forced run says plainly that it built nothing, or it reads as a beta that shipped.
    return { skip: true, reason: force
      ? `No beta was built: nothing newer than ${lastBeta?.tag ?? "the last beta"} has a green ci-pass, and the newer commit ${waitingFor.slice(0, 9)} is still waiting for CI. The beta builds it when that CI finishes, or dispatch again then.`
      : `waiting for CI on ${waitingFor.slice(0, 9)}, the newest main commit; the beta starts again when it finishes` };
  }
  if (!candidate) {
    return { skip: true, reason: lastBeta
      ? `no main commit newer than ${lastBeta.tag} has a green ci-pass yet`
      : "no main commit has a green ci-pass" };
  }
  if (lastBeta && candidate === lastBeta.commit) {
    // A forced run while the newest commit's CI still runs lands here: say so, or it reads as a beta that shipped.
    return { skip: true, reason: waitingFor
      ? `nothing new to build: ${lastBeta.tag} already builds ${candidate.slice(0, 9)}, the newest green commit, and CI on ${waitingFor.slice(0, 9)} (the newest main commit) is still running. The beta builds it when that CI finishes, or dispatch again then.`
      : `${lastBeta.tag} already builds ${candidate.slice(0, 9)}` };
  }
  if (!force && lastBeta?.publishedAt) {
    const age = now - Date.parse(lastBeta.publishedAt);
    if (age < BETA_MIN_GAP_MS) {
      const minutes = Math.ceil((BETA_MIN_GAP_MS - age) / 60000);
      return { skip: true, reason: `${lastBeta.tag} is under 3 h old; next beta in about ${minutes} min (dispatch with force to override)` };
    }
  }
  if (!force && productChanged === false) {
    return { skip: true, reason: `nothing that ships changed since ${lastBeta?.tag ?? "the last stable"}` };
  }
  return { skip: false };
}

/** One line of outside text (a PR title): no line breaks or control characters. */
function oneLine(value) {
  return String(value ?? "").replace(/[\s\p{Cc}]+/gu, " ").trim();
}

/**
 * The merged PR a first-parent commit stands for, or null. A squash subject is
 * "<title> (#N)"; a merge commit's subject is "Merge pull request #N from
 * owner/branch" and GitHub puts the PR title in the first line of its body
 * (the branch stands in when the body is empty).
 */
function mergedPullRequest({ subject, body }) {
  const line = oneLine(subject);
  const merge = /^Merge pull request #(\d+) from \S+?\/(\S+)$/.exec(line);
  if (merge) {
    const title = oneLine(String(body ?? "").split(/\r?\n/).find((entry) => entry.trim()) ?? "") || merge[2];
    return { number: merge[1], title, line: `${title} (#${merge[1]})` };
  }
  const squash = /\(#(\d+)\)$/.exec(line);
  return squash ? { number: squash[1], title: line, line } : null;
}

function collectPullRequestLines(commits, seen = new Set()) {
  const lines = [];
  for (const commit of commits ?? []) {
    const pr = mergedPullRequest(commit);
    if (!pr || /^docs\(release\)/i.test(pr.title) || seen.has(pr.number)) continue;
    seen.add(pr.number);
    lines.push(`- ${pr.line}`);
  }
  return lines;
}

/**
 * Release notes: one "- <PR title> (#N)" line per merged PR, from squash
 * subjects and merge commits (see mergedPullRequest). `commits` are
 * { subject, body } records, first parent only. Release-notes PRs are
 * skipped; they describe a stable release, not a change in this beta.
 */
export function releaseNotes({ commits, previousTag, sha, preview }) {
  if (preview) {
    return `Preview build of ${preview} (${sha}) for one-time tests. It is never offered as an update.\n`;
  }
  const lines = collectPullRequestLines(commits);
  const header = `Beta build of main at ${sha}.`;
  const since = previousTag ? `Changes since ${previousTag}:` : "Changes:";
  const body = lines.length > 0 ? lines.join("\n") : "- No pull requests merged in this range.";
  return `${header}\n\n${since}\n\n${body}\n`;
}

/**
 * Rolled-up beta notes across every beta of the current cycle since `stableTag`.
 * `slices` are `{ tag, commits }` newest first, where each `commits` array holds
 * first-parent `{ subject, body }` records for that beta step. Emits one
 * `## <beta tag>` section per non-empty step so `write-beta-changelog.mjs` and
 * the app's `releaseNotesDigest` can slice the exact range for users who skip
 * intermediate betas (e.g. beta.1 -> beta.4) or jump from stable -> beta.4.
 */
export function betaRollupNotes({ tag, sha, stableTag = null, slices = [] }) {
  const seen = new Set();
  const sections = [];
  for (const slice of slices) {
    const lines = collectPullRequestLines(slice.commits, seen);
    if (lines.length > 0) {
      sections.push(`## ${slice.tag}\n\n${lines.join("\n")}`);
    }
  }
  const header = `Beta build of main at ${sha}.`;
  const since = stableTag ? `Changes since ${stableTag}:` : `Changes in ${tag}:`;
  const body = sections.length > 0 ? sections.join("\n\n") : "- No pull requests merged in this range.";
  return `${header}\n\n${since}\n\n${body}\n`;
}

/**
 * Normalizes a list of pinned release tags or bare versions into a Set of
 * `v`-prefixed tag names.
 */
export function normalizePinnedTags(pinnedTags) {
  const out = new Set();
  if (!pinnedTags) return out;
  for (const raw of pinnedTags) {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed) continue;
    out.add(trimmed.startsWith("v") ? trimmed : `v${trimmed}`);
  }
  return out;
}

/**
 * Which beta and preview releases (and bare tags) to delete. Never returns a
 * stable tag or beta-feed: only BETA_TAG / PREVIEW_TAG names are eligible.
 *
 * Kept: the newest BETA_KEEP (25) published betas, every published beta
 * younger than BETA_MIN_AGE_MS (7 days), every tag in `pinnedTags` (active
 * rollout ring pins), any beta whose commit is also a stable release's commit
 * (that stable was promoted from it), the tag this run just published, and
 * previews younger than seven days.
 */
export function prunePlan({
  releases,
  tagCommits,
  now,
  currentTag,
  keep = BETA_KEEP,
  minAgeMs = BETA_MIN_AGE_MS,
  pinnedTags = [],
}) {
  const byTag = new Map(releases.map((release) => [release.tag, release]));
  const allTags = new Set([...Object.keys(tagCommits), ...byTag.keys()]);
  const stableCommits = new Set(
    Object.entries(tagCommits).filter(([tag]) => isStableTag(tag)).map(([, commit]) => commit),
  );
  const pinnedSet = normalizePinnedTags(pinnedTags);
  const publishedBetas = sortBetaTagsDescending(
    [...allTags].filter((tag) => byTag.has(tag) && !byTag.get(tag).draft),
  );
  const kept = new Set(publishedBetas.slice(0, keep));
  const minAgeDays = Math.round(minAgeMs / (24 * 60 * 60 * 1000));
  const plan = [];
  for (const tag of [...allTags].sort()) {
    if (tag === currentTag) continue;
    if (pinnedSet.has(tag)) continue;
    const release = byTag.get(tag) ?? null;
    if (isBetaTag(tag)) {
      if (kept.has(tag)) continue;
      if (release && !release.draft) {
        const published = Date.parse(release.publishedAt ?? release.createdAt ?? "");
        if (Number.isFinite(published) && now - published < minAgeMs) continue;
      }
      if (tagCommits[tag] && stableCommits.has(tagCommits[tag])) continue;
      const reason = !release
        ? "orphan beta tag"
        : release.draft
          ? "unpublished beta draft"
          : `older than the newest ${keep} betas and ${minAgeDays} days`;
      plan.push({ tag, hasRelease: Boolean(release), reason });
    } else if (isPreviewTag(tag)) {
      // A bare preview tag has no date to judge it by; leave it.
      if (!release) continue;
      const created = Date.parse(release.publishedAt ?? release.createdAt ?? "");
      if (!Number.isFinite(created) || now - created < PREVIEW_MAX_AGE_MS) continue;
      plan.push({ tag, hasRelease: true, reason: "preview older than 7 days" });
    }
  }
  return plan;
}

/**
 * Rewrites an electron-builder update manifest (latest-mac.yml / latest.yml,
 * already parsed) so every file it names is an absolute URL on the versioned
 * release. The beta feed lives on a different release (beta-feed) than the
 * files, and electron-updater resolves a relative url against the feed's own
 * folder; an absolute one it uses as is. sha512, size and every other field
 * are kept byte for byte.
 */
export function absolutizeUpdateInfo(doc, { repo, tag }) {
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.files) || doc.files.length === 0) {
    throw new Error("Update manifest has no files[] entries.");
  }
  const base = `https://github.com/${repo}/releases/download/${tag}/`;
  const referenced = new Set();
  const absolute = (value, field) => {
    if (typeof value !== "string" || value.length === 0) throw new Error(`Update manifest ${field} is empty.`);
    if (/^https?:\/\//.test(value)) {
      if (!value.startsWith(base)) throw new Error(`Update manifest ${field} points outside ${base}: ${value}`);
      referenced.add(decodeURIComponent(value.slice(base.length)));
      return value;
    }
    if (value.includes("/")) throw new Error(`Update manifest ${field} is not a bare asset name: ${value}`);
    referenced.add(value);
    return `${base}${encodeURIComponent(value)}`;
  };
  const out = { ...doc };
  out.files = doc.files.map((file, index) => {
    if (!file?.sha512) throw new Error(`Update manifest files[${index}] has no sha512.`);
    return { ...file, url: absolute(file.url, `files[${index}].url`) };
  });
  if (doc.path !== undefined) out.path = absolute(doc.path, "path");
  return { doc: out, referenced: [...referenced] };
}

/**
 * The live repository reads that resolve.mjs and prune.mjs share: every tag's
 * commit (peeled for annotated tags) and every release.
 */
export function readTagCommits(runGit) {
  const tags = {};
  for (const line of runGit(["ls-remote", "--tags", "origin"]).split("\n").filter(Boolean)) {
    const [sha, ref] = line.split(/\s+/);
    const peeled = ref.endsWith("^{}");
    const name = ref.replace(/^refs\/tags\//, "").replace(/\^\{\}$/, "");
    if (peeled || !tags[name]) tags[name] = sha;
  }
  return tags;
}

export function readReleases(runGh, repo) {
  return runGh([
    "api", `repos/${repo}/releases?per_page=100`, "--paginate",
    "--jq", ".[] | {tag: .tag_name, draft, prerelease, publishedAt: .published_at, createdAt: .created_at}",
  ]).split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** First-parent `{ subject, body }` commits between `fromCommit` and `toCommit`. */
export function readFirstParentCommits(runGit, fromCommit, toCommit) {
  const range = fromCommit ? `${fromCommit}..${toCommit}` : toCommit;
  return runGit(["log", "--first-parent", "--format=%s%x1f%b%x1e", "-n", "500", range])
    .split("\x1e")
    .map((record) => record.replace(/^\s+/, ""))
    .filter(Boolean)
    .map((record) => {
      const [subject, body = ""] = record.split("\x1f");
      return { subject, body };
    });
}

function canonicalScriptPath(filePath) {
  const resolved = path.resolve(filePath);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync.native(resolved);
  } catch {
    // Fall back to resolved path when target is synthetic or missing.
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

/**
 * Windows- and symlink-safe direct-execution check (`argv[1] === import.meta.url`).
 * Normalizes symlinks/junctions and folds case on Windows so drive-letter casing
 * differences never cause a CLI script to silently no-op.
 */
export function isDirectExecution(importMetaUrl) {
  if (!process.argv[1]) return false;
  return canonicalScriptPath(process.argv[1]) === canonicalScriptPath(fileURLToPath(importMetaUrl));
}
