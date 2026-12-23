import React, { useEffect } from "react";
import type { LaneSummary, OpenProjectBinding } from "../../../shared/types";
import { buildDeeplink } from "../../../shared/deeplinks";
import { laneDisplayName } from "../../../shared/laneDisplayName";
import { linkOwnershipFor } from "../../lib/linkOwnership";
import { buildWebClientUrl } from "../../../shared/webClientUrl";
import { openExternalUrl } from "../../lib/openExternal";
import { useClampedFixedPosition } from "../../hooks/useClampedFixedPosition";
import {
  HoverButton,
  LaneMenuGroups,
  menuItemStyle,
} from "../lanes/LaneContextMenu";
import { COLORS, MONO_FONT } from "../lanes/laneDesignTokens";
import { OpenInSubmenu } from "../ui/OpenInSubmenu";
import { resolveOpenInTarget } from "../../../shared/editorTargets";
import { BRAND } from "../../../shared/brand";
import { useCloudLaneMenu } from "../cloudLane/useCloudLaneMenu";
import { restingCloudLaneEntries, type LaneMenuAction } from "../lanes/laneContextMenuItems";
import { ViewportOverlayHost } from "../ui/ViewportOverlayHost";

type ForeignLaneContextMenuProps = {
  lane: LaneSummary;
  binding: OpenProjectBinding;
  machineName: string;
  /** False disables the actions that run on the owning machine; a DAEX Cloud lane has its own list then. */
  online: boolean;
  /** True for a DAEX Cloud lane whose computer was deleted (kept lane or kept chats). */
  computerGone: boolean;
  x: number;
  y: number;
  onClose: () => void;
  onStartChat: () => void;
  onManage: () => void;
  onOpenInLanes: () => void;
  /** History's commit graph on this lane, read from its machine. */
  onOpenHistory: () => void;
};

function branchNameFromRef(ref: string | null | undefined): string {
  return ref?.replace(/^refs\/heads\//, "") ?? "";
}

export function ForeignLaneContextMenu({
  lane,
  binding,
  machineName,
  online,
  computerGone = false,
  x,
  y,
  onClose,
  onStartChat,
  onManage,
  onOpenInLanes,
  onOpenHistory,
}: ForeignLaneContextMenuProps) {
  const { ref, position } = useClampedFixedPosition(
    { x, y },
    `${machineName}:${lane.id}`,
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    ref.current?.focus();
  }, [ref]);

  const copyText = (value: string) => {
    onClose();
    void window.ade.app.writeClipboardText(value).catch(() => {});
  };
  const separator = (
    <div style={{ height: 1, background: COLORS.border, margin: "4px 0" }} />
  );
  const branch = branchNameFromRef(lane.branchRef);
  const cloud = useCloudLaneMenu({ laneId: lane.id, laneName: lane.name, pin: binding, onClose });
  // This menu's rows carry no icons.
  const plain = (entries: LaneMenuAction[]) => [{ key: "cloud", entries: entries.map((entry) => ({ ...entry, icon: undefined })) }];
  const openIn = resolveOpenInTarget({ worktreePath: lane.worktreePath, binding });

  return (
    <ViewportOverlayHost layer="contextMenu">
      <div
        ref={ref}
        role="menu"
        tabIndex={-1}
        className="ade-liquid-glass-menu"
        style={{
          position: "absolute",
          pointerEvents: "auto",
          minWidth: 220,
          maxHeight: "calc(100vh - 20px)",
          overflowY: "auto",
          border: `1px solid ${COLORS.outlineBorder}`,
          padding: "4px 0",
          left: position?.left ?? x,
          top: position?.top ?? y,
          visibility: position ? "visible" : "hidden",
        }}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <div style={{ padding: "6px 14px 7px", fontFamily: MONO_FONT }}>
          <div
            style={{
              maxWidth: 260,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              fontSize: 11,
              fontWeight: 700,
              color: COLORS.textPrimary,
            }}
          >
            {laneDisplayName(lane)}
          </div>
          <div style={{ marginTop: 2, fontSize: 9.5, color: COLORS.textDim }}>
            {machineName}{computerGone ? " · computer deleted" : online ? "" : cloud?.rest ? " · asleep" : " · offline"}
          </div>
        </div>
        {separator}
        {cloud?.rest ? (
          <LaneMenuGroups groups={plain(restingCloudLaneEntries(cloud, { onManage, onOpenInLanes }))} onClose={onClose} />
        ) : (
          <>
            <HoverButton style={menuItemStyle} disabled={!online} onClick={onStartChat}>
              Start chat in lane
            </HoverButton>
            <HoverButton style={menuItemStyle} disabled={!online} onClick={onManage}>
              Manage lane
            </HoverButton>
            <HoverButton style={menuItemStyle} disabled={!online} onClick={onOpenInLanes}>
              Open in Lanes
            </HoverButton>
            <HoverButton style={menuItemStyle} disabled={!online} onClick={onOpenHistory}>
              Commit history
            </HoverButton>
            {online && openIn ? (
              <OpenInSubmenu
                rootPath={openIn.rootPath}
                remote={openIn.remote}
                onClose={onClose}
                style={{
                  ...menuItemStyle,
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                }}
                hoverBackground={COLORS.hoverBg}
              />
            ) : null}
            {cloud?.life.length ? (
              <>
                {separator}
                <LaneMenuGroups groups={plain(cloud.life)} onClose={onClose} />
              </>
            ) : null}
          </>
        )}
        {lane.worktreePath ? (
          <>
            {separator}
            <HoverButton
              style={menuItemStyle}
              onClick={() => copyText(lane.worktreePath ?? "")}
            >
              Copy path
            </HoverButton>
          </>
        ) : null}
        {separator}
        <HoverButton
          style={menuItemStyle}
          onClick={() => {
            void linkOwnershipFor(binding).then((ownership) => {
              copyText(buildDeeplink({ kind: "lane", laneId: lane.id, ...(ownership ? { ownership } : {}) }));
            });
          }}
        >
          Copy {BRAND.NAME} Lane Link
        </HoverButton>
        <HoverButton
          style={menuItemStyle}
          onClick={() => {
            onClose();
            void linkOwnershipFor(binding).then((ownership) => {
              openExternalUrl(buildWebClientUrl({ kind: "lane", laneId: lane.id, ...(ownership ? { ownership } : {}) }));
            });
          }}
        >
          Open in web
        </HoverButton>
        {branch ? (
          <HoverButton
            style={menuItemStyle}
            onClick={() => copyText(branch)}
          >
            Copy branch name
          </HoverButton>
        ) : null}
        {lane.linearIssue?.url ? (
          <HoverButton
            style={menuItemStyle}
            onClick={() => copyText(lane.linearIssue?.url ?? "")}
          >
            Copy Linear Issue Link
          </HoverButton>
        ) : null}
      </div>
    </ViewportOverlayHost>
  );
}
