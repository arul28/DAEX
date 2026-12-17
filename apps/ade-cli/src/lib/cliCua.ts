import { proofCallerRootArgs } from "./cliRequest";
import type { DeviceKind } from "../../../desktop/src/shared/types/deviceSources";

import {
  browserTargetLine, deviceNoticeLines, isRecord, formatAppControlAction, formatAppControlObservation, formatAppleAction,
  formatBrowserAction, formatBrowserObservation, formatIosSimSnapshot,
} from "../cliObservationFormat";
import { formatAndroidAction, formatAndroidElement, formatAndroidSnapshot } from "../cliAndroidFormat";
import { formatMacDesktopAction, formatMacDesktopObservation } from "../cliMacDesktopFormat";

export function parseCuaGoal(args: string[], literal: readonly string[] = []) {
  let maxSteps = 8;
  const limit = args.indexOf("--max-steps");
  if (limit >= 0) {
    const raw = args.splice(limit, 2)[1];
    if (!raw || !/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 32) return null;
    maxSteps = Number(raw);
  }
  const skip = args.indexOf("--no-replay");
  if (skip >= 0) args.splice(skip, 1);
  if (args.length + literal.length !== 1) return null;
  const goal = (literal[0] ?? args.shift())?.trim();
  if (!goal || (!literal.length && goal.startsWith("-")) || goal.length > 2000) return null;
  return { goal, maxSteps, noReplay: skip >= 0 };
}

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
  if (verb === "do") {
    const tab = rest.indexOf("--tab");
    if (tab >= 0 && surface !== "browser") return null;
    const tabId = tab >= 0 ? rest.splice(tab, 2)[1] : undefined;
    if (tab >= 0 && (!tabId || tabId.startsWith("-"))) return null;
    const goal = parseCuaGoal(rest);
    if (!goal) return null;
    const args = { ...claim, ...goal };
    switch (surface) {
      case "browser": return action(null, "built_in_browser", "do", { ...args, ...(tabId ? { tabId } : {}) });
      case "app-control": return action("app", "app_control", "do", args);
      case "screen": return action("screen", "mac_desktop", "do", args);
      case "apple": return action("ios", "ios_simulator", "do", { ...args, deviceUdid: null });
      case "android": return action("android", "android_emulator", "do", args);
      default: return null;
    }
  }
  const diff = (verb === "observe" || verb === "snapshot") && rest.at(-1) === "--diff";
  if (diff) rest.pop();
  let steps: unknown[] | null = null;
  if (verb === "batch" && rest.at(-2) === "--steps") {
    try {
      const parsed: unknown = JSON.parse(rest.at(-1)!);
      const allDrags = Array.isArray(parsed) && parsed.every((step) => isRecord(step) && step.action === "drag");
      if (!Array.isArray(parsed) || !parsed.length || parsed.length > 64 || (parsed.length > 32 && !allDrags)) return null;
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
    if (verb === "snapshot" && !rest.length) return mobile("getScreenSnapshot", diff ? { diff } : {});
    if (verb === "tap-element" && rest.length === 2 && (rest[0] === "--label" || rest[0] === "--ref" || rest[0] === "--identifier")
      && !rest[1]!.startsWith("-")) {
      return mobile("tapElement", { query: { [rest[0].slice(2)]: rest[1] } });
    }
    if (verb === "tap" && rest.length === 2 && rest.every((v) => /^\d{1,6}$/u.test(v))) {
      return mobile("tap", { x: Number(rest[0]), y: Number(rest[1]) });
    }
  }
  const parseSimpleWebVerb = (
    sub: string,
    tail: readonly string[],
    allowDirections: boolean,
  ): { verb: "fill" | "type" | "press" | "scroll" | "wait"; args: Record<string, unknown> } | null => {
    if (sub === "fill") {
      if (tail.length === 4 && tail[0] === "--handle" && !tail[1]!.startsWith("-") && tail[2] === "--value") {
        return { verb: "fill", args: { handle: tail[1], value: tail[3] } };
      }
      if (tail.length === 3 && tail[0] === "--handle" && !tail[1]!.startsWith("-") && !tail[2]!.startsWith("-")) {
        return { verb: "fill", args: { handle: tail[1], value: tail[2] } };
      }
      return null;
    }
    if (sub === "type") {
      if (tail.length === 2 && tail[0] === "--value") return { verb: "type", args: { text: tail[1] } };
      if (tail.length === 1 && !tail[0]!.startsWith("-")) return { verb: "type", args: { text: tail[0] } };
      return null;
    }
    if (sub === "press") {
      if (tail.length === 1 && !tail[0]!.startsWith("-")) return { verb: "press", args: { key: tail[0] } };
      if (tail.length === 2 && tail[0] === "--key" && !tail[1]!.startsWith("-")) return { verb: "press", args: { key: tail[1] } };
      if (tail.length === 3 && tail[0] === "--handle" && !tail[1]!.startsWith("-") && !tail[2]!.startsWith("-")) {
        return { verb: "press", args: { handle: tail[1], key: tail[2] } };
      }
      return null;
    }
    if (sub === "scroll" && tail.length === 2 && /^-?\d+(?:\.\d+)?$/.test(tail[1]!)) {
      const amount = Number(tail[1]);
      if (!Number.isFinite(amount) || amount === 0) return null;
      const flag = tail[0]!;
      if (flag === "--dy" || flag === "--delta-y") return { verb: "scroll", args: { deltaX: 0, deltaY: amount } };
      if (flag === "--dx" || flag === "--delta-x") return { verb: "scroll", args: { deltaX: amount, deltaY: 0 } };
      if (allowDirections) {
        if (flag === "--down") return { verb: "scroll", args: { deltaX: 0, deltaY: Math.abs(amount) } };
        if (flag === "--up") return { verb: "scroll", args: { deltaX: 0, deltaY: -Math.abs(amount) } };
        if (flag === "--right") return { verb: "scroll", args: { deltaX: Math.abs(amount), deltaY: 0 } };
        if (flag === "--left") return { verb: "scroll", args: { deltaX: -Math.abs(amount), deltaY: 0 } };
      }
      return null;
    }
    if (sub === "wait" && (tail.length === 2 || (tail.length === 4 && tail[2] === "--timeout-ms" && /^\d{1,7}$/.test(tail[3]!)))) {
      const map: Record<string, string> = {
        "--selector": "selector",
        "--text-match": "text",
        "--test-id": "testId",
        "--handle": "handle",
        "--url": "url",
        "--load-state": "loadState",
      };
      const key = map[tail[0]!];
      if (!key || tail[1]!.startsWith("-")) return null;
      return {
        verb: "wait",
        args: { [key]: tail[1], ...(tail.length === 4 ? { timeoutMs: Number(tail[3]) } : {}) },
      };
    }
    return null;
  };
  if (surface === "browser" && rest[0] === "--tab" && rest[1] && !rest[1].startsWith("-")) {
    const args = { ...claim, tabId: rest[1], includeScreenshot: false };
    if (steps && rest.length === 2) return action(null, "built_in_browser", "batch", { ...claim, tabId: rest[1], steps });
    if (verb === "observe" && rest.length === 2) return action(null, "built_in_browser", "observe", diff ? { ...args, diff } : args);
    if (verb === "click" && rest.length === 4 && rest[2] === "--handle" && !rest[3]!.startsWith("-")) {
      return action(null, "built_in_browser", "click", { ...args, handle: rest[3], button: null });
    }
    const simple = verb ? parseSimpleWebVerb(verb, rest.slice(2), true) : null;
    if (simple) {
      const methodMap = { fill: "fill", type: "typeText", press: "dispatchKey", scroll: "scroll", wait: "wait" } as const;
      return action(null, "built_in_browser", methodMap[simple.verb], { ...args, ...simple.args });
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
    if (!desktop && verb) {
      const simple = parseSimpleWebVerb(verb, rest, false);
      if (simple) {
        const methodMap = { fill: "agentFill", type: "agentType", press: "agentPress", scroll: "agentScroll", wait: "agentWait" } as const;
        return target(methodMap[simple.verb], { includeScreenshot: false, ...simple.args });
      }
    }
    if (desktop && verb === "click" && rest.length === 1 && /^(?:obs-[A-Za-z0-9_-]+:e:\d+|cua-[a-f0-9]+-\d+-\d+)$/.test(rest[0]!)) {
      return target("click", { handle: rest[0] });
    }
    if (desktop && verb === "click" && rest.length === 1 && !rest[0]!.startsWith("-")
      && !rest[0]!.startsWith("obs-") && !rest[0]!.includes(",") && !/^\d+$/.test(rest[0]!)) return target("click", { text: rest[0] });
  }
  return null;
}

export function formatLocalCuaText(plan: NonNullable<ReturnType<typeof localCuaCall>>, value: unknown): string {
  const { action } = plan.call;
  const body = () => {
    const changes = formatCuaChanges(value);
    if (changes != null) return changes;
    switch (plan.kind) {
      case "ios": return action === "getScreenSnapshot" ? formatIosSimSnapshot(value)
        : formatAppleAction(value, action === "tap" || action === "tapElement" ? "tap" : "type");
      case "android": return action === "getScreenSnapshot" ? formatAndroidSnapshot(value)
        : action === "tapElement" ? formatAndroidElement(value) : formatAndroidAction(value);
      case "screen": return action === "observe" ? formatMacDesktopObservation(value) : formatMacDesktopAction(value);
      case "app": return action === "observe" ? formatAppControlObservation(value) : formatAppControlAction(value);
      default: return action === "observe" ? formatBrowserObservation(value) : formatBrowserAction(value);
    }
  };
  return browserTargetLine(value) + body() + deviceNoticeLines(value).map((note) => "\nnote: " + note).join("") + "\n";
}

// Both CLI entry points render the same compact result. Keep full geometry
// and metadata in JSON, and keep the refs needed for the next action here.
export function formatCuaChanges(value: unknown): string | null {
  if (!isRecord(value)) return null;
  if (typeof value.steps === "number" && ["done", "blocked_safety", "escalate"].includes(String(value.status))) {
    const header = [value.status, value.reason, value.tier, `${value.steps} steps`, value.doNotReplay && "do not replay"].filter(Boolean).join(" · ");
    const detail = typeof value.detail === "string" && value.detail.trim()
      ? value.detail.trim()
      : typeof value.cause === "string" && value.cause.trim()
        ? value.cause.trim()
        : "";
    return detail ? `${header}\n${detail}` : header;
  }
  const diff = isRecord(value.observation) ? value.observation : value;
  if (typeof diff.frameHash !== "string" || !Array.isArray(diff.added)
      || !Array.isArray(diff.changed) || !Array.isArray(diff.removed)) return null;
  const brief = (v: unknown) => typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 100) : "";
  const effect = isRecord(value.effect) ? value.effect : {};
  const timing = isRecord(value.timing) ? value.timing : {};
  const lines = [
    [value.ok === false ? "Stopped" : value.ok === true ? "OK" : "Observed", value.outcome ?? effect.status,
      typeof value.completed === "number" && `${value.completed} completed`,
      value.stoppedAt && `stoppedAt ${value.stoppedAt}`, value.doNotReplay && "do not replay",
      typeof timing.durationMs === "number" && `${timing.durationMs}ms`].filter(Boolean).join(" · "),
    diff.cached === true && "Cached snapshot · use --fresh for a live read",
    brief(value.reason ?? effect.reason),
    Array.isArray(value.values) ? value.values.map(brief).join(" · ") : "",
    `generation ${diff.generation} · frame ${diff.frameHash} · unchanged: ${diff.unchanged}`,
  ];
  for (const dialog of Array.isArray(value.dialogs) ? value.dialogs : []) {
    lines.push("dialog " + brief(Array.isArray(dialog) ? dialog.join(" ") : isRecord(dialog) ? dialog.message : dialog));
  }
  const rows: string[] = [];
  for (const [mark, nodes] of [["~", diff.changed], ["+", diff.added]] as const) {
    for (const node of nodes.filter(isRecord)) {
      const label = brief(node.label || node.title || node.text || node.name || node.identifier);
      const content = brief(node.value);
      rows.push([mark, node.handle ?? node.ref, node.role ?? node.elementType, label,
        content !== label && content, node.focused && "focused", node.enabled === false && "disabled",
        typeof node.checked === "boolean" && (node.checked ? "checked" : "unchecked")].filter(Boolean).join(" "));
    }
  }
  for (const ref of diff.removed) rows.push("- " + brief(ref));
  lines.push(...rows.slice(0, 10));
  if (rows.length > 10) lines.push(`… ${rows.length - 10} more changes (observe for all controls)`);
  return lines.filter(Boolean).join("\n");
}
