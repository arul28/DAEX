import { BellSimple, Stack, UsersThree } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/leads.webp";
import { LEAD_AVATAR_PRESETS, type LeadAvatarConfig } from "../../../../shared/lead";
import { LEAD_DRAFT_ACTION } from "../../../onboarding/adeTips";
import { LeadAvatar } from "../../leads/LeadAvatar";

/** The Lead in the picture, out of its window: coral, as violet sinks into this sky. */
const ROCKET: LeadAvatarConfig = {
  definition: LEAD_AVATAR_PRESETS.find((preset) => preset.id === "rocket") ?? null,
  color: "#ff5470",
  material: "fluffy",
};

/**
 * DAEX Leads (#3802, #3973, #4078): one chat that starts and manages others.
 * The picture is the real Work tab; the avatar over it is the real one too, so
 * it works, blinks and looks at the pointer.
 */
export default function LeadsAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <UsersThree weight="fill" />, name: "Leads" }}
      headline="One chat that *runs the rest*."
      sentence="Give a Lead the whole job. It splits the work into chats, on any model, keeps track of them all, and tells you when it's done or needs you."
      character={<LeadAvatar avatar={ROCKET} size={152} state="working" />}
      callouts={[
        { spot: "left", icon: <Stack weight="fill" />, title: "A tidy list", detail: "Its chats stay inside the Lead" },
        { spot: "bottom-right", icon: <BellSimple weight="fill" />, tint: TINT.amber, title: "Quiet until it matters", detail: "It pings you only when needed" },
      ]}
      action={{ go: LEAD_DRAFT_ACTION, label: "Start a Lead" }}
      picture={{ src: picture, width: 1600, height: 976, alt: "A Lead called Launch the new checkout, with three chats working for it: the cart page, the payments API and Apple Pay" }}
    />
  );
}
