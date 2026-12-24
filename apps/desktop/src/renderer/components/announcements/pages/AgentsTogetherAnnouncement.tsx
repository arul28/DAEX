import { At, ChatCircleText, UsersThree } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "../../onboarding/tips/assets/subagents.webp";
import monkey from "../../../assets/bots/stills-192/monkey.webp";

/**
 * Agents working together: `@` any model as a subagent (was
 * `subagents-any-model`), the team board for Antigravity swarms and Claude
 * agent teams (#3173), and an agent's own features from the effort picker (#3190).
 */
export default function AgentsTogetherAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <UsersThree weight="fill" />, name: "Agent teams" }}
      headline="Agents that *work together*."
      sentence="Type @ and pick any model, from any provider, to take part of the task. Each one runs as a subagent and reports back. An Antigravity swarm or a Claude agent team gets a team board too."
      scout={monkey}
      callouts={[
        { spot: "right", icon: <At weight="bold" />, title: "Type @", detail: "Any model, any provider" },
        { spot: "bottom-left", icon: <ChatCircleText weight="fill" />, tint: TINT.green, title: "Reports back", detail: "Each one in its own card" },
        { spot: "bottom-right", icon: <UsersThree weight="fill" />, tint: TINT.amber, title: "Team board", detail: "For swarms and agent teams" },
      ]}
      action={{ tipId: "at-menu", label: "Try @" }}
      picture={{ src: picture, width: 1050, height: 700, alt: "A message giving GPT-6 Luna, Claude Haiku and Grok one job each, and two of the subagents reporting back" }}
    />
  );
}
