import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Check, Copy, Eye, EyeSlash, LockKey, Prohibit, Sparkle, SpinnerGap } from "@phosphor-icons/react";
import type { OpenProjectBinding, PendingInputRequest } from "../../../shared/types";
import {
  projectSecretCreateRefusal,
  type ProjectSecretCreateRefusal,
  type ProjectSecretSetArgs,
} from "../../../shared/types/projectSecrets";
import { requireChatPin } from "./chatMachinePin";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { SavedValueKeyButton, type SavedValuePick } from "./SavedValuePicker";
import {
  PROJECT_SECRET_ACTION_QUESTION_ID,
  PROJECT_SECRET_DELIVERY_OPTIONS,
  PROJECT_SECRET_DELIVERY_QUESTION_ID,
  PROJECT_SECRET_FILE_WHERE_IT_GOES,
  PROJECT_SECRET_VALUE_QUESTION_ID,
  PROJECT_SECRET_WHERE_IT_GOES,
  generateProjectSecretValue,
  projectSecretNameError,
  type ProjectSecretDelivery,
  type ProjectSecretRequestCard,
} from "../../../shared/projectSecretRequest";
import { ownQuestionValue } from "../../../shared/pendingInputAnswers";
import { AGENT_CARD_LABELS } from "../../../shared/agentCard";
import { CardError, useCardAsker } from "./composerCardParts";
import { PromptCard, PromptCardFact, usePromptCardAsker } from "./PromptCard";
import { SafeArt, secretAppMark } from "./promptCardArt";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";
import { Dialog, type DialogAction } from "../ui/dialog";
import { cn } from "../ui/cn";
import { Banner } from "../ui/notice";
import { ChatCard, ChatCardRow, ChatCardTitle } from "./chatCardPrimitives";
import { isImeComposing } from "../../lib/imeComposition";
import { BRAND } from "../../../shared/brand";
import { chatSendReach } from "../../state/cloudSavedChats";
import { savedChatAwareAgentChatApi, sendWithCloudWakeMark } from "../../state/cloudSavedChatsSync";
import { personErrorText } from "../../lib/format";

/**
 * The private secret card.
 *
 * Two ways in, one form:
 *
 * - An agent runs `ade secrets request NAME --reason …`. The card takes over
 *   the composer exactly the way an ask-question card does (same frame, same
 *   hairline accent edge), and the answer goes back through `respondToInput`
 *   as the answer to an `isSecret` question. The host stores it and hands the
 *   agent only the outcome.
 * - The person picks "Add secret…" in the composer's overflow menu. The same
 *   fields open in a dialog and save through `projectSecrets.set`, which only
 *   replaces a value when the person says so.
 *
 * Nothing here logs, toasts, or echoes the value. It lives only in component
 * state until Save.
 */

const HAIRLINE = "border-[color:color-mix(in_srgb,white_6.5%,transparent)]";
/**
 * The value field: one row with the password input and its tools (generate,
 * copy, show/hide). Controlled, so both the composer card and the dialog own
 * their own state.
 */
