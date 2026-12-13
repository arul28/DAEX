import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_MAX_SNAPSHOT_BYTES,
  resolveMaxSnapshotBytes,
  serializeSnapshotWithinBudget,
  truncateUtf8String,
  utf8ByteLength,
} from "./export-browser-mock-ade-snapshot.mjs";

function makeBaseSnapshot(overrides = {}) {
  return {
    version: 2,
    statsDashboardVersion: 1,
    exportedAt: "2026-12-12T00:00:00.000Z",
    project: {
      id: "proj-1",
      name: "DAEX",
      rootPath: "/repo",
      gitDefaultBranch: "main",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    lanes: [],
    prs: [],
    prSnapshots: [],
    rebaseNeeds: [],
    githubSnapshot: {
      repo: null,
      viewerLogin: null,
      syncedAt: "2026-12-12T00:00:00.000Z",
      repoPullRequests: [],
      externalPullRequests: [],
    },
    operations: [],
    sessions: [],
    chatTranscripts: {},
    usageSnapshot: {
      windows: [],
      pacing: {
        status: "on-track",
        projectedWeeklyPercent: 0,
        weekElapsedPercent: 0,
        expectedPercent: 0,
        deltaPercent: 0,
        etaHours: null,
        willLastToReset: true,
        resetsInHours: 168,
      },
      costs: [],
      adeCosts: [],
      extraUsage: [],
      lastPolledAt: "2026-12-12T00:00:00.000Z",
      errors: [],
    },
    adeUsageStatsByPreset: {},
    ctoState: { identity: null, recentSessions: [] },
    automations: { rules: [], runs: [], ingressEvents: [] },
    filesTreeByWorkspace: {},
    filesContentsByWorkspace: {},
    stripInlineDemo: true,
    ...overrides,
  };
}

describe("export-browser-mock-ade-snapshot byte budget", () => {
  it("enforces the global UTF-8 byte budget with compact JSON while preserving representative recent data", () => {
    const lanes = Array.from({ length: 6 }, (_, i) => ({
      id: `lane-${i}`,
      name: i === 0 ? "main" : `feature-${i}`,
      laneType: i === 0 ? "primary" : "feature",
    }));
    const prs = Array.from({ length: 30 }, (_, i) => ({
      id: `pr-${i}`,
      laneId: `lane-${i % lanes.length}`,
      title: `PR #${i}`,
    }));
    const prSnapshots = prs.map((pr) => ({
      prId: pr.id,
      detail: { body: "D".repeat(12_000) },
      files: Array.from({ length: 20 }, (_, f) => ({
        filename: `src/file-${f}.ts`,
        patch: "+".repeat(4_000),
      })),
      comments: Array.from({ length: 10 }, (_, c) => ({ id: c, body: "C".repeat(2_000) })),
      reviews: [],
      checks: [],
      commits: [],
    }));
    const sessions = Array.from({ length: 30 }, (_, i) => ({
      id: `sess-${i}`,
      laneId: `lane-${i % lanes.length}`,
      toolType: "codex-chat",
      pinned: i === 0,
      status: i === 0 ? "running" : "exited",
      lastOutputPreview: "P".repeat(4_000),
      summary: "S".repeat(4_000),
    }));
    const chatTranscripts = Object.fromEntries(
      sessions.map((session) => [
        session.id,
        {
          path: `/repo/.ade/transcripts/${session.id}.chat.jsonl`,
          events: Array.from({ length: 200 }, (_, e) => ({
            sessionId: session.id,
            event: { type: "assistant", text: `turn-${e}: ${"T".repeat(1_500)}` },
          })),
        },
      ]),
    );
    const operations = Array.from({ length: 200 }, (_, i) => ({
      id: `op-${i}`,
      metadataJson: JSON.stringify({ shortKey: `op-${i}`, blob: "M".repeat(2_000) }),
    }));
    const filesContentsByWorkspace = {
      "lane-0": Object.fromEntries(
        Array.from({ length: 20 }, (_, i) => [
          `src/mod-${i}.ts`,
          { content: `export const v${i} = "${"X".repeat(5_000)}";\n`, encoding: "utf-8", size: 5_000, isBinary: false },
        ]),
      ),
    };
    const oversized = makeBaseSnapshot({
      lanes,
      prs,
      prSnapshots,
      githubSnapshot: {
        repo: { owner: "org", name: "repo" },
        viewerLogin: null,
        syncedAt: "2026-12-12T00:00:00.000Z",
        repoPullRequests: prs.map((pr) => ({ id: pr.id, title: pr.title })),
        externalPullRequests: [],
      },
      sessions,
      chatTranscripts,
      operations,
      filesContentsByWorkspace,
    });

    const budget = 128 * 1024;
    const result = serializeSnapshotWithinBudget(oversized, budget);

    assert.equal(result.trimmed, true);
    assert.ok(result.initialBytes > 5 * 1024 * 1024, "fixture should start well above budget");
    assert.ok(result.bytes <= budget, `expected ${result.bytes} <= ${budget}`);
    assert.equal(Buffer.byteLength(result.json, "utf8"), result.bytes);
    // Compact JSON: single trailing newline only (no multi-line pretty indentation).
    assert.equal(result.json.endsWith("\n"), true);
    assert.equal(result.json.slice(0, -1).includes("\n"), false);

    const parsed = JSON.parse(result.json);
    assert.equal(parsed.project.name, "DAEX");
    assert.ok(parsed.lanes.length > 0, "lanes should remain populated");
    assert.equal(parsed.lanes[0].laneType, "primary");
    assert.ok(parsed.prs.length > 0, "PRs should remain populated");
    assert.ok(parsed.sessions.length > 0, "sessions should remain populated");
    assert.ok(Object.keys(parsed.chatTranscripts).length > 0, "recent transcripts should be sampled, not wiped");
    assert.ok(parsed.operations.length > 0, "recent operations should remain populated");
    for (const op of parsed.operations) {
      if (op.metadataJson != null) {
        const meta = JSON.parse(op.metadataJson);
        assert.equal(meta.shortKey, op.id);
      }
    }
    // Input must not be mutated in place.
    assert.equal(oversized.chatTranscripts["sess-0"].events.length, 200);
  });

  it("accounts for multi-byte UTF-8 sequences accurately without splitting surrogate pairs", () => {
    // 4-byte emoji (UTF-16 length 2, UTF-8 length 4) and 3-byte CJK chars.
    const emojiText = "🚀".repeat(500) + "漢字".repeat(500);
    const truncated = truncateUtf8String(emojiText, 19);
    assert.ok(utf8ByteLength(truncated) <= 19);
    // 4 complete 4-byte emoji = 16 bytes (5th would be 20 > 19), with no lone surrogate.
    assert.equal(truncated, "🚀".repeat(4));
    assert.equal(Buffer.from(truncated, "utf8").toString("utf8"), truncated);

    const unicodeSnapshot = makeBaseSnapshot({
      lanes: [{ id: "l1", name: "main", laneType: "primary", description: "🔥".repeat(2_000) }],
      prs: [{ id: "pr-1", laneId: "l1", title: "Unicode PR" }],
      prSnapshots: [{
        prId: "pr-1",
        detail: { body: "🔥".repeat(800) },
        comments: Array.from({ length: 12 }, (_, i) => ({ id: i, body: "漢".repeat(300) })),
        reviews: Array.from({ length: 6 }, (_, i) => ({ id: i, body: "字".repeat(300) })),
        commits: Array.from({ length: 6 }, (_, i) => ({ sha: `sha-${i}` })),
        files: [],
        checks: [],
      }],
      operations: Array.from({ length: 40 }, (_, i) => ({
        id: `op-${i}`,
        metadataJson: "日本語テスト🚀".repeat(400),
      })),
    });
    const budget = 8 * 1024;
    const result = serializeSnapshotWithinBudget(unicodeSnapshot, budget);
    const actualBytes = Buffer.byteLength(result.json, "utf8");
    assert.equal(result.bytes, actualBytes);
    assert.ok(actualBytes <= budget, `expected ${actualBytes} <= ${budget}`);
    const parsedUnicode = JSON.parse(result.json);
    assert.ok(Array.isArray(parsedUnicode.prSnapshots));
  });

  it("leaves an empty DB snapshot untouched and rejects impossible budgets", () => {
    const empty = makeBaseSnapshot();
    const ok = serializeSnapshotWithinBudget(empty, DEFAULT_MAX_SNAPSHOT_BYTES);
    assert.equal(ok.trimmed, false);
    assert.deepEqual(JSON.parse(ok.json), empty);

    assert.throws(() => serializeSnapshotWithinBudget(empty, 0), RangeError);
    assert.throws(() => serializeSnapshotWithinBudget(empty, 64), RangeError);
    assert.equal(resolveMaxSnapshotBytes({}), DEFAULT_MAX_SNAPSHOT_BYTES);
    assert.equal(resolveMaxSnapshotBytes({ ADE_BROWSER_MOCK_MAX_BYTES: "2097152" }), 2_097_152);
    assert.equal(resolveMaxSnapshotBytes({ ADE_BROWSER_MOCK_MAX_BYTES: "not-a-number" }), DEFAULT_MAX_SNAPSHOT_BYTES);
  });
});
