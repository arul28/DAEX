/**
 * The `screen_control` action domain: `daex screen-control …`, for a Scout on the person's
 * own screen. It only reads arguments; `screenControlService.ts` decides.
 */
import {
  SCREEN_CONTROL_ANNOTATION_KINDS, SCREEN_CONTROL_INPUT_OPS, SCREEN_CONTROL_SESSION_MODES, SCREEN_CONTROL_PLACEMENTS, SCREEN_CONTROL_MODIFIERS, SCREEN_CONTROL_TONES,
  SCREEN_CONTROL_WINDOW_OPS, type ScreenControlLookScope, type ScreenControlPoint, type ScreenControlTarget, type ScreenControlTargetContext,
} from "../../../../shared/types/cuaScreenControl";
import { createDomainArgReaders } from "../../adeActions/domainArgs";
import type { ScreenControlCall, ScreenControlGoalServices, ScreenControlService } from "./screenControlService";

export type ScreenControlActionRuntime = {
  screenControlService?: ScreenControlService | null;
  /** Reflex's models, for this chat. */
  screenControlGoalServices?: ((chatSessionId: string) => ScreenControlGoalServices) | null;
};
type OpaqueService = Record<string, (args?: unknown) => unknown>;

const { objectArgs, optionalString, requiredString, optionalNumber, enumValue } = createDomainArgReaders("screen_control");
const MAX_TEXT = 4_000;

/** The RPC server stamps both fields. A caller's own words for them never get here. */
const callOf = (args: unknown): ScreenControlCall => ({
  chatSessionId: optionalString(args, "chatSessionId"), remote: objectArgs(args).remoteCaller === true,
});

function targetOf(args: unknown): ScreenControlTarget | undefined {
  const text = optionalString(args, "onText");
  if (text) return { text };
  const x = optionalNumber(args, "x");
  const y = optionalNumber(args, "y");
  if (x == null && y == null) return undefined;
  if (x == null || y == null) throw new Error("screen_control: a position needs both x and y.");
  return { x, y };
}

function readPoint(raw: unknown): ScreenControlPoint {
  if (Array.isArray(raw) && raw.length === 2 && typeof raw[0] === "number" && typeof raw[1] === "number" && Number.isFinite(raw[0]) && Number.isFinite(raw[1])) {
    return { x: raw[0], y: raw[1] };
  }
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.x === "number" && typeof rec.y === "number" && Number.isFinite(rec.x) && Number.isFinite(rec.y)) {
      return { x: rec.x, y: rec.y };
    }
  }
  throw new Error("screen_control: expected a point as { x, y } or [x, y].");
}

function readPoints(raw: unknown): ScreenControlPoint[] {
  if (!Array.isArray(raw) || raw.length < 2) throw new Error("screen_control: expected an array of at least 2 points.");
  return raw.map(readPoint);
}

function readStrokes(raw: unknown): ScreenControlPoint[][] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("screen_control: strokes requires at least one polyline.");
  return raw.map(readPoints);
}

function readTargetContext(raw: unknown): ScreenControlTargetContext | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const ctx: ScreenControlTargetContext = {};
  if (typeof rec.app === "string" && rec.app.trim()) ctx.app = rec.app.trim();
  if (typeof rec.owner === "string" && rec.owner.trim()) ctx.owner = rec.owner.trim();
  if (typeof rec.pid === "number" && Number.isInteger(rec.pid) && rec.pid > 0) ctx.pid = rec.pid;
  if (typeof rec.windowId === "number" && Number.isInteger(rec.windowId) && rec.windowId > 0) ctx.windowId = rec.windowId;
  if (typeof rec.profile === "string" && rec.profile.trim()) ctx.profile = rec.profile.trim();
  if (typeof rec.account === "string" && rec.account.trim()) ctx.account = rec.account.trim();
  return Object.keys(ctx).length > 0 ? ctx : null;
}

