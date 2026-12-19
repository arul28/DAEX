import { useEffect, useRef } from "react";
import { MARKETING_CTA_POSITIONS, type MarketingCtaPosition } from "../../lib/marketingAnalytics";
import { OpenSourceLink } from "./Community";
import { cn } from "../../lib/cn";
import { reducedMotion } from "../../lib/scrollFrame";
import { usePhone } from "../../lib/usePlatform";
import { Container } from "./Section";
import { Reveal } from "./Reveal";
import { CloudSignupButton, DownloadButton, OpenWebButton, START_FREE_LABEL, useAdVisitor } from "./ctas";

/** The close: the offer once more, on the dusk mist, under a violet glow that follows the pointer. */
/**
 * `title`: a page's own two lines; the home page keeps "Free on your machines. Free in the cloud."
 * `crew`: the four scouts peek up out of the mist at the foot of the band.
 * One primary button, one secondary, one text link.
 */
export function FinalCta({ position = MARKETING_CTA_POSITIONS.HOME_FINAL, title = ["Free on your machines.", "Free in the cloud."], crew }: { position?: MarketingCtaPosition; title?: [string, string]; crew?: boolean }) {
  const ref = useRef<HTMLElement>(null);
  const phone = usePhone();
  const adVisitor = useAdVisitor();
  useEffect(() => {
    const node = ref.current;
    if (!node || reducedMotion() || !window.matchMedia("(pointer: fine)").matches) return;
    let frame = 0;
    const target = { x: 0.5, y: 0.4 };
    const current = { x: 0.5, y: 0.4 };
    const step = () => {
      current.x += (target.x - current.x) * 0.12;
      current.y += (target.y - current.y) * 0.12;
      node.style.setProperty("--gx", `${(current.x * 100).toFixed(2)}%`);
      node.style.setProperty("--gy", `${(current.y * 100).toFixed(2)}%`);
      frame = Math.abs(target.x - current.x) + Math.abs(target.y - current.y) > 0.001 ? requestAnimationFrame(step) : 0;
    };
    const onMove = (event: PointerEvent) => {
      const r = node.getBoundingClientRect();
      target.x = Math.min(1, Math.max(0, (event.clientX - r.left) / r.width));
      target.y = Math.min(1, Math.max(0, (event.clientY - r.top) / r.height));
      if (!frame) frame = requestAnimationFrame(step);
    };
    node.addEventListener("pointermove", onMove);
    return () => {
      node.removeEventListener("pointermove", onMove);
      cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <section ref={ref} className="dx-sheet dx-sheet-char dx-dark relative [--gx:50%] [--gy:40%]">
      <div aria-hidden className="dx-sheet-bg dx-mist">
        <img src="/images/redesign/mist-dark.webp" alt="" loading="lazy" decoding="async" className="absolute inset-0 h-full w-full object-cover opacity-80" />
        <div className="absolute inset-0 bg-[linear-gradient(180deg,rgba(17,15,26,0.92)_0%,rgba(17,15,26,0.35)_55%,rgba(17,15,26,0.15)_100%)]" />
        <div className="absolute inset-0 bg-[radial-gradient(34%_46%_at_var(--gx)_var(--gy),rgba(124,92,255,0.35),transparent_70%)]" />
      </div>
      {crew && (
        <div aria-hidden className="dx-sheet-bg">
          <div className="absolute inset-x-0 bottom-0 flex translate-y-[22%] items-end justify-center gap-[clamp(8px,2.4vw,44px)]">
            {([
              { animal: "owl", cls: "w-[clamp(74px,11vw,172px)]" },
              { animal: "fox", cls: "w-[clamp(82px,12.2vw,190px)] translate-y-[5%]" },
              { animal: "bunny", cls: "w-[clamp(74px,11vw,172px)] translate-y-[4%]" },
              { animal: "penguin", cls: "w-[clamp(74px,11vw,172px)]" },
            ] as const).map(({ animal, cls }, i) => (
              <img
                key={animal}
                src={`/images/redesign/scouts/${animal}.webp`}
                alt=""
                width={192}
                height={192}
                loading="lazy"
                decoding="async"
                className={cn("dx-bob h-auto drop-shadow-[0_20px_30px_rgba(6,3,20,0.6)]", cls)}
                style={{ animationDelay: `${i * 0.35}s` }}
              />
            ))}
          </div>
        </div>
      )}
      <Container className={cn("relative pt-[clamp(64px,7vw,108px)]", crew ? "pb-[clamp(140px,13.5vw,196px)]" : "pb-[clamp(80px,9vw,136px)]")}>
        <Reveal className="flex flex-col items-center text-center">
          <h2 className="text-[clamp(44px,7vw,104px)] font-semibold leading-[1.02] tracking-[-0.05em] text-white">
            <span className="block">{title[0]}</span>
            <span className="dx-accent block">{title[1]}</span>
          </h2>
          {/* Phones: the pair stacks at one width, as in the hero. */}
          <div className="dx-glide mt-8 flex w-full max-w-[380px] flex-col gap-3 sm:w-auto sm:max-w-none sm:flex-row sm:justify-center">
            {adVisitor ? (
              <>
                <CloudSignupButton position={position} label={START_FREE_LABEL} className="max-sm:w-full" />
                {phone !== "android" && <DownloadButton position={position} tone="ink" className="dx-btn-glass max-sm:w-full" />}
              </>
            ) : (
              <>
                <DownloadButton position={position} className="max-sm:w-full" />
                <OpenWebButton position={position} tone="glass" className="dx-glass-strong max-sm:w-full" />
              </>
            )}
          </div>
          {!adVisitor && (
            <div className="mt-5 text-[16px]">
              <CloudSignupButton position={position} tone="link" label="Get a free cloud computer" className="min-h-[44px] text-[color:var(--dx-lilac)] hover:text-white" />
            </div>
          )}
          <OpenSourceLink />
        </Reveal>
      </Container>
    </section>
  );
}
