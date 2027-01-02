import { Link } from "react-router-dom";
import { ArrowRight, Moon, Smartphone } from "lucide-react";
import { useDocumentTitle } from "../../../lib/useDocumentTitle";
import { useLivePricing } from "../../../lib/pricingView";
import { SMALL_SIZE } from "../../../lib/cloudPricing";
import { MARKETING_FEATURES, MARKETING_SCREENS } from "../../../lib/marketingAnalytics";
import { Container } from "../../../components/dx/Section";
import { Reveal } from "../../../components/dx/Reveal";
import { AppleMark, LinuxMark } from "../../../components/home/marks";
import { CloudRack } from "../../../components/dx/pages2/CloudRack";
import { CloudSleep } from "../../../components/dx/pages2/CloudSleep";
import { Note } from "../../../components/dx/pages2/parts";
import { FILMS, FilmStage } from "../../../components/dx/pages/Film";
import { BRAND } from "../../../../../desktop/src/shared/brand";
import { CloudCtas, CloudFinal, PHONE, R4 } from "./common";
import { Crop, RiseHero, ScrollTilt, Title } from "./kit";

/**
 * /cloud: what DAEX Cloud is, shown. A cloud Linux computer rises out of the
 * dusk with an agent paying in its browser, its chat beside it; three real
 * screens (Linux, a Mac, an iPhone) sit on the sky under it; a cloud Mac tilts
 * up with Xcode running; the sizes stand on one floor with their real prices;
 * then the night sky, with four scouts still at work.
 */

function HeroMedia() {
  return (
    <div className="relative">
      <FilmStage film={FILMS.xcode} />
      <Note
        className="absolute -top-7 right-2 hidden lg:flex"
        icon={<Moon className="h-[17px] w-[17px] text-[#f3e6c8]" />}
        title="Your laptop is closed"
        line="The agent keeps going"
      />
    </div>
  );
}

/** Three real screens from DAEX Cloud, matched in framing, contrast, and link affordance. */
function ScreenTiles() {
  const { full } = useLivePricing();
  const mac = full.machines.find((machine) => machine.kind === "mac");
  const tiles = [
    {
      id: "linux",
      title: `${SMALL_SIZE.label} Linux`,
      line: `${SMALL_SIZE.cpu} CPUs, ${SMALL_SIZE.memoryGb} GB, a browser and a desktop`,
      Mark: LinuxMark,
      to: "#sizes",
      media: (
        <div className="relative h-full w-full bg-[#131024]">
          <Crop w={2400} h={1500} box={[1100, 272, 1280, 728]} className="h-full">
            <img
              src={`${R4}/cloud-linux-poster.webp`}
              width={2400}
              height={1500}
              loading="lazy"
              decoding="async"
              alt="A cloud Linux desktop in DAEX showing the shop checkout in the browser"
              className="block h-auto w-full"
            />
          </Crop>
          <div aria-hidden className="pointer-events-none absolute inset-0 bg-[radial-gradient(120%_90%_at_50%_50%,transparent_55%,rgba(14,10,30,0.45)_100%)]" />
        </div>
      ),
    },
    {
      id: "mac",
      title: "A Mac with Xcode",
      line: mac?.specs ?? "Xcode, ready to build",
      Mark: AppleMark,
      to: "/ios-apps",
      media: (
        <img
          src={`${PHONE}/desktop-cloud-tile.webp`}
          width={840}
          height={730}
          loading="lazy"
          decoding="async"
          alt="Xcode and the iPhone 18 Pro simulator running on a cloud Mac"
          className="block h-full w-full object-cover object-top"
        />
      ),
    },
    {
      id: "iphone",
      title: `The ${BRAND.CLOUD_NAME} iPhone`,
      line: "A live simulator you or your agent can tap",
      Mark: Smartphone,
      to: "/ios-apps",
      media: (
        <div className="flex h-full items-end justify-center bg-[radial-gradient(70%_80%_at_50%_100%,rgba(96,165,250,0.45),transparent_70%)]">
          <img src="/images/redesign/cap/iphone.webp" srcSet="/images/redesign/cap/iphone-1x.webp 356w, /images/redesign/cap/iphone.webp 713w" sizes="260px" width={713} height={1352} loading="lazy" decoding="async" alt="The DAEX Cloud iPhone streaming the demo shop app" className="block h-[118%] w-auto translate-y-[22%] drop-shadow-[0_30px_40px_rgba(4,2,14,0.7)]" />
        </div>
      ),
    },
  ];
  return (
    <Container>
      <ul className="grid grid-cols-1 gap-4 sm:grid-cols-3 sm:gap-5">
        {tiles.map(({ id, title, line, Mark, media, to }, i) => {
          const inner = (
            <>
              <div className="aspect-[1.76] overflow-hidden rounded-[18px] bg-[#16141f] shadow-[0_0_0_1px_rgba(255,255,255,0.1),0_30px_60px_-30px_rgba(4,2,14,0.9)]">{media}</div>
              <p className="mt-3.5 flex items-center gap-3 px-1">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[11px] bg-white/[0.1] text-white ring-1 ring-white/[0.14]">
                  <Mark className="h-[18px] w-[18px]" />
                </span>
                <span className="min-w-0">
                  <span className="block text-[16px] font-semibold text-white">{title}</span>
                  <span className="dx-num block truncate text-[14px] text-white/70">{line}</span>
                </span>
                <ArrowRight className="ml-auto h-4 w-4 shrink-0 text-[color:var(--dx-lilac)] transition-transform group-hover:translate-x-0.5" />
              </p>
            </>
          );
          return (
            <li key={id}>
              <Reveal delay={i * 100}>
                {to.startsWith("#") ? (
                  <a href={to} className="group block">
                    {inner}
                  </a>
                ) : (
                  <Link to={to} className="group block">
                    {inner}
                  </Link>
                )}
              </Reveal>
            </li>
          );
        })}
      </ul>
    </Container>
  );
}

