import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { analyzeTestSource, compareHygieneCounts } from "./check-test-hygiene.mjs";

describe("check-test-hygiene", () => {
  it("flags readFileSync/readFile on source files", () => {
    const src = `
      import fs from "node:fs";
      const code = fs.readFileSync(path.join(__dirname, "foo.tsx"), "utf8");
      expect(code).toContain("Bar");
    `;
    assert.deepEqual(analyzeTestSource(src), { "no-source-file-read": 1 });
  });

  it("allows reading fixture JSON or generated temp YAML config files", () => {
    const src = `
      const data = fs.readFileSync(path.join(tmpDir, "fixture.json"), "utf8");
      const cfg = fs.readFileSync(path.join(tmpDir, "local.yaml"), "utf8");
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
          expect(1).toBe(1);
        });
      });
    `;
    assert.deepEqual(analyzeTestSource(siblingSuites), { "no-wall-clock-sleep": 5 });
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
    assert.deepEqual(analyzeTestSource(kitchenSink, "apps/desktop/src/Big.test.ts"), {
      "no-kitchen-sink-test": 1,
    });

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
