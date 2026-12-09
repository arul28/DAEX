import { ChartDonut, ClockCounterClockwise, ListMagnifyingGlass, Warning } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/usage-cockpit.webp";

/** The Usage popover as one colour-coded view, and which chats used the most. */
export default function UsageCockpitAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <ChartDonut size={17} weight="fill" />, name: "Usage" }}
      headline="Every limit, *at a glance*."
      sentence="Click Usage at the top of the window. Each agent's ring turns amber when it runs low, and Settings › Usage shows which chats used the most."
      picture={{ src: picture, width: 992, height: 1164, alt: "The Usage popover: Claude, Codex, Cursor, Copilot and OpenCode with how much is left of each, and December's active days" }}
      callouts={[
        { spot: "top-left", icon: <Warning size={17} weight="fill" />, tint: "#f59e0b", title: "Warns before it runs out", detail: "Amber at 20% left, red at 5%" },
        { spot: "right", icon: <ClockCounterClockwise size={17} weight="bold" />, tint: "#0ea5e9", title: "Resets you saved", detail: "Use them when you need them" },
        { spot: "bottom-left", icon: <ListMagnifyingGlass size={17} weight="bold" />, title: "Top sessions", detail: "The chats that used the most" },
      ]}
    />
  );
}
