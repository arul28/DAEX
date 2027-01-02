import { defaultBackgroundModelId } from "../../../shared/backgroundModel";
import { BRAND } from "../../../shared/brand";
import { getModelById } from "../../../shared/modelRegistry";
import type { ModelConfig } from "../../../shared/types";
import { verifyIsIncomplete } from "../../../shared/verify/verifyGithubFormat";
import {
  isVerifyRunLive,
  type VerifyFinding, type VerifyProofPolicy, type VerifyRun, type VerifyRunChat, type VerifyRunStatus, type VerifyRunStep, type VerifyRunTrigger, type VerifySeverity, type VerifySnapshotState, type VerifyStepId, type VerifyStepStatus, type VerifyTier,
} from "../../../shared/verify/verifyTypes";
import { formatAgo } from "../../lib/format";
import type { VerifyPlaces } from "./verifyPlaces";

/** Plain-English copy for DAEX Verify, kept in one place so every view speaks the same language. */

export type VerifyTone = "ok" | "warn" | "crit" | "live" | "muted";

export const plural = (count: number, one: string, many = `${one}s`): string => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

export const MILESTONE_WORDS: Record<VerifyStepId, { pending: string; running: string; done: string; skipped: string; failed: string }> = {
  snapshot_boot: {
    pending: "Clone branch & prepare workspace",
    running: "Cloning branch & preparing workspace…",
    done: "Cloned branch & prepared workspace",
    skipped: "Read-only checkout prepared",
    failed: "Couldn't prepare workspace",
  },
  detectives: {
    pending: "Scan changed files for potential bugs",
    running: "Scanning changed files for bugs…",
    done: "Scanned changed files",
    skipped: "Skipped file scan",
    failed: "File scan interrupted",
  },
  scientist: {
    pending: "Test potential issues against base",
    running: "Testing candidates against base…",
    done: "Tested candidates against base",
    skipped: "No candidates needed reproduction",
    failed: "Reproduction checks interrupted",
  },
  judge: {
    pending: "Verify findings & filter false positives",
    running: "Verifying findings & filtering noise…",
    done: "Verified findings & filtered false positives",
    skipped: "No findings needed final filtering",
    failed: "Final verification interrupted",
  },
  publish: {
    pending: "Post review to GitHub",
    running: "Posting review to GitHub…",
    done: "Posted review to GitHub",
    skipped: "Skipped GitHub post",
    failed: "Couldn't post review to GitHub",
  },
};

/** Translate any legacy or internal-jargon step details into calm, human phrasing. */
function cleanStepDetail(detail: string | null | undefined): string | null {
  const raw = detail?.trim();
  if (!raw) return null;
  if (/^nothing to judge$/i.test(raw)) return "No findings to filter";
  return raw
    .replace(/\bpossible bug(s?)\b/gi, (_, suffix: string) => `candidate${suffix}`)
    .replace(/\bread only\b/gi, "confirmed")
    .replace(/\bdetectives?\b/gi, "reviewers")
    .replace(/\bthe scientist\b/gi, "the repro runner")
    .replace(/\bscientist\b/gi, "repro runner")
    .replace(/\bthe judge\b/gi, "Final verification");
}

type VerifyDisplayStepStatus = Exclude<VerifyStepStatus, "cancelled"> | "stopped";

/**
 * Normalize a step's display status for terminal runs: a cancelled, replaced,
 * or failed run must never show an active green spinning step.
 */
export function effectiveStepStatus(step: Pick<VerifyRunStep, "status">, runStatus: VerifyRunStatus): VerifyDisplayStepStatus {
  if (step.status === "cancelled") return "stopped";
  if (isVerifyRunLive(runStatus) || step.status !== "running") return step.status;
  if (runStatus === "completed") return "done";
  if (runStatus === "failed") return "failed";
  return "stopped";
}

const STOPPED_MILESTONE_WORDS: Record<VerifyStepId, string> = {
  snapshot_boot: "Workspace preparation stopped",
  detectives: "File scan stopped",
  scientist: "Candidate testing stopped",
  judge: "Final verification stopped",
  publish: "GitHub post skipped",
};

export function milestoneLabel(
  step: VerifyRunStep,
  displayStatus: VerifyDisplayStepStatus = step.status === "cancelled" ? "stopped" : step.status,
): string {
  if (displayStatus === "stopped") return STOPPED_MILESTONE_WORDS[step.id];
  return MILESTONE_WORDS[step.id][displayStatus];
}

