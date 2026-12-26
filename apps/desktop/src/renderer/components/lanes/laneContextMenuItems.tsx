import React from "react";
import {
  ChatCircle,
  Columns,
  Copy,
  FolderOpen,
  Gear,
  GitBranch,
  GitCommit,
  Globe,
  Link,
  Palette,
  Path,
  PushPin,
  PushPinSlash,
  ShareNetwork,
  Smiley,
  Stack,
  UsersThree,
  X,
  type Icon,
} from "@phosphor-icons/react";
import type { LaneSummary, OpenProjectBinding } from "../../../shared/types";
import type { OpenInTarget } from "../../../shared/editorTargets";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";
import { buildDeeplink } from "../../../shared/deeplinks";
import { laneDisplayName } from "../../../shared/laneDisplayName";
import { buildWebClientUrl } from "../../../shared/webClientUrl";
import { openExternalUrl } from "../../lib/openExternal";
import { linkOwnershipFor } from "../../lib/linkOwnership";
import { revealLabel } from "../../lib/platform";
import { revealLaneWorktree } from "../../lib/revealLaneWorktree";
import { Z_LAYERS } from "../ui/zLayers";
import { COLORS, SANS_FONT } from "./laneDesignTokens";
import { Banner } from "../ui/notice";
import { colorsInUse } from "./laneColorPalette";
import { LaneColorPicker } from "./LaneColorPicker";
import { showToast } from "../app/toast/toastStore";
import { laneEmojiForDisplay } from "../../../shared/laneEmoji";
import { LaneEmojiPicker } from "./LaneEmojiPicker";
import { promptDialog } from "../ui/dialog";
import { branchNameProblem } from "../../../shared/laneBranchName";
import { captureLaneSetupAnalytics } from "../../lib/laneSetupAnalytics";
import type { LaneMenuShareArgs } from "../laneShare/useLaneShareMenu";
import type { CloudLaneMenu } from "../cloudLane/useCloudLaneMenu";
import { requirePin } from "../../state/repositoryScope";
import { machineErrorText } from "../../lib/machineErrorText";
import { BRAND } from "../../../shared/brand";

export function LaneMenuGlyph({ icon: Icon }: { icon: Icon }) {
  return (
    <span
      aria-hidden
      data-menu-icon=""
      style={{ display: "inline-flex", flexShrink: 0, opacity: 0.45 }}
    >
      <Icon size={13} weight="duotone" />
    </span>
  );
}

/**
 * The lane menu's items, as data.
 *
 * Both the lane divider and the session's "Lane ▸" submenu render these
 * groups so that new actions appear in both places.
 */

export type LaneMenuAction = {
  kind: "action";
  key: string;
  label: string;
  onSelect: () => void;
  dataTour?: string;
  icon?: Icon;
  /** Shown dimmed and inert: a short reason on the right, the full one on hover. */
  disabledReason?: { short: string; detail: string };
  /** Deletes something: drawn in the danger color. */
  danger?: boolean;
};

/** A group entry that is not a row — today only the colour swatch grid. */
export type LaneMenuCustom = {
  kind: "custom";
  key: string;
  node: React.ReactNode;
};

export type LaneMenuOpenIn = {
  kind: "open-in";
  key: string;
} & OpenInTarget;

export type LaneMenuEntry = LaneMenuAction | LaneMenuCustom | LaneMenuOpenIn;

export type LaneMenuGroup = {
  key: string;
  /** Omitted for the top group, which needs no heading to be findable. */
  label?: string;
  entries: LaneMenuEntry[];
  /** Rendered as a hover submenu rather than inline rows. */
  submenu?: boolean;
  /** No divider above: continues the previous group's block (one-row groups). */
  joinPrevious?: boolean;
  icon?: Icon;
};

/** Sharing and Cloud actions can arrive after the first viewport clamp. */
export function laneMenuLayoutKey(groups: LaneMenuGroup[]): string {
  return groups.map((group) => `${group.key}:${group.entries.length}`).join(",");
}

