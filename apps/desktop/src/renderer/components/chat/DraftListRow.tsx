import {
  ArrowUUpLeft,
  CheckCircle,
  ClockCountdown,
  NotePencil,
  Trash,
  WarningCircle,
  XCircle,
} from "@phosphor-icons/react";
import React from "react";
import type { DraftEntry, OpenProjectBinding } from "../../../shared/types";
import { cn } from "../ui/cn";
import { DraftImage } from "./DraftImage";
import {
  draftAttachmentCount,
  draftAttachments,
  draftAttachmentsUnavailable,
  draftEntryLabel,
  draftMetaLine,
  draftSectionKey,
  isAttachableEntry,
  isPendingSchedule,
  providerLabel,
} from "./draftsFormat";

export type DraftOpenBlock = {
  /** Why "Open" cannot run now; null when it can. */
  reason: string | null;
};

/**
 * One row of the Drafts list. The leading tile says what the row is (a
 * picture for a draft with images, a clock for an armed send, a warning for a
 * send that needs the person, a mark for history), so a person finds a row by
 * its look before reading it.
 */
export function DraftListRow({
  entry,
  imageRefreshKey,
  highlighted,
  busy,
  binding,
  unsavedEdit,
  openBlock,
  onHighlight,
  onPreview,
  onOpen,
  onDelete,
}: {
  entry: DraftEntry;
  imageRefreshKey: readonly DraftEntry[];
  highlighted: boolean;
  busy: boolean;
  binding: OpenProjectBinding | null;
  /** The opened copy of this row has text that is not saved yet. */
  unsavedEdit: boolean;
  openBlock: DraftOpenBlock;
  onHighlight: () => void;
  onPreview: () => void;
  onOpen: () => void;
  onDelete: () => void;
}) {
  const section = draftSectionKey(entry);
  const attachments = draftAttachments(entry);
  const attachmentCount = draftAttachmentCount(entry);
  const imagesElsewhere = draftAttachmentsUnavailable(entry);
  const firstImage = attachments.find((attachment) => attachment.type === "image" || attachment.type === "image-url");
  const source = providerLabel(entry);
  const attachable = isAttachableEntry(entry);
  const armed = section === "scheduled" && isPendingSchedule(entry);
  const label = draftEntryLabel(entry, attachments);

  const tileBase = "relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border";
  let tile: React.ReactNode;
  if (section === "drafts" && firstImage) {
    tile = (
      <span className={cn(tileBase, "border-fg/[0.08] bg-black/25")}>
        <DraftImage
          attachment={firstImage}
          imageRefreshKey={imageRefreshKey}
          binding={binding}
          available={!imagesElsewhere}
          className="h-full w-full rounded-[7px]"
        />
        {attachmentCount > 1 ? (
          <span className="absolute -bottom-1 -right-1 inline-flex min-w-4 items-center justify-center rounded-full border border-[color:var(--chat-panel-border)] bg-[var(--chat-panel-bg)] px-1 font-mono text-[8.5px] font-semibold leading-4 tabular-nums text-fg/75">
            {attachmentCount}
          </span>
        ) : null}
      </span>
    );
  } else if (section === "needs-you") {
    tile = (
      <span className={cn(tileBase, "border-amber-400/20 bg-amber-400/[0.08] text-amber-300/90")}>
        <WarningCircle size={16} aria-hidden />
      </span>
    );
  } else if (section === "scheduled") {
    tile = (
      <span className={cn(tileBase, "border-violet-400/20 bg-violet-500/[0.10] text-violet-200/85")}>
        <ClockCountdown size={16} aria-hidden />
      </span>
    );
  } else if (section === "finished") {
    tile = (
      <span className={cn(tileBase, "border-fg/[0.06] bg-fg/[0.03] text-muted-fg/40")}>
        {entry.status === "sent" ? <CheckCircle size={15} aria-hidden /> : <XCircle size={15} aria-hidden />}
      </span>
    );
  } else {
    tile = (
      <span className={cn(tileBase, "border-fg/[0.07] bg-fg/[0.035] text-muted-fg/50")}>
        <NotePencil size={15} aria-hidden />
      </span>
    );
  }

  return (
    <div
      data-draft-row={entry.id}
      data-highlighted={highlighted ? "" : undefined}
      className={cn(
        // The scroll margin keeps a row clear of the sticky section label.
        "group flex scroll-mt-8 scroll-mb-1 items-center gap-2.5 rounded-xl px-2 py-1.5 transition-colors",
        highlighted ? "bg-fg/[0.075]" : "hover:bg-fg/[0.04]",
        section === "finished" && !highlighted && "opacity-75",
      )}
      onMouseMove={() => {
        if (!document.activeElement?.hasAttribute("data-draft-preview")) onHighlight();
      }}
    >
      {tile}
      <button
        type="button"
        className="min-w-0 flex-1 rounded-md text-left outline-none focus-visible:ring-1 focus-visible:ring-violet-400/50"
        aria-label={`Preview: ${label}`}
        data-draft-preview=""
        onFocus={onHighlight}
        onPointerDown={(event) => event.preventDefault()}
        onClick={onPreview}
      >
        <div className="truncate font-sans text-[11.5px] leading-5 text-fg/82">{label}</div>
        <div
          className={cn(
            "flex min-w-0 items-center gap-1.5 font-mono text-[9.5px] leading-4",
            section === "needs-you" ? "text-amber-200/70" : "text-muted-fg/45",
          )}
        >
          {/* A time ("4m", "Sends 9:00 AM") stays whole; a long reason truncates. */}
          <span
            className={cn(
              section === "drafts" || section === "finished" ? "shrink-0" : "min-w-0 truncate",
              armed && "text-violet-200/75",
            )}
          >
            {draftMetaLine(entry)}
          </span>
          {attachmentCount ? (
            <>
              <span aria-hidden>·</span>
              <span className="shrink-0">
                {attachmentCount} image{attachmentCount === 1 ? "" : "s"}
                {imagesElsewhere ? " on another computer" : ""}
              </span>
            </>
          ) : null}
          {source ? <span aria-hidden className="shrink-0">·</span> : null}
          {source ? <span className="shrink-0">{source}</span> : null}
          {unsavedEdit ? (
            <>
              <span aria-hidden className="shrink-0">·</span>
              <span className="shrink-0 text-amber-200/75">Unsaved edit</span>
            </>
          ) : null}
        </div>
      </button>
      <div
        className={cn(
          "flex shrink-0 items-center gap-0.5 transition-opacity",
          highlighted ? "opacity-100" : "opacity-0 focus-within:opacity-100 group-hover:opacity-100",
        )}
      >
        {attachable ? (
          <button
            type="button"
            // Stays focusable and clickable when blocked, so a click says why.
            aria-disabled={busy || openBlock.reason !== null ? true : undefined}
            aria-label={`Open in composer: ${label}`}
            title={openBlock.reason ?? "Open in the composer"}
            className={cn(
              "inline-flex h-7 items-center gap-1 rounded-lg px-2 font-sans text-[10.5px] font-medium transition-colors",
              openBlock.reason === null && !busy
                ? "text-violet-100/85 hover:bg-violet-500/[0.16]"
                : "cursor-not-allowed text-muted-fg/35",
            )}
            onPointerDown={(event) => event.preventDefault()}
            onClick={onOpen}
          >
            <ArrowUUpLeft size={12} aria-hidden />
            Open
          </button>
        ) : null}
        <button
          type="button"
          aria-label={`${armed ? "Cancel this scheduled send" : "Delete"}: ${label}`}
          title={armed ? "Cancel this scheduled send" : "Delete"}
          disabled={busy}
          className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted-fg/35 transition-colors hover:bg-red-500/10 hover:text-red-300/80 disabled:opacity-30"
          onPointerDown={(event) => event.preventDefault()}
          onClick={onDelete}
        >
          <Trash size={12} aria-hidden />
        </button>
      </div>
    </div>
  );
}

