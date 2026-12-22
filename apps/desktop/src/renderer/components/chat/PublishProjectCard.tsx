import { useCallback, useEffect, useId, useRef, useState } from "react";
import { GithubLogo, GlobeHemisphereWest, LockSimple, Warning, X } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import {
  publishToGithubAnswers,
  type PublishToGithubRequestCard,
} from "../../../shared/publishToGithubRequest";
import { cardAskerFamily, providerDisplayName } from "../../../shared/pendingInputLabels";
import type { AgentChatApprovalDecision, PendingInputRequest } from "../../../shared/types";
import { connectGithubForCloud } from "../../lib/githubConnect";
import { validateGithubOwner, validateGithubRepoName } from "../../lib/projectActions";
import { useGithubAccountApp } from "../../lib/useGithubAccountApp";
import {
  captureAutoSaveApproachingLimit,
  capturePublishToGithub,
  classifyPublishFailureKind,
} from "../projects/publishAnalytics";
import { Banner } from "../ui/notice";
import { CardError, cardEscapeHandler } from "./composerCardParts";

export type PublishProjectCardProps = {
  request: PendingInputRequest;
  card: PublishToGithubRequestCard;
  chatProvider?: string | null;
  responding: boolean;
  error: string | null;
  onAnswer: (
    decision: AgentChatApprovalDecision,
    answers?: Record<string, string[]>,
    note?: string | null,
  ) => void | Promise<boolean>;
};

/**
 * In-chat native card rendered for `nativeInputCards` `kind === "project-publish"`
 * (`daexProjectPublishCard`). Compact floating `.kit-card` beside the composer:
 * GitHub mark, crisp title, mono destination preview, inline validation on
 * blur/edit, small accent primary CTA, and quiet dismiss. No decorative horizon.
 */
