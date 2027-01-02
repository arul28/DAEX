/**
 * Crisp, warm, non-technical question card for `daex apple plan <intent> --ask`
 * (`APPLE_PLAN_CARD_METADATA_KEY`).
 *
 * Always user-only (`isUserOnlyConsentCard`): no agent or parent chat can answer
 * it or write saved preferences / spend consents on the person's behalf.
 */

import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import {
  ArrowClockwise,
  Camera,
  CaretDown,
  Check,
  DeviceMobile,
  LinkSimple,
  Plugs,
  Question,
  Robot,
  Screencast,
  SpinnerGap,
  Warning,
} from "@phosphor-icons/react";
import type { PendingInputRequest } from "../../../shared/types";
import {
  APPLE_PLAN_ALWAYS_ALLOW_DECLINE_VALUE,
  APPLE_PLAN_ALWAYS_ALLOW_QUESTION_ID,
  APPLE_PLAN_ALWAYS_ALLOW_VALUE,
} from "../../../shared/machineChecksTrust";
import {
  APPLE_PLAN_CLOSED_ANSWER_KEY,
  APPLE_PLAN_OPTION_QUESTION_ID,
  APPLE_PLAN_REPLACED,
  APPLE_PLAN_REMEMBER_QUESTION_ID,
  APPLE_PLAN_SIM_MODEL_QUESTION_ID,
  APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID,
  APPLE_PLAN_SPEND_CONFIRM_VALUE,
  type ApplePlanCardMetadata,
  type ApplePlanCardOption,
  type ApplePlanChoice,
  type ApplePlanTeam,
} from "../../../shared/applePlan";
import { BRAND } from "../../../shared/brand";
import {
  DEVICE_PICK_SCOPE_LABEL,
  DEVICE_PICK_SCOPE_PHRASE,
  DEVICE_PLACE_CLOUD_IPHONE,
  DEVICE_PLACE_CLOUD_LINUX,
  DEVICE_PLACE_CLOUD_MAC,
  type DevicePickKind,
  type DevicePickScope,
} from "../../../shared/devicePicks";
import { ownQuestionValue } from "../../../shared/pendingInputAnswers";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { chatApiPin, withChatPin } from "./chatMachinePin";
import { useAgentChatApi, useChatPaneScope } from "./agentChatApi";
import { showToast } from "../app/toast/toastStore";
import { AnchoredMenu } from "../ui/AnchoredMenu";
import { moveMenuFocus } from "../ui/ContextMenu";
import { Z_LAYERS } from "../ui/zLayers";
import { CardError, CardReceipt, cardEscapeHandler, useCardAsker } from "./composerCardParts";
import { MachineAvatar, machineFormFactor, machinePlatform } from "../remoteTargets/MachineIdentity";
import { CloudLogo } from "../remoteTargets/cloudBrand";
import { BrandMark } from "../terminals/workToolBrandMarks";
import { PromptCard, PromptCardChip, PromptCardFact, PromptCardStop, usePromptCardAsker } from "./PromptCard";
import { AppTile, IphoneArt, SlipArt } from "./promptCardArt";
import "./applePlanCard.css";

type TileKind = "mac" | "cloud" | "flight" | "link" | "expo" | "phone" | "shot" | "setup" | "watch";

function tileKind(option: Pick<ApplePlanCardOption, "id">): TileKind {
  const id = option.id;
  if (id === "appdrop") return "link";
  if (id.startsWith("peer-mac:") || id.startsWith("local") || id.startsWith("release-local") || id.startsWith("release-peer-mac:")) return "mac";
  // A build place with a team carries ":team:<id>" after its own id.
  if (id === DEVICE_PLACE_CLOUD_IPHONE || id === DEVICE_PLACE_CLOUD_MAC || id === DEVICE_PLACE_CLOUD_LINUX || id.startsWith("cloud-mac:") || id === "release-cloud" || id.startsWith("release-cloud:")) return "cloud";
  if (id.includes("testflight") || id.startsWith("release-")) return "flight";
  if (id.startsWith("share-static-proof")) return "shot";
  if (id === "check-again" || id === "connect-asc" || id.startsWith("fix-")) return "setup";
  if (id.startsWith("expo-go")) return "expo";
  if (id === "watch-in-mobile") return "watch";
  return id === "physical-iphone" || id.startsWith("physical-iphone:") ? "phone" : "mac";
}

/** Expo's own mark (the "A" chevron), as Expo Go's icon draws it. */
const EXPO_MARK = "M0 20.084c.043.53.23 1.063.718 1.778.58.849 1.576 1.315 2.303.567.49-.505 5.794-9.776 8.35-13.29a.761.761 0 011.248 0c2.556 3.514 7.86 12.785 8.35 13.29.727.748 1.723.282 2.303-.567.57-.835.728-1.42.728-2.046 0-.426-8.26-15.798-9.092-17.078-.8-1.23-1.044-1.498-2.397-1.542h-1.032c-1.353.044-1.597.311-2.398 1.542C8.267 3.991.33 18.758 0 19.77Z";

