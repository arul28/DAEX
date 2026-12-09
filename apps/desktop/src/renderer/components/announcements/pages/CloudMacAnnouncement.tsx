import { AppleLogo, Laptop, Monitor } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/cloud-mac.webp";
import { BRAND } from "../../../../shared/brand";
import lion from "../../../assets/bots/stills-192/lion.webp";

export default function CloudMacAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <AppleLogo weight="fill" />, name: BRAND.CLOUD_NAME }}
      headline="Give your agents *their own Mac*."
      sentence="Build and test Apple apps with Xcode from any computer. Your agent keeps working on it when you close your laptop."
      scout={lion}
      callouts={[
        { spot: "top-left", icon: <AppleLogo weight="fill" />, tint: "#64748b", title: "Xcode, ready", detail: "Build and test Apple apps" },
        { spot: "right", icon: <Laptop weight="fill" />, tint: TINT.amber, title: "Close your laptop", detail: "Your agent keeps going" },
        { spot: "bottom-left", icon: <Monitor weight="fill" />, tint: TINT.sky, title: "Watch it live", detail: "The Mac's screen beside the chat" },
      ]}
      action={{ tipId: "cloud-mac", label: "Try it in a new chat" }}
      picture={{ src: picture, alt: "A chat that built an iPhone app, with the Mac's screen live beside it" }}
    />
  );
}
