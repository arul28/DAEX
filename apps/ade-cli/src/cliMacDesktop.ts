/**
 * `ade screen` (also `ade mac-desktop`, `ade windows-desktop`): the plan
 * builder. The text formatters and the error hints are in
 * `cliMacDesktopFormat.ts`.
 *
 * cli.ts keeps the dispatch case and the output switch. The argv primitives
 * still live there, so this module imports them back. That import cycle is
 * safe under the same rule as launchArgs.ts:
 *
 *   NEITHER FILE MAY USE THE OTHER'S IMPORTS AS A VALUE AT MODULE SCOPE.
 *
 * Every value use of those imports happens inside a function body. Type
 * annotations are erased and are fine at module scope. The flag list is
 * local, so it can be built at module scope.
 */
import path from "node:path";
import {
  MAC_DESKTOP_PROOF_BACKEND_NAME,
  MAC_DESKTOP_RESOLUTION_PRESETS,
} from "../../desktop/src/shared/types/macDesktop";
import { parseDragPath } from "./lib/cliDragPath";
import {
  CliToolError,
  CliUsageError,
  HELP_BY_COMMAND,
  actionStep,
  asString,
  collectGenericObjectArgs,
  firstStandalonePositional,
  isRecord,
  listActionsStep,
  proofCallerRootArgs,
  readFlag,
  readCuaSteps,
  readCuaGoal,
  batchExitCode,
  readNumberOption,
  readProofOwnerBase,
  readToolClaimArgs,
  readValue,
  requireTypedText,
  requireValue,
  takeArgsAfterTerminator,
  unwrapActionEnvelope,
  workToolShowPlan,
  type CliPlan,
  type FormatterId,
  type JsonObject,
  type ToolClaimArgs,
  type ValueCarrierFlags,
} from "./cli";
import { recordingStopLeftNoFile } from "./cliMacDesktopFormat";
import { localRuntimeActionTimeoutMs } from "../../desktop/src/main/services/localRuntime/localRuntimeTimeoutPolicy";
import { BRAND } from "../../desktop/src/shared/brand";

/* ──────────────────────────────────────────────────────────────────────────
   MAC DESKTOP — `ade desktop`.

   One private macOS screen per lane: observe it, act on it by handle, and file
   proof from it. The grammar is `ade browser`'s, not `ade ios-sim`'s, because
   the unit of work is the same one — observe, act by handle, re-observe — and
   because `--text "<t>"` has to mean "the element whose text reads this" here
   the way it does there.
   ────────────────────────────────────────────────────────────────────────── */

/**
 * `ade desktop`'s own value-carrying flags.
 *
 * A local table for the same reason `ade browser` has one: `--text` carries a
 * value here (the element to act on) and must NOT become a CLI-wide carrier,
 * or `ade session show --text s1` silently reads the ambient session instead
 * of "s1". Only flags read with `readValue`/`readNumberOption` belong here;
 * a boolean read with `readFlag` (`--real`, `--map`, `--clear`, `--right`,
 * `--double`, `--cmd`, `--shift`, `--option`, `--control`) must stay out, or
 * the next positional is swallowed as its value.
 */
export const MAC_DESKTOP_VALUE_FLAGS: readonly string[] = [
  "--amount",
  "--app",
  "--app-bundle",
  "--arg",
  "--arg-json",
  "--branch",
  "--budget-ms",
  "--caption",
  "--chat-session",
  "--chat-session-id",
  "--commit",
  "--commit-sha",
  "--cooldown-ms",
  "--count",
  "--debounce-ms",
  "--desc",
  "--description",
  "--direction",
  "--duration",
  "--duration-ms",
  "--end",
  "--for",
  "--fps",
  "--from",
  "--from-x",
  "--from-y",
  "--goal",
  "--gone",
  "--handle",
  "--hidden",
  "--input",
  "--input-json",
  "--input-text",
  "--interval-ms",
  "--json-input",
  "--key",
  "--label",
  "--lane",
  "--lane-id",
  "--limit",
  "--lines",
  "--machine",
  "--max-fires",
  "--max-seconds",
  "--max-steps",
  "--name",
  "--out",
  "--out-path",
  "--output",
  "--owner",
  "--owner-id",
  "--owner-kind",
  "--path",
  "--pattern",
  "--pr",
  "--pr-url",
  "--quiet-ms",
  "--reason",
  "--region",
  "--require-settled-ms",
  "--resolution",
  "--run-id",
  "--seat",
  "--seat-mode",
  "--session",
  "--session-id",
  "--set",
  "--set-json",
  "--size",
  "--start",
  "--steps",
  "--steps-json",
  "--target",
  "--text",
  "--timeout",
  "--timeout-ms",
  "--title",
  "--to",
  "--to-x",
  "--to-y",
  "--ttl-ms",
  "--value",
  "--watch-id",
  "--window",
  "--window-id",
  "--window-title",
  "--x",
  "--y",
];

export const MAC_DESKTOP_VALUE_CARRIER_FLAGS: ValueCarrierFlags = new Set(MAC_DESKTOP_VALUE_FLAGS);

const COORD_PAIR_PATTERN = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*,\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))$/;

/**
 * Collects standalone positional tokens while preserving negative `x,y`
 * coordinate pairs (e.g. `-120,400` on displays placed left of the primary)
 * that a generic `-`-prefixed flag filter would otherwise drop (O-07).
 */
function macDesktopStandalonePositionals(rest: string[], valueFlags: ValueCarrierFlags): string[] {
  const out: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    if (token === "--") {
      out.push(...rest.slice(i + 1));
      break;
    }
    if (COORD_PAIR_PATTERN.test(token)) {
      out.push(token);
      continue;
    }
    if (token.startsWith("-")) {
      if (!token.includes("=") && valueFlags.has(token)) i += 1;
      continue;
    }
    out.push(token);
  }
  return out;
}

