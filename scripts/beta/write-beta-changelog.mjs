#!/usr/bin/env node
// Gives a beta build its own What's new notes. Run by release-core.yml before
// packaging, on every macOS, Windows and Linux job of a beta.
//
//   ADE_RELEASE_TAG=v1.2.128-beta.3 ADE_BETA_NOTES="$notes" node scripts/beta/write-beta-changelog.mjs
//
// Also computes rolled-up per-beta notes from full git history during beta.yml's
// resolve job so a user who skips intermediate betas (e.g. beta.1 -> beta.4) or
// jumps from stable -> beta.4 sees every change across all skipped betas:
//
//   node scripts/beta/write-beta-changelog.mjs --write-github-output --tag v1.2.128-beta.4 --sha <sha>
//
// ADE_BETA_NOTES is either the rolled-up multi-beta text (one `## vX.Y.Z-beta.K`
// section per beta step since the last stable) or the single-step GitHub release
// notes (`releaseNotes` in beta-lib.mjs). This writes `changelog/v<version>.mdx`
// in the runner's checkout, where `apps/desktop/scripts/bundle-release-notes.mjs`
// bakes it into the app. Only the app reads it; nothing here is committed or
// put on the website.
//
// Nothing is written for a stable tag, a preview, or a beta with no merged
// pull request: What's new then shows no notes, as before.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BETA_TAG, betaRollupNotes, isBetaTag, latestStableTag } from "./beta-lib.mjs";

const PR_BULLET = /^- .*\(#\d+\)$/;
const BETA_SECTION_HEADING = /^##\s+(v\d+\.\d+\.\d+-beta\.\d+)\s*$/;

/**
 * Turns `ADE_BETA_NOTES` (either rolled-up per-beta sections or a flat list of
 * PR bullets) into `changelog/v<version>.mdx`, or null when nothing should be
 * written (non-beta tag or no PR bullets).
 */
export function buildBetaChangelogMdx({ tag, notes }) {
  const normalizedTag = String(tag ?? "").trim();
  if (!isBetaTag(normalizedTag)) return null;
  const text = String(notes ?? "");
  const version = normalizedTag.slice(1);
  const since = /^Changes since (v\S+):$/m.exec(text)?.[1] ?? null;
  const summary = since
    ? `DAEX ${version} is a Beta build. It has the pull requests merged since ${since}.`
    : `DAEX ${version} is a Beta build. It has the pull requests below.`;

  // Detect structured per-beta sections (`## vX.Y.Z-beta.K`).
  const sections = [];
  let currentSection = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const heading = BETA_SECTION_HEADING.exec(line);
    if (heading) {
      currentSection = { heading: heading[1], items: [] };
      sections.push(currentSection);
      continue;
    }
    if (currentSection && PR_BULLET.test(line)) {
      currentSection.items.push(line);
    }
  }
  const nonEmptySections = sections.filter((section) => section.items.length > 0);
  if (nonEmptySections.length > 0) {
    const body = nonEmptySections
      .map((section) => `## ${section.heading}\n\n${section.items.join("\n")}`)
      .join("\n\n");
    const itemCount = nonEmptySections.reduce((sum, section) => sum + section.items.length, 0);
    return {
      version,
      itemCount,
      sectionCount: nonEmptySections.length,
      mdx: `---\ntitle: "v${version}"\ndescription: "Beta build notes for DAEX v${version}"\n---\n\n${summary}\n\n${body}\n`,
    };
  }

  // Backward-compatible flat single-step beta notes.
  const items = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => PR_BULLET.test(line));
  if (items.length === 0) return null;
  return {
    version,
    itemCount: items.length,
    sectionCount: 1,
    mdx: `---\ntitle: "v${version}"\ndescription: "Beta build notes for DAEX v${version}"\n---\n\n${summary}\n\n## Changes\n\n${items.join("\n")}\n`,
  };
}