export type LaneMenuArgs = {
  laneId: string;
  lane: LaneSummary | null;
  lanesById: Map<string, LaneSummary>;
  visibleLaneIds: string[];
  isRemoteProject: boolean;
  onClose: () => void;
  onManage: (laneId: string) => void;
  selectLane: (id: string) => void;
  onRemoveFromSplit: (laneId: string) => void;
  onCloseOtherSplits: (keepLaneId: string) => void;
  onSelectAll: () => void;
  onBatchManage: (laneIds: string[]) => void;
  onAppearanceChanged?: () => void | Promise<void>;
  onStartChatInLane?: (laneId: string) => void;
  onToggleWorkPin?: (laneId: string) => void;
  /** History's commit graph on this lane. */
  onOpenHistory?: (laneId: string) => void;
  workPinnedLaneIds?: string[];
  /** Work-sidebar pin key; foreign lanes use `machineId:laneId`. */
  workPinLaneId?: string;
  openIn?: OpenInTarget;
  /** Pin appearance/manage writes to a foreign runtime. */
  runtimePin?: OpenProjectBinding | null;
  /** Split/tab actions apply to a tab selection, not individual sessions or foreign lanes. */
  omitTabActions?: boolean;
  /** A session menu already names the session's own Pin, Open in web and Copy. */
  sessionMenu?: boolean;
  /** Only cached information and account actions are safe without a live checkout. */
  unavailable?: boolean;
  /** Lane sharing entries (`useLaneShareMenu`), already addressed to the lane's machine. */
  share?: LaneMenuShareArgs | null;
  /** The lane's DAEX Cloud computer (`useCloudLaneMenu`). While it rests, the menu holds only what works without it. */
  cloud?: CloudLaneMenu | null;
  /** Opens the lane in the Lanes tab, where the menu is not already there. */
  onOpenInLanes?: () => void;
};

/** What a lane offers while its DAEX Cloud computer is asleep or deleted. */
function restingCloudLaneEntries(cloud: CloudLaneMenu, args: {
  onManage: () => void;
  onOpenInLanes?: () => void;
}): LaneMenuAction[] {
  return [
    ...(cloud.wake ? [cloud.wake] : []),
    ...(cloud.canManage ? [{ kind: "action", key: "manage", label: "Manage lane", icon: Gear, onSelect: args.onManage } as const] : []),
    ...(args.onOpenInLanes ? [{ kind: "action", key: "open-in-lanes", label: "Open in Lanes", icon: GitBranch, onSelect: args.onOpenInLanes } as const] : []),
  ];
}

/**
 * Deliberately narrower than `prs/shared/laneBranchTargets`: the deep links
 * below only ever see a local `refs/heads/` ref, and stripping remote prefixes
 * too would silently turn `origin/x` into a branch link this lane does not own.
 */
