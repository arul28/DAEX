import { Gauge } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import { LeaderboardScene } from "./whatsNewScenes";
import { BRAND } from "../../../../shared/brand";

/**
 * ADEMark v2 (the open benchmark, ademark.dev), self-run on an Apple M5 Pro
 * with DAEX 1.2.140-beta.3; the other apps' scores are ADEMark's own. DAEX is
 * #1 of the 14 apps on first token to screen and #1 of the Electron apps on
 * memory at rest. The idle CPU number is the later ADEMark pass (#3055):
 * 3.54 % → 0.40 % on the same computer. See docs/perf/macos-baseline.md.
 */
export default function FasterAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <Gauge weight="fill" />, name: "Everywhere" }}
      headline="Full of features, *never heavy*."
      sentence={`On the open ADEMark benchmark, ${BRAND.NAME} puts a reply's first word on screen faster than any of the 14 apps tested and uses the least memory of any Electron app. Now it barely touches your computer while it waits.`}
      scene={(
        <LeaderboardScene
          stats={[
            { value: "42", unit: "ms", label: "First word on screen", rank: "#1 of 14 apps" },
            { value: "626", unit: "MB", label: "Memory at rest", rank: "#1 Electron app" },
            { value: "0.4", unit: "%", label: "CPU while idle", rank: "Was 3.5%" },
          ]}
          board={{
            title: "First token to screen",
            note: "Lower is faster",
            unit: " ms",
            entries: [
              { name: BRAND.NAME, value: 42, you: true },
              { name: "Zeron", tag: "Rust", value: 63 },
              { name: "Paseo", value: 68 },
              { name: "Synara", value: 73 },
              { name: "MonoCode", tag: "Tauri", value: 138 },
              { name: "Diri", tag: "Rust", value: 146 },
            ],
          }}
          footnote={`ADEMark v2 on an Apple M5 Pro, run by us with ${BRAND.NAME} 1.2.140. The other apps' scores are ADEMark's own.`}
        />
      )}
    />
  );
}
