// Repeatable local weak-network benchmark for host `mobileCacheV1` vs legacy CRR phone sync.
//
// Usage (from apps/ade-cli or repo root):
//   cd apps/ade-cli && npx tsx ../../scripts/perf/net/mobile-cache-weak-net.bench.mts \
//     [--profiles lan,lte,3g] [--runs 2] [--post-hello-ms 5000] [--loss 0] [--pipelined] [--followup-lanes] \
//     [--scenarios cold_contended,cold_uncontended,reconnect_idle,reconnect_behind,steady_refresh] \
//     [--json <path-inside-lane>]
//
// Controlled transport modeling ONLY:
// - Runs the real production `createSyncHostService` + `createSyncRemoteCommandService` +
//   `syncProtocol` (per-envelope deflate, binary/chunked frames) in-process on loopback `127.0.0.1:0`.
// - Wires a headless phone socket through the real `scripts/perf/net/slow-proxy.mjs` in-process
//   across LAN, LTE (10 Mbps / 60 ms RTT), and 3G (400 kbps / 400 ms RTT).
// - Uses deterministic in-memory DB/session/lane/PR stubs (zero external services, zero git/app
//   processes, zero writes outside an ephemeral gitignored folder under this lane's `.tmp`,
//   cleaned up on exit).
// - Preserves real host scheduling (`pollIntervalMs = 400`, `CHANGESET_ACK_WINDOW_OPEN_AFTER_HELLO_MS = 3000 ms`).
//   In particular, legacy holds CRR batches after batch #1 for the first 3–8 s after hello, so when
//   batch #1 does not contend with Work on the downstream pipe (`cold_uncontended`, `reconnect_idle`),
//   first-screen Work latency is similar between legacy and `mobileCacheV1`.

// Must be set BEFORE dynamically importing `syncHostService.ts` (which captures `SYNC_HOST_BIND_HOST`
// at module-load time and checks `ADE_TAILSCALE_SERVE` / `NODE_ENV` for discovery/tailscale guards).
process.env.ADE_SYNC_BIND_HOST = "127.0.0.1";
process.env.ADE_TAILSCALE_SERVE = "0";
process.env.ADE_DISABLE_AUTOMATIONS = "1";
process.env.NODE_ENV = "test";

import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { medianOrNull as median } from "../service/bench-kit.mts";
// @ts-expect-error plain ESM helper without TypeScript declarations
import { startSlowProxy, NETWORK_PROFILES } from "./slow-proxy.mjs";

import type { CrsqlChangeRow, SyncInvalidationBatchPayload, SyncPeerMetadata } from "../../../apps/desktop/src/shared/types";
import type { MachineIdentitySigningStore } from "../../../apps/ade-cli/src/services/sync/machineIdentitySigningStore";

const WebSocketCtor = createRequire(
  path.resolve(import.meta.dirname, "../../../apps/ade-cli/package.json"),
)("ws") as typeof import("ws").default;
type WebSocketInstance = import("ws").default;

const repoRoot = path.resolve(import.meta.dirname, "../../..");

const { createSyncHostService } = await import(
  "../../../apps/ade-cli/src/services/sync/syncHostService"
);
const {
  createSyncEnvelopeChunkAssembler,
  encodeSyncEnvelopeFrames,
  parseSyncEnvelopeChunkPayload,
  parseSyncEnvelopeFrame,
  syncFrameByteLength,
} = await import("../../../apps/ade-cli/src/services/sync/syncProtocol");
const { rawPublicKeyFromSpki } = await import(
  "../../../apps/desktop/src/shared/sync/adoptChannelCrypto"
);
const { SYNC_MOBILE_CACHE_V1_CAPABILITY } = await import(
  "../../../apps/desktop/src/shared/types/sync"
);

type Mode = "legacy" | "mobileCacheV1";
type ScenarioName =
  | "cold_contended"
  | "cold_uncontended"
  | "reconnect_idle"
  | "reconnect_behind"
  | "steady_refresh";

const ALL_SCENARIOS: readonly ScenarioName[] = [
  "cold_contended",
  "cold_uncontended",
  "reconnect_idle",
  "reconnect_behind",
  "steady_refresh",
];

type Options = {
  profiles: string[];
  runs: number;
  postHelloMs: number;
  lossPct: number;
  followupLanes: boolean;
  pipelined: boolean;
  scenarios: ScenarioName[];
  jsonPath: string | null;
};

function parseOptions(argv: string[]): Options {
  const read = (name: string): string | null => {
    const idx = argv.indexOf(name);
    return idx >= 0 ? argv[idx + 1] ?? null : null;
  };
  const profiles = (read("--profiles") ?? "lan,lte,3g")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  for (const profile of profiles) {
    if (!NETWORK_PROFILES[profile]) {
      throw new Error(`Unknown profile "${profile}". Available: ${Object.keys(NETWORK_PROFILES).join(", ")}`);
    }
  }
  const scenariosRaw = (read("--scenarios") ?? ALL_SCENARIOS.join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const scenarios: ScenarioName[] = [];
  for (const entry of scenariosRaw) {
    if (!ALL_SCENARIOS.includes(entry as ScenarioName)) {
      throw new Error(`Unknown scenario "${entry}". Available: ${ALL_SCENARIOS.join(", ")}`);
    }
    scenarios.push(entry as ScenarioName);
  }
  const runs = Math.max(1, Math.floor(Number(read("--runs") ?? 2)));
  const postHelloMs = Math.max(500, Math.floor(Number(read("--post-hello-ms") ?? 5000)));
  const lossPct = Math.max(0, Number(read("--loss") ?? 0));
  const pipelined = argv.includes("--pipelined");
  const jsonArg = read("--json");
  let jsonPath: string | null = null;
  if (jsonArg) {
    const resolved = path.resolve(jsonArg);
    const rel = path.relative(repoRoot, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`--json path must stay inside this lane worktree (${repoRoot}); got ${resolved}`);
    }
    jsonPath = resolved;
  }
  return { profiles, runs, postHelloMs, lossPct, pipelined, followupLanes: argv.includes("--followup-lanes"), scenarios, jsonPath };
}

// ---------------------------------------------------------------------------
// Deterministic seeded dataset (realistic semi-compressible payloads)
// ---------------------------------------------------------------------------

