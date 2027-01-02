import {
  ArrowLeft,
  ArrowUUpLeft,
  CalendarBlank,
  CopySimple,
  PaperPlaneTilt,
  SpinnerGap,
  X,
} from "@phosphor-icons/react";
import React, { useEffect, useRef, useState } from "react";
import type { DraftEntry, OpenProjectBinding } from "../../../shared/types";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";
import { cn } from "../ui/cn";
import { Banner } from "../ui/notice/Banner";
import { DraftImage } from "./DraftImage";
import {
  attachmentName,
  draftAttachmentCount,
  draftAttachments,
  draftAttachmentsUnavailable,
  draftKindLabel,
  draftMetaLine,
  isAttachableEntry,
  isPendingSchedule,
  isScheduledEntry,
  needsAttention,
  providerLabel,
} from "./draftsFormat";

/** The action in flight, so its own button shows the wait. */
export type DraftBusyAction = "save-edit" | "attach" | "send" | "duplicate" | "delete" | "save-composer" | "load";

/** How the opened copy compares to the list the runtime last sent. */
export type DraftLiveState = "current" | "changed" | "gone" | "unconfirmed";

export type DraftDetailPanelProps = {
  entry: DraftEntry;
  imageRefreshKey: readonly DraftEntry[];
  /** The edited prompt, owned by the parent so a re-render keeps the caret. */
  text: string;
  dirty: boolean;
  onTextChange: (value: string) => void;
  busy: boolean;
  busyAction: DraftBusyAction | null;
  liveState: DraftLiveState;
  onCheckDrafts: () => void;
  /**
   * The newer version when another device changed this row's text; null
   * otherwise. "Replace with mine" saves over exactly this version.
   */
  latestEntry: DraftEntry | null;
  /** Why "Open in composer" cannot run now (composer not empty, images elsewhere); null when it can. */
  openBlockedReason: string | null;
  /** The machine whose runtime holds this row's images. */
  composerMachineBinding: OpenProjectBinding | null;
  shortcutLabel: string;
  /** Back to the list, keeping the menu open. */
  onBack: () => void;
  /** Dismiss the whole menu. */
  onClose: () => void;
  onSaveEdit: (entry: DraftEntry, text: string) => void;
  onDiscardEdit: () => void;
  onLoadLatest: () => void;
  onAttach: (entry: DraftEntry) => void;
  onSendNow: (entry: DraftEntry) => void;
  onDuplicate: (entry: DraftEntry) => void;
  /** Keep this text separately when the saved row changed or disappeared. */
  onSaveAsNew: (entry: DraftEntry, text: string) => void;
  /** Absent hides the schedule action. */
  onSchedule?: ((entry: DraftEntry) => void) | undefined;
};

const SAVE_FIRST = "Save your changes first. This action uses the saved text.";

function isModKey(event: React.KeyboardEvent): boolean {
  return event.metaKey || event.ctrlKey;
}

/**
 * One draft, opened: the full prompt as editable text, its images, and the
 * actions a person wants from it. Every action that uses the saved row (open,
 * send, schedule, duplicate) waits until the edit is saved, so an edit is never
 * dropped by a click.
 */
