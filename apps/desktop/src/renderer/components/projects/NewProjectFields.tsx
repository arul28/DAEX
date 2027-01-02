import { useId, useState } from "react";
import { createPortal } from "react-dom";
import { BRAND } from "../../../shared/brand";
import { BrandMark } from "../terminals/workToolBrandMarks";
import { welcomeDisplayPath } from "./projectPathText";
import { HelpHint } from "../ui/HelpHint";
import { Banner, type NoticeAction } from "../ui/notice";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { useCloudFreeUnlock } from "../settings/cloudDashboard/CloudFreeGithubNotice";
import { openCloudPlanSettings } from "../remoteTargets/openCloudPlanSettings";
import { CopyDestinationRow } from "./CopyDestinationRow";
import { GithubRepoApprovalBanner } from "./GithubRepoApprovalBanner";
import { GithubRepoFields } from "./GithubRepoFields";
import { ProjectFolderPicker } from "./ProjectFolderPicker";
import type { useProjectCreation } from "./useProjectCreation";
import "./projectFlow.css";

export type NewProjectFieldsProps = {
  state: ReturnType<typeof useProjectCreation>;
  /** Target machine display name for Desktop folder picker. */
  machineName?: string;
  /** Target binding/machineId (null for local desktop). */
  targetId?: string | null;
  unavailableReason?: string | null;
  onCancel: () => void;
};

