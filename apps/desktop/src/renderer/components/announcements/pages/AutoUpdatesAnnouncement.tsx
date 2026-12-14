import { AppleLogo, ArrowsClockwise, ChatCircleDots, Cloud, Flask, Moon, WindowsLogo } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import { RolloutScene } from "./whatsNewScenes";
import { BRAND } from "../../../../shared/brand";

/**
 * Automatic updates on by default, only while idle and never over a running
 * chat (#3277, #3285), and Update all one computer first (#3343). The statuses
 * are `canaryFleetUpdate.ts`'s own. Beta (was `ade-beta`) is one note. Says
 * "can": Linux installs outside AppImage still update by hand.
 */
export default function AutoUpdatesAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <ArrowsClockwise weight="bold" />, name: "Updates" }}
      headline="Updates that *look after themselves*."
      sentence={`${BRAND.NAME} can now update by itself while your computer is idle, and never in the middle of a running chat. Update all tries one computer first, and stops if it fails.`}
      action={{ setting: "general.auto-updates", hint: "Choose whether this computer installs updates by itself.", label: "Update settings" }}
      scene={(
        <RolloutScene
          title="Update all"
          count="3 computers"
          machines={[
            { name: "Studio Mac", icon: <AppleLogo weight="fill" />, status: "Verifying health…", first: true },
            { name: "Windows PC", icon: <WindowsLogo weight="fill" />, status: "Waiting for Studio Mac…" },
            { name: "Cloud Linux", icon: <Cloud weight="fill" />, status: "Waiting for Studio Mac…" },
          ]}
          notes={[
            { icon: <Moon weight="fill" />, text: "Only while you're away" },
            { icon: <ChatCircleDots weight="fill" />, text: "Waits for running chats" },
            { icon: <Flask weight="fill" />, text: "Beta gets new features first" },
          ]}
        />
      )}
    />
  );
}
