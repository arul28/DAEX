import {
  CalendarCheck,
  ChatCenteredText,
  ChatCircleDots,
  ChatsCircle,
  ClockCounterClockwise,
  DownloadSimple,
  FileText,
  Paperclip,
  PresentationChart,
} from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import { FeatureGridScene } from "./whatsNewScenes";
import { BRAND } from "../../../../shared/brand";

/**
 * Small chat features, one tile each, in their DAEX Tips' words (replaces
 * `media-comments`, `side-chats` and `open-any-file`; files for every agent is #3171,
 * downloads #3507). Voice has its own page (`daex-voice`).
 */
export default function WaysToChatAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <ChatCircleDots weight="fill" />, name: "Chat" }}
      headline="More ways to *work in a chat*."
      sentence="Small things that add up, in every chat, with every agent."
      scene={(
        <FeatureGridScene
          items={[
            { icon: <DownloadSimple weight="bold" />, title: "Download any file", detail: "From any computer, a folder as a zip." },
            { icon: <Paperclip weight="bold" />, tint: TINT.sky, title: "Any file", detail: "Audio, video and PDFs reach every agent." },
            { icon: <ChatCenteredText weight="fill" />, tint: TINT.amber, title: "Comments", detail: "On any part of a reply, an image or a video." },
            { icon: <ChatsCircle weight="fill" />, tint: TINT.green, title: "Side chats", detail: "Type /side to ask aside. The chat stays on track." },
            { icon: <ClockCounterClockwise weight="bold" />, title: "Rewind", detail: "Undo an agent's edits back to any message." },
            { icon: <PresentationChart weight="fill" />, tint: TINT.sky, title: "Live charts", detail: "Agents answer with charts, views and small forms." },
            { icon: <CalendarCheck weight="fill" />, tint: TINT.amber, title: "Send later", detail: `Write it now, and ${BRAND.NAME} sends it later.` },
            { icon: <FileText weight="fill" />, tint: TINT.green, title: "Office files", detail: "Word, Excel and PowerPoint open the way they look." },
          ]}
        />
      )}
    />
  );
}