export function buildScreenControlDomainService(runtime: ScreenControlActionRuntime): OpaqueService | null {
  const service = runtime.screenControlService;
  if (!service) return null;
  return {
    getStatus: (args) => service.status(callOf(args)),
    start: (args) => {
      const record = objectArgs(args);
      return service.start(callOf(args), {
        mode: enumValue(record.mode ?? "teach", "mode", SCREEN_CONTROL_SESSION_MODES, "start"),
        targetContext: readTargetContext(record.targetContext),
      });
    },
    stop: (args) => service.stop(callOf(args), { person: objectArgs(args).person === true }),
    look: (args) => service.look(callOf(args), {
      displayId: optionalNumber(args, "displayId"),
      windowId: optionalNumber(args, "windowId"),
      ...(objectArgs(args).scope != null
        ? { scope: enumValue(objectArgs(args).scope, "scope", ["auto", "window", "display"] as const satisfies readonly ScreenControlLookScope[], "look") }
        : {}),
    }),
    annotate: (args) => {
      const record = objectArgs(args);
      if (record.kind === "say") return service.say(callOf(args), requiredString(args, "label", "annotate"));
      const kind = enumValue(record.kind, "kind", SCREEN_CONTROL_ANNOTATION_KINDS, "annotate");
      if (kind === "strokes") {
        return service.annotate(callOf(args), {
          kind,
          strokes: readStrokes(record.strokes ?? (record.points ? [record.points] : undefined)),
          strokeWidth: optionalNumber(args, "strokeWidth") ?? optionalNumber(args, "width") ?? undefined,
          label: optionalString(args, "label") ?? undefined,
          tone: enumValue(record.tone ?? "cyan", "tone", SCREEN_CONTROL_TONES, "annotate"),
          id: optionalString(args, "id") ?? undefined,
        });
      }
      const target = targetOf(args);
      if (!target) throw new Error("screen_control.annotate requires a position (x and y) or onText.");
      return service.annotate(callOf(args), {
        kind,
        target,
        width: optionalNumber(args, "width") ?? undefined,
        height: optionalNumber(args, "height") ?? undefined,
        label: optionalString(args, "label") ?? undefined,
        tone: enumValue(record.tone ?? "cyan", "tone", SCREEN_CONTROL_TONES, "annotate"),
        id: optionalString(args, "id") ?? undefined,
      });
    },
    clear: (args) => service.clear(callOf(args), { id: optionalString(args, "id") }),
    input: (args) => {
      const record = objectArgs(args);
      if ((SCREEN_CONTROL_WINDOW_OPS as readonly unknown[]).includes(record.op)) {
        const op = enumValue(record.op, "op", SCREEN_CONTROL_WINDOW_OPS, "input");
        const windowId = optionalNumber(args, "windowId") ?? undefined;
        return service.window(callOf(args), {
          op,
          // An exact windowId may stand in for the app; the helper resolves and re-checks its owner.
          app: windowId != null ? optionalString(args, "app") ?? undefined : requiredString(args, "app", "input"),
          placement: op === "tile" ? enumValue(record.placement, "placement", SCREEN_CONTROL_PLACEMENTS, "input") : undefined,
          ...(windowId != null ? { windowId } : {}),
        });
      }
      const op = enumValue(record.op, "op", SCREEN_CONTROL_INPUT_OPS, "input");
      const text = typeof record.text === "string" ? record.text : undefined;
      if (op === "type" && (!text || text.length > MAX_TEXT)) throw new Error(`screen_control.input: type needs 1 to ${MAX_TEXT} characters of text.`);
      const modifiers = Array.isArray(record.modifiers)
        ? record.modifiers.map((modifier) => enumValue(modifier, "modifier", SCREEN_CONTROL_MODIFIERS, "input"))
        : undefined;
      return service.input(callOf(args), {
        op,
        target: op === "drag" ? undefined : targetOf(args),
        points: op === "drag" ? readPoints(record.points) : undefined,
        text: op === "type" ? text : undefined,
        key: op === "press" ? requiredString(args, "key", "input") : undefined,
        button: enumValue(record.button ?? "left", "button", ["left", "right"] as const, "input"),
        count: optionalNumber(args, "count") ?? 1,
        modifiers,
        dx: optionalNumber(args, "dx") ?? 0,
        dy: optionalNumber(args, "dy") ?? 0,
        intent: optionalString(args, "intent") ?? undefined,
      });
    },
    do: async (args) => {
      const call = callOf(args);
      const goal = requiredString(args, "goal", "do");
      const maxSteps = optionalNumber(args, "maxSteps") ?? 8;
      if (goal.length > 2_000 || !Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 32) {
        throw new Error("Expected a goal and a limit of 1–32 steps.");
      }
      const result = await service.do(call, { goal, maxSteps, displayId: optionalNumber(args, "displayId") },
        call.chatSessionId ? runtime.screenControlGoalServices?.(call.chatSessionId) ?? {} : {});
      return { ...result, ok: result.status === "done" };
    },
  };
}
