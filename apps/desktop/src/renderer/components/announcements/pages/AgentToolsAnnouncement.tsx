import { DeviceMobile, Key, Plugs, SquaresFour } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/agent-tools.webp";
import dog from "../../../assets/bots/stills-192/dog.webp";

/** 200+ apps and every MCP server, set up once for every agent, desktop and iPhone. */
export default function AgentToolsAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <Plugs weight="fill" />, name: "Integrations" }}
      headline="*Even more tools* for your agents."
      sentence="Connect Gmail, Slack, GitHub and 200+ more apps, or add any MCP server. Set it up once and every agent gets it, with the keys kept in your vault."
      action={{ tipId: "connect-apps", label: "Connect your apps" }}
      picture={{ src: picture, width: 1600, height: 948, alt: "Settings, Integrations: three MCP servers, two connected and one asking to sign in, and four more found on this computer to import" }}
      scout={dog}
      callouts={[
        { spot: "top-left", icon: <SquaresFour weight="fill" />, tint: "#22c55e", title: "200+ apps", detail: "Gmail, Slack, Drive, Linear…" },
        { spot: "right", icon: <Key weight="fill" />, tint: TINT.amber, title: "Sign in once", detail: "Keys stay in your vault" },
        { spot: "bottom-left", icon: <DeviceMobile weight="fill" />, tint: TINT.sky, title: "On your iPhone too", detail: "See and scope every server" },
      ]}
    />
  );
}
