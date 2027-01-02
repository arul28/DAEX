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

/** Whether a review's whole time cap no longer fits in what the repository may use this month. One that uses no credits always does. */
export function verifyOverCap(compute: Pick<VerifyComputeConfig, "monthlyCreditCap" | "timeCapMinutes">, target: VerifyMachineTarget, spentMilli: number): boolean {
  const needs = verifyCreditsMilli(target, compute.timeCapMinutes * 60_000);
  return needs > 0 && compute.monthlyCreditCap !== null && spentMilli + needs > compute.monthlyCreditCap * SHOWN_CREDIT_MILLI;
}

/** Shown credits an hour, for the pickers. */
export function verifyCloudRates(): VerifyCloudRates {
  const rate = (shape: VerifyCloudShape): number => verifyRateMilli({ kind: "cloud", shape }) / SHOWN_CREDIT_MILLI;
  const linux = (size: CloudTierId): number => rate({ kind: "linux", size });
  return { small: linux("small"), medium: linux("medium"), large: linux("large"), xlarge: linux("xlarge"), full_vm: rate({ kind: "full_vm" }), mac: rate({ kind: "mac" }) };
}