function SecretValueField({
  value,
  onChange,
  onSubmit,
  disabled,
  suggestGenerate,
  inputRef,
  inputId,
  tools,
}: {
  value: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  disabled: boolean;
  suggestGenerate: boolean;
  inputRef?: React.Ref<HTMLInputElement>;
  inputId?: string;
  /** More buttons in the row (the card's key button); `mask` hides the value now. */
  tools?: (mask: () => void) => ReactNode;
}) {
  const [revealed, setRevealed] = useState(false);
  const mask = useCallback(() => flushSync(() => setRevealed(false)), []);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const handle = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(handle);
  }, [copied]);

  return (
    <span className="ade-icc-input" data-secret="true">
      <input
        ref={inputRef}
        id={inputId}
        type={revealed ? "text" : "password"}
        value={value}
        disabled={disabled}
        autoComplete="new-password"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        data-testid="project-secret-value"
        aria-label="Secret value"
        placeholder={suggestGenerate ? "Paste the value, or generate one" : "Paste the value"}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || isImeComposing(event)) return;
          event.preventDefault();
          onSubmit();
        }}
      />
      {tools?.(mask)}
      <button
        type="button"
        disabled={disabled}
        title={suggestGenerate ? "Generate a strong value (the agent suggested it)" : "Generate a strong value"}
        aria-label="Generate a strong value"
        data-testid="project-secret-generate"
        onClick={() => {
          onChange(generateProjectSecretValue());
          // A generated value usually has to be pasted somewhere else too
          // (a webhook form, a provider dashboard), so show it.
          setRevealed(true);
        }}
        className="ade-icc-icon-button"
        data-suggested={suggestGenerate ? "true" : undefined}
      >
        <Sparkle size={14} weight={suggestGenerate ? "fill" : "regular"} />
      </button>
      {value ? (
        <button
          type="button"
          disabled={disabled}
          title={copied ? "Copied" : "Copy the value"}
          aria-label="Copy the value"
          data-testid="project-secret-copy"
          onClick={() => { void copyTextToClipboard(value).then((ok) => setCopied(ok)); }}
          className="ade-icc-icon-button"
        >
          {copied ? <Check size={14} weight="bold" /> : <Copy size={14} weight="regular" />}
        </button>
      ) : null}
      <button
        type="button"
        disabled={disabled}
        title={revealed ? "Hide the value" : "Show the value"}
        aria-label={revealed ? "Hide the value" : "Show the value"}
        aria-pressed={revealed}
        data-testid="project-secret-reveal"
        onClick={() => setRevealed((prev) => !prev)}
        className="ade-icc-icon-button"
      >
        {revealed ? <EyeSlash size={14} weight="regular" /> : <Eye size={14} weight="regular" />}
      </button>
    </span>
  );
}

/**
 * Where the value goes, as a small segmented control in the card's header.
 * The agent's ask is the default; the person decides, and the hint line under
 * the field says what that choice means.
 */
function DeliveryChoice({
  value,
  onChange,
  disabled,
  suggested,
}: {
  value: ProjectSecretDelivery;
  onChange: (next: ProjectSecretDelivery) => void;
  disabled: boolean;
  suggested: ProjectSecretDelivery;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={`Where ${BRAND.NAME} keeps it`}
      data-testid="project-secret-delivery"
      className="ade-icc-tabs"
    >
      {PROJECT_SECRET_DELIVERY_OPTIONS.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={disabled}
            title={option.value === suggested ? `${option.description} The agent asked for this.` : option.description}
            data-testid={`project-secret-delivery-${option.value}`}
            onClick={() => onChange(option.value)}
            className="ade-icc-tab"
          >
            {option.value === "file" ? "Temporary file" : `${BRAND.NAME} secrets`}
          </button>
        );
      })}
    </div>
  );
}

function saveLabel(responding: boolean, delivery: ProjectSecretDelivery, exists: boolean): string {
  if (responding) return "Saving…";
  if (delivery === "file") return "Save to file";
  return exists ? "Replace" : "Save";
}

/**
 * The agent-raised card, in the composer's place. Enter saves, Esc declines.
 *
 * Compact on purpose: a header (who asks, the name, where it goes, close), the
 * reason, one row with the field and its button, and one hint line. No footer
 * of its own; the composer's stop row sits under it while the turn runs.
 */