function mulberry32(seedInit: number): () => number {
  let seed = seedInit >>> 0;
  return () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const VOCAB = (
  "lane worktree commit rebase branch session terminal transcript delta snapshot signature "
  + "cache invalidation phone desktop proxy latency bandwidth payload diff review check merge "
  + "prompt tool output status active settled running waiting pinned recent project sync cursor "
  + "envelope frame deflate binary chunked batch ack window reconnect cold warm steady refresh"
).split(" ");

function seededWords(rng: () => number, count: number): string {
  const parts: string[] = [];
  for (let i = 0; i < count; i += 1) parts.push(VOCAB[Math.floor(rng() * VOCAB.length)]!);
  return parts.join(" ");
}

function seededHex(rng: () => number, len: number): string {
  let out = "";
  for (let i = 0; i < len; i += 1) out += Math.floor(rng() * 16).toString(16);
  return out;
}

type BenchLane = {
  id: string;
  projectId: string;
  name: string;
  laneType: "primary" | "worktree";
  baseRef: string;
  branchRef: string;
  worktreePath: string;
  isEditProtected: boolean;
  status: "active";
  createdAt: string;
  archivedAt: null;
  gitStatus: {
    dirty: boolean;
    ahead: number;
    behind: number;
    stagedCount: number;
    unstagedCount: number;
    untrackedCount: number;
    conflictedCount: number;
  };
};

type BenchSession = {
  id: string;
  laneId: string;
  ptyId: null;
  tracked: boolean;
  title: string;
  status: "running" | "completed";
  startedAt: string;
  endedAt: string | null;
  exitCode: number | null;
  transcriptPath: string | null;
  toolType: "claude-chat" | "codex-chat" | "opencode-chat";
  chatSessionId: null;
  pinned: boolean;
  attentionRequestedAt: string | null;
  lastActivityAt: string;
  updatedAt: string;
  settledAt: string | null;
  provider: "claude" | "codex" | "opencode";
  model: string;
  summary: string;
};

type BenchPr = {
  id: string;
  laneId: string;
  number: number;
  title: string;
  state: "open" | "draft" | "merged";
  url: string;
  headRefName: string;
  baseRefName: string;
  updatedAt: string;
  authorLogin: string;
};

type Dataset = {
  projectId: string;
  lanes: BenchLane[];
  sessions: BenchSession[];
  prs: BenchPr[];
};

const BASE_T0 = Date.parse("2026-10-20T12:00:00.000Z");

function buildDataset(projectRoot: string, seed = 1337): Dataset {
  const rng = mulberry32(seed);
  const projectId = "project-bench-mobile-cache";
  const lanes: BenchLane[] = [];
  for (let i = 0; i < 20; i += 1) {
    const id = `lane-${String(i).padStart(2, "0")}-${seededHex(rng, 8)}`;
    const branch = i === 0 ? "main" : `feat/${seededWords(rng, 2).replace(/\s+/g, "-")}-${i}`;
    lanes.push({
      id,
      projectId,
      name: i === 0 ? "Primary" : `feature-${i}`,
      laneType: i === 0 ? "primary" : "worktree",
      baseRef: "main",
      branchRef: branch,
      worktreePath: i === 0 ? projectRoot : path.join(projectRoot, ".ade", "worktrees", `feature-${i}`),
      isEditProtected: false,
      status: "active",
      createdAt: new Date(BASE_T0 - (20 - i) * 3_600_000).toISOString(),
      archivedAt: null,
      gitStatus: {
        dirty: i % 3 === 1,
        ahead: i % 4,
        behind: i % 2,
        stagedCount: i % 3,
        unstagedCount: i % 5,
        untrackedCount: i % 2,
        conflictedCount: 0,
      },
    });
  }

  const tools = [
    { toolType: "claude-chat" as const, provider: "claude" as const, model: "claude-sonnet-4-5" },
    { toolType: "codex-chat" as const, provider: "codex" as const, model: "gpt-5-codex" },
    { toolType: "opencode-chat" as const, provider: "opencode" as const, model: "opencode/sonnet" },
  ];
  const sessions: BenchSession[] = [];
  for (let i = 0; i < 200; i += 1) {
    const tool = tools[i % tools.length]!;
    const lane = lanes[i % lanes.length]!;
    const isRunning = i < 4;
    const isPinned = i < 2;
    const startedMs = BASE_T0 - (i + 1) * 900_000;
    const updatedMs = BASE_T0 - i * 180_000;
    const id = `sess-${String(i).padStart(3, "0")}-${seededHex(rng, 12)}`;
    sessions.push({
      id,
      laneId: lane.id,
      ptyId: null,
      tracked: true,
      title: `${isRunning ? "Active" : "Task"} ${i}: ${seededWords(rng, 6)}`,
      status: isRunning ? "running" : "completed",
      startedAt: new Date(startedMs).toISOString(),
      endedAt: isRunning ? null : new Date(updatedMs).toISOString(),
      exitCode: isRunning ? null : 0,
      transcriptPath: null,
      toolType: tool.toolType,
      chatSessionId: null,
      pinned: isPinned,
      attentionRequestedAt: i === 1 ? new Date(updatedMs).toISOString() : null,
      lastActivityAt: new Date(updatedMs).toISOString(),
      updatedAt: new Date(updatedMs).toISOString(),
      settledAt: isRunning ? null : new Date(updatedMs).toISOString(),
      provider: tool.provider,
      model: tool.model,
      summary: `${seededWords(rng, 14)} (${seededHex(rng, 8)})`,
    });
  }

  const prs: BenchPr[] = [];
  for (let i = 0; i < 24; i += 1) {
    const lane = lanes[i % lanes.length]!;
    prs.push({
      id: `pr-${String(i).padStart(2, "0")}-${seededHex(rng, 8)}`,
      laneId: lane.id,
      number: 1000 + i,
      title: `PR #${1000 + i}: ${seededWords(rng, 6)}`,
      state: i < 4 ? "open" : i < 6 ? "draft" : "merged",
      url: `https://github.invalid/daex/demo/pull/${1000 + i}`,
      headRefName: lane.branchRef,
      baseRefName: "main",
      updatedAt: new Date(BASE_T0 - i * 1_800_000).toISOString(),
      authorLogin: "bench-user",
    });
  }

  return { projectId, lanes, sessions, prs };
}

function makeChangeRow(
  table: string,
  pk: string,
  cid: string,
  val: string,
  dbVersion: number,
  seq: number,
  siteId: string,
): CrsqlChangeRow {
  return {
    table,
    pk,
    cid,
    val,
    col_version: 1,
    db_version: dbVersion,
    site_id: siteId,
    cl: 1,
    seq,
  };
}

/** Realistic semi-compressible value JSON (~1.05 KB each; ~2.5-3.2x deflate ratio). */
function realisticRowPayload(rng: () => number, kind: string, index: number): string {
  return JSON.stringify({
    kind,
    id: `${kind}-${index}-${seededHex(rng, 16)}`,
    sha: seededHex(rng, 40),
    parentSha: seededHex(rng, 40),
    branch: `feat/${seededWords(rng, 3).replace(/\s+/g, "-")}-${seededHex(rng, 6)}`,
    title: seededWords(rng, 18),
    detail: seededWords(rng, 48),
    files: [
      `apps/ios/ADE/Services/${seededWords(rng, 2).replace(/\s+/g, "")}-${seededHex(rng, 6)}.swift`,
      `apps/ade-cli/src/services/sync/${seededWords(rng, 2).replace(/\s+/g, "")}-${seededHex(rng, 6)}.ts`,
      `apps/desktop/src/shared/${seededWords(rng, 2).replace(/\s+/g, "")}-${seededHex(rng, 6)}.ts`,
    ],
    tokenHash: seededHex(rng, 32),
    updatedAt: new Date(BASE_T0 - index * 37_000).toISOString(),
  });
}

type InMemoryDbState = {
  siteId: string;
  dbVersion: number;
  changes: CrsqlChangeRow[];
  watermarks: Map<string, number>;
  watermarkReads: Array<{ sql: string; params: unknown[] }>;
  watermarkWrites: Array<{ sql: string; params: unknown[] }>;
};

/**
 * Contended backlog:
 * - Version 1: `projects` row (~380 B).
 * - Versions 2..220: ~520 realistic rows across `lanes`, `terminal_sessions`, `pull_requests`
 *   (~600 KB raw JSON).
 * Because `selectChangesetBatchChunk` packs versions 1..K up to `DEFAULT_MAX_CHANGESET_BATCH_BYTES`
 * (256 KiB) / 250 rows, batch #1 naturally fills to ~250 KiB raw (~75-95 KiB deflate wire) and is
 * pumped immediately after `hello_ok` (`syncHostService.ts` line 9995). Remaining batches (~350 KiB
 * raw) wait behind the host's 3 s `CHANGESET_ACK_WINDOW_OPEN_AFTER_HELLO_MS` hold.
 */
function buildContendedBacklog(siteId: string, projectId: string): InMemoryDbState {
  const rng = mulberry32(4201);
  const changes: CrsqlChangeRow[] = [];
  changes.push(
    makeChangeRow(
      "projects",
      projectId,
      "display_name",
      JSON.stringify({ id: projectId, name: "bench-project", rootPath: "/bench/project" }),
      1,
      0,
      siteId,
    ),
  );
  const tables = ["terminal_sessions", "lanes", "pull_requests"] as const;
  let dbVersion = 1;
  for (let step = 0; step < 220; step += 1) {
    dbVersion += 1;
    const rowsInStep = step % 3 === 0 ? 3 : 2;
    for (let r = 0; r < rowsInStep; r += 1) {
      const table = tables[(step + r) % tables.length]!;
      const idx = step * 3 + r;
      changes.push(
        makeChangeRow(
          table,
          `${table}-${idx}-${seededHex(rng, 6)}`,
          "metadata_json",
          realisticRowPayload(rng, table, idx),
          dbVersion,
          r,
          siteId,
        ),
      );
    }
  }
  return { siteId, dbVersion, changes, watermarks: new Map(), watermarkReads: [], watermarkWrites: [] };
}

/**
 * Uncontended-first-batch backlog (control scenario for the host's real 3 s post-hello hold):
 * - Version 1: tiny `projects` row (~380 B).
 * - Version 2: ONE single row (~265 KiB raw JSON, > 256 KiB `DEFAULT_MAX_CHANGESET_BATCH_BYTES`
 *   and < 1 MiB `MAX_CHANGESET_STEP_BYTES`).
 * - Versions 3..120: ~260 KiB raw across normal steps.
 * Because `selectChangesetBatchChunk` checks `chunkBytes + changeBytes > maxBytes` when entering
 * a new `db_version`, version 1 (~380 B) is sent alone in batch #1 (~0.5 KiB wire, zero head-of-line
 * contention with Work), and versions 2..120 are held by the REAL host behind
 * `CHANGESET_ACK_WINDOW_OPEN_AFTER_HELLO_MS` (3,000 ms).
 */
function buildUncontendedBacklog(siteId: string, projectId: string): InMemoryDbState {
  const rng = mulberry32(4202);
  const changes: CrsqlChangeRow[] = [];
  changes.push(
    makeChangeRow(
      "projects",
      projectId,
      "display_name",
      JSON.stringify({ id: projectId, name: "bench-project", rootPath: "/bench/project" }),
      1,
      0,
      siteId,
    ),
  );
  // Version 2: one row whose JSON exceeds DEFAULT_MAX_CHANGESET_BATCH_BYTES (256 KiB = 262,144 B)
  // so batch #1 stops cleanly after version 1 without splitting version 2.
  const bulkVersion = 2;
  const bulkParts: string[] = [];
  for (let i = 0; i < 320; i += 1) {
    bulkParts.push(realisticRowPayload(rng, "bulk_entry", i));
  }
  changes.push(
    makeChangeRow(
      "lanes",
      `bulk-snapshot-${seededHex(rng, 8)}`,
      "snapshot_json",
      `[${bulkParts.join(",")}]`,
      bulkVersion,
      0,
      siteId,
    ),
  );
  const tables = ["terminal_sessions", "lanes", "pull_requests"] as const;
  let dbVersion = bulkVersion;
  for (let step = 0; step < 118; step += 1) {
    dbVersion += 1;
    for (let r = 0; r < 2; r += 1) {
      const table = tables[(step + r) % tables.length]!;
      const idx = 500 + step * 2 + r;
      changes.push(
        makeChangeRow(
          table,
          `${table}-${idx}-${seededHex(rng, 6)}`,
          "metadata_json",
          realisticRowPayload(rng, table, idx),
          dbVersion,
          r,
          siteId,
        ),
      );
    }
  }
  return { siteId, dbVersion, changes, watermarks: new Map(), watermarkReads: [], watermarkWrites: [] };
}

/** Append offline DB mutations (used in `reconnect_behind`). */
function appendOfflineBacklog(db: InMemoryDbState, seed = 4203): { addedRows: number; addedRawBytes: number } {
  const rng = mulberry32(seed);
  const tables = ["terminal_sessions", "lanes", "pull_requests"] as const;
  let addedRows = 0;
  let addedRawBytes = 0;
  for (let step = 0; step < 90; step += 1) {
    db.dbVersion += 1;
    for (let r = 0; r < 2; r += 1) {
      const table = tables[(step + r) % tables.length]!;
      const idx = 2000 + step * 2 + r;
      const row = makeChangeRow(
        table,
        `${table}-offline-${idx}-${seededHex(rng, 6)}`,
        "metadata_json",
        realisticRowPayload(rng, `offline_${table}`, idx),
        db.dbVersion,
        r,
        db.siteId,
      );
      db.changes.push(row);
      addedRows += 1;
      addedRawBytes += Buffer.byteLength(JSON.stringify(row), "utf8");
    }
  }
  return { addedRows, addedRawBytes };
}

function appendExcludedTableWrite(db: InMemoryDbState, seed = 4204): { version: number; rawBytes: number } {
  const rng = mulberry32(seed);
  db.dbVersion += 1;
  const version = db.dbVersion;
  let rawBytes = 0;
  const excludedTables = ["operations", "attempt_transcripts"] as const;
  for (let r = 0; r < 20; r += 1) {
    const table = excludedTables[r % excludedTables.length]!;
    const row = makeChangeRow(
      table,
      `${table}-excl-${version}-${r}`,
      "payload_json",
      realisticRowPayload(rng, table, r),
      version,
      r,
      db.siteId,
    );
    db.changes.push(row);
    rawBytes += Buffer.byteLength(JSON.stringify(row), "utf8");
  }
  return { version, rawBytes };
}

function appendLiveVisibleMutation(db: InMemoryDbState, seed = 4205): { version: number; rawBytes: number; rows: number } {
  const rng = mulberry32(seed);
  db.dbVersion += 1;
  const version = db.dbVersion;
  let rawBytes = 0;
  const tables = ["terminal_sessions", "lanes"] as const;
  const rows = 24;
  for (let r = 0; r < rows; r += 1) {
    const table = tables[r % tables.length]!;
    const row = makeChangeRow(
      table,
      `${table}-live-${version}-${r}`,
      "metadata_json",
      realisticRowPayload(rng, `live_${table}`, r),
      version,
      r,
      db.siteId,
    );
    db.changes.push(row);
    rawBytes += Buffer.byteLength(JSON.stringify(row), "utf8");
  }
  return { version, rawBytes, rows };
}

function rawChangesBytes(changes: readonly CrsqlChangeRow[]): number {
  let total = 0;
  for (const row of changes) total += Buffer.byteLength(JSON.stringify(row), "utf8");
  return total;
}

// ---------------------------------------------------------------------------
// In-process host harness (no external services, no writes outside lane tmp)
// ---------------------------------------------------------------------------

function createInMemorySigningStore(filePath: string): MachineIdentitySigningStore {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const record = {
    version: 1 as const,
    createdAt: new Date(BASE_T0).toISOString(),
    publicKeyRawBase64: rawPublicKeyFromSpki(publicKey).toString("base64"),
    privateKeyPkcs8Base64: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    privateKey,
  };
  return {
    filePath,
    getOrCreate: () => record,
  };
}

type BenchHost = {
  port: number;
  bootstrapToken: string;
  dataset: Dataset;
  dbState: InMemoryDbState;
  dispose: () => Promise<void>;
};

async function startBenchHost(args: {
  ephemeralDir: string;
  dbState: InMemoryDbState;
  dataset: Dataset;
  pollIntervalMs?: number;
}): Promise<BenchHost> {
  const runId = randomBytes(4).toString("hex");
  const projectRoot = path.join(args.ephemeralDir, `proj-${runId}`);
  fs.mkdirSync(path.join(projectRoot, ".ade", "secrets"), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, ".ade", "cache"), { recursive: true });

  const silentLogger = {
    debug() {},
    info() {},
    warn(msg: string, meta?: unknown) {
      if (process.env.BENCH_DEBUG === "1") process.stderr.write(`[host warn] ${msg} ${JSON.stringify(meta ?? {})}\n`);
    },
    error(msg: string, meta?: unknown) {
      process.stderr.write(`[host error] ${msg} ${JSON.stringify(meta ?? {})}\n`);
    },
  };
  const noop = () => undefined;
  const { dbState, dataset } = args;

  const pinStore = {
    getPin: () => "424242",
    getStatus: () => ({ configured: true, updatedAt: new Date(BASE_T0).toISOString() }),
    setPin: () => ({ configured: true, updatedAt: new Date(BASE_T0).toISOString() }),
    clearPin: noop,
    verifyPin: (candidate: string) => candidate === "424242",
  };

  const host = createSyncHostService({
    db: {
      run: (sql: string, params: unknown[] = []) => {
        if (sql.includes("sync_peer_changeset_watermarks")) {
          dbState.watermarkWrites.push({ sql, params });
          if (sql.toLowerCase().includes("insert into sync_peer_changeset_watermarks") && params.length >= 3) {
            const key = `${String(params[0])}::${String(params[1])}`;
            const nextVer = Math.max(0, Math.floor(Number(params[2]) || 0));
            const existing = dbState.watermarks.get(key);
            if (sql.toLowerCase().includes("do nothing")) {
              if (existing == null) dbState.watermarks.set(key, nextVer);
            } else {
              dbState.watermarks.set(key, existing == null ? nextVer : Math.max(existing, nextVer));
            }
          }
        }
      },
      get: (sql: string, params: unknown[] = []) => {
        if (sql.includes("sync_peer_changeset_watermarks")) {
          dbState.watermarkReads.push({ sql, params });
          if (params.length >= 2) {
            const key = `${String(params[0])}::${String(params[1])}`;
            const existing = dbState.watermarks.get(key);
            return existing == null ? null : { db_version: existing };
          }
        }
        return null;
      },
      all: () => [],
      sync: {
        getSiteId: () => dbState.siteId,
        getDbVersion: () => dbState.dbVersion,
        exportChangesSince: (fromDbVersion: number) =>
          dbState.changes.filter((change) => Number(change.db_version) > fromDbVersion),
        applyChanges: () => ({ appliedCount: 0 }),
        discardUnpublishedChangesForTables: noop,
      },
    },
    logger: silentLogger,
    projectId: dataset.projectId,
    projectRoot,
    port: 0,
    pollIntervalMs: args.pollIntervalMs ?? 400,
    pollIdleIntervalMs: 2_000,
    brainStatusIntervalMs: 600_000,
    heartbeatIntervalMs: 600_000,
    discoveryEnabled: false,
    bootstrapTokenPath: path.join(projectRoot, ".ade", "secrets", "sync-bootstrap-token"),
    pairingSecretsPath: path.join(projectRoot, ".ade", "secrets", "sync-paired-devices.json"),
    machineIdentitySigningStore: createInMemorySigningStore(
      path.join(projectRoot, ".ade", "secrets", "machine-identity-signing.json"),
    ),
    verifyAccountAttestation: async () => ({
      ok: false,
      code: "disabled",
      message: "bench disables account attestation",
    }),
    pinStore,
    deviceRegistryService: {
      listDevices: () => [],
      ensureLocalDevice: () => ({
        deviceId: "bench-host-device",
        siteId: dbState.siteId,
        name: "Bench Host",
        platform: process.platform === "win32" ? "Windows" : "macOS",
        deviceType: "desktop",
        createdAt: new Date(BASE_T0).toISOString(),
        updatedAt: new Date(BASE_T0).toISOString(),
        lastSeenAt: new Date(BASE_T0).toISOString(),
        lastHost: "127.0.0.1",
        lastPort: 0,
        tailscaleIp: null,
        ipAddresses: ["127.0.0.1"],
        metadata: {},
      }),
      // Matches real SQLite behavior: upsertPeerMetadata writes `sync_devices` and increments db_version.
      upsertPeerMetadata: (peer: SyncPeerMetadata) => {
        dbState.dbVersion += 1;
        dbState.changes.push(
          makeChangeRow(
            "sync_devices",
            peer.deviceId,
            "last_seen_at",
            new Date().toISOString(),
            dbState.dbVersion,
            0,
            dbState.siteId,
          ),
        );
        return { deviceId: peer.deviceId };
      },
    },
    fileService: {},
    laneService: {
      list: () => dataset.lanes,
      get: (id: string) => dataset.lanes.find((l) => l.id === id) ?? null,
      refreshSnapshots: async () => ({
        refreshedCount: dataset.lanes.length,
        lanes: dataset.lanes,
      }),
      listStateSnapshots: () => [],
      create: noop,
      archive: noop,
    },
    prService: {
      listAll: async () => dataset.prs,
      listOpenPullRequests: async () => dataset.prs.filter((p) => p.state === "open" || p.state === "draft"),
    },
    sessionService: {
      list: (filters?: { limit?: number | null }) => {
        const limit = typeof filters?.limit === "number" && filters.limit > 0
          ? filters.limit
          : dataset.sessions.length;
        return dataset.sessions.slice(0, limit);
      },
      get: (id: string) => dataset.sessions.find((s) => s.id === id) ?? null,
    },
    ptyService: {
      create: noop,
      readTranscriptTail: async () => "",
      hasLivePty: () => false,
      enrichSessions: (rows: unknown[]) => rows,
    },
    computerUseArtifactBrokerService: { listArtifacts: () => [] },
    projectCatalogProvider: {
      listProjects: async () => ({
        projects: [{
          id: dataset.projectId,
          displayName: "bench-project",
          rootPath: projectRoot,
          repoOwner: null,
          repoName: null,
          defaultBaseRef: "main",
          lastOpenedAt: new Date(BASE_T0).toISOString(),
          laneCount: dataset.lanes.length,
          isAvailable: true,
          isCached: true,
          isOpen: true,
        }],
      }),
      prepareProjectConnection: async () => ({ ok: false, message: "not supported in bench" }),
    },
  } as unknown as Parameters<typeof createSyncHostService>[0]);

  const port = await host.waitUntilListening();
  return {
    port,
    bootstrapToken: host.getBootstrapToken(),
    dataset,
    dbState,
    dispose: async () => {
      await host.dispose();
    },
  };
}

