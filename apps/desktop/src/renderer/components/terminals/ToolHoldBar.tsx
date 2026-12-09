import { createContext, useContext, useState, type CSSProperties, type ReactNode } from "react";
import { HandGrabbing, HandPalm, HandWaving } from "@phosphor-icons/react";
import type { ToolHold } from "../../../shared/types/toolHolds";
import { toolHoldNoun } from "../../../shared/types/toolHolds";
import type { OpenProjectBinding } from "../../../shared/types";
import type { WorkSidebarTab } from "../../state/appStore";
import { useChatToolHolds } from "../../state/toolHoldStore";
import { handBackChatTool, holdKindForWorkTool, takeOverChatTool } from "../../lib/toolHoldActions";
import { showToast } from "../app/toast/toastStore";
import { workToolDefinition } from "./workTools";
import { useTicker } from "../../lib/ticker";
import { cn } from "../ui/cn";
import { WORK_TOOL_CHROME_CHIP, WORK_TOOL_CHROME_ROW } from "./workToolChrome";

/** `m:ss`, then `h:mm:ss`: how long the person has had the tool (or the agent has waited). */
export function holdElapsedText(sinceIso: string | null | undefined, nowMs: number): string {
  const since = sinceIso ? Date.parse(sinceIso) : NaN;
  if (!Number.isFinite(since)) return "0:00";
  const total = Math.max(0, Math.floor((nowMs - since) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

/** The tool colour, mixed: the held row's tint and the frame around the tool. */
export function holdTint(color: string, percent: number): string {
  return `color-mix(in srgb, ${color} ${percent}%, transparent)`;
}

/** The frame a held tool sits in, so "the person has it" reads at a glance from across the pane. */
export function heldFrameStyle(color: string): CSSProperties {
  return { boxShadow: `inset 0 0 0 2px ${holdTint(color, 70)}, inset 0 0 24px ${holdTint(color, 14)}` };
}

/**
 * The row above a tool that is, or could be, in a person's hands.
 *
 * - The agent drives it (`agentActivity`): what it is doing, and Take over.
 * - The agent handed it over (`waiting`): why, how long it has waited, Take over.
 * - The person has it (`held`): "You're in control", the time, a one-line note
 *   for the agent, and Done — hand back. Enter in the note hands back too.
 *
 * Nothing else: who may press what is the brain's (`shared/types/toolHolds.ts`).
 */
export function ToolHoldBar({
  noun,
  color,
  hold,
  agentActivity,
  agentIdle = false,
  onTakeOver,
  onHandBack,
  testIdPrefix = "work-tool",
}: {
  noun: string;
  color: string;
  hold: ToolHold | null;
  /** What the agent is doing with the tool now; null when it is not using it. */
  agentActivity: string | null;
  /** The agent is not using the tool now: a still dot, not the live one. */
  agentIdle?: boolean;
  onTakeOver: (() => void) | null;
  onHandBack: (note: string | null) => void;
  testIdPrefix?: string;
}) {
  const phase = hold?.phase ?? null;
  const nowMs = useTicker(1_000, phase != null);
  const [note, setNote] = useState("");
  const style = { ["--tool-color" as string]: color } as CSSProperties;

  if (phase === "held") {
    const handBack = () => {
      const text = note.trim();
      setNote("");
      onHandBack(text || null);
    };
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
        <span className="min-w-[8rem] flex-1 truncate font-sans text-[12px] text-fg/70" title={hold?.reason ?? undefined}>
          {hold?.reason ? hold.reason : `The agent can't touch the ${noun} until you hand it back.`}
        </span>
        {/* Wraps under the status in a narrow pane; the button never leaves the row. */}
        <div className="flex min-w-0 flex-[1_1_17rem] items-center gap-1.5">
          <input
            value={note}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                handBack();
              }
            }}
            maxLength={500}
            placeholder="Note for the agent (optional)"
            aria-label="Note for the agent"
            className="h-7 min-w-0 flex-1 rounded-[7px] border border-fg/[0.10] bg-bg/60 px-2 font-sans text-[12px] text-fg placeholder:text-fg/38 focus:border-[color:var(--tool-color)] focus:outline-none"
            data-testid={`${testIdPrefix}-hand-back-note`}
          />
          <button
            type="button"
            onClick={handBack}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[7px] px-2.5 font-sans text-[12px] font-semibold text-white shadow-sm transition-[filter] duration-[120ms] hover:brightness-110"
            style={{ background: color }}
            title={`Give the ${noun} back to the agent`}
            data-testid={`${testIdPrefix}-hand-back`}
          >
            <HandPalm size={13} weight="fill" aria-hidden="true" />
            Done — hand back
          </button>
        </div>
      </div>
    );
  }

  if (phase === "waiting") {
    return (
      <div
        className={cn(WORK_TOOL_CHROME_ROW, "gap-2 px-3")}
        style={{ ...style, background: holdTint(color, 9) }}
        data-testid={`${testIdPrefix}-waiting-bar`}
        role="status"
      >
        <HandWaving size={15} weight="fill" className="shrink-0" style={{ color }} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate font-sans text-[12.5px] text-fg/85" title={hold?.reason ?? undefined}>
          <span className="font-semibold text-fg">The agent needs you</span>
          {hold?.reason ? <span className="text-fg/70">: {hold.reason}</span> : null}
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
    );
  }

  if (!agentActivity) return null;
  return (
    <div className={cn(WORK_TOOL_CHROME_ROW, "gap-2 px-3")} style={style} data-testid={`${testIdPrefix}-agent-bar`}>
      <span
        aria-hidden="true"
        className={agentIdle ? "ade-tool-tile-dot opacity-40" : "ade-tool-tile-dot ade-tool-agent-dot"}
        style={{ background: "var(--tool-color)" }}
      />
      <span className="min-w-0 flex-1 truncate font-sans text-[12.5px] text-fg/85" title={agentActivity}>
        <span className="font-medium text-fg">Agent</span>
        <span className="text-muted-fg">: </span>
        {agentActivity}
      </span>
      {onTakeOver ? (
        <button
          type="button"
          className={WORK_TOOL_CHROME_CHIP}
          onClick={onTakeOver}
          title={`Use the ${noun} yourself. The agent's actions on it are paused until you hand it back.`}
          data-testid={`${testIdPrefix}-take-over`}
        >
          <HandGrabbing size={13} weight="fill" />
          <span>Take over</span>
        </button>
      ) : null}
    </div>
  );
}

