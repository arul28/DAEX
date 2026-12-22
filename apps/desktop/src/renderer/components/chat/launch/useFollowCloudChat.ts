import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { CloudLaunchRecord } from "../../../../shared/accountCloudLaunches";
import { BRAND } from "../../../../shared/brand";
import { extractError } from "../../../lib/format";
import { navigateToAppTarget } from "../../../lib/openExternal";
import { workChatPath } from "../../../lib/workChatPath";
import { markCloudLaunchFollowed, type AccountCloudLaunchEntry } from "../../../state/accountCloudLaunches";
import { useAdeCloudLaneComputers } from "../../../state/adeCloudLaneIndex";
import { useRetainedCrossMachineSlices } from "../../../state/crossMachineLanes";
import { useOptionalWebWorkspace, useWebMachines } from "../../../webclient/workspace/WebWorkspaceContext";
import { showToast } from "../../app/toast/toastStore";
import { captureCloudChatAutoOpened } from "../../home/homeAnalytics";
import { refreshCloudMachines } from "../../remoteTargets/useCloudMachines";

/** How many 5 s reads we wait for a new cloud computer to be listed before showing recovery. */
const OPEN_CHAT_READS = 12;
/** How long we wait for a just-connected cloud computer's chat to appear in retained slices. */
const CONNECTED_CHAT_WAIT_MS = 15_000;

/** Launch IDs already auto-opened once in this tab so we never hijack navigation twice. */
const consumedAutoFollowIds = new Set<string>();

/**
 * Shared follow hook for account-backed DAEX Cloud launches (used by
 * `WebCloudSetupCards` and manual "Open chat" recovery).
 *
 * When a foreground launch started in this tab reaches `running` or `done`
 * with a `sessionId`, automatically connects to its cloud computer (on Web),
 * waits for the session in retained cross-machine slices, and navigates to the
 * chat once. If the window is hidden, defers navigation until visible again.
 * Exposes `openLaunchChat` for manual recovery and `timedOutLaunchId` when
 * machine listing times out.
 */