// ---------------------------------------------------------------------------
// Headless iOS-compatible phone client (per-envelope deflate, binary/chunked)
// ---------------------------------------------------------------------------

const COMMON_PHONE_CAPABILITIES = [
  "chunkedEnvelopes",
  "relayReauthorizeV1",
  "binaryEnvelopes",
  "foldedReplay",
  "mobileChatSlimV1",
  "rosterChatDeltaV1",
  "rosterPrioritySnapshotV1",
  "rosterChatPagesV1",
  "commandRoutingGroupsV1",
];

function capabilitiesForMode(mode: Mode): string[] {
  return mode === "mobileCacheV1"
    ? [SYNC_MOBILE_CACHE_V1_CAPABILITY, "changesetAck", "changesetAckWindowV1", ...COMMON_PHONE_CAPABILITIES]
    : ["changesetAck", "changesetAckWindowV1", ...COMMON_PHONE_CAPABILITIES];
}

type ReceivedMsg = {
  type: string;
  requestId: string | null;
  payload: any;
  wireBytes: number;
  decodedBytes: number;
  atMs: number;
};

class BenchPhoneClient {
  readonly ws: WebSocketInstance;
  readonly startedAt = performance.now();
  readonly received: ReceivedMsg[] = [];
  readonly sent: Array<{ type: string; wireBytes: number; atMs: number }> = [];
  compression: { codec: "deflate"; thresholdBytes: number } | null = null;
  binaryFrames = false;
  maxFrameBytes: number | null = null;
  projectId: string | null = null;
  private readonly assembler = createSyncEnvelopeChunkAssembler();
  private readonly chunkWire = new Map<string, number>();
  private readonly listeners: Array<(msg: ReceivedMsg) => void> = [];
  private readonly waiters = new Map<string, (msg: ReceivedMsg) => void>();

