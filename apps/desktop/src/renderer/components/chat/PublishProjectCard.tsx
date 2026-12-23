import { useCallback, useEffect, useRef, useState } from "react";
import { Warning, X } from "@phosphor-icons/react";
import { BrandMark } from "../terminals/workToolBrandMarks";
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
import { GithubConnectBox, GithubRepoFields } from "../projects/GithubRepoFields";
import { GithubRepoApprovalBanner, githubRepoApprovalOf } from "../projects/GithubRepoApprovalBanner";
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
 * (`daexProjectPublishCard`): a floating `.kit-card` beside the composer with
 * the same repository fields as Add a project, and a second press to confirm.
 * With no GitHub account connected it offers the connect instead.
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
  const [description, setDescription] = useState("");
  const [isPrivate, setIsPrivate] = useState(card.defaultPrivate);
  const [ownerTouched, setOwnerTouched] = useState(false);
  const [nameTouched, setNameTouched] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const sizeWarningReportedRef = useRef(false);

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
  const showOwnerError = Boolean(ownerError) && (ownerTouched || submitAttempted);
  const showNameError = Boolean(nameError) && (nameTouched || submitAttempted);
  const fieldsValid = !ownerError && !nameError && Boolean(resolvedOwner) && Boolean(trimmedName);
  const canSubmit = !busy && fieldsValid;
  // The card says how it was when the agent asked; a connect made since then counts too.
  const githubConnected = card.githubConnected || githubApp.connected;
  const credentialSource = githubConnected ? "account_app" : "none";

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
      description,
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
  }, [canSubmit, card.currentStorageKind, credentialSource, description, error, isPrivate, onAnswer, resolvedOwner, trimmedName]);

  const approval = error ? githubRepoApprovalOf(error, trimmedName || card.suggestedName) : null;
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
  return (
    <section
      role="group"
      aria-label="Publish to GitHub"
      data-testid="publish-project-card"
      className="kit-card ade-project-flow ade-project-publish-card"
      data-float="true"
      onKeyDown={onKeyDown}
      tabIndex={-1}
    >
      <div className="ade-project-publish-head">
        <div className="ade-project-publish-title">
          <BrandMark brand="github" size={20} />
          <div>
            <strong>Publish to GitHub</strong>
            <small>{card.reason || `${askerName} wants to publish this project.`}</small>
          </div>
        </div>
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

      <div className="ade-project-publish-details">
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

        {githubConnected ? (
          <GithubRepoFields
            owner={{
              value: owner,
              onChange: (next) => {
                setOwner(next);
                setOwnerTouched(true);
                setConfirming(false);
              },
              onBlur: () => setOwnerTouched(true),
              placeholder: personalLogin || "Owner or org",
              error: showOwnerError ? ownerError : null,
            }}
            name={{
              value: name,
              onChange: (next) => {
                setName(next);
                setNameTouched(true);
                setConfirming(false);
              },
              onBlur: () => setNameTouched(true),
              placeholder: "my-project",
              error: showNameError ? nameError : null,
            }}
            avatarLogin={ownerError ? "" : resolvedOwner}
            shownOwner={resolvedOwner}
            shownName={trimmedName}
            description={description}
            onDescriptionChange={setDescription}
            isPrivate={isPrivate}
            onPrivateChange={(next) => {
              setIsPrivate(next);
              setConfirming(false);
            }}
            disabled={busy}
          />
        ) : (
          <GithubConnectBox detail={`${BRAND.NAME} creates the repository in your account. You choose its name and who can see it next.`} />
        )}

        {approval ? (
          <GithubRepoApprovalBanner approval={approval} retryLabel={confirming ? (isPrivate ? "Confirm publish" : "Confirm public") : "Publish"} />
        ) : error ? <CardError id="publish-project-card-error" message={error} /> : null}

        <div className="ade-project-actions ade-project-footer">
          <p data-tone={confirming && !isPrivate ? "warn" : undefined}>
            {confirming && destinationLabel
              ? isPrivate
                ? "Creates this private repository and pushes all committed branches and tags."
                : "Anyone will be able to see this repository, with all committed branches and tags."
              : githubConnected
                ? "Publishes all committed branches and tags. Chats and lanes stay here."
                : "Nothing is published until you confirm it."}
          </p>
          {confirming ? (
            <>
              <button type="button" className="kit-btn" disabled={busy} onClick={() => setConfirming(false)}>
                Edit
              </button>
              <button
                type="button"
                className="kit-btn ade-project-primary"
                disabled={!canSubmit}
                aria-busy={busy}
                data-testid="publish-project-card-confirm"
                onClick={handlePublish}
              >
                {busy ? "Publishing..." : isPrivate ? "Confirm publish" : "Confirm public"}
              </button>
            </>
          ) : githubConnected ? (
            <button
              type="button"
              className="kit-btn ade-project-primary"
              disabled={busy}
              data-testid="publish-project-card-review"
              onClick={handleReview}
            >
              Publish
            </button>
          ) : (
            <button
              type="button"
              className="kit-btn ade-project-primary"
              disabled={busy || githubApp.connecting}
              onClick={() => connectGithubForCloud("tool_gate")}
            >
              {githubApp.connecting ? "Finish on GitHub" : "Connect GitHub"}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
