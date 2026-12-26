import { useEffect, useMemo, useRef, useState } from "react";
import { AppleLogo, Cpu } from "@phosphor-icons/react";
import { cloudCatalogOf, cloudHoursShownMilli, type CloudAccountState } from "../../../../shared/adeCloud";
import { cloudKindRuns, cloudOfferedSize, cloudSizeKinds, cloudSizeShortLabel, cloudTierFacts, cloudTierHoursAt, cloudTiers, type CloudSizeId, type CloudTier } from "../../../../shared/cloudTiers";
import { cloudUnitWords } from "../../../../shared/cloudUnitWords";
import { cloudAdsViewOf, cloudPricingOf, cloudRateNumber, cloudTierRatePair, type CloudRatePair } from "../../../../shared/cloudAdPriceWords";
import { CLOUD_MAC_NAME, cloudMacOfferOf, cloudMacRatePair, cloudMacShapeText, cloudMacTimeAt } from "../../../../shared/cloudMac";
import { pickCloudDefaultTier } from "../../../lib/cloudDefaultTier";
import { rootAppStoreApi, useRootAppStore } from "../../../state/appStore";
import { onAccountScopeChange } from "../../../state/accountScopedStorage";
import { cloudMacKind } from "../../cloudLane/CloudMacKindFacts";
import { CloudSizeStepper, type CloudSizesByKind } from "../../cloudLane/CloudSizeStepper";
import { useCloudSizePreview } from "../../cloudLane/useCloudSizePreview";
import { CloudSizeIcon } from "../../remoteTargets/cloudBrand";
import { BRAND } from "../../../../shared/brand";
import "./cloudSizes.css";

type Column = "ad" | "full" | "one";

type Row = {
  key: string;
  label: string;
  specs: string;
  title?: string;
  pair: CloudRatePair;
  unit: "hour" | "minute";
  /** Time left at the price the person pays now ("54 h", "962 min", "Unlimited"). */
  left: string;
  /** New lanes start on it. */
  picked: boolean;
  /** Its mark: a Linux size's fill, the Mac's apple, none for the iPhone. */
  mark: CloudSizeId | "mac" | null;
};

/** Rows under one heading; the Mac and the iPhone need none. */
type Group = { key: string; label: string | null; runs: string | null; rows: Row[] };

/** The sizes last picked here, kept while the page is closed. Another account's are not this one's. */
const sizesByKind: CloudSizesByKind = new Map();
onAccountScopeChange(() => sizesByKind.clear());

/**
 * Settings › DAEX Cloud's "Sizes and prices": the size new lanes start on (an
 * account setting), picked with the size picker every surface uses (a Mac is
 * its third kind while the catalog offers one: the synced "new lanes start on
 * a Mac" setting), then one table with every size under its kind, each price,
 * and how long the credits left last at it. The one home of every rate on the
 * page; the iPhone is listed for an account that has it.
 *
 * A step in the picker only shows a size and its price: its button (or Enter)
 * saves it, Escape goes back.
 *
 * Under Pricing v3 with ads offered, two price columns: the price the person
 * pays now comes first and bright, under a header that says so; the other
 * stays labelled. Turning the ads switch swaps them with a short highlight
 * and a polite announcement, never a silent reorder. Without ads (or without
 * `pricing`), one price column. Every cell is the account's own catalog.
 *
 * Reads only the account in hand: no read, timer or call of its own.
 */
