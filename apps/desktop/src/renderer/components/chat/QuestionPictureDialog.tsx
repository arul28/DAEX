import type { CSSProperties } from "react";
import { Check } from "@phosphor-icons/react";
import type { PendingInputOption, PendingInputQuestion } from "../../../shared/types";
import { optionFace } from "../../../shared/questionOptions";
import { Dialog } from "../ui/dialog";
import { OptionPictureView } from "./questionOptionPicture";

/** A choice's picture up close. The other choices with one are a press or an arrow key away. */
export function QuestionPictureDialog({
  question,
  options,
  value,
  picks,
  style,
  disabled,
  onShow,
  onPick,
}: {
  question: PendingInputQuestion;
  options: readonly PendingInputOption[];
  /** The choice shown; null when closed. */
  value: string | null;
  picks: readonly string[];
  /** The asking agent's colors. */
  style?: CSSProperties;
  disabled: boolean;
  onShow: (value: string | null) => void;
  onPick: (value: string) => void;
}) {
  const pictured = options.filter((option) => option.preview?.trim());
  const at = pictured.findIndex((option) => option.value === value);
  const shown = pictured[at];
  if (!shown) return null;
  const picked = picks.includes(shown.value);
  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onShow(null); }}
      title={question.question}
      size="lg"
      headerExtra={(
        <div
          role="tablist"
          aria-label="Choices"
          className="ade-qp-tabs"
          data-agent={style ? "" : undefined}
          style={style}
          onKeyDown={(event) => {
            const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
            if (!step) return;
            event.preventDefault();
            const next = pictured[(at + step + pictured.length) % pictured.length]!;
            onShow(next.value);
            event.currentTarget.querySelectorAll<HTMLElement>("[role='tab']")[pictured.indexOf(next)]?.focus();
          }}
        >
          {pictured.map((option) => (
            <button
              key={option.value}
              type="button"
              role="tab"
              aria-selected={option === shown}
              tabIndex={option === shown ? 0 : -1}
              onClick={() => onShow(option.value)}
            >
              {picks.includes(option.value) ? <Check size={12} weight="bold" aria-hidden /> : null}
              {optionFace(option).label}
            </button>
          ))}
        </div>
      )}
      actions={[
        { label: picked ? "Picked" : "Pick this", onClick: () => onPick(shown.value), disabled, autoFocus: true },
      ]}
    >
      <OptionPictureView key={shown.value} option={shown} large />
      {shown.description ? <p className="ade-qp-about">{shown.description}</p> : null}
    </Dialog>
  );
}
