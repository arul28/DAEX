import { useRef, type ReactNode } from "react";
import { ArrowRight, ArrowUpRight, Check } from "lucide-react";
import { Link } from "react-router-dom";

import { AppleMark } from "../../components/home/marks";
import { Container } from "../../components/dx/Section";
import { TestFlightIcon } from "../../components/dx/TestFlightShot";
import { AppStoreConnectPipeline } from "../../components/dx/AppStoreConnectPipeline";
import { cn } from "../../lib/cn";
import { LINKS } from "../../lib/links";
import { afterScrollRead, clamp01 } from "../../lib/scrollFrame";
import { useDocumentTitle } from "../../lib/useDocumentTitle";
import {
  ANALYTICS_CTA_ATTRIBUTE,
  ANALYTICS_CTA_POSITION_ATTRIBUTE,
  ANALYTICS_FEATURE_ATTRIBUTE,
  MARKETING_CTA_LABELS,
  MARKETING_CTA_POSITIONS,
  MARKETING_FEATURES,
  type MarketingCtaLabel,
} from "../../lib/marketingAnalytics";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { Phone, PhoneStage, ProductFinal, RiseHero, Title, useScrollFrame, type PhoneStep } from "./product/kit";

/**
 * `daex.dev/ios`: App Store + TestFlight beta, backed by real DAEX iPhone app
 * screenshots (`phone.webp`, `phone-chat.webp`, `prMobile.webp`, `lanesMobile.webp`)
 * — zero fake coded phone UI or fake lock-screen mockups.
 */

const POSITION = MARKETING_CTA_POSITIONS.IOS_PAGE;
const PRODUCT = "/images/redesign/product";

function StoreButton({ href, cta, tone, children, className }: { href: string; cta: MarketingCtaLabel; tone: "violet" | "glass"; children: ReactNode; className?: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      {...{
        [ANALYTICS_FEATURE_ATTRIBUTE]: MARKETING_FEATURES.DOWNLOAD_IOS,
        [ANALYTICS_CTA_ATTRIBUTE]: cta,
        [ANALYTICS_CTA_POSITION_ATTRIBUTE]: POSITION,
      }}
      className={cn("dx-btn", tone === "violet" ? "dx-btn-violet" : "dx-btn-glass", className)}
    >
      {children}
      <ArrowUpRight aria-hidden className="h-4 w-4 shrink-0 opacity-70" />
    </a>
  );
}

const AppStoreButton = () => (
  <StoreButton href={LINKS.iosAppStore} cta={MARKETING_CTA_LABELS.DOWNLOAD_IOS_APP_STORE} tone="violet">
    <AppleMark className="h-[16px] w-[16px] -translate-y-px" /> Get it on the App Store
  </StoreButton>
);

const BetaButton = () => (
  <StoreButton href={LINKS.iosBetaTestFlight} cta={MARKETING_CTA_LABELS.JOIN_IOS_BETA} tone="glass">
    <TestFlightIcon className="h-[18px] w-[18px]" /> Join the beta on TestFlight
  </StoreButton>
);

function Screen({ src, w, h, alt }: { src: string; w: number; h: number; alt: string }) {
  return <img src={src} width={w} height={h} loading="lazy" decoding="async" alt={alt} className="h-full w-full object-cover object-top" />;
}

const WORK = <Screen src="/images/hero-v2/phone.webp" w={588} h={1270} alt="The Work tab in the DAEX iPhone app: chats that need you, chats that are working and chats that are done" />;
const CHAT = <Screen src={`${PRODUCT}/phone-chat.webp`} w={1206} h={2622} alt="A chat in the DAEX iPhone app: subagents working live with proof attached" />;
const PRS = <Screen src="/images/secondPage/prMobile.webp" w={1206} h={2622} alt="The PRs tab in the DAEX iPhone app showing open pull requests and status" />;
const LANES = <Screen src="/images/secondPage/lanesMobile.webp" w={1206} h={2622} alt="A lane in the DAEX iPhone app showing branch status, staged files and git history" />;

/** Three real iPhone app screens fanned out as you scroll. */
function Fan() {
  const ref = useRef<HTMLDivElement>(null);
  useScrollFrame(() => {
    const node = ref.current;
    const f = clamp01(window.scrollY / (window.innerHeight * 0.85));
    if (node) afterScrollRead(() => node.style.setProperty("--f", f.toFixed(4)));
  });
  return (
    <div ref={ref} className="dxp-fan relative mx-auto aspect-[1.32] w-full max-w-[min(780px,calc((100svh-var(--dx-nav-h)-140px)*1.18))] max-md:aspect-[0.94]">
      <div className="dxp-fan-l absolute left-[4%] top-[8%] w-[31%] will-change-transform max-md:left-[-2%] max-md:w-[40%]">
        <Phone>{CHAT}</Phone>
      </div>
      <div className="dxp-fan-r absolute right-[4%] top-[8%] w-[31%] will-change-transform max-md:right-[-2%] max-md:w-[40%]">
        <Phone>{PRS}</Phone>
      </div>
      <div className="dxp-fan-c absolute left-[32.5%] top-0 z-10 w-[35%] will-change-transform max-md:left-[23%] max-md:w-[54%]">
        <Phone glow>{WORK}</Phone>
      </div>
    </div>
  );
}

