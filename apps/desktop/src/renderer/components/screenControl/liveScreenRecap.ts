export const LIVE_SCREEN_RECAP_PREFIX = "Live Screen · ";

/**
 * True when a transcript `system_notice` is a grouped Live Screen session recap
 * emitted by `scoutLiveScreenService` (collapsible recap card instead of a quiet line).
 */
export function isLiveScreenRecapNotice(event: {
  type?: string;
  noticeKind?: string;
  message?: string;
}): boolean {
  return (
    event.type === "system_notice"
    && event.noticeKind === "info"
    && typeof event.message === "string"
    && event.message.startsWith(LIVE_SCREEN_RECAP_PREFIX)
  );
}

export function parseLiveScreenRecapLines(detail: unknown): string[] {
  if (typeof detail !== "string") return [];
  return detail
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}
