import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { ArrowsOutSimple, CaretDown, CaretLeft, CaretRight, CaretUp, Check, Eye, Paperclip, Robot, Warning } from "@phosphor-icons/react";
import { waitingOnYouDescription, type PendingInputOption, type PendingInputQuestion, type PendingInputRequest } from "../../../shared/types";
import {
  answerState,
  answeredQuestionCount,
  buildAnswers,
  foldedSummary,
  isLoneTypedReply,
  isQuestionAnswered,
  loneTypedReplyAnswers,
  notePlaceholder,
  optionsForQuestion,
  ownQuestionValue,
  sendLabel,
} from "../../../shared/pendingInputAnswers";
import { cardAskerFamily, pendingInputHeaderLabel, providerDisplayName } from "../../../shared/pendingInputLabels";
import { answerLayout, optionFace, ownHeader, questionTabName } from "../../../shared/questionOptions";
import { AGENT_CARD_LABELS, agentCardForRequest } from "../../../shared/agentCard";
import { CtoAvatar } from "../cto/avatar/CtoAvatar";
import { useCtoLook } from "../cto/ctoLook";
import { ProviderLogo } from "../shared/ProviderLogos";
import { Banner } from "../ui/notice";
import { useChatPaneScope } from "./agentChatApi";
import {
  hydrateAskQuestionDraft,
  type AskQuestionDraftState,
  type PendingInputSubmittedDraft,
} from "./closingPendingInputs";
import { areActions, ToolMark, useOptionGlyph } from "./questionOptionGlyph";
import { OptionPictureView } from "./questionOptionPicture";
import { QuestionPictureDialog } from "./QuestionPictureDialog";
import { navigateToSpawnedChat } from "./spawnNavigation";
import { agentCardColors, PromptCard, PromptCardChip, PromptCardFact, PromptCardStop, usePromptCardAsker } from "./PromptCard";
import "./askQuestionCard.css";
import { CloudSignInStep, type CloudSignInStepProps } from "./launch/CloudSignInStep";
import { ADE_CLOUD_APPROVAL_METADATA_KEY } from "../../../shared/adeCloud";
import { navigateToAppTarget } from "../../lib/openExternal";
import { isImeComposing } from "../../lib/imeComposition";

/**
 * The ask-question surface, anchored in the composer.
 *
 * A blocking question takes the textarea's place in the composer frame.
 * Non-blocking questions sit above the live composer.
 *
 * Three behaviours here are load-bearing, each fixing a specific defect:
 *
 * 1. **Select marks; it does not advance.** The previous card submitted
 *    immediately on click for a single single-select question — unless the
 *    freeform field happened to hold text, in which case the same click only
 *    selected. One gesture, two outcomes, no signal. `Next` / `Enter` advances
 *    now, and the note field stays reachable the whole time.
 *
 * 2. **Hover mutates no state.** Options used to set the focused option on
 *    `mouseEnter`, which swapped the preview, which changed the card's height,
 *    which made the virtualizer re-measure and reconcile scroll — so the row
 *    walked out from under the cursor and the click landed on its neighbour.
 *    Nothing here is driven by `:hover`. A choice's picture is on the choice
 *    from the start, or in one place beside a folded list whose size it never
 *    changes; looking closer is a dialog. None of them moves a row.
 *
 * 3. **Only the option list scrolls.** Header, note row, and footer are pinned
 *    outside the scroll region, so Decline / Next / Send are reachable at any
 *    list length. The list's budget comes from the chat *surface*
 *    (transcript + composer, whose sum is invariant to how the two divide it),
 *    never from the transcript viewport — the viewport shrinks as the card
 *    grows, and feeding that back in is a runaway loop that eats the screen.
 *    iOS learned this the hard way; see `workPendingInputMaxHeight`.
 */

/**
 * Fraction of the chat surface the option viewport may claim.
 *
 * The minimum is deliberately large enough for an ordinary question whose
 * choices have pictures. Nested scrolling should be the long-list fallback,
 * not the default experience for the common case.
 */
const OPTIONS_HEIGHT_FRACTION = 0.55;
const OPTIONS_MIN_HEIGHT = 260;
const OPTIONS_MAX_HEIGHT = 520;
/** A folded list is one line a choice: about seven show, and the rest scroll. */
const LIST_MAX_HEIGHT = 380;
/** Below this, three pictures no longer fit side by side (`askQuestionCard.css` draws the line in the same place). */
const NARROW_CARD = 660;

/** "Questions from Claude", "Claude needs your input", "Waiting on your answers.": the card already says it. */
function saysOnlyThatItAsks(text: string): boolean {
  const said = text.trim();
  return /^(questions? from \S+( \S+)?|\S+( \S+)? needs your input)$/i.test(said) || said === waitingOnYouDescription() || said === waitingOnYouDescription(2);
}

/**
 * Measure the chat surface — the shell that holds the transcript and the
 * composer — and derive the option list's budget from it.
 *
 * `[data-chat-shell-layout]` is that shell. Its height does not change when the
 * card grows (the transcript simply gets less of it), which is exactly the
 * property that makes it safe to feed back in. Falling back to the window is
 * fine and equally invariant; the transcript viewport is not, and nor is the
 * nearest `[data-chat-appearance-root]`: that is the composer's own dock, as
 * tall as this card.
 */
function useOptionsMaxHeight(anchor: HTMLElement | null): number {
  const [surfaceHeight, setSurfaceHeight] = useState<number>(() => (
    typeof window === "undefined" ? 720 : window.innerHeight
  ));

  useEffect(() => {
    if (typeof window === "undefined") return;
    const surface = anchor?.closest<HTMLElement>("[data-chat-shell-layout]") ?? null;
    const read = () => {
      const next = surface?.clientHeight || window.innerHeight;
      setSurfaceHeight((prev) => (Math.abs(prev - next) < 2 ? prev : next));
    };
    read();
    window.addEventListener("resize", read);
    let observer: ResizeObserver | null = null;
    if (surface && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(read);
      observer.observe(surface);
    }
    return () => {
      window.removeEventListener("resize", read);
      observer?.disconnect();
    };
  }, [anchor]);

  return Math.round(Math.min(
    OPTIONS_MAX_HEIGHT,
    Math.max(OPTIONS_MIN_HEIGHT, surfaceHeight * OPTIONS_HEIGHT_FRACTION),
  ));
}

function useIsNarrow(card: HTMLElement | null): boolean {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    if (!card) return;
    const read = () => setNarrow(card.clientWidth > 0 && card.clientWidth < NARROW_CARD);
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(card);
    return () => observer.disconnect();
  }, [card]);
  return narrow;
}

