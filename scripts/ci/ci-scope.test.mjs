// What a pull request may skip. A wrong answer here merges untested code, so
// these pin the rules that make a skip safe, not today's file lists.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { JOBS, SUITES, everythingReason, plan } from "./ci-scope.mjs";

const REPO = {
  "apps/desktop/vitest.config.ts": "",
  "apps/desktop/src/test/setup.ts": 'import "./safety";',
  "apps/desktop/src/test/safety.ts": "",
  "apps/desktop/src/shared/wire.ts": "export type Wire = 1;",
  "apps/desktop/src/shared/names.ts": "export const NAME = 1;",
  "apps/desktop/src/a.ts": 'import { NAME } from "./shared/names";\n// see docs/guide.md',
  "apps/desktop/src/a.test.ts": 'import { a } from "./a";',
  "apps/desktop/src/b.test.ts": 'const b = await import("./b.js");\nvi.mock("./shared/names");',
  "apps/desktop/src/b.ts": 'import type { Wire } from "./shared/wire";',
  "apps/desktop/src/skills.test.ts": 'const root = new URL("../resources/skills", import.meta.url);',
  "apps/desktop/resources/skills/x/SKILL.md": "",
  "apps/ade-cli/src/cli.ts": 'import { a } from "../../desktop/src/a";',
  "apps/ade-cli/src/cli.test.ts": 'import "./cli";',
  "apps/account-directory/src/index.ts": 'import type { Wire } from "../../desktop/src/shared/wire";',
  "apps/ios/ADE/App.swift": "",
  "docs/guide.md": "",
};
const planFor = (...changed) =>
  plan(changed, { files: Object.keys(REPO), read: (file) => REPO[file], durationsOf: () => new Map() });

test("a test runs when it can reach the change, through any import, mock or other package", () => {
  const { suites, skip } = planFor("apps/desktop/src/shared/names.ts");
  assert.deepEqual(suites["test-desktop"].tests, ["src/a.test.ts", "src/b.test.ts"]);
  assert.deepEqual(suites["test-ade-cli"].tests, ["src/cli.test.ts"]);
  assert.ok(skip.includes("services"));
});

test("a type-only link reaches the type checkers, not the tests", () => {
  const { suites, skip } = planFor("apps/desktop/src/shared/wire.ts");
  assert.deepEqual(suites["test-desktop"].tests, []);
  assert.ok(skip.includes("test-desktop"));
  assert.ok(!skip.includes("typecheck") && !skip.includes("services"));
});

test("a test runs when a file in a folder it reads changes, or its setup does", () => {
  assert.deepEqual(planFor("apps/desktop/resources/skills/x/SKILL.md").suites["test-desktop"].tests, ["src/skills.test.ts"]);
  assert.equal(planFor("apps/desktop/src/test/safety.ts").suites["test-desktop"].tests.length, 3);
});

test("a deleted file still reaches the tests that name it", () => {
  const { "apps/desktop/src/shared/names.ts": _, ...rest } = REPO;
  const { suites } = plan(["apps/desktop/src/shared/names.ts"], {
    files: Object.keys(rest), read: (file) => rest[file], durationsOf: () => new Map(),
  });
  assert.deepEqual(suites["test-desktop"].tests, ["src/a.test.ts", "src/b.test.ts"]);
});

test("an iPhone or docs change skips every skippable job", () => {
  const all = [...Object.keys(JOBS), ...Object.keys(SUITES)].sort();
  assert.deepEqual(planFor("apps/ios/ADE/App.swift", "docs/guide.md").skip.sort(), all);
});

test("whatever all checks stand on, and whatever is unknown, runs everything", () => {
  for (const file of [".github/workflows/ci.yml", ".github/actions/x/action.yml", "scripts/ci/x.sh", "package-lock.json", "apps/desktop/package.json", "apps/desktop/tsconfig.json", "new-place/file.ts"]) {
    assert.ok(everythingReason(["docs/guide.md", file]), file);
  }
  assert.ok(everythingReason([]));
  assert.equal(everythingReason(["docs/guide.md", "apps/desktop/src/a.ts"]), null);
});

test("ci.yml gates exactly the jobs the script may skip, each by its own name", () => {
  const workflow = fs.readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const gated = [...workflow.matchAll(/^  ([\w-]+):\n    needs: (?:scope|\[scope, [\w-]+\])\n    if: \$\{\{ !contains\(fromJSON\(needs\.scope\.outputs\.skip\), '([\w-]+)'\) \}\}$/gm)];
  for (const [, job, name] of gated) assert.equal(name, job);
  assert.deepEqual(gated.map(([, job]) => job).sort(), [...Object.keys(JOBS), ...Object.keys(SUITES)].sort());
});
