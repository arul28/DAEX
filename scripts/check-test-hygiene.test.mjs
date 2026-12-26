import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { analyzeTestSource, compareHygieneCounts, readCountsOnMain, scanTestHygiene } from "./check-test-hygiene.mjs";

describe("check-test-hygiene", () => {
  it("flags readFileSync/readFile on source files", () => {
    const src = `
      import fs from "node:fs";
      const code = fs.readFileSync(path.join(__dirname, "foo.tsx"), "utf8");
      expect(code).toContain("Bar");
    `;
    assert.deepEqual(analyzeTestSource(src), { "no-source-file-read": 1 });
  });

  it("allows reading fixture JSON, generated temp YAML config files, and DAEX's own Files API", () => {
    const src = `
      const data = fs.readFileSync(path.join(tmpDir, "fixture.json"), "utf8");
      const cfg = fs.readFileSync(path.join(tmpDir, "local.yaml"), "utf8");
      const viaApi = await adapter.ade.files.readFile({ workspaceId: "primary", path: "src/app.ts" });
      expect(JSON.parse(data).ok).toBe(true);
      expect(cfg).toContain("mode:");
    `;
    assert.deepEqual(analyzeTestSource(src), {});
  });

  it("flags reading .github workflow YAML files", () => {
    const src = `
      const wf = fs.readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8");
      expect(wf).toContain("lint");
    `;
    assert.deepEqual(analyzeTestSource(src), { "no-source-file-read": 1 });
  });

  it("records excess vi.mock count when mocks outnumber expects", () => {
    const src = `
      vi.mock("./a");
      vi.mock("./b");
      vi.mock("./c");
      expect(1).toBe(1);
    `;
    assert.deepEqual(analyzeTestSource(src), { "no-over-mocked-test": 2 });
  });

  it("flags DOM render environments, wall-clock sleeps, and unconditional skips while allowing skipIf", () => {
    const src = `
      /* @vitest-environment jsdom */
      import { render } from "@testing-library/react";
      it.skip("dead test", async () => {
        await new Promise((r) => setTimeout(r, 50));
        expect(render).toBeDefined();
      });
      it.skipIf(process.platform !== "win32")("windows gate", () => {
        expect(1).toBe(1);
      });
    `;
    assert.deepEqual(analyzeTestSource(src), {
      "no-dom-render-test": 1,
      "no-wall-clock-sleep": 1,
      "no-skipped-test": 1,
    });
  });

  it("ignores timer promises driven by vi.useFakeTimers while flagging real wall-clock sleeps", () => {
    const fakeOnly = `
      it("uses fake timers", async () => {
        vi.useFakeTimers();
        const done = new Promise((r) => setTimeout(r, 1000));
        await vi.advanceTimersByTimeAsync(1000);
        await done;
        vi.useRealTimers();
        expect(1).toBe(1);
      });
    `;
    assert.deepEqual(analyzeTestSource(fakeOnly), {});

    const suiteFake = `
      beforeEach(() => {
        vi.useFakeTimers();
      });
      it("waits under suite fake timers", async () => {
        const p = new Promise((resolve) => setTimeout(resolve, 250));
        await vi.advanceTimersByTimeAsync(250);
        await p;
        expect(true).toBe(true);
      });
    `;
    assert.deepEqual(analyzeTestSource(suiteFake), {});

    const mixed = `
      it("uses fake timers first", async () => {
        vi.useFakeTimers();
        const p = new Promise((r) => setTimeout(r, 100));
        await vi.advanceTimersByTimeAsync(100);
        await p;
        vi.useRealTimers();
        expect(1).toBe(1);
      });
      it("sleeps on real clock", async () => {
        await new Promise((r) => setTimeout(r, 50));
        expect(1).toBe(1);
      });
    `;
    assert.deepEqual(analyzeTestSource(mixed), { "no-wall-clock-sleep": 1 });

    const imported = `
      import { setTimeout as delay } from "node:timers/promises";
      it("sleeps twice", async () => {
        await delay(20);
        await delay(20); // not delay(20) again
        expect(clock.delay(20)).toBe(1);
      });
    `;
    assert.deepEqual(analyzeTestSource(imported), { "no-wall-clock-sleep": 2 });

    const siblingSuites = `
      describe("real-timer suite", () => {
        it("sleeps on real clock", async () => {
          await new Promise((r) => setTimeout(r, 50));
          expect(1).toBe(1);
        });
      });
      describe("fake-timer suite", () => {
        beforeEach(() => {
          vi.useFakeTimers();
        });
        afterEach(() => {
          vi.useRealTimers();
        });
        it("waits under fake timers", async () => {
          const p = new Promise((r) => setTimeout(r, 100));
          await vi.advanceTimersByTimeAsync(100);
          await p;
          expect(1).toBe(1);
        });
        it("restores real timers and sleeps", async () => {
          vi.useRealTimers();
          await new Promise((r) => setTimeout(r, 20));
          expect(1).toBe(1);
        });
      });
      describe("after fake-timer suite", () => {
        it("sleeps on real clock again even after a regex with a quote", async () => {
          expect("don't").toMatch(/don't/);
          await new Promise((r) => setTimeout(r, 50));
          await new Promise((resolve) => {
            setTimeout(resolve, 100);
          });
          await new Promise(function (resolve) {
            globalThis.setTimeout(resolve, 50);
          });
          await new Promise((resolve, reject) => setTimeout(() => resolve(), 50));
          await Promise.race([work, new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 50))]);
          expect(1).toBe(1);
        });
      });
    `;
    assert.deepEqual(analyzeTestSource(siblingSuites), { "no-wall-clock-sleep": 6 });
  });

  it("flags focused and skipped parameterized tables while allowing skipIf and runIf", () => {
    const src = `
      it.only.each([1, 2])("focused table %s", (n) => expect(n).toBeGreaterThan(0));
      test.skip.each([1, 2])("skipped table %s", (n) => expect(n).toBeGreaterThan(0));
      describe.only.each(["a"])("focused suite %s", () => {});
      it.each([1]).skip("trailing skip %s", (n) => expect(n).toBe(1));
      it.skip.each\`
        a
        \${1}
      \`("tagged table", ({ a }) => expect(a).toBe(1));
      it.skipIf(process.platform !== "win32").each([1])("conditional table", (n) => expect(n).toBe(1));
      it.runIf(process.platform === "darwin")("conditional run", () => expect(1).toBe(1));
    `;
    assert.deepEqual(analyzeTestSource(src), { "no-skipped-test": 5 });
  });

  it("ratchets growth while allowing drops", () => {
    const baseline = { "a.test.ts": { "no-source-file-read": 2 } };
    assert.deepEqual(compareHygieneCounts(baseline, { "a.test.ts": { "no-source-file-read": 1 } }), {
      grown: [],
      dropped: 1,
    });
    const regressed = compareHygieneCounts(baseline, {
      "a.test.ts": { "no-source-file-read": 3 },
      "b.test.ts": { "no-over-mocked-test": 1 },
    });
    assert.equal(regressed.grown.length, 2);

    // Two merged branches each grew this suite by one line and recorded 1601.
    const suite = (lines) => ({ "big.test.ts": { "no-kitchen-sink-test": lines } });
    assert.deepEqual(compareHygieneCounts(suite(1601), suite(1602), () => suite(1602)["big.test.ts"]).grown, []);
    assert.equal(compareHygieneCounts(suite(1601), suite(1603), () => suite(1602)["big.test.ts"]).grown[0].before, 1602);
  });

  it("holds main to the recorded baseline, and a branch to what main already has", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-test-hygiene-"));
    const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root, stdio: "ignore" });
    const file = "a.test.ts";
    const rule = "no-kitchen-sink-test";
    const commitSuite = (lines) => {
      fs.writeFileSync(path.join(root, file), "// line\n".repeat(lines));
      git("add", file);
      git("commit", "--no-gpg-sign", "-m", `${lines} lines`);
    };
    const grown = () => compareHygieneCounts({ [file]: { [rule]: 1601 } }, scanTestHygiene(root), readCountsOnMain(root)).grown;
    try {
      git("init", "-b", "main");
      commitSuite(1602);
      assert.deepEqual(grown(), [{ file, rule, before: 1601, after: 1602 }], "main grew past the baseline");

      git("checkout", "-b", "feature");
      git("commit", "--no-gpg-sign", "--allow-empty", "-m", "unrelated");
      assert.deepEqual(grown(), [], "a branch does not answer for main's growth");
      commitSuite(1603);
      assert.deepEqual(grown(), [{ file, rule, before: 1602, after: 1603 }], "a branch answers for its own growth");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("counts each table row as a test, and only real test calls", () => {
    const rows = (count) => Array.from({ length: count }, (_, i) => `[${i}, () => "a, b"],`).join("\n");
    const isSplinter = (src) => "no-splinter-test-file" in analyzeTestSource(src, "scripts/foo.test.mjs");
    for (const [name, src, expected] of [
      ["a two-row table", `it.each([\n${rows(2)}\n])("case %s", () => {});`, true],
      ["a three-row table", `it.each([\n${rows(3)}\n])("case %s", () => {});`, false],
      ["a typed table", `it.each<[number, (a: string) => void]>([\n${rows(3)}\n])("case %s", () => {});`, false],
      ["a named table", `const CASES: Array<[number, () => string]> = [\n${rows(3)}\n];\nit.each(CASES)("case %s", () => {});`, false],
      ["a two-row tagged table", "it.each`\n a | b\n ${1} | ${2}\n ${3} | ${4}\n`('case $a', () => {});", true],
      ["one test in a three-row suite table", `describe.each([\n${rows(3)}\n])("suite %s", () => { it("one", () => {}); });`, false],
      ["a table after a comment", `it.each(// both\n[\n${rows(2)}\n])("case %s", () => {});`, true],
      ["a two-row typed tagged table", "it.each<{ a: number }> `\n a\n ${1}\n ${2}\n`('case $a', () => {});", true],
      ["a table made by a method", `const CASES = [1, 2].flatMap((n) => [n, -n]);\nit.each(CASES)("case %s", () => {});`, false],
      ["a table that spreads another", `it.each([...importedCases])("case %s", () => {});`, false],
      ["a table built elsewhere", `it.each(importedCases)("case %s", () => {});`, false],
      ["one call beside text that looks like tests", `it("one", () => { /a/.test(b); }); // it(1) it(2)\nconst s = "it(3)";`, true],
      ["three modified calls", `it.concurrent("a", f); it.skipIf(win)("b", f); test("c", (t) => t.test("d", f));`, false],
    ]) {
      assert.equal(isSplinter(src), expected, name);
    }
  });

  it("flags new tsx tests, splinter files, kitchen-sink files, and Swift UI/sleep bloat", () => {
    const splinterTsx = `
      it("one", () => expect(1).toBe(1));
      it("two", () => expect(2).toBe(2));
    `;
    assert.deepEqual(analyzeTestSource(splinterTsx, "apps/desktop/src/Foo.test.tsx"), {
      "no-tsx-test-file": 1,
      "no-splinter-test-file": 1,
    });

    const kitchenSink = `${"it(\"case\", () => expect(1).toBe(1));\n".repeat(1600)}`;
    const before = analyzeTestSource(kitchenSink, "apps/desktop/src/Big.test.ts");
    assert.deepEqual(before, { "no-kitchen-sink-test": 1600 });
    const oneMoreLine = analyzeTestSource(`${kitchenSink}\n`, "apps/desktop/src/Big.test.ts");
    assert.equal(compareHygieneCounts({ big: before }, { big: oneMoreLine }).grown.length, 1);

    const swiftBloat = `
      import SwiftUI
      final class FooTests: XCTestCase {
        func testOne() async throws {
          try XCTSkipUnless(false, "dormant")
          let _ = UIHostingController(rootView: EmptyView())
          try await Task.sleep(nanoseconds: 1)
        }
      }
    `;
    assert.deepEqual(analyzeTestSource(swiftBloat, "apps/ios/ADETests/FooTests.swift"), {
      "no-ios-ui-or-sleep-test": 3,
      "no-splinter-test-file": 1,
    });
  });
});
