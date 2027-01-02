/**
 * Which device actions are work the person picks a place for. A read, a stop
 * and a clean-up are not: an agent may always look at, and put away, what it
 * started somewhere else. An action added later counts as work.
 */
import type { DevicePickKind } from "../../../shared/devicePicks";

// These calls only inject input into a simulator. They still need an authorized
// target and the simulator's input lease. Keep launch, boot and batches out.
export const IOS_SIMULATOR_INPUT: ReadonlySet<string> = new Set([
  "tap", "tapElement", "longPress", "touch", "touchPath", "fillElement", "typeText",
  "pressButton", "pressKey", "drag", "swipe", "scroll", "scrollToElement",
]);

const READS_AND_STOPS = /^(?:get|list|find|stop|inspect|assert|wait|render(?:Ack|Complete)|share|deviceLease|expoPreviewSt)/;

const NOT_DEVICE_WORK: Readonly<Record<"ios_simulator" | "android_emulator" | "mac_desktop" | "app_control", ReadonlySet<string>>> = {
  ios_simulator: new Set([
    "plan", "claim", "attachToChatSession", "deviceList", "deviceStop", "deviceDetach", "deviceDelete", "deviceCleanup",
    "setAutoRecord", "runtimeList", "runtimeInstallCancel", "derivedDataList", "addDuoSkill", "resolvePreviewMatch",
    "expoSkillsSync", "expoCheckPhysicalCompat", "expoTunnelStart", "expoTunnelStop", "scaffoldStarter",
    "frame", "settle", "watchFrame", "screenshot", "captureProofBundle", "terminateApp", "uninstallApp",
    "recordStop", "recordList", "recordDelete", "recordingsTotalBytes", "clearLocation", "clearStatusBar",
    "shutdown", "closeDevice",
    // The person's own iPhone and the App Store each have their own question.
    "runOnPhysicalDevice", "release",
  ]),
  android_emulator: new Set([
    "releaseDevice", "setAutoRecord", "screenshot", "frame", "settle", "readLog", "captureProofBundle", "deviceCleanup",
    "recordStop", "recordList", "recordDelete", "terminateApp", "uninstallApp", "clearLocation", "clearStatusBar",
  ]),
  mac_desktop: new Set([
    "recheckPermissions", "releaseWindow", "quitApp", "observe", "screenshot", "watch", "watches", "unwatch", "settle", "returnControl",
  ]),
  app_control: new Set(["claim", "screenshot", "readTerminal", "observe", "agentWait", "settle", "windows", "captureProof"]),
};

/** True when `domain` is one of the device-work domains gated by the person's pick. */
export function isDevicePickDomain(domain: string): domain is keyof typeof NOT_DEVICE_WORK {
  return Object.hasOwn(NOT_DEVICE_WORK, domain);
}

/** `mac`: only when the call lands on a Mac; the same action on another computer is not Mac work. */
export function devicePickKindOfAction(domain: string, action: string, onMac: boolean): DevicePickKind | null {
  if (!isDevicePickDomain(domain)) return null;
  if (READS_AND_STOPS.test(action) || NOT_DEVICE_WORK[domain].has(action)) return null;
  if (domain === "ios_simulator") return "ios";
  if (domain === "android_emulator") return "android";
  return onMac ? "mac" : null;
}

/** The card's "why" for a command that gave none. */
export function devicePickReasonOfAction(action: string): string | null {
  if (/^run\w*Tests$/.test(action)) return "To run the tests.";
  if (/Preview/.test(action) && !action.startsWith("expo")) return "To draw the previews.";
  if (/^(?:launch|installApp|expoPreview|relaunchApp|open|start|deviceStart)/.test(action)) return "To run the app.";
  return null;
}
