import { AppleLogo, DesktopTower, FileZip, LinuxLogo, WindowsLogo } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import { MachinesScene } from "./whatsNewScenes";
import { BRAND } from "../../../../shared/brand";

/**
 * One chat working on several of the person's computers: commands on another
 * machine (`other-machine-commands`), and copying or downloading files and
 * folders between computers.
 */
export default function AcrossComputersAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <DesktopTower weight="fill" />, name: "Your computers" }}
      headline="One chat, *every computer* you own."
      sentence="Sitting at a Windows PC? Ask your agent to run the Xcode tests on your Mac. Copy any file or folder between your computers, or download it to the one you're on."
      scene={(
        <MachinesScene
          ask="Run the tests on my Mac, my Linux box and here."
          machines={[
            { icon: <AppleLogo weight="fill" />, tint: "#64748b", name: "Studio Mac", detail: "Over Tailscale", ran: "48 iPhone tests in Xcode", passed: 48, total: 48 },
            { icon: <LinuxLogo weight="fill" />, tint: TINT.amber, name: "Build box", detail: `Over the ${BRAND.NAME} relay`, ran: "131 tests on Linux", passed: 131, total: 131 },
            { icon: <WindowsLogo weight="fill" />, tint: TINT.sky, name: "This PC", detail: "Where you asked from", ran: "131 tests on Windows", passed: 131, total: 131 },
          ]}
          copy={{ icon: <FileZip weight="fill" />, name: "simulator-logs.zip", route: "Studio Mac to This PC", size: "18 MB", share: 0.72 }}
        />
      )}
      action={{ tipId: "other-machine-commands", label: "Try it in a new chat" }}
    />
  );
}
