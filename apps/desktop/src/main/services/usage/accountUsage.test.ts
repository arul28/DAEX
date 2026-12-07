import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdeAccountMachinesResult, AdeUsageActivityDay, AdeUsageRollup, AdeUsageRollupActivity, AdeUsageRollupRow, CostSnapshot } from "../../../shared/types";
import type { AdeDb } from "../state/kvDb";
import { buildRollupRows } from "./accountUsageRollup";
import { createAccountUsageRollupStore, ROLLUP_RETAINED_DAYS } from "./accountUsageRollupStore";
import { createAccountRollupFetcher } from "./accountUsageLiveRefresh";
import {
  buildTranscriptSource,
  isSameTranscriptSource,
  readOrCreateUsageSourceId,
  transcriptRootDigest,
  type UsageSourceFsApi,
} from "./accountUsageSource";
import {
  getOrCreateLocalAccountMachineIdentity,
  isCreateContention,
} from "../account/localMachineIdentity";
import { localDayKey } from "./localDay";
import { createUsageTrackingService } from "./usageTrackingService";

/**
 * "Now" for the fixtures, anchored to the real current day rather than a fixed
 * calendar date.
 *
 * These tests build rollup rows dated `TODAY`/`YESTERDAY` and then assert what a
 * `7d` window sums to — but the service derives that window from the real clock.
 * A hardcoded date is therefore a time bomb: it works until the wall clock walks
 * past it, and on 2026-08-16 the old `2026-08-09` anchor fell exactly 7 days
 * behind and three account-scope tests started failing for everyone, on every
 * branch, with no code change. Anchoring to today keeps the fixtures inside
 * every window by construction; the tests assert relationships between rows,
 * never a literal date string.
 */
// Local noon, not a UTC hour: the service derives its window from the local
// clock, so a UTC-dated anchor lands on tomorrow's local day for the hours
// where the UTC date is already ahead (evenings in the Americas) and every
// rollup falls outside the window.
const NOW_MS = (() => {
  const localNoon = new Date();
  localNoon.setHours(12, 0, 0, 0);
  return localNoon.getTime();
})();
const TODAY = localDayKey(NOW_MS);
const YESTERDAY = localDayKey(NOW_MS - 86_400_000);

/** A machine's activity: database id → day → [chats, shells, commits, prs]. */
function activity(dbs: Record<string, Record<string, AdeUsageActivityDay>>): AdeUsageRollupActivity {
  return {
    version: 1,
    dbs: Object.entries(dbs).map(([id, days]) => ({ id, scope: `folder-${id}`, days })),
  };
}

describe("transcript source identity", () => {
  function memoryFs(files: Record<string, string>): UsageSourceFsApi {
    return {
      readFileSync: (file) => {
        const value = files[file];
        if (value == null) throw new Error("ENOENT");
        return value;
      },
      writeFileSync: (file, data) => {
        files[file] = data;
      },
      mkdirSync: () => undefined,
      renameSync: (from, to) => {
        const value = files[from];
        if (value == null) throw new Error("ENOENT");
        delete files[from];
        files[to] = value;
      },
      rmSync: (file) => {
        delete files[file];
      },
    };
  }

  it("writes the marker through a temp file and leaves nothing behind", () => {
    const files: Record<string, string> = {};
    const id = readOrCreateUsageSourceId("/mnt/home", memoryFs(files), () => "marker-atomic");
    expect(id).toBe("marker-atomic");
    // Exactly one file, at the final name: a reader on a shared mount never
    // sees a half-written marker, and no `.tmp` file is orphaned.
    expect(Object.keys(files)).toEqual([path.join("/mnt/home", ".ade-usage-source")]);
  });

  it("returns the id already on disk when another machine won the create race", () => {
    const files: Record<string, string> = {};
    const io = memoryFs(files);
    const racing: UsageSourceFsApi = {
      ...io,
      renameSync: (from, to) => {
        // A machine on the same mount renamed its own marker in first.
        files[to] = "winner-marker\n";
        delete files[from];
      },
    };
    expect(readOrCreateUsageSourceId("/mnt/home", racing, () => "loser-marker"))
      .toBe("winner-marker");
  });

  it("reads the same marker id from a shared home, and mints distinct ids otherwise", () => {
    const shared: Record<string, string> = {};
    const sharedIo = memoryFs(shared);
    const first = readOrCreateUsageSourceId("/mnt/home", sharedIo, () => "marker-1");
    const second = readOrCreateUsageSourceId("/mnt/home", sharedIo, () => "marker-2");
    expect(first).toBe("marker-1");
    expect(second).toBe("marker-1");

    const separate = readOrCreateUsageSourceId("/other/home", memoryFs({}), () => "marker-3");
    expect(separate).toBe("marker-3");
  });

  it("degrades to null rather than throwing when the marker cannot be written", () => {
    const readOnly: UsageSourceFsApi = {
      readFileSync: () => {
        throw new Error("EACCES");
      },
      writeFileSync: () => {
        throw new Error("EROFS");
      },
      mkdirSync: () => undefined,
    };
    expect(readOrCreateUsageSourceId("/ro/home", readOnly)).toBeNull();
  });

  it("normalizes Windows roots so separator style and case never split one source in two", () => {
    const io = memoryFs({});
    const a = buildTranscriptSource({
      roots: ["C:\\Users\\Dev\\.claude", "C:/Users/Dev/.codex"],
      home: "C:\\Users\\Dev",
      platform: "win32",
      io,
    });
    const b = buildTranscriptSource({
      roots: ["c:/users/dev/.codex\\", "\\\\?\\C:\\Users\\Dev\\.claude"],
      home: "C:\\Users\\Dev",
      platform: "win32",
      io,
    });
    // The fold happens before the hash, or the two spellings would stop
    // matching. The paths themselves never leave the machine.
    expect(a.roots).toEqual([
      transcriptRootDigest("c:\\users\\dev\\.claude"),
      transcriptRootDigest("c:\\users\\dev\\.codex"),
    ]);
    expect(a.roots).toEqual(b.roots);
    expect(isSameTranscriptSource({ ...a, sourceId: null }, { ...b, sourceId: null })).toBe(true);
  });

  it("never ships an absolute transcript path off the machine", () => {
    const source = buildTranscriptSource({
      roots: ["/Users/alice/.claude", "/Users/alice/.codex"],
      home: "/Users/alice",
      platform: "darwin",
      io: memoryFs({}),
    });
    const serialized = JSON.stringify(source);
    expect(serialized).not.toContain("alice");
    expect(serialized).not.toContain("/Users");
    expect(serialized).not.toContain(".claude");
    for (const root of source.roots) expect(root).toMatch(/^[0-9a-f]{32}$/);
  });

  it("keeps case-distinct Linux roots apart", () => {
    const io = memoryFs({});
    const lower = buildTranscriptSource({ roots: ["/home/dev/.claude"], home: "/home/dev", platform: "linux", io });
    const upper = buildTranscriptSource({ roots: ["/home/Dev/.claude"], home: "/home/dev", platform: "linux", io });
    expect(isSameTranscriptSource({ ...lower, sourceId: null }, { ...upper, sourceId: null })).toBe(false);
  });

  it("matches two markerless machines on their folded roots alone", () => {
    // The degraded path: neither side could read or write the marker (a
    // read-only mount, a locked-down profile), so the digested roots are the
    // only signal left.
    const shared = { sourceId: null, roots: [transcriptRootDigest("/home/dev/.claude")] };
    expect(isSameTranscriptSource(shared, { ...shared })).toBe(true);
    expect(isSameTranscriptSource(shared, {
      sourceId: null,
      roots: [transcriptRootDigest("/home/other/.claude")],
    })).toBe(false);
  });

  it("never matches a machine with no roots at all", () => {
    // "Nothing to compare" is not agreement: an empty root list would otherwise
    // dedupe every markerless machine into the first one.
    const empty = { sourceId: null, roots: [] };
    expect(isSameTranscriptSource(empty, { ...empty })).toBe(false);
    expect(isSameTranscriptSource(empty, { sourceId: null, roots: ["abc"] })).toBe(false);
  });

  it("trusts the marker over the paths when both machines have one", () => {
    // Same username, same default path, genuinely different machines.
    const a = { sourceId: "machine-a", roots: [transcriptRootDigest("/users/dev/.claude")] };
    const b = { sourceId: "machine-b", roots: [transcriptRootDigest("/users/dev/.claude")] };
    expect(isSameTranscriptSource(a, b)).toBe(false);
  });

});

