/**
 * What a Verify review costs in DAEX Cloud credits. Nobody watches a review, so no sponsored card can
 * show: every size bills at its full rate. There is no ad price, and Small is not free on any plan. A
 * review on the person's own computer uses no credits.
 *
 * The server meters a run by its own clock. What a computer says about credits is never read.
 */
import { cloudShapeOfSizeId, type CloudTierId } from "../../../desktop/src/shared/cloudTiers";
import type { VerifyCloudRates, VerifyCloudShape, VerifyComputeConfig, VerifyMachineTarget } from "../../../desktop/src/shared/verify/verifyTypes";
import { MAC_MILLI_PER_MINUTE, SHOWN_CREDIT_MILLI, SMALL_NO_CARDS_RATE_MILLI, cloudSizeFor, v3FullRateMilli } from "./plans";

/** Thousandths of a Medium-hour for each hour, as `CloudSize.multiplierMilli`. */
export function verifyRateMilli(target: VerifyMachineTarget): number {
  if (target.kind === "own_machine") return 0;
  if (target.shape.kind === "mac") return MAC_MILLI_PER_MINUTE * 60;
  // "Full VM" without a size is the main list's first full computer.
  const shape = cloudShapeOfSizeId(target.shape.kind === "full_vm" ? "large" : target.shape.size);
  const size = cloudSizeFor(shape.type, shape.cpu, shape.memoryGb);
  // A size that left the catalog costs at least what Small does, never nothing.
  return size && size.tier !== "small" ? v3FullRateMilli(size.multiplierMilli) : SMALL_NO_CARDS_RATE_MILLI;
}

/** A run's credits for `ms` of its computer: by the second, a part thousandth up. */
export const verifyCreditsMilli = (target: VerifyMachineTarget, ms: number): number =>
  Math.ceil((Math.ceil(Math.max(0, ms) / 1_000) * verifyRateMilli(target)) / 3_600);

/** What a review holds of the month's cap until it ends: its whole time cap. `capMilli` is null without a cap. */
export const verifyReservation = (compute: Pick<VerifyComputeConfig, "monthlyCreditCap" | "timeCapMinutes">, target: VerifyMachineTarget): { rateMilli: number; reservedMilli: number; capMilli: number | null } => ({
  rateMilli: verifyRateMilli(target),
  reservedMilli: verifyCreditsMilli(target, compute.timeCapMinutes * 60_000),
  capMilli: compute.monthlyCreditCap === null ? null : compute.monthlyCreditCap * SHOWN_CREDIT_MILLI,
});

/** What a running run used by `now`, an SQL expression: the same sum as `verifyCreditsMilli`, up to its time cap. */
export const accruedCreditsSql = (now: string): string =>
  `min(reserved_milli, ((max(0, cast(${now} as integer) - started_at) + 999) / 1000 * rate_milli + 3599) / 3600)`;

/**
 * Sets a run's credits as the server ends it, for a run whose computer no longer says so itself.
 * Binds the time. One that never started costs nothing.
 */
export const CHARGE_ENDED_RUN_SQL = `credits_milli = case status when 'running'
  then max(credits_milli, ${accruedCreditsSql("?")}) else credits_milli end`

/** Shown credits an hour, for the pickers. */
export function verifyCloudRates(): VerifyCloudRates {
  const rate = (shape: VerifyCloudShape): number => verifyRateMilli({ kind: "cloud", shape }) / SHOWN_CREDIT_MILLI;
  const linux = (size: CloudTierId): number => rate({ kind: "linux", size });
  return { small: linux("small"), medium: linux("medium"), large: linux("large"), xlarge: linux("xlarge"), full_vm: rate({ kind: "full_vm" }), mac: rate({ kind: "mac" }) };
}
