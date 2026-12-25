#!/usr/bin/env node
/**
 * Ratcheted test-hygiene check enforcing the mechanically checkable rules
 * from `.agents/skills/test/SKILL.md` ("Test value rules"):
 *
 *   1. `no-source-file-read`: tests must not read source/config files
 *      (`.ts`, `.tsx`, `.swift`, `.css`, `.github/*.yml`) via readFileSync/readFile
 *      to assert on code text (change-detector tests).
 *   2. `no-over-mocked-test`: a test file must not have more `vi.mock(`
 *      declarations than `expect(` assertions.
 *   3. `no-dom-render-test`: tests must not add new jsdom/happy-dom or
 *      React DOM render suites (`@vitest-environment jsdom|happy-dom`,
 *      `@testing-library/react`, `renderToStaticMarkup`, `renderToString`).
 *   4. `no-wall-clock-sleep`: tests must not introduce wall-clock sleeps
 *      (`new Promise((r) => setTimeout(r, ...))`); wait on events/promises
 *      or use fake timers instead.
 *   5. `no-skipped-test`: tests must not commit unconditional `.skip(`,
 *      `.todo(`, or `.only(` blocks (`skipIf`/`runIf` are allowed).
 *   6. `no-tsx-test-file`: tests must not add new `.test.tsx` component render
 *      suites (verify UI visually in the running app instead).
 *   7. `no-splinter-test-file`: tests must not create tiny 1-2 test splinter
 *      files; extend an existing owner suite or `it.each` table instead. Each
 *      row of an `it.each` table counts as one test.
 *   8. `no-kitchen-sink-test`: tests must not exceed 1,500 lines, and a suite
 *      that already does must not grow by a single line. The recorded number is
 *      the file's exact line count.
 *   9. `no-ios-ui-or-sleep-test`: Swift tests must not add
 *      `UIHostingController`, `Task.sleep`, `Thread.sleep`, or `XCTSkipUnless`
 *      dormant suites.
 *
 * Every JavaScript, TypeScript and Swift test file git knows about is checked,
 * in any folder, so a new package or script folder is covered from its first
 * test. Honest code must not fail, so a table this script cannot read is never
 * a splinter.
 *
 * Existing counts are recorded in `scripts/test-hygiene-baseline.json` and may
 * only stay flat or decrease. Run `--update` to rewrite the baseline; it prints
 * every count it raised. A branch answers only for its own growth: when main
 * already has a higher count than the baseline, main's count is the limit, so two
 * merged branches that grew one file do not fail the next one. On main itself
 * the baseline alone is the limit.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveBaseRef } from "./check-repo-invariants.mjs";

const DEFAULT_ROOT = process.cwd();
const DEFAULT_BASELINE = path.join(DEFAULT_ROOT, "scripts", "test-hygiene-baseline.json");

const TS_TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const COMPONENT_TEST_FILE_RE = /\.(?:test|spec)\.[jt]sx$/;
// Every Swift file in a test target: `apps/ios/ADETests/…`, `native/*/Tests/…`.
const SWIFT_TEST_FILE_RE = /(?:^|\/)\w*Tests\/.*\.swift$/;
const KITCHEN_SINK_LINE_LIMIT = 1500;
const SPLINTER_TEST_LIMIT = 2;

// Matches readFileSync/readFile targeting repository source/style/workflow files
// (avoids flagging temp test YAML data like `local.yaml` by restricting YAML to `.github/`).
// `ade.files.readFile(…)` is DAEX's own Files API, not a read from this repository.
const SOURCE_READ_RE =
  /(?<!\bade\.files\.)\b(?:readFileSync|readFile)\s*\([^)\n;]{0,240}?(?:\.(?:ts|tsx|swift|css)\b|\.github[^)\n;]{0,120}?\.ya?ml\b)/g;

const DOM_RENDER_RE =
  /@vitest-environment\s+(?:jsdom|happy-dom)\b|["']@testing-library\/react(?:\/pure)?["']|\brenderTo(?:StaticMarkup|String)\s*\(/;

const SKIPPED_TEST_RE =
  /\b(?:it|test|describe)(?:\.(?:concurrent|sequential|fails|each\s*\([^)\n]*\)))*\.(?:skip|todo|only)(?:\.(?:each|concurrent|sequential|fails))*\s*(?:\(|`)/g;

