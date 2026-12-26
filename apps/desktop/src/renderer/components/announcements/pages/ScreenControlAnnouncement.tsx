import { ArrowSquareOut, CursorClick, HandPalm } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/screen-control.webp";
import owl from "../../../assets/bots/stills-192/owl.webp";
import { BRAND } from "../../../../shared/brand";

/**
 * Pop any chat or Scout out into its own small window (#3463), and Screen
 * control: a Scout on this Mac or Windows PC draws on, or works in, the app in
 * front of you, and the person's hand stops it at once (#3447). The picture is
 * the real "Show me" drawing over a sample app, from #3447.
 */
export default function ScreenControlAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <CursorClick weight="fill" />, name: BRAND.BOTS_NAME }}
      headline={`A ${BRAND.BOT_NOUN} that *helps on your screen*.`}
      sentence={`Pop a chat or a ${BRAND.BOT_NOUN} out into its own small window. On your Mac or Windows PC, a ${BRAND.BOT_NOUN} can show you where to click, or do the steps for you in the app in front of you. Touch the mouse or a key and it stops at once.`}
      scout={owl}
      callouts={[
        { spot: "right", icon: <ArrowSquareOut weight="bold" />, tint: TINT.sky, title: "Pop it out", detail: "A small window over any app" },
        { spot: "bottom-left", icon: <CursorClick weight="fill" />, title: "Show me, Assist or Drive", detail: "You pick how far it goes" },
        { spot: "bottom-right", icon: <HandPalm weight="fill" />, tint: TINT.amber, title: "Your hand stops it", detail: "Risky steps wait for you" },
      ]}
      action={{ tipId: "cto", label: `Open ${BRAND.BOTS_NAME}` }}
      picture={{ src: picture, width: 1600, height: 1000, alt: `A ${BRAND.BOT_NOUN}'s arrows and labels over a garden plan app: pick the page you want, then click Export` }}
    />
  );
}
