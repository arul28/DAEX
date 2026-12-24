import { BRAND } from "../../../../shared/brand";
import { accountProviderCaption, accountSessionState, useAccountStatus } from "../../../lib/account";
import { isWebClientMode } from "../../../lib/webClientMode";
import { useAppStore } from "../../../state/appStore";
import { useCloudAccount } from "../../../state/cloudAccountStore";
import { SignInCard } from "../../account/AccountPage";
import { AccountDetailsRows } from "../../account/AccountDetailsRows";
import { planName } from "../cloudDashboard/cloudDashboardModel";
import { useNeedsAttention } from "../overview/useNeedsAttention";
import { SettingsMore } from "../primitives";
import { GlanceCards } from "./GlanceCards";
import { NeedsAttentionStrip } from "./NeedsAttentionStrip";
import { UpdatesRows } from "./UpdatesRows";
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
  const attention = useNeedsAttention({ hasProject });
  const { sources } = attention;
  const { status, refresh } = useAccountStatus();
  const cloudAccount = useCloudAccount();
  const web = isWebClientMode();

  return (
    <div className="ade-gen">
      {status.signedIn ? (
        <YouSky status={status} line={cloudAccount ? `${BRAND.CLOUD_NAME} ${planName(cloudAccount)}` : accountProviderCaption(status)} />
      ) : (
        <SignedOutSky>
          <SignInCard configured={status.configured !== false} onSignedIn={() => void refresh()} sessionState={accountSessionState(status)} />
        </SignedOutSky>
      )}
      {/* The checks are about this computer and the open project; a browser has neither. */}
      {web ? null : (
        <NeedsAttentionStrip attention={attention} hasProject={hasProject} projectRoot={sources.report?.projectRoot ?? project?.rootPath ?? null} />
      )}
      <GlanceCards sources={sources} />
      {web ? null : <UpdatesRows info={sources.info} />}
      {status.signedIn ? <SettingsMore title="Account"><AccountDetailsRows status={status} /></SettingsMore> : null}
    </div>
  );
}
