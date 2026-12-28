import { AppleLogo, At, Cpu, Lightning, LinuxLogo } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature, type Callout } from "./WhatsNewFeature";
import picture from "./assets/daex-cloud.webp";
import frog from "../../../assets/bots/stills-192/frog.webp";
import { BRAND } from "../../../../shared/brand";
import { cloudMacOfferOf } from "../../../../shared/cloudMac";
import { useCloudAccount } from "../../../state/cloudAccountStore";
import { isMacPlatform } from "../../../lib/platform";

/**
 * DAEX Cloud's free Linux: Standard and Full sizes (#4000), and `@DAEX Cloud`,
 * which lends any chat a computer (#3664, #3869). Takes in the cloud Mac (was
 * `cloud-mac`), but only off a Mac and for an account the server offers one to
 * (`catalog.mac`), as the `cloud-mac` tip; others hear that it starts warm.
 *
 * Small is free on Free only with ads, and only some countries have them
 * (`pricing.ads.available`), so the price line is the account's own.
 */
export default function DaexCloudAnnouncement({ close }: AnnouncementPageProps) {
  const account = useCloudAccount();
  const offer = cloudMacOfferOf(account);
  const ads = account?.pricing?.ads;
  const free = !ads
    ? "on Free with ads in the US, Canada, the UK and Australia"
    : ads.available ? "on Free with ads on" : "Free comes with credits for it every month";
  const macOffered = offer !== null && !isMacPlatform();
  const third: Callout = macOffered
    ? { spot: "bottom-left", icon: <AppleLogo weight="fill" />, tint: "#64748b", title: "A Mac too", detail: "Build and test Apple apps in Xcode" }
    : { spot: "bottom-left", icon: <Lightning weight="fill" />, tint: TINT.amber, title: "Starts warm", detail: "Your repo and its packages, saved for next time" };
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <LinuxLogo weight="fill" />, name: BRAND.CLOUD_NAME }}
      headline="*Unlimited Linux* for your agents."
      sentence={`They keep working while your computer is off. The Small size is free on every paid plan, and ${free}. Need more? Pick a bigger one, up to 8 CPUs and 32 GB.`}
      action={{ tipId: "ade-cloud", label: "Try it in a new chat" }}
      picture={{ src: picture, alt: `The new-chat page with the ${BRAND.CLOUD_NAME} size picker open on Full: 4 CPUs and 8 GB, with Docker, the Android emulator and Windows` }}
      scout={frog}
      callouts={[
        { spot: "top-left", icon: <Cpu weight="fill" />, tint: TINT.sky, title: "Full size", detail: "Runs Docker, Android and Windows" },
        { spot: "top-right", icon: <At weight="bold" />, title: `Type @${BRAND.CLOUD_NAME}`, detail: "Lend any chat a computer" },
        third,
      ]}
    />
  );
}
