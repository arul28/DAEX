import React, { useId, useState } from "react";
import { GithubLogo, GlobeHemisphereWest, LockSimple } from "@phosphor-icons/react";
import { SettingsToggle } from "../settings/primitives/SettingsControls";
import { Banner } from "../ui/notice";
import { CopyDestinationRow } from "./CopyDestinationRow";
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

/**
 * Shared Door 1 ("New project") fields used by CreateProjectForm and AddProjectWays.
 * Uses DAEX surface kit classes (.kit-input, .kit-panel, .kit-seg, SettingsToggle,
 * .kit-btn, .kit-btn-primary, .kit-btn-ghost) across dark, light, and custom themes.
 */
export function NewProjectFields({
  state,
  machineName = "This computer",
  targetId = null,
  unavailableReason = null,
  onCancel,
}: NewProjectFieldsProps) {
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const nameId = useId();
  const nameHintId = useId();
  const publishId = useId();
  const localOnlyId = useId();
  const ownerId = useId();
  const slugId = useId();

  return (
    <form
      className="ade-project-form"
      onSubmit={(event) => {
        event.preventDefault();
        void state.submit();
      }}
    >
      {unavailableReason ? (
        <Banner
          layout="inline"
          model={{
            id: "new-project-unavailable",
            tone: "warning",
            title: unavailableReason,
          }}
        />
      ) : null}

      {/* Project name */}
      <div className="flex flex-col gap-1">
        <label htmlFor={nameId} className="ade-project-label">
          Project name
        </label>
        <input
          id={nameId}
          type="text"
          autoFocus
          autoComplete="off"
          spellCheck={false}
          disabled={state.pending}
          aria-invalid={state.nameError ? "true" : undefined}
          aria-describedby={state.nameError ? nameHintId : undefined}
          placeholder="my-app"
          value={state.name}
          onChange={(event) => state.setName(event.target.value)}
          className="kit-input w-full"
        />
        {state.nameError ? (
          <p id={nameHintId} className="ade-project-error" role="alert">
            {state.nameError}
          </p>
        ) : null}
      </div>

      {/* Publish to GitHub toggle + inline options */}
      <div className="kit-panel flex flex-col gap-2.5 p-3">
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <GithubLogo size={16} weight="fill" aria-hidden className="shrink-0 text-fg/85" />
            <label htmlFor={publishId} className="ade-project-label truncate">
              Publish to GitHub
            </label>
            {!state.githubStatusChecked ? (
              <span className="text-[11.5px] text-muted-fg">Checking GitHub...</span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {state.githubStatusChecked && !state.githubConnected && !state.publishToGithub ? (
              <button
                type="button"
                className="kit-btn"
                data-size="sm"
                disabled={state.pending}
                onClick={state.handleConnectGithub}
              >
                Connect GitHub
              </button>
            ) : null}
            <SettingsToggle
              id={publishId}
              checked={state.publishToGithub}
              onChange={state.setPublishToGithub}
              disabled={state.pending}
              label="Publish to GitHub"
            />
          </div>
        </div>

        {state.publishToGithub ? (
          <div className="flex flex-col gap-2.5 border-t border-fg/[0.07] pt-2.5">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <label htmlFor={ownerId} className="text-[11.5px] font-medium text-muted-fg">
                  Owner
                </label>
                <input
                  id={ownerId}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={state.pending}
                  aria-invalid={state.ownerError ? "true" : undefined}
                  placeholder={state.githubWriteLogin || "username or org"}
                  value={state.owner}
                  onChange={(event) => state.setOwner(event.target.value)}
                  className="kit-input w-full"
                  data-size="sm"
                />
                {state.ownerError ? (
                  <span className="ade-project-error">{state.ownerError}</span>
                ) : null}
              </div>

              <div className="flex flex-col gap-1">
                <span className="text-[11.5px] font-medium text-muted-fg">Visibility</span>
                <div className="kit-seg flex w-full" data-case="sentence" role="radiogroup" aria-label="Repository visibility">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={state.visibility === "private"}
                    disabled={state.pending}
                    className="flex-1 inline-flex items-center justify-center gap-1.5"
                    onClick={() => state.setVisibility("private")}
                  >
                    <LockSimple size={12} aria-hidden />
                    Private
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={state.visibility === "public"}
                    disabled={state.pending}
                    className="flex-1 inline-flex items-center justify-center gap-1.5"
                    onClick={() => state.setVisibility("public")}
                  >
                    <GlobeHemisphereWest size={12} aria-hidden />
                    Public
                  </button>
                </div>
              </div>
            </div>

            {state.repoSlugDiffers || state.editingSlug ? (
              <div className="flex items-center gap-2 text-[11.5px] text-muted-fg">
                {state.editingSlug ? (
                  <input
                    id={slugId}
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={state.pending}
                    aria-label="Repository slug"
                    aria-invalid={state.repoNameError ? "true" : undefined}
                    value={state.repoSlug}
                    onChange={(event) => state.setCustomRepoSlug(event.target.value)}
                    className="kit-input flex-1 font-mono"
                    data-size="sm"
                  />
                ) : (
                  <>
                    <span className="min-w-0 flex-1 truncate">
                      Repository: <span className="font-mono text-fg/85">{state.owner.trim() || state.githubWriteLogin || "owner"}/{state.repoSlug}</span>
                    </span>
                    <button
                      type="button"
                      className="kit-btn kit-btn-ghost"
                      data-size="xs"
                      onClick={() => state.setEditingSlug(true)}
                    >
                      Edit
                    </button>
                  </>
                )}
              </div>
            ) : null}
            {state.repoNameError ? (
              <p className="ade-project-error" role="alert">{state.repoNameError}</p>
            ) : null}
          </div>
        ) : null}

        <p className="m-0 text-[12px] leading-snug text-muted-fg">
          {state.storageHelperText}
        </p>

        {/* Desktop-only subtle local-only toggle when Publish to GitHub is OFF */}
        {!state.webMode && !state.publishToGithub ? (
          <div className="flex items-center justify-between gap-3 border-t border-fg/[0.07] pt-2">
            <div className="flex min-w-0 flex-col">
              <label htmlFor={localOnlyId} className="text-[12px] font-medium text-fg/85">
                Keep only on this computer
              </label>
              {state.desktopSignedOut ? (
                <span className="text-[11px] text-muted-fg">Sign in to sync across your devices.</span>
              ) : null}
            </div>
            <SettingsToggle
              id={localOnlyId}
              checked={state.keepLocalOnly}
              onChange={state.setKeepLocalOnly}
              disabled={state.pending || state.desktopSignedOut}
              label="Keep only on this computer"
            />
          </div>
        ) : null}
      </div>

      {/* Desktop / target folder preview using Track 2B seam */}
      {!state.webMode || targetId ? (
        <CopyDestinationRow
          prefix="Folder"
          path={state.previewPath || state.parentDir || "~/Projects"}
          loading={state.parentDirLoading}
          disabled={state.pending}
          onChange={() => setFolderPickerOpen(true)}
        />
      ) : null}

      {state.error ? (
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
      ) : null}

      <div className="ade-project-actions">
        <button
          type="button"
          className="kit-btn kit-btn-ghost"
          disabled={state.pending}
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type="submit"
          className="kit-btn kit-btn-primary"
          disabled={!state.canSubmit}
        >
          {state.submitLabel}
        </button>
      </div>

      {!state.webMode || targetId ? (
        <ProjectFolderPicker
          open={folderPickerOpen}
          onOpenChange={setFolderPickerOpen}
          machineName={machineName}
          targetId={targetId}
          initialPath={state.parentDir}
          childFolderName={state.name.trim() || null}
          onSelect={(selectedPath: string) => {
            state.setParentDir(selectedPath);
            setFolderPickerOpen(false);
          }}
        />
      ) : null}
    </form>
  );
}