/**
 * What is picked on the cards still open, so leaving a card's page and coming
 * back keeps it (the Scouts page closes behind you). Words in the shared editor
 * are the prompt box's own draft. In memory only, never a secret, only the last
 * few, and gone once the card is answered.
 */
const OPEN_ANSWERS_KEPT = 20;
const openAnswers = new Map<string, AskQuestionDraftState>();

/**
 * One card of one chat. The provider's ids repeat between chats: every Codex
 * process counts its own requests from the start. A chat's id is random, so it
 * names one chat on one computer.
 */
function openAnswersKey(chatId: string, request: PendingInputRequest): string {
  return JSON.stringify([chatId, request.source, request.itemId, request.requestId, request.questions.map((entry) => entry.question)]);
}

function keepOpenAnswers(key: string, questions: PendingInputRequest["questions"], state: AskQuestionDraftState): void {
  const secret = new Set(questions.filter((entry) => entry.isSecret).map((entry) => entry.id));
  const open = <T,>(byId: Record<string, T>) => Object.fromEntries(Object.entries(byId).filter(([id]) => !secret.has(id)));
  openAnswers.delete(key);
  openAnswers.set(key, { picksById: open(state.picksById), notesById: open(state.notesById), page: state.page });
  if (openAnswers.size > OPEN_ANSWERS_KEPT) openAnswers.delete(openAnswers.keys().next().value!);
}

/**
 * For a host whose card can go away while its answer is on the way (a CLI's):
 * keeps what was sent until it arrives, so a card opened again after a failure
 * still has it.
 */
export function keepAnswersUntilSent(chatId: string, request: PendingInputRequest, state: AskQuestionDraftState, sent: Promise<boolean>): void {
  const key = openAnswersKey(chatId, request);
  keepOpenAnswers(key, request.questions, state);
  void sent.then((arrived) => { if (arrived) openAnswers.delete(key); });
}

/** One answer: its picture when it has one, the real thing it names, its words, and the key that picks it. */
function AnswerOption({
  index,
  option,
  checked,
  multi,
  disabled,
  asker,
  questionId,
  folded,
  viewed,
  action,
  onToggle,
  onView,
}: {
  index: number;
  option: PendingInputOption;
  checked: boolean;
  multi: boolean;
  disabled: boolean;
  /** Whose pick a recommended answer is. */
  asker: string | null;
  questionId: string;
  /** One line in a list: "View" shows its picture. */
  folded: boolean;
  /** Its picture is the one beside the list. */
  viewed: boolean;
  /** Every choice is something to do: this one wears its action. */
  action: boolean;
  onToggle: () => void;
  onView: () => void;
}) {
  const face = useMemo(() => optionFace(option), [option]);
  const glyph = useOptionGlyph(face, action);
  const pictured = Boolean(option.preview?.trim());
  const view = pictured ? (
    <button
      type="button"
      className="ade-pq-see"
      aria-label={`View ${face.label}`}
      data-testid={`ask-question-picture-${questionId}-${option.value}`}
      onClick={onView}
    >
      <Eye size={13} weight={viewed ? "fill" : "bold"} aria-hidden />
      View
    </button>
  ) : null;
  return (
    <div
      data-ask-question-option-row=""
      className="ade-pq-option"
      data-checked={checked || undefined}
      data-pictured={pictured || undefined}
      data-viewed={viewed || undefined}
    >
      {pictured && !folded ? <span className="ade-pq-picture"><OptionPictureView option={option} />{view}</span> : null}
      <button
        type="button"
        role={multi ? "checkbox" : "radio"}
        aria-checked={checked}
        disabled={disabled}
        data-testid={`ask-question-option-${questionId}-${option.value}`}
        onClick={onToggle}
        className="ade-pq-option-main"
      >
        {glyph}
        <span className="ade-pq-words">
          <span className="ade-pq-label">
            <b>{face.label}</b>
            {face.colorCode ? <span className="ade-pq-code">{face.colorCode}</span> : null}
            {option.recommended ? <span className="ade-pq-best">{asker ? `${asker}’s pick` : "Recommended"}</span> : null}
          </span>
          {option.description ? <span className="ade-pq-about">{option.description}</span> : null}
          <span className="ade-pq-key" aria-hidden>{checked ? <Check size={13} weight="bold" /> : index < 9 ? index + 1 : null}</span>
        </span>
      </button>
      {folded ? view : null}
    </div>
  );
}

/**
 * What an answer changes. It may list its items one per line (the lanes whose
 * work isn't on GitHub). A line about GitHub wears its logo, and one that says
 * work would be lost is a warning.
 */
function QuestionImpact({ text }: { text: string }) {
  const lost = /^Not on GitHub/m.test(text);
  const mark = lost ? <Warning size={15} weight="fill" /> : /\bon GitHub\b/.test(text) ? <ToolMark name="GitHub" size={14} /> : null;
  return (
    <PromptCardFact testId="ask-question-impact" lines tone={lost ? "warn" : undefined}>
      {mark ? <span className="ade-pq-fact-mark" aria-hidden>{mark}</span> : null}
      <span>{text}</span>
    </PromptCardFact>
  );
}

/** Beside a folded list: the one choice being looked at, in a place that keeps its size. */
function ViewedOption({ option, paneRef, onKeyDown, onLookCloser }: {
  option: PendingInputOption;
  paneRef: Ref<HTMLElement>;
  /** Every key pressed in the preview, or in a menu one of its links opened. */
  onKeyDown: (event: KeyboardEvent) => void;
  onLookCloser: () => void;
}) {
  const label = optionFace(option).label;
  return (
    <section ref={paneRef} className="ade-pq-view" aria-label={`Preview of ${label}`} data-testid="ask-question-view">
      <header>
        <div>
          <b>{label}</b>
          {option.description ? <p>{option.description}</p> : null}
        </div>
        <button type="button" className="ade-pc-icon" title="Look closer" aria-label={`Look closer at ${label}`} data-testid="ask-question-view-larger" onClick={onLookCloser}>
          <ArrowsOutSimple size={13} weight="bold" aria-hidden />
        </button>
      </header>
      <div key={option.value} className="ade-pq-view-body" onKeyDown={onKeyDown}>
        <OptionPictureView option={option} large />
      </div>
    </section>
  );
}

