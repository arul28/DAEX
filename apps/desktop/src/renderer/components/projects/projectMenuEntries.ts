import { Copy, DownloadSimple, FolderSimpleDashed, ImageSquare, PencilSimple, PushPin, PushPinSlash, Textbox } from "@phosphor-icons/react";

import { readAccountProjectList, thisMachineKeyNow } from "../../state/accountProjectListStore";
import { remoteTargetMachineKeyNow } from "../../state/projectMachines";
import type { AccountProjectView } from "../../../shared/accountProject";
import { sameMachineKey } from "../../../shared/machineAddress";
import { projectRecordScope } from "../../../shared/projectRecord";
import { resolveOpenInTarget } from "../../../shared/editorTargets";
import type { OpenProjectBinding } from "../../../shared/types";
import type { ContextMenuEntry } from "../ui/ContextMenu";
import type { CloneLocallyTarget } from "./CloneLocallyDialog";
import type { ProjectIconDialogTarget } from "./ProjectIconDialog";
import { isMacPlatform } from "../../lib/platform";
import { runActionChunkImport } from "../../lib/actionChunkImport";
import { arePathsEqual } from "../../lib/pathUtils";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { BRAND } from "../../../shared/brand";
import { isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { ACCOUNT_NO_COPY_TARGET_ID } from "../app/projectTabGrouping";

/** A project as both right-click menus (the tab and the start page) see it. */
export type ProjectMenuProject = {
  rootPath: string;
  displayName: string;
  binding: OpenProjectBinding | null;
  /** False when this machine's checkout is missing on disk. */
  available: boolean;
  /** Null when the project is not in the recents list. */
  pinned: boolean | null;
  /** The host's latest icon, for a project on another machine. */
  hostIconDataUrl: string | null;
  /** Set when the project has no checkout here and a git origin to clone. */
  cloneTarget: CloneLocallyTarget | null;
  /** The name the project shows (its display name), when it differs from `displayName`. */
  shownName?: string | null;
  /** The copy's git origin: a project with one has an account-wide name. */
  gitOriginUrl?: string | null;
  /** The account project this is, when the surface knows it; null when it is none. Left out, it is looked up. */
  accountProjectId?: string | null;
};

/**
 * The account project a menu is about. A surface that knows its id decides.
 * Else the repository's address, under any name it had, decides before a
 * folder does: a folder can hold another repository now than the account
 * lists there. Only a project with no address is found by computer and path.
 */
function menuAccountProject(project: ProjectMenuProject): AccountProjectView | undefined {
  const { projects } = readAccountProjectList();
  if (project.accountProjectId !== undefined) return projects.find((row) => row.id === project.accountProjectId);
  const remote = project.binding?.kind === "remote" ? project.binding : null;
  const byId = remote ? projects.find((row) => row.id === remote.projectId) : undefined;
  if (byId) return byId;
  const scope = projectRecordScope(project.gitOriginUrl ?? project.binding?.gitOriginUrl ?? null);
  if (scope) return projects.find((row) => row.repoKey === scope) ?? projects.find((row) => row.aliases.includes(scope));
  const machineKey = remote ? remoteTargetMachineKeyNow(remote.targetId) : thisMachineKeyNow();
  if (!machineKey) return undefined;
  return projects.find((row) => row.copies.some((copy) =>
    sameMachineKey(copy.machineKey, machineKey) && arePathsEqual(copy.rootPath, project.rootPath)));
}

/** True for a project that this row or tab shows with no folder: on DAEX Cloud, or on no computer at all. */
function hasNoFolder(binding: OpenProjectBinding | null): boolean {
  return binding?.kind === "remote" && (isAdeCloudBinding(binding) || binding.targetId === ACCOUNT_NO_COPY_TARGET_ID);
}

function folderNameOf(rootPath: string): string {
  return rootPath.split(/[\\/]/u).filter(Boolean).pop() ?? rootPath;
}

/**
 * Why Rename folder… and Move project… can't run for this copy, or null when
 * they can. Both run in this computer's main process on a folder it has, and
 * the engine uses macOS's copy, drive and open-file tools (ditto, diskutil,
 * lsof), so a copy on another computer, or a computer that isn't a Mac, says
 * so instead of sending the call anywhere.
 */
export function projectFolderActionBlock(project: Pick<ProjectMenuProject, "binding" | "available">): string | null {
  const remote = project.binding?.kind === "remote" ? project.binding : null;
  if (hasNoFolder(remote)) return "This project has no folder on this computer. Add a copy here first.";
  if (remote) return `This copy is on ${remote.runtimeName || "another computer"}. Rename or move its folder from ${BRAND.NAME} there.`;
  if (!isMacPlatform()) return "Renaming or moving a project folder is only available on macOS for now.";
  if (!project.available) return "The folder isn't there right now.";
  if (!isAdeAvailable(window.ade?.projectMove)) return `Renaming or moving a folder needs the ${BRAND.NAME} desktop app.`;
  return null;
}

/**
 * The clone offer for a project with no checkout on this machine. It needs a
 * git origin to clone from.
 */
export function cloneTargetFor(args: {
  binding: OpenProjectBinding | null | undefined;
  hasLocalCheckout: boolean;
  gitOriginUrl: string | null | undefined;
}): CloneLocallyTarget | null {
  const { binding, hasLocalCheckout, gitOriginUrl } = args;
  if (hasLocalCheckout || binding?.kind !== "remote" || !gitOriginUrl) return null;
  return {
    displayName: binding.displayName,
    machineName: binding.runtimeName,
    gitOriginUrl,
    remoteKey: binding.key,
  };
}

/**
 * The rows both project menus share, grouped so each surface can put its own
 * rows around them. The hosted web client has no editors, file dialogs or
 * recents of its own, so it gets only the rows that work there.
 */
export function projectMenuSections(
  project: ProjectMenuProject,
  opts: { webMode: boolean },
  actions: {
    onChangeIcon: (target: ProjectIconDialogTarget) => void;
    onClone: (target: CloneLocallyTarget) => void;
    onTogglePin: () => void;
  },
): { open: ContextMenuEntry[]; project: ContextMenuEntry[]; copy: ContextMenuEntry[] } {
  const { webMode } = opts;
  const remote = project.binding?.kind === "remote" ? project.binding : null;
  const openIn = !webMode && project.available
    ? resolveOpenInTarget({ worktreePath: project.rootPath, binding: project.binding })
    : null;
  const open: ContextMenuEntry[] = openIn
    ? [{ kind: "open-in", key: "open-in", rootPath: openIn.rootPath, remote: openIn.remote ?? null, pin: project.binding ?? null }]
    : [];

  const projectRows: ContextMenuEntry[] = [];
  const account = menuAccountProject(project);
  if (account || (!webMode && project.available)) {
    projectRows.push({
      kind: "item",
      key: "icon",
      label: "Change icon…",
      icon: ImageSquare,
      onSelect: () =>
        actions.onChangeIcon({
          accountProjectId: account?.id,
          rootPath: project.rootPath,
          displayName: project.displayName,
          hostTargetId: remote?.targetId ?? null,
          hostName: remote?.runtimeName ?? null,
          hostIconDataUrl: remote ? (project.hostIconDataUrl ?? remote.iconDataUrl ?? null) : null,
        }),
    });
  }
  if (!webMode || account) {
    const shownName = project.shownName || project.displayName;
    const gitOriginUrl = project.gitOriginUrl ?? project.binding?.gitOriginUrl ?? null;
    const unnamedRemote = remote && !gitOriginUrl && !account;
    projectRows.push({
      kind: "item",
      key: "rename",
      label: "Rename…",
      icon: PencilSimple,
      disabled: Boolean(unnamedRemote),
      ...(unnamedRemote ? { title: `This project has no repository, so its name is kept on ${remote.runtimeName || "the computer that has it"}.` } : {}),
      onSelect: () => {
        void runActionChunkImport(
          () => import("./ProjectNameDialog"),
          (m) => m.openProjectNameDialog({
            accountProjectId: account?.id,
            currentName: account?.displayName ?? shownName,
            folderName: folderNameOf(project.rootPath),
            rootPath: remote ? null : project.rootPath,
            gitOriginUrl,
          }),
        );
      },
    });
  }
  if (!webMode) {
    const shownName = project.shownName || project.displayName;
    const folderBlock = projectFolderActionBlock(project);
    const folderHint = folderBlock ? (hasNoFolder(remote) ? "No copy here" : remote ? `On ${remote.runtimeName || "another computer"}` : !isMacPlatform() ? "macOS only" : undefined) : undefined;
    const folderTarget = { projectRoot: project.rootPath, projectName: shownName };
    projectRows.push(
      {
        kind: "item",
        key: "rename-folder",
        label: "Rename folder…",
        icon: Textbox,
        disabled: folderBlock !== null,
        ...(folderBlock ? { title: folderBlock, hint: folderHint } : {}),
        onSelect: () => {
          void import("../projectMove/ProjectMoveHost").then((m) =>
            m.openMoveProjectDialog({ ...folderTarget, mode: "rename" }),
          );
        },
      },
      {
        kind: "item",
        key: "move",
        label: "Move project…",
        icon: FolderSimpleDashed,
        disabled: folderBlock !== null,
        ...(folderBlock ? { title: folderBlock, hint: folderHint } : {}),
        onSelect: () => {
          void import("../projectMove/ProjectMoveHost").then((m) =>
            m.openMoveProjectDialog({ ...folderTarget, mode: "move" }),
          );
        },
      },
    );
  }
  const cloneTarget = project.cloneTarget;
  if (!webMode && cloneTarget) {
    projectRows.push({
      kind: "item",
      key: "clone",
      label: "Add a copy on this computer…",
      icon: DownloadSimple,
      onSelect: () => actions.onClone(cloneTarget),
    });
  }
  if (!webMode && project.pinned != null) {
    projectRows.push({
      kind: "item",
      key: "pin",
      label: project.pinned ? "Unpin from recents" : "Pin to top of recents",
      icon: project.pinned ? PushPinSlash : PushPin,
      onSelect: actions.onTogglePin,
    });
  }

  const copy: ContextMenuEntry[] = hasNoFolder(remote) ? [] : [
    {
      kind: "item",
      key: "copy-path",
      label: "Copy path",
      icon: Copy,
      onSelect: () => void window.ade.app.writeClipboardText(project.rootPath).catch(() => {}),
    },
  ];
  return { open, project: projectRows, copy };
}
