import { useEffect, useId, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { AppleLogo, CaretLeft, CaretRight, Clock, Cpu, HardDrive, LinuxLogo, Memory } from "@phosphor-icons/react";
import { capitalizeCloudPhrase } from "../../../shared/adeCloud";
import { cloudRateCompactCounted, cloudRateText, cloudTierRateNowMilli, cloudTierRatePair, type CloudAdsView } from "../../../shared/cloudAdPriceWords";
import {
  CLOUD_KIND_LABELS,
  cloudKindRuns,
  cloudSizeInKind,
  cloudSizeKinds,
  cloudSizeNoun,
  cloudSizeShortLabel,
  cloudTierFacts,
  cloudTierHoursAt,
  cloudTierUsesHours,
  isCloudTierId,
  type CloudSizeId,
  type CloudSizeKind,
  type CloudTier,
} from "../../../shared/cloudTiers";
import { CLOUD_CREDIT_WORDS, type CloudUnitWords } from "../../../shared/cloudUnitWords";
import { CloudSizeIcon } from "../remoteTargets/cloudBrand";
import { noticeTone } from "../ui/notice/noticeTones";
import "./cloudSizeStepper.css";

/** One more kind beside Standard and Full, with its own facts in place of the steps (the DAEX Cloud Mac). */
export type CloudSizeExtraKind = { label: string; runs: string; rate: string; on: boolean; onPick: () => void; facts: ReactNode };

/** The size last shown of each kind, so switching there and back finds it again. One per picker. */
export type CloudSizesByKind = Map<CloudTier["type"], CloudSizeId>;

/**
 * The one picker of a DAEX Cloud computer's size: its kind (Standard, Full,
 * and a Mac where one is offered), then ◀ ▶ through that kind's sizes, with
 * what the size shown has, runs and costs. The sizes are the ones it is given
 * (the catalog's), so a kind has as many steps as the server offers.
 *
 * The launch shelf's size button, the new-lane dialog,
 * the change-size card and a Scout's computer all use it. Each kind says what
 * it costs from, and the size its kind: a Standard and a Full computer can
 * have the same CPU and memory at very different prices.
 *
 * Two Tab stops: the kinds (a radio group) and the size (a spin button). The
 * arrow keys, Home and End move in each; ◀ ▶ are for a pointer, and leave the
 * focus where it was.
 */
export function CloudSizeStepper({
  tiers,
  value,
  onPick,
  leftMilli,
  words = CLOUD_CREDIT_WORDS,
  priced = null,
  fullPrice = false,
  markId = null,
  markLabel = "Now",
  refusalOf,
  extraKind = null,
  disabled = false,
  byKind,
  compact = false,
}: {
  /** The prompt box uses short family labels and a compact hardware summary. */
  compact?: boolean;
  tiers: readonly CloudTier[];
  /** The size shown. Null (not known yet) shows the first one. */
  value: CloudSizeId | null;
  onPick: (id: CloudSizeId) => void;
  /** The hours left (the plan's and earned ones, `cloudHoursLeftMilli`); null before the account is read, and the line is left out. */
  leftMilli: number | null;
  /** The account's words (`cloudUnitWords`). */
  words?: CloudUnitWords;
  /** Pricing v3 (the account has `pricing`): both prices show. Null shows today's one price. */
  priced?: { view: CloudAdsView | null } | null;
  /** The start pays the full price whatever the ads (for example, a batch): every price and the time left are at it. */
  fullPrice?: boolean;
  /** One size gets a tag: the size the computer has now. */
  markId?: CloudSizeId | null;
  markLabel?: string;
  /** Why the computer being changed can't take a size (`tierChangeRefusal`); null when it can. */
  refusalOf?: (tier: CloudTier) => string | null;
  extraKind?: CloudSizeExtraKind | null;
  disabled?: boolean;
  /** Kept by a caller that outlives the stepper (a popover's button): without it, a closed popover forgets the sizes. */
  byKind?: CloudSizesByKind;
}) {
  const factsId = useId();
  const kinds = cloudSizeKinds(tiers);
  const shown = tiers.find((tier) => tier.id === value) ?? kinds[0]?.sizes[0] ?? null;
  const [ownByKind] = useState<CloudSizesByKind>(() => new Map());
  const last = byKind ?? ownByKind;
  const picked = shown?.id === value ? shown : null;
  useEffect(() => {
    if (picked) last.set(picked.type, picked.id);
  }, [last, picked]);
  if (!shown) return null;
  const extraOn = extraKind?.on === true;
  const steps = kinds.find((kind) => kind.type === shown.type)!.sizes;
  const at = steps.indexOf(shown);

  const pickStep = (index: number) => {
    const next = steps[Math.min(steps.length - 1, Math.max(0, index))]!;
    if (!disabled && next.id !== value) onPick(next.id);
  };
  const pickKind = (index: number) => {
    const kind = kinds[index];
    if (disabled) return;
    if (!kind) return extraKind?.onPick();
    if (!extraOn && kind.type === shown.type) return;
    // A size this computer can change to, where the kind has one.
    const fitting = refusalOf ? kind.sizes.filter((size) => refusalOf(size) == null) : kind.sizes;
    onPick(fitting.find((size) => size.id === last.get(kind.type))?.id
      ?? cloudSizeInKind(fitting.length ? { ...kind, sizes: fitting } : kind, shown).id);
  };

  const view = fullPrice ? null : priced?.view ?? null;
  const kindCards = [
    ...kinds.map((kind) => ({
      key: kind.type as string,
      label: kind.label,
      runs: cloudKindRuns(kind),
      rate: kindRateText(kind, view, words),
      on: !extraOn && kind.type === shown.type,
    })),
    ...(extraKind ? [{ key: "extra", label: extraKind.label, runs: extraKind.runs, rate: extraKind.rate, on: extraOn }] : []),
  ];
  const kindKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const from = kindCards.findIndex((kind) => kind.on);
    const to = keyTarget(event.key, from, kindCards.length, true);
    if (to === null) return;
    event.preventDefault();
    (event.currentTarget.children[to] as HTMLElement | undefined)?.focus();
    pickKind(to);
  };
  const stepKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const to = keyTarget(event.key, at, steps.length, false);
    if (to === null) return;
    event.preventDefault();
    pickStep(to);
  };

  return (
    <div className="adecs" data-compact={compact || undefined}>
      {kindCards.length > 1 ? (
        <div className="adecs-kinds" role="radiogroup" aria-label="Kind of computer" onKeyDown={kindKeys}>
          {kindCards.map((kind, index) => (
            <button
              key={kind.key}
              type="button"
              role="radio"
              aria-checked={kind.on}
              data-cloud-kind={kind.key}
              tabIndex={kind.on ? 0 : -1}
              // Not `disabled`: a pick that saves would take the focus away from under the keys.
              aria-disabled={disabled || undefined}
              onClick={() => pickKind(index)}
            >
              {compact ? (
                <>
                  {kind.key === "extra" ? <AppleLogo size={15} weight="fill" aria-hidden /> : <LinuxLogo size={15} weight="fill" aria-hidden />}
                  <b>{kind.key === "extra" ? kind.label : `Linux ${kind.label}`}</b>
                </>
              ) : (
                <>
                  <b>{kind.label}</b>
                  <span className="adecs-kind-rate kit-num" data-face="ui">{kind.rate}</span>
                  <span>{kind.runs}</span>
                </>
              )}
            </button>
          ))}
        </div>
      ) : null}
      {extraOn ? extraKind.facts : (
        <>
          <div className="adecs-step">
            <StepArrow side="smaller" to={steps[at - 1] ?? null} disabled={disabled} onStep={() => pickStep(at - 1)} />
            <div
              role="spinbutton"
              tabIndex={disabled ? -1 : 0}
              className="adecs-face"
              aria-label={`Size, ${CLOUD_KIND_LABELS[shown.type]}`}
              aria-valuemin={1}
              aria-valuemax={steps.length}
              aria-valuenow={at + 1}
              aria-valuetext={`${cloudSizeNoun(shown)}${shown.id === markId ? `, ${markLabel.toLowerCase()}` : ""}`}
              aria-describedby={factsId}
              aria-disabled={disabled || undefined}
              data-cloud-size-step={shown.id}
              onKeyDown={stepKeys}
            >
              <span className="adecs-face-title">
                <CloudSizeIcon tier={shown.id} size={20} />
                <b>{compact ? cloudSizeShortLabel(shown) : `${CLOUD_KIND_LABELS[shown.type]} · ${shown.cpu} CPU · ${shown.memoryGb} GB`}</b>
                {shown.id === markId ? <span className="kit-tag" data-tone="accent">{markLabel}</span> : null}
              </span>
              {compact ? (
                <CloudHardware cpu={shown.cpu} memoryGb={shown.memoryGb} diskGb={shown.diskMaxGb} />
              ) : (
                <span className="adecs-face-sub">
                  {[isCloudTierId(shown.id) ? shown.label : null, shown.diskMaxGb != null ? `Disk up to ${shown.diskMaxGb} GB` : null].filter(Boolean).join(" · ")}
                </span>
              )}
              {/* Its row stays with one step too, so the arrows keep their place from kind to kind. */}
              <span className="adecs-pips" aria-hidden>
                {steps.length > 1 ? steps.map((step) => <i key={step.id} data-on={step.id === shown.id || undefined} />) : null}
              </span>
            </div>
            <StepArrow side="bigger" to={steps[at + 1] ?? null} disabled={disabled} onStep={() => pickStep(at + 1)} />
          </div>
          <StepFacts
            compact={compact}
            id={factsId}
            tier={shown}
            leftMilli={leftMilli}
            words={words}
            v3={priced != null}
            view={view}
            refusal={refusalOf?.(shown) ?? null}
          />
        </>
      )}
    </div>
  );
}

