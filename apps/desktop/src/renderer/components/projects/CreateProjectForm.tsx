import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { CircleNotch, Desktop, FolderOpen, FolderPlus, Warning } from "@phosphor-icons/react";
import type {
  CreateProjectInput,
  CreateProjectResult,
  ProjectBrowseInput,
  ProjectBrowseResult,
} from "../../../shared/types";
import { extractError } from "../../lib/format";
import { abbreviateHome, arePathsEqual, joinParentAndName } from "../../lib/pathUtils";
import { COLORS, SANS_FONT } from "../lanes/laneDesignTokens";
import { isImeComposing } from "../../lib/imeComposition";
import "./projectFlow.css";
import { Banner } from "../ui/notice";

export type CreateProjectFormProps = {
  onCancel: () => void;
  onCreated: (result: {
    rootPath: string;
    displayName: string;
    projectId?: string;
  }) => void | Promise<void>;
  machineName?: string;
  /** Why the project cannot be created right now (its computer is not connected); blocks Create. */
  unavailableReason?: string | null;
  getDefaultParentDir?: () => Promise<string>;
  browseDirectories?: (
    input: ProjectBrowseInput,
  ) => Promise<ProjectBrowseResult>;
  chooseDirectory?:
    | ((args: {
        title: string;
        defaultPath?: string;
      }) => Promise<string | null>)
    | null;
  createProject?: (
    input: CreateProjectInput,
  ) => Promise<CreateProjectResult & { projectId?: string }>;
  /** Says while Create runs (until the project opens or the create fails). */
  onBusyChange?: (busy: boolean) => void;
};

type NameValidation = { ok: true } | { ok: false; reason: string };

function validateName(rawName: string): NameValidation {
  const name = rawName.trim();
  if (name.length === 0) return { ok: false, reason: "Enter a project name" };
  if (name.length > 100)
    return { ok: false, reason: "Name must be 100 characters or fewer" };
  if (name.startsWith("."))
    return { ok: false, reason: "Name cannot start with a dot" };
  if (/[/\\]/.test(name))
    return { ok: false, reason: "Name cannot contain / or \\" };
  return { ok: true };
}

