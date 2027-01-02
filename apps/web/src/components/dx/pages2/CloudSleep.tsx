import { Link } from "react-router-dom";
import { ArrowRight, Laptop, Moon } from "lucide-react";
import { HeroSky } from "../../cloud/HeroSky";
import { CloudMark } from "../../cloud/CloudMark";
import { ProviderMark, providerById } from "../../home/providers";
import { ALL_PLAN_MODELS, FREE_MODEL_LOGOS, PLUS_MODELS, UNLIMITED_FREE_MODELS, freeModelNames } from "../../../lib/freeModels";
import { Container } from "../Section";
import { ScoutScene } from "../ScoutsShowcase";
import { Parallax, Title, useMounted } from "../../../app/pages/product/kit";

/**
 * Works while you sleep: the night sky drifts slower than the page, the
 * laptop says it is asleep while DAEX Cloud says its scouts are working, and
 * the four scouts run their real sheets under it. A balanced split Free Models
 * bar closes the band cleanly with zero dead right-hand void.
 */
export function CloudSleep() {
  const mounted = useMounted();
  return (
    <section className="dx-sheet dx-sheet-char dx-dark relative">
      <div aria-hidden className="dx-sheet-bg">
        <Parallax speed={-0.16} className="absolute inset-x-0 -bottom-[14%] -top-[14%]">
          <HeroSky />
        </Parallax>
        <div className="absolute inset-0 bg-[linear-gradient(180deg,rgba(17,15,26,0.55)_0%,rgba(17,15,26,0.15)_45%,rgba(17,15,26,0.7)_100%)]" />
        <Parallax speed={0.22} className="absolute right-[5%] top-[4%] hidden md:block">
          <span className="block h-[clamp(64px,7vw,108px)] w-[clamp(64px,7vw,108px)] rounded-full bg-[radial-gradient(circle_at_35%_35%,#fff8e6_0%,#f3e6c8_45%,#d9c7a3_100%)] shadow-[0_0_80px_20px_rgba(255,236,200,0.22)]" />
        </Parallax>
      </div>
      <Container className="relative pb-[clamp(44px,5.5vw,72px)] pt-[clamp(52px,6.5vw,88px)]">
        <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
          <Title lines={["Works while", "you sleep"]} line={<span>Scouts and long chats keep going with your computers off.</span>} dark />
          <ul className="flex shrink-0 flex-col gap-2.5 sm:flex-row">
            <li className="flex h-12 items-center gap-3 rounded-full bg-white/[0.06] pl-2 pr-5 text-[15px] text-white/65 ring-1 ring-white/[0.1] backdrop-blur-md">
              <span className="grid h-8 w-8 place-items-center rounded-full bg-white/[0.08]">
                <Laptop className="h-4 w-4" />
              </span>
              Your laptop
              <span className="flex items-center gap-1.5 font-semibold text-white/70">
                <Moon className="h-3.5 w-3.5" /> Asleep
              </span>
            </li>
            <li className="flex h-12 items-center gap-3 rounded-full bg-white/[0.1] pl-2 pr-5 text-[15px] text-white/80 ring-1 ring-white/[0.16] backdrop-blur-md">
              <span className="grid h-8 w-8 place-items-center rounded-full bg-white/[0.1]">
                <CloudMark className="h-[14px]" />
              </span>
              DAEX Cloud
              <span className="flex items-center gap-2 font-semibold text-white">
                <span className="dx-live-dot" /> 4 scouts working
              </span>
            </li>
          </ul>
        </div>
        <ScoutScene className="mt-9 md:mt-11" />
        <Link
          to="/free"
          data-from="right" className="dx-glide group mt-5 flex flex-col gap-4 rounded-[20px] bg-white/[0.08] p-4 ring-1 ring-white/[0.12] backdrop-blur-md transition-colors hover:bg-white/[0.12] sm:px-5 sm:py-4 md:mt-6 xl:flex-row xl:items-center xl:justify-between"
        >
          <span className="flex flex-col gap-3.5 sm:flex-row sm:items-center">
            <span className="flex shrink-0 -space-x-2">
              {FREE_MODEL_LOGOS.map((id) => (
                <span key={id} className="grid h-10 w-10 place-items-center rounded-full bg-[#242138] ring-2 ring-[#1a1530]">
                  {mounted && <ProviderMark provider={providerById(id)} className="h-[22px] w-[22px]" />}
                </span>
              ))}
            </span>
            <span className="min-w-0">
              <span className="block text-[15.5px] font-semibold leading-tight text-white">
                <span className="dx-free">Free Models</span> too, no AI account or key
              </span>
              <span className="mt-0.5 block text-[14px] leading-snug text-white/70">
                {ALL_PLAN_MODELS.length} models ({UNLIMITED_FREE_MODELS.length} unlimited) with a fresh daily allowance, supported by ads.
              </span>
              {PLUS_MODELS.length > 0 && (
                <span className="mt-0.5 block text-[14px] leading-snug text-white/85">
                  <strong className="font-semibold text-[color:var(--dx-lilac)]">Plus</strong> also includes {freeModelNames(PLUS_MODELS)}.
                </span>
              )}
            </span>
          </span>
          <span className="flex flex-wrap items-center gap-2 sm:shrink-0">
            {ALL_PLAN_MODELS.slice(0, 2).map((model) => (
              <span key={model.id} className="whitespace-nowrap rounded-full bg-white/[0.09] px-3 py-1 text-[13px] font-medium text-white/85 ring-1 ring-white/[0.1]">{model.name}</span>
            ))}
            {ALL_PLAN_MODELS.length > 2 && (
              <span className="whitespace-nowrap rounded-full bg-white/[0.09] px-3 py-1 text-[13px] font-medium text-white/85 ring-1 ring-white/[0.1]">+{ALL_PLAN_MODELS.length - 2} more</span>
            )}
            <span className="inline-flex items-center gap-1.5 pl-1 text-[14.5px] font-semibold text-[color:var(--dx-lilac)] group-hover:text-white">
              See all free models <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
            </span>
          </span>
        </Link>
      </Container>
    </section>
  );
}
