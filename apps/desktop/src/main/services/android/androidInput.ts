import {
  ANDROID_KEY_MODIFIERS,
  ANDROID_ORIENTATIONS,
  androidRotationFor,
  ANDROID_NAMED_KEYCODES,
  androidKeyCode,
  isAndroidHardwareKey,
  androidKeyModifierName,
  splitAndroidKeyCombo,
  type AndroidEmulatorServiceApi,
  type AndroidSendTextOptions,
  type AndroidTouchEvent,
  type AndroidTouchPathArgs,
  type AndroidTouchPathPoint,
  type AndroidTouchPathResult,
} from "../../../shared/types/androidEmulator";
export type { AndroidSendTextOptions, AndroidTouchPathArgs, AndroidTouchPathPoint, AndroidTouchPathResult };
import { sleep } from "../shared/utils";
import { runAdb } from "./adb";
import { ROTATION_PROBE, parseRotation, parseWmSize, runAdbOutput } from "./androidDeviceShell";
import { AndroidEmulatorFailure, requireLaneId } from "./androidEmulatorErrors";
import { asStreamFailure, type AndroidStreamHub } from "./androidStream";
import { ANDROID_HARDWARE_KEYCODES } from "./scrcpyControl";

/*
 * Input to the lane's emulator: touch, tap, swipe, keys, text and rotation.
 *
 * Headless bursts hold the same scrcpy control socket as a viewer.
 * When scrcpy cannot start, fall back to `adb shell input`.
 * The live finger (`sendTouch`) needs the stream.
 *
 * Node built-ins and relative imports only, so it runs under `tsx`.
 */

const SWIPE_DEFAULT_MS = 180;
const SWIPE_STEP_MS = 16;
/** How long `rotate` waits for the display to turn before it returns anyway. */
const ROTATE_SETTLE_MS = 2_000;
/** A window manager still at the old rotation this long after the lock means the app keeps its orientation. */
const ROTATE_REFUSED_AFTER_MS = 400;

type AndroidInputDeps = {
  streams: AndroidStreamHub;
  /** The lane's booted emulator, or `ANDROID_NOT_RUNNING`. */
  requireBooted: (laneId: string) => Promise<{ serial: string; adbPath: string }>;
  /** The serial of the lane's live stream, when one runs. */
  liveStreamSerial: (laneId: string) => string | null;
  inputSerial: (laneId: string) => Promise<string | null>;
  /** Ends every adb call on dispose. */
  signal: AbortSignal;
};

type AndroidInputApi = Pick<
  AndroidEmulatorServiceApi,
  "sendTouch" | "tap" | "swipe" | "sendKey" | "sendText" | "rotate" | "pressKey"
> & {
  sendText(args: Parameters<AndroidEmulatorServiceApi["sendText"]>[0] & AndroidSendTextOptions): Promise<void>;
  touchPath(args: AndroidTouchPathArgs): Promise<AndroidTouchPathResult>;
};

const TOUCH_IDLE_RELEASE_MS = 4_000;
const TOUCH_PATH_MAX_POINTS = 1_000;
const TOUCH_PATH_MAX_DURATION_MS = 10_000;

/**
 * Densifies sparse touch waypoints into ~60Hz samples so multi-point gestures
 * over scrcpy feel continuous instead of jumping across long intervals, while
 * preserving exact waypoint arrival times and staying within the point cap.
 */
export function densifyAndroidTouchPath(
  scheduled: ReadonlyArray<{ x: number; y: number; atMs: number }>,
  stepMs = SWIPE_STEP_MS,
  maxPoints = TOUCH_PATH_MAX_POINTS,
): Array<{ x: number; y: number; atMs: number }> {
  if (scheduled.length < 2) return [...scheduled];
  const out: Array<{ x: number; y: number; atMs: number }> = [scheduled[0]!];
  for (let i = 1; i < scheduled.length; i += 1) {
    const prev = scheduled[i - 1]!;
    const next = scheduled[i]!;
    const dt = next.atMs - prev.atMs;
    const remainingWaypoints = scheduled.length - 1 - i;
    const budget = Math.max(0, maxPoints - out.length - remainingWaypoints - 1);
    const subSteps = dt > stepMs * 1.5 && budget > 0
      ? Math.min(budget + 1, Math.ceil(dt / stepMs))
      : 1;
    for (let s = 1; s < subSteps; s += 1) {
      const t = s / subSteps;
      out.push({
        x: prev.x + (next.x - prev.x) * t,
        y: prev.y + (next.y - prev.y) * t,
        atMs: Math.round(prev.atMs + dt * t),
      });
    }
    out.push(next);
  }
  return out;
}

