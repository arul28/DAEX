#!/usr/bin/env node
/**
 * Universal, zero-dependency lane context resolver for every agent harness
 * (Claude, Codex, Antigravity, Cursor, Droid, OpenCode, Pi, Gemini).
 *
 * Parses `.agents/skills/context/references/doc-map.md` (single source of
 * truth), matches either the current lane's changed/untracked files or
 * explicit keywords, and prints a concise ~10-line pointer to ONLY the
 * relevant docs and perf skills — instead of loading 100+ KB of baseline docs.
 *
 * Usage:
 *   node scripts/lane-context.mjs                 # auto-detect from git diff + status
 *   node scripts/lane-context.mjs prs lanes       # match explicit keywords
 *   node scripts/lane-context.mjs --check         # CI: verify all doc-map paths exist
 *   node scripts/lane-context.mjs --json          # machine-readable output
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_ROOT = process.cwd();
const DOC_MAP_REL = ".agents/skills/context/references/doc-map.md";

/** Parse markdown table rows from doc-map.md into structured matcher rules. */
export function parseDocMap(markdown) {
  const rules = [];
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("|") || !line.endsWith("|")) continue;
    const cells = line
      .slice(1, -1)
      .split("|")
      .map((c) => c.trim());
    if (cells.length < 2) continue;
    if (/^[-:\s]+$/.test(cells[0] ?? "") || /^Path pattern$/i.test(cells[0] ?? "")) continue;

    const patternCell = cells[0] ?? "";
    const docsCell = cells[1] ?? "";
    const perfCell = cells[2] ?? "";

    const pathTokens = [...patternCell.matchAll(/`([^`]+)`/g)]
      .map((m) => m[1])
      .filter((t) => t.includes("/") || t.endsWith(".ts") || t.endsWith(".tsx"));
    const kwMatch = /\(keywords:\s*([^)]+)\)/i.exec(patternCell);
    const keywords = kwMatch
      ? kwMatch[1]
          .split(/[,;]/)
          .map((k) => k.replace(/`/g, "").trim().toLowerCase())
          .filter(Boolean)
      : [];

    const docs = [...docsCell.matchAll(/`((?:docs\/|apps\/|packages\/)[^`]+\.md|WINDOWS_PORT\.md)`/g)].map(
      (m) => m[1],
    );
    const perfSkills = [...perfCell.matchAll(/`(ade-perf-[a-z-]+)`/g)].map((m) => m[1]);

    if (docs.length === 0 && perfSkills.length === 0) continue;
    rules.push({ pathTokens, keywords, docs, perfSkills, raw: patternCell });
  }
  return rules;
}

function globSegmentToRegex(segment) {
  let out = "";
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "[") {
      const close = segment.indexOf("]", i + 1);
      if (close > i + 1) {
        out += segment.slice(i, close + 1);
        i = close;
      } else {
        out += "\\[";
      }
    } else if (".+^${}()|\\".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`);
}

function matchGlobSegments(patSegs, pathSegs) {
  const memo = new Map();
  const walk = (pi, si) => {
    const key = `${pi}:${si}`;
    if (memo.has(key)) return memo.get(key);
    let ok = false;
    if (pi === patSegs.length) {
      ok = si === pathSegs.length;
    } else if (patSegs[pi] === "**") {
      if (pi === patSegs.length - 1) {
        ok = true;
      } else {
        for (let skip = si; skip <= pathSegs.length; skip += 1) {
          if (walk(pi + 1, skip)) {
            ok = true;
            break;
          }
        }
      }
    } else if (si < pathSegs.length) {
      ok = globSegmentToRegex(patSegs[pi]).test(pathSegs[si]) && walk(pi + 1, si + 1);
    }
    memo.set(key, ok);
    return ok;
  };
  return walk(0, 0);
}

