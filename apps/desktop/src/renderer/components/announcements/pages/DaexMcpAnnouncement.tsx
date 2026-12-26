import type { CSSProperties, ReactNode } from "react";
import { DotsThree, PlugsConnected, Robot, ShareNetwork } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import { AppsScene } from "./whatsNewScenes";
import { BRAND } from "../../../../shared/brand";
import { CodexAvatarMark, MuseLogo } from "../../shared/ProviderLogos";
import { Claude, ClaudeCode, Cursor, Grok, OpenAI } from "../../../lib/lobeIcons";

/**
 * The AI apps that can sign in to DAEX MCP, with their makers' marks (the
 * same lobehub marks as Settings › DAEX MCP, `adeMcpApps.tsx`). Grok Bot
 * first, as the most popular.
 */
const LOGO = 30;

/** A maker's mark with a small badge, the way Settings draws Grok Bot. */
function badged(mark: ReactNode, badge: ReactNode, tint: string) {
  return (
    <>
      {mark}
      <span className="wns-app-badge" style={{ "--wns-tint": tint } as CSSProperties}>{badge}</span>
    </>
  );
}

function tile(mark: ReactNode, tint: string) {
  return <span className="wns-app-tile" style={{ "--wns-tint": tint } as CSSProperties}>{mark}</span>;
}

export default function DaexMcpAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <ShareNetwork weight="fill" color="#8b5cf6" />, name: `${BRAND.NAME} MCP` }}
      headline={`Use ${BRAND.NAME} from *any AI app*.`}
      sentence={`Grok Bot, ChatGPT, Claude, Muse, ChatGPT dots and other MCP apps sign in to your ${BRAND.NAME} account. They can start chats on your computers and follow the work.`}
      scene={(
        <AppsScene
          hub={{
            icon: <ShareNetwork weight="fill" />,
            name: `${BRAND.NAME} MCP`,
            detail: "One address for your account",
            chip: "3 computers answering",
          }}
          apps={[
            { icon: badged(<Grok.Avatar size={LOGO} shape="square" />, <Robot weight="fill" />, "#2563eb"), name: "Grok Bot", detail: "Grok in your team's chat" },
            { icon: <OpenAI.Avatar size={LOGO} shape="square" />, name: "ChatGPT", detail: "Web, desktop and phone" },
            { icon: <Claude.Avatar size={LOGO} shape="square" />, name: "Claude", detail: "Web, desktop and phone" },
            { icon: tile(<MuseLogo size={20} />, "#ffffff"), name: "Muse", detail: "Meta's agent" },
            { icon: badged(<OpenAI.Avatar size={LOGO} shape="square" />, <DotsThree weight="bold" />, "#10a37f"), name: "ChatGPT dots", detail: "From OpenAI" },
            { icon: <Cursor.Avatar size={LOGO} shape="square" />, name: "Cursor", detail: "In your editor" },
            { icon: <ClaudeCode.Avatar size={LOGO} shape="square" />, name: "Claude Code", detail: "In your terminal" },
            { icon: <CodexAvatarMark size={LOGO} />, name: "Codex", detail: "In your terminal" },
            { icon: tile(<PlugsConnected size={17} weight="duotone" />, "#2a2444"), name: "Any MCP app", detail: "Sign in, or use a token" },
          ]}
        />
      )}
      action={{ tipId: "ade-mcp", label: "Connect an app" }}
    />
  );
}
