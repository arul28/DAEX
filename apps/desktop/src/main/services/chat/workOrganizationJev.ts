import type { JevService } from "../jev/jevService";
import type { Logger } from "../logging/logger";
import { clipHead, clipTail } from "../shared/utils";
import type {
  SessionPrFollowUpVerdict,
  SessionWorkGroup,
  WorkGroupSummary,
} from "../../../shared/workGroups";

/**
 * Three optional, zero-user-quota Jev ("System One") helpers for Work sidebar
 * organization and recall:
 *
 *  1. `createTitleDriftRegen` (`title_drift`, noul)
 *     Detects when a multi-turn chat has genuinely pivoted away from its
 *     auto-generated title so DAEX only spends a title-refresh call when drift
 *     actually occurred. Never overwrites a manually named chat.
 *
 *  2. `createWorkGroupAutoMatcher` (`work_group_match`, choice)
 *     Matches an ungrouped chat into an existing active Workstream Group when
 *     Jev is highly confident (>= 0.80). Never overrides an existing group or
 *     re-groups a session the user explicitly ungrouped.
 *
 *  3. `createMergedPrFollowUpJudge` (`pr_followup`, choice)
 *     Classifies a completed turn on a merged-PR lane into `clean_done`,
 *     `optional_followup`, or `required_followup`. Always yields to hard
 *     deterministic blockers (dirty worktree, live turn/subagents, explicit
 *     attention request) and falls back cleanly to deterministic cues whenever
 *     Jev returns `null` (offline, disabled, breaker open, or low confidence).
 */

const TITLE_DRIFT_BAR = 0.72;
const TITLE_DRIFT_COOLDOWN_MS = 10 * 60_000;
const TITLE_DRIFT_MIN_USER_TURNS = 2;
const TITLE_DRIFT_TURN_DELTA = 2;

const WORK_GROUP_MATCH_CONFIDENCE = 0.80;
const WORK_GROUP_MAX_CANDIDATES = 12;

const PR_FOLLOWUP_CONFIDENCE = 0.65;

const MAX_TITLE_CHARS = 180;
const MAX_USER_CHARS = 700;
const MAX_REPLY_CHARS = 2_000;
const MAX_GOAL_CHARS = 300;
const MAX_TRACKED_SESSIONS = 512;

function pruneMapOldest<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

// ── 1. Title Drift Gate (noul) ───────────────────────────────────────────────

const TITLE_DRIFT_QUESTIONS = {
  drifted: {
    type: "noul",
    instructions:
      "The chat title was generated from an earlier turn. Given the latest user message and the agent's reply, has this conversation clearly pivoted to a different topic, bug, or feature that the current title no longer describes? Normal progress, testing, or follow-up steps on the same task are NOT drift. Only answer yes when the title is now misleading or about a genuinely different subject.",
  },
} as const;

export type TitleDriftRegenDeps = {
  decide: JevService["decide"] | null | undefined;
  logger: Logger;
  readTitleMeta: (sessionId: string) => { title: string; manuallyNamed?: boolean } | null | undefined;
  regenerateTitle: (sessionId: string) => Promise<unknown>;
  nowMs?: () => number;
};

