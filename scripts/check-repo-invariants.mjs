#!/usr/bin/env node
/**
 * Mechanically enforces repository invariants previously documented only in
 * AGENTS.md / CLAUDE.md prose:
 *
 *   1. No sub-app self-install (`"ade": "file:..."` in apps/* or packages/*
 *      package.json, caused by running `npm --prefix apps/<app> install`).
 *   2. No committed implementation plans or known-gaps files (outside the
 *      shrinking legacy allowlist of code-referenced plan docs).
 *   3. Root agent instruction hygiene: CLAUDE.md must import `@AGENTS.md`
 *      rather than duplicating AGENTS.md sections, and root instruction files
 *      must stay within their byte budget.
 *   4. The Linux lane screen's browser list is the same in its Rust helper
 *      (`BROWSERS`) and in the desktop's own check (`LINUX_BROWSER_BINARIES`).
 *   5. `apps/desktop/resources/ade-cli-help.txt` exists and is packaged in
 *      `apps/desktop/package.json` `build.extraResources`.
 *   6. `MIN_SUPPORTED_MOBILE_APP_VERSION` / `MIN_SUPPORTED_MOBILE_APP_BUILD`
 *      do not exceed the Xcode project's `MARKETING_VERSION` /
 *      `CURRENT_PROJECT_VERSION`.
 *   7. Destructive schema DDL added to `kvDb.ts` raises `DB_COMPAT_LEVEL` in
 *      `apps/desktop/src/shared/releaseCompat.ts`.
 *   8. Bundled agent skills under `apps/desktop/resources/agent-skills/` never
 *      hard-code `cr/min` credit rates or conflicting Cloud iPhone idle-minute
 *      timers (agents read live values from `daex apple status` / `daex cloud status`),
 *      and every `daex apple <verb>` / `daex expo <verb>` command referenced in
 *      bundled skills matches a real CLI verb in `apps/ade-cli/src/cli.ts` or
 *      `apps/ade-cli/src/cliCloudIphone.ts`.
 *   9. Every `placeholder:text-*` utility in the desktop renderer is listed in
 *      the light-theme placeholder rule in `foundation.css`. The rule names
 *      its classes because a `[class*=...]::placeholder` selector restyled
 *      the whole document on any root class change.
 *  10. Every `ios_simulator` action whose domain method requires a human
 *      `writer` (`requireValidHumanWriter` in `applePlanRuntime.ts`) lists
 *      `writer` in its input contract's `publicKeys`.
 *  11. Desktop code never reads a bare `app.getVersion()`: after a fast layer
 *      update it still answers the shell binary's version. Each read says which
 *      version it means with `effectiveAppVersion(...)` or `shellAppVersion(...)`.
 *  12. The account server's address and the sign-in service come from this
 *      computer's environment, else DAEX's own, in one place
 *      (`sharedAccountAuthService.ts`); nothing about a project reaches it.
 *  13. The `deploy-web.yml` filter of each web surface lists every file that
 *      the surface bundles, so a change to shared code deploys it.
 *  14. A new D1 migration has a four-digit number that no other one has.
 *  15. A top-level function whose name starts with `_` is named somewhere
 *      besides its declaration. ESLint's unused check skips `_` names, so a
 *      leftover test hook stays unseen.
 *  16. Nothing that the brain's GitHub and Linear services import, directly or
 *      through another file, imports `electron`. The CLI build replaces it with
 *      a stub that throws when it loads.
 *  17. `dev:desktop --harness` stays out of every shipped build: the three
 *      bundler configs define `__ADE_DEV_HARNESS__`, each use in the desktop
 *      writes the guard out in a form the bundler can drop, and only an app
 *      that is not packaged can turn it on.
 *  18. Copilot chats keep MCP sign-ins in memory. Left out, the SDK saves them
 *      in `~/.copilot` for every Copilot on the computer, with no visible sign.
 *  19. A cloud computer is deleted at its provider only through the delete gate
 *      (`deleteGate.ts` gives `deleteComputer` its pass). Any other call can
 *      delete the only copy of someone's work.
 *  20. The iPhone's "What's new" has the desktop's pages, in the same order,
 *      and every picture it names is in the asset catalog.
 */
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  COMPAT_RELATIVE_PATH,
  compareMarketingVersions,
  compareMobileVersionBuild,
  parseMobileMinimum,
} from "./release-tools/check-ios-minimum.mjs";
import { JOBS, SUITES } from "./ci/ci-scope.mjs";
import { readIntegerConstant } from "./release-tools/release-manifest.mjs";

const execFileAsync = promisify(execFile);

const DEFAULT_ROOT = process.cwd();

/**
 * Legacy docs/plans/*.md files still referenced by code comments/scripts.
 * Never add to this list; shrink it as references are retired.
 */
export const LEGACY_REFERENCED_PLANS = new Set([
  "docs/plans/android-emulator.md",
  "docs/plans/apple-device-env-contracts.md",
  "docs/plans/apple-device-env.md",
  "docs/plans/beta-track.md",
  "docs/plans/daex-notch.md",
]);

/** Max combined bytes for AGENTS.md + CLAUDE.md + GEMINI.md. */
export const ROOT_INSTRUCTIONS_BYTE_BUDGET = 2_500;

export function checkNoSubAppSelfInstall(root = DEFAULT_ROOT) {
  const errors = [];
  for (const top of ["apps", "packages"]) {
    const dir = path.join(root, top);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgPath = path.join(dir, entry.name, "package.json");
      if (!fs.existsSync(pkgPath)) continue;
      let pkg;
      try {
        pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      } catch (err) {
        errors.push(`${top}/${entry.name}/package.json: invalid JSON (${err.message})`);
        continue;
      }
      for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
        const val = pkg[field]?.ade;
        if (typeof val === "string" && val.startsWith("file:")) {
          errors.push(
            `${top}/${entry.name}/package.json: "${field}.ade" points to "${val}". ` +
              `This comes from running \`npm --prefix ${top}/${entry.name} install\` from repo root. ` +
              `Use \`npm run install:apps\` or \`cd ${top}/${entry.name} && npm install\` instead.`,
          );
        }
      }
    }
  }
  return errors;
}

export function checkWorkArtifacts(root = DEFAULT_ROOT, trackedFiles = null) {
  const errors = [];
  const files = trackedFiles ?? listTrackedOrPresentPlanFiles(root);
  for (const rel of files) {
    if (rel.startsWith(".cursor/plans/")) {
      errors.push(`${rel}: committed Cursor plan file is forbidden; keep plans out of the repo.`);
    } else if (rel.startsWith("docs/plans/") && rel.endsWith(".md") && !LEGACY_REFERENCED_PLANS.has(rel)) {
      errors.push(`${rel}: committed plan under docs/plans/ is forbidden; track future work in Linear.`);
    } else if (rel.startsWith("docs/") && /(?:^|\/)known-gaps\.md$/i.test(rel)) {
      errors.push(`${rel}: committed known-gaps/TODO doc is forbidden; track gaps in Linear.`);
    }
  }
  return errors;
}

function listTrackedOrPresentPlanFiles(root) {
  const out = [];
  const walk = (relDir) => {
    const abs = path.join(root, relDir);
    if (!fs.existsSync(abs)) return;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        walk(rel);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  };
  walk("docs");
  walk(".cursor/plans");
  return out;
}

export function checkRootInstructions(root = DEFAULT_ROOT, { enforceBudget = true } = {}) {
  const errors = [];
  const agentsPath = path.join(root, "AGENTS.md");
  const claudePath = path.join(root, "CLAUDE.md");
  const geminiPath = path.join(root, "GEMINI.md");

  let totalBytes = 0;
  for (const [name, p] of [
    ["AGENTS.md", agentsPath],
    ["CLAUDE.md", claudePath],
    ["GEMINI.md", geminiPath],
  ]) {
    if (fs.existsSync(p)) {
      totalBytes += fs.statSync(p).size;
    } else if (name === "AGENTS.md") {
      errors.push("AGENTS.md is missing.");
    }
  }

  if (fs.existsSync(claudePath)) {
    const claude = fs.readFileSync(claudePath, "utf8");
    if (!/(?:^|\n)@AGENTS\.md(?:\s|$)/.test(claude)) {
      errors.push(
        "CLAUDE.md must import `@AGENTS.md` instead of copying AGENTS.md sections (Claude Code supports `@path` imports natively).",
      );
    }
    if (/Claude Code does not load `AGENTS\.md`/i.test(claude)) {
      errors.push("CLAUDE.md contains stale duplication boilerplate; use `@AGENTS.md` instead.");
    }
  }

  if (enforceBudget && totalBytes > ROOT_INSTRUCTIONS_BYTE_BUDGET) {
    errors.push(
      `Root agent instructions (AGENTS.md + CLAUDE.md + GEMINI.md) total ${totalBytes} bytes, exceeding the ${ROOT_INSTRUCTIONS_BYTE_BUDGET}-byte budget. Move enforceable rules into lints/tests rather than growing root prose.`,
    );
  }

  return errors;
}

const LINUX_BROWSERS_RUST = "apps/desktop/native/ADEDesktopDriverLinux/src/launch.rs";
const LINUX_BROWSERS_TS = "apps/desktop/src/main/services/linuxDesktop/linuxDesktopSetup.ts";

/** The quoted names in the first `[...]` after `marker` in `text`, or null when it is not there. */
function quotedListAfter(text, marker) {
  const at = text.indexOf(marker);
  if (at < 0) return null;
  const open = text.indexOf("[", at + marker.length);
  const close = open < 0 ? -1 : text.indexOf("]", open);
  if (open < 0 || close < 0) return null;
  return [...text.slice(open + 1, close).matchAll(/"([^"]+)"/g)].map((match) => match[1]);
}

/**
 * The helper decides which browser a lane screen opens (`BROWSERS`), and the
 * desktop decides whether setup installs one (`LINUX_BROWSER_BINARIES`). Two
 * lists that drift apart install a browser the helper never opens, or skip
 * one it needs.
 */
export function checkLinuxBrowserLists(root = DEFAULT_ROOT) {
  const rustPath = path.join(root, LINUX_BROWSERS_RUST);
  const tsPath = path.join(root, LINUX_BROWSERS_TS);
  if (!fs.existsSync(rustPath) || !fs.existsSync(tsPath)) return [];
  // `[&str; N] = [`: the marker skips the type's own brackets.
  const rust = quotedListAfter(fs.readFileSync(rustPath, "utf8"), "const BROWSERS: [&str;");
  const ts = quotedListAfter(fs.readFileSync(tsPath, "utf8"), "const LINUX_BROWSER_BINARIES =");
  if (!rust || rust.length === 0) return [`${LINUX_BROWSERS_RUST}: could not read the BROWSERS list.`];
  if (!ts || ts.length === 0) return [`${LINUX_BROWSERS_TS}: could not read the LINUX_BROWSER_BINARIES list.`];
  if (rust.join("\n") === ts.join("\n")) return [];
  return [
    `${LINUX_BROWSERS_TS}: LINUX_BROWSER_BINARIES (${ts.join(", ")}) must list the same browsers, in the same order, ` +
      `as BROWSERS in ${LINUX_BROWSERS_RUST} (${rust.join(", ")}).`,
  ];
}

const ADE_CLI_HELP_REL = "apps/desktop/resources/ade-cli-help.txt";
const DESKTOP_PKG_REL = "apps/desktop/package.json";
const IOS_PBXPROJ_REL = "apps/ios/ADE.xcodeproj/project.pbxproj";
const KV_DB_REL = "apps/desktop/src/main/services/state/kvDb.ts";
const RELEASE_COMPAT_REL = "apps/desktop/src/shared/releaseCompat.ts";

/**
 * Ensures `apps/desktop/resources/ade-cli-help.txt` exists and is packaged in
 * `apps/desktop/package.json` `build.extraResources` at the path
 * `findAdeCliHelpDigestFile` resolves in production builds.
 */
export function checkPackagedAdeCliHelp(root = DEFAULT_ROOT) {
  const pkgPath = path.join(root, DESKTOP_PKG_REL);
  const helpPath = path.join(root, ADE_CLI_HELP_REL);
  if (!fs.existsSync(pkgPath)) return [];
  const errors = [];
  if (!fs.existsSync(helpPath) || fs.statSync(helpPath).size === 0) {
    errors.push(`${ADE_CLI_HELP_REL}: file is missing or empty; run \`npm --prefix apps/desktop run regen-cli-help\`.`);
  }
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  } catch (err) {
    return [`${DESKTOP_PKG_REL}: invalid JSON (${err.message})`];
  }
  const extraResources = Array.isArray(pkg?.build?.extraResources) ? pkg.build.extraResources : [];
  const packaged = extraResources.some(
    (entry) => entry && typeof entry === "object"
      && entry.from === "resources/ade-cli-help.txt"
      && entry.to === "resources/ade-cli-help.txt",
  );
  if (!packaged) {
    errors.push(
      `${DESKTOP_PKG_REL}: build.extraResources must include { "from": "resources/ade-cli-help.txt", "to": "resources/ade-cli-help.txt" } ` +
        `so loadAdeCliHelpDigest finds the CLI help digest in production builds.`,
    );
  }
  return errors;
}

/**
 * Ensures `MIN_SUPPORTED_MOBILE_APP_VERSION` / `MIN_SUPPORTED_MOBILE_APP_BUILD`
 * parse cleanly and never exceed the Xcode project's build settings (otherwise
 * every local brain refuses simulator builds made from the same commit).
 */
export function checkIosMinimumConsistency(root = DEFAULT_ROOT) {
  const compatPath = path.join(root, COMPAT_RELATIVE_PATH);
  const pbxPath = path.join(root, IOS_PBXPROJ_REL);
  if (!fs.existsSync(compatPath) || !fs.existsSync(pbxPath)) return [];
  let minimum;
  try {
    minimum = parseMobileMinimum(fs.readFileSync(compatPath, "utf8"), COMPAT_RELATIVE_PATH);
  } catch (err) {
    return [err instanceof Error ? err.message : String(err)];
  }
  const pbx = fs.readFileSync(pbxPath, "utf8");
  const marketingVersions = [...pbx.matchAll(/MARKETING_VERSION\s*=\s*(\d+(?:\.\d+)*)\s*;/g)].map((m) => m[1]);
  const projectVersions = [...pbx.matchAll(/CURRENT_PROJECT_VERSION\s*=\s*(\d+)\s*;/g)].map((m) => Number.parseInt(m[1], 10));
  if (marketingVersions.length === 0 || projectVersions.length === 0) {
    return [`${IOS_PBXPROJ_REL}: could not parse MARKETING_VERSION / CURRENT_PROJECT_VERSION.`];
  }
  const lowestMarketing = marketingVersions.reduce((min, v) =>
    compareMarketingVersions(v, min) < 0 ? v : min,
  );
  const lowestBuild = Math.min(...projectVersions);
  if (compareMobileVersionBuild(minimum, { version: lowestMarketing, build: lowestBuild }) > 0) {
    return [
      `${COMPAT_RELATIVE_PATH}: MIN_SUPPORTED_MOBILE_APP_VERSION/BUILD (${minimum.version} build ${minimum.build}) ` +
        `exceeds ${IOS_PBXPROJ_REL} (${lowestMarketing} build ${lowestBuild}).`,
    ];
  }
  return [];
}

