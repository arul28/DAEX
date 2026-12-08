import { BRAND } from "../../../shared/brand";
import { WEEKLY_QUOTA_STOP_PERCENT_USED } from "../../../shared/chatAutoResume";
import type { AutomationRule, AutomationTriggerType } from "../../../shared/types";
import type { Logger } from "../logging/logger";
import type { AdeDb } from "../state/kvDb";

/**
 * Default ceilings on event-triggered automation rules (never touch a person's
 * Run now, a schedule, a test run, or an attended Linear agent session):
 *
 * - Per rolling hour: every event-triggered rule (`maxRunsPerHour` when set on
 *   cloud target, else `EVENT_RULE_DEFAULT_RUNS_PER_HOUR`).
 * - Per rolling day, and per PR / issue / lane / chat per rolling day: only
 *   rules with no `maxRuns` and not one-shot. A user's own `maxRuns` is kept.
 */
export const EVENT_RULE_DEFAULT_RUNS_PER_HOUR = 6;
export const EVENT_RULE_DEFAULT_RUNS_PER_DAY = 20;
export const EVENT_RULE_DEFAULT_RUNS_PER_ENTITY_PER_DAY = 5;
/** Triggers one rule may hold waiting behind its running run; more are dropped. */
export const RULE_MAX_QUEUED_RUNS = 3;
/** After a run ends, events on the PR, issue, lane or chat it worked on still count as its own this long. */
export const RUN_ECHO_GRACE_MS = 3 * 60_000;
/** Weekly window use (percent) at which DAEX stops starting unattended automation runs on that provider. */
export const AUTOMATION_WEEKLY_QUOTA_STOP_PERCENT = WEEKLY_QUOTA_STOP_PERCENT_USED;

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

export type AutomationWeeklyQuotaReader = (args: {
  provider: string;
  instanceId?: string | null;
}) => { usedPercent: number | null; resetsAt?: string | null } | null;

export type AutomationRunawayTrigger = {
  triggerType: AutomationTriggerType;
  author?: string | null;
  laneId?: string | null;
  sessionId?: string | null;
  branch?: string | null;
  repo?: string | null;
  test?: unknown;
  linearAgent?: unknown;
  pr?: { number: number; repo?: string | null; headBranch?: string | null } | null;
  issue?: { number: number; repo?: string | null } | null;
  linear?: { issue?: { id?: string | null } | null } | null;
  session?: { sessionId?: string | null } | null;
};

export type RunFootprint = {
  entity: string | null;
  author: string | null;
  laneId: string | null;
  sessionId: string | null;
  endedAt: number | null;
};

type EventRunMark = { at: number; entity: string | null };

function trimToNull(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed || null;
}

