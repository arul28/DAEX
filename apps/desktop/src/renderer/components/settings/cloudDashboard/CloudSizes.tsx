import { useEffect, useMemo, useRef, useState } from "react";
import { AppleLogo, CaretRight, Clock, Coins, Cpu, Desktop, HardDrive, Lightning, LinuxLogo, Memory, Moon, DeviceMobile, Timer } from "@phosphor-icons/react";
import { cloudCatalogOf, cloudHoursShownMilli, type CloudAccountState } from "../../../../shared/adeCloud";
import { CLOUD_KIND_LABELS, cloudKindRuns, cloudOfferedSize, cloudSizeKinds, cloudSizeInKind, cloudSizeShortLabel, cloudTierFacts, cloudTierHoursAt, cloudTiers, isCloudTierId, type CloudSizeId, type CloudTier } from "../../../../shared/cloudTiers";
import { cloudUnitWords } from "../../../../shared/cloudUnitWords";
import { cloudAdsViewOf, cloudPricingOf, cloudRateCompactCounted, cloudRateNumber, cloudTierRatePair, type CloudRatePair } from "../../../../shared/cloudAdPriceWords";
import { CLOUD_MAC_NAME, CLOUD_MAC_START_WORDS, cloudMacOfferOf, cloudMacRatePair, cloudMacShapeText, cloudMacTimeAt } from "../../../../shared/cloudMac";
import { pickCloudDefaultTier } from "../../../lib/cloudDefaultTier";
import { rootAppStoreApi, useRootAppStore } from "../../../state/appStore";
import { onAccountScopeChange } from "../../../state/accountScopedStorage";
import type { CloudSizesByKind } from "../../cloudLane/CloudSizeStepper";
import { CloudArt } from "../art/CloudArt";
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
  /** Its mark: a Linux size's fill, the Mac's apple, a phone for the iPhone. */
  mark: CloudSizeId | "mac" | null;
};

/** Rows under one heading; the Mac and the iPhone need none. */
type Group = { key: string; label: string | null; rows: Row[] };

/** One of the catalog's choices: Linux Standard, Linux Full, or the Mac where it is offered. */
type Family = { key: string; os: "linux" | "mac"; label: string; runs: string; from: string; on: boolean; show: () => void };

/** "Linux Standard · Medium", "Linux Full 16 GB": a size with its family, away from the family's card. */
const sizeName = (tier: CloudTier) => (isCloudTierId(tier.id) ? `Linux ${CLOUD_KIND_LABELS[tier.type]} · ${tier.label}` : `Linux ${cloudSizeShortLabel(tier)}`);

// As in CloudSizeStepper, returning to a kind restores the last size viewed.
const sizesByKind: CloudSizesByKind = new Map();
onAccountScopeChange(() => sizesByKind.clear());