  constructor(url: string) {
    // Matches iOS URLSessionWebSocketTask (no permessage-deflate; uses per-envelope deflate).
    this.ws = new WebSocketCtor(url, { perMessageDeflate: false, handshakeTimeout: 30_000 });
    this.ws.binaryType = "nodebuffer";
    this.ws.on("message", (data: Buffer, isBinary: boolean) => this.onFrame(data, isBinary));
  }

  elapsed(): number {
    return performance.now() - this.startedAt;
  }

  opened(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
  }

  on(listener: (msg: ReceivedMsg) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const idx = this.listeners.indexOf(listener);
      if (idx >= 0) this.listeners.splice(idx, 1);
    };
  }

  private onFrame(data: Buffer, isBinary: boolean): void {
    const frame: Buffer | string = isBinary ? data : data.toString("utf8");
    const wire = syncFrameByteLength(frame);
    let parsed = parseSyncEnvelopeFrame(frame);
    let wireBytes = wire;
    if (parsed.type === "envelope_chunk") {
      const chunk = parsed.binaryChunk ?? parseSyncEnvelopeChunkPayload(parsed.payload);
      if (!chunk) return;
      this.chunkWire.set(chunk.chunkId, (this.chunkWire.get(chunk.chunkId) ?? 0) + wire);
      const whole = parsed.binaryChunk
        ? this.assembler.addBinary(parsed.binaryChunk, parsed.binaryChunk.body)
        : this.assembler.add(chunk as never);
      if (whole == null) return;
      wireBytes = this.chunkWire.get(chunk.chunkId) ?? wire;
      this.chunkWire.delete(chunk.chunkId);
      parsed = parseSyncEnvelopeFrame(whole);
    }
    const decodedBytes = Buffer.byteLength(JSON.stringify(parsed.payload ?? null), "utf8");
    const msg: ReceivedMsg = {
      type: parsed.type,
      requestId: parsed.requestId ?? null,
      payload: parsed.payload as any,
      wireBytes,
      decodedBytes,
      atMs: this.elapsed(),
    };
    this.received.push(msg);
    if (msg.requestId && this.waiters.has(msg.requestId) && msg.type !== "command_ack") {
      const resolve = this.waiters.get(msg.requestId)!;
      this.waiters.delete(msg.requestId);
      resolve(msg);
    }
    for (const listener of [...this.listeners]) listener(msg);
  }

  send(type: string, payload: unknown, requestId: string | null = null): number {
    const frames = encodeSyncEnvelopeFrames({
      type: type as never,
      requestId,
      projectId: this.projectId,
      payload,
      compressionCodec: this.compression ? "deflate" : "none",
      compressionThresholdBytes: this.compression?.thresholdBytes ?? Number.POSITIVE_INFINITY,
      maxFrameBytes: this.maxFrameBytes,
      binaryFrames: this.binaryFrames,
    });
    let wireBytes = 0;
    for (const frame of frames) {
      wireBytes += syncFrameByteLength(frame);
      this.ws.send(frame);
    }
    this.sent.push({ type, wireBytes, atMs: this.elapsed() });
    return wireBytes;
  }

  request(type: string, payload: unknown, timeoutMs = 30_000): Promise<ReceivedMsg> {
    const requestId = randomUUID().toUpperCase();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(requestId);
        reject(new Error(`${type} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiters.set(requestId, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.send(type, payload, requestId);
    });
  }

  expect(requestId: string, timeoutMs = 30_000): Promise<ReceivedMsg> {
    const existing = this.received.find((m) => m.requestId === requestId && m.type !== "command_ack");
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(requestId);
        reject(new Error(`expected response for ${requestId} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiters.set(requestId, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  }

  async command(
    action: string,
    args: Record<string, unknown>,
    projectId: string,
    timeoutMs = 30_000,
  ): Promise<{ msg: ReceivedMsg; result: any }> {
    const commandId = randomUUID().toUpperCase();
    const msg = await new Promise<ReceivedMsg>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(commandId);
        reject(new Error(`command ${action} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiters.set(commandId, (received) => {
        clearTimeout(timer);
        resolve(received);
      });
      this.send("command", { commandId, action, args, projectId }, commandId);
    });
    if (!msg.payload?.ok) {
      throw new Error(`command ${action} failed: ${JSON.stringify(msg.payload?.error ?? msg.payload).slice(0, 300)}`);
    }
    return { msg, result: msg.payload.result };
  }

  waitFor(match: (msg: ReceivedMsg) => boolean, label: string, timeoutMs = 20_000): Promise<ReceivedMsg> {
    const existing = this.received.find(match);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`timed out waiting for ${label} after ${timeoutMs} ms`));
      }, timeoutMs);
      const off = this.on((msg) => {
        if (!match(msg)) return;
        clearTimeout(timer);
        off();
        resolve(msg);
      });
    });
  }

  applyHelloOk(payload: any): void {
    const comp = payload?.compression;
    this.compression = comp?.codec === "deflate"
      ? { codec: "deflate", thresholdBytes: Number(comp.thresholdBytes ?? 512) }
      : null;
    const chunked = payload?.features?.chunkedEnvelopes;
    this.maxFrameBytes = chunked && typeof chunked === "object" && Number(chunked.maxFrameBytes) > 0
      ? Number(chunked.maxFrameBytes)
      : null;
    this.binaryFrames = Boolean(payload?.features?.binaryEnvelopes);
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.ws.readyState === WebSocketCtor.CLOSED) return resolve();
      this.ws.once("close", () => resolve());
      this.ws.close(1000, "bench done");
      setTimeout(() => {
        this.ws.terminate();
        resolve();
      }, 2_000).unref();
    });
  }
}

function workListArgs(options: { headRows?: number; ifNoneMatch?: string | null }): Record<string, unknown> {
  return {
    limit: 200,
    settledLimit: 20,
    includeArchived: false,
    excludeSettledSubagents: true,
    conditional: true,
    acceptDelta: true,
    omitNullFields: true,
    ...(options.headRows != null ? { headRows: options.headRows } : {}),
    ...(options.ifNoneMatch ? { ifNoneMatch: options.ifNoneMatch } : {}),
  };
}

function laneRefreshArgs(ifNoneMatch?: string | null): Record<string, unknown> {
  return {
    includeArchived: true,
    includeStatus: true,
    includeConflictStatus: false,
    allowCachedStatus: true,
    acceptDelta: true,
    ...(ifNoneMatch ? { ifNoneMatch } : {}),
  };
}

function prsListArgs(ifNoneMatch?: string | null): Record<string, unknown> {
  return {
    conditional: true,
    omitNullFields: true,
    ...(ifNoneMatch ? { ifNoneMatch } : {}),
  };
}

function classifyWorkReply(result: any): string {
  if (result?.notModified === true) return "not_modified";
  if (result?.partial === true) return "partial_head";
  if (result?.delta) return `delta(${result.delta.upserted?.length ?? 0})`;
  if (Array.isArray(result?.sessions)) return `full(${result.sessions.length})`;
  return "unknown";
}

function attachLegacyChangesetAck(phone: BenchPhoneClient): {
  getStats: () => {
    batches: number;
    rows: number;
    wireBytes: number;
    ackUpBytes: number;
    maxAppliedVersion: number;
  };
} {
  let batches = 0;
  let rows = 0;
  let wireBytes = 0;
  let ackUpBytes = 0;
  let maxAppliedVersion = 0;
  const ackedIds = new Set<string>();
  const handle = (msg: ReceivedMsg) => {
    if (msg.type !== "changeset_batch") return;
    const payload = msg.payload as {
      batchId: string;
      fromDbVersion: number;
      toDbVersion: number;
      changes?: unknown[];
    };
    if (ackedIds.has(payload.batchId)) return;
    ackedIds.add(payload.batchId);
    batches += 1;
    rows += payload.changes?.length ?? 0;
    wireBytes += msg.wireBytes;
    maxAppliedVersion = Math.max(maxAppliedVersion, Number(payload.toDbVersion) || 0);
    ackUpBytes += phone.send(
      "changeset_ack",
      {
        batchId: payload.batchId,
        fromDbVersion: payload.fromDbVersion,
        toDbVersion: payload.toDbVersion,
        appliedDbVersion: payload.toDbVersion,
        appliedCount: payload.changes?.length ?? 0,
        ok: true,
      },
      payload.batchId,
    );
  };
  // Replay any batch that arrived in the same TCP read as hello_ok (common on 0 ms LAN).
  for (const existing of phone.received) handle(existing);
  phone.on(handle);
  return {
    getStats: () => ({ batches, rows, wireBytes, ackUpBytes, maxAppliedVersion }),
  };
}

type PipelinedWorkRequest = {
  action: "work.listSessions";
  args: Record<string, unknown>;
};

async function openAndHello(args: {
  url: string;
  mode: Mode;
  deviceId: string;
  siteId: string;
  token: string;
  projectId: string;
  dbVersion: number;
  serverDbSiteId?: string | null;
  pipelinedWork?: PipelinedWorkRequest | null;
}): Promise<{
  phone: BenchPhoneClient;
  helloOk: ReceivedMsg;
  helloOkMs: number;
  pipelinedAccepted: number;
  pipelinedWorkReply: Promise<{ msg: ReceivedMsg; result: any }> | null;
}> {
  const phone = new BenchPhoneClient(args.url);
  phone.projectId = args.projectId;
  await phone.opened();

  let pipelinedEnvelopes: Array<Record<string, unknown>> | undefined;
  let pipelinedWorkReply: Promise<{ msg: ReceivedMsg; result: any }> | null = null;
  if (args.pipelinedWork) {
    const commandId = randomUUID().toUpperCase();
    pipelinedEnvelopes = [
      {
        type: "command",
        requestId: commandId,
        projectId: args.projectId,
        payload: {
          commandId,
          action: args.pipelinedWork.action,
          args: args.pipelinedWork.args,
          projectId: args.projectId,
        },
      },
    ];
    // Register waiter before sending hello: pipelined replies arrive immediately behind hello_ok.
    pipelinedWorkReply = phone.expect(commandId, 30_000).then((msg) => {
      if (!msg.payload?.ok) {
        throw new Error(
          `pipelined ${args.pipelinedWork!.action} failed: ${JSON.stringify(msg.payload?.error ?? msg.payload).slice(0, 300)}`,
        );
      }
      return { msg, result: msg.payload.result };
    });
    pipelinedWorkReply.catch(() => {});
  }

  const helloOk = await phone.request("hello", {
    peer: {
      deviceId: args.deviceId,
      deviceName: `Bench iPhone (${args.mode})`,
      platform: "iOS",
      deviceType: "phone",
      siteId: args.siteId,
      dbVersion: args.dbVersion,
      capabilities: capabilitiesForMode(args.mode),
      appVersion: "perf",
      appBuild: "perf",
      bundleIdentifier: "com.ade.ios.perf",
      ...(args.serverDbSiteId && args.dbVersion > 0
        ? { dbVersionBySite: { [args.serverDbSiteId]: args.dbVersion } }
        : {}),
    },
    compression: ["deflate"],
    auth: { kind: "bootstrap", token: args.token },
    ...(pipelinedEnvelopes ? { pipelined: pipelinedEnvelopes } : {}),
  });
  if (helloOk.type !== "hello_ok") {
    await phone.close();
    throw new Error(`hello failed (${args.mode}): ${JSON.stringify(helloOk.payload).slice(0, 300)}`);
  }
  const hasMobileCache = helloOk.payload?.features?.mobileCacheV1?.enabled === true;
  if (args.mode === "mobileCacheV1" && !hasMobileCache) {
    await phone.close();
    throw new Error("Expected host to negotiate mobileCacheV1.enabled=true");
  }
  if (args.mode === "legacy" && hasMobileCache) {
    await phone.close();
    throw new Error("Legacy phone unexpectedly negotiated mobileCacheV1");
  }
  const pipelinedAccepted = Number(helloOk.payload?.features?.pipelinedHello?.accepted ?? 0);
  if (pipelinedEnvelopes && pipelinedAccepted !== pipelinedEnvelopes.length) {
    await phone.close();
    throw new Error(
      `Expected host to accept ${pipelinedEnvelopes.length} pipelined hello envelope(s), got ${pipelinedAccepted}`,
    );
  }
  phone.applyHelloOk(helloOk.payload);
  return { phone, helloOk, helloOkMs: helloOk.atMs, pipelinedAccepted, pipelinedWorkReply };
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const r0 = (n: number) => Math.round(n);

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

type ColdOrReconnectRow = {
  kind: "run";
  scenario: "cold_contended" | "cold_uncontended" | "reconnect_idle" | "reconnect_behind";
  profile: string;
  mode: Mode;
  pipelined: boolean;
  pipelinedAccepted: number;
  run: number;
  helloOkMs: number;
  firstWorkMs: number;
  lanesAfterWorkMs?: number;
  workReplyKind: string;
  workWireBytes: number;
  changesetBeforeWork: boolean;
  changesetBatchesBeforeWork: number;
  changesetWireBytesBeforeWork: number;
  receivedWireBytesAtWork: number;
  proxyDownBytesAtWork: number;
  proxyUpBytesAtWork: number;
  postHelloWindowMs: number | null;
  postHelloChangesetBatches: number;
  postHelloChangesetRows: number;
  postHelloChangesetWireBytes: number;
  postHelloInvalidationBatches: number;
  postHelloInvalidationWireBytes: number;
  postHelloProxyDownBytes: number;
  postHelloProxyUpBytes: number;
  serverDbVersionAtHello: number;
  remainingVersionsAtWindowEnd: number | null;
  watermarkReadsForDevice: number;
  watermarkWritesForDevice: number;
};

// Demand a real second list as soon as Work arrives. A good first response
// can still leave a large backlog queued ahead of a user's next action.
async function followupLanesMs(phone: BenchPhoneClient, projectId: string, workAt: number) {
  const lanes = await phone.command("lanes.refreshSnapshots", laneRefreshArgs(), projectId);
  if (!lanes.result?.signature || !Array.isArray(lanes.result?.lanes) || !lanes.result.lanes.length) {
    throw new Error("Follow-up lanes response was empty or incomplete");
  }
  return r1(lanes.msg.atMs - workAt);
}

async function runColdScenario(args: {
  scenario: "cold_contended" | "cold_uncontended";
  profile: string;
  mode: Mode;
  pipelined: boolean;
  followupLanes: boolean;
  run: number;
  postHelloMs: number;
  lossPct: number;
  ephemeralDir: string;
}): Promise<ColdOrReconnectRow> {
  const siteId = `site-${args.scenario}-${args.run}`;
  const dataset = buildDataset(path.join(args.ephemeralDir, "virtual-project"));
  const dbState = args.scenario === "cold_contended"
    ? buildContendedBacklog(siteId, dataset.projectId)
    : buildUncontendedBacklog(siteId, dataset.projectId);

  const host = await startBenchHost({ ephemeralDir: args.ephemeralDir, dbState, dataset, pollIntervalMs: 400 });
  const proxy = await startSlowProxy({
    targetHost: "127.0.0.1",
    targetPort: host.port,
    profile: args.profile,
    lossPct: args.lossPct,
  });
  const deviceId = `phone-${args.scenario}-${args.mode}-${args.run}`;
  let phone: BenchPhoneClient | null = null;
  try {
    proxy.resetStats();
    const coldWorkArgs = workListArgs({ headRows: 20 });
    const opened = await openAndHello({
      url: `ws://127.0.0.1:${proxy.port}/`,
      mode: args.mode,
      deviceId,
      siteId: `client-${args.mode}-${args.run}`,
      token: host.bootstrapToken,
      projectId: dataset.projectId,
      dbVersion: 0,
      pipelinedWork: args.pipelined
        ? { action: "work.listSessions", args: coldWorkArgs }
        : null,
    });
    phone = opened.phone;
    const ackTracker = args.mode === "legacy" ? attachLegacyChangesetAck(phone) : null;
    const serverDbVersion = Number(opened.helloOk.payload.serverDbVersion ?? 0);

    // First-screen Work request: either pipelined in hello (`--pipelined`) or sent right after hello_ok.
    const workReply = opened.pipelinedWorkReply
      ? await opened.pipelinedWorkReply
      : await phone.command("work.listSessions", coldWorkArgs, dataset.projectId);
    const firstWorkMs = workReply.msg.atMs;
    const statsAtWork = proxy.stats();
    const lanesAfterWorkMs = args.followupLanes ? await followupLanesMs(phone, dataset.projectId, firstWorkMs) : undefined;
    const receivedWireBytesAtWork = phone.received
      .filter((m) => m.atMs <= firstWorkMs)
      .reduce((s, m) => s + m.wireBytes, 0);
    const batchesBeforeWork = phone.received.filter(
      (m) => m.type === "changeset_batch" && m.atMs <= firstWorkMs,
    );
    const changesetWireBeforeWork = batchesBeforeWork.reduce((s, m) => s + m.wireBytes, 0);
    if (args.mode === "legacy" && args.scenario === "cold_uncontended" && changesetWireBeforeWork > 2048) {
      throw new Error(
        `cold_uncontended expected tiny batch #1 (<=2048 B), got ${changesetWireBeforeWork} B`,
      );
    }
    if (!args.pipelined && args.mode === "legacy" && args.scenario === "cold_contended" && changesetWireBeforeWork < 30_000) {
      throw new Error(
        `cold_contended expected contended batch #1 (>=30000 B), got ${changesetWireBeforeWork} B`,
      );
    }

    // Observe the same post-hello window (past real host's 3,000 ms CRR hold).
    const targetElapsed = opened.helloOkMs + args.postHelloMs;
    const waitMs = Math.max(0, targetElapsed - phone.elapsed());
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));

    const statsAtWindow = proxy.stats();
    const ackStats = ackTracker?.getStats() ?? {
      batches: 0,
      rows: 0,
      wireBytes: 0,
      ackUpBytes: 0,
      maxAppliedVersion: serverDbVersion,
    };
    const invalidations = phone.received.filter((m) => m.type === "invalidation_batch");
    const unsolicitedChangesets = phone.received.filter((m) => m.type === "changeset_batch");
    if (args.mode === "mobileCacheV1" && unsolicitedChangesets.length > 0) {
      throw new Error(`mobileCacheV1 unexpectedly received ${unsolicitedChangesets.length} changeset_batch`);
    }
    if (args.mode === "mobileCacheV1" && invalidations.length > 0) {
      throw new Error(`mobileCacheV1 self-invalidated during idle cold connect (${invalidations.length} batches)`);
    }

    const wmReads = dbState.watermarkReads.filter((entry) => entry.params.includes(deviceId)).length;
    const wmWrites = dbState.watermarkWrites.filter((entry) => entry.params.includes(deviceId)).length;
    if (args.mode === "mobileCacheV1" && (wmReads > 0 || wmWrites > 0)) {
      throw new Error(`mobileCacheV1 touched watermark table (reads=${wmReads}, writes=${wmWrites})`);
    }

    return {
      kind: "run",
      scenario: args.scenario,
      profile: args.profile,
      mode: args.mode,
      pipelined: args.pipelined,
      pipelinedAccepted: opened.pipelinedAccepted,
      run: args.run,
      helloOkMs: r1(opened.helloOkMs),
      firstWorkMs: r1(firstWorkMs),
      lanesAfterWorkMs,
      workReplyKind: classifyWorkReply(workReply.result),
      workWireBytes: workReply.msg.wireBytes,
      changesetBeforeWork: batchesBeforeWork.length > 0,
      changesetBatchesBeforeWork: batchesBeforeWork.length,
      changesetWireBytesBeforeWork: changesetWireBeforeWork,
      receivedWireBytesAtWork,
      proxyDownBytesAtWork: statsAtWork.downBytes,
      proxyUpBytesAtWork: statsAtWork.upBytes,
      postHelloWindowMs: args.postHelloMs,
      postHelloChangesetBatches: ackStats.batches,
      postHelloChangesetRows: ackStats.rows,
      postHelloChangesetWireBytes: ackStats.wireBytes,
      postHelloInvalidationBatches: invalidations.length,
      postHelloInvalidationWireBytes: invalidations.reduce((s, m) => s + m.wireBytes, 0),
      postHelloProxyDownBytes: statsAtWindow.downBytes,
      postHelloProxyUpBytes: statsAtWindow.upBytes,
      serverDbVersionAtHello: serverDbVersion,
      remainingVersionsAtWindowEnd: args.mode === "legacy"
        ? Math.max(0, serverDbVersion - ackStats.maxAppliedVersion)
        : 0,
      watermarkReadsForDevice: wmReads,
      watermarkWritesForDevice: wmWrites,
    };
  } finally {
    await phone?.close();
    await proxy.close();
    await host.dispose();
  }
}