/**
 * An unsaved edit whose draft is gone from the list (opened, sent or deleted
 * on another device, or deleted here). The text lives only in this pane's
 * memory; the row opens it to copy it or save it as a new draft.
 */
export function DetachedEditRow({
  id,
  unconfirmed,
  text,
  onPreview,
  onDiscard,
}: {
  id: string;
  unconfirmed: boolean;
  text: string;
  onPreview: () => void;
  onDiscard: () => void;
}) {
  const label = text.trim().split("\n")[0]?.trim() || "Untitled edit";
  return (
    <div
      data-draft-row={id}
      className="group flex scroll-mt-8 scroll-mb-1 items-center gap-2.5 rounded-xl px-2 py-1.5 transition-colors focus-within:bg-fg/[0.075] hover:bg-fg/[0.04]"
    >
      <span className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-amber-400/20 bg-amber-400/[0.08] text-amber-300/90">
        <NotePencil size={15} aria-hidden />
      </span>
      <button
        type="button"
        className="min-w-0 flex-1 rounded-md text-left outline-none focus-visible:ring-1 focus-visible:ring-violet-400/50"
        aria-label={`Preview unsaved edit: ${label}`}
        data-draft-preview=""
        onPointerDown={(event) => event.preventDefault()}
        onClick={onPreview}
      >
        <div className="truncate font-sans text-[11.5px] leading-5 text-fg/82">{label}</div>
        <div className="truncate font-mono text-[9.5px] leading-4 text-amber-200/70">
          {unconfirmed ? "Open to check the original or copy the text." : "Open to copy the text or save it as a new draft."}
        </div>
      </button>
      <button
        type="button"
        aria-label={`Discard unsaved edit: ${label}`}
        title="Discard this edit"
        className="inline-flex h-7 shrink-0 items-center rounded-lg px-2 font-sans text-[10.5px] font-medium text-muted-fg/50 opacity-0 transition-[opacity,color,background-color] hover:bg-red-500/10 hover:text-red-300/80 focus-visible:opacity-100 group-hover:opacity-100"
        onPointerDown={(event) => event.preventDefault()}
        onClick={onDiscard}
      >
        Discard
      </button>
    </div>
  );
}