describe("account scope through the usage service", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createLogger() {
    return {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    } as unknown as Parameters<typeof createUsageTrackingService>[0]["logger"];
  }

  function createStubStore(rollups: AdeUsageRollup[]) {
    const stored = new Map(rollups.map((rollup) => [rollup.machineKey, rollup]));
    return {
      publish: (rollup: AdeUsageRollup) => {
        stored.set(rollup.machineKey, rollup);
        return true;
      },
      readAll: () => [...stored.values()],
      prune: () => undefined,
      stored,
    };
  }

  function createService(
    store: ReturnType<typeof createStubStore> | { publish: (rollup: AdeUsageRollup) => boolean; readAll: () => AdeUsageRollup[]; prune: () => void },
    extra: Record<string, unknown> = {},
    options: { onUpdate?: () => void } = {},
  ) {
    return createUsageTrackingService({
      logger: createLogger(),
      ...(options.onUpdate ? { onUpdate: options.onUpdate } : {}),
      dependencies: {
        pollClaudeUsage: async () => ({ windows: [], extraUsage: null, errors: [] }),
        pollCodexUsage: async () => ({ windows: [], errors: [] }),
        scanClaudeLogs: async () => [],
        scanCodexLogs: async () => [],
        scanCursorLogs: async () => [],
        scanCursorAgentLogs: async () => [],
        scanOpenClawLogs: async () => [],
        scanOpenCodeLogs: async () => [],
        scanDroidLogs: async () => [],
        scanCopilotLogs: async () => [],
        scanGeminiLogs: async () => [],
        collectDatabaseStats: () => null,
        scanGitHubStats: async () => ({
          repo: null,
          available: false,
          fetchedAt: null,
          error: null,
          commitsCreated: 0,
          prsTracked: 0,
          prsOpen: 0,
          prsMerged: 0,
          prsClosed: 0,
          prAdditions: 0,
          prDeletions: 0,
          filesChanged: 0,
          daily: [],
        }),
        accountRollupStore: store,
        localMachineIdentity: () => ({ machineKey: "this-machine", label: "Desk", platform: "darwin" }),
        transcriptRoots: () => ["/users/dev/.claude"],
        transcriptHome: "/users/dev",
        transcriptSourceFs: {
          readFileSync: () => "desk-marker-id",
          writeFileSync: () => undefined,
          mkdirSync: () => undefined,
        },
        ...extra,
      },
    } as Parameters<typeof createUsageTrackingService>[0]);
  }

  it("publishes only aggregates — no transcript record ever leaves the machine", async () => {
    const store = createStubStore([]);
    const service = createService(store);
    try {
      await service.refreshHistory({ reason: "user" });
      const rollup = service.getUsageRollup();
      if (!rollup) throw new Error("expected a rollup after the first scan");
      expect(rollup.machineKey).toBe("this-machine");
      expect(rollup.source.sourceId).toBe("desk-marker-id");
      const serialized = JSON.stringify(rollup);
      expect(serialized).not.toContain("sessionId");
      expect(serialized).not.toContain("cwd");
      for (const rollupRow of rollup.rows) {
        expect(Object.keys(rollupRow).sort()).toEqual([
          "cachedTokens", "calls", "costUsd", "date", "inputTokens",
          "model", "outputTokens", "provider", "totalTokens",
        ]);
      }
    } finally {
      service.dispose();
    }
  });

  describe("a scan that could not read everything", () => {
    /**
     * A provider whose scan threw, and one whose scan swallowed an unreadable
     * directory and returned the rest, are the same thing at two granularities:
     * rows that are missing because they could not be read, not because the
     * days went away. Reconciling stored history against that silence deletes
     * it — and because these are CRR tables, the deletes replicate to every
     * machine on the account.
     *
     * This drives the real service so the whole path is under test: scan result
     * → `skipReconcileProviders` → the store's delete-reconcile.
     */
    /** All nine off, so the service takes its worker-result path. */
    const NO_INJECTED_SCANNERS = {
      scanClaudeLogs: undefined,
      scanCodexLogs: undefined,
      scanCursorLogs: undefined,
      scanCursorAgentLogs: undefined,
      scanOpenClawLogs: undefined,
      scanOpenCodeLogs: undefined,
      scanDroidLogs: undefined,
      scanCopilotLogs: undefined,
      scanGeminiLogs: undefined,
    };

    function claudeScan({ tokens, incompleteProviders }: { tokens: number; incompleteProviders: string[] }) {
      const costs: CostSnapshot[] = tokens > 0
        ? [{
          provider: "claude",
          last30dCostUsd: 0,
          todayCostUsd: 0,
          tokenBreakdown: {},
          dailyTokenBreakdownByPreset: { all: { [YESTERDAY]: { opus: { input: tokens, output: 0, cached: 0 } } } },
        }]
        : [];
      return async () => ({
        costs,
        projectCosts: [],
        daily7d: {},
        entryCounts: { claude: tokens > 0 ? 1 : 0 },
        providerErrors: {},
        incompleteProviders,
      });
    }

    it("keeps an incomplete provider's stored history out of the delete-reconcile", async () => {
      vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
      // Same reasoning as a failed provider: the rows are missing because they
      // were unreadable, not because the days went away.
      const skipped: string[][] = [];
      const store = {
        publish: (_rollup: AdeUsageRollup, options?: { skipReconcileProviders?: readonly string[] | ReadonlySet<string> }) => {
          skipped.push([...(options?.skipReconcileProviders ?? [])]);
          return true;
        },
        readAll: () => [],
        prune: () => undefined,
      };
      const service = createService(store, {
        ...NO_INJECTED_SCANNERS,
        scanUsageLedgers: claudeScan({ tokens: 0, incompleteProviders: ["claude"] }),
      });
      try {
        await service.refreshHistory({ reason: "user" });
        expect(skipped.at(-1)).toContain("claude");
      } finally {
        service.dispose();
      }
    });

    // Keeping the stored rows only stops a *deletion*. The in-memory cost cache
    // is what the page reads, what the rollup is built from, and what gets
    // persisted across restarts — so overwriting it with a partial round's
    // subset silently lowered a complete provider's totals, and permanently,
    // because the moved cost-cache timestamp also disarmed the retry.
    it("carries a partial provider's last complete snapshot forward instead of lowering its totals", async () => {
      vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
      const published: AdeUsageRollup[] = [];
      const store = {
        publish: (rollup: AdeUsageRollup) => {
          published.push(rollup);
          return true;
        },
        readAll: () => [],
        prune: () => undefined,
      };
      let scan = claudeScan({ tokens: 1_000, incompleteProviders: [] });
      const service = createService(store, {
        ...NO_INJECTED_SCANNERS,
        scanUsageLedgers: () => scan(),
      });
      const totalTokens = (rollup: AdeUsageRollup | null) =>
        (rollup?.rows ?? []).reduce((sum, row) => sum + row.totalTokens, 0);
      try {
        await service.refreshHistory({ reason: "user" });
        expect(totalTokens(published.at(-1)!)).toBe(1_000);

        // Same provider, this time unreadable: it reports nothing and is named
        // incomplete. Its numbers must not move.
        scan = claudeScan({ tokens: 0, incompleteProviders: ["claude"] });
        await service.refreshHistory({ reason: "user" });
        expect(totalTokens(published.at(-1)!)).toBe(1_000);
        expect(totalTokens(service.getUsageRollup())).toBe(1_000);

        // And the page says so, rather than showing a quietly unchanged number.
        const stats = await service.getAdeUsageStats({ preset: "all", scope: "machine" });
        expect(stats.sourceNotes?.some((note) => note.includes("Couldn't read all of Claude"))).toBe(true);
      } finally {
        service.dispose();
      }
    });

    // The carry-forward originally only fired when a provider produced
    // *nothing*. A scan that hits a read error part-way through still returns
    // the entries it reached, so a partial round produced snapshots, carried
    // nothing, and left the page fully populated with no note at all — one
    // unreadable file inside the transcripts silently lowered the totals and
    // moved the cache timestamp forward, disarming the retry.
    it("neither lowers the totals nor stays silent when a partial round still produces entries", async () => {
      vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
      const published: AdeUsageRollup[] = [];
      const store = {
        publish: (rollup: AdeUsageRollup) => {
          published.push(rollup);
          return true;
        },
        readAll: () => [],
        prune: () => undefined,
      };
      let scan = claudeScan({ tokens: 1_000, incompleteProviders: [] });
      const service = createService(store, {
        ...NO_INJECTED_SCANNERS,
        scanUsageLedgers: () => scan(),
      });
      const totalTokens = (rollup: AdeUsageRollup | null) =>
        (rollup?.rows ?? []).reduce((sum, row) => sum + row.totalTokens, 0);
      try {
        await service.refreshHistory({ reason: "user" });
        expect(totalTokens(published.at(-1)!)).toBe(1_000);

        // Partial, not empty: 400 of the 1,000 tokens were readable.
        scan = claudeScan({ tokens: 400, incompleteProviders: ["claude"] });
        await service.refreshHistory({ reason: "user" });
        expect(totalTokens(published.at(-1)!)).toBe(1_000);
        expect(totalTokens(service.getUsageRollup())).toBe(1_000);

        const stats = await service.getAdeUsageStats({ preset: "all", scope: "machine" });
        expect(stats.sourceNotes?.some((note) => note.includes("Couldn't read all of Claude"))).toBe(true);
      } finally {
        service.dispose();
      }
    });

    // The larger of the two rounds wins, so real new usage still lands even
    // while a provider is flagged incomplete.
    it("keeps the newer numbers when an incomplete round is still the larger one", async () => {
      vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
      const published: AdeUsageRollup[] = [];
      const store = {
        publish: (rollup: AdeUsageRollup) => {
          published.push(rollup);
          return true;
        },
        readAll: () => [],
        prune: () => undefined,
      };
      let scan = claudeScan({ tokens: 1_000, incompleteProviders: [] });
      const service = createService(store, {
        ...NO_INJECTED_SCANNERS,
        scanUsageLedgers: () => scan(),
      });
      const totalTokens = (rollup: AdeUsageRollup | null) =>
        (rollup?.rows ?? []).reduce((sum, row) => sum + row.totalTokens, 0);
      try {
        await service.refreshHistory({ reason: "user" });
        scan = claudeScan({ tokens: 2_500, incompleteProviders: ["claude"] });
        await service.refreshHistory({ reason: "user" });

        expect(totalTokens(published.at(-1)!)).toBe(2_500);
        // Still said out loud: the round was not a complete read.
        const stats = await service.getAdeUsageStats({ preset: "all", scope: "machine" });
        expect(stats.sourceNotes?.some((note) => note.includes("Couldn't read all of Claude"))).toBe(true);
      } finally {
        service.dispose();
      }
    });
  });

  describe("machine identity", () => {
    /**
     * `localMachineIdentity.ts` states the invariant: publishing under any key
     * other than the account directory's is a second, phantom computer that no
     * peer reconciles with the real one — replicated account-wide, cleaned up by
     * nothing. A hostname fallback for an unreadable identity was exactly that,
     * so an unresolvable identity is a skipped publish and a retryable null.
     */
    it("publishes nothing and reports no rollup while its identity is unresolvable", async () => {
      const published: AdeUsageRollup[] = [];
      const store = {
        publish: (rollup: AdeUsageRollup) => {
          published.push(rollup);
          return true;
        },
        readAll: () => [],
        prune: () => undefined,
      };
      const service = createService(store, { localMachineIdentity: () => null });
      try {
        await service.refreshHistory({ reason: "user" });
        expect(published).toEqual([]);
        expect(service.getUsageRollup()).toBeNull();

        // The page still lists this computer — honestly, as one that did not
        // report — instead of dropping it out of the totals in silence.
        const stats = await service.getAdeUsageStats({ preset: "7d", scope: "account" });
        expect(stats.machines?.length).toBe(1);
        expect(stats.machines?.[0].machineKey).not.toBe("this-machine");
      } finally {
        service.dispose();
      }
    });
  });
});

