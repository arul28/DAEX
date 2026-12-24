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
 *      files; extend an existing owner suite or `it.each` table instead.
 *   8. `no-kitchen-sink-test`: tests must not exceed 1,500 lines (or grow an
 *      already-large suite by another 500-line band).
 *   9. `no-ios-ui-or-sleep-test`: Swift tests under `apps/ios/ADETests` must
 *      not add `UIHostingController`, `Task.sleep`, `Thread.sleep`, or
 *      `XCTSkipUnless` dormant suites.
 *
 * Existing counts are recorded in `scripts/test-hygiene-baseline.json` and may
 * only stay flat or decrease. Run `--update` to rewrite the baseline.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_ROOT = process.cwd();
const DEFAULT_BASELINE = path.join(DEFAULT_ROOT, "scripts", "test-hygiene-baseline.json");

const TEST_ROOTS = [
  "apps/desktop/src",
  "apps/ade-cli/src",
  "apps/account-directory/test",
  "apps/account-directory/src",
  "apps/push-relay/test",
  "apps/tunnel-relay/test",
  "apps/webhook-relay/test",
  "apps/password-key-service/test",
  "packages/sdk/test",
  "packages/chat-ui/test",
  "apps/ios/ADETests",
];
const TS_TEST_FILE_RE = /\.test\.tsx?$/;
const SWIFT_TEST_FILE_RE = /\.swift$/;
const KITCHEN_SINK_LINE_LIMIT = 1500;
const KITCHEN_SINK_BAND_LINES = 500;

// Matches readFileSync/readFile targeting repository source/style/workflow files
// (avoids flagging temp test YAML data like `local.yaml` by restricting YAML to `.github/`).
const SOURCE_READ_RE =
  /\b(?:readFileSync|readFile)\s*\([^)\n;]{0,240}?(?:\.(?:ts|tsx|swift|css)\b|\.github[^)\n;]{0,120}?\.ya?ml\b)/g;

