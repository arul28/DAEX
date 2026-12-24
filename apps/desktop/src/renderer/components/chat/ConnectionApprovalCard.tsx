/**
 * Shared user-only composer cards for:
 * 1. App action approvals (`CONNECTION_APPROVAL_METADATA_KEY`) — used by both
 *    Composio apps and the 7 "This Mac" native apps across normal chats, CLI
 *    sessions, and bots (all 13 providers).
 * 2. In-chat app connect requests (`COMPOSIO_CONNECT_METADATA_KEY`) — raised
 *    by `daex apps connect <slug>`.
 *
 * Both cards are user-only (`isUserOnlyConsentCard`): no agent or parent chat
 * can answer them.
 */

import { useState } from "react";
import { useTicker } from "../../lib/ticker";
import { ArrowSquareOut, SpinnerGap, Trash } from "@phosphor-icons/react";
import type { PendingInputRequest } from "../../../shared/types";
import {
  CONNECTION_APPROVAL_QUESTION_ID,
  composioCuratedApp,
  type ComposioApprovalActionItem,
  type ComposioConnectCardMetadata,
  type ConnectionApprovalCardMetadata,
} from "../../../shared/composioConnections";
import { MAC_APPS_META, type MacAppId } from "../../../shared/types/macAppsIntegration";
import { ownQuestionValue } from "../../../shared/pendingInputAnswers";
import { navigateToAppTarget, openExternalUrl } from "../../lib/openExternal";
import { ComposioAppIcon, MacAppIcon } from "../settings/integrations/appIcons";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { chatSettingsMachineId } from "./chatDeeplinks";
import { CardError, CardReceipt, cardEscapeHandler, useCardAsker } from "./composerCardParts";
import { PromptCard, PromptCardChip, PromptCardFact, usePromptCardAsker } from "./PromptCard";
import { EnvelopeArt, PlugArt, SlipArt } from "./promptCardArt";

const BATCH_COLLAPSE_PREVIEW = 3;
/** A value past this, or on several lines, shows two lines until the person reads it all. Shorter ones always show whole. */
const LONG_VALUE = 120;
const isLongValue = (value: string) => value.length > LONG_VALUE || value.includes("\n");
const MAIL_APPS = new Set(["gmail", "outlook", "mail"]);

function resolveAppVisual(slug: string, source: "composio" | "mac_app"): { name: string; macId: MacAppId | null } {
  if (source === "mac_app" && slug in MAC_APPS_META) {
    const id = slug as MacAppId;
    return { name: MAC_APPS_META[id].name, macId: id };
  }
  const curated = composioCuratedApp(slug);
  if (curated) return { name: curated.name, macId: null };
  const label = slug.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  return { name: label || "Connected app", macId: null };
}

function AppCardLogo({
  slug,
  source,
  size = 28,
}: {
  slug: string;
  source: "composio" | "mac_app";
  size?: number;
}) {
  const visual = resolveAppVisual(slug, source);
  return visual.macId
    ? <MacAppIcon id={visual.macId} size={size} />
    : <ComposioAppIcon slug={slug} name={visual.name} size={size} />;
}

function formatCountdown(expiresAt: number, now: number): string {
  const remainingSec = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  if (remainingSec <= 0) return "Expired";
  return `${Math.floor(remainingSec / 60)}:${String(remainingSec % 60).padStart(2, "0")} left`;
}

function triggerLabel(trigger: ConnectionApprovalCardMetadata["trigger"]): string | null {
  if (trigger === "routine") return "Routine";
  if (trigger === "webhook") return "Webhook";
  if (trigger === "bot") return "Bot";
  return null;
}

function TierChip({ tier }: { tier: ComposioApprovalActionItem["tier"] }) {
  return tier === "delete"
    ? <PromptCardChip tone="danger"><Trash size={11} weight="bold" aria-hidden />Delete</PromptCardChip>
    : <PromptCardChip>Write</PromptCardChip>;
}

