import { ShareNetwork } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/daex-mcp.webp";
import { BRAND } from "../../../../shared/brand";
import { ProviderLogo } from "../../shared/ProviderLogos";
import owl from "../../../assets/bots/stills-192/owl.webp";

export default function DaexMcpAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <ShareNetwork size={17} weight="fill" color="#8b5cf6" />, name: `${BRAND.NAME} MCP` }}
      headline={`Use ${BRAND.NAME} from *ChatGPT and Claude*.`}
      sentence="It works with Grok Bot, Muse, ChatGPT dots and more too. They can start chats on your computers and follow the work."
      scout={owl}
      callouts={[
        { spot: "top-left", icon: <ProviderLogo family="openai" size={17} />, tint: "#10a37f", title: "ChatGPT", detail: "Starts chats on your computers" },
        { spot: "right", icon: <ProviderLogo family="anthropic" size={17} />, tint: "#d97757", title: "Claude", detail: "Follows the work as it runs" },
      ]}
      action={{ tipId: "ade-mcp", label: "Connect an app" }}
      picture={{ src: picture, alt: `${BRAND.NAME} MCP in Settings, with claude.ai, ChatGPT and Claude Code connected` }}
    />
  );
}
