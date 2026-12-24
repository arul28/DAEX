import { useCallback, useRef, useState } from "react";
import { Key, SpinnerGap } from "@phosphor-icons/react";
import type { PendingInputRequest } from "../../../shared/types";
import {
  PASSWORD_LOGIN_CHOICE_QUESTION_ID,
  PASSWORD_LOGIN_PASSWORD_QUESTION_ID,
  PASSWORD_LOGIN_USERNAME_QUESTION_ID,
  PASSWORD_LOGIN_WHERE_IT_GOES,
  type PasswordLoginRequestCard,
} from "../../../shared/passwordLoginRequest";
import { ownQuestionValue } from "../../../shared/pendingInputAnswers";
import { navigateToAppTarget } from "../../lib/openExternal";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { requireChatPin } from "./chatMachinePin";
import { SavedValueKeyButton, type SavedValuePick } from "./SavedValuePicker";
import { chatSettingsMachineId } from "./chatDeeplinks";
import { CardError, CardFieldInput, CardReceipt, cardEscapeHandler, useCardAsker } from "./composerCardParts";
import { PromptCard, PromptCardChip, PromptCardFact, PromptCardReceiptMark, usePromptCardAsker } from "./PromptCard";
import { BadgeArt } from "./promptCardArt";
import { useSourceFavicon } from "./useSourceFavicon";

/**
 * The secure sign-in card.
 *
 * An agent's `ade browser signin` found no saved login for the page's site.
 * The card takes the composer's place and names the exact site it fills. The
 * first move is always saving: **Save & sign in** puts the username and
 * password in Passwords, then the agent's sign-in fills the page. **Enter it
 * myself in the browser** leaves the page to the person; ADE offers to save
 * what they type. The values go back only as answers to `isSecret` questions,
 * so they never reach the transcript or the agent.
 */

export function passwordLoginSaveAnswers(username: string, password: string): Record<string, string> {
  return {
    [PASSWORD_LOGIN_CHOICE_QUESTION_ID]: "save",
    [PASSWORD_LOGIN_USERNAME_QUESTION_ID]: username,
    [PASSWORD_LOGIN_PASSWORD_QUESTION_ID]: password,
  };
}

export function passwordLoginSelfAnswers(): Record<string, string> {
  return { [PASSWORD_LOGIN_CHOICE_QUESTION_ID]: "self" };
}

