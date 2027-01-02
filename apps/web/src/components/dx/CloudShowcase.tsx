import { Link } from "react-router-dom";
import { ArrowRight, BookOpen } from "lucide-react";
import { cn } from "../../lib/cn";
import { MARKETING_CTA_POSITIONS, MARKETING_FEATURES } from "../../lib/marketingAnalytics";
import { useLivePricing } from "../../lib/pricingView";
import { PRICING_SIZES } from "../../lib/cloudPricing";
import { AppleMark, LinuxMark } from "../home/marks";
import { ProviderMark, providerById } from "../home/providers";
import { ALL_PLAN_MODELS, FREE_MODEL_LOGOS, UNLIMITED_FREE_MODELS } from "../../lib/freeModels";
import { Container, SectionHead, Sheet } from "./Section";
import { CloudSignupButton } from "./ctas";
import { Video } from "./Media";
import { FILMS, type Film } from "./pages/Film";
import { useAutoCycle } from "./useAutoCycle";

type CloudClip = { id: "mac" | "linux"; name: string; film: Film };

const CLIPS: CloudClip[] = [
  { id: "mac", name: "macOS", film: FILMS.xcode },
  { id: "linux", name: "Linux", film: FILMS.linux },
];

const CYCLE_MS = 11000;

/** The free models, beside the free computers. */
function FreeModelsCard({ className }: { className?: string }) {
  return (
    <Link to="/free" data-from="right" className={cn("dx-glide group flex min-h-[56px] max-w-full items-center gap-3.5 rounded-[16px] bg-white/[0.07] py-2 pl-3 pr-5 ring-1 ring-white/[0.12] backdrop-blur-md transition-colors hover:bg-white/[0.11]", className)}>
      {/* Below 420px the logos give their room to the model names, which never break mid-name. */}
      <span className="hidden shrink-0 items-center -space-x-2 min-[420px]:flex">
        {FREE_MODEL_LOGOS.map((id) => (
          <span key={id} className="grid h-9 w-9 place-items-center rounded-full bg-[#241d42] ring-2 ring-[#1a1530]">
            <ProviderMark provider={providerById(id)} className="h-[20px] w-[20px]" />
          </span>
        ))}
      </span>
      <span className="min-w-0">
        <span className="block text-[15px] font-semibold leading-tight text-white">
          <span className="dx-free">Free Models</span> too, no AI account or key
        </span>
        <span className="mt-0.5 block text-[13.5px] leading-snug text-white/75">
          <span className="whitespace-nowrap">{ALL_PLAN_MODELS.length} models ({UNLIMITED_FREE_MODELS.length} unlimited).</span> <span className="whitespace-nowrap">Fresh every day.</span>
        </span>
      </span>
    </Link>
  );
}

/**
 * Cloud computers: real full-window DAEX recordings of a cloud Linux desktop
 * and a cloud Mac with Xcode. Natural uncropped frames — zero coded chat mocks.
 */