function branchNameFromRef(ref: string | null | undefined): string {
  if (!ref) return "";
  return ref.replace(/^refs\/heads\//, "");
}

/** The repository of the lane's copy, read on the lane's machine. */
async function fetchRepoForCopy(pin: OpenProjectBinding | null): Promise<{ owner: string; name: string } | null> {
  try {
    const status = await (pin ? window.ade.github.getRemoteStatus({}, pin) : null);
    return status?.repo ?? null;
  } catch {
    return null;
  }
}

/**
 * Groups, in the order a first-time reader looks for them: what you do with the
 * lane, where you go, what you copy, how it is laid out, what it looks like,
 * and — last, because they open destructive surfaces — the manage entries.
 */
export function buildLaneMenuGroups(args: LaneMenuArgs): LaneMenuGroup[] {
  const {
    laneId,
    lane,
    lanesById,
    visibleLaneIds,
    isRemoteProject,
    onClose,
    onManage,
    selectLane,
    onRemoveFromSplit,
    onCloseOtherSplits,
    onSelectAll,
    onBatchManage,
    onAppearanceChanged,
    onStartChatInLane,
    onToggleWorkPin,
    onOpenHistory,
    workPinnedLaneIds,
    workPinLaneId,
    openIn,
    runtimePin = null,
    omitTabActions = false,
    sessionMenu = false,
    cloud = null,
    onOpenInLanes,
  } = args;

  const isInSplit = visibleLaneIds.includes(laneId);
  const splitCount = visibleLaneIds.length;
  const isPrimary = lane?.laneType === "primary";
  const deletableVisibleIds = visibleLaneIds.filter((id) => {
    const candidate = lanesById.get(id);
    return candidate && candidate.laneType !== "primary";
  });
  const branch = branchNameFromRef(lane?.branchRef);

  const groups: LaneMenuGroup[] = [];
  // Its DAEX Cloud computer rests: its own block, then the web and copy rows,
  // read from what this window has. Nothing here asks (and so wakes) the computer.
  const readOnly = Boolean(cloud?.rest || args.unavailable);
  const awakePin = readOnly ? null : runtimePin;
  // Sleeping machines have their own account actions. Keep an offline
  // checkout's main commands recognizable without enabling a live write.
  const offline = args.unavailable && !cloud?.rest && lane && !lane.archivedAt && lane.worktreeAvailable !== false
    ? { short: "Offline", detail: "Reconnect this computer to use this action." }
    : undefined;
  const showCommands = !readOnly || Boolean(offline);
  if (cloud?.rest) {
    const entries = restingCloudLaneEntries(cloud, {
      onManage: () => { onClose(); onManage(laneId); },
      ...(onOpenInLanes ? { onOpenInLanes: () => { onClose(); onOpenInLanes(); } } : {}),
    });
    if (entries.length) groups.push({ key: "cloud-rest", entries });
  }

  // ── Top group: the two things you do TO the lane, unlabelled because they
  //    are the first rows under the cursor and need no signpost.
  const top: LaneMenuAction[] = [];
  if (showCommands && lane && onStartChatInLane) {
    top.push({
      kind: "action",
      key: "start-chat",
      disabledReason: offline,
      label: "Start chat in lane",
      icon: ChatCircle,
      dataTour: "lanes.startChatInLane",
      onSelect: () => { onClose(); onStartChatInLane(laneId); },
    });
  }
  const pinId = workPinLaneId ?? laneId;
  const isWorkPinned = Boolean(workPinnedLaneIds?.includes(pinId));
  if (lane && onToggleWorkPin && !readOnly) {
    top.push({
      kind: "action",
      key: "work-pin",
      label: `${isWorkPinned ? "Unpin" : "Pin"}${sessionMenu ? " lane" : ""}`,
      icon: isWorkPinned ? PushPinSlash : PushPin,
      onSelect: () => { onClose(); onToggleWorkPin(pinId); },
    });
  }
  if (top.length) groups.push({ key: "lane", entries: top });

  // ── Go to: surfaces outside this menu that show the same lane.
  const goTo: LaneMenuEntry[] = [];
  if (showCommands && lane && onOpenInLanes && !sessionMenu) {
    goTo.push({
      kind: "action",
      key: "open-in-lanes",
      disabledReason: offline,
      label: "Open in Lanes",
      icon: GitBranch,
      onSelect: () => { onClose(); onOpenInLanes(); },
    });
  }
  if (showCommands && lane && onOpenHistory) {
    goTo.push({
      kind: "action",
      key: "commit-history",
      disabledReason: offline,
      label: "Commit history",
      icon: GitCommit,
      onSelect: () => { onClose(); onOpenHistory(laneId); },
    });
  }
  if (lane?.worktreePath && !isRemoteProject && !readOnly) {
    goTo.push({
      kind: "action",
      key: "reveal",
      label: revealLabel,
      icon: FolderOpen,
      dataTour: "lanes.manageLane",
      onSelect: () => {
        onClose();
        void revealLaneWorktree(laneId, runtimePin);
      },
    });
  }
  if (lane) {
    goTo.push({
      kind: "action",
      key: "open-web",
      label: sessionMenu ? "Open lane in web" : "Open in web",
      icon: Globe,
      onSelect: () => {
        onClose();
        void (async () => {
          const ownership = await linkOwnershipFor(runtimePin);
          openExternalUrl(buildWebClientUrl({ kind: "lane", laneId, ...(ownership ? { ownership } : {}) }));
        })();
      },
    });
  }
  if (goTo.length) groups.push({ key: "go-to", entries: goTo });

  // ── Copy: near-identical "put a string on the clipboard" rows. They are
  //    the single biggest block in the flat menu and the one nobody reads, so
  //    they collapse behind one row.
  const copy: LaneMenuEntry[] = [];
  if (lane) {
    copy.push({
      kind: "action",
      key: "copy-lane-link",
      label: `${BRAND.NAME} lane link`,
      icon: Link,
      onSelect: () => {
        onClose();
        void (async () => {
          const repo = await fetchRepoForCopy(awakePin);
          const pr = awakePin ? await window.ade.prs.getForLane(lane.id, awakePin).catch(() => null) : null;
          const ownership = await linkOwnershipFor(runtimePin);
          const url = buildDeeplink(
            {
              kind: "lane",
              laneId,
              ...(ownership ? { ownership } : {}),
              ...(repo
                ? {
                    envelope: {
                      repoOwner: repo.owner,
                      repoName: repo.name,
                      ...(branch ? { branch } : {}),
                      ...(pr?.githubPrNumber ? { prNumber: pr.githubPrNumber } : {}),
                      ...(lane.linearIssue?.identifier
                        ? { linearIssue: lane.linearIssue.identifier }
                        : {}),
                    },
                  }
                : {}),
            },
          );
          await window.ade.app.writeClipboardText(url).catch(() => {});
        })();
      },
    });
    if (branch) {
      copy.push({
        kind: "action",
        key: "copy-branch-name",
        label: "Branch name",
        icon: GitBranch,
        onSelect: () => {
          onClose();
          void copyTextToClipboard(branch).then((copied) => {
            if (!copied) showToast({ title: "Could not copy the branch name", tone: "error" });
          });
        },
      });
    }
    if (branch && !readOnly) {
      copy.push({
        kind: "action",
        key: "copy-branch-link",
        label: "Branch link (any machine)",
        icon: Link,
        onSelect: () => {
          onClose();
          void fetchRepoForCopy(runtimePin).then((repo) => {
            if (!repo) {
              // No GitHub origin — fall back to lane link as the best we can offer.
              const fallback = buildDeeplink({ kind: "lane", laneId }, { form: "ade" });
              return window.ade.app.writeClipboardText(fallback).catch(() => {});
            }
            const url = buildDeeplink({
              kind: "branch",
              repoOwner: repo.owner,
              repoName: repo.name,
              branch,
            });
            return window.ade.app.writeClipboardText(url).catch(() => {});
          });
        },
      });
    }
    if (lane.linearIssue?.url) {
      const linearUrl = lane.linearIssue.url;
      copy.push({
        kind: "action",
        key: "copy-linear-link",
        label: "Linear issue link",
        icon: Link,
        onSelect: () => {
          onClose();
          window.ade.app.writeClipboardText(linearUrl).catch(() => {});
        },
      });
    }
  }
  if (lane?.worktreePath) {
    // A remote project has no local path to reveal, so the path is only ever
    // copyable there — same action, filed where copies live.
    copy.push({
      kind: "action",
      key: "copy-path",
      label: isRemoteProject ? "Remote path" : "Path",
      icon: Path,
      ...(isRemoteProject ? { dataTour: "lanes.manageLane" } : {}),
      onSelect: () => {
        onClose();
        window.ade.app.writeClipboardText(lane.worktreePath!).catch(() => {});
      },
    });
  }
  if (copy.length) groups.push({ key: "copy", label: sessionMenu ? "Copy lane details" : "Copy", entries: copy, submenu: true, icon: Copy });
  const manageLane: LaneMenuAction | null = lane && !isPrimary ? {
    kind: "action",
    key: "manage",
    label: "Manage lane",
    icon: Gear,
    disabledReason: offline,
    // Manage stays on the surface that opened it.
    onSelect: () => { onClose(); onManage(laneId); },
  } : null;
  if (readOnly) {
    if (offline && manageLane) groups.push({ key: "manage", entries: [manageLane] });
    if (cloud?.life.length) groups.push({ key: "cloud-life", entries: cloud.life });
    return groups;
  }

  // ── Share: only where the caller passes the lane's share entries.
  const share = args.share;
  if (share && lane) {
    const shareEntries: LaneMenuEntry[] = [
      {
        kind: "action",
        key: "share-lane",
        label: "Share lane…",
        icon: ShareNetwork,
        onSelect: () => { onClose(); share.onShare(); },
      },
    ];
    if (share.liveCount > 0) {
      shareEntries.push(
        { kind: "action", key: "manage-sharing", label: "Manage sharing…", icon: UsersThree, onSelect: () => { onClose(); share.onManage(); } },
        { kind: "action", key: "stop-sharing", label: "Stop sharing with all", icon: X, onSelect: () => { onClose(); share.onStopAll(); } },
      );
    }
    groups.push({
      key: "share", label: "Share", icon: ShareNetwork, submenu: true,
      joinPrevious: copy.length > 0, entries: shareEntries,
    });
  }

  if (lane && openIn) {
    groups.push({
      key: "open-in",
      joinPrevious: copy.length > 0,
      entries: [{ kind: "open-in", key: "open-in-editor", ...openIn }],
    });
  }

  if (lane) {
    groups.push({
      key: "color",
      label: "Color",
      icon: Palette,
      submenu: true,
      joinPrevious: copy.length > 0 || Boolean(openIn),
      entries: [{
        kind: "custom",
        key: "swatches",
        node: (
          <ColorSwatchRow
            ctxLane={lane}
            lanesById={lanesById}
            onChanged={onAppearanceChanged}
            runtimePin={runtimePin}
          />
        ),
      }],
    });
    groups.push({
      key: "emoji",
      joinPrevious: true,
      entries: [{
        kind: "custom",
        key: "picker",
        node: (
          <LaneEmojiRow
            lane={lane}
            runtimePin={runtimePin}
            onChanged={onAppearanceChanged}
          />
        ),
      }],
    });
  }

  // ── Tabs: everything about which lanes are on screen.
  if (!omitTabActions) {
    const tabs: LaneMenuEntry[] = [];
    if (!isInSplit) {
      tabs.push({
        kind: "action",
        key: "open-split",
        label: "Open in split",
        icon: Columns,
        onSelect: () => { onClose(); selectLane(laneId); },
      });
    }
    if (isInSplit && splitCount > 1 && !isPrimary) {
      tabs.push({
        kind: "action",
        key: "remove-split",
        label: "Remove from split",
        icon: X,
        onSelect: () => { onClose(); onRemoveFromSplit(laneId); },
      });
    }
    if (isInSplit && splitCount > 1) {
      tabs.push({
        kind: "action",
        key: "close-other-tabs",
        label: "Close other tabs",
        icon: X,
        onSelect: () => { onClose(); onCloseOtherSplits(laneId); },
      });
    }
    tabs.push({
      kind: "action",
      key: "select-all",
      label: "Select all lanes",
      icon: Stack,
      onSelect: () => { onClose(); onSelectAll(); },
    });
    groups.push({
      key: "tabs",
      // Only worth a heading when it says something the rows do not.
      ...(splitCount > 1 ? { label: `${splitCount} tabs open` } : {}),
      entries: tabs,
    });
  }

  // ── Manage: last, because Manage lane and its batch form open a surface
  // that can delete (Rename branch only renames).
  const manage: LaneMenuEntry[] = [];
  if (lane && !isPrimary && lane.laneType === "worktree") {
    manage.push({
      kind: "action",
      key: "rename-branch",
      label: "Rename branch…",
      icon: GitBranch,
      onSelect: () => {
        onClose();
        void renameLaneBranch(lane, runtimePin, onAppearanceChanged);
      },
    });
  }
  if (manageLane) manage.push(manageLane);
  if (deletableVisibleIds.length > 1) {
    manage.push({
      kind: "action",
      key: "batch-manage",
      label: `Manage ${deletableVisibleIds.length} open lanes…`,
      icon: Gear,
      onSelect: () => { onClose(); onBatchManage(deletableVisibleIds); },
    });
  }
  if (manage.length) {
    // Continues the tab actions' block: two one-row groups read as one.
    groups.push({ key: "manage", joinPrevious: groups[groups.length - 1]?.key === "tabs" && !groups[groups.length - 1]?.label, entries: manage });
  }

  if (lane && !isPrimary && cloud?.life.length) groups.push({ key: "cloud-life", entries: cloud.life });
  return groups;
}

/**
 * Rename branch: asks the lane's machine first whether the branch may be
 * renamed (never pushed, no upstream, no PR) and says why not when it can't.
 */
async function renameLaneBranch(
  lane: LaneSummary,
  runtimePin: OpenProjectBinding | null,
  onRenamed?: () => void | Promise<void>,
): Promise<void> {
  try {
    const check = await window.ade.lanes.renameBranch({ laneId: lane.id, dryRun: true }, requirePin(runtimePin, "No computer with this lane is online."));
    if (check.blocked) {
      showToast({ title: `Can't rename ${check.branchRef}`, message: check.blocked, tone: "warning" });
      return;
    }
    const current = check.branchRef;
    const next = (await promptDialog({
      title: "Rename branch",
      message: <>The lane <b>{laneDisplayName(lane)}</b> keeps its name. Only its branch changes.</>,
      defaultValue: current,
      confirmLabel: "Rename",
      validate: (value) => (value.trim() === current ? null : branchNameProblem(value)),
    }))?.trim();
    if (!next || next === current) return;
    let result: Awaited<ReturnType<typeof window.ade.lanes.renameBranch>>;
    try {
      result = await window.ade.lanes.renameBranch({ laneId: lane.id, branchName: next }, requirePin(runtimePin, "No computer with this lane is online."));
    } catch (error) {
      captureLaneSetupAnalytics({ action: "branch_renamed", outcome: "failed" });
      throw error;
    }
    if (result.blocked) {
      showToast({ title: `Can't rename ${result.branchRef}`, message: result.blocked, tone: "warning" });
      return;
    }
    captureLaneSetupAnalytics({ action: "branch_renamed", outcome: "completed" });
    await onRenamed?.();
  } catch (error) {
    showToast({ title: "Couldn't rename the branch", message: machineErrorText(error), tone: "error" });
  }
}

export const laneMenuHeaderStyle: React.CSSProperties = {
  padding: "5px 12px 3px",
  fontSize: 10.5,
  fontFamily: SANS_FONT,
  fontWeight: 500,
  color: COLORS.textDim,
  whiteSpace: "nowrap",
};

export function ColorSwatchRow({
  ctxLane,
  lanesById,
  onChanged,
  runtimePin = null,
}: {
  ctxLane: LaneSummary;
  lanesById: Map<string, LaneSummary>;
  onChanged?: () => void | Promise<void>;
  runtimePin?: OpenProjectBinding | null;
}) {
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const lanesArray = React.useMemo(() => Array.from(lanesById.values()), [lanesById]);
  const used = React.useMemo(() => colorsInUse(lanesArray, ctxLane.id), [lanesArray, ctxLane.id]);
  const owners = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const lane of lanesArray) {
      if (lane.archivedAt || lane.id === ctxLane.id || !lane.color) continue;
      map.set(lane.color.toLowerCase(), laneDisplayName(lane));
    }
    return map;
  }, [lanesArray, ctxLane.id]);
  const apply = async (next: string) => {
    setError(null);
    setBusy(true);
    try {
      await window.ade.lanes.updateAppearance({ laneId: ctxLane.id, color: next }, requirePin(runtimePin, "No computer with this lane is online."));
      await onChanged?.();
    } catch (err) {
      setError(machineErrorText(err) || "Failed to set color");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ padding: "4px 12px 8px", display: "flex", flexDirection: "column", gap: 6 }}>
      <LaneColorPicker
        value={ctxLane.color}
        onChange={(next) => { if (!busy) void apply(next); }}
        usedColors={used}
        usedColorOwners={owners}
        swatchSize={18}
        maxPerRow={7}
      />
      {error ? (
        <Banner
          layout="inline"
          style={{ marginTop: 4 }}
          model={{
            id: "lane-menu-color-error",
            tone: "error",
            title: error,
            report: { surface: "lane_context_menu_color" },
            dismiss: { onDismiss: () => setError(null) },
          }}
        />
      ) : null}
    </div>
  );
}


