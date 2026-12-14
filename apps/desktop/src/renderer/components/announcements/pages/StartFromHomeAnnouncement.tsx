import { GitFork, House, Rows, Cloud } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/start-from-home.webp";
import bunny from "../../../assets/bots/stills-192/bunny.webp";
import { BRAND } from "../../../../shared/brand";

/** Home's prompt box (#3210): pick the project, computer and lane under it, then send. */
export default function StartFromHomeAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <House weight="fill" />, name: "Home" }}
      headline="Start any task *from Home*."
      sentence="Type it on Home, then pick the project, the computer and the lane right under the box. Your agent starts there, with your usual model and settings."
      scout={bunny}
      callouts={[
        { spot: "top-right", icon: <Cloud weight="fill" />, tint: TINT.sky, title: "Run it anywhere", detail: `This computer, another one or ${BRAND.CLOUD_NAME}` },
        { spot: "left", icon: <GitFork weight="bold" />, tint: TINT.green, title: "A fresh lane", detail: "Or one you already have" },
        { spot: "bottom-right", icon: <Rows weight="bold" />, title: "Three views", detail: "Focus, Hybrid or Dashboard" },
      ]}
      picture={{ src: picture, width: 1600, height: 1216, alt: "Home with a prompt in its box and the project, computer and lane pickers under it, above the projects list" }}
    />
  );
}
