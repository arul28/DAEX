import { DeviceMobile, Key, Plugs, SquaresFour } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/agent-tools.webp";
import dog from "../../../assets/bots/stills-192/dog.webp";

/** 200+ apps and every MCP server, set up once for every agent, desktop and iPhone. */
export default function AgentToolsAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <Plugs size={17} weight="fill" />, name: "Integrations" }}
      headline="*Even more tools* for your agents."
      sentence="Connect Gmail, Slack, GitHub and 200+ more apps, or add any MCP server. Set it up once and every agent gets it, with the keys kept in your vault."
      action={{ tipId: "connect-apps", label: "Connect your apps" }}
      picture={{ src: picture, width: 1600, height: 948, alt: "Settings, Integrations: three MCP servers, two connected and one asking to sign in, and four more found on this computer to import" }}
      scout={dog}
      callouts={[
        { spot: "top-left", icon: <SquaresFour size={17} weight="fill" />, tint: "#22c55e", title: "200+ apps", detail: "Gmail, Slack, Drive, Linear…" },
        { spot: "right", icon: <Key size={17} weight="fill" />, tint: "#f59e0b", title: "Sign in once", detail: "Keys stay in your vault" },
        { spot: "bottom-left", icon: <DeviceMobile size={17} weight="fill" />, tint: "#0ea5e9", title: "On your iPhone too", detail: "See and scope every server" },
      ]}
    />
  );
}