/** Freeze step duration at `run.endedAt` for any terminal run — never tick against `Date.now()`. */
export function stepDurationMs(
  step: Pick<VerifyRunStep, "startedAt" | "endedAt" | "status">,
  run: Pick<VerifyRun, "status" | "endedAt" | "updatedAt">,
  now: number,
): number | null {
  if (step.startedAt === null) return null;
  if (isVerifyRunLive(run.status)) {
    const end = step.endedAt ?? (step.status === "running" ? now : step.startedAt);
    return Math.max(0, end - step.startedAt);
  }
  const terminalEnd = run.endedAt ?? run.updatedAt;
  const rawEnd = step.endedAt ?? terminalEnd;
  const clamped = run.endedAt !== null ? Math.min(rawEnd, run.endedAt) : rawEnd;
  return Math.max(0, clamped - step.startedAt);
}

/** Avoid echoing the milestone heading when `detail` already starts with the same action verb. */
export function milestoneDetail(step: VerifyRunStep, fallback?: string | null): string | null {
  const detail = cleanStepDetail(step.detail ?? fallback);
  if (!detail) return null;
  if (step.status === "running" && step.id === "scientist") {
    return detail.replace(/^Testing\s+/i, "").replace(/\s+against base$/i, "").trim() || null;
  }
  return detail;
}

export const TIER_WORDS: Record<VerifyTier, { label: string; hint: string }> = {
  PROVEN: { label: "PROVEN 2/2", hint: "A repro test failed twice with this change and passed twice without it." },
  VERIFIED_STATIC: { label: "Confirmed", hint: "Traced through callers and data flow without running a repro." },
};

export const SEVERITY_WORDS: Record<VerifySeverity, { label: string; tone: VerifyTone }> = {
  critical: { label: "Critical", tone: "crit" },
  high: { label: "High", tone: "crit" },
  medium: { label: "Medium", tone: "warn" },
};

const TRIGGER_WORDS: Record<VerifyRunTrigger, string> = {
  opened: "Pull request opened",
  push: "New commits",
  ready_for_review: "Marked ready for review",
  comment: "Requested on GitHub",
  manual: "Started manually",
};
export const triggerWords = (run: Pick<VerifyRun, "trigger">): string => TRIGGER_WORDS[run.trigger];

/** Human label for where a run executes, handling DAEX Cloud targets properly. */
export function runComputerLabel(run: Pick<VerifyRun, "machineKey" | "target">, places: VerifyPlaces): string {
  if (run.machineKey) return places.nameOf(run.machineKey);
  if (run.target.kind === "cloud") return BRAND.CLOUD_NAME;
  return places.nameOf(run.target.machineKey);
}

/** What a review came to, in a few words. `bugs`: its open bugs, null when they are not known. */
export function verdictOf(run: VerifyRun, bugs: { proven: number; read: number } | null, proofPolicy: VerifyProofPolicy): { label: string; tone: VerifyTone } {
  if (run.status === "queued") return { label: "Queued", tone: "muted" };
  if (run.status === "running") return { label: "In review", tone: "live" };
  if (run.status === "cancelled") return { label: run.supersededBy ? "Replaced" : "Stopped", tone: "muted" };
  if (run.status === "skipped") return { label: "Skipped", tone: "muted" };
  if (run.status === "failed") return { label: "Didn't finish", tone: "warn" };
  const read = proofPolicy === "proven_only" ? 0 : bugs?.read ?? 0;
  const parts = [bugs?.proven ? `${bugs.proven} proven` : null, read ? `${read} confirmed` : null].filter(Boolean);
  if (parts.length) return { label: parts.join(" · "), tone: bugs?.proven ? "crit" : "warn" };
  if (!bugs) return { label: "Done", tone: "muted" };
  return verifyIsIncomplete(run, proofPolicy) ? { label: "Incomplete", tone: "warn" } : { label: "Clean", tone: "ok" };
}

/** What a review reported under the repository's rules, with the bugs that were fixed or called intended since. */
export const reportedFindings = (findings: readonly VerifyFinding[], proofPolicy: VerifyProofPolicy): VerifyFinding[] =>
  findings.filter((finding) => finding.feedback === "intended_behavior" || proofPolicy !== "proven_only" || finding.tier === "PROVEN");

export const bugCounts = (findings: readonly VerifyFinding[]): { proven: number; read: number } => {
  const open = findings.filter((finding) => finding.feedback !== "intended_behavior");
  const proven = open.filter((finding) => finding.tier === "PROVEN").length;
  return { proven, read: open.length - proven };
};

/** What a finished review left on GitHub. */
export function postedWords({ publish }: Pick<VerifyRun, "publish">): string | null {
  if (!publish) return null;
  const posted = [
    publish.inlineCount ? plural(publish.inlineCount, "line comment") : null,
    publish.summaryCommentId ? "summary comment" : null,
    publish.checkRunId ? "status check" : null,
  ].filter((entry) => entry !== null);
  return [
    posted.length ? `Posted ${posted.length > 1 ? `${posted.slice(0, -1).join(", ")} and ${posted.at(-1)}` : posted[0]}.` : "No comment needed.",
    publish.resolvedThreadCount ? `Resolved ${plural(publish.resolvedThreadCount, "fixed comment")}.` : null,
    publish.checksPermissionMissing ? "Checks permission not enabled on GitHub yet." : null,
  ].filter(Boolean).join(" ");
}