/** Apple's TestFlight icon, as the DAEX website draws it. */
function TestFlightIcon({ size }: { size: number }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const blade = "M32 32C28.6 27.4 28.4 19.6 32 14.6C35.6 19.6 35.4 27.4 32 32Z";
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} aria-hidden focusable="false">
      <defs>
        <linearGradient id={`${id}tf`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#5fd3ff" />
          <stop offset="1" stopColor="#1668f2" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="14.5" fill={`url(#${id}tf)`} />
      <circle cx="32" cy="32" r="19.5" fill="none" stroke="#fff" strokeOpacity="0.85" strokeWidth="2.6" />
      <g fill="#fff">
        <path d={blade} />
        <path d={blade} transform="rotate(120 32 32)" />
        <path d={blade} transform="rotate(240 32 32)" />
      </g>
      <circle cx="32" cy="32" r="3.4" fill="#1d7cf5" stroke="#fff" strokeWidth="2.2" />
    </svg>
  );
}

const TILE = 38;

/** One place as a row draws it: a plan card's option, or a place of the Change panel. */
type PlaceRow = Pick<ApplePlanCardOption, "id" | "label" | "subtitle" | "costKind" | "costBadge" | "recommended">
  & Partial<ApplePlanCardOption>;

/** The same icon the person sees for this place everywhere else in DAEX. */
function OptionTile({ option }: { option: PlaceRow }) {
  const kind = tileKind(option);
  const name = cleanOptionTitle(option.label).replace(/^On (?:your )?/i, "");
  if (kind === "mac") {
    const key = option.machineKey || option.id.split(":").slice(1).join(":") || option.id;
    return <MachineAvatar colorKey={key} name={name} platform={option.platform ? machinePlatform(option.platform) : "mac"} formFactor={machineFormFactor({ name })} size={TILE} />;
  }
  if (kind === "flight") return <span className="ade-apple-plan-tile" data-kind="flight" aria-hidden><TestFlightIcon size={TILE} /></span>;
  const glyph = {
    cloud: <CloudLogo size={24} />,
    link: <LinkSimple size={18} weight="bold" />,
    expo: <svg viewBox="0 0 24 24" width={19} height={19} aria-hidden focusable="false"><path d={EXPO_MARK} fill="currentColor" /></svg>,
    phone: <DeviceMobile size={19} weight="fill" />,
    shot: <Camera size={18} weight="fill" />,
    setup: <Plugs size={18} weight="fill" />,
    watch: <Screencast size={19} weight="fill" />,
  }[kind];
  return <span className="ade-apple-plan-tile" data-kind={kind} aria-hidden>{glyph}</span>;
}

/** A small "?" that shows what an option involves, on hover, focus or click. */
export function InfoTip({ steps, label, up = false }: { steps: string[]; label: string; up?: boolean }) {
  const [open, setOpen] = useState(false);
  // Closed on purpose (Escape, or a second click): hover and focus don't reopen it until a new hover or focus.
  const [dismissed, setDismissed] = useState(false);
  const tipId = useId();
  const popRef = useRef<HTMLSpanElement>(null);
  const close = () => { setOpen(false); setDismissed(true); };
  // Kept inside the card: near an edge, the tip slides over instead of running past it.
  const fit = () => {
    const pop = popRef.current;
    const card = pop?.closest(".ade-apple-plan-card");
    if (!pop || !card) return;
    pop.style.setProperty("--tip-shift", "0px");
    const tip = pop.getBoundingClientRect();
    const box = card.getBoundingClientRect();
    const shift = tip.right > box.right - 8 ? box.right - 8 - tip.right : tip.left < box.left + 8 ? box.left + 8 - tip.left : 0;
    pop.style.setProperty("--tip-shift", `${Math.round(shift)}px`);
  };
  return (
    <span className="ade-apple-plan-tip" data-open={open} data-dismissed={dismissed} data-up={up}
      onMouseEnter={() => { setDismissed(false); fit(); }} onMouseLeave={() => setOpen(false)}>
      <button type="button" className="ade-apple-plan-tip-btn" aria-label={`What ${label} involves`}
        aria-expanded={open && !dismissed} aria-describedby={tipId}
        onFocus={() => { setDismissed(false); fit(); }}
        onClick={(event) => {
          event.preventDefault(); event.stopPropagation();
          if (open) close(); else { fit(); setOpen(true); setDismissed(false); }
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !dismissed) {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        }}>
        <Question size={12} weight="bold" aria-hidden />
      </button>
      <span role="tooltip" id={tipId} ref={popRef} className="ade-apple-plan-tip-pop">
        <ul>{steps.map((step) => <li key={step}>{step}</li>)}</ul>
      </span>
    </span>
  );
}

function friendly(text: string | null | undefined, fallback = ""): string {
  return !text || /\b(?:kind\s*[ab]|argv|slot|planId|Revyl|NoMac)\b|daex apple plan/i.test(text) ? fallback : text;
}

function subtitle(option: PlaceRow): string {
  const text = friendly(option.subtitle);
  if (text === option.costBadge || /^Bind this project/i.test(text)) return "";
  if (text.includes("daex proof")) return "Capture screenshots for review";
  return text;
}

/** What a message to the chat asks for. With several apps in the repository, "this request" could be either one. */
function optionsOf(card: ApplePlanCardMetadata, unnamed = "") {
  return "the Apple " + card.intent + " options" + (card.appName ? " for the " + card.appName + " app" : unnamed);
}

function questionFor(card: ApplePlanCardMetadata) {
  // An app's own name can hold a filtered word ("slot-machine"): never hide it.
  if (card.appName) return card.question;
  // An older brain's simulator question, in the person's words.
  return card.question === "Where should I run the iPhone Simulator?"
    ? "Where should I open your app so you can try it?"
    : friendly(card.question, "Which option would you like to use?");
}

