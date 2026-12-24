import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CloudLaunchRecord } from "../../../../../account-directory/src/cloud/contract";
import { providerDisplayLabel } from "../../../shared/pendingInputLabels";
import type { BotId, BotSummary } from "../../../shared/types/bots";
import { plainErrorText } from "../../lib/plainError";
import { useDocumentVisible } from "../../lib/useDocumentVisible";
import { isWebClientMode } from "../../lib/webClientMode";
import { forgetBotSendQueued, noteBotStartFailed, refreshBots, useBotSendQueued } from "../../state/botsStore";
import type { MachineBoundAgentChatApi } from "../chat/agentChatApi";
import type { ScoutStart } from "../chat/cto/scoutStart";
import { refreshCloudMachines } from "../remoteTargets/useCloudMachines";
import { getBotActiveLaunchId, hasHeldStarts, noteBotActiveLaunchId, subscribeBotActiveLaunch } from "./botAgentChatApi";
import type { BotHomeView } from "./botHome";

const LAUNCH_POLL_MS = 2_500;
const LAUNCH_POLL_MAX_MS = 30_000;
/** How long DAEX Web answers from the settings it read last (`SETTINGS_CACHE_TTL_MS`). */
const LIST_KEPT_MS = 15_000;
/** A launch the account does not know after this many reads was never made (its start call failed on the way). */
const LAUNCH_UNKNOWN_READS_MAX = 72;

function launchEnded(state: string | null | undefined): boolean {
  return state === "failed" || state === "cancelled";
}

/** What the start waits for now, in the words of any cloud chat (`cloudQueueWaitLine`). */
function startLabel(record: CloudLaunchRecord | null, agentLabel: string): string {
  const stage = (id: string) => record?.stages.find((entry) => entry.id === id)?.status ?? null;
  if (record?.state === "done" || record?.state === "running" || stage("join") === "done") return `Starting ${agentLabel}…`;
  if (record?.state === "joined" || stage("join") === "running" || stage("computer") === "done") return "Computer is awake · connecting…";
  return "Starting a new computer…";
}

/**
 * Follows a DAEX Cloud scout's computer while it starts for a first message.
 * `start` is what the chat shows meanwhile; `instanceId` is the computer, for
 * the header, before the scout's home names it. No polling and no timers at rest.
 */
