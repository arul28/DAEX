import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { detectLaneState, globTokenMatches, matchContext, parseDocMap, validateDocMapPaths } from "./lane-context.mjs";

const SAMPLE_MAP = `
| Path pattern | Feature docs | Perf skill |
|---|---|---|
| \`apps/desktop/src/main/services/lanes/\` | \`docs/features/lanes/README.md\` | \`ade-perf-lanes\` |
| \`apps/desktop/src/main/services/prs/\` (keywords: pull requests, stack) | \`docs/features/pull-requests/README.md\` | \`ade-perf-prs\` |
| Any renderer UI (\`apps/desktop/src/renderer/**/*.tsx\`) | \`docs/design/notices.md\` | — |
| \`cloudSaved*.ts\` | \`docs/features/ade-cloud/README.md\` | — |
| \`**/*[Ww]indows*\` | \`docs/development/windows-support.md\` | — |
`;

describe("lane-context", () => {
  it("supports ** (zero or more dirs), character classes, and bare basename globs", () => {
    assert.equal(globTokenMatches("apps/desktop/src/renderer/**/*.tsx", "apps/desktop/src/renderer/App.tsx"), true);
    assert.equal(
      globTokenMatches("apps/desktop/src/renderer/**/*.tsx", "apps/desktop/src/renderer/components/chat/AgentChatPane.tsx"),
      true,
    );
    assert.equal(globTokenMatches("**/*[Ww]indows*", "apps/desktop/src/main/services/windowsDesktop/foo.ts"), true);
    assert.equal(globTokenMatches("**/*[Ww]indows*", "apps/ade-cli/src/lib/trustedWindowsTools.ts"), true);
    assert.equal(globTokenMatches("cloudSaved*.ts", "apps/desktop/src/renderer/state/cloudSavedChats.ts"), true);
    assert.equal(globTokenMatches("cloudSaved*.ts", "apps/desktop/src/renderer/state/other.ts"), false);
  });

  it("parses doc-map table rows and matches changed files and keywords", () => {
    const rules = parseDocMap(SAMPLE_MAP);
    assert.equal(rules.length, 5);

    const byFile = matchContext({
      rules,
      changedFiles: [
        "apps/desktop/src/main/services/lanes/laneService.ts",
        "apps/desktop/src/renderer/components/chat/AgentChatPane.tsx",
        "apps/ade-cli/src/lib/trustedWindowsTools.ts",
      ],
    });
    assert.deepEqual(byFile, {
      docs: [
        "docs/design/notices.md",
        "docs/development/windows-support.md",
        "docs/features/lanes/README.md",
      ],
      perfSkills: ["ade-perf-lanes"],
    });

    const byKw = matchContext({ rules, queryKeywords: ["stack"] });
    assert.deepEqual(byKw, {
      docs: ["docs/features/pull-requests/README.md"],
      perfSkills: ["ade-perf-prs"],
    });
  });

  it("reports diffError instead of silently claiming a fresh lane when git diff fails", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ade-lane-ctx-"));
    try {
      const state = detectLaneState(tmp);
      assert.equal(state.baseRef, null);
      assert.ok(state.diffError);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("validates that every doc and perf-skill referenced in doc-map.md exists", () => {
    assert.deepEqual(validateDocMapPaths(process.cwd()), []);
  });
});
