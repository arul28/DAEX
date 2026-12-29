import { beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import initSqlJs from "sql.js";
import type { Database, SqlJsStatic } from "sql.js";
import {
  EVENT_RULE_DEFAULT_RUNS_PER_HOUR,
  createAutomationService,
  normalizeRuntimeRule,
  scopeAutomationAdeActionArgs,
  triggerMatches,
} from "./automationService";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { createTestDirectoryLink } from "../../../test/symlinks";
import { SessionTurnAbandonedError } from "../chat/sessionTurnLimits";
import {
  INGRESS_EVENT_HARD_MAX_ROWS_PER_PROJECT,
  INGRESS_EVENT_MAX_ROWS_PER_PROJECT,
  RETENTION_PRUNE_INTERVAL_MS,
  RETENTION_PRUNE_WRITE_BUDGET,
} from "../state/dbMaintenanceApi";

type SqlValue = string | number | null | Uint8Array;

/** A run-command that prints the folder it runs in, the same through `sh -lc` and `cmd.exe /c` (`pwd` is not a Windows command). */
const PRINT_CWD = `"${process.execPath}" -e "process.stdout.write(process.cwd())"`;

type AdeDb = {
  run: (sql: string, params?: SqlValue[]) => void;
  runChanged: (sql: string, params?: SqlValue[]) => number;
  get: <T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: SqlValue[]) => T | null;
  all: <T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: SqlValue[]) => T[];
};

function mapExecRows(rows: { columns: string[]; values: unknown[][] }[]): Record<string, unknown>[] {
  const first = rows[0];
  if (!first) return [];
  const { columns, values } = first;
  const out: Record<string, unknown>[] = [];
  for (const row of values) {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < columns.length; i++) {
      obj[columns[i] ?? String(i)] = row[i];
    }
    out.push(obj);
  }
  return out;
}

let SQL: SqlJsStatic;

beforeAll(async () => {
  const require = createRequire(import.meta.url);
  const wasmPath = require.resolve("sql.js/dist/sql-wasm.wasm");
  const wasmDir = path.dirname(wasmPath);
  SQL = await initSqlJs({
    locateFile: (file) => path.join(wasmDir, file)
  });
});

function createInMemoryAdeDb(): { db: AdeDb; raw: Database } {
  const raw = new SQL.Database();
  raw.run(`
    create table automation_runs(
      id text primary key,
      project_id text not null,
      automation_id text not null,
      chat_session_id text,
      worker_run_id text,
      worker_agent_id text,
      queue_item_id text,
      ingress_event_id text,
      trigger_type text not null,
      started_at text not null,
      ended_at text,
      status text not null,
      execution_kind text,
      queue_status text,
      executor_mode text,
      actions_completed integer not null,
      actions_total integer not null,
      error_message text,
      verification_required integer not null default 0,
      spend_usd real not null default 0,
      trigger_metadata text,
      summary text,
      confidence_json text,
      billing_code text,
      linked_procedure_ids_json text,
      procedure_feedback_json text
    )
  `);
  raw.run(`
    create table automation_action_results(
      id text primary key,
      project_id text not null,
      run_id text not null,
      action_index integer not null,
      action_type text not null,
      started_at text not null,
      ended_at text,
      status text not null,
      error_message text,
      output text
    )
  `);
  raw.run(`
    create table automation_ingress_events(
      id text primary key,
      project_id text not null,
      source text not null,
      event_key text not null,
      automation_ids_json text not null,
      trigger_type text not null,
      event_name text,
      status text not null,
      summary text,
      error_message text,
      cursor text,
      raw_payload_json text,
      received_at text not null
    )
  `);
  raw.run(`
    create table automation_ingress_cursors(
      project_id text not null,
      source text not null,
      cursor text,
      updated_at text not null,
      primary key(project_id, source)
    )
  `);
  raw.run("create table kv(key text primary key, value text not null)");

  const run = (sql: string, params: SqlValue[] = []) => raw.run(sql, params);
  const runChanged = (sql: string, params: SqlValue[] = []): number => {
    raw.run(sql, params);
    return raw.getRowsModified();
  };
  const all = <T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: SqlValue[] = []): T[] =>
    mapExecRows(raw.exec(sql, params)) as T[];
  const get = <T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: SqlValue[] = []): T | null =>
    all<T>(sql, params)[0] ?? null;

  return { raw, db: { run, runChanged, all, get } };
}

function createLogger() {
  return {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {}
  } as any;
}

