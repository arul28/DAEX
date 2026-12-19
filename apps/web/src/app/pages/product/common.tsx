import { Link } from "react-router-dom";
import { MARKETING_CTA_LABELS, MARKETING_CTA_POSITIONS, MARKETING_FEATURES } from "../../../lib/marketingAnalytics";
import { usePhone } from "../../../lib/usePlatform";
import { CloudSignupButton, DownloadButton, OpenWebButton, START_FREE_LABEL, useAdVisitor } from "../../../components/dx/ctas";
import { ProductFinal } from "./kit";

/** Every product page records its buttons at this position. */
export const POS = MARKETING_CTA_POSITIONS.PRODUCT_PAGE;

/** Where the real captures live. */
export const R4 = "/images/redesign/r4";
export const WALL = "/images/home/wall";
export const TOOLS = "/images/home/tools";
export const CAP = "/images/redesign/cap";
export const PRODUCT = "/images/redesign/product";
export const PHONE = "/images/redesign/phone";

/** Download for this computer, then the web app. An ad visitor gets the sign-up first, then Download (omitted on Android where DownloadButton links to the same sign-up). */
export function DownloadCtas() {
  const adVisitor = useAdVisitor();
  const phone = usePhone();
  if (adVisitor) {
    return (
      <>
        <CloudSignupButton position={POS} label={START_FREE_LABEL} />
        {phone !== "android" && <DownloadButton position={POS} tone="ink" className="dx-btn-glass" />}
      </>
    );
  }
  return (
    <>
      <DownloadButton position={POS} />
      <OpenWebButton position={POS} tone="glass" />
    </>
  );
}

/** The plans, as a glass button beside a primary. */
export function PricingButton() {
  return (
    <Link
      to="/pricing"
      data-ade-analytics-feature={MARKETING_FEATURES.VIEW_PRICING}
      data-ade-analytics-cta={MARKETING_CTA_LABELS.VIEW_PRICING}
      data-ade-analytics-position={POS}
      className="dx-btn dx-btn-glass"
    >
      Pricing
    </Link>
  );
}

/** A free cloud computer, then the plans. */
export function CloudCtas() {
  return (
    <>
      <CloudSignupButton position={POS} label="Get a free cloud computer" />
      <PricingButton />
    </>
  );
}

/** The one text link a final band may have: a free cloud computer. */
export function CloudLink() {
  return <CloudSignupButton position={POS} tone="link" label="Get a free cloud computer" className="text-[color:var(--dx-lilac)] hover:text-white" />;
}

/** The close of a page about the desktop app: download, the web app, and a free cloud computer. */
export function DownloadFinal({ title }: { title: [string, string] }) {
  const adVisitor = useAdVisitor();
  const phone = usePhone();
  if (adVisitor) {
    return (
      <ProductFinal
        title={title}
        primary={<CloudSignupButton position={POS} label={START_FREE_LABEL} />}
        secondary={phone !== "android" ? <DownloadButton position={POS} tone="ink" className="dx-btn-glass" /> : undefined}
      />
    );
  }
  return <ProductFinal title={title} primary={<DownloadButton position={POS} />} secondary={<OpenWebButton position={POS} tone="glass" />} link={<CloudLink />} />;
}

/** The close of a page about DAEX Cloud: a free cloud computer, then the plans. */
export function CloudFinal({ title }: { title: [string, string] }) {
  return <ProductFinal title={title} primary={<CloudSignupButton position={POS} label="Get a free cloud computer" />} secondary={<PricingButton />} />;
}
