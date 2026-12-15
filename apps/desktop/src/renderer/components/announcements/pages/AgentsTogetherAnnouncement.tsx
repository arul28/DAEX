import { At, Lightning, UsersThree } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/team-board.webp";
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
      sentence="Type @ to hand parts of a task to models from any provider. When a chat runs an Antigravity swarm or a Claude agent team, its team board shows every post, member and plan."
      scout={monkey}
      callouts={[
        { spot: "left", icon: <At weight="bold" />, title: "Type @", detail: "Any model, any provider" },
        { spot: "top-right", icon: <UsersThree weight="fill" />, tint: TINT.green, title: "Team board", detail: "Posts, members and the plan" },
        { spot: "bottom-right", icon: <Lightning weight="fill" />, tint: TINT.amber, title: "One tap", detail: "Swarm, review or goal from the effort picker" },
      ]}
      action={{ tipId: "at-menu", label: "Try @" }}
      picture={{ src: picture, width: 1600, height: 1246, alt: "An Antigravity swarm's team board: posts between its workers, who is working, and the team card beside the chat" }}
    />
  );
}
