import { describe, expect, it, vi } from "vitest";

import type { reportTrafficCopUpdateHealth } from "../../../shared/trafficCopClient";
import { collectLaunchHealthReports, createUpdateHealthReporter, type SentKeysStore } from "./updateHealthReporter";

function memoryStore(): SentKeysStore & { keys: string[] } {
  const store = {
    keys: [] as string[],
    read: () => store.keys,
    write: (keys: readonly string[]) => {
      store.keys = [...keys];
    },
  };
  return store;
}

const SIGNED_IN = { accessToken: "token", machineKey: "machine-key" };
const healthy = { version: "1.2.170-beta.1", track: "beta" as const, outcome: "healthy" as const };

describe("updateHealthReporter", () => {
  it("sends each (version, outcome) once across restarts, and skips signed-out or failed sends without marking them", async () => {
    const store = memoryStore();
    const send = vi.fn<Parameters<typeof reportTrafficCopUpdateHealth>, ReturnType<typeof reportTrafficCopUpdateHealth>>();
    const captureRefusal = vi.fn();
    let auth: { accessToken: string | null; machineKey: string | null } | null = null;
    const make = () => createUpdateHealthReporter({ store, getBaseUrl: () => "https://account.example", getAuth: async () => auth, send, captureRefusal });

    // Signed out: nothing sent, nothing remembered.
    expect(await make().report(healthy)).toBe("skipped");
    auth = { accessToken: "token", machineKey: null };
    expect(await make().report(healthy)).toBe("skipped");
    expect(send).not.toHaveBeenCalled();

    // Offline / a 5xx: never throws, and the next launch tries again.
    auth = SIGNED_IN;
    send.mockRejectedValueOnce(new Error("The operation was aborted due to timeout"));
    expect(await make().report(healthy)).toBe("failed");
    send.mockResolvedValueOnce({ ok: false, status: 503 });
    expect(await make().report(healthy)).toBe("failed");
    expect(store.keys).toEqual([]);

    // A server refusal (403 machine_not_registered) is a Sentry warning, once per status and outcome per launch.
    const reporter = make();
    send.mockResolvedValue({ ok: false, status: 403 });
    expect(await reporter.report(healthy)).toBe("failed");
    expect(await reporter.report(healthy)).toBe("failed");
    expect(captureRefusal).toHaveBeenCalledTimes(2);
    expect(captureRefusal.mock.calls[1]?.[1]).toMatchObject({
      level: "warning",
      fingerprint: ["auto_update", "health_report_refused", "403"],
      tags: { area: "auto_update", http_status: "403", outcome: "healthy" },
    });
    expect(store.keys).toEqual([]);

    // Sent once; a restart (a new reporter on the same store) does not send it again.
    send.mockResolvedValue({ ok: true, status: 200 });
    expect(await make().report(healthy)).toBe("sent");
    expect(await make().report(healthy)).toBe("duplicate");
    expect(await make().report({ ...healthy, version: "v1.2.170-beta.1" })).toBe("duplicate");
    expect(send).toHaveBeenCalledTimes(5);
    expect(send.mock.calls[4]?.[0]).toMatchObject({ accessToken: "token", machineKey: "machine-key" });

    // A different outcome for the same version is its own send.
    expect(await make().report({ ...healthy, outcome: "rolled_back", failureReason: "crash_loop" })).toBe("sent");
    expect(await make().report({ ...healthy, outcome: "rolled_back", failureReason: "crash_loop" })).toBe("duplicate");
  });

  it("reports a failed post-update transaction, recent crash rollbacks and an install that did not land", () => {
    const now = Date.UTC(2026, 11, 12);
    const reports = collectLaunchHealthReports({
      runningVersion: "1.2.170-beta.2",
      shellVersion: "1.2.169-beta.1",
      layerApplied: true,
      transaction: { ok: false, version: "1.2.170-beta.2", failureMessage: "x", steps: [{ id: "restart", status: "failed", detail: "/Users/a" }] },
      lastInstallFailed: { targetVersion: "1.2.171-beta.1" },
      quarantined: [
        { version: "1.2.170-beta.1", quarantinedAtMs: now - 60_000 },
        { version: "1.2.160-beta.1", quarantinedAtMs: now - 40 * 24 * 60 * 60_000 },
        { version: "1.2.169-beta.1#layer-abc", quarantinedAtMs: now - 60_000 },
      ],
      now,
    });
    expect(reports).toEqual([
      { version: "1.2.170-beta.1", track: "beta", outcome: "rolled_back", updateKind: "full", failureReason: "crash_loop", shellVersion: "1.2.169-beta.1" },
      { version: "1.2.171-beta.1", track: "beta", outcome: "failed", updateKind: "full", failureReason: "install_not_landed", shellVersion: "1.2.169-beta.1" },
      { version: "1.2.170-beta.2", track: "beta", outcome: "failed", updateKind: "layer_fast", failureReason: "transaction_restart", shellVersion: "1.2.169-beta.1" },
    ]);
  });
});
