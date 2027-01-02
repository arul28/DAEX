import { ChatCircle } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import { TextsScene } from "./whatsNewScenes";
import { BRAND } from "../../../../shared/brand";
import { TEXT_SCOUT_ACTION } from "../../../onboarding/adeTips";
import penguin from "../../../assets/bots/stills-192/penguin.webp";

/**
 * Texting one scout from iMessage (#3660). Only for an account the server
 * offers it to (`scoutTextsOffer.ts`). It lives in the phone's Messages app,
 * so the page draws the thread, with the bubbles of the scout's own setup card.
 */
export default function TextYourScoutAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <ChatCircle weight="fill" color="#34c759" />, name: "iMessage" }}
      headline={`Text your *${BRAND.BOT_NOUN}*.`}
      sentence={`Pick one ${BRAND.BOT_NOUN} and it gets a number you can text from your iPhone. Ask how things are going, send it a picture, or give it work while you're out.`}
      action={{ go: TEXT_SCOUT_ACTION, label: `Open your ${BRAND.BOTS_NOUN}` }}
      scene={(
        <TextsScene
          face={penguin}
          name="Release Scout"
          texts={[
            { from: "me", words: "how's the release going?" },
            { from: "scout", words: "Almost there. Two testers hit a sign-in bug, so I fixed it and opened a pull request." },
            { from: "scout", words: "Every check passes. Merge it?" },
            { from: "me", words: "yes, merge it 👍" },
            { from: "scout", words: "Merged. The new build is on its way." },
          ]}
        />
      )}
    />
  );
}