const WALL_CLOCK_SLEEP_AT_RE =
  /^new\s+Promise\s*(?:<[^>\n]+>)?\s*\(\s*(?:(?:\(\s*\w+(?:\s*:\s*[^)\n]+)?\s*\)|\w+)\s*=>|function\s*(?:\w+\s*)?\(\s*\w+(?:\s*:\s*[^)\n]+)?\s*\))\s*(?:\{\s*(?:return\s+)?)?(?:(?:globalThis|window)\.)?setTimeout\s*\(/;

// A wait that also names `reject`. One that only rejects is a time limit, not a sleep.
const TWO_PARAMETER_SLEEP_AT_RE =
  /^new\s+Promise\s*(?:<[^>\n]+>)?\s*\(\s*\(\s*(\w+)\s*,[^)\n]*\)\s*=>\s*\{?\s*(?:return\s+)?(?:(?:globalThis|window)\.)?setTimeout\s*\(\s*(?:\(\)\s*=>\s*\{?\s*)?\1\b/;
const SLEEP_IMPORT_RE =
  /^[ \t]*import\s*(?:(?:\*\s*as\s+)?(\w+)|\{[^}]*\bsetTimeout\b(?:\s+as\s+(\w+))?[^}]*\})\s*from\s*["'](?:node:)?timers\/promises["']/m;

const BEFORE_HOOK_BRACE_RE = /\b(?:beforeEach|beforeAll)\s*\(\s*(?:async\s*)?(?:\([^)]*\)\s*=>|function\b[^{]*)\s*$/;
const AFTER_HOOK_BRACE_RE = /\b(?:afterEach|afterAll)\s*\(\s*(?:async\s*)?(?:\([^)]*\)\s*=>|function\b[^{]*)\s*$/;
const TEST_CALLBACK_BRACE_RE = /\b(?:it|test)(?:\.\w+(?:\([^)\n]*\))?)*\s*\([\s\S]{0,240}?(?:=>|function\b[^{]*)\s*$/;
const INLINE_BEFORE_FAKE_RE = /\b(?:beforeEach|beforeAll)\s*\(\s*(?:async\s*)?\([^)]*\)\s*=>\s*$/;
const INLINE_AFTER_REAL_RE = /\b(?:afterEach|afterAll)\s*\(\s*(?:async\s*)?\([^)]*\)\s*=>\s*$/;

/**
 * The index just past the comment, string, template or regex literal that starts
 * at `i`, or `i` itself when none does, so a scan never reads braces, commas or
 * calls that are only text.
 */
function skipLiteral(source, i) {
  const ch = source[i];
  if (ch === "/") {
    const next = source[i + 1];
    if (next === "/") {
      const nl = source.indexOf("\n", i + 2);
      return nl === -1 ? source.length : nl + 1;
    }
    if (next === "*") {
      const end = source.indexOf("*/", i + 2);
      return end === -1 ? source.length : end + 2;
    }
    const before = source.slice(Math.max(0, i - 32), i).trimEnd();
    const prevChar = before.at(-1) ?? "";
    const isRegexStart =
      !prevChar ||
      "([{,;:!?=+-*%&|^~<>".includes(prevChar) ||
      /\b(?:return|throw|case|in|of|typeof|void|delete|await|yield)$/.test(before);
    if (!isRegexStart) return i;
    let inClass = false;
    let j = i + 1;
    while (j < source.length && source[j] !== "\n") {
      if (source[j] === "\\") {
        j += 2;
        continue;
      }
      if (source[j] === "[") inClass = true;
      else if (source[j] === "]") inClass = false;
      else if (source[j] === "/" && !inClass) return j + 1;
      j += 1;
    }
    return j;
  }
  if (ch === "'" || ch === '"' || ch === "`") {
    let j = i + 1;
    while (j < source.length) {
      if (source[j] === "\\") {
        j += 2;
        continue;
      }
      if (source[j] === ch) return j + 1;
      // Quotes end with their line, so an apostrophe in JSX text hides one line at most.
      if (source[j] === "\n" && ch !== "`") return j;
      // A template's `${…}` is code, and may hold templates of its own.
      j = ch === "`" && source[j] === "$" && source[j + 1] === "{" ? readGroup(source, j + 1).end : j + 1;
    }
    return j;
  }
  return i;
}

/**
 * Reads the bracket group that opens at `open`. Returns the index just past its
 * closing bracket and how many comma-separated items it holds at the top level:
 * Infinity with a `...spread`, whose length is not in the text.
 */
function readGroup(source, open) {
  let depth = 0;
  let items = 0;
  let inItem = false;
  for (let i = open; i < source.length; ) {
    const afterLiteral = skipLiteral(source, i);
    if (afterLiteral !== i) {
      const isComment = source[i] === "/" && (source[i + 1] === "/" || source[i + 1] === "*");
      if (!isComment) inItem = true;
      i = afterLiteral;
      continue;
    }
    const ch = source[i];
    if ("([{".includes(ch)) {
      depth += 1;
      if (depth > 1) inItem = true;
    } else if (")]}".includes(ch)) {
      depth -= 1;
      if (depth === 0) return { end: i + 1, items: items + (inItem ? 1 : 0) };
    } else if (ch === "," && depth === 1) {
      if (inItem) items += 1;
      inItem = false;
    } else if (!/\s/.test(ch)) {
      if (depth === 1 && !inItem && source.startsWith("...", i)) items = Infinity;
      inItem = true;
    }
    i += 1;
  }
  return { end: source.length, items: items + (inItem ? 1 : 0) };
}

/**
 * Counts wall-clock `new Promise((r) => setTimeout(r, ...))` waits and calls of
 * a `setTimeout` imported from `timers/promises`, while honoring suite-scoped
 * `beforeEach`/`beforeAll` `vi.useFakeTimers()` hooks and per-test
 * `vi.useFakeTimers()` / `vi.useRealTimers()` transitions.
 */
function countWallClockSleeps(source) {
  // Every counted wait contains this literal, so the scan would return 0 anyway.
  if (!source.includes("setTimeout")) return 0;
  let depth = 0;
  const blockStack = [];
  const suiteFakeTimerDepths = new Set();
  let testTimerOverride = null;
  let count = 0;

  const sleepImport = SLEEP_IMPORT_RE.exec(source);
  const sleepName = sleepImport?.[1] ? `${sleepImport[1]}\\.setTimeout` : (sleepImport?.[2] ?? "setTimeout");
  const sleepCallRe = sleepImport && new RegExp(`(?<![\\w$.])${sleepName}\\s*\\(`, "y");

  const isInHook = (kind) => blockStack.some((b) => b.kind === kind);

  for (let i = 0; i < source.length; ) {
    const ch = source[i];
    const afterLiteral = skipLiteral(source, i);
    if (afterLiteral !== i) {
      i = afterLiteral;
      continue;
    }

    if (ch === "{") {
      const prefix = source.slice(Math.max(0, i - 260), i);
      let kind = "other";
      if (BEFORE_HOOK_BRACE_RE.test(prefix)) kind = "before";
      else if (AFTER_HOOK_BRACE_RE.test(prefix)) kind = "after";
      else if (TEST_CALLBACK_BRACE_RE.test(prefix)) kind = "test";
      depth += 1;
      blockStack.push({ depth, kind });
      i += 1;
      continue;
    }

    if (ch === "}") {
      while (blockStack.length > 0 && blockStack[blockStack.length - 1].depth >= depth) {
        const popped = blockStack.pop();
        if (popped.kind === "test") {
          testTimerOverride = null;
        }
      }
      depth = Math.max(0, depth - 1);
      for (const d of suiteFakeTimerDepths) {
        if (d > depth) suiteFakeTimerDepths.delete(d);
      }
      i += 1;
      continue;
    }

    if (ch === "v" && source.startsWith("vi.useFakeTimers", i)) {
      const after = source.slice(i + "vi.useFakeTimers".length);
      if (/^\s*\(/.test(after)) {
        const beforeHook = blockStack.findLast((b) => b.kind === "before");
        if (beforeHook) {
          suiteFakeTimerDepths.add(beforeHook.depth - 1);
        } else if (INLINE_BEFORE_FAKE_RE.test(source.slice(Math.max(0, i - 80), i))) {
          suiteFakeTimerDepths.add(depth);
        } else {
          testTimerOverride = "fake";
        }
        i += "vi.useFakeTimers".length;
        continue;
      }
    }

    if (ch === "v" && source.startsWith("vi.useRealTimers", i)) {
      const after = source.slice(i + "vi.useRealTimers".length);
      if (/^\s*\(/.test(after)) {
        const beforeHook = blockStack.findLast((b) => b.kind === "before");
        if (beforeHook) {
          suiteFakeTimerDepths.delete(beforeHook.depth - 1);
        } else if (!isInHook("after") && !INLINE_AFTER_REAL_RE.test(source.slice(Math.max(0, i - 80), i))) {
          testTimerOverride = "real";
        }
        i += "vi.useRealTimers".length;
        continue;
      }
    }

    let isWait = sleepCallRe && matchAt(sleepCallRe, source, i);
    if (ch === "n" && source.startsWith("new", i)) {
      const wait = source.slice(i, i + 200);
      isWait = WALL_CLOCK_SLEEP_AT_RE.test(wait) || TWO_PARAMETER_SLEEP_AT_RE.test(wait);
    }
    if (isWait) {
      const fakeActive = testTimerOverride !== null ? testTimerOverride === "fake" : suiteFakeTimerDepths.size > 0;
      if (!fakeActive) count += 1;
    }

    // One step only, so any `{` inside a braced callback is still tracked.
    i += 1;
  }

  return count;
}

const TEST_CALL_RE = /(?:\bt\.|(?<![\w$.]))(?:it|test|(describe))(?=\s*[.(])/y;
const TEST_MODIFIER_RE = /\s*\.\s*(?:(?:concurrent|sequential|fails)\b|(skipIf|runIf|each|for)(?=\s*[<(`]))/y;

/** `regex` (sticky) matched at `index`, or null. */
function matchAt(regex, source, index) {
  regex.lastIndex = index;
  return regex.exec(source);
}

/** The first index from `i` that holds one of `stops`, outside literals, bracket groups and `=>`. */
function findOutsideGroups(source, i, stops) {
  while (i < source.length) {
    const afterLiteral = skipLiteral(source, i);
    if (source.startsWith("=>", i)) i += 2;
    else if (stops.includes(source[i])) break;
    else if (afterLiteral !== i) i = afterLiteral;
    else if ("([{".includes(source[i])) i = readGroup(source, i).end;
    else i += 1;
  }
  return i;
}

/** The "(" or "`" of a call whose name ends at `i`, past any `<type arguments>`. */
function findCallOpen(source, i) {
  let angles = 0;
  let at = findOutsideGroups(source, i, "<(`");
  while (source[at] === "<" || (angles > 0 && source[at] === ">")) {
    angles += source[at] === "<" ? 1 : -1;
    at = findOutsideGroups(source, at + 1, angles > 0 ? "<>" : "<(`");
  }
  return at;
}

/** Items of the array literal at `open`; Infinity when a method makes another array of it. */
function countArrayItems(source, open) {
  const { end, items } = readGroup(source, open);
  return matchAt(/\s*\./y, source, end) ? Infinity : items;
}

/**
 * Rows in the table argument that opens at `open`: an array literal, or the name
 * of an array literal in the same file. Infinity for a table this cannot read.
 */
function countTableRows(source, open) {
  const literal = matchAt(/\((?:\s|\/\/[^\n]*\n|\/\*(?:[^*]|\*(?!\/))*\*\/)*(?=\[)/y, source, open);
  if (literal) return countArrayItems(source, open + literal[0].length);
  const name = matchAt(/\(\s*([A-Za-z_$][\w$]*)\s*\)/y, source, open)?.[1];
  const declared = name && new RegExp(`\\bconst\\s+${name.replaceAll("$", "\\$")}(?![\\w$])`).exec(source);
  if (!declared) return Infinity;
  const equals = findOutsideGroups(source, declared.index + declared[0].length, "=;");
  const value = matchAt(/=\s*(?=\[)/y, source, equals);
  return value ? countArrayItems(source, equals + value[0].length) : Infinity;
}

/**
 * Number of tests in `source`, one per table row, counted no further than
 * `limit`. The extra rows of a `describe.each` count on top of the tests in it.
 */
function countTestCases(source, limit) {
  let count = 0;
  for (let i = 0; i < source.length && count < limit; ) {
    const afterLiteral = skipLiteral(source, i);
    if (afterLiteral !== i) {
      i = afterLiteral;
      continue;
    }
    const call = matchAt(TEST_CALL_RE, source, i);
    if (!call) {
      i += 1;
      continue;
    }
    i += call[0].length;
    let rows = 1;
    for (let modifier = matchAt(TEST_MODIFIER_RE, source, i); modifier; modifier = matchAt(TEST_MODIFIER_RE, source, i)) {
      i += modifier[0].length;
      if (!modifier[1]) continue;
      i = findCallOpen(source, i);
      if (source[i] === "`") {
        // A tagged table: one line of headings, then one line for each row.
        const end = skipLiteral(source, i);
        rows = Math.max(1, source.slice(i + 1, end - 1).split("\n").filter((line) => line.trim()).length - 1);
        i = end;
        continue;
      }
      if (modifier[1] === "each" || modifier[1] === "for") rows = countTableRows(source, i);
      i = readGroup(source, i).end;
    }
    if (matchAt(/\s*\(/y, source, i)) count += call[1] ? rows - 1 : rows;
  }
  return count;
}

const SWIFT_TEST_CASE_RE = /\bfunc\s+test\w+\s*\(/g;
const SWIFT_UI_OR_SLEEP_RE = /\b(?:UIHostingController|Task\.sleep|Thread\.sleep|XCTSkipUnless)\b/g;

function countLines(source) {
  if (!source) return 0;
  let lines = 1;
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) lines += 1;
  }
  return source.endsWith("\n") ? lines - 1 : lines;
}

export function analyzeSwiftTestSource(source) {
  const counts = {};
  const uiOrSleeps = source.match(SWIFT_UI_OR_SLEEP_RE)?.length ?? 0;
  if (uiOrSleeps > 0) {
    counts["no-ios-ui-or-sleep-test"] = uiOrSleeps;
  }
  const lines = countLines(source);
  if (lines > KITCHEN_SINK_LINE_LIMIT) {
    counts["no-kitchen-sink-test"] = lines;
  }
  const testCases = source.match(SWIFT_TEST_CASE_RE)?.length ?? 0;
  if (testCases > 0 && testCases <= SPLINTER_TEST_LIMIT) {
    counts["no-splinter-test-file"] = 1;
  }
  return counts;
}

export function analyzeTestSource(source, filePath = "") {
  if (filePath.endsWith(".swift")) {
    return analyzeSwiftTestSource(source);
  }
  const counts = {};
  const sourceReads = source.match(SOURCE_READ_RE)?.length ?? 0;
  if (sourceReads > 0) {
    counts["no-source-file-read"] = sourceReads;
  }

  const mockCount = (source.match(/\bvi\.mock\s*\(/g) ?? []).length;
  const expectCount = (source.match(/\bexpect\s*\(/g) ?? []).length;
  if (mockCount > 0 && mockCount > expectCount) {
    counts["no-over-mocked-test"] = mockCount - expectCount;
  }

  if (DOM_RENDER_RE.test(source)) {
    counts["no-dom-render-test"] = 1;
  }

  const sleeps = countWallClockSleeps(source);
  if (sleeps > 0) {
    counts["no-wall-clock-sleep"] = sleeps;
  }

  const skipped = source.match(SKIPPED_TEST_RE)?.length ?? 0;
  if (skipped > 0) {
    counts["no-skipped-test"] = skipped;
  }

  if (COMPONENT_TEST_FILE_RE.test(filePath)) {
    counts["no-tsx-test-file"] = 1;
  }

  const lines = countLines(source);
  if (lines > KITCHEN_SINK_LINE_LIMIT) {
    counts["no-kitchen-sink-test"] = lines;
  }

  if (filePath) {
    const testCases = countTestCases(source, SPLINTER_TEST_LIMIT + 1);
    if (testCases > 0 && testCases <= SPLINTER_TEST_LIMIT) {
      counts["no-splinter-test-file"] = 1;
    }
  }

  return counts;
}

/** Test files git tracks, plus new ones it does not ignore. */
function listTestFiles(root) {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  })
    .split("\0")
    .filter(
      (rel) =>
        (TS_TEST_FILE_RE.test(rel) || SWIFT_TEST_FILE_RE.test(rel)) &&
        fs.statSync(path.join(root, rel), { throwIfNoEntry: false })?.isFile(),
    )
    .sort();
}

export function scanTestHygiene(root = DEFAULT_ROOT) {
  const counts = {};
  for (const rel of listTestFiles(root)) {
    const src = fs.readFileSync(path.join(root, rel), "utf8");
    const fileCounts = analyzeTestSource(src, rel);
    if (Object.keys(fileCounts).length > 0) {
      counts[rel] = fileCounts;
    }
  }
  return counts;
}

/**
 * The commit this branch left main, or "" when git cannot say. Also "" on main
 * itself: there it is the checked commit, and no count is above its own.
 */
function resolveBranchPoint(root) {
  const base = resolveBaseRef(root);
  if (!base) return "";
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", windowsHide: true }).trim();
  return base === head ? "" : base;
}

/** Rule counts of a file at the commit this branch left main; none on main or when git cannot say. */
export function readCountsOnMain(root) {
  let base;
  return (file) => {
    base ??= resolveBranchPoint(root);
    if (!base) return {};
    try {
      const source = execFileSync("git", ["show", `${base}:${file}`], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      return analyzeTestSource(source, file);
    } catch {
      return {};
    }
  };
}

/**
 * `grown` lists every file/rule above its baseline, including files the baseline
 * never saw; `dropped` is how many recorded file/rule counts are now lower.
 * `countsOnMain(file)` raises the limit of a file that main already grew.
 */
export function compareHygieneCounts(baseline, current, countsOnMain = () => ({})) {
  const grown = [];
  let dropped = 0;
  for (const [file, rules] of Object.entries(current)) {
    for (const [rule, after] of Object.entries(rules)) {
      let before = baseline[file]?.[rule] ?? 0;
      if (after > before) before = Math.max(before, countsOnMain(file)[rule] ?? 0);
      if (after > before) grown.push({ file, rule, before, after });
    }
  }
  for (const [file, rules] of Object.entries(baseline)) {
    for (const [rule, before] of Object.entries(rules)) {
      const after = current[file]?.[rule] ?? 0;
      if (after < before) dropped += 1;
    }
  }
  grown.sort((a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule));
  return { grown, dropped };
}

const isDirectRun = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirectRun) {
  const update = process.argv.includes("--update");
  const current = scanTestHygiene(DEFAULT_ROOT);
  const baseline = JSON.parse(fs.readFileSync(DEFAULT_BASELINE, "utf8")).files ?? {};
  const { grown, dropped } = compareHygieneCounts(baseline, current, update ? undefined : readCountsOnMain(DEFAULT_ROOT));
  if (update) {
    fs.writeFileSync(DEFAULT_BASELINE, `${JSON.stringify({ version: 1, files: current }, null, 2)}\n`, "utf8");
    console.log(
      `Updated ${path.relative(DEFAULT_ROOT, DEFAULT_BASELINE)} (${Object.keys(current).length} files; ${grown.length} count(s) raised, ${dropped} lowered).`,
    );
    for (const g of grown) console.log(`- raised ${g.file} [${g.rule}]: ${g.before} -> ${g.after}`);
    process.exit(0);
  }
  if (grown.length > 0) {
    console.error("Test hygiene ratchet failed (see .agents/skills/test/SKILL.md — default is zero new tests):");
    for (const g of grown) {
      console.error(`- ${g.file} [${g.rule}]: ${g.before} -> ${g.after}`);
    }
    process.exit(1);
  }
  console.log(
    `Test hygiene ratchet passed${dropped > 0 ? ` (${dropped} count(s) are lower; run --update to tighten baseline)` : ""}.`,
  );
}