export function globTokenMatches(token, filePath) {
  if (!token || token.includes("<")) return false;
  const normalizedFile = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const normalizedToken = token.replace(/\\/g, "/").replace(/^\/+/, "");
  const fileSegs = normalizedFile.split("/").filter(Boolean);

  // Directory prefix pattern like `apps/desktop/src/main/services/lanes/` or `services/pty/`
  if (normalizedToken.endsWith("/")) {
    const patSegs = normalizedToken.slice(0, -1).split("/").filter(Boolean);
    if (matchGlobSegments([...patSegs, "**"], fileSegs)) return true;
    // Allow shorthand sub-paths like `services/pty/` to match anywhere under a repo path
    if (!normalizedToken.startsWith("apps/") && !normalizedToken.startsWith("packages/") && !normalizedToken.startsWith(".")) {
      return matchGlobSegments(["**", ...patSegs, "**"], fileSegs);
    }
    return false;
  }

  // Bare filename / basename glob like `cloudSaved*.ts` or `appStore.ts`
  if (!normalizedToken.includes("/")) {
    const base = fileSegs[fileSegs.length - 1] ?? "";
    return globSegmentToRegex(normalizedToken).test(base);
  }

  const patSegs = normalizedToken.split("/").filter(Boolean);
  if (matchGlobSegments(patSegs, fileSegs)) return true;
  // Patterns ending in a wildcard segment (e.g. `**/*[Ww]indows*`, `**/win32*`) also match ancestor directory segments.
  if (patSegs[patSegs.length - 1]?.includes("*") && !patSegs[patSegs.length - 1]?.includes(".")) {
    if (matchGlobSegments([...patSegs, "**"], fileSegs)) return true;
  }
  // Support shorthand sub-paths like `services/shared/utils.ts` or `components/ui/notice/**`
  if (
    !normalizedToken.startsWith("apps/") &&
    !normalizedToken.startsWith("packages/") &&
    !normalizedToken.startsWith(".") &&
    !normalizedToken.startsWith("**/")
  ) {
    return matchGlobSegments(["**", ...patSegs], fileSegs);
  }
  return false;
}

export function matchContext({ rules, changedFiles = [], queryKeywords = [] }) {
  const docs = new Set();
  const perfSkills = new Set();
  const normalizedQueries = queryKeywords.map((k) => k.toLowerCase().trim()).filter(Boolean);

  for (const rule of rules) {
    let matched = false;
    for (const file of changedFiles) {
      if (rule.pathTokens.some((tok) => globTokenMatches(tok, file))) {
        matched = true;
        break;
      }
    }
    if (!matched && normalizedQueries.length > 0) {
      const haystack = `${rule.raw} ${rule.docs.join(" ")} ${rule.keywords.join(" ")}`.toLowerCase();
      if (normalizedQueries.some((q) => haystack.includes(q))) {
        matched = true;
      }
    }
    if (matched) {
      for (const d of rule.docs) docs.add(d);
      for (const p of rule.perfSkills) perfSkills.add(p);
    }
  }

  return {
    docs: [...docs].sort(),
    perfSkills: [...perfSkills].sort(),
  };
}

export function validateDocMapPaths(root = DEFAULT_ROOT) {
  const mapPath = path.join(root, DOC_MAP_REL);
  if (!fs.existsSync(mapPath)) return [`Missing ${DOC_MAP_REL}`];
  const rules = parseDocMap(fs.readFileSync(mapPath, "utf8"));
  const errors = [];
  const checked = new Set();
  for (const rule of rules) {
    for (const doc of rule.docs) {
      if (doc.includes("<") || checked.has(doc)) continue;
      checked.add(doc);
      if (!fs.existsSync(path.join(root, doc))) {
        errors.push(`${DOC_MAP_REL}: referenced doc does not exist: ${doc}`);
      }
    }
    for (const skill of rule.perfSkills) {
      const skillFile = `.agents/skills/${skill}/SKILL.md`;
      if (checked.has(skillFile)) continue;
      checked.add(skillFile);
      if (!fs.existsSync(path.join(root, skillFile))) {
        errors.push(`${DOC_MAP_REL}: referenced perf skill does not exist: ${skillFile}`);
      }
    }
  }
  return errors;
}

function gitRun(root, args) {
  try {
    const stdout = execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return {
      ok: true,
      lines: stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean),
    };
  } catch (error) {
    return {
      ok: false,
      lines: [],
      error: error?.stderr ? String(error.stderr).trim() : String(error?.message ?? "git failed"),
    };
  }
}

