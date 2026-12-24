import type { CSSProperties } from "react";
import { BRAND } from "../../../shared/brand";
import { CLOUD_COMPUTER_SIGNED_OUT_SENTENCE, CLOUD_COMPUTER_SIGN_IN_LABEL } from "../../../shared/cloudMac";
import { Banner } from "../ui/notice";
import { useCloudLanePendingPower } from "./cloudLanePendingPower";
import { signInCloudComputerAgain } from "./cloudSignInAgain";

/** A view whose cloud computer lost its DAEX sign-in: what that means, and "Sign in again". `phrase` names the computer ("this chat's computer"). */
export function CloudSignedOutBanner({ instanceId, phrase, onSignedIn, style }: {
  instanceId: string;
  phrase: string;
  onSignedIn?: () => void;
  style?: CSSProperties;
}) {
  const signingIn = useCloudLanePendingPower(instanceId) === "waking";
  return (
    <Banner
      layout="inline"
      style={style}
      model={{
        id: `cloud-signed-out:${instanceId}`,
        tone: signingIn ? "info" : "warning",
        busy: signingIn,
        title: signingIn ? `Signing in ${phrase}…` : `${phrase.charAt(0).toUpperCase()}${phrase.slice(1)} is signed out of ${BRAND.NAME}`,
        detail: signingIn ? "This takes a few minutes. You can leave this page." : CLOUD_COMPUTER_SIGNED_OUT_SENTENCE,
        report: false,
        actions: signingIn
          ? undefined
          : [{
              label: CLOUD_COMPUTER_SIGN_IN_LABEL,
              variant: "solid",
              onClick: () => void signInCloudComputerAgain(instanceId, phrase).then((signedIn) => { if (signedIn) onSignedIn?.(); }),
            }],
      }}
    />
  );
}
