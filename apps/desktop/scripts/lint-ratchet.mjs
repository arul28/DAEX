#!/usr/bin/env node
/**
 * Desktop lint for CI, with a ratchet for the `ade-ui/*` rules.
 *
 *   npm run lint:ci         lint once; exit 1 on any error, or when a file's
 *                           count for an ade-ui rule grows past the baseline
 *   npm run lint:baseline   lint once and rewrite lint-baseline.json
 *
 * The ade-ui rules (eslint-rules/ade-ui.mjs) are warnings, so existing code
 * keeps building; the baseline records how many each file has today and CI
 * only lets those numbers go down. Guides: docs/design/notices.md (UI
 * primitives) and docs/brand/README.md (the product name).
 *
 * Flags: --update (write the baseline), --baseline <path> (read/write a
 * different baseline file), --warnings (also print every warning),
 * --cache-file <path> (custom content-hashed cache file), --no-cache (disable
 * the default local cache at .ade/cache/desktop-lint-ratchet.json). CI has no
 * cache: it lints every file.
 *
 * The linter is oxlint, on the rules in lint.config.mjs. It runs twice, one
 * after the other, because an `eslint-disable` comment must silence an ordinary
 * rule but must not lower a ratchet count, and oxlint has one switch for the
 * whole run:
 *   oxlint.config.mjs           every other rule, comments honored
 *   oxlint.ratchet.config.mjs   ade-ui/* only, comments ignored
 * Both passes take about 9 s and 1.1 GB on a 4-core, 8 GB computer. ESLint
 * took 97 s and 4.7 GB there.
 *
 * Oxlint's JS plugin API, which runs the local rules, is in alpha. So the
 * version is pinned, a run fails unless oxlint linted exactly the files that
 * this script finds, and lint-ratchet.test.mjs compares it with ESLint.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RATCHET_RULE_PREFIX, eslintRuleName } from "../eslint-rules/to-oxlint.mjs";
import lintConfig from "../lint.config.mjs";

const LINT_DIR = "src";
const LINT_FILE = /\.tsx?$/;
const PASSES = ["oxlint.config.mjs", "oxlint.ratchet.config.mjs"];

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(desktopDir, "..", "..");
const DEFAULT_BASELINE = path.join(desktopDir, "lint-baseline.json");

/** Repo-relative, forward-slash path (stable across macOS, Linux, Windows). */
export function repoRelative(filePath, root = repoRoot) {
  return path.relative(root, filePath).split(path.sep).join("/");
}

/** `{ [file]: { [rule]: count } }` for ratcheted rules, keys sorted. */
export function countRatchetViolations(results, root = repoRoot) {
  const counts = {};
  for (const result of results) {
    for (const message of result.messages) {
      if (!message.ruleId?.startsWith(RATCHET_RULE_PREFIX)) continue;
      const file = repoRelative(result.filePath, root);
      counts[file] ??= {};
      counts[file][message.ruleId] = (counts[file][message.ruleId] ?? 0) + 1;
    }
  }
  return sortCounts(counts);
}

function sortCounts(counts) {
  const sorted = {};
  for (const file of Object.keys(counts).sort()) {
    const rules = {};
    for (const rule of Object.keys(counts[file]).sort()) {
      if (counts[file][rule] > 0) rules[rule] = counts[file][rule];
    }
    if (Object.keys(rules).length > 0) sorted[file] = rules;
  }
  return sorted;
}

export function serializeBaseline(counts) {
  return `${JSON.stringify({ version: 1, files: sortCounts(counts) }, null, 2)}\n`;
}

export function parseBaseline(text) {
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || typeof parsed.files !== "object" || parsed.files === null) {
    throw new Error("expected { version: 1, files: { [path]: { [rule]: count } } }");
  }
  return parsed.files;
}

/**
 * Compare current counts to the baseline. `grown` lists every file/rule whose
 * count went up (including files the baseline never saw); `dropped` is the total
 * number of violations fixed since the baseline was written.
 */