export function CloudSizes({ account }: { account: CloudAccountState }) {
  const catalog = cloudCatalogOf(account);
  const tiers = useMemo(() => cloudTiers(catalog), [catalog]);
  const defaultTier = useRootAppStore((state) => state.cloudDefaultTier);
  const current = cloudOfferedSize(catalog, defaultTier) ?? tiers[0] ?? null;
  const macOffer = cloudMacOfferOf(account);
  const defaultOs = useRootAppStore((state) => state.cloudDefaultOs);
  const onMac = macOffer != null && defaultOs === "mac";
  const preview = useCloudSizePreview({ sizeId: current?.id ?? null, mac: onMac }, (pick) => {
    if (pick.mac !== onMac) rootAppStoreApi.getState().setCloudDefaultOs(pick.mac ? "mac" : "linux");
    if (!pick.mac && pick.sizeId) pickCloudDefaultTier(pick.sizeId);
  });
  const macShown = macOffer != null && preview.shown.mac;
  const shownTier = tiers.find((tier) => tier.id === preview.shown.sizeId) ?? null;
  const nameOf = (mac: boolean, tier: CloudTier | null) => (mac ? "a Mac" : tier ? cloudSizeShortLabel(tier) : "the size it has");
  // No GitHub yet: the time the free credits give once it's connected, never "0 h".
  const leftMilli = cloudHoursShownMilli(account);
  const words = cloudUnitWords(account);
  const view = cloudPricingOf(account) ? cloudAdsViewOf(account) : null;

  const adsLead = view?.available === true && view.on;
  const phone = account.phone?.access === "on" ? catalog.phone ?? null : null;
  const phoneFull = phone?.milliPerMinute ?? (account.phone?.access === "on" ? words.phoneMilliPerMinute : null);
  const rateNow = (pair: CloudRatePair) => (adsLead && pair.adMilli != null ? pair.adMilli : pair.fullMilli);
  const sizeRow = (tier: CloudTier): Row => {
    const pair = cloudTierRatePair(tier);
    return {
      key: tier.id,
      label: cloudSizeShortLabel(tier),
      specs: [`${tier.cpu} CPU`, `${tier.memoryGb} GB memory`, tier.diskMaxGb != null ? `disk up to ${tier.diskMaxGb} GB` : null].filter(Boolean).join(" · "),
      title: `${cloudTierFacts(tier, words).runs}.`,
      pair,
      unit: "hour",
      left: cloudTierHoursAt({ multiplierMilli: rateNow(pair) }, leftMilli),
      picked: !onMac && tier.id === current?.id,
      mark: tier.id,
    };
  };
  const others: Row[] = [];
  if (macOffer) {
    const pair = cloudMacRatePair(macOffer);
    others.push({
      key: "mac",
      label: CLOUD_MAC_NAME,
      specs: `${cloudMacShapeText(macOffer)} · by the minute`,
      title: macOffer.summary,
      pair: { fullMilli: pair.fullMilli, adMilli: view ? pair.adMilli : null },
      unit: "minute",
      // At the price paid now, like every row's time left.
      left: cloudMacTimeAt(macOffer, leftMilli, adsLead ? view : null),
      picked: onMac,
      mark: "mac",
    });
  }
  if (phoneFull != null) {
    const pair: CloudRatePair = { fullMilli: phoneFull, adMilli: view ? phone?.adMilliPerMinute ?? null : null };
    const rate = rateNow(pair);
    others.push({
      key: "iphone",
      label: `${BRAND.CLOUD_NAME} iPhone`,
      specs: "One at a time, from your credits",
      pair,
      unit: "minute",
      left: rate > 0 ? `${Math.floor(Math.max(0, leftMilli) / rate).toLocaleString("en-US")} min` : "Unlimited",
      picked: false,
      mark: null,
    });
  }
  const groups: Group[] = [
    ...cloudSizeKinds(tiers).map((kind): Group => ({ key: kind.type, label: kind.label, runs: cloudKindRuns(kind), rows: kind.sizes.map(sizeRow) })),
    ...(others.length ? [{ key: "others", label: null, runs: null, rows: others }] : []),
  ];
  // Two price columns only where ads are offered and some row's two prices differ.
  const two = view?.available === true && groups.some((group) => group.rows.some((row) => row.pair.adMilli != null && row.pair.adMilli !== row.pair.fullMilli));
  const columns: Column[] = two ? (adsLead ? ["ad", "full"] : ["full", "ad"]) : ["one"];
  const lead = columns[0]!;
  // Before Pricing v3, where Free's Small uses credits until something changes: what makes it unlimited again.
  const smallRated = !view && (tiers.find((tier) => tier.id === "small")?.multiplierMilli ?? 0) > 0;
  const legacySmallNote = !smallRated ? null
    : account.sponsored?.smallNeedsLook ? `Opening a ${BRAND.CLOUD_NAME} chat in the US makes Small unlimited again.`
    : account.sponsored?.smallNeedsCards ? "Sponsored cards make Small unlimited."
    : null;

  // The swap is shown, not silent: a highlight on the new lead column and one polite line.
  const previousLead = useRef(lead);
  const [swapped, setSwapped] = useState<{ lead: Column; at: number } | null>(null);
  useEffect(() => {
    if (previousLead.current === lead) return;
    previousLead.current = lead;
    if (lead !== "one") setSwapped({ lead, at: Date.now() });
  }, [lead]);

  const cell = (row: Row, column: Column) => {
    const milli = column === "ad" ? row.pair.adMilli ?? row.pair.fullMilli : column === "full" ? row.pair.fullMilli : rateNow(row.pair);
    if (milli <= 0) return "Free";
    // The long form, and a short one ("8/h") a narrow page shows instead (CSS picks one). Exact: 2.5 stays 2.5.
    const long = `${words.count(milli / 1000)} ${row.unit === "hour" ? "an hour" : "a minute"}`;
    const short = `${cloudRateNumber(milli, words)}/${row.unit === "hour" ? "h" : "min"}`;
    // CSS hides one of the two (display: none drops it for screen readers too), so they hear the long form here.
    return <><span className="sr-only">{long}</span><span className="adecd-sizetable-long" aria-hidden="true">{long}</span><span className="adecd-sizetable-short" aria-hidden="true">{short}</span></>;
  };
  const head = (column: Column) => (column === "ad" ? "With ads" : column === "full" ? "No ads" : "Price");

  return (
    <section id="cloud-sizes" className="kit-card adecd-card" aria-label="Sizes and prices">
      <header className="kit-card-head">
        <Cpu size={14} />
        Sizes and prices
        {/* Wraps: the only place that says agents start on Linux, so it is never cut. */}
        <span className="adecd-head-note" data-wrap="true">
          {onMac
            ? "New cloud lanes you start begin on a Mac. Agents and automations start on Linux unless they ask for a Mac."
            : "New cloud lanes start on the size you pick; each can change size later. Every size has a desktop screen the agent can use."}
        </span>
      </header>
      <div className="kit-card-body" data-flush="true">
        <div
          className="adecd-sizepick"
          role="group"
          aria-label="New cloud lanes start on"
          onKeyDown={(event) => {
            if (!preview.changed) return;
            const onSize = (event.target as HTMLElement).getAttribute("role") === "spinbutton";
            if (event.key === "Escape") preview.discard();
            else if (event.key === "Enter" && onSize) preview.commit();
            else return;
            // This key was the picker's: Settings itself stays open.
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          <CloudSizeStepper
            byKind={sizesByKind}
            tiers={tiers}
            value={preview.shown.sizeId}
            onPick={(id) => preview.show({ sizeId: id, mac: false })}
            markId={onMac ? null : current?.id ?? null}
            markLabel="Default"
            leftMilli={leftMilli}
            words={words}
            priced={view ? { view } : null}
            extraKind={macOffer ? cloudMacKind({
              offer: macOffer,
              on: macShown,
              onPick: () => preview.show({ ...preview.shown, mac: true }),
              leftMilli,
              words,
              view,
            }) : null}
          />
          <div className="adecd-sizepick-save">
            {preview.changed ? (
              <>
                <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" onClick={preview.discard}>Keep {nameOf(onMac, current)}</button>
                <button type="button" className="kit-btn kit-btn-primary" data-size="sm" onClick={preview.commit}>Start new lanes on {nameOf(macShown, shownTier)}</button>
              </>
            ) : (
              <span>New cloud lanes start on {nameOf(onMac, current)}.</span>
            )}
          </div>
        </div>
        <table className="adecd-sizetable" data-two={two || undefined} data-swap={swapped ? swapped.lead : undefined} key={swapped?.at ?? 0}>
          <thead>
            <tr>
              <th scope="col">Size</th>
              {columns.map((column) => (
                <th key={column} scope="col" className="adecd-sizetable-num" data-lead={column === lead && two ? "" : undefined}>
                  {head(column)}
                  {two && column === lead ? <span className="kit-tag adecd-sizetable-now" data-tone="accent">You pay</span> : null}
                </th>
              ))}
              <th scope="col" className="adecd-sizetable-num">Left at this size</th>
            </tr>
          </thead>
          {groups.map((group) => (
            <tbody key={group.key}>
              {group.label ? (
                <tr className="adecd-sizetable-kind">
                  <th scope="rowgroup" colSpan={columns.length + 2}><b>{group.label}</b>{group.runs}</th>
                </tr>
              ) : null}
              {group.rows.map((row) => (
                <tr key={row.key} data-picked={row.picked || undefined} title={row.title}>
                  <th scope="row">
                    <span className="adecd-sizetable-name">
                      {row.mark === "mac" ? <AppleLogo size={15} weight="fill" className="adecd-mac-mark" aria-hidden />
                        : row.mark ? <CloudSizeIcon tier={row.mark} size={16} /> : null}
                      <b>{row.label}</b>
                      {row.picked ? <span className="kit-tag" data-tone="accent">Default</span> : null}
                    </span>
                    <span className="adecd-sizetable-specs">{row.specs}</span>
                  </th>
                  {columns.map((column) => (
                    <td key={column} className="adecd-sizetable-num kit-num" data-face="ui" data-lead={column === lead && two ? "" : undefined}>{cell(row, column)}</td>
                  ))}
                  <td className="adecd-sizetable-num kit-num" data-face="ui">{row.left}</td>
                </tr>
              ))}
            </tbody>
          ))}
        </table>
        {legacySmallNote ? <p className="adecd-sizetable-note">{legacySmallNote}</p> : null}
        <p className="sr-only" aria-live="polite">
          {swapped ? (swapped.lead === "ad" ? "Ads are on: the with-ads prices come first." : "Ads are off: the no-ads prices come first.") : ""}
        </p>
      </div>
    </section>
  );
}
