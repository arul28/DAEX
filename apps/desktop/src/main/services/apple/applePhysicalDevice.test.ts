import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  autoSuffixExampleBundleId,
  classifyPhysicalDeviceError,
  discoverPhysicalDevices,
  loadPreferredPhysicalDevice,
  parseDevicectlListJson,
  runOnPhysicalDevice,
  savePreferredPhysicalDevice,
  selectPhysicalDevice,
  summarizePhysicalDeliveryReadiness,
  type ExecCommandFn,
} from "./applePhysicalDevice";

const tmpDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "daex-phys-iphone-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function sampleDevicectlList(devices: Array<Record<string, unknown>>) {
  return { result: { devices } };
}

function makeDeviceRecord(overrides: {
  udid: string;
  coreId?: string;
  name: string;
  osVersion?: string;
  transport?: string;
  pairingState?: string;
  developerModeStatus?: string;
  tunnelState?: string;
  ddiServicesAvailable?: boolean;
}) {
  return {
    identifier: overrides.coreId ?? `core-${overrides.udid}`,
    hardwareProperties: {
      udid: overrides.udid,
      platform: "iOS",
      reality: "physical",
      marketingName: "iPhone 17 Pro",
    },
    deviceProperties: {
      name: overrides.name,
      osVersionNumber: overrides.osVersion ?? "19.0",
      osBuildUpdate: "23A100",
      developerModeStatus: overrides.developerModeStatus ?? "enabled",
      ddiServicesAvailable: overrides.ddiServicesAvailable ?? true,
    },
    connectionProperties: {
      transportType: overrides.transport ?? "wired",
      pairingState: overrides.pairingState ?? "paired",
      tunnelState: overrides.tunnelState ?? "connected",
    },
  };
}

