import { ArrowBendDownLeft, At, UsersThree } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/subagents.webp";
import { ProviderLogo } from "../../shared/ProviderLogos";
import monkey from "../../../assets/bots/stills-192/monkey.webp";

/** `@` a model from any provider, and it runs as a subagent that reports back. */
export default function SubagentsAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <UsersThree size={17} weight="fill" />, name: "Subagents" }}
      headline="*Orchestrate agents* across providers."
      sentence="Type @ in a chat and pick models from any provider. Each one works in this lane and reports back."
      scout={monkey}
      callouts={[
        { spot: "top-left", icon: <At size={17} weight="bold" />, title: "Type @", detail: "Any model, any provider" },
        { spot: "right", icon: <ProviderLogo family="openai" size={17} />, tint: "#10a37f", title: "All at once", detail: "Three models from one message" },
        { spot: "bottom-left", icon: <ArrowBendDownLeft size={17} weight="bold" />, tint: "#0ea5e9", title: "Each reports back", detail: "In this lane, in your chat" },
      ]}
      action={{ tipId: "at-menu", label: "Try @" }}
      picture={{ src: picture, alt: "One message that starts three subagents on three models, and their finished work" }}
    />
  );
}
