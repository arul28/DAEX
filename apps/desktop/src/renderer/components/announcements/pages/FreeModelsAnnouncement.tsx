import { Key, Megaphone, Sparkle } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/free-models.webp";
import { BRAND } from "../../../../shared/brand";
import cat from "../../../assets/bots/stills-192/cat.webp";

export default function FreeModelsAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <Sparkle size={17} weight="fill" color="#10b981" />, name: `${BRAND.NAME} Free Models` }}
      headline="Chat *for free*."
      sentence="Pick DeepSeek or GLM and start, with no AI account or key. Ads pay for it."
      scout={cat}
      callouts={[
        { spot: "top-left", icon: <Key size={17} weight="fill" />, tint: "#10b981", title: "No account, no key", detail: "Pick DeepSeek or GLM and start" },
        { spot: "bottom-right", icon: <Megaphone size={17} weight="fill" />, tint: "#f59e0b", title: "Ads pay for it", detail: "You pay nothing" },
      ]}
      action={{ tipId: "free-models", label: "Try it in a new chat" }}
      picture={{ src: picture, alt: "The model picker of a new chat, open on the free models" }}
    />
  );
}