describe("rollup construction", () => {

  it("bounds the archive at the retention edge it will be pruned to", () => {
    // The `all` preset spans ten years; the store keeps 400 days. Building the
    // full decade and letting `prune` cut it back meant every scan cycle
    // deleted and re-inserted the same pre-retention rows out of a CRR table —
    // replicated account-wide, forever. The bound belongs at construction.
    const oldestDay = localDayKey(NOW_MS - ROLLUP_RETAINED_DAYS * 86_400_000);
    const beforeEdge = localDayKey(NOW_MS - (ROLLUP_RETAINED_DAYS + 1) * 86_400_000);
    const costs: CostSnapshot[] = [{
      provider: "claude",
      last30dCostUsd: 0,
      todayCostUsd: 0,
      tokenBreakdown: {},
      dailyTokenBreakdownByPreset: {
        all: {
          "2016-03-04": { sonnet: { input: 9, output: 9, cached: 0, costUsd: 9 } },
          [beforeEdge]: { sonnet: { input: 5, output: 5, cached: 0, costUsd: 5 } },
          [oldestDay]: { sonnet: { input: 1, output: 1, cached: 0, costUsd: 1 } },
          [TODAY]: { sonnet: { input: 2, output: 2, cached: 0, costUsd: 2 } },
        },
      },
      dailyTokensByPreset: { all: { "2016-03-04": 100, [oldestDay]: 4, [TODAY]: 4 } },
    }];

    // The edge day itself is kept: `prune` deletes `day < oldestDay`, so the
    // two agree exactly rather than differing by one day in either direction.
    expect(buildRollupRows(costs, { oldestDay }).map((row) => row.date))
      .toEqual([oldestDay, TODAY]);
    // No bound is still the whole archive, for a caller that wants one.
    expect(buildRollupRows(costs).map((row) => row.date))
      .toEqual(["2016-03-04", beforeEdge, oldestDay, TODAY]);
  });

  it("republishes a bounded rollup without writing or deleting anything", () => {
    // The loop, closed: prune has already removed the pre-retention days, the
    // store holds exactly what the last publish wrote, and this publish must
    // therefore issue no upsert, no delete, and report no change — otherwise
    // every scan cycle emits a full delete-changeset and insert-changeset of
    // pre-retention history to every desktop on the account.
    const oldestDay = localDayKey(NOW_MS - ROLLUP_RETAINED_DAYS * 86_400_000);
    const costs: CostSnapshot[] = [{
      provider: "claude",
      last30dCostUsd: 0,
      todayCostUsd: 0,
      tokenBreakdown: {},
      dailyTokenBreakdownByPreset: {
        all: {
          "2016-03-04": { sonnet: { input: 9, output: 9, cached: 0, costUsd: 9 } },
          [TODAY]: { sonnet: { input: 1, output: 1, cached: 0, costUsd: 0.01 } },
        },
      },
    }];
    const rows = buildRollupRows(costs, { oldestDay });
    const published: AdeUsageRollup = { ...rollup(rows), capturedAt: "2026-08-09T12:00:00.000Z" };
    const stored = rows.map((row) => storedRow({
      day: row.date,
      provider: row.provider,
      model: row.model,
      input_tokens: row.inputTokens,
      output_tokens: row.outputTokens,
      cached_tokens: row.cachedTokens,
      total_tokens: row.totalTokens,
      cost_usd: row.costUsd,
      calls: row.calls,
    }));

    const quiet = fakeDb(stored, storedMetaFor(published));
    expect(createAccountUsageRollupStore({ db: quiet.db }).publish(published)).toBe(false);
    expect(quiet.deletes()).toEqual([]);
    expect(quiet.upserts()).toEqual([]);

    // Control: the unbounded build is what used to be published, and against
    // the same pruned store it reports a change and re-inserts the decade-old
    // row that prune had just deleted.
    const churning = fakeDb(stored, storedMetaFor(published));
    const unbounded: AdeUsageRollup = { ...published, rows: buildRollupRows(costs) };
    expect(createAccountUsageRollupStore({ db: churning.db }).publish(unbounded)).toBe(true);
    expect(churning.upserts().map((entry) => entry.params[1])).toEqual(["2016-03-04"]);
  });
});

