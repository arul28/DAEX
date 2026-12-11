import { useEffect } from "react";
import { Gift } from "@phosphor-icons/react";
import { cloudReferralOf } from "../../../../shared/adeCloud";
import { cloudUnitWords } from "../../../../shared/cloudUnitWords";
import { BRAND } from "../../../../shared/brand";
import { closeInviteDialog, useInviteDialogSource } from "../../../lib/invitePill";
import { navigateToAppTarget } from "../../../lib/openExternal";
import { refreshCloudAccount, useCloudAccount } from "../../../state/cloudAccountStore";
import { Dialog } from "../../ui/dialog";
import { CloudInviteBody } from "./CloudInvite";
import "./cloudDashboard.css";

/**
 * The invite window: "Invite friends, get free cloud credits" from the sidebar
 * pill or the header cloud meter opens here, with the link to copy right in
 * front of the person. (It used to deep-link to the invite card near the
 * bottom of Settings › DAEX Cloud, which a click often landed short of.)
 */
export function InviteFriendsDialogHost() {
  const source = useInviteDialogSource();
  const open = source != null;
  const account = useCloudAccount(open);
  const referral = cloudReferralOf(account);

  // Read the account fresh on open, so friends joined and invites left are current.
  useEffect(() => {
    if (open) refreshCloudAccount();
  }, [open]);

  // Signed out, or the account lost its referral while closed: nothing to show.
  useEffect(() => {
    if (open && account && !referral) closeInviteDialog();
  }, [open, account, referral]);

  if (!open || !account || !referral) return null;
  const { noun } = cloudUnitWords(account);
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) closeInviteDialog();
      }}
      title={`Invite friends, get free cloud ${noun}`}
      icon={<Gift size={16} weight="fill" />}
      tone="accent"
      size="md"
      width={520}
      testId="invite-friends-dialog"
      panelClassName="adecd-invite-dialog"
      actions={[
        {
          label: `Open ${BRAND.CLOUD_NAME} settings`,
          variant: "link",
          onClick: () => {
            closeInviteDialog();
            navigateToAppTarget({ kind: "settings", tab: "ade-cloud", anchor: "cloud-invite" });
          },
        },
        { label: "Done", variant: "secondary", onClick: closeInviteDialog },
      ]}
    >
      <CloudInviteBody account={account} referral={referral} onChanged={refreshCloudAccount} copiedFrom={`from_${source}`} />
    </Dialog>
  );
}