async function runReconnectScenario(args: {
  scenario: "reconnect_idle" | "reconnect_behind";
  profile: string;
  mode: Mode;
  pipelined: boolean;
  followupLanes: boolean;
  run: number;
  lossPct: number;
  ephemeralDir: string;
}): Promise<ColdOrReconnectRow> {
  const siteId = `site-${args.scenario}-${args.run}`;
  const dataset = buildDataset(path.join(args.ephemeralDir, "virtual-project"));
  const dbState = buildContendedBacklog(siteId, dataset.projectId);

  const host = await startBenchHost({ ephemeralDir: args.ephemeralDir, dbState, dataset, pollIntervalMs: 400 });
  const proxy = await startSlowProxy({
    targetHost: "127.0.0.1",
    targetPort: host.port,
    profile: args.profile,
    lossPct: args.lossPct,
  });
  const deviceId = `phone-${args.scenario}-${args.mode}-${args.run}`;
  const clientSiteId = `client-${args.mode}-${args.run}`;

  // Prime warm Work signature (and legacy host delivery watermark) on a direct local socket
  // before simulating the drop, representing a phone that was previously caught up.
  let primePhone: BenchPhoneClient | null = null;
  let workSignature: string;
  let preDropDbVersion: number;
  try {
    if (args.mode === "legacy") {
      // Seed the host's delivered watermark at current dbVersion as if this phone had caught up
      // prior to the drop (otherwise resolveInitialPeerCursor rightly forces a full replay from 0).
      dbState.watermarks.set(`${deviceId}::${dbState.siteId}`, dbState.dbVersion);
    }
    const primed = await openAndHello({
      url: `ws://127.0.0.1:${host.port}/`,
      mode: args.mode,
      deviceId,
      siteId: clientSiteId,
      token: host.bootstrapToken,
      projectId: dataset.projectId,
      dbVersion: args.mode === "legacy" ? dbState.dbVersion : 0,
      serverDbSiteId: args.mode === "legacy" ? dbState.siteId : null,
    });
    primePhone = primed.phone;
    const fullWork = await primePhone.command("work.listSessions", workListArgs({}), dataset.projectId);
    workSignature = String(fullWork.result?.signature ?? "");
    if (!workSignature) throw new Error("Failed to prime work.listSessions signature");
    preDropDbVersion = dbState.dbVersion;
    if (args.mode === "legacy") {
      // Reflect the caught-up state right before the drop (including prime's sync_devices row).
      dbState.watermarks.set(`${deviceId}::${dbState.siteId}`, preDropDbVersion);
    }
  } finally {
    await primePhone?.close();
  }

  // Simulate offline period while disconnected.
  if (args.scenario === "reconnect_behind") {
    appendOfflineBacklog(dbState, 5000 + args.run);
    // Mutate 2 Work sessions so the host emits a realistic compact 2-row delta.
    for (const idx of [0, 3]) {
      const target = dataset.sessions[idx]!;
      target.title = `${target.title} [updated-${args.run}]`;
      target.updatedAt = new Date(BASE_T0 + 60_000 * (idx + 1)).toISOString();
      target.lastActivityAt = target.updatedAt;
    }
  }

  // Reset watermark counters so we observe only the timed reconnect.
  dbState.watermarkReads.length = 0;
  dbState.watermarkWrites.length = 0;

  let phone: BenchPhoneClient | null = null;
  try {
    proxy.resetStats();
    const reconnectWorkArgs = workListArgs({ ifNoneMatch: workSignature });
    const opened = await openAndHello({
      url: `ws://127.0.0.1:${proxy.port}/`,
      mode: args.mode,
      deviceId,
      siteId: clientSiteId,
      token: host.bootstrapToken,
      projectId: dataset.projectId,
      // Legacy phone advertises its pre-drop replica cursor; mobileCacheV1 has no replica cursor.
      dbVersion: args.mode === "legacy" ? preDropDbVersion : 0,
      serverDbSiteId: args.mode === "legacy" ? dbState.siteId : null,
      pipelinedWork: args.pipelined
        ? { action: "work.listSessions", args: reconnectWorkArgs }
        : null,
    });
    phone = opened.phone;
    const ackTracker = args.mode === "legacy" ? attachLegacyChangesetAck(phone) : null;
    const serverDbVersion = Number(opened.helloOk.payload.serverDbVersion ?? 0);

    const workReply = opened.pipelinedWorkReply
      ? await opened.pipelinedWorkReply
      : await phone.command("work.listSessions", reconnectWorkArgs, dataset.projectId);
    const firstWorkMs = workReply.msg.atMs;
    const statsAtWork = proxy.stats();
    const lanesAfterWorkMs = args.followupLanes ? await followupLanesMs(phone, dataset.projectId, firstWorkMs) : undefined;
    const receivedWireBytesAtWork = phone.received
      .filter((m) => m.atMs <= firstWorkMs)
      .reduce((s, m) => s + m.wireBytes, 0);

    const batchesBeforeWork = phone.received.filter(
      (m) => m.type === "changeset_batch" && m.atMs <= firstWorkMs,
    );
    const changesetWireBeforeWork = batchesBeforeWork.reduce((s, m) => s + m.wireBytes, 0);

    // Wait briefly so batch #1 (and its ack) settles on shaped links and any unsolicited batch surfaces.
    const settleMs = args.pipelined && args.profile === "3g" ? 1_500 : 500;
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    const statsAfter = proxy.stats();
    const ackStats = ackTracker?.getStats() ?? {
      batches: 0,
      rows: 0,
      wireBytes: 0,
      ackUpBytes: 0,
      maxAppliedVersion: serverDbVersion,
    };
    const invalidations = phone.received.filter((m) => m.type === "invalidation_batch");
    if (args.mode === "mobileCacheV1" && phone.received.some((m) => m.type === "changeset_batch")) {
      throw new Error("mobileCacheV1 unexpectedly received changeset_batch on reconnect");
    }
    if (args.mode === "mobileCacheV1" && invalidations.length > 0) {
      throw new Error(`mobileCacheV1 self-invalidated during reconnect (${invalidations.length} batches)`);
    }

    const wmReads = dbState.watermarkReads.filter((entry) => entry.params.includes(deviceId)).length;
    const wmWrites = dbState.watermarkWrites.filter((entry) => entry.params.includes(deviceId)).length;

    return {
      kind: "run",
      scenario: args.scenario,
      profile: args.profile,
      mode: args.mode,
      pipelined: args.pipelined,
      pipelinedAccepted: opened.pipelinedAccepted,
      run: args.run,
      helloOkMs: r1(opened.helloOkMs),
      firstWorkMs: r1(firstWorkMs),
      lanesAfterWorkMs,
      workReplyKind: classifyWorkReply(workReply.result),
      workWireBytes: workReply.msg.wireBytes,
      changesetBeforeWork: batchesBeforeWork.length > 0,
      changesetBatchesBeforeWork: batchesBeforeWork.length,
      changesetWireBytesBeforeWork: changesetWireBeforeWork,
      receivedWireBytesAtWork,
      proxyDownBytesAtWork: statsAtWork.downBytes,
      proxyUpBytesAtWork: statsAtWork.upBytes,
      postHelloWindowMs: null,
      postHelloChangesetBatches: ackStats.batches,
      postHelloChangesetRows: ackStats.rows,
      postHelloChangesetWireBytes: ackStats.wireBytes,
      postHelloInvalidationBatches: invalidations.length,
      postHelloInvalidationWireBytes: invalidations.reduce((s, m) => s + m.wireBytes, 0),
      postHelloProxyDownBytes: statsAfter.downBytes,
      postHelloProxyUpBytes: statsAfter.upBytes,
      serverDbVersionAtHello: serverDbVersion,
      remainingVersionsAtWindowEnd: args.mode === "legacy"
        ? Math.max(0, serverDbVersion - Math.max(preDropDbVersion, ackStats.maxAppliedVersion))
        : 0,
      watermarkReadsForDevice: wmReads,
      watermarkWritesForDevice: wmWrites,
    };
  } finally {
    await phone?.close();
    await proxy.close();
    await host.dispose();
  }
}

