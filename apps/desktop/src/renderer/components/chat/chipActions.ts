// What a transcript chip DOES: its click, and the kind-specific rows of its
// menu. `ChipText` draws the pill; `chipMenu` lays the rows out; this module
// decides where each kind goes.
//
// Every route here is the CHAT's: lanes, sessions and PR rows come from the
// chat machine's scoped lists, and every preload call carries `scope.pin`. A
// lane or session id is only unique per machine, so resolving one against the
// project tab's lists could open a different entity that shares the id.

import { ChatCircleDots, Copy, PencilSimple, Plugs } from "@phosphor-icons/react";

import type { Chip } from "../../../shared/chips";
import { deeplinkNamesItsPlace, type DeeplinkPrTarget, type DeeplinkSettingsTarget } from "../../../shared/deeplinks";
import { machineIdForBinding } from "../../../shared/machineIdentity";
import type { LaneSummary, TerminalSessionSummary } from "../../../shared/types";
import { openConnectionsPanel } from "../../lib/connectionsPanel";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";
import { navigateToAppTarget, openAdeDeeplink, openExternalUrl } from "../../lib/openExternal";
import { focusWorkSession } from "../../lib/workSessionRequests";
import { chatDraftMachineId, openStartChatDraft } from "../../lib/workDraft";
import { laneOwnedByBranch } from "../app/InboundDeeplinkModal";
import { showToast } from "../app/toast/toastStore";
import { isComputerSettingsEntry, resolveSettingsLink, settingsLinkUnavailableReason, settingsRouteFor, settingsTabLabel } from "../settings/settingsManifest";
import { requestWorkTool } from "../terminals/workToolRequests";
import { rootAppStoreApi, selectActiveProjectStateKey } from "../../state/appStore";
import type { ContextMenuEntry } from "../ui/ContextMenu";
import type { ChatRuntimeScope } from "./ChatRuntimeScope";
import { chatMachineId, chatSettingsMachineId, openChatDeeplinkTarget } from "./chatDeeplinks";
import type { PrLookupTarget } from "./chatPrLocator";
import { openChatWebLink, openPullRequest } from "./chatPullRequestOpen";
import { openBareNumberOfChatProject, openPrInProjectOrGitHub } from "./chatPrProjectOpen";
import type { ChatWorkspacePathOpener } from "./chatWorkspacePaths";
import type { MachineFacts } from "./useMachineFacts";
import { BRAND } from "../../../shared/brand";

export type ChipActionContext = {
  scope: ChatRuntimeScope;
  lanes: LaneSummary[] | null;
  sessions: TerminalSessionSummary[] | null;
  openWorkspacePath: ChatWorkspacePathOpener | null;
  /** A `@pr:` mention's resolved row, once known. */
  prTarget: DeeplinkPrTarget | null;
  machineFacts: MachineFacts | null;
  /**
   * The chat's machine is an ADE Cloud computer that is asleep: a new chat
   * there is still offered, and its first send wakes the computer.
   */
  machineResting?: boolean;
  /** Opens the chip's own card with its menu; a machine chip's click. */
  openMenu: () => void;
  /**
   * A scout's chat (`ChipPrOpensInProjectContext`): no PR tool beside it, so a
   * PR opens on its project's PRs tab, else on GitHub.
   */
  prOpensInProject?: boolean;
  /** The chat is on the Scouts tab, where no browser pane is on screen. */
  onScoutsTab?: boolean;
};

function mentionOf(chip: Chip, kind: string): string | null {
  return chip.source.origin === "mention" && chip.source.mentionKind === kind ? chip.source.id : null;
}

function findById<T extends { id: string }>(rows: T[] | null, id: string): T | null {
  const needle = id.toLowerCase();
  return rows?.find((row) => row.id.toLowerCase() === needle) ?? null;
}

/** The PR a DAEX link or a `@pr:` mention names. A web link's is `openChatWebLink`'s to find. */
function pullRequestTarget(chip: Chip, prTarget: DeeplinkPrTarget | null): PrLookupTarget | null {
  const source = chip.source;
  if (source.origin === "deeplink" && source.target.kind === "pr") {
    const target = source.target;
    return { number: target.prNumber, owner: target.repoOwner ?? null, repo: target.repoName ?? null };
  }
  if (prTarget) {
    return { number: prTarget.prNumber, owner: prTarget.repoOwner ?? null, repo: prTarget.repoName ?? null };
  }
  return null;
}