export function useBotCloudLaunch({
  bot,
  home,
  agentChat,
  agentProvider,
  turnActive,
  signedOut,
}: {
  bot: BotSummary;
  home: BotHomeView;
  agentChat: MachineBoundAgentChatApi;
  /** The agent that starts there, for the wait's words. */
  agentProvider: string | null;
  /** A turn runs in the scout's live chat: the message got there. */
  turnActive: boolean;
  /** Its computer lost its sign-in: nothing starts before the person signs it in again. */
  signedOut: boolean;
}): { start: ScoutStart | null; instanceId: string | null } {
  const botId: BotId = bot.id;
  const visible = useDocumentVisible();
  const queued = useBotSendQueued(botId);
  const [launchId, setLaunchId] = useState<string | null>(() => getBotActiveLaunchId(botId));
  const [record, setRecord] = useState<CloudLaunchRecord | null>(null);
  const startedAtRef = useRef<number | null>(null);
  const unknownReadsRef = useRef<{ launchId: string; count: number } | null>(null);
  const loggedFailureLaunchRef = useRef<string | null>(null);

  // Follow launch starts made in this window (desktop or web).
  useEffect(() => {
    setLaunchId(getBotActiveLaunchId(botId));
    return subscribeBotActiveLaunch((changedId, cleared) => {
      if (changedId !== botId) return;
      const next = getBotActiveLaunchId(botId);
      setLaunchId(next);
      // A new start, or messages taken back: how the last start ended is over.
      if (next || cleared) {
        setRecord((held) => (held && held.launchId === next ? held : null));
        noteBotStartFailed(botId, false);
      }
    });
  }, [botId]);

  // The turn says the rest: the wait ends the moment one runs.
  useEffect(() => {
    if (queued && turnActive) forgetBotSendQueued(botId);
  }, [botId, queued, turnActive]);

  // It has a chat on a computer: the chat's own queue says what a message waits for.
  const hasChat = Boolean(home.machineKey && bot.status?.sessionId);

  // A page opened again: a launch in progress, or one that failed while a message still waits for it.
  useEffect(() => {
    if (home.kind !== "cloud" || home.live || launchId || hasChat) return undefined;
    const accountCall = window.ade?.adeCloud?.accountCall;
    if (!accountCall) return undefined;
    let cancelled = false;
    void (async () => {
      const listed = await accountCall({ call: "activeLaunches", botId });
      const candidates = (listed.ok ? listed.result?.launches ?? [] : [])
        .filter((entry) => entry.kind === "bot" && (!entry.bot || entry.bot.botId === botId));
      for (const candidate of candidates) {
        if (cancelled) return;
        const detail = await accountCall({ call: "botLaunchStatus", launchId: candidate.launchId });
        if (!detail.ok || detail.result?.bot?.botId !== botId || detail.result.state === "done") continue;
        const ended = launchEnded(detail.result.state);
        if (ended && !(await hasHeldStarts(botId))) return;
        if (cancelled || getBotActiveLaunchId(botId)) return;
        if (!ended) noteBotActiveLaunchId(botId, detail.result.launchId);
        setRecord(detail.result);
        return;
      }
    })().catch((error) => {
      // Best effort: a launch started in this window is followed anyway.
      console.warn("[bots] checking active cloud launches failed", { botId, error });
    });
    return () => { cancelled = true; };
  }, [botId, hasChat, home.kind, home.live, launchId]);

  const settled = !queued && (home.live || hasChat);
  useEffect(() => {
    if (!settled) return;
    if (launchId) noteBotActiveLaunchId(botId, null);
    setRecord(null);
  }, [botId, launchId, settled]);

  // Read the launch only while it is in progress and the window is visible.
  useEffect(() => {
    if (!launchId || home.kind !== "cloud" || settled || !visible) return undefined;
    const accountCall = window.ade?.adeCloud?.accountCall;
    if (!accountCall) return undefined;
    let cancelled = false;
    let retryMs = LAUNCH_POLL_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const logFailureOnce = (detail: unknown) => {
      if (loggedFailureLaunchRef.current === launchId) return;
      loggedFailureLaunchRef.current = launchId;
      console.warn("[bots] reading cloud launch status failed", { botId, launchId, detail });
    };
    const poll = async () => {
      let thrown: unknown = null;
      const answer = await accountCall({ call: "botLaunchStatus", launchId }).catch((error: unknown) => {
        thrown = error;
        return null;
      });
      if (cancelled) return;
      if (answer?.ok && answer.result) {
        retryMs = LAUNCH_POLL_MS;
        unknownReadsRef.current = { launchId, count: 0 };
        setRecord(answer.result);
        if (launchEnded(answer.result.state)) {
          noteBotActiveLaunchId(botId, null);
          forgetBotSendQueued(botId);
          return;
        }
        if (answer.result.state === "done") return;
        timer = setTimeout(() => void poll(), LAUNCH_POLL_MS);
        return;
      }
      if (answer && (answer.ok || answer.status === 404)) {
        retryMs = LAUNCH_POLL_MS;
        const count = (unknownReadsRef.current?.launchId === launchId ? unknownReadsRef.current.count : 0) + 1;
        unknownReadsRef.current = { launchId, count };
        if (count >= LAUNCH_UNKNOWN_READS_MAX) {
          noteBotActiveLaunchId(botId, null);
          return;
        }
        timer = setTimeout(() => void poll(), LAUNCH_POLL_MS);
        return;
      }
      if (answer && (answer.status === 401 || answer.status === 403)) {
        logFailureOnce({ status: answer.status, message: answer.message });
        return;
      }
      logFailureOnce(thrown ?? (answer ? { status: answer.status, message: answer.message } : "no response"));
      const wait = retryMs;
      retryMs = Math.min(retryMs * 2, LAUNCH_POLL_MAX_MS);
      timer = setTimeout(() => void poll(), wait);
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [botId, home.kind, launchId, settled, visible]);

  // The account's computer list feeds the header's pill and the chat's wait words.
  const instanceId = record?.instanceId ?? null;
  const recordState = record?.state ?? null;
  useEffect(() => {
    if (instanceId) refreshCloudMachines();
  }, [instanceId, recordState]);

  // Nothing may tell DAEX Web that the new computer has its chat: read the scouts list when the start is done.
  // The first answer can be one this page got shortly before, so it reads once more.
  const chatIsNews = isWebClientMode() && recordState === "done" && !hasChat;
  useEffect(() => {
    if (!chatIsNews) return undefined;
    void refreshBots();
    const again = setTimeout(() => void refreshBots(), LIST_KEPT_MS);
    return () => clearTimeout(again);
  }, [chatIsNews]);

  const ended = home.kind === "cloud" && !hasChat && launchEnded(recordState);
  // The list says it too, and keeps it when this page closes: a new start, a Cancel or a chat ends it.
  useEffect(() => {
    if (ended) noteBotStartFailed(botId, true);
    else if (settled) noteBotStartFailed(botId, false);
  }, [botId, ended, settled]);
  const waiting = home.kind === "cloud" && !settled && !turnActive && !signedOut && !ended
    && (Boolean(launchId) || (queued && !hasChat));
  if (!waiting) startedAtRef.current = null;
  else startedAtRef.current ??= Date.now();
  // A page opened during a start counts from the start, not from the opening.
  const createdAt = Number(record?.createdAt ?? Number.NaN);
  const sinceMs = waiting && startedAtRef.current != null
    ? Number.isFinite(createdAt) ? Math.min(createdAt, startedAtRef.current) : startedAtRef.current
    : null;
  const label = waiting ? startLabel(record, providerDisplayLabel(agentProvider, "the agent")) : null;
  const reason = ended
    ? [record?.error || (recordState === "cancelled" ? "Its start was cancelled." : "Try again in a moment."), record?.endNote].filter(Boolean).join(" ")
    : null;
  const retry = useCallback(async () => {
    try {
      await agentChat.retryHeldSends?.();
      return null;
    } catch (error) {
      return plainErrorText(error, "The computer couldn't start again.");
    }
  }, [agentChat]);
  // One object while nothing changes: the transcript reads it.
  const start = useMemo<ScoutStart | null>(() => {
    if (label != null && sinceMs != null) return { waiting: { label, sinceMs }, failure: null };
    return reason != null ? { waiting: null, failure: { reason, retry } } : null;
  }, [label, reason, retry, sinceMs]);
  return { start, instanceId };
}