function runGit(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

function readFirstParentCommits(cwd, fromCommit, toCommit) {
  const range = fromCommit ? `${fromCommit}..${toCommit}` : toCommit;
  const out = runGit(cwd, ["log", "--first-parent", "--format=%s%x1f%b%x1e", "-n", "500", range]);
  return out
    .split("\x1e")
    .map((record) => record.replace(/^\s+/, ""))
    .filter(Boolean)
    .map((record) => {
      const [subject, body = ""] = record.split("\x1f");
      return { subject, body };
    });
}

function isAncestor(cwd, maybeAncestor, descendant) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", maybeAncestor, descendant], {
      cwd,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Computes rolled-up per-beta changelog notes from git tags + first-parent
 * history covering every beta of the same base version since the latest stable
 * tag up through `(tag, sha)`.
 */
export function computeGitBetaRollupNotes({ tag, sha, cwd }) {
  const match = BETA_TAG.exec(String(tag ?? "").trim());
  if (!match) return "";
  const base = `${match[1]}.${match[2]}.${match[3]}`;
  const currentNum = Number(match[4]);

  const allTags = runGit(cwd, ["tag", "--list"]).split(/\r?\n/).filter(Boolean);
  const stableTag = latestStableTag(allTags);
  const stableCommit = stableTag ? runGit(cwd, ["rev-parse", `${stableTag}^{commit}`]) : null;
  const effectiveStable = stableCommit && isAncestor(cwd, stableCommit, sha) ? { tag: stableTag, commit: stableCommit } : null;

  // Prior betas of the same base version, ascending by N, that sit on sha's ancestry.
  const priorBetas = [];
  for (const candidate of allTags) {
    const betaMatch = BETA_TAG.exec(candidate);
    if (!betaMatch) continue;
    const candidateBase = `${betaMatch[1]}.${betaMatch[2]}.${betaMatch[3]}`;
    const candidateNum = Number(betaMatch[4]);
    if (candidateBase !== base || candidateNum >= currentNum) continue;
    let commit;
    try {
      commit = runGit(cwd, ["rev-parse", `${candidate}^{commit}`]);
    } catch {
      continue;
    }
    if (!isAncestor(cwd, commit, sha)) continue;
    if (effectiveStable && !isAncestor(cwd, effectiveStable.commit, commit)) continue;
    priorBetas.push({ tag: candidate, num: candidateNum, commit });
  }
  priorBetas.sort((a, b) => a.num - b.num);

  // Deduplicate adjacent identical commits while keeping chronological steps.
  const steps = [...priorBetas.map(({ tag: t, commit }) => ({ tag: t, commit })), { tag, commit: sha }];
  const slices = [];
  let prevCommit = effectiveStable?.commit ?? null;
  for (const step of steps) {
    if (prevCommit && step.commit === prevCommit) continue;
    const commits = readFirstParentCommits(cwd, prevCommit, step.commit);
    slices.push({ tag: step.tag, commits });
    prevCommit = step.commit;
  }
  slices.reverse(); // Newest beta first.
  return betaRollupNotes({
    tag,
    sha,
    stableTag: effectiveStable?.tag ?? null,
    slices,
  });
}

function parseCliArgs(argv) {
  const options = { writeGithubOutput: false, printRollup: false, tag: "", sha: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--write-github-output") options.writeGithubOutput = true;
    else if (arg === "--print-rollup") options.printRollup = true;
    else if (arg === "--tag") options.tag = argv[++index] ?? "";
    else if (arg === "--sha") options.sha = argv[++index] ?? "";
    else throw new Error(`Unknown argument ${arg}`);
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const options = parseCliArgs(process.argv.slice(2));

  if (options.writeGithubOutput || options.printRollup) {
    const rollup = computeGitBetaRollupNotes({ tag: options.tag, sha: options.sha, cwd: repoRoot });
    if (options.writeGithubOutput && process.env.GITHUB_OUTPUT) {
      const delimiter = `BETA_CHANGELOG_NOTES_${randomUUID()}`;
      fs.appendFileSync(
        process.env.GITHUB_OUTPUT,
        `changelog_notes<<${delimiter}\n${rollup}\n${delimiter}\n`,
      );
    }
    if (options.printRollup) {
      process.stdout.write(rollup);
    }
    process.exit(0);
  }

  const tag = (process.env.ADE_RELEASE_TAG ?? "").trim();
  const notes = process.env.ADE_BETA_NOTES ?? "";
  if (!isBetaTag(tag)) {
    console.log(`write-beta-changelog: ${tag || "(no tag)"} is not a beta; nothing to write.`);
    process.exit(0);
  }
  const built = buildBetaChangelogMdx({ tag, notes });
  if (!built) {
    console.log(`write-beta-changelog: no pull requests in the notes for ${tag}; nothing to write.`);
    process.exit(0);
  }
  const target = path.join(repoRoot, "changelog", `v${built.version}.mdx`);
  fs.writeFileSync(target, built.mdx);
  console.log(
    `write-beta-changelog: wrote ${path.relative(repoRoot, target)} with ${built.itemCount} pull request(s) across ${built.sectionCount} section(s).`,
  );
}
