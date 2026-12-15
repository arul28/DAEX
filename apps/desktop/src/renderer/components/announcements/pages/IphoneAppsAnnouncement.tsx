import { AppleLogo, Cloud, DeviceMobile, PaperPlaneTilt } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/iphone-plan.webp";
import fox from "../../../assets/bots/stills-192/fox.webp";
import { BRAND } from "../../../../shared/brand";

/**
 * Getting an iPhone app onto a phone, from any computer: the plan card
 * (`daex apple plan`, #3259/#3348/#3377), your own iPhone and Expo Go
 * (#3260/#3346), `daex apple release` from any Mac or DAEX Cloud (#3258),
 * and the Cloud iPhone (was `cloud-iphone`, `phone-simulator-stream`, `iphone-duo`).
 */
export default function IphoneAppsAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <AppleLogo weight="fill" />, name: "iPhone apps" }}
      headline="Build and ship *iPhone apps* from any computer."
      sentence="Ask for your app on your phone, and your agent shows every way to get it there with its cost and time. Open it in Expo Go, put it on your own iPhone, or send it to TestFlight."
      scout={fox}
      callouts={[
        { spot: "top-right", icon: <DeviceMobile weight="fill" />, tint: TINT.green, title: "Your own iPhone", detail: "Over a cable or Wi-Fi" },
        { spot: "left", icon: <PaperPlaneTilt weight="fill" />, tint: TINT.sky, title: "TestFlight", detail: `From any Mac or ${BRAND.CLOUD_NAME}` },
        { spot: "bottom-right", icon: <Cloud weight="fill" />, title: "An iPhone in the cloud", detail: "Even from Windows or Linux" },
      ]}
      action={{ tipId: "ios-simulator", label: "Open Apple Development" }}
      picture={{ src: picture, width: 1600, height: 1200, alt: "An agent asks how to get the app onto your iPhone: Expo Go, your own iPhone, an install link or TestFlight, each with its cost and time" }}
    />
  );
}