/** A paid outside account (Apple's developer membership) is not "free" green, though it costs no credits. */
function badgeKind(option: PlaceRow): string {
  return option.costKind === "free" && option.costOutside ? "external" : option.costKind;
}

function RefreshPlan({ card, onDecline, responding }: {
  card: ApplePlanCardMetadata;
  onDecline?: () => void | Promise<boolean>;
  responding?: boolean;
}) {
  const { pin, sessionId } = useChatRuntimeScope();
  const api = useAgentChatApi();
  const bound = useChatPaneScope() != null;
  const [state, setState] = useState<"ready" | "asking" | "sent" | "failed">("ready");
  const refresh = async () => {
    if (!sessionId) return;
    setState("asking");
    try {
      // An expired answer leaves its request open. The host rejects new
      // messages until the decline resolves. A closed receipt skips this.
      if (onDecline && (await onDecline()) !== true) {
        setState("failed");
        return;
      }
      const text = "Please refresh " + optionsOf(card, " for this request") + ". Show me the choices before continuing.";
      // A steer joins a running turn and starts one in an idle chat. A send
      // into a running turn is refused, and that refusal read as a stop.
      const steered = await withChatPin(chatApiPin(pin, bound), (target) => api.steer({ sessionId, text, sentByUser: true }, target));
      // A full queue resolves without delivering: that is a failure to show.
      if (steered?.reason === "queue_full") throw new Error("queue_full");
      setState("sent");
    } catch {
      setState("failed");
      // The composer unmounts after a successful decline.
      if (onDecline) showToast({ tone: "error", title: "Couldn’t refresh options", message: "Ask this chat to check availability again." });
    }
  };
  return (
    <div className="ade-apple-plan-recovery" role="status">
      <span>{onDecline ? "These options have expired." : "Request closed"}</span>
      {onDecline && (
        <button type="button" className="ade-apple-plan-secondary-btn"
          disabled={responding || state === "asking"} onClick={() => void onDecline()}>
          Dismiss
        </button>
      )}
      {sessionId ? (
        <button type="button" className="ade-apple-plan-secondary-btn" title="Ask this chat to check availability again"
          disabled={responding || state === "asking" || state === "sent"} onClick={refresh}>
          {state === "sent" ? "Refresh requested" : state === "asking" ? "Requesting…" : "Refresh options"}
        </button>
      ) : <span>Ask your agent to check availability again.</span>}
      <PromptCardStop />
      {state === "failed" && <span role="alert">Couldn’t request new options. Try again.</span>}
    </div>
  );
}

/** Splits `"Mac Studio · Free"` -> `"Mac Studio"` so the badge never repeats the suffix. */
export function cleanOptionTitle(label: string): string {
  const parts = label.split(/\s+·\s+/);
  return parts[0]?.trim() || "Device";
}


/** Plain cost text for the right edge of a row. */
export function costText(option: Pick<PlaceRow, "costBadge" | "costKind">): string {
  return friendly(option.costBadge, option.costKind === "free" ? "Free" : "Uses credits");
}

/** "Use Mac Studio", with the price when it costs credits: pressing it is the yes to that price. */
function pickLabel(option: PlaceRow, paid: boolean): string {
  const title = cleanOptionTitle(option.label).replace(/^On (?:your )?/i, "").replace(/^(This|Your)\b/, (word) => word.toLowerCase());
  return `Use ${title}${paid ? ` · ${costText(option)}` : ""}`;
}

/** The main button for the picked option: what happens, plus the price when it costs credits. */
function actionLabel(option: ApplePlanCardOption, paid: boolean, intent: string): string {
  const title = cleanOptionTitle(option.label);
  const kind = tileKind(option);
  // Only a brain that says the account isn't connected gets the connect label;
  // an older one that doesn't send the field keeps the option's own verb.
  const verb = (option.costOutside && option.outsideReady === false) || option.id === "connect-asc" ? "Connect Apple account"
    : kind === "setup" ? title
    : intent === "ship" ? "Send to TestFlight"
    : kind === "link" ? "Create install link"
      : kind === "flight" ? "Send to TestFlight"
        : kind === "expo" ? "Open in Expo Go"
          : kind === "shot" ? "Make screenshots"
            : kind === "phone" ? "Install on my iPhone"
            : kind === "watch" ? "Stream to my iPhone"
              // A wakeable cloud Mac shares the cloud tile; only the cloud iPhone is named so.
              : option.id === "cloud-iphone" && intent === "preview" ? `Open on ${BRAND.CLOUD_NAME} iPhone`
              // Paid: the price takes the place's room, so the button stays one line.
              : intent === "test" ? (paid ? "Run tests" : "Run tests on " + title.replace(/^On (?:your )?/i, ""))
                : /^(?:Upload|Run|Open|Create|Send|Check|Connect|Build|Install|Scan)\b/.test(title) ? title
                  : "Open on " + title.replace(/^On (?:your )?/i, "");
  return paid ? `${verb} · ${costText(option)}` : verb;
}

