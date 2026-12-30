import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { HandGrabbing, HandWaving } from "@phosphor-icons/react";
import type { ToolHold, ToolHoldKind } from "../../../shared/types/toolHolds";
import { toolHoldNoun } from "../../../shared/types/toolHolds";
import type { OpenProjectBinding } from "../../../shared/types";
import type { WorkSidebarTab } from "../../state/appStore";
import { useBrowserSignInWaiting, useChatToolHolds } from "../../state/toolHoldStore";
import { handBackChatTool, holdKindForWorkTool, takeOverChatTool } from "../../lib/toolHoldActions";
import { HandBackNote, heldFrameStyle, holdElapsedText, holdTint, type HandBackHandler } from "./toolHoldUi";
import { workToolDefinition } from "./workTools";
import { useTicker } from "../../lib/ticker";
import { cn } from "../ui/cn";
import { WORK_TOOL_CHROME_CHIP, WORK_TOOL_CHROME_ROW } from "./workToolChrome";

/**
 * The one chrome row above a tool: whose it is on the left (`leading`, the
 * machine menu), who has it on the right.
 *
 * - The agent drives it (`agentActivity`): what it is doing, and Take over
 *   where there is something to take (`onTakeOver`).
 * - The agent handed it over (`waiting`): why, how long it has waited, Take over.
 * - The person has it (`held`): "You're in control", the time, a one-line note
 *   for the agent, and Done — hand back. Enter in the note hands back too.
 * - Nobody does: `leading` alone. The person can just use the tool, so the row
 *   says nothing and offers nothing.
 *
 * Who may press what is the brain's (`shared/types/toolHolds.ts`).
 */
