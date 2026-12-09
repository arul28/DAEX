import { ArrowsLeftRight, LinkSimple, UserCircle, UsersThree } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/provider-accounts.webp";
import koala from "../../../assets/bots/stills-192/koala.webp";

/**
 * Your own subscriptions, every way DAEX uses them: many accounts per agent
 * (was `manage-provider-accounts`), any model in any agent (`custom-harnesses`)
 * and backup models at a limit (`backup-models`).
 */
export default function BringYourOwnAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <UserCircle size={17} weight="fill" />, name: "Providers" }}
      headline="Bring *your own subscriptions*."
      sentence="13 coding agents on the plans you already pay for. Add every account you have, and see which one is signed in on each computer."
      action={{ tipId: "another-account", label: "Manage accounts" }}
      picture={{ src: picture, alt: "Settings, Providers: Claude Code, Codex, Cursor, Copilot and more, each with its accounts and the computers they are signed in on" }}
      scout={koala}
      callouts={[
        { spot: "top-right", icon: <ArrowsLeftRight size={17} weight="bold" />, tint: "#0ea5e9", title: "Any model, any agent", detail: "GPT in Claude Code, Claude in Codex" },
        { spot: "left", icon: <LinkSimple size={17} weight="bold" />, tint: "#f59e0b", title: "Backup models", detail: "A limit no longer stops a chat" },
        { spot: "bottom-right", icon: <UsersThree size={17} weight="fill" />, title: "Many accounts", detail: "Move a chat to one with room" },
      ]}
    />
  );
}
