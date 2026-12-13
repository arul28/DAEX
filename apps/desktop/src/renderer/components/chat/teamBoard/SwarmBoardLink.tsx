import { useContext, type ReactNode } from "react";
import { UsersThree } from "@phosphor-icons/react";
import { useChatRuntimeScope } from "../ChatRuntimeScope";
import { requestOpenTeamBoard } from "./teamBoardModel";
import { TeamBoardAvailableContext } from "./teamBoardContext";

/**
 * Antigravity's own Swarm UI link (`sidecar://swarm/swarm_board/...`) in an
 * answer: it opens this chat's team board. With no board behind the chat it
 * stays the agent's words, not a dead link. Reads the chat from context, so
 * the markdown renderers around it do not change when the chat does.
 */
export function SwarmBoardLink({ children }: { children: ReactNode }) {
  const available = useContext(TeamBoardAvailableContext);
  const { sessionId } = useChatRuntimeScope();
  if (!available) return <span>{children}</span>;
  return (
    <button
      type="button"
      onClick={() => requestOpenTeamBoard(sessionId)}
      title="Open this chat's team board"
      className="mx-0.5 inline-flex items-center gap-1 rounded-md border border-fg/[0.1] bg-fg/[0.03] px-1.5 py-px align-baseline text-[0.92em] text-fg/80 hover:border-fg/[0.2] hover:text-fg"
    >
      <UsersThree aria-hidden size={13} className="shrink-0 text-sky-400" />
      {children}
    </button>
  );
}