describe("automationService integration", () => {
  it("creates one run and chat for a scheduled occurrence shared by concurrent service instances", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-automation-occurrence-"));
    const dbPath = path.join(tempRoot, "ade.db");
    const firstDb = await openFreshKvDb(dbPath, createLogger());
    const secondDb = await openFreshKvDb(dbPath, createLogger());
    firstDb.run(
      `
        insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at)
        values (?, ?, ?, ?, ?, ?)
      `,
      ["proj", "/tmp", "Test", "main", new Date().toISOString(), new Date().toISOString()],
    );
    const callbacks: Array<(scheduledAt?: Date | string) => void> = [];
    const cronScheduler = {
      validate: vi.fn(() => true),
      schedule: vi.fn((_expression: string, callback: (scheduledAt?: Date | string) => void) => {
        callbacks.push(callback);
        return { stop: vi.fn() };
      }),
    };
    const rule = normalizeRuntimeRule({
      id: "release-ade",
      name: "Release ADE",
      enabled: true,
      mode: "review",
      triggers: [{ type: "schedule", cron: "0 9 * * 1-5" }],
      trigger: { type: "schedule", cron: "0 9 * * 1-5" },
      execution: { kind: "agent-session", session: {} },
      executor: { mode: "automation-bot" },
      prompt: "Run the release.",
      reviewProfile: "quick",
      toolPalette: ["repo"],
      contextSources: [],
      guardrails: {},
      outputs: { disposition: "comment-only", createArtifact: true },
      verification: { verifyBeforePublish: false, mode: "intervention" },
      billingCode: "auto:release-ade",
      actions: [],
    });
    const projectConfigService = {
      get: () => ({
        trust: { sharedHash: "", localHash: "" },
        local: { automations: [rule] },
        effective: { automations: [rule], providerMode: "guest" },
      }),
    } as any;
    const laneService = {
      list: vi.fn(async () => [{
        id: "lane-primary",
        name: "Main",
        laneType: "primary",
        branchRef: "main",
        worktreePath: "/tmp",
      }]),
      getLaneWorktreePath: vi.fn(() => "/tmp"),
      getLaneBaseAndBranch: vi.fn(() => ({
        baseRef: "main",
        branchRef: "main",
        worktreePath: "/tmp",
      })),
    } as any;
    const agentChatService = {
      createSession: vi.fn(async (args: any) => ({
        id: "release-chat",
        laneId: args.laneId,
      })),
      runSessionTurn: vi.fn(async () => ({ outputText: "Release complete." })),
    } as any;

    const createService = (db: typeof firstDb) => createAutomationService({
      db,
      logger: createLogger(),
      projectId: "proj",
      projectRoot: "/tmp",
      laneService,
      projectConfigService,
      agentChatService,
      cronScheduler,
    });
    const first = createService(firstDb);
    const second = createService(secondDb);
    try {
      expect(callbacks).toHaveLength(2);
      const scheduledAt = new Date("2026-07-30T13:00:00.000Z");
      await Promise.all(callbacks.map((callback) =>
        Promise.resolve().then(() => callback(scheduledAt))));

      await vi.waitFor(() => {
        expect(agentChatService.createSession).toHaveBeenCalledTimes(1);
        expect(firstDb.all(
          "select id from automation_runs where automation_id = 'release-ade'",
        )).toHaveLength(1);
      });
      expect(firstDb.all(
        "select occurrence_key, trigger_index, cron_expression, scheduled_slot from automation_schedule_occurrences",
      )).toEqual([
        expect.objectContaining({
          trigger_index: 0,
          cron_expression: "0 9 * * 1-5",
          scheduled_slot: scheduledAt.toISOString(),
        }),
      ]);
    } finally {
      first.dispose();
      second.dispose();
      firstDb.close();
      secondDb.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("serializes concurrent manual triggers into distinct runs", async () => {
    const { db, raw } = createInMemoryAdeDb();
    const logger = createLogger();
    const projectId = "proj";
    const projectRoot = "/tmp";

    const rule = {
      id: "slow-manual",
      name: "Slow manual",
      trigger: { type: "manual" as const },
      actions: [{ type: "run-command" as const, command: "node -e \"setTimeout(() => {}, 150)\"", timeoutMs: 10_000 }],
      enabled: true
    };

    const projectConfigService = {
      get: () => ({
        trust: { sharedHash: "", localHash: "" },
        effective: { automations: [rule], providerMode: "guest" }
      }),
      save: () => {
        throw new Error("not used");
      }
    } as any;

    const laneService = {
      list: async () => [],
      getLaneWorktreePath: () => projectRoot,
      getLaneBaseAndBranch: () => ({ baseRef: "main", branchRef: "main", worktreePath: projectRoot })
    } as any;

    const service = createAutomationService({
      db: db as any,
      logger,
      projectId,
      projectRoot,
      laneService,
      projectConfigService
    });

    const [first, second] = await Promise.all([
      service.triggerManually({ id: "slow-manual" }),
      service.triggerManually({ id: "slow-manual" }),
    ]);

    expect(first.id).not.toBe(second.id);
    expect(first.status).toBe("succeeded");
    expect(second.status).toBe("succeeded");
    const mapped = mapExecRows(raw.exec("select id from automation_runs where automation_id = 'slow-manual'"));
    expect(mapped).toHaveLength(2);
  });

  it("uses the supplied laneId for require-on-trigger manual runs", async () => {
    const { db, raw } = createInMemoryAdeDb();
    const logger = createLogger();
    const projectId = "proj";
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-automation-require-project-"));
    const suppliedLaneRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-automation-require-supplied-"));
    const actionLaneRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-automation-require-action-"));

    const rule = {
      id: "manual-supplied-lane",
      name: "Manual supplied lane",
      trigger: { type: "manual" as const },
      triggers: [{ type: "manual" as const }],
      execution: {
        kind: "built-in" as const,
        laneMode: "require-on-trigger" as const,
        builtIn: { actions: [{ type: "run-command" as const, command: PRINT_CWD, targetLaneId: "lane-action", timeoutMs: 10_000 }] },
      },
      actions: [{ type: "run-command" as const, command: PRINT_CWD, targetLaneId: "lane-action", timeoutMs: 10_000 }],
      enabled: true
    };

    const projectConfigService = {
      get: () => ({
        trust: { sharedHash: "", localHash: "" },
        effective: { automations: [rule], providerMode: "guest" }
      })
    } as any;

    const laneService = {
      list: async () => [{ id: "lane-primary", laneType: "primary" }, { id: "lane-supplied", laneType: "worktree" }, { id: "lane-action", laneType: "worktree" }],
      getLaneWorktreePath: (laneId: string) => laneId === "lane-supplied" ? suppliedLaneRoot : laneId === "lane-action" ? actionLaneRoot : projectRoot,
      getLaneBaseAndBranch: () => ({ baseRef: "main", branchRef: "main", worktreePath: projectRoot })
    } as any;

    const service = createAutomationService({
      db: db as any,
      logger,
      projectId,
      projectRoot,
      laneService,
      projectConfigService
    });

    try {
      const run = await service.triggerManually({ id: "manual-supplied-lane", laneId: "lane-supplied" });
      expect(run.status).toBe("succeeded");
      const mapped = mapExecRows(raw.exec("select output from automation_action_results"));
      expect(String(mapped[0]?.output ?? "")).toContain(suppliedLaneRoot);
      expect(String(mapped[0]?.output ?? "")).not.toContain(actionLaneRoot);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(suppliedLaneRoot, { recursive: true, force: true });
      fs.rmSync(actionLaneRoot, { recursive: true, force: true });
    }
  });

  it("resumes an ingress event whose run never started exactly once, and never a legacy or started one", async () => {
    const { db, raw } = createInMemoryAdeDb();
    const projectId = "proj";
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-automation-ingress-resume-"));
    const rule = {
      id: "resume-rule",
      name: "Resume rule",
      trigger: { type: "github.issue_opened" as const },
      triggers: [{ type: "github.issue_opened" as const }],
      execution: { kind: "built-in" as const, builtIn: { actions: [{ type: "run-command" as const, command: PRINT_CWD, timeoutMs: 10_000 }] } },
      actions: [{ type: "run-command" as const, command: PRINT_CWD, timeoutMs: 10_000 }],
      enabled: true,
    };
    const insertAcceptedEvent = (id: string, eventKey: string) => raw.run(
      `insert into automation_ingress_events(id, project_id, source, event_key, automation_ids_json, trigger_type, status, received_at)
       values (?, ?, 'local-webhook', ?, '["resume-rule"]', 'github.issue_opened', 'dispatched', ?)`,
      [id, projectId, eventKey, new Date().toISOString()],
    );
    // Written by an ADE without run claims: it ran or was dropped long ago.
    insertAcceptedEvent("ing-legacy", "key-legacy");
    const service = createAutomationService({
      db: db as any,
      logger: createLogger(),
      projectId,
      projectRoot,
      laneService: {
        list: async () => [{ id: "lane-primary", laneType: "primary" }],
        getLaneWorktreePath: () => projectRoot,
        getLaneBaseAndBranch: () => ({ baseRef: "main", branchRef: "main", worktreePath: projectRoot }),
      } as any,
      projectConfigService: {
        get: () => ({ trust: { sharedHash: "", localHash: "" }, effective: { automations: [rule], providerMode: "guest" } }),
      } as any,
    });
    const runsFor = (ingressId: string) =>
      mapExecRows(raw.exec("select id from automation_runs where ingress_event_id = ?", [ingressId])).length;
    const dispatch = (eventKey: string, resume?: boolean) => service.dispatchIngressTrigger({
      source: "local-webhook",
      eventKey,
      triggerType: "github.issue_opened",
      automationId: "resume-rule",
      ...(resume ? { resume: true } : {}),
    } as any);

    try {
      // The state a restart leaves behind: accepted, answered, never started.
      insertAcceptedEvent("ing-pending", "key-pending");
      expect(service.listUnstartedIngressEventKeys(["local-webhook"])).toEqual(["key-pending"]);

      // An ordinary redelivery is still a duplicate; a resume (the restart
      // replay racing a still-queued original) starts exactly one run.
      await dispatch("key-pending");
      expect(runsFor("ing-pending")).toBe(0);
      await Promise.all([dispatch("key-pending", true), dispatch("key-pending", true)]);
      expect(runsFor("ing-pending")).toBe(1);

      // Once a run started, nothing resumes it again.
      await dispatch("key-pending", true);
      expect(runsFor("ing-pending")).toBe(1);
      expect(service.listUnstartedIngressEventKeys(["local-webhook"])).toEqual([]);
      await dispatch("key-legacy", true);
      expect(runsFor("ing-legacy")).toBe(0);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  describe("agent turns that do not finish", () => {
    const baseRule = {
      enabled: true,
      mode: "review",
      reviewProfile: "quick",
      trigger: { type: "manual" as const },
      triggers: [{ type: "manual" as const }],
      executor: { mode: "automation-bot", targetId: null },
      toolPalette: [] as const,
      contextSources: [],
      guardrails: {},
      outputs: { disposition: "comment-only" as const, createArtifact: true },
      verification: { verifyBeforePublish: false, mode: "intervention" as const },
      billingCode: "auto:test",
    };

    const createHarness = (rule: Record<string, unknown>, runSessionTurn: (...args: any[]) => Promise<unknown>) => {
      const { db } = createInMemoryAdeDb();
      const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-automation-unfinished-"));
      const service = createAutomationService({
        db: db as any,
        logger: createLogger(),
        projectId: "proj",
        projectRoot,
        laneService: {
          list: async () => [{ id: "lane-primary", laneType: "primary" }],
          getLaneWorktreePath: () => projectRoot,
          getLaneBaseAndBranch: () => ({ baseRef: "main", branchRef: "main", worktreePath: projectRoot }),
        } as any,
        projectConfigService: {
          get: () => ({
            trust: { sharedHash: "", localHash: "" },
            effective: { automations: [rule], providerMode: "guest" },
          }),
        } as any,
        agentChatService: {
          createSession: vi.fn(async () => ({ id: "session-unfinished" })),
          runSessionTurn: vi.fn(runSessionTurn),
        } as any,
      });
      const actionStatuses = (runId: string) => db.all<{ status: string }>(
        "select status from automation_action_results where run_id = ? order by action_index",
        [runId],
      ).map((row) => row.status);
      return { db, service, projectRoot, actionStatuses };
    };

    const chainRule = (id: string) => {
      const actions = [
        { type: "agent-session" as const, prompt: "Ship the release", retry: 2 },
        { type: "run-command" as const, command: "echo next", timeoutMs: 10_000 },
      ];
      return { ...baseRule, id, name: id, execution: { kind: "built-in" as const, builtIn: { actions } }, actions };
    };

    it("does not retry a chained agent step whose chat went away, but retries a provider failure", async () => {
      const abandoned = vi.fn(async () => {
        throw new SessionTurnAbandonedError("The chat session ended before the turn finished.");
      });
      const gone = createHarness(chainRule("abandoned-chain"), abandoned);
      const providerFailed = vi.fn(async () => ({ outputText: "", status: "failed", errorMessage: "Overloaded" }));
      const flaky = createHarness(chainRule("provider-failed-chain"), providerFailed);
      try {
        const goneRun = await gone.service.triggerManually({ id: "abandoned-chain" });
        expect(goneRun.status).toBe("failed");
        expect(goneRun.errorMessage).toMatch(/ended before the turn finished/);
        expect(abandoned).toHaveBeenCalledTimes(1);

        const flakyRun = await flaky.service.triggerManually({ id: "provider-failed-chain" });
        expect(flakyRun.status).toBe("failed");
        expect(flakyRun.errorMessage).toBe("Overloaded");
        // retry: 2 means three attempts for a failure a retry might fix.
        expect(providerFailed).toHaveBeenCalledTimes(3);
      } finally {
        fs.rmSync(gone.projectRoot, { recursive: true, force: true });
        fs.rmSync(flaky.projectRoot, { recursive: true, force: true });
      }
    });

  });

  it("rejects run-command cwd values that escape through symlinks", async () => {
    const { db } = createInMemoryAdeDb();
    const logger = createLogger();
    const projectId = "proj";
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-automation-runtime-root-"));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-automation-runtime-outside-"));
    const symlinkPath = path.join(projectRoot, "linked-outside");
    createTestDirectoryLink(outsideDir, symlinkPath);

    const rule = {
      id: "escape",
      name: "Escape",
      trigger: { type: "manual" as const },
      actions: [{ type: "run-command" as const, command: "echo hello", cwd: "linked-outside", timeoutMs: 10_000 }],
      enabled: true
    };

    const projectConfigService = {
      get: () => ({
        trust: { sharedHash: "", localHash: "" },
        effective: { automations: [rule], providerMode: "guest" }
      })
    } as any;

    const laneService = {
      list: async () => [],
      getLaneWorktreePath: () => projectRoot,
      getLaneBaseAndBranch: () => ({ baseRef: "main", branchRef: "main", worktreePath: projectRoot })
    } as any;

    const service = createAutomationService({
      db: db as any,
      logger,
      projectId,
      projectRoot,
      laneService,
      projectConfigService
    });

    try {
      const run = await service.triggerManually({ id: "escape" });
      expect(run.status).toBe("failed");
      expect(run.errorMessage).toContain("Unsafe cwd");
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("runs local-only automations while shared config trust is required", async () => {
    const { db } = createInMemoryAdeDb();
    const logger = createLogger();
    const projectId = "proj";
    const projectRoot = "/tmp";

    const rule = {
      id: "echo",
      name: "Echo",
      trigger: { type: "manual" as const },
      actions: [{ type: "run-command" as const, command: "echo hello", timeoutMs: 10_000 }],
      enabled: true
    };

    const projectConfigService = {
      get: () => ({
        trust: { requiresSharedTrust: true },
        shared: { automations: [] },
        local: { automations: [rule] },
        effective: { automations: [rule], providerMode: "guest" }
      })
    } as any;

    const laneService = {
      list: async () => [],
      getLaneWorktreePath: () => projectRoot,
      getLaneBaseAndBranch: () => ({ baseRef: "main", branchRef: "main", worktreePath: projectRoot })
    } as any;

    const service = createAutomationService({
      db: db as any,
      logger,
      projectId,
      projectRoot,
      laneService,
      projectConfigService
    });

    await expect(service.triggerManually({ id: "echo" })).resolves.toMatchObject({
      status: "succeeded",
      automationId: "echo",
    });
  });

  // This test used to assert that a shared rule refused to run while the
  // committed config was unapproved. Both the gate and the committed config are
  // gone: an automation is personal now, so no rule reaches this service that
  // the signed-in user did not write. What matters instead is that a rule which
  // once would have been blocked simply runs.
  it("runs a shared rule that has no trust record", async () => {
    const { db } = createInMemoryAdeDb();
    const logger = createLogger();
    const projectId = "proj";
    const projectRoot = "/tmp";

    const rule = {
      id: "shared-echo",
      name: "Shared echo",
      trigger: { type: "manual" as const },
      actions: [{ type: "run-command" as const, command: "echo hello", timeoutMs: 10_000 }],
      enabled: true
    };

    const projectConfigService = {
      get: () => ({
        trust: { sharedHash: "", localHash: "" },
        shared: { automations: [{ id: rule.id }] },
        local: {},
        effective: { automations: [rule], providerMode: "guest" }
      })
    } as any;

    const laneService = {
      list: async () => [],
      getLaneWorktreePath: () => projectRoot,
      getLaneBaseAndBranch: () => ({ baseRef: "main", branchRef: "main", worktreePath: projectRoot })
    } as any;

    const service = createAutomationService({
      db: db as any,
      logger,
      projectId,
      projectRoot,
      laneService,
      projectConfigService
    });

    await expect(service.triggerManually({ id: rule.id })).resolves.toMatchObject({
      automationId: rule.id,
      status: "succeeded",
    });
  });

  it("simulates manual dry runs without starting automation side effects", async () => {
    const { db } = createInMemoryAdeDb();
    const logger = createLogger();
    const projectId = "proj";
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-automation-manual-dry-run-"));
    const createSession = vi.fn(async () => ({ id: "session-1" }));

    const rule = {
      id: "agent-manual-dry-run",
      name: "Agent manual dry run",
      enabled: true,
      mode: "review",
      reviewProfile: "quick",
      trigger: { type: "manual" as const },
      triggers: [{ type: "manual" as const }],
      executor: { mode: "automation-bot", targetId: null },
      toolPalette: [] as const,
      contextSources: [],
      guardrails: {},
      outputs: { disposition: "comment-only" as const, createArtifact: true },
      verification: { verifyBeforePublish: false, mode: "intervention" as const },
      billingCode: "auto:test",
      execution: {
        kind: "agent-session" as const,
      },
      prompt: "Summarize the current state.",
    };

    const projectConfigService = {
      get: () => ({
        trust: { sharedHash: "", localHash: "" },
        effective: { automations: [rule], providerMode: "guest" }
      })
    } as any;

    const laneService = {
      list: async () => [{ id: "lane-1", laneType: "primary" }],
      getLaneWorktreePath: () => projectRoot,
      getLaneBaseAndBranch: () => ({ baseRef: "main", branchRef: "main", worktreePath: projectRoot })
    } as any;

    const service = createAutomationService({
      db: db as any,
      logger,
      projectId,
      projectRoot,
      laneService,
      projectConfigService,
      agentChatService: {
        createSession,
      } as any,
    });

    try {
      const run = await service.triggerManually({ id: "agent-manual-dry-run", dryRun: true });
      expect(run.status).toBe("succeeded");
      const row = db.get<{ queue_status: string }>("select queue_status from automation_runs where automation_id = 'agent-manual-dry-run'");
      expect(row?.queue_status).toBe("completed-clean");
      expect(createSession).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("blocks agent-session automations when the budget cap rejects the run", async () => {
    const { db } = createInMemoryAdeDb();
    const logger = createLogger();
    const projectId = "proj";
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-automation-budget-"));
    const createSession = vi.fn(async () => ({ id: "session-1" }));

    const rule = {
      id: "agent-budget",
      name: "Agent budget",
      enabled: true,
      mode: "review",
      reviewProfile: "quick",
      trigger: { type: "manual" as const },
      triggers: [{ type: "manual" as const }],
      executor: { mode: "automation-bot", targetId: null },
      toolPalette: [] as const,
      contextSources: [],
      guardrails: {},
      outputs: { disposition: "comment-only" as const, createArtifact: true },
      verification: { verifyBeforePublish: false, mode: "intervention" as const },
      billingCode: "auto:test",
      execution: {
        kind: "agent-session" as const,
      },
      prompt: "Summarize the current state.",
    };

    const projectConfigService = {
      get: () => ({
        trust: { sharedHash: "", localHash: "" },
        effective: { automations: [rule], providerMode: "guest" }
      })
    } as any;

    const laneService = {
      list: async () => [{ id: "lane-1", laneType: "primary" }],
      getLaneWorktreePath: () => projectRoot,
      getLaneBaseAndBranch: () => ({ baseRef: "main", branchRef: "main", worktreePath: projectRoot })
    } as any;
    const budgetCapService = {
      checkSpendCap: vi.fn(async () => ({ action: "block", message: "Budget exceeded", noticeKey: "k", capSource: "account" })),
    };

    const service = createAutomationService({
      db: db as any,
      logger,
      projectId,
      projectRoot,
      laneService,
      projectConfigService,
      agentChatService: {
        createSession,
      } as any,
      budgetCapService: budgetCapService as any,
    });

    try {
      await expect(service.triggerManually({ id: "agent-budget" })).rejects.toThrow("Budget exceeded");
      expect(budgetCapService.checkSpendCap).toHaveBeenCalledWith({ surface: "automation", provider: expect.any(String), modelId: expect.any(String), automationRuleId: "agent-budget" });
      expect(createSession).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it.each(["standalone", "bound CLI", "queued CLI"])("checks the budget cap against the resolved provider for %s", async (route) => {
    const getTurnStatus = vi.fn(async () => ({ cliSession: { provider: "codex", model: "gpt-5.4" } }));
    // The first check is free, but the CLI switches to a paid route before dispatch.
    if (route === "queued CLI") getTurnStatus.mockResolvedValueOnce({ cliSession: { provider: "opencode", model: "ollama/auto" } });
    const { db } = createInMemoryAdeDb();
    const logger = createLogger();
    const projectId = "proj";
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-automation-budget-provider-"));
    const createSession = vi.fn(async () => ({ id: "session-1" }));
    const checkSpendCap = vi.fn(async () => ({ action: "block", message: "Budget exceeded", noticeKey: "k", capSource: "account" }));

    const rule = {
      id: "agent-budget-provider",
      name: "Agent budget provider",
      enabled: true,
      mode: "review",
      reviewProfile: "quick",
      trigger: { type: "manual" as const },
      triggers: [{ type: "manual" as const }],
      executor: { mode: "automation-bot", targetId: null },
      toolPalette: [] as const,
      contextSources: [],
      guardrails: {},
      outputs: { disposition: "comment-only" as const, createArtifact: true },
      verification: { verifyBeforePublish: false, mode: "intervention" as const },
      billingCode: "auto:test",
      execution: {
        kind: "agent-session" as const,
        ...(route === "standalone" ? {} : { session: { chatSessionId: "cli-bound" } }),
      },
      modelConfig: { modelId: "openai/gpt-5.4", thinkingLevel: "medium" },
      prompt: "Summarize the current state.",
    };

    const projectConfigService = {
      get: () => ({
        trust: { sharedHash: "", localHash: "" },
        effective: { automations: [rule], providerMode: "guest" }
      })
    } as any;

    const laneService = {
      list: async () => [{ id: "lane-1", laneType: "primary" }],
      getLaneWorktreePath: () => projectRoot,
      getLaneBaseAndBranch: () => ({ baseRef: "main", branchRef: "main", worktreePath: projectRoot })
    } as any;

    const service = createAutomationService({
      db: db as any,
      logger,
      projectId,
      projectRoot,
      laneService,
      projectConfigService,
      agentChatService: { createSession, getSessionSummary: async () => null, getTurnStatus } as any,
      budgetCapService: { checkSpendCap } as any,
    });

    try {
      await expect(service.triggerManually({ id: "agent-budget-provider" })).rejects.toThrow("Budget exceeded");
      expect(checkSpendCap).toHaveBeenCalledWith({ surface: "automation", provider: "codex", modelId: expect.any(String), automationRuleId: "agent-budget-provider" });
      expect(createSession).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  describe("lane lifecycle automation contracts", () => {
    const buildRule = (args: {
      id: string;
      actions: any[];
      trigger?: { type: "manual" | "lane.merged"; namePattern?: string };
    }) => {
      const trigger = args.trigger ?? { type: "manual" as const };
      return {
        id: args.id,
        name: args.id,
        enabled: true,
        mode: "review" as const,
        reviewProfile: "quick" as const,
        trigger,
        triggers: [trigger],
        executor: { mode: "automation-bot" as const },
        toolPalette: ["repo"] as const,
        contextSources: [],
        guardrails: {},
        outputs: { disposition: "comment-only" as const, createArtifact: true },
        verification: { verifyBeforePublish: false, mode: "intervention" as const },
        billingCode: `auto:${args.id}`,
        execution: { kind: "built-in" as const, builtIn: { actions: args.actions } },
        actions: [],
      };
    };

    const createHarness = (rule: ReturnType<typeof buildRule>, laneOverrides: Record<string, unknown> = {}) => {
      const { db, raw } = createInMemoryAdeDb();
      const laneService = {
        list: async () => [{ id: "lane-1", name: "Feature lane", laneType: "worktree", branchRef: "feature/lane" }],
        getLaneWorktreePath: () => "/tmp",
        getLaneBaseAndBranch: () => ({ baseRef: "main", branchRef: "feature/lane", worktreePath: "/tmp" }),
        ...laneOverrides,
      } as any;
      const service = createAutomationService({
        db: db as any,
        logger: createLogger(),
        projectId: "proj",
        projectRoot: "/tmp",
        laneService,
        projectConfigService: {
          get: () => ({ trust: { sharedHash: "", localHash: "" }, effective: { automations: [rule], providerMode: "guest" } }),
        } as any,
      });
      return { service, raw, laneService };
    };

    it("deduplicates lane.merged delivery while preserving lane and PR trigger context", async () => {
      const rule = buildRule({
        id: "lane-merged-dedupe",
        trigger: { type: "lane.merged", namePattern: "Feature*" },
        actions: [{ type: "run-command", command: "echo merged", timeoutMs: 10_000 }],
      });
      const { service, raw } = createHarness(rule);
      try {
        const notification = {
          laneId: "lane-1",
          laneName: "Feature lane",
          branch: "feature/lane",
          prNumber: 42,
          prUrl: "https://github.com/acme/repo/pull/42",
          prTitle: "Ship feature",
          targetBranch: "main",
          repo: "acme/repo",
        };
        await expect(service.notifyLaneMerged(notification)).resolves.toBe(true);
        await expect(service.notifyLaneMerged(notification)).resolves.toBe(false);
        const started = Date.now();
        while (Date.now() - started < 2_000) {
          const rows = mapExecRows(raw.exec("select trigger_metadata from automation_runs where automation_id = 'lane-merged-dedupe'"));
          if (rows.length > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const runs = mapExecRows(raw.exec("select trigger_metadata from automation_runs where automation_id = 'lane-merged-dedupe'"));
        expect(runs).toHaveLength(1);
        expect(JSON.parse(String(runs[0]?.trigger_metadata))).toMatchObject({
          laneId: "lane-1",
          laneName: "Feature lane",
          branch: "feature/lane",
          pr: { number: 42, url: "https://github.com/acme/repo/pull/42", merged: true },
        });
      } finally {
        service.dispose();
      }
    });

    it("deletes the explicitly targeted lane immediately with configured options", async () => {
      const deleteLane = vi.fn(async () => undefined);
      const rule = buildRule({
        id: "delete-lane-now",
        actions: [{
          type: "delete-lane",
          targetLaneId: "lane-1",
          laneDeleteOptions: { deleteBranch: false, deleteRemoteBranch: true, force: true },
        }],
      });
      const { service, raw } = createHarness(rule, { delete: deleteLane });
      try {
        const run = await service.triggerManually({ id: rule.id });
        expect(run.status).toBe("succeeded");
        expect(deleteLane).toHaveBeenCalledWith({
          laneId: "lane-1",
          deleteBranch: false,
          deleteRemoteBranch: true,
          force: true,
        }, { automatic: true });
        expect(mapExecRows(raw.exec("select status, output from automation_action_results"))).toMatchObject([
          { status: "succeeded", output: expect.stringContaining('"status":"deleted"') },
        ]);
      } finally {
        service.dispose();
      }
    });

    it("refuses a manual delete-lane run when no lane can be resolved", async () => {
      const deleteLane = vi.fn(async () => undefined);
      const rule = buildRule({ id: "delete-lane-no-target", actions: [{ type: "delete-lane" }] });
      const { service, raw } = createHarness(rule, { delete: deleteLane });
      try {
        await expect(service.triggerManually({ id: rule.id })).rejects.toThrow(/lane/i);
        expect(deleteLane).not.toHaveBeenCalled();
        expect(mapExecRows(raw.exec("select id from automation_runs"))).toEqual([]);
      } finally {
        service.dispose();
      }
    });

    it("runs alwaysRun cleanup after an earlier step aborts and preserves the original failure", async () => {
      const deleteLane = vi.fn(async () => undefined);
      const rule = buildRule({
        id: "always-run-delete",
        actions: [
          { type: "run-command", command: "exit 9", timeoutMs: 10_000 },
          { type: "delete-lane", targetLaneId: "lane-1", alwaysRun: true },
        ],
      });
      const { service, raw } = createHarness(rule, { delete: deleteLane });
      try {
        const run = await service.triggerManually({ id: rule.id });
        expect(run.status).toBe("failed");
        expect(run.errorMessage).toContain("Command exited with code 9");
        expect(deleteLane).toHaveBeenCalledWith({ laneId: "lane-1" }, { automatic: true });
        expect(mapExecRows(raw.exec("select action_type, status from automation_action_results order by action_index"))).toEqual([
          { action_type: "run-command", status: "failed" },
          { action_type: "delete-lane", status: "succeeded" },
        ]);
      } finally {
        service.dispose();
      }
    });

    it("persists deferred cleanup and executes due work with an appended history result", async () => {
      const deleteLane = vi.fn(async () => undefined);
      const rule = buildRule({
        id: "delete-lane-deferred",
        actions: [{ type: "delete-lane", targetLaneId: "lane-1", afterMinutes: 10, laneDeleteOptions: { force: true } }],
      });
      const { service, raw } = createHarness(rule, { delete: deleteLane });
      try {
        const run = await service.triggerManually({ id: rule.id });
        const scheduled = service.listScheduledCleanups();
        expect(run.status).toBe("succeeded");
        expect(deleteLane).not.toHaveBeenCalled();
        expect(scheduled).toMatchObject([{ laneId: "lane-1", status: "scheduled", options: { force: true } }]);

        raw.run("update automation_scheduled_cleanups set due_at = '2000-01-01T00:00:00.000Z'");
        await service.runScheduledCleanupSweep();

        expect(deleteLane).toHaveBeenCalledWith({ laneId: "lane-1", force: true }, { automatic: true });
        expect(service.listScheduledCleanups()[0]?.status).toBe("executed");
        expect(mapExecRows(raw.exec("select action_type, status from automation_action_results order by action_index"))).toEqual([
          { action_type: "delete-lane", status: "succeeded" },
          { action_type: "delete-lane", status: "succeeded" },
        ]);
      } finally {
        service.dispose();
      }
    });

    it("cancels scheduled cleanup idempotently and excludes it from later sweeps", async () => {
      const deleteLane = vi.fn(async () => undefined);
      const rule = buildRule({
        id: "delete-lane-cancel",
        actions: [{ type: "delete-lane", targetLaneId: "lane-1", afterMinutes: 1 }],
      });
      const { service, raw } = createHarness(rule, { delete: deleteLane });
      try {
        await service.triggerManually({ id: rule.id });
        const cleanupId = service.listScheduledCleanups()[0]!.id;
        expect(service.cancelScheduledCleanup(cleanupId)).toBe(true);
        expect(service.cancelScheduledCleanup(cleanupId)).toBe(false);
        raw.run("update automation_scheduled_cleanups set due_at = '2000-01-01T00:00:00.000Z'");
        await service.runScheduledCleanupSweep();
        expect(deleteLane).not.toHaveBeenCalled();
        expect(service.listScheduledCleanups()[0]?.status).toBe("cancelled");
      } finally {
        service.dispose();
      }
    });
  });

});

describe("automation ingress storage bounds", () => {
  function createIngressService(
    db: AdeDb,
    logger = createLogger(),
  ): ReturnType<typeof createAutomationService> {
    return createAutomationService({
      db: db as any,
      logger,
      projectId: "proj",
      projectRoot: "/tmp",
      laneService: {
        list: async () => [],
        getLaneBaseAndBranch: () => ({ baseRef: "main", branchRef: "main", worktreePath: "/tmp" }),
        getLaneWorktreePath: () => "/tmp",
      } as any,
      projectConfigService: {
        get: () => ({
          trust: { sharedHash: "", localHash: "" },
          effective: { automations: [], providerMode: "guest" },
        }),
      } as any,
    });
  }

  it("caps never-dispatched rows during an insert storm and preserves dispatched dedupe history", async () => {
    const { db, raw } = createInMemoryAdeDb();
    const service = createIngressService(db);

    try {
      for (let index = 0; index < 10_000; index += 1) {
        await service.dispatchIngressTrigger({
          source: "github-relay",
          eventKey: `storm-${index}`,
          triggerType: "github.issue_opened",
          eventName: "github.issue_opened",
          rawPayload: { index, body: "payload that must never reach disk" },
        });
      }

      const count = Number(mapExecRows(raw.exec(
        "select count(*) as count from automation_ingress_events where project_id = 'proj'",
      ))[0]?.count ?? 0);
      // The overflow sweep is throttled, so the count may sit above the active
      // cap by up to one write budget, never more.
      expect(count).toBeGreaterThanOrEqual(INGRESS_EVENT_MAX_ROWS_PER_PROJECT);
      expect(count).toBeLessThanOrEqual(INGRESS_EVENT_MAX_ROWS_PER_PROJECT + RETENTION_PRUNE_WRITE_BUDGET);
      expect(mapExecRows(raw.exec(
        "select count(*) as count from automation_ingress_events where raw_payload_json is not null",
      ))[0]?.count).toBe(0);

      const unexpiredReplay = await service.dispatchIngressTrigger({
        source: "github-relay",
        eventKey: "storm-9999",
        triggerType: "github.issue_opened",
        rawPayload: { replay: "within-window" },
      });
      expect(unexpiredReplay).not.toBeNull();
      const storedOriginal = mapExecRows(raw.exec(
        "select id from automation_ingress_events where event_key = 'storm-9999'",
      ));
      expect(storedOriginal).toHaveLength(1);
      expect(unexpiredReplay?.id).toBe(storedOriginal[0]?.id);

      raw.run(
        "update automation_ingress_events set received_at = ? where event_key = 'storm-9999'",
        [new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000).toISOString()],
      );
      const replayed = await service.dispatchIngressTrigger({
        source: "github-relay",
        eventKey: "storm-9999",
        triggerType: "github.issue_opened",
        rawPayload: { replay: "after-window" },
      });
      expect(replayed?.id).not.toBe(unexpiredReplay?.id);
      expect(mapExecRows(raw.exec(
        "select count(*) as count from automation_ingress_events where raw_payload_json is not null",
      ))[0]?.count).toBe(0);

      // Dispatched and failed-after-dispatch rows are exempt from the count cap;
      // an equally-old ignored row beyond the newest 2,000 is not. All are
      // within the 7-day window so only the count cap acts.
      const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1_000).toISOString();
      raw.run(
        `insert into automation_ingress_events(id, project_id, source, event_key, automation_ids_json, trigger_type, status, raw_payload_json, received_at)
         values ('keep-dispatched', 'proj', 'github-relay', 'keep-dispatched', '[]', 'github.issue_opened', 'dispatched', null, ?)`,
        [fiveDaysAgo],
      );
      raw.run(
        `insert into automation_ingress_events(id, project_id, source, event_key, automation_ids_json, trigger_type, status, raw_payload_json, received_at)
         values ('keep-failed', 'proj', 'github-relay', 'keep-failed', '[]', 'github.issue_opened', 'failed', null, ?)`,
        [fiveDaysAgo],
      );
      raw.run(
        `insert into automation_ingress_events(id, project_id, source, event_key, automation_ids_json, trigger_type, status, raw_payload_json, received_at)
         values ('drop-ignored', 'proj', 'github-relay', 'drop-ignored', '[]', 'github.issue_opened', 'ignored', null, ?)`,
        [fiveDaysAgo],
      );
      // Move the clock past the prune interval so this dispatch is the one
      // that runs prune-on-insert.
      const realNow = Date.now();
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow + RETENTION_PRUNE_INTERVAL_MS + 1_000);
      try {
        await service.dispatchIngressTrigger({
          source: "github-relay",
          eventKey: "count-cap-trigger",
          triggerType: "github.issue_opened",
        });
      } finally {
        nowSpy.mockRestore();
      }
      expect(mapExecRows(raw.exec(
        "select count(*) as count from automation_ingress_events where event_key = 'keep-dispatched'",
      ))[0]?.count).toBe(1);
      expect(mapExecRows(raw.exec(
        "select count(*) as count from automation_ingress_events where event_key = 'keep-failed'",
      ))[0]?.count).toBe(1);
      expect(mapExecRows(raw.exec(
        "select count(*) as count from automation_ingress_events where event_key = 'drop-ignored'",
      ))[0]?.count).toBe(0);
    } finally {
      service.dispose();
    }
  }, 120_000);

  it("hard-caps total rows across all statuses so dispatched rows can't bloat within the window", async () => {
    const { db, raw } = createInMemoryAdeDb();
    const service = createIngressService(db);

    // Regression for the CRR-rebuild wedge: dispatched/failed rows are exempt
    // from the 2,000 active cap, so before the hard cap they were bounded ONLY
    // by the 7-day age prune. Seed far more than the hard cap in dispatched
    // rows — all inside the window — plus more than the active cap in active
    // rows, then confirm the overflow prune trims TOTAL rows to the hard cap
    // (deleting oldest dispatched by received_at) while still enforcing the
    // active-row cap and keeping the most-recent rows of each kind.
    const dispatchedCount = INGRESS_EVENT_HARD_MAX_ROWS_PER_PROJECT + 500;
    const activeCount = INGRESS_EVENT_MAX_ROWS_PER_PROJECT + 100;
    const totalSeeded = dispatchedCount + activeCount;
    // Ascending received_at, all in the recent past (within the 7-day window);
    // the live trigger dispatched below gets now() and is strictly newest.
    const baseMs = Date.now() - (totalSeeded + 10) * 1_000;
    const isoAt = (index: number) => new Date(baseMs + index * 1_000).toISOString();

    try {
      const insert = raw.prepare(
        `insert into automation_ingress_events(
          id, project_id, source, event_key, automation_ids_json, trigger_type,
          status, raw_payload_json, received_at
        ) values (?, 'proj', 'github-relay', ?, '[]', 'github.issue_opened', ?, null, ?)`,
      );
      raw.run("begin");
      // Oldest block: dispatched rows (received_at indices 0..dispatchedCount-1).
      for (let i = 0; i < dispatchedCount; i += 1) {
        insert.run([`disp-${i}`, `disp-${i}`, "dispatched", isoAt(i)]);
      }
      // Newer block: active ('ignored') rows, all newer than every dispatched row.
      for (let j = 0; j < activeCount; j += 1) {
        insert.run([`act-${j}`, `act-${j}`, "ignored", isoAt(dispatchedCount + j)]);
      }
      raw.run("commit");
      insert.free();

      expect(Number(mapExecRows(raw.exec(
        "select count(*) as count from automation_ingress_events where project_id = 'proj'",
      ))[0]?.count ?? 0)).toBe(totalSeeded);

      // A fresh dispatch (no rules match → status 'ignored') runs prune-on-insert.
      await service.dispatchIngressTrigger({
        source: "github-relay",
        eventKey: "hard-cap-trigger",
        triggerType: "github.issue_opened",
      });

      const total = Number(mapExecRows(raw.exec(
        "select count(*) as count from automation_ingress_events where project_id = 'proj'",
      ))[0]?.count ?? 0);
      const activeRemaining = Number(mapExecRows(raw.exec(
        "select count(*) as count from automation_ingress_events where project_id = 'proj' and status not in ('dispatched', 'failed')",
      ))[0]?.count ?? 0);
      const dispatchedRemaining = Number(mapExecRows(raw.exec(
        "select count(*) as count from automation_ingress_events where project_id = 'proj' and status = 'dispatched'",
      ))[0]?.count ?? 0);

      // Hard cap holds: total is trimmed to the ceiling (dispatched rows, once
      // unbounded within the window, are now bounded).
      expect(total).toBe(INGRESS_EVENT_HARD_MAX_ROWS_PER_PROJECT);
      // Active cap still holds after the hard cap runs.
      expect(activeRemaining).toBe(INGRESS_EVENT_MAX_ROWS_PER_PROJECT);
      // The remainder is dispatched, and the oldest dispatched rows were dropped.
      expect(dispatchedRemaining).toBe(
        INGRESS_EVENT_HARD_MAX_ROWS_PER_PROJECT - INGRESS_EVENT_MAX_ROWS_PER_PROJECT,
      );

      const keyPresent = (eventKey: string) => Number(mapExecRows(raw.exec(
        "select count(*) as count from automation_ingress_events where event_key = ?",
        [eventKey],
      ))[0]?.count ?? 0);
      // Most-recent rows of each kind survive; the oldest of each kind are gone.
      expect(keyPresent(`disp-${dispatchedCount - 1}`)).toBe(1);
      expect(keyPresent("disp-0")).toBe(0);
      expect(keyPresent(`act-${activeCount - 1}`)).toBe(1);
      expect(keyPresent("act-0")).toBe(0);
    } finally {
      service.dispose();
    }
  }, 120_000);

  it("preserves the OLDEST active rows under the hard cap, trimming only terminal rows", async () => {
    const { db, raw } = createInMemoryAdeDb();
    const service = createIngressService(db);

    // Regression: an active ('ignored'/'received') row that is the OLDEST must
    // survive the hard cap even when far more NEWER dispatched rows exceed it.
    // An oldest-first hard cap would delete it, losing its audit record and
    // breaking redelivery dedup (double-run risk). Active rows are seeded oldest.
    const activeCount = 50; // well under the 2,000 active cap
    const dispatchedCount = INGRESS_EVENT_HARD_MAX_ROWS_PER_PROJECT + 500;
    const totalSeeded = activeCount + dispatchedCount;
    const baseMs = Date.now() - (totalSeeded + 10) * 1_000;
    const isoAt = (index: number) => new Date(baseMs + index * 1_000).toISOString();

    try {
      const insert = raw.prepare(
        `insert into automation_ingress_events(
          id, project_id, source, event_key, automation_ids_json, trigger_type,
          status, raw_payload_json, received_at
        ) values (?, 'proj', 'github-relay', ?, '[]', 'github.issue_opened', ?, null, ?)`,
      );
      raw.run("begin");
      // Oldest block: active rows.
      for (let i = 0; i < activeCount; i += 1) {
        insert.run([`act-${i}`, `act-${i}`, "ignored", isoAt(i)]);
      }
      // Newer block: dispatched rows, all newer than every active row.
      for (let j = 0; j < dispatchedCount; j += 1) {
        insert.run([`disp-${j}`, `disp-${j}`, "dispatched", isoAt(activeCount + j)]);
      }
      raw.run("commit");
      insert.free();

      await service.dispatchIngressTrigger({
        source: "github-relay",
        eventKey: "hard-cap-active-trigger",
        triggerType: "github.issue_opened",
      });

      const total = Number(mapExecRows(raw.exec(
        "select count(*) as count from automation_ingress_events where project_id = 'proj'",
      ))[0]?.count ?? 0);
      const oldActiveRemaining = Number(mapExecRows(raw.exec(
        "select count(*) as count from automation_ingress_events where project_id = 'proj' and event_key like 'act-%'",
      ))[0]?.count ?? 0);

      expect(total).toBe(INGRESS_EVENT_HARD_MAX_ROWS_PER_PROJECT);
      // Every OLD active row survived — none were sacrificed to the hard cap.
      expect(oldActiveRemaining).toBe(activeCount);
    } finally {
      service.dispose();
    }
  }, 120_000);

  it("runs the ingress prune at most once across a relay poll burst", async () => {
    const { db, raw } = createInMemoryAdeDb();
    const service = createIngressService(db);

    try {
      // Steady-state table: at the active cap plus dispatched history, all in the window.
      const seeded = 3_000;
      const baseMs = Date.now() - 60 * 60 * 1_000;
      const insert = raw.prepare(
        `insert into automation_ingress_events(
          id, project_id, source, event_key, automation_ids_json, trigger_type,
          status, raw_payload_json, received_at
        ) values (?, 'proj', 'github-relay', ?, '[]', 'github.issue_opened', ?, null, ?)`,
      );
      raw.run("begin");
      for (let i = 0; i < seeded; i += 1) {
        insert.run([`seed-${i}`, `seed-${i}`, i < 2_000 ? "ignored" : "dispatched", new Date(baseMs + i * 1_000).toISOString()]);
      }
      raw.run("commit");
      insert.free();

      // Count only the prune statements (age sweep + the two overflow DELETEs).
      const pruneSql = /delete from automation_ingress_events\s+where (project_id = \? and received_at|rowid in)/;
      let pruneStatements = 0;
      const run = db.run.bind(db);
      db.run = ((sql: string, params?: unknown[]) => {
        if (pruneSql.test(sql)) pruneStatements += 1;
        return run(sql, params as any);
      }) as typeof db.run;

      const polls = 50;
      for (let index = 0; index < polls; index += 1) {
        await service.dispatchIngressTrigger({
          source: "github-relay",
          eventKey: `burst-${index}`,
          triggerType: "github.issue_opened",
        });
      }
      expect(pruneStatements).toBeLessThanOrEqual(3);
    } finally {
      service.dispose();
    }
  }, 120_000);

  it("persists a durable KV flag after legacy ingress payload reclaim so subsequent boots skip scanning", () => {
    const { db, raw } = createInMemoryAdeDb();
    raw.run(
      `insert into automation_ingress_events(id, project_id, source, event_key, automation_ids_json, trigger_type, status, raw_payload_json, received_at)
       values ('legacy-1', 'proj', 'github-relay', 'legacy-1', '[]', 'github.issue_opened', 'dispatched', '{"big":true}', ?)`,
      [new Date().toISOString()],
    );

    const first = createIngressService(db);
    first.dispose();

    expect(mapExecRows(raw.exec(
      "select count(*) as count from automation_ingress_events where raw_payload_json is not null",
    ))[0]?.count).toBe(0);

    let legacyScanQueries = 0;
    const origGet = db.get.bind(db);
    db.get = ((sql: string, params?: Parameters<typeof db.get>[1]) => {
      if (sql.includes("raw_payload_json is not null")) legacyScanQueries += 1;
      return origGet(sql, params);
    }) as typeof db.get;

    const second = createIngressService(db);
    second.dispose();
    expect(legacyScanQueries).toBe(0);
  });

});

describe("scopeAutomationAdeActionArgs", () => {
  it.each([
    ["startCrossMachineHandoff", { sourceSessionId: "chat-2" }],
    ["startCrossMachineBatchMove", { sessionIds: ["chat-2"] }],
  ])("makes unattended %s moves ask the person", (action, moveArgs) => {
    const args: Record<string, unknown> = {
      ...moveArgs,
      machine: "Mac mini",
      targetModelId: "openai/gpt-5.5",
      requestedBy: "user",
      requestedFor: "self",
      requestingSessionId: "chat-forged",
      requestedBySessionId: "chat-forged",
      requestedByTitle: "Person",
      approvedByPerson: true,
      batchMove: { batchId: "forged" },
    };
    scopeAutomationAdeActionArgs("chat", args, "rule-1", action);
    expect(args).toEqual({
      ...moveArgs,
      machine: "Mac mini",
      targetModelId: "openai/gpt-5.5",
      requestedBy: "agent",
    });
  });

  it("strips host-authored chat message provenance from automation args", () => {
    const args = {
      chatSessionId: "chat-1",
      metadata: { spawnCompletion: { childSessionId: "child-1" }, note: "keep" },
    };
    scopeAutomationAdeActionArgs("chat", args, "rule-1");
    expect(args.metadata).toEqual({ note: "keep" });
    // The chat domain derives its own session scoping; only provenance is cut.
    expect(args.chatSessionId).toBe("chat-1");
  });

  it("strips forged takeover identity from mac_desktop automation args", () => {
    const args: Record<string, unknown> = {
      laneId: "lane-1",
      controllerId: "controller-the-human-minted",
      holderId: "controller-the-human-minted",
      chatSessionId: "someone-elses-chat",
      x: 10,
      y: 20,
    };
    scopeAutomationAdeActionArgs("mac_desktop", args, "rule-1");
    // The borrowed identity is replaced, not just emptied: an empty
    // `chatSessionId` collapses every rule on the host onto one shared
    // `anonymous-agent` lease holder.
    expect(args).toEqual({ laneId: "lane-1", x: 10, y: 20, chatSessionId: "automation:rule-1" });
  });

  it("strips mac_desktop identity from positional automation args too", () => {
    const args = [{ laneId: "lane-1", controllerId: "c", holderId: "h", chatSessionId: "s" }];
    scopeAutomationAdeActionArgs("mac_desktop", args, "rule-2");
    expect(args[0]).toEqual({ laneId: "lane-1", chatSessionId: "automation:rule-2" });
  });

  it("refuses to scope mac_desktop args without a rule id", () => {
    // A fallback id would put every unnamed rule on one shared lease holder.
    expect(() => scopeAutomationAdeActionArgs("mac_desktop", { laneId: "lane-1" }, "  "))
      .toThrow(/rule id/);
  });

});

describe("run values and test runs", () => {
  const builtInRule = (id: string, actions: any[], extra: Record<string, unknown> = {}) => normalizeRuntimeRule({
    id,
    name: id,
    enabled: true,
    mode: "review",
    triggers: [{ type: "git.commit" }],
    trigger: { type: "git.commit" },
    execution: { kind: "built-in", builtIn: { actions } },
    executor: { mode: "automation-bot" },
    reviewProfile: "quick",
    toolPalette: [],
    contextSources: [],
    guardrails: {},
    outputs: { disposition: "comment-only", createArtifact: true },
    verification: { verifyBeforePublish: false, mode: "intervention" },
    billingCode: `auto:${id}`,
    actions,
    ...extra,
  });

  function safeTestService(projectRoot: string, rule: any, options: { createGate?: Promise<void> } = {}) {
    const lanes = new Map<string, { id: string; name: string; branchRef: string; laneType: string }>();
    const deleted: string[] = [];
    const { db } = createInMemoryAdeDb();
    const service = createAutomationService({
      db: db as any,
      logger: createLogger(),
      projectId: "proj",
      projectRoot,
      laneService: {
        list: async () => [...lanes.values()],
        create: async (args: Record<string, unknown>) => {
          await options.createGate;
          const lane = { id: `lane-test-${lanes.size + 1}`, name: String(args.name), branchRef: String(args.branchName), laneType: "worktree" };
          lanes.set(lane.id, lane);
          return lane;
        },
        delete: async ({ laneId }: { laneId: string }) => {
          deleted.push(laneId);
          lanes.delete(laneId);
        },
        getLaneWorktreePath: () => projectRoot,
        getLaneBaseAndBranch: () => ({ baseRef: "main", branchRef: "main", worktreePath: projectRoot }),
      } as any,
      projectConfigService: { get: () => ({ trust: { sharedHash: "", localHash: "" }, effective: { automations: [rule], providerMode: "guest" } }) } as any,
    });
    return { service, lanes, deleted, db };
  }

  it.each([
    ["git push origin HEAD", "would-run"],
    ["git -C ../other push origin HEAD", "would-run"],
    ["cd src && git -c push.default=current push", "would-run"],
    ["gh -R owner/repo pr create --fill", "would-run"],
    ["npm publish", "would-run"],
    ["curl -X POST https://example.com/hook", "would-run"],
    ["git status --short && npm test", "runs"],
    ["echo push", "runs"],
  ])("a safe test plans `%s` as %s", async (command, effect) => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-safe-plan-"));
    const rule = builtInRule("plan-check", [{ type: "run-command", command, timeoutMs: 10_000 }]);
    const { service, lanes } = safeTestService(projectRoot, rule);
    try {
      const plan = await service.planTest({ id: rule.id, mode: "safe" });
      expect(plan.problems).toEqual([]);
      expect(plan.steps).toHaveLength(1);
      expect(plan.steps[0]!.effect).toBe(effect);
      // Planning makes nothing.
      expect(lanes.size).toBe(0);
    } finally {
      service.dispose();
    }
  });

  it("refuses a safe test and removes its lane when pushes from the lane cannot be blocked", async () => {
    // Not a git repo, so the push block cannot be written.
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-safe-noblock-"));
    const rule = builtInRule("noblock", [{ type: "run-command", command: "echo hi", timeoutMs: 10_000 }]);
    const { service, lanes, deleted } = safeTestService(projectRoot, rule);
    try {
      await expect(service.runTest({ id: rule.id, mode: "safe" })).rejects.toThrow(/Could not block pushes/);
      expect(deleted).toEqual(["lane-test-1"]);
      expect(lanes.size).toBe(0);
      expect(service.listRuns({ automationId: rule.id })).toEqual([]);
    } finally {
      service.dispose();
    }
  });

  it("holds concurrent agent tests to the hourly ceiling: the slot is taken before the lane await and given back when the test never starts", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-safe-race-"));
    const rule = builtInRule("race", [{ type: "run-command", command: "echo hi", timeoutMs: 10_000 }]);
    let openGate!: () => void;
    const createGate = new Promise<void>((resolve) => { openGate = resolve; });
    const { service, db } = safeTestService(projectRoot, rule, { createGate });
    const marksKey = `automations.event-runs.v1:proj:${rule.id}`;
    const marks = () => JSON.parse(db.get<{ value: string }>("select value from kv where key = ?", [marksKey])?.value ?? "[]") as unknown[];
    // One slot left in the hour.
    const now = Date.now();
    db.run("insert into kv(key, value) values (?, ?)", [
      marksKey,
      JSON.stringify(Array.from({ length: EVENT_RULE_DEFAULT_RUNS_PER_HOUR - 1 }, () => ({ at: now, entity: null }))),
    ]);
    const asAgent = () => service.runTest({ id: rule.id, mode: "safe", requestedBy: { by: "agent", chatSessionId: "other-chat" } });
    try {
      const first = asAgent();
      const firstSettled = first.catch((error: unknown) => error);
      // The first holds the last slot while its lane is being made.
      await vi.waitFor(() => expect(marks()).toHaveLength(EVENT_RULE_DEFAULT_RUNS_PER_HOUR));
      await expect(asAgent()).rejects.toThrow(/last hour/);
      openGate();
      // Not a git repo, so the test never starts, and its slot comes back.
      expect(String(await firstSettled)).toMatch(/Could not block pushes/);
      expect(marks()).toHaveLength(EVENT_RULE_DEFAULT_RUNS_PER_HOUR - 1);
    } finally {
      service.dispose();
    }
  });

});

describe("automation runaway guards", () => {
  const guardRule = (overrides: Record<string, unknown>) => normalizeRuntimeRule({
    enabled: true,
    mode: "review",
    executor: { mode: "automation-bot" },
    reviewProfile: "quick",
    toolPalette: ["repo"],
    contextSources: [],
    guardrails: {},
    outputs: { disposition: "comment-only", createArtifact: true },
    verification: { verifyBeforePublish: false, mode: "intervention" },
    billingCode: "auto:guard",
    actions: [],
    ...overrides,
  } as any);

  const createGuardService = (rule: ReturnType<typeof normalizeRuntimeRule>, extra: Record<string, unknown> = {}) => {
    const { db } = createInMemoryAdeDb();
    const service = createAutomationService({
      db: db as any,
      logger: createLogger(),
      projectId: "proj",
      projectRoot: "/tmp",
      laneService: {
        list: async () => [{ id: "lane-primary", laneType: "primary" }],
        getLaneWorktreePath: () => "/tmp",
        getLaneBaseAndBranch: () => ({ baseRef: "main", branchRef: "main", worktreePath: "/tmp" }),
      } as any,
      projectConfigService: {
        get: () => ({ trust: { sharedHash: "", localHash: "" }, effective: { automations: [rule], providerMode: "guest" } }),
      } as any,
      ...extra,
    });
    const runs = () => db.all<{ status: string; error_message: string | null }>(
      "select status, error_message from automation_runs order by started_at, rowid",
    );
    return { db, service, runs };
  };

  const prComment = (eventKey: string, prNumber: number) => ({
    source: "github-polling" as const,
    eventKey,
    triggerType: "github.pr_commented" as const,
    author: "octocat",
    repo: "acme/app",
    pr: { number: prNumber, title: "Fix", author: "someone", repo: "acme/app", headBranch: `fix-${prNumber}` },
  });

  it("does not answer its own echo on the PR it just worked on, and marks that event finished", async () => {
    const rule = guardRule({
      id: "pr-comment-rule",
      name: "Answer PR comments",
      triggers: [{ type: "github.pr_commented" }],
      trigger: { type: "github.pr_commented" },
      execution: { kind: "built-in", builtIn: { actions: [{ type: "predict-conflicts", condition: "false" }] } },
    });
    const { db, service, runs } = createGuardService(rule);
    try {
      await service.dispatchIngressTrigger(prComment("c-1", 7));
      await vi.waitFor(() => expect(runs()).toHaveLength(1));
      // The run's own comment (or any other) on the same PR right after it is its echo.
      const echo = await service.dispatchIngressTrigger(prComment("c-2", 7));
      expect(runs()).toHaveLength(1);
      expect(db.get<{ status: string }>("select status from automation_ingress_events where id = ?", [echo!.id])?.status)
        .toBe("ignored");
      // Another PR is not its echo.
      await service.dispatchIngressTrigger(prComment("c-3", 8));
      await vi.waitFor(() => expect(runs()).toHaveLength(2));
    } finally {
      service.dispose();
    }
  });

  it("caps an event rule with no retry limit per hour, and leaves the reason in run history", async () => {
    const rule = guardRule({
      id: "every-pr",
      name: "Every PR",
      triggers: [{ type: "github.pr_opened" }],
      trigger: { type: "github.pr_opened" },
      execution: { kind: "built-in", builtIn: { actions: [{ type: "predict-conflicts", condition: "false" }] } },
    });
    const { service, runs } = createGuardService(rule);
    try {
      for (let index = 1; index <= EVENT_RULE_DEFAULT_RUNS_PER_HOUR + 2; index += 1) {
        await service.dispatchIngressTrigger({
          source: "github-polling",
          eventKey: `open-${index}`,
          triggerType: "github.pr_opened",
          repo: "acme/app",
          pr: { number: index, title: `PR ${index}`, repo: "acme/app" },
        });
      }
      await vi.waitFor(() => {
        const all = runs();
        expect(all.filter((run) => run.status === "succeeded")).toHaveLength(EVENT_RULE_DEFAULT_RUNS_PER_HOUR);
        // One cancelled row per reason per hour, not one per skipped trigger.
        const cancelled = all.filter((run) => run.status === "cancelled");
        expect(cancelled).toHaveLength(1);
        expect(cancelled[0]?.error_message).toMatch(/last hour/);
      });
    } finally {
      service.dispose();
    }
  });

  it("skips a schedule fire while the rule's last run is still going instead of queueing a backlog", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-automation-busy-"));
    const db = await openFreshKvDb(path.join(tempRoot, "ade.db"), createLogger());
    db.run(
      "insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values (?, ?, ?, ?, ?, ?)",
      ["proj", "/tmp", "Test", "main", new Date().toISOString(), new Date().toISOString()],
    );
    let fire: ((scheduledAt?: Date | string) => void) | null = null;
    const cronScheduler = {
      validate: vi.fn(() => true),
      schedule: vi.fn((_expression: string, callback: (scheduledAt?: Date | string) => void) => {
        fire = callback;
        return { stop: vi.fn() };
      }),
    };
    const rule = guardRule({
      id: "every-five",
      name: "Every five minutes",
      triggers: [{ type: "schedule", cron: "*/5 * * * *" }],
      trigger: { type: "schedule", cron: "*/5 * * * *" },
      execution: { kind: "agent-session", session: {} },
      prompt: "Check things.",
    });
    let finishTurn: () => void = () => {};
    const agentChatService = {
      createSession: vi.fn(async () => ({ id: "slow-chat" })),
      runSessionTurn: vi.fn(() => new Promise((resolve) => {
        finishTurn = () => resolve({ outputText: "Done." });
      })),
    };
    const logger = createLogger();
    const info = vi.spyOn(logger, "info");
    const service = createAutomationService({
      db,
      logger,
      projectId: "proj",
      projectRoot: "/tmp",
      laneService: {
        list: async () => [{ id: "lane-primary", laneType: "primary" }],
        getLaneWorktreePath: () => "/tmp",
        getLaneBaseAndBranch: () => ({ baseRef: "main", branchRef: "main", worktreePath: "/tmp" }),
      } as any,
      projectConfigService: {
        get: () => ({ trust: { sharedHash: "", localHash: "" }, local: { automations: [rule] }, effective: { automations: [rule], providerMode: "guest" } }),
      } as any,
      agentChatService: agentChatService as any,
      cronScheduler,
    });
    const busySkips = () => info.mock.calls.filter(([event]) => event === "automations.schedule.skipped_busy").length;
    try {
      expect(fire).not.toBeNull();
      fire!(new Date("2026-07-30T13:00:00.000Z"));
      await vi.waitFor(() => expect(agentChatService.runSessionTurn).toHaveBeenCalledTimes(1));
      // Two more slots arrive while the first run is still in its turn.
      fire!(new Date("2026-07-30T13:05:00.000Z"));
      fire!(new Date("2026-07-30T13:10:00.000Z"));
      await vi.waitFor(() => expect(busySkips()).toBe(2));
      finishTurn();
      await vi.waitFor(() => expect(db.all("select id from automation_runs where status = 'succeeded'")).toHaveLength(1));
      expect(agentChatService.createSession).toHaveBeenCalledTimes(1);
      expect(db.all("select id from automation_runs")).toHaveLength(1);
    } finally {
      service.dispose();
      db.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("holds an agent's Run now to the own-chat check and the hourly ceiling, while a person's Run now stays unguarded", async () => {
    const rule = guardRule({
      id: "manual-rule",
      name: "Manual rule",
      triggers: [{ type: "manual" }],
      trigger: { type: "manual" },
      execution: { kind: "built-in", builtIn: { actions: [{ type: "predict-conflicts", condition: "false" }] } },
    });
    const { db, service, runs } = createGuardService(rule);
    try {
      // A run of the rule made chat-run; chat-grandchild descends from it.
      db.run("create table terminal_sessions(id text primary key, resume_metadata_json text)");
      db.run("insert into kv(key, value) values (?, ?)", [`automations.handoff-origin.v1:proj:chat-run`, rule.id]);
      db.run("insert into terminal_sessions(id, resume_metadata_json) values (?, ?)", ["chat-child", JSON.stringify({ orchestrationParentSessionId: "chat-run" })]);
      db.run("insert into terminal_sessions(id, resume_metadata_json) values (?, ?)", ["chat-grandchild", JSON.stringify({ launchedBySessionId: "chat-child" })]);
      const asAgent = (chatSessionId: string) => service.triggerManually({ id: rule.id, requestedBy: { by: "agent", chatSessionId } });
      const asPerson = () => service.triggerManually({ id: rule.id, requestedBy: { by: "person" } });

      await expect(asAgent("chat-grandchild")).rejects.toThrow(/own run's chat/);
      await expect(asPerson()).resolves.toMatchObject({ status: "succeeded" });

      for (let index = 0; index < EVENT_RULE_DEFAULT_RUNS_PER_HOUR; index += 1) {
        await asAgent("other-chat");
      }
      await expect(asAgent("other-chat")).rejects.toThrow(/last hour/);
      const personRun = await asPerson();
      expect(personRun).toMatchObject({ status: "succeeded" });
      expect(runs().filter((run) => run.status === "succeeded")).toHaveLength(EVENT_RULE_DEFAULT_RUNS_PER_HOUR + 2);
      expect(service.isTrustedAutomationRun(personRun.id)).toBe(true);
    } finally {
      service.dispose();
    }

    const agentRule = guardRule({
      id: "agent-saved-rule",
      name: "Agent saved rule",
      savedBy: "agent",
      triggers: [{ type: "manual" }],
      trigger: { type: "manual" },
      execution: { kind: "built-in", builtIn: { actions: [{ type: "predict-conflicts", condition: "false" }] } },
    });
    const agentSvc = createGuardService(agentRule);
    try {
      const run = await agentSvc.service.triggerManually({ id: agentRule.id, requestedBy: { by: "person" } });
      expect(agentSvc.service.isTrustedAutomationRun(run.id)).toBe(false);
    } finally {
      agentSvc.service.dispose();
    }
  });

  it("filters a comment rule on the comment's author, not the PR's", () => {
    const trigger = {
      triggerType: "github.pr_commented" as const,
      author: "daex-user",
      pr: { number: 3, title: "Fix", author: "teammate" },
    };
    expect(triggerMatches({ type: "github.pr_commented", authors: ["teammate"] }, trigger, undefined, undefined)).toBe(false);
    expect(triggerMatches({ type: "github.pr_commented", authors: ["daex-user"] }, trigger, undefined, undefined)).toBe(true);
  });
});