function LaneEmojiRow({
  lane,
  runtimePin,
  onChanged,
}: {
  lane: LaneSummary;
  runtimePin: OpenProjectBinding | null;
  onChanged?: () => void | Promise<void>;
}) {
  const [busy, setBusy] = React.useState(false);

  const apply = async (next: string | null) => {
    setBusy(true);
    try {
      await window.ade.lanes.updateAppearance({ laneId: lane.id, emoji: next }, requirePin(runtimePin, "No computer with this lane is online."));
      await onChanged?.();
    } catch (err) {
      showToast({
        title: "Could not set the lane emoji",
        message: machineErrorText(err) || "Failed to set emoji",
        tone: "error",
      });
    } finally {
      setBusy(false);
    }
  };

  const laneEmoji = laneEmojiForDisplay(lane.emoji, lane.icon);
  // A normal menu row (icon, label, current value), so emoji reads like the
  // Color and Copy rows beside it rather than a boxed control.
  return (
    <LaneEmojiPicker
      value={laneEmoji}
      onChange={(next) => { void apply(next); }}
      disabled={busy}
      overlayLayer={Z_LAYERS.contextMenu}
      label="Lane emoji"
      trigger={(
        <button
          type="button"
          role="menuitem"
          disabled={busy}
          className="flex w-full items-center gap-2 whitespace-nowrap px-3 py-1.5 text-left text-[12px] text-fg transition-colors hover:bg-fg/[0.06] disabled:opacity-50"
          style={{ fontFamily: SANS_FONT }}
        >
          <LaneMenuGlyph icon={Smiley} />
          <span className="flex-1">Emoji</span>
          <span className={laneEmoji ? "text-[13px] leading-none" : "text-[11px] text-muted-fg"}>{laneEmoji ?? "None"}</span>
        </button>
      )}
    />
  );
}
