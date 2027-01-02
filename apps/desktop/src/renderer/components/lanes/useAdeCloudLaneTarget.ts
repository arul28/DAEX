import { useEffect, useMemo } from "react";
import { cloudLaneLaunchStartRefusal } from "../../../shared/cloudLaneLaunch";
import { isDaexHostedRemote } from "../../../shared/codeHost";
import { isWebClientMode } from "../../lib/webClientMode";
import { askToPublishToGitHub } from "../projects/accountProjectCopies";
import { useAdeCloudDraft } from "../chat/useAdeCloudDraft";

export { ADE_CLOUD_MACHINE_ID } from "../chat/useAdeCloudDraft";

/**
 * ADE Cloud as one choice of where a new lane lives, in every place that makes
 * a lane (the new lane dialog, a lane from a pull request's branch, a Linear
 * batch). It reads only what the composer's Run on menu reads: the account's
 * computers from the one shared list (`useCloudMachines`, while `open`), the
 * catalog's sizes and the saved default size. No read of its own.
 */
export function useAdeCloudLaneTarget(open: boolean, originUrl: string | null, options: { savedOs?: boolean } = {}) {
  const draft = useAdeCloudDraft({ enabled: open, originUrl, savedOs: options.savedOs ?? true });
  // A lane dialog stays mounted between opens: each open starts on the saved size, the size
  // picked last anywhere. Only lane surfaces use this hook; the composer's draft keeps its pick.
  const { resetTier } = draft;
  useEffect(() => {
    if (!open) resetTier();
  }, [open, resetTier]);
  // DAEX-hosted private sync projects run on DAEX Cloud without GitHub.
  const daexHosted = isDaexHostedRemote(originUrl);
  const originRefusal = useMemo(
    () => (daexHosted
      ? null
      : cloudLaneLaunchStartRefusal({
          args: { kind: "lane", mode: "background", launchId: "", prompt: "", cloud: { sizeId: "small" } },
          originUrl,
        })),
    [daexHosted, originUrl],
  );
  const originProblem = originRefusal?.message ?? null;
  return {
    /** ADE Cloud access is on for this account: the choice is listed. */
    offered: draft.available,
    /** Why ADE Cloud can't be picked here, or null. */
    unavailableReason: originProblem,
    /** Not on GitHub (desktop): the off row opens Publish to GitHub instead, and the row says so. */
    onPublish: originRefusal?.code === "no_github" && !isWebClientMode() ? askToPublishToGitHub : undefined,
    account: draft.account,
    tiers: draft.tiers,
    tierId: draft.tierId,
    /** `default` while the size follows the default (nobody picked one here): a Small may move to Medium when its setup needs more memory. */
    sizeChoice: (draft.pickedTier ? "picked" : "default") as "default" | "picked",
    chooseTier: draft.chooseTier,
    resetTier: draft.resetTier,
    /** The account's words (`cloudUnitWords`). */
    words: draft.words,
    /** Pricing v3: each size shows both prices; null without it. */
    priced: draft.priced,
    hoursLeftMilli: draft.hoursLeftMilli,
    /** The DAEX Cloud Mac offer, or null; `os` is always `linux` without one. */
    macOffer: draft.macOffer,
    os: draft.os,
    chooseOs: draft.chooseOs,
    /** The line under the name in a machine list. Each plan allows a number of computers (the limit card says so when it's reached). */
    detail: "A new computer for each lane",
  };
}

export type AdeCloudLaneTarget = ReturnType<typeof useAdeCloudLaneTarget>;

/**
 * What a machine list needs to show ADE Cloud as one of its rows: listed only
 * when `offered`, off with `unavailableReason`.
 */
export type AdeCloudLaneChoice = {
  selected: boolean;
  unavailableReason: string | null;
  detail: string;
  onSelect: () => void;
  /** The project isn't on GitHub: the row opens Publish to GitHub (its way through) instead of staying off. */
  onPublish?: () => void;
};
