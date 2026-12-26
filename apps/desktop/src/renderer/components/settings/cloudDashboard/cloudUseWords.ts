import { formatCloudDate, formatCloudGb, idleCleanupWhen } from "../../../../shared/adeCloud";
import { CLOUD_COMPUTER_SIGNED_OUT_LABEL, CLOUD_COMPUTER_UNAVAILABLE_LABEL, cloudMacIdlePriceText } from "../../../../shared/cloudMac";
import { cloudSizeShortLabel } from "../../../../shared/cloudTiers";
import type { CloudUnitWords } from "../../../../shared/cloudUnitWords";
import { formatAgo } from "../../../lib/format";
import { cloudLanePendingPower } from "../../cloudLane/cloudLanePendingPower";
import { STATE_LABEL, lastRunText, removedReasonText, type DashLane } from "./cloudDashboardModel";
import type { CloudUseRow } from "./cloudUse";

/** What a computer says while its lane changes size, stops, starts or is deleted. */
export type RowStatus = { state: "starting" | "failed" | "awake"; label: string; title: string | null };

export type RunState = {
  dot: string;
  label: string;
  title: string | null;
  /** What it costs an hour while it runs, or when it last ran. */
  detail: string | null;
  detailTitle: string | null;
  /** The full price while ads are on: its reason is worth reading. */
  full: boolean;
};

/** A computer's state in one or two short parts, the same on the shelf's card and in the list. */
export function runStateOf(row: CloudUseRow, status: RowStatus | null, words: CloudUnitWords, now: number): RunState {
  const { lane } = row;
  const plain = (dot: string, label: string, title: string | null = null, detail: string | null = null, detailTitle: string | null = null): RunState => ({ dot, label, title, detail, detailTitle, full: false });
  if (row.setup && (!lane || !status)) return row.setup === "failed" ? plain("failed", "Needs a look") : plain("starting", "Setting up");
  if (!lane) return plain("starting", "Setting up");
  if (status) return plain(status.state, status.label, status.title);
  if (lane.unavailable) return plain("failed", CLOUD_COMPUTER_UNAVAILABLE_LABEL);
  if (lane.machine?.signedOut) return plain("failed", CLOUD_COMPUTER_SIGNED_OUT_LABEL);
  // The shelf's two words, for a Mac too; its other phases ("Waiting for a Mac") have their own.
  const label = !lane.mac || lane.mac.phase === "running" || lane.mac.phase === "stopped" ? STATE_LABEL[lane.state] : lane.mac.label;
  if (lane.state === "awake") {
    const cost = lane.rateMilli == null ? null : lane.rateMilli > 0 ? `${words.count(lane.rateMilli / 1000)} an hour` : "uses no credits";
    const full = lane.price?.full === true && lane.price.reason != null;
    return { ...plain("awake", label, null, cost && full ? `${cost}, full price` : cost, [lane.price?.text ?? lane.rateLabel, lane.price?.reason].filter(Boolean).join(". ") || null), full };
  }
  const macIdle = lane.mac ? cloudMacIdlePriceText(cloudLanePendingPower(lane.instanceId ?? "") === "stopping" ? "stopping" : lane.mac.phase) : null;
  if (lane.state === "asleep" || lane.state === "none") return plain(lane.state, label, null, lastRunText(lane, now), removedReasonText(lane) ?? macIdle);
  return plain(lane.state, label, null, macIdle);
}

/** "Deleted in 2 days", or that the idle cleanup kept it for now. Null without a warning, and while a delete or a change answers it. */
export function idleWords(lane: DashLane | null, status: RowStatus | null, now: number): string | null {
  if (!lane?.idle || status) return null;
  if (lane.idle.held) return "Couldn't save its work";
  const when = idleCleanupWhen(lane.idle.deletesAt, now);
  return when.charAt(0).toUpperCase() + when.slice(1);
}

export type ComputerFact = { label: string; value: string; title?: string; warn?: boolean; /** 0 to 1: how full the disk is. */ fill?: number };

/** A computer's facts for its card on the shelf: a name and a value each, nothing the card's title already says. */
export function computerFacts(row: CloudUseRow, run: RunState, now: number): ComputerFact[] {
  const { lane } = row;
  if (!lane) return [];
  const facts: ComputerFact[] = [];
  const price = lane.price?.text ?? lane.rateLabel;
  // While it runs, the card's title has the plain rate; with sponsored cards on, the two prices stay here.
  if (price && !(run.dot === "awake" && run.detail && !lane.price)) facts.push({ label: "Price", value: price });
  if (lane.price?.reason) facts.push({ label: "Why this price", value: lane.price.reason, warn: lane.price.full });
  if (lane.tier) facts.push({ label: "Size", value: `${cloudSizeShortLabel(lane.tier)}, ${lane.tier.cpu} CPU, ${lane.tier.memoryGb} GB memory` });
  if (lane.mac?.drive) {
    facts.push({ label: "Drive", value: lane.mac.savedAt != null && lane.mac.phase === "stopped" ? `${lane.mac.drive}, saved ${formatAgo(lane.mac.savedAt, now)}` : lane.mac.drive });
  } else if (lane.diskGb > 0) {
    const used = lane.usage && lane.usage.totalGb <= lane.diskGb ? lane.usage.totalGb : null;
    facts.push({ label: "Disk", value: used != null ? `${formatCloudGb(used).replace(/ GB$/, "")} of ${formatCloudGb(lane.diskGb)}` : formatCloudGb(lane.diskGb), fill: used != null ? used / lane.diskGb : undefined });
  }
  if (lane.state !== "awake" && lane.lastActiveAt != null) {
    facts.push({ label: "Last used", value: formatAgo(lane.lastActiveAt, now), title: formatCloudDate(lane.lastActiveAt) });
  }
  if (lane.mac && lane.mac.phase !== "running" && lane.mac.sentence) facts.push({ label: "Mac", value: lane.mac.sentence, warn: run.dot === "failed" });
  return facts;
}
