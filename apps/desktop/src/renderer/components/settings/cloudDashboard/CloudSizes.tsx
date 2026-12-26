import { useEffect, useMemo, useRef, useState } from "react";
import { AppleLogo, Cpu, DeviceMobile } from "@phosphor-icons/react";
import { cloudCatalogOf, cloudHoursShownMilli, type CloudAccountState } from "../../../../shared/adeCloud";
import { cloudOfferedSize, cloudSizeKinds, cloudSizeShortLabel, cloudTierFacts, cloudTierHoursAt, cloudTiers, type CloudSizeId, type CloudTier } from "../../../../shared/cloudTiers";
import { cloudUnitWords } from "../../../../shared/cloudUnitWords";
import { cloudAdsViewOf, cloudPricingOf, cloudRateNumber, cloudTierRatePair, type CloudRatePair } from "../../../../shared/cloudAdPriceWords";
import { CLOUD_MAC_NAME, cloudMacOfferOf, cloudMacRatePair, cloudMacTimeAt } from "../../../../shared/cloudMac";
import { pickCloudDefaultTier } from "../../../lib/cloudDefaultTier";
import { rootAppStoreApi, useRootAppStore } from "../../../state/appStore";
import { onAccountScopeChange } from "../../../state/accountScopedStorage";
import { cloudMacKind } from "../../cloudLane/CloudMacKindFacts";
import { CloudSizeStepper, type CloudSizesByKind } from "../../cloudLane/CloudSizeStepper";
import { useCloudSizePreview } from "../../cloudLane/useCloudSizePreview";
import { CloudSizeIcon } from "../../remoteTargets/cloudBrand";
import { BRAND } from "../../../../shared/brand";
import { CardFold, useCardFold } from "./CardFold";
import "./cloudSizes.css";

type Column = "ad" | "full" | "one";

type Row = {
  key: string;
  label: string;
  /** CPU, memory and disk, a column each; or one line in their place (the iPhone). */
  shape: { cpu: number; memoryGb: number; diskGb: number | null } | string;
  title?: string;
  pair: CloudRatePair;
  unit: "hour" | "minute";
  /** Time left at the price the person pays now ("54 h", "962 min", "Unlimited"). */
  left: string;
  /** New lanes start on it. */
  picked: boolean;
  /** Its mark: a Linux size's fill, the Mac's apple, the iPhone's phone. */
  mark: CloudSizeId | "mac" | "iphone";
};

/** Rows under one heading. */
type Group = { key: string; label: string; rows: Row[] };

/** The sizes last picked here, kept while the page is closed. Another account's are not this one's. */
const sizesByKind: CloudSizesByKind = new Map();
onAccountScopeChange(() => sizesByKind.clear());

const TABLE_ID = "cloud-sizes-table";

/**
 * Settings › DAEX Cloud's "Sizes and prices": the size new lanes start on (an
 * account setting), picked with the size picker every surface uses (a Mac is
 * its third kind while the catalog offers one: the synced "new lanes start on
 * a Mac" setting). The kinds are on the left, the size and its price on the
 * right. Every size with its price is one click away (`SizeTable`).
 *
 * A step in the picker only shows a size and its price: its button (or Enter)
 * saves it, Escape goes back.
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
  const [open, setOpen] = useCardFold("sizes", false);

  return (
    <section id="cloud-sizes" className="kit-card adecd-card" aria-label="Sizes and prices">
      <header className="kit-card-head">
        <Cpu size={14} />
        Sizes and prices
        <CardFold open={open} onToggle={() => setOpen(!open)} controls={TABLE_ID} more="All sizes and prices" less="Hide all sizes" />
      </header>
      <div className="kit-card-body">
        {/* The only place that says agents start on Linux. */}
        <p className="adecd-line">
          {onMac
            ? "New cloud lanes you start begin on a Mac. Agents and automations start on Linux unless they ask for a Mac."
            : "New cloud lanes start on the size you pick. Each can change size later."}
        </p>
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
            named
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
                <button type="button" className="kit-btn kit-btn-primary" data-size="sm" onClick={preview.commit}>Start new lanes on {nameOf(macShown, shownTier)}</button>
                <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" onClick={preview.discard}>Keep {nameOf(onMac, current)}</button>
              </>
            ) : null}
          </div>
        </div>
      </div>
      {open ? <SizeTable account={account} tiers={tiers} pickedId={onMac ? "mac" : current?.id ?? null} /> : null}
    </section>
  );
}

/**
 * One table with every size under its kind, each price, and how long the
 * credits left last at it: the one home of every rate on the page. The iPhone
 * is listed for an account that has it.
 *
 * Under Pricing v3 with ads offered, two price columns: the price the person
 * pays now comes first and bright, under a header that says so; the other
 * stays labelled. Turning the ads switch swaps them with a short highlight
 * and a polite announcement, never a silent reorder. Without ads (or without
 * `pricing`), one price column. Every cell is the account's own catalog.
 */
