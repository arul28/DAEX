import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  ArrowLeft,
  CaretDown,
  ChatCircleDots,
  Check,
  CircleNotch,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GithubLogo,
  Lock,
  MagnifyingGlass,
  Plus,
} from "@phosphor-icons/react";
import type { AccountProjectView } from "../../../shared/accountProject";
import { BRAND } from "../../../shared/brand";
import { basenameCrossPlatform } from "../../../shared/pathDisplay";
import { extractError } from "../../lib/format";
import { getProjectIconFromCache, setProjectIconCache } from "../../lib/projectIconCache";
import { useAccountGithubRepositories } from "../../lib/useAccountGithubReads";
import { startGithubAccountAppSignIn, useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { markGithubCloudConnectIntent } from "../../lib/githubCloudReturn";
import { noteAccountProjectChange } from "../../state/accountProjectListClient";
import { showToast } from "../app/toast/toastStore";
import { CloudMark } from "../remoteTargets/cloudBrand";
import { expandRepoInput, isGitHubRepoUrl } from "../projects/projectCopies";
import { addRepoToAccount } from "../projects/useAddToAccount";
import { cn } from "../ui/cn";
import { Banner } from "../ui/notice";
import { MENU_ITEM_CLASS, MENU_LABEL_CLASS, MENU_SCROLL_CLASS, POPOVER_SURFACE_CLASS } from "../ui/paneMenuTokens";
import { Z_LAYERS } from "../ui/zLayers";
import {
  homePickerPlaceholder,
  type HomePickerProjectItem,
  type HomePickerSelection,
  type HomeProjectPickerGroups,
} from "./homeProjectPickerModel";

function ProjectGlyph({
  iconDataUrl,
  rootPath,
  isCloud = false,
}: {
  iconDataUrl: string | null;
  rootPath: string | null;
  isCloud?: boolean;
}) {
  const [icon, setIcon] = useState<string | null>(() => (rootPath ? getProjectIconFromCache(rootPath)?.dataUrl ?? null : null));
  useEffect(() => {
    const cached = rootPath ? getProjectIconFromCache(rootPath) : null;
    setIcon(cached?.dataUrl ?? null);
    if (iconDataUrl || !rootPath || cached) return undefined;
    let cancelled = false;
    void window.ade?.project?.resolveIcon?.(rootPath).then((next) => {
      setProjectIconCache(rootPath, next);
      if (!cancelled) setIcon(next.dataUrl);
    }, () => undefined);
    return () => {
      cancelled = true;
    };
  }, [iconDataUrl, rootPath]);
  const src = iconDataUrl ?? icon;
  return (
    <span aria-hidden className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
      {src ? (
        <img src={src} alt="" draggable={false} className="h-[15px] w-[15px] rounded-[3px] object-contain" />
      ) : isCloud ? (
        <CloudMark size={13} brand />
      ) : (
        <Folder size={14} className="text-muted-fg" />
      )}
    </span>
  );
}

function InlineGithubRepoPicker({
  onBack,
  onAdded,
}: {
  onBack: () => void;
  onAdded: (project: AccountProjectView) => void;
}) {
  const github = useGithubAccountApp();
  const repos = useAccountGithubRepositories(github.connected);
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeRef = useRef(true);

  useEffect(() => {
    activeRef.current = true;
    inputRef.current?.focus();
    return () => {
      activeRef.current = false;
    };
  }, []);

  const expandedUrl = useMemo(() => expandRepoInput(query.trim()), [query]);
  const canAddUrl = query.trim().length > 0 && isGitHubRepoUrl(expandedUrl);

  const filteredRepos = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = repos.repositories;
    if (!needle) return list.slice(0, 20);
    return list
      .filter((repo) => repo.fullName.toLowerCase().includes(needle) || repo.name.toLowerCase().includes(needle))
      .slice(0, 20);
  }, [query, repos.repositories]);

  const submitUrl = useCallback(async (url: string, label: string) => {
    if (adding) return;
    setAdding(label);
    setError(null);
    try {
      const { answer, accountChanged } = await addRepoToAccount(url);
      if (accountChanged) return;
      if (!answer.ok) {
        setError(answer.message);
        return;
      }
      noteAccountProjectChange({ added: answer.project });
      // Only auto-select and close if this add subview still owns the picker interaction.
      if (activeRef.current) onAdded(answer.project);
    } catch (cause) {
      if (activeRef.current) setError(extractError(cause));
    } finally {
      if (activeRef.current) setAdding(null);
    }
  }, [adding, onAdded]);

  const connecting = github.phase.kind === "starting" || github.phase.kind === "waiting";

  return (
    <div className="flex flex-col gap-1.5 p-1" data-testid="home-project-picker-github">
      <div className="flex items-center gap-1.5 px-1 pt-0.5">
        <button
          type="button"
          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-fg transition-colors hover:bg-fg/[0.06] hover:text-fg"
          aria-label="Back to projects"
          onClick={onBack}
        >
          <ArrowLeft size={13} weight="bold" />
        </button>
        <span className="text-[12px] font-medium text-fg">Add GitHub repo</span>
      </div>
      <div className="relative px-1">
        <MagnifyingGlass size={12} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-fg/60" aria-hidden />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && canAddUrl) {
              event.preventDefault();
              void submitUrl(expandedUrl, query.trim());
            } else if (event.key === "Escape") {
              event.preventDefault();
              onBack();
            }
          }}
          placeholder="owner/repo or https://github.com/…"
          aria-label="Search repositories or paste GitHub URL"
          className="h-8 w-full rounded-md border border-fg/[0.1] bg-fg/[0.04] pl-7 pr-2.5 text-[12px] text-fg outline-none placeholder:text-fg/65 focus:border-accent/60"
        />
      </div>
      {error ? (
        <div className="px-1">
          <Banner
            layout="inline"
            model={{
              id: "home-picker-github-error",
              tone: "error",
              title: error,
              dismiss: { onDismiss: () => setError(null) },
            }}
          />
        </div>
      ) : null}
      {canAddUrl ? (
        <button
          type="button"
          disabled={adding != null}
          className={cn(MENU_ITEM_CLASS, "text-[12px] text-fg")}
          onClick={() => void submitUrl(expandedUrl, query.trim())}
        >
          {adding === query.trim() ? <CircleNotch size={13} className="shrink-0 animate-spin" /> : <Plus size={13} weight="bold" className="shrink-0 text-accent" />}
          <span className="min-w-0 flex-1 truncate text-left">Add {query.trim()}</span>
        </button>
      ) : null}
      {github.connected ? (
        <div className="max-h-[200px] overflow-y-auto">
          {repos.loading && filteredRepos.length === 0 ? (
            <div className="flex items-center gap-2 px-2 py-2 text-[11.5px] text-muted-fg">
              <CircleNotch size={12} className="animate-spin" />
              Loading your repositories…
            </div>
          ) : filteredRepos.length === 0 ? (
            <div className="px-2 py-2 text-[11.5px] text-muted-fg">
              {query.trim() ? "No matches. Try owner/repo or a GitHub URL." : "No repositories found."}
            </div>
          ) : (
            filteredRepos.map((repo) => (
              <button
                key={repo.fullName}
                type="button"
                disabled={adding != null}
                className={cn(MENU_ITEM_CLASS, "w-full text-[12px]")}
                onClick={() => void submitUrl(repo.htmlUrl ?? `https://github.com/${repo.owner}/${repo.name}`, repo.fullName)}
              >
                {adding === repo.fullName ? (
                  <CircleNotch size={13} className="shrink-0 animate-spin text-accent" />
                ) : repo.private ? (
                  <Lock size={13} className="shrink-0 text-muted-fg" />
                ) : (
                  <GithubLogo size={13} className="shrink-0 text-muted-fg" />
                )}
                <span className="min-w-0 flex-1 truncate text-left">{repo.fullName}</span>
              </button>
            ))
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-1.5 px-2 py-1.5">
          <span className="text-[11px] leading-snug text-muted-fg">
            Paste a public repo URL or connect to browse private repos.
          </span>
          <button
            type="button"
            disabled={connecting}
            className="inline-flex h-7 items-center justify-center gap-1.5 self-start rounded-md border border-fg/[0.12] bg-fg/[0.05] px-2.5 text-[11.5px] font-medium text-fg transition-colors hover:bg-fg/[0.09] disabled:opacity-50"
            onClick={() => {
              markGithubCloudConnectIntent();
              void startGithubAccountAppSignIn(() => void github.refresh());
            }}
          >
            <GithubLogo size={13} aria-hidden />
            {connecting ? "Waiting for GitHub…" : "Connect GitHub"}
          </button>
        </div>
      )}
    </div>
  );
}