export function createTitleDriftRegen(deps: TitleDriftRegenDeps) {
  const { decide, logger } = deps;
  const now = deps.nowMs ?? (() => Date.now());
  const inFlight = new Set<string>();
  const lastChecked = new Map<string, { atMs: number; userTurns: number; title: string }>();

  return (args: {
    sessionId: string;
    userTurnCount: number;
    readTurn: () => { userMessage: string | null; reply: string };
    isUnchanged: () => boolean;
  }): void => {
    if (!decide) return;
    if (args.userTurnCount < TITLE_DRIFT_MIN_USER_TURNS) return;

    const { sessionId } = args;
    if (inFlight.has(sessionId)) return;

    const meta = deps.readTitleMeta(sessionId);
    const currentTitle = meta?.title?.trim();
    if (!currentTitle || meta?.manuallyNamed === true) return;

    const prev = lastChecked.get(sessionId);
    const ts = now();
    if (
      prev
      && prev.title === currentTitle
      && ts - prev.atMs < TITLE_DRIFT_COOLDOWN_MS
      && args.userTurnCount - prev.userTurns < TITLE_DRIFT_TURN_DELTA
    ) {
      return;
    }

    const { userMessage, reply } = args.readTurn();
    if (!reply.trim() && !(userMessage ?? "").trim()) return;

    const state = [
      `Current title: ${clipHead(currentTitle, MAX_TITLE_CHARS)}`,
      ...(userMessage?.trim()
        ? [`Latest user message: ${clipTail(userMessage, MAX_USER_CHARS)}`]
        : []),
      "Latest agent reply:",
      clipTail(reply, MAX_REPLY_CHARS),
    ].join("\n");

    inFlight.add(sessionId);
    lastChecked.set(sessionId, { atMs: ts, userTurns: args.userTurnCount, title: currentTitle });
    pruneMapOldest(lastChecked, MAX_TRACKED_SESSIONS);

    void decide({
      feature: "title_drift",
      priority: "background",
      state,
      questions: TITLE_DRIFT_QUESTIONS,
    })
      .then((answers) => {
        if (!answers || answers.drifted.noul < TITLE_DRIFT_BAR) return;
        if (!args.isUnchanged()) return;
        const latest = deps.readTitleMeta(sessionId);
        // Abort if the user manually renamed or the title already changed while Jev ran.
        if (!latest || latest.manuallyNamed === true || latest.title.trim() !== currentTitle) {
          return;
        }
        logger.info("agent_chat.title_drift_detected", {
          sessionId,
          probability: Number(answers.drifted.noul.toFixed(3)),
        });
        return deps.regenerateTitle(sessionId).then(() => undefined);
      })
      .catch((error) => {
        logger.warn("agent_chat.title_drift_check_failed", {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        inFlight.delete(sessionId);
      });
  };
}

// ── 2. Workstream Auto-Group Matcher (choice) ───────────────────────────────

export type WorkGroupAutoMatchDeps = {
  decide: JevService["decide"] | null | undefined;
  logger: Logger;
  readSession: (sessionId: string) => {
    title: string;
    goal?: string | null;
    summary?: string | null;
    statusNote?: string | null;
    workGroup?: SessionWorkGroup | null;
    archivedAt?: string | null;
    settledAt?: string | null;
  } | null | undefined;
  isManuallyUngrouped: (sessionId: string) => boolean;
  listWorkGroups: () => WorkGroupSummary[];
  assignWorkGroup: (sessionId: string, group: SessionWorkGroup) => boolean;
};

export function createWorkGroupAutoMatcher(deps: WorkGroupAutoMatchDeps) {
  const { decide, logger } = deps;
  const inFlight = new Set<string>();
  const lastSignatureBySession = new Map<string, string>();

  return (args: {
    sessionId: string;
    readContext: () => { userMessage: string | null; reply: string };
    isUnchanged: () => boolean;
  }): void => {
    if (!decide) return;
    const { sessionId } = args;
    if (inFlight.has(sessionId)) return;
    if (deps.isManuallyUngrouped(sessionId)) return;

    const session = deps.readSession(sessionId);
    if (!session || session.workGroup || session.archivedAt || session.settledAt) return;

    const groups = deps
      .listWorkGroups()
      .filter((entry) => entry.activeCount > 0 && entry.group.name.trim().length > 0)
      .sort((a, b) => b.activeCount - a.activeCount || a.group.name.localeCompare(b.group.name))
      .slice(0, WORK_GROUP_MAX_CANDIDATES);
    if (groups.length === 0) return;

    const { userMessage, reply } = args.readContext();
    const contextDigest = `${clipHead(session.statusNote ?? "", 80)}|${clipTail(reply, 160)}`;
    const signature = `${session.title.trim()}|${contextDigest}|${groups.map((g) => `${g.group.id}:${g.group.name}`).join(",")}`;
    if (lastSignatureBySession.get(sessionId) === signature) return;

    const keyToGroup = new Map<string, SessionWorkGroup>();
    const criteria: Record<string, string> = {
      none: "Does not clearly belong to any existing workstream group (keep ungrouped).",
    };
    groups.forEach((entry, index) => {
      const key = `g_${index}`;
      keyToGroup.set(key, entry.group);
      criteria[key] = `Workstream group "${entry.group.name}" (${entry.activeCount} active ${entry.activeCount === 1 ? "thread" : "threads"})`;
    });

    const state = [
      `Chat title: ${clipHead(session.title, MAX_TITLE_CHARS)}`,
      ...(session.goal?.trim() ? [`Goal: ${clipHead(session.goal, MAX_GOAL_CHARS)}`] : []),
      ...(session.statusNote?.trim() ? [`Status note: ${clipHead(session.statusNote, MAX_TITLE_CHARS)}`] : []),
      ...(userMessage?.trim() ? [`Latest user message: ${clipTail(userMessage, MAX_USER_CHARS)}`] : []),
      ...(reply.trim() ? [`Latest agent reply:\n${clipTail(reply, 1200)}`] : []),
    ].join("\n");

    inFlight.add(sessionId);

    void decide({
      feature: "work_group_match",
      priority: "background",
      state,
      questions: {
        group: {
          type: "choice",
          instructions:
            "Choose which existing workstream group this coding chat clearly belongs to. Only pick a group if this chat is directly part of that same project effort or campaign. When uncertain or unrelated, pick 'none'.",
          criteria,
        },
      },
    })
      .then((answers) => {
        if (!answers) return;
        lastSignatureBySession.set(sessionId, signature);
        pruneMapOldest(lastSignatureBySession, MAX_TRACKED_SESSIONS);
        const { choice, confidence } = answers.group;
        if (choice === "none" || confidence < WORK_GROUP_MATCH_CONFIDENCE) return;
        const matched = keyToGroup.get(choice);
        if (!matched) return;
        if (!args.isUnchanged() || deps.isManuallyUngrouped(sessionId)) return;
        // Re-check right before writing so a manual group assignment always wins.
        const latest = deps.readSession(sessionId);
        if (!latest || latest.workGroup || latest.archivedAt || latest.settledAt) return;
        // Re-verify the group still exists and pick up any rename/recolor made while Jev ran.
        const currentGroup = deps
          .listWorkGroups()
          .find((entry) => entry.activeCount > 0 && entry.group.id === matched.id)?.group;
        if (!currentGroup) return;
        if (deps.assignWorkGroup(sessionId, currentGroup)) {
          logger.info("agent_chat.work_group_auto_matched", {
            sessionId,
            groupId: currentGroup.id,
            confidence: Number(confidence.toFixed(3)),
          });
        }
      })
      .catch((error) => {
        logger.warn("agent_chat.work_group_match_failed", {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        inFlight.delete(sessionId);
      });
  };
}

// ── 3. Merged-PR Follow-Up Classifier (choice) ──────────────────────────────

const PR_FOLLOWUP_QUESTIONS = {
  followup: {
    type: "choice",
    instructions:
      "This chat's pull request is already merged. Given the status note and final agent reply, decide whether this thread is completely done, offers an optional follow-up the user can take or dismiss, or has a required post-merge step still pending.",
    criteria: {
      clean_done: "Completely finished after the merge; no pending steps, no deferred tasks, and no unanswered follow-up offer.",
      optional_followup: "The PR is done, but the agent offered an optional next step or noted non-blocking follow-up/deferred work the user might want to spin off.",
      required_followup: "A required post-merge action is still pending (deploy/release verification, migration, waiting on CI publish, or an explicitly committed next phase).",
    },
  },
} as const;

export type MergedPrFollowUpJudgeDeps = {
  decide: JevService["decide"] | null | undefined;
  logger: Logger;
  setVerdict: (sessionId: string, verdict: SessionPrFollowUpVerdict) => void;
  nowIso?: () => string;
};

export function createMergedPrFollowUpJudge(deps: MergedPrFollowUpJudgeDeps) {
  const { decide, logger } = deps;
  const nowIso = deps.nowIso ?? (() => new Date().toISOString());
  const inFlight = new Set<string>();
  const lastJudgedKeyBySession = new Map<string, string>();

  return (args: {
    sessionId: string;
    prNumber: number | null;
    prTitle: string | null;
    turnKey: string;
    statusNote: string | null;
    reply: string;
    isUnchanged: () => boolean;
  }): void => {
    if (!decide) return;
    const { sessionId } = args;
    if (inFlight.has(sessionId)) return;
    if (!args.reply.trim() && !(args.statusNote ?? "").trim()) return;

    const dedupeKey = `${args.prNumber ?? "none"}:${args.turnKey}`;
    if (lastJudgedKeyBySession.get(sessionId) === dedupeKey) return;

    const state = [
      `Merged PR: ${args.prNumber != null ? `#${args.prNumber}` : "merged"}${args.prTitle ? ` — ${clipHead(args.prTitle, MAX_TITLE_CHARS)}` : ""}`,
      ...(args.statusNote?.trim() ? [`Status note: ${clipHead(args.statusNote, MAX_TITLE_CHARS)}`] : []),
      "Latest agent reply:",
      clipTail(args.reply, MAX_REPLY_CHARS),
    ].join("\n");

    inFlight.add(sessionId);
    lastJudgedKeyBySession.set(sessionId, dedupeKey);
    pruneMapOldest(lastJudgedKeyBySession, MAX_TRACKED_SESSIONS);

    void decide({
      feature: "pr_followup",
      priority: "background",
      state,
      questions: PR_FOLLOWUP_QUESTIONS,
    })
      .then((answers) => {
        if (!answers) return;
        const { choice, confidence } = answers.followup;
        if (confidence < PR_FOLLOWUP_CONFIDENCE) return;
        if (choice !== "clean_done" && choice !== "optional_followup" && choice !== "required_followup") {
          return;
        }
        if (!args.isUnchanged()) return;
        deps.setVerdict(sessionId, {
          kind: choice,
          prNumber: args.prNumber,
          updatedAt: nowIso(),
        });
        logger.info("agent_chat.pr_followup_judged", {
          sessionId,
          prNumber: args.prNumber,
          verdict: choice,
          confidence: Number(confidence.toFixed(3)),
        });
      })
      .catch((error) => {
        logger.warn("agent_chat.pr_followup_check_failed", {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        inFlight.delete(sessionId);
      });
  };
}