const STEPS: PhoneStep[] = [
  {
    id: "work",
    title: "See what needs you.",
    line: "Every chat on every computer, with the ones waiting on you first.",
    screen: WORK,
  },
  {
    id: "chat",
    title: "Follow a chat live.",
    line: "Read along as agents and their subagents work and attach proof.",
    screen: CHAT,
  },
  {
    id: "lanes",
    title: "Inspect lanes & diffs.",
    line: "Review commits, files and branch status from anywhere.",
    screen: LANES,
  },
  {
    id: "merge",
    title: "Review and merge.",
    line: "Checks, reviews and open pull requests, right on your phone.",
    screen: PRS,
  },
];

function ShipSection() {
  return (
    <section className="dx-sheet dx-sheet-char dx-dark relative">
      <div aria-hidden className="dx-sheet-bg">
        <img src="/images/redesign/mist-dark.webp" alt="" loading="lazy" decoding="async" className="absolute inset-x-0 bottom-0 h-[70%] w-full object-cover opacity-80" />
        <div className="absolute inset-0 bg-[linear-gradient(180deg,#110f1a_0%,rgba(17,15,26,0.6)_45%,rgba(17,15,26,0.2)_100%)]" />
      </div>
      <Container className="relative py-[clamp(56px,7vw,96px)]">
        <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between lg:gap-10">
          <Title lines={["Building an iPhone app?", "Ship it without a Mac."]} line={<span>No Mac, no Xcode, no Expo fees. DAEX builds, signs and ships to TestFlight for free. You only pay Apple's $99 a year.</span>} dark />
          <Link to="/ios-apps" className="dx-btn dx-btn-glass shrink-0 self-start lg:self-end">
            <AppleMark className="h-4 w-4 -translate-y-px" /> iOS apps without a Mac <ArrowRight className="h-4 w-4" />
          </Link>
        </div>
        <div className="mt-10 md:mt-12">
          <AppStoreConnectPipeline />
        </div>
      </Container>
    </section>
  );
}

export function IosPage() {
  useDocumentTitle(`${BRAND.NAME} for iPhone`);

  return (
    <div className="overflow-x-clip pb-[clamp(6px,0.9vw,14px)]">
      <RiseHero
        tilt={false}
        bank={false}
        title={[BRAND.NAME, "for iPhone"]}
        lead={
          <>
            <span>Read chats as they run, answer approvals and merge pull requests from your phone.</span>
            <span>
              <span className="dx-free">Free</span> on the App Store.
            </span>
          </>
        }
        ctas={
          <>
            <AppStoreButton />
            <BetaButton />
          </>
        }
        note={
          <span className="inline-flex flex-wrap items-center justify-center gap-x-1.5">
            <Check aria-hidden className="h-4 w-4 text-[color:var(--dx-lilac)]" /> Both sign in to the same account. No iPhone?
            <a
              href={LINKS.webClient}
              target="_blank"
              rel="noreferrer"
              {...{
                [ANALYTICS_FEATURE_ATTRIBUTE]: MARKETING_FEATURES.OPEN_WEB_CLIENT,
                [ANALYTICS_CTA_ATTRIBUTE]: MARKETING_CTA_LABELS.OPEN_WEB_CLIENT,
                [ANALYTICS_CTA_POSITION_ATTRIBUTE]: POSITION,
              }}
              className="inline-flex min-h-11 items-center font-medium text-[color:var(--dx-lilac)] underline decoration-[color:var(--dx-lilac)]/30 underline-offset-4 hover:text-white"
            >
              Use the web app
            </a>
          </span>
        }
        mediaClass="w-[min(1100px,calc(100vw-40px))]"
        media={<Fan />}
      />

      <PhoneStage id="phone" title={["Your agents,", "in your pocket."]} steps={STEPS} />
      <ShipSection />

      <ProductFinal
        title={["Get DAEX", "on your iPhone."]}
        primary={<AppStoreButton />}
        secondary={<BetaButton />}
        link={
          <a href={LINKS.docs + "/tools/ios-companion"} data-ade-analytics-feature={MARKETING_FEATURES.VIEW_DOCS} className="group inline-flex min-h-11 items-center gap-2 font-semibold text-[color:var(--dx-lilac)] hover:text-white">
            How the iPhone app works <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
          </a>
        }
      />
    </div>
  );
}
