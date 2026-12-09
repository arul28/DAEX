import { Laptop } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import { NotchScene } from "./whatsNewScenes";

/** On a MacBook with a notch: chats that need you drop out of it, and so does the quick prompt. */
export default function NotchAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <Laptop size={17} weight="fill" />, name: "MacBook notch" }}
      headline="Your agents, *in the notch*."
      sentence="When a chat needs you or finishes, it drops out of the notch with where it ran. Click it to open the chat. Option+Space grows the quick prompt from there too."
      action={{ setting: "notifications.notch", hint: "Turn notch alerts on or off for this Mac.", label: "Notch settings" }}
      scene={<NotchScene />}
    />
  );
}