type Statement = { sql: string; params: unknown[] };

type StoredRow = {
  machine_key: string;
  day: string;
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  total_tokens: number;
  cost_usd: number;
  calls: number;
};

function storedRow(overrides: Partial<StoredRow> = {}): StoredRow {
  return {
    machine_key: "laptop",
    day: "2026-08-01",
    provider: "claude",
    model: "sonnet",
    input_tokens: 1,
    output_tokens: 1,
    cached_tokens: 0,
    total_tokens: 2,
    cost_usd: 0.01,
    calls: 0,
    ...overrides,
  };
}

/**
 * Minimal `AdeDb` stand-in that records the statements the store issues and
 * answers its reads from a fixed set of stored rows.
 *
 * The store's contract that matters here is *which* statements it runs — a
 * `delete` against a live machine's rows is the whole hazard, and an upsert it
 * did not need to run is the loop hazard — so recording SQL is a truer test
 * than asserting on a table's final contents would be.
 */
function fakeDb(
  existingRows: StoredRow[] = [],
  existingMeta: Record<string, unknown> | null = null,
) {
  const statements: Statement[] = [];
  const db = {
    run: (sql: string, params: unknown[] = []) => {
      statements.push({ sql, params });
    },
    get: (sql: string, params: unknown[] = []) => {
      statements.push({ sql, params });
      return /usage_machine_rollup_meta/i.test(sql) ? existingMeta : null;
    },
    all: (sql: string, params: unknown[] = []) => {
      statements.push({ sql, params });
      return /usage_machine_rollup_meta/i.test(sql)
        ? (existingMeta ? [existingMeta] : [])
        : existingRows;
    },
  } as unknown as AdeDb;
  return {
    db,
    statements,
    deletes: () => statements.filter((entry) => /^\s*delete/i.test(entry.sql)),
    upserts: () => statements.filter((entry) => /^\s*insert into usage_machine_rollups\b/i.test(entry.sql)),
    metaWrites: () => statements.filter((entry) => /^\s*insert into usage_machine_rollup_meta\b/i.test(entry.sql)),
  };
}