type SteadyRefreshRow = {
  kind: "run";
  scenario: "steady_refresh";
  profile: string;
  mode: Mode;
  run: number;
  unchangedMs: number;
  unchangedNotModifiedCount: number;
  unchangedProxyDownBytes: number;
  unchangedProxyUpBytes: number;
  excludedWriteEnvelopes: number;
  mutationHintType: "changeset_batch" | "invalidation_batch";
  mutationHintWireBytes: number;
  mutationAckUpBytes: number;
  mutationHintMs: number;
  mutationToRevalidatedMs: number;
  mutationWorkReplyKind: string;
  mutationLanesNotModified: boolean;
  mutationPrsSkipped: boolean;
  mutationProxyDownBytes: number;
  mutationProxyUpBytes: number;
};

async function runSteadyRefreshScenario(args: {
  profile: string;
  mode: Mode;
  run: number;
  lossPct: number;
  ephemeralDir: string;
}): Promise<SteadyRefreshRow> {
  const siteId = `site-steady-${args.run}`;
  const dataset = buildDataset(path.join(args.ephemeralDir, "virtual-project"));
  const dbState: InMemoryDbState = {
    siteId,
    dbVersion: 50,
    changes: [
      makeChangeRow("projects", dataset.projectId, "display_name", "bench", 1, 0, siteId),
    ],
    watermarks: new Map(),
    watermarkReads: [],
    watermarkWrites: [],
  };

  const host = await startBenchHost({ ephemeralDir: args.ephemeralDir, dbState, dataset, pollIntervalMs: 400 });
  const proxy = await startSlowProxy({
    targetHost: "127.0.0.1",
    targetPort: host.port,
    profile: args.profile,
    lossPct: args.lossPct,
  });
  const deviceId = `phone-steady-${args.mode}-${args.run}`;
  if (args.mode === "legacy") {
    dbState.watermarks.set(`${deviceId}::${dbState.siteId}`, dbState.dbVersion);
  }
  let phone: BenchPhoneClient | null = null;
  try {
    // Connect already caught up (steady state).
    const opened = await openAndHello({
      url: `ws://127.0.0.1:${proxy.port}/`,
      mode: args.mode,
      deviceId,
      siteId: `client-steady-${args.mode}-${args.run}`,
      token: host.bootstrapToken,
      projectId: dataset.projectId,
      dbVersion: args.mode === "legacy" ? dbState.dbVersion : 0,
      serverDbSiteId: args.mode === "legacy" ? dbState.siteId : null,
    });
    phone = opened.phone;
    const ackTracker = args.mode === "legacy" ? attachLegacyChangesetAck(phone) : null;

    // Prime current signatures for Work, Lanes, PRs (untimed).
    const [workPrime, lanesPrime, prsPrime] = await Promise.all([
      phone.command("work.listSessions", workListArgs({}), dataset.projectId),
      phone.command("lanes.refreshSnapshots", laneRefreshArgs(), dataset.projectId),
      phone.command("prs.list", prsListArgs(), dataset.projectId),
    ]);
    const workSig = String(workPrime.result?.signature ?? "");
    const lanesSig = String(lanesPrime.result?.signature ?? "");
    const prsSig = String(prsPrime.result?.signature ?? "");
    if (!workSig || !lanesSig || !prsSig) {
      throw new Error("Failed to prime conditional signatures for steady_refresh");
    }
    // Ensure the socket is past the host's 3,000 ms post-hello CRR hold before measuring steady-state
    // live mutations (otherwise fast profiles like LAN hit the remaining post-hello hold after the
    // connect-time sync_devices batch instead of steady-state poll latency).
    const steadyReadyMs = opened.helloOkMs + 3_200;
    const waitSteady = Math.max(0, steadyReadyMs - phone.elapsed());
    if (waitSteady > 0) await new Promise((resolve) => setTimeout(resolve, waitSteady));

    // 1. Unchanged conditional refresh with current signatures across all 3 domains.
    proxy.resetStats();
    const unchangedT0 = performance.now();
    const [workCheck, lanesCheck, prsCheck] = await Promise.all([
      phone.command("work.listSessions", workListArgs({ ifNoneMatch: workSig }), dataset.projectId),
      phone.command("lanes.refreshSnapshots", laneRefreshArgs(lanesSig), dataset.projectId),
      phone.command("prs.list", prsListArgs(prsSig), dataset.projectId),
    ]);
    const unchangedMs = performance.now() - unchangedT0;
    const unchangedStats = proxy.stats();
    const unchangedNotModifiedCount =
      Number(workCheck.result?.notModified === true)
      + Number(lanesCheck.result?.notModified === true)
      + Number(prsCheck.result?.notModified === true);
    if (unchangedNotModifiedCount !== 3) {
      throw new Error(`Expected 3 notModified replies on unchanged steady refresh, got ${unchangedNotModifiedCount}`);
    }

    // 2. Excluded-table write (`operations` + `attempt_transcripts`): verify 0 wire hints/batches.
    const receivedBeforeExcluded = phone.received.length;
    appendExcludedTableWrite(dbState, 6000 + args.run);
    await new Promise((resolve) => setTimeout(resolve, 650));
    const excludedWriteEnvelopes = phone.received
      .slice(receivedBeforeExcluded)
      .filter((m) => m.type === "changeset_batch" || m.type === "invalidation_batch").length;
    if (excludedWriteEnvelopes !== 0) {
      throw new Error(`Excluded table write unexpectedly emitted ${excludedWriteEnvelopes} envelope(s) for ${args.mode}`);
    }

    // 3. Live visible-table mutation (`terminal_sessions` + `lanes`; 1 Work session changed, Lanes/PRs unchanged).
    proxy.resetStats();
    const ackUpBefore = ackTracker?.getStats().ackUpBytes ?? 0;
    const receivedBeforeMutation = phone.received.length;
    const mutT0 = performance.now();
    const targetSession = dataset.sessions[0]!;
    targetSession.title = `${targetSession.title} [live-${args.run}]`;
    targetSession.updatedAt = new Date(BASE_T0 + 120_000 * args.run).toISOString();
    targetSession.lastActivityAt = targetSession.updatedAt;
    const { version: mutVersion } = appendLiveVisibleMutation(dbState, 7000 + args.run);

    const expectedType = args.mode === "mobileCacheV1" ? "invalidation_batch" : "changeset_batch";
    const hintMsg = await phone.waitFor(
      (m) =>
        phone!.received.indexOf(m) >= receivedBeforeMutation
        && m.type === expectedType
        && Number(m.payload?.toDbVersion) >= mutVersion,
      `${expectedType} for v${mutVersion}`,
      15_000,
    );
    const mutationHintMs = performance.now() - mutT0;

    let refreshPrs = true;
    if (args.mode === "mobileCacheV1") {
      const payload = hintMsg.payload as SyncInvalidationBatchPayload;
      if (payload.fullRefresh) throw new Error("Expected compact table list, got fullRefresh=true");
      refreshPrs = payload.tables.includes("pull_requests");
    } else {
      // Legacy changeset carries only terminal_sessions + lanes, too; iOS refreshes affected domains.
      const changedTables = new Set(
        ((hintMsg.payload?.changes ?? []) as Array<{ table?: string }>).map((c) => c.table ?? ""),
      );
      refreshPrs = changedTables.has("pull_requests");
    }

    // Revalidate affected domains with current signatures (same scoped revalidation for both modes).
    const refreshCalls: Array<Promise<{ msg: ReceivedMsg; result: any }>> = [
      phone.command("work.listSessions", workListArgs({ ifNoneMatch: workSig }), dataset.projectId),
      phone.command("lanes.refreshSnapshots", laneRefreshArgs(lanesSig), dataset.projectId),
    ];
    if (refreshPrs) {
      refreshCalls.push(phone.command("prs.list", prsListArgs(prsSig), dataset.projectId));
    }
    const [workReval, lanesReval] = await Promise.all(refreshCalls);
    const mutationToRevalidatedMs = performance.now() - mutT0;
    const mutStats = proxy.stats();
    const mutationAckUpBytes = (ackTracker?.getStats().ackUpBytes ?? 0) - ackUpBefore;

    return {
      kind: "run",
      scenario: "steady_refresh",
      profile: args.profile,
      mode: args.mode,
      run: args.run,
      unchangedMs: r1(unchangedMs),
      unchangedNotModifiedCount,
      unchangedProxyDownBytes: unchangedStats.downBytes,
      unchangedProxyUpBytes: unchangedStats.upBytes,
      excludedWriteEnvelopes,
      mutationHintType: expectedType,
      mutationHintWireBytes: hintMsg.wireBytes,
      mutationAckUpBytes,
      mutationHintMs: r1(mutationHintMs),
      mutationToRevalidatedMs: r1(mutationToRevalidatedMs),
      mutationWorkReplyKind: classifyWorkReply(workReval!.result),
      mutationLanesNotModified: lanesReval!.result?.notModified === true,
      mutationPrsSkipped: !refreshPrs,
      mutationProxyDownBytes: mutStats.downBytes,
      mutationProxyUpBytes: mutStats.upBytes,
    };
  } finally {
    await phone?.close();
    await proxy.close();
    await host.dispose();
  }
}