const DESTRUCTIVE_DDL_PATTERNS = [
  { label: "DROP TABLE", re: /\bDROP\s+TABLE\b/i },
  { label: "ALTER TABLE ... DROP COLUMN", re: /\bALTER\s+TABLE\b[^;]*\bDROP\s+COLUMN\b/i },
  { label: "ALTER TABLE ... RENAME", re: /\bALTER\s+TABLE\b[^;]*\bRENAME\s+(?:TO|COLUMN)\b/i },
];
const ADD_NOT_NULL_RE = /\bALTER\s+TABLE\b[^;]*\bADD\s+COLUMN\b[^;]*\bNOT\s+NULL\b[^;]*/gi;
const HAS_DEFAULT_RE = /\bDEFAULT\b/i;

/**
 * Extracts individual JS string/template literal contents from a joined diff
 * hunk so separate SQL calls never bleed together while SQL quoted identifiers
 * (e.g. `ALTER TABLE "lanes" DROP COLUMN "old_col"`) stay intact. If SQL DDL
 * keywords appear outside any complete JS literal (for example, lines added
 * inside an existing multiline template literal whose backticks sit outside
 * the zero-context diff), falls back to the raw hunk so nothing is dropped.
 */
function extractSqlCandidatesFromHunk(hunk) {
  const literals = [];
  let outside = "";
  for (let i = 0; i < hunk.length; i += 1) {
    const quote = hunk[i];
    if (quote !== '"' && quote !== "'" && quote !== "`") {
      outside += quote;
      continue;
    }
    let body = "";
    let closed = false;
    for (let j = i + 1; j < hunk.length; j += 1) {
      const ch = hunk[j];
      if (ch === "\\" && j + 1 < hunk.length) {
        body += hunk[j + 1];
        j += 1;
        continue;
      }
      if (ch === quote) {
        closed = true;
        i = j;
        break;
      }
      body += ch;
    }
    if (closed) {
      if (body.trim()) literals.push(body);
      outside += " ";
    } else {
      outside += hunk.slice(i);
      break;
    }
  }
  if (literals.length === 0 || /\b(?:DROP\s+TABLE|ALTER\s+TABLE)\b/i.test(outside)) {
    return [hunk];
  }
  return literals;
}

/**
 * Pure check for destructive schema DDL added to `kvDb.ts`: scans contiguous
 * added diff hunks (supporting multiline SQL and quoted SQL identifiers) for
 * `DROP TABLE`, `DROP COLUMN`, `RENAME TO/COLUMN`, or `ADD COLUMN ... NOT NULL`
 * without `DEFAULT` (unless marked `// db-compat-exempt:`), requiring
 * `DB_COMPAT_LEVEL` in `releaseCompat.ts` to strictly increase.
 */
export function checkDestructiveKvDbMigrationsDiff({
  kvDbDiff,
  releaseCompatBefore,
  releaseCompatAfter,
}) {
  if (!kvDbDiff) return [];
  const addedHunks = [];
  let currentHunk = [];
  const flushHunk = () => {
    if (currentHunk.length > 0) {
      addedHunks.push(currentHunk.join(" "));
      currentHunk = [];
    }
  };
  for (const rawLine of kvDbDiff.split(/\r?\n/)) {
    if (!rawLine.startsWith("+") || rawLine.startsWith("+++")) {
      flushHunk();
      continue;
    }
    const line = rawLine.slice(1);
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
    if (/db-compat-exempt\s*:/i.test(line)) {
      flushHunk();
      continue;
    }
    const withoutInlineComment = trimmed.replace(/\/\/.*$/, "").trim();
    if (withoutInlineComment) currentHunk.push(withoutInlineComment);
  }
  flushHunk();

  const findings = [];
  for (const hunk of addedHunks) {
    for (const candidate of extractSqlCandidatesFromHunk(hunk)) {
      for (const segment of candidate.split(";")) {
        const normalized = segment.replace(/\s+/g, " ").trim();
        if (!normalized) continue;
        for (const pattern of DESTRUCTIVE_DDL_PATTERNS) {
          const match = pattern.re.exec(normalized);
          if (match) {
            findings.push({ label: pattern.label, snippet: match[0].slice(0, 120) });
          }
        }
        for (const match of normalized.matchAll(ADD_NOT_NULL_RE)) {
          if (!HAS_DEFAULT_RE.test(match[0])) {
            findings.push({
              label: "ALTER TABLE ... ADD COLUMN ... NOT NULL (without DEFAULT)",
              snippet: match[0].slice(0, 120),
            });
          }
        }
      }
    }
  }
  if (findings.length === 0) return [];
  let beforeLevel = null;
  let afterLevel = null;
  try {
    beforeLevel = releaseCompatBefore
      ? readIntegerConstant(releaseCompatBefore, "DB_COMPAT_LEVEL", RELEASE_COMPAT_REL)
      : null;
    afterLevel = releaseCompatAfter
      ? readIntegerConstant(releaseCompatAfter, "DB_COMPAT_LEVEL", RELEASE_COMPAT_REL)
      : null;
  } catch (err) {
    return [err instanceof Error ? err.message : String(err)];
  }
  if (beforeLevel !== null && afterLevel !== null && afterLevel > beforeLevel) return [];
  return findings.map(
    ({ label, snippet }) =>
      `${KV_DB_REL}: added destructive schema DDL (${label}: \`${snippet}\`) without raising DB_COMPAT_LEVEL ` +
      `in ${RELEASE_COMPAT_REL}. Raise DB_COMPAT_LEVEL in the same PR (or add \`// db-compat-exempt: <reason>\` ` +
      `on that line if it only touches temporary/staging tables).`,
  );
}