function rollupRow(overrides: Partial<AdeUsageRollupRow> = {}): AdeUsageRollupRow {
  return {
    date: "2026-08-01",
    provider: "claude",
    model: "sonnet",
    inputTokens: 1,
    outputTokens: 1,
    cachedTokens: 0,
    totalTokens: 2,
    costUsd: 0.01,
    calls: 0,
    ...overrides,
  };
}

function rollup(rows: AdeUsageRollupRow[]): AdeUsageRollup {
  return {
    version: 1,
    machineKey: "laptop",
    label: "Laptop",
    platform: "darwin",
    capturedAt: "2026-08-09T00:00:00.000Z",
    source: { sourceId: "laptop-marker", roots: ["abc"] },
    rows,
  };
}

/** The meta row a `publish` of `rollup(...)` would have left behind. */
function storedMetaFor(published: AdeUsageRollup): Record<string, unknown> {
  return {
    machine_key: published.machineKey,
    label: published.label,
    platform: published.platform,
    captured_at: published.capturedAt,
    source_id: published.source.sourceId,
    source_roots: JSON.stringify(published.source.roots),
  };
}

describe("account usage rollup store", () => {
  it("never reconciles away stored history when the incoming rollup has no rows", () => {
    // A peer answering mid-first-scan reports zero rows. Taking that as
    // authoritative would delete every stored day for that machine — and these
    // are CRR tables, so the deletes replicate to the whole account.
    const { db, statements, deletes } = fakeDb([
      storedRow({ day: "2026-08-01" }),
      storedRow({ day: "2026-08-02", provider: "codex", model: "gpt" }),
    ]);
    const store = createAccountUsageRollupStore({ db });

    expect(store.publish(rollup([]))).toBe(true);
    expect(deletes()).toEqual([]);
    // It does not even read the existing rows: there is nothing to reconcile.
    expect(statements.some((entry) => /select .* from usage_machine_rollups\b/i.test(entry.sql))).toBe(false);
    // The meta row is still refreshed, so the machine keeps its label and
    // captured-at even while it is still warming up.
    expect(statements.some((entry) => /insert into usage_machine_rollup_meta/i.test(entry.sql))).toBe(true);
  });

  it("keeps a provider's stored history when that provider's scan failed this round", () => {
    // A flaky mount makes the Claude scan throw. Codex still produced rows, so
    // the zero-row guard does not fire — and without the per-provider guard
    // every stored Claude day for this machine is deleted out of a
    // CRR-replicated table and the deletes replicate account-wide.
    const stored = [
      storedRow({ day: "2026-08-01", provider: "codex", model: "gpt" }),
      storedRow({ day: "2026-08-01", provider: "claude", model: "sonnet" }),
      storedRow({ day: "2026-07-04", provider: "claude", model: "opus" }),
    ];
    const incoming = rollup([rollupRow({ provider: "codex", model: "gpt" })]);

    const failed = fakeDb([...stored]);
    createAccountUsageRollupStore({ db: failed.db })
      .publish(incoming, { skipReconcileProviders: ["claude"] });
    expect(failed.deletes()).toEqual([]);

    // Control: with no failed provider reported, the same silence really does
    // mean the rows are gone and the reconcile still runs.
    const clean = fakeDb([...stored]);
    createAccountUsageRollupStore({ db: clean.db }).publish(incoming);
    expect(clean.deletes().map((entry) => entry.params)).toEqual([
      ["laptop", "2026-08-01", "claude", "sonnet"],
      ["laptop", "2026-07-04", "claude", "opus"],
    ]);
  });

  it("does not let a peer publish delete a provider the payload never mentioned", () => {
    // The peer-publish path is how `skipReconcileProviders` gets defeated. A
    // failed provider is absent from the owner's `scanResult.costs`, so it is
    // absent from what `getUsageRollup` hands a peer — and the peer has no
    // failure list to pass. Machine A fetches B, sees B's Claude rows as
    // vanished, deletes them under `machine_key = B`, and because these are CRR
    // tables the deletes replicate back to B and account-wide, undoing exactly
    // the protection B applied to itself. B only restores them when its own
    // scan succeeds, which for an unreadable mount is never.
    const stored = [
      storedRow({ day: "2026-08-01", provider: "codex", model: "gpt" }),
      storedRow({ day: "2026-08-01", provider: "claude", model: "sonnet" }),
      storedRow({ day: "2026-07-04", provider: "claude", model: "retired" }),
    ];
    const fetched = rollup([rollupRow({ provider: "codex", model: "gpt" })]);

    const peer = fakeDb([...stored]);
    createAccountUsageRollupStore({ db: peer.db }).publish(fetched, { ownerAuthoritative: false });
    expect(peer.deletes()).toEqual([]);

    // Control: a provider the payload *did* report is still reconciled, so a
    // genuine removal inside a reported provider still lands. `codex|gpt` is
    // present; `codex|retired` is not, and goes.
    const withinReported = fakeDb([
      storedRow({ day: "2026-08-01", provider: "codex", model: "gpt" }),
      storedRow({ day: "2026-07-04", provider: "codex", model: "retired" }),
      storedRow({ day: "2026-07-04", provider: "claude", model: "sonnet" }),
    ]);
    createAccountUsageRollupStore({ db: withinReported.db })
      .publish(fetched, { ownerAuthoritative: false });
    expect(withinReported.deletes().map((entry) => entry.params)).toEqual([
      ["laptop", "2026-07-04", "codex", "retired"],
    ]);
  });

  it("writes activity only when it moved, and never clears it for a rollup that has none", () => {
    const counts = activity({ "db-a": { "2026-08-01": [2, 1, 1, 0] } });
    const published: AdeUsageRollup = { ...rollup([rollupRow()]), activity: counts };
    const activityParam = (write: Statement | undefined) =>
      write?.params.find((param) => typeof param === "string" && param.startsWith("{"));

    // First counts for a machine: a change, written to the retired column.
    const first = fakeDb([storedRow()], storedMetaFor(published));
    expect(createAccountUsageRollupStore({ db: first.db }).publish(published)).toBe(true);
    expect(JSON.parse(String(activityParam(first.metaWrites()[0])))).toEqual(counts);
    const storedText = String(activityParam(first.metaWrites()[0]));

    // The same counts again: nothing to write, nothing to wake anyone for.
    const same = fakeDb([storedRow()], { ...storedMetaFor(published), source_window: storedText });
    expect(createAccountUsageRollupStore({ db: same.db }).publish(published)).toBe(false);
    expect(same.metaWrites()).toEqual([]);

    // A fresh capture time alone rewrites the meta row without naming the
    // activity column, so its CRR clock does not tick.
    const fresher = fakeDb([storedRow()], { ...storedMetaFor(published), source_window: storedText, captured_at: "2026-08-08T00:00:00.000Z" });
    expect(createAccountUsageRollupStore({ db: fresher.db }).publish(published)).toBe(false);
    expect(fresher.metaWrites()).toHaveLength(1);
    expect(fresher.metaWrites()[0]?.sql).not.toMatch(/source_window/);

    // An older machine's rollup, fetched live, carries no activity: the
    // stored counts are left alone, and the column is not named at all.
    const older = fakeDb([storedRow()], { ...storedMetaFor(published), source_window: storedText, label: "Renamed" });
    expect(createAccountUsageRollupStore({ db: older.db }).publish(rollup([rollupRow()]), { ownerAuthoritative: false })).toBe(true);
    expect(older.metaWrites()[0]?.sql).not.toMatch(/source_window/);

    const reader = fakeDb([storedRow()], { ...storedMetaFor(published), source_window: storedText });
    expect(createAccountUsageRollupStore({ db: reader.db }).readAll()[0]?.activity).toEqual(counts);
  });

});

