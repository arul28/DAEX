import { proofCallerRootArgs } from "./cliRequest";
import type { DeviceKind } from "../../../desktop/src/shared/types/deviceSources";

import {
  browserTargetLine, deviceNoticeLines, formatAppControlAction, formatAppControlObservation, formatAppleAction,
  formatBrowserAction, formatBrowserObservation, formatIosSimSnapshot,
} from "../cliObservationFormat";
import { formatAndroidAction, formatAndroidElement, formatAndroidSnapshot } from "../cliAndroidFormat";
import { formatMacDesktopAction, formatMacDesktopObservation } from "../cliMacDesktopFormat";

// Only unambiguous, single-call, lane-local invocations. All other
// forms (including explicit device targets) use the complete CLI grammar.
export function localCuaCall(argv: readonly string[], laneId: string, chatSessionId: string) {
  const [surface, verb, ...rest] = argv;
  const text = rest.at(-1) === "--text";
  if (text || rest.at(-1) === "--json") rest.pop();
  if (rest.some((arg) => !arg.trim() || arg !== arg.trim() || arg === "help")) return null;
  const claim = { laneId, chatSessionId };
  const action = (kind: DeviceKind | null, domain: string, name: string, args: Record<string, unknown>) => ({
    kind, text, call: { ...(kind ? proofCallerRootArgs() : {}), domain, action: name, args },
  });
  const diff = (verb === "observe" || verb === "snapshot") && rest.at(-1) === "--diff";
  if (diff) rest.pop();
  let steps: unknown[] | null = null;
  if (verb === "batch" && rest.at(-2) === "--steps") {
    try {
      const parsed: unknown = JSON.parse(rest.at(-1)!);
      if (!Array.isArray(parsed) || !parsed.length || parsed.length > 32) return null;
      steps = parsed;
      rest.splice(-2);
    } catch {
      return null;
    }
  }
  if (surface === "apple" || surface === "android") {
    const apple = surface === "apple";
    const mobile = (name: string, args: Record<string, unknown>) =>
      action(apple ? "ios" : "android", apple ? "ios_simulator" : "android_emulator", name,
        { laneId, ...(apple ? { deviceUdid: null } : {}), ...args });
    if (steps && !rest.length) return mobile("batch", { steps });
    if (verb === "snapshot" && !rest.length) return mobile("getScreenSnapshot", diff ? { diff, ...(!apple ? { fresh: true } : {}) } : {});
    if (verb === "tap-element" && rest.length === 2 && (rest[0] === "--label" || rest[0] === "--ref" || rest[0] === "--identifier")
      && !rest[1]!.startsWith("-")) {
      return mobile("tapElement", { query: { [rest[0].slice(2)]: rest[1] } });
    }
    if (verb === "tap" && rest.length === 2 && rest.every((v) => /^\d{1,6}$/u.test(v))) {
      return mobile("tap", { x: Number(rest[0]), y: Number(rest[1]) });
    }
  }
  if (surface === "browser" && rest[0] === "--tab" && rest[1] && !rest[1].startsWith("-")) {
    const args = { ...claim, tabId: rest[1], includeScreenshot: false };
    if (steps && rest.length === 2) return action(null, "built_in_browser", "batch", { ...claim, tabId: rest[1], steps });
    if (verb === "observe" && rest.length === 2) return action(null, "built_in_browser", "observe", diff ? { ...args, diff } : args);
    if (verb === "click" && rest.length === 4 && rest[2] === "--handle" && !rest[3]!.startsWith("-")) {
      return action(null, "built_in_browser", "click", { ...args, handle: rest[3], button: null });
    }
  }
  if (surface === "app-control" || surface === "screen") {
    const desktop = surface === "screen";
    const target = (name: string, args: Record<string, unknown>) =>
      action(desktop ? "screen" : "app", desktop ? "mac_desktop" : "app_control", name, { ...claim, ...args });
    if (steps && !rest.length) return target("batch", { steps });
    if (verb === "observe" && !rest.length) return target("observe", { includeScreenshot: false, ...(diff ? { diff } : {}) });
    if (verb === "click" && rest.length === 2 && rest[0] === "--handle" && !rest[1]!.startsWith("-")) {
      return desktop ? target("click", { handle: rest[1] })
        : target("agentClick", { handle: rest[1], includeScreenshot: false, coordinateSpace: null, button: null });
    }
    if (desktop && verb === "click" && rest.length === 1 && /^(?:obs-[A-Za-z0-9_-]+:e:\d+|cua-[a-f0-9]+-\d+-\d+)$/.test(rest[0]!)) {
      return target("click", { handle: rest[0] });
    }
    if (desktop && verb === "click" && rest.length === 1 && !rest[0]!.startsWith("-")
      && !rest[0]!.startsWith("obs-") && !rest[0]!.includes(",")) return target("click", { text: rest[0] });
  }
  return null;
}

export function formatLocalCuaText(plan: NonNullable<ReturnType<typeof localCuaCall>>, value: unknown): string {
  const { action } = plan.call;
  if (action === "batch" || plan.call.args.diff === true
    || (value && typeof value === "object" && "observation" in value && value.observation
      && typeof value.observation === "object" && "added" in value.observation)) return JSON.stringify(value) + "\n";
  const body = () => {
    switch (plan.kind) {
      case "ios": return action === "getScreenSnapshot" ? formatIosSimSnapshot(value)
        : formatAppleAction(value, action === "tap" ? "tap" : "type");
      case "android": return action === "getScreenSnapshot" ? formatAndroidSnapshot(value)
        : action === "tapElement" ? formatAndroidElement(value) : formatAndroidAction(value);
      case "screen": return action === "observe" ? formatMacDesktopObservation(value) : formatMacDesktopAction(value);
      case "app": return action === "observe" ? formatAppControlObservation(value) : formatAppControlAction(value);
      default: return action === "observe" ? formatBrowserObservation(value) : formatBrowserAction(value);
    }
  };
  return browserTargetLine(value) + body() + deviceNoticeLines(value).map((note) => "\nnote: " + note).join("") + "\n";
}
