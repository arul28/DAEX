import { useEffect, useMemo, useState } from "react";
import { normalizeGitRemoteIdentity } from "../../../../shared/crossMachineHandoff";
import { unwrapParentSessionId } from "../../../../shared/sessionSpawnNesting";
import { captureError } from "../../../../shared/sentry/capture";
import type { TerminalSessionSummary } from "../../../../shared/types/sessions";
import { listSessionsCached, WORK_SESSION_LIST_QUERY } from "../../../lib/sessionListCache";
import { isStructurallyEqual, useStableIdentity } from "../../../lib/stableIdentity";
import { useAccountProjectList, useThisMachineKey } from "../../../state/accountProjectListStore";
import { useRootAppStore } from "../../../state/appStore";
import { useChatLaunchRowSources } from "../../../state/chatLaunchStore";
import { useAccountSavedChats } from "../../../state/savedChatsOfOrigin";
import { chatKeyOf, cloudUseGroups, currentPr, type CloudChatFact, type CloudLanePr, type CloudUseGroup } from "./cloudUse";
import type { DashLane } from "./cloudDashboardModel";

const OWN_CHATS_READ_GAP_MS = 3_000;
const NO_SESSIONS: readonly TerminalSessionSummary[] = [];

const timeOf = (value: string | null | undefined): number => {
  const at = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : 0;
};

/**
 * What uses the account's computers, from what the window already has: the
 * account's saved chats (one read a minute at most, on open and focus), the
 * lists of the connected computers, this project's own chats (read again when
 * one changes), and the lanes being set up. No poll, and nothing here wakes a computer.
 */
export function useCloudUseGroups(lanes: readonly DashLane[]): CloudUseGroup[] {
  const saved = useAccountSavedChats();
  const slices = useRootAppStore((state) => state.crossMachineLanesByMachineId);
  const binding = useRootAppStore((state) => state.projectBinding);
  const launchSources = useChatLaunchRowSources();
  const projectList = useAccountProjectList();
  // The chats of the project in front, on this computer: a local Lead, or a chat that borrowed a computer.
  const local = binding?.kind === "local" ? binding : null;
  const localKey = local?.key ?? null;
  const thisMachineKey = useThisMachineKey(local != null);
  const [own, setOwn] = useState<{ key: string | null; sessions: readonly TerminalSessionSummary[] }>({ key: null, sessions: NO_SESSIONS });
  useEffect(() => {
    if (!local) return undefined;
    let cancelled = false;
    let timer: number | undefined;
    const read = () => {
      timer = undefined;
      listSessionsCached(WORK_SESSION_LIST_QUERY, undefined, local).then(
        (sessions) => { if (!cancelled) setOwn({ key: localKey, sessions }); },
        // Its rows then name their chat by its project.
        (error: unknown) => captureError(error, { fingerprint: ["cloud-dashboard", "own-chats-read"], level: "warning", handled: true }),
      );
    };
    read();
    // A rename, a new Lead or a new chat shows here too; a busy project's changes share one read.
    const unsubscribe = window.ade?.sessions?.onChanged?.(() => { timer ??= window.setTimeout(read, OWN_CHATS_READ_GAP_MS); }, local);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      unsubscribe?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `localKey` is the project in front.
  }, [localKey]);
  const ownSessions = own.key === localKey ? own.sessions : NO_SESSIONS;
  const localOrigin = local?.gitOriginUrl ?? null;

  const users = useMemo(() => {
    const chats = new Map<string, CloudChatFact>();
    const prs = new Map<string, CloudLanePr>();
    const add = (chat: CloudChatFact) => {
      const key = chatKeyOf(chat.chatId);
      const known = chats.get(key);
      chats.set(key, known ? {
        ...known,
        title: known.title ?? chat.title,
        laneId: known.laneId ?? chat.laneId,
        parentChatId: known.parentChatId ?? chat.parentChatId,
        lead: known.lead ?? chat.lead,
        updatedAtMs: Math.max(known.updatedAtMs, chat.updatedAtMs),
        machineKey: known.machineKey ?? chat.machineKey,
        projectOrigin: known.projectOrigin ?? chat.projectOrigin,
        saved: known.saved || chat.saved,
      } : chat);
    };
    const addSession = (session: TerminalSessionSummary, machineKey: string | null, projectOrigin: string | null) => add({
      chatId: session.id,
      title: session.title?.trim() || null,
      laneId: session.laneId || null,
      parentChatId: unwrapParentSessionId(session.orchestrationParentSessionId),
      lead: session.lead ?? null,
      subagent: session.spawnKind === "subagent",
      updatedAtMs: timeOf(session.lastActivityAt ?? session.startedAt),
      machineKey,
      projectOrigin,
      saved: session.cloudSavedCopy === true,
    });
    // Live lists first: their titles and roles are the newest.
    for (const session of ownSessions) addSession(session, thisMachineKey, normalizeGitRemoteIdentity(localOrigin));
    for (const slice of Object.values(slices)) {
      const origin = normalizeGitRemoteIdentity(slice.binding?.gitOriginUrl ?? null);
      for (const session of slice.sessions) addSession(session, slice.accountMachineKey ?? null, origin);
      for (const pr of slice.prs) prs.set(pr.laneId, currentPr(prs.get(pr.laneId), { number: pr.githubPrNumber, state: pr.state }));
    }
    for (const row of saved) {
      add({
        chatId: row.chatId,
        title: row.title?.trim() || null,
        laneId: row.laneId,
        parentChatId: unwrapParentSessionId(row.parentChatId),
        lead: row.lead ?? null,
        subagent: row.spawnKind === "subagent",
        updatedAtMs: row.updatedAt,
        machineKey: row.machineKey,
        projectOrigin: normalizeGitRemoteIdentity(row.projectKey),
        saved: true,
      });
    }
    const launches = launchSources
      .map((source) => source.snapshot)
      .filter((launch) => launch.cloud && !launch.cloud.computerGone && (launch.phase === "running" || launch.phase === "awaiting-client" || launch.phase === "failed"));
    return { chats, prs, launches, projects: projectList.projects };
  }, [launchSources, localOrigin, ownSessions, projectList.projects, saved, slices, thisMachineKey]);
  // The lists above change with every message anywhere; the rows only when what they say does.
  return useStableIdentity(useMemo(() => cloudUseGroups(lanes, users), [lanes, users]), isStructurallyEqual);
}