export function NewProjectFields({
  state,
  machineName = "This computer",
  targetId = null,
  unavailableReason = null,
  onCancel,
}: NewProjectFieldsProps) {
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const isVerificationRefusal = state.errorCode === "verification_required" || state.errorCode === "unverified_ip_rate_limited";
  const cloudAccount = useCloudAccount(isVerificationRefusal);
  const { addCard: addCardForProject, busy: cardBusy } = useCloudFreeUnlock({ purpose: "credits" });
  const isDeviceCreditRefusal = state.errorCode === "verification_required" && (
    cloudAccount?.freePlan?.state === "refused"
    || /another account already used this computer|paid plan|another computer/i.test(state.error ?? "")
  );
  const githubHoldState = cloudAccount?.freePlan?.github?.state;
  const shouldSwitchGithub = githubHoldState === "too_new"
    || githubHoldState === "used"
    || Boolean(cloudAccount?.freePlan?.github?.githubLogin?.trim() && cloudAccount?.freePlan?.github?.oldEnoughAt != null);
  const canAddCardForVerification = state.errorCode === "verification_required"
    && !isDeviceCreditRefusal
    && cloudAccount?.freePlan?.github?.canUnlockWithCard !== false;
  const errorActions: NoticeAction[] | undefined = state.openWithoutGithub
    ? [{ label: "Open without GitHub", onClick: state.openWithoutGithub }]
    : state.canUseExistingRepo && state.useExistingRepo
      ? [{ label: "Use existing empty repository", onClick: state.useExistingRepo }]
      : isDeviceCreditRefusal
        ? [{ label: "See plans", onClick: openCloudPlanSettings }]
        : isVerificationRefusal
          ? [
              {
                label: shouldSwitchGithub ? "Switch GitHub account" : "Connect GitHub",
                onClick: () => state.handleVerifyGithub(shouldSwitchGithub ? { pickAccount: true } : undefined),
              },
              ...(canAddCardForVerification ? [{ label: "Add a card", variant: "secondary" as const, busy: cardBusy, disabled: cardBusy, onClick: () => void addCardForProject() }] : []),
            ]
          : undefined;
  const nameId = useId();
  const nameHintId = useId();
  const publishSwitchId = useId();
  const localCheckId = useId();

  const name = state.name.trim();
  const owner = state.owner.trim() || state.githubWriteLogin || "";
  const folder = state.previewPath || state.parentDir || "~/Projects";
  const showFolder = !state.webMode || Boolean(targetId);
  const needsGithubConnect = state.githubStatusChecked && !state.githubConnected;

  return (
    <form
      className="ade-project-form ade-project-new"
      onSubmit={(event) => {
        event.preventDefault();
        void state.submit();
      }}
    >
      <div className="ade-project-new-body">
        {unavailableReason ? (
          <Banner layout="inline" model={{ id: "new-project-unavailable", tone: "warning", title: unavailableReason }} />
        ) : null}

        <div className="ade-project-field-group">
          <label htmlFor={nameId} className="ade-project-field-label">Project name</label>
          <input
            id={nameId}
            type="text"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            disabled={state.pending}
            aria-invalid={state.nameError ? "true" : undefined}
            aria-describedby={state.nameError ? nameHintId : undefined}
            placeholder="my-project"
            value={state.name}
            onChange={(event) => state.setName(event.target.value)}
            className="kit-input ade-project-name"
          />
          {state.nameError ? (
            <p id={nameHintId} className="ade-project-error" role="alert">{state.nameError}</p>
          ) : null}
        </div>

        <div className="ade-project-publish-box" data-on={state.publishToGithub || undefined}>
          <div className="ade-project-publish-head">
            <div className="ade-project-publish-title">
              <BrandMark brand="github" size={20} />
              <div>
                <label htmlFor={publishSwitchId}>Publish to GitHub</label>
                <small>
                  {state.publishToGithub
                    ? "Creates a repository right away"
                    : state.openWithoutGithub
                      ? "The folder is ready and does not sync yet"
                    : state.keepLocalOnly
                      ? `Stays only on ${machineName === "This computer" ? "this computer" : machineName}`
                      : `Syncs privately across your ${BRAND.NAME} devices. Publish to GitHub anytime.`}
                </small>
              </div>
            </div>

            {needsGithubConnect && !state.publishToGithub ? (
              <button
                type="button"
                className="kit-btn"
                data-size="sm"
                disabled={state.pending}
                onClick={state.handleConnectGithub}
              >
                Connect GitHub
              </button>
            ) : (
              <button
                id={publishSwitchId}
                type="button"
                role="switch"
                aria-checked={state.publishToGithub}
                disabled={state.pending || !state.githubStatusChecked}
                className="ade-project-switch"
                onClick={() => state.setPublishToGithub(!state.publishToGithub)}
              >
                <span className="ade-project-switch-thumb" aria-hidden="true" />
              </button>
            )}
          </div>

          {state.publishToGithub ? (
            <div className="ade-project-publish-details">
              <GithubRepoFields
                owner={{
                  value: state.owner,
                  onChange: state.setOwner,
                  placeholder: state.githubWriteLogin || "Owner or org",
                  error: state.ownerError,
                }}
                name={{
                  value: state.repoSlugInput,
                  onChange: state.setRepoSlug,
                  onBlur: state.settleRepoSlug,
                  placeholder: state.repoSlug || "my-project",
                  error: state.repoNameError,
                }}
                avatarLogin={owner === state.githubWriteLogin ? owner : ""}
                shownOwner={owner}
                shownName={state.repoSlug}
                description={state.description}
                onDescriptionChange={state.setDescription}
                isPrivate={state.visibility === "private"}
                onPrivateChange={(isPrivate) => state.setVisibility(isPrivate ? "private" : "public")}
                disabled={state.pending}
              />
            </div>
          ) : !state.webMode ? (
            <div className="ade-project-local-row">
              <label htmlFor={localCheckId} className="ade-project-local-check">
                <input
                  id={localCheckId}
                  type="checkbox"
                  className="ade-project-tick"
                  checked={state.keepLocalOnly}
                  disabled={state.pending || state.desktopSignedOut}
                  onChange={(event) => state.setKeepLocalOnly(event.target.checked)}
                />
                <span>Keep only on this computer</span>
                {state.desktopSignedOut ? (
                  <small>Sign in to sync across devices</small>
                ) : null}
              </label>
              <HelpHint
                side="right"
                label="About keeping a project on this computer"
                text={`If checked, ${BRAND.NAME} won't sync this project to your other computers and will keep it fully local.`}
                triggerClassName="ade-project-help"
                tooltipClassName="ade-project-help-tip"
              />
            </div>
          ) : null}
        </div>

        {state.githubApproval ? (
          <GithubRepoApprovalBanner
            approval={state.githubApproval}
            useExistingRepo={state.useExistingRepo}
            retryLabel={state.submitLabel}
            extraAction={state.openWithoutGithub ? { label: "Open without GitHub", variant: "link", onClick: state.openWithoutGithub } : undefined}
          />
        ) : state.error ? (
          <Banner
            layout="inline"
            model={{
              id: "new-project-error",
              tone: state.pendingRepoState || isVerificationRefusal ? "warning" : "error",
              // The folder is there; only GitHub failed.
              title: state.openWithoutGithub ? "The project is ready, but GitHub isn't"
                : state.pendingRepoState === "unconfirmed" ? "Check GitHub for the repository"
                  : state.pendingRepoState === "not_found" ? "The repository isn't on GitHub"
                    : "Couldn't create the project",
              detail: state.error,
              ...(errorActions ? { actions: errorActions } : {}),
              report: state.pendingRepoState || isVerificationRefusal || state.errorCode === "account_blocked" || state.errorCode === "rate_limited"
                ? false
                : { surface: "new_project", code: "create_failed", technicalDetail: state.error },
            }}
          />
        ) : null}
      </div>

      <div className="ade-project-actions ade-project-footer">
        {showFolder ? (
          <CopyDestinationRow
            prefix="Folder"
            path={welcomeDisplayPath(folder)}
            loading={state.parentDirLoading}
            disabled={state.pending}
            onChange={() => setFolderPickerOpen(true)}
          />
        ) : null}
        <button type="button" className="kit-btn" disabled={state.pending} onClick={() => state.cancel(onCancel)}>
          Cancel
        </button>
        <button type="submit" className="kit-btn ade-project-primary" disabled={!state.canSubmit}>
          {state.submitLabel}
        </button>
      </div>

      {showFolder && folderPickerOpen ? createPortal(
        <ProjectFolderPicker
          open={folderPickerOpen}
          onOpenChange={setFolderPickerOpen}
          machineName={machineName}
          targetId={targetId}
          initialPath={state.parentDir}
          childFolderName={name || null}
          onSelect={(selectedPath: string) => {
            state.setParentDir(selectedPath);
            setFolderPickerOpen(false);
          }}
        />,
        document.body,
      ) : null}
    </form>
  );
}