/** What a kind costs at its cheapest, now: "from 25 credits/h", or "Free, then from 10 credits/h" where its smallest size is free. */
function kindRateText(kind: CloudSizeKind, view: CloudAdsView | null, words: CloudUnitWords): string {
  const rates = kind.sizes.map((size) => cloudTierRateNowMilli(size, view));
  const paid = rates.filter((rate) => rate > 0);
  if (paid.length === 0) return "Free";
  const from = `from ${cloudRateCompactCounted({ fullMilli: Math.min(...paid), adMilli: null }, null, words)}`;
  return paid.length < rates.length ? `Free, then ${from}` : from;
}

/** Where a key moves to in a row of `count`, or null when it isn't one of the row's keys. A radio group goes around at its ends. */
function keyTarget(key: string, at: number, count: number, around: boolean): number | null {
  const step = key === "ArrowRight" || key === "ArrowUp" ? 1 : key === "ArrowLeft" || key === "ArrowDown" ? -1 : 0;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (step === 0) return null;
  // In a radio group Down is the next one, as everywhere.
  if (around) return (at + (key === "ArrowUp" || key === "ArrowDown" ? -step : step) + count) % count;
  return Math.min(count - 1, Math.max(0, at + step));
}

function StepArrow({ side, to, disabled, onStep }: { side: "smaller" | "bigger"; to: CloudTier | null; disabled: boolean; onStep: () => void }) {
  const Icon = side === "smaller" ? CaretLeft : CaretRight;
  const label = to ? `${side === "smaller" ? "Smaller" : "Bigger"}: ${cloudSizeNoun(to)}` : `No ${side} size of this kind`;
  return (
    <button
      type="button"
      className="adecs-arrow"
      tabIndex={-1}
      aria-label={label}
      title={label}
      disabled={disabled || !to}
      data-cloud-size-arrow={side}
      // The focus stays on the size (or where it was): this button can turn off under it.
      onPointerDown={(event: PointerEvent) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onStep}
    >
      <Icon size={14} weight="bold" aria-hidden />
    </button>
  );
}