/** Parses `--path "x1,y1;x2,y2;..."` or a JSON array of `{x, y}` points (O-10). */
function parseDragPathOption(raw: string, local: boolean): Array<JsonObject> {
  return parseDragPath(raw, "screen drag", (msg) => new CliUsageError(msg))
    .map((pt) => withLocalPoint({ x: pt.x, y: pt.y }, pt.local ?? local));
}

/** `handle` / `x,y` / bare text, as the service's target trio. */
function macDesktopTargetFromToken(token: string | null): JsonObject {
  if (!token) return {};
  if (isMacDesktopHandleToken(token)) return { handle: token };
  const point = token.match(COORD_PAIR_PATTERN);
  if (point) return { x: Number(point[1]), y: Number(point[2]) };
  return { text: token };
}

/** The `getStatus` reply a pre-read step got, unwrapped. */
function macDesktopStatusOf(value: unknown): JsonObject {
  const status = unwrapActionEnvelope(value);
  return isRecord(status) ? status : {};
}

/**
 * Refuses a flag the brain does not list in `capabilities`.
 *
 * An older brain drops an argument it does not know without an error, and the
 * command then does something else than asked. Refusing says so instead.
 */
export function requireMacDesktopBrainCapability(
  statusValue: unknown,
  capability: string,
  flag: string,
  consequence: string,
): void {
  const capabilities = macDesktopStatusOf(statusValue).capabilities;
  if (Array.isArray(capabilities) && capabilities.includes(capability)) return;
  throw new CliToolError(
    `The ${BRAND.NAME} brain this command reached is older than this daex and does not support ${flag}; it would ignore it, so ${consequence}. Update ${BRAND.NAME} (or run \`daex brain update\` for a standalone brain), or leave out ${flag}.`,
    { capability, flag },
  );
}

/**
 * Readies a payload with `--local` (display-local) points for the brain that
 * answered the `getStatus` read.
 *
 * The brain is the converter: one that lists `target.local` gets the payload
 * as it is, `local: true` and all, and adds its lane display's origin itself.
 * An older brain does not know `local` and would read the point as global and
 * act somewhere else (with `--real`, on the user's own screen), so for it the
 * points are moved to global here, with the origin from that status, and the
 * marker is dropped.
 */
export function globalizeMacDesktopLocalPoints(
  payload: JsonObject,
  statusValue: unknown,
  trustedCapability: string | null = "target.local",
): JsonObject {
  const status = macDesktopStatusOf(statusValue);
  if (trustedCapability && Array.isArray(status.capabilities) && status.capabilities.includes(trustedCapability)) {
    return payload;
  }
  const display = status.display;
  const origin = isRecord(display) && isRecord(display.origin) ? display.origin : null;
  const ox = typeof origin?.x === "number" ? origin.x : null;
  const oy = typeof origin?.y === "number" ? origin.y : null;
  if (ox == null || oy == null) {
    throw new CliToolError(
      "--local needs the lane display's position, and this lane has no display (or the brain did not report one). Start it first (daex screen start --text), or pass global points without --local.",
      { flag: "--local" },
    );
  }
  const shift = (target: unknown): unknown => {
    if (!isRecord(target) || target.local !== true) return target;
    const { local: _local, ...rest } = target;
    return typeof rest.x === "number" && typeof rest.y === "number"
      ? { ...rest, x: rest.x + ox, y: rest.y + oy }
      : rest;
  };
  const shifted = shift(payload) as JsonObject;
  const shiftedPath = Array.isArray(shifted.path)
    ? shifted.path.map((entry) => shift(entry))
    : undefined;
  return {
    ...shifted,
    ...(isRecord(shifted.from) ? { from: shift(shifted.from) } : {}),
    ...(isRecord(shifted.to) ? { to: shift(shifted.to) } : {}),
    ...(shiftedPath ? { path: shiftedPath } : {}),
  };
}

/** Marks a point target as display-local; a handle or text target is unchanged. */
function withLocalPoint(target: JsonObject, local: boolean): JsonObject {
  return local && typeof target.x === "number" && typeof target.y === "number"
    ? { ...target, local: true }
    : target;
}

function isMacDesktopHandleToken(value: string): boolean {
  return /^cua-[a-f0-9]+-\d+-\d+$/.test(value) || /^obs-[A-Za-z0-9_-]+:e:\d+$/.test(value);
}

/**
 * `--socket` is a GLOBAL flag, and only the global prefix parses it.
 *
 * `ade mac-desktop observe --socket /tmp/other.sock` therefore reaches here as
 * an ordinary subcommand argument, is ignored, and the command silently runs
 * against the DEFAULT brain — a wrong answer that looks like a right one. The
 * guard cannot fix the placement (the socket is chosen before the plan is
 * built) but it can refuse to be silent about it.
 */
export function macDesktopSocketPlacementWarning(args: string[]): string | null {
  return args.some((token) => token === "--socket" || token.startsWith("--socket="))
    ? "Note: put --socket before the subcommand"
    : null;
}

/**
 * The client timeout floor for an action that waits on a card in the chat: the
 * brain's own budget for it plus a margin, so the brain always answers
 * (granted, declined, or withdrawn unanswered) before the client gives up.
 */
export function macDesktopInteractiveClientFloorMs(action: "requestInputLease" | "requestSharedDesktop"): number {
  return localRuntimeActionTimeoutMs("mac_desktop", action) + 15_000;
}

/** Whether a `requestInputLease` result is a grant (or a screen that needs none). */
export function macDesktopLeaseGranted(result: unknown): boolean {
  const value = unwrapActionEnvelope(result);
  return isRecord(value) && (value.granted === true || value.notRequired === true);
}

