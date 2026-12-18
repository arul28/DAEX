import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  compareCounts,
  countRatchetViolations,
  isEntryScript,
  loadLintCache,
  parseBaseline,
  partitionCachedFiles,
  saveLintCache,
  serializeBaseline,
} from "./lint-ratchet.mjs";

const root = path.resolve("/repo");
const file = (rel) => path.join(root, ...rel.split("/"));

describe("lint ratchet", () => {
  it("counts only ade-ui rules, per repo-relative file", () => {
    const counts = countRatchetViolations(
      [
        {
          filePath: file("apps/desktop/src/renderer/b.tsx"),
          messages: [
            { ruleId: "ade-ui/no-raw-z-index" },
            { ruleId: "ade-ui/no-raw-z-index" },
            { ruleId: "react-hooks/exhaustive-deps" },
            { ruleId: null },
          ],
        },
        { filePath: file("apps/desktop/src/renderer/a.tsx"), messages: [{ ruleId: "ade-ui/no-fixed-overlay" }] },
        { filePath: file("apps/desktop/src/renderer/clean.tsx"), messages: [] },
      ],
      root,
    );
    assert.deepEqual(counts, {
      "apps/desktop/src/renderer/a.tsx": { "ade-ui/no-fixed-overlay": 1 },
      "apps/desktop/src/renderer/b.tsx": { "ade-ui/no-raw-z-index": 2 },
    });
    assert.deepEqual(Object.keys(counts), ["apps/desktop/src/renderer/a.tsx", "apps/desktop/src/renderer/b.tsx"]);
  });

  it("counts eslint-disabled ade-ui violations, so a disable comment cannot shrink the count", () => {
    const counts = countRatchetViolations(
      [
        {
          filePath: file("apps/desktop/src/renderer/a.tsx"),
          messages: [],
          suppressedMessages: [{ ruleId: "ade-ui/no-raw-z-index" }, { ruleId: "react-hooks/exhaustive-deps" }],
        },
      ],
      root,
    );
    assert.deepEqual(counts, { "apps/desktop/src/renderer/a.tsx": { "ade-ui/no-raw-z-index": 1 } });
  });

  it("recognizes itself as the entry script through a symlinked path", (t) => {
    const script = fs.realpathSync.native(new URL("./lint-ratchet.mjs", import.meta.url));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-link-"));
    const link = path.join(dir, "linked.mjs");
    try {
      fs.symlinkSync(script, link);
    } catch (error) {
      // Windows without Developer Mode cannot create symlinks.
      fs.rmSync(dir, { recursive: true, force: true });
      t.skip(`symlinks unavailable: ${error.code}`);
      return;
    }
    try {
      const moduleUrl = pathToFileURL(script).href;
      assert.equal(isEntryScript(link, moduleUrl, "linux"), true);
      assert.equal(isEntryScript(path.join(dir, "missing.mjs"), moduleUrl, "linux"), false);
      assert.equal(isEntryScript(undefined, moduleUrl, "linux"), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serializes stably and round-trips", () => {
    const text = serializeBaseline({ "z.tsx": { "ade-ui/b": 1, "ade-ui/a": 2 }, "a.tsx": { "ade-ui/a": 1 } });
    assert.equal(
      text,
      '{\n  "version": 1,\n  "files": {\n    "a.tsx": {\n      "ade-ui/a": 1\n    },\n    "z.tsx": {\n      "ade-ui/a": 2,\n      "ade-ui/b": 1\n    }\n  }\n}\n',
    );
    assert.deepEqual(parseBaseline(text), { "a.tsx": { "ade-ui/a": 1 }, "z.tsx": { "ade-ui/a": 2, "ade-ui/b": 1 } });
    assert.throws(() => parseBaseline("[]"));
  });

  it("fails on growth and on new files, reports drops without failing", () => {
    const baseline = { "a.tsx": { "ade-ui/x": 2, "ade-ui/y": 1 }, "gone.tsx": { "ade-ui/x": 3 } };
    const current = { "a.tsx": { "ade-ui/x": 3 }, "new.tsx": { "ade-ui/y": 1 } };
    const { grown, dropped } = compareCounts(baseline, current);
    assert.deepEqual(grown, [
      { file: "a.tsx", rule: "ade-ui/x", before: 2, after: 3 },
      { file: "new.tsx", rule: "ade-ui/y", before: 0, after: 1 },
    ]);
    // a.tsx/y 1→0 and gone.tsx/x 3→0.
    assert.equal(dropped, 4);
  });

  it("is clean when counts are equal or lower", () => {
    const { grown, dropped } = compareCounts({ "a.tsx": { "ade-ui/x": 2 } }, { "a.tsx": { "ade-ui/x": 1 } });
    assert.deepEqual(grown, []);
    assert.equal(dropped, 1);
  });

  it("reuses cached lint results by content hash and invalidates edited files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ratchet-cache-"));
    try {
      const a = path.join(dir, "a.ts");
      const b = path.join(dir, "b.ts");
      const cacheFile = path.join(dir, "cache", "lint.json");
      fs.writeFileSync(a, "export const a = 1;\n");
      fs.writeFileSync(b, "export const b = 2;\n");

      const first = partitionCachedFiles([a, b], loadLintCache(cacheFile), dir);
      assert.equal(first.cachedResults.length, 0);
      assert.deepEqual(first.uncachedFiles, [a, b]);

      saveLintCache(
        cacheFile,
        [
          { filePath: a, errorCount: 0, fatalErrorCount: 0, warningCount: 1, messages: [{ ruleId: "ade-ui/x" }], suppressedMessages: [] },
          { filePath: b, errorCount: 0, fatalErrorCount: 0, warningCount: 0, messages: [], suppressedMessages: [] },
        ],
        first.hashes,
        dir,
        "fp-v1",
      );

      // Edit b, leave a untouched: a hits cache, b must be re-linted.
      fs.writeFileSync(b, "export const b = 3;\n");
      const second = partitionCachedFiles([a, b], loadLintCache(cacheFile, "fp-v1"), dir);
      assert.equal(second.cachedResults.length, 1);
      assert.equal(second.cachedResults[0].filePath, a);
      assert.deepEqual(second.cachedResults[0].messages, [{ ruleId: "ade-ui/x" }]);
      assert.deepEqual(second.uncachedFiles, [b]);

      // Changing the ESLint config/rules fingerprint invalidates all entries.
      assert.deepEqual(loadLintCache(cacheFile, "fp-v2"), {});
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
