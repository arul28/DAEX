import { useCallback, useEffect, useId, useRef, useState } from "react";
import { GithubLogo, GlobeHemisphereWest, LockSimple, Warning } from "@phosphor-icons/react";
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
import { AgentCardFrame, CardError, cardEscapeHandler } from "./composerCardParts";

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
 * (`daexProjectPublishCard`). Lets the user review owner, repository name, and
 * visibility (defaulting Private) and confirm publishing all committed branches
 * and tags to GitHub without leaving the chat.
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

  return (
    <AgentCardFrame
      testId="publish-project-card"
      askerFamily={askerFamily}
      askerName={askerName}
      headline="Publish this project to GitHub?"
      tile={<GithubLogo size={15} weight="fill" aria-hidden />}
      onDecline={handleDecline}
      responding={busy}
      onKeyDown={onKeyDown}
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <p className="m-0 text-[13px] font-semibold text-fg">
            Publish this project to GitHub?
          </p>
          {card.reason ? (
            <p className="m-0 text-[12px] leading-snug text-muted-fg">
              {card.reason}
            </p>
          ) : null}
          <p className="m-0 text-[11.5px] text-muted-fg">
            All committed branches and tags will be published. Your chats and lanes stay here.
          </p>
        </div>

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

        <div className="kit-panel flex flex-col gap-2.5 p-2.5">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-muted-fg">Owner</span>
              <input
                type="text"
                className="kit-input w-full"
                data-size="sm"
                placeholder={personalLogin || "Personal account or org"}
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
                <span id={ownerHintId} className="text-[11px] text-muted-fg">
                  Uses personal account <span className="font-mono text-fg/85">{personalLogin}</span>.
                </span>
              ) : null}
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-muted-fg">Repository name</span>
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
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="kit-seg" data-case="sentence" role="radiogroup" aria-label="Repository visibility">
              <button
                type="button"
                role="radio"
                aria-checked={isPrivate}
                disabled={busy}
                className="inline-flex items-center justify-center gap-1.5"
                onClick={() => {
                  setIsPrivate(true);
                  setConfirming(false);
                }}
              >
                <LockSimple size={12} aria-hidden />
                Private
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={!isPrivate}
                disabled={busy}
                className="inline-flex items-center justify-center gap-1.5"
                onClick={() => {
                  setIsPrivate(false);
                  setConfirming(false);
                }}
              >
                <GlobeHemisphereWest size={12} aria-hidden />
                Public
              </button>
            </div>
            <span className="text-[11px] text-muted-fg">
              {isPrivate ? "Only people you give access to can see this repository." : "Anyone can read the code and its history."}
            </span>
          </div>

          {destinationLabel ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-fg/[0.07] pt-2 text-[11.5px]">
              <span className="text-muted-fg">Destination</span>
              <span className="font-mono text-fg/90">
                {destinationLabel} ({isPrivate ? "Private" : "Public"})
              </span>
            </div>
          ) : null}
        </div>

        {confirming && destinationLabel ? (
          <Banner
            layout="inline"
            model={{
              id: "publish-project-card-confirm-destination",
              tone: isPrivate ? "info" : "warning",
              title: isPrivate ? "Confirm GitHub destination" : "Confirm public GitHub repository",
              detail: `This will create ${destinationLabel} (${isPrivate ? "Private" : "Public"}) and push all committed branches and tags.`,
              report: false,
            }}
          />
        ) : null}

        {error ? <CardError id="publish-project-card-error" message={error} /> : null}

        <div className="flex items-center justify-end gap-2">
          {confirming ? (
            <button
              type="button"
              className="kit-btn kit-btn-ghost"
              data-size="sm"
              disabled={busy}
              onClick={() => setConfirming(false)}
            >
              Edit details
            </button>
          ) : (
            <button
              type="button"
              className="kit-btn kit-btn-ghost"
              data-size="sm"
              disabled={busy}
              data-testid="publish-project-card-decline"
              onClick={handleDecline}
            >
              Not now
            </button>
          )}
          {confirming ? (
            <button
              type="button"
              className="kit-btn kit-btn-primary"
              data-size="sm"
              disabled={!canSubmit}
              data-testid="publish-project-card-confirm"
              onClick={handlePublish}
            >
              {busy ? "Publishing..." : isPrivate ? "Confirm publish" : "Confirm public publish"}
            </button>
          ) : (
            <button
              type="button"
              className="kit-btn kit-btn-primary"
              data-size="sm"
              disabled={busy}
              data-testid="publish-project-card-review"
              onClick={handleReview}
            >
              Review and publish
            </button>
          )}
        </div>
      </div>
    </AgentCardFrame>
  );
}
