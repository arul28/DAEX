import { ChatCircleText, DeviceMobile, Monitor, PhoneCall } from "@phosphor-icons/react";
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
      sentence="Start chats, answer your agents or call one, and review pull requests. Open any lane's screen to watch or take over, or stream your app from your Mac's simulator."
      callouts={[
        { spot: "top-left", icon: <ChatCircleText weight="fill" />, title: "Answer your agents", detail: "From anywhere" },
        { spot: "bottom-right", icon: <PhoneCall weight="fill" />, tint: TINT.green, title: "Call any chat", detail: "Hands-free, even locked" },
        { spot: "right", icon: <Monitor weight="fill" />, tint: TINT.sky, title: "Any lane's screen", detail: "Watch it, or take over by touch" },
      ]}
      action={{ tipId: "phone", label: "Pair your iPhone" }}
      picture={{ src: picture, width: 1800, height: 1271, alt: "Three screens of the iPhone app: the work list, a pull request and a voice call with a chat" }}
    />
  );
}
