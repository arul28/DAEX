import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openKvDb } from "../../../../desktop/src/main/services/state/kvDb";
import { removeTestTree } from "../../test/filesystem";
import { createDeviceRegistryService, readOrCreateLocalDeviceId } from "./deviceRegistryService";

const roots: string[] = [];
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-device-registry-"));
  roots.push(root);
  return root;
}

describe("device registry identity guards", () => {
  afterEach(async () => {
    for (const root of roots.splice(0)) await removeTestTree(root);
    vi.clearAllMocks();
  });

  it("creates one UUID machine device id for callers sharing the resolved path", () => {
    const secrets = path.join(tempRoot(), "secrets");
    const deviceIdPath = path.join(secrets, "sync-device-id");
    const first = readOrCreateLocalDeviceId(deviceIdPath);
    const second = readOrCreateLocalDeviceId(deviceIdPath);

    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(second).toBe(first);
  });

  it("refreshes the local heartbeat on expiry or clock rollback and keeps the last known addresses", async () => {
    const root = tempRoot();
    const db = await openKvDb(path.join(root, ".ade", "ade.db"), logger as any);
    const start = Date.UTC(2030, 0, 1);
    const adapter = (address: string): os.NetworkInterfaceInfo => ({
      address, family: "IPv4", internal: false, netmask: "255.255.255.0", mac: "02:00:00:00:00:01", cidr: null,
    });
    const interfaces = vi.spyOn(os, "networkInterfaces");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(start);
      interfaces.mockReturnValue({ tailscale: [adapter("100.64.0.1")] });
      const registry = createDeviceRegistryService({
        db, logger: logger as any, projectRoot: root, localDeviceIdPath: path.join(root, "sync-device-id"),
      });
      const first = registry.ensureLocalDevice();
      expect(first.lastHost).toBe("100.64.0.1");
      vi.setSystemTime(start + 29_999);
      expect(registry.ensureLocalDevice().lastSeenAt).toBe(first.lastSeenAt);
      vi.setSystemTime(start + 30_000);
      expect(registry.ensureLocalDevice().lastSeenAt).toBe(new Date().toISOString());

      vi.setSystemTime(start);
      expect(registry.ensureLocalDevice().lastSeenAt).toBe(new Date().toISOString());
      vi.setSystemTime(start + 1_000);
      expect(registry.ensureLocalDevice().lastSeenAt).toBe(first.lastSeenAt);
      interfaces.mockReturnValue({ lan: [adapter("192.168.1.10")] });
      vi.setSystemTime(start + 6_000);
      const connected = registry.ensureLocalDevice();
      expect(connected.lastHost).toBe("192.168.1.10");
      interfaces.mockReturnValue({});
      vi.setSystemTime(start + 12_000);
      expect(registry.ensureLocalDevice()).toEqual(connected);
      expect(registry.touchLocalDevice({ lastPort: 9999 })).toMatchObject({
        lastPort: 9999, lastSeenAt: new Date().toISOString(),
      });
    } finally {
      interfaces.mockRestore();
      vi.useRealTimers();
      await db.close();
    }
  });

  it("refuses to persist a cluster brain that is absent from devices", async () => {
    const root = tempRoot();
    const db = await openKvDb(path.join(root, ".ade", "ade.db"), logger as any);
    try {
      const registry = createDeviceRegistryService({
        db,
        logger: logger as any,
        projectRoot: root,
        localDeviceIdPath: path.join(root, "machine-secrets", "sync-device-id"),
      });

      expect(() => registry.setClusterState({ brainDeviceId: "missing-device", brainEpoch: 9 }))
        .toThrow(/unregistered device/);
      expect(registry.getClusterState()).toBeNull();
      expect(logger.warn).toHaveBeenCalledWith("sync.cluster_state_brain_device_missing", expect.objectContaining({
        brainDeviceId: "missing-device",
      }));
    } finally {
      await db.close();
    }
  });
});
