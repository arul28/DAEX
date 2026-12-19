import { ChatCircleText, DeviceMobile, GitPullRequest, Monitor } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/phone-app.webp";
import { BRAND } from "../../../../shared/brand";

export default function PhoneAppAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <DeviceMobile weight="fill" />, name: "iPhone app" }}
      headline={`All of ${BRAND.NAME}, *in your pocket*.`}
      sentence="Start chats and answer your agents, review pull requests, and open any lane's screen to watch or take over. Your app can stream from your Mac's simulator straight to your phone."
      callouts={[
        { spot: "top-left", icon: <ChatCircleText weight="fill" />, title: "Answer your agents", detail: "From anywhere" },
        { spot: "bottom-right", icon: <GitPullRequest weight="bold" />, tint: TINT.green, title: "Review pull requests", detail: "And launch cloud computers" },
        { spot: "right", icon: <Monitor weight="fill" />, tint: TINT.sky, title: "Any lane's screen", detail: "Watch it, or take over by touch" },
      ]}
      action={{ tipId: "phone", label: "Pair your iPhone" }}
      picture={{ src: picture, width: 1800, height: 1271, alt: "Three screens of the iPhone app: the work list, a pull request and a new cloud computer" }}
    />
  );
}