export function useFollowCloudChat(args: {
  entries: readonly AccountCloudLaunchEntry[];
  /** Auto-open launches started in this tab once their chat is ready. */
  autoFollow?: boolean;
}) {
  const { entries, autoFollow = true } = args;
  const cloudIndex = useAdeCloudLaneComputers();
  const workspace = useOptionalWebWorkspace();
  const navigate = useNavigate();
  const webMachines = useWebMachines();
  const slices = useRetainedCrossMachineSlices();

  const [opening, setOpening] = useState<{ record: CloudLaunchRecord; manual: boolean } | null>(null);
  const [connectedChat, setConnectedChat] = useState<{
    launchId: string;
    sessionId: string;
    laneId: string | null;
    manual: boolean;
  } | null>(null);
  const [timedOutLaunchId, setTimedOutLaunchId] = useState<string | null>(null);

  const startedRef = useRef<string | null>(null);
  const currentOpenRef = useRef<string | null>(null);
  const autoFollowStartedAtRef = useRef<Map<string, number>>(new Map());
  const deferredNavRef = useRef<{ launchId: string; path: string } | null>(null);

  useEffect(() => () => {
    currentOpenRef.current = null;
    deferredNavRef.current = null;
  }, []);

  // If the tab was hidden when the chat became ready, open it when visible again.
  useEffect(() => {
    const flushDeferred = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      const pending = deferredNavRef.current;
      if (!pending) return;
      deferredNavRef.current = null;
      if (currentOpenRef.current === pending.launchId) {
        currentOpenRef.current = null;
        const startedAt = autoFollowStartedAtRef.current.get(pending.launchId);
        autoFollowStartedAtRef.current.delete(pending.launchId);
        if (startedAt != null) {
          captureCloudChatAutoOpened({ outcome: "opened", waitMs: Date.now() - startedAt });
        }
        navigate(pending.path);
        markCloudLaunchFollowed(pending.launchId);
      }
    };
    document.addEventListener("visibilitychange", flushDeferred);
    window.addEventListener("focus", flushDeferred);
    return () => {
      document.removeEventListener("visibilitychange", flushDeferred);
      window.removeEventListener("focus", flushDeferred);
    };
  }, [navigate]);

  const machineOf = useCallback((record: CloudLaunchRecord) => {
    const machineKey = cloudIndex.computers
      .find((computer) => computer.instanceId === record.instanceId)
      ?.machineKey?.toLowerCase();
    return machineKey
      ? webMachines.find((machine) => machine.accountMachine?.machineKey?.toLowerCase() === machineKey) ?? null
      : null;
  }, [cloudIndex.computers, webMachines]);

  const beginOpen = useCallback((record: CloudLaunchRecord, manual: boolean) => {
    if (!record.sessionId) return;
    setTimedOutLaunchId((current) => (current === record.launchId ? null : current));
    if (!manual) {
      autoFollowStartedAtRef.current.set(record.launchId, Date.now());
    }
    if (!workspace) {
      consumedAutoFollowIds.add(record.launchId);
      if (!manual) {
        autoFollowStartedAtRef.current.delete(record.launchId);
        captureCloudChatAutoOpened({ outcome: "opened", waitMs: 0 });
      }
      navigateToAppTarget({ kind: "chat", sessionId: record.sessionId, laneId: record.laneId ?? null });
      markCloudLaunchFollowed(record.launchId);
      return;
    }
    currentOpenRef.current = record.launchId;
    setOpening({ record, manual });
  }, [workspace]);

  const openLaunchChat = useCallback((record: CloudLaunchRecord) => {
    beginOpen(record, true);
  }, [beginOpen]);

  // Automatically follow the newest foreground launch started in this tab once its session exists.
  useEffect(() => {
    if (!autoFollow || opening || connectedChat) return;
    const readyEntry = entries.find((entry) => {
      const record = entry.record;
      if (!entry.startedHere || !record?.sessionId) return false;
      if (record.state !== "running" && record.state !== "done") return false;
      if (consumedAutoFollowIds.has(record.launchId)) return false;
      return true;
    });
    if (!readyEntry?.record) return;
    consumedAutoFollowIds.add(readyEntry.record.launchId);
    beginOpen(readyEntry.record, false);
  }, [autoFollow, beginOpen, connectedChat, entries, opening]);

  const openingMachine = opening ? machineOf(opening.record) : null;
  const openingListed = openingMachine != null;

  useEffect(() => {
    if (!opening || !openingMachine || !workspace || startedRef.current === opening.record.launchId) return;
    startedRef.current = opening.record.launchId;
    const { record, manual } = opening;
    void workspace.connectMachineEntry(openingMachine).then(
      () => {
        if (record.sessionId && currentOpenRef.current === record.launchId) {
          setConnectedChat({
            launchId: record.launchId,
            sessionId: record.sessionId,
            laneId: record.laneId ?? null,
            manual,
          });
        }
      },
      (error: unknown) => {
        setTimedOutLaunchId(record.launchId);
        if (!manual) {
          const startedAt = autoFollowStartedAtRef.current.get(record.launchId);
          autoFollowStartedAtRef.current.delete(record.launchId);
          if (startedAt != null) {
            captureCloudChatAutoOpened({ outcome: "connect_failed", waitMs: Date.now() - startedAt });
          }
        }
        if (manual) {
          showToast({
            tone: "error",
            title: `Couldn't connect to ${openingMachine.name}`,
            message: extractError(error),
          });
        }
      },
    ).finally(() => {
      startedRef.current = null;
      setOpening((current) => (current?.record.launchId === record.launchId ? null : current));
    });
  }, [opening, openingMachine, workspace]);

  const connectedChatListed = connectedChat != null
    && slices.some((slice) => slice.sessions.some((session) => session.id === connectedChat.sessionId));

  useEffect(() => {
    if (!connectedChat) return;
    const go = () => {
      setConnectedChat(null);
      if (currentOpenRef.current !== connectedChat.launchId) return;
      const targetPath = workChatPath(connectedChat.sessionId, connectedChat.laneId);
      if (typeof document !== "undefined" && document.hidden && !connectedChat.manual) {
        const startedAt = autoFollowStartedAtRef.current.get(connectedChat.launchId);
        if (startedAt != null) {
          captureCloudChatAutoOpened({ outcome: "deferred_hidden", waitMs: Date.now() - startedAt });
        }
        deferredNavRef.current = { launchId: connectedChat.launchId, path: targetPath };
        return;
      }
      if (!connectedChat.manual) {
        const startedAt = autoFollowStartedAtRef.current.get(connectedChat.launchId);
        autoFollowStartedAtRef.current.delete(connectedChat.launchId);
        if (startedAt != null) {
          captureCloudChatAutoOpened({ outcome: "opened", waitMs: Date.now() - startedAt });
        }
      }
      currentOpenRef.current = null;
      navigate(targetPath);
      markCloudLaunchFollowed(connectedChat.launchId);
    };
    if (connectedChatListed) {
      go();
      return;
    }
    const timer = window.setTimeout(go, CONNECTED_CHAT_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [connectedChat, connectedChatListed, navigate]);

  useEffect(() => {
    if (!opening || openingListed) return;
    refreshCloudMachines();
    let reads = 0;
    const timer = window.setInterval(() => {
      reads += 1;
      if (reads >= OPEN_CHAT_READS) {
        window.clearInterval(timer);
        const launchId = opening.record.launchId;
        const wasManual = opening.manual;
        setOpening(null);
        setTimedOutLaunchId(launchId);
        if (!wasManual) {
          const startedAt = autoFollowStartedAtRef.current.get(launchId);
          autoFollowStartedAtRef.current.delete(launchId);
          if (startedAt != null) {
            captureCloudChatAutoOpened({ outcome: "timed_out", waitMs: Date.now() - startedAt });
          }
        }
        if (wasManual) {
          showToast({
            tone: "error",
            title: "Chat is still connecting",
            message: `Its ${BRAND.CLOUD_NAME} computer isn't listed yet. Try again in a moment.`,
          });
        }
        return;
      }
      refreshCloudMachines();
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [opening, openingListed]);

  const followingLaunchId = (opening && !opening.manual ? opening.record.launchId : null)
    ?? (connectedChat && !connectedChat.manual ? connectedChat.launchId : null);
  const openingLaunchId = opening?.record.launchId ?? connectedChat?.launchId ?? null;

  return {
    openLaunchChat,
    openingLaunchId,
    followingLaunchId,
    timedOutLaunchId,
  };
}
