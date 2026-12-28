import { reportCliPromptFailure } from "./cliPromptFailure";
import { useSentPromptHistory } from "../chat/chatPromptHistory";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Keyboard, Plus, SpinnerGap } from "@phosphor-icons/react";
import { ActiveTurnSendButton, PendingSteerItem, type ActiveTurnSendCapability } from "../chat/AgentChatComposer";
import type {
  OpenProjectBinding,
  TerminalResumeProvider,
  TerminalRuntimeState,
} from "../../../shared/types";
import { type ActiveTurnSendMode, DEFAULT_ATTACHMENT_ONLY_PROMPT, inferAttachmentType, isHeicAttachment } from "../../../shared/types/chat";
import { plainErrorText } from "../../lib/plainError";
import { ActiveTurnStopButton } from "../chat/ActiveTurnStopButton";
import { ChatAttachmentTray } from "../chat/ChatAttachmentTray";
import { ChatAttachmentDropOverlay } from "../chat/ChatAttachmentDropOverlay";
import { attachmentPlanRejection, planAttachmentStaging, readAttachmentStagingMode, stageComposerFile } from "../chat/chatAttachmentStaging";
import { forgetBrowserAttachment } from "../chat/draftAttachmentSources";
import { requireChatPin } from "../chat/chatMachinePin";
import { LaneBranchComposerChip } from "../lanes/LaneBranchDrift";
import { agentCliReadsFreePrompt } from "../../../shared/cliLaunch";
import { useCliComposerMenu } from "./useCliComposerMenu";
import { ChatComposerShell } from "../chat/ChatComposerShell";
import { useAppStore } from "../../state/appStore";
import { useRemoteConnectionSnapshot } from "../../state/projectMachines";
import { connectionOnline } from "../../state/laneMachineRouting";
import { effectiveRuntimeBinding } from "../../lib/chatMachineRouting";
import { isImeComposing } from "../../lib/imeComposition";
import { useSaveBeforeQuit } from "../../lib/useSaveBeforeQuit";
import { SmartTooltip } from "../ui/SmartTooltip";
import { cn } from "../ui/cn";
import { showToast } from "../app/toast/toastStore";
import {
  cliInputHistoryVersion,
  cliInputQueueSummary,
  enqueueCliInput,
  readCliInputFiles,
  restoreCliContinueDraft,
  writeCliInputFiles,
  detachCliInputBox,
  steerCliInput,
  readCliInputDraft,
  useCliInputDraft,
  readCliInputHistory,
  removeCliInput,
  retryCliInput,
  setCliInputMode,
  setCliInputRoute,
  useCliInputMode,
  useCliInputQueue,
  writeCliInputDraft,
  type CliInputQueueItem,
} from "./cliInputBoxState";
import { BRAND } from "../../../shared/brand";

const DRAFT_SAVE_DELAY_MS = 400;
const MAX_BOX_HEIGHT_PX = 180;

/**
 * Whether the CLI's machine is connected. Only a remote machine can be
 * offline; the snapshot is read only while the box is shown for one.
 */
function useCliMachineOffline(pin: OpenProjectBinding | null): { offline: boolean; machineName: string | null } {
  const projectBinding = useAppStore((s) => s.projectBinding);
  const binding = effectiveRuntimeBinding(pin, projectBinding);
  const remoteTargetId = binding?.kind === "remote" ? binding.targetId : null;
  const machineName = binding?.kind === "remote" ? binding.runtimeName : null;
  const { snapshot, loaded } = useRemoteConnectionSnapshot(remoteTargetId != null);
  const offline = useMemo(() => {
    if (!remoteTargetId || !loaded || !snapshot) return false;
    // Only a machine the snapshot lists, in a state other than connected, is
    // offline. One it does not list (the web client's own host) is left to
    // the call itself, whose refusal the queue reads the same way.
    const connection = snapshot.connections.find((entry) => entry.target?.id === remoteTargetId);
    return connection != null && !connectionOnline(connection);
  }, [loaded, remoteTargetId, snapshot]);
  return { offline, machineName };
}

/**
 * The header button that switches a running agent CLI between typing in the
 * terminal and the ADE input box. One choice for every CLI session; a dot
 * says texts are still waiting while the box is hidden.
 */