export function buildMacDesktopPlan(args: string[], target: { remote?: boolean } = {}): CliPlan {
  const socketWarning = macDesktopSocketPlacementWarning(args);
  if (socketWarning) process.stderr.write(`${socketWarning}\n`);
  const tail = takeArgsAfterTerminator(args, MAC_DESKTOP_VALUE_CARRIER_FLAGS) ?? [];
  const positionals = (rest: string[]): string[] => [
    ...macDesktopStandalonePositionals(rest, MAC_DESKTOP_VALUE_CARRIER_FLAGS),
    ...tail,
  ];
  const sub =
    firstStandalonePositional(args, MAC_DESKTOP_VALUE_CARRIER_FLAGS) ?? tail.shift() ?? "status";
  // One host-neutral help for the `ade screen` family (the plan builder is
  // reached by `screen`, `mac-desktop` and `windows-desktop` alike, and the
  // primary has already been spliced out of `args`).
  if (sub === "help") return { kind: "help", text: HELP_BY_COMMAND["screen"]! };
  if (sub === "actions")
    return {
      kind: "execute",
      label: "screen actions",
      steps: [listActionsStep("actions", "mac_desktop")],
    };

  // Every subcommand is lane-scoped: a display belongs to a lane, not to a
  // chat, so `--lane` (or `ADE_LANE_ID`) is the one argument they all share.
  // With neither, the lane comes from where this shell stands: every call
  // carries `callerRoot`, and the runtime binds a call with no chat identity
  // made from inside a lane worktree to that lane (an OpenCode agent's shell
  // has no ADE_LANE_ID). Anywhere else the runtime refuses and asks for --lane.
  const rawExplicitLane = readValue(args, ["--lane", "--lane-id"]);
  const explicitLane = asString(rawExplicitLane);
  const baseClaimArgs = readToolClaimArgs(args);
  const claimArgs: ToolClaimArgs = rawExplicitLane !== null
    ? {
        ...(baseClaimArgs.chatSessionId ? { chatSessionId: baseClaimArgs.chatSessionId } : {}),
        ...(explicitLane ? { laneId: explicitLane } : {}),
      }
    : baseClaimArgs;
  const resolveOutPath = (rawOut: string | null): string | null => {
    if (!rawOut) return null;
    if (target.remote || explicitLane) return rawOut;
    return path.resolve(process.cwd(), rawOut);
  };
  const diff = ["click", "tap", "press", "key", "type", "observe", "snapshot"].includes(sub) && readFlag(args, ["--diff"]);
  const callerRootArgs = proofCallerRootArgs();
  const laneClaim = (): JsonObject => ({ ...claimArgs, ...(diff ? { diff } : {}) });
  const macDesktopStep = (key: string, method: string, payload: JsonObject) =>
    actionStep(key, "mac_desktop", method, payload, callerRootArgs);
  // Read ONCE and memoized: `readNumberOption` splices the flag out of argv,
  // so the second call in `windowId() == null ? {} : { windowId: windowId() }`
  // would answer null and drop the window the caller named.
  let windowIdRead = false;
  let windowIdValue: number | null = null;
  const windowId = (): number | null => {
    if (!windowIdRead) {
      windowIdValue = readNumberOption(args, ["--window", "--window-id"]) ?? null;
      windowIdRead = true;
    }
    return windowIdValue;
  };
  // `--local`: the point is display-local (0,0 is the lane display's top-left,
  // as in the screenshot), not global. The brain adds the display's origin;
  // for a brain too old to, `globalizeMacDesktopLocalPoints` does it here.
  const localPoints = (): boolean => readFlag(args, ["--local", "--display-local"]);
  const realMode = (): JsonObject =>
    readFlag(args, ["--real", "--cg-event", "--pointer"]) ? { mode: "real" } : {};
  const modifiers = (): JsonObject => {
    const pressed = [
      ...(readFlag(args, ["--cmd", "--command-key", "--meta"]) ? ["cmd"] : []),
      ...(readFlag(args, ["--shift"]) ? ["shift"] : []),
      // `--alt`/`--opt`, never `--option`: `ade browser` reads `--option` as a
      // VALUE flag (the <select> option to pick), and a flag that is a value
      // in one family and a boolean in another swallows the next positional.
      ...(readFlag(args, ["--alt", "--opt"]) ? ["option"] : []),
      ...(readFlag(args, ["--control", "--ctrl"]) ? ["control"] : []),
      // The Windows key or Linux Super. A Mac host refuses it.
      ...(readFlag(args, ["--win", "--windows-key", "--super"]) ? ["win"] : []),
    ];
    return pressed.length ? { modifiers: pressed } : {};
  };
  /**
   * `desktopAction`, after a `getStatus` read of the lane: `adjust` builds the
   * final arguments from that status (the display origin for `--local`, the
   * brain's capabilities for a flag an older brain would drop), or throws.
   */
  const desktopActionAfterStatus = (
    label: string,
    method: string,
    payload: JsonObject,
    formatter: FormatterId | undefined,
    adjust: (payload: JsonObject, status: unknown) => JsonObject,
    exitCodeFromResult?: (result: unknown) => number,
  ): CliPlan => {
    const base = collectGenericObjectArgs(args, payload);
    return {
      kind: "execute" as const,
      label,
      formatter,
      exitCodeFromResult,
      steps: [
        macDesktopStep("status", "getStatus", { ...claimArgs }),
        {
          ...macDesktopStep("result", method, base),
          params: (values: JsonObject) =>
            macDesktopStep("result", method, adjust(base, values.status)).params as JsonObject,
        },
      ],
      // Keep the single-step wait/batch output shape after the preflight.
      shapeResult: (values: JsonObject) =>
        method === "batch" || method === "wait" ? unwrapActionEnvelope(values.result) : values.result,
    };
  };
  const desktopAction = (
    label: string,
    method: string,
    payload: JsonObject = {},
    formatter?: FormatterId,
    extra: {
      minTimeoutMs?: number;
      progressNotice?: string;
      exitCodeFromResult?: (result: unknown) => number;
    } = {},
  ): CliPlan => ({
    kind: "execute" as const,
    label,
    ...(formatter ? { formatter } : {}),
    steps: [
      macDesktopStep("result", method, collectGenericObjectArgs(args, payload)),
    ],
    ...extra,
  });

  if (sub === "do") return desktopAction("screen do", "do",
    { ...laneClaim(), ...(windowId() == null ? {} : { windowId: windowId() }), ...readCuaGoal(args) }, undefined, { exitCodeFromResult: batchExitCode });
  // The local fast path already requires an identical brain build. Check
  // before sending any steps to a remote or independently updated brain.
  const requireWindowWait = (payload: JsonObject, status: unknown): JsonObject => {
    requireMacDesktopBrainCapability(status, "wait.windowId", "--window on waits", "a different window could satisfy the wait");
    return payload;
  };
  const waitPayload = (fields: JsonObject) => {
    const requested = windowId();
    const payload = collectGenericObjectArgs(args, {
      ...laneClaim(), ...(requested == null ? {} : { windowId: requested }), ...fields,
    });
    if (requested != null && requested !== payload.windowId) {
      throw new CliUsageError("The window ID conflicts with --window.");
    }
    if (payload.windowId != null && (typeof payload.windowId !== "number"
      || !Number.isSafeInteger(payload.windowId) || payload.windowId <= 0)) {
      throw new CliUsageError("Expected a positive window ID.");
    }
    return payload;
  };
  if (sub === "batch") {
    const payload = waitPayload({ steps: readCuaSteps(args), ...(localPoints() ? { local: true } : {}) });
    if (payload.windowId != null && Array.isArray(payload.steps)
        && payload.steps.some((s) => isRecord(s) && s.action === "wait" && s.ms == null && s.durationMs == null)) {
      return desktopActionAfterStatus("screen batch", "batch", payload, undefined, requireWindowWait, batchExitCode);
    }
    return desktopAction("screen batch", "batch", payload, undefined, { exitCodeFromResult: batchExitCode });
  }
  if (sub === "status")
    return desktopAction("screen status", "getStatus", { ...claimArgs }, "mac-desktop-status");
  if (sub === "show" || sub === "reveal") {
    // Same verb as `ade ui show mac-desktop`, spelled where an agent driving
    // the display looks for it. `--floating` asks for the floating card instead.
    const floating = readFlag(args, ["--floating", "--float"]);
    return workToolShowPlan(claimArgs, floating ? "floating-mac-desktop" : "mac-desktop");
  }
  if (sub === "start" || sub === "create") {
    const sharedFlag = readFlag(args, ["--shared", "--main-desktop"]);
    const seatMode = readValue(args, ["--seat-mode", "--seat"]) ?? (sharedFlag ? "shared" : null);
    if (seatMode != null && seatMode !== "private" && seatMode !== "shared") {
      throw new CliUsageError("screen start: --seat-mode must be private or shared.");
    }
    if (seatMode === "shared") {
      // `--consent` is a trusted ADE client saying the user already agreed;
      // a session-bound agent is refused that action. Without it this is the
      // agent's ask: a card in its chat, and the user's answer is the consent.
      if (readFlag(args, ["--consent", "--shared-consent"])) {
        return desktopAction("screen start", "useSharedDesktop", laneClaim(), "mac-desktop-status");
      }
      return desktopAction("screen start --shared", "requestSharedDesktop", {
        ...laneClaim(),
        reason: readValue(args, ["--reason", "--for"]),
      }, "mac-desktop-status", {
        // Same card budget as `lease`: the client must outlive it.
        minTimeoutMs: macDesktopInteractiveClientFloorMs("requestSharedDesktop"),
        progressNotice: "Asked the user in the chat to use the main desktop. Waiting up to about 3 minutes for an answer…",
      });
    }
    return desktopAction("screen start", "start", {
      ...laneClaim(),
      resolution: readValue(args, ["--resolution", "--size"]),
      ...(seatMode ? { seatMode } : {}),
      // The Mode B consent is explicit: `--consent` is the user's yes, and the
      // service refuses a shared seat without it.
      ...(readFlag(args, ["--consent", "--shared-consent"]) ? { sharedDesktopConsent: true } : {}),
    }, "mac-desktop-status");
  }
  if (sub === "setup") {
    // One verb on every host: Windows' admin step, or Linux's system packages.
    // `--allow-prompt` is the local user's click on the wizard's first step;
    // without it the helper refuses to raise the admin prompt.
    return desktopAction("screen setup", "setupWindows", {
      allowPrompt: readFlag(args, ["--allow-prompt", "--prompt"]),
      savePassword: readFlag(args, ["--save-password"]),
      forgetPassword: readFlag(args, ["--forget-password"]),
    }, "mac-desktop-setup");
  }
  if (sub === "takeover" || sub === "take-over") {
    // Windows only, and never an agent's own move: it signs the holder out.
    return desktopAction("screen takeover", "takeoverWindows", laneClaim(), "mac-desktop-status");
  }
  if (sub === "stop" || sub === "destroy" || sub === "release-display")
    return desktopAction("screen stop", "stop", laneClaim(), "mac-desktop-stop");
  if (sub === "windows" || sub === "list" || sub === "ls")
    return desktopAction("screen windows", "listWindows", { ...claimArgs }, "mac-desktop-windows");
  if (sub === "claim") {
    const explicit = windowId();
    const positional = explicit == null ? Number(positionals(args)[0]) : explicit;
    if (!Number.isFinite(positional)) {
      throw new CliUsageError(
        "screen claim requires --window <id>. Window ids come from `daex screen windows` and die with their process.",
      );
    }
    return desktopAction("screen claim", "claimWindow", {
      ...laneClaim(),
      windowId: positional,
    });
  }
  if (sub === "release")
    return desktopAction("screen release", "releaseWindow", {
      ...laneClaim(),
      ...(windowId() == null ? {} : { windowId: windowId() }),
    });
  if (sub === "focus" || sub === "raise" || sub === "minimize" || sub === "minimise" || sub === "close") {
    // Windows and Linux: one of this lane's own windows. The Mac driver has no
    // such op and the service says so.
    const explicit = windowId();
    const id = explicit == null ? Number(positionals(args)[0]) : explicit;
    if (!Number.isFinite(id)) {
      throw new CliUsageError(
        `screen ${sub} requires --window <id>. Window ids come from \`daex screen windows --text\`.`,
      );
    }
    const method = sub === "close" ? "closeWindow" : sub === "focus" || sub === "raise" ? "focusWindow" : "minimizeWindow";
    return desktopAction(`screen ${sub}`, method, { ...laneClaim(), windowId: id }, "mac-desktop-window-action");
  }
  if (sub === "quit") {
    // Only apps the lane opened, including ones it released to the user.
    // Nothing named quits them all.
    const app = readValue(args, ["--app"]) ?? positionals(args)[0] ?? null;
    return desktopAction("screen quit", "quitApp", {
      ...laneClaim(),
      ...(app ? { app } : {}),
    }, "mac-desktop-quit");
  }
  if (sub === "open" || sub === "launch") {
    const target = requireValue(
      readValue(args, ["--target", "--app"]) ?? positionals(args)[0] ?? null,
      "app, path, or URL",
    );
    // Everything after `--` is the launched app's argv, not ours, except an
    // output flag at the very end: `open TextEdit -- <file> --text` meant the
    // CLI's --text, and TextEdit got it as a second file.
    const appArgs = [...tail];
    while (appArgs.length && (appArgs[appArgs.length - 1] === "--text" || appArgs[appArgs.length - 1] === "--json")) appArgs.pop();
    // A document goes to the lane's own running copy of its app; this asks
    // for a separate new copy instead.
    const newInstance = readFlag(args, ["--new-instance"]);
    const openPayload: JsonObject = {
      ...laneClaim(),
      target,
      ...(appArgs.length ? { args: appArgs } : {}),
      ...(newInstance ? { newInstance: true } : {}),
    };
    // An older brain drops `newInstance`; a current one forwards it to any
    // driver. An older driver ignores it, which is safe: it always opens a
    // new copy, which is what the flag asks for.
    return newInstance
      ? desktopActionAfterStatus("screen open", "open", openPayload, "mac-desktop-open", (payload, status) => {
        requireMacDesktopBrainCapability(
          status,
          "open.newInstance",
          "--new-instance",
          "the document would open in the lane's running copy instead of a separate one",
        );
        return payload;
      })
      : desktopAction("screen open", "open", openPayload, "mac-desktop-open");
  }
  if (sub === "observe" || sub === "snapshot") {
    const observeArgs = {
      includeScreenshot: readFlag(args, ["--screenshot"]),
      ...laneClaim(),
      ...(windowId() == null ? {} : { windowId: windowId() }),
      ...(readFlag(args, ["--map", "--element-map", "--ui-map"]) ? { map: true } : {}),
      limit: readNumberOption(args, ["--limit"]),
    };
    // A windowed observe is a CROP, not the display, and only argv knows that.
    return desktopAction(
      "screen observe",
      "observe",
      observeArgs,
      windowId() == null ? "mac-desktop-observation" : "mac-desktop-window-observation",
    );
  }
  if (sub === "click" || sub === "tap") {
    const x = readNumberOption(args, ["--x"]);
    const y = readNumberOption(args, ["--y"]);
    if ((x == null) !== (y == null)) {
      throw new CliUsageError("screen click requires both --x and --y when clicking a point.");
    }
    // Read once each: `readValue` SPLICES the flag out of argv, so a second
    // read of the same flag answers null and the value is silently lost.
    const handle = readValue(args, ["--handle"]);
    const text = readValue(args, ["--text", "--label"]);
    const explicit: JsonObject = {
      ...(handle ? { handle } : {}),
      ...(text ? { text } : {}),
      ...(x == null ? {} : { x, y }),
    };
    const positionalToken = Object.keys(explicit).length ? null : (positionals(args)[0] ?? null);
    // L-01: reject bare numeric tokens on `daex screen click <N>` so agents
    // never mistake an element map index for a handle and silently click text "3".
    if (positionalToken != null && /^\d+$/.test(positionalToken.trim())) {
      const trimmed = positionalToken.trim();
      throw new CliUsageError(
        `screen click: bare numeric token '${trimmed}' looks like an element map index, not a handle. Pass --handle <handle> from observe, or pass --text "${trimmed}" explicitly to click text "${trimmed}".`,
      );
    }
    const target = withLocalPoint(
      Object.keys(explicit).length
        ? explicit
        : macDesktopTargetFromToken(positionalToken),
      localPoints(),
    );
    if (Object.keys(target).length === 0) {
      throw new CliUsageError(
        "screen click needs a target: a handle from the last observation, --text \"<label>\", or --x/--y.",
      );
    }
    const clickPayload: JsonObject = {
      ...laneClaim(),
      ...target,
      ...(windowId() == null ? {} : { windowId: windowId() }),
      ...realMode(),
      ...(readFlag(args, ["--right", "--secondary"]) ? { button: "right" } : {}),
      ...(readFlag(args, ["--double", "--double-click"]) ? { count: 2 } : {}),
    };
    return target.local === true
      ? desktopActionAfterStatus("screen click", "click", clickPayload, "mac-desktop-action", globalizeMacDesktopLocalPoints)
      : desktopAction("screen click", "click", clickPayload, "mac-desktop-action");
  }
  if (sub === "type" || sub === "type-text") {
    const text = requireTypedText(
      readValue(args, ["--value", "--input-text"]) ?? positionals(args)[0] ?? null,
      "text",
    );
    const explicitHandle = readValue(args, ["--handle"]);
    const explicitLabel = readValue(args, ["--label"]);
    const targetToken = readValue(args, ["--target"]);
    const target: JsonObject = explicitHandle
      ? { handle: explicitHandle }
      : explicitLabel
        ? { text: explicitLabel }
        : macDesktopTargetFromToken(targetToken);
    const targetWindowId = windowId();
    if (targetWindowId != null) target.windowId = targetWindowId;
    return desktopAction("screen type", "type", {
      ...laneClaim(),
      text,
      ...(readFlag(args, ["--clear", "--replace"]) ? { clear: true } : {}),
      // Return after the words, as `apple type --submit` does.
      ...(readFlag(args, ["--submit"]) ? { submit: true } : {}),
      ...(Object.keys(target).length ? { target } : {}),
      ...realMode(),
    }, "mac-desktop-action");
  }
  if (sub === "press" || sub === "key") {
    const key = requireValue(
      readValue(args, ["--key"]) ?? positionals(args)[0] ?? null,
      "key",
    );
    return desktopAction("screen press", "press", {
      ...laneClaim(),
      key,
      ...modifiers(),
      ...realMode(),
    }, "mac-desktop-action");
  }
  if (sub === "scroll") {
    const rest = positionals(args);
    const direction = requireValue(
      readValue(args, ["--direction"]) ?? rest[0] ?? null,
      "direction",
    );
    if (!["up", "down", "left", "right"].includes(direction)) {
      throw new CliUsageError(
        `mac-desktop scroll: unknown direction '${direction}'. Valid values: up, down, left, right.`,
      );
    }
    const x = readNumberOption(args, ["--x"]);
    const y = readNumberOption(args, ["--y"]);
    if ((x == null) !== (y == null)) {
      throw new CliUsageError("screen scroll requires both --x and --y when scrolling at a point.");
    }
    const scrollPayload: JsonObject = {
      ...laneClaim(),
      direction,
      amount: readNumberOption(args, ["--amount", "--lines"]),
      ...withLocalPoint(x == null ? macDesktopTargetFromToken(rest[1] ?? null) : { x, y }, localPoints()),
      ...(windowId() == null ? {} : { windowId: windowId() }),
      ...realMode(),
    };
    return scrollPayload.local === true
      ? desktopActionAfterStatus("screen scroll", "scroll", scrollPayload, "mac-desktop-action", globalizeMacDesktopLocalPoints)
      : desktopAction("screen scroll", "scroll", scrollPayload, "mac-desktop-action");
  }
  if (sub === "drag") {
    const local = localPoints();
    const rawPath = readValue(args, ["--path"]);
    const durationMs = readNumberOption(args, ["--duration-ms", "--duration"]);
    if (rawPath != null) {
      const pathPoints = parseDragPathOption(rawPath, local);
      const dragPayload: JsonObject = {
        ...laneClaim(),
        path: pathPoints,
        ...(local ? { local: true } : {}),
        durationMs,
        ...realMode(),
      };
      const hasLocal = local || pathPoints.some((pt) => pt.local === true);
      return hasLocal
        ? desktopActionAfterStatus("screen drag", "drag", dragPayload, "mac-desktop-action", globalizeMacDesktopLocalPoints)
        : desktopAction("screen drag", "drag", dragPayload, "mac-desktop-action");
    }
    const fromX = readNumberOption(args, ["--from-x"]);
    const fromY = readNumberOption(args, ["--from-y"]);
    const toX = readNumberOption(args, ["--to-x"]);
    const toY = readNumberOption(args, ["--to-y"]);
    if ((fromX == null) !== (fromY == null)) {
      throw new CliUsageError("screen drag requires both --from-x and --from-y.");
    }
    if ((toX == null) !== (toY == null)) {
      throw new CliUsageError("screen drag requires both --to-x and --to-y.");
    }
    const from = withLocalPoint(
      fromX != null && fromY != null
        ? { x: fromX, y: fromY }
        : macDesktopTargetFromToken(readValue(args, ["--from", "--start"])),
      local,
    );
    const to = withLocalPoint(
      toX != null && toY != null
        ? { x: toX, y: toY }
        : macDesktopTargetFromToken(readValue(args, ["--to", "--end"])),
      local,
    );
    if (!Object.keys(from).length || !Object.keys(to).length) {
      throw new CliUsageError(
        "screen drag requires --from <handle|x,y> and --to <handle|x,y> (or --path \"x1,y1;x2,y2;...\").",
      );
    }
    const dragPayload: JsonObject = {
      ...laneClaim(),
      from,
      to,
      durationMs,
      // A drag stays inside the window it starts in by default; --real is for
      // a drop onto another app or the Dock.
      ...realMode(),
    };
    return from.local === true || to.local === true
      ? desktopActionAfterStatus("screen drag", "drag", dragPayload, "mac-desktop-action", globalizeMacDesktopLocalPoints)
      : desktopAction("screen drag", "drag", dragPayload, "mac-desktop-action");
  }
  if (sub === "move" || sub === "hover") {
    const flagX = readNumberOption(args, ["--x"]);
    const flagY = readNumberOption(args, ["--y"]);
    const points = positionals(args);
    const pair = points[0]?.match(COORD_PAIR_PATTERN);
    const x = pair ? Number(pair[1]) : flagX;
    const y = pair ? Number(pair[2]) : flagY;
    if (points.length > 1 || (points.length && (!pair || flagX != null || flagY != null))
      || x == null || y == null || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new CliUsageError(`screen ${sub} requires x,y or both --x <x> and --y <y>. Add --local for display-local coordinates.`);
    }
    const movePayload: JsonObject = {
      ...laneClaim(),
      ...withLocalPoint({ x, y }, localPoints()),
      silent: false,
    };
    return movePayload.local === true
      ? desktopActionAfterStatus("screen move", "move", movePayload, "mac-desktop-action", (payload, status) =>
        globalizeMacDesktopLocalPoints(payload, status, "move.local"))
      : desktopAction("screen move", "move", movePayload, "mac-desktop-action");
  }
  if (sub === "wait" || sub === "wait-for") {
    const text = readValue(args, ["--text", "--label"]);
    const gone = readValue(args, ["--gone", "--hidden"]);
    const windowTitle = readValue(args, ["--window-title"]);
    if (!text && !gone && !windowTitle) {
      throw new CliUsageError(
        "screen wait requires --text \"<t>\", --gone \"<t>\", or --window-title \"<t>\".",
      );
    }
    const payload = waitPayload({
      ...(text ? { text } : {}),
      ...(gone ? { gone } : {}),
      ...(windowTitle ? { windowTitle } : {}),
      timeoutMs: readNumberOption(args, ["--timeout-ms", "--timeout"]),
    });
    return payload.windowId != null
      ? desktopActionAfterStatus("screen wait", "wait", payload, "mac-desktop-action", requireWindowWait, batchExitCode)
      : desktopAction("screen wait", "wait", payload, "mac-desktop-action");
  }
  if (sub === "watch") {
    const pattern = readValue(args, ["--pattern", "--text-regex", "--text", "--label"]);
    const app = readValue(args, ["--app", "--bundle-id"]);
    const windowTitle = readValue(args, ["--window-title"]);
    const requireSettledMs = readNumberOption(args, ["--require-settled-ms", "--quiet-ms"]);
    const debounceMs = readNumberOption(args, ["--debounce-ms"]);
    const cooldownMs = readNumberOption(args, ["--cooldown-ms"]);
    const maxFires = readNumberOption(args, ["--max-fires"]);
    const ttlMs = readNumberOption(args, ["--ttl-ms", "--timeout-ms", "--timeout"]);
    const regionRaw = readValue(args, ["--region"]);
    let region: { x: number; y: number; width: number; height: number } | undefined;
    if (regionRaw) {
      const parts = regionRaw.split(",").map((p) => Number(p.trim()));
      if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
        throw new CliUsageError("screen watch --region expects x,y,width,height.");
      }
      region = { x: parts[0]!, y: parts[1]!, width: parts[2]!, height: parts[3]! };
    }
    return desktopAction("screen watch", "watch", {
      ...laneClaim(),
      ...(pattern ? { textRegex: pattern } : {}),
      ...(app ? { appBundleOrProcess: app } : {}),
      ...(windowTitle ? { windowTitleRegex: windowTitle } : {}),
      ...(region ? { region } : {}),
      ...(requireSettledMs == null ? {} : { requireSettledMs }),
      ...(debounceMs == null ? {} : { debounceMs }),
      ...(cooldownMs == null ? {} : { cooldownMs }),
      ...(maxFires == null ? {} : { maxFires }),
      ...(ttlMs == null ? {} : { ttlMs }),
    });
  }
  if (sub === "watches") {
    return desktopAction("screen watches", "watches", laneClaim());
  }
  if (sub === "unwatch") {
    const watchId = readValue(args, ["--watch-id", "--id"]) ?? positionals(args)[0] ?? null;
    if (!watchId) throw new CliUsageError("screen unwatch requires a watch id.");
    return desktopAction("screen unwatch", "unwatch", { ...laneClaim(), watchId });
  }
  if (sub === "settle") {
    const quietMs = readNumberOption(args, ["--quiet-ms", "--require-settled-ms"]);
    const timeoutMs = readNumberOption(args, ["--timeout-ms", "--timeout"]);
    const ignoreOscillating = readFlag(args, ["--ignore-oscillating"]);
    return desktopAction("screen settle", "settle", {
      ...laneClaim(),
      ...(quietMs == null ? {} : { quietMs }),
      ...(timeoutMs == null ? {} : { timeoutMs }),
      ...(ignoreOscillating ? { ignoreOscillating: true } : {}),
    });
  }
  if (sub === "screenshot" || sub === "capture") {
    const rawOut = readValue(args, ["--out", "--out-path", "--output"]);
    const out = resolveOutPath(rawOut);
    return desktopAction("screen screenshot", "screenshot", {
      ...laneClaim(),
      ...(windowId() == null ? {} : { windowId: windowId() }),
      out,
    }, "mac-desktop-screenshot");
  }
  if (sub === "record" || sub === "recording") {
    const mode = (positionals(args)[0] ?? "start").toLowerCase();
    if (mode === "start") {
      // Same flags and default as `ade apple record-start`. `--keep-idle` is
      // the old name of `--plain`.
      const plain = readFlag(args, ["--plain", "--keep-idle"]);
      const maxSeconds = readNumberOption(args, ["--max-seconds"]);
      if (maxSeconds != null && maxSeconds <= 0) {
        throw new CliUsageError("screen record start --max-seconds must be greater than 0.");
      }
      return desktopAction("screen record start", "startRecording", {
        ...laneClaim(),
        caption: readValue(args, ["--caption", "--description", "--desc"]),
        fps: readNumberOption(args, ["--fps"]),
        // `keepIdle` too: an older brain forwards only that name, and every
        // recorder honours either, so `--plain` keeps real time on both.
        ...(plain ? { plain: true, keepIdle: true } : {}),
        ...(maxSeconds == null ? {} : { maxSeconds }),
      }, "mac-desktop-recording");
    }
    if (mode === "stop") {
      const caption = readValue(args, ["--caption", "--description", "--desc"]);
      return {
        kind: "execute" as const,
        label: "screen record stop",
        formatter: "mac-desktop-recording",
        steps: [macDesktopStep("result", "stopRecording", collectGenericObjectArgs(args, {
          ...laneClaim(),
          ...(caption ? { caption } : {}),
        }))],
        // The stop refused to file an empty or unfinished video: the result
        // still prints (with its `error` line), and the exit code says so.
        exitCodeFromResult: (result: unknown) => (recordingStopLeftNoFile(result) ? 1 : 0),
      };
    }
    // The lane's recording, as `app-control record status` reports its own.
    if (mode === "status")
      return desktopAction(
        "screen record status",
        "getStatus",
        laneClaim(),
        "mac-desktop-recording",
      );
    throw new CliUsageError(`Unknown mac-desktop record command: ${mode}. Use start, stop or status.`);
  }
  if (sub === "stream" || sub === "live" || sub === "stream-status")
    return desktopAction("screen stream status", "getStreamStatus", laneClaim());
  if (sub === "lease" || sub === "request-lease" || sub === "input-lease") {
    const laneArgs = laneClaim();
    if (!claimArgs.chatSessionId) {
      throw new CliUsageError(
        "screen lease requires --chat-session <id> or ADE_CHAT_SESSION_ID: the approval is remembered per chat.",
      );
    }
    return desktopAction("screen lease", "requestInputLease", {
      ...laneArgs,
      reason: readValue(args, ["--reason", "--for"]),
    }, "mac-desktop-lease", {
      // The card waits up to 170 s and the brain up to 180 s. A shorter client
      // timeout gave up first and printed "Timed out waiting for
      // ade/actions/call" for a card that was still on screen.
      minTimeoutMs: macDesktopInteractiveClientFloorMs("requestInputLease"),
      progressNotice: "Asked the user in the chat for real input. Waiting up to about 3 minutes for an answer…",
      // Anything but a grant is a failure the caller must notice, in --json
      // and through a pipe alike.
      exitCodeFromResult: (result: unknown) => (macDesktopLeaseGranted(result) ? 0 : 1),
    });
  }
  if (sub === "display" || sub === "resolution") {
    const resolution = readValue(args, ["--resolution", "--size"]) ?? positionals(args)[0] ?? null;
    // `display` with no resolution is the read; with one it is the set, which
    // is `start` — start is idempotent and serialized per lane, so setting a
    // resolution on a lane that already has a display re-sizes it rather than
    // racing a second one into existence.
    if (!resolution)
      return desktopAction("screen display", "getStatus", { ...laneClaim() }, "mac-desktop-status");
    // Derived from the shared table: a preset added there and forgotten here
    // was a resolution the service supports and the CLI refuses.
    const presets = Object.keys(MAC_DESKTOP_RESOLUTION_PRESETS);
    if (!presets.includes(resolution)) {
      throw new CliUsageError(
        `mac-desktop display: unknown resolution '${resolution}'. Valid values: ${presets.join(", ")}.`,
      );
    }
    return desktopAction("screen display", "start", {
      ...laneClaim(),
      resolution,
    }, "mac-desktop-status");
  }
  if (sub === "present" || sub === "bring") {
    const destination = (positionals(args)[0] ?? "main").toLowerCase();
    if (!["main", "display"].includes(destination)) {
      throw new CliUsageError(
        `screen present: unknown destination '${destination}'. Use main or display.`,
      );
    }
    return desktopAction("screen present", "present", {
      ...laneClaim(),
      destination,
    });
  }
  if (sub === "proof" || sub === "promote") {
    // Proof is intentional, and a caption is what makes it reviewable. A proof
    // record with no caption is a screenshot nobody can judge, so this refuses
    // rather than inventing one — `ade desktop screenshot` is the way to take
    // a picture without filing it.
    const caption = readValue(args, ["--caption", "--description", "--desc"]);
    if (!caption) {
      throw new CliUsageError(
        "screen proof requires --caption \"<what this shows>\". Use `daex screen screenshot` for a capture you are not filing.",
      );
    }
    const title = readValue(args, ["--title", "--name"]) ?? caption;
    const ownerBase = readProofOwnerBase(args);
    const laneArgs = laneClaim();
    const rawOut = readValue(args, ["--out", "--out-path", "--output"]);
    const captureArgs = collectGenericObjectArgs(args, {
      ...laneArgs,
      ...(windowId() == null ? {} : { windowId: windowId() }),
      out: resolveOutPath(rawOut),
    });
    return {
      kind: "execute",
      label: "screen proof",
      formatter: "mac-desktop-proof",
      steps: [
        macDesktopStep("screenshot", "screenshot", captureArgs),
        // Re-observe AFTER the capture so the state that is returned is the
        // state that was filed. The agent checks that state against its claim
        // before the record stands.
        macDesktopStep("observation", "observe", {
          ...laneArgs,
          ...(windowId() == null ? {} : { windowId: windowId() }),
        }),
        {
          key: "result",
          method: "ade/actions/call",
          unwrapToolResult: true,
          params: (values) => {
            // `ade/actions/call` answers with the `{domain, action, result}`
            // envelope, so the screenshot record has to be unwrapped before
            // its written path is readable.
            const screenshot = unwrapActionEnvelope(values.screenshot);
            const filePath = isRecord(screenshot) ? asString(screenshot.filePath) : null;
            if (!filePath) {
              throw new CliUsageError(
                "screen proof could not find the captured screenshot path.",
              );
            }
            return {
              name: "ingest_computer_use_artifacts",
              arguments: {
                backendStyle: "manual",
                backendName: MAC_DESKTOP_PROOF_BACKEND_NAME,
                toolName: "mac-desktop proof",
                ...proofCallerRootArgs(),
                // The lane and the calling chat are named explicitly rather
                // than inferred from the caller's cwd: a display is lane-scoped
                // and `--lane` may point somewhere the shell is not, so
                // inferring would file the proof against the wrong owner — or
                // against none. `resolveComputerUseOwners` reads both, and the
                // lane owner is what the PR-linked owner then hangs off.
                ...laneArgs,
                ...ownerBase,
                inputs: [
                  {
                    kind: "screenshot",
                    title,
                    description: caption,
                    path: filePath,
                  },
                ],
              },
            };
          },
        },
      ],
    };
  }
  throw new CliUsageError(
    `Unknown screen subcommand '${sub}'. Run 'daex screen --help'.`,
  );
}
