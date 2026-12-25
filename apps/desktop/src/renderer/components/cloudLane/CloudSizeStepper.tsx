import { useId, useRef, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { CaretLeft, CaretRight } from "@phosphor-icons/react";
import { capitalizeCloudPhrase } from "../../../shared/adeCloud";
import { cloudRateText, cloudTierRateNowMilli, cloudTierRatePair, type CloudAdsView } from "../../../shared/cloudAdPriceWords";
import {
  CLOUD_KIND_LABELS,
  CLOUD_KIND_RUNS,
  cloudSizeInKind,
  cloudSizeKinds,
  cloudSizeNoun,
  cloudTierFacts,
  cloudTierHoldsDisk,
  cloudTierHoursAt,
  cloudTierUsesHours,
  isCloudTierId,
  type CloudSizeId,
  type CloudTier,
  type CloudTierShape,
} from "../../../shared/cloudTiers";
import { CLOUD_CREDIT_WORDS, type CloudUnitWords } from "../../../shared/cloudUnitWords";
import { CloudSizeIcon } from "../remoteTargets/cloudBrand";
import { noticeTone } from "../ui/notice/noticeTones";
import "./cloudSizeStepper.css";

/** One more kind beside Standard and Full, with its own facts in place of the steps (the DAEX Cloud Mac). */
export type CloudSizeExtraKind = { label: string; runs: string; on: boolean; onPick: () => void; facts: ReactNode };

/**
 * The one picker of a DAEX Cloud computer's size: its kind (Standard, Full,
 * and a Mac where one is offered), then ◀ ▶ through that kind's sizes, with
 * what the size shown has, runs and costs. The sizes are the ones it is given
 * (the catalog's), so a kind has as many steps as the server offers.
 *
 * The launch shelf's size button, the new-lane dialog, Settings › DAEX Cloud,
 * the change-size card and a Scout's computer all use it.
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
  currentDiskGb = null,
  currentShape = null,
  extraKind = null,
  disabled = false,
}: {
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
  /** The start pays the full price whatever the ads (a CLI session): time left counts at it. */
  fullPrice?: boolean;
  /** One size gets a tag: the size the computer has now. */
  markId?: CloudSizeId | null;
  markLabel?: string;
  /** The disk of the computer being resized. A disk never shrinks, so a size whose cap is below it says it can't take it. */
  currentDiskGb?: number | null;
  /** That computer's kind and shape now, so grandfathered disks stay allowed on matching sizes (`cloudTierHoldsDisk`). */
  currentShape?: CloudTierShape | null;
  extraKind?: CloudSizeExtraKind | null;
  disabled?: boolean;
}) {
  const factsId = useId();
  const kinds = cloudSizeKinds(tiers);
  const shown = tiers.find((tier) => tier.id === value) ?? kinds[0]?.sizes[0] ?? null;
  // The size last shown of each kind: switching there and back finds it again.
  const last = useRef(new Map<CloudTier["type"], CloudSizeId>());
  if (shown) last.current.set(shown.type, shown.id);
  if (!shown) return null;
  const extraOn = extraKind?.on === true;
  const steps = kinds.find((kind) => kind.type === shown.type)!.sizes;
  const at = steps.indexOf(shown);
  const holds = (tier: CloudTier) => cloudTierHoldsDisk(tier, currentDiskGb, currentShape);

  const pickStep = (index: number) => {
    const next = steps[Math.min(steps.length - 1, Math.max(0, index))]!;
    if (!disabled && next.id !== value) onPick(next.id);
  };
  const pickKind = (index: number) => {
    const kind = kinds[index];
    if (disabled) return;
    if (!kind) return extraKind?.onPick();
    if (!extraOn && kind.type === shown.type) return;
    // A size that takes this computer's disk, where the kind has one.
    const fitting = kind.sizes.filter(holds);
    onPick(kind.sizes.find((size) => size.id === last.current.get(kind.type))?.id
      ?? cloudSizeInKind(fitting.length ? { ...kind, sizes: fitting } : kind, shown).id);
  };

  const kindCards = [
    ...kinds.map((kind) => ({ key: kind.type as string, label: kind.label, runs: CLOUD_KIND_RUNS[kind.type], on: !extraOn && kind.type === shown.type })),
    ...(extraKind ? [{ key: "extra", label: extraKind.label, runs: extraKind.runs, on: extraOn }] : []),
  ];
  const kindKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    const from = kindCards.findIndex((kind) => kind.on);
    const to = keyTarget(event.key, from, kindCards.length, true);
    if (to === null) return;
    event.preventDefault();
    (event.currentTarget.children[to] as HTMLElement | undefined)?.focus();
    pickKind(to);
  };
  const stepKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    const to = keyTarget(event.key, at, steps.length, false);
    if (to === null) return;
    event.preventDefault();
    pickStep(to);
  };

  return (
    <div className="adecs">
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
              disabled={disabled}
              onClick={() => pickKind(index)}
            >
              <b>{kind.label}</b>
              <span>{kind.runs}</span>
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
                <b>{shown.cpu} CPU · {shown.memoryGb} GB memory</b>
                {shown.id === markId ? <span className="kit-tag" data-tone="accent">{markLabel}</span> : null}
              </span>
              <span className="adecs-face-sub">
                {[isCloudTierId(shown.id) ? shown.label : null, shown.diskMaxGb != null ? `Disk up to ${shown.diskMaxGb} GB` : null].filter(Boolean).join(" · ")}
              </span>
              {steps.length > 1 ? (
                <span className="adecs-pips" aria-hidden>
                  {steps.map((step) => <i key={step.id} data-on={step.id === shown.id || undefined} />)}
                </span>
              ) : null}
            </div>
            <StepArrow side="bigger" to={steps[at + 1] ?? null} disabled={disabled} onStep={() => pickStep(at + 1)} />
          </div>
          <StepFacts
            id={factsId}
            tier={shown}
            leftMilli={leftMilli}
            words={words}
            priced={priced}
            fullPrice={fullPrice}
            tooSmallForGb={holds(shown) ? null : currentDiskGb}
          />
        </>
      )}
    </div>
  );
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
function StepFacts({ id, tier, leftMilli, words, priced, fullPrice, tooSmallForGb }: {
  id: string;
  tier: CloudTier;
  leftMilli: number | null;
  words: CloudUnitWords;
  priced: { view: CloudAdsView | null } | null;
  fullPrice: boolean;
  /** The computer's disk, when this size can't hold it. */
  tooSmallForGb: number | null;
}) {
  const facts = cloudTierFacts(tier, words);
  // The price this start pays now: with ads while they are on, unless it pays the full one.
  const view = fullPrice ? null : priced?.view ?? null;
  const nowMilli = cloudTierRateNowMilli(tier, view);
  const withAds = nowMilli !== tier.multiplierMilli;
  const price = priced ? cloudRateText(cloudTierRatePair(tier), priced.view, words) : facts.rateLine;
  const left = !cloudTierUsesHours(tier) ? { big: "Unlimited", rest: "hours" }
    : nowMilli <= 0 ? { big: "Unlimited", rest: "with ads" }
    : leftMilli == null ? null
    : { big: cloudTierHoursAt({ multiplierMilli: nowMilli }, leftMilli), rest: withAds ? "left at this size with ads" : "left at this size" };
  return (
    <div id={id} className="adecs-facts">
      {left ? <span className="adecs-left"><b className="kit-num" data-face="ui">{left.big}</b> {left.rest}</span> : null}
      <span className="adecs-price kit-num" data-face="ui">{capitalizeCloudPhrase(price)}</span>
      <span className="adecs-runs">{facts.runs}</span>
      {tooSmallForGb != null ? (
        <span style={{ color: noticeTone("warning").text }}>
          {`Can't hold this computer's ${tooSmallForGb} GB disk. A disk never shrinks.`}
        </span>
      ) : null}
    </div>
  );
}