export const CliInputModeToggle = memo(function CliInputModeToggle({ sessionId }: { sessionId: string }) {
  const mode = useCliInputMode();
  const queue = useCliInputQueue(sessionId);
  const { waiting, needsAttention } = cliInputQueueSummary(queue);
  const boxOn = mode === "box";
  const label = boxOn ? "Hide box" : "Prompt box";
  return (
    <SmartTooltip forceEnabled content={{ label, description: boxOn ? "Hide the input box and type straight into the CLI." : `Write in a ${BRAND.NAME} box with history, @ mentions (files, models, chats, PRs) and a queue; the terminal stays usable.` }}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={boxOn}
        onClick={(event) => {
          const surface = event.currentTarget.closest("[data-chat-appearance-root]");
          setCliInputMode(boxOn ? "terminal" : "box");
          if (boxOn) surface?.querySelector<HTMLTextAreaElement>(".xterm textarea")?.focus({ preventScroll: true });
        }}
        className={cn(
          "relative inline-flex h-6 shrink-0 items-center justify-center gap-1.5 rounded-md border border-fg/10 px-1 text-[11px] font-medium transition-colors min-[1100px]:@[640px]/cli-header:px-2",
          boxOn ? "bg-fg/[0.08] text-fg/85" : "bg-fg/[0.03] text-fg/80 hover:bg-fg/[0.08]",
        )}
        data-testid="work-cli-input-mode-toggle"
      >
        <Keyboard size={13} weight={boxOn ? "fill" : "regular"} />
        <span className="hidden min-[1100px]:@[640px]/cli-header:inline">{label}</span>
        {!boxOn && waiting > 0 ? (
          <span
            aria-hidden
            className={cn(
              "absolute right-1 top-1 h-1.5 w-1.5 rounded-full",
              needsAttention ? "bg-amber-300" : "bg-sky-300",
            )}
          />
        ) : null}
      </button>
    </SmartTooltip>
  );
});

function queueItemLabel(item: CliInputQueueItem, providerLabel: string, machineName: string | null): string {
  if (item.state === "sending") return "Typing it now…";
  if (item.state === "offline") {
    return machineName
      ? `Sends when ${machineName} reconnects`
      : "Sends when the computer reconnects";
  }
  if (item.state === "unconfirmed" || item.state === "failed") return item.error ?? "Not sent.";
  return `Queued · sends when ${providerLabel} is free`;
}

const QUEUE_STATUS = {
  sending: "Sending…",
  offline: "Offline",
  unconfirmed: "Unconfirmed",
  failed: "Failed",
  queued: "Queued",
} satisfies Record<CliInputQueueItem["state"], string>;

/**
 * The ADE input box docked below a running agent CLI's terminal. Text goes
 * through the host's CLI typing path (`chat.typeIntoCli`), on the CLI's own
 * machine. Detectable prompts can wait in a visible queue or steer the
 * active turn. Other providers take the line as soon as they are online.
 */
