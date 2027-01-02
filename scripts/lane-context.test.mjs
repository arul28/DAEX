import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { detectLaneState, globTokenMatches, matchContext, parseDocMap, resolveBaseRef, validateDocMapPaths } from "./lane-context.mjs";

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

  it("prefers origin/main over stale local main and uses 3-dot merge-base diff", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ade-lane-ctx-git-"));
    const git = (cwd, args) => execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    }).trim();
    try {
      const origin = path.join(tmp, "origin.git");
      const work = path.join(tmp, "work");
      git(tmp, ["init", "-q", "--bare", "-b", "main", origin]);
      git(tmp, ["clone", "-q", origin, work]);
      fs.writeFileSync(path.join(work, "base.txt"), "v1\n");
      git(work, ["add", "."]);
      git(work, ["commit", "-q", "-m", "v1"]);
      git(work, ["push", "-q", "-u", "origin", "main"]);

      // Advance origin/main while leaving local `main` stale, then branch cleanly off origin/main.
      const other = path.join(tmp, "other");
      git(tmp, ["clone", "-q", origin, other]);
      fs.writeFileSync(path.join(other, "upstream-only.txt"), "upstream\n");
      git(other, ["add", "."]);
      git(other, ["commit", "-q", "-m", "upstream"]);
      git(other, ["push", "-q", "origin", "main"]);

      git(work, ["fetch", "-q", "origin"]);
      git(work, ["switch", "-q", "-c", "feat/clean", "origin/main"]);

      // Even if origin/main advances further after branching, 3-dot diff reports 0 changed files.
      fs.writeFileSync(path.join(other, "later-upstream.txt"), "later\n");
      git(other, ["add", "."]);
      git(other, ["commit", "-q", "-m", "later"]);
      git(other, ["push", "-q", "origin", "main"]);
      git(work, ["fetch", "-q", "origin"]);

      assert.equal(resolveBaseRef(work), "origin/main");
      const state = detectLaneState(work);
      assert.equal(state.baseRef, "origin/main");
      assert.deepEqual(state.changedFiles, []);
      assert.equal(state.diffError, null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("validates that every doc and perf-skill referenced in doc-map.md exists", () => {
    assert.deepEqual(validateDocMapPaths(process.cwd()), []);
  });
});
