import { DotsSixVertical, FolderSimpleStar, SquaresFour, StackSimple } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/project-page.webp";
import fox from "../../../assets/bots/stills-192/fox.webp";

/** The new-chat page as a project page of widgets (#3142), and chats grouped into workstreams (#3143). */
export default function ProjectPageAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <FolderSimpleStar size={17} weight="fill" />, name: "Work" }}
      headline="*Your project*, on one page."
      sentence="Turn the new-chat page into widgets: what is running, pull requests, CI, lanes and more, all live. Right-click the page to make it yours."
      picture={{ src: picture, width: 1600, height: 1225, alt: "The new-chat page with widgets: Working now, Pull requests, CI health at 89%, Latest proof and Lanes, with the prompt box below" }}
      scout={fox}
      callouts={[
        { spot: "top-left", icon: <SquaresFour size={17} weight="fill" />, title: "14 widgets", detail: "All on your project's real data" },
        { spot: "right", icon: <StackSimple size={17} weight="fill" />, tint: "#0ea5e9", title: "Workstream groups", detail: "Chats for one effort, kept together" },
        { spot: "bottom-left", icon: <DotsSixVertical size={17} weight="bold" />, tint: "#f59e0b", title: "Drag to arrange", detail: "Like a phone's home screen" },
      ]}
    />
  );
}
