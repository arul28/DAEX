import type { ReactNode } from "react";
import { ArrowClockwise, CircleNotch, EyeSlash } from "@phosphor-icons/react";
import {
  cloudAccountBanner,
  cloudHoursShownMilli,
  type CloudAccountState,
  cloudOutOfHours,
  formatCloudHoursRate,
  type CloudMachine,
  type CloudMachinesResult,
} from "../../../shared/adeCloud";
import { isWebClientMode } from "../../lib/webClientMode";
import { Banner } from "../ui/notice";
import type { CloudLaneMachine } from "../../../shared/cloudLaneLaunch";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import { CloudLaneSavedWork } from "../cloudLane/CloudLaneSavedWork";
import { cloudLaneLifeAvailable } from "../cloudLane/cloudLaneActions";
import { useCloudLanesWithoutComputer } from "../cloudLane/cloudLaneStores";
import { CloudMark, ADE_CLOUD_NAME } from "./cloudBrand";
import {
  adeCloudMachineLine,
  cloudGroupTotals,
} from "./cloudMachineModel";
import { connectButtonStyle, machineRowStyle, nameStyle, subTextStyle } from "./remoteTargetListStyles";
import { BRAND } from "../../../shared/brand";


/** The group's head: the mark, how many computers, and how fast they use hours now. */
export function CloudGroupHead({
  boxes,
  loading,
  account = null,
}: {
  boxes: readonly CloudMachine[];
  loading: boolean;
  /** The account, for its words; null before it is read. */
  account?: CloudAccountState | null;
}) {
  const totals = cloudGroupTotals(boxes, account);
  const words = cloudUnitWords(account);
  return (
    <div className="ade-cx-section-head ade-cx-cloud-head">
      <CloudMark size={12} bold />
      {ADE_CLOUD_NAME}
      {loading ? <CircleNotch size={11} className="animate-spin" aria-label={`Checking ${BRAND.CLOUD_NAME}`} /> : null}
      {totals.hoursRate > 0 ? (
        <span className="ade-cx-cloud-head-facts kit-num" title={`How fast the computers awake now use your ${words.noun}. ${words.unitSentence}`.trim()}>
          Now: {formatCloudHoursRate(totals.hoursRate, words)}
        </span>
      ) : null}
    </div>
  );
}

/**
 * What stops or threatens every box: ADE Cloud refusing this account, or
 * running out of hours. Each says what it blocks and offers the next step.
 */
export function CloudGroupBanners({
  result,
  loadError,
  onRetry,
  onOpenSettings,
}: {
  result: CloudMachinesResult | null;
  loadError: string | null;
  onRetry: () => void;
  onOpenSettings?: (() => void) | null;
}) {
  const banners: ReactNode[] = [];
  if (loadError && !result) {
    banners.push(
      <Banner key="load" layout="inline" model={{ id: "cloud-machines-load", tone: "warning", icon: <CloudMark size={15} />, title: `${BRAND.NAME} couldn't read your ${ADE_CLOUD_NAME} machines`, detail: loadError, actions: [{ label: "Retry", icon: <ArrowClockwise size={12} />, onClick: onRetry }] }} />,
    );
  }
  if (result?.state === "access_refused") {
    banners.push(
      <Banner key="refused" layout="inline" model={{ id: "cloud-access-refused", tone: "error", icon: <CloudMark size={15} />, title: `${ADE_CLOUD_NAME} refused this account`, detail: result.message ?? `${BRAND.NAME} can't show, wake or delete your machines right now. They keep running.`, report: false }} />,
    );
  }
  if (result?.state === "unreachable") {
    banners.push(
      <Banner key="unreachable" layout="inline" model={{ id: "cloud-unreachable", tone: "warning", icon: <CloudMark size={15} />, title: `${BRAND.NAME} couldn't reach ${ADE_CLOUD_NAME}`, detail: result.message ?? undefined, actions: [{ label: "Retry", icon: <ArrowClockwise size={12} />, onClick: onRetry }] }} />,
    );
  }
  const accountBanner = result?.state === "ok" && result.account ? cloudAccountBanner(result.account, isWebClientMode() ? "browser" : "app") : null;
  if (accountBanner) {
    if (cloudOutOfHours(result?.account) && result?.machines.length) {
      banners.push(
        <div key="saved-work" className="ade-ig-mini-rows">
          {result.machines.flatMap((box) => {
            // At 0 hours no computer wakes; each lane's saved work reads with no wake.
            const lane = (box as CloudLaneMachine).lane;
            return lane?.laneId ? [
              <div key={box.instanceId} className="ade-ig-mini-row">
                <span className="ade-ig-mini-title">{lane.laneName ?? "Lane"}</span>
                <CloudLaneSavedWork laneId={lane.laneId} laneName={lane.laneName} />
              </div>,
            ] : [];
          })}
        </div>,
      );
    }
    banners.push(
      <Banner
        key="hours"
        layout="inline"
        model={{
          ...accountBanner,
          icon: <CloudMark size={15} />,
          actions: onOpenSettings ? [{ label: `Plans and ${cloudUnitWords(result?.state === "ok" ? result.account : null).noun}`, onClick: onOpenSettings }] : undefined,
          report: false,
        }}
      />,
    );
  }
  return banners.length ? <div style={{ display: "grid", gap: 8 }}>{banners}</div> : null;
}