export function CloudShowcase({ className }: { className?: string }) {
  const { full } = useLivePricing();
  const mac = full.machines.find((machine) => machine.kind === "mac");
  const biggest = PRICING_SIZES[PRICING_SIZES.length - 1];
  const { ref, index, pick, running, tick } = useAutoCycle<HTMLDivElement>(CLIPS.length, CYCLE_MS);
  const specs: Record<CloudClip["id"], string> = {
    linux: `Up to ${biggest?.cpu ?? 4} CPUs and ${biggest?.memoryGb ?? 16} GB, with Docker and Android`,
    mac: mac?.specs ?? "Xcode, ready to build",
  };

  return (
    <Sheet tone="char" id="cloud" section="cloud" className={className}>
      <div aria-hidden className="dx-sheet-bg dx-mist">
        <img src="/images/redesign/mist-dark.webp" alt="" loading="lazy" decoding="async" className="absolute inset-x-0 bottom-0 h-[80%] w-full object-cover" />
        <div className="absolute inset-0 bg-[linear-gradient(180deg,#110f1a_0%,rgba(17,15,26,0.7)_40%,rgba(17,15,26,0.15)_78%,rgba(17,15,26,0.55)_100%)]" />
      </div>
      <Container className="relative pb-[clamp(44px,4.8vw,68px)] pt-[clamp(48px,5.5vw,76px)]">
        <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between lg:gap-10">
          <SectionHead
            className="dx-cloud-title"
            dark
            wide
            title={
              <>
                Cloud computers <span className="dx-accent">for your agents</span>
              </>
            }
            sentence={
              <>
                <span>Close your laptop. Your agents keep working on a DAEX Cloud computer.</span>
                <span className="mt-1 text-[1.12em] dx-free">Linux and macOS, both free.</span>
              </>
            }
          />
          <FreeModelsCard className="shrink-0 self-start lg:self-end" />
        </div>

        <div className="mt-7 flex flex-wrap items-center justify-between gap-3 md:mt-8">
          <div ref={ref} role="tablist" aria-label="DAEX Cloud computers" className="flex w-fit gap-1.5 rounded-full bg-white/[0.07] p-1.5 ring-1 ring-white/[0.08] backdrop-blur-md">
            {CLIPS.map((clip, i) => {
              const on = i === index;
              return (
                <button
                  key={clip.id}
                  type="button"
                  role="tab"
                  aria-selected={on}
                  onClick={() => pick(i)}
                  className={cn("relative flex min-h-[38px] items-center gap-2 overflow-hidden rounded-full px-5 text-[14.5px] font-semibold transition-colors", on ? "bg-white text-[color:var(--dx-ink)]" : "text-white/75 hover:text-white")}
                >
                  {clip.id === "linux" ? <LinuxMark className="h-4 w-4" /> : <AppleMark className="h-4 w-4" />}
                  {clip.name}
                  {on && running && <span key={tick} aria-hidden className="dx-progress absolute bottom-0 left-0 h-[2px] w-full bg-[color:var(--dx-violet-2)]" style={{ animationDuration: `${CYCLE_MS}ms` }} />}
                </button>
              );
            })}
          </div>
          <span className="dx-num hidden items-center gap-2 rounded-full bg-white/[0.07] px-3.5 py-1.5 text-[13.5px] font-medium text-white/85 ring-1 ring-white/[0.12] backdrop-blur-md sm:inline-flex">
            {CLIPS[index]?.id === "linux" ? <LinuxMark className="h-3.5 w-3.5" /> : <AppleMark className="h-3.5 w-3.5" />}
            {specs[CLIPS[index]?.id ?? "mac"]}
          </span>
        </div>

        {/* Full natural 16:10 DAEX recordings — real chat on the left, real cloud computer on the right. */}
        <div className="dx-tilt relative mx-auto mt-5 w-full max-w-[1060px]">
          <div aria-hidden className="pointer-events-none absolute -inset-x-[6%] -bottom-[14%] top-[14%] rounded-full bg-[radial-gradient(closest-side,rgba(124,92,255,0.42),transparent)] blur-2xl" />
          <div className="relative aspect-[16/10] w-full overflow-hidden rounded-[clamp(14px,1.5vw,22px)] bg-[#0b0919] shadow-[inset_0_1px_0_rgba(255,255,255,0.12),0_0_0_1px_rgba(184,158,255,0.24),0_50px_100px_-36px_rgba(6,3,20,0.95)]">
            {CLIPS.map(({ id, film }, i) => (
              <div
                key={id}
                className={cn("absolute inset-0 transition-opacity duration-700", i === index ? "opacity-100" : "pointer-events-none opacity-0")}
                aria-hidden={i !== index}
              >
                <Video
                  src={film.src}
                  poster={film.poster}
                  width={film.w}
                  height={film.h}
                  start={film.start}
                  end={film.end}
                  active={i === index}
                  label={film.label}
                  className="h-full w-full object-cover"
                />
              </div>
            ))}
          </div>
        </div>

        <div className="dx-glide mt-6 flex flex-wrap items-center gap-3">
          <CloudSignupButton position={MARKETING_CTA_POSITIONS.HOME_CLOUD} label="Get a free cloud computer" className="max-sm:w-full" />
          <Link to="/cloud" className="dx-btn dx-btn-glass max-sm:w-full">
            <BookOpen className="h-4 w-4" strokeWidth={2} /> How DAEX Cloud works
          </Link>
          <Link
            to="/pricing"
            data-ade-analytics-feature={MARKETING_FEATURES.VIEW_PRICING}
            className="group inline-flex min-h-[44px] items-center gap-1.5 px-2 text-[15px] font-semibold text-[color:var(--dx-lilac)] transition-colors hover:text-white sm:ml-auto"
          >
            Plans &amp; cloud rates <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
          </Link>
        </div>
      </Container>
    </Sheet>
  );
}
