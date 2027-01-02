import { Brain, Browser, Clock, Robot } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/scouts.webp";
import { BRAND } from "../../../../shared/brand";
import bunny from "../../../assets/bots/stills-192/bunny.webp";

export default function ScoutsAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <Robot weight="fill" color="#8b5cf6" />, name: BRAND.BOTS_NAME }}
      headline="Helpers that *remember*."
      sentence={`Give a ${BRAND.BOT_NOUN} a job and it remembers how you like it done. It works on a schedule and runs errands in its own browser and screen. Keep it on ${BRAND.CLOUD_NAME} and it works while your computer is off.`}
      scout={bunny}
      callouts={[
        { spot: "bottom-right", icon: <Clock weight="fill" />, title: "Works on a schedule", detail: "Every morning, or every hour" },
        { spot: "right", icon: <Brain weight="fill" />, tint: "#ec4899", title: "Remembers you", detail: "What you told it last week too" },
        { spot: "bottom-left", icon: <Browser weight="fill" />, tint: TINT.sky, title: "Runs errands", detail: "Take over its browser any time" },
      ]}
      action={{ tipId: "cto", label: `Meet your ${BRAND.BOTS_NOUN}` }}
      picture={{ src: picture, width: 1600, height: 1000, alt: "Release Scout open beside Build Scout, Research Scout and Inbox Scout: what it is working on, its pull requests and its proof" }}
    />
  );
}
