/**
 * The frame of a card that asks the person for something in the prompt box:
 * a window onto the DAEX sky with the thing it is about (`promptCardArt.tsx`),
 * who asks, the question in one line, then the card's own facts and controls.
 *
 * It is solid and takes its colors from the theme. Inside the prompt box
 * (`ChatComposerShell`) the box itself becomes the card, so there is never a
 * box in a box; anywhere else it draws its own edge.
 *
 * A card people see all day (a command, a plan) passes no `art`.
 */
import type { CSSProperties, DragEvent, KeyboardEvent, MouseEvent, ReactNode, Ref } from "react";
import { GearSix, Robot, X } from "@phosphor-icons/react";
import { providerDisplayName } from "../../../shared/pendingInputLabels";
import { publicAssetUrl } from "../../lib/publicAssetUrl";
import { CtoAvatar } from "../cto/avatar/CtoAvatar";
import { useCtoLook } from "../cto/ctoLook";
import { ProviderLogo } from "../shared/ProviderLogos";
import { cn } from "../ui/cn";
import { useChatPaneScope } from "./agentChatApi";
import "./promptCard.css";

export type PromptCardAsker = { name: string; face: ReactNode };

/**
 * Who a card says asks: in a scout's chat the scout, with its face; anywhere
 * else the agent, by its provider, or "Your agent" when the card names none.
 */
export function usePromptCardAsker(family: string | null): PromptCardAsker {
  const scoutName = useChatPaneScope()?.scoutName;
  const look = useCtoLook();
  if (scoutName) return { name: scoutName, face: <CtoAvatar look={look} state="idle" size={20} motion="static" /> };
  if (family) return { name: providerDisplayName(family), face: <ProviderLogo family={family} size={14} /> };
  return { name: "Your agent", face: <Robot size={15} weight="duotone" aria-hidden /> };
}

/** A short fact beside who asks: a state, a limit, where it came from. A long name is cut, so the close button keeps its place. */
export function PromptCardChip({ tone, title, testId, children }: { tone?: "warn" | "danger"; title?: string; testId?: string; children: ReactNode }) {
  return <span className="ade-pc-chip" data-tone={tone} title={title} data-testid={testId}>{typeof children === "string" ? <span className="ade-pc-chip-text">{children}</span> : children}</span>;
}

export function PromptCard({
  testId,
  label,
  asker,
  verb = "asks",
  question,
  art,
  sky = "30% 40%",
  chips,
  onOpenSettings,
  settingsLabel = "Open settings",
  onClose,
  closeLabel = "Close request",
  closeDisabled = false,
  settingsTestId = `${testId}-settings`,
  closeTestId = `${testId}-decline`,
  className,
  rootRef,
  rootProps,
  onKeyDown,
  onMouseDown,
  onDragOver,
  onDrop,
  children,
}: {
  testId: string;
  /** What a screen reader calls the card. */
  label: string;
  /** Null: the card has no asker line, only its chips and buttons. */
  asker: PromptCardAsker | null;
  verb?: string;
  question: ReactNode;
  /** The thing the card is about, in its window. Absent: no window. */
  art?: ReactNode;
  /** Which part of the sky the window shows, so two cards in a row differ. */
  sky?: string;
  chips?: ReactNode;
  onOpenSettings?: () => void;
  settingsLabel?: string;
  onClose?: () => void;
  closeLabel?: string;
  closeDisabled?: boolean;
  settingsTestId?: string;
  closeTestId?: string;
  className?: string;
  rootRef?: Ref<HTMLDivElement>;
  rootProps?: { [key: `data-${string}`]: string | undefined; style?: CSSProperties };
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  onMouseDown?: (event: MouseEvent<HTMLDivElement>) => void;
  onDragOver?: (event: DragEvent) => void;
  onDrop?: (event: DragEvent) => void;
  children?: ReactNode;
}) {
  return (
    <div
      {...rootProps}
      ref={rootRef}
      role="group"
      aria-label={label}
      data-testid={testId}
      data-art={art ? "true" : undefined}
      className={cn("ade-pc", className)}
      onKeyDown={onKeyDown}
      onMouseDown={onMouseDown}
      onDragOver={onDragOver}
      onDrop={onDrop}
      tabIndex={-1}
    >
      <div className="ade-pc-grid">
        {art ? (
          <span
            className="ade-pc-window"
            style={{ backgroundImage: `url("${publicAssetUrl("scenes/thumbs/twilight-sky.webp")}")`, backgroundPosition: sky }}
            aria-hidden
          >
            {art}
          </span>
        ) : null}
        <div className="ade-pc-body">
          <div className="ade-pc-who">
            {asker ? (
              <span className="ade-pc-asker">
                <span className="ade-pc-face" aria-hidden>{asker.face}</span>
                <span className="ade-pc-asker-name">{asker.name} {verb}</span>
              </span>
            ) : null}
            <span className="ade-pc-tools">
              {chips}
              {onOpenSettings ? (
                <button type="button" className="ade-pc-icon" title={settingsLabel} aria-label={settingsLabel} data-testid={settingsTestId} onClick={onOpenSettings}>
                  <GearSix size={15} weight="bold" aria-hidden />
                </button>
              ) : null}
              {onClose ? (
                <button type="button" className="ade-pc-icon" disabled={closeDisabled} title={closeLabel} aria-label={closeLabel} data-testid={closeTestId} onClick={onClose}>
                  <X size={14} weight="bold" aria-hidden />
                </button>
              ) : null}
            </span>
          </div>
          <h3 className="ade-pc-question">{question}</h3>
          {children}
        </div>
      </div>
    </div>
  );
}

/** One line of what the person decides on. `<b>` marks the part that matters. */
export function PromptCardFact({ children, tone, testId, title }: { children: ReactNode; tone?: "warn"; testId?: string; title?: string }) {
  return <p className="ade-pc-fact" data-tone={tone} data-testid={testId} title={title}>{children}</p>;
}

/** The mark of a card's one-line record in the transcript: a small piece of the same sky. */
export function PromptCardReceiptMark({ children, size = 18 }: { children: ReactNode; size?: number }) {
  return (
    <span
      className="ade-pc-receipt"
      style={{ width: size, height: size, backgroundImage: `url("${publicAssetUrl("scenes/thumbs/twilight-sky.webp")}")` }}
      aria-hidden
    >
      {children}
    </span>
  );
}