export function resolveBaseRef(root) {
  for (const candidate of ["origin/main", "main"]) {
    if (gitRun(root, ["rev-parse", "--verify", "--quiet", candidate]).ok) {
      return candidate;
    }
  }
  return null;
}

export function detectLaneState(root) {
  const branchRes = gitRun(root, ["branch", "--show-current"]);
  const branch = branchRes.ok ? branchRes.lines[0] ?? "(detached)" : "(unknown)";
  const baseRef = resolveBaseRef(root);
  const diffRes = baseRef ? gitRun(root, ["diff", `${baseRef}...HEAD`, "--name-only"]) : { ok: false, lines: [], error: "no origin/main or main ref found" };
  const statusRes = gitRun(root, ["status", "--porcelain"]);
  const statusFiles = statusRes.lines
    .map((line) => line.slice(3).replace(/^.* -> /, "").trim())
    .filter(Boolean);
  const changedFiles = [...new Set([...diffRes.lines, ...statusFiles])].sort();
  const commitsRes = baseRef ? gitRun(root, ["log", `${baseRef}..HEAD`, "--oneline"]) : { ok: false, lines: [] };
  const diffError = !diffRes.ok ? diffRes.error ?? "git diff failed" : !statusRes.ok ? statusRes.error ?? "git status failed" : null;
  return { branch, baseRef, changedFiles, commits: commitsRes.lines.slice(0, 8), diffError };
}

const isDirectRun = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirectRun) {
  const args = process.argv.slice(2);
  if (args.includes("--check")) {
    const errors = validateDocMapPaths(DEFAULT_ROOT);
    if (errors.length > 0) {
      console.error("doc-map validation failed:");
      for (const e of errors) console.error(`- ${e}`);
      process.exit(1);
    }
    console.log("doc-map paths validated.");
    process.exit(0);
  }

  const asJson = args.includes("--json");
  const queryKeywords = args.filter((a) => !a.startsWith("--"));
  const rules = parseDocMap(fs.readFileSync(path.join(DEFAULT_ROOT, DOC_MAP_REL), "utf8"));
  const lane = detectLaneState(DEFAULT_ROOT);
  const matched = matchContext({
    rules,
    changedFiles: queryKeywords.length > 0 ? [] : lane.changedFiles,
    queryKeywords,
  });

  if (asJson) {
    console.log(JSON.stringify({ ...lane, ...matched }, null, 2));
    process.exit(0);
  }

  console.log(`Branch: ${lane.branch} (base: ${lane.baseRef ?? "unavailable"}) | Changed files: ${lane.changedFiles.length}`);
  if (lane.diffError && queryKeywords.length === 0) {
    console.log(`Warning: git diff unavailable (${lane.diffError}); pass explicit keywords, e.g. \`node scripts/lane-context.mjs prs\`.`);
  } else if (lane.commits.length > 0) {
    console.log(`Commits vs ${lane.baseRef}: ${lane.commits.join(" ; ")}`);
  } else if (lane.changedFiles.length === 0) {
    console.log(`In-flight: Fresh lane (no diff vs ${lane.baseRef}). Pass keywords, e.g. \`node scripts/lane-context.mjs prs\`.`);
  }
  console.log(`Relevant docs (${matched.docs.length}): ${matched.docs.length ? matched.docs.join(", ") : "none matched"}`);
  console.log(`Perf skills: ${matched.perfSkills.length ? matched.perfSkills.join(", ") : "none"}`);
  console.log("Enforced automatically by CI: `npm --prefix apps/desktop run lint:ci`, `node scripts/check-repo-invariants.mjs`, `node scripts/check-test-hygiene.mjs`.");
  console.log("Before testing run `node scripts/check-test-temp.mjs`. Keep temporary projects outside all checkouts and worktrees.");
  console.log("Test rule: default is NO new test (no UI/DOM/jsdom, copy, trivial helper, mock-echo, or sleep tests; critical-path contracts only — see `.agents/skills/test/SKILL.md`).");
}