export function compareCounts(baseline, current) {
  const grown = [];
  let dropped = 0;
  for (const [file, rules] of Object.entries(current)) {
    for (const [rule, count] of Object.entries(rules)) {
      const before = baseline[file]?.[rule] ?? 0;
      if (count > before) grown.push({ file, rule, before, after: count });
    }
  }
  for (const [file, rules] of Object.entries(baseline)) {
    for (const [rule, before] of Object.entries(rules)) {
      const after = current[file]?.[rule] ?? 0;
      if (after < before) dropped += before - after;
    }
  }
  grown.sort((a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule));
  return { grown, dropped };
}

export function parseArgs(argv) {
  const args = { update: false, baseline: DEFAULT_BASELINE, warnings: false, cacheFile: null, noCache: false };
  const readPathFlag = (flag, arg, index) => {
    if (arg === flag) {
      const value = argv[index + 1];
      if (!value) throw new Error(`${flag} requires a path`);
      return { value: path.resolve(value), nextIndex: index + 1 };
    }
    const prefix = `${flag}=`;
    if (arg.startsWith(prefix)) {
      const value = arg.slice(prefix.length);
      if (!value) throw new Error(`${flag} requires a path`);
      return { value: path.resolve(value), nextIndex: index };
    }
    return null;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--update") args.update = true;
    else if (arg === "--warnings") args.warnings = true;
    else if (arg === "--no-cache") args.noCache = true;
    else {
      const baseline = readPathFlag("--baseline", arg, i);
      if (baseline) {
        args.baseline = baseline.value;
        i = baseline.nextIndex;
        continue;
      }
      const cacheFile = readPathFlag("--cache-file", arg, i);
      if (cacheFile) {
        args.cacheFile = cacheFile.value;
        i = cacheFile.nextIndex;
        continue;
      }
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function isTruthyCiEnv(env) {
  const value = env?.CI;
  if (!value) return false;
  const normalized = String(value).trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false";
}

/**
 * Resolves the active lint cache path.
 * - `--no-cache` disables caching.
 * - `--cache-file <path>` always uses that explicit path (non-default).
 * - In CI without `--cache-file`, caching stays off so CI never writes `.ade/cache`.
 * - Locally, defaults to `<repoRoot>/.ade/cache/desktop-lint-ratchet.json` (gitignored).
 */
export function resolveCacheConfig(args, env = process.env, root = repoRoot) {
  if (args.noCache) return { cacheFile: null, isDefault: false };
  if (args.cacheFile) return { cacheFile: args.cacheFile, isDefault: false };
  if (isTruthyCiEnv(env)) return { cacheFile: null, isDefault: false };
  return {
    cacheFile: path.join(root, ".ade", "cache", "desktop-lint-ratchet.json"),
    isDefault: true,
  };
}

const CACHE_VERSION = 2;

/**
 * SHA-256 of everything but the linted file that decides its messages: the
 * rules, the oxlint configs, this script, the lockfile and the installed oxlint.
 */
function computeLintConfigFingerprint() {
  const rulesDir = path.join(desktopDir, "eslint-rules");
  const rules = fs.readdirSync(rulesDir).filter((name) => !name.includes(".test.")).sort();
  const candidates = [
    ...["lint.config.mjs", ...PASSES, "package-lock.json", "scripts/lint-ratchet.mjs"].map((name) => path.join(desktopDir, name)),
    ...rules.map((name) => path.join(rulesDir, name)),
    resolveOxlintPackage(),
  ];
  const hash = createHash("sha256");
  for (const filePath of candidates) hash.update(`${path.basename(filePath)}\0`).update(fs.readFileSync(filePath)).update("\0");
  return hash.digest("hex");
}

/** The entries of a cache written under the same fingerprint, else `{}`. */
function loadLintCache(cacheFile, configFingerprint) {
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    if (parsed?.version === CACHE_VERSION && parsed.configFingerprint === configFingerprint && parsed.files) return parsed.files;
  } catch {
    // Missing or unreadable cache falls back to a full lint.
  }
  return {};
}

/** Writes `{ [repo-relative file]: { sha256, messages } }` atomically. */
function saveLintCache(cacheFile, files, configFingerprint) {
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  const payload = JSON.stringify({ version: CACHE_VERSION, configFingerprint, files });
  const tmpFile = `${cacheFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  let moved = false;
  try {
    fs.writeFileSync(tmpFile, payload);
    try {
      fs.renameSync(tmpFile, cacheFile);
      moved = true;
    } catch (error) {
      // On Windows, concurrent readers/writers or antivirus scans can briefly lock
      // the target file during rename; fall back to copy + cleanup when that happens.
      if (process.platform === "win32" && (error?.code === "EPERM" || error?.code === "EACCES" || error?.code === "EBUSY")) {
        fs.copyFileSync(tmpFile, cacheFile);
      } else {
        throw error;
      }
    }
  } finally {
    if (!moved) {
      try {
        fs.rmSync(tmpFile, { force: true });
      } catch {
        // Best-effort cleanup of temp file.
      }
    }
  }
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Every .ts/.tsx file under src that lint.config.mjs does not ignore. */
function listLintFiles(root) {
  const ignoredDirs = new Set(
    lintConfig
      .filter((block) => !block.files)
      .flatMap((block) => block.ignores ?? [])
      .map((pattern) => path.join(root, pattern.replace(/\/\*\*$/, ""))),
  );
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && !ignoredDirs.has(full)) walk(full);
      } else if (entry.isFile() && LINT_FILE.test(entry.name)) found.push(full);
    }
  };
  walk(path.join(root, LINT_DIR));
  return found;
}

function resolveOxlintPackage() {
  try {
    return createRequire(import.meta.url).resolve("oxlint/package.json");
  } catch {
    throw new Error("oxlint is not installed. Run `npm --prefix apps/desktop install`.");
  }
}

/** Runs one pass of oxlint in `root` on `paths` and returns its JSON report. */
async function runOxlint(config, root, paths) {
  const bin = path.join(path.dirname(resolveOxlintPackage()), "bin", "oxlint");
  // --no-ignore=vcs: lint.config.mjs decides what is ignored, not .gitignore.
  const child = spawn(
    process.execPath,
    [bin, "--config", config, "--disable-nested-config", "--no-ignore=vcs", "--format", "json", ...paths],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const [code, signal] = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (...status) => resolve(status));
  });
  let report = null;
  try {
    report = JSON.parse(stdout);
  } catch {
    // Not a report: oxlint printed why it could not run.
  }
  // 0 is clean or warnings only, 1 is at least one error.
  if (!Array.isArray(report?.diagnostics) || (code !== 0 && code !== 1)) {
    throw new Error(`oxlint --config ${config} failed (${signal ?? `exit ${code}`}):\n${stderr}${report ? "" : stdout}`);
  }
  return report;
}

/** Oxlint honors its own comments even in the ratchet pass, so they are errors. */
function findOxlintComment(bytes) {
  if (!bytes.includes("oxlint-")) return null;
  const text = bytes.toString("utf8");
  const index = text.search(/(?:\/\/|\/\*)[\s/*]*oxlint-(?:disable|enable)/);
  if (index < 0) return null;
  return {
    ruleId: null,
    severity: 2,
    line: text.slice(0, index).split("\n").length,
    column: 1,
    message: "Use an `eslint-disable` comment. An `oxlint-disable` comment would hide `ade-ui/*` violations from the ratchet.",
  };
}

/** A command line on Windows holds 32,767 characters; past this, lint all of src. */
const MAX_PATHS_LENGTH = 20_000;

/**
 * Lints `root` (apps/desktop). Returns `{ fileCount, lintedCount, results }`
 * with one `{ filePath, messages }` per file, sorted by path.
 *
 * With `cacheFile`, a file whose bytes did not change since the last run keeps
 * its messages: every rule reads one file at a time, so no other file can
 * change them.
 */
export async function lintDesktop({ root = desktopDir, cacheFile = null, onCacheWriteError = null } = {}) {
  const files = listLintFiles(root).sort();
  const fingerprint = cacheFile ? computeLintConfigFingerprint() : null;
  const cached = cacheFile ? loadLintCache(cacheFile, fingerprint) : {};
  const relative = (filePath) => path.relative(root, filePath).split(path.sep).join("/");
  const entries = {};
  // To spot a file that changes while this runs: its messages and its hash may
  // then come from different contents, so they must not go into the cache.
  const version = (filePath) => {
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    return stat ? `${stat.ctimeMs}:${stat.mtimeMs}:${stat.size}` : null;
  };
  const versions = new Map(cacheFile ? files.map((filePath) => [relative(filePath), version(filePath)]) : []);
  const readSources = async () => {
    for (const filePath of files) {
      const bytes = await fs.promises.readFile(filePath);
      const sha256 = cacheFile ? createHash("sha256").update(bytes).digest("base64url") : null;
      const rel = relative(filePath);
      if (sha256 && cached[rel]?.sha256 === sha256) {
        entries[rel] = cached[rel];
        continue;
      }
      const comment = findOxlintComment(bytes);
      entries[rel] = { sha256, messages: comment ? [comment] : [], stale: true };
    }
  };
  const lint = async (paths, expected) => {
    const reports = [];
    for (const config of PASSES) {
      const report = await runOxlint(config, root, paths);
      if (report.number_of_files !== expected) {
        throw new Error(
          `oxlint --config ${config} linted ${report.number_of_files} files, but there are ${expected} to lint. Files added or removed during the run cause this too: run it again.`,
        );
      }
      reports.push(report);
    }
    return reports;
  };

  let reports = [];
  // With no cached entry to reuse, reading the files and linting can overlap.
  if (Object.keys(cached).length === 0) [reports] = await Promise.all([lint([LINT_DIR], files.length), readSources()]);
  else await readSources();
  const stale = Object.keys(entries).filter((rel) => entries[rel].stale);
  if (reports.length === 0 && stale.length > 0) {
    const all = stale.join(" ").length > MAX_PATHS_LENGTH;
    reports = await lint(all ? [LINT_DIR] : stale, all ? files.length : stale.length);
  }

  for (const diagnostic of reports.flatMap((report) => report.diagnostics)) {
    const entry = entries[relative(path.resolve(root, diagnostic.filename ?? "."))];
    if (!entry) throw new Error(`oxlint reported a problem outside the linted files: ${diagnostic.filename}: ${diagnostic.message}`);
    if (!entry.stale) continue;
    const span = diagnostic.labels?.[0]?.span;
    const ruleId = eslintRuleName(diagnostic.code);
    entry.messages.push({
      ruleId,
      // No rule name means a syntax error or a rule that crashed.
      severity: ruleId && diagnostic.severity !== "error" ? 1 : 2,
      line: span?.line ?? 0,
      column: span?.column ?? 0,
      message: diagnostic.message,
    });
  }
  for (const rel of stale) {
    delete entries[rel].stale;
    entries[rel].messages.sort((a, b) => a.line - b.line || a.column - b.column);
  }
  if (cacheFile && (stale.length > 0 || Object.keys(cached).length !== files.length)) {
    const changed = new Set(stale.filter((rel) => version(path.join(root, rel)) !== versions.get(rel)));
    const settled = Object.fromEntries(Object.entries(entries).filter(([rel]) => !changed.has(rel)));
    try {
      saveLintCache(cacheFile, settled, fingerprint);
    } catch (error) {
      if (!onCacheWriteError) throw error;
      onCacheWriteError(error);
    }
  }
  const results = files.map((filePath) => ({ filePath, messages: entries[relative(filePath)].messages }));
  return { fileCount: files.length, lintedCount: stale.length, results };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const started = Date.now();
  const { cacheFile, isDefault } = resolveCacheConfig(args);
  const { fileCount, lintedCount, results } = await lintDesktop({
    cacheFile,
    // Best effort for the implicit local cache: `.ade/cache` can be read-only.
    onCacheWriteError: isDefault
      ? (error) => console.warn(`[lint-ratchet] Warning: failed to write local lint cache (${cacheFile}): ${error.message}`)
      : null,
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);

  const counts = { 1: 0, 2: 0 };
  for (const { filePath, messages } of results) {
    for (const message of messages) counts[message.severity] += 1;
    const shown = args.warnings ? messages : messages.filter((message) => message.severity === 2);
    if (shown.length === 0) continue;
    console.log(`\n${filePath}`);
    for (const m of shown) {
      console.log(`  ${m.line}:${m.column}  ${m.severity === 2 ? "error" : "warning"}  ${m.message}  ${m.ruleId ?? ""}`);
    }
  }
  const errorCount = counts[2];
  console.log(`oxlint: ${plural(fileCount, "file")} in ${seconds}s (${fileCount - lintedCount} cached), ${plural(errorCount, "error")}, ${plural(counts[1], "warning")}${args.warnings ? "" : " (--warnings to list them)"}`);

  const current = countRatchetViolations(results);
  const relativeBaseline = repoRelative(args.baseline);
  const baselineLabel = relativeBaseline.startsWith("..") ? args.baseline : relativeBaseline;

  if (args.update) {
    fs.writeFileSync(args.baseline, serializeBaseline(current));
    const total = Object.values(current).reduce((sum, rules) => sum + Object.values(rules).reduce((a, b) => a + b, 0), 0);
    console.log(`ade-ui ratchet: wrote ${baselineLabel} (${plural(total, "violation")} in ${plural(Object.keys(current).length, "file")}).`);
    process.exitCode = errorCount > 0 ? 1 : 0;
    return;
  }

  let baseline;
  try {
    baseline = parseBaseline(fs.readFileSync(args.baseline, "utf8"));
  } catch (error) {
    console.error(`ade-ui ratchet: cannot read ${baselineLabel}: ${error.message}`);
    console.error("Run `npm run lint:baseline` in apps/desktop to create it.");
    process.exitCode = 1;
    return;
  }

  const { grown, dropped } = compareCounts(baseline, current);
  if (grown.length > 0) {
    const added = grown.reduce((sum, g) => sum + g.after - g.before, 0);
    console.error("");
    console.error(`ade-ui ratchet: ${plural(added, "new ade-ui violation")} (baseline ${baselineLabel}).`);
    console.error("These rules may only go down. Each message below says what to use instead (UI primitives: docs/design/notices.md; the product name: docs/brand/README.md).");
    const byPath = new Map(results.map((r) => [repoRelative(r.filePath), r]));
    let lastFile = null;
    for (const g of grown) {
      if (g.file !== lastFile) console.error(`\n  ${g.file}`);
      lastFile = g.file;
      console.error(`    ${g.rule}: ${g.before} → ${g.after}`);
      for (const m of byPath.get(g.file)?.messages ?? []) {
        if (m.ruleId === g.rule) console.error(`      ${m.line}:${m.column}  ${m.message}`);
      }
    }
    console.error("\nOnly if a violation is genuinely intended (a new shared primitive, or copy that must name the former product), re-run `npm run lint:baseline` and explain why in the PR.");
    process.exitCode = 1;
  } else {
    console.log(`ade-ui ratchet: no new violations against ${baselineLabel}.`);
  }
  if (dropped > 0) {
    console.log(`ade-ui ratchet: ${plural(dropped, "violation")} fixed since the baseline. Run \`npm run lint:baseline\` to lock in ${dropped} fewer.`);
  }
  if (errorCount > 0) process.exitCode = 1;
}

/**
 * True when this file is the script node was asked to run. Compares real paths
 * (symlinked checkouts resolve differently from `import.meta.url`), and
 * case-insensitively on Windows where the drive letter's case can differ.
 */
export function isEntryScript(argvPath, moduleUrl = import.meta.url, platform = process.platform) {
  if (!argvPath) return false;
  let entry;
  try {
    entry = fs.realpathSync.native(path.resolve(argvPath));
  } catch {
    return false;
  }
  const self = fs.realpathSync.native(fileURLToPath(moduleUrl));
  return platform === "win32" ? entry.toLowerCase() === self.toLowerCase() : entry === self;
}

if (isEntryScript(process.argv[1])) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