/** A text button with a short list under it: one pick, made in a menu. */
export function PickMenuButton<T extends string = string>({ label, value, choices, onPick, disabled, ariaLabel, testid, className = "ade-apple-plan-pick-line-btn", children }: {
  /** What the list is of, for a screen reader. */
  label: string;
  value: T | null;
  choices: readonly { id: T; label: string; /** Dim words after it: what it costs. */ detail?: string }[];
  onPick: (id: T) => void;
  disabled: boolean;
  ariaLabel?: string;
  testid?: string;
  className?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const focusRef = useRef<HTMLButtonElement | null>(null);
  const picked = choices.find((choice) => choice.id === value) ?? null;
  const shown = open && !disabled;
  // The menu is hidden for the frame before it is placed, and a hidden item
  // cannot take focus: move focus to the picked one once it is on screen.
  useEffect(() => {
    if (!shown) return;
    let second = 0;
    const first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(() => focusRef.current?.focus());
    });
    return () => {
      window.cancelAnimationFrame(first);
      window.cancelAnimationFrame(second);
    };
  }, [shown]);
  const close = () => {
    setOpen(false);
    window.requestAnimationFrame(() => anchorRef.current?.focus());
  };
  const onMenuKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    moveMenuFocus(event);
  };
  return (
    <>
      <button ref={anchorRef} type="button" className={className} disabled={disabled}
        aria-label={ariaLabel} data-testid={testid}
        aria-haspopup="menu" aria-expanded={shown} onClick={() => setOpen((was) => !was)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && shown) {
            event.preventDefault();
            event.stopPropagation();
            close();
            return;
          }
          // Arrow keys on the button open the menu instead of scrolling the chat.
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          if (shown) focusRef.current?.focus();
          else setOpen(true);
        }}>{children}</button>
      <AnchoredMenu open={shown} anchorRef={anchorRef} onClose={() => setOpen(false)} offset={6}
        zIndex={Z_LAYERS.composerMenu} remeasureKey={choices.length}
        className="kit-popover ade-apple-plan-pick-line-menu" role="menu" aria-label={label} onKeyDown={onMenuKey}>
        {choices.map((choice, index) => {
          const on = choice.id === picked?.id;
          return (
            <button key={choice.id} ref={on || (!picked && index === 0) ? focusRef : undefined} type="button"
              role="menuitemradio" aria-checked={on} tabIndex={-1} className="ade-apple-plan-pick-line-item"
              onClick={() => { onPick(choice.id); close(); }}>
              <span>{choice.label}{choice.detail ? <span className="ade-apple-plan-pick-line-detail"> {choice.detail}</span> : null}</span>
              {on ? <Check size={13} weight="bold" aria-hidden /> : null}
            </button>
          );
        })}
      </AnchoredMenu>
    </>
  );
}

/**
 * "Apple team: Acme Inc. · Change" or "Simulator: iPhone 18 Pro · Change": one
 * pick from a list, the list in a menu under the button. With nothing picked
 * yet, `placeholder` is itself the button ("Simulator: Choose a model").
 */
function PlanPickLine({ label, value, placeholder, choices, onPick, disabled, testid }: {
  label: string;
  /** The picked choice's id; null (or one not in `choices`) shows `placeholder`. */
  value: string | null;
  placeholder: string;
  choices: readonly ApplePlanChoice[];
  onPick: (id: string) => void;
  disabled: boolean;
  testid: string;
}) {
  const picked = choices.find((choice) => choice.id === value) ?? null;
  return (
    <div className="ade-apple-plan-pick-line" data-testid={testid}>
      <span>{label}:{picked ? <strong> {picked.label}</strong> : null}</span>
      {picked ? <span aria-hidden>·</span> : null}
      <PickMenuButton label={label} value={value} choices={choices} onPick={onPick} disabled={disabled}
        ariaLabel={picked ? `Change ${label}` : undefined}>
        {picked ? "Change" : placeholder}
      </PickMenuButton>
    </div>
  );
}

/** "Remember for this lane ▾", beside the buttons of a "where should it run" card. */
export function RememberScope({ scopes, value, onPick, disabled }: {
  scopes: readonly DevicePickScope[];
  value: DevicePickScope;
  onPick: (scope: DevicePickScope) => void;
  disabled: boolean;
}) {
  return (
    <span className="ade-apple-plan-remember ade-apple-plan-scope ade-pc-push">
      <span>Remember</span>
      <PickMenuButton label="Remember this pick" value={value} disabled={disabled} testid="apple-plan-scope"
        choices={scopes.map((scope) => ({ id: scope, label: DEVICE_PICK_SCOPE_LABEL[scope] }))}
        onPick={onPick} ariaLabel={`Remember ${DEVICE_PICK_SCOPE_PHRASE[value]}. Change`}>
        {DEVICE_PICK_SCOPE_PHRASE[value]}
        <CaretDown size={10} weight="bold" aria-hidden />
      </PickMenuButton>
    </span>
  );
}

