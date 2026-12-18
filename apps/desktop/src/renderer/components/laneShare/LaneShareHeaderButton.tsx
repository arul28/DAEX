import React from "react";
import * as Popover from "@radix-ui/react-popover";
import { UserPlus } from "@phosphor-icons/react";
import type { OpenProjectBinding } from "../../../shared/types";
import { useAppStore } from "../../state/appStore";
import { usePortalContainer } from "../ui/portalContainer";
import { Z_LAYERS } from "../ui/zLayers";
import { cn } from "../ui/cn";
import { WORK_HEADER_ICON_BUTTON_CLASS } from "../work/WorkHeaderPaneToggles";
import { WORK_TOOL_CHROME_BUTTON } from "../terminals/workToolChrome";
import { isLiveLaneShare } from "./laneShareModel";
import { useLaneShareList, useLaneShareRequests, useLaneShareStore } from "./laneShareStore";
import { LaneShareFaces, laneSharePerson } from "./laneShareIdentity";
import { LaneSharePanel } from "./LaneSharePanel";
import "./laneShare.css";

/** The Share panel's width; it never grows past the window less 24 px (`.ade-ls-popover`). */
export const LANE_SHARE_PANEL_WIDTH = 340;

/**
 * The Share button of a lane: in the chat header and the lane header, on
 * every lane, the main checkout included (its panel says when Collaborate
 * would run agents in the repository root). It is the header's
 * own quiet icon button: unshared, a single glyph; shared, the people's faces
 * (a ring on whoever is here now). An accent dot says someone is asking to
 * join. It opens the Share panel in a popover under it, and reads the lane
 * machine's cached share list, so it costs no call of its own.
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
  /** `lane`: the lane header's 28 px ghost square; `chat`: the chat header's 24 px glyph. */
  variant?: "chat" | "lane";
}) {
  const laneType = useAppStore((s) => {
    if (!laneId) return null;
    const pinKey = pin?.key ?? null;
    if (!pinKey || pinKey === s.projectBinding?.key) {
      const own = s.lanes.find((lane) => lane.id === laneId);
      if (own) return own.laneType ?? null;
    }
    const slices = Object.values(s.crossMachineLanesByMachineId);
    if (pinKey) {
      const matched = slices.find((slice) => slice.binding?.key === pinKey)?.lanes.find((lane) => lane.id === laneId);
      if (matched) return matched.laneType ?? null;
    }
    for (const slice of slices) {
      const found = slice.lanes.find((lane) => lane.id === laneId);
      if (found) return found.laneType ?? null;
    }
    return s.lanes.find((lane) => lane.id === laneId)?.laneType ?? null;
  });
  const shareable = Boolean(laneId);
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
    live.length === 0 ? "Share lane" : `Shared with ${live.length === 1 ? laneSharePerson(live[0]!).name : `${live.length} people`}`,
    here > 0 ? `${here} here now` : null,
    asks > 0 ? `${asks} asking to join` : null,
  ].filter(Boolean).join(", ");
  const shared = live.length > 0;
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={cn(
            variant === "lane" ? WORK_TOOL_CHROME_BUTTON : WORK_HEADER_ICON_BUTTON_CLASS,
            "ade-ls-share-btn relative",
            shared && "w-auto px-1",
          )}
          data-variant={variant}
          data-shared={shared || undefined}
          data-asks={asks > 0 || undefined}
          title={label}
          aria-label={label}
          data-testid="lane-share-header-button"
        >
          {shared ? (
            <LaneShareFaces size={18} people={live.map((share) => ({ person: laneSharePerson(share), here: share.state === "active" && share.connectedDevices > 0 }))} />
          ) : (
            <UserPlus size={16} weight={variant === "lane" ? "regular" : "bold"} aria-hidden />
          )}
          {asks > 0 ? <span key={asks} className="ade-ls-share-dot" aria-hidden /> : null}
        </button>
      </Popover.Trigger>
      <Popover.Portal container={portalContainer ?? undefined}>
        {/* The content IS the rounded surface: no inner card, no blur layer, so no square edge shows past the corners. */}
        <Popover.Content
          side="bottom"
          align="end"
          sideOffset={6}
          collisionPadding={8}
          avoidCollisions
          className="ade-ls-popover"
          style={{ zIndex: Z_LAYERS.popover, width: LANE_SHARE_PANEL_WIDTH }}
          data-testid="lane-share-header-panel"
        >
          <LaneSharePanel
            laneId={laneId}
            laneName={name}
            pin={listPin}
            listKey={key}
            machineName={pin?.kind === "remote" ? pin.runtimeName : null}
            sessionId={sessionId}
            isPrimary={laneType === "primary"}
            onClose={() => setOpen(false)}
          />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
});
