import { AppleLogo, Lightning, LinuxLogo, Moon } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/daex-cloud.webp";
import frog from "../../../assets/bots/stills-192/frog.webp";
import { BRAND } from "../../../../shared/brand";

/** DAEX Cloud's free Linux, and what made it quick: warm starts and instant chats. Takes in the cloud Mac (was `cloud-mac`). */
export default function DaexCloudAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <LinuxLogo weight="fill" />, name: BRAND.CLOUD_NAME }}
      headline="*Unlimited Linux* for your agents."
      sentence="They keep working while your computer is off. The Small size is free on every paid plan, and on Free with ads in the US. Now each repository starts warm, and a Mac is there when you need Xcode."
      action={{ tipId: "ade-cloud", label: "Try it in a new chat" }}
      picture={{ src: picture, alt: `The new-chat page with the ${BRAND.CLOUD_NAME} computer picker open: Linux and Mac, Small to X-Large` }}
      scout={frog}
      callouts={[
        { spot: "top-left", icon: <Lightning weight="fill" />, tint: TINT.amber, title: "Starts warm", detail: "Your repo and its packages, saved for next time" },
        { spot: "right", icon: <Moon weight="fill" />, title: "Opens while it sleeps", detail: "A cloud chat shows at once, no waiting" },
        { spot: "bottom-left", icon: <AppleLogo weight="fill" />, tint: "#64748b", title: "A Mac too", detail: "Build and test Apple apps in Xcode" },
      ]}
    />
  );
}
