import React, { Suspense, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  ArrowSquareOut,
  ArrowUpRight,
  Cloud,
  Desktop,
  DotsThree,
  GitBranch,
  Moon,
  Square,
  Trash,
} from "@phosphor-icons/react";
import { laneDisplayName, sessionLaneDisplayName } from "../../../shared/laneDisplayName";
import { chatToolProvider, unwrapParentSessionId } from "../../../shared/sessionSpawnNesting";
import type { OpenProjectBinding, PrSummary } from "../../../shared/types";
import { openLanePr, selectPrimaryLanePr } from "../../lib/lanePrBadge";
import { plainErrorText } from "../../lib/plainError";
import { primarySessionLabel } from "../../lib/sessions";
import { useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { useAppStore } from "../../state/appStore";
import { cloudComputerGone } from "../../state/cloudSavedChatsSync";
import { showToast } from "../app/toast/toastStore";
import { ChatSubagentGlyph, chatSubagentColor, resolveKnownSubagentProvider } from "../chat/chatSubagentIdentity";
import type { ChatSubagentSnapshot } from "../chat/chatExecutionSummary";
import { resolveSubagentDisplayStatus } from "../chat/chatPaneSelfHeal";
import { askWordsOf } from "./leadApi";
import { useChatRuntimeScope } from "../chat/ChatRuntimeScope";
import { useChatActionsAvailabilityContext } from "../chat/chatActionsCloudState";
import type { ChildChat } from "../chat/chatSubagentRoster";
import { withChatPin } from "../chat/chatMachinePin";
import { cloudLaneComputerOfLane } from "../cloudLane/cloudLaneActions";
import { borrowedLead } from "../cloudLane/borrowedLead";
import { borrowedRunnersWarningForChats, readBorrowersOnce } from "../cloudLane/cloudRunnerDeleteNotice";
import { sleepLaneComputer } from "../cloudLane/CloudLaneHeaderButton";
import { deleteCloudLaneWithCheck } from "../cloudLane/deleteCloudLane";
import { LanePrBadge } from "../terminals/LanePrBadge";
import { deleteChatOrThrow, setChatSpawnKind } from "../terminals/sessionLifecycleActions";
import { boundMachineLanePrs, lanePrsForMachine, useLanePrsByLaneId } from "../terminals/useLanePrs";
import { cn } from "../ui/cn";
import { ContextMenu, type ContextMenuEntry, type ContextMenuState } from "../ui/ContextMenu";
import { confirmDialog } from "../ui/dialog/confirm";

const WorkManageLaneDialogHost = React.lazy(() =>
  import("../terminals/WorkManageLaneDialogHost").then((m) => ({ default: m.WorkManageLaneDialogHost })),
);

type ManagedChildRowProps = {
  snapshot: ChatSubagentSnapshot;
  child: ChildChat;
  selected: boolean;
  needsYou: boolean;
  elapsed: string | null;
  spawnedChatTitle?: string | null;
  onOpen: () => void;
  onStop?: () => void;
};

/**
 * Enriched Managing row inside Chat Actions -> Managing:
 * shows lane/branch label, PR pill, machine/Cloud computer badge (awake/asleep),
 * model/provider glyph, live 1-line `statusNote`, and a row actions menu.
 */
export const ManagedChildRow = React.memo(function ManagedChildRow({
  snapshot,
  child,
  selected,
  needsYou,
  elapsed,
  spawnedChatTitle,
  onOpen,
  onStop,
}: ManagedChildRowProps) {
  const navigate = useNavigate();
  const scope = useChatRuntimeScope();
  const availability = useChatActionsAvailabilityContext();
  const { computers: cloudComputers } = useAdeCloudLaneComputers();
  const prsByLaneId = useLanePrsByLaneId();
  const [menu, setMenu] = useState<ContextMenuState>(null);
  const [managingLane, setManagingLane] = useState(false);

  const session = child.session;
  const childBinding: OpenProjectBinding | null = child.binding ?? scope.pin ?? null;
  const title = spawnedChatTitle?.trim() || primarySessionLabel(session) || snapshot.description || "Managed chat";
  const rawProvider = snapshot.provider?.trim() || chatToolProvider(session.toolType) || snapshot.agentType?.trim() || null;
  const rowProvider = resolveKnownSubagentProvider(rawProvider);
  const color = chatSubagentColor(snapshot.agentId ?? snapshot.taskId);

  const displayStatus = resolveSubagentDisplayStatus({
    status: snapshot.status,
    standby: snapshot.standby,
    childSessionId: session.id,
    childMachineName: child.machineName ?? snapshot.childMachineName,
    childMachineRests: child.machineRests,
    childMachineDisconnected: child.machineDisconnected,
    childComputerGone: child.computerGone,
    runtimeAlive: scope.runtimeAlive,
    machineRests: availability.asleep,
    machineDisconnected: availability.disconnected,
    computerGone: availability.gone,
  });
  const isRunning = displayStatus === "running";
  const isPaused = displayStatus === "paused";
  const isLastSeenRunning = displayStatus === "last_seen_running";
  const isFailed = displayStatus === "failed";
  const isDone = displayStatus === "completed" || displayStatus === "stopped";

  const lane = child.lane ?? null;
  const laneName = lane ? laneDisplayName(lane) : sessionLaneDisplayName(session) || null;
  const lanePrs: PrSummary[] = child.machineId
    ? lanePrsForMachine(prsByLaneId, child.machineId, session.laneId)
    : boundMachineLanePrs(prsByLaneId, session.laneId);
  const primaryPr = lane ? selectPrimaryLanePr(lane, lanePrs) : (lanePrs[0] ?? null);

  const cloud = useMemo(() => {
    const cloudRef = cloudLaneComputerOfLane(childBinding, session.laneId, cloudComputers);
    if (!cloudRef) {
      if (child.session.cloudSavedCopy === true && child.machineRests) {
        return { instanceId: null as string | null, awake: false, disconnected: false, mac: false };
      }
      return null;
    }
    const cloudComputer = cloudComputers.find((c) => c.instanceId === cloudRef.instanceId) ?? null;
    const awake = cloudComputer?.state === "running" && child.machineRests !== true && child.machineDisconnected !== true;
    return {
      instanceId: cloudRef.instanceId,
      awake,
      disconnected: child.machineDisconnected === true,
      mac: cloudComputer?.os === "mac",
    };
  }, [child.machineDisconnected, child.machineRests, child.session.cloudSavedCopy, childBinding, cloudComputers, session.laneId]);

  // "needs you" never stands alone: the agent's own words say what for.
  const statusNote = needsYou ? askWordsOf(session) : session.statusNote?.trim() || null;

  // Read as the menu opens: a row per thread must not follow the whole session list.
  const leadTitle = useMemo(() => {
    if (!menu) return "this Lead";
    for (const sessions of Object.values(useAppStore.getState().sessionsCacheByProject)) {
      const lead = sessions?.find((candidate) => candidate.id === scope.sessionId);
      if (lead) return primarySessionLabel(lead) || "this Lead";
    }
    return "this Lead";
  }, [menu, scope.sessionId]);

  const fail = (what: string) => (error: unknown) => {
    showToast({ title: what, message: plainErrorText(error, "Please try again."), tone: "error" });
  };
  const stop = () => {
    if (onStop) {
      onStop();
      return;
    }
    void withChatPin(childBinding, (pin) => window.ade.agentChat.interrupt({ sessionId: session.id }, pin))
      .catch(fail("Couldn't stop chat"));
  };
  const deleteThread = async () => {
    const permanent = cloudComputerGone(childBinding);
    if (!(await readBorrowersOnce(childBinding))) return;
    const borrowed = borrowedRunnersWarningForChats([session.id], "chat", [session]);
    const confirmed = await confirmDialog({
      title: "Delete thread?",
      message: borrowedLead(borrowed, (
        <>
          <span className="line-clamp-2 break-words font-medium text-fg/80" title={title}>{title}</span>
          <span className="block">
            {permanent
              ? "Its computer was deleted, so this can't be undone."
              : "Its lane stays. A chat with messages can come back from Recently deleted."}
          </span>
          <span className="block">Its subagents are deleted too.</span>
        </>
      )),
      confirmLabel: "Delete thread",
      destructive: true,
    });
    if (!confirmed) return;
    await deleteChatOrThrow(session.id, childBinding, { permanent }).catch(fail("Couldn't delete thread"));
  };

  // The Lead's own lane, the main checkout and a lane this window hasn't loaded only ever lose the thread.
  const laneMayGo = lane != null && lane.laneType !== "primary" && session.laneId !== scope.laneId;
  const entries: ContextMenuEntry[] = !menu ? [] : [
    { kind: "item", key: "open", label: "Open chat", icon: ArrowSquareOut, onSelect: onOpen },
    {
      kind: "item",
      key: "release",
      label: `Release from ${leadTitle}`,
      title: session.spawnKind === "subagent" && unwrapParentSessionId(session.orchestrationParentSessionId) === scope.sessionId
        ? "It stops reporting to the Lead and goes back to the normal Work sidebar."
        // Started by the crew, or a chat of its own: it never reported to the Lead.
        : "It leaves the Lead and goes back to the normal Work sidebar.",
      icon: ArrowUpRight,
      onSelect: () => void setChatSpawnKind(session, "peer", childBinding, leadTitle),
    },
    ...(isRunning ? [{ kind: "item" as const, key: "stop", label: "Stop", icon: Square, onSelect: stop }] : []),
    { kind: "separator", key: "delete-separator" },
    ...(cloud?.awake && cloud.instanceId ? [{
      kind: "item" as const,
      key: "sleep-cloud",
      label: "Put Cloud computer to sleep",
      icon: Moon,
      onSelect: () => void sleepLaneComputer(cloud.instanceId!, laneName || title, isRunning ? 1 : 0, "chats", cloud.mac),
    }] : []),
    { kind: "item", key: "delete-thread", label: "Delete thread", icon: Trash, danger: true, onSelect: () => void deleteThread() },
    ...(laneMayGo ? [cloud?.instanceId ? {
      kind: "item" as const,
      key: "delete-cloud",
      label: "Delete Cloud lane",
      icon: Trash,
      danger: true,
      onSelect: () => void deleteCloudLaneWithCheck({ instanceId: cloud.instanceId!, laneName: laneName || title, askFirst: true }),
    } : {
      kind: "item" as const,
      key: "delete-lane",
      label: "Delete lane…",
      icon: Trash,
      danger: true,
      onSelect: () => setManagingLane(true),
    }] : []),
  ];

  return (
    <div
      className="group relative flex w-full items-stretch rounded-md transition-colors duration-150 hover:bg-fg/[0.04]"
      data-managed-child-row={session.id}
    >
      <button
        type="button"
        onClick={onOpen}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenu({ x: event.clientX, y: event.clientY });
        }}
        data-selected={selected || undefined}
        title={`Open ${title}`}
        className={cn(
          "flex min-w-0 flex-1 items-start gap-2 rounded-md px-2 py-1.5 text-left",
          selected
            && "bg-[color:color-mix(in_srgb,var(--color-accent)_10%,transparent)] ring-1 ring-inset ring-[color:color-mix(in_srgb,var(--color-accent)_30%,transparent)]",
        )}
      >
        <span className="mt-0.5 shrink-0">
          <ChatSubagentGlyph
            id={snapshot.agentId ?? snapshot.taskId}
            color={color}
            status={displayStatus}
            needsYou={needsYou}
            provider={rowProvider}
            agentType={snapshot.agentType}
            spawnedChat
            emphasis
          />
        </span>

        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          {/* Row 1: Title + status/time */}
          <span className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn(
                "min-w-0 flex-1 truncate font-sans text-[12px] font-medium leading-[1.3]",
                needsYou
                  ? "text-amber-200/95"
                  : isFailed
                    ? "text-rose-200/90"
                    : isRunning
                      ? "text-fg/95"
                      : isDone
                        ? "text-fg/55"
                        : "text-fg/80",
              )}
              title={title}
            >
              {title}
            </span>
            <span
              data-subagent-status={needsYou ? "needs_you" : displayStatus}
              className="shrink-0 font-mono text-[10px] tabular-nums"
              title={isPaused
                ? "Paused while computer is asleep"
                : isLastSeenRunning
                  ? "Last seen running before connection dropped"
                  : undefined}
            >
              {needsYou ? (
                <span className="text-amber-300/90">needs you</span>
              ) : isFailed ? (
                <span className="text-rose-300/85">failed</span>
              ) : isPaused ? (
                <span className="text-amber-300/75">paused</span>
              ) : isLastSeenRunning ? (
                <span className="text-fg/50">last seen running</span>
              ) : elapsed ? (
                <span className={cn(isRunning ? "text-[color:var(--color-accent,#A78BFA)]/85" : "text-fg/35")}>
                  {elapsed}
                </span>
              ) : null}
            </span>
          </span>

          {/* Row 2: Lane / PR / Machine or Cloud badge */}
          {(laneName || primaryPr || cloud || child.machineName) ? (
            <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-[10px] leading-tight text-fg/45">
              {laneName ? (
                <span className="inline-flex min-w-0 max-w-[130px] items-center gap-0.5 truncate">
                  <GitBranch size={10} className="shrink-0 opacity-65" aria-hidden />
                  <span className="truncate">{laneName}</span>
                </span>
              ) : null}
              {primaryPr ? (
                <LanePrBadge
                  pr={primaryPr}
                  prs={[...lanePrs]}
                  pin={childBinding}
                  onOpen={(pr) => openLanePr(pr, { foreign: Boolean(child.machineId), navigate })}
                />
              ) : null}
              {cloud ? (
                <span
                  className={cn(
                    "inline-flex shrink-0 items-center gap-0.5 rounded-sm px-1 py-px text-[9.5px] font-medium",
                    cloud.awake
                      ? "bg-violet-500/15 text-violet-200/90"
                      : "bg-fg/[0.06] text-fg/45",
                  )}
                >
                  <Cloud size={9} weight="fill" aria-hidden />
                  {cloud.awake ? "Cloud · Awake" : cloud.disconnected ? "Cloud · Offline" : "Cloud · Asleep"}
                </span>
              ) : child.machineName ? (
                <span className="inline-flex shrink-0 items-center gap-0.5 rounded-sm bg-fg/[0.06] px-1 py-px text-[9.5px] text-fg/50">
                  <Desktop size={9} aria-hidden />
                  <span className="max-w-[80px] truncate">{child.machineName}</span>
                </span>
              ) : null}
            </span>
          ) : null}

          {/* Row 3: Live 1-line status note */}
          {statusNote ? (
            <span className="min-w-0 truncate font-sans text-[10.5px] leading-tight text-fg/45" title={statusNote}>
              {statusNote}
            </span>
          ) : null}
        </span>
      </button>

      {/* Hover action trigger */}
      <button
        type="button"
        aria-label={`Actions for ${title}`}
        title="More actions"
        data-testid={`managed-child-actions-${session.id}`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          setMenu({ x: rect.right, y: rect.bottom + 4 });
        }}
        className="mr-1 mt-1 flex h-6 w-6 shrink-0 items-center justify-center self-start rounded-md text-fg/35 opacity-0 transition-opacity hover:bg-fg/[0.07] hover:text-fg/85 group-hover:opacity-100 focus-visible:opacity-100"
      >
        <DotsThree size={14} weight="bold" aria-hidden />
      </button>

      <ContextMenu
        menu={menu}
        entries={entries}
        onClose={() => setMenu(null)}
        label={`Actions for ${title}`}
        portal
      />
      {managingLane && lane ? (
        <Suspense fallback={null}>
          <WorkManageLaneDialogHost
            laneId={lane.id}
            lane={lane}
            runtimePin={childBinding ?? undefined}
            onClose={() => setManagingLane(false)}
          />
        </Suspense>
      ) : null}
    </div>
  );
});
