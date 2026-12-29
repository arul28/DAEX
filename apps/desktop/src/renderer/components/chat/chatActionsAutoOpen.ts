/**
 * Whether the first tracked action of a chat (a subagent, a task list, a
 * schedule) may slide the actions pane open.
 *
 * Only one that started while the person had the chat on screen may. Opening
 * an existing chat fills in its past actions seconds later, from its history,
 * its follow snapshot or its summary, in any order and through the same paths
 * as live ones, so what tells them apart is when each started.
 *
 * - `none`: nothing tracked yet, so the first action is still to come.
 * - `past`: the chat already had one before it was opened. Its first action is
 *   gone, so the pane stays the person's to open.
 * - `live`: every action started since the chat was opened.
 */
export function chatActionsAutoOpenDecision(
  startedAt: ReadonlyArray<string | null | undefined>,
  /** When the chat came on screen, by the clock of the computer it runs on. */
  openedAtHostMs: number,
): "none" | "past" | "live" {
  if (startedAt.length === 0) return "none";
  // An unreadable time is NaN, which is never "since".
  return startedAt.every((at) => Date.parse(at ?? "") >= openedAtHostMs) ? "live" : "past";
}
