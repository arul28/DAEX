// What a pull request may skip. A wrong answer here merges untested code, so
// these pin the rules that make a skip safe, not today's file lists.
import assert from "node:assert/strict";
import { test } from "node:test";
import { JOBS, SUITES, everythingReason, fullPlan, plan } from "./ci-scope.mjs";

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
  "apps/account-directory/package.json": '{"scripts":{"typecheck":"node ../../scripts/run-sized.mjs tsc"}}',
  "apps/ios/ADE/App.swift": "",
  "apps/web/src/site.ts": 'import { NAME } from "../../desktop/src/shared/names";',
  "scripts/run-sized.mjs": "",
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

test("the site builds in packages for direct and shared changes, independent of the desktop build", () => {
  const { skip } = planFor("apps/web/src/site.ts");
  assert.ok(skip.includes("build") && !skip.includes("packages"));
  const shared = planFor("apps/desktop/src/shared/names.ts").skip;
  assert.ok(!shared.includes("build") && !shared.includes("packages"));
});

test("a server-only change skips the web build unless the client can reach it", () => {
  const main = "apps/desktop/src/main/";
  const isolated = main + "server.ts";
  const dependency = "apps/ade-cli/src/bridge/index.ts";
  const repo = {
    [isolated]: "",
    [dependency]: "",
    [main + "adapter.ts"]: 'export * from "../../../ade-cli/src/bridge";',
    [main + "worker.ts"]: "",
    [main + "raw.ts"]: "",
    [main + "url.ts"]: "",
    "apps/desktop/src/renderer/client.ts": [
      'import "../main/adapter";', 'import(`../main/worker?worker`);',
      'import raw from "../main/raw.ts?raw";', 'import url from "../main/url.ts?url";',
    ].join("\n"),
    "apps/desktop/vite.webclient.config.ts": "",
    "docs/note.md": "",
  };
  const skips = (...files) => plan(files, {
    files: Object.keys(repo), read: (file) => repo[file], durationsOf: () => new Map(),
  }).skip;
  const skip = skips(isolated, "docs/note.md");
  assert.ok(skip.includes("build-webclient"));
  assert.ok(!skip.includes("build") && !skip.includes("typecheck"));
  for (const change of [
    [dependency], [main + "adapter.ts"], [main + "worker.ts"], [main + "raw.ts"], [main + "url.ts"],
    [isolated, "apps/desktop/vite.webclient.config.ts"],
    [main + "deleted.ts"], [main + "old.ts", isolated],
  ]) assert.ok(!skips(...change).includes("build-webclient"), change.join(", "));
});

test("even an unscoped PR runs every check but leaves cache writes to main", () => {
  assert.deepEqual(fullPlan().skip, []);
  assert.deepEqual(fullPlan({ warmCaches: false }), { ...fullPlan(), skip: ["install"] });
});

test("whatever all checks stand on, and whatever is unknown, runs everything", () => {
  for (const file of [".github/workflows/ci.yml", ".github/actions/x/action.yml", "scripts/ci/x.sh", "package-lock.json", "apps/desktop/package.json", "apps/desktop/tsconfig.json", "new-place/file.ts"]) {
    assert.ok(everythingReason(["docs/guide.md", file]), file);
  }
  assert.ok(everythingReason([]));
  assert.equal(everythingReason(["docs/guide.md", "apps/desktop/src/a.ts"]), null);
  assert.equal(everythingReason(["guides/example.mdx", "media/diagram.svg", "docs.json"]), null);
  assert.ok(everythingReason(["guides/example.ts"]));
  assert.ok(everythingReason(["new-place/example.mdx"]));
});

test("a helper that a package.json script runs reaches the jobs of that package", () => {
  assert.ok(!planFor("scripts/run-sized.mjs").skip.includes("services"));
});

test("the runtime-binaries label keeps the runtime build, whatever changed", () => {
  for (const helper of ["officialNodeBinary", "lockedPackage"]) {
    assert.ok(!planFor(`scripts/release-tools/${helper}.mjs`).skip.includes("build-runtime-binaries"));
  }
  const repo = { files: Object.keys(REPO), read: (file) => REPO[file], durationsOf: () => new Map() };
  const { skip } = plan(["docs/guide.md"], repo, ["runtime-binaries"]);
  assert.ok(!skip.includes("build-runtime-binaries"));
  assert.ok(skip.includes("native-helpers"));
  assert.ok(skip.includes("build"));
});

test("a native helper change selects helpers independently of runtime packaging", () => {
  const { skip } = planFor("apps/desktop/native/ADEDesktopDriverWin/src/capture.cpp");
  assert.ok(!skip.includes("native-helpers"));
  assert.ok(skip.includes("build-runtime-binaries"));
});