const TIMEOUT_MS = 40;

function machines(...keys: string[]): AdeAccountMachinesResult {
  return {
    state: "ok",
    machines: keys.map((machineKey) => ({
      machineKey,
      name: machineKey,
      customName: null,
      platform: "darwin",
      online: true,
    })),
    message: null,
  } as unknown as AdeAccountMachinesResult;
}

function validRollup(machineKey: string): AdeUsageRollup {
  return {
    version: 1,
    machineKey,
    label: machineKey,
    platform: "darwin",
    capturedAt: "2026-08-09T00:00:00.000Z",
    source: { sourceId: `${machineKey}-marker`, roots: ["abc"] },
    rows: [],
  };
}

function deadline(timeoutMs: number): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return { signal: controller.signal, cancel: () => clearTimeout(timer) };
}

describe("account rollup live refresh", () => {
  it("never calls a target that is not already connected", async () => {
    const called: string[] = [];
    const fetch = createAccountRollupFetcher({
      listMachines: async () => machines("laptop", "studio"),
      resolveTargetIdForMachineKey: (machineKey) => `target-${machineKey}`,
      isTargetConnected: (targetId) => targetId === "target-studio",
      callMachineMethod: async (targetId) => {
        called.push(targetId);
        return validRollup("studio") as never;
      },
      localMachineKey: () => "this-machine",
    });

    const { signal, cancel } = deadline(TIMEOUT_MS);
    try {
      const result = await fetch({ timeoutMs: TIMEOUT_MS, signal });
      // The disconnected laptop is left to its durable rollup. Calling it would
      // route through the implicit-reconnect path and spend that machine's
      // automatic-reconnect budget on an optional page refresh.
      expect(called).toEqual(["target-studio"]);
      expect(result.rollups.map((entry) => entry.machineKey)).toEqual(["studio"]);
      expect(result.failures).toEqual([]);
    } finally {
      cancel();
    }
  });

  it("gives up on a hanging peer at the deadline instead of waiting for the pool", async () => {
    let released = (): void => {};
    const fetch = createAccountRollupFetcher({
      listMachines: async () => machines("laptop", "studio"),
      resolveTargetIdForMachineKey: (machineKey) => `target-${machineKey}`,
      isTargetConnected: () => true,
      callMachineMethod: async (targetId) => {
        if (targetId === "target-laptop") {
          // A peer whose connection is up but whose process is wedged: this
          // never settles until the test releases it.
          return await new Promise<never>((_resolve, reject) => {
            released = () => reject(new Error("released"));
          });
        }
        return validRollup("studio") as never;
      },
      localMachineKey: () => "this-machine",
    });

    const { signal, cancel } = deadline(TIMEOUT_MS);
    const startedAt = Date.now();
    try {
      const result = await fetch({ timeoutMs: TIMEOUT_MS, signal });
      const elapsed = Date.now() - startedAt;
      // Settled at the deadline, not held open by the wedged peer — which is
      // what keeps the caller's in-flight key from suppressing later refreshes.
      expect(elapsed).toBeLessThan(TIMEOUT_MS * 8);
      expect(result.rollups.map((entry) => entry.machineKey)).toEqual(["studio"]);
      expect(result.failures.map((entry) => entry.machineKey)).toEqual(["laptop"]);
    } finally {
      cancel();
      released();
    }
  });

  it("drops malformed rows and bounds the source record instead of handing them to the store", async () => {
    // A row whose scalars are the wrong shape makes `db.run` throw inside
    // `publish`, which swallows it — after an unknown number of rows were
    // written and before the delete-reconcile ran, leaving stored history
    // half-updated. And `roots` is JSON-stringified into a CRR meta cell with
    // nothing bounding it.
    const goodRow = {
      date: "2026-08-01",
      provider: "claude",
      model: "sonnet",
      inputTokens: 1,
      outputTokens: 1,
      cachedTokens: 0,
      totalTokens: 2,
      costUsd: 0.01,
      calls: 1,
    };
    const hostile = {
      ...validRollup("laptop"),
      rows: [
        goodRow,
        { ...goodRow, inputTokens: { nested: true } },
        { ...goodRow, date: 20260801 },
        { ...goodRow, totalTokens: Number.POSITIVE_INFINITY },
        null,
        "not-a-row",
      ],
      source: {
        sourceId: "s".repeat(400),
        roots: ["r".repeat(400), ...Array.from({ length: 200 }, (_, index) => `root-${index}`), 7],
      },
    };
    const fetch = createAccountRollupFetcher({
      listMachines: async () => machines("laptop"),
      resolveTargetIdForMachineKey: () => "target-laptop",
      isTargetConnected: () => true,
      callMachineMethod: async () => hostile as never,
      localMachineKey: () => "this-machine",
    });

    const { signal, cancel } = deadline(TIMEOUT_MS);
    try {
      const result = await fetch({ timeoutMs: TIMEOUT_MS, signal });
      const stored = result.rollups[0];
      expect(stored?.rows).toEqual([goodRow]);
      expect(stored?.source.roots).toHaveLength(32);
      expect(stored?.source.roots.every((root) => typeof root === "string" && root.length <= 128)).toBe(true);
      expect(stored?.source.sourceId?.length).toBe(128);
    } finally {
      cancel();
    }
  });

  it("bounds what a peer can hand the store", async () => {
    // `rows` and `source.window` are peer-controlled and land in CRR-replicated
    // tables. The guard only checked `Array.isArray(rows)`, so one machine could
    // put an unbounded payload into every other machine's database.
    const rows = Array.from({ length: 200_000 }, (_unused, index) => ({
      date: "2026-08-01",
      provider: "claude",
      model: `model-${index}`,
      inputTokens: 1,
      outputTokens: 1,
      cachedTokens: 0,
      totalTokens: 2,
      costUsd: 0,
      calls: 0,
    }));
    const oversized: AdeUsageRollup = {
      ...validRollup("laptop"),
      rows,
    };

    const fetch = createAccountRollupFetcher({
      listMachines: async () => machines("laptop"),
      resolveTargetIdForMachineKey: () => "target-laptop",
      isTargetConnected: () => true,
      callMachineMethod: async () => oversized as never,
      localMachineKey: () => "this-machine",
    });

    const { signal, cancel } = deadline(TIMEOUT_MS);
    try {
      const result = await fetch({ timeoutMs: TIMEOUT_MS, signal });
      const accepted = result.rollups[0];
      if (!accepted) throw new Error("expected the peer to still contribute");
      // Truncated, not rejected: an odd payload costs that machine precision.
      expect(accepted.rows.length).toBeLessThanOrEqual(80_000);
      expect(accepted.rows.length).toBeLessThan(rows.length);
      expect(result.failures).toEqual([]);
    } finally {
      cancel();
    }
  });

  it("clamps peer row scalars to non-negative integers", async () => {
    // Finiteness was checked; sign and integrality were not. `foldRollupsIntoStats`
    // adds these straight into the account total, the daily chart point and the
    // per-machine sort with no clamp of its own, so a negative drives the page's
    // numbers *down* — and a fraction reaches an `integer not null` column via
    // SQLite type affinity.
    const hostile: AdeUsageRollup = {
      ...validRollup("laptop"),
      rows: [{
        date: "2026-08-01",
        provider: "claude",
        model: "sonnet",
        inputTokens: -1e12,
        outputTokens: 1.5,
        cachedTokens: -0.5,
        totalTokens: -1e12,
        costUsd: -1_000,
        calls: 2.9,
      }] as never,
    };
    const fetch = createAccountRollupFetcher({
      listMachines: async () => machines("laptop"),
      resolveTargetIdForMachineKey: () => "target-laptop",
      isTargetConnected: () => true,
      callMachineMethod: async () => hostile as never,
      localMachineKey: () => "this-machine",
    });

    const { signal, cancel } = deadline(TIMEOUT_MS);
    try {
      const result = await fetch({ timeoutMs: TIMEOUT_MS, signal });
      expect(result.rollups[0]?.rows).toEqual([{
        date: "2026-08-01",
        provider: "claude",
        model: "sonnet",
        inputTokens: 0,
        outputTokens: 1,
        cachedTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        calls: 2,
      }]);
    } finally {
      cancel();
    }
  });
});

