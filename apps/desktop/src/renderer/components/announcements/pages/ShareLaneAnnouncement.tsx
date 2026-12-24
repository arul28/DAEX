import { GithubLogo, LinkSimple, ShareNetwork, ShieldCheck } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/share-lane.webp";
import penguin from "../../../assets/bots/stills-192/penguin.webp";

/** Lane sharing's links, requests and GitHub invites (#3189, #3213), the main checkout and the iPhone app (#3544). */
export default function ShareLaneAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <ShareNetwork weight="fill" />, name: "Lanes" }}
      headline="Share a lane with *a link*."
      sentence="Send a link and people ask to join, or invite them by email or GitHub username. You choose what each person can do. Now you can share your main checkout too, and join or answer from the iPhone app."
      scout={penguin}
      callouts={[
        { spot: "top-right", icon: <LinkSimple weight="bold" />, tint: TINT.sky, title: "Ask to join", detail: "Nobody gets in until you say so" },
        { spot: "left", icon: <GithubLogo weight="fill" />, title: "Invite by @github", detail: "Or by email" },
        { spot: "bottom-right", icon: <ShieldCheck weight="fill" />, tint: TINT.green, title: "You set their rights", detail: "View, Feedback or Collaborate" },
      ]}
      action={{ tipId: "share-lane", label: "Share a lane" }}
      picture={{ src: picture, width: 1110, height: 1180, alt: "Sharing the checkout-fix lane: a request to join, an invite by email or GitHub, the link, and the three people it is shared with" }}
    />
  );
}
