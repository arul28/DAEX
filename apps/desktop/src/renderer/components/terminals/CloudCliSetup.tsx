import { useCallback, useEffect, useState } from "react";
import { TerminalWindow } from "@phosphor-icons/react";
import { isCloudCliSignInLaunch } from "../../../shared/cloudLaunchCard";
import { chatLaunchStatusLine } from "../../../shared/chatLaunch";
import type { ChatLaunchSnapshot } from "../../../shared/types";
import { launchMayOpenItsSession, markNewDraftRequests } from "../../lib/draftLaunchJobs";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../../state/accountScopedStorage";
import { dismissChatLaunches, useChatLaunchSelector, watchChatLaunch } from "../../state/chatLaunchStore";
import { CloudCliLaunchCard } from "../chat/launch/CloudCliLaunchCard";
import { cn } from "../ui/cn";

type CardSelection = {
  launchId: string;
  instanceId: string;
  project: string;
  account: ReturnType<typeof accountReadStamp>;
  draft: ReturnType<typeof markNewDraftRequests>;
  previousItem: string | null;
};

/** Selecting setup is local. Only the real PTY can enter Work's session router. */
export function useCloudCliSetup(
  projectLaunchIds: ReadonlySet<string>,
  project: string | null,
  activeItemId: string | null,
) {
  const account = useAccountScope();
  const [pick, setPick] = useState<CardSelection | null>(null);
  const leave = useCallback(() => setPick(null), []);
  const selected = pick && pick.project === project && isAccountReadCurrent(pick.account)
    && launchMayOpenItsSession(pick.draft) && activeItemId === pick.previousItem
    && projectLaunchIds.has(pick.launchId) ? pick : null;
  // The roster signature intentionally skips progress updates. Read the full
  // snapshots here so sign-in, expiry and recovery update the same button.
  const rows = useChatLaunchSelector((state) => {
    const result: ChatLaunchSnapshot[] = [];
    if (!account || !project) return result;
    for (const id of projectLaunchIds) {
      const snapshot = state.entries[id]?.snapshot;
      if (snapshot && state.dismissed[id] !== "person" && isCloudCliSignInLaunch(snapshot)) result.push(snapshot);
    }
    return result.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }, (a, b) => a.length === b.length && a.every((row, i) => row === b[i]));
  const card = rows.find((row) => row.launchId === selected?.launchId && row.cloud?.instanceId === selected.instanceId);
  // A reconnect can report the PTY before the machine binding. Keep the
  // selection for the driver until it can open that exact session.
  const handoff = useChatLaunchSelector((state) => {
    if (!selected || !account || state.dismissed[selected.launchId] === "person") return null;
    const s = state.entries[selected.launchId]?.snapshot;
    return s?.kind === "cli" && s.cloud?.instanceId === selected.instanceId
      && !s.cloud.computerGone && s.phase !== "cancelled" && (s.sessionId || s.agentStarted)
      ? s : null;
  }, Object.is);
  const connecting = handoff && !(handoff.sessionId && handoff.agentStarted && handoff.cloud?.binding);
  useEffect(() => {
    if (pick && !card && !connecting) setPick(null);
  }, [pick, card, connecting]);
  return {
    rows,
    card,
    connecting,
    handoffId: handoff?.launchId ?? null,
    select: (launchId: string) => {
      const instanceId = rows.find((row) => row.launchId === launchId)?.cloud?.instanceId;
      if (project && instanceId) {
        setPick({ launchId, instanceId, project, previousItem: activeItemId,
          account: accountReadStamp(), draft: markNewDraftRequests(project) });
      }
    },
    leave,
  };
}

export function CloudCliSetupRows({ rows, currentId, onSelect }: {
  rows: readonly ChatLaunchSnapshot[];
  currentId?: string;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="mb-2 flex flex-col gap-0.5" role="group" aria-label="Cloud CLI setup">
      {rows.map((row) => {
        const cloud = row.cloud;
        const provider = cloud?.retainedCliSignIn?.provider ?? cloud?.signIn?.provider
          ?? cloud?.cliSignInProvider ?? cloud?.signedInProvider;
        const name = provider === "claude" ? "Claude Code" : "Codex";
        const status = row.phase === "failed"
          ? cloud?.retainedCliSignIn ? "Resume sign-in" : "Check sign-in"
          : cloud?.signIn ? "Sign in" : chatLaunchStatusLine(row);
        const active = currentId === row.launchId;
        return (
          <button
            type="button"
            key={row.launchId}
            data-launch-id={row.launchId}
            aria-current={active ? "true" : undefined}
            onClick={() => onSelect(row.launchId)}
            className={cn("flex min-h-11 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-fg focus-visible:ring-1 focus-visible:ring-accent",
              active ? "bg-fg/[0.09]" : "hover:bg-fg/[0.05]")}
          >
            <TerminalWindow size={16} aria-hidden className="shrink-0 text-muted-fg" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium">{row.laneName || row.title || name}</span>
              <span className="block truncate text-[11px] text-muted-fg">{name} CLI · Cloud</span>
            </span>
            <span className="max-w-[46%] truncate text-[11px] font-medium text-[var(--color-warning)]">{status}</span>
          </button>
        );
      })}
    </div>
  );
}

export function CloudCliSetupPane({ snapshot }: { snapshot: ChatLaunchSnapshot }) {
  const id = snapshot.launchId;
  useEffect(() => watchChatLaunch(id), [id]);
  return (
    <div className="h-full overflow-y-auto px-4 py-6">
      <div className="mx-auto max-w-2xl">
        <CloudCliLaunchCard snapshot={snapshot} onDismiss={() => dismissChatLaunches([id])} />
      </div>
    </div>
  );
}
