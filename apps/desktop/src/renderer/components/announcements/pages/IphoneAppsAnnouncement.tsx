import { AppleLogo, DeviceMobile, LinuxLogo, PaperPlaneTilt, Lightning, WindowsLogo } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import { ShipScene } from "./whatsNewScenes";
import { BRAND } from "../../../../shared/brand";

/**
 * Getting an iPhone app onto a phone, from any computer: the Cloud iPhone
 * for Windows and Linux (was `cloud-iphone`, `phone-simulator-stream`,
 * `iphone-duo`), the plan card's ways onto a real phone with their times
 * (`daex apple plan`, #3259/#3348/#3377), your own iPhone and Expo Go
 * (#3260/#3346), and `daex apple release` from any Mac or DAEX Cloud (#3258).
 */
export default function IphoneAppsAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <AppleLogo weight="fill" />, name: "iPhone apps" }}
      headline="Build and ship *iPhone apps* from any computer."
      sentence={`On Windows or Linux, your app runs on an iPhone in ${BRAND.CLOUD_NAME}. When you want it on your own phone, your agent puts it there through Expo Go, a cable or Wi-Fi, or TestFlight.`}
      scene={(
        <ShipScene
          phoneLabel={`An iPhone in ${BRAND.CLOUD_NAME}`}
          from={[
            { icon: <WindowsLogo weight="fill" />, tint: TINT.sky, name: "Windows", detail: "On a cloud iPhone" },
            { icon: <LinuxLogo weight="fill" />, tint: TINT.amber, name: "Linux", detail: "On a cloud iPhone" },
            { icon: <AppleLogo weight="fill" />, tint: "#64748b", name: "Mac", detail: "Its own simulator too" },
          ]}
          to={[
            { icon: <Lightning weight="fill" />, tint: "#334155", name: "Expo Go", detail: "About a minute" },
            { icon: <DeviceMobile weight="fill" />, tint: TINT.green, name: "Your iPhone", detail: "By cable or Wi-Fi" },
            { icon: <PaperPlaneTilt weight="fill" />, tint: "#2563eb", name: "TestFlight", detail: "15–30 minutes" },
          ]}
        />
      )}
      action={{ tipId: "ios-simulator", label: "Show me where" }}
    />
  );
}
