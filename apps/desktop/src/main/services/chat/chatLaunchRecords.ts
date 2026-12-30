import fs from "node:fs";
import path from "node:path";
import type { ChatLaunchArgs, ChatLaunchChatArgs, ChatLaunchLaneConfig, ChatLaunchSnapshot, LaneCreator } from "../../../shared/types";
import { normalizeLaneCreator } from "../../../shared/laneCreator";
import { normalizeLaneStart, type LaneStart } from "../../../shared/laneStart";
import { isChatLaunchTerminal } from "../../../shared/chatLaunch";
import { normalizeChatLaunchLaneMode } from "./chatLaunchArgs";
import type { Logger } from "../logging/logger";
import { getErrorMessage } from "../shared/utils";
import { BRAND } from "../../../shared/brand";

/**
 * On-disk records for the chat-launch service (`.ade/cache/chat-launches/`),
 * so a restart mid-launch surfaces an honest "interrupted" failure with Retry
 * instead of a spinner that never ends.
 */

export type ChatLaunchRecord = {
  openingSubmit?: import("../../../shared/sessionInputOrigin").CliOpeningSubmit;
  // Kept on each snapshot, including queued progress events. A delayed
  // failure from before the claim must never acquire the new revision.
  snapshot: ChatLaunchSnapshot & { cliSignInResumedAt?: number };
  chat: ChatLaunchChatArgs | null;
  cli?: ChatLaunchArgs["cli"];
  /**
   * Where the new lane starts, fixed when the launch began (the config's own
   * start, else the project's default then). Null for an existing branch.
   */
  start: LaneStart | null;
  /** Explicit lane recipe (start/existing branch/template/color), or null for the project's defaults. */
  laneConfig: ChatLaunchLaneConfig | null;
  provider: string | null;
  /** Who started the launch, recorded on its lane (`ChatLaunchArgs.createdBy`); absent in older records. */
  createdBy?: LaneCreator | null;
  templateId: string | null;
  /** The start branch came with a clone seconds ago (`ChatLaunchArgs.startFetched`): no Fetch stage. */
  startFetched?: boolean;
  messageSent: boolean;
  startNowRequested: boolean;
  /** Closed hot-spare pool outcome for launch analytics (`hit` | `miss` | `fallback` | `off`). */
  hotSpare?: "hit" | "miss" | "fallback" | "off";
  /** Closed background-setup mode for launch analytics (`steps` | `start_now` | `none`). */
  backgroundSetup?: "steps" | "start_now" | "none";
  /** A checkout already ran once, so a retry must first clear its leftovers. */
  checkoutAttempted: boolean;
  /**
   * The setup filled the disk and the host made room (an ADE Cloud computer
   * grows its disk, which restarts it): resume this launch's setup after a
   * restart. Written when the grow is asked for, kept while setup runs again
   * (a grow may restart the computer more than once), and cleared once the
   * environment stage settles, on Cancel and on Retry. `at` is when this
   * grow's mark was written; `resumes` counts the restarts it resumed after.
   */
  roomMark?: ChatLaunchRoomMark | null;
  /** Written by beta.34 (one resume, then cleared): read once as a mark of its own. */
  awaitingRoom?: boolean;
};

/**
 * `kind`: what the host is making room in. Absent is the disk (a grow);
 * `memory` is an ADE Cloud computer moving up a size for its setup
 * (`cloudSetupUpsize.ts`), to the size `to` names (`CloudAutoSizeStep.to`;
 * absent from an older brain: Medium). Either restarts the computer.
 * `checking`: that move isn't asked for yet, and may be refused, so a restart
 * now is no sign of a bigger computer.
 */
export type ChatLaunchRoomMark = { at: string; resumes: number; kind?: "memory"; to?: string; checking?: true };

/** A launch waiting for room is resumed after this many restarts at most; the next one reads as interrupted. */
export const CHAT_LAUNCH_ROOM_MAX_RESUMES = 3;
/** Nor once its mark is this old: a computer asleep for days doesn't rerun a stale setup when it wakes. */
export const CHAT_LAUNCH_ROOM_MAX_AGE_MS = 60 * 60_000;

/**
 * The record's mark; null when none. An older ADE's `awaitingRoom` reads as a mark
 * dated at the record's last update (not now), so a beta.34 record whose brain
 * never booted again after the grow is held to the same age cap.
 */
