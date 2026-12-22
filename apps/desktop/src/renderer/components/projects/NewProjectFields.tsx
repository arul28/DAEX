import { useEffect, useId, useRef, useState } from "react";
import { Check, Desktop, FolderSimple, GithubLogo, GlobeHemisphereWest, LockSimple } from "@phosphor-icons/react";
import { createPortal } from "react-dom";
import { AdeWordmark } from "../ui/AdeWordmark";
import { MiddleTruncatedPath, welcomeDisplayPath } from "./projectPathText";
import { Banner } from "../ui/notice";
import { CopyDestinationRow } from "./CopyDestinationRow";
import { ProjectCraftStage } from "./ProjectCraftStage";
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

export function ProjectGithubAvatar({ login }: { login: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!login || login === failed) return <GithubLogo size={18} weight="fill" aria-hidden />;
  return (
    <img
      src={`https://avatars.githubusercontent.com/${encodeURIComponent(login)}?size=40`}
      width={20}
      height={20}
      alt=""
      className="shrink-0 rounded-full"
      onError={() => setFailed(login)}
    />
  );
}

export function NewProjectFields({
  state,
  machineName = "This computer",
  targetId = null,
  unavailableReason = null,
  onCancel,
}: NewProjectFieldsProps) {
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const failure = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (state.error) failure.current?.scrollIntoView({ block: "nearest" });
  }, [state.error]);
  const nameId = useId();
  const nameHintId = useId();
  const destinationId = useId();
  const ownerId = useId();
  const name = state.name.trim();
  const owner = state.owner.trim() || state.githubWriteLogin || "";
  const folder = state.previewPath || state.parentDir || "~/Projects";
  const showFolder = !state.webMode || Boolean(targetId);
  const destination = state.publishToGithub ? "github" : state.keepLocalOnly ? "local" : "sync";
  const options = [
    {
      key: "github",
      label: "GitHub",
      hint: !state.githubStatusChecked ? "Checking GitHub..." : state.githubConnected ? "Shareable repository" : "Connect GitHub",
      icon: <GithubLogo size={17} weight="fill" aria-hidden />,
      disabled: !state.githubStatusChecked,
    },
    {
      key: "sync",
      label: "Private sync",
      hint: state.desktopSignedOut ? "Sign in to sync" : "On all your devices, publish anytime",
      icon: <AdeWordmark width={18} alt="" />,
      disabled: state.desktopSignedOut,
    },
    {
      key: "local",
      label: "This computer",
      hint: "Stays in one folder",
      icon: <Desktop size={17} weight="duotone" aria-hidden />,
      disabled: false,
    },
  ];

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
        <ProjectCraftStage
          mode="create"
          destination={destination}
          projectName={name}
          ownerLogin={owner}
          repoSlug={state.repoSlug}
          isPrivate={state.visibility === "private"}
          folderLabel={welcomeDisplayPath(folder)}
        />
        <div>
          <label htmlFor={nameId} className="sr-only">Project name</label>
          <input
            id={nameId}
            type="text"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            disabled={state.pending}
            aria-invalid={state.nameError ? "true" : undefined}
            aria-describedby={nameHintId}
            placeholder="Project name"
            value={state.name}
            onChange={(event) => state.setName(event.target.value)}
            className="kit-input ade-project-name"
          />
          <div
            id={nameHintId}
            className="ade-project-result"
            data-stage-echo={!state.nameError && !(state.publishToGithub && state.repoSlugDiffers && !state.editingSlug) ? "true" : undefined}
            aria-live="polite"
          >
            {state.nameError ? (
              <span className="ade-project-error">{state.nameError}</span>
            ) : state.publishToGithub ? (
              <>
                <ProjectGithubAvatar login={owner === state.githubWriteLogin ? owner : ""} />
                <span className="truncate">
                  {owner}{owner && name && state.repoSlug ? "/" : ""}{name && state.repoSlug}
                </span>
                <span className="ade-project-tag" title={state.storageHelperText}>
                  {state.visibility === "private" ? "Private" : "Public"}
                </span>
                {state.repoSlugDiffers && !state.editingSlug ? (
                  <button type="button" className="kit-btn kit-btn-ghost" data-size="xs" disabled={state.pending}
                    onClick={() => state.setEditingSlug(true)}>Edit slug</button>
                ) : null}
              </>
            ) : state.keepLocalOnly ? (
              <>
                <FolderSimple size={16} aria-hidden />
                {state.parentDirLoading ? "Checking folder..." : <MiddleTruncatedPath path={welcomeDisplayPath(folder)} title={folder} />}
              </>
            ) : (
              <>
                <AdeWordmark width={18} />
                {name ? <span className="truncate">{name}</span> : null}
                <span>Synced across your devices</span>
              </>
            )}
          </div>
        </div>

        <div className="ade-project-storage" role="radiogroup" aria-label="Where the project lives">
          {options.filter(({ key }) => !state.webMode || key !== "local").map((option) => (
            <label key={option.key}>
              <input
                type="radio"
                name={destinationId}
                value={option.key}
                checked={destination === option.key}
                disabled={state.pending || option.disabled}
                onChange={() => {
                  const github = option.key === "github";
                  state.setPublishToGithub(github);
                  if (!github) state.setKeepLocalOnly(option.key === "local");
                }}
              />
              <span>{option.icon}{option.label}
                {destination === option.key ? <Check size={15} weight="bold" aria-hidden /> : null}
              </span>
              <small data-connect={option.key === "github" && state.githubStatusChecked && !state.githubConnected}>
                {option.hint}
              </small>
            </label>
          ))}
        </div>

        {state.publishToGithub ? (
          <>
            <div className="ade-project-github-options">
              <label htmlFor={ownerId}>
                Owner
                <input
                  id={ownerId}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={state.pending}
                  aria-invalid={state.ownerError ? "true" : undefined}
                  placeholder={state.githubWriteLogin || "Username or org"}
                  value={state.owner}
                  onChange={(event) => state.setOwner(event.target.value)}
                  className="kit-input"
                />
              </label>
              <div className="ade-project-visibility" role="radiogroup" aria-label="Repository visibility">
                {(["private", "public"] as const).map((visibility) => (
                  <label key={visibility}>
                    <input
                      type="radio"
                      name={ownerId}
                      value={visibility}
                      checked={state.visibility === visibility}
                      disabled={state.pending}
                      onChange={() => state.setVisibility(visibility)}
                    />
                    {visibility === "private"
                      ? <><LockSimple size={14} aria-hidden />Private</>
                      : <><GlobeHemisphereWest size={14} aria-hidden />Public</>}
                  </label>
                ))}
              </div>
            </div>
            {state.ownerError ? <p className="ade-project-error" role="alert">{state.ownerError}</p> : null}
            {state.editingSlug ? (
              <label className="ade-project-slug">
                Repository slug
                <input
                  type="text"
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  disabled={state.pending}
                  aria-invalid={state.repoNameError ? "true" : undefined}
                  value={state.repoSlug}
                  onChange={(event) => state.setCustomRepoSlug(event.target.value)}
                  className="kit-input font-mono"
                />
              </label>
            ) : null}
            {state.repoNameError ? <p className="ade-project-error" role="alert">{state.repoNameError}</p> : null}
          </>
        ) : null}

        {state.error ? (
          <div ref={failure}>
            <Banner
              layout="inline"
              model={{
                id: "new-project-error",
                tone: "error",
                title: "Couldn't create the project",
                detail: state.error,
                report: { surface: "new_project", code: "create_failed", technicalDetail: state.error },
              }}
            />
          </div>
        ) : null}
      </div>

      <div className="ade-project-actions ade-project-footer">
        {showFolder ? (
          <CopyDestinationRow
            prefix="Folder"
            path={folder}
            loading={state.parentDirLoading}
            disabled={state.pending}
            onChange={() => setFolderPickerOpen(true)}
          />
        ) : null}
        <button type="button" className="kit-btn kit-btn-ghost" disabled={state.pending} onClick={onCancel}>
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