const DOM_RENDER_RE =
  /@vitest-environment\s+(?:jsdom|happy-dom)\b|from\s+["']@testing-library\/react["']|\brenderTo(?:StaticMarkup|String)\s*\(/;

const SKIPPED_TEST_RE =
  /\b(?:it|test|describe)(?:\.(?:concurrent|sequential|fails|each\s*\([^)\n]*\)))*\.(?:skip|todo|only)(?:\.(?:each|concurrent|sequential|fails))*\s*(?:\(|`)/g;

const WALL_CLOCK_SLEEP_AT_RE =
  /^new\s+Promise\s*(?:<[^>\n]+>)?\s*\(\s*(?:(?:\(\s*\w+(?:\s*:\s*[^)\n]+)?\s*\)|\w+)\s*=>|function\s*(?:\w+\s*)?\(\s*\w+(?:\s*:\s*[^)\n]+)?\s*\))\s*(?:\{\s*(?:return\s+)?)?(?:(?:globalThis|window)\.)?setTimeout\s*\(/;

const BEFORE_HOOK_BRACE_RE = /\b(?:beforeEach|beforeAll)\s*\(\s*(?:async\s*)?(?:\([^)]*\)\s*=>|function\b[^{]*)\s*$/;
const AFTER_HOOK_BRACE_RE = /\b(?:afterEach|afterAll)\s*\(\s*(?:async\s*)?(?:\([^)]*\)\s*=>|function\b[^{]*)\s*$/;
const TEST_CALLBACK_BRACE_RE = /\b(?:it|test)(?:\.\w+(?:\([^)\n]*\))?)*\s*\([\s\S]{0,240}?(?:=>|function\b[^{]*)\s*$/;
const INLINE_BEFORE_FAKE_RE = /\b(?:beforeEach|beforeAll)\s*\(\s*(?:async\s*)?\([^)]*\)\s*=>\s*$/;
const INLINE_AFTER_REAL_RE = /\b(?:afterEach|afterAll)\s*\(\s*(?:async\s*)?\([^)]*\)\s*=>\s*$/;

/**
 * Counts wall-clock `new Promise((r) => setTimeout(r, ...))` waits while
 * honoring suite-scoped `beforeEach`/`beforeAll` `vi.useFakeTimers()` hooks
 * and per-test `vi.useFakeTimers()` / `vi.useRealTimers()` transitions.
 */
function countWallClockSleeps(source) {
  // Every counted wait contains this literal, so the scan would return 0 anyway.
  if (!source.includes("setTimeout")) return 0;
  let depth = 0;
  const blockStack = [];
  const suiteFakeTimerDepths = new Set();
  let testTimerOverride = null;
  let count = 0;

  const isInHook = (kind) => blockStack.some((b) => b.kind === kind);

  for (let i = 0; i < source.length; ) {
    const ch = source[i];
    const next = source[i + 1];

    // Skip comments and string literals so braces/tokens inside them are ignored.
    if (ch === "/" && next === "/") {
      const nl = source.indexOf("\n", i + 2);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === "/" && next !== "/" && next !== "*") {
      const before = source.slice(Math.max(0, i - 32), i).trimEnd();
      const prevChar = before.at(-1) ?? "";
      const isRegexStart =
        !prevChar ||
        "([{,;:!?=+-*%&|^~<>".includes(prevChar) ||
        /\b(?:return|throw|case|in|of|typeof|void|delete|await|yield)$/.test(before);
      if (isRegexStart) {
        i += 1;
        let inClass = false;
        while (i < source.length && source[i] !== "\n") {
          if (source[i] === "\\") {
            i += 2;
            continue;
          }
          if (source[i] === "[") inClass = true;
          else if (source[i] === "]") inClass = false;
          else if (source[i] === "/" && !inClass) {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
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

    if (ch === "n" && source.startsWith("new", i)) {
      const match = WALL_CLOCK_SLEEP_AT_RE.exec(source.slice(i, i + 200));
      if (match) {
        const fakeActive = testTimerOverride !== null ? testTimerOverride === "fake" : suiteFakeTimerDepths.size > 0;
        if (!fakeActive) {
          count += 1;
        }
        // Advance only past `new` so any `{` inside a braced callback is still tracked.
        i += 3;
        continue;
      }
    }

    i += 1;
  }

  return count;
}

const TS_TEST_CASE_RE = /\b(?:it|test)(?:\.(?:concurrent|sequential|fails|skipIf|runIf|each\s*\([^)\n]*\)))*\s*(?:\(|`)/g;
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

function kitchenSinkBands(lines) {
  if (lines <= KITCHEN_SINK_LINE_LIMIT) return 0;
  return Math.floor((lines - KITCHEN_SINK_LINE_LIMIT - 1) / KITCHEN_SINK_BAND_LINES) + 1;
}

export function analyzeSwiftTestSource(source) {
  const counts = {};
  const uiOrSleeps = source.match(SWIFT_UI_OR_SLEEP_RE)?.length ?? 0;
  if (uiOrSleeps > 0) {
    counts["no-ios-ui-or-sleep-test"] = uiOrSleeps;
  }
  const bands = kitchenSinkBands(countLines(source));
  if (bands > 0) {
    counts["no-kitchen-sink-test"] = bands;
  }
  const testCases = source.match(SWIFT_TEST_CASE_RE)?.length ?? 0;
  if (testCases > 0 && testCases <= 2) {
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

  if (filePath.endsWith(".test.tsx")) {
    counts["no-tsx-test-file"] = 1;
  }

  const bands = kitchenSinkBands(countLines(source));
  if (bands > 0) {
    counts["no-kitchen-sink-test"] = bands;
  }

  if (filePath) {
    const testCases = source.match(TS_TEST_CASE_RE)?.length ?? 0;
    if (testCases > 0 && testCases <= 2) {
      counts["no-splinter-test-file"] = 1;
    }
  }

  return counts;
}

function listTestFiles(root) {
  const found = [];
  const walk = (relDir, isSwiftRoot) => {
    const abs = path.join(root, relDir);
    if (!fs.existsSync(abs)) return;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "generated") continue;
        walk(rel, isSwiftRoot);
      } else if (entry.isFile() && (isSwiftRoot ? SWIFT_TEST_FILE_RE : TS_TEST_FILE_RE).test(entry.name)) {
        found.push(rel);
      }
    }
  };
  for (const dir of TEST_ROOTS) walk(dir, dir.startsWith("apps/ios/"));
  return found.sort();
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

export function compareHygieneCounts(baseline, current) {
  const grown = [];
  let dropped = 0;
  for (const [file, rules] of Object.entries(current)) {
    for (const [rule, after] of Object.entries(rules)) {
      const before = baseline[file]?.[rule] ?? 0;
      if (after > before) grown.push({ file, rule, before, after });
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

const isDirectRun = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirectRun) {
  const update = process.argv.includes("--update");
  const current = scanTestHygiene(DEFAULT_ROOT);
  if (update) {
    fs.writeFileSync(DEFAULT_BASELINE, `${JSON.stringify({ version: 1, files: current }, null, 2)}\n`, "utf8");
    const total = Object.values(current).reduce(
      (sum, r) => sum + Object.values(r).reduce((a, b) => a + b, 0),
      0,
    );
    console.log(`Updated ${path.relative(DEFAULT_ROOT, DEFAULT_BASELINE)} (${Object.keys(current).length} files, ${total} items).`);
    process.exit(0);
  }
  const baseline = JSON.parse(fs.readFileSync(DEFAULT_BASELINE, "utf8")).files ?? {};
  const { grown, dropped } = compareHygieneCounts(baseline, current);
  if (grown.length > 0) {
    console.error("Test hygiene ratchet failed (see .agents/skills/test/SKILL.md — default is zero new tests):");
    for (const g of grown) {
      console.error(`- ${g.file} [${g.rule}]: ${g.before} -> ${g.after}`);
    }
    process.exit(1);
  }
  console.log(
    `Test hygiene ratchet passed${dropped > 0 ? ` (${dropped} fewer violation(s); run --update to tighten baseline)` : ""}.`,
  );
}
