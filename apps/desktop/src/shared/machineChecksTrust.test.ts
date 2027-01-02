import { describe, expect, it } from "vitest";
import {
  evaluatePeerAutoChecks,
  evaluateSavedPeerPick,
  readHydratedMachineChecksSetting,
  readMachineChecksSetting,
  type MachineHealthSnapshot,
} from "./machineChecksTrust";

const healthy: MachineHealthSnapshot = {
  at: Date.now(),
  memory: { level: "ok", reasons: [], availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 },
  cpu: { cores: 8, busyPercent: 10 },
  power: null, disk: null, builds: null, bootedSimulators: null,
};
const peer = {
  verifiedOwn: true, isCloud: false, hostIsCloud: false, ownRunner: false,
  machineName: "Studio", domain: "ios_simulator", kind: "ios",
  setting: { loaded: true, ...readMachineChecksSetting(undefined) },
  health: { status: "available", health: healthy },
} as const;

describe("automatic checks on another computer", () => {
  it("requires an explicit grant for the specific computer even with a legacy implicit true", async () => {
    const store = { get: (_scope: string, key: string) => key === "machine.checks-allowed.studio" ? { allowed: true } : undefined };
    const studio = await readHydratedMachineChecksSetting(store, "studio");
    const laptop = await readHydratedMachineChecksSetting(store, "laptop");
    expect(evaluatePeerAutoChecks({ ...peer, setting: studio }).allow).toBe(true);
    expect(laptop).toMatchObject({ loaded: true, allowed: false, explicit: false });
    for (const setting of [laptop, { ...laptop, allowed: true }]) {
      const decision = evaluatePeerAutoChecks({ ...peer, domain: "android_emulator", kind: "android", setting });
      expect(decision).toMatchObject({ allow: false, reason: "setting_unset", load: { status: "healthy" } });
      expect(decision.settingRevokedAtMs).toBeUndefined();
    }
  });

  it("requires verified ownership, hydrated settings and usable health for the chat approval path", () => {
    expect(evaluatePeerAutoChecks({ ...peer, verifiedOwn: false }).reason).toBe("not_eligible");
    expect(evaluatePeerAutoChecks({ ...peer, isCloud: true }).reason).toBe("not_eligible");
    expect(evaluatePeerAutoChecks({ ...peer, setting: { ...peer.setting, loaded: false } }).reason).toBe("setting_unloaded");
    expect(evaluatePeerAutoChecks({ ...peer, health: { status: "unavailable", reason: "timeout" } }).reason).toBe("health_unavailable");
    expect(evaluatePeerAutoChecks({ ...peer, health: { status: "unsupported" } }).reason).toBe("unsupported");
  });

  it("reserves load-only waiting and resumption for opted-in peers", () => {
    const health = { status: "available", health: { ...healthy, cpu: { cores: 8, busyPercent: 95 } } } as const;
    const unset = evaluatePeerAutoChecks({ ...peer, health });
    expect(unset).toMatchObject({ allow: false, reason: "setting_unset_busy", busy: true });
    const saved = { machineName: peer.machineName, savedAtMs: healthy.at - 600_000, nowMs: healthy.at };
    expect(evaluateSavedPeerPick({ ...saved, decision: unset }).waitForRoom).toBeFalsy();
    const granted = evaluatePeerAutoChecks({ ...peer, health, setting: { loaded: true, ...readMachineChecksSetting(true) } });
    expect(evaluateSavedPeerPick({ ...saved, decision: granted }).waitForRoom).toBe(true);
  });

  it("honors a newer revocation even during the immediate approval grace period", () => {
    const saved = { machineName: peer.machineName, savedAtMs: healthy.at - 1000, nowMs: healthy.at };
    expect(evaluateSavedPeerPick({ ...saved, decision: evaluatePeerAutoChecks(peer) }).reuse).toBe(true);
    const setting = { loaded: true, ...readMachineChecksSetting(false, new Date(healthy.at).toISOString()) };
    const revoked = evaluatePeerAutoChecks({ ...peer, setting });
    expect(revoked).toMatchObject({ allow: false, reason: "setting_off", settingRevokedAtMs: healthy.at });
    expect(evaluateSavedPeerPick({ ...saved, decision: revoked }).reuse).toBe(false);
  });
});