/** True when a click on the chip does something. */
export function isChipActionable(chip: Chip, context: Pick<ChipActionContext, "prTarget">): boolean {
  if (chip.kind === "model" || chip.kind === "permission" || chip.kind === "skill") return false;
  if (chip.source.origin !== "mention") return true;
  // A `@pr:` mention is an ADE row id; it is clickable once the row resolves.
  if (chip.source.mentionKind === "pr") return context.prTarget !== null;
  return true;
}

/** The chip's click. */
export function openChipTarget(chip: Chip, context: ChipActionContext): void {
  const { scope } = context;
  const source = chip.source;

  const pr = pullRequestTarget(chip, context.prTarget);
  if (pr && context.prOpensInProject) {
    if (pr.owner && pr.repo) {
      openPrInProjectOrGitHub({ owner: pr.owner, repo: pr.repo }, pr.number);
      return;
    }
    // A bare `#123` names the chat's own project and may be an issue.
    if (openBareNumberOfChatProject(pr.number, scope)) return;
  }
  if (pr) {
    // Unknown here: an `ade://pr` / bare `#123` keeps its own route (which also
    // tells an issue number from a PR number).
    void openPullRequest(pr, context, () => {
      if (source.origin === "deeplink") openChatDeeplinkTarget(source.url, source.target, scope);
      else if (pr.owner && pr.repo) openExternalUrl(`https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`);
    });
    return;
  }
  // An unknown setting still opens Settings, which says it was not found.
  if (chip.kind === "ade_link" && !(source.origin === "deeplink" && source.target.kind === "settings")) {
    if (source.origin === "deeplink" && source.target.kind === "call") {
      openAdeDeeplink(source.url);
      return;
    }
    showToast({
      title: `Made by a newer ${BRAND.NAME}`,
      message: `Update ${BRAND.NAME} to open this link here.`,
      actions: [{ label: "Copy link", variant: "secondary", onClick: () => void copyTextToClipboard(chip.token) }],
    });
    return;
  }
  if (source.origin === "deeplink") {
    const target = source.target;
    if (target.kind === "artifact") {
      window.dispatchEvent(new CustomEvent("ade:chat:open-artifact", {
        detail: { sessionId: scope.sessionId, artifactId: target.artifactId },
      }));
      return;
    }
    if (target.kind === "branch") {
      // The lane already on this branch, before offering to create one.
      const lane = laneOwnedByBranch(context.lanes ?? [], target.branch);
      if (lane) {
        navigateToAppTarget({ kind: "lane", laneId: lane.id, machineId: chatMachineId(scope) });
        return;
      }
    }
    if (target.kind === "settings") {
      openSettingFromChat(target, scope);
      return;
    }
    if (target.kind === "open") {
      navigateToAppTarget({ kind: "open-place", place: target.place });
      return;
    }
    if (target.kind === "session") {
      const session = findById(context.sessions, target.sessionId);
      // A chat this window doesn't list, from a link that says where it lives:
      // the owner routing opens it on that computer and project.
      if (!session && deeplinkNamesItsPlace(target)) {
        openAdeDeeplink(source.url);
        return;
      }
      navigateToAppTarget({ kind: "chat", sessionId: target.sessionId, laneId: session?.laneId ?? null });
      return;
    }
    openChatDeeplinkTarget(source.url, target, scope);
    return;
  }
  if (source.origin === "url") {
    openChatWebLink(source.url, null, {
      scope,
      lanes: context.lanes,
      sessions: context.sessions,
      scout: context.prOpensInProject === true,
      onScoutsTab: context.onScoutsTab === true,
    });
    return;
  }
  if (source.origin === "path") {
    // Inside a chat, a path (file or folder) is relative to the chat's lane on
    // the chat's machine; the bare route would use the tab's project root.
    if (context.openWorkspacePath) context.openWorkspacePath(source.path);
    else if (chip.kind === "file") navigateToAppTarget({ kind: "file", path: source.path, line: null, laneId: null });
    return;
  }
  if (source.origin === "browser_tab") {
    if (!scope.online || scope.machineRests) {
      requestWorkTool("browser");
      return;
    }
    void window.ade?.builtInBrowser?.switchTab({ tabId: source.tabId }, scope.pin)
      .then(() => requestWorkTool("browser"))
      .catch(() => undefined);
    return;
  }
  if (source.origin !== "mention") return;
  switch (source.mentionKind) {
    case "chat": {
      // The TARGET chat's lane, not this chat's: the Work page selects it.
      const session = findById(context.sessions, source.id);
      navigateToAppTarget({ kind: "chat", sessionId: source.id, laneId: session?.laneId ?? null });
      return;
    }
    case "lane":
      navigateToAppTarget({ kind: "lane", laneId: source.id, machineId: chatMachineId(scope) });
      return;
    case "terminal": {
      const session = findById(context.sessions, source.id);
      if (session) focusWorkSession(session.id, session.laneId, scope.pin);
      return;
    }
    case "machine":
      context.openMenu();
      return;
    case "mcp":
      openMcpSettings(source.id);
      return;
    default:
      return;
  }
}

