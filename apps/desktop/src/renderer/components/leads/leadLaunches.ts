import { useMemo } from "react";
import { BRAND } from "../../../shared/brand";
import type { TerminalSessionSummary } from "../../../shared/types";
import { chatLaunchAwaitsHostRow, useManagedChatLaunchSources } from "../../state/chatLaunchStore";
import { mergeChatLaunchRows, shouldListChatLaunchRow } from "../chat/launch/chatLaunchSynthetic";
import type { LeadCrossMachineSlice } from "./leadApi";

const NO_SLICES: Readonly<Record<string, LeadCrossMachineSlice>> = {};
const NO_SESSIONS: readonly TerminalSessionSummary[] = [];

/**
 * The chats a Lead (or its crew) started whose lane is still being set up, one
 * slice per launch. No session list holds them yet, and Work already folds their rows
 * inside the Lead, so the Lead's own thread list, badge and footer read them
 * here through `crewOf`. Put these after the real lists: the first row with an id wins.
 */
export function useLaunchingLeadSlices(
  sessionId: string | null | undefined,
  isLead: boolean,
): Readonly<Record<string, LeadCrossMachineSlice>> {
  const sources = useManagedChatLaunchSources(sessionId, isLead);
  return useMemo(() => {
    const listed = sources.filter((source) => shouldListChatLaunchRow(source.snapshot) || chatLaunchAwaitsHostRow(source));
    if (listed.length === 0) return NO_SLICES;
    return Object.fromEntries(listed.map((source) => {
      const { cloud, launchId } = source.snapshot;
      const machineId = `__launch__:${launchId}`;
      return [machineId, {
        machineId,
        machineName: cloud ? BRAND.CLOUD_NAME : "",
        // Until its project is there, the chat has no computer of its own to be read from.
        binding: cloud?.binding ?? null,
        lanes: [],
        sessions: mergeChatLaunchRows([], [source]),
      }];
    }));
  }, [sources]);
}

/** {@link useLaunchingLeadSlices}, as plain rows. */
export function useLaunchingLeadChildren(sessionId: string | null | undefined, isLead: boolean): readonly TerminalSessionSummary[] {
  const slices = useLaunchingLeadSlices(sessionId, isLead);
  return useMemo(() => (slices === NO_SLICES ? NO_SESSIONS : Object.values(slices).flatMap((slice) => slice.sessions)), [slices]);
}
