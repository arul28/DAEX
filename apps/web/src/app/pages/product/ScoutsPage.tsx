import { useDocumentTitle } from "../../../lib/useDocumentTitle";
import { Container } from "../../../components/dx/Section";
import { ScoutScene } from "../../../components/dx/ScoutsShowcase";
import { ScoutsHeroMedia } from "../../../components/dx/pages2/ScoutsHero";
import { ScoutCardStage } from "../../../components/dx/pages2/ScoutCardStage";
import { Capture } from "../../../components/dx/pages2/parts";
import { BRAND } from "../../../../../desktop/src/shared/brand";
import { DownloadCtas, DownloadFinal } from "./common";
import { Parallax, RiseHero, ScrollTilt, Title } from "./kit";

/**
 * /scouts: led by the real Scouts tab capture (`ScoutsHeroMedia`), four Scout
 * role descriptions (`ScoutScene`), the REAL full Scout setup capture
 * (`scout-setup.webp` — both animal/color picker AND "Where it lives" from the
 * actual app!), and the real 4-tab Scout card walkthrough (`ScoutCardStage`).
 */

function JobsSection() {
  return (
    <section className="dx-sheet dx-dark relative text-white">
      <div aria-hidden className="dx-sheet-bg dxp-tint-rose">
        <Parallax speed={-0.2} className="absolute inset-x-[-5%] -bottom-[20%] -top-[20%]">
          <img src="/images/redesign/mist-dark.webp" alt="" loading="lazy" decoding="async" className="absolute inset-x-0 bottom-0 h-[70%] w-full object-cover opacity-60 mix-blend-screen [mask-image:linear-gradient(180deg,transparent,black_55%)]" />
        </Parallax>
      </div>
      <Container className="relative pb-[clamp(44px,5.5vw,76px)] pt-[clamp(56px,7vw,96px)]">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between lg:gap-10">
          <Title lines={["Give each one", "a job and a clock"]} dark />
          <p className="dx-glide dx-lead dx-lines text-white/75 lg:text-right">
            <span>Every hour, every morning, or when CI fails.</span>
            <span>It tells you only what matters.</span>
          </p>
        </div>
        <ScoutScene className="mt-9 md:mt-11" />
      </Container>
    </section>
  );
}

/** Real full "Set up a scout" capture from DAEX — zero coded mock form. */
function MakeOneSection() {
  return (
    <section className="dx-sheet dxp-tint-lilac relative text-[color:var(--dx-ink)]">
      <Container className="py-[clamp(44px,5.5vw,76px)]">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between lg:gap-10">
          <Title lines={["Make one", "in a minute"]} />
          <p className="dx-glide dx-lead dx-lines text-[color:var(--dx-ink-2)] lg:text-right">
            <span>Pick an animal and where it lives.</span>
            <span>Then tell it what to watch.</span>
          </p>
        </div>
        <ScrollTilt className="mt-7 md:mt-9">
          <div className="dxp-tint-dusk relative overflow-hidden rounded-[clamp(22px,2.4vw,32px)] p-4 shadow-[0_50px_100px_-50px_rgba(43,27,98,0.7)] sm:p-6 md:p-8">
            <div aria-hidden className="absolute inset-0 [background-image:radial-gradient(rgba(255,255,255,0.14)_1px,transparent_1.4px)] [background-size:22px_22px] [mask-image:radial-gradient(70%_70%_at_50%_40%,black,transparent)]" />
            <div className="relative mx-auto max-w-[960px] overflow-hidden rounded-[20px] bg-[#13111c] p-4 shadow-[0_30px_70px_-30px_rgba(0,0,0,0.85)] ring-1 ring-white/[0.1] sm:p-6">
              <Capture
                src="/images/redesign/cap/scout-setup.webp"
                w={2087}
                h={1580}
                sizes="(min-width: 1024px) 920px, 94vw"
                alt="Set up a scout in DAEX: pick an animal, color, and where it lives (This computer, Studio Mac, or DAEX Cloud Always on)"
                className="block h-auto w-full rounded-[12px]"
              />
            </div>
          </div>
        </ScrollTilt>
      </Container>
    </section>
  );
}

export function ScoutsPage() {
  useDocumentTitle(BRAND.BOTS_NAME);
  return (
    <div className="overflow-x-clip pb-[clamp(6px,0.9vw,14px)]">
      <RiseHero
        title={["Give a scout", "a job"]}
        lead={
          <>
            <span className="font-semibold text-white">
              The open-source Grok Bots, with <span className="dx-free">free</span> cloud computers.
            </span>
            <span>Always-on agents that work on a schedule and report what matters.</span>
          </>
        }
        ctas={<DownloadCtas />}
        mediaClass="w-[min(1140px,calc(100vw-40px))]"
        media={<ScoutsHeroMedia />}
      />
      <JobsSection />
      <MakeOneSection />
      <ScoutCardStage id="every-scout" />
      <DownloadFinal title={["Make your first scout.", "It's free."]} />
    </div>
  );
}
