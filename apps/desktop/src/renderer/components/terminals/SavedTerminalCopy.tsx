import { useEffect, useMemo, useRef, useState } from "react";
import { adeCloudLaneComputerForMachine, useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { ArrowClockwise, ArrowUp, Play, SpinnerGap } from "@phosphor-icons/react";
import type { CloudChatQueuedMessage } from "../../../../../account-directory/src/cloud/contract";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { noteAdeCloudQueuedSend, useAdeCloudChatQueue } from "../../state/adeCloudChatQueue";
import { PendingSteerItem } from "../chat/AgentChatComposer";
import { CloudQueuedMessages, draftWithPutBack } from "../chat/CloudQueuedMessages";
import { ChatComposerShell } from "../chat/ChatComposerShell";
import { WorkSurfaceHeader } from "../work/WorkSurfaceHeader";
import { useCloudLanePendingPower } from "../cloudLane/cloudLanePendingPower";
import { cloudLanePower } from "../cloudLane/cloudLaneStatus";
import { newClientSendId, queuedMessageOpen } from "../../../shared/adeCloud/chatQueue";
import { savedTerminalAnsi } from "../../../shared/savedTerminalAnsi";
import { SAVED_CHATS_MACHINE_PREFIX } from "../../../shared/cloudSavedChats";
import { savedAgoLabel, useAdeCloudAccountRead } from "../../lib/adeCloudAccountRead";
import { useCloudMachineWakeFailure, useCloudMachineWakeInFlight, wakeRestingCloudMachine } from "../../lib/cloudMachineWake";
import { savedTerminalAddress } from "../../state/cloudSavedTerminals";
import { rootAppStoreApi } from "../../state/appStore";
import { focusWorkSession } from "../../lib/workSessionRequests";
import type { MachineAddress } from "../../../shared/machineAddress";
import { AccountReadFailed } from "../adeCloud/AccountReadFailed";
import { Button } from "../ui/Button";
import { SessionCloudLaneButton } from "../cloudLane/CloudLaneHeaderButton";
import { SavedTerminalScreen } from "./SavedTerminalScreen";
import { BRAND } from "../../../shared/brand";
import { notifyDesktopWindowReady } from "../../lib/windowReady";

/**
 * CLI and shell copies of an ADE Cloud computer that is not on: the text the
 * computer saved when it went to rest (`GET /cloud/sessions/:m/:s`). A shell
 * shows its last 5,000 lines; a CLI shows its saved screen. Read-only: the
 * terminal itself lives on the computer, and only sending or an explicit wake starts it.
 */

/** A shell shows at most this many lines of its saved text. */
const SHELL_LINES = 5_000;

function lastLines(text: string, count: number): string {
  let index = text.length;
  for (let seen = 0; seen < count; seen += 1) {
    if (index <= 0) return text;
    index = text.lastIndexOf("\n", index - 1);
    if (index < 0) return text;
  }
  return text.slice(index + 1);
}

/** How long after a wake Work still waits for the live terminal to be listed. */
const LIVE_ROW_WAIT_MS = 120_000;

/**
 * After Continue: select the live terminal once its computer lists it. The
 * saved row leaves the list when the computer connects, so this view may be
 * gone by then; the wait lives outside it, on the store, and ends when the
 * row is found or after `LIVE_ROW_WAIT_MS` (one cleanup, not a poll).
 */
function focusLiveTerminalWhenListed(address: MachineAddress, sessionId: string, laneId: string | null): void {
  if (address.kind !== "remote") return;
  const targetId = address.targetId;
  const tryFocus = (): boolean => {
    const slice = rootAppStoreApi.getState().crossMachineLanesByMachineId[targetId];
    if (!slice?.online) return false;
    const live = slice.sessions.find((session) => session.id === sessionId);
    if (!live) return false;
    focusWorkSession(live.id, live.laneId ?? laneId, slice.binding ?? null);
    return true;
  };
  if (tryFocus()) return;
  let done = false;
  const stop = () => {
    if (done) return;
    done = true;
    unsubscribe();
    window.clearTimeout(cap);
  };
  const unsubscribe = rootAppStoreApi.subscribe((state, prev) => {
    if (state.crossMachineLanesByMachineId === prev.crossMachineLanesByMachineId) return;
    if (tryFocus()) stop();
  });
  const cap = window.setTimeout(stop, LIVE_ROW_WAIT_MS);
}

/** Use the chat queue's bounded status reads while the saved CLI wakes. */
function SavedCliSendBox({ machineKey, sessionId }: {
  machineKey: string;
  sessionId: string;
}): JSX.Element {
  const input = useRef<HTMLTextAreaElement>(null);
  const cancelling = useRef(new Set<string>());
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const queue = useAdeCloudChatQueue({ pin: null, savedMachineKey: machineKey, sessionId, onScreen: true });
  const messages = queue.messages.filter(queuedMessageOpen);
  const next = messages.find((message) => message.state === "queued");
  // Only one HTTP request at a time so rapid submits get server sequence
  // numbers in compose order. A lost response keeps its original id at head.
  const pending = useRef<Array<{ text: string; messageId: string }>>([]);
  const inFlight = useRef(false);

  const flush = async () => {
    if (inFlight.current) return;
    const sendMessage = window.ade?.cloud?.sendChatMessage;
    if (!sendMessage) {
      setUnsupported(true);
      return;
    }
    inFlight.current = true;
    setSending(true);
    setError(null);
    try {
      while (pending.current.length) {
        const { messageId, text } = pending.current[0]!;
        const answer = await sendMessage({ machineKey, chatId: sessionId, messageId, text });
        if (answer.state === "unsupported") {
          setUnsupported(true);
          return;
        }
        if (answer.state === "refused") {
          setError(answer.message);
          return;
        }
        pending.current.shift();
        noteAdeCloudQueuedSend({ machineKey, chatId: sessionId }, answer, { text });
      }
    } catch (error) {
      setError(error instanceof Error && error.message ? error.message : BRAND.NAME + " couldn't send that. Try again.");
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };

  const send = () => {
    const text = draft.trim();
    if (!text) return;
    pending.current.push({ messageId: newClientSendId(), text });
    setDraft("");
    void flush();
  };

  const cancel = async (message: CloudChatQueuedMessage, edit = false) => {
    if (cancelling.current.has(message.messageId)) return;
    cancelling.current.add(message.messageId);
    setError(null);
    try {
      await queue.cancel(message.messageId);
      if (edit) {
        setDraft((current) => draftWithPutBack(current, message.text));
        input.current?.focus();
      }
    } catch (error) {
      setError(error instanceof Error && error.message ? error.message : BRAND.NAME + " couldn't cancel that message.");
      queue.refresh();
    } finally {
      cancelling.current.delete(message.messageId);
    }
  };

  if (unsupported) {
    return (
      <div className="shrink-0 border-t border-border/40 px-4 py-2.5 text-[11.5px] text-muted-fg/75">
        This {BRAND.CLOUD_NAME} can't take a message for a CLI yet. Use the Cloud button to wake the computer.
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-[var(--chat-column,46rem)] shrink-0 px-3 pb-3 pt-2" data-testid="saved-cli-send" data-ph-mask="">
      <CloudQueuedMessages
        failed={queue.failed}
        onPutBack={(message) => {
          setDraft((current) => draftWithPutBack(current, message.text));
          queue.dismiss(message.messageId);
        }}
        onDismiss={queue.dismiss}
      />
      {error ? <div className="mb-2 px-2 text-xs text-red-300" role="alert">{error}</div> : null}
      {!sending && pending.current.length > 0 ? (
        <div className="mb-1 flex items-center gap-2 px-2 text-xs">
          <span className="min-w-0 flex-1 truncate" data-ph-mask="">{pending.current[0]?.text}</span>
          <Button size="sm" variant="ghost" onClick={() => void flush()}>Retry</Button>
          <Button size="sm" variant="ghost" onClick={() => {
            const text = pending.current.splice(0).map((row) => row.text).join("\n\n");
            setDraft((value) => draftWithPutBack(value, text));
            setError(null);
          }}>Put back</Button>
        </div>
      ) : null}
      <ChatComposerShell mode="standard">
        {messages.length > 0 ? (
          <div className="px-2 pb-1 pt-2">
            <div className="space-y-1" role="list" aria-label={messages.length === 1 ? "Queued message" : `${messages.length} queued messages`}>
              {messages.map((message) => {
                const queued = message.state === "queued";
                const statusLabel = message.state === "sending" ? "Sending…"
                  : message.state === "waiting_for_sign_in" ? "Sign in needed"
                  : message === next ? "Sends next" : "Queued";
                return (
                  <PendingSteerItem
                    key={message.messageId}
                    steer={{ steerId: message.messageId, text: message.text, attachments: [], contextAttachments: [] }}
                    capability={{ modes: ["queue"], defaultMode: "queue", agentLabel: "CLI", interruptContinues: false }}
                    statusLabel={statusLabel}
                    statusHint={queued ? "Sent in order when the CLI is ready." : statusLabel}
                    onEdit={queued ? () => void cancel(message, true) : undefined}
                    onCancel={queued ? () => void cancel(message) : undefined}
                  />
                );
              })}
            </div>
          </div>
        ) : null}
        <form
          className="flex items-end gap-2 p-2"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <textarea
            ref={input}
            className="max-h-32 min-w-0 flex-1 resize-none bg-transparent px-2 py-1 text-[length:calc(var(--chat-font-size)*13/14)] leading-5 text-fg outline-none placeholder:text-muted-fg/60 [field-sizing:content]"
            rows={1}
            value={draft}
            placeholder="Message the CLI…"
            aria-label="Message the CLI"
            data-ph-mask=""
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send();
              }
            }}
          />
          <button
            type="submit"
            aria-label={sending && !draft.trim() ? "Sending…" : "Send"}
            disabled={!draft.trim()}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-white/90 text-zinc-900 hover:bg-white disabled:bg-fg/[0.06] disabled:text-muted-fg/40"
          >
            {sending && !draft.trim() ? <SpinnerGap size={14} className="animate-spin" /> : <ArrowUp size={14} weight="bold" />}
          </button>
        </form>
      </ChatComposerShell>
    </div>
  );
}