/** What the size shown costs, how long the hours left last on it, and what it runs. */
function StepFacts({ compact, id, tier, leftMilli, words, v3, view, refusal }: {
  compact: boolean;
  id: string;
  tier: CloudTier;
  leftMilli: number | null;
  words: CloudUnitWords;
  /** Pricing v3 reaches the account. */
  v3: boolean;
  /** Its ads, as they price this start: null where it pays the full price. */
  view: CloudAdsView | null;
  refusal: string | null;
}) {
  const facts = cloudTierFacts(tier, words);
  // The price this start pays now: with ads while they are on, unless it pays the full one.
  const nowMilli = cloudTierRateNowMilli(tier, view);
  const withAds = nowMilli !== tier.multiplierMilli;
  const price = v3 || compact ? cloudRateText(cloudTierRatePair(tier), view, words) : facts.rateLine;
  const left = !cloudTierUsesHours(tier) ? { big: "Unlimited", rest: "hours" }
    : nowMilli <= 0 ? { big: "Unlimited", rest: "with ads" }
    : leftMilli == null ? null
    : { big: cloudTierHoursAt({ multiplierMilli: nowMilli }, leftMilli), rest: withAds ? "left at this size with ads" : "left at this size" };
  return (
    <div id={id} className="adecs-facts">
      {left ? <span className="adecs-left">{compact ? <Clock size={14} aria-hidden /> : null}<b className="kit-num" data-face="ui">{left.big}</b> {compact ? left.big === "Unlimited" ? "" : "left" : left.rest}</span> : null}
      <span className="adecs-price kit-num" data-face="ui">{capitalizeCloudPhrase(price)}</span>
      <span className="adecs-runs">{facts.runs}</span>
      {refusal ? <span style={{ color: noticeTone("warning").text }}>{refusal}</span> : null}
    </div>
  );
}

export function CloudHardware({ cpu, memoryGb, diskGb, mac = false }: {
  cpu: number; memoryGb: number; diskGb?: number | null; mac?: boolean;
}) {
  return (
    <div className="adecs-hardware">
      <span><Cpu aria-hidden />{cpu} CPU</span>
      <span><Memory aria-hidden />{memoryGb} GB RAM</span>
      {diskGb != null ? <span><HardDrive aria-hidden />{mac ? `${diskGb} GB drive` : `${diskGb} GB max disk`}</span> : null}
    </div>
  );
}
