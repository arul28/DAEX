import { DeviceMobile, HandPalm, PhoneCall, Waveform } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/voice.webp";
import monkey from "../../../assets/bots/stills-192/monkey.webp";
import { BRAND } from "../../../../shared/brand";

/**
 * DAEX Voice (#3502): live calls with any chat or Scout, on the iPhone too
 * (#3705), 10 minutes at most, included on paid
 * plans or with a Gemini key, or through Codex with a ChatGPT sign-in. A
 * check-in is answered from live progress and "stop" stops the turn (#3461).
 */
export default function DaexVoiceAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <Waveform weight="bold" />, name: "Voice" }}
      headline="Talk to your agents *out loud*."
      sentence={`Call any chat or ${BRAND.BOT_NOUN} for up to 10 minutes. Ask how it's going, steer it, or tell it to stop. It comes with Plus, Pro and Max, or use your own Gemini key or ChatGPT sign-in.`}
      scout={monkey}
      callouts={[
        { spot: "top-right", icon: <PhoneCall weight="fill" />, tint: TINT.green, title: `Call a ${BRAND.BOT_NOUN}`, detail: "It answers from what it's doing" },
        { spot: "bottom-left", icon: <HandPalm weight="fill" />, tint: TINT.amber, title: "Say stop", detail: "It stops right away" },
        { spot: "bottom-right", icon: <DeviceMobile weight="fill" />, tint: TINT.sky, title: "On your iPhone too", detail: "From the lock screen or AirPods" },
      ]}
      action={{ tipId: "voice", label: "Turn on voice" }}
      picture={{ src: picture, width: 1032, height: 1100, alt: "Two screens of the iPhone app: a call with a chat about whether the build passed, and the voice settings during a call" }}
    />
  );
}
