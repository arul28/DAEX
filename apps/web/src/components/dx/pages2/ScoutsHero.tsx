import { useEffect, useState } from "react";
import { useReducedMotion } from "../../../lib/scrollFrame";
import { Scout, type ScoutAnimal, type ScoutState } from "../Scout";
import { Crop } from "../../../app/pages/product/kit";
import { Note } from "./parts";

/** Where the other scouts sit along the window's top edge (their centres). */
const PERCH: Array<{ animal: ScoutAnimal; state: ScoutState; left: string; phone: string }> = [
  { animal: "owl", state: "idle", left: "60%", phone: "14%" },
  { animal: "bunny", state: "thinking", left: "75%", phone: "34%" },
  { animal: "penguin", state: "idle", left: "90%", phone: "54%" },
];

/**
 * The real Scouts tab, led by its scout: the fox sits cleanly along the top edge
 * beside the toast so "acme-shop" and the window chrome stay 100% unclipped.
 * Phones frame the complete Scouts sidebar (status dots, selection ring, bottom row).
 */
export function ScoutsHeroMedia() {
  const play = !useReducedMotion();
  const [wide, setWide] = useState(true);
  useEffect(() => {
    const query = window.matchMedia("(min-width: 768px)");
    const sync = () => setWide(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  const lead = wide ? 172 : 112;
  const small = wide ? 110 : 62;
  return (
    <div className="relative">
      <div className="relative h-[58px] md:h-[118px]">
        {PERCH.map((scout) => (
          <div key={scout.animal} className="absolute bottom-[-10px] -translate-x-1/2 md:bottom-[-20px]" style={{ left: wide ? scout.left : scout.phone }}>
            <span aria-hidden className="absolute inset-x-[10%] bottom-[18%] top-[10%] rounded-full bg-[radial-gradient(closest-side,rgba(201,184,255,0.45),transparent)] blur-xl" />
            <Scout animal={scout.animal} size={small} play={play} state={scout.state} className="relative" />
          </div>
        ))}
        {/* Lead fox seated above the top-left bezel so it never clips "acme-shop" or window chrome. */}
        <div className="dxp3-lift absolute bottom-[-20px] right-[0%] z-[2] md:bottom-[-24px] md:left-[2%] md:right-auto">
          <div className="dxp3-lead relative">
            <span aria-hidden className="absolute inset-[10%] rounded-full bg-[radial-gradient(closest-side,rgba(201,184,255,0.55),rgba(124,92,255,0.25)_60%,transparent)] blur-2xl" />
            <Scout animal="fox" size={lead} play={play} state="done" className="relative drop-shadow-[0_24px_32px_rgba(4,2,14,0.55)]" />
          </div>
        </div>
        <Note
          className="dxp2-pop absolute bottom-[12px] left-[calc(2%+180px)] z-[2] hidden [--d:0.7s] lg:flex"
          icon={<span className="dx-live-dot" />}
          title="Research Scout · this morning"
          line="Two SDK changes overnight. One affects DAEX."
        />
      </div>
      <div className="relative z-[1] overflow-hidden rounded-[clamp(10px,1.2vw,16px)] shadow-[0_0_0_1px_rgba(255,255,255,0.08),0_60px_120px_-40px_rgba(4,2,14,0.95),0_0_90px_-30px_rgba(124,92,255,0.65)]">
        {/* Desktop: compact height down to the reply's last line so more sits above 900px; phone: complete unclipped sidebar. */}
        <Crop w={2400} h={1499} box={[0, 0, 2400, 910]} phone={[0, 72, 668, 650]}>
          <img
            src="/images/redesign/r4/scout-research.webp"
            srcSet="/images/redesign/r4/scout-research-1x.webp 1200w, /images/redesign/r4/scout-research.webp 2400w"
            sizes="(min-width: 1280px) 1200px, 180vw"
            width={2400}
            height={1499}
            loading="eager"
            decoding="async"
            alt="The Scouts tab in DAEX: Research Scout's reply about what changed in the agent SDKs this morning, with Release, Build and Inbox Scout in the list"
            className="block h-auto w-full"
          />
        </Crop>
      </div>
    </div>
  );
}