export type HomeProjectAction = "project-create" | "project-clone";

export function HomeProjectPicker({
  open,
  onOpenChange,
  groups,
  selected,
  onSelect,
  webMode,
  hasOwnComputer,
  showChatWithoutProject,
  onAddedAccountProject,
  onProjectAction,
  onClosed,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: HomeProjectPickerGroups;
  selected: HomePickerSelection | null;
  onSelect: (selection: HomePickerSelection) => void;
  webMode: boolean;
  hasOwnComputer: boolean;
  showChatWithoutProject: boolean;
  onAddedAccountProject: (project: AccountProjectView) => void;
  onProjectAction: (intent: HomeProjectAction) => void;
  onClosed?: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [addingRepo, setAddingRepo] = useState(false);

  // Reset subview/filter when menu closes.
  useEffect(() => {
    if (!open) {
      setAddingRepo(false);
      setFilter("");
    }
  }, [open]);

  const totalProjects = groups.allProjectItems.length;
  const showSearch = totalProjects > 6;
  const needle = filter.trim().toLowerCase();

  const matchesFilter = useCallback(
    (item: HomePickerProjectItem) =>
      !needle
      || item.displayName.toLowerCase().includes(needle)
      || (item.repository?.toLowerCase().includes(needle) ?? false)
      || (item.place?.toLowerCase().includes(needle) ?? false),
    [needle],
  );

  const machineItems = useMemo(
    () => groups.machineItems.filter(matchesFilter),
    [groups.machineItems, matchesFilter],
  );
  const cloudItems = useMemo(
    () => groups.cloudItems.filter(matchesFilter),
    [groups.cloudItems, matchesFilter],
  );

  // Leave focus in the new dialog when Radix restores focus on menu close.
  const openingDialog = useRef(false);
  const openProjectDialog = (intent: HomeProjectAction) => {
    openingDialog.current = true;
    onOpenChange(false);
    onProjectAction(intent);
  };

  const handleOpenLocalFolder = useCallback(async () => {
    onOpenChange(false);
    try {
      const folder = await window.ade?.project?.chooseDirectory?.({ title: "Open a project folder" });
      if (!folder) return;
      const displayName = basenameCrossPlatform(folder) || folder;
      onSelect({ kind: "local-folder", id: `local-folder:${folder}`, rootPath: folder, displayName });
    } catch (error) {
      showToast({ tone: "error", title: "Couldn't open folder", message: extractError(error) });
    }
  }, [onOpenChange, onSelect]);

  const hasRemoteMachines = groups.machineItems.some((item) => !item.isLocal);
  const machineGroupLabel = webMode
    ? "Your online machines"
    : hasRemoteMachines
      ? "Your computers"
      : "This computer";

  const placeholder = homePickerPlaceholder({ webMode, hasOwnComputer });
  const triggerLabel = selected == null
    ? placeholder
    : selected.kind === "personal"
      ? "No project"
      : selected.displayName;

  const triggerGlyph = selected == null ? (
    webMode && !hasOwnComputer
      ? <GithubLogo size={14} className="shrink-0 text-muted-fg" aria-hidden />
      : <Folder size={14} className="shrink-0 text-muted-fg" aria-hidden />
  ) : selected.kind === "personal" ? (
    <ChatCircleDots size={14} className="shrink-0 text-muted-fg" aria-hidden />
  ) : selected.kind === "local-folder" ? (
    <Folder size={14} className="shrink-0 text-muted-fg" aria-hidden />
  ) : (
    <ProjectGlyph
      iconDataUrl={selected.row.iconDataUrl}
      rootPath={selected.isLocal ? selected.row.rp.rootPath : null}
      isCloud={selected.group === "cloud"}
    />
  );

  const triggerPlace = selected?.kind === "project" && selected.place ? selected.place : null;

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <button
          type="button"
          data-testid="home-project-picker-trigger"
          aria-label={`Project: ${triggerLabel}`}
          className={cn(
            "ade-home-picker-trigger inline-flex h-7 min-w-0 max-w-[230px] items-center gap-1.5 rounded-md border px-2 font-sans text-[11.5px] font-medium transition-colors",
            selected == null
              ? "border-accent/35 bg-accent/10 text-fg hover:bg-accent/15"
              : open
                ? "border-fg/[0.12] bg-fg/[0.07] text-fg"
                : "border-fg/[0.07] bg-fg/[0.03] text-fg/85 hover:bg-fg/[0.06] hover:text-fg",
          )}
        >
          {triggerGlyph}
          <span className="min-w-0 truncate">{triggerLabel}</span>
          {triggerPlace ? (
            <span className="hidden max-w-[84px] shrink-0 truncate text-[10px] font-normal text-muted-fg/70 sm:inline">
              · {triggerPlace}
            </span>
          ) : null}
          <CaretDown size={9} weight="bold" className={cn("shrink-0 opacity-60 transition-transform duration-150", open && "rotate-180")} aria-hidden />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          className={cn(POPOVER_SURFACE_CLASS, MENU_SCROLL_CLASS, "ade-home-picker w-[344px] max-w-[calc(100vw-24px)] p-1.5 font-sans text-fg/85")}
          style={{ zIndex: Z_LAYERS.popover }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!openingDialog.current) onClosed?.();
            openingDialog.current = false;
          }}
        >
          {addingRepo ? (
            <InlineGithubRepoPicker
              onBack={() => setAddingRepo(false)}
              onAdded={(project) => {
                onAddedAccountProject(project);
                onOpenChange(false);
              }}
            />
          ) : (
            <div className="flex flex-col" data-testid="home-project-picker-menu">
              {showSearch ? (
                <div className="relative px-1 pb-1 pt-0.5">
                  <MagnifyingGlass size={12} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-fg/60" aria-hidden />
                  <input
                    type="text"
                    value={filter}
                    onChange={(event) => setFilter(event.target.value)}
                    placeholder="Filter projects…"
                    aria-label="Filter projects"
                    className="h-7 w-full rounded-md border border-fg/[0.08] bg-fg/[0.04] pl-7 pr-2 text-[11.5px] text-fg outline-none placeholder:text-fg/65 focus:border-accent/50"
                  />
                </div>
              ) : null}

              <div className="ade-home-picker-list overflow-y-auto">
                {machineItems.length > 0 ? (
                  <div className="py-0.5">
                    <div className={MENU_LABEL_CLASS}>{machineGroupLabel}</div>
                    {machineItems.map((item) => {
                      const isSelected = selected?.id === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          aria-pressed={isSelected}
                          className={cn(MENU_ITEM_CLASS, "w-full text-[12px]")}
                          onClick={() => {
                            onSelect(item);
                            onOpenChange(false);
                          }}
                        >
                          <ProjectGlyph
                            iconDataUrl={item.row.iconDataUrl}
                            rootPath={item.isLocal ? item.row.rp.rootPath : null}
                          />
                          <span className="min-w-0 flex-1 truncate text-left">{item.displayName}</span>
                          {item.place ? (
                            <span className="inline-flex max-w-[125px] shrink-0 items-center gap-1.5 truncate text-[10.5px] text-muted-fg">
                              <span
                                aria-hidden
                                className={cn("h-1.5 w-1.5 shrink-0 rounded-full", item.online ? "bg-emerald-400" : "bg-muted-fg/40")}
                              />
                              <span className="truncate">{item.place}</span>
                            </span>
                          ) : null}
                          {isSelected ? <Check size={12} weight="bold" className="shrink-0 text-accent" aria-hidden /> : null}
                        </button>
                      );
                    })}
                  </div>
                ) : null}

                {cloudItems.length > 0 ? (
                  <div className="py-0.5">
                    <div className={MENU_LABEL_CLASS}>{BRAND.CLOUD_NAME}</div>
                    {cloudItems.map((item) => {
                      const isSelected = selected?.id === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          aria-pressed={isSelected}
                          className={cn(MENU_ITEM_CLASS, "w-full text-[12px]")}
                          onClick={() => {
                            onSelect(item);
                            onOpenChange(false);
                          }}
                        >
                          <ProjectGlyph iconDataUrl={item.row.iconDataUrl} rootPath={null} isCloud />
                          <span className="min-w-0 flex-1 truncate text-left">{item.displayName}</span>
                          {item.repository && item.repository !== item.displayName ? (
                            <span className="max-w-[125px] shrink-0 truncate text-[10.5px] text-muted-fg">{item.repository}</span>
                          ) : null}
                          {isSelected ? <Check size={12} weight="bold" className="shrink-0 text-accent" aria-hidden /> : null}
                        </button>
                      );
                    })}
                  </div>
                ) : null}

                {machineItems.length === 0 && cloudItems.length === 0 && totalProjects > 0 ? (
                  <div className="px-2.5 py-2 text-[11.5px] text-muted-fg">No projects match "{filter.trim()}".</div>
                ) : null}
              </div>

              {totalProjects > 0 ? <div className="my-1 h-px bg-fg/[0.07]" /> : null}

              <div className="flex flex-col py-0.5">
                <div className="ade-home-picker-actions">
                  {!webMode ? (
                    <>
                      <button
                        type="button"
                        data-testid="home-project-picker-open-folder"
                        className={cn(MENU_ITEM_CLASS, "w-full text-[12px]")}
                        onClick={() => void handleOpenLocalFolder()}
                      >
                        <FolderOpen size={16} weight="duotone" className="shrink-0 text-muted-fg" aria-hidden />
                        <span className="min-w-0 flex-1 truncate text-left">Open local folder…</span>
                      </button>
                      <button
                        type="button"
                        className={cn(MENU_ITEM_CLASS, "text-[12px]")}
                        onClick={() => openProjectDialog("project-create")}
                      >
                        <FolderPlus size={16} weight="duotone" className="shrink-0 text-muted-fg" aria-hidden />
                        <span className="truncate">New project…</span>
                      </button>
                    </>
                  ) : null}
                  <button
                    type="button"
                    data-testid="home-project-picker-add-github"
                    className={cn(MENU_ITEM_CLASS, "w-full text-[12px]")}
                    onClick={() => setAddingRepo(true)}
                  >
                    <GithubLogo size={16} weight="fill" className="shrink-0 text-muted-fg" aria-hidden />
                    <span className="min-w-0 flex-1 truncate text-left">Add GitHub repo…</span>
                  </button>
                  {!webMode ? (
                    <button
                      type="button"
                      className={cn(MENU_ITEM_CLASS, "text-[12px]")}
                      onClick={() => openProjectDialog("project-clone")}
                    >
                      <GitBranch size={16} weight="bold" className="shrink-0 text-muted-fg" aria-hidden />
                      <span className="truncate">Clone repo…</span>
                    </button>
                  ) : null}
                </div>
                {showChatWithoutProject ? (
                  <>
                    <div className="my-1 h-px bg-fg/[0.07]" />
                    <button
                      type="button"
                      aria-pressed={selected?.kind === "personal"}
                      data-testid="home-project-picker-no-project"
                      className={cn(MENU_ITEM_CLASS, "w-full text-[12px]")}
                      onClick={() => {
                        onSelect({ kind: "personal", id: "personal" });
                        onOpenChange(false);
                      }}
                    >
                      <ChatCircleDots size={14} className="shrink-0 text-muted-fg" aria-hidden />
                      <span className="min-w-0 flex-1 truncate text-left">No project</span>
                      <span className="shrink-0 text-[10.5px] text-muted-fg">Personal chat</span>
                      {selected?.kind === "personal" ? <Check size={12} weight="bold" className="shrink-0 text-accent" aria-hidden /> : null}
                    </button>
                  </>
                ) : null}
              </div>
            </div>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
