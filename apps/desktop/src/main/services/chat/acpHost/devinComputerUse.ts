/**
 * Devin's request to control the person's computer (its `computer` tool).
 *
 * DAEX's config makes Devin ask before each use, in every mode
 * (`ai/devinAskFirstConfig.ts`). The person answers it: DAEX never does, not in
 * Full access and not for a host policy that allows it, except after the
 * person's own "Allow for this chat".
 *
 * On 3000.18.13 the request holds only the call's id,
 * `_meta["cognition.ai/computerUsePermission"]: { access: "all_apps" }` and two
 * options, "Allow once" and "Reject". What Devin wants to do is in the
 * `tool_call` sent just before it: `title: "Type in Terminal"`,
 * `rawInput: { action: "type", app: "Terminal", text: "hello world" }`,
 * `_meta["cognition.ai/inferenceToolName"]: "computer"`. A subagent's request
 * looks the same.
 */
import { isRecord } from "../../../../shared/guards";
import type { AcpToolCall, AcpToolCallUpdate } from "./acpProtocolTypes";

const PERMISSION_META = "cognition.ai/computerUsePermission";
const TOOL_NAME_META = "cognition.ai/inferenceToolName";
/** Devin's name for the tool. */
export const DEVIN_COMPUTER_TOOL = "computer";
/** What a call that names nothing to do is titled. */
const UNTITLED = "Tool call";
/** Input that Devin's title already says, or that changes nothing for the person. */
const UNSHOWN_INPUT: ReadonlySet<string> = new Set(["action", "app", "foreground", "max_nodes", "reference"]);
const INPUT_LABELS: Readonly<Record<string, string>> = {
  coordinate: "At",
  start_coordinate: "From",
  scroll_direction: "Direction",
  scroll_amount: "Amount",
};

/** Whether a tool call is Devin's `computer`. */
export function isDevinComputerCall(call: Pick<AcpToolCall, "_meta">): boolean {
  return isRecord(call._meta) && call._meta[TOOL_NAME_META] === DEVIN_COMPUTER_TOOL;
}

/** Whether a permission request asks to control the computer. */
export function asksForDevinComputer(asked: Pick<AcpToolCallUpdate, "_meta">): boolean {
  return isRecord(asked._meta) && (asked._meta[PERMISSION_META] != null || asked._meta[TOOL_NAME_META] === DEVIN_COMPUTER_TOOL);
}

/** The request with what its call wants to do; any other request as sent. */
export function completeDevinComputerCall(asked: AcpToolCallUpdate, opened: AcpToolCall | null): AcpToolCallUpdate {
  if (!opened && !asksForDevinComputer(asked)) return asked;
  return {
    ...asked,
    title: asked.title ?? opened?.title,
    rawInput: asked.rawInput ?? opened?.rawInput,
    _meta: { ...asked._meta, [TOOL_NAME_META]: DEVIN_COMPUTER_TOOL },
  };
}

/** What Devin wants to do, for the card: its title, then the input the title leaves out. Null when it does not say. */
export function devinComputerAction(call: Pick<AcpToolCallUpdate, "title" | "rawInput">): string | null {
  const input = isRecord(call.rawInput) ? call.rawInput : {};
  const title = call.title && call.title !== UNTITLED ? call.title : null;
  const action = typeof input.action === "string" ? input.action.replaceAll("_", " ") : null;
  const lines = Object.entries(input).flatMap(([key, value]) => {
    if (UNSHOWN_INPUT.has(key) || value === undefined || value === null || value === "") return [];
    const said = typeof value === "string" ? value
      : Array.isArray(value) && value.every((part) => typeof part === "number") ? value.join(", ")
        : JSON.stringify(value);
    // Text to type is always shown: "Terminal" typed into Terminal is not in the title.
    if (key !== "text" && title?.includes(said)) return [];
    const label = INPUT_LABELS[key] ?? `${key.charAt(0).toUpperCase()}${key.slice(1).replaceAll("_", " ")}`;
    return [`${label}: ${said}`];
  });
  const first = title ?? action;
  if (!title && typeof input.app === "string") lines.unshift(`App: ${input.app}`);
  return first || lines.length ? [first, ...lines].filter(Boolean).join("\n") : null;
}
