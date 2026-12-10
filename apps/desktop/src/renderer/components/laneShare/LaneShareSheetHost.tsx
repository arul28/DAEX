import React, { lazy, Suspense, useEffect } from "react";
import * as Popover from "@radix-ui/react-popover";
import { installAgentShareNotices } from "./laneShareAgentNotice";
import { installLaneShareRequestNotices } from "./laneShareRequestNotice";
import { closeLaneShareSheet, useLaneShareStore } from "./laneShareStore";
import { usePortalContainer } from "../ui/portalContainer";
import { Z_LAYERS } from "../ui/zLayers";
import { POPOVER_SURFACE_CLASS } from "../ui/paneMenuTokens";
import { cn } from "../ui/cn";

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
          className="outline-none"
          style={{ zIndex: Z_LAYERS.popover }}
          data-testid="lane-share-sheet"
        >
          <div className={cn(POPOVER_SURFACE_CLASS, "ade-ls-popover")} style={{ width: 392 }}>
            <Suspense fallback={<div className="ade-ls-empty">Loading…</div>}>
              <LaneSharePanel
                // A new lane or machine is a new panel, with fresh drafts.
                key={`${request.listKey ?? ""}:${request.laneId}`}
                laneId={request.laneId}
                laneName={request.laneName}
                pin={request.pin}
                listKey={request.listKey}
                machineName={request.machineName}
                onClose={closeLaneShareSheet}
              />
            </Suspense>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