/**
 * The read-only view of one saved terminal copy. Reading it never wakes the
 * computer. Only a send or an explicit Wake starts it.
 */
export function SavedTerminalCopyView({
  session,
  runtimePin,
}: {
  session: Pick<TerminalSessionSummary, "id" | "title" | "toolType" | "lastActivityAt" | "laneId" | "status">;
  /** The Work row's pin: the lane's cloud button reads (never wakes) the computer here. */
  runtimePin: OpenProjectBinding | null;
}): JSX.Element | null {
  useEffect(() => {
    notifyDesktopWindowReady();
  }, []);
  const address = savedTerminalAddress(session.id);
  const { state, retry } = useAdeCloudAccountRead(address ? { call: "savedSession" as const, ...address } : null);
  const copy = state.data ?? null;
  const raw = copy?.text;
  const format = copy?.format;
  const screen = useMemo(() => {
    if (!format || raw == null) return null;
    const text = savedTerminalAnsi(raw, format);
    return format === "text" ? lastLines(text, SHELL_LINES) : text;
  }, [format, raw]);
  const machineKey = address?.machineKey ?? null;
  const listWaking = useCloudMachineWakeInFlight(machineKey);
  const { computers } = useAdeCloudLaneComputers();
  const computer = adeCloudLaneComputerForMachine({ machineKey }, computers)
    ?? computers.find((entry) => entry.laneId === session.laneId);
  const laneId = computer?.laneId ?? session.laneId;
  const pendingPower = useCloudLanePendingPower(computer?.instanceId);
  const mac = computer?.os === "mac";
  const waking = listWaking || pendingPower === "waking" || (computer != null && cloudLanePower({
    state: computer.state, macPhase: computer.macPhase ?? null, unavailable: computer.unavailable === true,
    waking: false, resting: true, online: false,
  }) === "waking");
  const wakeFailure = useCloudMachineWakeFailure(machineKey);
  if (!address) return null;

  const isShell = session.toolType === "shell";
  const saved = isShell ? savedAgoLabel(copy?.session.updatedAt ?? session.lastActivityAt) : null;
  const continueWork = () => {
    wakeRestingCloudMachine(
      { machineId: `${SAVED_CHATS_MACHINE_PREFIX}${address.machineKey}`, machineName: BRAND.CLOUD_NAME, hostname: copy?.session.instanceId ?? null },
      (connected) => focusLiveTerminalWhenListed(connected, address.sessionId, session.laneId ?? null),
    );
  };

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden" data-testid="saved-terminal-copy">
      <WorkSurfaceHeader
        title={session.title ?? (isShell ? "Shell" : "CLI")}
        laneId={laneId}
        trailingActions={(
          <>
            <SessionCloudLaneButton pulseWhenWaking={!isShell} session={{ ...session, laneId }} runtimePin={runtimePin} />
            {isShell ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={waking}
                onClick={continueWork}
                title={saved ? "Open the live shell · " + saved : "Open the live shell"}
              >
                <Play size={12} weight="fill" />
                {waking ? (mac ? "Starting…" : "Waking…") : mac ? "Start Mac" : "Wake"}
              </Button>
            ) : null}
          </>
        )}
      />
      {wakeFailure ? (
        <div className="shrink-0 px-4 pt-3 text-[11.5px] text-red-300" role="alert">{wakeFailure}</div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-hidden">
        {state.status === "failed" && !copy ? (
          <div className="p-4">
            <AccountReadFailed id="saved-terminal" what="the saved terminal" code={state.code} message={state.message} onRetry={retry} />
          </div>
        ) : state.status === "unsupported" ? (
          <div className="p-4 text-[12px] text-muted-fg/75">This {BRAND.NAME} can't read saved terminals. Use the Cloud button to wake its computer.</div>
        ) : state.status === "ready" && !copy ? (
          <div className="flex flex-col items-start gap-2 p-4 text-[12px] text-muted-fg/75">
            <span>This terminal has no saved copy any more.</span>
            <Button size="sm" variant="ghost" onClick={retry}>
              <ArrowClockwise size={12} />
              Retry
            </Button>
          </div>
        ) : screen == null ? (
          <div className="flex flex-col gap-1.5 p-4" aria-busy="true" aria-label="Loading the saved terminal">
            {[0, 1, 2, 3].map((index) => <div key={index} className="h-3 w-2/3 animate-pulse rounded bg-fg/[0.05]" />)}
          </div>
        ) : screen.trim() ? (
          <SavedTerminalScreen key={session.id} screen={screen} title={session.title ?? "the terminal"} />
        ) : (
          <div className="p-4 text-[12px] text-muted-fg/75">{isShell ? "The shell showed nothing." : "The screen was empty."}</div>
        )}
      </div>
      {isShell ? null : <SavedCliSendBox key={session.id} machineKey={address.machineKey} sessionId={address.sessionId} />}
    </div>
  );
}
