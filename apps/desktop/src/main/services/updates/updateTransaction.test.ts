import { describe, expect, it } from "vitest";

import {
  runUpdateTransaction,
  UPDATE_TRANSACTION_DATABASE_HEALTH_FAILURE_COPY,
  verifyRegisteredDatabasesHealth,
} from "./updateTransaction";

describe("runUpdateTransaction database open health", () => {
  it("fails the health step when the service answers ping but a registered project database failed migration", async () => {
    const result = await runUpdateTransaction({
      installedVersion: "1.2.142",
      expectedVersion: "1.2.142",
      reinstallService: async () => ({ ok: true, detail: "installed" }),
      restartService: async () => ({ ok: true, detail: "restarted" }),
      checkHealth: async () => ({
        ok: true,
        version: "1.2.142",
        detail: "Background service is running 1.2.142.",
        databases: [
          { label: "this computer's DAEX data", ok: true },
          { label: "payments-api", ok: false, error: "migration_incomplete: alter table failed" },
        ],
      }),
    });

    expect(result.ok).toBe(false);
    expect(result.failureMessage).toBe(UPDATE_TRANSACTION_DATABASE_HEALTH_FAILURE_COPY);
    const health = result.steps.find((step) => step.id === "health");
    expect(health?.status).toBe("failed");
    expect(health?.detail).toContain("payments-api");
    expect(health?.detail).toContain("migration_incomplete");
  });

  it("verifies existing registered databases through checkDatabases and skips missing ones", async () => {
    const probed: string[] = [];
    const checkDatabases = () =>
      verifyRegisteredDatabasesHealth({
        listDatabases: () => [
          { kind: "machine", label: "machine", dbPath: "/ade/ade.db" },
          { kind: "machine", label: "your DAEX Scouts", dbPath: "/ade/bots/state/.ade/ade.db" },
          { kind: "project", label: "broken-repo", dbPath: "/repos/broken/.ade/ade.db" },
          { kind: "project", label: "uninitialized", dbPath: "/repos/new/.ade/ade.db" },
        ],
        exists: (dbPath) => dbPath !== "/repos/new/.ade/ade.db",
        probeDatabase: async (database) => {
          probed.push(database.label);
          if (database.label === "broken-repo") {
            return { ok: false, error: "db_integrity" };
          }
          return { ok: true };
        },
      });

    const failed = await runUpdateTransaction({
      installedVersion: "1.2.142",
      expectedVersion: "1.2.142",
      reinstallService: async () => ({ ok: true }),
      restartService: async () => ({ ok: true }),
      checkHealth: async () => ({ ok: true, version: "1.2.142" }),
      checkDatabases,
    });

    expect(probed).toEqual(["machine", "your DAEX Scouts", "broken-repo"]);
    expect(failed.ok).toBe(false);
    expect(failed.failureMessage).toBe(UPDATE_TRANSACTION_DATABASE_HEALTH_FAILURE_COPY);
    expect(failed.steps.find((step) => step.id === "health")?.detail).toContain("broken-repo (db_integrity)");

    const passed = await runUpdateTransaction({
      installedVersion: "1.2.142",
      expectedVersion: "1.2.142",
      reinstallService: async () => ({ ok: true }),
      restartService: async () => ({ ok: true }),
      checkHealth: async () => ({ ok: true, version: "1.2.142" }),
      checkDatabases: () =>
        verifyRegisteredDatabasesHealth({
          listDatabases: () => [
            { kind: "machine", label: "machine", dbPath: "/ade/ade.db" },
            { kind: "machine", label: "your DAEX Scouts", dbPath: "/ade/bots/state/.ade/ade.db" },
          ],
          exists: () => true,
          probeDatabase: async () => ({ ok: true }),
        }),
    });

    expect(passed.ok).toBe(true);
    expect(passed.steps.find((step) => step.id === "health")?.detail).toContain("Verified 2 databases opened cleanly.");
  });
});
