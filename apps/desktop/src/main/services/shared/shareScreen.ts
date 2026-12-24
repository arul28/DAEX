/**
 * `daex machines share-screen on|off|status`: the permission for this
 * computer's own screen (`machineDesktopPhysicalConsent.ts`).
 *
 * `on` is for the person at the computer: the Mac helper shows the system's
 * Touch ID or password sheet, and only a yes there writes the permission. `off`
 * needs no one: ending access is always allowed, and it ends a live session.
 */
import { spawn } from "node:child_process";
import {
  clearPhysicalConsent,
  effectivePhysicalConsent,
  readPhysicalConsent,
  writePhysicalConsent,
} from "./machineDesktopPhysicalConsent";
import fs from "node:fs";
import { resolveMacDesktopDriverBinary, resolveWindowsDesktopDriverBinary } from "../native/nativeHelperPaths";

export function physicalDriverBinary(platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== "darwin" && platform !== "win32") return null;
  const binary = platform === "win32" ? resolveWindowsDesktopDriverBinary({ platform }) : resolveMacDesktopDriverBinary({ platform });
  return binary && fs.existsSync(binary) ? binary : null;
}

export type ShareScreenAction = "status" | "on" | "off";

export type ShareScreenResult = {
  ok: boolean;
  supported: boolean;
  sharing: "off" | "view" | "control";
  expiresAt: string | null;
  message: string;
};

export type ShareScreenDeps = {
  adeDir: string;
  binary?: () => string | null;
  /** An agent's chat runs this shell. */
  fromChat: boolean;
  signedInUserId?: () => string | null;
  now?: () => number;
  /** Asks the person at the computer. Anything but a clear yes is a no. */
  confirmOwner?: (binary: string, control: boolean) => Promise<{ ok: boolean; message: string | null }>;
};

const CONFIRM_TIMEOUT_MS = 150_000;

export async function confirmOwnerAtMac(binary: string, control: boolean): Promise<{ ok: boolean; message: string | null }> {
  return await new Promise((resolve) => {
    const child = spawn(binary, ["--physical-consent", ...(control ? ["--control"] : [])], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), CONFIRM_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { output += chunk; });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, message: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        const answer = JSON.parse(output.trim()) as Record<string, unknown>;
        resolve({
          ok: code === 0 && answer.physicalConsent === 1 && answer.ok === true && answer.control === control,
          message: typeof answer.message === "string" ? answer.message : null,
        });
      } catch {
        // A helper from before this mode prints nothing.
        resolve({ ok: false, message: "The Mac helper did not answer. Update DAEX on this Mac." });
      }
    });
  });
}

export async function runShareScreen(
  request: { action: ShareScreenAction; control: boolean; durationMs: number | null },
  deps: ShareScreenDeps,
): Promise<ShareScreenResult> {
  const now = deps.now ?? (() => Date.now());
  const binary = (deps.binary ?? physicalDriverBinary)();
  const state = (message?: string, ok = true): ShareScreenResult => {
    const consent = effectivePhysicalConsent(readPhysicalConsent(deps.adeDir, now()), deps.signedInUserId);
    const expiresAt = consent?.expiresAtMs ? new Date(consent.expiresAtMs).toISOString() : null;
    const until = expiresAt ? `until ${expiresAt}` : "until you turn it off";
    return {
      ok,
      supported: binary !== null,
      sharing: consent ? (consent.control ? "control" : "view") : "off",
      expiresAt,
      message: message ?? (consent
        ? `Your paired devices can ${consent.control ? "see and control" : "see"} this computer's screen ${until}.`
        : binary ? "This computer's screen is not shared." : "This computer has no compatible screen sharing helper."),
    };
  };
  if (request.action === "status") return state();
  if (request.action === "off") {
    const wasOn = clearPhysicalConsent(deps.adeDir);
    return state(wasOn ? "Screen sharing is off. A device that was watching is cut off now." : "Screen sharing was already off.");
  }
  if (!binary) return state(undefined, false);
  if (process.platform === "win32" && (deps.fromChat || !deps.confirmOwner)) {
    return state("Open DAEX on this PC and press Ctrl + Shift + F12 to enable screen sharing.", false);
  }
  if (deps.fromChat) {
    return state("Only a person at this computer can turn this on. Ask them to run it in Terminal on this Mac: daex machines share-screen on", false);
  }
  const answer = await (deps.confirmOwner ?? confirmOwnerAtMac)(binary, request.control);
  if (!answer.ok) return state(`Nothing changed. ${answer.message ?? "It was not confirmed."}`, false);
  writePhysicalConsent(deps.adeDir, {
    control: request.control,
    expiresAtMs: request.durationMs === null ? null : now() + request.durationMs,
  }, now());
  return state();
}
