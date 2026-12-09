import { Brain, Clock, CloudCheck, Robot } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/scouts.webp";
import { BRAND } from "../../../../shared/brand";
import bunny from "../../../assets/bots/stills-192/bunny.webp";

export default function ScoutsAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <Robot size={17} weight="fill" color="#8b5cf6" />, name: BRAND.BOTS_NAME }}
      headline="Helpers that *remember*."
      sentence={`Give a ${BRAND.BOT_NOUN} a job and it keeps at it. It remembers what you say, works on a schedule and can run on ${BRAND.CLOUD_NAME} for free, even while your computer is off.`}
      scout={bunny}
      callouts={[
        { spot: "top-left", icon: <Clock size={17} weight="fill" />, title: "Works on a schedule", detail: "Every morning, or every hour" },
        { spot: "right", icon: <Brain size={17} weight="fill" />, tint: "#ec4899", title: "Remembers you", detail: "What you told it last week too" },
        { spot: "bottom-left", icon: <CloudCheck size={17} weight="fill" />, tint: "#0ea5e9", title: "Free on DAEX Cloud", detail: "Even with your computer off" },
      ]}
      action={{ tipId: "cto", label: `Meet your ${BRAND.BOTS_NOUN}` }}
      picture={{ src: picture, alt: "A research scout answering in its chat, beside release, build and inbox scouts" }}
    />
  );
}
