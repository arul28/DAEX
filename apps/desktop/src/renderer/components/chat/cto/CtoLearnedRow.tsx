import React, { useCallback, useId, useState } from "react";
import { Broom, Lightbulb } from "@phosphor-icons/react";
import {
  CTO_LEARNED_AREA_LABEL,
  type CtoLearnedArea,
  type CtoLearnedChange,
} from "../../../../shared/types/chat";
import { CTO_UNDO_ALL_CHANGES, type CtoTidySummary } from "../../../../shared/types/cto";
import { showToast } from "../../app/toast/toastStore";
import { useChatRuntimeScope } from "../ChatRuntimeScope";
import { useCtoHomeBridge } from "../../cto/ctoHomeBridge";
import "./ctoChat.css";

/** The verb a change reads as, by what it changed and how. */
const VERB: Record<CtoLearnedArea, Record<CtoLearnedChange["op"], string>> = {
  project_notes: { added: "Saved a note", changed: "Updated a note", removed: "Dropped a note" },
  user_notes: { added: "Noted about you", changed: "Updated a note about you", removed: "Forgot about you" },
  rules: { added: "New rule", changed: "Sharpened a rule", removed: "Dropped a rule" },
  skill: { added: "Saved a skill", changed: "Updated a skill", removed: "Deleted a skill" },
};

