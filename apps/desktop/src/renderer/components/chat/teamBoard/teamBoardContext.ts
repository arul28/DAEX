import { createContext } from "react";

/**
 * Whether the chat on screen can show a team board. The transcript's team
 * card and the swarm link draw as buttons only then: a personal, scout or
 * shared-lane chat's API has no team board, and neither does a pane with no
 * chat or a subagent's view.
 */
export const TeamBoardAvailableContext = createContext(false);