// ---------------------------------------------------------------------------
// Runner & Summary
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const opts = parseOptions(process.argv.slice(2));
  const ephemeralDir = path.join(
    repoRoot,
    ".tmp",
    `mobile-cache-weak-net-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  fs.mkdirSync(ephemeralDir, { recursive: true });
  process.env.ADE_HOME = path.join(ephemeralDir, "ade-home");

  const emit = (record: Record<string, unknown>) => {
    const line = JSON.stringify(record);
    console.log(line);
    if (opts.jsonPath) {
      fs.mkdirSync(path.dirname(opts.jsonPath), { recursive: true });
      fs.appendFileSync(opts.jsonPath, `${line}\n`, "utf8");
    }
  };

  // Emit transparent model metadata + dataset sizing up front.
  const previewContended = buildContendedBacklog("preview", "project-bench-mobile-cache");
  const previewUncontended = buildUncontendedBacklog("preview", "project-bench-mobile-cache");
  const previewOfflineDb = buildContendedBacklog("preview", "project-bench-mobile-cache");
  const previewOffline = appendOfflineBacklog(previewOfflineDb, 5001);
  const previewLive = appendLiveVisibleMutation(previewOfflineDb, 7001);

  emit({
    kind: "meta",
    model: "controlled_in_process_transport_modeling",
    caveats: [
      "Uses real in-process createSyncHostService + createSyncRemoteCommandService + slow-proxy.mjs on loopback TCP.",
      "slow-proxy.mjs models bandwidth serialization + half-RTT propagation + 1-RTT connect; not TCP slow start, TLS, cellular radio states, or iOS SQLite/SwiftUI CPU.",
      "Host services are deterministic in-memory stubs (~0 ms DB read time) to isolate wire transport and real syncHostService scheduling.",
      "Legacy host holds CRR batches after batch #1 for CHANGESET_ACK_WINDOW_OPEN_AFTER_HELLO_MS (3000 ms, up to 8000 ms during first chat page), so uncontended first-paint is expected to be similar.",
      opts.pipelined
        ? "Pipelined mode (--pipelined): work.listSessions is bundled in hello.pipelined (like iOS), so host execution order vs legacy batch #1 depends on async scheduling/query latency; receivedWireBytesAtWork distinguishes delivered bytes from proxyDownBytesAtWork (proxy ingress)."
        : "Default non-pipelined mode: work.listSessions is sent immediately after hello_ok (deterministic ordering); pass --pipelined to test real hello.pipelined Work requests.",
    ],
    profiles: opts.profiles.map((p) => ({ ...NETWORK_PROFILES[p], lossPct: opts.lossPct })),
    runs: opts.runs,
    postHelloMs: opts.postHelloMs,
    pipelined: opts.pipelined,
    scenarios: opts.scenarios,
    dataset: {
      lanes: 20,
      workSessions: 200,
      prs: 24,
      contendedBacklogRows: previewContended.changes.length,
      contendedBacklogRawKB: r1(rawChangesBytes(previewContended.changes) / 1024),
      uncontendedBacklogRows: previewUncontended.changes.length,
      uncontendedBacklogRawKB: r1(rawChangesBytes(previewUncontended.changes) / 1024),
      offlineDeltaRows: previewOffline.addedRows,
      offlineDeltaRawKB: r1(previewOffline.addedRawBytes / 1024),
      liveMutationRows: previewLive.rows,
      liveMutationRawKB: r1(previewLive.rawBytes / 1024),
    },
    platform: process.platform,
    node: process.version,
  });

  const coldReconnectRows: ColdOrReconnectRow[] = [];
  const steadyRows: SteadyRefreshRow[] = [];

  try {
    for (const profile of opts.profiles) {
      for (const scenario of opts.scenarios) {
        for (let run = 1; run <= opts.runs; run += 1) {
          // Alternate mode order across runs to reduce warm-up/order bias.
          const modes: Mode[] = run % 2 === 1
            ? ["legacy", "mobileCacheV1"]
            : ["mobileCacheV1", "legacy"];
          for (const mode of modes) {
            if (scenario === "cold_contended" || scenario === "cold_uncontended") {
              const row = await runColdScenario({
                scenario,
                profile,
                mode,
                pipelined: opts.pipelined,
                followupLanes: opts.followupLanes,
                run,
                postHelloMs: opts.postHelloMs,
                lossPct: opts.lossPct,
                ephemeralDir,
              });
              coldReconnectRows.push(row);
              emit(row);
            } else if (scenario === "reconnect_idle" || scenario === "reconnect_behind") {
              const row = await runReconnectScenario({
                scenario,
                profile,
                mode,
                pipelined: opts.pipelined,
                followupLanes: opts.followupLanes,
                run,
                lossPct: opts.lossPct,
                ephemeralDir,
              });
              coldReconnectRows.push(row);
              emit(row);
            } else {
              const row = await runSteadyRefreshScenario({
                profile,
                mode,
                run,
                lossPct: opts.lossPct,
                ephemeralDir,
              });
              steadyRows.push(row);
              emit(row);
            }
          }
        }
      }
    }

    // Build median summaries.
    const connectSummary: Array<Record<string, unknown>> = [];
    for (const scenario of opts.scenarios) {
      if (scenario === "steady_refresh") continue;
      for (const profile of opts.profiles) {
        for (const mode of ["legacy", "mobileCacheV1"] as const) {
          const subset = coldReconnectRows.filter(
            (r) => r.scenario === scenario && r.profile === profile && r.mode === mode,
          );
          if (!subset.length) continue;
          connectSummary.push({
            scenario,
            profile,
            mode,
            pipelined: opts.pipelined,
            runs: subset.length,
            helloOkMs: r1(median(subset.map((r) => r.helloOkMs)) ?? 0),
            firstWorkMs: r1(median(subset.map((r) => r.firstWorkMs)) ?? 0),
            lanesAfterWorkMs: opts.followupLanes ? r1(median(subset.map((r) => r.lanesAfterWorkMs!)) ?? 0) : undefined,
            workReplyKind: subset[0]!.workReplyKind,
            workWireKB: r1((median(subset.map((r) => r.workWireBytes)) ?? 0) / 1024),
            changesetBeforeWork: subset.some((r) => r.changesetBeforeWork),
            changesetBeforeWorkKB: r1((median(subset.map((r) => r.changesetWireBytesBeforeWork)) ?? 0) / 1024),
            receivedAtWorkKB: r1((median(subset.map((r) => r.receivedWireBytesAtWork)) ?? 0) / 1024),
            proxyDownAtWorkKB: r1((median(subset.map((r) => r.proxyDownBytesAtWork)) ?? 0) / 1024),
            postHelloChangesetBatches: r0(median(subset.map((r) => r.postHelloChangesetBatches)) ?? 0),
            postHelloChangesetWireKB: r1((median(subset.map((r) => r.postHelloChangesetWireBytes)) ?? 0) / 1024),
            postHelloProxyDownKB: r1((median(subset.map((r) => r.postHelloProxyDownBytes)) ?? 0) / 1024),
            postHelloProxyUpKB: r1((median(subset.map((r) => r.postHelloProxyUpBytes)) ?? 0) / 1024),
            remainingVersionsAtWindowEnd: r0(median(subset.map((r) => r.remainingVersionsAtWindowEnd ?? 0)) ?? 0),
          });
        }
      }
    }

    const steadySummary: Array<Record<string, unknown>> = [];
    if (steadyRows.length > 0) {
      for (const profile of opts.profiles) {
        for (const mode of ["legacy", "mobileCacheV1"] as const) {
          const subset = steadyRows.filter((r) => r.profile === profile && r.mode === mode);
          if (!subset.length) continue;
          steadySummary.push({
            scenario: "steady_refresh",
            profile,
            mode,
            runs: subset.length,
            unchangedMs: r1(median(subset.map((r) => r.unchangedMs)) ?? 0),
            unchangedDownKB: r1((median(subset.map((r) => r.unchangedProxyDownBytes)) ?? 0) / 1024),
            excludedWriteEnvelopes: Math.max(...subset.map((r) => r.excludedWriteEnvelopes)),
            mutationHintType: subset[0]!.mutationHintType,
            mutationHintKB: r1((median(subset.map((r) => r.mutationHintWireBytes)) ?? 0) / 1024),
            mutationAckUpB: r0(median(subset.map((r) => r.mutationAckUpBytes)) ?? 0),
            mutationHintMs: r1(median(subset.map((r) => r.mutationHintMs)) ?? 0),
            mutationToRevalidatedMs: r1(median(subset.map((r) => r.mutationToRevalidatedMs)) ?? 0),
            mutationDownKB: r1((median(subset.map((r) => r.mutationProxyDownBytes)) ?? 0) / 1024),
            mutationUpKB: r1((median(subset.map((r) => r.mutationProxyUpBytes)) ?? 0) / 1024),
            workReplyKind: subset[0]!.mutationWorkReplyKind,
            lanesNotModified: subset.every((r) => r.mutationLanesNotModified),
            prsSkipped: subset.every((r) => r.mutationPrsSkipped),
          });
        }
      }
    }

    emit({ kind: "summary", connect: connectSummary, steady: steadySummary });
  } finally {
    fs.rmSync(ephemeralDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
