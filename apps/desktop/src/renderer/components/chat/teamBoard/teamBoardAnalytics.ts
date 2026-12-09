import type { TeamBoardProvider } from "../../../../shared/types/teamBoard";

/**
 * The team board's adoption fact (`docs/logging.md`): a chat's team board was
 * opened, by the kind of team. Emitted from the renderer because opening a
 * view has no backend mutation. Coarse and closed: the kind only, never the
 * team, the chat, a member or a post. A per-kind 24-hour deduplication key
 * holds it to at most 2 events per installation per UTC day, inside the
 * existing `ade_feature_used` limits; no ceiling was raised.
 */
const DAY_MS = 24 * 60 * 60_000;

export function captureTeamBoardOpened(provider: TeamBoardProvider): void {
  const outcome = `team_${provider}`;
  void window.ade?.analytics?.capture({
    event: "ade_feature_used",
    properties: { feature: "work", action: "team_board_opened", outcome, source: "renderer_route" },
    dedupeKey: `team_board_opened:${outcome}`,
    minimumIntervalMs: DAY_MS,
  }).catch(() => undefined);
}