/**
 * The computers a new cloud lane can start on: a family, then its
 * configurations at the price paid now. Looking changes nothing; only "Set as
 * default" saves. Every price side by side, the iPhone's too, waits in
 * "Compare all configurations".
 *
 * There, under Pricing v3 with ads offered, two price columns: the price the person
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
  // The account can lose an offer while its preview is open.
  const unavailable = preview.shown.mac ? !macOffer : !shownTier;
  const { discard } = preview;
  useEffect(() => {
    if (unavailable && preview.changed) discard();
  }, [unavailable, preview.changed, discard]);
  const nameOf = (mac: boolean, tier: CloudTier | null) => (mac ? "Mac" : tier ? sizeName(tier) : null);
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
  const kinds = cloudSizeKinds(tiers);
  const activeKind = kinds.find((kind) => kind.type === shownTier?.type);
  useEffect(() => {
    if (shownTier) sizesByKind.set(shownTier.type, shownTier.id);
  }, [shownTier]);
  // The price now, and whether it is the one with ads.
  const withAds = (pair: CloudRatePair) => rateNow(pair) !== pair.fullMilli;
  /** "From 25 credits/h", or "Free, then from 10 credits/h" where the smallest size is free. */
  const startingRate = (sizes: readonly CloudTier[]) => {
    const pairs = sizes.map(cloudTierRatePair);
    const paid = pairs.map(rateNow).filter((rate) => rate > 0);
    const ads = pairs.some(withAds) ? " with ads" : "";
    if (!paid.length) return `Free${ads}`;
    const from = `${paid.length < pairs.length ? "Free, then from" : "From"} ${cloudRateCompactCounted({ fullMilli: Math.min(...paid), adMilli: null }, null, words)}${ads}`;
    return from;
  };
  const macRow = others.find((row) => row.key === "mac") ?? null;
  const families: Family[] = kinds.map((kind) => ({
    key: kind.type,
    os: "linux",
    label: `Linux ${kind.label}`,
    runs: cloudKindRuns(kind),
    from: startingRate(kind.sizes),
    on: !macShown && activeKind === kind,
    show: () => {
      const remembered = kind.sizes.find((size) => size.id === sizesByKind.get(kind.type));
      preview.show({ sizeId: (remembered ?? cloudSizeInKind(kind, shownTier)).id, mac: false });
    },
  }));
  if (macOffer && macRow) {
    families.push({
      key: "mac",
      os: "mac",
      label: "Mac",
      runs: "Xcode and the iOS Simulator",
      from: `${cloudRateCompactCounted({ fullMilli: rateNow(macRow.pair), adMilli: null }, null, words, "minute")}${withAds(macRow.pair) ? " with ads" : ""}`,
      on: macShown,
      show: () => preview.show({ ...preview.shown, mac: true }),
    });
  }
  // Saving or dropping a choice removes the button that did it: the focus goes to the family then shown.
  const shownFamily = useRef<HTMLButtonElement | null>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    shownFamily.current?.focus({ preventScroll: true });
  });
  const settle = (end: () => void) => {
    refocus.current = true;
    end();
  };
  const groups: Group[] = [
    ...kinds.map((kind): Group => ({ key: kind.type, label: `Linux ${kind.label}`, rows: kind.sizes.map(sizeRow) })),
    ...(others.length ? [{ key: "others", label: null, rows: others }] : []),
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

  // The swap is shown, not silent: one polite line, and in the table a highlight on the new lead column.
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

  const defaultName = nameOf(onMac, current);

  return (
    <section id="cloud-sizes" className="kit-card adecd-card" aria-label="Available computers">
      <header className="kit-card-head">
        <Desktop size={14} />
        Available computers
        <span className="adecd-head-note" data-wrap="true">Each includes a desktop the agent can use.</span>
      </header>
      <div className="kit-card-body" data-flush="true">
        <div
          className="adecd-sizepick"
          role="group"
          aria-label="Browse computers for new cloud lanes"
          onKeyDown={(event) => {
            if (!preview.changed) return;
            if (event.key !== "Escape") return;
            settle(preview.discard);
            // This key was the picker's: Settings itself stays open.
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          <div className="adecd-kinds" role="group" aria-label="Computer">
            {families.map((family) => (
              <button type="button" className="adecd-kind" key={family.key} ref={family.on ? shownFamily : undefined} aria-pressed={family.on} onClick={family.show}>
                <span className="adecd-kind-art" aria-hidden="true"><CloudArt width={66} on os={family.os} /></span>
                <span className="adecd-kind-text">
                  <b>{family.label}</b>
                  <span>{family.runs}</span>
                  <span className="adecd-kind-rate kit-num" data-face="ui">{family.from}</span>
                </span>

              </button>
            ))}
          </div>
          <div className="adecd-configs" role="group" aria-label={macShown ? "Mac configuration" : `Linux ${activeKind?.label} configurations`}>
            <div className="adecd-config-grid adecd-config-labels" aria-hidden>
              <span>Size</span>
              <span><Cpu />CPU</span>
              <span><Memory />Memory</span>
              <span><HardDrive />{macShown ? "Drive" : "Max disk"}</span>
              <span><Coins />Rate</span>
              <span><Clock />Time left</span>
            </div>
            {macShown && macOffer && macRow ? (
              <>
                <div className="adecd-config-grid adecd-config">
                  <ConfigFacts row={macRow} shape={macOffer} disk={macOffer.driveGb} price={cloudRateCompactCounted(macRow.pair, view, words, "minute")} />
                </div>
                <div className="adecd-mac-life">
                  <span><Moon />Stops after {macOffer.stopAfterIdleMinutes} min idle</span>
                  <span><HardDrive />Only the drive is saved</span>
                  <span><Timer />Restarts {CLOUD_MAC_START_WORDS}</span>
                </div>
                <details className="adecd-mac-more">
                  <summary>How Cloud Macs work</summary>
                  <p>{macOffer.keeps}</p>
                  <p>Your next message starts a new Mac with the same drive. Waiting for a Mac is free.</p>
                  <p>Agents and automations start on Linux unless they ask for a Mac.</p>
                </details>
              </>
            ) : activeKind?.sizes.map((tier) => {
              const row = sizeRow(tier);
              const on = tier.id === shownTier?.id;
              return (
                <button type="button" className="adecd-config-grid adecd-config" key={tier.id} data-on={on || undefined} aria-pressed={on}
                  onClick={() => preview.show({ sizeId: tier.id, mac: false })}>
                  <ConfigFacts row={row} shape={tier} disk={tier.diskMaxGb} price={cloudRateCompactCounted(row.pair, view, words)} />
                </button>
              );
            })}
            {!macShown && shownTier ? (
              <div className="adecd-config-use"><Lightning weight="fill" />{cloudTierFacts(shownTier, words).runs}</div>
            ) : null}
            {!macShown && legacySmallNote && activeKind?.type === "default" ? <p className="adecd-config-note">{legacySmallNote}</p> : null}
          </div>
          <div className="adecd-sizepick-save">
            {defaultName ? <span role="status">New cloud lanes start on <b>{defaultName}</b>.</span> : null}
            {preview.changed && !unavailable ? (
              <span className="adecd-sizepick-actions">
                <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" onClick={() => settle(preview.discard)}>Cancel</button>
                <button type="button" className="kit-btn kit-btn-primary" data-size="sm" onClick={() => settle(preview.commit)}>
                  Set as default<span className="sr-only">: {nameOf(macShown, shownTier)}</span>
                </button>
              </span>
            ) : null}
          </div>
        </div>
        <details className="adecd-compare">
          <summary><CaretRight size={11} weight="bold" aria-hidden />Compare all configurations</summary>
          <table className="adecd-sizetable" data-two={two || undefined} data-swap={swapped ? swapped.lead : undefined} key={swapped?.at ?? 0}>
            <thead>
              <tr>
                <th scope="col">Computer</th>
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
                    <th scope="rowgroup" colSpan={columns.length + 2}><LinuxLogo size={13} weight="fill" aria-hidden /><b>{group.label}</b></th>
                  </tr>
                ) : null}
                {group.rows.map((row) => (
                  <tr key={row.key} data-picked={row.picked || undefined} title={row.title}>
                    <th scope="row">
                      <span className="adecd-sizetable-name">
                        {row.mark === "mac" ? <AppleLogo size={15} weight="fill" className="adecd-mac-mark" aria-hidden />
                          : row.mark ? <CloudSizeIcon tier={row.mark} size={16} /> : <DeviceMobile size={16} weight="duotone" aria-hidden />}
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
        </details>
        <p className="sr-only" aria-live="polite">
          {swapped ? (swapped.lead === "ad" ? "Ads are on: prices are with ads." : "Ads are off: prices are with no ads.") : ""}
        </p>
      </div>
    </section>
  );
}

function ConfigFacts({ row, shape, disk, price }: {
  row: Row;
  shape: { cpu: number; memoryGb: number };
  disk?: number | null;
  price: string;
}) {
  const mac = row.mark === "mac";
  return (
    <>
      <span className="adecd-config-name">
        {row.mark === "mac" ? <AppleLogo size={17} weight="fill" aria-hidden /> : row.mark ? <CloudSizeIcon tier={row.mark} size={18} /> : null}
        <b>{mac ? "Mac" : row.label}</b>
        {row.picked ? <span className="kit-tag" data-tone="accent">Default</span> : null}
      </span>
      <span><Cpu aria-hidden />{shape.cpu}<span className="adecd-narrow-unit">CPU</span></span>
      <span><Memory aria-hidden />{shape.memoryGb} GB<span className="adecd-narrow-unit">RAM</span></span>
      <span><HardDrive aria-hidden />{disk == null ? "—" : `${disk} GB`}<span className="adecd-narrow-unit">{mac ? "drive" : "max disk"}</span></span>
      <span className="adecd-config-rate">{price}</span>
      <span><Clock aria-hidden />{row.left}{row.left !== "Unlimited" ? <span className="adecd-narrow-unit">left</span> : null}</span>
    </>
  );
}
