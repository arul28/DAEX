import { useState } from "react";
import { SpinnerGap, Warning } from "@phosphor-icons/react";
import { MachinePlatformLogo, machinePlatform } from "../remoteTargets/MachineIdentity";
import type { PendingInputRequest } from "../../../shared/types";
import {
  MACHINE_REMOVAL_EFFECT,
  machineRemovalAnswersApprove,
  machineRemovalKeepAnswers,
  machineRemovalRemoveAnswers,
  type MachineRemovalRequestCard,
} from "../../../shared/machineRemovalRequest";
import { relativeWhen } from "../../lib/format";
import { CardError, CardReceipt, cardEscapeHandler, useCardAsker } from "./composerCardParts";
import { PromptCard, PromptCardChip, PromptCardFact, PromptCardReceiptMark, usePromptCardAsker } from "./PromptCard";
import { MovingBoxArt } from "./promptCardArt";
import { BRAND } from "../../../shared/brand";

/**
 * The computer removal card.
 *
 * An agent runs `ade machines remove <computer>` in its chat. Agents may not
 * remove a computer, so the brain asks here instead. The card takes the
 * composer's place: which computer, its platform, when it last checked in,
 * whether it is online, and what removal does. Keep is the default; Remove
 * answers with the person's decision, and the brain on the chat's machine
 * removes the computer before the card closes. A failure keeps the card open
 * with the reason.
 *
 * Removing a computer that is online, or the one this chat runs on, cuts off
 * work in use, so Remove arms first: the row turns into a warning and a
 * "Remove anyway" button, and only that second press answers.
 */

function lastSeenText(card: MachineRemovalRequestCard): string {
  if (card.online) return "Checked in just now";
  if (card.lastSeenAt == null) return "Never checked in";
  return `Last seen ${relativeWhen(new Date(card.lastSeenAt).toISOString())}`;
}

function armedWarning(card: MachineRemovalRequestCard): string {
  return card.isThisComputer
    ? `${card.name} runs this chat. Removing it takes this ${BRAND.NAME} off your account until someone signs in here again.`
    : `${card.name} is online. Its chats and terminals stop being reachable from your other devices.`;
}

export function MachineRemovalComposer({
  request,
  card,
  responding,
  error,
  onAnswer,
  chatProvider,
}: {
  request: PendingInputRequest;
  card: MachineRemovalRequestCard;
  responding: boolean;
  /** Why the last Remove did not go through, from the host. */
  error: string | null;
  /** Sends the person's answer: Keep, or Remove (with the second yes when asked). */
  onAnswer: (answers: Record<string, string[]>) => void;
  chatProvider?: string | null;
}) {
  const [armed, setArmed] = useState(false);
  const { family, name: asker } = useCardAsker(request.source, chatProvider);
  const promptAsker = usePromptCardAsker(family);
  const keep = () => {
    if (!responding) onAnswer(machineRemovalKeepAnswers());
  };
  const remove = () => {
    if (responding) return;
    if (card.needsConfirm && !armed) {
      setArmed(true);
      return;
    }
    onAnswer(machineRemovalRemoveAnswers(card));
  };
  const onKeyDown = cardEscapeHandler({
    responding,
    // Esc steps back from the armed warning before it says Keep.
    onDecline: () => (armed ? setArmed(false) : keep()),
  });

  const platform = machinePlatform(card.platform);
  const facts = [card.platform, card.install].filter(Boolean).join(", ");

  return (
    <PromptCard
      testId="machine-removal-composer"
      label={`${asker} asks to remove the computer ${card.name} from your ${BRAND.NAME} account`}
      asker={promptAsker}
      question={armed ? `Remove ${card.name} anyway?` : `Remove ${card.name} from your account?`}
      art={<MovingBoxArt name={card.name} os={platform === "mac" ? "apple" : platform === "windows" || platform === "linux" ? platform : null} />}
      sky="88% 60%"
      chips={(
        <>
          {card.isThisComputer ? <PromptCardChip tone="warn" testId="machine-removal-this-computer">This computer</PromptCardChip> : null}
          <PromptCardChip testId="machine-removal-presence">
            <span className="ade-pc-dot" data-on={card.online ? "true" : undefined} aria-hidden />
            {card.online ? "Online" : "Offline"}
          </PromptCardChip>
        </>
      )}
      rootProps={{ "data-machine": card.machineKey, "data-armed": armed ? "true" : undefined }}
      onKeyDown={onKeyDown}
    >
      <PromptCardFact testId="machine-removal-facts">
        {facts ? `${facts}. ` : null}<b>{lastSeenText(card)}</b>
      </PromptCardFact>
      {armed ? (
        <p className="ade-pc-note" data-tone="danger" role="alert" data-testid="machine-removal-warning">
          <Warning size={15} weight="fill" aria-hidden />
          <span>{armedWarning(card)}</span>
        </p>
      ) : (
        <PromptCardFact>{MACHINE_REMOVAL_EFFECT}</PromptCardFact>
      )}
      <div className="ade-pc-actions">
        <button
          type="button"
          className="ade-pc-btn"
          disabled={responding}
          autoFocus
          data-testid="machine-removal-keep"
          onClick={armed ? () => setArmed(false) : keep}
        >
          {armed ? "Cancel" : "Keep"}
        </button>
        <button
          type="button"
          className="ade-pc-btn"
          data-kind="danger"
          disabled={responding}
          data-testid="machine-removal-remove"
          onClick={remove}
        >
          {responding ? <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" /> : null}
          {responding ? "Removing…" : armed ? "Remove anyway" : "Remove"}
        </button>
      </div>
      {error ? <CardError id="machine-removal-error" message={error} /> : null}
    </PromptCard>
  );
}

/** The transcript record: one line while the card waits, then what the person chose. */
export function MachineRemovalReceipt({
  card,
  resolution,
  answers,
}: {
  card: MachineRemovalRequestCard;
  resolution: "accepted" | "declined" | "cancelled" | null;
  answers?: Record<string, string | string[]> | undefined;
}) {
  const logo = (
    <PromptCardReceiptMark><MachinePlatformLogo platform={card.platform} size={12} fallback /></PromptCardReceiptMark>
  );
  if (resolution === null) {
    return <CardReceipt testId="machine-removal-receipt-open" logo={logo} state="open" before="Remove computer " name={card.name} />;
  }
  const answerMap: Record<string, string[]> = {};
  for (const [id, value] of Object.entries(answers ?? {})) answerMap[id] = Array.isArray(value) ? value : [value];
  // The brain removed it only for an explicit Remove (with the second yes when asked).
  const removed = resolution === "accepted" && machineRemovalAnswersApprove(card, answerMap);
  const text = removed
    ? `removed from your ${BRAND.NAME} account`
    : resolution === "cancelled" ? "· closed before it was answered" : "· kept";
  return (
    <CardReceipt
      testId="machine-removal-receipt"
      logo={logo}
      state={removed ? "done" : "not-done"}
      before={removed ? undefined : "Remove computer "}
      name={card.name}
      after={text}
    />
  );
}
