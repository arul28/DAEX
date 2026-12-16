/**
 * `daex copilot`: a Scout draws and acts on the person's own screen.
 *
 * cli.ts keeps the dispatch. The argv readers still live there, so the same
 * rule as `cliMacDesktop.ts` applies: neither file may use the other's
 * imports as a value at module scope.
 */
import { formatCuaChanges } from "./lib/cliCua";
import {
  CliUsageError,
  HELP_BY_COMMAND,
  actionStep,
  batchExitCode,
  isRecord,
  unwrapActionEnvelope,
  readCuaGoal,
  readFlag,
  readNumberOption,
  readValue,
  requireTypedText,
  standalonePositionals,
  type CliPlan,
  type JsonObject,
} from "./cli";

const DRAWINGS = new Set(["ring", "arrow", "ripple", "cursor"]);

export function buildCopilotPlan(args: string[]): CliPlan {
  const sub = args.shift()?.toLowerCase() ?? "help";
  if (sub === "help" || sub === "--help" || sub === "-h") return { kind: "help", text: HELP_BY_COMMAND.copilot!.replace("Live Screen Co-Pilot", "Screen control") + `
    $ daex copilot start --mode background         Use supported controls without foreground input
    $ daex copilot open "<app>" | focus "<app>"
    $ daex copilot tile "<app>" left|right|full|top-left|top-right|bottom-left|bottom-right
    $ daex copilot say "<short message>"
` };
  const plan = (action: string, payload: JsonObject = {}, extra: Partial<Extract<CliPlan, { kind: "execute" }>> = {}): CliPlan => {
    if (args.length) throw new CliUsageError(`Unknown for copilot ${sub}: ${args.join(" ")}. Run daex help copilot.`);
    return {
      kind: "execute", label: `copilot ${sub}`, needsLiveRuntime: "Screen control",
      steps: [actionStep("result", "copilot", action, payload)], ...extra,
    };
  };
  const onText = readValue(args, ["--on"]);
  const displayId = readNumberOption(args, ["--display"]);
  const display = displayId == null ? {} : { displayId };
  /** `--on "<text>"`, else the first two positionals. */
  const target = (required: boolean): JsonObject => {
    if (onText) return { onText };
    if (!args.length && !required) return {};
    const [x, y] = args.splice(0, 2).map(Number);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new CliUsageError(`copilot ${sub} needs a place: <x> <y> in the pixels of the newest look, or --on "<text on the screen>".`);
    }
    return { x: x!, y: y! };
  };
  const modifiers = ["cmd", "shift", "option", "control"].filter((name) => readFlag(args, [`--${name}`]));
  const intent = readValue(args, ["--intent"]);
  const input = (op: string, payload: JsonObject): CliPlan =>
    plan("input", { op, ...payload, ...(modifiers.length ? { modifiers } : {}), ...(intent ? { intent } : {}) });

  if (sub === "status") return plan("getStatus");
  if (sub === "start") return plan("start", { mode: readValue(args, ["--mode"]) ?? "teach" });
  if (sub === "stop") return plan("stop");
  if (sub === "look") return plan("look", display);
  if (sub === "clear") {
    const id = args.shift();
    return plan("clear", id ? { id } : {});
  }
  if (sub === "say") return plan("annotate", { kind: "say", label: requireTypedText(args.shift() ?? null, "A short message") });
  if (sub === "open" || sub === "focus" || sub === "tile") {
    const app = requireTypedText(args.shift() ?? null, "An application name");
    const placement = sub === "tile" ? requireTypedText(args.shift() ?? null, "A window placement") : null;
    return plan("input", { op: sub, app, ...(placement ? { placement } : {}) });
  }
  if (DRAWINGS.has(sub)) {
    const payload: JsonObject = { kind: sub };
    for (const [key, value] of Object.entries({
      label: readValue(args, ["--label"]), tone: readValue(args, ["--tone"]), id: readValue(args, ["--id"]),
      width: readNumberOption(args, ["--width"]), height: readNumberOption(args, ["--height"]),
    })) if (value != null) payload[key] = value;
    return plan("annotate", { ...payload, ...target(true) });
  }
  if (sub === "click") {
    const button = readFlag(args, ["--right"]) ? "right" : "left";
    const count = readFlag(args, ["--double"]) ? 2 : 1;
    return input("click", { button, count, ...target(true) });
  }
  if (sub === "scroll") {
    const dy = readNumberOption(args, ["--lines"]) ?? 5;
    const dx = readNumberOption(args, ["--right-lines"]) ?? 0;
    return input("scroll", { dx, dy, ...target(true) });
  }
  if (sub === "type") {
    const text = requireTypedText(readValue(args, ["--value"]) ?? args.shift() ?? null, "The text to type");
    return input("type", { text });
  }
  if (sub === "press") {
    const [key] = standalonePositionals(args);
    if (!key) throw new CliUsageError("copilot press needs a key, for example: daex copilot press return");
    return input("press", { key });
  }
  if (sub === "do") {
    const { noReplay: _noReplay, ...goal } = readCuaGoal(args);
    args.length = 0;
    return plan("do", { ...goal, ...display }, {
      exitCodeFromResult: batchExitCode,
      formatText(value) {
        const result = unwrapActionEnvelope(value);
        const summary = formatCuaChanges(result) ?? "Screen control could not read the result.";
        return isRecord(result) && typeof result.detail === "string" ? summary + "\n" + result.detail : summary;
      },
    });
  }
  throw new CliUsageError(`Unknown copilot command '${sub}'. Run daex help copilot.`);
}