/** The places as one grouped list, one of them picked. */
export function PlaceRows({ rows, label, selectedId, currentId = null, onSelect, disabled, checkButton }: {
  rows: readonly PlaceRow[];
  label: string;
  selectedId: string | null;
  /** Where the work runs now, marked so. The suggestion then goes unmarked. */
  currentId?: string | null;
  onSelect: (id: string) => void;
  disabled: boolean;
  checkButton?: (className: string) => ReactNode;
}) {
  const [setupOpen, setSetupOpen] = useState<string | null>(null);
  const radioName = useId();
  return (
    <div className="ade-apple-plan-list" role="radiogroup" aria-label={label}>
      {rows.map((opt, index) => {
        const active = opt.id === selectedId;
        const off = Boolean(opt.unavailable);
        const line = subtitle(opt);
        const title = cleanOptionTitle(opt.label);
        const showingSetup = off && setupOpen === opt.id;
        const pill = currentId ? (opt.id === currentId ? "Now" : null) : opt.recommended && !off ? "Recommended" : null;
        return (
          <div key={opt.id} className="ade-apple-plan-row" data-selected={active} data-off={off}
            data-testid={"apple-plan-option-" + opt.id}>
            <label className="ade-apple-plan-row-main">
              <input type="radio" name={radioName} checked={active} disabled={disabled || off} onChange={() => onSelect(opt.id)} />
              <OptionTile option={opt} />
              <span className="ade-apple-plan-row-text">
                <span className="ade-apple-plan-row-title">
                  {title}
                  {pill ? <span className="ade-apple-plan-rec" data-kind={currentId ? "now" : undefined}>{pill}</span> : null}
                </span>
                {line ? (
                  <span className="ade-apple-plan-row-sub">
                    {opt.needs?.length ? (
                      <>
                        {line.replace(/\s*\S+$/, "")}{" "}
                        {/* The last word rides with the "?" so it never sits alone on a line. */}
                        <span className="ade-apple-plan-nowrap">{line.match(/\S+$/)?.[0]}<InfoTip steps={opt.needs} label={title} up={index >= Math.ceil(rows.length / 2)} /></span>
                      </>
                    ) : line}
                  </span>
                ) : null}
              </span>
              <span className="ade-apple-plan-row-cost">
                {off ? (
                  <>
                    <span className="ade-apple-plan-off">{opt.unavailable}</span>
                    <span className="ade-apple-plan-row-links">
                      {opt.setup?.length || opt.needs?.length ? (
                        <button type="button" className="ade-apple-plan-setup-link" aria-expanded={showingSetup}
                          onClick={(event) => { event.preventDefault(); setSetupOpen(showingSetup ? null : opt.id); }}>
                          Set it up
                        </button>
                      ) : null}
                      {checkButton?.("ade-apple-plan-text-btn")}
                    </span>
                  </>
                ) : opt.costOutside ? (
                  opt.outsideReady ? (
                    <span className="ade-apple-plan-price" data-cost="free">
                      <Check size={12} weight="bold" aria-hidden />
                      <span className="ade-apple-plan-wide-only">Account connected</span>
                      <span className="ade-apple-plan-narrow-only">Connected</span>
                    </span>
                  ) : (
                    <span className="ade-apple-plan-price" data-cost="external">{costText(opt)}</span>
                  )
                ) : (
                  <span className="ade-apple-plan-price" data-cost={badgeKind(opt)}>{costText(opt)}</span>
                )}
                {opt.eta && !off ? <span className="ade-apple-plan-eta">{opt.eta}</span> : null}
              </span>
              <span className="ade-apple-plan-radio" aria-hidden />
            </label>
            {showingSetup ? (
              <div className="ade-apple-plan-setup">
                <ol>{(opt.setup ?? opt.needs ?? []).map((step) => <li key={step}>{step}</li>)}</ol>
                {checkButton?.("ade-apple-plan-fix-btn")}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/** What the "where should it run" card is about, in its window. */
function WhereArt({ kind }: { kind: DevicePickKind }) {
  if (kind === "mac") return <SlipArt app={<AppTile size={34} background="#17161f" color="#fff"><BrandMark brand="apple" size={19} color="#fff" /></AppTile>} />;
  return <IphoneArt app={null} mark={kind === "android" ? <BrandMark brand="android" size={42} /> : <BrandMark brand="apple" size={40} color="#17161f" />} />;
}

export function ApplePlanComposer({
  request,
  chatProvider,
  card,
  responding,
  error,
  onAnswer,
  onDecline,
  onClose,
}: {
  request: PendingInputRequest;
  chatProvider: string | null;
  card: ApplePlanCardMetadata;
  responding: boolean;
  error: string | null;
  onAnswer: (answers: Record<string, string>) => void;
  onDecline: () => void | Promise<boolean>;
  /** Closes it with no answer, which is not a No. Absent: non-`where` cards fall back to "Not now", while `where` cards hide the X button rather than declining. */
  onClose?: () => void | Promise<boolean>;
}) {
  // "Where should iPhone work run?": one card for building, running and testing.
  const where = card.where ?? null;
  const { family } = useCardAsker(request.source, chatProvider);
  // Without a session provider, "ade" and "acp" identify only the transport.
  const chatAsker = usePromptCardAsker(family === "ade" || family === "acp" ? null : family);
  const asker = where?.helper ? { name: where.askerName ?? "A helper", face: <Robot size={15} weight="duotone" aria-hidden /> } : chatAsker;
  const [scope, setScope] = useState<DevicePickScope>(!where || where.scopes.includes("chat") ? "chat" : where.defaultScope);
  const checkAgain = card.options.find((opt) => opt.id === "check-again") ?? null;
  // "Check again" and the checklist's fixes are not places to run the app:
  // each lives beside the line it helps.
  const allRows = useMemo(() => card.options.filter((opt) => opt.id !== "check-again" && !opt.fix), [card.options]);
  // Ship with several Apple teams: one team's rows at a time, each place once.
  const teams = useMemo(() => {
    const seen = new Map<string, ApplePlanTeam>();
    for (const opt of allRows) if (opt.team && !seen.has(opt.team.id)) seen.set(opt.team.id, opt.team);
    return [...seen.values()];
  }, [allRows]);
  const startTeam = allRows.find((opt) => opt.team && opt.recommended && !opt.unavailable)?.team?.id
    ?? allRows.find((opt) => opt.team && !opt.unavailable)?.team?.id ?? teams[0]?.id ?? null;
  const [teamId, setTeamId] = useState<string | null>(startTeam);
  const team = teams.length > 1 ? teams.find((t) => t.id === teamId) ?? teams[0]! : null;
  const rows = team ? allRows.filter((opt) => !opt.team || opt.team.id === team.id) : allRows;
  const pickable = rows.filter((opt) => !opt.unavailable);
  // Nothing can be picked yet: the card is all setup, and its one button is Check again.
  const setupOnly = Boolean(checkAgain) && !allRows.some((opt) => !opt.unavailable);
  const defaultSelectedId = pickable.find((opt) => opt.recommended)?.id ?? pickable[0]?.id ?? "";
  const [selectedId, setSelectedId] = useState<string>(defaultSelectedId);
  const selectedOption = pickable.find((opt) => opt.id === selectedId) ?? pickable[0] ?? null;
  const paid = Boolean(selectedOption?.requiresSpendConsent || selectedOption?.costKind === "credits");
  // Choices that publish or cost credits never start remembered; the person ticks it themselves.
  const startsUnticked = (opt: ApplePlanCardOption | null) => Boolean(opt && (opt.publishes || card.intent === "ship"
    || opt.requiresSpendConsent || opt.costKind === "credits"
    || tileKind(opt) === "flight" || tileKind(opt) === "link" || tileKind(opt) === "expo"));
  const [rememberChoice, setRememberChoice] = useState(() => card.canRemember && !startsUnticked(selectedOption));
  // Explicit opt-in checkbox when the selected local peer currently has auto-checks OFF.
  // Always starts unchecked and resets when the user picks another option.
  const [alwaysAllowMachine, setAlwaysAllowMachine] = useState<boolean>(false);
  const canAlwaysAllowSelected = Boolean(where && where.kind !== "mac" && selectedOption?.canAlwaysAllowChecks === true && !setupOnly);
  const rememberScopeValue = /project/i.test(card.rememberScopeLabel) ? "project" : "lane";
  const blockers = (card.checklist ?? []).filter((check) => !check.ok);
  // A new lane simulator: "Simulator: <model> · Change". With no model yet, the person picks one first.
  // Track explicit picks separately so confirming an untouched card never overwrites a newer Settings choice.
  const simModel = card.simulatorModel ?? null;
  const [pickedModelId, setPickedModelId] = useState<string | null>(null);
  const displayedModel = simModel?.choices.find((model) => model.id === (pickedModelId ?? simModel.current?.id)) ?? null;
  const explicitModel = pickedModelId ? simModel?.choices.find((model) => model.id === pickedModelId) ?? null : null;
  const modelFor = (optionId: string) => (simModel?.optionIds.includes(optionId) ? explicitModel : null);
  const modelLine = Boolean(simModel && selectedOption && simModel.optionIds.includes(selectedOption.id));
  const needsModel = modelLine && !displayedModel;
  const question = questionFor(card);
  const narrowQuestion = card.questionNarrow && card.questionNarrow !== question ? card.questionNarrow : null;
  // The ship card keeps one line on what TestFlight is; the others are just the question.
  const explainer = card.intent === "ship" ? card.explainer : null;
  if (/plan expired|options have expired|plan_stale/i.test(error ?? "")) return <RefreshPlan card={card} onDecline={onDecline} responding={responding} />;

  const chooseTeam = (id: string) => {
    setTeamId(id);
    // The same place on the new team stays picked when it can; else that team's first.
    const place = (opt: ApplePlanCardOption | null) => opt?.id.replace(/:team:.*$/, "") ?? "";
    const next = allRows.filter((opt) => opt.team?.id === id && !opt.unavailable);
    const keep = next.find((opt) => place(opt) === place(selectedOption)) ?? next.find((opt) => opt.recommended) ?? next[0] ?? null;
    if (keep) setSelectedId(keep.id);
    setRememberChoice(card.canRemember && !startsUnticked(keep));
    setAlwaysAllowMachine(false);
  };
  const answer = (optionId: string, remember: boolean, spend: boolean, alwaysAllow = false) => {
    if (responding) return;
    const model = modelFor(optionId);
    const chosen = card.options.find((opt) => opt.id === optionId);
    onAnswer({
      [APPLE_PLAN_OPTION_QUESTION_ID]: optionId,
      // Only include the simulator model when the person picked or changed it on this card.
      ...(model ? { [APPLE_PLAN_SIM_MODEL_QUESTION_ID]: model.id } : {}),
      ...(where ? { [APPLE_PLAN_REMEMBER_QUESTION_ID]: scope }
        : card.canRemember ? { [APPLE_PLAN_REMEMBER_QUESTION_ID]: remember ? rememberScopeValue : "once" } : {}),
      // The button names the price, so pressing it is the spend consent.
      ...(spend ? { [APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID]: APPLE_PLAN_SPEND_CONFIRM_VALUE } : {}),
      // Explicit opt-in only when shown for this verified local peer.
      ...(where && where.kind !== "mac" && chosen?.canAlwaysAllowChecks === true
        ? { [APPLE_PLAN_ALWAYS_ALLOW_QUESTION_ID]: alwaysAllow ? APPLE_PLAN_ALWAYS_ALLOW_VALUE : APPLE_PLAN_ALWAYS_ALLOW_DECLINE_VALUE }
        : {}),
    });
  };
  const submit = () => {
    if (!selectedOption || blockers.length || needsModel) return;
    answer(selectedOption.id, card.canRemember && rememberChoice, paid, canAlwaysAllowSelected && alwaysAllowMachine);
  };
  const checkButton = (className: string) => checkAgain && !setupOnly ? (
    <button type="button" className={className} disabled={responding} onClick={() => answer(checkAgain.id, false, false)}>
      <ArrowClockwise size={12} weight="bold" aria-hidden /> Check again
    </button>
  ) : null;

  // On a `where` (device-pick) card, X and Escape must never fall back to
  // `onDecline`, which persists a "No" hold instead of closing without
  // answering (matches iOS `WorkApplePlanCard.swift`).
  const closeAction = onClose ?? (where ? undefined : onDecline);
  const handleClose = closeAction ? () => { void closeAction(); } : undefined;
  const escapeClose = handleClose ? cardEscapeHandler({ responding, onDecline: handleClose }) : undefined;
  const handleCardKeyDown = escapeClose
    ? (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.defaultPrevented) return;
        escapeClose(event);
      }
    : undefined;

  return (
    <PromptCard
      testId="apple-plan-card"
      label={question}
      asker={asker}
      className="ade-apple-plan-card"
      sky="62% 44%"
      chips={where?.helper ? <PromptCardChip>Helper</PromptCardChip> : null}
      art={where ? <WhereArt kind={where.kind} /> : (
        <IphoneArt
          app={card.appName ?? null}
          mark={card.intent === "ship" ? <TestFlightIcon size={44} /> : <BrandMark brand="apple" size={40} color="#17161f" />}
        />
      )}
      question={(
        // One line, never under 14px: a card too narrow for the full question at
        // 14px shows the brain's shorter one instead. Only a long app name wraps.
        <span className="ade-apple-plan-question">
          <span className="ade-apple-plan-question-full" style={{ "--q-len": question.length } as CSSProperties}>{question}</span>
          {narrowQuestion ? (
            <span className="ade-apple-plan-question-narrow" style={{ "--q-len": narrowQuestion.length } as CSSProperties}>{narrowQuestion}</span>
          ) : null}
        </span>
      )}
      onClose={handleClose}
      closeLabel={where ? "Close without answering" : "Not now"}
      closeDisabled={responding}
      closeTestId="apple-plan-close"
      onKeyDown={handleCardKeyDown}
    >
      {explainer ? <PromptCardFact>{explainer}</PromptCardFact> : null}
      {where?.notice ? <PromptCardFact tone="warn">{where.notice}</PromptCardFact> : null}
      {where?.reason ? <PromptCardFact testId="apple-plan-reason"><b>What for:</b> {where.reason}</PromptCardFact> : null}

      {card.checklist?.length ? (
        <section className="ade-apple-plan-section" aria-label="Before you can send it">
          <h4 className="ade-apple-plan-section-title">Before you can send it</h4>
          <ul className="ade-apple-plan-checks">
            {card.checklist.map((check) => (
              <li key={check.label} className="ade-apple-plan-check" data-ok={check.ok}>
                <span className="ade-apple-plan-check-mark" aria-hidden>
                  {check.ok ? <Check size={12} weight="bold" /> : <Warning size={13} weight="fill" />}
                </span>
                <span className="ade-apple-plan-check-label">{check.label}</span>
                {!check.ok && check.fixOptionId ? (
                  <button type="button" className="ade-apple-plan-fix-btn" disabled={responding}
                    onClick={() => answer(check.fixOptionId!, false, false)}>
                    {check.fixLabel ?? "Fix it for me"}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="ade-apple-plan-section" aria-label={question}>
        {team ? (
          <PlanPickLine label="Apple team" value={team.id} placeholder="Choose a team" choices={teams}
            onPick={chooseTeam} disabled={responding} testid="apple-plan-team" />
        ) : null}
        {card.checklist?.length ? <h4 className="ade-apple-plan-section-title">Where should I build it?</h4> : null}
        <PlaceRows key={team?.id ?? ""} rows={rows} label={question} selectedId={selectedOption?.id ?? null} disabled={responding} checkButton={checkButton}
          onSelect={(id) => {
            setSelectedId(id);
            setRememberChoice(card.canRemember && !startsUnticked(rows.find((opt) => opt.id === id) ?? null));
            setAlwaysAllowMachine(false);
          }} />
        {simModel && modelLine ? (
          <PlanPickLine label="Simulator" value={displayedModel?.id ?? null} placeholder="Choose a model" choices={simModel.choices}
            onPick={setPickedModelId} disabled={responding} testid="apple-plan-sim-model" />
        ) : null}
        {canAlwaysAllowSelected && selectedOption ? (
          <label className="ade-apple-plan-remember" style={{ marginTop: 8 }}>
            <input
              type="checkbox"
              checked={alwaysAllowMachine}
              disabled={responding}
              data-testid="apple-plan-always-allow"
              onChange={(event) => setAlwaysAllowMachine(event.target.checked)}
            />
            <span>{`Always allow checks on ${cleanOptionTitle(selectedOption.label)} when it has room`}</span>
          </label>
        ) : null}
      </section>

      <div className="ade-pc-actions">
        {setupOnly ? (
          <button type="button" className="ade-pc-btn" data-kind="primary" disabled={responding}
            onClick={() => answer(checkAgain!.id, false, false)} data-testid="apple-plan-confirm">
            {responding ? <SpinnerGap size={13} className="ade-spin" /> : <ArrowClockwise size={13} weight="bold" aria-hidden />}
            <span>Check again</span>
          </button>
        ) : (
          <button type="button" className="ade-pc-btn" data-kind="primary"
            disabled={responding || !selectedOption || blockers.length > 0 || needsModel}
            title={blockers.length ? "Finish the steps above first" : needsModel ? "Choose a simulator model first" : undefined}
            onClick={submit} data-testid="apple-plan-confirm">
            {responding ? <SpinnerGap size={13} className="ade-spin" /> : null}
            <span>{!selectedOption ? "Continue" : where ? pickLabel(selectedOption, paid) : actionLabel(selectedOption, paid, card.intent)}</span>
          </button>
        )}
        <button type="button" className="ade-pc-btn" disabled={responding}
          onClick={onDecline} data-testid="apple-plan-decline">
          {where ? "No" : "Not now"}
        </button>
        {where ? (
          setupOnly || where.scopes.every((entry) => entry === "chat") ? null : <RememberScope scopes={where.scopes} value={scope} onPick={setScope} disabled={responding} />
        ) : card.canRemember && !setupOnly ? (
          <label className="ade-apple-plan-remember ade-pc-push">
            <input type="checkbox" checked={rememberChoice} disabled={responding} data-testid="apple-plan-remember"
              onChange={(event) => setRememberChoice(event.target.checked)} />
            <span>Use this next time</span>
          </label>
        ) : null}
      </div>

      {error ? <CardError id="apple-plan-error" message={friendly(error, "Couldn’t use this option. Try another one.")} /> : null}
    </PromptCard>
  );
}

/** "Opening on DAEX Cloud iPhone · 5 credits/min · Change": the remembered pick, and a way to change it. */
function RememberedChoice({ card, logo }: { card: ApplePlanCardMetadata; logo: ReactNode }) {
  const { pin, sessionId } = useChatRuntimeScope();
  const api = useAgentChatApi();
  const bound = useChatPaneScope() != null;
  const [state, setState] = useState<"ready" | "asking" | "sent">("ready");
  const change = async () => {
    if (!sessionId) return;
    setState("asking");
    try {
      const text = "Show me " + optionsOf(card) + " again so I can change my pick.";
      const steered = await withChatPin(chatApiPin(pin, bound), (target) => api.steer({ sessionId, text, sentByUser: true }, target));
      if (steered?.reason === "queue_full") throw new Error("queue_full");
      setState("sent");
    } catch {
      setState("ready");
      showToast({ tone: "error", title: "Couldn’t ask for the options", message: "Ask this chat to show the choices again." });
    }
  };
  return (
    <div className="ade-apple-plan-remembered" data-testid="apple-plan-receipt-remembered">
      {logo}
      <span className="ade-apple-plan-remembered-text">{card.receipt}</span>
      {sessionId ? (
        <button type="button" className="ade-apple-plan-text-btn" disabled={state !== "ready"} onClick={() => void change()}>
          {state === "sent" ? "Asked" : "Change"}
        </button>
      ) : null}
    </div>
  );
}

export function ApplePlanReceipt({
  card,
  resolution,
  answers,
}: {
  card: ApplePlanCardMetadata;
  resolution: "accepted" | "declined" | "cancelled" | null;
  answers?: Record<string, string | string[]> | undefined;
}) {
  const logo = (
    <span className="ade-apple-plan-receipt-icon" aria-hidden>
      <DeviceMobile size={13} weight="duotone" />
    </span>
  );

  if (resolution === null) {
    return (
      <CardReceipt
        testId="apple-plan-receipt-open"
        logo={logo}
        state="open"
        name={questionFor(card)}
      />
    );
  }

  if (resolution === "cancelled") {
    if (ownQuestionValue(answers, APPLE_PLAN_CLOSED_ANSWER_KEY) === APPLE_PLAN_REPLACED) {
      return <CardReceipt testId="apple-plan-receipt-replaced" logo={logo} state="not-done" name="" before="Replaced by a newer question" />;
    }
    return <RefreshPlan card={card} />;
  }
  // A remembered choice used without asking: one line, and Change reopens the card.
  if (card.receipt) return <RememberedChoice card={card} logo={logo} />;
  const accepted = resolution === "accepted";
  // One answer per question; a list answer counts its first value.
  const answerOf = (questionId: string) => {
    const raw = ownQuestionValue(answers, questionId);
    return Array.isArray(raw) ? raw[0] : raw;
  };
  const pickedId = answerOf(APPLE_PLAN_OPTION_QUESTION_ID);
  const matched = card.options.find((opt) => opt.id === pickedId);
  const rememberVal = answerOf(APPLE_PLAN_REMEMBER_QUESTION_ID);
  const remembered = rememberVal === "lane" || rememberVal === "project" || rememberVal === "yes";
  const modelId = answerOf(APPLE_PLAN_SIM_MODEL_QUESTION_ID);
  const model = matched && card.simulatorModel?.optionIds.includes(matched.id)
    ? card.simulatorModel.choices.find((choice) => choice.id === modelId) ?? null : null;

  const after = !accepted
    ? (resolution === "declined" ? "not now" : "closed")
    : matched
      ? `${cleanOptionTitle(matched.label)}${model ? ` · ${model.label}` : ""}${remembered ? " · remembered" : ""}`
      : "selected";

  return (
    <CardReceipt
      testId="apple-plan-receipt"
      logo={logo}
      state={accepted ? "done" : "not-done"}
      name="Apple"
      after={after}
    />
  );
}
