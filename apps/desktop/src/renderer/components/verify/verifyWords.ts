import { getModelById } from "../../../shared/modelRegistry";
import { verifyIsIncomplete } from "../../../shared/verify/verifyGithubFormat";
import {
  isVerifyRunLive,
  type VerifyFinding, type VerifyProofPolicy, type VerifyRun, type VerifyRunChat, type VerifyRunTrigger, type VerifySeverity, type VerifySnapshotState, type VerifyStepId, type VerifyTier,
} from "../../../shared/verify/verifyTypes";
import { formatAgo } from "../../lib/format";

/** The words of Verify's pages, in one place so every page says the same. */

export type VerifyTone = "ok" | "warn" | "crit" | "live" | "muted";

export const plural = (count: number, one: string, many = `${one}s`): string => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

export const STEP_WORDS: Record<VerifyStepId, { name: string; hint: string; now: string }> = {
  snapshot_boot: { name: "Get ready", hint: "Copies the code and starts the app", now: "Getting ready" },
  detectives: { name: "3 detectives", hint: "Read the change for bugs", now: "Detectives are reading the change" },
  scientist: { name: "Scientist", hint: "Runs each bug with and without the change", now: "Scientist is proving bugs" },
  judge: { name: "Judge", hint: "Keeps only the real bugs", now: "Judge is deciding" },
  publish: { name: "GitHub", hint: "Posts what was found", now: "Posting to GitHub" },
};

export const TIER_WORDS: Record<VerifyTier, { label: string; hint: string }> = {
  PROVEN: { label: "PROVEN 2/2", hint: "A test failed twice with this change and passed twice without it." },
  VERIFIED_STATIC: { label: "VERIFIED", hint: "Confirmed by reading the code, not by a test." },
};
export const SEVERITY_WORDS: Record<VerifySeverity, { label: string; tone: VerifyTone }> = {
  critical: { label: "Critical", tone: "crit" }, high: { label: "High", tone: "crit" }, medium: { label: "Medium", tone: "warn" },
};

const TRIGGER_WORDS: Record<VerifyRunTrigger, string> = {
  opened: "Pull request opened", push: "New commits", ready_for_review: "Marked ready", comment: "A GitHub comment", manual: "You asked",
};
export const triggerWords = (run: Pick<VerifyRun, "trigger">): string => TRIGGER_WORDS[run.trigger];

/** What a review came to, in a few words. `bugs`: its open bugs, null when they are not known. */
export function verdictOf(run: VerifyRun, bugs: { proven: number; read: number } | null, proofPolicy: VerifyProofPolicy): { label: string; tone: VerifyTone } {
  if (run.status === "queued") return { label: "Waiting", tone: "muted" };
  if (run.status === "running") return { label: "Checking", tone: "live" };
  if (run.status === "cancelled") return { label: run.supersededBy ? "Replaced" : "Stopped", tone: "muted" };
  if (run.status === "skipped") return { label: "Skipped", tone: "muted" };
  if (run.status === "failed") return { label: "Didn't finish", tone: "warn" };
  const read = proofPolicy === "proven_only" ? 0 : bugs?.read ?? 0;
  const parts = [bugs?.proven ? `${bugs.proven} PROVEN` : null, read ? `${read} VERIFIED` : null].filter(Boolean);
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
  const posted = [publish.inlineCount ? plural(publish.inlineCount, "line comment") : null, publish.summaryCommentId ? "the summary" : null, publish.checkRunId ? "a check" : null].filter((entry) => entry !== null);
  return [
    posted.length ? `Posted ${posted.length > 1 ? `${posted.slice(0, -1).join(", ")} and ${posted.at(-1)}` : posted[0]}.` : "No comment needed.",
    publish.resolvedThreadCount ? `Resolved ${plural(publish.resolvedThreadCount, "fixed comment")}.` : null,
    publish.checksPermissionMissing ? "No check: GitHub doesn't allow it yet." : null,
  ].filter(Boolean).join(" ");
}

/** One line on what a live review does now, or why one that ended did not finish. */
export function runNow(run: VerifyRun, computer: string): string {
  if (run.status === "queued") return `Waiting for ${computer.replace(/^This/, "this")}`;
  if (run.status === "running") {
    const step = run.steps.find((entry) => entry.status === "running");
    if (!step) return "Starting";
    return step.detail ? `${STEP_WORDS[step.id].now} · ${step.detail}` : STEP_WORDS[step.id].now;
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

/** The state of the last start of the app on the main branch. */
export function snapshotWords(snapshot: VerifySnapshotState, now: number): { label: string; tone: VerifyTone } {
  const when = snapshot.checkedAt ? ` · ${formatAgo(snapshot.checkedAt, now)}` : "";
  if (snapshot.health === "fresh") return { label: `Fresh${when}`, tone: "ok" };
  if (snapshot.health === "stale") return { label: `Stale${when}`, tone: "warn" };
  if (snapshot.health === "boot_failed") return { label: "Boot failed on main", tone: "crit" };
  return { label: "Not tested yet", tone: "muted" };
}

/** Why a button that needs the repository's computer is off. It may be asleep, or have no such project. */
export const NOT_REACHED = "Can't reach this project on its computer";

export const modelName = (modelId: string | null | undefined): string | null => (modelId ? getModelById(modelId)?.displayName ?? modelId.split("/").pop() ?? modelId : null);

const ROLE_WORDS: Record<VerifyRunChat["role"], string> = { detective: "Detective", scientist: "Scientist", judge: "Judge" };
/** "Detective · Callers". A label that only says the role again is left out. */
export function chatName(chat: VerifyRunChat): { role: string; about: string | null } {
  const role = ROLE_WORDS[chat.role];
  return { role, about: chat.label.trim() && chat.label.trim().toLowerCase() !== role.toLowerCase() ? chat.label : null };
}
