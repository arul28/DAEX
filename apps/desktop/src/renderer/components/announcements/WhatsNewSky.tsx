import { memo, useId } from "react";

/**
 * The sky every "What's new" page sits on: daex.dev's hero dusk, the same one
 * the launch ad plays on (apps/web/src/components/cloud/HeroSky.tsx). Stars at
 * the top, a violet and rose horizon, two slow clouds high up and a bank of
 * clouds along the bottom that the footer rests on.
 *
 * It is one picture for every theme: "What's new" is DAEX talking about
 * itself, in its own colours (announcements.css sets the dark tokens on the
 * panel). The clouds move with stepped transforms only (see the drift notes
 * in announcements.css), hold still while the window is behind others, and
 * stand still under reduce motion.
 */

/** The DAEX Cloud mark's outline (apps/web/src/components/cloud/CloudMark.tsx). */
const CLOUD_PATH = "M9 21H24A5.5 5.5 0 0 0 24.6 10.03A7.5 7.5 0 0 0 10.4 8.2A6.5 6.5 0 0 0 9 21Z";

/** A fixed star field, so the sky is the same on every page and every launch. */
const STARS: readonly { x: number; y: number; r: number; o: number }[] = (() => {
  let seed = 7;
  const next = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  return Array.from({ length: 70 }, () => {
    const y = next() * 46;
    return { x: next() * 100, y, r: next() < 0.12 ? 1.3 : 0.7, o: 0.25 + next() * 0.6 * (1 - y / 60) };
  });
})();

/* Shares of the bank's width; the middle clouds stand tallest. */
const BANK_BACK = [16, 22, 18, 26, 20, 24, 17];
const BANK_FRONT = [20, 15, 24, 19, 27, 16, 22];

function Bank({ widths, fill, rim, flipOdd, className }: { widths: number[]; fill: string; rim: number; flipOdd?: boolean; className: string }) {
  return (
    <div className={className}>
      {widths.map((width, index) => (
        <svg
          key={index}
          viewBox="1 3 30 20"
          overflow="visible"
          preserveAspectRatio="none"
          style={{ width: `${width}%`, transform: flipOdd && index % 2 ? "scaleX(-1)" : undefined }}
        >
          <path d={CLOUD_PATH} fill={`url(#${fill})`} />
          <path d={CLOUD_PATH} fill="none" stroke="#efe7ff" strokeOpacity={rim} strokeWidth="1.2" vectorEffect="non-scaling-stroke" />
        </svg>
      ))}
    </div>
  );
}

export const WhatsNewSky = memo(function WhatsNewSky({ resting }: { resting: boolean }) {
  const id = useId().replace(/:/g, "");
  return (
    <div className="ade-wn-sky" data-resting={resting ? "true" : undefined} data-loop-clock="off" aria-hidden>
      <svg className="ade-wn-sky-stars" viewBox="0 0 100 60" preserveAspectRatio="xMidYMin slice">
        {STARS.map((star, index) => (
          <circle key={index} cx={star.x} cy={star.y} r={star.r * 0.12} fill="#efeaff" opacity={star.o} />
        ))}
      </svg>
      <svg width="0" height="0" style={{ position: "absolute" }}>
        <defs>
          <linearGradient id={`${id}-drift`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#d8ccff" stopOpacity="0.30" />
            <stop offset="45%" stopColor="#a78bfa" stopOpacity="0.12" />
            <stop offset="100%" stopColor="#a78bfa" stopOpacity="0" />
          </linearGradient>
          <linearGradient id={`${id}-back`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#6b2f7d" />
            <stop offset="45%" stopColor="#2c1650" />
            <stop offset="100%" stopColor="#1a1138" />
          </linearGradient>
          <linearGradient id={`${id}-front`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#4a3392" />
            <stop offset="40%" stopColor="#24184f" />
            <stop offset="100%" stopColor="#120e2a" />
          </linearGradient>
        </defs>
      </svg>
      <div className="ade-wn-sky-cloud" data-cloud="1">
        <svg viewBox="1 3 30 20" overflow="visible"><path d={CLOUD_PATH} fill={`url(#${id}-drift)`} /></svg>
      </div>
      <div className="ade-wn-sky-cloud" data-cloud="2">
        <svg viewBox="1 3 30 20" overflow="visible" style={{ transform: "scaleX(-1)" }}><path d={CLOUD_PATH} fill={`url(#${id}-drift)`} /></svg>
      </div>
      <div className="ade-wn-sky-bank">
        <div className="ade-wn-sky-bank-glow" />
        <Bank widths={BANK_BACK} fill={`${id}-back`} rim={0.12} flipOdd className="ade-wn-sky-bank-row ade-wn-sky-bank-row--back" />
        <Bank widths={BANK_FRONT} fill={`${id}-front`} rim={0.16} className="ade-wn-sky-bank-row ade-wn-sky-bank-row--front" />
      </div>
    </div>
  );
});
