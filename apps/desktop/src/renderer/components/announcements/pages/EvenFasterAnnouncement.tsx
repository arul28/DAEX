import { Gauge } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import { MeasureScene } from "./whatsNewScenes";
import { BRAND } from "../../../../shared/brand";

/**
 * Before and after, each on one Mac. Claude's first word with connected apps
 * (Gmail): 417.5 → 85.5 ms (#3384). A chat read on another computer, four
 * readers at 80 ms simulated latency: 902.9 → 82.7 ms (#3385). Cold first
 * paint 1,032 → 790 ms and the brain's starting memory 246,448 → 151,440 KiB
 * (#3388). Replaces `faster-everywhere` and `ready-lanes`.
 */
export default function EvenFasterAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <Gauge weight="fill" />, name: "Everywhere" }}
      headline="Faster again, *everywhere*."
      sentence={`With connected apps, Claude starts answering five times sooner. Chats on your other computers open faster, and ${BRAND.NAME} starts quicker and lighter.`}
      scene={(
        <MeasureScene
          badge="5×"
          badgeLabel="sooner to Claude's first word with connected apps"
          measures={[
            { label: "Claude's first word", before: 418, after: 86, unit: " ms" },
            { label: "Remote chat opens", before: 903, after: 83, unit: " ms" },
            { label: "First paint", before: 1032, after: 790, unit: " ms" },
            { label: "Memory at start", before: 241, after: 148, unit: " MB" },
          ]}
          footnote="Before and after on the same Mac: Claude with Gmail connected, a chat read from another computer over a slow network, a cold start, and the background service's memory as it starts."
        />
      )}
    />
  );
}