/**
 * Inspects `adb shell dumpsys input_method` output to determine whether an
 * editable text field currently holds keyboard focus.
 */
export function parseAndroidEditableFocus(dumpsysOutput: string): "editable" | "not_editable" | "unknown" {
  if (!dumpsysOutput || !dumpsysOutput.trim()) return "unknown";
  if (/\bmInputShown\s*=\s*true\b/iu.test(dumpsysOutput)) return "editable";
  const inputTypeMatch = /\binputType\s*=\s*0x([0-9a-f]+)\b/iu.exec(dumpsysOutput);
  if (inputTypeMatch) {
    const val = Number.parseInt(inputTypeMatch[1]!, 16);
    if (Number.isFinite(val) && val !== 0 && !/\bactive\s*=\s*false\b/iu.test(dumpsysOutput)) {
      return "editable";
    }
  }
  const servedViewMatch = /\bmServedView\s*=\s*([^\r\n]+)/iu.exec(dumpsysOutput);
  if (servedViewMatch) {
    const view = servedViewMatch[1]!.trim();
    if (view !== "null" && /(?:EditText|AutoCompleteTextView|SearchAutoComplete|TextInput|WebView)/iu.test(view)) {
      return "editable";
    }
  }
  const notShown = /\bmInputShown\s*=\s*false\b/iu.test(dumpsysOutput);
  const noConnection = /\bmServedInputConnection(?:Wrapper)?\s*=\s*null\b/iu.test(dumpsysOutput)
    || /\bmServedView\s*=\s*null\b/iu.test(dumpsysOutput)
    || /\binputType\s*=\s*0x0\b/iu.test(dumpsysOutput)
    || /\bactive\s*=\s*false\b/iu.test(dumpsysOutput);
  if (notShown && noConnection) return "not_editable";
  return "unknown";
}

/** `KeyEvent.KEYCODE_ENTER`: what `type --submit` presses after the text. */
const KEYCODE_ENTER = 66;

/**
 * Reads a key and its modifiers (`key: "ctrl+a"`, or `key: "a"` with
 * `modifiers: ["ctrl"]`). Throws one sentence that lists the valid names.
 */
export function readAndroidKeyPress(key: unknown, modifiers: unknown): { keycode: number; label: string; modifiers: Array<{ keycode: number; meta: number }> } {
  const combo = splitAndroidKeyCombo(typeof key === "string" ? key : "");
  const extra = Array.isArray(modifiers) ? modifiers.filter((name): name is string => typeof name === "string") : [];
  const names = [...new Set([...extra.filter((name) => name.trim()).map(androidKeyModifierName), ...combo.modifiers])];
  const keycode = androidKeyCode(combo.key);
  if (keycode === null) {
    throw new Error(`Unknown key ${JSON.stringify(combo.key || key)}. Keys: ${Object.keys(ANDROID_NAMED_KEYCODES).join(", ")}, or one letter or digit.`);
  }
  const held = names.map((name) => {
    const modifier = ANDROID_KEY_MODIFIERS[name];
    if (!modifier) throw new Error(`Unknown modifier ${JSON.stringify(name)}. Modifiers: shift, ctrl, alt, meta (cmd).`);
    return modifier;
  });
  return { keycode, label: [...names, combo.key].join("+"), modifiers: held };
}

function finiteNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${name} must be a number.`);
  return value;
}

/** `adb shell input text` takes one shell word; spaces are `%s`. */
function shellInputText(text: string): string {
  return `'${text.replace(/ /gu, "%s").replace(/'/gu, "'\\''")}'`;
}

