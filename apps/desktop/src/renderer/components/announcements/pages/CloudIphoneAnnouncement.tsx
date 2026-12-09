import { DeviceMobile, HandTap, WindowsLogo } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/cloud-iphone.webp";
import { BRAND } from "../../../../shared/brand";
import penguin from "../../../assets/bots/stills-192/penguin.webp";

export default function CloudIphoneAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <DeviceMobile size={17} weight="fill" color="#0ea5e9" />, name: BRAND.CLOUD_NAME }}
      headline="Your agents drive *iPhones in the cloud*."
      sentence="Agents build your iPhone app, open it and tap through it, even from Windows or Linux. You watch it live beside the chat."
      scout={penguin}
      callouts={[
        { spot: "top-left", icon: <WindowsLogo size={17} weight="fill" />, tint: "#0ea5e9", title: "From Windows or Linux", detail: "No Mac needed" },
        { spot: "bottom-right", icon: <HandTap size={17} weight="fill" />, title: "Taps through your app", detail: "Builds it, opens it, tests it" },
      ]}
      action={{ tipId: "cloud-iphone", label: "Show me where" }}
      picture={{ src: picture, alt: "A chat with the app running on a cloud iPhone Duo beside it" }}
    />
  );
}
