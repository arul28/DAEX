/**
 * The `copilot` action domain: `daex copilot …`, for a Scout on the person's
 * own screen. It only reads arguments; `copilotService.ts` decides.
 */
import {
  COPILOT_ANNOTATION_KINDS, COPILOT_INPUT_OPS, COPILOT_MODES, COPILOT_PLACEMENTS, COPILOT_MODIFIERS, COPILOT_TONES, type CopilotTarget,
} from "../../../../shared/types/cuaCopilot";
import { createDomainArgReaders } from "../../adeActions/domainArgs";
import type { CopilotCall, CopilotGoalServices, CopilotService } from "./copilotService";

export type CopilotActionRuntime = {
  copilotService?: CopilotService | null;
  /** Reflex's models, for this chat. */
  copilotGoalServices?: ((chatSessionId: string) => CopilotGoalServices) | null;
};
type OpaqueService = Record<string, (args?: unknown) => unknown>;

const { objectArgs, optionalString, requiredString, optionalNumber, enumValue } = createDomainArgReaders("copilot");
const MAX_TEXT = 4_000;

/** The RPC server stamps both fields. A caller's own words for them never get here. */
const callOf = (args: unknown): CopilotCall => ({
  chatSessionId: optionalString(args, "chatSessionId"), remote: objectArgs(args).remoteCaller === true,
});

function targetOf(args: unknown): CopilotTarget | undefined {
  const text = optionalString(args, "onText");
  if (text) return { text };
  const x = optionalNumber(args, "x");
  const y = optionalNumber(args, "y");
  if (x == null && y == null) return undefined;
  if (x == null || y == null) throw new Error("copilot: a position needs both x and y.");
  return { x, y };
}

export function buildCopilotDomainService(runtime: CopilotActionRuntime): OpaqueService | null {
  const service = runtime.copilotService;
  if (!service) return null;
  return {
    getStatus: (args) => service.status(callOf(args)),
    start: (args) => service.start(callOf(args), { mode: enumValue(objectArgs(args).mode ?? "teach", "mode", COPILOT_MODES, "start") }),
    stop: (args) => service.stop(callOf(args), { person: objectArgs(args).person === true }),
    look: (args) => service.look(callOf(args), { displayId: optionalNumber(args, "displayId") }),
    annotate: (args) => {
      if (objectArgs(args).kind === "say") return service.say(callOf(args), requiredString(args, "label", "annotate"));
      const target = targetOf(args);
      if (!target) throw new Error("copilot.annotate requires a position (x and y) or onText.");
      return service.annotate(callOf(args), {
        kind: enumValue(objectArgs(args).kind, "kind", COPILOT_ANNOTATION_KINDS, "annotate"),
        target,
        width: optionalNumber(args, "width") ?? undefined,
        height: optionalNumber(args, "height") ?? undefined,
        label: optionalString(args, "label") ?? undefined,
        tone: enumValue(objectArgs(args).tone ?? "cyan", "tone", COPILOT_TONES, "annotate"),
        id: optionalString(args, "id") ?? undefined,
      });
    },
    clear: (args) => service.clear(callOf(args), { id: optionalString(args, "id") }),
    input: (args) => {
      const record = objectArgs(args);
      if (record.op === "open" || record.op === "focus" || record.op === "tile") {
        return service.window(callOf(args), {
          op: record.op, app: requiredString(args, "app", "input"),
          placement: record.op === "tile" ? enumValue(record.placement, "placement", COPILOT_PLACEMENTS, "input") : undefined,
        });
      }
      const op = enumValue(record.op, "op", COPILOT_INPUT_OPS, "input");
      const text = typeof record.text === "string" ? record.text : undefined;
      if (op === "type" && (!text || text.length > MAX_TEXT)) throw new Error(`copilot.input: type needs 1 to ${MAX_TEXT} characters of text.`);
      const modifiers = Array.isArray(record.modifiers)
        ? record.modifiers.map((modifier) => enumValue(modifier, "modifier", COPILOT_MODIFIERS, "input"))
        : undefined;
      return service.input(callOf(args), {
        op,
        target: targetOf(args),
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
        call.chatSessionId ? runtime.copilotGoalServices?.(call.chatSessionId) ?? {} : {});
      return { ...result, ok: result.status === "done" };
    },
  };
}
