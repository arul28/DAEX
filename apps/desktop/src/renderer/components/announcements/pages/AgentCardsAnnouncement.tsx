import { ArrowsClockwise, Cards, ShieldCheck } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import { ProviderLogo } from "../../shared/ProviderLogos";
import picture from "./assets/agent-cards.webp";
import owl from "../../../assets/bots/stills-192/owl.webp";

/** Approvals, questions, plans, secrets and turn health on one card frame, for every provider (agent cards). */
export default function AgentCardsAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <Cards size={17} weight="fill" />, name: "Chat" }}
      headline="*One card* for everything your agent asks."
      sentence="Approvals, questions, plans and secrets now look and work the same for every agent. Each card says exactly what you are allowing, and you can answer it from your iPhone."
      picture={{ src: picture, width: 1600, height: 1189, alt: "A Codex question card in a chat: which migration the lane should take, with three answers and the recommended one marked" }}
      scout={owl}
      callouts={[
        { spot: "top-left", icon: <ShieldCheck size={17} weight="fill" />, title: "Says what you allow", detail: "The exact command or file, in full" },
        { spot: "right", icon: <ProviderLogo family="anthropic" size={17} />, tint: "#d97757", title: "Same card, every agent", detail: "Claude, Codex, Cursor and the rest" },
        { spot: "bottom-left", icon: <ArrowsClockwise size={17} weight="bold" />, tint: "#0ea5e9", title: "A stalled turn says so", detail: "Restart, keep waiting, or resume" },
      ]}
    />
  );
}