export function DraftDetailPanel({
  entry,
  imageRefreshKey,
  text,
  dirty,
  onTextChange,
  busy,
  busyAction,
  liveState,
  onCheckDrafts,
  latestEntry,
  openBlockedReason,
  composerMachineBinding,
  shortcutLabel,
  onBack,
  onClose,
  onSaveEdit,
  onDiscardEdit,
  onLoadLatest,
  onAttach,
  onSendNow,
  onDuplicate,
  onSaveAsNew,
  onSchedule,
}: DraftDetailPanelProps) {
  const gone = liveState === "gone";
  const unconfirmed = liveState === "unconfirmed";
  // Replace targets exactly the version shown, including its schedule.
  const saved = latestEntry ?? entry;
  const scheduled = !gone && isScheduledEntry(saved);
  const armed = scheduled && isPendingSchedule(saved);
  const attachable = isAttachableEntry(saved);
  const attachments = draftAttachments(entry);
  const attachmentCount = draftAttachmentCount(entry);
  const imagesElsewhere = draftAttachmentsUnavailable(entry);
  const images = attachments.filter((attachment) => attachment.type === "image" || attachment.type === "image-url");
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  // "selected": the clipboard refused, so the text is selected for a manual copy.
  const [copied, setCopied] = useState<false | "copied" | "selected">(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const previewImage = previewIndex !== null ? images[previewIndex] ?? null : null;
  const modLabel = shortcutLabel.replace(/\+?S$/i, "").replace(/\+$/, "") || "Ctrl";

  useEffect(() => {
    setPreviewIndex(null);
    setCopied(false);
  }, [entry.id]);

  useEffect(() => {
    if (!copied) return undefined;
    const timer = window.setTimeout(() => setCopied(false), copied === "selected" ? 4000 : 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const savedOnlyReason = gone
    ? "The original draft is unavailable."
    : dirty
      ? SAVE_FIRST
      : null;
  const openReason = !attachable
    ? null
    : savedOnlyReason ?? openBlockedReason;
  const canSave = dirty && !gone && !unconfirmed && !busy;
  const copyBlockedReason = imagesElsewhere
    ? "These images are on the computer where this draft was made. Connect to it, or copy the text."
    : null;
  const offerCopy = gone || (dirty && latestEntry !== null);
  const canSaveAsNew = offerCopy && !busy && (text.trim().length > 0 || images.length > 0) && copyBlockedReason === null;
  const canOpen = attachable && !unconfirmed && openReason === null && !busy;

  // These buttons disable during the request. Return focus before they do
  // so the next keystroke still reaches the editor, including Escape.
  const editorAction = (run: () => void) => ({
    onPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => event.preventDefault(),
    onClick: () => {
      textareaRef.current?.focus({ preventScroll: true });
      run();
    },
  });

  const copyText = () => {
    // A browser clipboard can wait on a permission that never comes. After a
    // short wait the text is selected, so the person can copy it by hand.
    const timedOut = new Promise<boolean>((resolve) => { window.setTimeout(() => resolve(false), 1500); });
    void Promise.race([copyTextToClipboard(text), timedOut]).then((ok) => {
      if (ok) {
        setCopied("copied");
        return;
      }
      const field = textareaRef.current;
      if (!field) return;
      field.focus();
      field.select();
      setCopied("selected");
    });
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (previewIndex !== null) setPreviewIndex(null);
      else onBack();
      return;
    }
    const inText = event.target instanceof HTMLTextAreaElement;
    if (!inText && !(event.target instanceof HTMLElement && event.target.hasAttribute("data-draft-latest-version"))) return;
    if (event.key.toLowerCase() === "s" && isModKey(event) && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      // A held shortcut repeats: only the first press acts.
      if (event.repeat) return;
      // A second Save after a conflict must not silently mean Replace.
      if (unconfirmed) {
        if (!busy) onCheckDrafts();
      } else if (latestEntry && !gone) {
        event.currentTarget.querySelector<HTMLElement>("[data-draft-latest-version]")?.focus();
      } else if (canSave) onSaveEdit(saved, text);
      else if (canSaveAsNew) onSaveAsNew(entry, text);
      return;
    }
    if (inText && event.key === "Enter" && isModKey(event)) {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (canOpen) onAttach(entry);
    }
  };

  const secondaryButton = "inline-flex h-7 items-center gap-1.5 rounded-lg px-2 font-sans text-[11px] text-fg/70 transition-colors hover:bg-fg/[0.06] hover:text-fg/85 disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-transparent";
  const footerReason = unconfirmed ? null : offerCopy
    ? copyBlockedReason
    : attachable
      ? (canOpen || busy ? null : openReason)
      : needsAttention(saved)
        ? "Fix the send with Reschedule, or use Duplicate for an editable copy."
        : armed && saved.status !== "sending"
          ? "A scheduled send stays armed until it goes out. Use Duplicate for an editable copy."
          : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-draft-detail="" onKeyDown={handleKeyDown}>
      <div className="flex items-center gap-2 border-b border-fg/[0.06] px-2.5 py-2">
        <button
          type="button"
          className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 font-sans text-[10.5px] text-muted-fg/60 transition-colors hover:bg-fg/[0.05] hover:text-fg/80"
          onClick={onBack}
        >
          <ArrowLeft size={11} aria-hidden />
          All drafts
        </button>
        <span
          className={cn(
            "min-w-0 truncate rounded-full px-2 py-0.5 font-sans text-[9.5px] font-semibold uppercase tracking-wide",
            needsAttention(entry)
              ? "bg-amber-400/[0.12] text-amber-200/85"
              : armed
                ? "bg-violet-500/[0.14] text-violet-100/80"
                : "bg-fg/[0.06] text-muted-fg/60",
          )}
        >
          {draftKindLabel(entry)}
        </span>
        <span className="ml-auto" />
        <button
          type="button"
          aria-label="Close drafts"
          title="Close"
          className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted-fg/50 transition-colors hover:bg-fg/[0.05] hover:text-fg/75"
          onClick={onClose}
        >
          <X size={12} aria-hidden />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3 pt-2.5">
        <textarea
          ref={textareaRef}
          value={text}
          aria-label="Draft text"
          onChange={(event) => onTextChange(event.target.value)}
          rows={Math.min(10, Math.max(3, text.split("\n").length + 1))}
          className={cn(
            "w-full resize-none rounded-xl border bg-black/25 px-2.5 py-2 font-sans text-[11.5px] leading-5 text-fg/85 outline-none transition-colors focus:border-violet-400/45",
            dirty ? "border-amber-300/25" : "border-fg/[0.09]",
          )}
        />

        {unconfirmed ? (
          <Banner
            layout="inline"
            style={{ marginTop: 6 }}
            model={{
              id: `draft-unconfirmed-${entry.id}`,
              tone: "warning",
              title: "The original draft may still be saved.",
              detail: "Copy your text now or check Drafts when the computer reconnects.",
            }}
          />
        ) : gone ? (
          <Banner
            layout="inline"
            style={{ marginTop: 6 }}
            model={{
              id: `draft-gone-${entry.id}`,
              tone: "warning",
              title: "The original draft is unavailable.",
              detail: "Your text is still here. Save it as a new draft or copy it.",
            }}
          />
        ) : liveState === "changed" && latestEntry !== null ? (
          <>
            <Banner
              layout="inline"
              style={{ marginTop: 6 }}
              model={{
                id: `draft-changed-${entry.id}`,
                tone: "info",
                title: "The saved draft has changed.",
                detail: scheduled && (saved.status ?? "scheduled") === "scheduled"
                  ? "Save as new draft makes an unscheduled copy. The original will still send the text below. Replace with mine updates the scheduled text."
                  : "Save as new draft keeps both versions. Replace with mine overwrites the version below.",
              }}
            />
            <div className="mt-1.5 rounded-lg border border-fg/[0.07] bg-black/15 px-2.5 py-1.5 outline-none focus:ring-2 focus:ring-violet-400/80" data-draft-latest-version="" tabIndex={-1}>
              <div className="font-sans text-[9.5px] font-semibold uppercase tracking-wide text-muted-fg/45">Their version</div>
              <div className="mt-0.5 max-h-24 overflow-y-auto whitespace-pre-wrap break-words font-sans text-[11px] leading-4 text-fg/65">
                {latestEntry.text || "(no text)"}
              </div>
            </div>
          </>
        ) : null}

        <div className="mt-1.5 flex min-h-6 flex-wrap items-center gap-1 font-sans text-[10px] text-muted-fg/50">
          {dirty && !gone ? <span className="mr-1 text-amber-200/75">Unsaved changes</span> : null}
          {dirty && !gone && !unconfirmed ? (
            <button type="button" className="rounded-md px-1.5 py-0.5 hover:bg-fg/[0.05] hover:text-fg/75" onClick={onDiscardEdit}>
              Discard
            </button>
          ) : null}
          {liveState === "changed" && latestEntry !== null ? (
            <button type="button" className="rounded-md px-1.5 py-0.5 hover:bg-fg/[0.05] hover:text-fg/75" onClick={onLoadLatest}>
              Use their version
            </button>
          ) : null}
          <button
            type="button"
            className="ml-auto inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-fg/[0.05] hover:text-fg/75"
            onClick={copyText}
          >
            <CopySimple size={11} aria-hidden />
            {copied === "copied" ? "Copied" : copied === "selected" ? `Selected. Press ${modLabel}+C` : "Copy text"}
          </button>
        </div>

        {attachmentCount > 0 ? (
          <div className="mt-2.5">
            <div className="mb-1.5 font-sans text-[9.5px] font-semibold uppercase tracking-wide text-muted-fg/45">
              Images · {attachmentCount}
            </div>
            {previewImage ? (
              <div className="relative mb-2 overflow-hidden rounded-xl border border-fg/[0.08] bg-black/40">
                <DraftImage
                  attachment={previewImage}
                  imageRefreshKey={imageRefreshKey}
                  binding={composerMachineBinding}
                  available={!imagesElsewhere}
                  fit="contain"
                  alt={attachmentName(previewImage.path)}
                  className="h-[200px] w-full"
                />
                <div className="flex items-center gap-2 border-t border-fg/[0.06] px-2 py-1 font-mono text-[9.5px] text-muted-fg/55">
                  <span className="min-w-0 truncate">{attachmentName(previewImage.path)}</span>
                  <span className="ml-auto shrink-0 tabular-nums">{(previewIndex ?? 0) + 1} / {images.length}</span>
                  <button
                    type="button"
                    aria-label="Close image preview"
                    className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-fg/[0.06] hover:text-fg/80"
                    onClick={() => setPreviewIndex(null)}
                  >
                    <X size={10} aria-hidden />
                  </button>
                </div>
              </div>
            ) : null}
            <div className="flex flex-wrap gap-1.5">
              {images.map((image, index) => (
                <button
                  key={`${image.type}:${image.path}`}
                  type="button"
                  aria-label={`Preview image ${index + 1}: ${attachmentName(image.path)}`}
                  aria-pressed={previewIndex === index}
                  disabled={imagesElsewhere}
                  className={cn(
                    "overflow-hidden rounded-lg border outline-none transition-colors focus-visible:ring-1 focus-visible:ring-violet-400/60 disabled:cursor-default",
                    previewIndex === index ? "border-violet-400/60" : "border-fg/[0.08] hover:border-fg/[0.2]",
                  )}
                  onClick={() => setPreviewIndex(previewIndex === index ? null : index)}
                >
                  <DraftImage
                    attachment={image}
                    imageRefreshKey={imageRefreshKey}
                    binding={composerMachineBinding}
                    available={!imagesElsewhere}
                    className="h-12 w-12"
                  />
                </button>
              ))}
            </div>
            {imagesElsewhere ? (
              <div className="mt-1.5 font-sans text-[10px] leading-4 text-muted-fg/50">
                These images are on the computer where this draft was made. Connect to it to see or use them.
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="mt-2.5 flex flex-wrap items-center gap-1.5 font-mono text-[9.5px] text-muted-fg/45">
          {!scheduled ? <span>{draftMetaLine(entry)}</span> : null}
          {providerLabel(entry) ? <span>{providerLabel(entry)}</span> : null}
          {entry.modelId ?? entry.model ? (
            <span className="truncate">{entry.modelId ?? entry.model}</span>
          ) : null}
          {entry.permissionMode ? (
            <span className="rounded bg-fg/[0.06] px-1 py-px">{entry.permissionMode}</span>
          ) : null}
        </div>
        {scheduled ? (
          <div className={cn(
            "mt-2 flex items-center gap-1.5 font-sans text-[10.5px]",
            armed ? "text-violet-100/80" : "text-fg/60",
          )}>
            <CalendarBlank size={12} className="shrink-0 opacity-70" aria-hidden />
            <span className="min-w-0 truncate">{needsAttention(saved) ? (saved.scheduledAt ? "Was due earlier" : "Not sent") : draftMetaLine(saved)}</span>
            {saved.deliveryPolicy && armed ? (
              <span className="shrink-0 text-muted-fg/50">
                · if late: {saved.deliveryPolicy === "wait" ? "send when back" : saved.deliveryPolicy === "strict" ? "skip" : "grace period"}
              </span>
            ) : null}
          </div>
        ) : null}
        {!gone && needsAttention(saved) ? (
          <Banner
            layout="inline"
            style={{ marginTop: 8 }}
            model={{
              id: `draft-needs-you-${entry.id}`,
              tone: "warning",
              title: saved.lastError?.trim() || "This send could not go out.",
            }}
          />
        ) : null}
      </div>

      <div className="border-t border-fg/[0.06] px-2.5 py-2">
        {footerReason ? (
          <div className="mb-1.5 px-1 font-sans text-[10px] leading-4 text-muted-fg/55" role="status">
            {footerReason}
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-1">
          {unconfirmed ? (
            <button type="button" className={secondaryButton} disabled={busy} {...editorAction(onCheckDrafts)}>
              {busyAction === "load" ? "Checking…" : "Check Drafts"}
            </button>
          ) : null}
          {offerCopy ? (
            <button
              type="button"
              disabled={!canSaveAsNew}
              title={copyBlockedReason ?? (gone ? `Save this text as a new draft (${shortcutLabel})` : "Keep both versions as separate drafts")}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-fg/[0.10] px-2.5 font-sans text-[11px] font-semibold text-fg/90 transition-colors hover:bg-fg/[0.15] disabled:cursor-not-allowed disabled:opacity-45"
              {...editorAction(() => onSaveAsNew(entry, text))}
            >
              {busyAction === "duplicate" ? <SpinnerGap size={12} className="animate-spin" aria-hidden /> : null}
              {busyAction === "duplicate" ? "Saving…" : "Save as new draft"}
            </button>
          ) : null}
          {!unconfirmed && !gone && (dirty || busyAction === "save-edit") ? (
            <button
              type="button"
              disabled={!canSave}
              title={latestEntry
                ? "Save your text over their version"
                : `Save changes (${shortcutLabel})`}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-fg/[0.10] px-2.5 font-sans text-[11px] font-semibold text-fg/90 transition-colors hover:bg-fg/[0.15] disabled:cursor-not-allowed disabled:opacity-45"
              {...editorAction(() => onSaveEdit(saved, text))}
            >
              {busyAction === "save-edit" ? <SpinnerGap size={12} className="animate-spin" aria-hidden /> : null}
              {busyAction === "save-edit" ? "Saving…" : latestEntry ? "Replace with mine" : "Save changes"}
            </button>
          ) : null}
          {!unconfirmed && !offerCopy ? (
            <button
              type="button"
              disabled={busy || savedOnlyReason !== null || copyBlockedReason !== null}
              title={savedOnlyReason ?? copyBlockedReason ?? "Make a plain draft copy"}
              className={secondaryButton}
              {...editorAction(() => onDuplicate(entry))}
            >
              {busyAction === "duplicate" ? <SpinnerGap size={12} className="animate-spin" aria-hidden /> : <CopySimple size={12} aria-hidden />}
              Duplicate
            </button>
          ) : null}
          {!unconfirmed && onSchedule ? (
            <button
              type="button"
              disabled={busy || savedOnlyReason !== null || copyBlockedReason !== null}
              title={savedOnlyReason ?? copyBlockedReason ?? undefined}
              className={secondaryButton}
              onClick={() => onSchedule(entry)}
            >
              <CalendarBlank size={12} aria-hidden />
              {scheduled ? "Reschedule" : "Schedule send"}
            </button>
          ) : null}
          {armed ? (
            <button
              type="button"
              disabled={busy || savedOnlyReason !== null}
              title={savedOnlyReason ?? "Send this now, ahead of its time"}
              className={cn(secondaryButton, "hover:bg-emerald-500/[0.10] hover:text-emerald-100/85")}
              {...editorAction(() => onSendNow(entry))}
            >
              {busyAction === "send" ? <SpinnerGap size={12} className="animate-spin" aria-hidden /> : <PaperPlaneTilt size={12} aria-hidden />}
              {busyAction === "send" ? "Sending…" : "Send now"}
            </button>
          ) : null}
          {!unconfirmed && attachable ? (
            <button
              type="button"
              // Stays clickable when blocked so a click explains why; the
              // reason is also on screen above.
              aria-disabled={!canOpen ? true : undefined}
              title={openReason ?? `Open in the composer (${modLabel}+Enter)`}
              className={cn(
                "ml-auto inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 font-sans text-[11px] font-semibold transition-colors",
                canOpen
                  ? "bg-violet-500/85 text-white hover:bg-violet-500"
                  : "cursor-not-allowed bg-violet-500/25 text-white/50",
              )}
              onClick={() => { if (canOpen) onAttach(entry); }}
            >
              {busyAction === "attach" ? <SpinnerGap size={12} className="animate-spin" aria-hidden /> : <ArrowUUpLeft size={12} aria-hidden />}
              {busyAction === "attach" ? "Opening…" : "Open in composer"}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
