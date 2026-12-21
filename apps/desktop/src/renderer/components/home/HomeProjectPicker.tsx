import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  CaretDown,
  ChatCircleDots,
  Check,
  Folder,
  FolderPlus,
  MagnifyingGlass,
  Plus,
} from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { isImeComposing } from "../../lib/imeComposition";
import { localComputerNoun } from "../../lib/projectActions";
import { CloudMark } from "../remoteTargets/cloudBrand";
import { cn } from "../ui/cn";
import { MENU_ITEM_CLASS, MENU_LABEL_CLASS, MENU_SCROLL_CLASS, POPOVER_SURFACE_CLASS } from "../ui/paneMenuTokens";
import { Z_LAYERS } from "../ui/zLayers";
import { HOME_SHELF_TRIGGER_CLASS } from "./homeShelfStyles";
import {
  DEFAULT_HOME_NEW_PROJECT_SELECTION,
  HOME_PROJECTLESS_CHAT_LABEL,
  homePickerPlaceholder,
  homePickLabel,
  type HomePickerProjectItem,
  type HomePickerSelection,
  type HomeProjectPickerGroups,
} from "./homeProjectPickerModel";
import { ProjectGlyph } from "../projects/ProjectGlyph";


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
      className="flex h-8 w-full min-w-0 items-center justify-start gap-2 rounded-md px-2 text-[12px] text-muted-fg transition-colors hover:bg-fg/[0.06] hover:text-fg focus-visible:bg-fg/[0.06] focus-visible:text-fg focus-visible:outline-none"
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
  onOpenTarget,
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
  onOpenTarget?: (selection: HomePickerSelection) => void;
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

  const hasRemoteMachines = groups.machineItems.some((item) => !item.isLocal);
  const hasOfflineItems = groups.allProjectItems.some((item) => !item.online);
  // One group needs no heading, and a row needs no "This computer" when every row says it.
  const showGroupLabels = groups.cloudItems.length > 0 && groups.machineItems.length > 0;
  const showPlaces = hasRemoteMachines || webMode;
  const hasPlaceColumn = showPlaces || groups.cloudItems.length > 0 || hasOfflineItems;
  const machineGroupLabel = webMode
    ? "Your online computers"
    : hasRemoteMachines
      ? "Your computers"
      : "This computer";

  const placeholder = homePickerPlaceholder({ webMode, hasOwnComputer });
  const triggerLabel = selected == null
    ? placeholder
    : selected.kind === "personal"
      ? HOME_PROJECTLESS_CHAT_LABEL
      : selected.kind === "new"
        ? (selected.name.trim() || "New project")
        : selected.displayName;

  const triggerGlyph = selected == null ? (
    <Folder size={14} className="shrink-0 text-muted-fg" aria-hidden />
  ) : selected.kind === "personal" ? (
    <ChatCircleDots size={14} className="shrink-0 text-muted-fg" aria-hidden />
  ) : selected.kind === "new" ? (
    <FolderPlus size={14} className="shrink-0 text-muted-fg" aria-hidden />
  ) : selected.kind === "local-folder" ? (
    <Folder size={14} className="shrink-0 text-muted-fg" aria-hidden />
  ) : (
    <ProjectGlyph
      iconDataUrl={selected.row.iconDataUrl}
      rootPath={selected.isLocal ? selected.row.rp.rootPath : null}
    />
  );

  const newDestinationSummary = selected?.kind === "new"
    ? selected.publishToGithub
      ? `${selected.visibility === "public" ? "Public" : "Private"} on GitHub${selected.owner ? ` - @${selected.owner}` : ""}`
      : selected.keepLocalOnly
        ? `Only on this ${localComputerNoun()}`
        : `Synced privately across your ${BRAND.NAME} devices`
    : null;

  const projectRow = (item: HomePickerProjectItem) => {
    const isSelected = item.id === selected?.id;
    const cloud = item.group === "cloud";
    const detail = item.repository || item.row.rp.rootPath;
    const canOpen = item.online && onOpenTarget != null;
    const placeLabel = !item.online
      ? "Offline"
      : cloud
        ? BRAND.CLOUD_NAME
        : showPlaces && item.place
          ? item.place
          : null;
    return (
      <div
        key={item.id}
        className={cn(
          "group/row relative flex items-center rounded-md transition-colors",
          item.online && "hover:bg-fg/[0.06]",
        )}
      >
        <button
          type="button"
          data-project-result=""
          disabled={!item.online}
          aria-pressed={isSelected}
          title={detail}
          className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md pl-2 pr-[46px] text-[12px] text-fg/85 focus-visible:bg-fg/[0.06] focus-visible:outline-none disabled:cursor-default disabled:opacity-45"
          onClick={() => {
            onSelect(item);
            onOpenChange(false);
          }}
        >
          <ProjectGlyph iconDataUrl={item.row.iconDataUrl} rootPath={item.isLocal ? item.row.rp.rootPath : null} />
          <span className="min-w-0 flex-1 truncate text-left">{item.displayName}</span>
          {hasPlaceColumn ? (
            <span className="flex w-[94px] shrink-0 items-center justify-start gap-1 text-left text-[11px] text-muted-fg/70">
              {cloud ? <CloudMark size={12} brand /> : null}
              {placeLabel ? <span className="truncate">{placeLabel}</span> : null}
            </span>
          ) : null}
        </button>
        <div className="pointer-events-none absolute right-2 top-1/2 flex w-[34px] -translate-y-1/2 items-center justify-end">
          {isSelected ? (
            <Check
              size={12}
              weight="bold"
              aria-hidden
              className={cn("shrink-0 text-fg/80", canOpen && "group-hover/row:hidden group-focus-within/row:hidden")}
            />
          ) : null}
          {canOpen ? (
            <button
              type="button"
              aria-label={`Open ${item.displayName}`}
              title={`Open ${item.displayName}`}
              className="pointer-events-auto hidden text-[11px] font-medium text-muted-fg transition-colors hover:text-fg focus-visible:inline-flex focus-visible:text-fg focus-visible:outline-none group-hover/row:inline-flex group-focus-within/row:inline-flex"
              onClick={() => {
                onOpenChange(false);
                onOpenTarget(item);
              }}
            >
              Open
            </button>
          ) : null}
        </div>
      </div>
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
          className={cn(HOME_SHELF_TRIGGER_CLASS, "max-w-[220px]", selected == null && "text-fg/85")}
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
          className={cn(POPOVER_SURFACE_CLASS, "flex w-[340px] max-w-[calc(100vw-24px)] flex-col overflow-hidden p-1 font-sans text-fg/85")}
          style={{ zIndex: Z_LAYERS.popover, maxHeight: "min(360px, calc(var(--radix-popover-content-available-height) - 12px))" }}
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

            <div className={cn(MENU_SCROLL_CLASS, "flex-1 overflow-y-auto")}>
              {!needle ? (
                <div className="py-0.5">
                  <button
                    type="button"
                    aria-pressed={selected?.kind === "new"}
                    data-testid="home-project-picker-new-project"
                    className={cn(MENU_ITEM_CLASS, "w-full text-[12px]")}
                    onClick={() => {
                      if (selected?.kind !== "new") {
                        onSelect(DEFAULT_HOME_NEW_PROJECT_SELECTION);
                      }
                      onOpenChange(false);
                    }}
                  >
                    <FolderPlus size={14} className="shrink-0 text-muted-fg" aria-hidden />
                    <span className="min-w-0 flex-1 truncate text-left">New project</span>
                    <Check size={12} weight="bold" aria-hidden className={cn("shrink-0 text-fg/80", selected?.kind === "new" ? "visible" : "invisible")} />
                  </button>
                  {selected?.kind === "new" ? (
                    <div className="kit-panel mx-1 my-1 flex flex-col gap-1.5 p-2">
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] font-medium text-muted-fg">Project name</span>
                        <input
                          type="text"
                          value={selected.name}
                          onChange={(event) => onSelect({ ...selected, name: event.target.value })}
                          placeholder="Name automatically"
                          aria-label="Project name"
                          className="kit-input w-full"
                          data-size="sm"
                        />
                      </label>
                      {newDestinationSummary ? (
                        <div className="text-[11px] leading-snug text-muted-fg">{newDestinationSummary}</div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* A folder picked before it was a saved project stays listed, so it never vanishes. */}
              {selected?.kind === "local-folder" && !needle ? (
                <div className="py-0.5">
                  <div className="group/row relative flex items-center rounded-md transition-colors hover:bg-fg/[0.06]">
                    <button
                      type="button"
                      data-project-result=""
                      aria-pressed
                      title={selected.rootPath}
                      className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md pl-2 pr-[46px] text-[12px] text-fg/85 focus-visible:bg-fg/[0.06] focus-visible:outline-none"
                      onClick={() => onOpenChange(false)}
                    >
                      <Folder size={14} className="shrink-0 text-muted-fg" aria-hidden />
                      <span className="min-w-0 flex-1 truncate text-left">{selected.displayName}</span>
                      {hasPlaceColumn ? (
                        <span className="flex w-[94px] shrink-0 items-center justify-start text-left text-[11px] text-muted-fg/70">
                          <span className="truncate">This computer</span>
                        </span>
                      ) : null}
                    </button>
                    <div className="pointer-events-none absolute right-2 top-1/2 flex w-[34px] -translate-y-1/2 items-center justify-end">
                      <Check
                        size={12}
                        weight="bold"
                        aria-hidden
                        className={cn("shrink-0 text-fg/80", onOpenTarget && "group-hover/row:hidden group-focus-within/row:hidden")}
                      />
                      {onOpenTarget ? (
                        <button
                          type="button"
                          aria-label={`Open ${selected.displayName}`}
                          title={`Open ${selected.displayName}`}
                          className="pointer-events-auto hidden text-[11px] font-medium text-muted-fg transition-colors hover:text-fg focus-visible:inline-flex focus-visible:text-fg focus-visible:outline-none group-hover/row:inline-flex group-focus-within/row:inline-flex"
                          onClick={() => {
                            onOpenChange(false);
                            onOpenTarget(selected);
                          }}
                        >
                          Open
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>
              ) : null}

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

              {totalProjects === 0 && !showChatWithoutProject && selected?.kind !== "local-folder" && selected?.kind !== "new" ? (
                <div className="flex items-start gap-2 px-2.5 py-2 text-[11.5px] leading-snug text-muted-fg" data-testid="home-project-picker-empty">
                  <Folder size={14} className="mt-px shrink-0" aria-hidden />
                  <span>Start a new project or open one.</span>
                </div>
              ) : null}

              {showChatWithoutProject && !needle ? (
                <button
                  type="button"
                  aria-pressed={selected?.kind === "personal"}
                  data-testid="home-project-picker-no-project"
                  title="Start a chat that isn't tied to a project"
                  className={cn(MENU_ITEM_CLASS, "w-full text-[12px]")}
                  onClick={() => {
                    onSelect({ kind: "personal", id: "personal" });
                    onOpenChange(false);
                  }}
                >
                  <ChatCircleDots size={14} className="shrink-0 text-muted-fg" aria-hidden />
                  <span className="min-w-0 flex-1 truncate text-left">{HOME_PROJECTLESS_CHAT_LABEL}</span>
                  <Check size={12} weight="bold" aria-hidden className={cn("shrink-0 text-fg/80", selected?.kind === "personal" ? "visible" : "invisible")} />
                </button>
              ) : null}
            </div>

            {/* One way to add: the Add project dialog has New project and Open project. */}
            <div className="mt-1 shrink-0 border-t border-fg/[0.06] pt-1">
              <AddAction
                testId="home-project-picker-add-project"
                icon={<Plus size={13} weight="bold" aria-hidden className="shrink-0" />}
                label="Add project"
                onClick={() => openProjectDialog("project-add")}
              />
            </div>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