describe("applePhysicalDevice contract", () => {
  it("refuses safely on Windows/Linux without spawning xcrun", async () => {
    let spawned = false;
    const execCommand: ExecCommandFn = async () => {
      spawned = true;
      return { stdout: "", stderr: "" };
    };
    const res = await discoverPhysicalDevices({ platform: "win32", execCommand, stateDir: await makeTempDir() });
    expect(res.supported).toBe(false);
    expect(res.devices).toEqual([]);
    expect(res.reason).toContain("macOS");
    expect(spawned).toBe(false);
  });

  it("classifies every physical iPhone edge case cleanly in plain English", () => {
    expect(
      classifyPhysicalDeviceError({ stderr: "The operation couldn't be completed. Device is locked by passcode." }).code,
    ).toBe("device_locked");
    expect(
      classifyPhysicalDeviceError({ stderr: "The operation couldn't be completed. Device is locked by passcode." }).message,
    ).toBe("Unlock your iPhone to open the app.");

    expect(
      classifyPhysicalDeviceError({ stderr: "CoreDeviceError: Developer Mode is disabled on this device." }).code,
    ).toBe("developer_mode_off");
    expect(
      classifyPhysicalDeviceError({ stderr: "CoreDeviceError: Developer Mode is disabled on this device." }).message,
    ).toContain("Settings › Privacy & Security › Developer Mode");

    expect(
      classifyPhysicalDeviceError({ stderr: "Device is not paired. Tap Trust This Computer." }).code,
    ).toBe("untrusted_computer");

    const outdated = classifyPhysicalDeviceError({
      stderr: "Xcode needs to be updated. This Xcode does not support iOS 20.1.",
    });
    expect(outdated.code).toBe("xcode_device_support_outdated");
    expect(outdated.message).toBe("Update Xcode on this Mac to support iOS 20.1.");

    expect(
      classifyPhysicalDeviceError({ stderr: "Your development team has reached the maximum number of apps for free development profiles." }).code,
    ).toBe("free_apple_id_limit");

    expect(
      classifyPhysicalDeviceError({
        stderr: "CoreDevice tunnel timed out: no route to host",
        device: { name: "Arul's iPhone", osVersion: "19.0", connectionType: "localNetwork" },
      }).code,
    ).toBe("wifi_unreachable");
  });

  it("auto-suffixes com.example.* bundle IDs and leaves custom bundle IDs untouched", () => {
    const suffixed = autoSuffixExampleBundleId("com.example.demo", "user-1:udid-1");
    expect(suffixed.changed).toBe(true);
    expect(suffixed.bundleId).toMatch(/^com\.daex-dev\.u[0-9a-f]{8}\.demo$/);

    const custom = autoSuffixExampleBundleId("com.acme.wallet", "user-1:udid-1");
    expect(custom.changed).toBe(false);
    expect(custom.bundleId).toBe("com.acme.wallet");
  });

  it("requires disambiguation for multiple paired iPhones and remembers chosen UDID per user", async () => {
    const stateDir = await makeTempDir();
    const devices = parseDevicectlListJson(sampleDevicectlList([
      makeDeviceRecord({ udid: "00008140-AAA1", name: "Work iPhone", transport: "wired" }),
      makeDeviceRecord({ udid: "00008140-BBB2", name: "Personal iPhone", transport: "localNetwork" }),
    ]));

    // With no saved preference, generic "my-iphone" refuses with candidates.
    const ambiguous = selectPhysicalDevice({ devices, requested: "my-iphone", preferredUdid: null });
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) {
      expect(ambiguous.code).toBe("multiple_devices");
      expect(ambiguous.candidates).toHaveLength(2);
    }

    // Explicit pick selects the device and flags saving per user.
    const picked = selectPhysicalDevice({ devices, requested: "Personal iPhone", preferredUdid: null });
    expect(picked.ok).toBe(true);
    if (picked.ok) {
      expect(picked.device.udid).toBe("00008140-BBB2");
      expect(picked.shouldSavePreference).toBe(true);
      await savePreferredPhysicalDevice({ udid: picked.device.udid, name: picked.device.name }, { stateDir });
    }

    // Subsequent generic call resolves to the saved per-user UDID.
    const saved = await loadPreferredPhysicalDevice({ stateDir });
    expect(saved?.udid).toBe("00008140-BBB2");
    const resolved = selectPhysicalDevice({ devices, requested: "my-iphone", preferredUdid: saved?.udid });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.device.udid).toBe("00008140-BBB2");
    }
  });

  it("installs successfully and returns a single device_locked error without retrying when phone screen is locked", async () => {
    const stateDir = await makeTempDir();
    let launchAttempts = 0;

    const execCommand: ExecCommandFn = async (_file, args) => {
      const jsonIdx = args.indexOf("--json-output");
      const outPath = jsonIdx >= 0 ? args[jsonIdx + 1]! : null;
      if (args.includes("list") && args.includes("devices")) {
        if (outPath) {
          await fs.promises.writeFile(
            outPath,
            JSON.stringify(sampleDevicectlList([makeDeviceRecord({ udid: "00008140-LOCK", name: "Arul iPhone" })])),
          );
        }
        return { stdout: "", stderr: "" };
      }
      if (args.includes("install")) {
        if (outPath) {
          await fs.promises.writeFile(
            outPath,
            JSON.stringify({ result: { installedApplications: [{ bundleID: "dev.daex.demo" }] } }),
          );
        }
        return { stdout: "", stderr: "" };
      }
      if (args.includes("launch")) {
        launchAttempts += 1;
        const err = Object.assign(new Error("Device is locked"), {
          stderr: "FBSOpenApplicationServiceErrorDomain: Cannot launch because device is locked.",
        });
        throw err;
      }
      return { stdout: "", stderr: "" };
    };

    const result = await runOnPhysicalDevice(
      { target: "my-iphone", appPath: "/tmp/Demo.app", bundleId: "dev.daex.demo" },
      { platform: "darwin", stateDir, execCommand },
    );
    expect(result.ok).toBe(false);
    expect(result.installed).toBe(true);
    expect(result.launched).toBe(false);
    expect(result.errorCode).toBe("device_locked");
    expect(result.message).toBe("Unlock your iPhone to open the app.");
    expect(launchAttempts).toBe(1);
  });

  it("refuses ambiguous duplicate display names and prioritizes unique hardware IDs over display names", () => {
    const devices = parseDevicectlListJson(sampleDevicectlList([
      makeDeviceRecord({ udid: "00008140-DUP1", name: "Work iPhone", transport: "wired" }),
      makeDeviceRecord({ udid: "00008140-DUP2", name: "Work iPhone", transport: "localNetwork" }),
      makeDeviceRecord({ udid: "00008140-REAL", name: "00008140-DUP2", transport: "wired" }),
    ]));

    // Duplicate exact display name must fail with multiple_devices instead of silently picking the first.
    const dup = selectPhysicalDevice({ devices, requested: "Work iPhone", preferredUdid: null });
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.code).toBe("multiple_devices");
      expect(dup.candidates).toHaveLength(2);
    }

    // Requesting "00008140-DUP2" must match the device with that UDID, never the device named "00008140-DUP2".
    const byId = selectPhysicalDevice({ devices, requested: "00008140-DUP2", preferredUdid: null });
    expect(byId.ok).toBe(true);
    if (byId.ok) {
      expect(byId.device.udid).toBe("00008140-DUP2");
    }
  });

  it("refuses launching an unverified caller bundle ID when devicectl omits installedApplications", async () => {
    const stateDir = await makeTempDir();
    let launchCalls = 0;
    const execCommand: ExecCommandFn = async (_file, args) => {
      const jsonIdx = args.indexOf("--json-output");
      const outPath = jsonIdx >= 0 ? args[jsonIdx + 1]! : null;
      if (args.includes("list") && args.includes("devices")) {
        if (outPath) {
          await fs.promises.writeFile(
            outPath,
            JSON.stringify(sampleDevicectlList([makeDeviceRecord({ udid: "00008140-UNVER", name: "Arul iPhone" })])),
          );
        }
        return { stdout: "", stderr: "" };
      }
      if (args.includes("install")) {
        // Deliberately omit `installedApplications` JSON output.
        return { stdout: "", stderr: "" };
      }
      if (args.includes("launch")) {
        launchCalls += 1;
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    const result = await runOnPhysicalDevice(
      { target: "my-iphone", appPath: "/nonexistent/Unreadable.ipa", bundleId: "com.apple.Preferences" },
      { platform: "darwin", stateDir, execCommand },
    );
    expect(result.ok).toBe(false);
    expect(result.installed).toBe(true);
    expect(result.launched).toBe(false);
    expect(result.errorCode).toBe("launch_failed");
    expect(launchCalls).toBe(0);
  });
});

describe("physical delivery readiness (shared by status and plan)", () => {
  it("never counts a phone with no USB or Wi-Fi link as ready, and says how to connect it", () => {
    const paired = parseDevicectlListJson(sampleDevicectlList([
      makeDeviceRecord({ udid: "00008140-CCC3", name: "Desk iPhone", transport: "", tunnelState: "unavailable" }),
    ]));
    const summary = summarizePhysicalDeliveryReadiness({ supported: true, devices: paired, preferredUdid: null });
    expect(paired[0]?.connectionType).toBe("unknown");
    expect(paired[0]?.readiness).toBe("disconnected");
    expect(summary.state).toBe("needs_attention");
    expect(summary.readyDevices).toEqual([]);
    expect(summary.hint).toContain("Desk iPhone");

    const wired = parseDevicectlListJson(sampleDevicectlList([makeDeviceRecord({ udid: "00008140-DDD4", name: "Work iPhone" })]));
    expect(summarizePhysicalDeliveryReadiness({ supported: true, devices: [...paired, ...wired], preferredUdid: null }).state).toBe("ready");
    expect(summarizePhysicalDeliveryReadiness({ supported: false, reason: "macOS only", devices: [], preferredUdid: null }).state).toBe("unsupported");
  });
});