/** A branch name as a lane and a PR both name it (`refs/heads/` and `origin/` dropped). */
export function normalizeBranchName(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim().replace(/^refs\/heads\//, "").replace(/^origin\//, "");
  return trimmed || null;
}

/**
 * The thing an event is about, so runs on it can be counted and its echoes
 * recognised: a PR, an issue, a Linear issue, a chat, a lane, or a branch.
 * Null when the event names none of them (a schedule, most webhooks).
 */
export function triggerEntityKey(trigger: AutomationRunawayTrigger): string | null {
  const repo = (trigger.pr?.repo ?? trigger.issue?.repo ?? trigger.repo ?? "").trim().toLowerCase();
  if (trigger.pr && Number.isFinite(trigger.pr.number)) return `pr:${repo}#${trigger.pr.number}`;
  if (trigger.issue && Number.isFinite(trigger.issue.number)) return `issue:${repo}#${trigger.issue.number}`;
  const linearIssue = trigger.linear?.issue?.id?.trim();
  if (linearIssue) return `linear:${linearIssue}`;
  const sessionId = (trigger.session?.sessionId ?? trigger.sessionId ?? "").trim();
  if (sessionId) return `session:${sessionId}`;
  const laneId = (trigger.laneId ?? "").trim();
  if (laneId) return `lane:${laneId}`;
  const branch = normalizeBranchName(trigger.branch);
  return branch ? `branch:${repo}:${branch}` : null;
}

/** Triggers no runaway guard applies to: a person asked, a clock fired, or someone is talking to the agent. */
export function isAttendedOrScheduledTrigger(trigger: AutomationRunawayTrigger): boolean {
  return trigger.triggerType === "manual"
    || trigger.triggerType === "schedule"
    || Boolean(trigger.linearAgent)
    || Boolean(trigger.test);
}

/**
 * Self-loop origins, active/recent run echo windows, default rolling event
 * ceilings, and the weekly-quota brake for `createAutomationService`.
 */
export function createAutomationRunawayGuard<TTrigger extends AutomationRunawayTrigger>(deps: {
  db: AdeDb;
  logger: Logger;
  projectId: string;
  normalizeTriggerType: (type: AutomationTriggerType) => string;
  normalizeMaxRuns: (value: unknown) => number | undefined;
  ruleMaxRunsPerHour: (rule: AutomationRule) => number | undefined;
  spendCapProviderLabel: (provider: string) => string;
  recordHandoffOrigin: (ruleId: string, sessionId: string) => void;
  ruleCreatedSession: (ruleId: string, sessionId: string) => boolean;
  readWeeklyQuota?: AutomationWeeklyQuotaReader | null;
}) {
  const { db, logger, projectId } = deps;
  const isEchoTriggerType = (type: AutomationTriggerType): boolean => {
    const canonical = deps.normalizeTriggerType(type);
    return canonical.startsWith("github.")
      || canonical.startsWith("linear.")
      || canonical === "git.commit"
      || canonical === "git.push";
  };
  const isCommentOrReviewTrigger = (canonical: string): boolean =>
    canonical.includes("comment") || canonical.includes("review");
  const normalizedAuthor = (value: string | null | undefined): string | null =>
    trimToNull(value)?.toLowerCase() ?? null;

  const laneOriginKey = (laneId: string): string => `automations.lane-origin.v1:${projectId}:${laneId}`;
  const branchOriginKey = (branch: string): string => `automations.branch-origin.v1:${projectId}:${branch}`;
  const eventRunsKey = (ruleId: string): string => `automations.event-runs.v1:${projectId}:${ruleId}`;

  const readKvValue = (key: string): string | null => {
    try {
      return db.get<{ value: string }>(`select value from kv where key = ? limit 1`, [key])?.value ?? null;
    } catch (error) {
      logger.warn("automations.runaway_guard.read_failed", {
        key,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };

  const writeKvValue = (key: string, value: string, context: Record<string, unknown>): void => {
    try {
      db.run(
        `insert into kv(key, value) values (?, ?) on conflict(key) do update set value = excluded.value`,
        [key, value],
      );
    } catch (error) {
      logger.warn("automations.runaway_guard.record_failed", {
        ...context,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const runFootprints = new Map<string, RunFootprint[]>();
  const footprintByTrigger = new WeakMap<TTrigger, RunFootprint>();

  const liveFootprints = (ruleId: string): RunFootprint[] => {
    const nowMs = Date.now();
    const live = (runFootprints.get(ruleId) ?? [])
      .filter((footprint) => footprint.endedAt == null || nowMs - footprint.endedAt < RUN_ECHO_GRACE_MS);
    if (live.length) runFootprints.set(ruleId, live);
    else runFootprints.delete(ruleId);
    return live;
  };

  const readEventRuns = (ruleId: string, nowMs: number): EventRunMark[] => {
    const raw = readKvValue(eventRunsKey(ruleId));
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((mark): mark is EventRunMark =>
        Boolean(mark) && typeof mark.at === "number" && nowMs - mark.at < DAY_MS && nowMs >= mark.at);
    } catch (error) {
      logger.warn("automations.runaway_guard.event_runs_corrupt", {
        automationId: ruleId,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  };

  return {
    recordRunOrigin(
      ruleId: string,
      origin: { sessionId?: string | null; laneId?: string | null; branch?: string | null },
    ): void {
      const sessionId = trimToNull(origin.sessionId);
      if (sessionId) deps.recordHandoffOrigin(ruleId, sessionId);
      const laneId = trimToNull(origin.laneId);
      if (laneId) writeKvValue(laneOriginKey(laneId), ruleId, { automationId: ruleId, laneId });
      const branch = normalizeBranchName(origin.branch);
      if (branch) writeKvValue(branchOriginKey(branch), ruleId, { automationId: ruleId, branch });
    },

    openRunFootprint(rule: AutomationRule, trigger: TTrigger): RunFootprint | null {
      if (isAttendedOrScheduledTrigger(trigger)) return null;
      const footprint: RunFootprint = {
        entity: triggerEntityKey(trigger),
        author: normalizedAuthor(trigger.author),
        laneId: trimToNull(trigger.laneId),
        sessionId: trimToNull(trigger.session?.sessionId) ?? trimToNull(trigger.sessionId),
        endedAt: null,
      };
      runFootprints.set(rule.id, [...liveFootprints(rule.id), footprint]);
      footprintByTrigger.set(trigger, footprint);
      return footprint;
    },

    noteRunFootprint(trigger: TTrigger, patch: { laneId?: string | null; sessionId?: string | null }): void {
      const footprint = footprintByTrigger.get(trigger);
      if (!footprint) return;
      if (trimToNull(patch.laneId)) footprint.laneId = trimToNull(patch.laneId);
      if (trimToNull(patch.sessionId)) footprint.sessionId = trimToNull(patch.sessionId);
    },

    selfCausedReason(rule: AutomationRule, trigger: TTrigger): string | null {
      if (isAttendedOrScheduledTrigger(trigger)) return null;
      const sessionId = trimToNull(trigger.session?.sessionId) ?? trimToNull(trigger.sessionId);
      if (sessionId && deps.ruleCreatedSession(rule.id, sessionId)) return "own-chat";
      const laneId = trimToNull(trigger.laneId);
      if (laneId && readKvValue(laneOriginKey(laneId)) === rule.id) return "own-lane";
      const branch = normalizeBranchName(trigger.pr?.headBranch ?? trigger.branch);
      if (branch && readKvValue(branchOriginKey(branch)) === rule.id) return "own-branch";
      if (!isEchoTriggerType(trigger.triggerType)) return null;
      const entity = triggerEntityKey(trigger);
      const canonicalType = deps.normalizeTriggerType(trigger.triggerType);
      const laneEvent = canonicalType === "git.commit" || canonicalType === "git.push";
      const commentLike = isCommentOrReviewTrigger(canonicalType);
      const incomingAuthor = normalizedAuthor(trigger.author);
      for (const footprint of liveFootprints(rule.id)) {
        const sameTarget = (entity != null && footprint.entity === entity)
          || (laneEvent && laneId != null && footprint.laneId === laneId);
        if (!sameTarget) continue;
        // For human comments/reviews on the same PR or issue, do not drop a
        // different person's reply as an echo: require matching actor, a bot
        // actor, or an unattributed actor. Rolling entity ceilings still bound
        // back-and-forth exchanges.
        if (
          commentLike
          && incomingAuthor != null
          && footprint.author != null
          && incomingAuthor !== footprint.author
          && !incomingAuthor.endsWith("[bot]")
        ) {
          continue;
        }
        return footprint.endedAt == null ? "echo-of-running-run" : "echo-of-recent-run";
      }
      return null;
    },

    checkEventRunCeiling(
      rule: AutomationRule,
      trigger: TTrigger,
    ): { reason: string; message: string } | null {
      if (isAttendedOrScheduledTrigger(trigger)) return null;
      const nowMs = Date.now();
      const marks = readEventRuns(rule.id, nowMs);
      const entity = triggerEntityKey(trigger);
      const perHour = deps.ruleMaxRunsPerHour(rule) ?? EVENT_RULE_DEFAULT_RUNS_PER_HOUR;
      const lastHour = marks.filter((mark) => nowMs - mark.at < HOUR_MS).length;
      if (lastHour >= perHour) {
        return {
          reason: "hourly-ceiling",
          message: `'${rule.name}' already started ${lastHour} runs in the last hour (at most ${perHour}). ${BRAND.NAME} skipped this trigger so a loop cannot use up your plan.`,
        };
      }
      if (rule.oneShot !== true && deps.normalizeMaxRuns(rule.maxRuns) === undefined) {
        if (marks.length >= EVENT_RULE_DEFAULT_RUNS_PER_DAY) {
          return {
            reason: "daily-ceiling",
            message: `'${rule.name}' already started ${marks.length} runs in the last 24 hours (at most ${EVENT_RULE_DEFAULT_RUNS_PER_DAY} without a retry limit). ${BRAND.NAME} skipped this trigger; set a retry limit on the rule to choose your own bound.`,
          };
        }
        const onEntity = entity ? marks.filter((mark) => mark.entity === entity).length : 0;
        if (entity && onEntity >= EVENT_RULE_DEFAULT_RUNS_PER_ENTITY_PER_DAY) {
          return {
            reason: "entity-ceiling",
            message: `'${rule.name}' already ran ${onEntity} times on the same ${entity.split(":")[0]} in the last 24 hours (at most ${EVENT_RULE_DEFAULT_RUNS_PER_ENTITY_PER_DAY}). ${BRAND.NAME} skipped this trigger so a run cannot keep retriggering itself.`,
          };
        }
      }
      return null;
    },

    recordEventRunSlot(rule: AutomationRule, trigger: TTrigger): void {
      if (isAttendedOrScheduledTrigger(trigger)) return;
      const nowMs = Date.now();
      const marks = readEventRuns(rule.id, nowMs);
      const entity = triggerEntityKey(trigger);
      writeKvValue(eventRunsKey(rule.id), JSON.stringify([...marks, { at: nowMs, entity }]), { automationId: rule.id });
    },

    weeklyQuotaRefusal(
      provider: string | null | undefined,
      trigger: TTrigger,
      instanceId?: string | null,
    ): string | null {
      if (!deps.readWeeklyQuota || !provider || trigger.triggerType === "manual" || trigger.test) return null;
      let reading: ReturnType<AutomationWeeklyQuotaReader> = null;
      try {
        reading = deps.readWeeklyQuota({ provider, ...(instanceId?.trim() ? { instanceId: instanceId.trim() } : {}) });
      } catch (error) {
        logger.warn("automations.weekly_quota_read_failed", {
          provider,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
      const used = reading?.usedPercent;
      if (typeof used !== "number" || !Number.isFinite(used) || used < AUTOMATION_WEEKLY_QUOTA_STOP_PERCENT) return null;
      const resetAtMs = reading?.resetsAt ? Date.parse(reading.resetsAt) : Number.NaN;
      const resetText = Number.isFinite(resetAtMs)
        ? ` It runs again after the weekly reset (${new Date(resetAtMs).toISOString()}).`
        : " It runs again after the weekly reset.";
      logger.warn("automations.weekly_quota_brake", { provider, usedPercent: used, triggerType: trigger.triggerType });
      const label = deps.spendCapProviderLabel(provider);
      return used >= 100
        ? `${label}'s weekly limit is used up, so ${BRAND.NAME} did not start this unattended automation run.${resetText}`
        : `${label}'s weekly limit is ${Math.round(used)}% used. ${BRAND.NAME} stops unattended automation runs at ${AUTOMATION_WEEKLY_QUOTA_STOP_PERCENT}% so they cannot use up the rest of your week.${resetText}`;
    },
  };
}