function singleLineSummary(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** "3.8 KB" past a kilobyte, else bytes. */
function sizeLabel(bytes: number): string {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} bytes`;
}

/** "Merged 4 duplicates, archived 3 stale notes, cleared 2 finished to-dos." */
export function describeTidy(tidy: CtoTidySummary): string {
  const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  const parts = [
    tidy.merged ? `merged ${plural(tidy.merged, "duplicate", "duplicates")}` : null,
    tidy.archived ? `archived ${plural(tidy.archived, "unused note", "unused notes")}` : null,
    tidy.clearedWork ? `cleared ${plural(tidy.clearedWork, "finished to-do", "finished to-dos")}` : null,
  ].filter(Boolean) as string[];
  if (!parts.length) return "";
  const sentence = parts.join(", ");
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
}

function changeTitle(change: CtoLearnedChange): string {
  const parts = [change.text];
  if (change.detail) parts.push(change.detail);
  if (change.previous) parts.push(`Was: ${change.previous}`);
  return parts.join("\n");
}

/**
 * What one CTO turn changed in its rules, skills and notes.
 *
 * Project notes stay quiet in the closed row (just the short label, e.g.
 * "Updated a note", with full text and Undo inside when clicked). Rules and
 * notes about the person (and skills) keep their text visible on one clean
 * line so changes that shape how the scout treats the person are never hidden.
 * Undo goes to the chat's machine (its pin); the host draws the row again
 * with the change marked undone, so this row keeps no undone state of its own
 * beyond the call in flight.
 */
export function CtoLearnedRow({
  learnId,
  changes,
  tidy,
}: {
  learnId: string;
  changes: readonly CtoLearnedChange[];
  /** A memory tidy: one "Tidied memory" line with the bytes saved and Undo all. */
  tidy?: CtoTidySummary;
}) {
  const { pin } = useChatRuntimeScope();
  const [pending, setPending] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const detailId = useId();
  // The chat's home: its pin, or a scout's home under a scout page.
  const home = useCtoHomeBridge(pin);
  const canUndo = home != null;

  const runUndo = useCallback(async (changeId: string) => {
    if (!home) return;
    setPending(changeId);
    try {
      const result = await home.undoLearned({ learnId, changeId });
      if (!result.undone) showToast({ tone: "warning", title: "Couldn't undo that", message: result.note });
      else if (result.note) showToast({ tone: "info", title: "Undone", message: result.note });
    } catch (error) {
      showToast({
        tone: "error",
        title: "Couldn't undo that",
        message: error instanceof Error && error.message ? error.message : undefined,
      });
    } finally {
      setPending(null);
    }
  }, [home, learnId]);

  const undoControl = (change: CtoLearnedChange) => (change.undone ? (
    <span className="ade-cto-learned-undone">Undone</span>
  ) : canUndo ? (
    <button
      type="button"
      className="ade-cto-learned-undo"
      disabled={pending != null}
      onClick={() => { void runUndo(change.id); }}
      aria-label={`Undo: ${change.text}`}
    >
      {pending === change.id ? "Undoing…" : "Undo"}
    </button>
  ) : null);

  if (tidy) {
    const allUndoneTidy = changes.length > 0 && changes.every((change) => change.undone);
    const detail = describeTidy(tidy);
    return (
      <div className="ade-cto-learned" data-testid="cto-tidied-row" data-open={open ? "true" : undefined}>
        <div className="ade-cto-learned-line" data-undone={allUndoneTidy ? "true" : undefined}>
          <button
            type="button"
            className="ade-cto-learned-toggle"
            aria-expanded={open}
            aria-controls={detailId}
            title={[detail, ...changes.map(changeTitle)].filter(Boolean).join("\n\n")}
            onClick={() => setOpen((value) => !value)}
          >
            <Broom size={12} weight="regular" className="ade-cto-learned-icon" aria-hidden />
            <span className="ade-cto-learned-verb">Tidied memory</span>
            <span className="ade-cto-learned-text">
              {sizeLabel(tidy.beforeBytes)} → {sizeLabel(tidy.afterBytes)}
            </span>
            {detail ? <span className="ade-cto-learned-more">{detail}</span> : null}
          </button>
          {allUndoneTidy ? (
            <span className="ade-cto-learned-undone">Undone</span>
          ) : canUndo ? (
            <button
              type="button"
              className="ade-cto-learned-undo"
              disabled={pending != null}
              onClick={() => { void runUndo(CTO_UNDO_ALL_CHANGES); }}
              aria-label="Undo the whole tidy"
            >
              {pending === CTO_UNDO_ALL_CHANGES ? "Undoing…" : "Undo"}
            </button>
          ) : null}
        </div>
        {open ? (
          <ul id={detailId} className="ade-cto-learned-list">
            {tidy.model ? (
              <li className="ade-cto-learned-item">
                <span className="ade-cto-learned-body">
                  <span className="ade-cto-learned-aside">Merged by {tidy.model} in one pass; refused unless it came out smaller.</span>
                </span>
              </li>
            ) : null}
            {changes.map((change) => (
              <li
                key={change.id}
                className="ade-cto-learned-item"
                data-undone={change.undone ? "true" : undefined}
                data-op={change.op}
              >
                <span className="ade-cto-learned-body">
                  <span className="ade-cto-learned-area">{VERB[change.area][change.op]}</span>
                  <span className="ade-cto-learned-full">{change.text}</span>
                  {change.previous ? <span className="ade-cto-learned-aside">Was: {change.previous}</span> : null}
                </span>
                {undoControl(change)}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    );
  }

  const first = changes[0];
  if (!first) return null;
  const single = changes.length === 1;
  const allUndone = changes.every((change) => change.undone);
  const more = changes.length - 1;
  const isProjectNotesOnly = changes.every((change) => change.area === "project_notes");
  const primary = changes.find((change) => change.area !== "project_notes") ?? first;
  const showInlineUndo = single && !isProjectNotesOnly;


  return (
    <div className="ade-cto-learned" data-testid="cto-learned-row" data-open={open ? "true" : undefined}>
      <div className="ade-cto-learned-line" data-undone={allUndone ? "true" : undefined}>
        <button
          type="button"
          className="ade-cto-learned-toggle"
          aria-expanded={open}
          aria-controls={detailId}
          title={changes.map(changeTitle).join("\n\n")}
          onClick={() => setOpen((value) => !value)}
        >
          <Lightbulb size={12} weight="regular" className="ade-cto-learned-icon" aria-hidden />
          <span className="ade-cto-learned-verb">{VERB[primary.area][primary.op]}</span>
          {!isProjectNotesOnly ? (
            <span className="ade-cto-learned-text" data-op={primary.op}>
              {singleLineSummary(primary.text)}
            </span>
          ) : null}
          {more > 0 ? <span className="ade-cto-learned-more">+{more} more</span> : null}
        </button>
        {showInlineUndo
          ? undoControl(primary)
          : allUndone
            ? <span className="ade-cto-learned-undone">Undone</span>
            : null}
      </div>
      {open ? (
        <ul id={detailId} className="ade-cto-learned-list">
          {changes.map((change) => (
            <li
              key={change.id}
              className="ade-cto-learned-item"
              data-undone={change.undone ? "true" : undefined}
              data-op={change.op}
            >
              <span className="ade-cto-learned-body">
                <span className="ade-cto-learned-area">{single ? CTO_LEARNED_AREA_LABEL[change.area] : VERB[change.area][change.op]}</span>
                <span className="ade-cto-learned-full">{change.text}</span>
                {change.detail ? <span className="ade-cto-learned-aside">{change.detail}</span> : null}
                {change.previous ? <span className="ade-cto-learned-aside">Was: {change.previous}</span> : null}
              </span>
              {showInlineUndo ? null : undoControl(change)}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