/** What the app would be told, a line each: the account, then the message itself. */
function ActionFields({ action, full }: { action: ComposioApprovalActionItem; full: boolean }) {
  return (
    <dl className="ade-pc-fields" data-full={full ? "true" : undefined}>
      <div><dt>Account</dt><dd>{action.accountLabel}</dd></div>
      {action.fields.map((field) => (
        <div key={`${field.label}-${field.value}`}><dt>{field.label}</dt><dd data-long={isLongValue(field.value) ? "true" : undefined}>{field.value}</dd></div>
      ))}
    </dl>
  );
}

export function ConnectionApprovalComposer({
  request,
  card,
  responding,
  error,
  onAnswer,
  onDecline,
  chatProvider,
}: {
  request: PendingInputRequest;
  card: ConnectionApprovalCardMetadata;
  responding: boolean;
  error: string | null;
  onAnswer: (answers: Record<string, string>) => void;
  onDecline: () => void;
  chatProvider?: string | null;
}) {
  const scope = useChatRuntimeScope();
  const [expanded, setExpanded] = useState(false);
  const [readAll, setReadAll] = useState(false);
  const expiresAt = card.expiresAt;
  const now = useTicker(1_000, expiresAt != null);

  const first = card.actions[0];
  const visual = resolveAppVisual(first?.toolkitSlug ?? "", card.source);
  const isSingle = card.actions.length === 1;
  const hasDelete = card.actions.some((action) => action.tier === "delete");
  const isExpired = expiresAt != null && now >= expiresAt;
  const hiddenCount = Math.max(0, card.actions.length - BATCH_COLLAPSE_PREVIEW);
  const visibleActions = expanded ? card.actions : card.actions.slice(0, BATCH_COLLAPSE_PREVIEW);

  const { family } = useCardAsker(request.source, chatProvider);
  const paneAsker = usePromptCardAsker(family);
  const asker = { ...paneAsker, name: card.askedBy?.trim() || paneAsker.name };
  const bgBadge = triggerLabel(card.trigger);
  const hasLongValue = visibleActions.some((action) => action.fields.some((field) => isLongValue(field.value)));
  const logo = (size: number) => <AppCardLogo slug={first?.toolkitSlug ?? ""} source={card.source} size={size} />;
  const isMail = isSingle && MAIL_APPS.has((first?.toolkitSlug ?? "").toLowerCase()) && !hasDelete;

  const choose = (decision: "allow_once" | "always_allow_action" | "deny") => {
    if (responding) return;
    if (decision === "deny") {
      onDecline();
      return;
    }
    onAnswer({ [CONNECTION_APPROVAL_QUESTION_ID]: decision });
  };

  const openSettings = () => {
    navigateToAppTarget({ kind: "settings", entryId: "integrations.apps", machineId: chatSettingsMachineId({ pin: scope.homePin }) });
  };

  const question = isSingle
    ? `${first?.actionTitle ?? "Run an action"} in ${visual.name}?`
    : `Run ${card.actions.length} actions in ${visual.name}?`;

  return (
    <PromptCard
      testId="connection-approval-composer"
      label={`${asker.name} asks: ${question}`}
      asker={asker}
      question={question}
      art={isMail
        ? <EnvelopeArt to={first?.fields.find((field) => field.label === "To")?.value ?? null} app={logo(30)} stamp={asker.face} />
        : <SlipArt app={logo(42)} />}
      sky="90% 62%"
      chips={(
        <>
          {/* A batch says it deletes up here too: that action may be folded away below. */}
          {isSingle && first ? <TierChip tier={first.tier} /> : hasDelete ? <TierChip tier="delete" /> : null}
          {bgBadge ? <PromptCardChip>{bgBadge}</PromptCardChip> : null}
          {expiresAt != null ? <PromptCardChip tone={isExpired ? "warn" : undefined}>{formatCountdown(expiresAt, now)}</PromptCardChip> : null}
        </>
      )}
      onOpenSettings={openSettings}
      settingsTestId="connection-approval-settings"
      onClose={onDecline}
      closeTestId="connection-approval-decline"
      closeDisabled={responding}
      rootProps={{ "data-tier": hasDelete ? "delete" : "write" }}
      onKeyDown={cardEscapeHandler({ responding, onDecline })}
    >
      {isSingle && first ? <ActionFields action={first} full={readAll} /> : (
        <div className="ade-pc-options">
          {visibleActions.map((action, index) => (
            <div key={`${action.toolSlug}-${action.connectionId ?? index}-${index}`} className="ade-pc-option ade-pc-action-item">
              <span className="ade-pc-action-head"><b>{action.actionTitle}</b><TierChip tier={action.tier} /></span>
              <ActionFields action={action} full={readAll} />
            </div>
          ))}
        </div>
      )}
      {hasLongValue || hiddenCount > 0 ? (
        <div className="ade-pc-more">
          {hasLongValue ? (
            <button type="button" className="ade-pc-text-link" data-testid="connection-approval-read-all" aria-expanded={readAll} onClick={() => setReadAll((prev) => !prev)}>
              {readAll ? "Show less" : "Read it all"}
            </button>
          ) : null}
          {hiddenCount > 0 ? (
            <button type="button" className="ade-pc-text-link" data-testid="connection-approval-expand" aria-expanded={expanded} onClick={() => setExpanded((prev) => !prev)}>
              {expanded ? "Show fewer actions" : `And ${hiddenCount} more action${hiddenCount === 1 ? "" : "s"}`}
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="ade-pc-actions">
        <button
          type="button"
          className="ade-pc-btn"
          data-kind={hasDelete ? "danger" : "primary"}
          disabled={responding || isExpired}
          autoFocus={!hasDelete}
          data-testid="connection-approval-allow-once"
          onClick={() => choose("allow_once")}
        >
          {responding ? <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" /> : null}
          {isSingle ? "Allow once" : `Approve all ${card.actions.length}`}
        </button>
        {isSingle && card.source === "composio" ? (
          <button
            type="button"
            className="ade-pc-btn"
            disabled={responding || isExpired}
            data-testid="connection-approval-always"
            onClick={() => choose("always_allow_action")}
          >
            Always allow this action
          </button>
        ) : null}
        <button
          type="button"
          className="ade-pc-btn"
          data-kind={hasDelete ? undefined : "quiet"}
          disabled={responding}
          autoFocus={hasDelete}
          data-testid="connection-approval-deny"
          onClick={() => choose("deny")}
        >
          {isSingle ? "Deny" : "Deny all"}
        </button>
      </div>
      {error ? <CardError id="connection-approval-error" message={error} /> : null}
    </PromptCard>
  );
}

export function ConnectionApprovalReceipt({
  card,
  resolution,
  answers,
}: {
  card: ConnectionApprovalCardMetadata;
  resolution: "accepted" | "declined" | "cancelled" | null;
  answers?: Record<string, string | string[]> | undefined;
}) {
  const first = card.actions[0];
  const visual = resolveAppVisual(first?.toolkitSlug ?? "", card.source);
  const logo = <AppCardLogo slug={first?.toolkitSlug ?? ""} source={card.source} size={18} />;
  const label = card.actions.length === 1
    ? `${visual.name}: ${first?.actionTitle ?? "Action"}`
    : `${visual.name} (${card.actions.length} actions)`;

  if (resolution === null) {
    return <CardReceipt testId="connection-approval-receipt-open" logo={logo} state="open" name={label} />;
  }
  const raw = ownQuestionValue(answers, CONNECTION_APPROVAL_QUESTION_ID);
  const decision = Array.isArray(raw) ? raw[0] : raw;
  const accepted = resolution === "accepted" && decision !== "deny";
  const after = accepted
    ? (decision === "always_allow_action" ? "· always allowed" : "· allowed once")
    : resolution === "declined"
      ? "· denied"
      : "· expired or closed";
  return (
    <CardReceipt
      testId="connection-approval-receipt"
      logo={logo}
      state={accepted ? "done" : "not-done"}
      name={label}
      after={after}
    />
  );
}

export function ComposioConnectComposer({
  request,
  card,
  responding,
  error,
  onConnect,
  onDecline,
  chatProvider,
}: {
  request: PendingInputRequest;
  card: ComposioConnectCardMetadata;
  responding: boolean;
  error: string | null;
  onConnect: (answers: Record<string, string>) => void;
  onDecline: () => void;
  chatProvider?: string | null;
}) {
  const scope = useChatRuntimeScope();
  const [opened, setOpened] = useState(false);
  const { family } = useCardAsker(request.source, chatProvider);
  const asker = usePromptCardAsker(family);

  const openAuth = () => {
    if (!card.redirectUrl) return;
    openExternalUrl(card.redirectUrl);
    setOpened(true);
  };

  return (
    <PromptCard
      testId="composio-connect-composer"
      label={`${asker.name} asks to connect ${card.appName}`}
      asker={asker}
      question={`Connect ${card.appName}?`}
      art={<PlugArt app={<AppCardLogo slug={card.toolkitSlug} source="composio" size={56} />} />}
      sky="60% 35%"
      onOpenSettings={() => navigateToAppTarget({ kind: "settings", entryId: "integrations.apps", machineId: chatSettingsMachineId({ pin: scope.homePin }) })}
      settingsTestId="composio-connect-settings"
      onClose={onDecline}
      closeTestId="composio-connect-decline"
      closeDisabled={responding}
      onKeyDown={cardEscapeHandler({ responding, onDecline })}
    >
      {card.reason ? <PromptCardFact>{card.reason}</PromptCardFact> : null}
      <div className="ade-pc-actions">
        {card.redirectUrl ? (
          <button
            type="button"
            className="ade-pc-btn"
            data-kind={opened ? undefined : "primary"}
            disabled={responding}
            autoFocus={!opened}
            data-testid="composio-connect-open"
            onClick={openAuth}
          >
            <ArrowSquareOut size={13} weight="bold" aria-hidden />
            {opened ? `Re-open ${card.appName} sign-in` : `Connect ${card.appName}`}
          </button>
        ) : null}
        <button
          type="button"
          className="ade-pc-btn"
          data-kind={opened || !card.redirectUrl ? "primary" : undefined}
          disabled={responding}
          data-testid="composio-connect-confirm"
          onClick={() => onConnect({ composio_connect: "connected" })}
        >
          {responding ? <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" /> : null}
          {responding ? "Checking…" : "I connected it"}
        </button>
        <button
          type="button"
          className="ade-pc-btn"
          data-kind="quiet"
          disabled={responding}
          data-testid="composio-connect-cancel"
          onClick={onDecline}
        >
          Not now
        </button>
      </div>
      {error ? <CardError id="composio-connect-error" message={error} /> : null}
    </PromptCard>
  );
}

export function ComposioConnectReceipt({
  card,
  resolution,
}: {
  card: ComposioConnectCardMetadata;
  resolution: "accepted" | "declined" | "cancelled" | null;
}) {
  const logo = <AppCardLogo slug={card.toolkitSlug} source="composio" size={18} />;
  if (resolution === null) {
    return <CardReceipt testId="composio-connect-receipt-open" logo={logo} state="open" before="Connect " name={card.appName} />;
  }
  const accepted = resolution === "accepted";
  return (
    <CardReceipt
      testId="composio-connect-receipt"
      logo={logo}
      state={accepted ? "done" : "not-done"}
      name={card.appName}
      after={accepted ? "· connected" : resolution === "declined" ? "· not now" : "· closed"}
    />
  );
}
