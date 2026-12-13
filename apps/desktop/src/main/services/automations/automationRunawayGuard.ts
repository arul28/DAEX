import { BRAND } from "../../../shared/brand";
import type { AutomationRule, AutomationTriggerType } from "../../../shared/types";
import type { Logger } from "../logging/logger";
import type { AdeDb } from "../state/kvDb";
import { spawnAncestry } from "../chat/agentSpawnGuard";
import { createPerKeyThrottle } from "../device/deviceMaintenance";
import { setBounded } from "../../../shared/boundedMap";

/**
 * Default emergency ceilings on event-triggered automation rules (never touch
 * a person's Run now or test run, a schedule, or an attended Linear agent
 * session; an agent's Run now or test run counts as an event):
 *
 * - Per rolling hour: every event-triggered rule (`maxRunsPerHour` when set on
 *   cloud target, else `EVENT_RULE_DEFAULT_RUNS_PER_HOUR`).
 * - Per rolling day, and per PR / issue / lane / chat per rolling day: only
 *   rules with no `maxRuns` and not one-shot. A user's own `maxRuns` is kept.
 */
export const EVENT_RULE_DEFAULT_RUNS_PER_HOUR = 40;
export const EVENT_RULE_DEFAULT_RUNS_PER_DAY = 200;
export const EVENT_RULE_DEFAULT_RUNS_PER_ENTITY_PER_DAY = 15;
/** Triggers one rule may hold waiting behind its running run; more are dropped. */
export const RULE_MAX_QUEUED_RUNS = 10;
/** After a run ends, events on the PR, issue, lane or chat it worked on still count as its own this long. */
export const RUN_ECHO_GRACE_MS = 3 * 60_000;
/**
 * How long a run's footprint is kept (in the project kv, so a restart keeps
 * it). Events count as its echo only within `RUN_ECHO_GRACE_MS` of its end;
 * an agent asking from a chat the run worked in (or a chat under it) counts
 * as the rule's own for this whole time.
 */
export const RUN_FOOTPRINT_RETENTION_MS = 24 * 60 * 60_000;
/** Footprints kept per rule; the oldest go first. */
export const RUN_FOOTPRINTS_PER_RULE = 50;

/** Chats whose parent is cached for the own-chat check. */
const PARENT_CACHE_MAX = 2_000;
const PARENT_MISS_TTL_MS = 60_000;
/** One warning per kind this often, so a broken row cannot flood the log. */
const WARN_EVERY_MS = 10 * 60_000;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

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
  /**
   * Set when an agent (not a person) asked for a Run now or a test run: the
   * run is then unattended, held to the event ceilings, and refused when the
   * asking chat is one of the rule's own (or descends from one).
   */
  agentCaller?: { chatSessionId: string | null } | null;
};

