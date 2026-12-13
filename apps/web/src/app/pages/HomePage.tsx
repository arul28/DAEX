import { useDocumentTitle } from "../../lib/useDocumentTitle";
import { DuskHero } from "../../components/dx/DuskHero";
import { MachinesSheet } from "../../components/dx/HubDiagram";
import { CloudShowcase } from "../../components/dx/CloudShowcase";
import { IosScroller } from "../../components/dx/IosScroller";
import { ScoutsShowcase } from "../../components/dx/ScoutsShowcase";
import { PrsShowcase } from "../../components/dx/PrsShowcase";
import { FeatureWall } from "../../components/home/FeatureWall";
import { HomePricingStrip } from "../../components/dx/HomePricingStrip";
import { FinalCta } from "../../components/dx/FinalCta";
import { BRAND } from "../../../../desktop/src/shared/brand";

export const HOME_TITLE = `${BRAND.NAME} — Every coding agent. Every machine.`;

/**
 * A rise through the dusk into the live app, then sheets set in the dusk
 * frame, paper and violet-charcoal in turn: your machines (with what syncs
 * and every agent), cloud computers, iPhone apps without a Mac, Scouts, pull
 * requests with everything else, pricing & trust strip, and the close.
 */
export function HomePage() {
  useDocumentTitle(HOME_TITLE);
  return (
    <div className="overflow-x-clip pb-[clamp(6px,0.9vw,14px)]">
      <DuskHero />
      <MachinesSheet />
      <CloudShowcase />
      <IosScroller />
      <ScoutsShowcase />
      <FeatureWall lead={<PrsShowcase />} />
      <HomePricingStrip />
      <FinalCta crew />
    </div>
  );
}
