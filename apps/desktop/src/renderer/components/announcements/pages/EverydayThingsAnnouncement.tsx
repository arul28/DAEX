import {
  ArrowsClockwise,
  ChatCenteredText,
  ChatsCircle,
  ClockCounterClockwise,
  DownloadSimple,
  EyeSlash,
  Heart,
  MagnifyingGlass,
  SpotifyLogo,
} from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import { FeatureGridScene } from "./whatsNewScenes";
import { BRAND } from "../../../../shared/brand";
import { isMacPlatform } from "../../../lib/platform";
import { isWebClientMode } from "../../../lib/webClientMode";

/**
 * Small things for every day, one tile each, the newest first: a narrow window
 * shows only the first four. Takes the best of `ways-to-chat`, and adds search
 * across projects (#3584), Streamer mode (#3581), T3 Code import (#3637),
 * Spotify (#3772) and one-time waits (#3648). The web client can't control
 * Spotify or import from T3 Code, so it leaves those two out.
 */
export default function EverydayThingsAnnouncement({ close }: AnnouncementPageProps) {
  const onWeb = isWebClientMode();
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <Heart weight="fill" />, name: "Everyday" }}
      headline="Small things, *every day*."
      sentence="A few new ones that make a normal day a little easier, and some you may have missed."
      action={{ tipId: "search", label: "Search everything" }}
      scene={(
        <FeatureGridScene
          items={[
            { icon: <MagnifyingGlass weight="bold" />, title: `Press ${isMacPlatform() ? "⌘K" : "Ctrl+K"}`, detail: "Find a chat, pull request or file in any project." },
            { icon: <EyeSlash weight="fill" />, tint: TINT.sky, title: "Streamer mode", detail: "Covers your email and codes while you share your screen." },
            { icon: <ArrowsClockwise weight="bold" />, tint: TINT.amber, title: "Wait for a merge", detail: "Ask a chat to wait for a pull request. It wakes up by itself." },
            ...(onWeb ? [] : [
              { icon: <SpotifyLogo weight="fill" />, tint: "#1db954", title: "Spotify", detail: `Control the Spotify app you already have from ${BRAND.NAME}.` },
              { icon: <DownloadSimple weight="bold" />, title: "Coming from T3 Code?", detail: "Bring your projects and chats with you." },
            ]),
            { icon: <ChatCenteredText weight="fill" />, tint: TINT.sky, title: "Comments", detail: "On any part of a reply, an image or a video." },
            { icon: <ChatsCircle weight="fill" />, tint: TINT.green, title: "Side chats", detail: "Type /side to ask aside. The chat stays on track." },
            { icon: <ClockCounterClockwise weight="bold" />, tint: TINT.amber, title: "Rewind", detail: "Undo an agent's edits back to any message." },
          ]}
        />
      )}
    />
  );
}