export function PasswordLoginRequestComposer({
  request,
  card,
  responding,
  error,
  onSave,
  onSelf,
  onDecline,
  chatProvider,
}: {
  request: PendingInputRequest;
  card: PasswordLoginRequestCard;
  responding: boolean;
  /** Why the last answer did not save, from the host. */
  error: string | null;
  onSave: (answers: Record<string, string>) => void;
  onSelf: () => void;
  onDecline: () => void;
  chatProvider?: string | null;
}) {
  const scope = useChatRuntimeScope();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [missing, setMissing] = useState(false);

  const save = useCallback(() => {
    if (responding) return;
    if (!password) {
      setMissing(true);
      return;
    }
    onSave(passwordLoginSaveAnswers(username.trim(), password));
    // The values went with the answer; this card keeps nothing.
    setPassword("");
  }, [onSave, password, responding, username]);

  const passwordRef = useRef<HTMLInputElement | null>(null);
  // A saved login answers the card on the chat's computer, by id: it gains
  // this exact address there and the agent's sign-in fills it. No value here.
  const answerWithSaved = useCallback(async ({ item, otherSite }: SavedValuePick) => {
    const sessionId = scope.sessionId;
    if (!sessionId) throw new Error("This card's chat is not known here.");
    const target = { sessionId, itemId: request.itemId ?? request.requestId, savedItemId: item.id };
    await window.ade.passwords.answerLoginWithSaved(
      // Another site's login: the person confirms it is them, naming both.
      otherSite ? { ...target, otherSite: true, savedSite: item.sites[0] ?? item.title, cardSite: card.site } : target,
      requireChatPin(scope.homePin),
    );
  }, [card.site, request.itemId, request.requestId, scope.homePin, scope.sessionId]);

  const openSettings = useCallback(() => {
    navigateToAppTarget({ kind: "settings", entryId: "passwords.logins", machineId: chatSettingsMachineId({ pin: scope.homePin }) });
  }, [scope.homePin]);

  const onKeyDown = cardEscapeHandler({ responding, onDecline });
  const { family } = useCardAsker(request.source, chatProvider);
  const asker = usePromptCardAsker(family);
  const icon = useSourceFavicon(card.site, true);
  const whereItGoes = PASSWORD_LOGIN_WHERE_IT_GOES(card.site);
  const shownError = missing && !password ? "Enter the password, or enter it yourself in the browser." : error;
  // The question names the site; the address is worth a chip only when it says more (a port, http).
  const address = card.origin.replace(/^https:\/\//, "");

  return (
    <PromptCard
      testId="password-login-composer"
      label={`${asker.name} asks to sign in to ${card.site}`}
      asker={asker}
      question={`Let me sign in to ${card.site}?`}
      art={<BadgeArt site={card.site} photo={icon ? <img src={icon} alt="" width={32} height={32} draggable={false} /> : asker.face} />}
      sky="28% 45%"
      chips={address !== card.site ? <PromptCardChip title={card.origin} testId="password-login-origin">{address}</PromptCardChip> : null}
      onOpenSettings={openSettings}
      settingsTestId="password-login-settings"
      onClose={onDecline}
      closeTestId="password-login-decline"
      closeDisabled={responding}
      rootProps={{ "data-site": card.site }}
      onKeyDown={onKeyDown}
    >
      {card.reason ? <PromptCardFact>{card.reason}</PromptCardFact> : null}
      <PromptCardFact testId="password-login-where">{whereItGoes}</PromptCardFact>
      <div className="ade-pc-row" data-fields={2}>
        <span className="ade-icc-fields">
          <CardFieldInput
            kind="email"
            label="Username or email"
            placeholder="Username or email"
            value={username}
            onChange={setUsername}
            onSubmit={save}
            disabled={responding}
            autoFocus
            testId="password-login-username"
            autoComplete="username"
          />
          <CardFieldInput
            kind="secret"
            label="Password"
            placeholder="Password"
            value={password}
            onChange={(next) => {
              setPassword(next);
              setMissing(false);
            }}
            onSubmit={save}
            disabled={responding}
            autoFocus={false}
            testId="password-login-password"
            inputRef={passwordRef}
            autoComplete="current-password"
            tools={(mask) => (
              <SavedValueKeyButton
                pin={scope.homePin}
                mode="login"
                site={card.site}
                disabled={responding}
                fieldRef={passwordRef}
                ensureMasked={mask}
                onPick={answerWithSaved}
                className="ade-icc-icon-button"
                testIdPrefix="password-login"
              />
            )}
          />
        </span>
      </div>
      <div className="ade-pc-actions">
        <button
          type="button"
          className="ade-pc-btn"
          data-kind="primary"
          disabled={responding}
          title={whereItGoes}
          data-testid="password-login-save"
          onClick={save}
        >
          {responding ? <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" /> : null}
          {responding ? "Saving…" : "Save & sign in"}
        </button>
        <button type="button" className="ade-pc-btn" disabled={responding} data-testid="password-login-self" onClick={onSelf}>
          Enter it myself in the browser
        </button>
      </div>
      {shownError ? <CardError id="password-login-error" message={shownError} /> : null}
    </PromptCard>
  );
}

/** The transcript record: the site and the outcome only; no value reached the event. */
export function PasswordLoginRequestReceipt({
  card,
  resolution,
  answers,
}: {
  card: PasswordLoginRequestCard;
  resolution: "accepted" | "declined" | "cancelled" | null;
  answers?: Record<string, string | string[]> | undefined;
}) {
  const logo = (
    <PromptCardReceiptMark><Key size={11} weight="fill" /></PromptCardReceiptMark>
  );
  if (resolution === null) {
    return <CardReceipt testId="password-login-receipt-open" logo={logo} state="open" before="Sign in to " name={card.site} />;
  }
  const raw = ownQuestionValue(answers, PASSWORD_LOGIN_CHOICE_QUESTION_ID);
  const choice = Array.isArray(raw) ? raw[0] : raw;
  const accepted = resolution === "accepted";
  const text = !accepted
    ? resolution === "cancelled" ? "· closed before it was answered" : "· not now"
    : choice === "self" ? "· you sign in yourself, in the browser" : "· saved to Passwords";
  return (
    <CardReceipt
      testId="password-login-receipt"
      logo={logo}
      state={accepted ? "done" : "not-done"}
      name={card.site}
      before="Sign in to "
      after={text}
    />
  );
}