export const WorkCliInputBox = memo(function WorkCliInputBox({
  sessionId,
  laneId,
  provider,
  providerLabel,
  runtimeState,
  blocked,
  pin,
  autoFocus,
}: {
  sessionId: string;
  laneId: string | null;
  provider: TerminalResumeProvider | null;
  providerLabel: string;
  runtimeState: TerminalRuntimeState;
  blocked: boolean;
  /** The CLI's machine; null for the tab's own machine. Required on purpose. */
  pin: OpenProjectBinding | null;
  autoFocus: boolean;
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [draft, setDraft] = useCliInputDraft(sessionId);
  const { menu, updateDraft, handleMenuKey, closeMenu, placeCaret } = useCliComposerMenu({
    sessionId, laneId, provider, pin, draft, setDraft, textareaRef,
  });
  useEffect(() => {
    if (blocked) closeMenu();
  }, [blocked, closeMenu]);
  const queue = useCliInputQueue(sessionId);
  const { offline, machineName } = useCliMachineOffline(pin);
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  const readsFreePrompt = agentCliReadsFreePrompt(provider);
  const turnActive = runtimeState === "running";
  const busy = turnActive && readsFreePrompt;
  const canSteer = busy && !blocked && !offline && !!pin;
  const capability = useMemo<ActiveTurnSendCapability>(() => ({
    modes: ["queue", "inline"],
    defaultMode: "queue",
    agentLabel: providerLabel,
    interruptContinues: false,
  }), [providerLabel]);
  const [sendMode, setSendMode] = useState<ActiveTurnSendMode>(capability.defaultMode);
  const effectiveMode = canSteer ? sendMode : "queue";
  const [interrupting, setInterrupting] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const fileKey = `${pinKey}:${sessionId}`;
  const [files, setFiles] = useState(() => readCliInputFiles(fileKey));
  useEffect(() => { writeCliInputFiles(fileKey, files); }, [fileKey, files]);
  useEffect(() => {
    const restored = restoreCliContinueDraft(sessionId, fileKey);
    if (restored) setFiles(restored);
  }, [fileKey, sessionId]);

  const attach = async (picked: File[]) => {
    if (!picked.length) return;
    const cancelled = () => !mounted.current || pinRef.current?.key !== pinKey;
    setUploading((count) => count + 1);
    try {
      const target = requireChatPin(pin);
      const mode = await readAttachmentStagingMode(target);
      for (const file of picked) {
        if (cancelled()) return;
        const sourceName = file.name || "clipboard.png";
        const requiresHeicConversion = isHeicAttachment(sourceName, file.type);
        const plan = planAttachmentStaging({
          mode,
          sourcePath: window.ade.project?.getDroppedPath?.(file),
          requiresByteConversion: requiresHeicConversion,
        });
        const rejection = attachmentPlanRejection(plan, sourceName, file.size);
        if (rejection) {
          showToast({ title: "Couldn't attach file", message: rejection, tone: "error" });
          return;
        }
        const staged = await stageComposerFile({
          api: window.ade.agentChat, file, plan, pin: target, sourceName, requiresHeicConversion,
          cancelled, canRetry: () => !cancelled(),
        });
        forgetBrowserAttachment(staged.path);
        if (cancelled()) return;
        const type = inferAttachmentType(staged.path, staged.mimeType);
        setFiles((current) => [...current, { path: staged.path, type }]);
      }
    } catch (error) {
      if (cancelled()) return;
      reportCliPromptFailure("upload", error);
      showToast({ title: "Couldn't attach file", message: plainErrorText(error, "Try again."), tone: "error" });
    } finally {
      setUploading((count) => count - 1);
    }
  };

  const interrupt = async () => {
    if (interrupting) return;
    setInterrupting(true);
    try {
      await window.ade.agentChat.interrupt({ sessionId, mode: "stop_only" }, requireChatPin(pin));
    } catch (error) {
      reportCliPromptFailure("interrupt", error);
      showToast({ title: "Couldn't interrupt the turn", message: plainErrorText(error, "Try again."), tone: "error" });
    } finally {
      setInterrupting(false);
    }
  };

  // History recall: index into the sent texts, newest last; null = editing the draft.
  const historyRef = useRef<string[]>([]);
  const historyIndexRef = useRef<number | null>(null);
  const stashedDraftRef = useRef("");
  const loadedHistoryVersionRef = useRef(-1);

  // Route this session's queue to its machine, and tell it when that machine
  // comes back. Keyed on the pin's key: a rebuilt pin is the same machine.
  const sentPromptHistory = useSentPromptHistory();
  const projectKey = useAppStore((s) => s.projectBinding?.key ?? null);
  useEffect(() => {
    // The box shows only while this CLI's project is the active tab, so this
    // is its project; queued sends keep it after the box unmounts.
    setCliInputRoute(sessionId, { pin: pinRef.current, offline, busy, blocked, onDelivered: sentPromptHistory.record, ...(pinRef.current ? {} : { projectKey }) });
  }, [blocked, busy, offline, pinKey, projectKey, sentPromptHistory, sessionId]);

  useEffect(() => () => detachCliInputBox(sessionId), [sessionId]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Draft saved shortly after typing stops, so a keystroke is not a storage write.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  // The text this box last read or wrote, so Quit saves only an edit still in the delay.
  const savedDraftRef = useRef(draft);
  useEffect(() => {
    const timer = setTimeout(() => {
      if (readCliInputDraft(sessionId) === draft && writeCliInputDraft(sessionId, draft)) savedDraftRef.current = draft;
    }, DRAFT_SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [draft, sessionId]);
  useEffect(() => () => { writeCliInputDraft(sessionId, readCliInputDraft(sessionId)); }, [sessionId]);
  // Quit destroys the window without unmounting the box: save what the delay still
  // holds. A box with no new edit writes nothing, so it cannot overwrite a newer
  // draft that the same CLI's box in another window saved.
  useSaveBeforeQuit(() => {
    if (draftRef.current === savedDraftRef.current) return;
    if (writeCliInputDraft(sessionId, draftRef.current)) savedDraftRef.current = draftRef.current;
  });

  // The box takes focus when its surface becomes active. The terminal focuses
  // itself on activation too (a frame, then 100 ms later), so focus after it.
  useEffect(() => {
    if (!autoFocus) return;
    const timer = setTimeout(() => {
      const node = textareaRef.current;
      if (node && document.activeElement !== node) node.focus({ preventScroll: true });
    }, 160);
    return () => clearTimeout(timer);
  }, [autoFocus]);

  // Auto-grow from one line, capped so the terminal keeps the room.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, MAX_BOX_HEIGHT_PX)}px`;
  }, [draft]);

  const canSend = !blocked && !uploading && (draft.trim().length > 0 || files.length > 0);
  const send = () => {
    if (!canSend) return;
    const text = draft.trim() || (files.length ? DEFAULT_ATTACHMENT_ONLY_PROMPT : "");
    if (!enqueueCliInput(sessionId, text, files, effectiveMode === "inline")) {
      showToast({
        title: "This message isn't saved yet",
        message: `${BRAND.NAME} couldn't save it (storage is full). It still sends from this window, but reloading ${BRAND.NAME} before then loses it.`,
        tone: "warning",
      });
    }
    setDraft("");
    setFiles([]);
    writeCliInputFiles(fileKey, []);
    writeCliInputDraft(sessionId, "");
    closeMenu();
    historyIndexRef.current = null;
  };

  const recallHistory = useCallback((direction: -1 | 1): boolean => {
    const version = cliInputHistoryVersion(sessionId);
    if (loadedHistoryVersionRef.current !== version) {
      historyRef.current = readCliInputHistory(sessionId);
      loadedHistoryVersionRef.current = version;
    }
    const history = historyRef.current;
    if (history.length === 0) return false;
    const current = historyIndexRef.current;
    if (direction === -1) {
      const nextIndex = current == null ? history.length - 1 : Math.max(0, current - 1);
      if (current == null) stashedDraftRef.current = draft;
      historyIndexRef.current = nextIndex;
      const text = history[nextIndex] ?? "";
      setDraft(text);
      placeCaret(text.length);
      return true;
    }
    if (current == null) return false;
    const nextIndex = current + 1;
    if (nextIndex >= history.length) {
      historyIndexRef.current = null;
      const text = stashedDraftRef.current;
      setDraft(text);
      placeCaret(text.length);
      return true;
    }
    historyIndexRef.current = nextIndex;
    const text = history[nextIndex] ?? "";
    setDraft(text);
    placeCaret(text.length);
    return true;
  }, [draft, placeCaret, sessionId]);

  const editQueued = useCallback((item: CliInputQueueItem) => {
    const removed = removeCliInput(sessionId, item.id);
    if (!removed) return;
    if (removed.attachments) setFiles((current) => [...removed.attachments!, ...current]);
    const next = draft.trim() ? `${removed.text}\n${draft}` : removed.text;
    setDraft(next);
    placeCaret(removed.text.length);
  }, [draft, placeCaret, sessionId]);

  const willQueue = offline || queue.length > 0;
  let placeholder = `Message ${providerLabel}…`;
  if (offline) placeholder = `${machineName ?? "This computer"} is offline. What you send goes out when it reconnects.`;
  else if (busy) placeholder = effectiveMode === "inline" ? "Send during this turn…" : "Queue a message for after this turn…";
  else if (!readsFreePrompt) placeholder = `Message ${providerLabel}… ${BRAND.NAME} can't tell when it is free, so Enter types it at once.`;

  return (
    <div
      className="relative px-3 py-3"
      data-testid="work-cli-input-box"
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.stopPropagation();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(event) => {
        setDragging(false);
        if (!event.dataTransfer.files.length) return;
        event.preventDefault();
        event.stopPropagation();
        void attach(Array.from(event.dataTransfer.files));
      }}
      onPaste={(event) => {
        if (!event.clipboardData.files.length) return;
        event.preventDefault();
        event.stopPropagation();
        void attach(Array.from(event.clipboardData.files));
      }}
    >
      {dragging ? <div className="pointer-events-none absolute inset-3 z-20"><ChatAttachmentDropOverlay variant="composer" /></div> : null}
      <ChatComposerShell
        mode="standard"
        className="mx-auto w-full max-w-[var(--chat-column,52rem)]"
        trays={queue.length || files.length || uploading ? (
          <div className="max-h-40 overflow-y-auto">
            {queue.length ? (
              <div role="list" aria-label="Queued messages" className="space-y-1 px-2 pb-1 pt-2">
                {queue.map((item) => (
                  <PendingSteerItem
                    key={item.id}
                    steer={{ steerId: item.id, text: item.text, attachments: item.attachments ?? [], contextAttachments: [] }}
                    capability={capability}
                    statusLabel={QUEUE_STATUS[item.state]}
                    statusHint={queueItemLabel(item, providerLabel, machineName)}
                    onCancel={item.state === "sending" ? undefined : () => removeCliInput(sessionId, item.id)}
                    onEdit={item.state === "sending" ? undefined : () => editQueued(item)}
                    onRetry={item.state === "failed" || item.state === "unconfirmed" ? () => retryCliInput(sessionId, item.id) : undefined}
                    onSendNow={canSteer && item.state === "queued" ? () => steerCliInput(sessionId, item.id) : undefined}
                    attachmentTray={item.attachments?.length ? (
                      <ChatAttachmentTray
                        mode="standard"
                        machinePin={pin}
                        attachments={item.attachments}
                        className="mt-1 gap-1.5 px-0 py-0"
                      />
                    ) : null}
                  />
                ))}
              </div>
            ) : null}
            {files.length ? (
              <ChatAttachmentTray
                mode="standard"
                machinePin={pin}
                attachments={files}
                onRemove={(path) => setFiles((current) => current.filter((file) => file.path !== path))}
                onFocusPrompt={() => textareaRef.current?.focus()}
              />
            ) : null}
            {uploading ? <div role="status" className="flex items-center gap-2 px-3 py-1 text-xs text-muted-fg"><SpinnerGap className="animate-spin" />Attaching…</div> : null}
          </div>
        ) : null}
        footer={(
          <div className="flex min-h-10 flex-wrap items-center gap-2 px-2.5 py-1.5">
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                void attach(Array.from(event.target.files ?? []));
                event.target.value = "";
              }}
            />
            <button
              type="button"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-fg/70 hover:bg-fg/[0.06] hover:text-fg"
              title="Attach files or images"
              aria-label="Attach files or images"
              onClick={() => fileInput.current?.click()}
            >
              <Plus size={16} weight="bold" />
            </button>
            <LaneBranchComposerChip laneId={laneId} />
            <div className="ml-auto flex shrink-0 items-center gap-2">
              {busy ? (
                <ActiveTurnSendButton
                  key={blocked ? "hidden" : "visible"}
                  enabled={canSend}
                  mode={effectiveMode}
                  capability={capability}
                  allowInline={canSteer}
                  allowInterrupt={false}
                  onModeChange={setSendMode}
                  onSend={send}
                />
              ) : (
                <button
                  type="button"
                  disabled={!canSend}
                  onClick={send}
                  aria-label={willQueue ? "Queue" : "Send"}
                  title={willQueue ? "Queue" : "Send"}
                  className={cn(
                    "inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-full text-[11px] font-medium transition-all",
                    willQueue ? "px-2.5" : "w-7",
                    !canSend ? "bg-fg/[0.06] text-muted-fg/30" : "bg-fg/90 text-bg hover:bg-fg",
                  )}
                >
                  {willQueue ? "Queue" : null}
                  <ArrowUp size={14} weight="bold" />
                </button>
              )}
              {turnActive ? <ActiveTurnStopButton onStop={() => void interrupt()} disabled={interrupting || offline} /> : null}
            </div>
          </div>
        )}
      >
        {blocked ? null : menu}
        <textarea
          data-chat-composer-text=""
          ref={textareaRef}
          value={draft}
          rows={1}
          onChange={(event) => {
            historyIndexRef.current = null;
            updateDraft(event.currentTarget.value, event.currentTarget);
          }}
          onKeyDown={(event) => {
            if (handleMenuKey(event)) return;
            if (event.key === "Enter" && !event.shiftKey && !isImeComposing(event)) {
              event.preventDefault();
              send();
              return;
            }
            if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
              const node = event.currentTarget;
              const caret = node.selectionStart ?? 0;
              const onFirstLine = !node.value.slice(0, caret).includes("\n");
              const onLastLine = !node.value.slice(node.selectionEnd ?? caret).includes("\n");
              if (event.key === "ArrowUp" && onFirstLine && recallHistory(-1)) event.preventDefault();
              else if (event.key === "ArrowDown" && onLastLine && recallHistory(1)) event.preventDefault();
            }
          }}
          className="block w-full resize-none overflow-y-auto bg-transparent px-4 py-2.5 text-[length:calc(var(--chat-font-size)*13/14)] leading-[1.6] text-fg/88 outline-none placeholder:text-muted-fg/35"
          placeholder={placeholder}
          aria-label={`Message ${providerLabel}`}
          data-testid="work-cli-input-textarea"
        />
      </ChatComposerShell>
    </div>
  );
});
