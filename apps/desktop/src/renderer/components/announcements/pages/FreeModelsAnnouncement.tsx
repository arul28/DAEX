import { Key, Megaphone, Sparkle } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/free-models.webp";
import { BRAND } from "../../../../shared/brand";
import cat from "../../../assets/bots/stills-192/cat.webp";

export default function FreeModelsAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <Sparkle weight="fill" color="#10b981" />, name: `${BRAND.NAME} Free Models` }}
      headline="Chat *for free*."
      sentence="Pick DeepSeek or GLM and start, with no AI account or key. Ads pay for it."
      scout={cat}
      callouts={[
        { spot: "top-left", icon: <Key weight="fill" />, tint: TINT.green, title: "No AI account, no key", detail: "Pick DeepSeek or GLM and start" },
        { spot: "bottom-right", icon: <Megaphone weight="fill" />, tint: TINT.amber, title: "Ads pay for it", detail: "You pay nothing" },
      ]}
      action={{ tipId: "free-models", label: "Try it in a new chat" }}
      picture={{ src: picture, alt: "The model picker of a new chat, open on the free models" }}
    />
  );
}
