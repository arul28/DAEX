import React, { useCallback, useMemo, useState } from "react";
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
import { laneDisplayName } from "../../../shared/laneDisplayName";
import { chatToolProvider } from "../../../shared/sessionSpawnNesting";
import type { OpenProjectBinding, PrSummary } from "../../../shared/types";
import { useClampedFixedPosition } from "../../hooks/useClampedFixedPosition";
import { openLanePr, selectPrimaryLanePr } from "../../lib/lanePrBadge";
import { plainErrorText } from "../../lib/plainError";
import { primarySessionLabel } from "../../lib/sessions";
import { useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { showToast } from "../app/toast/toastStore";
import { ChatSubagentGlyph, chatSubagentColor, resolveKnownSubagentProvider } from "../chat/chatSubagentIdentity";
import type { ChatSubagentSnapshot } from "../chat/chatExecutionSummary";
import { resolveSubagentDisplayStatus } from "../chat/chatPaneSelfHeal";
import { useChatRuntimeScope } from "../chat/ChatRuntimeScope";
import type { ChildChat } from "../chat/chatSubagentRoster";
import { withChatPin } from "../chat/chatMachinePin";
import { cloudLaneComputerOfLane } from "../cloudLane/cloudLaneActions";
import { sleepLaneComputer } from "../cloudLane/CloudLaneHeaderButton";
import { deleteCloudLaneWithCheck } from "../cloudLane/deleteCloudLane";
import { LanePrBadge } from "../terminals/LanePrBadge";
import { setChatSpawnKind } from "../terminals/sessionLifecycleActions";
import { boundMachineLanePrs, lanePrsForMachine, useLanePrsByLaneId } from "../terminals/useLanePrs";
import { cn } from "../ui/cn";
import { ContextMenuSurface } from "../ui/ContextMenu";
import { confirmDialog } from "../ui/dialog/confirm";
import { DESTRUCTIVE_ITEM_CLASS, MENU_ITEM_CLASS, MenuRowIcon, MenuSeparator } from "../ui/MenuSubmenu";

type ManagedRowMenuProps = {
  anchor: { x: number; y: number };
  child: ChildChat;
  laneName: string;
  isRunning: boolean;
  cloud: { instanceId: string; awake: boolean; mac: boolean } | null;
  onClose: () => void;
  onOpenChat: () => void;
  onPopOut: () => void;
  onStop: () => void;
  onSleepCloud: () => void;
  onDeleteCloud: () => void;
  onDeleteChatOrLane: () => void;
};

function ManagedRowActionMenu({
  anchor,
  child,
  laneName,
  isRunning,
  cloud,
  onClose,
  onOpenChat,
  onPopOut,
  onStop,
  onSleepCloud,
  onDeleteCloud,
  onDeleteChatOrLane,
}: ManagedRowMenuProps) {
  const { ref: menuRef, position } = useClampedFixedPosition(anchor, `${child.session.id}:${isRunning}:${cloud?.awake ?? false}`);
  const menuPos = position ?? { left: anchor.x, top: anchor.y };
  const isPrimary = child.lane?.laneType === "primary";

  return (
    <ContextMenuSurface
      menuRef={menuRef}
      left={menuPos.left}
      top={menuPos.top}
      positioned={Boolean(position)}
      onClose={onClose}
      className="min-w-[180px]"
    >
      <button
        type="button"
        className={MENU_ITEM_CLASS}
        onClick={() => { onOpenChat(); onClose(); }}
      >
        <MenuRowIcon icon={ArrowSquareOut} />
        Open chat
      </button>
      <button
        type="button"
        className={MENU_ITEM_CLASS}
        title="Stop reporting to this Lead and return this thread to the normal Work sidebar"
        onClick={() => { onPopOut(); onClose(); }}
      >
        <MenuRowIcon icon={ArrowUpRight} />
        Pop out to Work
      </button>
      {isRunning ? (
        <button
          type="button"
          className={MENU_ITEM_CLASS}
          onClick={() => { onStop(); onClose(); }}
        >
          <MenuRowIcon icon={Square} />
          Stop
        </button>
      ) : null}
      {cloud ? (
        <>
          <MenuSeparator />
          {cloud.awake ? (
            <button
              type="button"
              className={MENU_ITEM_CLASS}
              onClick={() => { onSleepCloud(); onClose(); }}
            >
              <MenuRowIcon icon={Moon} />
              Sleep Cloud
            </button>
          ) : null}
          <button
            type="button"
            className={DESTRUCTIVE_ITEM_CLASS}
            onClick={() => { onDeleteCloud(); onClose(); }}
          >
            <MenuRowIcon icon={Trash} danger />
            Delete Cloud
          </button>
        </>
      ) : (
        <>
          <MenuSeparator />
          <button
            type="button"
            className={DESTRUCTIVE_ITEM_CLASS}
            onClick={() => { onDeleteChatOrLane(); onClose(); }}
          >
            <MenuRowIcon icon={Trash} danger />
            {isPrimary ? "Delete chat" : `Delete ${laneName}`}
          </button>
        </>
      )}
    </ContextMenuSurface>
  );
}

export type ManagedChildRowProps = {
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
 * model/provider glyph, live 1-line `statusNote`, and a clamped row actions menu.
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
  const { computers: cloudComputers } = useAdeCloudLaneComputers();
  const prsByLaneId = useLanePrsByLaneId();
  const [menuAnchor, setMenuAnchor] = useState<{ x: number; y: number } | null>(null);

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
    runtimeAlive: scope.runtimeAlive,
    machineRests: scope.machineRests,
    computerGone: scope.computerGone,
  });
  const isRunning = displayStatus === "running";
  const isFailed = displayStatus === "failed";
  const isDone = displayStatus === "completed" || displayStatus === "stopped";

  const lane = child.lane ?? null;
  const laneName = lane ? laneDisplayName(lane) : session.laneName || null;
  const lanePrs: PrSummary[] = child.machineId
    ? lanePrsForMachine(prsByLaneId, child.machineId, session.laneId)
    : boundMachineLanePrs(prsByLaneId, session.laneId);
  const primaryPr = lane ? selectPrimaryLanePr(lane, lanePrs) : (lanePrs[0] ?? null);

  const cloud = useMemo(() => {
    const cloudRef = cloudLaneComputerOfLane(childBinding, session.laneId, cloudComputers);
    if (!cloudRef) return null;
    const cloudComputer = cloudComputers.find((c) => c.instanceId === cloudRef.instanceId) ?? null;
    return {
      instanceId: cloudRef.instanceId,
      awake: cloudComputer?.state === "running",
      mac: cloudComputer?.os === "mac",
    };
  }, [childBinding, cloudComputers, session.laneId]);

  const statusNote = session.statusNote?.trim() || null;

  const handlePopOut = useCallback(() => {
    void setChatSpawnKind(session, "peer", childBinding);
  }, [childBinding, session]);

  const handleStop = useCallback(() => {
    if (onStop) {
      onStop();
      return;
    }
    void withChatPin(childBinding, (pin) =>
      window.ade.agentChat.interrupt({ sessionId: session.id }, pin),
    ).catch((err) => {
      showToast({
        title: "Couldn't stop chat",
        message: plainErrorText(err, "Please try again."),
        tone: "error",
      });
    });
  }, [childBinding, onStop, session.id]);

  const handleSleepCloud = useCallback(() => {
    if (!cloud) return;
    void sleepLaneComputer(
      cloud.instanceId,
      laneName || title,
      isRunning ? 1 : 0,
      "chats",
      cloud.mac,
    );
  }, [cloud, isRunning, laneName, title]);

  const handleDeleteCloud = useCallback(() => {
    if (!cloud) return;
    void deleteCloudLaneWithCheck({
      instanceId: cloud.instanceId,
      laneName: laneName || title,
      askFirst: true,
    });
  }, [cloud, laneName, title]);

  const handleDeleteChatOrLane = useCallback(() => {
    const isPrimary = lane?.laneType === "primary";
    void (async () => {
      const confirmed = await confirmDialog({
        title: isPrimary ? `Delete "${title}"?` : `Delete lane "${laneName || title}"?`,
        message: isPrimary
          ? "Deletes this chat. The main checkout stays intact."
          : "Deletes this managed lane and its chats.",
        confirmLabel: isPrimary ? "Delete chat" : "Delete lane",
        destructive: true,
      });
      if (!confirmed) return;
      try {
        if (isPrimary) {
          await withChatPin(childBinding, (pin) =>
            window.ade.agentChat.delete({ sessionId: session.id }, pin),
          );
        } else {
          await withChatPin(childBinding, (pin) =>
            window.ade.lanes.delete({ laneId: session.laneId, deleteBranch: false }, pin),
          );
        }
      } catch (err) {
        showToast({
          title: isPrimary ? "Couldn't delete chat" : "Couldn't delete lane",
          message: plainErrorText(err, "Please try again."),
          tone: "error",
        });
      }
    })();
  }, [childBinding, lane?.laneType, laneName, session.id, session.laneId, title]);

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
          setMenuAnchor({ x: event.clientX, y: event.clientY });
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
            <span className="shrink-0 font-mono text-[10px] tabular-nums">
              {needsYou ? (
                <span className="text-amber-300/90">needs you</span>
              ) : isFailed ? (
                <span className="text-rose-300/85">failed</span>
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
                  {cloud.awake ? "Cloud · Awake" : "Cloud · Asleep"}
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
          setMenuAnchor({ x: rect.right, y: rect.bottom + 4 });
        }}
        className="mr-1 mt-1 flex h-6 w-6 shrink-0 items-center justify-center self-start rounded-md text-fg/35 opacity-0 transition-opacity hover:bg-fg/[0.07] hover:text-fg/85 group-hover:opacity-100 focus-visible:opacity-100"
      >
        <DotsThree size={14} weight="bold" aria-hidden />
      </button>

      {menuAnchor ? (
        <ManagedRowActionMenu
          anchor={menuAnchor}
          child={child}
          laneName={laneName || title}
          isRunning={isRunning}
          cloud={cloud}
          onClose={() => setMenuAnchor(null)}
          onOpenChat={onOpen}
          onPopOut={handlePopOut}
          onStop={handleStop}
          onSleepCloud={handleSleepCloud}
          onDeleteCloud={handleDeleteCloud}
          onDeleteChatOrLane={handleDeleteChatOrLane}
        />
      ) : null}
    </div>
  );
});
