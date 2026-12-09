import { FileDoc, FilePpt, FileText, FileXls } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/open-any-file.webp";
import { BRAND } from "../../../../shared/brand";

/** Native previews for Word docs, spreadsheets, decks and diagrams. */
export default function OpenAnyFileAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <FileText size={17} weight="fill" />, name: "Files" }}
      headline={`*Docs, sheets and decks* open in ${BRAND.NAME}.`}
      sentence="Word, Excel, PowerPoint and diagrams open in Files the way they look."
      callouts={[
        { spot: "top-left", icon: <FileDoc size={17} weight="fill" />, tint: "#2b7cd3", title: "Word", detail: "As it looks in Word" },
        { spot: "right", icon: <FileXls size={17} weight="fill" />, tint: "#21a366", title: "Excel", detail: "Every sheet" },
        { spot: "bottom-left", icon: <FilePpt size={17} weight="fill" />, tint: "#d24726", title: "PowerPoint", detail: "And diagrams" },
      ]}
      action={{ tipId: "files", label: "Open Files" }}
      picture={{ src: picture, width: 1060, height: 922, alt: "A Word launch plan open in Files" }}
    />
  );
}