// ---------------------------------------------------------------------------
// Local machine identity — the key every peer files this computer's usage under
// ---------------------------------------------------------------------------

describe("local account machine identity", () => {
  it("treats a Windows delete-pending race as contention, and a real failure as fatal", () => {
    // Windows does not unlink a name until every handle to it closes, so a
    // concurrent `wx` against a delete-pending name reports EPERM/EACCES/EBUSY
    // where POSIX reports EEXIST. Reading those as fatal makes the caller
    // publish nothing, and the machine silently drops out of the account
    // directory. This is the branch a macOS or Linux runner can never reach on
    // its own, which is exactly why the platform is injected.
    for (const code of ["EPERM", "EACCES", "EBUSY"]) {
      const error = Object.assign(new Error(code), { code });
      expect(isCreateContention(error, "win32")).toBe(true);
      expect(isCreateContention(error, "darwin")).toBe(false);
      expect(isCreateContention(error, "linux")).toBe(false);
    }

    // EEXIST is contention everywhere.
    const exists = Object.assign(new Error("EEXIST"), { code: "EEXIST" });
    for (const platform of ["win32", "darwin", "linux"] as const) {
      expect(isCreateContention(exists, platform)).toBe(true);
    }

    // A genuinely fatal write must still throw on Windows rather than being
    // swallowed as a race — otherwise a read-only or full disk reads as
    // "someone else won" and the caller re-reads a file that is not there.
    const readOnly = Object.assign(new Error("EROFS"), { code: "EROFS" });
    expect(isCreateContention(readOnly, "win32")).toBe(false);
    expect(isCreateContention(new Error("no code at all"), "win32")).toBe(false);
    expect(isCreateContention(null, "win32")).toBe(false);
  });

  it("recovers from a Windows delete-pending create race instead of throwing", () => {
    const secretsDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-machine-identity-race-"));
    const posixSecretsDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-machine-identity-posix-"));
    const deviceIdPath = path.join(secretsDir, "sync-device-id");
    // The real race: this process finds no id, and its exclusive create loses
    // to a sibling that wrote the file a moment earlier. On Windows that
    // failure arrives as EPERM, not EEXIST. Treating it as fatal would throw
    // out of the identity resolver, and the caller's fallback for a thrown
    // identity is to publish nothing — the machine vanishes from the account
    // directory. Only reachable on a macOS/Linux runner because the platform
    // is injected.
    const writeFileSync = vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
      fs.appendFileSync(deviceIdPath, "winner-device-id\n");
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });
    try {
      const identity = getOrCreateLocalAccountMachineIdentity({
        secretsDir,
        randomUUID: () => "loser-device-id",
        platform: "win32",
      });
      expect(identity.deviceId).toBe("winner-device-id");

      // The same failure on a POSIX platform is a genuine error, not a race,
      // and must surface rather than be swallowed. A machine with no id yet:
      // this process already remembers the id above for its own folder.
      writeFileSync.mockImplementationOnce(() => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      });
      expect(() => getOrCreateLocalAccountMachineIdentity({
        secretsDir: posixSecretsDir,
        randomUUID: () => "loser-device-id",
        platform: "darwin",
      })).toThrow(/EPERM/);
    } finally {
      writeFileSync.mockRestore();
      fs.rmSync(secretsDir, { recursive: true, force: true });
      fs.rmSync(posixSecretsDir, { recursive: true, force: true });
    }
  });
});
