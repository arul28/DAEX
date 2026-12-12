import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ArrowUp, CircleNotch, CloudArrowUp, File as FileIcon, Image as ImageIcon, Paperclip, X } from "@phosphor-icons/react";
import type { AccountProjectView } from "../../../shared/accountProject";
import { isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { ADE_FREE_MODELS } from "../../../shared/adeFreeModels";
import {
  cloudChatFreeDefaultModelId,
  FREE_MODEL_FALLBACK_DEFAULT_ID,
  isFreeModelId,
  pickFreeDefaultModelId,
} from "../../../shared/freeModels";
import { getAppDefaultModelDescriptor } from "../../../shared/modelRegistry";
import type { AiSettingsStatus, OpenProjectBinding } from "../../../shared/types";
import { getAiStatusCached } from "../../lib/aiDiscoveryCache";
import { noteComposerTypingActivity } from "../../lib/composerTypingActivity";
import { isImeComposing } from "../../lib/imeComposition";
import { useAppStore } from "../../state/appStore";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { remoteBindingFromRecent } from "../app/projectTabGrouping";
import { ChatComposerShell } from "../chat/ChatComposerShell";
import { ModelPicker } from "../shared/ModelPicker/ModelPicker";
import { fetchSharedRuntimeCatalog } from "../shared/ModelPicker/sharedCatalogFetch";
import { DEFAULT_RUNTIME_CATALOG_SCOPE } from "../shared/ModelPicker/runtimeCatalogCache";
import { useModelRecents } from "../shared/ModelPicker/useModelRecents";
import { familiesFromStatus, familiesWithoutRuntime } from "../shared/ModelPicker/useProviderAuthStatus";
import { cn } from "../ui/cn";
import { SmartTooltip } from "../ui/SmartTooltip";
import { HomeProjectPicker, type HomeProjectAction } from "./HomeProjectPicker";
import type { HomePickerSelection, HomeProjectPickerGroups } from "./homeProjectPickerModel";

export type HomeComposerSubmitPayload = {
  text: string;
  modelId: string | null;
  files: readonly File[];
  target: HomePickerSelection;
};

const MAX_HOME_ATTACHMENTS = 8;

function resolveHomeDefaultModel(args: {
  recents: readonly string[];
  aiStatus: AiSettingsStatus | null;
  freeModels: ReturnType<typeof useCloudAccount> extends infer T
    ? T extends { freeModels?: infer F } ? F : null
    : null;
  webMode: boolean;
  isCloudTarget: boolean;
}): string {
  const { recents, aiStatus, freeModels, webMode, isCloudTarget } = args;
  const availableIds = aiStatus?.availableModelIds ?? [];
  const availableSet = availableIds.length > 0 ? new Set(availableIds) : null;
  const nothingSignedIn = aiStatus?.freeModels?.nothingSignedIn === true;

  if (nothingSignedIn || (webMode && isCloudTarget && availableIds.length === 0)) {
    const daexFreeIds = ADE_FREE_MODELS.map((model) => model.id);
    const listedIds = [...new Set([...availableIds, ...daexFreeIds])];
    const cloudPick = cloudChatFreeDefaultModelId({
      freeModels: freeModels ?? null,
      listedModelIds: listedIds,
    });
    if (cloudPick) return cloudPick;
    if (aiStatus?.freeModels) {
      const localFree = pickFreeDefaultModelId(
        availableIds.filter((id) => isFreeModelId(id)),
        aiStatus.freeModels.preferredDefaultModelIds,
      );
      if (localFree) return localFree;
    }
    return FREE_MODEL_FALLBACK_DEFAULT_ID;
  }

  for (const recentId of recents) {
    if (!availableSet || availableSet.has(recentId)) return recentId;
  }

  const appDefault = getAppDefaultModelDescriptor()?.id ?? "";
  if (appDefault && (!availableSet || availableSet.has(appDefault))) return appDefault;
  return availableIds[0] ?? appDefault;
}

export default function HomeComposer({
  groups,
  selected,
  onSelectTarget,
  webMode,
  hasOwnComputer,
  showChatWithoutProject,
  onAddedAccountProject,
  onProjectAction,
  onSubmit,
  draft: controlledDraft,
  onDraftChange,
  files: controlledFiles,
  onFilesChange,
  submitting = false,
  autoFocus = false,
  className,
}: {
  groups: HomeProjectPickerGroups;
  selected: HomePickerSelection | null;
  onSelectTarget: (selection: HomePickerSelection) => void;
  webMode: boolean;
  hasOwnComputer: boolean;
  showChatWithoutProject: boolean;
  onAddedAccountProject: (project: AccountProjectView) => void;
  onProjectAction: (intent: HomeProjectAction) => void;
  onSubmit: (payload: HomeComposerSubmitPayload) => Promise<boolean> | boolean;
  draft?: string;
  onDraftChange?: (next: string) => void;
  files?: File[];
  onFilesChange?: (updater: File[] | ((current: File[]) => File[])) => void;
  submitting?: boolean;
  autoFocus?: boolean;
  className?: string;
}) {
  const chatFontSizePx = useAppStore((s) => s.chatFontSizePx);
  const [uncontrolledDraft, setUncontrolledDraft] = useState("");
  const [uncontrolledFiles, setUncontrolledFiles] = useState<File[]>([]);
  const draft = controlledDraft ?? uncontrolledDraft;
  const files = controlledFiles ?? uncontrolledFiles;
  const setDraft = useCallback((next: string) => {
    if (onDraftChange) onDraftChange(next);
    else setUncontrolledDraft(next);
  }, [onDraftChange]);
  const setFiles = useCallback((updater: File[] | ((current: File[]) => File[])) => {
    if (onFilesChange) onFilesChange(updater);
    else setUncontrolledFiles(updater);
  }, [onFilesChange]);
  const [fileLimitNotice, setFileLimitNotice] = useState<string | null>(null);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [aiStatusEntry, setAiStatusEntry] = useState<{ scopeKey: string; status: AiSettingsStatus } | null>(null);
  const [pickedModelId, setPickedModelId] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const filesRef = useRef(files);
  filesRef.current = files;
  const sendInFlightRef = useRef(false);

  const isCloudTarget = selected?.kind === "project" && selected.group === "cloud";
  const destinationBinding = useMemo<OpenProjectBinding | null>(() => {
    if (!selected || selected.kind !== "project") return null;
    if (selected.group === "cloud") {
      return selected.picks.find((pick) => pick.kind === "cloud")?.binding ?? null;
    }
    if (selected.row.rp.kind === "remote" && selected.row.rp.remote) {
      return remoteBindingFromRecent(selected.row.rp);
    }
    return null;
  }, [selected]);
  const destinationScopeKey = destinationBinding?.key ?? DEFAULT_RUNTIME_CATALOG_SCOPE;
  const isRemoteOrCloudDestination = destinationBinding != null || isCloudTarget;
  // Ignore status belonging to a previous destination while the new machine loads.
  const aiStatus = aiStatusEntry?.scopeKey === destinationScopeKey ? aiStatusEntry.status : null;
  const cloudAccount = useCloudAccount(!webMode || isCloudTarget);
  const { recents, recordRecent } = useModelRecents();

  // Reset manual model choice when switching to a destination with a different catalog scope.
  useEffect(() => {
    setPickedModelId(null);
  }, [destinationScopeKey]);

  useEffect(() => {
    if (webMode || isCloudTarget || isAdeCloudBinding(destinationBinding)) {
      setAiStatusEntry(null);
      return undefined;
    }
    let cancelled = false;
    const requestedScopeKey = destinationScopeKey;
    void getAiStatusCached({
      projectRoot: destinationBinding?.rootPath ?? null,
      pin: destinationBinding,
    })
      .then((status) => {
        if (!cancelled) setAiStatusEntry({ scopeKey: requestedScopeKey, status });
      })
      .catch(() => {
        if (!cancelled) {
          setAiStatusEntry((current) => (current?.scopeKey === requestedScopeKey ? null : current));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [destinationBinding, destinationScopeKey, isCloudTarget, webMode]);

  // If no CLI provider is signed in on desktop and OpenCode is installed, warm
  // the free models catalog once so OpenCode Zen / DAEX Free Models are listed.
  const catalogWarmedScopesRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (webMode || isCloudTarget || catalogWarmedScopesRef.current.has(destinationScopeKey)) return;
    if (aiStatus?.freeModels?.nothingSignedIn && aiStatus.opencodeBinaryInstalled) {
      catalogWarmedScopesRef.current.add(destinationScopeKey);
      void fetchSharedRuntimeCatalog({
        scopeKey: destinationScopeKey,
        pin: destinationBinding,
        mode: "refresh-stale",
        refreshProvider: "opencode",
      }).catch(() => undefined);
    }
  }, [aiStatus, destinationBinding, destinationScopeKey, isCloudTarget, webMode]);

  useEffect(() => {
    if (autoFocus) textareaRef.current?.focus();
  }, [autoFocus]);

  const defaultModelId = useMemo(
    () =>
      resolveHomeDefaultModel({
        recents,
        aiStatus,
        freeModels: cloudAccount?.freeModels ?? null,
        webMode,
        isCloudTarget,
      }),
    [aiStatus, cloudAccount?.freeModels, isCloudTarget, recents, webMode],
  );

  const effectiveModelId = pickedModelId ?? defaultModelId;
  const providerAuthStatus = useMemo(
    () => (aiStatus ? familiesFromStatus(aiStatus) : undefined),
    [aiStatus],
  );
  const providerRuntimeMissing = useMemo(
    () => (aiStatus ? familiesWithoutRuntime(aiStatus) : undefined),
    [aiStatus],
  );

  const addFiles = useCallback((incoming: readonly File[]) => {
    if (incoming.length === 0) return;
    const next = [...filesRef.current];
    let droppedCount = 0;
    for (const file of incoming) {
      const dup = next.some(
        (existing) => existing.name === file.name && existing.size === file.size && existing.lastModified === file.lastModified,
      );
      if (dup) continue;
      if (next.length >= MAX_HOME_ATTACHMENTS) {
        droppedCount += 1;
        continue;
      }
      next.push(file);
    }
    filesRef.current = next;
    setFiles(next);
    setFileLimitNotice(
      droppedCount > 0
        ? `You can attach up to ${MAX_HOME_ATTACHMENTS} files at once (${droppedCount} not added).`
        : null,
    );
  }, [setFiles]);

  const removeFileAt = useCallback((index: number) => {
    setFileLimitNotice(null);
    setFiles((current) => current.filter((_, i) => i !== index));
  }, [setFiles]);

  const hasContent = draft.trim().length > 0 || files.length > 0;

  const triggerSend = useCallback(async () => {
    if (sendInFlightRef.current || submitting || !hasContent) return;
    // 0 projects selected when user hits Enter: open the Project Picker popover cleanly, keeping draft intact.
    if (!selected) {
      setProjectMenuOpen(true);
      return;
    }
    sendInFlightRef.current = true;
    try {
      const text = draft;
      const attachedFiles = files;
      // For remote/cloud destinations where the user did not explicitly pick a
      // model on Home, let the destination choose its own catalog default.
      const submittedModelId = pickedModelId
        ?? (!isRemoteOrCloudDestination || aiStatus != null ? (effectiveModelId || null) : null);
      const ok = await onSubmit({
        text,
        modelId: submittedModelId,
        files: attachedFiles,
        target: selected,
      });
      if (ok) {
        if (submittedModelId) recordRecent(submittedModelId);
        setFileLimitNotice(null);
        setDraft("");
        setFiles([]);
      }
    } finally {
      sendInFlightRef.current = false;
    }
  }, [
    aiStatus,
    draft,
    effectiveModelId,
    files,
    hasContent,
    isRemoteOrCloudDestination,
    onSubmit,
    pickedModelId,
    recordRecent,
    selected,
    setDraft,
    setFiles,
    submitting,
  ]);

  const placeholder = selected == null
    ? (webMode && !hasOwnComputer ? "Pick a GitHub repo to start chatting…" : "Pick a project to start chatting…")
    : selected.kind === "personal"
      ? "Ask anything…"
      : `Ask anything about ${selected.displayName}…`;

  const trays = files.length > 0 || fileLimitNotice ? (
    <div className="flex flex-col gap-1 px-3 py-2">
      {files.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {files.map((file, index) => {
            const isImage = file.type.startsWith("image/");
            return (
              <span
                key={`${file.name}-${file.size}-${file.lastModified}-${index}`}
                className="inline-flex max-w-[200px] items-center gap-1.5 rounded-md border border-fg/[0.1] bg-fg/[0.05] py-0.5 pl-2 pr-1 text-[11px] text-fg/85"
              >
                {isImage ? <ImageIcon size={12} className="shrink-0 text-muted-fg" aria-hidden /> : <FileIcon size={12} className="shrink-0 text-muted-fg" aria-hidden />}
                <span className="min-w-0 truncate">{file.name}</span>
                <button
                  type="button"
                  aria-label={`Remove ${file.name}`}
                  className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted-fg transition-colors hover:bg-fg/[0.08] hover:text-fg"
                  onClick={() => removeFileAt(index)}
                >
                  <X size={10} weight="bold" />
                </button>
              </span>
            );
          })}
        </div>
      ) : null}
      {fileLimitNotice ? (
        <p className="text-[11px] text-muted-fg" role="status">
          {fileLimitNotice}
        </p>
      ) : null}
    </div>
  ) : undefined;

  return (
    <div
      className={cn("w-full min-w-0", className)}
      data-chat-empty-state=""
      data-chat-composer-wrapper=""
      data-testid="home-composer"
      style={{ "--chat-font-size": `${chatFontSizePx}px` } as CSSProperties}
      onPaste={(event) => {
        const pastedFiles = Array.from(event.clipboardData?.files ?? []);
        if (pastedFiles.length > 0) addFiles(pastedFiles);
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const picked = Array.from(event.currentTarget.files ?? []);
          if (picked.length > 0) addFiles(picked);
          event.currentTarget.value = "";
        }}
      />
      <ChatComposerShell
        mode="standard"
        className="ade-home-prompt"
        trays={trays}
        footer={(
          <div className="flex min-h-10 flex-wrap items-center justify-between gap-2 px-2.5 py-1.5">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <SmartTooltip forceEnabled content={{ label: "Attach files", description: "Attach images or files to send with your prompt." }}>
                <button
                  type="button"
                  aria-label="Attach files"
                  disabled={submitting || files.length >= MAX_HOME_ATTACHMENTS}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fg/65 transition-colors hover:bg-fg/[0.06] hover:text-fg disabled:opacity-40"
                >
                  <Paperclip size={15} aria-hidden />
                </button>
              </SmartTooltip>
              <HomeProjectPicker
                open={projectMenuOpen}
                onOpenChange={setProjectMenuOpen}
                groups={groups}
                selected={selected}
                onSelect={onSelectTarget}
                webMode={webMode}
                hasOwnComputer={hasOwnComputer}
                showChatWithoutProject={showChatWithoutProject}
                onAddedAccountProject={onAddedAccountProject}
                onProjectAction={onProjectAction}
                onClosed={() => textareaRef.current?.focus()}
              />
              <ModelPicker
                value={effectiveModelId}
                onChange={(nextModelId) => {
                  setPickedModelId(nextModelId);
                  recordRecent(nextModelId);
                }}
                compact
                hidePermissionRail
                disabled={submitting}
                availableModelIds={aiStatus?.availableModelIds}
                providerAuthStatus={providerAuthStatus}
                providerRuntimeMissing={providerRuntimeMissing}
                runtimePin={destinationBinding}
                catalogScopeKey={destinationScopeKey}
              />
            </div>
            <SmartTooltip
              forceEnabled
              content={selected == null && hasContent
                ? { label: "Pick a project to send", description: "Choose where this chat should run — your draft stays intact." }
                : isCloudTarget
                  ? { label: "Send to DAEX Cloud", description: "Start a chat on DAEX Cloud with this prompt." }
                  : { label: "Send", description: "Start a new chat with this prompt." }}
            >
              <button
                type="button"
                data-testid="home-composer-send"
                disabled={submitting || !hasContent}
                onClick={() => void triggerSend()}
                aria-label={isCloudTarget ? "Send to DAEX Cloud" : "Send"}
                className={cn(
                  "ade-home-send inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full",
                  hasContent && !submitting
                    ? "bg-fg text-bg hover:bg-fg/90"
                    : "cursor-not-allowed bg-fg/[0.06] text-fg/40",
                )}
              >
                {submitting ? (
                  <CircleNotch size={14} weight="bold" className="animate-spin" aria-hidden />
                ) : isCloudTarget ? (
                  <CloudArrowUp size={14} weight="bold" aria-hidden />
                ) : (
                  <ArrowUp size={14} weight="bold" aria-hidden />
                )}
              </button>
            </SmartTooltip>
          </div>
        )}
      >
        <textarea
          ref={textareaRef}
          value={draft}
          rows={1}
          disabled={submitting}
          data-chat-composer-text=""
          data-testid="home-composer-textarea"
          placeholder={placeholder}
          aria-label="Prompt"
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            noteComposerTypingActivity();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.altKey) return;
            if (isImeComposing(event)) return;
            event.preventDefault();
            void triggerSend();
          }}
          className="block max-h-[200px] min-h-[50px] w-full resize-none overflow-y-auto bg-transparent px-4 pb-1.5 pt-3 [field-sizing:content] text-start [unicode-bidi:plaintext] font-sans text-[length:calc(var(--chat-font-size,14px)*13/14)] leading-[1.6] text-fg/88 outline-none transition-colors placeholder:text-fg/65"
        />
      </ChatComposerShell>
    </div>
  );
}
