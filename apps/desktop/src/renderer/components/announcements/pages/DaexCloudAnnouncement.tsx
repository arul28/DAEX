import { ArrowsClockwise, Lightning, LinuxLogo, Moon } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/ade-cloud.webp";
import frog from "../../../assets/bots/stills-192/frog.webp";
import { BRAND } from "../../../../shared/brand";

/** DAEX Cloud's free Linux, and what made it quick: warm starts, instant chats, updates on wake. */
export default function DaexCloudAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <LinuxLogo size={17} weight="fill" />, name: BRAND.CLOUD_NAME }}
      headline="*Unlimited Linux* for your agents."
      sentence="They keep working while your computer is off. The Small size is free on every paid plan, and on Free with ads in the US. Now each repository starts warm."
      action={{ tipId: "ade-cloud", label: "Try it in a new chat" }}
      picture={{ src: picture, alt: "The new-chat page with the DAEX Cloud computer picker open: Linux and Mac, Small to X-Large" }}
      scout={frog}
      callouts={[
        { spot: "top-left", icon: <Lightning size={17} weight="fill" />, tint: "#f59e0b", title: "Starts warm", detail: "Your repo and its packages, saved for next time" },
        { spot: "right", icon: <Moon size={17} weight="fill" />, title: "Opens while it sleeps", detail: "A cloud chat shows at once, no waiting" },
        { spot: "bottom-left", icon: <ArrowsClockwise size={17} weight="bold" />, tint: "#10b981", title: "Updates itself", detail: "Every time it wakes up" },
      ]}
    />
  );
}
