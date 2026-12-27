import { CaretRight, UsersThree } from "@phosphor-icons/react";
import type { TeamBoardSnapshot } from "../../../../shared/types/teamBoard";
import { awayRunningWorkLabel, useChatActionsAvailabilityContext } from "../chatActionsCloudState";
import { groupTeamMembers, memberColorFn, teamBoardTitle, teamProviderLabel } from "./teamBoardModel";

/**
 * The chat actions pane's entry for the team a chat runs (beside Claude
 * workflows): its name, who is working, and the way into the full board.
 */
export function ChatTeamActiveCard({ board, onOpen }: { board: TeamBoardSnapshot | null; onOpen: () => void }) {
  const availability = useChatActionsAvailabilityContext();
  if (!board) return null;
  const awayLabel = awayRunningWorkLabel(availability.reachState);
  const workers = board.members.filter((member) => !member.lead);
  // The same counts as the board's header and Members tab: every member, the lead included.
  const groups = groupTeamMembers(board.members);
  const colorOf = memberColorFn(board.members);
  const newest = board.posts.findLast((post) => !post.system) ?? null;
  return (
    <section className="border-b border-fg/[0.04] pb-1" aria-label="Team" data-testid="chat-team-active-card">
      <header className="flex items-center justify-between px-3.5 pb-1 pt-3">
        <span className="flex items-center gap-1.5 font-sans text-[10.5px] font-medium uppercase tracking-[0.06em] text-fg/45">
          <UsersThree aria-hidden size={12} weight="bold" className="shrink-0 text-sky-300/75" />
          Team
        </span>
        <span className="font-sans text-[10.5px] text-fg/35">{teamProviderLabel(board.provider)}</span>
      </header>
      <div className="px-2">
        <button
          type="button"
          onClick={onOpen}
          className="group flex w-full flex-col gap-1 rounded-md px-1.5 py-1.5 text-left hover:bg-fg/[0.03] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent)]"
        >
          <span className="flex w-full items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-fg/85">{teamBoardTitle(board)}</span>
            <span className="flex shrink-0 -space-x-1" aria-hidden>
              {workers.slice(0, 6).map((member) => (
                <span
                  key={member.name}
                  className="h-2.5 w-2.5 rounded-full ring-2 ring-[var(--color-bg)]"
                  style={{ backgroundColor: colorOf(member.name), opacity: member.state === "retired" ? 0.35 : 1 }}
                />
              ))}
            </span>
            <CaretRight aria-hidden size={11} className="shrink-0 text-fg/30 group-hover:text-fg/60" />
          </span>
          <span className="text-[11.5px] tabular-nums text-fg/50">
            {awayLabel && groups.working.length > 0
              ? `${groups.working.length} ${awayLabel}, ${groups.waiting.length} standing by`
              : `${groups.working.length} working, ${groups.waiting.length} standing by`}
            {groups.retired.length ? `, ${groups.retired.length} retired` : ""}
          </span>
          {newest ? (
            <span className="line-clamp-1 text-[11.5px] text-fg/45">
              <span style={{ color: colorOf(newest.author) }}>{newest.author}</span>: {newest.summary ?? newest.text}
            </span>
          ) : null}
        </button>
      </div>
    </section>
  );
}
