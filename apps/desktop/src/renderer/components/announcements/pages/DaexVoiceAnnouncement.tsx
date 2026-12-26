import { HandPalm, PhoneCall, Waveform } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/voice.webp";
import monkey from "../../../assets/bots/stills-192/monkey.webp";
import { BRAND } from "../../../../shared/brand";

/**
 * DAEX Voice (#3502): live calls with any chat or Scout, included on paid
 * plans or with a Gemini key, or through Codex with a ChatGPT sign-in. A
 * check-in is answered from live progress and "stop" stops the turn (#3461).
 */
export default function DaexVoiceAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <Waveform weight="bold" />, name: "Voice" }}
      headline="Talk to your agents *out loud*."
      sentence={`Call any chat or ${BRAND.BOT_NOUN} from its prompt box. Ask how it's going without starting new work, steer it, or tell it to stop. It comes with Plus, Pro and Max, or use your own Gemini key or ChatGPT sign-in.`}
      scout={monkey}
      callouts={[
        { spot: "top-right", icon: <PhoneCall weight="fill" />, tint: TINT.green, title: `Call a ${BRAND.BOT_NOUN}`, detail: "It answers from what it's doing" },
        { spot: "bottom-left", icon: <HandPalm weight="fill" />, tint: TINT.amber, title: "Say stop", detail: "It stops right away" },
        { spot: "bottom-right", icon: <Waveform weight="bold" />, tint: TINT.sky, title: "31 voices", detail: "Pick one in Settings" },
      ]}
      action={{ tipId: "voice", label: "Turn on voice" }}
      picture={{ src: picture, width: 1600, height: 1244, alt: `Settings, Voice: voice calls on with ${BRAND.NAME} Voice, the engine, a Gemini key field and six of the 31 voices` }}
    />
  );
}
