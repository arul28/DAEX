import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  CaretDown,
  ChatCircleDots,
  Check,
  Folder,
  FolderOpen,
  FolderPlus,
  GithubLogo,
  MagnifyingGlass,
} from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { basenameCrossPlatform } from "../../../shared/pathDisplay";
import { isImeComposing } from "../../lib/imeComposition";
import { extractError } from "../../lib/format";
import { getProjectIconFromCache, setProjectIconCache } from "../../lib/projectIconCache";
import { showToast } from "../app/toast/toastStore";
import { CloudMark } from "../remoteTargets/cloudBrand";
import { cn } from "../ui/cn";
import { MENU_ITEM_CLASS, MENU_LABEL_CLASS, MENU_SCROLL_CLASS, POPOVER_SURFACE_CLASS } from "../ui/paneMenuTokens";
import { Z_LAYERS } from "../ui/zLayers";
import {
  homePickerPlaceholder,
  homePickLabel,
  type HomePickerProjectItem,
  type HomePickerSelection,
  type HomeProjectPickerGroups,
} from "./homeProjectPickerModel";

function ProjectGlyph({
  iconDataUrl,
  rootPath,
}: {
  iconDataUrl: string | null;
  rootPath: string | null;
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
  return src ? (
    <img src={src} alt="" aria-hidden draggable={false} className="h-3.5 w-3.5 shrink-0 rounded-[3px] object-contain" />
  ) : (
    <Folder size={14} aria-hidden className="shrink-0 text-muted-fg" />
  );
}

// Keep the current result in the native tab order. Enter/Space activate a
// focused button, and Escape is handled by the enclosing Radix popover.
function navigateProjects(event: KeyboardEvent<HTMLDivElement>) {
  if (isImeComposing(event)) return;
  const input = event.currentTarget.querySelector("input");
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
  if (!buttons.length) return;
  const index = buttons.findIndex((button) => button === event.target);
  if (event.key === "Enter" && event.target === input) {
    event.preventDefault();
    buttons.find((button) => button.hasAttribute("data-project-result"))?.click();
    return;
  }
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  const next = index + (event.key === "ArrowDown" ? 1 : -1);
  if (next === -1 && input) input.focus();
  else buttons[next < 0 ? buttons.length - 1 : next % buttons.length]?.focus();
}

function AddAction({
  icon,
  label,
  onClick,
  testId,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  testId?: string;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      className="flex h-8 min-w-0 items-center justify-center gap-1.5 rounded-md px-1.5 text-[11.5px] text-muted-fg transition-colors hover:bg-fg/[0.06] hover:text-fg focus-visible:bg-fg/[0.06] focus-visible:text-fg focus-visible:outline-none"
      onClick={onClick}
    >
      {icon}
      <span className="max-w-full truncate">{label}</span>
    </button>
  );
}

export type HomeProjectAction = "project-create" | "project-add";

export function HomeProjectPicker({
  open,
  onOpenChange,
  groups,
  selected,
  onSelect,
  webMode,
  hasOwnComputer,
  showChatWithoutProject,
  onProjectAction,
  onClosed,
  disabled,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: HomeProjectPickerGroups;
  selected: HomePickerSelection | null;
  onSelect: (selection: HomePickerSelection) => void;
  webMode: boolean;
  hasOwnComputer: boolean;
  showChatWithoutProject: boolean;
  onProjectAction: (intent: HomeProjectAction) => void;
  onClosed?: () => void;
  disabled?: boolean;
}) {
  const [filter, setFilter] = useState("");

  // Reset the filter when the menu closes.
  useEffect(() => {
    if (!open) setFilter("");
  }, [open]);

  const totalProjects = groups.allProjectItems.length;
  const showSearch = totalProjects > 0;
  const needle = filter.trim().toLowerCase();

  const matchesFilter = useCallback(
    (item: HomePickerProjectItem) =>
      !needle
      || item.displayName.toLowerCase().includes(needle)
      || (item.repository?.toLowerCase().includes(needle) ?? false)
      || item.row.rp.rootPath.toLowerCase().includes(needle)
      || item.picks.some((pick) => homePickLabel(pick).toLowerCase().includes(needle)),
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
  // One group needs no heading, and a row needs no "This computer" when every row says it.
  const showGroupLabels = groups.cloudItems.length > 0 && groups.machineItems.length > 0;
  const showPlaces = hasRemoteMachines || webMode;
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
    />
  );

  const projectRow = (item: HomePickerProjectItem) => {
    const isSelected = item.id === selected?.id;
    const cloud = item.group === "cloud";
    const detail = item.repository || item.row.rp.rootPath;
    return (
      <button
        key={item.id}
        type="button"
        data-project-result=""
        disabled={!item.online}
        aria-pressed={isSelected}
        title={detail}
        className={cn(MENU_ITEM_CLASS, "w-full text-[12px]")}
        onClick={() => {
          onSelect(item);
          onOpenChange(false);
        }}
      >
        <ProjectGlyph iconDataUrl={item.row.iconDataUrl} rootPath={item.isLocal ? item.row.rp.rootPath : null} />
        <span className="min-w-0 flex-1 truncate text-left">{item.displayName}</span>
        <span className="flex max-w-[45%] shrink-0 items-center gap-1.5 text-[11px] text-muted-fg/70">
          {cloud ? <CloudMark size={12} brand /> : null}
          {!item.online ? <span>Offline</span> : showPlaces && !cloud && item.place ? <span className="truncate">{item.place}</span> : null}
        </span>
        <Check size={12} weight="bold" aria-hidden className={cn("shrink-0 text-fg/80", isSelected ? "visible" : "invisible")} />
      </button>
    );
  };

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <button
          type="button"
          disabled={disabled}
          data-testid="home-project-picker-trigger"
          aria-label={`Project: ${triggerLabel}`}
          data-open={open ? "true" : "false"}
          className={cn(
            "ade-lane-trigger inline-flex h-7 min-w-0 max-w-[220px] shrink items-center gap-1.5 rounded-md border-0 bg-transparent px-2 font-sans text-[11px] font-medium transition-colors duration-100",
            "hover:bg-fg/[0.06] hover:text-fg/85 data-[open=true]:bg-fg/[0.06] data-[open=true]:text-fg/85",
            selected == null ? "text-fg/85" : "text-muted-fg/75",
          )}
        >
          {triggerGlyph}
          <span className="min-w-0 truncate">{triggerLabel}</span>
          <CaretDown size={9} weight="bold" className={cn("shrink-0 opacity-60 transition-transform duration-150", open && "rotate-180")} aria-hidden />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="bottom"
          align="start"
          sideOffset={6}
          // Always under the trigger, shrunk to the room there: flipped up, it
          // covered the greeting and the tab bar. Only the project list scrolls.
          avoidCollisions={false}
          collisionPadding={12}
          className={cn(POPOVER_SURFACE_CLASS, "flex w-[320px] max-w-[calc(100vw-24px)] flex-col overflow-hidden p-1 font-sans text-fg/85")}
          style={{ zIndex: Z_LAYERS.popover, maxHeight: "min(420px, var(--radix-popover-content-available-height))" }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!openingDialog.current) onClosed?.();
            openingDialog.current = false;
          }}
        >
          <div className="flex min-h-0 flex-1 flex-col" data-testid="home-project-picker-menu" onKeyDown={navigateProjects}>
            {showSearch ? (
              <div className="relative mb-1 shrink-0 border-b border-fg/[0.06] px-1 pb-1">
                <MagnifyingGlass size={12} className="pointer-events-none absolute left-3 top-[calc(50%-2px)] -translate-y-1/2 text-muted-fg/60" aria-hidden />
                <input
                  type="text"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder="Search projects"
                  aria-label="Search projects"
                  className="h-7 w-full rounded-md bg-transparent pl-6 pr-2 text-[12px] text-fg outline-none placeholder:text-muted-fg/60"
                />
              </div>
            ) : null}

            <div className={cn(MENU_SCROLL_CLASS, "min-h-[64px] flex-1 overflow-y-auto")}>
              {machineItems.length > 0 ? (
                <div className="py-0.5">
                  {showGroupLabels ? <div className={MENU_LABEL_CLASS}>{machineGroupLabel}</div> : null}
                  {machineItems.map(projectRow)}
                </div>
              ) : null}

              {cloudItems.length > 0 ? (
                <div className="py-0.5">
                  {showGroupLabels ? <div className={MENU_LABEL_CLASS}>{BRAND.CLOUD_NAME}</div> : null}
                  {cloudItems.map(projectRow)}
                </div>
              ) : null}

              {machineItems.length === 0 && cloudItems.length === 0 && totalProjects > 0 ? (
                <div className="px-2.5 py-2 text-[11.5px] text-muted-fg">No projects match "{filter.trim()}".</div>
              ) : null}

              {showChatWithoutProject && !needle ? (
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
                  <Check size={12} weight="bold" aria-hidden className={cn("shrink-0 text-fg/80", selected?.kind === "personal" ? "visible" : "invisible")} />
                </button>
              ) : null}
            </div>

            {/* Adding a project: one row of buttons, not a second list. */}
            <div className="mt-1 grid shrink-0 auto-cols-fr grid-flow-col gap-0.5 border-t border-fg/[0.06] pt-1">
              {!webMode ? (
                <AddAction
                  testId="home-project-picker-open-folder"
                  icon={<FolderOpen size={14} aria-hidden className="shrink-0" />}
                  label="Open folder"
                  onClick={() => void handleOpenLocalFolder()}
                />
              ) : null}
              {!webMode ? (
                <AddAction
                  icon={<FolderPlus size={14} aria-hidden className="shrink-0" />}
                  label="New project"
                  onClick={() => openProjectDialog("project-create")}
                />
              ) : null}
              <AddAction
                testId="home-project-picker-add-github"
                icon={<GithubLogo size={14} aria-hidden className="shrink-0" />}
                label="From GitHub"
                onClick={() => openProjectDialog("project-add")}
              />
            </div>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