export function CreateProjectForm({
  onCancel,
  onCreated,
  machineName,
  unavailableReason = null,
  getDefaultParentDir,
  browseDirectories,
  chooseDirectory,
  createProject,
  onBusyChange,
}: CreateProjectFormProps) {
  const [name, setName] = useState("");
  const [parentDir, setParentDir] = useState<string>("");
  const [parentDirLoading, setParentDirLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [opening, setOpening] = useState(false);
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  useEffect(() => {
    onBusyChangeRef.current?.(pending);
  }, [pending]);
  // Removed mid-create (its computer disconnected): the parent must not stay locked.
  useEffect(() => () => onBusyChangeRef.current?.(false), []);
  const [error, setError] = useState<string | null>(null);
  const [pathExists, setPathExists] = useState(false);
  const [pickerPending, setPickerPending] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);

  const checkRequestRef = useRef(0);
  const loadDefaultParentDir =
    getDefaultParentDir ?? window.ade.project.getDefaultParentDir;
  const browse = browseDirectories ?? window.ade.project.browseDirectories;
  const pickDirectory =
    chooseDirectory === undefined
      ? window.ade.project.chooseDirectory
      : chooseDirectory;
  const create = createProject ?? window.ade.project.createLocal;
  // The form is keyed by its computer, so the default folder is read once per
  // mount: a parent render (another computer ticked for a copy) passes a new
  // loader but must not overwrite a folder the person chose.
  const loadDefaultParentDirRef = useRef(loadDefaultParentDir);
  loadDefaultParentDirRef.current = loadDefaultParentDir;

  useEffect(() => {
    let cancelled = false;
    void loadDefaultParentDirRef.current()
      .then((value) => {
        if (cancelled) return;
        setParentDir(value);
      })
      .catch(() => {
        if (cancelled) return;
      })
      .finally(() => {
        if (cancelled) return;
        setParentDirLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const validation = useMemo(() => validateName(name), [name]);
  const trimmedName = name.trim();
  const previewPath = useMemo(
    () => (parentDir && trimmedName ? joinParentAndName(parentDir, trimmedName) : ""),
    [parentDir, trimmedName],
  );

  useEffect(() => {
    if (!previewPath || !validation.ok) {
      setPathExists(false);
      return;
    }
    const requestId = ++checkRequestRef.current;
    const timeout = window.setTimeout(() => {
      void browse({ partialPath: previewPath })
        .then((result) => {
          if (checkRequestRef.current !== requestId) return;
          setPathExists(
            Boolean(
              result.exactDirectoryPath &&
                arePathsEqual(result.exactDirectoryPath, previewPath),
            ),
          );
        })
        .catch(() => {
          if (checkRequestRef.current !== requestId) return;
          setPathExists(false);
        });
    }, 220);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [browse, previewPath, validation.ok]);

  const showNameError = !validation.ok && (submitAttempted || name.length > 0);
  const canSubmit =
    validation.ok &&
    parentDir.length > 0 &&
    !pathExists &&
    !pending &&
    !parentDirLoading &&
    !unavailableReason;

  const handleChooseParent = useCallback(async () => {
    if (!pickDirectory) return;
    setPickerPending(true);
    setError(null);
    try {
      const selected = await pickDirectory({
        title: "Choose where to create the project",
        defaultPath: parentDir || undefined,
      });
      if (selected) {
        setParentDir(selected);
      }
    } catch (err) {
      setError(extractError(err));
    } finally {
      setPickerPending(false);
    }
  }, [parentDir, pickDirectory]);

  const handleSubmit = useCallback(async () => {
    setSubmitAttempted(true);
    if (!validation.ok || !parentDir || pathExists || unavailableReason) return;
    setPending(true);
    setOpening(false);
    setError(null);
    try {
      const result = await create({
        name: trimmedName,
        parentDir,
      });
      const projectId =
        "projectId" in result && typeof result.projectId === "string"
          ? result.projectId
          : undefined;
      setOpening(true);
      await Promise.resolve(
        onCreated({
          rootPath: result.rootPath,
          displayName: trimmedName,
          projectId,
        }),
      );
    } catch (err) {
      setError(extractError(err));
    } finally {
      setPending(false);
      setOpening(false);
    }
  }, [create, onCreated, parentDir, pathExists, trimmedName, unavailableReason, validation.ok]);

  return (
    <div className="ade-project-form">
      <Field label="Project name">
        <input
          autoFocus
          type="text"
          value={name}
          placeholder="my-new-project"
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (isImeComposing(event)) return;
            if (event.key === "Enter" && canSubmit) {
              event.preventDefault();
              void handleSubmit();
            }
          }}
          className="ade-project-input"
          disabled={pending}
          aria-label="Project name"
          aria-invalid={showNameError && !validation.ok}
        />
        {showNameError && !validation.ok ? (
          <InlineHint tone="danger">{validation.reason}</InlineHint>
        ) : null}
      </Field>

      {unavailableReason ? (
        <InlineHint tone="danger">{unavailableReason}</InlineHint>
      ) : machineName ? (
        <InlineHint tone="muted"><Desktop size={15} weight="duotone" aria-hidden />Creating on {machineName}</InlineHint>
      ) : null}

      <Field label="Parent folder">
        <div style={{ display: "flex", gap: 8, alignItems: "stretch" }}>
          <input
            type="text"
            value={parentDir}
            onChange={(event) => setParentDir(event.target.value)}
            placeholder={parentDirLoading ? "Loading…" : "Parent folder"}
            aria-label="Parent folder"
            className="ade-project-input min-w-0 flex-1 font-mono"
            disabled={pending || parentDirLoading}
          />
          {pickDirectory ? (
            <button
              type="button"
              className="kit-btn ade-project-browse"
              disabled={pickerPending || pending}
              onClick={() => {
                void handleChooseParent();
              }}
            >
              {pickerPending ? (
                <CircleNotch size={13} weight="bold" className="animate-spin" />
              ) : (
                <span className="ade-project-well" data-tone="folder"><FolderOpen size={17} weight="duotone" aria-hidden /></span>
              )}
              Browse
            </button>
          ) : null}
        </div>
        {pathExists ? (
          <InlineHint tone="danger">A folder already exists at that path.</InlineHint>
        ) : (
          <div className="ade-project-preview">
            <FolderPlus size={15} weight="duotone" aria-hidden />
            {previewPath && validation.ok ? (
              <span className="truncate font-mono" title={previewPath}>{abbreviateHome(previewPath)}</span>
            ) : (
              <span>A new folder will use your project name.</span>
            )}
          </div>
        )}
      </Field>

      {error ? (
        <Banner
          layout="inline"
          model={{
            id: "create-project-error",
            tone: "error",
            title: error,
            report: { surface: "create_project" },
          }}
        />
      ) : null}

      <div className="ade-project-actions">
        <button
          type="button"
          className="kit-btn"
          onClick={onCancel}
          disabled={pending}
        >
          Cancel
        </button>
        <button
          type="button"
          className="kit-btn ade-project-primary"
          onClick={() => {
            void handleSubmit();
          }}
          disabled={!canSubmit}
        >
          {pending ? (
            <>
              <CircleNotch size={12} weight="bold" className="animate-spin" />
              {opening ? "Opening…" : "Creating…"}
            </>
          ) : (
            "Create and open"
          )}
        </button>
      </div>
    </div>
  );
}

function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <span className="ade-project-label">{label}</span>
      {children}
    </div>
  );
}

function InlineHint({
  children,
  tone,
}: {
  children: React.ReactNode;
  tone: "danger" | "muted";
}) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        fontSize: 12,
        fontFamily: SANS_FONT,
        lineHeight: 1.4,
        color: tone === "danger" ? COLORS.danger : COLORS.textMuted,
      }}
    >
      {tone === "danger" ? <Warning size={12} weight="fill" /> : null}
      {children}
    </span>
  );
}
