import React, { lazy, Suspense, useEffect } from "react";
import * as Popover from "@radix-ui/react-popover";
import { installAgentShareNotices } from "./laneShareAgentNotice";
import { installLaneShareRequestNotices } from "./laneShareRequestNotice";
import { closeLaneShareSheet, useLaneShareStore } from "./laneShareStore";
import { usePortalContainer } from "../ui/portalContainer";
import { Z_LAYERS } from "../ui/zLayers";
import { ActionDialogErrorBoundary } from "../app/ActionDialogErrorBoundary";
import "./laneShare.css";

/** The header popover's width (`LANE_SHARE_PANEL_WIDTH`), kept here so the lazy panel stays lazy. */
const LANE_SHARE_SHEET_WIDTH = 340;

const LaneSharePanel = lazy(() =>
  import("./LaneSharePanel").then((m) => ({ default: m.LaneSharePanel })),
);

/**
 * The Share panel of the window when it opens from somewhere with no Share
 * button under it: a lane menu, a lane's share mark, a request toast. It is
 * the same panel as the header popover, floating at the place it was asked
 * from (or the top middle of the window). The host also installs the
 * window's notices: a share an agent made, and a new request to join.
 */
export function LaneShareSheetHost() {
  const request = useLaneShareStore((s) => s.sheet);
  const portalContainer = usePortalContainer();
  useEffect(() => installAgentShareNotices(), []);
  useEffect(() => installLaneShareRequestNotices(), []);
  const anchor = request?.anchor ?? null;
  const virtualRef = React.useMemo(() => {
    const x = anchor?.x ?? window.innerWidth / 2;
    const y = anchor?.y ?? 56;
    return { current: { getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }) } };
  }, [anchor?.x, anchor?.y]);
  if (!request) return null;
  return (
    <Popover.Root open onOpenChange={(open) => { if (!open) closeLaneShareSheet(); }}>
      <Popover.Anchor virtualRef={virtualRef} />
      <Popover.Portal container={portalContainer ?? undefined}>
        <Popover.Content
          side="bottom"
          align={anchor ? "start" : "center"}
          sideOffset={4}
          collisionPadding={8}
          avoidCollisions
          // The content is the rounded surface itself (see `.ade-ls-popover`).
          className="ade-ls-popover"
          style={{ zIndex: Z_LAYERS.popover, width: LANE_SHARE_SHEET_WIDTH }}
          data-testid="lane-share-sheet"
        >
          <ActionDialogErrorBoundary
            key={`${request.listKey ?? ""}:${request.laneId}:${request.grantId ?? ""}`}
            name="lane_share_panel"
            onRecover={closeLaneShareSheet}
          >
            <Suspense fallback={<div className="ade-ls-sheet-loading">Loading…</div>}>
              <LaneSharePanel
                // A new lane, machine, or focused person is a fresh panel state.
                key={`${request.listKey ?? ""}:${request.laneId}:${request.grantId ?? ""}`}
                laneId={request.laneId}
                laneName={request.laneName}
                pin={request.pin}
                listKey={request.listKey}
                machineName={request.machineName}
                focusGrantId={request.grantId ?? null}
                isPrimary={request.isPrimary}
                onClose={closeLaneShareSheet}
              />
            </Suspense>
          </ActionDialogErrorBoundary>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
