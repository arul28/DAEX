/**
 * The frame of a card that asks the person for something in the prompt box:
 * a window onto the DAEX sky with the thing it is about (`promptCardArt.tsx`),
 * who asks, the question in one line, then the card's own facts and controls.
 *
 * It is solid and takes its colors from the theme. Inside the prompt box
 * (`ChatComposerShell`) the box itself becomes the card, so there is never a
 * box in a box; anywhere else it draws its own edge.
 *
 * Every ask has its drawing: an approval people see all day too
 * (`AgentCardComposer`), with one that says what is asked and no more height
 * for it. A plan, which is a page to read, passes no `art`. One whose answers
 * need the room (a question) passes `scene`: the whole card is the sky, with
 * the question and its facts on it and the answers as solid tiles.
 */
import { createContext, useContext, type CSSProperties, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref } from "react";
import { GearSix, Robot, X } from "@phosphor-icons/react";
import { providerDisplayName } from "../../../shared/pendingInputLabels";
import { contrastRatio, mixColors, parseColor, toHex, WCAG_AA_TEXT_CONTRAST } from "../../../shared/theme/color";
import { publicAssetUrl } from "../../lib/publicAssetUrl";
import { CtoAvatar } from "../cto/avatar/CtoAvatar";
import { useCtoLook } from "../cto/ctoLook";
import { ProviderLogo } from "../shared/ProviderLogos";
import { providerColor } from "../usage/providerColors";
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

/**
 * The running turn's Stop button. A card stands in for the prompt box and its
 * row of buttons, so the card carries the one that still counts.
 */
const PromptCardStopContext = createContext<ReactNode>(null);
export const PromptCardStopProvider = PromptCardStopContext.Provider;
export function PromptCardStop() {
  const stop = useContext(PromptCardStopContext);
  return stop ? <span className="contents" data-prompt-card-stop="">{stop}</span> : null;
}

/** Stop and its menu are not the card's own: Enter there stops the turn, it never answers the card. */
function fromStop(event: { target: EventTarget }): boolean {
  return event.target instanceof Element && event.target.closest("[data-prompt-card-stop], [data-active-stop-menu]") != null;
}

const WHITE = { r: 255, g: 255, b: 255 };
const BLACK = { r: 0, g: 0, b: 0 };
const NEAR_BLACK = { r: 27, g: 21, b: 18 };

/** A color with words that read on it: near-black, or white on the color a shade deeper when it needs that. */
function filled(color: string): { fill: string; ink: string } {
  let fill = parseColor(color)!;
  if (contrastRatio(NEAR_BLACK, fill) >= WCAG_AA_TEXT_CONTRAST) return { fill: color, ink: toHex(NEAR_BLACK) };
  while (contrastRatio(WHITE, fill) < WCAG_AA_TEXT_CONTRAST) fill = mixColors(fill, BLACK, 0.98);
  return { fill: toHex(fill), ink: toHex(WHITE) };
}

/** Dresses a card in the asking agent's own color: its picked answers, its buttons and the light in its sky. */
export function agentCardColors(family: string): CSSProperties {
  const dark = filled(providerColor(family, "dark"));
  const light = filled(providerColor(family, "light"));
  return {
    "--agent-dark": dark.fill,
    "--agent-dark-ink": dark.ink,
    "--agent-light": light.fill,
    "--agent-light-ink": light.ink,
    "--agent-glow": providerColor(family, "dark"),
  } as CSSProperties;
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
  scene,
  facts,
  sky = "30% 40%",
  lead,
  chips,
  buttons,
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
  /** The asker's face. The whole card is then the sky. Instead of `art`. */
  scene?: ReactNode;
  /** What the person decides on, right under the question. */
  facts?: ReactNode;
  /** Which part of the sky the window shows, so two cards in a row differ. */
  sky?: string;
  /** Right after who asks: what it asks through, the questions it has. */
  lead?: ReactNode;
  chips?: ReactNode;
  /** The card's own small buttons, before Settings and Close. */
  buttons?: ReactNode;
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
  const skyStyle = { backgroundImage: `url("${publicAssetUrl("scenes/thumbs/twilight-sky.webp")}")`, backgroundPosition: sky };
  const who = (
      <div className="ade-pc-who">
        {asker ? (
          <span className="ade-pc-asker">
            {scene ? null : <span className="ade-pc-face" aria-hidden>{asker.face}</span>}
            <span className="ade-pc-asker-name">{asker.name} {verb}</span>
          </span>
        ) : null}
        {lead ? <span className="ade-pc-lead">{lead}</span> : null}
        <span className="ade-pc-tools">
          {chips}
          <PromptCardStop />
          {buttons}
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
  );
  return (
    <div
      {...rootProps}
      ref={rootRef}
      role="group"
      aria-label={label}
      data-testid={testId}
      data-art={art ? "true" : undefined}
      data-scene={scene ? "" : undefined}
      className={cn("ade-pc", className)}
      onKeyDown={onKeyDown && ((event) => { if (!fromStop(event)) onKeyDown(event); })}
      onMouseDown={onMouseDown && ((event) => { if (!fromStop(event)) onMouseDown(event); })}
      onDragOver={onDragOver}
      onDrop={onDrop}
      tabIndex={-1}
    >
      {scene ? (
        <>
          <span className="ade-pc-sky" aria-hidden><img src={publicAssetUrl("scenes/1920/twilight-sky.webp")} alt="" decoding="async" draggable={false} /></span>
          <header className="ade-pc-head">
            <span className="ade-pc-head-face" aria-hidden>{scene}</span>
            <div className="ade-pc-head-words">
              {who}
              <h3 className="ade-pc-question">{question}</h3>
              {facts}
            </div>
          </header>
          <div className="ade-pc-body">{children}</div>
        </>
      ) : (
        <div className="ade-pc-grid">
          {art ? <span className="ade-pc-window" style={skyStyle} aria-hidden>{art}</span> : null}
          <div className="ade-pc-body">
            {who}
            <h3 className="ade-pc-question">{question}</h3>
            {facts}
            {children}
          </div>
        </div>
      )}
    </div>
  );
}

/** One line of what the person decides on. `<b>` marks the part that matters. */
export function PromptCardFact({ children, tone, testId, title, lines }: { children: ReactNode; tone?: "warn"; testId?: string; title?: string; /** Its own line breaks stay. */ lines?: boolean }) {
  return <p className="ade-pc-fact" data-tone={tone} data-lines={lines || undefined} data-testid={testId} title={title}>{children}</p>;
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
