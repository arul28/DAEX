import React, { useLayoutEffect, useRef } from "react";
import { resolveLeadAvatarSpec, type SessionLeadConfig } from "../../../shared/lead";
import { usePaneOffScreen } from "../../lib/parkedSurface";
import { LeadAvatar } from "./LeadAvatar";
import { createLeadMotion, FOOTER_AVATAR_SIZE } from "./leadWorkingMotion";

// The light tapers at both ends. Render the two halves together so their
// opacity fades as one, including the white center.
const BAND = Array.from({ length: 49 }, (_, i) => {
  const d = (24 - Math.floor(i / 2)) / 24;
  const taper = Math.max(0, (d - 0.4) / 0.6);
  return {
    offset: (i % 2 ? -1 : 1) * d * 4.2,
    radius: 1 - taper * taper * (3 - 2 * taper),
    color: i < 12 ? "#a1dafd" : i < 28 ? "#c3ebff" : i < 48 ? "#f2fbff" : "#fff",
  };
});

export const LeadWorkingAvatar = React.memo(function LeadWorkingAvatar({ lead, seed, active }: {
  lead: SessionLeadConfig;
  seed: string;
  active: boolean;
}) {
  const face = useRef<HTMLDivElement>(null);
  const overlay = useRef<SVGSVGElement>(null);
  const edge = useRef<SVGPathElement>(null);
  const stroke = useRef<SVGPathElement>(null);
  const light = useRef<SVGGElement>(null);
  const offScreen = usePaneOffScreen(face, { parked: true });
  const outline = resolveLeadAvatarSpec(lead, seed).body.path;

  useLayoutEffect(() => {
    const avatar = face.current;
    const svg = overlay.current;
    const body = stroke.current;
    const band = light.current;
    if (!active || offScreen || !avatar || !svg || !body || !band || !edge.current) return;
    const sample = createLeadMotion(edge.current);
    if (!sample) return;
    const dots = Array.from(band.querySelectorAll("circle"));
    let frame = 0;
    let elapsed = 0;
    let last = performance.now();
    let lastMorph = -1;
    const paint = (now: number) => {
      // Bound catch-up work after a suspended window or a busy frame.
      elapsed += Math.max(0, Math.min(now - last, 100));
      last = now;
      const state = sample(elapsed);
      avatar.style.transform = `translateY(${state.lift}px) scaleY(${state.stretch})`;
      avatar.style.opacity = String(state.faceOpacity);
      svg.style.opacity = String(state.fade);
      body.setAttribute("d", "M" + state.points.map(([x, y]) => x.toFixed(3) + " " + y.toFixed(3)).join("L"));
      body.setAttribute("opacity", String(state.strokeOpacity));
      if (lastMorph !== state.morph) {
        body.setAttribute("stroke-width", String(0.68 + 1.44 * state.morph));
        dots.forEach((dot, i) => {
          const { offset, radius } = BAND[i];
          dot.r.baseVal.value = ((offset === 0 ? 0.88 : 0.85) + 0.39 * state.morph) * radius;
        });
        lastMorph = state.morph;
      }
      band.style.display = state.light === 0 ? "none" : "";
      if (state.light > 0) {
        band.style.opacity = String(state.light);
        dots.forEach((dot, i) => {
          const [x, y] = state.highlight(BAND[i].offset);
          dot.cx.baseVal.value = x;
          dot.cy.baseVal.value = y;
        });
      }
      frame = requestAnimationFrame(paint);
    };
    paint(last);
    return () => {
      cancelAnimationFrame(frame);
      avatar.style.transform = "";
      avatar.style.opacity = "";
      svg.style.opacity = "0";
    };
  }, [active, offScreen, outline]);

  return (
    <div className="relative shrink-0" aria-hidden>
      <div ref={face} className="flex origin-[50%_85%]">
        <LeadAvatar lead={lead} seed={seed} size={FOOTER_AVATAR_SIZE} still followPointer={false} generating={false} />
      </div>
      {active && !offScreen ? (
        <svg ref={overlay} className="absolute inset-0 size-full overflow-visible" style={{ opacity: 0 }}
          viewBox={`0 0 ${FOOTER_AVATAR_SIZE} ${FOOTER_AVATAR_SIZE}`} fill="none" strokeLinecap="round" strokeLinejoin="round">
          <path ref={edge} d={outline} visibility="hidden" />
          <path ref={stroke} stroke="#8cceff" />
          <g ref={light}>
            {BAND.map(({ color, offset }) => <circle key={offset} fill={color} />)}
          </g>
        </svg>
      ) : null}
    </div>
  );
});