const ANSWER_FIELD = ".ade-pq-field :is(textarea, input, [contenteditable='true'])";
/** Where a number already means something else. */
const KEEPS_ITS_NUMBERS = "input, textarea, select, [contenteditable='true'], [role='menu'], [role='listbox'], [role='grid'], [role='application'], .xterm, iframe";

export function OpenChildSessionCard({ child, reason }: {
  child: NonNullable<PendingInputRequest["subagent"]>;
  reason: string;
}) {
  return (
    <div className="ade-pc flex flex-wrap items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="truncate font-semibold" title={child.name}>{child.name}</div>
        <div className="break-words text-[color:var(--pc-dim)]">{reason}</div>
      </div>
      <button type="button" className="ade-pc-btn shrink-0" data-kind="primary" onClick={() => navigateToSpawnedChat(child.key)}>
        Open session
      </button>
    </div>
  );
}

export function AskQuestionComposer(props: Parameters<typeof EditableQuestionComposer>[0]) {
  const { request } = props;
  const launch = request.providerMetadata?.cloudLaunchSignIn as Pick<CloudSignInStepProps, "launchId" | "instanceId" | "machineKey" | "signIn"> | undefined;
  if (launch?.launchId && launch.signIn && request.subagent) {
    return (
      <div className="ade-pc flex flex-col gap-2 px-4 py-3">
        <div className="truncate font-semibold" title={request.subagent.name}>{request.subagent.name}</div>
        <CloudSignInStep cli launchId={launch.launchId} instanceId={launch.instanceId} machineKey={launch.machineKey ?? null} signIn={launch.signIn} className="text-sm" />
      </div>
    );
  }
  const childId = request.providerMetadata?.cliWaitSessionId;
  if (typeof childId === "string" && request.subagent?.key === childId) {
    return <OpenChildSessionCard child={request.subagent} reason={request.title || request.description || "Needs you"} />;
  }
  return <EditableQuestionComposer {...props} />;
}