/** One concise line on what a live review is doing now, or why one that ended did not finish. */
export function runNow(run: VerifyRun, computer: string): string {
  if (run.status === "queued") return `Waiting for ${computer.replace(/^This/, "this")}`;
  if (run.status === "running") {
    const step = run.steps.find((entry) => entry.status === "running");
    if (!step) return "Starting review…";
    const detail = cleanStepDetail(step.detail);
    return detail ?? MILESTONE_WORDS[step.id].running;
  }
  return run.error ?? triggerWords(run);
}

export function runDurationMs(run: VerifyRun, now: number): number | null {
  const from = run.startedAt;
  if (from === null) return null;
  const to = isVerifyRunLive(run.status) ? now : run.endedAt;
  return to === null ? null : Math.max(0, to - from);
}

/** "4m 20s", or "under 1s": a step that took no time is not "--". */
export function spanWords(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 1) return "under 1s";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${String(seconds % 60).padStart(2, "0")}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Human-friendly environment snapshot state on the main branch. */
export function snapshotWords(snapshot: VerifySnapshotState, now: number): { label: string; tone: VerifyTone } {
  const when = snapshot.checkedAt ? ` · ${formatAgo(snapshot.checkedAt, now)}` : "";
  if (snapshot.health === "fresh") return { label: `Ready${when}`, tone: "ok" };
  if (snapshot.health === "stale") return { label: `Stale${when}`, tone: "warn" };
  if (snapshot.health === "boot_failed") return { label: "Needs attention", tone: "crit" };
  return { label: "Not set up", tone: "muted" };
}

/** Why a button that needs the repository's computer is off. It may be asleep, or have no such project. */
export const NOT_REACHED = "Can't reach this project on its computer";

export const modelName = (modelId: string | null | undefined): string | null =>
  (modelId ? getModelById(modelId)?.displayName ?? modelId.split("/").pop() ?? modelId : null);

/** Always display an explicit model label so there is zero ambiguity about what model runs. */
export function configuredModelLabel(modelConfig: ModelConfig | null | undefined): string {
  const chosen = modelName(modelConfig?.modelId);
  if (chosen) {
    const level = modelConfig?.thinkingLevel;
    return level ? `${chosen} · ${level[0]!.toUpperCase()}${level.slice(1)}` : chosen;
  }
  const fallback = modelName(defaultBackgroundModelId());
  return fallback ? `Default (${fallback})` : "Default";
}

/**
 * Clean, human-friendly label for an agent chat — never exposing internal
 * codenames like "Detective", "Scientist", or "Judge", while keeping real
 * filenames (such as `judge.ts:88` or `search-and-replace.ts:20`) intact.
 */
export function chatName(chat: VerifyRunChat, passIndex?: number): { role: string; about: string | null } {
  const raw = chat.label.trim();
  if (chat.role === "scientist") {
    const cleaned = raw.replace(/^scientist(?:[\s:·-]+|$)/i, "").trim();
    const redundant = !cleaned || cleaned.toLowerCase() === "repro check";
    return { role: "Repro check", about: redundant ? null : cleaned };
  }
  if (chat.role === "detective") {
    const cleaned = raw
      .replace(/^detectives?(?:[\s:·-]+|$)/i, "")
      .replace(/\s{2,}/g, " ")
      .replace(/(\s)and(\s)/gi, "$1&$2")
      .replace(/\s+(\d+\/\d+)$/, " ($1)")
      .trim();
    const role = passIndex !== undefined ? `Pass ${passIndex}` : "Review pass";
    const lower = cleaned.toLowerCase();
    const redundant = !cleaned || lower === "review pass" || lower === String(passIndex);
    return { role, about: redundant ? null : cleaned };
  }
  const cleaned = raw.replace(/^judge(?:[\s:·-]+|$)/i, "").trim();
  const lower = cleaned.toLowerCase();
  const redundant = !cleaned || lower === "final check" || lower === "review";
  return { role: "Final check", about: redundant ? null : cleaned };
}

/** Annotate a run's chats with sequential pass numbers for review passes. */
export function labelledRunChats(chats: readonly VerifyRunChat[]): Array<{ chat: VerifyRunChat; role: string; about: string | null }> {
  let pass = 0;
  return chats.map((chat) => {
    const passIndex = chat.role === "detective" ? (pass += 1) : undefined;
    const { role, about } = chatName(chat, passIndex);
    return { chat, role, about };
  });
}
