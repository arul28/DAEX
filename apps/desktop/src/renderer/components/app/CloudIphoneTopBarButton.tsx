import { isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import {
  cloudPhoneIsUp,
  cloudPhoneMinutesLeft,
  useCloudPhoneBackgroundReads,
  useCloudPhoneIdleCountdown,
  useCloudPhoneLive,
  useCloudPhoneMarkShown,
} from "../../state/cloudPhoneLive";
import { useTabCopyPin } from "../../state/repositoryScope";
import { BRAND } from "../../../shared/brand";
import { CloudIphoneSheet, useCloudIphoneSheetAnchor } from "./CloudIphoneSheet";
import { PhoneDeviceGlyph } from "../cloudLane/machineCard/CloudOsBadge";
import { cloudPhoneDeviceOf } from "../../../shared/cloudPhone";
import "../cloudLane/machineCard/cloudMachineCard.css";

/**
 * The DAEX Cloud iPhone in the top bar, only while one runs or starts and no
 * session on screen carries its mark (that session's mark opens the same
 * sheet, and says which chat uses it): a Dusk pill, "iPhone · On",
 * "iPhone · Starting…", "iPhone · Stopping soon" (the device and a dot on a
 * narrow window), that opens the phone's Dusk card (`CloudIphoneSheet`).
 * One phone per account, so it is the same phone whichever chat or machine
 * started it.
 *
 * The phone is read through the tab's machine: it is the account's, so any
 * brain answers the same. Reads are `useCloudPhoneBackgroundReads`'s, shared
 * with the tools pane. A tab bound to ADE Cloud has no brain of its own to
 * ask (ADE Cloud as a machine refuses calls): there the icon follows only
 * what a tools pane reads.
 */
export function CloudIphoneTopBarButton({ enabled }: { enabled: boolean }) {
  const pin = useTabCopyPin();
  const reads = enabled && typeof window !== "undefined" && typeof window.ade?.cloudPhone?.status === "function";
  useCloudPhoneBackgroundReads(pin, reads && !isAdeCloudBinding(pin));
  const live = useCloudPhoneLive();
  const up = cloudPhoneIsUp(live);
  // A session on screen that drives the phone carries it (`SessionToolUseMarks`): the top bar then shows nothing.
  const markShown = useCloudPhoneMarkShown();
  const sheet = useCloudIphoneSheetAnchor();
  // Minutes on the button need a slow tick; the open sheet keeps its own.
  const { now, warn } = useCloudPhoneIdleCountdown(live, up && !markShown, false);
  if (!reads || !up || (markShown && !sheet.open)) return null;
  const starting = live.status?.phone?.state === "starting";
  const left = cloudPhoneMinutesLeft(live, now);
  const title = starting
    ? `${BRAND.CLOUD_NAME} iPhone starting`
    : `${BRAND.CLOUD_NAME} iPhone on${left != null ? ` · ${left} min left` : ""}${warn ? " · stopping soon with no input" : ""}`;
  const phone = live.status?.phone ?? null;
  const stoppingSoon = warn || phone?.stopNotice != null;
  const stateWord = starting ? "Starting…" : stoppingSoon ? "Stopping soon" : "On";
  return (
    <>
      <button
        ref={sheet.buttonRef}
        type="button"
        aria-label={`${BRAND.CLOUD_NAME} iPhone: ${stateWord}`}
        aria-haspopup="dialog"
        aria-expanded={sheet.open}
        title={title}
        data-cloud-iphone-button=""
        data-state={starting ? "starting" : warn ? "warn" : "on"}
        className="adecm-pill"
        data-size="bar"
        data-power={starting ? "waking" : "awake"}
        data-alert={stoppingSoon ? "warn" : undefined}
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
        onClick={sheet.toggle}
      >
        <span className="adecm-pill-os" aria-hidden="true"><PhoneDeviceGlyph device={cloudPhoneDeviceOf(phone?.device)} size={13} /></span>
        <span className="adecm-pill-label">
          iPhone
          <span aria-hidden="true">·</span>
          {stateWord}
        </span>
        <i className="adecm-pill-dot" aria-hidden="true" />
      </button>
      {sheet.pos ? <CloudIphoneSheet pos={sheet.pos} pin={pin} onClose={sheet.close} /> : null}
    </>
  );
}