/**
 * The brain a chat surface's hand-off card takes a hold on when the chat pane
 * itself names none: a scout's home, a personal chat's runtime.
 */
export const ToolHoldPinContext = createContext<OpenProjectBinding | null>(null);

export function useToolHoldPin(fallback: OpenProjectBinding | null): OpenProjectBinding | null {
  return useContext(ToolHoldPinContext) ?? fallback;
}

/**
 * The hold row and frame for one open tool of a chat, outside the Work
 * sidebar (a scout's Computer tab, a personal chat's browser): the same
 * presses, on the brain `pin` names.
 */
export function ChatToolHoldStrip({
  chatSessionId,
  tool,
  pin,
  laneId,
  agentActivity,
  testIdPrefix,
  children,
}: {
  chatSessionId: string | null;
  tool: WorkSidebarTab;
  /** The brain that runs the chat; null for this window's own. */
  pin: OpenProjectBinding | null;
  laneId: string | null;
  /** What the agent does with the tool now; a default line offers Take over whenever the tool is open. */
  agentActivity?: string | null;
  testIdPrefix: string;
  children: ReactNode;
}) {
  const kind = holdKindForWorkTool(tool);
  const holds = useChatToolHolds(chatSessionId, laneId);
  const hold = kind ? holds.get(kind) ?? null : null;
  const color = workToolDefinition(tool)?.color ?? "#8b8bf5";
  if (!kind || !chatSessionId) return <>{children}</>;
  const noun = toolHoldNoun(kind);
  const fail = (title: string) => (error: unknown) => {
    showToast({ tone: "error", title, message: error instanceof Error ? error.message : String(error), report: false });
  };
  return (
    <div className="flex h-full min-h-0 flex-col">
      <ToolHoldBar
        noun={noun}
        color={color}
        hold={hold}
        agentActivity={agentActivity ?? `It can use the ${noun}. Take over to use it yourself.`}
        agentIdle={!agentActivity}
        onTakeOver={() => {
          void takeOverChatTool({ chatSessionId: hold?.chatSessionId ?? chatSessionId, kind, laneId, pin })
            .then((taken) => {
              if (!taken) showToast({ tone: "warning", title: "Couldn't take over", message: "The computer that runs this chat isn't connected.", report: false });
            })
            .catch(fail("Couldn't take over"));
        }}
        onHandBack={(note) => {
          // A lane-mate's hold on the lane's screen or device is that chat's to end.
          void handBackChatTool({ chatSessionId: hold?.chatSessionId ?? chatSessionId, kind, note, pin }).catch(fail("Couldn't hand it back"));
        }}
        testIdPrefix={testIdPrefix}
      />
      <div className="min-h-0 flex-1" style={hold?.phase === "held" ? heldFrameStyle(color) : undefined} data-tool-held={hold?.phase === "held" ? "" : undefined}>
        {children}
      </div>
    </div>
  );
}
