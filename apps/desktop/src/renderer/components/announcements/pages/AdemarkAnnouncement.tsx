import { Gauge } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { WhatsNewFeature } from "./WhatsNewFeature";
import { CompareScene } from "./whatsNewScenes";
import { BRAND } from "../../../../shared/brand";
import { DaexRoundMark } from "../../shared/ProviderLogos";
import { Claude } from "../../../lib/lobeIcons";
import orcaMark from "./assets/marks/orca.svg";
import synaraMark from "./assets/marks/synara.svg";
import t3codeMark from "./assets/marks/t3code.svg";
import superEngineeringMark from "./assets/marks/super-engineering.webp";

/**
 * Where DAEX leads in ADEMark v2, Track A (zqkra/ademark). DAEX 1.2.147 was
 * run on the ADEMark harness (zqkra/ademark#106, `data/v2/daex.json`); the
 * other apps are ADEMark's published results (`data/v2/summary.json`), on an
 * Apple M5 Pro Mac with Claude Opus 5.5. A4 total, A7 agents p95 and A5 total,
 * lower is better, rounded to whole numbers. The other apps' marks are the
 * ones ADEMark's own site shows (`site/public/marks`); super.engineering's
 * black ring sits on white. Replaces `even-faster`.
 */
function mark(src: string, { pad = false, light = false } = {}) {
  return <img src={src} alt="" draggable={false} data-pad={pad ? "" : undefined} data-light={light ? "" : undefined} />;
}

const ORCA = { name: "Orca", logo: mark(orcaMark, { pad: true }) };
const SYNARA = { name: "Synara", logo: mark(synaraMark, { pad: true }) };
const T3_CODE = { name: "T3 Code", logo: mark(t3codeMark, { pad: true }) };
const SUPER_ENGINEERING = { name: "super.engineering", logo: mark(superEngineeringMark, { light: true }) };
const CLAUDE = { name: "Claude", logo: <Claude.Avatar size={18} shape="square" /> };

export default function AdemarkAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <Gauge weight="fill" />, name: "Speed" }}
      headline="*Faster and lighter* than other agent apps."
      sentence={`ADEMark is an open benchmark that runs agent apps on the same Mac. Out of 14 apps, ${BRAND.NAME} starts showing Claude's reply first, and it uses the least memory with 5 agents running.`}
      scene={(
        <CompareScene
          ours={{ name: BRAND.NAME, logo: <DaexRoundMark size={18} /> }}
          comparisons={[
            {
              label: "Time until Claude's reply shows",
              standing: "Fastest of 14",
              unit: " ms",
              ours: 236,
              others: [{ ...ORCA, value: 244 }, { ...SYNARA, value: 675 }, { ...T3_CODE, value: 1691 }],
            },
            {
              label: "Memory with 5 agents running",
              standing: "Lightest of 13",
              unit: " MB",
              ours: 237,
              others: [{ ...SUPER_ENGINEERING, value: 654 }, { ...T3_CODE, value: 816 }, { ...ORCA, value: 1989 }],
            },
            {
              label: "Memory when idle",
              standing: "2.5× lighter than Claude",
              unit: " MB",
              ours: 610,
              others: [{ ...T3_CODE, value: 1386 }, { ...CLAUDE, value: 1531 }, { ...ORCA, value: 1647 }],
            },
          ]}
          footnote="ADEMark v2 on an M5 Pro Mac. Lower is better."
        />
      )}
    />
  );
}