function SizeTable({ account, tiers, pickedId }: {
  account: CloudAccountState;
  tiers: readonly CloudTier[];
  /** What new lanes start on. */
  pickedId: CloudSizeId | "mac" | null;
}) {
  const catalog = cloudCatalogOf(account);
  const macOffer = cloudMacOfferOf(account);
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
      shape: { cpu: tier.cpu, memoryGb: tier.memoryGb, diskGb: tier.diskMaxGb ?? null },
      title: `${cloudTierFacts(tier, words).runs}.`,
      pair,
      unit: "hour",
      left: cloudTierHoursAt({ multiplierMilli: rateNow(pair) }, leftMilli),
      picked: pickedId === tier.id,
      mark: tier.id,
    };
  };
  const others: Row[] = [];
  if (macOffer) {
    const pair = cloudMacRatePair(macOffer);
    others.push({
      key: "mac",
      label: CLOUD_MAC_NAME,
      shape: { cpu: macOffer.cpu, memoryGb: macOffer.memoryGb, diskGb: macOffer.driveGb },
      title: macOffer.summary,
      pair: { fullMilli: pair.fullMilli, adMilli: view ? pair.adMilli : null },
      unit: "minute",
      // At the price paid now, like every row's time left.
      left: cloudMacTimeAt(macOffer, leftMilli, adsLead ? view : null),
      picked: pickedId === "mac",
      mark: "mac",
    });
  }
  if (phoneFull != null) {
    const pair: CloudRatePair = { fullMilli: phoneFull, adMilli: view ? phone?.adMilliPerMinute ?? null : null };
    const rate = rateNow(pair);
    others.push({
      key: "iphone",
      label: `${BRAND.CLOUD_NAME} iPhone`,
      shape: "One at a time",
      pair,
      unit: "minute",
      left: rate > 0 ? `${Math.floor(Math.max(0, leftMilli) / rate).toLocaleString("en-US")} min` : "Unlimited",
      picked: false,
      mark: "iphone",
    });
  }
  const groups: Group[] = [
    ...cloudSizeKinds(tiers).map((kind): Group => ({ key: kind.type, label: kind.label, rows: kind.sizes.map(sizeRow) })),
    ...(others.length ? [{ key: "apple", label: "Apple", rows: others }] : []),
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
  // On a narrow page the three shape columns go, and this line under the name says the same.
  const shapeLine = ({ shape }: Row) => (typeof shape === "string" ? shape
    : [`${shape.cpu} CPU`, `${shape.memoryGb} GB`, shape.diskGb != null ? `${shape.diskGb} GB disk` : null].filter(Boolean).join(", "));

  return (
    <div id={TABLE_ID} className="kit-card-body adecd-sizetable-box" data-flush="true">
      <table className="adecd-sizetable" data-two={two || undefined} data-swap={swapped ? swapped.lead : undefined} key={swapped?.at ?? 0}>
        <thead>
          <tr>
            <th scope="col" className="adecd-sizetable-first">Size</th>
            <th scope="col" className="adecd-sizetable-num adecd-sizetable-shape">CPU</th>
            <th scope="col" className="adecd-sizetable-num adecd-sizetable-shape">Memory</th>
            <th scope="col" className="adecd-sizetable-num adecd-sizetable-shape">Disk up to</th>
            {columns.map((column) => (
              <th key={column} scope="col" className="adecd-sizetable-num" data-lead={column === lead && two ? "" : undefined}>
                {head(column)}
                {two && column === lead ? <span className="kit-tag adecd-sizetable-now" data-tone="accent">You pay</span> : null}
              </th>
            ))}
            <th scope="col" className="adecd-sizetable-num">Time left</th>
          </tr>
        </thead>
        {groups.map((group) => (
          <tbody key={group.key}>
            <tr className="adecd-sizetable-kind">
              <th scope="rowgroup" colSpan={columns.length + 5}>{group.label}</th>
            </tr>
            {group.rows.map((row) => (
              <tr key={row.key} title={row.title}>
                <th scope="row">
                  <span className="adecd-sizetable-name">
                    {row.mark === "mac" ? <AppleLogo size={16} weight="fill" className="adecd-mac-mark" aria-hidden />
                      : row.mark === "iphone" ? <DeviceMobile size={16} className="adecd-mac-mark" aria-hidden />
                      : <CloudSizeIcon tier={row.mark} size={16} />}
                    <b>{row.label}</b>
                    {row.picked ? <span className="kit-tag" data-tone="accent">Default</span> : null}
                  </span>
                  <span className="adecd-sizetable-specs">{shapeLine(row)}</span>
                </th>
                {typeof row.shape === "string" ? (
                  <td className="adecd-sizetable-num adecd-sizetable-shape" colSpan={3}>{row.shape}</td>
                ) : (
                  <>
                    <td className="adecd-sizetable-num adecd-sizetable-shape">{row.shape.cpu}</td>
                    <td className="adecd-sizetable-num adecd-sizetable-shape">{row.shape.memoryGb} GB</td>
                    <td className="adecd-sizetable-num adecd-sizetable-shape">{row.shape.diskGb != null ? `${row.shape.diskGb} GB` : ""}</td>
                  </>
                )}
                {columns.map((column) => (
                  <td key={column} className="adecd-sizetable-num" data-lead={column === lead ? "" : undefined}>{cell(row, column)}</td>
                ))}
                <td className="adecd-sizetable-num">{row.left}</td>
              </tr>
            ))}
          </tbody>
        ))}
      </table>
      <p className="adecd-sizetable-note">Every size has a desktop screen the agent can use.{legacySmallNote ? ` ${legacySmallNote}` : ""}</p>
      <p className="sr-only" aria-live="polite">
        {swapped ? (swapped.lead === "ad" ? "Ads are on: the with-ads prices come first." : "Ads are off: the no-ads prices come first.") : ""}
      </p>
    </div>
  );
}
