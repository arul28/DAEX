import { AppleLogo, DesktopTower, LinuxLogo, WindowsLogo } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/across-computers.webp";
import deer from "../../../assets/bots/stills-192/deer.webp";

export default function AcrossComputersAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <DesktopTower weight="fill" />, name: "Your computers" }}
      headline="One chat, *every computer* you own."
      sentence="Sitting at a Windows PC? Ask your agent to run the Xcode tests on your Mac. It works on any computer you connect."
      scout={deer}
      callouts={[
        { spot: "top-left", icon: <AppleLogo weight="fill" />, tint: "#64748b", title: "Studio Mac", detail: "48 iPhone tests in Xcode" },
        { spot: "right", icon: <LinuxLogo weight="fill" />, tint: TINT.amber, title: "Build box", detail: "131 tests on Linux" },
        { spot: "bottom-left", icon: <WindowsLogo weight="fill" />, tint: TINT.sky, title: "This PC", detail: "Where you asked from" },
      ]}
      action={{ tipId: "other-machine-commands", label: "Try it in a new chat" }}
      picture={{ src: picture, width: 1600, height: 944, alt: "One chat that ran its tests on a Mac, a Linux computer and a Windows PC" }}
    />
  );
}
