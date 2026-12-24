import { describe, expect, it } from "vitest";
import {
  classifySimulatorForMemoryReclaim,
  INITIAL_SIMULATOR_RECLAIM_STATE,
  nextSimulatorReclaimStep,
  SIMULATOR_RECLAIM_AFTER_WARN_MS,
  SIMULATOR_RECLAIM_COOLDOWN_MS,
  SIMULATOR_RECLAIM_CRITICAL_COOLDOWN_MS,
  testRunWithUnknownDevice,
  type SimulatorReclaimContext,
  type SimulatorReclaimDevice,
} from "./simulatorMemoryReclaim";

const NOW = Date.parse("2026-12-23T20:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const UDID = "7615407B-2F0E-4C55-9D7B-0A1B2C3D4E5F";
const OTHER_UDID = "11111111-2222-3333-4444-555555555555";
const SIMULATOR_APP = "/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app/Contents/MacOS/Simulator";
const DEVICE_HUB_APP = "/Applications/Xcode.app/Contents/Applications/DeviceHub.app/Contents/MacOS/DeviceHub";
const OWN_PROCESSES = [
  `/Library/Developer/CoreSimulator/Volumes/iOS_22A/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 18.0.simruntime/Contents/Resources/RuntimeRoot/sbin/launchd_sim /Users/dev/Library/Developer/CoreSimulator/Devices/${UDID}/data/var/run/launchd_bootstrap.plist`,
  `/Users/dev/Library/Developer/CoreSimulator/Devices/${UDID}/data/Containers/Bundle/Application/AAAA/App.app/App`,
].join("\n");

const quiet: SimulatorReclaimDevice = {
  udid: UDID,
  name: "DAEX · Primary",
  state: "Booted",
  lastBootedAtMs: NOW - 5 * HOUR,
  adeOwned: true,
  busyHere: false,
  lastAdeActivityMs: NOW - 5 * HOUR,
  lastInstallChangeMs: 0,
};

function verdict(device: Partial<SimulatorReclaimDevice>, context: Partial<SimulatorReclaimContext> = {}) {
  return classifySimulatorForMemoryReclaim(
    { ...quiet, ...device },
    { nowMs: NOW, psOutput: OWN_PROCESSES, ...context },
  );
}

describe("testRunWithUnknownDevice", () => {
  it("ignores simulator-internal xctest, macOS host xctest, and xctest whose ancestor names a specific simulator", () => {
    const simInternalXctest =
      "/Library/Developer/CoreSimulator/Volumes/iOS_22A/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 18.0.simruntime/Contents/Resources/RuntimeRoot/usr/bin/xctest -XCTest All /tmp/AppTests.xctest";
    const macHostXctest =
      "/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/Library/Xcode/Agents/xctest /Volumes/Dev/Projects/ADE/apps/desktop/native/ADESimHelper/.build/arm64-apple-macosx/debug/ADESimHelperPackageTests.xctest";
    const ancestorLinkedXctest = [
      `100 1 /Library/Developer/CoreSimulator/Volumes/iOS_22A/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 18.0.simruntime/Contents/Resources/RuntimeRoot/sbin/launchd_sim /Users/dev/Library/Developer/CoreSimulator/Devices/${OTHER_UDID}/data/var/run/launchd_bootstrap.plist`,
      `101 100 /Applications/Xcode.app/Contents/Developer/Platforms/iPhoneSimulator.platform/Developer/Library/Xcode/Agents/xctest /tmp/AppTests.xctest`,
    ].join("\n");

    expect(testRunWithUnknownDevice(simInternalXctest)).toBe(false);
    expect(testRunWithUnknownDevice(macHostXctest)).toBe(false);
    expect(testRunWithUnknownDevice(ancestorLinkedXctest)).toBe(false);
    // An idle simulator beside a device-linked xctest is reclaimable, while the simulator owning that xctest stays protected.
    expect(verdict({}, { psOutput: `${OWN_PROCESSES}\n${ancestorLinkedXctest}` })).toEqual({ idle: true });
    expect(verdict({ udid: OTHER_UDID }, { psOutput: ancestorLinkedXctest })).toEqual({
      idle: false,
      reason: "tool_uses_device",
    });
  });

  it("still blocks all simulators for untargeted xcodebuild tests or unattributed simulator xctest even beside targeted runs", () => {
    expect(testRunWithUnknownDevice("xcodebuild test -scheme App")).toBe(true);
    expect(testRunWithUnknownDevice("xcodebuild test-without-building -scheme App")).toBe(true);
    expect(
      testRunWithUnknownDevice([
        `xcodebuild test -scheme App -destination id=${OTHER_UDID}`,
        "xcodebuild test -scheme OtherApp",
      ].join("\n")),
    ).toBe(true);
    // An unrelated simulator xctest whose parent does not identify its target device stays conservatively protected.
    expect(
      testRunWithUnknownDevice([
        `200 1 xcodebuild test -scheme App -destination platform=iOS Simulator,id=${OTHER_UDID}`,
        "300 1 /Applications/Xcode.app/Contents/Developer/Platforms/iPhoneSimulator.platform/Developer/Library/Xcode/Agents/xctest /tmp/OtherAppTests.xctest",
      ].join("\n")),
    ).toBe(true);
    expect(
      testRunWithUnknownDevice(
        "/Applications/Xcode.app/Contents/Developer/Platforms/iPhoneSimulator.platform/Developer/Library/Xcode/Agents/xctest /tmp/AppTests.xctest",
      ),
    ).toBe(true);
  });
});

describe("classifySimulatorForMemoryReclaim severity and protections", () => {
  it("uses a 5-minute idle threshold for ADE-owned devices under critical pressure while keeping 15 minutes for warn", () => {
    const usedEightMinAgo = { lastAdeActivityMs: NOW - 8 * MIN };
    const usedThreeMinAgo = { lastAdeActivityMs: NOW - 3 * MIN };

    expect(verdict(usedEightMinAgo)).toEqual({ idle: false, reason: "recent_use" });
    expect(verdict(usedEightMinAgo, { severity: "warn" })).toEqual({ idle: false, reason: "recent_use" });
    expect(verdict(usedEightMinAgo, { severity: "critical" })).toEqual({ idle: true });
    expect(verdict(usedThreeMinAgo, { severity: "critical" })).toEqual({ idle: false, reason: "recent_use" });
  });

  it("never relaxes active-use, Simulator.app, or foreign protections under critical severity", () => {
    expect(verdict({ busyHere: true }, { severity: "critical" })).toEqual({ idle: false, reason: "busy_here" });
    expect(verdict({}, { severity: "critical", psOutput: `xcodebuild test -destination id=${UDID}` })).toEqual({
      idle: false,
      reason: "tool_uses_device",
    });
    expect(verdict({}, { severity: "critical", psOutput: "xcrun simctl io booted recordVideo out.mov" })).toEqual({
      idle: false,
      reason: "tool_uses_booted_device",
    });
    expect(
      verdict({}, { severity: "critical", psOutput: SIMULATOR_APP, simulatorAppDeviceUdid: UDID.toLowerCase() }),
    ).toEqual({ idle: false, reason: "simulator_app_device" });
    expect(
      verdict({}, { severity: "critical", psOutput: DEVICE_HUB_APP, simulatorAppDeviceUdid: UDID.toLowerCase() }),
    ).toEqual({ idle: false, reason: "simulator_app_device" });
    expect(
      verdict({ lastAdeActivityMs: NOW - HOUR }, { severity: "critical", psOutput: SIMULATOR_APP, simulatorAppDeviceUdid: OTHER_UDID }),
    ).toEqual({ idle: false, reason: "simulator_app_recent_use" });
    expect(
      verdict({ adeOwned: false, lastAdeActivityMs: 0, lastBootedAtMs: NOW - HOUR }, { severity: "critical" }),
    ).toEqual({ idle: false, reason: "booted_recently" });
  });

  it("uses shorter critical cooldown without changing warn cadence", () => {
    const warned = nextSimulatorReclaimStep(INITIAL_SIMULATOR_RECLAIM_STATE, {
      nowMs: NOW,
      episodeId: "ep-1",
      breach: { kinds: ["swap"], severity: "warn" },
      simulatorMb: 8_000,
      totalMb: 36_864,
    });
    expect(warned.step).toBe("warn");

    // 5 min later: warn waits 10 min, critical reclaims immediately.
    expect(
      nextSimulatorReclaimStep(warned.state, {
        nowMs: NOW + 5 * MIN,
        episodeId: "ep-1",
        breach: { kinds: ["swap"], severity: "warn" },
        simulatorMb: 8_000,
        totalMb: 36_864,
      }).step,
    ).toBe("none");
    expect(
      nextSimulatorReclaimStep(warned.state, {
        nowMs: NOW + SIMULATOR_RECLAIM_AFTER_WARN_MS,
        episodeId: "ep-1",
        breach: { kinds: ["swap"], severity: "warn" },
        simulatorMb: 8_000,
        totalMb: 36_864,
      }).step,
    ).toBe("reclaim");

    const afterReclaim = { ...warned.state, reclaimedAtMs: NOW + 10 * MIN };
    expect(
      nextSimulatorReclaimStep(afterReclaim, {
        nowMs: afterReclaim.reclaimedAtMs + SIMULATOR_RECLAIM_CRITICAL_COOLDOWN_MS,
        episodeId: "ep-1",
        breach: { kinds: ["swap"], severity: "critical" },
        simulatorMb: 8_000,
        totalMb: 36_864,
      }).step,
    ).toBe("reclaim");
    expect(
      nextSimulatorReclaimStep(afterReclaim, {
        nowMs: afterReclaim.reclaimedAtMs + SIMULATOR_RECLAIM_CRITICAL_COOLDOWN_MS,
        episodeId: "ep-1",
        breach: { kinds: ["swap"], severity: "warn" },
        simulatorMb: 8_000,
        totalMb: 36_864,
      }).step,
    ).toBe("none");
    expect(
      nextSimulatorReclaimStep(afterReclaim, {
        nowMs: afterReclaim.reclaimedAtMs + SIMULATOR_RECLAIM_COOLDOWN_MS,
        episodeId: "ep-1",
        breach: { kinds: ["swap"], severity: "warn" },
        simulatorMb: 8_000,
        totalMb: 36_864,
      }).step,
    ).toBe("reclaim");
  });
});
