import { Megaphone, Sparkle } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/free-gpt-models.webp";
import { BRAND } from "../../../../shared/brand";
import cat from "../../../assets/bots/stills-192/cat.webp";

export default function FreeGptModelsAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <Sparkle weight="fill" color="#10b981" />, name: `${BRAND.NAME} Free Models` }}
      headline="GPT-6, *for free*."
      sentence="GPT-6.2 Sol and GPT-6.1 Terra join DeepSeek and GLM, and one bar shows what you have left today."
      scout={cat}
      callouts={[
        { spot: "top-left", icon: <Sparkle weight="fill" />, tint: TINT.green, title: "One daily allowance", detail: "Cheaper models make it last longer" },
        { spot: "bottom-right", icon: <Megaphone weight="fill" />, tint: TINT.amber, title: "Supported by ads", detail: "No AI account or key" },
      ]}
      action={{ tipId: "free-models", label: "Try it in a new chat" }}
      picture={{ src: picture, alt: "The model picker open on the free models, with what is left today above them" }}
    />
  );
}
