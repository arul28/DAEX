import { AppleLogo, CheckCircle, Cloud, DeviceMobile, LinuxLogo, WindowsLogo } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import video from "./assets/own-screen.mp4";
import still from "./assets/own-screen-still.webp";
import { BRAND } from "../../../../shared/brand";

/**
 * A lane's own screen on every system (`daex screen`): a Mac's virtual
 * display, a Windows private session, a Linux box's own display, and a DAEX
 * Cloud computer's (was `windows-desktop`). The recording is a cloud Mac's.
 */
export default function OwnScreenAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <><AppleLogo weight="fill" /><WindowsLogo weight="fill" color="#0078d4" /><LinuxLogo weight="fill" /></>, name: "Every computer" }}
      headline="Every agent gets *its own screen*."
      sentence={`On a Mac, a Windows PC, a Linux box or a ${BRAND.CLOUD_NAME} computer, agents open apps, click and type on a screen of their own. Yours stays free, and you can watch from the desktop, the web or your phone.`}
      callouts={[
        { spot: "top-right", icon: <Cloud weight="fill" />, tint: TINT.sky, title: `${BRAND.CLOUD_NAME} too`, detail: "Linux and Mac computers" },
        { spot: "bottom-left", icon: <DeviceMobile weight="fill" />, title: "Watch from anywhere", detail: "Desktop, web or phone" },
        { spot: "bottom-right", icon: <CheckCircle weight="fill" />, tint: TINT.green, title: "Sends back proof", detail: "Your screen stays yours" },
      ]}
      action={{ tipId: "private-desktop", label: "See where" }}
      recording={{
        video,
        still,
        width: 1600,
        height: 1000,
        alt: "An agent builds an iPhone app in Xcode on its own cloud Mac screen, shown beside the chat",
      }}
    />
  );
}
