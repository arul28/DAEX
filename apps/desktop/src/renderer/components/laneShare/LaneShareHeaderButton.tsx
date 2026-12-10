import React from "react";
import * as Popover from "@radix-ui/react-popover";
import { UsersThree } from "@phosphor-icons/react";
import type { OpenProjectBinding } from "../../../shared/types";
import { useAppStore } from "../../state/appStore";
import { usePortalContainer } from "../ui/portalContainer";
import { Z_LAYERS } from "../ui/zLayers";
import { POPOVER_SURFACE_CLASS } from "../ui/paneMenuTokens";
import { cn } from "../ui/cn";
import { isLiveLaneShare } from "./laneShareModel";
import { useLaneShareList, useLaneShareRequests, useLaneShareStore } from "./laneShareStore";
import { LaneShareFaces, laneSharePerson } from "./laneShareIdentity";
import { LaneSharePanel } from "./LaneSharePanel";
import "./laneShare.css";

/** The Share panel's width; it never grows past the window less 24 px. */
export const LANE_SHARE_PANEL_WIDTH = 392;

/**
 * The Share button of a lane: in the chat header and the lane header, on
 * every lane that can be shared (not the main checkout). Unshared it says
 * "Share"; shared it shows the people's faces (a ring on whoever is here
 * now) and a dot with the count of open requests. It opens the Share panel
 * in a popover under it. It reads the lane machine's cached share list, so
 * it costs no call of its own.
 */
export const LaneShareHeaderButton = React.memo(function LaneShareHeaderButton({
  pin,
  laneId,
  laneName,
  sessionId = null,
  variant = "chat",
}: {
  pin: OpenProjectBinding | null;
  laneId: string | null;
  laneName: string | null;
  /** The open chat: an accepted guest's menu offers to move it to them. */
  sessionId?: string | null;
  /** `lane`: the lane header's slightly larger button. */
  variant?: "chat" | "lane";
}) {
  const laneType = useAppStore((s) => (laneId ? s.lanes.find((lane) => lane.id === laneId)?.laneType ?? null : null));
  const shareable = Boolean(laneId) && laneType !== "primary";
  const { key, entry, pin: listPin } = useLaneShareList(pin, { enabled: shareable });
  const requests = useLaneShareRequests(key);
  const removing = useLaneShareStore((s) => s.removing);
  const [open, setOpen] = React.useState(false);
  const portalContainer = usePortalContainer();
  const shares = entry?.shares;
  const live = React.useMemo(
    () => (laneId ? (shares ?? []).filter((share) => share.laneId === laneId && isLiveLaneShare(share) && !removing[share.grantId]) : []),
    [laneId, removing, shares],
  );
  const asks = laneId ? requests.filter((request) => request.laneId === laneId).length : 0;
  if (!shareable || !laneId || !key) return null;
  const here = live.filter((share) => share.state === "active" && share.connectedDevices > 0).length;
  const name = laneName?.trim() || "this lane";
  const label = [
    live.length === 0 ? `Share ${name}` : `Shared with ${live.length === 1 ? laneSharePerson(live[0]!).name : `${live.length} people`}`,
    here > 0 ? `${here} here now` : null,
    asks > 0 ? `${asks} asking to join` : null,
  ].filter(Boolean).join(". ");
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={cn("ade-ls-share-btn", variant === "lane" && "ade-ls-share-btn-lane")}
          data-shared={live.length > 0 || undefined}
          title={label}
          aria-label={label}
          data-testid="lane-share-header-button"
        >
          {live.length > 0 ? (
            <LaneShareFaces people={live.map((share) => ({ person: laneSharePerson(share), here: share.state === "active" && share.connectedDevices > 0 }))} />
          ) : (
            <UsersThree size={15} weight="bold" aria-hidden />
          )}
          <span className="ade-ls-share-word">Share</span>
          {asks > 0 ? <span className="ade-ls-share-dot" aria-hidden>{asks > 9 ? "9+" : asks}</span> : null}
        </button>
      </Popover.Trigger>
      <Popover.Portal container={portalContainer ?? undefined}>
        <Popover.Content
          side="bottom"
          align="end"
          sideOffset={6}
          collisionPadding={8}
          avoidCollisions
          className="outline-none"
          style={{ zIndex: Z_LAYERS.popover }}
          data-testid="lane-share-header-panel"
        >
          <div className={cn(POPOVER_SURFACE_CLASS, "ade-ls-popover")} style={{ width: LANE_SHARE_PANEL_WIDTH }}>
            <LaneSharePanel
              laneId={laneId}
              laneName={name}
              pin={listPin}
              listKey={key}
              machineName={pin?.kind === "remote" ? pin.runtimeName : null}
              sessionId={sessionId}
              onClose={() => setOpen(false)}
            />
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
});