export function resolveBaseRef(root, explicitBaseRef) {
  const candidates = explicitBaseRef
    ? [explicitBaseRef]
    : [
        process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : "",
        "origin/main",
        "main",
      ].filter(Boolean);
  for (const ref of candidates) {
    try {
      const mergeBase = execFileSync("git", ["merge-base", ref, "HEAD"], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (mergeBase) return mergeBase;
    } catch {
      // try next candidate
    }
  }
  return null;
}

export function checkDestructiveKvDbMigrations(
  root = DEFAULT_ROOT,
  { baseRef = null, resolvedMergeBase, prefetchedDiff, prefetchedReleaseCompatBefore, cache = null } = {},
) {
  if (!fs.existsSync(path.join(root, KV_DB_REL)) || !fs.existsSync(path.join(root, RELEASE_COMPAT_REL))) return [];
  const mergeBase = resolvedMergeBase !== undefined ? resolvedMergeBase : resolveBaseRef(root, baseRef);
  if (!mergeBase) return [];
  let kvDbDiff = "";
  if (prefetchedDiff !== undefined) {
    kvDbDiff = prefetchedDiff;
  } else {
    try {
      kvDbDiff = execFileSync("git", ["diff", "--unified=0", mergeBase, "--", KV_DB_REL], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch {
      return [];
    }
  }
  if (!kvDbDiff.trim()) return [];
  let releaseCompatBefore = "";
  if (prefetchedReleaseCompatBefore !== undefined) {
    releaseCompatBefore = prefetchedReleaseCompatBefore;
  } else {
    try {
      releaseCompatBefore = execFileSync("git", ["show", `${mergeBase}:${RELEASE_COMPAT_REL}`], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      releaseCompatBefore = "";
    }
  }
  const releaseCompatAfter = readFileFromCacheOrDisk(path.join(root, RELEASE_COMPAT_REL), cache);
  return checkDestructiveKvDbMigrationsDiff({ kvDbDiff, releaseCompatBefore, releaseCompatAfter });
}

const AGENT_SKILLS_REL = "apps/desktop/resources/agent-skills";
const STALE_SKILL_PATTERNS = [
  {
    label: "hard-coded credit rate (cr/min)",
    re: /\b(?:\d+(?:\.\d+)?\s*)?cr(?:edits?)?\/min\b/gi,
  },
  {
    label: "hard-coded Cloud iPhone credit rate",
    re: /\biphone\s+uses\s+one\s+a\s+minute\b/gi,
  },
  {
    label: "hard-coded idle-minute timer",
    re: /\b(?:two|five|\d+)-minute\s+idle\s+timer\b/gi,
  },
  {
    label: "hard-coded Cloud iPhone idle stop timer",
    re: /\bstops?\s+(?:by\s+itself\s+)?after\s+(?:2|5|two|five)\s+minutes?\s+with\s+no\s+input\b/gi,
  },
];

const isSkillMarkdownEntry = (entry) => entry.isFile() && entry.name.endsWith(".md");

function readAgentSkillMarkdownFiles(root) {
  const skillsRoot = path.join(root, AGENT_SKILLS_REL);
  if (!fs.existsSync(skillsRoot)) return [];
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (isSkillMarkdownEntry(entry)) {
        const rel = path.relative(root, abs).split(path.sep).join("/");
        files.push({ abs, rel, text: fs.readFileSync(abs, "utf8") });
      }
    }
  };
  walk(skillsRoot);
  return files;
}

/**
 * Prevents bundled agent skills from hard-coding credit rates (`cr/min`) or
 * conflicting Cloud iPhone idle-minute timers that drift from live server
 * config (`daex apple status` / `daex cloud status`). Matches across Markdown
 * line wraps while reporting the 1-based line number where each match starts.
 */
export function checkAgentSkillFreshness(root = DEFAULT_ROOT, { skillFiles = null } = {}) {
  const files = skillFiles ?? readAgentSkillMarkdownFiles(root);
  if (files.length === 0) return [];
  const errors = [];
  for (const { rel, text } of files) {
    for (const { label, re } of STALE_SKILL_PATTERNS) {
      re.lastIndex = 0;
      for (const match of text.matchAll(re)) {
        const lineNumber = text.slice(0, match.index ?? 0).split(/\r?\n/).length;
        errors.push(
          `${rel}:${lineNumber}: ${label} is forbidden in bundled skills; tell agents to read live values from \`daex apple status\` / \`daex cloud status\`.`,
        );
      }
    }
  }
  return errors;
}

const ADE_CLI_REL = "apps/ade-cli/src/cli.ts";
const ADE_CLI_CLOUD_IPHONE_REL = "apps/ade-cli/src/cliCloudIphone.ts";

/**
 * Extracts real `daex apple` and `daex expo` subcommand verbs directly from
 * `apps/ade-cli/src/cli.ts` (`EXPO_VERBS_AS_APPLE`, `buildIosSimulatorPlan`,
 * shared handoff verbs) and `apps/ade-cli/src/cliCloudIphone.ts` (`VERBS`).
 */
export function extractAppleAndExpoCliVerbs(root = DEFAULT_ROOT, { cache = null } = {}) {
  const cliPath = path.join(root, ADE_CLI_REL);
  const cloudPath = path.join(root, ADE_CLI_CLOUD_IPHONE_REL);
  if (!fileExistsCached(cliPath, cache)) return null;

  const cliSource = readFileFromCacheOrDisk(cliPath, cache);
  const cloudSource = fileExistsCached(cloudPath, cache) ? readFileFromCacheOrDisk(cloudPath, cache) : "";

  const expoVerbs = new Set(["help"]);
  const expoBlock = /const EXPO_VERBS_AS_APPLE[^=]*=\s*\{([\s\S]*?)\};/.exec(cliSource)?.[1] ?? "";
  for (const match of expoBlock.matchAll(/(?:^|[\n,{])\s*(?:"([a-z0-9-]+)"|([a-z][a-z0-9-]*))\s*:/g)) {
    const key = match[1] ?? match[2];
    if (key) expoVerbs.add(key.toLowerCase());
  }

  const appleVerbs = new Set(["help", "handoff", "hand-off"]);
  const simStart = cliSource.indexOf("function buildIosSimulatorPlan(");
  if (simStart >= 0) {
    const nextTopFn = cliSource.indexOf("\nfunction ", simStart + 32);
    const simSlice = nextTopFn > simStart ? cliSource.slice(simStart, nextTopFn) : cliSource.slice(simStart);
    if (simSlice.includes("extractApplePlanSubArgs(")) {
      appleVerbs.add("plan");
    }
    for (const match of simSlice.matchAll(/\bsub\s*===\s*"([a-z0-9-]+)"/g)) {
      appleVerbs.add(match[1].toLowerCase());
    }
    for (const match of simSlice.matchAll(/\[([^\]]+)\]\.includes\(sub\)/g)) {
      for (const item of match[1].matchAll(/"([a-z0-9-]+)"/g)) {
        appleVerbs.add(item[1].toLowerCase());
      }
    }
  }

  // Physical installs, Expo relays and AppDrop have dedicated parsers.
  for (const helper of ["cliAppleDevice.ts", "cliAppleShare.ts"]) {
    const file = path.join(path.dirname(cliPath), helper);
    if (!fileExistsCached(file, cache)) continue;
    for (const match of readFileFromCacheOrDisk(file, cache).matchAll(/\bsub\s*(?:===|!==)\s*"([a-z0-9-]+)"/g)) {
      appleVerbs.add(match[1]);
    }
  }

  const verbsStart = cloudSource.indexOf("const VERBS:");
  if (verbsStart >= 0) {
    const verbsSlice = cloudSource.slice(verbsStart);
    const endIdx = verbsSlice.indexOf("\n};");
    const body = endIdx > 0 ? verbsSlice.slice(0, endIdx) : verbsSlice;
    for (const match of body.matchAll(/^  (?:"([a-z0-9-]+)"|([a-z][a-z0-9-]*))\s*:/gm)) {
      const key = match[1] ?? match[2];
      if (key) appleVerbs.add(key.toLowerCase());
    }
  }

  return { appleVerbs, expoVerbs };
}

/**
 * Verifies that every concrete `daex apple <verb>` and `daex expo <verb>`
 * invocation in bundled skills matches a real verb in the CLI, catching
 * documentation/skill drift before it misleads agents.
 */
export function checkSkillAppleExpoCliVerbs(root = DEFAULT_ROOT, { skillFiles = null, cache = null } = {}) {
  const skillsRoot = path.join(root, AGENT_SKILLS_REL);
  if (!fs.existsSync(skillsRoot)) return [];
  const extracted = extractAppleAndExpoCliVerbs(root, { cache });
  if (!extracted) return [];
  const { appleVerbs, expoVerbs } = extracted;
  const errors = [];

  // Match concrete `daex|ade|"$DAEX_CLI_PATH"|"$A" apple|expo [flags...] <verb>` across single or wrapped lines.
  const CMD_RE = /(?:(?:\$\s+|"\$(?:DAEX_CLI_PATH|ADE_CLI_PATH|A)"\s+|\b(?:daex|ade)\s+))(apple|expo)(?:(?:\s+--[a-z0-9-]+(?:=[^\s`"'\\]+|\s+(?:[^\s`"'-][^\s`"'\\]*))?)*)\s+([a-z][a-z0-9-]*)(?=\s|$|`|"|'|\)|,|;|\.)/g;
  const PROSE_AFTER_COMMAND = new Set([
    "command",
    "commands",
    "capture",
    "captures",
    "action",
    "actions",
    "as",
    "on",
    "is",
    "and",
    "or",
    "to",
    "takes",
    "uses",
    "runs",
    "for",
    "in",
    "with",
    "instead",
    "directly",
    "automatically",
    "first",
    "only",
    "when",
  ]);

  const files = skillFiles ?? readAgentSkillMarkdownFiles(root);
  const skillTextByAbs = new Map();
  for (const { abs, rel, text } of files) {
    skillTextByAbs.set(abs, text);
    // Preserve offsets for diagnostics when joining shell continuations.
    const commands = text.replace(/\\\r?\n/g, (match) => " ".repeat(match.length));
    for (const match of commands.matchAll(/\bapple\s+(?:proof(?:-bundle)?|record-start|record-stop)\b[^`\n]*?--machine(?:=|\s+)["']?cloud\b|\bapple\s+a11y-settings\b[^`\n]*?(?:--(?:no-)?(?:bold-text|reduce-motion)|--display-size)\b/g)) {
      errors.push(`${rel}:${text.slice(0, match.index).split(/\r?\n/).length}: unsupported Cloud iPhone command ${match[0]}.`);
    }
    CMD_RE.lastIndex = 0;
    for (const match of text.matchAll(CMD_RE)) {
      const group = match[1];
      const verb = match[2];
      if (PROSE_AFTER_COMMAND.has(verb)) continue;
      const valid = group === "apple" ? appleVerbs : expoVerbs;
      if (!valid.has(verb)) {
        const lineNumber = text.slice(0, match.index ?? 0).split(/\r?\n/).length;
        errors.push(
          `${rel}:${lineNumber}: unknown CLI verb \`daex ${group} ${verb}\` (not defined in ${ADE_CLI_REL} / ${ADE_CLI_CLOUD_IPHONE_REL}).`,
        );
      }
    }
  }
  // Positive coverage matters too. A command deleted from all seven guides
  // would otherwise pass the unknown-verb check. Check the packaged help the
  // offline agent actually sees, including the verbs routed by helper modules.
  const digestPath = path.join(root, ADE_CLI_HELP_REL);
  const planPath = path.join(root, "apps/desktop/src/shared/applePlan.ts");
  if (fs.existsSync(digestPath) && fileExistsCached(planPath, cache)) {
    const digest = fs.readFileSync(digestPath, "utf8");
    const intents = /MOBILE_PLAN_INTENTS\s*=\s*\[([^\]]+)\]/.exec(readFileFromCacheOrDisk(planPath, cache))?.[1]?.match(/[a-z-]+/g) ?? [];
    const routes = intents.join("|");
    const skillCommands = {
      "daex-apple/SKILL.md": ["apple plan", "apple scaffold", "apple release", "apple release --machine cloud",
        "apple devices --physical", "apple run --on my-iphone", "apple share --dry-run", "apple share revoke", "apple share crashes", "expo preview --phone"],
      "daex-apple/references/cloud-iphone.md": ["apple extend", "apple network", "apple a11y-audit", "apple a11y-settings",
        "apple device-state", "apple control storekit", "apple tunnel", "apple screenshot --machine cloud"],
      "daex-expo/SKILL.md": ["expo init", "expo skills", "expo preview --phone", "apple plan"],
      "daex-asc/SKILL.md": ["apple plan ship", "apple release --machine cloud"],
      "daex-cloud/SKILL.md": ["apple plan"],
      "daex-computer-use/SKILL.md": ["apple screenshot --machine cloud", "apple record start --machine cloud"],
      "daex-proof-artifacts/SKILL.md": ["apple screenshot --machine cloud", "apple record stop --machine cloud"],
    };
    for (const [guide, commands] of Object.entries(skillCommands)) {
      const file = path.join(skillsRoot, guide);
      const rawGuide = skillTextByAbs.get(file) ?? (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
      const body = rawGuide ? rawGuide.replace(/\s+/g, " ") : "";
      for (const command of commands) {
        if (!body.includes(command)) errors.push(`${guide}: missing ${command} guidance.`);
        // The plan synopsis lists every intent. All other examples must
        // name the complete command (including cloud target and subverb).
        const example = command === "apple plan ship" ? "apple plan" : command;
        const escaped = example.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (!new RegExp(`daex ${escaped}(?=\\s|$)`).test(digest)) errors.push(`${ADE_CLI_HELP_REL}: missing ${example}.`);
      }
      if (guide === "daex-cloud/SKILL.md" && (!routes || !body.includes(`apple plan <${routes}>`))) {
        errors.push(`${guide}: list every plan intent (${routes}).`);
      }
    }
    for (const command of [`apple plan <${routes}>`, "apple share --dry-run", "apple share revoke", "apple share crashes",
      "apple devices --physical", "apple run --on my-iphone", "expo preview --phone"]) {
      if (!digest.includes(`daex ${command}`)) errors.push(`${ADE_CLI_HELP_REL}: missing ${command}.`);
    }
    const appleHelp = path.join(path.dirname(path.join(root, ADE_CLI_REL)), "help/appleHelp.ts");
    if (fileExistsCached(appleHelp, cache) && /\bdaex\s+--socket\b/.test(readFileFromCacheOrDisk(appleHelp, cache))) {
      errors.push("Apple help must use the active CLI without --socket.");
    }
  }

  return errors;
}

const SETTINGS_FILES = String.raw`(?:local(?:\.secret)?\.yaml|ade\.yaml|new-lane-settings\.json|project-record\.json|automation-rules\.state\.json|(?:secrets(?:\/|"\s*,\s*"))?lane-template-secrets\.json)`;
// `path.join(adeDir, "local.yaml")`, `".ade/local.yaml"` and `${root}/.daex/local.yaml`.
const SETTINGS_IN_PROJECT_FOLDER = new RegExp(
  String.raw`(?:adeDir|AdeDir\([^()]*\)|"\.(?:ade|daex)")\s*,\s*"${SETTINGS_FILES}"|(?:"[^"\n]*|\}\/)\.(?:ade|daex)\/${SETTINGS_FILES}["\x60]`, "g");

/** A project's settings are in DAEX's home (`projectHome.ts`). A reader of the project folder would take them from a repository. */
export function checkNoSettingsFromProjectFolder(root = DEFAULT_ROOT, { cache = null } = {}) {
  const errors = [];
  for (const rel of ["apps/desktop/src/main", "apps/ade-cli/src"]) {
    const srcDir = path.join(root, rel);
    if (!fs.existsSync(srcDir)) continue;
    for (const { file, text } of readSources(srcDir, cache)) {
      // Every match of SETTINGS_IN_PROJECT_FOLDER contains `.yaml`/`.json` AND
      // one of `.ade`, `.daex`, `adeDir`, or `AdeDir`.
      if (!text.includes(".yaml") && !text.includes(".json")) continue;
      if (!text.includes(".ade") && !text.includes(".daex") && !text.includes("adeDir") && !text.includes("AdeDir")) continue;
      for (const match of text.matchAll(SETTINGS_IN_PROJECT_FOLDER)) {
        const line = text.slice(0, match.index).split("\n").length;
        errors.push(`${path.relative(root, file).split(path.sep).join("/")}:${line}: read a project's settings from \`openLocalProjectHome\` or \`findProjectHome\` (projectHome.ts), never from the project folder.`);
      }
    }
  }
  return errors;
}

const RENDERER_SRC_REL = "apps/desktop/src/renderer";
const FOUNDATION_CSS_REL = "apps/desktop/src/renderer/styles/foundation.css";
// The whole class token, variant prefixes included (`focus:placeholder:text-x`).
const PLACEHOLDER_UTILITY = /[\w:-]*placeholder:text-[^\s"'`}]+/g;

/**
 * Per-run cache scoped to a single `runRepoInvariantsCheck` invocation (and
 * optionally pre-populated by `prewarmFileCachesAsync`). Standalone calls to
 * exported check functions pass no cache and always read fresh from disk.
 */
function createRunCache() {
  return {
    sourceCache: new Map(),
    fileTextCache: new Map(),
    iosSourcesCache: new Map(),
  };
}

function readFileFromCacheOrDisk(file, cache = null) {
  const cached = cache?.fileTextCache.get(file);
  if (cached !== undefined) return cached;
  return fs.readFileSync(file, "utf8");
}

function fileExistsCached(file, cache = null) {
  return Boolean(cache?.fileTextCache.has(file)) || fs.existsSync(file);
}

const isSourceEntry = (entry) => /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name);

function readSources(srcDir, cache = null) {
  let sources = cache?.sourceCache.get(srcDir);
  if (!sources) {
    sources = listSources(srcDir).map((file) => {
      const text = readFileFromCacheOrDisk(file, cache);
      cache?.fileTextCache.set(file, text);
      return { file, text };
    });
    cache?.sourceCache.set(srcDir, sources);
  }
  return sources;
}

function listSources(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listSources(full, out);
    else if (isSourceEntry(entry)) out.push(full);
  }
  return out;
}

export function checkLightPlaceholderList(root = DEFAULT_ROOT, { cache = null } = {}) {
  const cssPath = path.join(root, FOUNDATION_CSS_REL);
  const srcDir = path.join(root, RENDERER_SRC_REL);
  if (!fs.existsSync(cssPath) || !fs.existsSync(srcDir)) return [];
  const listed = new Set(
    [...fs.readFileSync(cssPath, "utf8").matchAll(/\.((?:\\.|[\w-])*placeholder\\:text-(?:\\.|[\w-])+)/g)].map((m) => m[1].replace(/\\/g, "")),
  );
  const missing = new Set();
  for (const { text } of readSources(srcDir, cache)) {
    // Every match contains this literal, so files without it cannot match.
    if (!text.includes("placeholder:text-")) continue;
    for (const match of text.matchAll(PLACEHOLDER_UTILITY)) {
      if (!listed.has(match[0])) missing.add(match[0]);
    }
  }
  return [...missing].sort().map(
    (cls) => `${FOUNDATION_CSS_REL}: add \`${cls}\` to the light-theme placeholder rule (both :is() lists).`,
  );
}

const DESKTOP_SRC_REL = "apps/desktop/src";
/** The boot shim runs before `__daexBoot` exists; the other file defines the two wrappers. */
const BARE_APP_VERSION_ALLOWED = new Set([
  "apps/desktop/src/main/bootShimEntry.ts",
  "apps/desktop/src/main/services/updates/effectiveAppVersion.ts",
]);
const APP_GET_VERSION = /\bapp\s*(?:\?\.|\.)\s*getVersion\b/g;
// What may stand directly before a read: the wrapper's open paren, then
// optionally a `typeof app?.getVersion === "function"` guard.
const APP_VERSION_WRAPPER = /\b(?:effective|shell)AppVersion\s*\(\s*(?:typeof\s+(?:app\??\.getVersion\s*===\s*["']function["']\s*\?\s*)?)?$/;

/**
 * `app.getVersion()` is the version of the `.app` / `ADE.exe` on disk. A fast
 * layer update does not change it, so a bare read reports the old version.
 */
export function checkAppVersionReads(root = DEFAULT_ROOT, { cache = null } = {}) {
  const srcDir = path.join(root, DESKTOP_SRC_REL);
  if (!fs.existsSync(srcDir)) return [];
  const errors = [];
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const { file, text } of readSources(path.join(srcDir, entry.name), cache)) {
      // Every match of APP_GET_VERSION contains the literal token `getVersion`.
      if (!text.includes("getVersion") || text.search(APP_GET_VERSION) < 0) continue;
      const rel = path.relative(root, file).replaceAll(path.sep, "/");
      if (BARE_APP_VERSION_ALLOWED.has(rel)) continue;
      const code = withoutComments(text);
      const withoutText = withoutComments(text, { blankText: true });
      for (const match of code.matchAll(APP_GET_VERSION)) {
        if (APP_VERSION_WRAPPER.test(code.slice(Math.max(0, match.index - 200), match.index))) continue;
        const lineStart = code.lastIndexOf("\n", match.index) + 1;
        // A mention in text is not a read. The walker can lose its place at a
        // regex after `)`, so a quote must also open on this line.
        if (withoutText[match.index] === " " && /["'`]/.test(code.slice(lineStart, match.index))) continue;
        const line = code.slice(lineStart).split("\n", 1)[0].trim();
        errors.push(
          `${rel}: \`${line}\` reads a bare app.getVersion(). Use effectiveAppVersion(app.getVersion()) for the version that runs, ` +
            "or shellAppVersion(app.getVersion()) for the installed shell binary.",
        );
      }
    }
  }
  return errors;
}

const ACCOUNT_ADDRESS_REL = "apps/ade-cli/src/services/account/sharedAccountAuthService.ts";
/** Each of these reads the environment itself and checks the address the same way. */
const ACCOUNT_ADDRESS_READERS = new Set([
  ACCOUNT_ADDRESS_REL,
  "apps/ade-cli/src/services/account/accountAuthService.ts",
  "apps/ade-cli/src/services/account/accountMachineDirectoryService.ts",
  "apps/desktop/src/main/services/diagnostics/autoDiagnosticsService.ts",
  "apps/desktop/src/main/services/usage/usageResearchUploader.ts",
]);

const ACCOUNT_ADDRESS_ENV_RE = /\benv\??\.(?:ADE_ACCOUNT_DIRECTORY_URL|CLERK_(?:ISSUER|OAUTH_CLIENT_ID|JWKS_URL))\b/;

/** A client asks `getSharedAccountDirectoryBaseUrl()` where to send the account token; it never works it out. */
export function checkAccountAddressSource(root = DEFAULT_ROOT, { cache = null } = {}) {
  const errors = [];
  for (const top of ["apps/ade-cli/src", "apps/desktop/src/main"]) {
    if (!fs.existsSync(path.join(root, top))) continue;
    for (const { file, text } of readSources(path.join(root, top), cache)) {
      const rel = path.relative(root, file).replaceAll(path.sep, "/");
      if (rel === ACCOUNT_ADDRESS_REL && /project(?:Root|Secret)/i.test(withoutComments(text))) {
        errors.push(`${rel}: the account server's address must not depend on a project (found projectRoot or projectSecret).`);
      }
      if (ACCOUNT_ADDRESS_READERS.has(rel)) continue;
      // Strict superset pre-filter: every match ends with ADE_ACCOUNT_DIRECTORY_URL
      // or CLERK_*. Bypass whenever `/*` is present because `withoutComments`
      // deletes block comments without inserting whitespace.
      if (!text.includes("ADE_ACCOUNT_DIRECTORY_URL") && !text.includes("CLERK_") && !text.includes("/*")) continue;
      if (ACCOUNT_ADDRESS_ENV_RE.test(withoutComments(text))) {
        errors.push(`${rel}: reads the account server's address itself. Use getSharedAccountDirectoryBaseUrl().`);
      }
    }
  }
  return errors;
}

const COPILOT_WORKER_REL = "apps/desktop/src/main/services/chat/copilotSdkWorker.ts";

/** The Copilot worker names where MCP sign-ins go; the SDK's own default is a folder on disk. */
export function checkCopilotMcpSignInsInMemory(root = DEFAULT_ROOT, { cache = null } = {}) {
  const file = path.join(root, COPILOT_WORKER_REL);
  if (!fileExistsCached(file, cache)) return [];
  return /\boauthTokenStorage:\s*"in-memory"/.test(withoutComments(readFileFromCacheOrDisk(file, cache)))
    ? []
    : [`${COPILOT_WORKER_REL}: the session's \`mcp\` options must set oauthTokenStorage: "in-memory".`];
}

/** Each bundler config's `__ADE_DEV_HARNESS__`: on for the dev launcher's build and the dev server, off everywhere else. */
const DEV_HARNESS_DEFINES = [
  ["apps/desktop/tsup.config.ts", "JSON.stringify(Boolean(devMainReadyMarker) && !releaseBuild)"],
  ["apps/desktop/vite.config.ts", 'JSON.stringify(command === "serve" && mode !== "demo")'],
  ["apps/desktop/vite.webclient.config.ts", '"false"'],
];
const DEV_HARNESS_GUARD = 'typeof __ADE_DEV_HARNESS__ === "boolean" && __ADE_DEV_HARNESS__';
/** Every way a condition may go on after the guard: how main, the boot shim, the preload and a page each know the mode is on. */
const DEV_HARNESS_CONDITION = new RegExp([
  '!app.isPackaged && process.env.ADE_DEV_HARNESS === "1"',
  // The boot shim asks before `DAEX_*` names are folded into `ADE_*`.
  '!app.isPackaged && (process.env.ADE_DEV_HARNESS === "1" || process.env.DAEX_DEV_HARNESS === "1")',
  "devHarnessActive",
  "process.argv.includes(DEV_HARNESS_ARGV)",
  "window.ade?.app?.devHarness",
].map((rest) => `${DEV_HARNESS_GUARD} && ${rest}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll(" ", "\\s+")).join("|"), "g");
/** Any name of the mode: the build flag, both variables, the argument, and what the app calls it. */
const DEV_HARNESS_NAME = /DEV_HARNESS|[dD]evHarness/;
/** The only places a name may stand outside a guarded branch. None of them does anything by itself. */
const DEV_HARNESS_DECLARATIONS = [
  /declare const __ADE_DEV_HARNESS__: boolean \| undefined;/g,
  /let devHarnessActive = false;/g,
  /export const DEV_HARNESS_ARGV = "--ade-dev-harness=__ADE_DEV_HARNESS_ACTIVE__";/g,
  /\bdevHarness\?: boolean;/g,
  // An import, under its own name.
  /(?<=\bimport\s*\{[^{}]*)\bDEV_HARNESS_ARGV\b(?=\s*[,}])/g,
];

/** The index after the bracket that closes the one at `open`. `shape` is code with its text blanked. */
function afterClosing(shape, open) {
  let depth = 0;
  for (let i = open; i < shape.length; i += 1) {
    if ("([{".includes(shape[i])) depth += 1;
    else if (")]}".includes(shape[i]) && (depth -= 1) === 0) return i + 1;
  }
  return shape.length;
}

/** The index of the first of `marks` at or after `from` that is in no bracket opened since. */
function indexOutsideBrackets(shape, marks, from) {
  for (let i = from; i < shape.length; i += 1) {
    if (marks.includes(shape[i])) return i;
    if ("([{".includes(shape[i])) i = afterClosing(shape, i) - 1;
  }
  return shape.length;
}

/**
 * `text` without the code a bundler drops when `__ADE_DEV_HARNESS__` is false:
 * what an `if (<guard>)` or a `(<guard> ? … : …)` runs when it holds, and a
 * `!(<guard>)`. The guard has to be the whole condition: with an `||` after it,
 * or in a name, the code stays in the build. An `else` stays too.
 */
function withoutDroppedHarnessCode(text) {
  const code = withoutComments(text);
  const shape = withoutComments(text, { blankText: true });
  const kept = [];
  let from = 0;
  const drop = (start, end) => {
    if (start < from) return;
    kept.push(code.slice(from, start));
    from = end;
  };
  const logger = code.search(/(?<!\bexport\s+)\bfunction logDevHarness\(/);
  const dropLogger = () => {
    // Main's own logger for the mode: a function nothing calls is dropped, and any call counts here.
    if (logger >= 0) drop(logger, afterClosing(shape, shape.indexOf("{", afterClosing(shape, shape.indexOf("(", logger)))));
  };
  let loggerDropped = false;
  for (const match of code.matchAll(DEV_HARNESS_CONDITION)) {
    const start = match.index;
    if (!loggerDropped && logger < start) {
      dropLogger();
      loggerDropped = true;
    }
    const before = code.slice(Math.max(0, start - 20), start);
    const next = start + match[0].length + code.slice(start + match[0].length).search(/\S|$/);
    if (code[next] === ")" && /\bif\s*\(\s*$/.test(before)) {
      const branch = next + 1 + code.slice(next + 1).search(/\S|$/);
      drop(start, code[branch] === "{" ? afterClosing(shape, branch) : indexOutsideBrackets(shape, ";\n", branch) + 1);
    } else if (code[next] === ")" && /!\(\s*$/.test(before)) {
      drop(start, next);
    } else if (code[next] === "?" && /\(\s*$/.test(before)) {
      drop(start, indexOutsideBrackets(shape, ":", next + 1));
    }
  }
  if (!loggerDropped) dropLogger();
  kept.push(code.slice(from));
  return kept.join("");
}

/**
 * The harness skips the sign-in screen, so its code must not reach a person.
 * A bundler drops a branch only when the guard is written in the condition
 * itself, so every name of the mode has to be in such a branch.
 */
export function checkDevHarnessGuards(root = DEFAULT_ROOT, { cache = null } = {}) {
  const errors = [];
  for (const [rel, value] of DEV_HARNESS_DEFINES) {
    const file = path.join(root, rel);
    if (!fileExistsCached(file, cache)) continue;
    const config = withoutComments(readFileFromCacheOrDisk(file, cache));
    // Once: a second one, further down, would win.
    if (!config.includes(`__ADE_DEV_HARNESS__: ${value},`) || config.split("__ADE_DEV_HARNESS__").length !== 2) {
      errors.push(`${rel}: must define \`__ADE_DEV_HARNESS__: ${value}\`, once, or a shipped build can hold the --harness mode.`);
    }
  }
  for (const top of ["main", "preload", "renderer", "shared"]) {
    const dir = path.join(root, "apps/desktop/src", top);
    if (!fs.existsSync(dir)) continue;
    for (const { file, text } of readSources(dir, cache)) {
      if (!DEV_HARNESS_NAME.test(text)) continue;
      const left = DEV_HARNESS_DECLARATIONS.reduce((code, allowed) => code.replace(allowed, ""), withoutDroppedHarnessCode(text));
      const found = left.split("\n").find((line) => DEV_HARNESS_NAME.test(line));
      if (found === undefined) continue;
      errors.push(
        `${path.relative(root, file).replaceAll(path.sep, "/")}: \`${found.trim().slice(0, 120)}\` can put the --harness mode in a shipped build. `
          + `Write \`${DEV_HARNESS_GUARD}\` out as the start of an \`if (…)\`, \`(… ? … : …)\` or \`!(…)\` condition, followed by \`&&\` and one of the forms in DEV_HARNESS_CONDITION, and nothing else.`,
      );
    }
  }
  return errors;
}

const CODE_FILE_RE = /\.[cm]?[jt]sx?$/;
const BRAIN_CREDENTIAL_SERVICE_RELS = [
  "apps/ade-cli/src/headlessLinearServices.ts",
  "apps/ade-cli/src/services/linear/headlessLinearCredentialService.ts",
];
// A static import, or an `import("…")`, `require("…")` or `createRequire(…)("…")` call. `import type`, `import { type Name }`, `typeof import("…")` and `import("…").Name` are types.
const RUNTIME_IMPORT_RE = /(?:^|;)\s*(?:import|export)\s+(?!type\b|\{\s*(?:type\s+[\w$]+(?:\s+as\s+[\w$]+)?\s*(?:,\s*|(?=\})))+\})(?:(?:[\w$]+\s*,?\s*)?(?:\*(?:\s*as\s+[\w$]+)?|\{[^{}"'`;]*\})?\s*from\s*)?["']([^"']+)["']|\b(?:require|createRequire\([^()]*\))\(\s*["'`]([^"'`]+)["'`]|(?<!\btypeof\s+)\bimport\(\s*["'`]([^"'`]+)["'`]\s*(?:,|\)(?!\s*\.\s*(?!(?:then|catch|finally)\b)\w))/gm;

const IMPORT_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts", ".json"];
const CSS_IMPORT_RE = /@(?:import|config|plugin)\s+["']([^"']+)["']/g;

/** The specifiers that `file` imports at runtime, each with the file it names in this repository. */
function runtimeImports(file, cache = null) {
  const css = file.endsWith(".css");
  if (!css && !CODE_FILE_RE.test(file)) return [];
  const source = readFileFromCacheOrDisk(file, cache);
  const imports = [...withoutComments(source).matchAll(css ? CSS_IMPORT_RE : RUNTIME_IMPORT_RE)];
  if (imports.length === 0) return [];
  const code = withoutComments(source, { blankText: true });
  // Text in a string or a template that looks like an import is blank in `code`.
  return imports.filter((match) => code[match.index + match[0].search(/\S/)] !== " ").map(([, fixed, required, called]) => {
    const specifier = fixed ?? required ?? called;
    if (!specifier.startsWith(".")) return { specifier };
    const base = path.resolve(path.dirname(file), specifier.replace(/\?.*$/, ""));
    const target = [
      ...IMPORT_EXTENSIONS.map((ext) => base + ext),
      ...IMPORT_EXTENSIONS.map((ext) => path.join(base, `index${ext}`)),
      ...(path.extname(base) ? [base, base.replace(/\.([cm]?)js$/, ".$1ts"), base.replace(/\.js$/, ".tsx")] : []),
    ].find((candidate) => fileExistsCached(candidate, cache));
    return { specifier, target };
  });
}

/**
 * The desktop's GitHub and Linear code runs in the brain too. The desktop gives
 * it `safeStorage` from a file that the brain never imports.
 */
export function checkBrainServicesWithoutElectron(root = DEFAULT_ROOT, { cache = null } = {}) {
  const errors = [];
  const importedBy = new Map();
  const queue = BRAIN_CREDENTIAL_SERVICE_RELS
    .map((rel) => path.join(root, rel))
    .filter((file) => fileExistsCached(file, cache))
    .map((file) => [file, null]);
  while (queue.length > 0) {
    const [file, importer] = queue.pop();
    if (importedBy.has(file)) continue;
    importedBy.set(file, importer);
    for (const { specifier, target } of runtimeImports(file, cache)) {
      if (/^electron(?:\/|$)/.test(specifier)) {
        const chain = [];
        for (let at = file; at; at = importedBy.get(at)) chain.push(path.relative(root, at).replaceAll(path.sep, "/"));
        errors.push(`${chain.join(" <- ")}: the brain loads this import of electron. Use "import type", or give it the value from a desktop-only file.`);
      }
      if (target && CODE_FILE_RE.test(target)) queue.push([target, file]);
    }
  }
  return errors;
}

const WORKER_OPTIONS_REL = "apps/desktop/vite.workerOptions.ts";
const RENDERER_VITE_CONFIGS_REL = ["apps/desktop/vite.config.ts", "apps/desktop/vite.webclient.config.ts"];
const STRICT_WORKER_OUTPUT_RE = /\brolldownOptions:\s*\{\s*output:\s*\{[^}]*\bstrict:\s*true\b/;
const PAPAPARSE_WORKER_RE = /["']?\bworker["']?\s*:\s*true\b/;
const WORKER_ERRORS_HELPER_REL = "apps/desktop/src/renderer/lib/workerErrors.ts";
const RENDERER_WORKER_CREATION_RE = /["'][^"'\n]+\?(?:shared)?worker(?:&[^"'\n]*)?["']|\bnew\s+(?:(?:window|globalThis)\.)?(?:Shared)?Worker\s*\(/;
const WORKER_ERROR_HELPER_CALL_RE = /\battachWorkerErrorHandlers\s*\(/;
const WORKER_ERROR_LISTENER_RE = /\.onerror\s*=|\.addEventListener\(\s*["']error["']/;
const WORKER_MESSAGE_ERROR_LISTENER_RE = /\.onmessageerror\s*=|\.addEventListener\(\s*["']messageerror["']/;
const WORKER_PREVENT_DEFAULT_RE = /\.preventDefault\(\s*\)/;

// The characters `withoutComments` stops a plain-code run at; `lastIndex` is
// set immediately before each `exec`, so the nested walk never reads it stale.
const CODE_DELIMITER = /["'`/{}]/g;
// A `/` starts a regex literal, not a division, after one of these.
const BEFORE_REGEX = /(?:^|[(,=:[!&|?{;+]|=>|\b(?:return|case|typeof))\s*$/;
const REGEX_LITERAL = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/y;

/**
 * Source with its comments removed, so a commented-out setting never counts
 * as set. String literals are kept whole: a `//` inside one is not a comment.
 * A template's `${…}` is code again, so its comments go too. A regex literal
 * is kept whole, except after a `)` or `}`, where a `/` counts as a division.
 * Swift files go through it too: a quote nested in a Swift `\(…)` can misread
 * the rest of that line, which no check here depends on. `blankText` writes
 * spaces for the text of string, template and regex literals; every other
 * position stays the same.
 */
function withoutComments(text, { blankText = false } = {}) {
  const out = [];
  const literal = (value) => (blankText ? value.replace(/[^\n]/g, " ") : value);
  let i = 0;
  const regexAt = (start) => {
    if (!BEFORE_REGEX.test(text.slice(Math.max(0, start - 40), start))) return null;
    REGEX_LITERAL.lastIndex = start;
    return REGEX_LITERAL.exec(text)?.[0] ?? null;
  };
  // Code up to the `}` that closes a template's `${` (or the end).
  const code = (inSubstitution) => {
    let depth = 0;
    let regex = null;
    while (i < text.length) {
      const c = text[i];
      if (c === "}" && inSubstitution && depth === 0) return;
      if (c === '"' || c === "'") {
        let j = i + 1;
        // A quote string ends at its line.
        while (j < text.length && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
        out.push(literal(text.slice(i, j + 1)));
        i = j + 1;
      } else if (c === "`") {
        template();
      } else if (c === "/" && text[i + 1] === "/") {
        const end = text.indexOf("\n", i);
        i = end < 0 ? text.length : end;
      } else if (c === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        i = end < 0 ? text.length : end + 2;
      } else if (c === "/" && (regex = regexAt(i))) {
        out.push(literal(regex));
        i += regex.length;
      } else {
        if (c === "{") depth += 1;
        else if (c === "}") depth -= 1;
        CODE_DELIMITER.lastIndex = i + 1;
        const j = CODE_DELIMITER.exec(text)?.index ?? text.length;
        out.push(text.slice(i, j));
        i = j;
      }
    }
  };
  const template = () => {
    out.push("`");
    i += 1;
    while (i < text.length && text[i] !== "`") {
      if (text[i] === "\\") {
        out.push(literal(text.slice(i, i + 2)));
        i += 2;
      } else if (text[i] === "$" && text[i + 1] === "{") {
        out.push("${");
        i += 2;
        code(true);
        if (i < text.length) {
          out.push("}");
          i += 1;
        }
      } else {
        out.push(literal(text[i]));
        i += 1;
      }
    }
    if (i < text.length) {
      out.push("`");
      i += 1;
    }
  };
  code(false);
  return out.join("");
}

/**
 * Worker bundles must be built strict (`vite.workerOptions.ts` says why), and
 * papaparse's `worker: true` must not come back: both left the Files CSV
 * table waiting forever in packaged builds.
 */
export function checkStrictWorkerBundles(root = DEFAULT_ROOT, { cache = null } = {}) {
  const errors = [];
  const configs = RENDERER_VITE_CONFIGS_REL.filter((rel) => fs.existsSync(path.join(root, rel)));
  const optionsPath = path.join(root, WORKER_OPTIONS_REL);
  if (configs.length > 0 && (!fs.existsSync(optionsPath) || !STRICT_WORKER_OUTPUT_RE.test(withoutComments(fs.readFileSync(optionsPath, "utf8"))))) {
    errors.push(`${WORKER_OPTIONS_REL}: keep \`rolldownOptions: { output: { strict: true } }\` so worker bundles run in strict mode.`);
  }
  for (const rel of configs) {
    const full = path.join(root, rel);
    if (!/\bworker:\s*workerOptions\b/.test(withoutComments(fs.readFileSync(full, "utf8")))) {
      errors.push(`${rel}: build workers with \`worker: workerOptions\` from ./vite.workerOptions.`);
    }
  }
  const srcDir = path.join(root, RENDERER_SRC_REL);
  if (fs.existsSync(srcDir)) {
    for (const { file, text } of readSources(srcDir, cache)) {
      if (text.includes("papaparse") && PAPAPARSE_WORKER_RE.test(withoutComments(text))) {
        errors.push(`${path.relative(root, file).replace(/\\/g, "/")}: papaparse \`worker: true\` hangs in packaged builds; use files/v2/viewers/csvParse.ts.`);
      }
    }
  }
  return errors;
}

/**
 * Every renderer module that instantiates a Web Worker (`?worker` or `new Worker`)
 * must wire it through `attachWorkerErrorHandlers` (`renderer/lib/workerErrors.ts`),
 * which attaches `error` (with `event.preventDefault()`) and `messageerror`
 * listeners so handled worker failures never bubble to `window.onerror` as
 * opaque uncaught Sentry errors (ADE-DESKTOP-KJ).
 */
export function checkRendererWorkerErrorHandlers(root = DEFAULT_ROOT, { cache = null } = {}) {
  const srcDir = path.join(root, RENDERER_SRC_REL);
  if (!fs.existsSync(srcDir)) return [];
  const errors = [];
  const helperPath = path.join(root, WORKER_ERRORS_HELPER_REL);
  if (!fileExistsCached(helperPath, cache)) {
    errors.push(`${WORKER_ERRORS_HELPER_REL}: missing canonical \`attachWorkerErrorHandlers\` helper.`);
  } else {
    const helperCode = withoutComments(readFileFromCacheOrDisk(helperPath, cache));
    if (
      !WORKER_ERROR_LISTENER_RE.test(helperCode)
      || !WORKER_MESSAGE_ERROR_LISTENER_RE.test(helperCode)
      || !WORKER_PREVENT_DEFAULT_RE.test(helperCode)
    ) {
      errors.push(`${WORKER_ERRORS_HELPER_REL}: \`attachWorkerErrorHandlers\` must wire \`error\` (with \`event.preventDefault()\`) and \`messageerror\`.`);
    }
  }
  for (const { file, text } of readSources(srcDir, cache)) {
    if (/(?:\.worker\.tsx?|\.d\.ts)$/.test(file)) continue;
    const rel = path.relative(root, file).replace(/\\/g, "/");
    if (rel === WORKER_ERRORS_HELPER_REL) continue;
    // Strict superset pre-filter: matches `?worker`/`?sharedworker` or `Worker`.
    // Bypass whenever `/*` is present because `withoutComments` deletes block
    // comments without inserting whitespace.
    if (!text.includes("Worker") && !text.includes("?worker") && !text.includes("?sharedworker") && !text.includes("/*")) continue;
    const code = withoutComments(text);
    if (!RENDERER_WORKER_CREATION_RE.test(code)) continue;
    if (!WORKER_ERROR_HELPER_CALL_RE.test(code)) {
      errors.push(`${rel}: Web Worker creation must wire error handling through \`attachWorkerErrorHandlers\` from renderer/lib/workerErrors.ts.`);
    }
  }
  return errors;
}

const SYNC_FILE_BLOB_ENDS = [
  { rel: "apps/ade-cli/src/services/sync/syncFileRequests.ts", fn: "fileContentToBlob" },
  { rel: "apps/desktop/src/renderer/webclient/adapter/infra/fileBlob.ts", fn: "fileContentFromBlob" },
];
// `textDecoding` keeps a non-UTF-8 file read-only (a save would rewrite its
// bytes as UTF-8); `modifiedAtMs` lets a reload notice a same-size rewrite.
const SYNC_FILE_BLOB_FIELDS = ["textDecoding", "modifiedAtMs"];

/** A file read over sync must keep the fields that guard saves and reloads, at both ends. */
export function checkSyncFileBlobFields(root = DEFAULT_ROOT) {
  const errors = [];
  for (const { rel, fn } of SYNC_FILE_BLOB_ENDS) {
    const full = path.join(root, rel);
    const text = fs.existsSync(full) ? withoutComments(fs.readFileSync(full, "utf8")) : "";
    if (!new RegExp(`\\bfunction ${fn}\\(`).test(text)) {
      errors.push(`${rel}: \`${fn}\` is missing; update SYNC_FILE_BLOB_ENDS in check-repo-invariants.mjs.`);
      continue;
    }
    for (const field of SYNC_FILE_BLOB_FIELDS) {
      if (!new RegExp(`\\b${field}\\b`).test(text)) errors.push(`${rel}: no longer mentions \`${field}\`; \`${fn}\` must carry it across sync.`);
    }
  }
  return errors;
}

/**
 * ci.yml must gate exactly the jobs ci-scope.mjs may skip, each by its own
 * name: a wrong name would skip a job for another job's reason.
 */
export function checkCiScopeGates(root = DEFAULT_ROOT) {
  const file = path.join(root, ".github/workflows/ci.yml");
  if (!fs.existsSync(file)) return [];
  const gate = /^ {2}([\w-]+):\r?\n {4}needs: (?:scope|\[scope, [\w-]+\])\r?\n {4}if: \$\{\{ !contains\(fromJSON\(needs\.scope\.outputs\.skip\), '([\w-]+)'\) \}\}\r?$/gm;
  const gated = new Map([...fs.readFileSync(file, "utf8").matchAll(gate)].map(([, job, name]) => [job, name]));
  const skippable = new Set([...Object.keys(JOBS), ...Object.keys(SUITES)]);
  return [...new Set([...gated.keys(), ...skippable])]
    .filter((job) => !skippable.has(job) || gated.get(job) !== job)
    .map((job) => `.github/workflows/ci.yml: job \`${job}\` must wait for scope and skip by its own name, and be listed in scripts/ci/ci-scope.mjs.`);
}

const WHATS_NEW_CATALOGUE_REL = "apps/desktop/src/renderer/components/announcements/announcementPages.ts";
const WHATS_NEW_IDS_REL = "apps/desktop/src/shared/types/productAnalytics.ts";
const WHATS_NEW_IOS_REL = "apps/ios/ADE/App/WhatsNew.swift";
const IOS_ASSETS_REL = "apps/ios/ADE/Assets.xcassets";

/** A "What's new" page added on one side is added on the other, with its picture. */
export function checkWhatsNewPagesMatch(root = DEFAULT_ROOT) {
  const read = (rel) => (fs.existsSync(path.join(root, rel)) ? fs.readFileSync(path.join(root, rel), "utf8") : null);
  const desktop = read(WHATS_NEW_IDS_REL);
  const phone = read(WHATS_NEW_IOS_REL);
  if (desktop === null || phone === null) return [];
  const list = /WHATS_NEW_CATALOGUE_PAGE_IDS = \[([^\]]*)\]/.exec(desktop)?.[1] ?? "";
  const desktopIds = [...list.matchAll(/"([\w-]+)"/g)].map(([, id]) => id);
  const phoneIds = [...phone.matchAll(/^\s*id: "([\w-]+)", title:/gm)].map(([, id]) => id);
  const errors = [];
  if (desktopIds.length === 0 || desktopIds.join() !== phoneIds.join()) {
    errors.push(`${WHATS_NEW_IOS_REL}: its pages must be WHATS_NEW_CATALOGUE_PAGE_IDS (${WHATS_NEW_IDS_REL}), in that order.`);
  }
  // The window itself reads the catalogue, not the id list.
  const catalogue = read(WHATS_NEW_CATALOGUE_REL);
  const shownIds = catalogue === null ? desktopIds : [...catalogue.matchAll(/^ {4}id: "([\w-]+)",/gm)].map(([, id]) => id);
  if (desktopIds.join() !== shownIds.join()) {
    errors.push(`${WHATS_NEW_CATALOGUE_REL}: its pages must be WHATS_NEW_CATALOGUE_PAGE_IDS (${WHATS_NEW_IDS_REL}), in that order.`);
  }
  for (const [, picture] of phone.matchAll(/\.(?:phone|window)\("(\w+)"/g)) {
    if (!fs.existsSync(path.join(root, IOS_ASSETS_REL, `${picture}.imageset`, `${picture}.jpg`))) {
      errors.push(`${WHATS_NEW_IOS_REL}: picture ${picture} is not in ${IOS_ASSETS_REL}.`);
    }
  }
  return errors;
}

const DEVICE_KEY_REFUSAL_IOS_REL = "apps/ios/ADE/Services/SyncService.swift";
const DEVICE_KEY_REFUSAL_HOST_REL = "apps/ade-cli/src/services/sync/syncDpop.ts";
// Fixed here, not read from the app: installed phones keep matching this text.
const DEVICE_KEY_REFUSAL_MARKER = "security key this machine has on record";

/**
 * The iPhone tells a security key mismatch from other refusals by the host's
 * text (the code is the shared `auth_failed`), then takes a new device id. If
 * the text drifts, a phone set up from another one can never connect again.
 */
export function checkDeviceKeyRefusalText(root = DEFAULT_ROOT) {
  const read = (rel) => {
    const full = path.join(root, rel);
    return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : "";
  };
  const errors = [];
  if (!read(DEVICE_KEY_REFUSAL_IOS_REL).includes(`let syncDeviceKeyRefusalMarker = "${DEVICE_KEY_REFUSAL_MARKER}"`)) {
    errors.push(`${DEVICE_KEY_REFUSAL_IOS_REL}: \`syncDeviceKeyRefusalMarker\` is no longer "${DEVICE_KEY_REFUSAL_MARKER}", the text every host sends.`);
  }
  if (!read(DEVICE_KEY_REFUSAL_HOST_REL).split("function syncDpopFailureMessage(")[1]?.includes(DEVICE_KEY_REFUSAL_MARKER)) {
    errors.push(`${DEVICE_KEY_REFUSAL_HOST_REL}: \`syncDpopFailureMessage\` no longer says "${DEVICE_KEY_REFUSAL_MARKER}". Installed phones match that text, so keep it.`);
  }
  return errors;
}

const CLAUDE_SDK_VERSION_FALLBACK_REL = "apps/desktop/src/main/services/chat/agentChatService.ts";

/**
 * `resolveClaudeAgentSdkVersion` falls back to a written-out version when the
 * SDK's package.json can't be read. It names the SDK in telemetry, so it moves
 * with the desktop pin (it once trailed it by 59 releases).
 */
export function checkClaudeSdkVersionFallback(root = DEFAULT_ROOT) {
  const pkgPath = path.join(root, "apps/desktop/package.json");
  const srcPath = path.join(root, CLAUDE_SDK_VERSION_FALLBACK_REL);
  if (!fs.existsSync(pkgPath) || !fs.existsSync(srcPath)) return [];
  const pin = JSON.parse(fs.readFileSync(pkgPath, "utf8")).dependencies?.["@anthropic-ai/claude-agent-sdk"];
  const body = fs.readFileSync(srcPath, "utf8").split("function resolveClaudeAgentSdkVersion(")[1]?.split("\n}")[0] ?? "";
  const fallback = body.match(/return "([^"]+)";/)?.[1];
  if (!fallback) {
    return [`${CLAUDE_SDK_VERSION_FALLBACK_REL}: \`resolveClaudeAgentSdkVersion\` no longer returns a written-out version; update \`checkClaudeSdkVersionFallback\`.`];
  }
  if (!pin || fallback === pin) return [];
  return [`${CLAUDE_SDK_VERSION_FALLBACK_REL}: \`resolveClaudeAgentSdkVersion\` falls back to "${fallback}", but apps/desktop pins @anthropic-ai/claude-agent-sdk ${pin}.`];
}

const KV_DB_SCHEMA_FINGERPRINT_BUILD_REL = "scripts/build/kvDbSchemaFingerprint.ts";
const KV_DB_SCHEMA_FINGERPRINT_RUNTIME_REL = "apps/desktop/src/main/services/state/kvDbSchemaFingerprint.ts";
const KV_DB_DDL_IMPORT_RE = /\b(?:create\s+(?:unique\s+|virtual\s+|temp(?:orary)?\s+)?(?:table|index|view|trigger)|alter\s+table|drop\s+(?:table|index|view|trigger))\b/i;

/**
 * Ensures the automatic kvDb warm-open schema fingerprint cannot silently drift:
 * - Both desktop and ade-cli tsup configs must wire `kvDbSchemaFingerprintPlugin`.
 * - The build plugin and runtime module must list the exact same source files.
 * - Every relative non-type module imported by `kvDb.ts` that contains SQL DDL
 *   must be included in `KV_DB_SCHEMA_FINGERPRINT_FILES`.
 */
export function checkKvDbSchemaFingerprintCoverage(root = DEFAULT_ROOT) {
  const buildPath = path.join(root, KV_DB_SCHEMA_FINGERPRINT_BUILD_REL);
  const runtimePath = path.join(root, KV_DB_SCHEMA_FINGERPRINT_RUNTIME_REL);
  const kvDbPath = path.join(root, KV_DB_REL);
  if (!fs.existsSync(buildPath) || !fs.existsSync(runtimePath) || !fs.existsSync(kvDbPath)) return [];

  const errors = [];
  const buildSrc = fs.readFileSync(buildPath, "utf8");
  const runtimeSrc = fs.readFileSync(runtimePath, "utf8");

  const buildFilesMatch = buildSrc.match(/KV_DB_SCHEMA_FINGERPRINT_FILES\s*=\s*\[([\s\S]*?)\]\s*as\s+const/);
  const buildFiles = buildFilesMatch
    ? [...buildFilesMatch[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1])
    : [];
  const runtimeFiles = [...runtimeSrc.matchAll(/repoPath:\s*["']([^"']+)["']/g)].map((m) => m[1]);

  if (buildFiles.length === 0) {
    errors.push(`${KV_DB_SCHEMA_FINGERPRINT_BUILD_REL}: KV_DB_SCHEMA_FINGERPRINT_FILES is missing or empty.`);
    return errors;
  }
  if (JSON.stringify(buildFiles) !== JSON.stringify(runtimeFiles)) {
    errors.push(
      `${KV_DB_SCHEMA_FINGERPRINT_RUNTIME_REL}: KV_DB_SCHEMA_FINGERPRINT_ENTRIES (${JSON.stringify(runtimeFiles)}) ` +
      `must match KV_DB_SCHEMA_FINGERPRINT_FILES (${JSON.stringify(buildFiles)}) in ${KV_DB_SCHEMA_FINGERPRINT_BUILD_REL}.`,
    );
  }
  for (const rel of buildFiles) {
    if (!fs.existsSync(path.join(root, rel))) {
      errors.push(`${KV_DB_SCHEMA_FINGERPRINT_BUILD_REL}: listed file \`${rel}\` does not exist.`);
    }
  }
  for (const tsupRel of ["apps/desktop/tsup.config.ts", "apps/ade-cli/tsup.config.ts"]) {
    const tsupPath = path.join(root, tsupRel);
    if (!fs.existsSync(tsupPath)) continue;
    const tsupSrc = fs.readFileSync(tsupPath, "utf8");
    if (!tsupSrc.includes("kvDbSchemaFingerprintPlugin(")) {
      errors.push(`${tsupRel}: must wire kvDbSchemaFingerprintPlugin(...) so desktop and CLI share the exact kvDb fast-path stamp.`);
    }
  }

  const covered = new Set(buildFiles);
  const kvDbDir = path.dirname(kvDbPath);
  const kvDbSrc = fs.readFileSync(kvDbPath, "utf8");
  for (const match of kvDbSrc.matchAll(/^import\s+(?!type\b)[\s\S]*?\sfrom\s+["'](\.[^"']+)["']\s*;?/gm)) {
    const specifier = match[1];
    const resolvedBase = path.resolve(kvDbDir, specifier);
    const candidate = [`${resolvedBase}.ts`, `${resolvedBase}.mts`, path.join(resolvedBase, "index.ts")].find((p) =>
      fs.existsSync(p),
    );
    if (!candidate) continue;
    const rel = path.relative(root, candidate).replace(/\\/g, "/");
    if (rel === KV_DB_SCHEMA_FINGERPRINT_RUNTIME_REL || covered.has(rel)) continue;
    const importedSrc = fs.readFileSync(candidate, "utf8");
    if (KV_DB_DDL_IMPORT_RE.test(importedSrc)) {
      errors.push(
        `${KV_DB_REL} imports DDL-bearing module \`${rel}\`, which is missing from ` +
        `KV_DB_SCHEMA_FINGERPRINT_FILES in ${KV_DB_SCHEMA_FINGERPRINT_BUILD_REL} (and ${KV_DB_SCHEMA_FINGERPRINT_RUNTIME_REL}).`,
      );
    }
  }

  return errors;
}

const APPLE_PLAN_RUNTIME_REL = "apps/desktop/src/main/services/apple/applePlanRuntime.ts";
const ACTION_INPUT_CONTRACTS_REL = "apps/desktop/src/main/services/adeActions/actionInputContracts.ts";

/**
 * The brain refuses any input key an action's contract does not list in
 * `publicKeys`, so a user-only Apple plan action whose domain method requires
 * `writer` but whose contract omits it fails for every caller.
 */
export function checkApplePlanWriterPublicKeys(root = DEFAULT_ROOT) {
  const runtimePath = path.join(root, APPLE_PLAN_RUNTIME_REL);
  const contractsPath = path.join(root, ACTION_INPUT_CONTRACTS_REL);
  if (!fs.existsSync(runtimePath) || !fs.existsSync(contractsPath)) return [];
  const runtime = withoutComments(fs.readFileSync(runtimePath, "utf8"));
  const contracts = fs.readFileSync(contractsPath, "utf8");
  // Domain methods are `    name: (rawArgs?: unknown)…`; each runs to the next one.
  const heads = [...runtime.matchAll(/^ {4}(\w+): (?:async )?\(rawArgs\?: unknown\)/gm)];
  const writerActions = heads
    .filter((head, i) => runtime.slice(head.index, heads[i + 1]?.index ?? runtime.length).includes("requireValidHumanWriter("))
    .map((head) => head[1]);
  if (!writerActions.length) {
    return [`${APPLE_PLAN_RUNTIME_REL}: no domain method calls \`requireValidHumanWriter\`; update checkApplePlanWriterPublicKeys.`];
  }
  const start = contracts.indexOf("\n  ios_simulator: {");
  const next = start < 0 ? -1 : contracts.slice(start + 1).search(/\n {2}\w+: \{/);
  const section = start < 0 ? "" : withoutComments(contracts.slice(start, next < 0 ? contracts.length : start + 1 + next));
  const errors = [];
  for (const action of writerActions) {
    const at = section.search(new RegExp(`\\n {4}${action}: `));
    if (at < 0) continue;
    const rest = section.slice(at + 1);
    const end = rest.slice(1).search(/\n {4}\w+: /);
    const entry = end < 0 ? rest : rest.slice(0, end + 1);
    // `appleInput({ … })` derives publicKeys from its fields; an object entry lists them.
    const keys = entry.startsWith(`    ${action}: appleInput(`)
      ? /appleInput\(\{([^}]*)\}/.exec(entry)?.[1] ?? ""
      : /publicKeys:\s*\[([^\]]*)\]/.exec(entry)?.[1];
    if (keys !== undefined && !/["']writer\??["']/.test(keys)) {
      errors.push(`${ACTION_INPUT_CONTRACTS_REL}: ios_simulator.${action} must list "writer" in publicKeys (its domain method requires a human writer).`);
    }
  }
  return errors;
}

const IOS_APP_SOURCES_RELS = ["apps/ios/ADE", "apps/ios/ADEClip", "apps/ios/ADEWidgets"];
const isIosSourceEntry = (entry) => entry.name.endsWith(".swift") || entry.name.endsWith(".svg");

/** iOS `.swift` and `.svg` files under `IOS_APP_SOURCES_RELS`, cached per run when `cache` is passed. */
function readIosSources(root, cache = null) {
  let cached = cache?.iosSourcesCache.get(root);
  if (!cached) {
    const swift = [];
    const svg = [];
    const walk = (folder) => {
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const full = path.join(folder, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (isIosSourceEntry(entry)) {
          if (entry.name.endsWith(".swift")) swift.push({ file: full, text: null });
          else svg.push({ file: full, text: null });
        }
      }
    };
    for (const rel of IOS_APP_SOURCES_RELS) {
      const dir = path.join(root, rel);
      if (fs.existsSync(dir)) walk(dir);
    }
    cached = { swift, svg };
    cache?.iosSourcesCache.set(root, cached);
  }
  return cached;
}

/**
 * The iPhone app asks a question with `.alert` or a sheet, never
 * `.confirmationDialog`: iOS 26 draws one as a narrow see-through popover
 * pointing at nothing, with no Cancel, and long text in it is cut off.
 */
export function checkIosNoConfirmationDialogs(root = DEFAULT_ROOT, { cache = null } = {}) {
  return iosSourcesUsing(root, "confirmationDialog", /\bconfirmationDialog\s*\(/, cache)
    .map((file) => `${file}: use .alert (or a sheet for a list) instead of .confirmationDialog.`);
}

/**
 * SwiftUI can't watch one key with a dot in its name, and ours all have one:
 * every `UserDefaults` write then redraws every view with an `@AppStorage`,
 * hidden tabs too. `@SavedSetting` redraws a view for its own value only.
 */
export function checkIosNoAppStorage(root = DEFAULT_ROOT, { cache = null } = {}) {
  return iosSourcesUsing(root, "AppStorage", /\bAppStorage\b/, cache)
    .map((file) => `${file}: use @SavedSetting instead of @AppStorage.`);
}

function iosSourcesUsing(root, word, pattern, cache = null) {
  const files = [];
  for (const entry of readIosSources(root, cache).swift) {
    const text = (entry.text ??= readFileFromCacheOrDisk(entry.file, cache));
    if (text.includes(word) && pattern.test(withoutComments(text))) files.push(path.relative(root, entry.file));
  }
  return files;
}

/**
 * iOS draws part of an SVG wrong when three or more arcs share one command and
 * a flag touches what follows it ("a1 1 0 012-3 1 1 0 012-3 1 1 0 012-3").
 * One or two arcs are read right, and so is every form with the flags apart.
 * Browsers read them all, so nobody notices on desktop.
 */
export function checkIosSvgArcFlags(root = DEFAULT_ROOT, { cache = null } = {}) {
  const errors = [];
  const NUMBER = "[-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?";
  const SEP = "[\\s,]*";
  // One arc: radii, rotation, the two flags, the end point.
  const arc = new RegExp(
    `^${SEP}${NUMBER}${SEP}${NUMBER}${SEP}${NUMBER}${SEP}[01](?<gap>${SEP})[01](?=(?<next>.))${SEP}${NUMBER}${SEP}${NUMBER}`,
  );
  for (const entry of readIosSources(root, cache).svg) {
    const text = (entry.text ??= readFileFromCacheOrDisk(entry.file, cache));
    const squeezed = [...text.matchAll(/\sd="([^"]*)"/g)].some(([, d]) =>
      [...d.matchAll(/[aA]([^a-df-zA-DF-Z]*)/g)].some(([, args]) => {
        let arcs = 0;
        let touching = false;
        let rest = args;
        for (let hit = arc.exec(rest); hit; hit = arc.exec(rest)) {
          arcs += 1;
          // "0 1-3" is fine: the sign starts the next number.
          touching ||= !hit.groups.gap || /[\d.]/.test(hit.groups.next);
          rest = rest.slice(hit[0].length);
        }
        return arcs > 2 && touching;
      }));
    if (squeezed) {
      errors.push(`${path.relative(root, entry.file)}: put a space around each arc flag ("a4 4 0 0 1 2-3"); iOS draws chained arcs wrong without it.`);
    }
  }
  return errors;
}

const MACHINE_WIPE_DESKTOP_REL = "apps/desktop/src/shared/machineWipe.ts";
const MACHINE_WIPE_IOS_REL = "apps/ios/ADE/Views/Settings/SettingsMachinePage.swift";

/**
 * The "Sign out and wipe" question lists what goes and what stays. Desktop
 * (`MACHINE_WIPE_REMOVES` / `MACHINE_WIPE_KEEPS`) and the iPhone sheet
 * (`SettingsMachineWipeSheet.removes` / `.keeps`) must list the same lines in
 * the same order, so neither promises something the other does not.
 */
export function checkMachineWipeListsMirror(root = DEFAULT_ROOT) {
  const desktopPath = path.join(root, MACHINE_WIPE_DESKTOP_REL);
  const iosPath = path.join(root, MACHINE_WIPE_IOS_REL);
  if (!fs.existsSync(desktopPath) || !fs.existsSync(iosPath)) return [];
  const desktop = fs.readFileSync(desktopPath, "utf8");
  const ios = fs.readFileSync(iosPath, "utf8");
  const strings = (body) => [...body.matchAll(/"((?:[^"\\]|\\.)*)"|`([^`]*)`/g)].map((m) => m[1] ?? m[2]);
  const errors = [];
  for (const [tsName, swiftName] of [["MACHINE_WIPE_REMOVES", "removes"], ["MACHINE_WIPE_KEEPS", "keeps"]]) {
    const tsBody = desktop.match(new RegExp(`export const ${tsName} = \\[([\\s\\S]*?)\\]`))?.[1];
    const swiftBody = ios.match(new RegExp(`static let ${swiftName} = \\[([\\s\\S]*?)\\]`))?.[1];
    if (tsBody == null || swiftBody == null) {
      errors.push(`${MACHINE_WIPE_DESKTOP_REL} / ${MACHINE_WIPE_IOS_REL}: cannot find ${tsName} or SettingsMachineWipeSheet.${swiftName}.`);
      continue;
    }
    const expected = strings(tsBody).map((line) => line.replaceAll("${BRAND.NAME}", "\\(Brand.name)"));
    const actual = strings(swiftBody);
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      errors.push(`${MACHINE_WIPE_IOS_REL}: SettingsMachineWipeSheet.${swiftName} must match ${tsName} in ${MACHINE_WIPE_DESKTOP_REL} line for line.`);
    }
  }
  return errors;
}

const SECRET_REDACTION_TOKEN_FILES = [
  "apps/desktop/src/shared/secretTokenShapes.ts",
  "apps/worker-common/src/sentryScrub.ts",
];

/**
 * DAEX account session tokens (`art_v1_`/`art_v2_`) and hosted-git tokens
 * (`daex_git_v...`) must be redacted both in the desktop/CLI shared redactor
 * and in the Cloudflare Workers' Sentry scrubber.
 */
export function checkDaexSecretTokenRedaction(root = DEFAULT_ROOT) {
  const errors = [];
  for (const rel of SECRET_REDACTION_TOKEN_FILES) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) {
      errors.push(`${rel}: expected secret redaction file is missing.`);
      continue;
    }
    const src = fs.readFileSync(abs, "utf8");
    if (!/art_v\[12\]|art_v1_/.test(src)) {
      errors.push(`${rel}: must redact Cloudflare Artifacts tokens (art_v[12]_).`);
    }
    if (!/daex_git_v/.test(src)) {
      errors.push(`${rel}: must redact DAEX hosted-git tokens (daex_git_v).`);
    }
  }
  return errors;
}

const DEPLOY_WEB_REL = ".github/workflows/deploy-web.yml";
/** Build and page entry points, besides the `main` that a Worker's `wrangler.jsonc` names. */
const DEPLOY_WEB_PAGES = {
  website: ["apps/web/src/main.tsx", "apps/web/src/entry-server.tsx", "apps/web/vite.config.ts"],
  webclient: ["apps/desktop/src/renderer/webclient/main.tsx", "apps/desktop/src/renderer/webclient/linkStatus/main.ts"],
};

const isWorkerTsEntry = (entry) => /\.tsx?$/.test(entry.name);

/** The one-word list entries of a piece of `deploy-web.yml`. */
const deployWebGlobs = (yaml) => [...yaml.matchAll(/^ *- (["']?)([^"'\s]+)\1\s*?(?: #.*)?\r?$/gm)].map((match) => match[2]);

/**
 * `deploy-web.yml` deploys a surface only when a path in its filter changed. A
 * surface that bundles a file its filter does not list keeps running the old
 * code (a Worker's Sentry scrubber, say) after a merge.
 */
export function checkDeployWebPaths(root = DEFAULT_ROOT, { cache = null } = {}) {
  const workflow = fs.readFileSync(path.join(root, DEPLOY_WEB_REL), "utf8");
  const [triggerText, filterText = ""] = workflow.split(/^ +filters: \|\r?$/m);
  const entries = new Map(Object.entries(DEPLOY_WEB_PAGES));
  for (const app of fs.readdirSync(path.join(root, "apps"))) {
    const config = path.join(root, "apps", app, "wrangler.jsonc");
    if (!fs.existsSync(config)) continue;
    const main = /^\s*"main":\s*"([^"]+)"/m.exec(fs.readFileSync(config, "utf8"))?.[1] ?? "<main>";
    const surface = app === "web" ? "website" : app;
    entries.set(surface, [path.posix.join("apps", app, main), ...(entries.get(surface) ?? [])]);
  }
  const errors = [];
  if (/^ *- ["']?!/m.test(workflow)) errors.push(`${DEPLOY_WEB_REL}: a path that starts with "!" hides files from this check. List what deploys.`);
  const triggers = deployWebGlobs(triggerText);
  for (const [surface, starts] of entries) {
    const filter = deployWebGlobs(new RegExp(`^ +${surface}:\\r?\\n((?:(?: +(?:-|#).*)?\\r?\\n)+)`, "m").exec(filterText)?.[1] ?? "");
    const patterns = filter.map((glob) => new RegExp(`^${glob.split(/(\*\*?)/).map((part) =>
      part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("")}$`));
    const missing = [];
    const queue = starts.map((rel) => path.join(root, rel));
    const seen = new Set(queue);
    for (const file of queue) {
      const rel = path.relative(root, file).replaceAll(path.sep, "/");
      if (!fileExistsCached(file, cache)) {
        errors.push(`${rel}: ${surface} does not start here. Correct DEPLOY_WEB_PAGES, or \`main\` in wrangler.jsonc.`);
        continue;
      }
      if (!patterns.some((pattern) => pattern.test(rel))) missing.push(rel);
      for (const { specifier, target } of runtimeImports(file, cache)) {
        // A package comes from a lockfile, which the filters list by hand.
        if (!specifier.startsWith(".") || specifier.includes("/node_modules/") || seen.has(target)) continue;
        if (target) {
          seen.add(target);
          queue.push(target);
        } else {
          errors.push(`${rel}: this check cannot find the file that "${specifier}" names, so it cannot follow what ${surface} bundles.`);
        }
      }
    }
    if (missing.length > 0) {
      const names = missing.sort().slice(0, 12).join(", ") + (missing.length > 12 ? ` and ${missing.length - 12} more` : "");
      errors.push(`${DEPLOY_WEB_REL}: ${surface} bundles files that its filter must list: ${names}.`);
    }
    const silent = filter.filter((glob) =>
      !triggers.some((trigger) => trigger === glob || (trigger.endsWith("/**") && glob.startsWith(trigger.slice(0, -2)))));
    if (silent.length > 0) {
      errors.push(`${DEPLOY_WEB_REL}: on.push.paths must cover what the ${surface} filter lists: ${silent.join(", ")}.`);
    }
  }
  return errors;
}

/** Project surfaces must inherit the theme, including the light and named palettes. */
export function checkProjectFlowNoRawHex(root = DEFAULT_ROOT) {
  const errors = [];
  for (const file of ["projectFlow.css", "PublishToGitHubDialog.css"]) {
    const rel = `apps/desktop/src/renderer/components/projects/${file}`;
    const lines = fs.readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      const hex = line.match(/#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b/i);
      if (hex) errors.push(`${rel}:${index + 1}: replace ${hex[0]} with a theme or sky token.`);
    });
  }
  return errors;
}

/** Cards whose anchor is built from an id, so no file has it as one string. */
const BUILT_SETTINGS_ANCHOR = /^ai-provider-/;

/**
 * Every setting sits on a page that fits it (the table in `settings-map.md`),
 * and the card its link and its search result point at is really drawn.
 */
export function checkSettingsMap(root = DEFAULT_ROOT, { cache = null } = {}) {
  const manifestRel = "apps/desktop/src/shared/settingsManifest.ts";
  const mapRel = "docs/features/onboarding-and-settings/settings-map.md";
  const manifest = readFileFromCacheOrDisk(path.join(root, manifestRel), cache);
  const map = fs.readFileSync(path.join(root, mapRel), "utf8");
  const errors = [];

  const pages = new Map();
  for (const [, id, scopes] of map.matchAll(/^\| `([\w-]+)` \|.*\| ([^|]*) \|$/gm)) {
    pages.set(id, new Set([...scopes.matchAll(/`([\w-]+)`/g)].map((match) => match[1])));
  }
  const tabs = /SETTINGS_TAB_IDS = \[([\s\S]*?)\] as const/.exec(manifest)?.[1].replace(/\/\/.*$/gm, "") ?? "";
  const tabIds = [...tabs.matchAll(/"([\w-]+)"/g)].map((match) => match[1]);
  for (const tab of tabIds) if (!pages.has(tab)) errors.push(`${mapRel}: add a row for the settings page \`${tab}\`.`);
  for (const page of pages.keys()) if (!tabIds.includes(page)) errors.push(`${mapRel}: \`${page}\` is not a settings page any more.`);

  const start = manifest.indexOf("export const SETTINGS_ENTRIES");
  const entries = manifest.slice(start, manifest.indexOf("\n];", start)).split(/\n {2}\{\r?\n/).slice(1).flatMap((block) => {
    const read = (key) => new RegExp(`^ {4}${key}: "([^"]+)"`, "m").exec(block)?.[1];
    const onMachinePage = /^ {4}onMachinePage: true,/m.test(block);
    const entry = { id: read("id"), tab: read("tab"), anchor: read("anchor"), scope: read("scope"), group: read("group"), onMachinePage };
    return entry.id && entry.tab && entry.anchor && entry.scope ? [entry] : [];
  });
  if (entries.length < 100) return [...errors, `${manifestRel}: only ${entries.length} settings could be read, so this check no longer sees the list.`];

  const renderer = path.join(root, "apps/desktop/src/renderer");
  const remaining = new Set();
  for (const { anchor } of entries) {
    if (!BUILT_SETTINGS_ANCHOR.test(anchor) && /^[a-z][\w-]+$/.test(anchor)) remaining.add(anchor);
  }
  const cards = new Set();
  const CARD_ANCHOR_RE = /"([a-z][\w-]+)"/g;
  // Preserve exact recursive directory enumeration while reusing cached file text.
  const eligibleRelFiles = fs.readdirSync(renderer, { recursive: true })
    .filter((rel) => /\.tsx?$/.test(rel) && !/\.test\.|browserMock|settingsManifest\.ts$/.test(rel));
  // Most card anchors live under settings components; scan those first so the
  // remaining set empties early, then fall back to every other eligible file.
  const scanForAnchors = (preferSettings) => {
    for (const rel of eligibleRelFiles) {
      if (remaining.size === 0) return;
      if (/settings/i.test(rel) !== preferSettings) continue;
      const text = readFileFromCacheOrDisk(path.join(renderer, rel), cache);
      CARD_ANCHOR_RE.lastIndex = 0;
      let match;
      while ((match = CARD_ANCHOR_RE.exec(text)) !== null) {
        const candidate = match[1];
        if (remaining.delete(candidate)) {
          cards.add(candidate);
          if (remaining.size === 0) return;
        }
      }
    }
  };
  scanForAnchors(true);
  scanForAnchors(false);
  for (const { id, tab, anchor, scope, group, onMachinePage } of entries) {
    const allowed = pages.get(tab);
    if (allowed && !allowed.has(scope)) {
      errors.push(`${manifestRel}: ${id} has scope "${scope}", which does not fit the page \`${tab}\`. Find its page in ${mapRel}.`);
    }
    if (tab === "machines" && group === "This computer" && !onMachinePage) {
      errors.push(`${manifestRel}: ${id} lives on a computer's page (group "This computer") and must set \`onMachinePage: true\` so search and deep links open that computer's page.`);
    }
    if (!BUILT_SETTINGS_ANCHOR.test(anchor) && !cards.has(anchor)) {
      errors.push(`${manifestRel}: ${id} links to #${anchor}, but no card has that anchor.`);
    }
  }

  // `daex://settings/<id>` names a card or a page, read in lowercase: a card's
  // id has a dot and a page's has none, so the two never meet.
  const linkIds = new Set();
  for (const { id } of entries) {
    if (!id.includes(".")) errors.push(`${manifestRel}: ${id} needs a dot, or its link reads as a page's.`);
    if (linkIds.has(id.toLowerCase())) errors.push(`${manifestRel}: two settings have the link id ${id.toLowerCase()}.`);
    linkIds.add(id.toLowerCase());
  }
  for (const tab of tabIds) {
    if (tab.includes(".")) errors.push(`${manifestRel}: the page id ${tab} has a dot, so its link reads as a card's.`);
    linkIds.add(tab);
  }
  for (const name of ["LEGACY_TAB_ALIASES", "LEGACY_ENTRY_ALIASES"]) {
    const body = new RegExp(`${name}\\b[^{]*\\{([\\s\\S]*?)\\n\\};`).exec(manifest)?.[1] ?? "";
    for (const [, key] of body.matchAll(/^ {2}"?([\w.-]+)"?: "/gm)) linkIds.add(key.toLowerCase());
  }
  const services = path.join(root, "apps/desktop/src/shared/mcpCatalogueTargets.generated.ts");
  if (fs.existsSync(services)) {
    for (const [, id] of fs.readFileSync(services, "utf8").matchAll(/^ {2}\["([\w.-]+)"/gm)) linkIds.add(`integrations.mcp-${id.toLowerCase()}`);
  }
  for (const { file, id } of [...writtenSettingsLinks(root), ...phoneSettingsIds(root, errors)]) {
    if (!linkIds.has(id)) errors.push(`${file}: the link settings/${id} names no setting or settings page in ${manifestRel}.`);
  }
  return errors;
}

/** The setting and page ids the iPhone app names itself. The titles it scrolls to must be on one of its pages. */
function phoneSettingsIds(root, errors) {
  const routerRel = "apps/ios/ADE/App/DeepLinkRouter.swift";
  const routeRel = "apps/ios/ADE/Views/Settings/SettingsRoute.swift";
  if (!fs.existsSync(path.join(root, routerRel))) return [];
  const part = (rel, from, to) => {
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    const start = text.indexOf(from);
    const end = text.indexOf(to, start);
    if (start < 0 || end < 0) errors.push(`${rel}: this check cannot find its settings ids between "${from}" and "${to}".`);
    return start < 0 || end < 0 ? "" : text.slice(start, end);
  };
  const router = part(routerRel, "private func routeSettings(", "private func routePairingURL(");
  const pages = path.join(root, path.dirname(routeRel));
  const drawn = fs.readdirSync(pages).filter((name) => name.endsWith(".swift")).map((name) => fs.readFileSync(path.join(pages, name), "utf8")).join("\n");
  for (const [, titles] of router.matchAll(/return \[(".*")\]$/gm)) {
    for (const title of titles.match(/"[^"]+"/g)) if (!drawn.includes(title)) errors.push(`${routerRel}: no Settings page on the iPhone shows the title ${title}.`);
  }
  // An id with a dot; one that ends in a dot or a dash is a prefix.
  return [
    ...[...router.matchAll(/"([a-z][a-z-]*\.[a-z0-9.-]*[a-z0-9])"/g)].map(([, id]) => ({ file: routerRel, id })),
    ...[...part(routeRel, "var desktopPage", "var title").matchAll(/return "([^"]+)"/g)].map(([, id]) => ({ file: routeRel, id })),
  ];
}

/** Every `daex://settings/<id>` in code, skills and docs; none where git has no files to list (a test's folder). */
function writtenSettingsLinks(root) {
  if (!fs.existsSync(path.join(root, ".git"))) return [];
  const found = spawnSync("git", ["grep", "-IoE", "(ade|daex)://settings/[A-Za-z0-9][A-Za-z0-9.-]*", "--", "apps", "docs", ".claude", ".agents", ":!*.test.*", ":!*/__fixtures__/*", ":!*Tests/*"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  // 1 is "no match"; anything else is git failing, which must not pass as "no bad link".
  if (found.status !== 0 && found.status !== 1) throw new Error(`git grep failed: ${found.stderr || found.error?.message}`);
  return found.stdout.split("\n").filter(Boolean).flatMap((line) => {
    const at = line.indexOf(":");
    const id = line.slice(at + 1).replace(/^\w+:\/\/settings\//, "").toLowerCase();
    // `mcp-<id>` and `mcp-${id}` are templates; a last dot is the sentence's own.
    return id.endsWith("-") ? [] : [{ file: line.slice(0, at), id: id.replace(/\.+$/, "") }];
  });
}

/** Paths of the D1 migrations at the commit this branch left main; null when git cannot say. */
function listMigrationsOnMain(root, baseRef, resolvedMergeBase) {
  const mergeBase = resolvedMergeBase !== undefined ? resolvedMergeBase : resolveBaseRef(root, baseRef);
  if (!mergeBase) return null;
  const files = execFileSync("git", ["ls-tree", "-rz", "--name-only", mergeBase, "--", "apps"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  }).split("\0");
  return new Set(files.filter((file) => /^apps\/[^/]+\/migrations\/[^/]+\.sql$/.test(file)));
}

/**
 * Wrangler applies D1 migrations in file name order. Two branches that both take
 * the next number then run in an order neither was tested in. A migration on
 * main may be applied already, and a rename would run it again, so only a new
 * file is ever wrong.
 */
export function checkD1MigrationNumbers(root, onMain) {
  const errors = [];
  const appsDir = path.join(root, "apps");
  for (const app of onMain && fs.existsSync(appsDir) ? fs.readdirSync(appsDir).sort() : []) {
    const rel = `apps/${app}/migrations`;
    const dir = path.join(root, rel);
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter((file) => file.endsWith(".sql")).sort();
    for (const file of files.filter((name) => !onMain.has(`${rel}/${name}`))) {
      const number = /^\d{4}_/.exec(file)?.[0];
      const twin = number && files.find((other) => other !== file && other.startsWith(number));
      if (!number) errors.push(`${rel}/${file}: start the name with a four-digit number and "_", like 0154_add_table.sql.`);
      else if (twin) errors.push(`${rel}/${file}: ${twin} has the same number. Give the new migration the next free one.`);
    }
  }
  return errors;
}

/** `_` functions that already have no caller. Never add to this list; delete the function and its entry. */
const UNCALLED_UNDERSCORE_FUNCTIONS = new Set([
  "__resetAgentTurnCompletionSoundDebounce",
  "__resetDialogRequestsForTests",
  "__resetGlossaryCacheForTests",
  "__resetHostedWebZoomForTests",
  "__resetLaneGitActionRuntimeForTests",
  "__resetStagedBoardMovesForTest",
  "__setOpenCodeInventoryPersistencePathForTests",
  "__testClearDeviceModelCache",
]);

/** Lines `git grep` finds in tracked and new files under `root`, whatever the person's git settings add to them. */
function gitGrep(root, args) {
  try {
    return execFileSync("git", ["grep", "--untracked", "--no-recurse-submodules", "--no-color", "--no-column", "--no-line-number", ...args], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    }).split(/\r?\n/).filter(Boolean);
  } catch (err) {
    if (err.status === 1) return [];
    throw err;
  }
}

const UNDERSCORE_DECL_ARGS = [
  "-nE",
  "^(export )?((async )?function[*]? *_|const _[A-Za-z0-9_$]* = (async )?[(][^()]*[)](: [^=]*)? => [{]$)",
  "--",
  "apps/*/src/*.ts",
  "apps/*/src/*.tsx",
  "packages/*/src/*.ts",
  "packages/*/src/*.tsx",
];
const UNDERSCORE_CODE_GLOBS = ["ts", "tsx", "mts", "cts", "js", "mjs", "cjs", "html"].map((ext) => `*.${ext}`);

function parseUnderscoreDeclarations(lines) {
  const declared = new Map();
  for (const line of lines) {
    const [, file, lineNumber, name] = /^(.+?):(\d+):.*?(?:function\*?|const) *(_[\w$]*)/.exec(line);
    if (!UNCALLED_UNDERSCORE_FUNCTIONS.has(name)) declared.set(name, [...(declared.get(name) ?? []), `${file}:${lineNumber}`]);
  }
  return declared;
}

function findUncalledUnderscoreFunctions(declared, mentionLines) {
  const mentions = new Map();
  for (const line of mentionLines) {
    if (/^\s*(?:\/\/|\/?\*|import\s[^;]*;?\s*(?:\/\/.*)?$)/.test(line)) continue;
    for (const name of line.match(/[\w$]+/g)) mentions.set(name, (mentions.get(name) ?? 0) + 1);
  }
  return [...declared]
    .filter(([name, places]) => (mentions.get(name) ?? 0) <= places.length)
    .map(([name, places]) => `${places.join(", ")}: nothing calls \`${name}\`. Delete it; a \`_\` name only hides it from lint.`);
}

async function gitGrepAsync(root, args) {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["grep", "--untracked", "--no-recurse-submodules", "--no-color", "--no-column", "--no-line-number", ...args],
      {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      },
    );
    return stdout.split(/\r?\n/).filter(Boolean);
  } catch (err) {
    if (err?.code === 1 || err?.status === 1) return [];
    throw err;
  }
}

async function checkUnderscoreFunctionsHaveCallersAsync(root) {
  const declared = parseUnderscoreDeclarations(await gitGrepAsync(root, UNDERSCORE_DECL_ARGS));
  if (declared.size === 0) return [];
  const names = [...declared.keys()].flatMap((name) => ["-e", name]);
  const mentionLines = await gitGrepAsync(root, ["-hwF", ...names, "--", ...UNDERSCORE_CODE_GLOBS, ":(exclude)apps/web/public"]);
  return findUncalledUnderscoreFunctions(declared, mentionLines);
}

/**
 * Looks for the name as a word anywhere in the code, so a callback or a string
 * lookup counts and honest code never fails. A comment line or a one-line
 * import does not count.
 */
export function checkUnderscoreFunctionsHaveCallers(root = DEFAULT_ROOT) {
  const declared = parseUnderscoreDeclarations(gitGrep(root, UNDERSCORE_DECL_ARGS));
  if (declared.size === 0) return [];
  const names = [...declared.keys()].flatMap((name) => ["-e", name]);
  const mentionLines = gitGrep(root, ["-hwF", ...names, "--", ...UNDERSCORE_CODE_GLOBS, ":(exclude)apps/web/public"]);
  return findUncalledUnderscoreFunctions(declared, mentionLines);
}

/**
 * Everything that deletes a cloud computer or a Mac's drive for good, and the files that may do it, with how many times.
 * `deleteComputer` (store.ts) needs a `DeletePass`, which only `deleteGate.ts` can make: the type sees to
 * that, so a cast to it is refused as well. The rest:
 * a snapshot's own fork, and the Macs of an account that is deleted (`forgetAccountMacs`).
 */
const CLOUD_DELETE_ENTRIES = [
  [/\.deleteInstance\(/g, { "store.ts": 1, "repoSnapshotJob.ts": 1, "computerProvider.ts": 1 }],
  [/"DELETE", instancePath\(/g, { "provider.ts": 1 }],
  [/(?<!function )\bdeleteMac\(/g, { "computerProvider.ts": 1, "macProvider.ts": 1 }],
  [/"DELETE", `\/labels\//g, { "macProvider.ts": 2 }],
  [/\bas DeletePass\b/g, {}],
];

export function checkCloudDeletesPassTheGate(root = DEFAULT_ROOT, { cache = null } = {}) {
  const dir = path.join(root, "apps/account-directory/src");
  if (!fs.existsSync(dir)) return [];
  return readSources(dir, cache).flatMap(({ file, text }) => CLOUD_DELETE_ENTRIES.flatMap(([entry, allowed]) => {
    const calls = text.match(entry)?.length ?? 0;
    return calls <= (allowed[path.basename(file)] ?? 0) ? [] : [
      `${path.relative(root, file).split(path.sep).join("/")}: a cloud computer is deleted outside the delete gate (${entry.source}). ` +
        "Use `deleteThroughGate` (`cloud/deleteGate.ts`), which checks that the computer's work is saved.",
    ];
  }));
}

export function runRepoInvariantsCheck(root = DEFAULT_ROOT, options = {}) {
  const prefetched = options.prefetched ?? null;
  const cache = prefetched?.cache ?? createRunCache();
  const baseRef = options.baseRef ?? null;
  const resolvedMergeBase = prefetched
    ? prefetched.mergeBase
    : resolveBaseRef(root, baseRef);
  const migrationsOnMain = prefetched
    ? prefetched.migrationsOnMain
    : listMigrationsOnMain(root, baseRef, resolvedMergeBase);
  const skillFiles = prefetched?.skillFiles ?? readAgentSkillMarkdownFiles(root);
  return [
    ...checkNoSubAppSelfInstall(root),
    ...checkWorkArtifacts(root, options.trackedFiles ?? null),
    ...checkRootInstructions(root, options),
    ...checkLinuxBrowserLists(root),
    ...checkPackagedAdeCliHelp(root),
    ...checkIosMinimumConsistency(root),
    ...checkDestructiveKvDbMigrations(root, {
      baseRef,
      resolvedMergeBase,
      prefetchedDiff: prefetched?.kvDbDiff,
      prefetchedReleaseCompatBefore: prefetched?.releaseCompatBefore,
      cache,
    }),
    ...checkKvDbSchemaFingerprintCoverage(root),
    ...checkAgentSkillFreshness(root, { skillFiles }),
    ...checkSkillAppleExpoCliVerbs(root, { skillFiles, cache }),
    ...checkNoSettingsFromProjectFolder(root, { cache }),
    ...checkLightPlaceholderList(root, { cache }),
    ...checkAppVersionReads(root, { cache }),
    ...checkAccountAddressSource(root, { cache }),
    ...checkCopilotMcpSignInsInMemory(root, { cache }),
    ...checkCloudDeletesPassTheGate(root, { cache }),
    ...checkBrainServicesWithoutElectron(root, { cache }),
    ...checkDevHarnessGuards(root, { cache }),
    ...checkProjectFlowNoRawHex(root),
    ...checkStrictWorkerBundles(root, { cache }),
    ...checkRendererWorkerErrorHandlers(root, { cache }),
    ...checkSyncFileBlobFields(root),
    ...checkCiScopeGates(root),
    ...checkWhatsNewPagesMatch(root),
    ...checkDeviceKeyRefusalText(root),
    ...checkClaudeSdkVersionFallback(root),
    ...checkApplePlanWriterPublicKeys(root),
    ...checkIosNoConfirmationDialogs(root, { cache }),
    ...checkIosNoAppStorage(root, { cache }),
    ...checkIosSvgArcFlags(root, { cache }),
    ...checkMachineWipeListsMirror(root),
    ...checkDaexSecretTokenRedaction(root),
    ...checkDeployWebPaths(root, { cache }),
    ...checkSettingsMap(root, { cache }),
    ...checkD1MigrationNumbers(root, migrationsOnMain),
    ...(prefetched?.underscoreErrors ?? checkUnderscoreFunctionsHaveCallers(root)),
  ];
}

async function listSourcesAsync(dir) {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const items = await Promise.all(
    entries.map(async (entry) => {
      if (entry.name === "__tests__" || entry.name === "node_modules") return [];
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return listSourcesAsync(full);
      if (isSourceEntry(entry)) return [full];
      return [];
    }),
  );
  return items.flat();
}

async function walkFilesAsync(dir, predicate) {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const items = await Promise.all(
    entries.map(async (entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walkFilesAsync(full, predicate);
      if (predicate(entry)) return [full];
      return [];
    }),
  );
  return items.flat();
}

async function readFilesPooled(files, concurrency = 64) {
  const results = new Array(files.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, files.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < files.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await fsp.readFile(files[index], "utf8");
      }
    }),
  );
  return results;
}

async function resolveBaseRefAsync(root, explicitBaseRef) {
  const candidates = explicitBaseRef
    ? [explicitBaseRef]
    : [
        process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : "",
        "origin/main",
        "main",
      ].filter(Boolean);
  for (const ref of candidates) {
    try {
      const { stdout } = await execFileAsync("git", ["merge-base", ref, "HEAD"], {
        cwd: root,
        encoding: "utf8",
        windowsHide: true,
      });
      const mergeBase = stdout.trim();
      if (mergeBase) return mergeBase;
    } catch {
      // try next candidate
    }
  }
  return null;
}

/**
 * Pre-populates a fresh per-run cache of source, iOS, skill, and worker files
 * via libuv's async thread pool using the same `Dirent` predicates as the
 * synchronous walkers.
 */
export async function prewarmFileCachesAsync(root = DEFAULT_ROOT) {
  const cache = createRunCache();
  const sourceDirs = [];
  const desktopSrc = path.join(root, DESKTOP_SRC_REL);
  if (fs.existsSync(desktopSrc)) {
    for (const entry of await fsp.readdir(desktopSrc, { withFileTypes: true })) {
      if (entry.isDirectory()) sourceDirs.push(path.join(desktopSrc, entry.name));
    }
  }
  const cliSrc = path.join(root, "apps/ade-cli/src");
  if (fs.existsSync(cliSrc)) sourceDirs.push(cliSrc);

  const iosDirs = IOS_APP_SOURCES_RELS.map((rel) => path.join(root, rel)).filter((dir) => fs.existsSync(dir));
  const skillsRoot = path.join(root, AGENT_SKILLS_REL);
  const appsDir = path.join(root, "apps");
  const workerDirs = [];
  if (fs.existsSync(appsDir)) {
    for (const app of await fsp.readdir(appsDir)) {
      if (!fs.existsSync(path.join(appsDir, app, "wrangler.jsonc"))) continue;
      for (const sub of ["src", "worker"]) {
        const dir = path.join(appsDir, app, sub);
        if (fs.existsSync(dir)) workerDirs.push(dir);
      }
    }
  }

  const [sourceLists, iosLists, skillAbsList, workerLists] = await Promise.all([
    Promise.all(sourceDirs.map(async (dir) => [dir, await listSourcesAsync(dir)])),
    Promise.all(iosDirs.map((dir) => walkFilesAsync(dir, isIosSourceEntry))),
    fs.existsSync(skillsRoot) ? walkFilesAsync(skillsRoot, isSkillMarkdownEntry) : Promise.resolve([]),
    Promise.all(workerDirs.map((dir) => walkFilesAsync(dir, isWorkerTsEntry))),
  ]);

  const allFiles = [];
  const indexByFile = new Map();
  const enqueue = (file) => {
    if (!indexByFile.has(file)) {
      indexByFile.set(file, allFiles.length);
      allFiles.push(file);
    }
  };
  for (const [, files] of sourceLists) for (const file of files) enqueue(file);
  for (const files of iosLists) for (const file of files) enqueue(file);
  for (const file of skillAbsList) enqueue(file);
  for (const files of workerLists) for (const file of files) enqueue(file);

  const texts = await readFilesPooled(allFiles);
  const textOf = (file) => texts[indexByFile.get(file)];

  for (const [dir, files] of sourceLists) {
    const entries = files.map((file) => {
      const text = textOf(file);
      cache.fileTextCache.set(file, text);
      return { file, text };
    });
    cache.sourceCache.set(dir, entries);
  }
  for (const files of workerLists) {
    for (const file of files) cache.fileTextCache.set(file, textOf(file));
  }
  const swift = [];
  const svg = [];
  for (const files of iosLists) {
    for (const file of files) {
      if (file.endsWith(".swift")) swift.push({ file, text: textOf(file) });
      else if (file.endsWith(".svg")) svg.push({ file, text: textOf(file) });
    }
  }
  cache.iosSourcesCache.set(root, { swift, svg });

  const skillFiles = skillAbsList.map((abs) => ({
    abs,
    rel: path.relative(root, abs).split(path.sep).join("/"),
    text: textOf(abs),
  }));

  return { cache, skillFiles };
}

/**
 * Direct CLI runs pre-populate a fresh per-run cache via libuv's async thread
 * pool while running git subprocesses concurrently. Every exported check
 * function stays synchronous and behaves identically without prewarming.
 */
async function prewarmForDirectRun(root) {
  const filePrewarmPromise = prewarmFileCachesAsync(root);

  const trackedFilesPromise = (async () => {
    try {
      const { stdout } = await execFileAsync("git", ["ls-files", "-z", "docs", ".cursor/plans"], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      });
      return stdout
        .split("\0")
        .filter((rel) => Boolean(rel) && fs.existsSync(path.join(root, rel)));
    } catch {
      return null;
    }
  })();

  const mergeBaseTasksPromise = (async () => {
    const mergeBase = await resolveBaseRefAsync(root, null);
    if (!mergeBase) {
      return { mergeBase: null, migrationsOnMain: null, kvDbDiff: "", releaseCompatBefore: "" };
    }
    const hasKvDb = fs.existsSync(path.join(root, KV_DB_REL)) && fs.existsSync(path.join(root, RELEASE_COMPAT_REL));
    const [migrationsOnMain, kvDbResult] = await Promise.all([
      (async () => {
        const { stdout } = await execFileAsync("git", ["ls-tree", "-rz", "--name-only", mergeBase, "--", "apps"], {
          cwd: root,
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
          windowsHide: true,
        });
        return new Set(stdout.split("\0").filter((file) => /^apps\/[^/]+\/migrations\/[^/]+\.sql$/.test(file)));
      })(),
      hasKvDb
        ? (async () => {
            let kvDbDiff = "";
            try {
              const { stdout } = await execFileAsync("git", ["diff", "--unified=0", mergeBase, "--", KV_DB_REL], {
                cwd: root,
                encoding: "utf8",
                maxBuffer: 16 * 1024 * 1024,
                windowsHide: true,
              });
              kvDbDiff = stdout;
            } catch {
              return { kvDbDiff: "", releaseCompatBefore: "" };
            }
            if (!kvDbDiff.trim()) return { kvDbDiff, releaseCompatBefore: "" };
            let releaseCompatBefore = "";
            try {
              const { stdout } = await execFileAsync("git", ["show", `${mergeBase}:${RELEASE_COMPAT_REL}`], {
                cwd: root,
                encoding: "utf8",
                windowsHide: true,
              });
              releaseCompatBefore = stdout;
            } catch {
              releaseCompatBefore = "";
            }
            return { kvDbDiff, releaseCompatBefore };
          })()
        : Promise.resolve({ kvDbDiff: "", releaseCompatBefore: "" }),
    ]);
    return { mergeBase, migrationsOnMain, ...kvDbResult };
  })();

  const underscoreErrorsPromise = checkUnderscoreFunctionsHaveCallersAsync(root);

  const [{ cache, skillFiles }, trackedFiles, mergeBaseTasks, underscoreErrors] = await Promise.all([
    filePrewarmPromise,
    trackedFilesPromise,
    mergeBaseTasksPromise,
    underscoreErrorsPromise,
  ]);

  return {
    trackedFiles,
    prefetched: {
      cache,
      skillFiles,
      ...mergeBaseTasks,
      underscoreErrors,
    },
  };
}

const isDirectRun = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirectRun) {
  const enforceBudget = !process.argv.includes("--no-budget");
  const { trackedFiles, prefetched } = await prewarmForDirectRun(DEFAULT_ROOT);
  const errors = runRepoInvariantsCheck(DEFAULT_ROOT, { enforceBudget, trackedFiles, prefetched });
  if (errors.length > 0) {
    console.error("Repository invariant check failed:");
    for (const err of errors) console.error(`- ${err}`);
    process.exit(1);
  }
  console.log("Repository invariant checks passed.");
}