export function ProjectSecretRequestComposer({
  request,
  card,
  responding,
  error = null,
  onSave,
  onKeepExisting,
  onDecline,
  fileDeliveryAvailable = true,
  chatProvider,
}: {
  request: PendingInputRequest;
  card: ProjectSecretRequestCard;
  responding: boolean;
  /** Wake or save failure from the last submit attempt; the typed secret stays intact for retry. */
  error?: string | null;
  onSave: (value: string, delivery: ProjectSecretDelivery) => void;
  onKeepExisting: () => void;
  onDecline: () => void;
  /** This chat's runtime can write temporary files (it says so by asking where). */
  fileDeliveryAvailable?: boolean;
  /** The chat's provider: the asker's logo when the card's source is DAEX's own tools. */
  chatProvider?: string | null;
}) {
  const [value, setValue] = useState("");
  const [chosenDelivery, setDelivery] = useState<ProjectSecretDelivery>(card.delivery);
  // A runtime that cannot write temporary files never asked where: it saves to secrets.
  const delivery: ProjectSecretDelivery = fileDeliveryAvailable ? chosenDelivery : "secrets";
  const [replacingExisting, setReplacing] = useState(!card.exists);
  // A file never touches the project's secret, so there is nothing to keep.
  const replacing = replacingExisting || delivery === "file";
  const inputRef = useRef<HTMLInputElement | null>(null);
  const canSave = value.trim().length > 0 && !responding;
  // Which button sent the answer, so only that one shows its progress.
  const [pressed, setPressed] = useState<"save" | "keep" | null>(null);
  useEffect(() => {
    if (!responding) setPressed(null);
  }, [responding]);
  const keepExisting = useCallback(() => {
    setPressed("keep");
    onKeepExisting();
  }, [onKeepExisting]);

  const save = useCallback(() => {
    if (!canSave) return;
    setPressed("save");
    onSave(value, delivery);
  }, [canSave, delivery, onSave, value]);

  const { homePin: pin, sessionId } = useChatRuntimeScope();
  // A saved secret answers the card on the chat's computer, by id: the value
  // is read and saved there, never here. On a sleeping DAEX Cloud computer,
  // route through the chat's send reach so the box wakes before delivery.
  const answerWithSaved = useCallback(async ({ item }: SavedValuePick) => {
    if (!sessionId) throw new Error("This card's chat is not known here.");
    const requiredPin = requireChatPin(pin);
    const args = {
      sessionId,
      itemId: request.itemId ?? request.requestId,
      savedItemId: item.id,
      ...(fileDeliveryAvailable ? { delivery } : {}),
    };
    const reach = window.ade?.agentChat
      ? chatSendReach(savedChatAwareAgentChatApi(window.ade.agentChat))
      : null;
    await sendWithCloudWakeMark(sessionId, pin, () => (
      reach
        ? reach(sessionId, requiredPin, (callPin) => window.ade.projectSecrets.answerWithSaved(args, callPin))
        : window.ade.projectSecrets.answerWithSaved(args, requiredPin)
    ));
  }, [delivery, fileDeliveryAvailable, pin, request.itemId, request.requestId, sessionId]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!responding) onDecline();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !replacing) {
      const target = event.target as HTMLElement | null;
      if (target?.closest("button")) return;
      event.preventDefault();
      if (!responding) keepExisting();
    }
  };

  const { family } = useCardAsker(request.source, chatProvider);
  const asker = usePromptCardAsker(family);
  const keeping = responding && pressed !== "save";
  const saving = responding && pressed === "save";

  return (
    <PromptCard
      testId="project-secret-request-composer"
      label={`${asker.name} asks for the secret ${card.name}`}
      asker={asker}
      question={<span data-testid="project-secret-name">Add <code>{card.name}</code></span>}
      art={<SafeArt app={secretAppMark(card.name, 36)} />}
      sky="28% 20%"
      chips={fileDeliveryAvailable ? (
        <DeliveryChoice value={delivery} onChange={setDelivery} disabled={responding} suggested={card.delivery} />
      ) : null}
      onClose={onDecline}
      closeLabel="Not now (Esc)"
      closeTestId="project-secret-decline"
      closeDisabled={responding}
      onKeyDown={onKeyDown}
      onMouseDown={(event) => {
        const target = event.target as HTMLElement | null;
        if (!target || target.closest("button, a, input, textarea, select")) return;
        event.currentTarget.focus({ preventScroll: true });
      }}
    >
      {/* The whole reason (up to 500 characters): the person decides on it. */}
      {card.reason ? <PromptCardFact>{card.reason}</PromptCardFact> : null}
      {replacing ? (
        <div className="ade-pc-row">
          <span className="ade-icc-fields">
            <SecretValueField
              value={value}
              onChange={setValue}
              onSubmit={save}
              disabled={responding}
              suggestGenerate={card.generate}
              inputRef={inputRef}
              tools={(mask) => (
                <SavedValueKeyButton
                  pin={pin}
                  mode="secret"
                  disabled={responding}
                  fieldRef={inputRef}
                  ensureMasked={mask}
                  onPick={answerWithSaved}
                  className="ade-icc-icon-button"
                  testIdPrefix="project-secret"
                />
              )}
            />
          </span>
          {card.exists && delivery !== "file" ? (
            <button type="button" className="ade-pc-btn" disabled={responding} data-testid="project-secret-keep" onClick={keepExisting}>
              {keeping ? "Sending…" : "Keep existing"}
            </button>
          ) : null}
          <button type="button" className="ade-pc-btn" data-kind="primary" disabled={!canSave} data-testid="project-secret-save" onClick={save}>
            {saving ? <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" /> : null}
            {saveLabel(saving, delivery, card.exists)}
          </button>
        </div>
      ) : (
        <>
          <PromptCardFact testId="project-secret-exists"><b>It already has a value in this project.</b></PromptCardFact>
          <div className="ade-pc-actions">
            <button type="button" className="ade-pc-btn" data-kind="primary" disabled={responding} data-testid="project-secret-keep" onClick={keepExisting}>
              {keeping ? <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" /> : null}
              {keeping ? "Sending…" : "Keep existing"}
            </button>
            <button
              type="button"
              className="ade-pc-btn"
              disabled={responding}
              data-testid="project-secret-replace"
              onClick={() => {
                setReplacing(true);
                requestAnimationFrame(() => inputRef.current?.focus());
              }}
            >
              Replace
            </button>
          </div>
        </>
      )}
      {error ? <CardError id="project-secret-error" message={error} /> : null}
      <div className="ade-pc-foot" data-testid="project-secret-where" data-delivery={delivery}>
        {delivery === "file" ? PROJECT_SECRET_FILE_WHERE_IT_GOES : PROJECT_SECRET_WHERE_IT_GOES}
      </div>
    </PromptCard>
  );
}

/** The answers payload for each outcome — the value only ever in the secret slot. */
export function projectSecretSaveAnswers(
  card: ProjectSecretRequestCard,
  value: string,
  delivery: ProjectSecretDelivery = "secrets",
): Record<string, string> {
  return {
    [PROJECT_SECRET_DELIVERY_QUESTION_ID]: delivery,
    ...(card.exists && delivery === "secrets" ? { [PROJECT_SECRET_ACTION_QUESTION_ID]: "replace" } : {}),
    [PROJECT_SECRET_VALUE_QUESTION_ID]: value,
  };
}

export function projectSecretKeepAnswers(): Record<string, string> {
  return { [PROJECT_SECRET_DELIVERY_QUESTION_ID]: "secrets", [PROJECT_SECRET_ACTION_QUESTION_ID]: "keep" };
}

/**
 * The transcript record. One line, like every other answered question: open
 * while the card waits, then the receipt.
 */
export function ProjectSecretRequestReceipt({
  card,
  resolution,
  answers,
}: {
  card: ProjectSecretRequestCard;
  /** Null while the card is still open. */
  resolution: "accepted" | "declined" | "cancelled" | null;
  answers?: Record<string, string | string[]> | undefined;
}) {
  if (resolution === null) {
    return (
      <ChatCard skin="line" data-testid="project-secret-receipt-open">
        <ChatCardRow tone="running" icon={LockKey} meta={AGENT_CARD_LABELS.receiptWaiting}>
          <ChatCardTitle>
            <span className="font-normal text-fg/55">Secret needed · </span>
            <span className="font-mono">{card.name}</span>
          </ChatCardTitle>
        </ChatCardRow>
      </ChatCard>
    );
  }
  const action = ownQuestionValue(answers, PROJECT_SECRET_ACTION_QUESTION_ID);
  const deliveryAnswer = ownQuestionValue(answers, PROJECT_SECRET_DELIVERY_QUESTION_ID);
  const chosen = Array.isArray(deliveryAnswer) ? deliveryAnswer[0] : deliveryAnswer;
  // An answer with no pick (an older client) went where the agent asked.
  const toFile = (chosen ?? card.delivery) === "file";
  const kept = resolution === "accepted"
    && !toFile
    && (Array.isArray(action) ? action.includes("keep") : action === "keep");
  let text: string;
  if (resolution === "accepted") {
    text = kept
      ? "· kept the existing value"
      : toFile
        ? "· in a temporary private file · kept out of chat"
        : "saved to this project · never shown to the agent";
  } else {
    text = resolution === "declined" ? "· declined" : "· closed before it was answered";
  }
  return (
    <ChatCard skin="line" data-testid="project-secret-receipt">
      <ChatCardRow
        tone={resolution === "accepted" ? "ok" : "idle"}
        icon={resolution === "accepted" ? LockKey : Prohibit}
      >
        <ChatCardTitle>
          <span className="font-mono">{card.name}</span>
          <span className="font-normal text-fg/55"> {text}</span>
        </ChatCardTitle>
      </ChatCardRow>
    </ChatCard>
  );
}

function choiceText(why: ProjectSecretCreateRefusal, name: string): string {
  if (why === "exists") return `${name} already exists in this project. Use it as it is, or replace its value.`;
  if (why === "unsupported") {
    return `That computer runs an older ${BRAND.NAME} that can't check whether ${name} exists while saving. Update it, or save now and replace any value it has.`;
  }
  return `Couldn't check whether ${name} already exists, so nothing was saved. Check again, or save now and replace any value it has.`;
}

/**
 * "Add secret…" from the composer: the same fields in a dialog. Saves to this
 * project's secrets and reports only the name back to the caller.
 *
 * Save only ever creates. The list is a hint that can be late or wrong, so the
 * computer that keeps the secrets checks the name again as it saves; a name
 * that is taken, or can't be checked, comes back here for the person to pick.
 */
export function AddProjectSecretDialog({
  open,
  onOpenChange,
  onSaved,
  onUseExisting,
  pin,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (name: string) => void;
  /** The person kept the value the name already has; nothing was saved. */
  onUseExisting?: (name: string) => void;
  /** The chat's machine, which keeps the project's secrets. Null: none known. */
  pin: OpenProjectBinding | null;
}) {
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [existing, setExisting] = useState<Set<string>>(() => new Set());
  const [listFailed, setListFailed] = useState(false);
  const [refused, setRefused] = useState<{ name: string; why: ProjectSecretCreateRefusal } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nameTouched, setNameTouched] = useState(false);
  const nameRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      setName("");
      setValue("");
      setError(null);
      setNameTouched(false);
      setListFailed(false);
      setSaving(false);
      return;
    }
    let cancelled = false;
    setListFailed(false);
    // What another computer, or an earlier opening, said does not count here.
    setExisting(new Set());
    setRefused(null);
    if (!pin) {
      setListFailed(true);
      return;
    }
    void window.ade.projectSecrets.list(pin)
      .then((result) => {
        if (!cancelled) setExisting(new Set(result.secrets.map((secret) => secret.name)));
      })
      .catch(() => {
        // A failed list is not "no secrets": say the check failed so the hint
        // does not promise the name is free. Saving checks again.
        if (!cancelled) setListFailed(true);
      });
    return () => { cancelled = true; };
  }, [open, pin?.key]);

  const trimmedName = name.trim();
  const nameError = nameTouched || trimmedName ? projectSecretNameError(trimmedName) : null;
  /** Why this name needs the person's pick before anything is saved; null when Save may try it. */
  const choice: ProjectSecretCreateRefusal | null = nameError || !trimmedName
    ? null
    : existing.has(trimmedName)
      ? "exists"
      : refused?.name === trimmedName ? refused.why : null;
  const canSave = !saving && !projectSecretNameError(trimmedName) && value.trim().length > 0;

  /** `replace` is only ever the person's press on the button that says so. */
  const save = async (mode: "create" | "replace") => {
    setNameTouched(true);
    if (!canSave || (mode === "create" && choice === "exists")) return;
    const args: ProjectSecretSetArgs = mode === "replace"
      ? { name: trimmedName, value }
      : { name: trimmedName, createOnly: true, secretValue: value };
    setSaving(true);
    setError(null);
    try {
      const requiredPin = requireChatPin(pin);
      const reach = window.ade?.agentChat
        ? chatSendReach(savedChatAwareAgentChatApi(window.ade.agentChat))
        : null;
      if (reach) {
        await reach("", requiredPin, (callPin) => window.ade.projectSecrets.set(args, callPin));
      } else {
        await window.ade.projectSecrets.set(args, requiredPin);
      }
      setValue("");
      onSaved(trimmedName);
      onOpenChange(false);
    } catch (cause) {
      // The service's messages carry the name at most, never the value.
      // Preserve `name` and `value` so the user can retry if wake failed.
      const message = personErrorText(cause);
      const why = mode === "create" ? projectSecretCreateRefusal(message, trimmedName) : null;
      if (why) setRefused({ name: trimmedName, why });
      else setError(message || "Could not save the secret.");
    } finally {
      setSaving(false);
    }
  };

  const submit = () => { void save("create"); };
  const cancelAction = { label: "Cancel", onClick: () => onOpenChange(false), disabled: saving };
  // The replacing button never takes Save's place, right beside Cancel: the
  // buttons can change as the person reaches for Save.
  const actions: DialogAction[] = choice === null
    ? [{ label: saving ? "Saving…" : "Save", onClick: submit, disabled: !canSave, busy: saving }, cancelAction]
    : [
        {
          label: choice === "exists" ? "Replace value" : "Save or replace",
          onClick: () => { void save("replace"); },
          disabled: !canSave,
          variant: "secondary",
        },
        choice === "exists"
          ? {
              label: saving ? "Saving…" : "Use existing",
              onClick: () => {
                onUseExisting?.(trimmedName);
                onOpenChange(false);
              },
              disabled: saving,
              busy: saving,
              variant: "solid",
            }
          : { label: saving ? "Saving…" : "Check again", onClick: submit, disabled: !canSave, busy: saving, variant: "solid" },
        cancelAction,
      ];

  // The composer re-renders on every streamed event and `onSaved` is an inline
  // closure, so a closed dialog would re-render its whole Radix tree each time.
  // Closed: render nothing. The effect above still resets the form on close.
  if (!open) return null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => { if (!saving) onOpenChange(next); }}
      title="Add a project secret"
      description={PROJECT_SECRET_WHERE_IT_GOES}
      icon={<LockKey size={16} weight="bold" />}
      tone="accent"
      size="sm"
      dismissible={!saving}
      initialFocusRef={nameRef}
      testId="add-project-secret-dialog"
      actions={actions}
    >
      <div className="flex flex-col gap-3">
        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] font-medium text-fg/70">Name</span>
          <input
            ref={nameRef}
            value={name}
            disabled={saving}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            placeholder="GITHUB_WEBHOOK_SECRET"
            data-testid="add-project-secret-name"
            aria-invalid={Boolean(nameError)}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || isImeComposing(event)) return;
              event.preventDefault();
              submit();
            }}
            className={cn(
              "rounded-lg border bg-black/20 px-2.5 py-2 font-mono text-[13px] text-fg/88 outline-none placeholder:text-fg/26",
              nameError ? "border-[color-mix(in_srgb,var(--color-warning)_50%,transparent)]" : cn(HAIRLINE, "focus:border-[color:color-mix(in_srgb,var(--chat-accent)_40%,transparent)]"),
            )}
          />
          {nameError ? (
            <span className="text-[11.5px] text-[var(--color-warning)]">{nameError}</span>
          ) : choice ? (
            <span role="status" className="text-[11.5px] text-[var(--color-warning)]">{choiceText(choice, trimmedName)}</span>
          ) : listFailed && trimmedName ? (
            <span className="text-[11.5px] text-fg/50">{`Couldn't check whether ${trimmedName} exists yet. Save checks again and never replaces a value.`}</span>
          ) : null}
        </label>
        <div className="flex flex-col gap-1.5">
          <span className="text-[12px] font-medium text-fg/70">Value</span>
          <SecretValueField
            value={value}
            onChange={setValue}
            onSubmit={submit}
            disabled={saving}
            suggestGenerate={false}
          />
        </div>
        {error ? (
          <Banner
            layout="inline"
            model={{
              id: "project-secret-save-error",
              tone: "error",
              title: error,
              report: { surface: "project_secret_save" },
              dismiss: { onDismiss: () => setError(null) },
            }}
          />
        ) : null}
      </div>
    </Dialog>
  );
}