export function PublishProjectCard({
  request,
  card,
  chatProvider,
  responding,
  error,
  onAnswer,
}: PublishProjectCardProps) {
  const githubApp = useGithubAccountApp();
  const personalLogin = githubApp.status?.githubLogin?.trim() || null;
  const [owner, setOwner] = useState(card.suggestedOwner ?? "");
  const [name, setName] = useState(card.suggestedName);
  const [isPrivate, setIsPrivate] = useState(card.defaultPrivate);
  const [ownerTouched, setOwnerTouched] = useState(false);
  const [nameTouched, setNameTouched] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const sizeWarningReportedRef = useRef(false);
  const ownerErrorId = useId();
  const ownerHintId = useId();
  const nameErrorId = useId();

  useEffect(() => {
    if (!card.sizeWarning || sizeWarningReportedRef.current) return;
    sizeWarningReportedRef.current = true;
    captureAutoSaveApproachingLimit("agent_card");
  }, [card.sizeWarning]);

  const busy = responding || submitting;
  const trimmedOwner = owner.trim();
  const trimmedName = name.trim();
  const resolvedOwner = trimmedOwner || personalLogin || "";
  const ownerError = trimmedOwner
    ? validateGithubOwner(trimmedOwner)
    : (!personalLogin ? "Enter a GitHub username or organization." : null);
  const nameError = validateGithubRepoName(name);
  const showOwnerError = Boolean(ownerError) && (ownerTouched || submitAttempted || (!trimmedOwner && !personalLogin));
  const showNameError = Boolean(nameError) && (nameTouched || submitAttempted);
  const fieldsValid = !ownerError && !nameError && Boolean(resolvedOwner) && Boolean(trimmedName);
  const canSubmit = !busy && fieldsValid;
  const credentialSource = card.githubConnected ? "account_app" : "none";

  const handleDecline = useCallback(() => {
    if (busy) return;
    setSubmitting(true);
    capturePublishToGithub({
      stage: "failed",
      storageKind: card.currentStorageKind,
      credentialSource,
      trigger: "agent_card",
      failureKind: "cancelled",
    });
    void Promise.resolve(onAnswer("decline")).finally(() => setSubmitting(false));
  }, [busy, card.currentStorageKind, credentialSource, onAnswer]);

  const handleReview = useCallback(() => {
    setSubmitAttempted(true);
    setOwnerTouched(true);
    setNameTouched(true);
    if (!canSubmit) return;
    setConfirming(true);
  }, [canSubmit]);

  const handlePublish = useCallback(() => {
    setSubmitAttempted(true);
    setOwnerTouched(true);
    setNameTouched(true);
    if (!canSubmit) return;
    setSubmitting(true);
    capturePublishToGithub({
      stage: "started",
      storageKind: card.currentStorageKind,
      credentialSource,
      trigger: "agent_card",
    });
    const flat = publishToGithubAnswers({
      owner: resolvedOwner,
      name: trimmedName,
      isPrivate,
    });
    const encoded: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(flat)) {
      encoded[key] = [value];
    }
    void Promise.resolve(onAnswer("accept", encoded))
      .then((accepted) => {
        if (accepted === false) {
          capturePublishToGithub({
            stage: "failed",
            storageKind: card.currentStorageKind,
            credentialSource,
            trigger: "agent_card",
            failureKind: classifyPublishFailureKind(null, error),
          });
        } else {
          capturePublishToGithub({
            stage: "completed",
            storageKind: card.currentStorageKind,
            credentialSource,
            trigger: "agent_card",
          });
        }
      })
      .catch((cause: unknown) => {
        capturePublishToGithub({
          stage: "failed",
          storageKind: card.currentStorageKind,
          credentialSource,
          trigger: "agent_card",
          failureKind: classifyPublishFailureKind(null, cause instanceof Error ? cause.message : null),
        });
      })
      .finally(() => setSubmitting(false));
  }, [canSubmit, card.currentStorageKind, credentialSource, error, isPrivate, onAnswer, resolvedOwner, trimmedName]);

  const askerFamily = cardAskerFamily(request.source, chatProvider);
  const askerName = providerDisplayName(askerFamily);
  const onKeyDown = cardEscapeHandler({ responding: busy, onDecline: handleDecline });

  const sizeWarningDetail = card.sizeWarning
    ? [
        typeof card.sizeWarning.percentUsed === "number"
          ? `Project storage is at ${Math.round(card.sizeWarning.percentUsed)}% of the limit.`
          : null,
        card.sizeWarning.largeFile
          ? `Large file detected: ${card.sizeWarning.largeFile}.`
          : null,
      ].filter(Boolean).join(" ")
    : null;

  const destinationLabel = resolvedOwner && trimmedName
    ? `github.com/${resolvedOwner}/${trimmedName}`
    : null;
  const ownerDescribedBy = showOwnerError
    ? ownerErrorId
    : (!trimmedOwner && personalLogin ? ownerHintId : undefined);

  const primaryButtonStyle = {
    borderColor: "transparent",
    background: canSubmit || !confirming
      ? "var(--project-accent, var(--color-accent))"
      : "color-mix(in srgb, var(--project-accent, var(--color-accent)) 28%, transparent)",
    color: canSubmit || !confirming
      ? "var(--project-on-accent, var(--color-bg))"
      : "var(--kit-text-2)",
    fontWeight: 600,
  };

  return (
    <section
      role="group"
      aria-label="Publish to GitHub"
      data-testid="publish-project-card"
      className="kit-card"
      data-float="true"
      onKeyDown={onKeyDown}
      tabIndex={-1}
    >
      {/* Compact 56px top row: GitHub mark, title, mono destination, accent CTA, quiet dismiss. */}
      <div
        className="flex min-h-[56px] flex-wrap items-center gap-3 px-3.5 py-2.5"
        style={{ borderBottom: "1px solid var(--kit-rule)" }}
      >
        <span
          className="inline-grid h-8 w-8 shrink-0 place-items-center rounded-[9px]"
          style={{
            background: "var(--project-inset, var(--kit-hover))",
            border: "1px solid var(--project-edge, var(--kit-card-edge))",
            color: "var(--color-fg)",
          }}
          aria-hidden
        >
          <GithubLogo size={16} weight="fill" />
        </span>

        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-[13px] font-semibold text-fg">
              Publish to GitHub
            </span>
            <span className="kit-tag inline-flex items-center gap-1">
              {isPrivate ? <LockSimple size={10} weight="bold" aria-hidden /> : <GlobeHemisphereWest size={10} weight="bold" aria-hidden />}
              {isPrivate ? "Private" : "Public"}
            </span>
          </div>
          <span className="truncate font-mono text-[11.5px]" style={{ color: "var(--kit-text-2)" }}>
            {destinationLabel ?? `${askerName} wants to publish this project`}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {confirming ? (
            <>
              <button
                type="button"
                className="kit-btn kit-btn-ghost"
                data-size="sm"
                disabled={busy}
                onClick={() => setConfirming(false)}
              >
                Edit
              </button>
              <button
                type="button"
                className="kit-btn"
                data-size="sm"
                style={primaryButtonStyle}
                disabled={!canSubmit}
                data-testid="publish-project-card-confirm"
                onClick={handlePublish}
              >
                {busy ? "Publishing..." : isPrivate ? "Confirm publish" : "Confirm public"}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="kit-btn"
              data-size="sm"
              style={primaryButtonStyle}
              disabled={busy}
              data-testid="publish-project-card-review"
              onClick={handleReview}
            >
              Publish
            </button>
          )}
          <button
            type="button"
            className="kit-icon-btn"
            disabled={busy}
            title="Not now (Esc)"
            aria-label="Not now"
            data-testid="publish-project-card-decline"
            onClick={handleDecline}
          >
            <X size={13} weight="bold" aria-hidden />
          </button>
        </div>
      </div>

      {/* Compact inline details and live validation. */}
      <div className="flex flex-col gap-2.5 px-3.5 py-2.5">
        {card.reason ? (
          <p className="m-0 text-[12px] leading-snug" style={{ color: "var(--kit-text-2)" }}>
            {card.reason}
          </p>
        ) : null}

        {sizeWarningDetail ? (
          <Banner
            layout="inline"
            model={{
              id: "publish-project-card-size",
              tone: "warning",
              icon: <Warning size={14} weight="fill" />,
              title: "Approaching storage limit",
              detail: sizeWarningDetail,
              report: false,
            }}
          />
        ) : null}

        {!card.githubConnected ? (
          <Banner
            layout="inline"
            model={{
              id: "publish-project-card-connect",
              tone: "info",
              icon: <GithubLogo size={14} weight="fill" />,
              title: "Connect GitHub first",
              detail: `Connect your GitHub account so ${BRAND.NAME} can create this repository.`,
              actions: [
                {
                  label: "Connect GitHub",
                  variant: "primary",
                  onClick: () => connectGithubForCloud("tool_gate"),
                },
              ],
              report: false,
            }}
          />
        ) : null}

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)_auto] sm:items-start">
          <label className="flex min-w-0 flex-col gap-1">
            <span className="text-[11px] font-medium" style={{ color: "var(--kit-text-3)" }}>Owner</span>
            <input
              type="text"
              className="kit-input w-full font-mono"
              data-size="sm"
              placeholder={personalLogin || "account or org"}
              value={owner}
              disabled={busy}
              aria-invalid={showOwnerError ? "true" : undefined}
              aria-describedby={ownerDescribedBy}
              onChange={(event) => {
                setOwner(event.target.value);
                setOwnerTouched(true);
                setConfirming(false);
              }}
              onBlur={() => setOwnerTouched(true)}
            />
            {showOwnerError ? (
              <span id={ownerErrorId} role="alert" className="text-[11px]" style={{ color: "var(--kit-crit)" }}>
                {ownerError}
              </span>
            ) : !trimmedOwner && personalLogin ? (
              <span id={ownerHintId} className="text-[11px]" style={{ color: "var(--kit-text-3)" }}>
                Uses <span className="font-mono text-fg">{personalLogin}</span>
              </span>
            ) : null}
          </label>

          <label className="flex min-w-0 flex-col gap-1">
            <span className="text-[11px] font-medium" style={{ color: "var(--kit-text-3)" }}>Repository</span>
            <input
              type="text"
              className="kit-input w-full font-mono"
              data-size="sm"
              placeholder="my-project"
              value={name}
              disabled={busy}
              aria-invalid={showNameError ? "true" : undefined}
              aria-describedby={showNameError ? nameErrorId : undefined}
              onChange={(event) => {
                setName(event.target.value);
                setNameTouched(true);
                setConfirming(false);
              }}
              onBlur={() => setNameTouched(true)}
            />
            {showNameError ? (
              <span id={nameErrorId} role="alert" className="text-[11px]" style={{ color: "var(--kit-crit)" }}>
                {nameError}
              </span>
            ) : null}
          </label>

          <div className="flex flex-col gap-1">
            <span className="text-[11px] font-medium" style={{ color: "var(--kit-text-3)" }}>Visibility</span>
            <div className="kit-seg" data-case="sentence" role="radiogroup" aria-label="Repository visibility">
              <button
                type="button"
                role="radio"
                aria-checked={isPrivate}
                disabled={busy}
                className="inline-flex items-center justify-center gap-1"
                onClick={() => {
                  setIsPrivate(true);
                  setConfirming(false);
                }}
              >
                <LockSimple size={11} aria-hidden />
                Private
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={!isPrivate}
                disabled={busy}
                className="inline-flex items-center justify-center gap-1"
                onClick={() => {
                  setIsPrivate(false);
                  setConfirming(false);
                }}
              >
                <GlobeHemisphereWest size={11} aria-hidden />
                Public
              </button>
            </div>
          </div>
        </div>

        {confirming && destinationLabel ? (
          <Banner
            layout="inline"
            model={{
              id: "publish-project-card-confirm-destination",
              tone: isPrivate ? "info" : "warning",
              title: isPrivate ? "Confirm GitHub destination" : "Confirm public GitHub repository",
              detail: `Creates ${destinationLabel} (${isPrivate ? "Private" : "Public"}) and pushes all committed branches and tags. Your chats and lanes stay here.`,
              report: false,
            }}
          />
        ) : (
          <p className="m-0 text-[11px]" style={{ color: "var(--kit-text-3)" }}>
            Publishes committed branches and tags. Your chats and lanes stay here.
          </p>
        )}

        {error ? <CardError id="publish-project-card-error" message={error} /> : null}
      </div>
    </section>
  );
}