function roomMarkOf(record: ChatLaunchRecord): ChatLaunchRoomMark | null {
  const mark = record.roomMark;
  if (mark && typeof mark.at === "string" && typeof mark.resumes === "number") {
    return { at: mark.at, resumes: mark.resumes, ...(mark.kind === "memory" ? { kind: "memory" as const, ...(typeof mark.to === "string" ? { to: mark.to } : {}), ...(mark.checking === true ? { checking: true as const } : {}) } : {}) };
  }
  if (record.awaitingRoom === true) return { at: record.snapshot.updatedAt, resumes: 0 };
  return null;
}

/**
 * Whether a reloaded record goes on after a restart: `resume` while its setup
 * waits for room within the bound, `cap` or `age` when the bound turns it
 * into an interrupted launch, null when it has no mark (or isn't running).
 */
export function chatLaunchRoomVerdict(record: ChatLaunchRecord, nowMs: number): { kind: "resume" | "cap" | "age"; mark: ChatLaunchRoomMark; ageMs: number } | null {
  if (record?.snapshot?.phase !== "running") return null;
  const mark = roomMarkOf(record);
  if (!mark) return null;
  const at = Date.parse(mark.at);
  const ageMs = Number.isFinite(at) ? nowMs - at : Number.POSITIVE_INFINITY;
  if (!(ageMs >= 0 && ageMs < CHAT_LAUNCH_ROOM_MAX_AGE_MS)) return { kind: "age", mark, ageMs };
  if (mark.resumes >= CHAT_LAUNCH_ROOM_MAX_RESUMES) return { kind: "cap", mark, ageMs };
  return { kind: "resume", mark, ageMs };
}

function roomRefused(kind: "cap" | "age", mark: ChatLaunchRoomMark): { stage: string; launch: string } {
  const after = mark.kind !== "memory" ? "after the disk grew" : mark.checking ? "after it ran out of memory" : `after ${BRAND.NAME} moved the computer to a bigger size`;
  return kind === "cap"
    ? {
      stage: `Interrupted: ${BRAND.NAME} restarted ${CHAT_LAUNCH_ROOM_MAX_RESUMES + 1} times while setup ran again ${after}.`,
      launch: `Setup kept being interrupted by restarts ${after}. Retry to set up again.`,
    }
    : {
      stage: `Interrupted: setup was waiting to run again ${after}, and the computer was off too long.`,
      launch: `Setup was waiting to run again ${after}, but too much time went by. Retry to set up again.`,
    };
}

/**
 * Progress publishes skip the disk write, so the persisted `sequence` can trail
 * what clients already hold by however many progress ticks ran. A reloaded
 * record jumps this far ahead so its "interrupted" snapshot is not dropped by
 * the clients' merge-by-sequence.
 */
const RELOAD_SEQUENCE_JUMP = 1_000_000;

/** The error of a launch that a restart cut short, with nothing else wrong. */
export const CHAT_LAUNCH_INTERRUPTED = `Setup was interrupted when ${BRAND.NAME} restarted.`;

/**
 * Bring a persisted record back after a restart, or return null to drop it.
 * Finished launches are dropped unless they still owe the chat a queued
 * message or a resumed CLI report. A mid-flight launch is marked failed, except
 * one waiting for room on the disk, which goes on.
 */