/**
 * A settings chip's click: the card, on the chat's machine when it is a
 * Computer page (Providers in a chat on Studio opens Studio's Providers), or on
 * the machine the link names. Project pages stay on the project's machine. A
 * setting this window cannot show says why instead of opening nothing.
 */
function openSettingFromChat(target: DeeplinkSettingsTarget, scope: ChatRuntimeScope): void {
  const link = resolveSettingsLink(target.entryId);
  const unavailable = link ? settingsLinkUnavailableReason(link) : null;
  if (link && unavailable) {
    showToast({ title: link.kind === "card" ? link.entry.label : settingsTabLabel(link.tab), message: unavailable });
    return;
  }
  navigateToAppTarget({
    kind: "settings",
    entryId: target.entryId,
    // A link that names its machine opens that one, as it does from outside ADE.
    // A whole page opens as its sidebar row does, on every computer.
    machineId: link?.kind === "card" && isComputerSettingsEntry(link.entry)
      ? target.machineId ?? chatSettingsMachineId(scope)
      : target.machineId ?? null,
    ...(target.projectId ? { settingsProjectId: target.projectId } : {}),
  });
}

function openMcpSettings(serverName: string): void {
  // The servers list scrolls to and highlights `mcpServer` once it renders.
  const url = new URL(settingsRouteFor("mcp.servers"), "http://ade.local");
  url.searchParams.set("mcpServer", serverName);
  navigateToAppTarget({ kind: "route", route: `${url.pathname}${url.search}${url.hash}` });
}

/** Rows a kind adds after its primary row; see `buildChipMenuEntries`. */
export function chipMenuExtras(chip: Chip, context: ChipActionContext): ContextMenuEntry[] {
  const laneId = context.scope.laneId;
  if (chip.source.origin === "model" && laneId && (context.scope.online || context.machineResting === true)) {
    const { mention } = chip.source;
    return [{
      kind: "item",
      key: "new-chat-with-model",
      label: "New chat with this model",
      icon: ChatCircleDots,
      tone: "blue",
      onSelect: () => {
        const state = rootAppStoreApi.getState();
        const projectStateKey = selectActiveProjectStateKey(state);
        if (!projectStateKey) return;
        openStartChatDraft(
          state.setWorkViewState,
          projectStateKey,
          laneId,
          chatDraftMachineId(chatMachineId(context.scope), machineIdForBinding(state.projectBinding)),
          {
            modelId: mention.modelId,
            reasoningEffort: mention.effort,
            permission: mention.permission,
          },
        );
        navigateToAppTarget({ kind: "work" });
      },
    }];
  }
  if (mentionOf(chip, "machine")) {
    const facts = context.machineFacts;
    const machineKey = facts?.machineKey ?? mentionOf(chip, "machine")!;
    const rows: ContextMenuEntry[] = [{
      kind: "item",
      key: "open-connections",
      label: "Open in Connections",
      icon: Plugs,
      tone: "teal",
      onSelect: () => openConnectionsPanel({ tab: "machines", machineId: machineKey }),
    }];
    if (facts?.address) {
      const address = facts.address;
      rows.push({
        kind: "item",
        key: "copy-address",
        label: "Copy address",
        icon: Copy,
        onSelect: () => void copyTextToClipboard(address),
      });
    }
    return rows;
  }
  if (chip.source.origin === "skill" && context.scope.sessionId) {
    const text = `/${chip.source.name} `;
    const sessionId = context.scope.sessionId;
    return [{
      kind: "item",
      key: "use-in-prompt",
      label: "Use in prompt",
      icon: PencilSimple,
      tone: "violet",
      onSelect: () => window.dispatchEvent(new CustomEvent("ade:agent-chat:insert-draft", { detail: { sessionId, text } })),
    }];
  }
  return [];
}
