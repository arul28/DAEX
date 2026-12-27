import { InfinityIcon, Sparkle } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/claude-gpt-free.webp";
import { BRAND } from "../../../../shared/brand";
import cat from "../../../assets/bots/stills-192/cat.webp";

export default function ClaudeGptFreeAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <Sparkle weight="fill" color="#10b981" />, name: `${BRAND.NAME} Free Models` }}
      headline="Claude and GPT, *for free*."
      sentence="Claude Haiku 5.5, GPT-6 Luna and five more, with no AI account or key. Ads in the chat pay for them."
      scout={cat}
      callouts={[
        { spot: "top-left", icon: <InfinityIcon weight="bold" />, tint: TINT.green, title: "Unlimited in normal use", detail: "DeepSeek and GLM" },
        { spot: "bottom-right", icon: <Sparkle weight="fill" />, tint: TINT.amber, title: "More with Plus", detail: "GPT-6.2 Sol, GPT-6.1 Terra, Particle-1" },
      ]}
      action={{ tipId: "free-models", label: "Try it in a new chat" }}
      picture={{ src: picture, alt: "The model picker open on the free models, with what is left today above them" }}
    />
  );
}