function EditableQuestionComposer({
  chatId,
  request,
  responding = false,
  error = null,
  answerFailed = false,
  restoredDraft = null,
  onSubmit: sendAnswers,
  onDecline: declineCard,
  renderAnswerEditor,
  answerValue,
  onAnswerValueChange,
  onAttachFiles,
  onDismiss: dismissCard,
  attachDisabled = false,
  attachBlockedReason,
  onFocusLost,
  chatProvider,
}: {
  /** The chat (or CLI session) that asks. Without one, what is picked is not kept for later. */
  chatId: string | null;
  request: PendingInputRequest;
  /** The chat's provider: the asker's logo when the card's source is DAEX's own tools. */
  chatProvider?: string | null;
  responding?: boolean;
  /** Inline retry error when a previous submission (or optimistic close) failed. */
  error?: string | null;
  /** The last answer did not arrive, and its error shows elsewhere than on this card. */
  answerFailed?: boolean;
  /** Previously submitted draft to pre-fill when an optimistic close fails and reopens the card. */
  restoredDraft?: PendingInputSubmittedDraft | null;
  /** Answering disables or removes the focused control; this returns focus to the composer. */
  onFocusLost?: () => void;
  onSubmit: (answers: Record<string, string | string[]>, draftState?: AskQuestionDraftState) => void;
  onDecline: () => void;
  /**
   * Throw the question away without answering it.
   *
   * Supplied only for a card the provider marked dismissible, and it REPLACES
   * decline on the header ✕ rather than adding a second one: two ✕ glyphs side
   * by side would make the user guess which one is destructive. Decline is
   * still reachable — on a dismissible card the two mean the same thing, since
   * no provider request is waiting on either.
   */
  onDismiss?: (() => void) | null;
  /**
   * The composer's own rich editor, handed in as a slot.
   *
   * The free-text answer is not a second, poorer text field: it IS the
   * composer's contentEditable editor — @-mentions, `#` PR menu, smart-link
   * chips, paste-image, drag-drop — mounted inside this card. Nothing is
   * duplicated here; the editor stays owned by `AgentChatComposer`, which
   * renders it into whichever of its two homes is live. When the slot is not
   * supplied (mobile, tests, any non-composer host) the plain textarea below
   * is the fallback, so this component still stands alone.
   *
   * `answerValue` is that editor's canonically serialized text — the string
   * that goes out through `respondToInput`, chip tokens and all.
   */
  renderAnswerEditor?: (api: { placeholder: string; onSubmitAnswer: () => void }) => ReactNode;
  answerValue?: string;
  /** Programmatic writes only (page switches). Typing flows in via `answerValue`. */
  onAnswerValueChange?: (text: string) => void;
  onAttachFiles?: () => void;
  attachDisabled?: boolean;
  attachBlockedReason?: string | null;
}) {
  const onFocusLostRef = useRef(onFocusLost);
  onFocusLostRef.current = onFocusLost;
  const reclaimLostFocus = useCallback(() => {
    const active = document.activeElement;
    if (!active || active === document.body || (active as HTMLButtonElement).disabled) onFocusLostRef.current?.();
  }, []);
  useEffect(() => {
    if (responding) reclaimLostFocus();
  }, [reclaimLostFocus, responding]);
  // After the commit that removed this card, so the composer it gave way to is mounted.
  useEffect(() => () => {
    requestAnimationFrame(reclaimLostFocus);
  }, [reclaimLostFocus]);
  const questions = request.questions;
  const scoutLook = useCtoLook();
  const scoutName = useChatPaneScope()?.scoutName;
  const askerFamily = cardAskerFamily(request.source, chatProvider);
  const asker = usePromptCardAsker(askerFamily);
  const openKey = chatId ? openAnswersKey(chatId, request) : null;
  const [leftOpen] = useState(() => (openKey ? openAnswers.get(openKey) : undefined));
  const closedKeyRef = useRef<string | null>(null);
  const forgetPicks = useCallback(() => {
    closedKeyRef.current = openKey;
    if (openKey) openAnswers.delete(openKey);
  }, [openKey]);
  const onSubmit = useCallback<typeof sendAnswers>((answers, draftState) => {
    forgetPicks();
    sendAnswers(answers, draftState);
  }, [forgetPicks, sendAnswers]);
  const onDecline = useCallback(() => {
    forgetPicks();
    declineCard();
  }, [declineCard, forgetPicks]);
  const onDismiss = dismissCard ? () => {
    forgetPicks();
    dismissCard();
  } : null;
  const initialHydrated = useMemo(
    () => hydrateAskQuestionDraft(request, restoredDraft ?? (leftOpen && { askQuestionState: leftOpen })),
    [leftOpen, request, restoredDraft],
  );
  const [page, setPage] = useState(() => initialHydrated.initialPage);
  const [picksById, setPicks] = useState<Record<string, string[]>>(() => initialHydrated.picksById);
  const [notesById, setNotes] = useState<Record<string, string>>(() => initialHydrated.notesById);
  useEffect(() => {
    // An answer that failed leaves the card open, with its picks.
    if (error || answerFailed) closedKeyRef.current = null;
    if (!openKey || closedKeyRef.current === openKey) return;
    if (page === 0 && Object.keys(picksById).length === 0 && !openAnswers.has(openKey)) return;
    keepOpenAnswers(openKey, questions, { picksById, notesById, page });
  }, [answerFailed, error, notesById, openKey, page, picksById, questions]);
  const [closerValue, setCloserValue] = useState<string | null>(null);
  const [viewedValue, setViewedValue] = useState<string | null>(null);
  const viewRef = useRef<HTMLElement | null>(null);
  const previewKeyRef = useRef<Event | null>(null);
  const [folded, setFolded] = useState(false);
  const [rootNode, setRootNode] = useState<HTMLDivElement | null>(null);

  const optionsMaxHeight = useOptionsMaxHeight(rootNode);
  const narrow = useIsNarrow(rootNode);

  const safePage = Math.min(Math.max(page, 0), Math.max(questions.length - 1, 0));
  const question = questions[safePage];
  const picks = useMemo(() => (question ? ownQuestionValue(picksById, question.id) ?? [] : []), [picksById, question]);

  /*
   * Rich answers live in the host's editor, not in this component's state.
   *
   * A secret answer is deliberately excluded: a masked single-line input is the
   * whole contract there, and a contentEditable cannot be masked, cannot be
   * kept out of the DOM text, and would happily tokenize a token into a chip.
   * `allowsFreeform === false` has no field at all.
   */
  const richAnswerAvailable = Boolean(renderAnswerEditor && onAnswerValueChange && answerValue !== undefined);
  const isRichQuestion = useCallback(
    (entry: PendingInputQuestion | undefined): boolean => Boolean(
      richAnswerAvailable && entry && entry.isSecret !== true && entry.allowsFreeform !== false,
    ),
    [richAnswerAvailable],
  );
  const richAnswerActive = isRichQuestion(question);
  // When an optimistic close fails and reopens this card, hand the active
  // page's restored note back into the host's rich editor once. If the parent
  // composer temporarily restored a set-aside chat prompt while delivery was
  // in flight, wait until its effect sets that prompt aside and clears the
  // editor before marking restored and writing the answer note.
  const restoredRichDraftRef = useRef<PendingInputSubmittedDraft | null>(null);
  useEffect(() => {
    if (!restoredDraft || restoredRichDraftRef.current === restoredDraft) return;
    if (!question || !richAnswerActive || !onAnswerValueChange) {
      restoredRichDraftRef.current = restoredDraft;
      return;
    }
    const restoredNote = ownQuestionValue(initialHydrated.notesById, question.id) ?? "";
    if (!restoredNote) {
      restoredRichDraftRef.current = restoredDraft;
      return;
    }
    if ((answerValue ?? "").length > 0) return;
    restoredRichDraftRef.current = restoredDraft;
    onAnswerValueChange(restoredNote);
  }, [answerValue, initialHydrated.notesById, onAnswerValueChange, question, restoredDraft, richAnswerActive]);
  const note = question
    ? (richAnswerActive ? answerValue ?? "" : ownQuestionValue(notesById, question.id) ?? "")
    : "";
  /* The host owns the current question's text; every read that walks all the
     questions (progress dots, answered count, the final payload) has to see it
     there or the card reports itself unanswered while the field holds an
     answer. */
  const effectiveNotes = useMemo(
    () => (question && richAnswerActive ? { ...notesById, [question.id]: answerValue ?? "" } : notesById),
    [answerValue, notesById, question, richAnswerActive],
  );
  const isLast = safePage === questions.length - 1;
  const options = useMemo(
    () => optionsForQuestion(request, question, safePage),
    [question, request, safePage],
  );

  // Allow or Deny and nothing to type: the two answers are the two buttons.
  // Mark-then-Send and a Decline beside Deny would only say them again.
  const answerButtons = questions.length === 1 && !question?.multiSelect && question?.allowsFreeform === false
    && options.length === 2 && options.some((option) => option.value === "deny")
    && options.every((option) => !option.description && !option.preview)
    ? options
    : null;

  const answered = answeredQuestionCount(questions, picksById, effectiveNotes);
  const hasAnswer = answerState(picks, note) !== "EMPTY";
  const canSend = questions.length > 1 ? answered === questions.length : hasAnswer;
  const loneTypedReply = isLoneTypedReply({ picks, note, totalAnswered: answered, totalQuestions: questions.length });

  /* Select MARKS. It never advances — the note field is right below it, and
     yanking the card away mid-thought is the behaviour being deleted. */
  const toggle = useCallback((value: string) => {
    if (!question) return;
    setViewedValue(value);
    setPicks((prev) => {
      const current = ownQuestionValue(prev, question.id) ?? [];
      if (question.multiSelect) {
        return {
          ...prev,
          [question.id]: current.includes(value)
            ? current.filter((entry) => entry !== value)
            : [...current, value],
        };
      }
      return { ...prev, [question.id]: current.includes(value) ? [] : [value] };
    });
  }, [question]);

  /** The question whose field the person clicked into: its numbers are words there. */
  const fieldUsedRef = useRef<string | null>(null);
  /** Picks an answer by its number, and takes the keys, so Enter sends it. */
  const pickByNumber = useCallback((number: number): boolean => {
    const option = options[number - 1];
    if (!option) return false;
    toggle(option.value);
    rootNode?.focus({ preventScroll: true });
    return true;
  }, [options, rootNode, toggle]);
  /* The numbers on the answers work before anything on the card is clicked, but
     never while the person types somewhere, in a dialog, or beside a second card. */
  const numbersWork = !responding && !folded && !answerButtons && options.length > 0;
  useEffect(() => {
    if (!rootNode || !numbersWork) return;
    const onWindowKey = (event: globalThis.KeyboardEvent) => {
      if (!/^[1-9]$/.test(event.key) || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target || rootNode.contains(target) || !rootNode.offsetParent) return;
      if (target !== document.body && !target.matches("button, a, [role='tab'], [role='button'], [tabindex]")) return;
      if (target.closest(KEEPS_ITS_NUMBERS) || document.querySelector("[role='dialog'][data-state='open'], [aria-modal='true']")) return;
      const cards = [...document.querySelectorAll<HTMLElement>(".ade-pq")].filter((card) => card.offsetParent);
      if (cards.length === 1 && pickByNumber(Number(event.key))) event.preventDefault();
    };
    window.addEventListener("keydown", onWindowKey);
    return () => window.removeEventListener("keydown", onWindowKey);
  }, [numbersWork, pickByNumber, rootNode]);

  const submit = useCallback(() => {
    onSubmit(buildAnswers(questions, picksById, effectiveNotes), {
      picksById,
      notesById: effectiveNotes,
      page: safePage,
    });
  }, [effectiveNotes, onSubmit, picksById, questions, safePage]);
  const submitLoneReply = useCallback(() => {
    if (!question) return;
    onSubmit(loneTypedReplyAnswers(questions, question.id, note), {
      picksById: {},
      notesById: note.length > 0 ? { [question.id]: note } : {},
      page: safePage,
    });
  }, [note, onSubmit, question, questions, safePage]);

  /* Paging is the one place the host-owned answer has to be moved by hand:
     stash what the shared editor holds under the question being left, then hand
     it whatever the question being entered had. Without this the single editor
     would carry one answer across every page of a multi-question request. */
  const goToPage = useCallback((index: number) => {
    const target = Math.min(Math.max(index, 0), Math.max(questions.length - 1, 0));
    if (target === safePage) return;
    setCloserValue(null);
    setViewedValue(null);
    if (question && richAnswerActive) {
      setNotes((prev) => ({ ...prev, [question.id]: answerValue ?? "" }));
    }
    const next = questions[target];
    // Hand the shared editor the destination's own answer — and EMPTY it when
    // the destination has no editor at all. A secret or option-only page does
    // not render the rich editor, so skipping this left the previous page's
    // answer sitting in the host draft, where it would resurface as an ordinary
    // prompt once the card went away.
    onAnswerValueChange?.(
      next && isRichQuestion(next) ? ownQuestionValue(notesById, next.id) ?? "" : "",
    );
    setPage(target);
  }, [answerValue, isRichQuestion, notesById, onAnswerValueChange, question, questions, richAnswerActive, safePage]);

  const tabsRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    tabsRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [safePage, folded]);

  /* Moving on needs no answer: every question can be come back to. Sending does. */
  const skippedPage = isLast && !canSend
    ? questions.findIndex((entry, index) => index !== safePage && !isQuestionAnswered(
      ownQuestionValue(picksById, entry.id) ?? [],
      ownQuestionValue(effectiveNotes, entry.id) ?? "",
    ))
    : -1;
  const canAdvance = !isLast || canSend || skippedPage >= 0;
  const advance = useCallback(() => {
    if (!isLast) goToPage(safePage + 1);
    else if (canSend) submit();
    // At the end with a question skipped: back to it, instead of a dead button.
    else if (skippedPage >= 0) goToPage(skippedPage);
  }, [canSend, goToPage, isLast, safePage, skippedPage, submit]);

  /* Whether the list has more below the fold, and how many rows fall fully
     under it. Measured, not guessed, so a short list gets no false affordance —
     and rendered on its own line rather than floating, so the count can never
     cover a row the user meant to click. */
  const optionsRef = useRef<HTMLDivElement | null>(null);
  const [optionsNode, setOptionsNode] = useState<HTMLDivElement | null>(null);
  const [hiddenBelow, setHiddenBelow] = useState(0);
  const attachOptions = useCallback((node: HTMLDivElement | null) => {
    optionsRef.current = node;
    setOptionsNode(node);
  }, []);
  // An effect rather than work inside the ref callback: the callback's teardown
  // call passes `null`, so anything registered against the old node has to be
  // torn down from a closure that still holds it. Registering there once leaked
  // a live ResizeObserver and scroll listener per resolved question, each still
  // calling setState on an unmounted tree.
  useEffect(() => {
    if (!optionsNode || typeof window === "undefined") return;
    const check = () => {
      const fold = optionsNode.getBoundingClientRect().bottom;
      const rows = [...optionsNode.querySelectorAll("[data-ask-question-option-row]")];
      setHiddenBelow(rows.filter((row) => row.getBoundingClientRect().top >= fold - 4).length);
    };
    check();
    optionsNode.addEventListener("scroll", check, { passive: true });
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(check) : null;
    observer?.observe(optionsNode);
    return () => {
      optionsNode.removeEventListener("scroll", check);
      observer?.disconnect();
    };
  }, [optionsNode, options, question?.id]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (responding) return;
    const target = event.target as HTMLElement | null;
    // `textarea` and `isContentEditable` both count: the free-text answer is a
    // textarea when this card stands alone and the composer's contentEditable
    // editor when it is hosted by one. Without covering both, the card steals
    // the digits of a typed answer as option shortcuts and handles Enter a
    // second time after the field already did.
    const tagName = target?.tagName?.toLowerCase();
    // `closest`, not just `isContentEditable`: the event target inside a rich
    // editor is routinely a descendant element, and `isContentEditable` is an
    // inherited computed flag that not every environment implements. The
    // explicit `="true"` matters — chips are `contenteditable="false"`, and a
    // bare attribute selector would count a click on one as being in a field.
    const inField = tagName === "input"
      || tagName === "textarea"
      || target?.isContentEditable === true
      || Boolean(target?.closest?.("[contenteditable='true']"));
    // The preview's links, tables and link menus keep their own keys: Enter there
    // opens a file, it never sends, and Escape only leaves. The numbers still pick.
    if (previewKeyRef.current === event.nativeEvent && !/^[1-9]$/.test(event.key)) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      // The first Escape in an answer field only leaves the field, focusing
      // the card so a second one declines. Declining clears the draft, so a
      // reflex Escape while typing must never throw the answer away.
      if (inField) {
        event.currentTarget.focus();
        return;
      }
      onDecline();
      return;
    }
    if (answerButtons) return;
    // Words in the field, or a Tab into it: from here on its numbers are words too.
    if (event.key === "Tab" || (inField && event.key.length === 1 && !/^[1-9]$/.test(event.key))) fieldUsedRef.current = question?.id ?? null;
    // A field that got its focus from the prompt box, and has nothing in it yet,
    // is not being typed in: a number picks there too.
    const inIdleField = inField && fieldUsedRef.current !== question?.id && note === "" && question?.isSecret !== true
      && Boolean(target?.closest(".ade-pq-field"));
    if ((!inField || inIdleField) && /^[1-9]$/.test(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (pickByNumber(Number(event.key))) event.preventDefault();
      return;
    }
    if (!inField && (event.key === "ArrowDown" || event.key === "ArrowUp") && options.length > 0) {
      const rows = [...event.currentTarget.querySelectorAll<HTMLElement>(".ade-pq-option-main")];
      const step = event.key === "ArrowDown" ? 1 : -1;
      const from = rows.findIndex((row) => row === target);
      event.preventDefault();
      rows[from < 0 ? (step > 0 ? 0 : rows.length - 1) : (from + step + rows.length) % rows.length]?.focus();
      return;
    }
    // Words typed with the card or an answer focused belong in the answer field.
    if (!inField && /^\p{L}$/u.test(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.currentTarget.querySelector<HTMLElement>(ANSWER_FIELD)?.focus();
      return;
    }
    if (!inField && questions.length > 1 && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
      event.preventDefault();
      goToPage(event.key === "ArrowRight" ? safePage + 1 : safePage - 1);
      return;
    }
    // `!inField` is load-bearing, not symmetry with the branches above: the note
    // input handles its own Enter, and `preventDefault` does not stop
    // propagation — without this guard the same keystroke advances twice and
    // sends two `chat.respondToInput` for one itemId (Codex answers the second
    // with "That request is no longer active"; OpenCode throws).
    if (event.key === "Enter" && !event.shiftKey && !inField) {
      // A focused button keeps its own Enter: "Not now" must never send. On an
      // answer, or on the tab already open, Enter moves on.
      const button = target?.closest("button");
      // On an answer that is not picked, Enter picks it.
      if (button?.matches(".ade-pq-option-main[aria-checked='false']")) return;
      if (button && !button.matches("[role='radio'], [role='checkbox'], [role='tab'][aria-selected='true']")) return;
      event.preventDefault();
      if (canAdvance) advance();
    }
  };

  if (!question) return null;

  // Who asks: a scout by its face and name, else the provider's logo and name,
  // then the subagent and the MCP server the ask came through.
  const answerCard = agentCardForRequest(request, chatProvider);
  // An older host's MCP form names its server only in its metadata.
  const metadataServer = request.providerMetadata?.mcpElicitation === true && typeof request.providerMetadata.serverName === "string"
    ? request.providerMetadata.serverName.trim()
    : "";
  const via = [
    { role: "subagent", name: request.subagent?.name },
    { role: "server", name: answerCard?.asker?.serverName ?? (metadataServer || null) },
  ].filter((entry): entry is { role: string; name: string } => Boolean(entry.name))
    // An ACP agent's form names the agent as its server: one name, said once.
    .filter((entry) => entry.name.toLowerCase() !== providerDisplayName(askerFamily).toLowerCase());
  const verb = request.blocking === false ? "has a question" : "asks";
  const agentName = scoutName ?? (askerFamily ? asker.name : null);
  const askerLabel = scoutName
    ? `${scoutName} ${verb}`
    : answerCard?.headline ?? pendingInputHeaderLabel(askerFamily, request.kind, { blocking: request.blocking });
  // A DAEX Cloud ask's title and words are its question and its facts again.
  const cloudAsk = request.providerMetadata?.[ADE_CLOUD_APPROVAL_METADATA_KEY] === true;
  // The card's own headline ("Linear needs some details"), when it says more than who asks.
  const headline = !scoutName && !cloudAsk && answerCard?.headline && answerCard.headline !== question.question && !saysOnlyThatItAsks(answerCard.headline)
    ? answerCard.headline
    : null;
  // The request's own words, when they add something the questions do not already say.
  const description = request.description?.trim();
  const about = description && !(cloudAsk && question.impact) && description !== question.impact?.trim() && !saysOnlyThatItAsks(description) && !questions.some((entry) => entry.question.trim() === description)
    ? description
    : null;
  const alwaysAllowedLink = cloudAsk ? (
    <button
      type="button"
      data-testid="ask-question-cloud-always-allowed-link"
      onClick={() => navigateToAppTarget({ kind: "settings", entryId: "integrations.ade-cloud-agent-limits" })}
      className="ade-pc-btn ade-pc-push"
      data-kind="quiet"
    >
      Always allowed
    </button>
  ) : null;

  // An agent's card wears its color and its own sky; a scout's keeps DAEX's.
  const agentColors = scoutName || !askerFamily ? undefined : agentCardColors(askerFamily);

  /* FOLDED. The gate is still open and still blocking — it has just collapsed
     to one line so the transcript gets the screen back. Deliberately NOT a
     dismiss: `×` declines, this only hides. */
  if (folded) {
    const { label, text } = foldedSummary(question, safePage);
    return (
      <div className="ade-pc ade-pq-fold" data-agent={agentColors ? "" : undefined} style={agentColors} data-testid="ask-question-composer-folded">
        <button type="button" onClick={() => setFolded(false)} className="ade-pq-folded">
          <span className="ade-pc-face" aria-hidden>{asker.face}</span>
          <span className="ade-pq-folded-text"><b>{label}</b> {text}</span>
          <PromptCardChip>{questions.length > 1 ? `${answered} of ${questions.length}` : "Answer"}</PromptCardChip>
          <CaretUp size={12} weight="bold" aria-hidden />
        </button>
        <PromptCardStop />
      </div>
    );
  }

  const placeholder = notePlaceholder({ hasOptions: options.length > 0, picks, example: question.placeholder });
  const header = ownHeader(question);
  const layout = answerLayout(options, narrow);
  const actions = areActions(options.map((option) => optionFace(option).label));
  const pictured = options.filter((option) => option.preview?.trim());
  const viewed = layout !== "list" ? null
    : pictured.find((option) => option.value === viewedValue)
      ?? pictured.find((option) => picks.includes(option.value))
      ?? pictured.find((option) => option.recommended)
      ?? pictured[0]!;
  // Short replies share a line with the text field: a yes or no is one row, not a form.
  const answersInFoot = layout === "bubbles";

  const list = options.length > 0 ? (
    <div
      data-testid={`ask-question-options-viewport-${question.id}`}
      className="ade-pq-viewport"
      style={{ maxHeight: layout === "list" ? Math.min(optionsMaxHeight, LIST_MAX_HEIGHT) : optionsMaxHeight }}
    >
      {/* Only this region scrolls. The answer field and the buttons stay pinned below it. */}
      <div
        ref={attachOptions}
        role={question.multiSelect ? "group" : "radiogroup"}
        aria-label={question.question}
        data-testid={`ask-question-options-${question.id}`}
        data-layout={layout}
        data-count={options.length > 6 ? "many" : options.length}
        className="ade-pq-options"
      >
        {options.map((option, index) => (
          <AnswerOption
            key={option.value}
            index={index}
            option={option}
            questionId={question.id}
            asker={agentName}
            multi={question.multiSelect === true}
            checked={picks.includes(option.value)}
            disabled={responding}
            folded={layout === "list"}
            viewed={!narrow && option === viewed}
            action={actions}
            onToggle={() => toggle(option.value)}
            onView={() => {
              setViewedValue(option.value);
              // Beside the list where the card is wide enough to draw it there, else up close.
              if (!viewRef.current?.offsetParent) setCloserValue(option.value);
            }}
          />
        ))}
      </div>
      {hiddenBelow > 0 ? (
        <button
          type="button"
          data-testid="ask-question-more-options"
          onClick={() => optionsRef.current?.scrollBy({
            top: optionsRef.current.clientHeight - 40,
            behavior: "smooth",
          })}
          className="ade-pq-more"
        >
          <CaretDown size={11} weight="bold" aria-hidden />
          {hiddenBelow} more {hiddenBelow === 1 ? "option" : "options"}
        </button>
      ) : null}
    </div>
  ) : null;
  const answers = viewed ? (
    <div className="ade-pq-split">
      {list}
      <ViewedOption option={viewed} paneRef={viewRef} onKeyDown={(event) => { previewKeyRef.current = event.nativeEvent; }} onLookCloser={() => setCloserValue(viewed.value)} />
    </div>
  ) : list;

  return (
    <>
      <PromptCard
        testId="ask-question-composer"
        label={askerLabel}
        asker={asker}
        verb={verb}
        question={question.question}
        className="ade-pq"
        rootProps={agentColors ? { "data-agent": "", style: agentColors } : undefined}
        scene={scoutName
          ? <CtoAvatar look={scoutLook} state={hasAnswer ? "happy" : "idle"} size={46} />
          : <span className="ade-pc-agent">{askerFamily ? <ProviderLogo family={askerFamily} size={30} /> : <Robot size={22} weight="duotone" />}</span>}
        facts={
          <>
            {headline ? <PromptCardFact>{headline}</PromptCardFact> : null}
            {about ? <PromptCardFact>{about}</PromptCardFact> : null}
            {question.impact ? <QuestionImpact text={question.impact} /> : null}
            {question.defaultAssumption ? (
              <PromptCardFact testId="ask-question-default-assumption"><b>Default</b> {question.defaultAssumption}</PromptCardFact>
            ) : null}
          </>
        }
        rootRef={setRootNode}
        onKeyDown={onKeyDown}
        /* A click anywhere on the card that is not itself a control gives it the
           keys. Focus is never taken on its own: stealing it from a composer
           mid-sentence would be the worse bug. */
        onMouseDown={(event) => {
          const target = event.target as HTMLElement | null;
          if (!target) return;
          if (target.closest(".ade-pq-field")) fieldUsedRef.current = question.id;
          if (target.closest("button, a, input, textarea, select, [contenteditable='true']")) return;
          event.currentTarget.focus({ preventScroll: true });
        }}
        lead={
          <>
            {via.map(({ role, name }) => <PromptCardChip key={role} title={name}>{name}</PromptCardChip>)}
            {questions.length > 1 ? (
              <span ref={tabsRef} role="tablist" aria-label="Questions" className="ade-pq-tabs" data-many={questions.length > 5 || undefined}>
                {questions.map((entry, index) => {
                  const entryPicks = ownQuestionValue(picksById, entry.id) ?? [];
                  const entryNote = ownQuestionValue(effectiveNotes, entry.id) ?? "";
                  const done = isQuestionAnswered(entryPicks, entryNote);
                  const name = questionTabName(entry, index, optionsForQuestion(request, entry, index), entryPicks, entry.isSecret ? "" : entryNote);
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      role="tab"
                      aria-selected={index === safePage}
                      aria-label={`Question ${index + 1} of ${questions.length}: ${ownHeader(entry) ?? entry.question}${done ? ", answered" : ""}`}
                      title={entry.question}
                      data-testid={`ask-question-dot-${entry.id}`}
                      data-answered={done || undefined}
                      onClick={() => goToPage(index)}
                    >
                      {done ? <Check size={11} weight="bold" aria-hidden /> : <span className="ade-pq-tab-number">{index + 1}</span>}
                      <span className="ade-pq-tab-name">{name}</span>
                    </button>
                  );
                })}
              </span>
            ) : header && !(answerButtons && scoutName) ? <PromptCardChip title={header}>{header}</PromptCardChip> : null}
            {question.multiSelect ? <PromptCardChip>Pick any</PromptCardChip> : null}
          </>
        }
        buttons={
          <button
            type="button"
            title="Minimize. The question stays open while you scroll the chat."
            aria-label="Minimize question"
            data-testid="ask-question-minimize"
            onClick={() => setFolded(true)}
            className="ade-pc-icon"
          >
            <CaretDown size={14} weight="bold" aria-hidden />
          </button>
        }
        onClose={onDismiss ?? onDecline}
        closeLabel={onDismiss ? "Dismiss without answering" : `${AGENT_CARD_LABELS.notNow} (Esc)`}
        closeDisabled={responding}
        closeTestId={onDismiss ? "ask-question-dismiss-x" : "ask-question-decline-x"}
      >
        {answerButtons ? (
          <>
            {error ? (
              <div data-testid="ask-question-error">
                <Banner
                  layout="inline"
                  model={{
                    id: "ask-question-submit-error",
                    tone: "error",
                    title: "Couldn’t send your answer",
                    error,
                    actions: restoredDraft?.answers
                      ? [{
                          label: "Retry",
                          onClick: () => onSubmit(restoredDraft.answers!, restoredDraft.askQuestionState ?? undefined),
                          disabled: responding,
                        }]
                      : [],
                  }}
                />
              </div>
            ) : null}
            <div className="ade-pc-actions">
              {[...answerButtons].sort((a, b) => Number(a.value === "deny") - Number(b.value === "deny")).map((option) => (
                <button
                  key={option.value}
                  type="button"
                  disabled={responding}
                  data-testid={`ask-question-answer-${option.value}`}
                  className="ade-pc-btn"
                  data-kind={option.value === "deny" ? undefined : "primary"}
                  onClick={() => onSubmit(buildAnswers(questions, { [question.id]: [option.value] }, {}), {
                    picksById: { [question.id]: [option.value] },
                    notesById: {},
                    page: safePage,
                  })}
                >
                  {option.label}
                </button>
              ))}
              {alwaysAllowedLink}
            </div>
          </>
        ) : (
          <>
            {answersInFoot ? null : answers}

            {error ? (
              <div data-testid="ask-question-error">
                <Banner
                  layout="inline"
                  model={{
                    id: "ask-question-submit-error",
                    tone: "error",
                    title: "Couldn’t send your answer",
                    error,
                    actions: loneTypedReply
                      ? [{ label: "Retry", onClick: submitLoneReply, disabled: responding }]
                      : canSend
                        ? [{ label: "Retry", onClick: submit, disabled: responding }]
                        : [],
                  }}
                />
              </div>
            ) : null}

            <div className="ade-pq-foot" data-open={options.length === 0 && !question.isSecret ? "" : undefined}>
              {answersInFoot ? answers : null}
              <div className="ade-pq-reply" data-paged={questions.length > 1 || undefined}>
                {question.allowsFreeform !== false ? (
                  <div className="ade-pq-field">
                    {richAnswerActive ? (
                      /* The composer's editor, not a copy of it. Everything the main
                         prompt box can do — @-mentions, PR chips, smart links, pasted
                         images, dropped files — works here because it is literally the
                         same editor, re-homed for as long as the question blocks. */
                      <div data-testid={`ask-question-rich-answer-${question.id}`} className="ade-pq-editor">
                        {renderAnswerEditor!({
                          placeholder,
                          onSubmitAnswer: () => {
                            if (responding) return;
                            if (canAdvance) advance();
                          },
                        })}
                      </div>
                    ) : question.isSecret ? (
                      <input
                        type="password"
                        value={note}
                        disabled={responding}
                        data-testid={`ask-question-note-${question.id}`}
                        /* The field has two jobs and the placeholder says which one is
                           live: an ANSWER when nothing is picked, a QUALIFIER once
                           something is. No disabled state, no mode switch. */
                        placeholder={placeholder}
                        onChange={(event) => setNotes((prev) => ({ ...prev, [question.id]: event.target.value }))}
                        onKeyDown={(event) => {
                          if (isImeComposing(event)) return;
                          if (event.key !== "Enter") return;
                          event.preventDefault();
                          if (canAdvance) advance();
                        }}
                      />
                    ) : (
                      /* A textarea, not an input: an answer is regularly a paragraph, a
                         pasted stack trace, or a short list, and a single-line field
                         silently swallowed every newline. Enter still sends, so the
                         common one-line answer is unchanged; Shift+Enter adds a line. */
                      <textarea
                        // Keyed per question: without it the inline height set while
                        // answering question N carries into question N+1, and a note
                        // restored by navigating back renders at one row until edited.
                        key={`note-${question.id}`}
                        ref={(node) => {
                          if (!node) return;
                          node.style.height = "auto";
                          node.style.height = `${Math.min(node.scrollHeight, 160)}px`;
                        }}
                        rows={1}
                        value={note}
                        disabled={responding}
                        data-testid={`ask-question-note-${question.id}`}
                        placeholder={placeholder}
                        onChange={(event) => {
                          setNotes((prev) => ({ ...prev, [question.id]: event.target.value }));
                          const node = event.currentTarget;
                          node.style.height = "auto";
                          node.style.height = `${Math.min(node.scrollHeight, 160)}px`;
                        }}
                        onKeyDown={(event) => {
                          if (isImeComposing(event)) return;
                          if (event.key !== "Enter" || event.shiftKey) return;
                          event.preventDefault();
                          if (canAdvance) advance();
                        }}
                      />
                    )}
                    {/* A pending question locks TEXT, not files. Attaching while you
                        answer is the one moment you most want it — the agent just
                        asked which of two screenshots to use — and the files ride the
                        next turn, because no provider adapter carries one inside an
                        answer. The secret field keeps its own bare row: a password
                        prompt has nothing to attach. */}
                    {onAttachFiles && !question.isSecret ? (
                      <button
                        type="button"
                        data-testid="ask-question-attach"
                        disabled={responding || attachDisabled}
                        title={attachBlockedReason ?? "Attach a file. It goes with your next message."}
                        aria-label="Attach a file"
                        onClick={onAttachFiles}
                        className="ade-pc-icon"
                      >
                        <Paperclip size={14} weight="bold" aria-hidden />
                      </button>
                    ) : null}
                  </div>
                ) : null}
                <div className="ade-pq-buttons">
                  {alwaysAllowedLink}
                  <button type="button" disabled={responding} data-testid="ask-question-decline" onClick={onDecline} className="ade-pc-btn" data-kind="quiet">
                    {AGENT_CARD_LABELS.notNow}
                    <kbd aria-hidden>esc</kbd>
                  </button>
                  {questions.length > 1 ? (
                    <button type="button" disabled={responding || safePage === 0} data-testid="ask-question-back" aria-label="Back" onClick={() => goToPage(safePage - 1)} className="ade-pc-btn ade-pq-back">
                      <CaretLeft size={13} weight="bold" aria-hidden />
                      <span>Back</span>
                    </button>
                  ) : null}
                  {loneTypedReply ? (
                    <button
                      type="button"
                      disabled={responding}
                      data-testid="ask-question-send-reply"
                      title="Send just this reply; the other questions stay unanswered"
                      onClick={submitLoneReply}
                      className="ade-pc-btn"
                    >
                      Send note
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={responding || !canAdvance}
                    data-testid="ask-question-send"
                    onClick={advance}
                    className="ade-pc-btn"
                    data-kind="primary"
                  >
                    {responding ? AGENT_CARD_LABELS.sending : skippedPage >= 0 ? `${questions.length - answered} left to answer` : sendLabel({
                      picks,
                      note,
                      isLast,
                      totalAnswered: answered,
                      totalQuestions: questions.length,
                    })}
                    {isLast && skippedPage < 0 ? <kbd aria-hidden>↵</kbd> : <CaretRight size={13} weight="bold" aria-hidden />}
                  </button>
                </div>
              </div>
            </div>
          </>
        )}
      </PromptCard>
      {/* Beside the card, not in it: a key pressed in the dialog is not the card's. */}
      <QuestionPictureDialog
        question={question}
        options={options}
        value={closerValue}
        picks={picks}
        style={agentColors}
        disabled={responding}
        onShow={setCloserValue}
        onPick={(value) => {
          if (!picks.includes(value)) toggle(value);
          setCloserValue(null);
        }}
      />
    </>
  );
}