export type RunFootprint = {
  entity: string | null;
  author: string | null;
  laneId: string | null;
  sessionId: string | null;
  endedAt: number | null;
  startedAt?: number;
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

/**
 * Triggers no runaway guard applies to: a person asked, a clock fired, or
 * someone is talking to the agent. A Run now or test an agent asked for is
 * not one of them (`agentCaller`).
 */
export function isAttendedOrScheduledTrigger(trigger: AutomationRunawayTrigger): boolean {
  if (trigger.agentCaller) return false;
  return trigger.triggerType === "manual"
    || trigger.triggerType === "schedule"
    || Boolean(trigger.linearAgent)
    || Boolean(trigger.test);
}

function isFootprint(value: unknown): value is RunFootprint {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<RunFootprint>;
  const nullableString = (field: unknown) => field === null || typeof field === "string";
  return nullableString(row.entity) && nullableString(row.author) && nullableString(row.laneId)
    && nullableString(row.sessionId) && (row.endedAt === null || typeof row.endedAt === "number")
    && (row.startedAt === undefined || typeof row.startedAt === "number");
}

/**
 * Self-loop origins, active/recent run echo windows, and default emergency
 * rolling event ceilings for `createAutomationService`.
 */
export function createAutomationRunawayGuard<TTrigger extends AutomationRunawayTrigger>(deps: {
  db: AdeDb;
  logger: Logger;
  projectId: string;
  normalizeTriggerType: (type: AutomationTriggerType) => string;
  normalizeMaxRuns: (value: unknown) => number | undefined;
  ruleMaxRunsPerHour: (rule: AutomationRule) => number | undefined;
  recordHandoffOrigin: (ruleId: string, sessionId: string) => void;
  ruleCreatedSession: (ruleId: string, sessionId: string) => boolean;
  /** Authenticated login(s) the runtime posts under (e.g. GitHub write/read user), lowercase. */
  readOwnActorLogins?: (() => readonly string[]) | null;
  /** The chat that started a chat (its orchestration parent, else its launcher), or null. */
  parentSessionOf?: ((sessionId: string) => string | null) | null;
  now?: () => number;
}) {
  const { db, logger, projectId } = deps;
  const now = deps.now ?? (() => Date.now());
  const warnThrottle = createPerKeyThrottle(WARN_EVERY_MS, now);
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
  const readOwnActors = (): Set<string> => {
    const actors = new Set<string>();
    try {
      for (const raw of deps.readOwnActorLogins?.() ?? []) {
        const normalized = normalizedAuthor(raw);
        if (normalized) actors.add(normalized);
      }
    } catch {
      // ignore actor lookup errors
    }
    return actors;
  };
  const readBranchOrigin = (branch: string): { ruleId: string; at: number | null } | null => {
    const raw = readKvValue(branchOriginKey(branch));
    if (!raw) return null;
    if (raw.startsWith("{")) {
      try {
        const parsed = JSON.parse(raw) as { ruleId?: unknown; at?: unknown };
        if (typeof parsed.ruleId === "string" && parsed.ruleId.trim()) {
          return { ruleId: parsed.ruleId.trim(), at: typeof parsed.at === "number" && Number.isFinite(parsed.at) ? parsed.at : null };
        }
      } catch {
        // fall through to bare string check
      }
    }
    return { ruleId: raw, at: null };
  };

  const laneOriginKey = (laneId: string): string => `automations.lane-origin.v1:${projectId}:${laneId}`;
  const branchOriginKey = (branch: string): string => `automations.branch-origin.v1:${projectId}:${branch}`;
  const eventRunsKey = (ruleId: string): string => `automations.event-runs.v1:${projectId}:${ruleId}`;
  const footprintsKey = (ruleId: string): string => `automations.run-footprints.v1:${projectId}:${ruleId}`;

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

  /**
   * A rule's footprints, kept `RUN_FOOTPRINT_RETENTION_MS` in the project kv.
   * Read once per rule; one still open when read was left by a run a restart
   * cut off, so it ends at the read.
   */
  const runFootprints = new Map<string, RunFootprint[]>();
  const footprintByTrigger = new WeakMap<TTrigger, { ruleId: string; footprint: RunFootprint }>();

  const saveFootprints = (ruleId: string): void => {
    writeKvValue(footprintsKey(ruleId), JSON.stringify(runFootprints.get(ruleId) ?? []), { automationId: ruleId });
  };

  const keepFootprints = (footprints: RunFootprint[], nowMs: number): RunFootprint[] => footprints
    .filter((footprint) => footprint.endedAt == null || nowMs - footprint.endedAt < RUN_FOOTPRINT_RETENTION_MS)
    .slice(-RUN_FOOTPRINTS_PER_RULE);

  const keptFootprints = (ruleId: string): RunFootprint[] => {
    const nowMs = now();
    let stored = runFootprints.get(ruleId);
    if (!stored) {
      stored = [];
      let closedOnLoad = false;
      const raw = readKvValue(footprintsKey(ruleId));
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (Array.isArray(parsed)) {
            stored = parsed.filter(isFootprint).map((footprint) => {
              if (footprint.endedAt != null) return footprint;
              closedOnLoad = true;
              return { ...footprint, endedAt: nowMs };
            });
          }
        } catch (error) {
          if (warnThrottle.take("footprints_corrupt")) {
            logger.warn("automations.runaway_guard.footprints_corrupt", {
              automationId: ruleId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          stored = [];
        }
      }
      const kept = keepFootprints(stored, nowMs);
      runFootprints.set(ruleId, kept);
      // A footprint a restart cut off ends now, on disk too: otherwise every
      // launch would close it again and restart its 24h window and echo grace.
      if (closedOnLoad) saveFootprints(ruleId);
      return kept;
    }
    const kept = keepFootprints(stored, nowMs);
    runFootprints.set(ruleId, kept);
    return kept;
  };

  const inEchoGrace = (footprint: RunFootprint, nowMs: number): boolean =>
    footprint.endedAt == null || nowMs - footprint.endedAt < RUN_ECHO_GRACE_MS;

  /**
   * A chat's parent, cached: it is fixed when the chat starts, and this runs on
   * every event. A chat with no saved row yet is asked again after a minute.
   */
  const parentCache = new Map<string, { parent: string | null; at: number }>();
  const cachedParentOf = (id: string): string | null => {
    const nowMs = now();
    const hit = parentCache.get(id);
    if (hit && (hit.parent !== null || nowMs - hit.at < PARENT_MISS_TTL_MS)) return hit.parent;
    let parent: string | null = null;
    try {
      parent = deps.parentSessionOf?.(id) ?? null;
    } catch (error) {
      if (warnThrottle.take("parent_lookup_failed")) {
        logger.warn("automations.runaway_guard.parent_lookup_failed", {
          sessionId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return null;
    }
    setBounded(parentCache, id, { parent, at: nowMs }, PARENT_CACHE_MAX);
    return parent;
  };

  /**
   * True when `sessionId`, or a chat it descends from, is one this rule made
   * (its handoff/run chats), or a chat one of its runs worked in: a running or
   * just-ended run, or for `wholeRetention` any run kept. A grandchild of the
   * rule's chat is the rule's own as much as the chat.
   */
  const chatIsRulesOwn = (rule: AutomationRule, sessionId: string, wholeRetention = false): boolean => {
    const chain = spawnAncestry(sessionId, cachedParentOf);
    if (chain.some((id) => deps.ruleCreatedSession(rule.id, id))) return true;
    const nowMs = now();
    const recentChats = new Set(keptFootprints(rule.id)
      .filter((footprint) => wholeRetention || inEchoGrace(footprint, nowMs))
      .map((footprint) => footprint.sessionId)
      .filter((id): id is string => Boolean(id)));
    return chain.some((id) => recentChats.has(id));
  };

  /** Triggers whose run already holds a ceiling slot (`recordEventRunSlot`). */
  const slotByTrigger = new WeakSet<TTrigger>();
  const noopRelease = (): void => {};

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
      if (branch) writeKvValue(branchOriginKey(branch), JSON.stringify({ ruleId, at: now() }), { automationId: ruleId, branch });
    },

    openRunFootprint(rule: AutomationRule, trigger: TTrigger): RunFootprint | null {
      if (isAttendedOrScheduledTrigger(trigger)) return null;
      const footprint: RunFootprint = {
        entity: triggerEntityKey(trigger),
        author: normalizedAuthor(trigger.author),
        laneId: trimToNull(trigger.laneId),
        // Only a chat the run itself made or worked in (`noteRunFootprint`). The
        // chat a session event is about is the trigger's subject, already in
        // `entity`; seeding it here made the next event in that same chat (a
        // second limit hit) look like the rule's own and suppressed it.
        sessionId: null,
        endedAt: null,
        startedAt: now(),
      };
      runFootprints.set(rule.id, [...keptFootprints(rule.id), footprint].slice(-RUN_FOOTPRINTS_PER_RULE));
      footprintByTrigger.set(trigger, { ruleId: rule.id, footprint });
      saveFootprints(rule.id);
      return footprint;
    },

    noteRunFootprint(trigger: TTrigger, patch: { laneId?: string | null; sessionId?: string | null }): void {
      const found = footprintByTrigger.get(trigger);
      if (!found) return;
      const { ruleId, footprint } = found;
      let changed = false;
      if (trimToNull(patch.laneId) && footprint.laneId !== trimToNull(patch.laneId)) {
        footprint.laneId = trimToNull(patch.laneId);
        changed = true;
      }
      if (trimToNull(patch.sessionId) && footprint.sessionId !== trimToNull(patch.sessionId)) {
        footprint.sessionId = trimToNull(patch.sessionId);
        changed = true;
      }
      if (changed) saveFootprints(ruleId);
    },

    /** The run that left this footprint ended. */
    closeRunFootprint(ruleId: string, footprint: RunFootprint): void {
      footprint.endedAt = now();
      saveFootprints(ruleId);
    },

    selfCausedReason(rule: AutomationRule, trigger: TTrigger): string | null {
      if (isAttendedOrScheduledTrigger(trigger)) return null;
      const callerChat = trimToNull(trigger.agentCaller?.chatSessionId);
      if (callerChat && chatIsRulesOwn(rule, callerChat, true)) return "own-chat";
      const sessionId = trimToNull(trigger.session?.sessionId) ?? trimToNull(trigger.sessionId);
      if (sessionId && chatIsRulesOwn(rule, sessionId)) return "own-chat";
      const laneId = trimToNull(trigger.laneId);
      if (laneId && readKvValue(laneOriginKey(laneId)) === rule.id) return "own-lane";
      const incomingAuthor = normalizedAuthor(trigger.author);
      const ownActors = readOwnActors();
      const isOwnOrBotActor = (author: string | null): boolean =>
        author != null && (author.endsWith("[bot]") || ownActors.has(author));
      const nowMs = now();
      const footprints = keptFootprints(rule.id).filter((footprint) => inEchoGrace(footprint, nowMs));
      const branch = normalizeBranchName(trigger.pr?.headBranch ?? trigger.branch);
      if (branch) {
        const origin = readBranchOrigin(branch);
        if (origin && origin.ruleId === rule.id) {
          const freshOrigin = origin.at != null && nowMs - origin.at < RUN_ECHO_GRACE_MS;
          const attributedToRule = freshOrigin || footprints.length > 0 || isOwnOrBotActor(incomingAuthor);
          // Only treat branch-origin events as self-caused when attributed to
          // this rule (fresh creation window, active footprint, or own/bot actor).
          // Later human updates to a PR on that branch are not suppressed forever.
          if (attributedToRule && (incomingAuthor == null || ownActors.size === 0 || isOwnOrBotActor(incomingAuthor) || freshOrigin)) {
            return "own-branch";
          }
        }
      }
      if (!isEchoTriggerType(trigger.triggerType)) return null;
      const entity = triggerEntityKey(trigger);
      const canonicalType = deps.normalizeTriggerType(trigger.triggerType);
      const laneEvent = canonicalType === "git.commit" || canonicalType === "git.push";
      const commentLike = isCommentOrReviewTrigger(canonicalType);
      for (const footprint of footprints) {
        const sameTarget = (entity != null && footprint.entity === entity)
          || (laneEvent && laneId != null && footprint.laneId === laneId);
        if (!sameTarget) continue;
        // For human comments/reviews on the same PR or issue: when we know the
        // runtime's own posting login(s), let a DIFFERENT human's reply through
        // while still suppressing replies posted by the runtime's own login or
        // a bot. When own logins are unknown, stay conservative for the 3 min
        // echo window so agent replies under the owner's login cannot loop.
        if (
          commentLike
          && ownActors.size > 0
          && incomingAuthor != null
          && !isOwnOrBotActor(incomingAuthor)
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
      const nowMs = now();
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

    /**
     * Counts this trigger's run toward the rule's ceilings, once per trigger:
     * a caller that reserves the slot before an await (so concurrent requests
     * cannot all pass the check) and the run that later records it share one
     * mark. Returns a release for a run that never started.
     */
    recordEventRunSlot(rule: AutomationRule, trigger: TTrigger): () => void {
      if (isAttendedOrScheduledTrigger(trigger) || slotByTrigger.has(trigger)) return noopRelease;
      const nowMs = now();
      const marks = readEventRuns(rule.id, nowMs);
      const mark: EventRunMark = { at: nowMs, entity: triggerEntityKey(trigger) };
      slotByTrigger.add(trigger);
      writeKvValue(eventRunsKey(rule.id), JSON.stringify([...marks, mark]), { automationId: rule.id });
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const current = readEventRuns(rule.id, now());
        const index = current.findIndex((entry) => entry.at === mark.at && entry.entity === mark.entity);
        if (index < 0) return;
        current.splice(index, 1);
        writeKvValue(eventRunsKey(rule.id), JSON.stringify(current), { automationId: rule.id });
      };
    },
  };
}
