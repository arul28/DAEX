import { BRAND } from "../../../../shared/brand";
import { updateTrackLabel } from "../../../../shared/updateTrack";
import { accountProviderCaption, accountSessionState, useAccountStatus } from "../../../lib/account";
import { isWebClientMode } from "../../../lib/webClientMode";
import { useAppStore } from "../../../state/appStore";
import { useCloudAccount } from "../../../state/cloudAccountStore";
import { SignInCard } from "../../account/AccountPage";
import { AccountDetailsRows } from "../../account/AccountDetailsRows";
import { useAutoUpdateSnapshot } from "../../app/useAutoUpdateSnapshot";
import { planName } from "../cloudDashboard/cloudDashboardModel";
import { useNeedsAttention } from "../overview/useNeedsAttention";
import { SettingsMore } from "../primitives";
import { useSettingsMachines } from "../machines/settingsMachinesContext";
import { GlanceCards } from "./GlanceCards";
import { NeedsAttentionStrip } from "./NeedsAttentionStrip";
import { UpdatesRows } from "./UpdatesRows";
import { updateReadyHere } from "./useComputersWithUpdate";
import { useAccountProvidersInSettings } from "../useAccountProviders";
import { SignedOutSky, YouSky } from "./YouSky";
import "./general.css";

/**
 * The top page of Settings, where it opens: you, what needs attention, where
 * everything stands (five doors to its page), updates, and your account.
 *
 * Reads nothing new: the attention check's one read on open, the auto-update
 * snapshot and the machine list Settings already has. Nothing here polls.
 */
export function GeneralPage() {
  const project = useAppStore((state) => state.project);
  const hasProject = Boolean(project?.rootPath);
  const accountProviders = useAccountProvidersInSettings();
  const attention = useNeedsAttention({ hasProject });
  const { sources } = attention;
  const { status, refresh } = useAccountStatus();
  const { openTab } = useSettingsMachines();
  const cloudAccount = useCloudAccount();
  const snapshot = useAutoUpdateSnapshot();
  const web = isWebClientMode();
  const running = snapshot.currentVersion || sources.info?.appVersion || "";
  const readyHere = !web && updateReadyHere(snapshot);
  const heroPill = web || !running ? null : (
    <button
      type="button"
      className="ade-you-pill"
      data-warn={readyHere ? "true" : undefined}
      onClick={() => openTab("general", "about")}
    >
      <span className="ade-you-pill-dot" aria-hidden />
      {readyHere
        ? `${snapshot.version} ready`
        : `${BRAND.NAME} ${running}${snapshot.track ? ` · ${updateTrackLabel(snapshot.track.running)}` : ""}`}
    </button>
  );

  return (
    <div className="ade-gen">
      {status.signedIn ? (
        <YouSky
          status={status}
          line={cloudAccount ? `${BRAND.CLOUD_NAME} ${planName(cloudAccount)}` : accountProviderCaption(status)}
          action={heroPill}
        />
      ) : (
        <SignedOutSky>
          <SignInCard configured={status.configured !== false} onSignedIn={() => void refresh()} sessionState={accountSessionState(status)} />
        </SignedOutSky>
      )}
      {/* The checks are about this computer and the open project; a browser has neither. */}
      {web ? null : (
        <NeedsAttentionStrip attention={attention} hasProject={hasProject} projectRoot={sources.report?.projectRoot ?? project?.rootPath ?? null} />
      )}
      <GlanceCards sources={sources} hasProject={hasProject || accountProviders} />
      {web ? null : <UpdatesRows info={sources.info} />}
      {status.signedIn ? <SettingsMore title="Account"><AccountDetailsRows status={status} /></SettingsMore> : null}
    </div>
  );
}