export function ToolHoldBar({
  noun,
  color,
  hold,
  agentActivity,
  leading = null,
  onTakeOver,
  onHandBack,
  testIdPrefix = "work-tool",
}: {
  noun: string;
  color: string;
  hold: ToolHold | null;
  /** What the agent is doing with the tool now; null when it is not using it. */
  agentActivity: string | null;
  /** The machine menu. Not shown while the person holds the tool: it stays where it is. */
  leading?: ReactNode;
  /** Null when there is nothing to take over (no live device). */
  onTakeOver: (() => void) | null;
  onHandBack: HandBackHandler;
  testIdPrefix?: string;
}) {
  const phase = hold?.phase ?? null;
  const nowMs = useTicker(1_000, phase != null);
  const style = { ["--tool-color" as string]: color } as CSSProperties;

  if (phase === "held") {
    // A touch's hold on a device (`useToolHandoff.touch`) goes back on its
    // own. A quiet screen hold is the copilot's brake, which does not.
    const touchHold = hold?.quiet && (hold.kind === "ios" || hold.kind === "android");
    let reasonLine: string | null = null;
    if (hold?.reason) reasonLine = hold.reason;
    else if (touchHold) reasonLine = `The agent waits while you use the ${noun}. It goes back a minute after your last touch.`;
    return (
      <div
        className={cn(WORK_TOOL_CHROME_ROW, "h-auto min-h-10 flex-wrap gap-x-2 gap-y-1 px-3 py-1.5")}
        style={{ ...style, background: holdTint(color, 13), borderColor: holdTint(color, 40) }}
        data-testid={`${testIdPrefix}-held-bar`}
        role="status"
        aria-live="polite"
      >
        <span
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 font-sans text-[11.5px] font-semibold text-fg"
          style={{ background: holdTint(color, 26) }}
          title={`The agent can't touch the ${noun} until you hand it back.`}
        >
          <span aria-hidden="true" className="relative inline-flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full rounded-full opacity-60 motion-safe:animate-ping" style={{ background: color }} />
            <span className="relative inline-flex h-2 w-2 rounded-full" style={{ background: color }} />
          </span>
          You're in control
        </span>
        <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-fg/70" title="How long you've had it">
          {holdElapsedText(hold?.takenAt ?? hold?.startedAt, nowMs)}
        </span>
        {reasonLine ? (
          <span className="min-w-[8rem] flex-1 truncate font-sans text-[12px] text-fg/70" title={hold?.reason ?? undefined}>
            {reasonLine}
          </span>
        ) : null}
        {/* Wraps under the status in a narrow pane; the button never leaves the row. */}
        <div className="flex min-w-0 flex-[1_1_14rem] items-center gap-1.5">
          <HandBackNote
            onHandBack={onHandBack}
            size="bar"
            accent={color}
            title={`Give the ${noun} back to the agent`}
            testIdPrefix={`${testIdPrefix}-hand-back`}
          />
        </div>
      </div>
    );
  }

  if (phase === "waiting") {
    return (
      <div
        className={cn(WORK_TOOL_CHROME_ROW, "h-auto min-h-10 flex-wrap gap-x-2 gap-y-1 py-1.5", leading ? "pl-2 pr-3" : "px-3")}
        style={{ ...style, background: holdTint(color, 9) }}
        data-testid={`${testIdPrefix}-waiting-bar`}
      >
        {leading}
        {/* What it asks for matters more than one line: this half wraps under the menu in a narrow pane. */}
        <div className="flex min-w-0 flex-[1_1_16rem] items-center gap-2">
          <span role="status" className="inline-flex min-w-0 flex-1 items-center gap-2 font-sans text-[12.5px] text-fg/85" title={hold?.reason ?? undefined}>
            <HandWaving size={15} weight="fill" className="shrink-0" style={{ color }} aria-hidden="true" />
            <span className="min-w-0 truncate">
              <span className="font-semibold text-fg">The agent needs you</span>
              {hold?.reason ? <span className="text-fg/70">: {hold.reason}</span> : null}
            </span>
          </span>
          <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-fg/55" title="How long it has waited">
            {holdElapsedText(hold?.startedAt, nowMs)}
          </span>
          {onTakeOver ? (
            <button
              type="button"
              onClick={onTakeOver}
              className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[7px] px-2.5 font-sans text-[12px] font-semibold text-white transition-[filter] duration-[120ms] hover:brightness-110"
              style={{ background: color }}
              data-testid={`${testIdPrefix}-take-over`}
            >
              <HandGrabbing size={13} weight="fill" aria-hidden="true" />
              Take over
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  if (!agentActivity) {
    return leading ? <div className={WORK_TOOL_CHROME_ROW} style={style} data-testid={`${testIdPrefix}-machine-bar`}>{leading}</div> : null;
  }
  // A narrow row belongs to the tool: "an element on the simulator" says nothing more there.
  const said = agentActivity.replace(/(?: an element)?(?: (?:on|in) the (?:simulator|emulator|browser|screen))?…?$/i, "");
  const activity = `${said.charAt(0).toLowerCase()}${said.slice(1)}`;
  return (
    <div className={cn(WORK_TOOL_CHROME_ROW, "gap-2", leading ? "px-2" : "pl-3 pr-2")} style={style} data-testid={`${testIdPrefix}-agent-bar`}>
      {leading}
      <div className={cn("flex min-w-0 flex-1 items-center gap-2", leading && "justify-end")}>
        <span aria-hidden="true" className="ade-tool-tile-dot ade-tool-agent-dot" style={{ background: "var(--tool-color)" }} />
        <span className={cn("min-w-0 truncate font-sans text-[12px] text-muted-fg", !leading && "flex-1")} title={`Agent: ${agentActivity}`}>
          <span className="font-medium text-fg/85">Agent</span>: {activity}
        </span>
        {onTakeOver ? <TakeOverChip noun={noun} agentIdle={false} onTakeOver={onTakeOver} testIdPrefix={testIdPrefix} /> : null}
      </div>
    </div>
  );
}

function TakeOverChip({ noun, agentIdle, onTakeOver, testIdPrefix }: {
  noun: string;
  agentIdle: boolean;
  onTakeOver: () => void;
  testIdPrefix: string;
}) {
  return (
    <button
      type="button"
      className={cn(WORK_TOOL_CHROME_CHIP, "shrink-0")}
      onClick={onTakeOver}
      // Idle, the person can already use it: a take-over only keeps the agent off.
      title={agentIdle
        ? `Optional. Keeps the agent off the ${noun} until you hand it back.`
        : `Use the ${noun} yourself. The agent's actions on it are paused until you hand it back.`}
      data-testid={`${testIdPrefix}-take-over`}
    >
      <HandGrabbing size={13} weight="fill" />
      <span>Take over</span>
    </button>
  );
}

type StripTakeOver = {
  chatSessionId: string;
  kind: ToolHoldKind;
  holdId: string | null;
  pin: OpenProjectBinding | null;
  left: boolean;
};

function letGoStripTakeOver(taken: StripTakeOver): void {
  void handBackChatTool({
    chatSessionId: taken.chatSessionId,
    kind: taken.kind,
    pin: taken.pin,
    released: true,
    holdId: taken.holdId,
  });
}

/**
 * The hold row and frame for one open tool of a chat, outside the Work
 * sidebar (a scout's panel, a personal chat's browser): the same presses, on
 * the brain `pin` names.
 */
export function ChatToolHoldStrip({
  chatSessionId,
  tool,
  pin,
  laneId,
  agentActivity,
  takeOverSlot,
  testIdPrefix,
  children,
}: {
  chatSessionId: string | null;
  tool: WorkSidebarTab;
  /** The brain that runs the chat; null for this window's own. */
  pin: OpenProjectBinding | null;
  laneId: string | null;
  /** What the agent does with the tool now; null shows no row, since the person can just use it. */
  agentActivity?: string | null;
  /**
   * The host's own row takes the Take over button here (null until it is on
   * screen), so the tool has no row above it until it is in a person's hands.
   */
  takeOverSlot?: HTMLElement | null;
  testIdPrefix: string;
  children: ReactNode;
}) {
  const kind = holdKindForWorkTool(tool);
  const holds = useChatToolHolds(chatSessionId, laneId);
  const hold = kind ? holds.get(kind) ?? null : null;
  // The tab is the person's for a sign-in: the browser's own bar says so and
  // has its Hand back, so no line here says that the agent uses it.
  const signInWaiting = useBrowserSignInWaiting(chatSessionId) && kind === "browser";
  const color = workToolDefinition(tool)?.color ?? "#8b8bf5";
  // A take-over made here goes back to the agent when the person leaves this
  // view, as the Work pane's does. An agent's hand-off stays theirs until Done.
  // Keyed on the chat and tool: moving to another one lets go too. The brain
  // ends only the hold named, so a newer take-over elsewhere stays open.
  // Recorded before the call: a take-over still in flight when the person
  // leaves (`left`) is let go as soon as its answer names the hold.
  const takenHere = useRef<StripTakeOver | null>(null);
  useEffect(() => () => {
    const taken = takenHere.current;
    takenHere.current = null;
    if (!taken) return;
    taken.left = true;
    if (taken.holdId) letGoStripTakeOver(taken);
  }, [chatSessionId, kind]);
  if (!kind || !chatSessionId) return <>{children}</>;
  const noun = toolHoldNoun(kind);
  // A lane-mate's hold on the lane's screen or device is that chat's to take and end.
  const holdChat = hold?.chatSessionId ?? chatSessionId;
  const takeOver = () => {
    const taken: StripTakeOver = { chatSessionId: holdChat, kind, holdId: null, pin, left: false };
    takenHere.current = taken;
    void takeOverChatTool({ chatSessionId: holdChat, kind, laneId, pin }).then((hold) => {
      // Not taken, or the agent's own hand-off: not this view's to let go of.
      if (!hold || hold.origin !== "person") {
        if (takenHere.current === taken) takenHere.current = null;
        return;
      }
      taken.holdId = hold.holdId;
      if (taken.left) letGoStripTakeOver(taken);
    });
  };
  const slotted = takeOverSlot !== undefined;
  return (
    <div className="flex h-full min-h-0 flex-col">
      {slotted && takeOverSlot && !hold && !signInWaiting ? createPortal(
        <TakeOverChip noun={noun} agentIdle={!agentActivity} onTakeOver={takeOver} testIdPrefix={testIdPrefix} />,
        takeOverSlot,
      ) : null}
      <ToolHoldBar
        noun={noun}
        color={color}
        hold={hold}
        agentActivity={signInWaiting || slotted ? null : agentActivity ?? null}
        onTakeOver={takeOver}
        onHandBack={(note) => {
          takenHere.current = null;
          return handBackChatTool({ chatSessionId: holdChat, kind, note, pin });
        }}
        testIdPrefix={testIdPrefix}
      />
      <div className="min-h-0 flex-1" style={hold?.phase === "held" ? heldFrameStyle(color) : undefined} data-tool-held={hold?.phase === "held" ? "" : undefined}>
        {children}
      </div>
    </div>
  );
}
