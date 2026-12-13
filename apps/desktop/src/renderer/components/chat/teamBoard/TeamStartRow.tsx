import { useContext } from "react";
import { CaretRight, UsersThree } from "@phosphor-icons/react";
import type { TeamStartRenderEvent } from "../chatTranscriptRows";
import { useChatRuntimeScope } from "../ChatRuntimeScope";
import { CHAT_CARD_WIDTH_CLASS } from "../chatCardPrimitives";
import { cn } from "../../ui/cn";
import { requestOpenTeamBoard } from "./teamBoardModel";
import { TeamBoardAvailableContext } from "./teamBoardContext";

/**
 * The transcript's card where the chat starts a team: one click opens the
 * team board. It reads nothing itself; the board reads while it is open.
 */
export function TeamStartRow({ event }: { event: TeamStartRenderEvent }) {
  const { sessionId } = useChatRuntimeScope();
  // No board behind this chat (a personal or scout chat, a subagent's view): no card.
  if (!useContext(TeamBoardAvailableContext)) return null;
  const kind = event.provider === "claude" ? "Agent team" : "Swarm";
  return (
    <div className={cn(CHAT_CARD_WIDTH_CLASS, "min-w-0")} data-team-start={event.provider}>
      <button
        type="button"
        onClick={() => requestOpenTeamBoard(sessionId)}
        className="group flex w-full items-center gap-3 rounded-lg border border-fg/[0.08] bg-fg/[0.02] px-3 py-2 text-left hover:border-fg/[0.16] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent)]"
      >
        <UsersThree aria-hidden size={16} className="shrink-0 text-sky-400" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12.5px] font-medium text-fg/85">
            {event.teamName ? `${kind}: ${event.teamName}` : `${kind} started`}
          </span>
          <span className="block text-[11.5px] text-fg/50">See its posts, members and plan on the team board.</span>
        </span>
        <span className="flex shrink-0 items-center gap-1 text-[12px] text-fg/60 group-hover:text-fg/85">
          Open team board
          <CaretRight aria-hidden size={11} />
        </span>
      </button>
    </div>
  );
}
