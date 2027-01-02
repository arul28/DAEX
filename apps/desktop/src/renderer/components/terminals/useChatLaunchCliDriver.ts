import { useEffect, useRef } from "react";
import { launchMayOpenItsSession } from "../../lib/draftLaunchJobs";
import type { ImportedSessionOwner } from "./importSessions/contract";
import type { ChatLaunchSnapshot } from "../../../shared/types";
import {
  applyChatLaunchSnapshot,
  getChatLaunchEntry,
  getChatLaunchLocalRecord,
  getChatLaunchOriginClientId,
  useChatLaunchSelector,
} from "../../state/chatLaunchStore";
import { extractError } from "../../lib/format";
import type { WorkPtyLaunchArgs, WorkPtyLaunchResult } from "./cliLaunch";
import { noChatMachineError } from "../chat/chatMachinePin";

/**
 * Compatibility with older brains that still park a CLI launch at
 * `awaiting-client`. Current brains own their PTYs and publish a session id
 * directly. Only the originating window may satisfy a legacy request.
 */

// Launches whose PTY start is in flight. Module-level so a Work remount cannot
// start the same launch twice; an id leaves as soon as the launch leaves
// `awaiting-client`, so a retried launch can be started again.
const inFlight = new Set<string>();
// Local records disappear with their drafts. Remember which ones already
// opened a tab, including those started by the legacy fallback.
const opened = new WeakSet<object>();

const sameString = (a: string, b: string) => a === b;

const LOST_LAUNCH_MESSAGE =
  "This window can no longer start the CLI session (it was reloaded after the launch began). Delete the launch and start it again.";

export function useChatLaunchCliDriver(
  launchPtySession: (args: WorkPtyLaunchArgs) => Promise<WorkPtyLaunchResult>,
  openSession: (ref: { kind: "cli"; sessionId: string }, source: ImportedSessionOwner) => void,
  projectCliLaunchIds: ReadonlySet<string>,
  selectedSetupId: string | null,
): void {
  const launchRef = useRef(launchPtySession);
  launchRef.current = launchPtySession;
  const lastHandoff = useRef<string | null>(null);

  const ready = useChatLaunchSelector((state) => Object.values(state.entries)
    .filter(({ snapshot }) => snapshot.kind === "cli" && snapshot.agentStarted && snapshot.sessionId
      && (!snapshot.cloud || (state.dismissed[snapshot.launchId] !== "person" && projectCliLaunchIds.has(snapshot.launchId)
        && snapshot.cloud.binding && !snapshot.cloud.computerGone)))
    .map(({ launchId }) => launchId).join("\n"), sameString);
  useEffect(() => {
    if (!ready) return;
    for (const id of ready.split("\n")) {
      const record = getChatLaunchLocalRecord(id);
      const snapshot = getChatLaunchEntry(id)?.snapshot;
      if (snapshot?.kind !== "cli" || !snapshot.sessionId || !snapshot.agentStarted || snapshot.phase === "cancelled"
        || (snapshot.cloud && (!snapshot.cloud.binding || snapshot.cloud.computerGone))) continue;
      // A card picked here can have originated in another window, or before a
      // reload. No draft, prompt replay or local-project fallback is needed.
      if (id === selectedSetupId && snapshot.cloud?.binding) {
        if (lastHandoff.current === id || (record && opened.has(record))) continue;
        lastHandoff.current = id;
        if (record) opened.add(record);
        openSession({ kind: "cli", sessionId: snapshot.sessionId }, { binding: snapshot.cloud.binding });
        continue;
      }
      if (!record || opened.has(record) || record.args.mode !== "foreground") continue;
      opened.add(record);
      if (!selectedSetupId && launchMayOpenItsSession(record.newDraftMarkAtSend)) {
        openSession({ kind: "cli", sessionId: snapshot.sessionId }, { binding: snapshot.cloud?.binding ?? record.pin });
      }
    }
  }, [ready, openSession, selectedSetupId]);

  const awaitingSignature = useChatLaunchSelector((state) => {
    const originClientId = getChatLaunchOriginClientId();
    return Object.values(state.entries)
      .filter((entry) => entry.snapshot.kind === "cli"
        && entry.snapshot.phase === "awaiting-client"
        && entry.snapshot.originClientId === originClientId)
      .map((entry) => entry.launchId)
      .sort()
      .join("\n");
  }, sameString);

  useEffect(() => {
    const awaiting = new Set(awaitingSignature ? awaitingSignature.split("\n") : []);
    for (const id of [...inFlight]) {
      if (!awaiting.has(id)) inFlight.delete(id);
    }
    for (const launchId of awaiting) {
      if (inFlight.has(launchId)) continue;
      const entry = getChatLaunchEntry(launchId);
      if (!entry) continue;
      inFlight.add(launchId);
      const pin = entry.binding;
      const record = getChatLaunchLocalRecord(launchId);
      const report = (args: { sessionId?: string; error?: string }) => {
        if (!pin) return Promise.reject(noChatMachineError());
        const request = window.ade.chatLaunch.completeClient({ launchId, ...args }, pin);
        return Promise.resolve(request).then((snapshot: ChatLaunchSnapshot | null) => {
          if (snapshot) applyChatLaunchSnapshot(pin, snapshot);
          return snapshot;
        });
      };
      if (!record?.cli) {
        void report({ error: LOST_LAUNCH_MESSAGE }).catch(() => undefined);
        continue;
      }
      const snapshot = entry.snapshot;
      // The lane lives where the launch set it up: on ADE Cloud, the new computer.
      opened.add(record);
      const ptyPin = snapshot.cloud?.binding ?? record.pin;
      // The lane template's background steps still run: the CLI agent can read
      // it from its env and wait with `daex lanes setup wait` before builds.
      const setupRunning = snapshot.stages.some((stage) => stage.id === "environment" && stage.status === "running");
      void launchRef.current({
        ...record.cli,
        ...(setupRunning ? { env: { ...(record.cli.env ?? {}), DAEX_LANE_SETUP: "running" } } : {}),
        laneId: snapshot.laneId,
        disposition: snapshot.mode,
        pin: ptyPin,
        ...(record.newDraftMarkAtSend ? { newDraftMarkAtSend: record.newDraftMarkAtSend } : {}),
      }).then(
        async (result) => {
          const snapshot = await report({ sessionId: result.sessionId });
          // The launch was cancelled (or otherwise left `awaiting-client`)
          // while the PTY started, so the host did not take this session:
          // close it rather than leave a terminal in a lane that is gone.
          if ((!snapshot || snapshot.sessionId !== result.sessionId || snapshot.phase === "cancelled") && ptyPin) {
            await window.ade.pty.dispose({ ptyId: result.ptyId, sessionId: result.sessionId }, ptyPin)
              .catch((disposeError: unknown) => console.warn("chat launch orphan pty cleanup failed", disposeError));
          }
        },
        (error: unknown) => report({ error: extractError(error) }),
      ).catch((error: unknown) => {
        console.warn("chat launch completeClient failed", error);
      });
    }
  }, [awaitingSignature]);
}

export function resetChatLaunchCliDriverForTests(): void {
  inFlight.clear();
}
