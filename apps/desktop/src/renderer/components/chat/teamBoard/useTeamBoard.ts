import { useEffect, useRef, useState } from "react";
import type { TeamBoardArgs, TeamBoardSnapshot } from "../../../../shared/types/teamBoard";
import { useDocumentVisible } from "../../../lib/useDocumentVisible";
import { mergeTeamPosts } from "./teamBoardModel";

/** While a board is shown: a read every 2 s, each costing only what the board gained. */
const LIVE_POLL_MS = 2_000;
/** A chat with no team yet: look again now and then, in case one starts. */
const IDLE_POLL_MS = 10_000;
const ERROR_POLL_MS = 8_000;

export type TeamBoardState = {
  /** The newest read, with every post held so far (not only the last delta). */
  board: TeamBoardSnapshot | null;
  /** `unsupported`: the chat's machine runs a DAEX with no team board. */
  status: "idle" | "loading" | "ready" | "none" | "error" | "unsupported";
  error: string | null;
};

const IDLE: TeamBoardState = { board: null, status: "idle", error: null };

/**
 * Reads a chat's team board while `active` (the board or the chat actions
 * pane is open) and the window is visible; nothing is read otherwise. Each
 * read passes the cursor of the one before, so only new posts travel.
 */
export function useTeamBoard({
  sessionId,
  active,
  fetchBoard,
}: {
  sessionId: string | null;
  active: boolean;
  fetchBoard: ((args: TeamBoardArgs) => Promise<TeamBoardSnapshot | null>) | null;
}): TeamBoardState {
  const [state, setState] = useState<TeamBoardState>(IDLE);
  const fetchRef = useRef(fetchBoard);
  fetchRef.current = fetchBoard;
  const visible = useDocumentVisible();
  // Held across pauses (pane closed, window hidden) so a reopen reads only the delta.
  const heldRef = useRef<{ sessionId: string | null; cursor: string | null; board: TeamBoardSnapshot | null }>({
    sessionId: null,
    cursor: null,
    board: null,
  });

  useEffect(() => {
    if (heldRef.current.sessionId !== sessionId) {
      heldRef.current = { sessionId, cursor: null, board: null };
      setState(IDLE);
    }
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId || !active || !visible) return;
    let cancelled = false;
    let timer: number | null = null;

    const schedule = (ms: number) => {
      if (cancelled) return;
      timer = window.setTimeout(() => {
        timer = null;
        void read();
      }, ms);
    };

    const read = async () => {
      const fetcher = fetchRef.current;
      if (!fetcher) return;
      const held = heldRef.current;
      if (!held.board) setState((prev) => (prev.status === "idle" ? { ...prev, status: "loading" } : prev));
      try {
        const next = await fetcher({ sessionId, cursor: held.cursor });
        if (cancelled || heldRef.current.sessionId !== sessionId) return;
        if (!next) {
          heldRef.current = { sessionId, cursor: null, board: null };
          setState({ board: null, status: "none", error: null });
          schedule(IDLE_POLL_MS);
          return;
        }
        // Another team in the same chat (a new Claude team): start over.
        const sameTeam = held.board?.teamId === next.teamId && held.board.provider === next.provider;
        const base = sameTeam && !next.reset ? held.board!.posts : [];
        const merged = mergeTeamPosts(base, next.posts);
        const board: TeamBoardSnapshot = {
          ...next,
          posts: merged.posts,
          truncatedBefore: (sameTeam && !next.reset ? held.board!.truncatedBefore : false) || next.truncatedBefore || merged.dropped,
        };
        heldRef.current = { sessionId, cursor: next.cursor, board };
        setState({ board, status: "ready", error: null });
        schedule(LIVE_POLL_MS);
      } catch (error) {
        if (cancelled) return;
        const code = error && typeof error === "object" ? (error as { code?: unknown }).code : null;
        if (code === "unsupported_action" || code === "unknown_action") {
          heldRef.current = { sessionId, cursor: null, board: null };
          setState({ board: null, status: "unsupported", error: null });
          schedule(IDLE_POLL_MS);
          return;
        }
        setState((prev) => ({
          ...prev,
          status: prev.board ? prev.status : "error",
          error: error instanceof Error ? error.message : String(error),
        }));
        schedule(ERROR_POLL_MS);
      }
    };

    void read();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [active, sessionId, visible]);

  return state;
}