/** Cloud Linux with a real desktop and browser, right beside your chat. */
function LinuxDesktopSection() {
  return (
    <section className="dx-sheet dx-sheet-char dx-dark relative">
      <div aria-hidden className="dx-sheet-bg">
        <img src="/images/redesign/mist-dark.webp" alt="" loading="lazy" decoding="async" className="absolute inset-x-0 bottom-0 h-[70%] w-full object-cover" />
        <div className="absolute inset-0 bg-[linear-gradient(180deg,#110f1a_0%,rgba(17,15,26,0.75)_35%,rgba(17,15,26,0.1)_80%,rgba(17,15,26,0.5)_100%)]" />
      </div>
      <Container className="relative pb-[clamp(52px,6.5vw,92px)] pt-[clamp(56px,7vw,96px)]">
        <div className="flex flex-col gap-5 lg:flex-row lg:items-end lg:justify-between lg:gap-10">
          <Title lines={["Full Linux desktops,", "free to start"]} line="Docker, Android emulators and a real browser in the cloud — agents run end-to-end checks while you are offline." dark />
          <Link to="/ios-apps" className="dx-btn dx-btn-glass shrink-0 self-start lg:self-end">
            <AppleMark className="h-4 w-4 -translate-y-px" /> Ship iOS apps without a Mac <ArrowRight className="h-4 w-4" />
          </Link>
        </div>
        <ScrollTilt className="mt-9 md:mt-11">
          <div className="mx-auto max-w-[1080px] overflow-hidden rounded-[clamp(14px,1.5vw,22px)] bg-[#0b0919] shadow-[inset_0_1px_0_rgba(255,255,255,0.12),0_0_0_1px_rgba(184,158,255,0.22),0_50px_100px_-40px_rgba(4,2,14,0.95)]">
            <img
              src={`${R4}/cloud-linux-poster.webp`}
              width={2400}
              height={1500}
              loading="lazy"
              decoding="async"
              alt="Real DAEX chat beside a cloud Linux desktop completing a checkout flow in the browser"
              className="block h-auto w-full"
            />
          </div>
        </ScrollTilt>
      </Container>
    </section>
  );
}

/** The sizes on a lilac stage: a row of computers with their real prices. */
function SizesSection() {
  return (
    <section id="sizes" className="dx-sheet dxp-tint-lilac relative scroll-mt-24 text-[color:var(--dx-ink)]">
      <Container className="pb-[clamp(44px,5.5vw,80px)] pt-[clamp(52px,6.5vw,88px)]">
        <div className="flex flex-col gap-5 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <Title lines={["Pick a size.", "Small is free."]} />
            <div className="mt-4 flex flex-wrap items-baseline gap-x-5 gap-y-2">
              <p className="dx-lead text-[color:var(--dx-ink-2)]">Small Linux is free on every paid plan (or with ads on Free). Bigger boxes use credits only while awake.</p>
              <Link to="/pricing" data-ade-analytics-feature={MARKETING_FEATURES.VIEW_PRICING} className="group inline-flex items-center gap-1.5 whitespace-nowrap text-[15px] font-semibold text-[color:var(--dx-violet-ink)] hover:text-[color:var(--dx-violet)]">
                Plans and credits <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
              </Link>
            </div>
          </div>
          <Link
            to="/ios-apps"
            className="group flex w-fit items-center gap-3 rounded-full bg-white/80 py-2 pl-2 pr-4 text-[15px] text-[color:var(--dx-ink-2)] shadow-[0_1px_2px_rgba(43,27,98,0.1),0_14px_30px_-18px_rgba(43,27,98,0.45)] transition-colors hover:bg-white lg:shrink-0"
          >
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[linear-gradient(160deg,#5fd3ff,#1668f2)] text-white">
              <Smartphone className="h-4 w-4" />
            </span>
            <span>
              <span className="font-semibold text-[color:var(--dx-ink)]">Need an iPhone too?</span> The {BRAND.CLOUD_NAME} iPhone is a live simulator.
            </span>
            <ArrowRight className="h-4 w-4 shrink-0 text-[color:var(--dx-violet-ink)] transition-transform group-hover:translate-x-0.5" />
          </Link>
        </div>
        <CloudRack className="mt-9 md:mt-11" />
      </Container>
    </section>
  );
}

export function CloudPage() {
  useDocumentTitle(`${BRAND.CLOUD_NAME}: cloud computers for your agents`);
  return (
    <div className="overflow-x-clip pb-[clamp(6px,0.9vw,14px)]">
      <RiseHero
        title={["Cloud computers", "for your agents"]}
        lead={
          <>
            <span>Linux and macOS in {BRAND.CLOUD_NAME}. Agents keep working with your laptop closed.</span>
            <span>
              <span className="dx-free">Free</span> to start.
            </span>
          </>
        }
        ctas={<CloudCtas />}
        prompt={MARKETING_SCREENS.PRODUCT_CLOUD}
        mediaClass="w-[min(1080px,calc(100vw-40px))]"
        media={<HeroMedia />}
        below={<ScreenTiles />}
      />
      <LinuxDesktopSection />
      <SizesSection />
      <CloudSleep />
      <CloudFinal title={["Start a cloud computer.", "It's free."]} />
    </div>
  );
}