export function createAndroidInput(deps: AndroidInputDeps): AndroidInputApi {
  const { streams, requireBooted, liveStreamSerial, signal } = deps;

  const touch = async (serial: string, events: readonly AndroidTouchEvent[]) => {
    for (const event of events) await streams.sendTouch(serial, event).catch(asStreamFailure);
  };

  // Automatic idle-lift timers per lane+pointer so an interrupted `sendTouch`
  // sequence can never leave a pointer stuck down on the emulator.
  const activePointers = new Map<string, {
    serial: string;
    x: number;
    y: number;
    pointerId?: number;
    timer: ReturnType<typeof setTimeout>;
  }>();

  const clearPointerHold = (key: string) => {
    const existing = activePointers.get(key);
    if (!existing) return;
    clearTimeout(existing.timer);
    activePointers.delete(key);
  };

  const trackTouchEvent = (laneId: string, serial: string, event: AndroidTouchEvent, idleMs = TOUCH_IDLE_RELEASE_MS) => {
    const key = `${laneId}\u0000${event.pointerId ?? "default"}`;
    clearPointerHold(key);
    if (event.action === "up") return;
    const timer = setTimeout(() => {
      activePointers.delete(key);
      if (signal.aborted) return;
      void streams.sendTouch(serial, {
        action: "up",
        x: event.x,
        y: event.y,
        ...(event.pointerId == null ? {} : { pointerId: event.pointerId }),
      }).catch(() => undefined);
    }, Math.max(TOUCH_IDLE_RELEASE_MS, idleMs));
    timer.unref?.();
    activePointers.set(key, { serial, x: event.x, y: event.y, pointerId: event.pointerId, timer });
  };

  signal.addEventListener("abort", () => {
    for (const entry of activePointers.values()) clearTimeout(entry.timer);
    activePointers.clear();
  }, { once: true });

  const adbInput = async (adbPath: string, serial: string, args: string[]) => {
    await runAdb(adbPath, ["shell", "input", ...args], { serial, timeoutMs: 15_000, signal });
  };

  return {
    async sendTouch(args) {
      const laneId = requireLaneId(args.laneId);
      if (!Array.isArray(args.events) || args.events.length === 0) return;
      const serial = liveStreamSerial(laneId) ?? await deps.inputSerial(laneId);
      if (!serial) throw new AndroidEmulatorFailure("ANDROID_NOT_RUNNING", "No live view is running for this lane.");
      for (const event of args.events) {
        trackTouchEvent(laneId, serial, event);
        await streams.sendTouch(serial, event).catch(asStreamFailure);
      }
    },

    async touchPath(args) {
      const laneId = requireLaneId(args.laneId);
      if (!Array.isArray(args.points) || args.points.length < 2) {
        throw new Error("touchPath requires points (an array of at least 2 points).");
      }
      if (args.points.length > TOUCH_PATH_MAX_POINTS) {
        throw new Error(`touchPath points cannot exceed ${TOUCH_PATH_MAX_POINTS} points.`);
      }
      const rawPoints = args.points.map((pt, index) => {
        const x = finiteNumber(pt?.x, `points[${index}].x`);
        const y = finiteNumber(pt?.y, `points[${index}].y`);
        let atMs: number | null = null;
        if (pt?.atMs != null) {
          const val = finiteNumber(pt.atMs, `points[${index}].atMs`);
          if (val < 0 || val > TOUCH_PATH_MAX_DURATION_MS) {
            throw new Error(`points[${index}].atMs must be between 0 and ${TOUCH_PATH_MAX_DURATION_MS}.`);
          }
          atMs = Math.round(val);
        }
        return { x, y, atMs };
      });
      const fallbackTotalMs = Math.min(
        TOUCH_PATH_MAX_DURATION_MS,
        Math.max(16, typeof args.durationMs === "number" && Number.isFinite(args.durationMs)
          ? args.durationMs
          : Math.max(48, (rawPoints.length - 1) * SWIPE_STEP_MS)),
      );
      let prevAt = 0;
      const scheduled = rawPoints.map((pt, index) => {
        const proposed = pt.atMs ?? Math.round((fallbackTotalMs * index) / (rawPoints.length - 1));
        const atMs = Math.max(prevAt, Math.min(TOUCH_PATH_MAX_DURATION_MS, proposed));
        prevAt = atMs;
        return { x: pt.x, y: pt.y, atMs };
      });

      let droppedMoves = 0;
      const serial = await deps.inputSerial(laneId);
      if (!serial || !(await streams.touchReady(serial))) {
        const adbStarted = performance.now();
        const booted = await requireBooted(laneId);
        const first = scheduled[0]!;
        const last = scheduled[scheduled.length - 1]!;
        const durationMs = Math.max(48, last.atMs || fallbackTotalMs);
        await adbInput(booted.adbPath, booted.serial, [
          "swipe",
          String(Math.round(first.x)), String(Math.round(first.y)),
          String(Math.round(last.x)), String(Math.round(last.y)),
          String(Math.round(durationMs)),
        ]);
        droppedMoves = Math.max(0, scheduled.length - 2);
        return {
          ok: true,
          action: "touch-path",
          points: scheduled.length,
          dispatchMs: Math.max(0, Math.round(performance.now() - adbStarted)),
          droppedMoves,
        };
      }

      const dense = densifyAndroidTouchPath(scheduled);
      const gestureIdleMs = Math.max(TOUCH_IDLE_RELEASE_MS, (dense.at(-1)?.atMs ?? 0) + 2_000);
      const gesture = await streams.prepareTouch(serial).catch(asStreamFailure);
      // Start the gesture clock after scrcpy is ready so cold stream startup
      // never causes the waypoint loop to drop middle points.
      const started = performance.now();
      let last = dense[0]!;
      let downSent = false;
      try {
        const downEvent: AndroidTouchEvent = { action: "down", x: last.x, y: last.y };
        await gesture.send(downEvent).catch(asStreamFailure);
        downSent = true;
        trackTouchEvent(laneId, serial, downEvent, gestureIdleMs);
        let idx = 1;
        while (idx < dense.length) {
          const elapsed = performance.now() - started;
          while (idx < dense.length - 1 && elapsed >= dense[idx + 1]!.atMs + SWIPE_STEP_MS) {
            idx += 1;
            droppedMoves += 1;
          }
          const target = dense[idx]!;
          const remaining = target.atMs - (performance.now() - started);
          if (remaining > 0.5) await sleep(remaining);
          const moveEvent: AndroidTouchEvent = { action: "move", x: target.x, y: target.y };
          trackTouchEvent(laneId, serial, moveEvent, gestureIdleMs);
          await gesture.send(moveEvent).catch(asStreamFailure);
          last = target;
          idx += 1;
        }
      } finally {
        // Always lift immediately at the final waypoint with zero trailing hold.
        if (downSent) {
          const upEvent: AndroidTouchEvent = { action: "up", x: last.x, y: last.y };
          trackTouchEvent(laneId, serial, upEvent);
          await gesture.send(upEvent).catch(() => undefined);
        }
        gesture.finish();
      }
      return {
        ok: true,
        action: "touch-path",
        points: scheduled.length,
        dispatchMs: Math.max(0, Math.round(performance.now() - started)),
        droppedMoves,
      };
    },

    async tap(args) {
      const laneId = requireLaneId(args.laneId);
      const x = finiteNumber(args.x, "x");
      const y = finiteNumber(args.y, "y");
      const count = typeof args.count === "number" && Number.isFinite(args.count)
        ? Math.min(3, Math.max(1, Math.round(args.count)))
        : 1;
      const serial = await deps.inputSerial(laneId);
      // Without device geometry a reduced video would clamp device pixels.
      if (serial && await streams.touchReady(serial)) {
        for (let i = 0; i < count; i += 1) {
          if (i > 0) await sleep(50);
          await touch(serial, [{ action: "down", x, y }, { action: "up", x, y }]);
        }
        return;
      }
      const booted = await requireBooted(laneId);
      for (let i = 0; i < count; i += 1) {
        if (i > 0) await sleep(50);
        await adbInput(booted.adbPath, booted.serial, ["tap", String(Math.round(x)), String(Math.round(y))]);
      }
    },

    async swipe(args) {
      const laneId = requireLaneId(args.laneId);
      const fromX = finiteNumber(args.fromX, "fromX");
      const fromY = finiteNumber(args.fromY, "fromY");
      const toX = finiteNumber(args.toX, "toX");
      const toY = finiteNumber(args.toY, "toY");
      const durationMs = Math.min(10_000, Math.max(48, typeof args.durationMs === "number" && Number.isFinite(args.durationMs) ? args.durationMs : SWIPE_DEFAULT_MS));
      const serial = await deps.inputSerial(laneId);
      if (!serial || !(await streams.touchReady(serial))) {
        const booted = await requireBooted(laneId);
        await adbInput(booted.adbPath, booted.serial, [
          "swipe",
          String(Math.round(fromX)), String(Math.round(fromY)),
          String(Math.round(toX)), String(Math.round(toY)),
          String(Math.round(durationMs)),
        ]);
        return;
      }
      const steps = Math.max(2, Math.ceil(durationMs / SWIPE_STEP_MS));
      const gesture = await streams.prepareTouch(serial).catch(asStreamFailure);
      let point = { x: fromX, y: fromY };
      let downSent = false;
      const started = performance.now();
      try {
        const downEvent: AndroidTouchEvent = { action: "down", ...point };
        await gesture.send(downEvent).catch(asStreamFailure);
        downSent = true;
        trackTouchEvent(laneId, serial, downEvent);
        for (let step = 1; step <= steps; step += 1) {
          const t = step / steps;
          const remaining = started + durationMs * t - performance.now();
          if (remaining > 0.5) await sleep(remaining);
          const next = { x: fromX + (toX - fromX) * t, y: fromY + (toY - fromY) * t };
          const moveEvent: AndroidTouchEvent = { action: "move", ...next };
          trackTouchEvent(laneId, serial, moveEvent);
          await gesture.send(moveEvent).catch(asStreamFailure);
          point = next;
        }
      } finally {
        // Always lift the finger, or the device keeps a pointer down.
        if (downSent) {
          const upEvent: AndroidTouchEvent = { action: "up", ...point };
          trackTouchEvent(laneId, serial, upEvent);
          await gesture.send(upEvent).catch(() => undefined);
        }
        gesture.finish();
      }
    },

    async sendKey(args) {
      const laneId = requireLaneId(args.laneId);
      const key: unknown = args.key;
      if (!isAndroidHardwareKey(key)) throw new Error(`Unknown Android key ${String(key)}.`);
      const serial = await deps.inputSerial(laneId);
      if (serial) {
        await streams.sendKey(serial, key).catch(asStreamFailure);
        return;
      }
      const booted = await requireBooted(laneId);
      await adbInput(booted.adbPath, booted.serial, ["keyevent", String(ANDROID_HARDWARE_KEYCODES[key])]);
    },

    async sendText(args) {
      const laneId = requireLaneId(args.laneId);
      const text = typeof args.text === "string" ? args.text : "";
      const submit = args.submit === true;
      if (!text && !submit) return;
      const shouldCheckFocus = Boolean(text)
        && args.source !== "user"
        && args.checkFocus !== false
        && args.allowUnfocused !== true;
      if (shouldCheckFocus) {
        const booted = await requireBooted(laneId);
        const dump = await runAdbOutput(booted, ["shell", "dumpsys", "input_method"], { timeoutMs: 2_000, signal }).catch(() => null);
        if (dump && dump.exitCode === 0) {
          const focusState = parseAndroidEditableFocus(dump.text);
          if (focusState === "not_editable") {
            throw new Error("No editable text field has keyboard focus. Tap a text field first or use fill-element (or pass allowUnfocused to bypass).");
          }
        }
      }
      const serial = await deps.inputSerial(laneId);
      if (serial) {
        if (text) await streams.sendText(serial, text).catch(asStreamFailure);
        if (submit) await streams.sendKeyCombo(serial, KEYCODE_ENTER, []).catch(asStreamFailure);
        return;
      }
      const booted = await requireBooted(laneId);
      if (text) await adbInput(booted.adbPath, booted.serial, ["text", shellInputText(text)]);
      if (submit) await adbInput(booted.adbPath, booted.serial, ["keyevent", String(KEYCODE_ENTER)]);
    },

    async pressKey(args) {
      const laneId = requireLaneId(args.laneId);
      const press = readAndroidKeyPress(args.key, args.modifiers);
      const serial = await deps.inputSerial(laneId);
      if (serial) {
        await streams.sendKeyCombo(serial, press.keycode, press.modifiers).catch(asStreamFailure);
        return { ok: true, key: press.label, via: "scrcpy" };
      }
      const booted = await requireBooted(laneId);
      if (press.modifiers.length === 0) {
        await adbInput(booted.adbPath, booted.serial, ["keyevent", String(press.keycode)]);
        return { ok: true, key: press.label, via: "adb" };
      }
      // `input keycombination` (Android 12 and later) holds every key named
      // until the last one is down, so `113 29` is ctrl+a.
      const result = await runAdbOutput(booted, [
        "shell", "input", "keycombination", ...press.modifiers.map((modifier) => String(modifier.keycode)), String(press.keycode),
      ], { timeoutMs: 15_000, signal });
      if (result.exitCode !== 0 || /Error|Unknown command|usage:/iu.test(result.text)) {
        throw new Error(`The emulator did not take ${press.label}: this Android has no key combinations over adb (Android 12 and later have them). Open the live view so the key goes through it. ${result.text.slice(0, 160)}`.trim());
      }
      return { ok: true, key: press.label, via: "adb" };
    },

    async rotate(args) {
      const laneId = requireLaneId(args.laneId);
      const orientation = args.orientation;
      if (!(ANDROID_ORIENTATIONS as readonly string[]).includes(orientation)) {
        throw new Error(`orientation must be one of ${ANDROID_ORIENTATIONS.join(", ")}.`);
      }
      const booted = await requireBooted(laneId);
      const { serial } = booted;
      const shell = (command: string[]) => runAdbOutput(booted, ["shell", ...command], { timeoutMs: 15_000, signal });
      // Rotation 0 is the display's natural orientation: portrait on a phone,
      // landscape on most tablets. Each step turns the device a quarter to the
      // left (`androidOrientationFor`); `landscape` is `landscape-right`.
      const sizeText = (await shell(["wm", "size"])).text;
      const size = parseWmSize(sizeText);
      const naturalLandscape = size ? size.width > size.height : false;
      const target = androidRotationFor(orientation, naturalLandscape);
      if (target === null) throw new Error(`orientation must be one of ${ANDROID_ORIENTATIONS.join(", ")}.`);
      const rotation = String(target);
      const wantLandscape = (target % 2 === 1) !== naturalLandscape;
      // Absolute and headless; `adb emu rotate` only turns 90° from wherever
      // the sensor is. Measured on Windows: the stream shows the new size
      // 0.8–1.2 s after the call starts.
      const locked = await shell(["cmd", "window", "user-rotation", "lock", rotation]);
      if (locked.exitCode !== 0 || /unknown|error|exception/iu.test(locked.text)) {
        // Android 10 and older have no `cmd window user-rotation`.
        await shell(["settings", "put", "system", "accelerometer_rotation", "0"]);
        const set = await shell(["settings", "put", "system", "user_rotation", rotation]);
        if (set.exitCode !== 0) throw new Error(`The emulator ${serial} did not rotate: ${set.text || locked.text}`);
      }
      // The display turns after the lock returns (measured on Windows: the
      // first screenshot after it still had the old size). Wait until the
      // window manager has the new rotation and a capture has its shape, so a
      // screenshot or tap that follows sees it. A half turn keeps the shape,
      // so the rotation decides. An app that fixes its own orientation never
      // turns: stop once the window manager has kept another rotation a moment.
      const lockedAt = Date.now();
      while (Date.now() - lockedAt < ROTATE_SETTLE_MS && !signal.aborted) {
        const turned = parseRotation((await shell([ROTATION_PROBE])).text);
        const current = turned === null ? null : String(turned);
        if (current === rotation) {
          const header = /(\d+)\s+(\d+)/u.exec((await shell(["screencap 2>/dev/null | head -c 8 | od -An -tu4"])).text);
          if (!header || (Number(header[1]) > Number(header[2])) === wantLandscape) return;
        } else if (current !== null && Date.now() - lockedAt >= ROTATE_REFUSED_AFTER_MS) {
          return;
        }
        await sleep(50);
      }
    },
  };
}