/**
 * ADE Cloud as one machine in the machine list: how many lanes it has, how
 * many are awake, and the hours left. Each lane's computer is ADE's
 * business; Settings › ADE Cloud lists the lanes by name, with their sizes and
 * actions. Never a computer's own name or id.
 */
export function AdeCloudMachineRow({
  boxes,
  account,
  known,
  onOpenSettings,
}: {
  boxes: readonly CloudMachine[];
  account: CloudAccountState | null;
  /** The account's computers were read; before that the row claims nothing. */
  known: boolean;
  onOpenSettings?: (() => void) | null;
}) {
  // A lane kept without a computer (its computer freed) is still a lane.
  const kept = useCloudLanesWithoutComputer(cloudLaneLifeAvailable()).lanes;
  const laneIds = [
    ...boxes.flatMap((box) => {
      const laneId = (box as CloudLaneMachine).lane?.laneId;
      return laneId ? [laneId] : [];
    }),
    ...kept.map((lane) => lane.laneId),
  ];
  const awake = cloudGroupTotals(boxes).running;
  const words = cloudUnitWords(account);
  const hoursLeft = account ? words.short(cloudHoursShownMilli(account)) : null;
  // Parts of one line, each its own phrase: a sentence never gets the hours
  // joined onto it with a comma ("…start one., 0 h left").
  const line = adeCloudMachineLine({ known, laneIds, awake });
  return (
    <div style={machineRowStyle} data-ade-cloud-machine="">
      <div className="ade-cx-row-grid">
        <span className="ade-cx-cloud-avatar" aria-hidden>
          <CloudMark size={18} bold />
        </span>
        <div style={{ minWidth: 0, display: "grid", gap: 4 }}>
          <span style={nameStyle}>{ADE_CLOUD_NAME}</span>
          <span style={subTextStyle}>
            {line}
            {hoursLeft != null ? <span className="kit-num">{` · ${hoursLeft} left`}</span> : null}
          </span>
        </div>
        {onOpenSettings ? (
          <div className="ade-cx-row-actions">
            <button type="button" onClick={onOpenSettings} style={{ ...connectButtonStyle, marginRight: 4 }}>
              Open
            </button>
          </div>
        ) : <span />}
      </div>
    </div>
  );
}

/** A row whose cloud computer was deleted on the provider's side: Forget takes its entry off the list. */
export function cloudDeletedRow(name: string, onForget: () => void): { label: string; action: ReactNode } {
  return {
    label: `Deleted on ${ADE_CLOUD_NAME}. It no longer exists.`,
    action: (
      <button type="button" aria-label={`Forget ${name}`} onClick={onForget} style={{ ...connectButtonStyle, marginRight: 4 }}>
        <EyeSlash size={13} />
        Forget
      </button>
    ),
  };
}