function reviveChatLaunchRecord(record: ChatLaunchRecord, nowIso: string): ChatLaunchRecord | null {
  const snapshot = record?.snapshot;
  if (!snapshot || typeof snapshot.launchId !== "string") return null;
  const owesMessages = snapshot.phase === "completed" && (snapshot.queuedMessages?.length ?? 0) > 0;
  // The PTY may have started just before the host stopped. A reattached
  // follower can report that fact with its original fence, never start it again.
  const resumedCli = snapshot.cliSignInResumedAt && snapshot.kind === "cli"
    && snapshot.sessionId === snapshot.launchId && snapshot.sessionCreated && snapshot.agentStarted
    && record.messageSent && snapshot.stages.some(stage => stage.id === "agent" && stage.status === "done");
  if (resumedCli && snapshot.phase === "running") {
    snapshot.phase = "completed";
    snapshot.endedAt = nowIso;
  }
  if (isChatLaunchTerminal(snapshot.phase) && !owesMessages && !resumedCli) return null;
  const room = chatLaunchRoomVerdict(record, Date.parse(nowIso));
  record.roomMark = room?.kind === "resume" ? room.mark : null;
  delete record.awaitingRoom;
  const openStages = snapshot.stages.filter((stage) => stage.status === "running" || stage.status === "pending");
  if (room?.kind !== "resume" && snapshot.agentStarted && openStages.length > 0 && openStages.every((stage) => stage.id === "environment")) {
    // The agent already worked in the lane while setup ran on (background
    // steps, or Start now): only the setup was cut short. A failed launch
    // would offer Retry, which reruns the whole setup under the agent's edits.
    for (const stage of openStages) {
      stage.status = "warning";
      stage.endedAt = nowIso;
      stage.error = `Setup was interrupted when ${BRAND.NAME} restarted. The agent kept working; run the lane's setup again if a build needs it.`;
    }
    snapshot.phase = "completed";
    snapshot.endedAt = snapshot.endedAt ?? nowIso;
    snapshot.updatedAt = nowIso;
  } else if (room?.kind !== "resume" && (snapshot.phase === "running" || snapshot.phase === "awaiting-client")) {
    // The process that ran it is gone. Say so instead of spinning forever.
    const refused = room ? roomRefused(room.kind, room.mark) : null;
    const running = snapshot.stages.find((stage) => stage.status === "running");
    if (running) {
      running.status = "failed";
      running.endedAt = nowIso;
      running.error = refused?.stage ?? `Interrupted when ${BRAND.NAME} restarted.`;
    }
    snapshot.phase = "failed";
    snapshot.error = refused?.launch ?? CHAT_LAUNCH_INTERRUPTED;
    snapshot.updatedAt = nowIso;
  }
  snapshot.sequence += RELOAD_SEQUENCE_JUMP;
  record.checkoutAttempted = record.checkoutAttempted === true;
  // Records written by an earlier ADE named the modes root/import and carried
  // no start. An adopted branch must stay "existing": its cleanup keeps the
  // user's branch.
  if (record.laneConfig) {
    record.laneConfig = { ...record.laneConfig, mode: normalizeChatLaunchLaneMode(record.laneConfig.mode) ?? "new" };
  }
  record.start = record.laneConfig?.mode === "existing" ? null : normalizeLaneStart(record.start);
  record.createdBy = normalizeLaneCreator(record.createdBy);
  return record;
}

export function createChatLaunchRecordStore(args: { launchesDir: string; logger: Logger }) {
  const { launchesDir, logger } = args;
  const recordPath = (launchId: string) => path.join(launchesDir, `${launchId}.json`);

  /** Recovery may consume only the opening actually saved on this computer. */
  const matchesPersisted = (record: ChatLaunchRecord): boolean => {
    try {
      const saved = JSON.parse(fs.readFileSync(recordPath(record.snapshot.launchId), "utf8"));
      return JSON.stringify(saved) === JSON.stringify(record);
    } catch {
      return false;
    }
  };

  /** Writes the record (whole, by rename); false when it couldn't (a full disk), and the old copy stays. */
  const persist = (record: ChatLaunchRecord): boolean => {
    const target = recordPath(record.snapshot.launchId);
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(launchesDir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(record));
      fs.renameSync(tmp, target);
      return true;
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      logger.warn("chat_launch.persist_failed", { launchId: record.snapshot.launchId, error: getErrorMessage(error) });
      return false;
    }
  };

  const unpersist = (launchId: string): void => {
    try {
      fs.rmSync(recordPath(launchId), { force: true });
    } catch {
      // best effort
    }
  };

  /** Every record worth keeping, revived (and re-persisted); the other records are deleted. */
  const loadAll = (nowIso: string): ChatLaunchRecord[] => {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(launchesDir);
    } catch {
      return [];
    }
    const loaded: ChatLaunchRecord[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const file = path.join(launchesDir, entry);
      try {
        const raw = JSON.parse(fs.readFileSync(file, "utf8")) as ChatLaunchRecord;
        // A record is named after its launch; any other file is not this store's to delete.
        if (typeof raw?.snapshot?.launchId !== "string" || file !== recordPath(raw.snapshot.launchId)) continue;
        const room = chatLaunchRoomVerdict(raw, Date.parse(nowIso));
        if (room && room.kind !== "resume") {
          logger.warn("chat_launch.environment_resume_refused", {
            launchId: raw.snapshot.launchId,
            reason: room.kind,
            resumes: room.mark.resumes,
            ageMs: Number.isFinite(room.ageMs) ? Math.round(room.ageMs) : null,
          });
        }
        const record = reviveChatLaunchRecord(raw, nowIso);
        if (!record) {
          fs.rmSync(file, { force: true });
          continue;
        }
        persist(record);
        loaded.push(record);
      } catch (error) {
        logger.warn("chat_launch.load_failed", { file, error: getErrorMessage(error) });
      }
    }
    return loaded;
  };

  return { persist, unpersist, loadAll, matchesPersisted };
}
