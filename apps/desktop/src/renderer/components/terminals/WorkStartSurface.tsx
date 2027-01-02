import { useCallback, useEffect, useMemo, useState, type Ref } from "react";
import { isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { CircleNotch } from "@phosphor-icons/react";
import type {
  AgentChatSession,
  ChatSurfacePresentation,
  LaneLinearIssue,
  LaneSummary,
} from "../../../shared/types";
import type { WorkDraftKind } from "../../state/appStore";
import { selectLanesLoadError, useAppStore, useRootAppStore } from "../../state/appStore";
import { defaultLaneId } from "../../lib/laneSelection";
import { useActiveStartOn } from "../../state/repositoryScope";
import { AgentChatPane, type AgentChatPaneComposerHandle, type AgentChatSessionCreatedOptions, type QuickPromptDraftHost } from "../chat/AgentChatPane";
import type { WorkPtyLaunchArgs, WorkPtyLaunchResult } from "./cliLaunch";
import type {
  ExternalSessionImportResult,
  ExternalSessionSource,
  ExternalSessionSummary,
} from "./importSessions/contract";
import { laneDisplayName } from "../../../shared/laneDisplayName";
import { memoWithLatestHandlers } from "../../lib/stableIdentity";

type WorkStartSurfaceProps = {
  draftKind: WorkDraftKind;
  draftIsLead?: boolean;
  draftLaneId?: string | null;
  draftMachineId?: string | null;
  draftContextTargetId?: string | null;
  lanes: LaneSummary[];
  onOpenChatSession: (session: AgentChatSession, options?: AgentChatSessionCreatedOptions) => void | Promise<void>;
  onLaunchPtySession: (args: WorkPtyLaunchArgs) => Promise<WorkPtyLaunchResult>;
  /** Switch this draft to a chat, keeping its prompt for Chat-only Free Models. */
  onShowChatDraft?: () => void;
  onShowCliDraft?: (options?: { automatic?: boolean }) => void;
  onImportedSession?: (
    summary: ExternalSessionSummary,
    result: ExternalSessionImportResult,
    source?: ExternalSessionSource,
  ) => void;
  onOpenExistingImportedSession?: (
    ref: { kind: "chat" | "cli"; sessionId: string },
    source?: ExternalSessionSource,
  ) => void;
  onDraftLaneChange?: (laneId: string) => void;
  onDraftMachineChange?: (machineId: string | null) => void;
  initialLinearIssueContext?: LaneLinearIssue | null;
  initialLinearIssueContextSource?: "manual" | "lane_link";
  initialModelId?: string | null;
  onInitialLinearIssueContextConsumed?: () => void;
  suppressDraftLaunchNavigation?: boolean;
  /** The quick prompt pop-up hosts this draft: chats only, and a started chat goes to it (`QuickPromptDraftHost`). */
  popupHost?: QuickPromptDraftHost;
  composerHandleRef?: Ref<AgentChatPaneComposerHandle>;
  /** Optional host slot rendered above the prompt box (the project page attaches a failing check to the draft here). */
  aboveComposer?: React.ReactNode;
  /** The draft sits in its host's flow, sized to its content (the project page's widgets layout). */
  inline?: boolean;
  /** Whether this start surface owns keyboard/focus and active draft side effects. */
  isTileActive?: boolean;
  /** Whether this start surface is currently on screen (false while parked behind a chat). */
  isTileVisible?: boolean;
};

function WorkStartSurfaceUnmemoized({
  draftKind,
  draftIsLead = false,
  draftLaneId = null,
  draftMachineId = null,
  draftContextTargetId = null,
  lanes,
  onOpenChatSession,
  onLaunchPtySession,
  onShowChatDraft,
  onShowCliDraft,
  onImportedSession,
  onOpenExistingImportedSession,
  onDraftLaneChange,
  onDraftMachineChange,
  initialLinearIssueContext = null,
  initialLinearIssueContextSource = "lane_link",
  initialModelId = null,
  onInitialLinearIssueContextConsumed,
  suppressDraftLaunchNavigation = false,
  popupHost,
  composerHandleRef,
  aboveComposer,
  inline = false,
  isTileActive = true,
  isTileVisible = isTileActive,
}: WorkStartSurfaceProps) {
  const globallySelectedLaneId = useAppStore((s) => s.selectedLaneId);
  const projectBinding = useAppStore((s) => s.projectBinding);
  const lanesLoading = useAppStore((s) => s.lanesLoading);
  const lanesLoadError = useAppStore(selectLanesLoadError);
  const selectLaneGlobal = useAppStore((s) => s.selectLane);
  const boundMachineId = projectBinding?.kind === "remote"
    ? projectBinding.targetId
    : "this-mac";
  // With no pick of its own, the draft runs where "Start on" says (as in the
  // chat pane), so its lane must be one of that machine's lanes.
  const { defaultChoice: startOnChoice } = useActiveStartOn();
  const startOnMachineId = startOnChoice?.kind === "copy" ? startOnChoice.copy.machineId : null;
  const runMachineId = draftMachineId ?? startOnMachineId;
  const foreignMachineId = runMachineId && runMachineId !== boundMachineId ? runMachineId : null;
  const foreignMachineLanes = useRootAppStore(
    (state) => (foreignMachineId ? state.crossMachineLaneCatalogByMachineId[foreignMachineId]?.lanes ?? null : null),
  );
  const laneForRunMachine = useCallback((laneId: string) => {
    if (!foreignMachineId) {
      return lanes.find((lane) => lane.id === laneId) ?? null;
    }
    return foreignMachineLanes?.find((lane) => lane.id === laneId) ?? null;
  }, [foreignMachineId, foreignMachineLanes, lanes]);
  const isKnownLaneId = useCallback(
    (laneId: string | null | undefined): laneId is string =>
      typeof laneId === "string" && Boolean(laneForRunMachine(laneId)),
    [laneForRunMachine],
  );
  // A tab on ADE Cloud has no lanes of its own: its draft starts a new
  // ADE Cloud lane (or picks one), so it never needs one from `lanes`.
  const foreignDraft = Boolean(runMachineId && runMachineId !== boundMachineId) || isAdeCloudBinding(projectBinding);
  const fallbackLaneId = defaultLaneId(lanes) ?? "";
  const [selectedLaneId, setSelectedLaneId] = useState<string>(() => {
    if (draftLaneId && (foreignDraft || isKnownLaneId(draftLaneId))) {
      return draftLaneId;
    }
    if (isKnownLaneId(globallySelectedLaneId)) {
      return globallySelectedLaneId;
    }
    return fallbackLaneId;
  });
  const [launchBusy, setLaunchBusy] = useState(false);
  // Resolve during render as well as in the effect: a project switch must
  // never give the composer one render with the previous project's lane.
  const launchLaneId = !foreignDraft && !isKnownLaneId(selectedLaneId)
    ? fallbackLaneId
    : selectedLaneId;
  const selectedLane = useMemo(
    () => laneForRunMachine(launchLaneId)
      ?? (launchLaneId ? null : lanes[0])
      ?? null,
    [laneForRunMachine, lanes, launchLaneId],
  );

  const setLaneAndSync = useCallback((laneId: string) => {
    setSelectedLaneId(laneId);
    onDraftLaneChange?.(laneId);
    if (!runMachineId || runMachineId === boundMachineId) {
      selectLaneGlobal(laneId);
    }
  }, [boundMachineId, runMachineId, onDraftLaneChange, selectLaneGlobal]);

  // `lanes` is this tab's machine only. A draft lane on another machine does
  // not depend on it, so an empty local list neither clears nor hides it.
  useEffect(() => {
    if (!lanes.length && !foreignDraft) {
      setSelectedLaneId("");
      return;
    }
    if (draftLaneId && (foreignDraft || isKnownLaneId(draftLaneId)) && draftLaneId !== selectedLaneId) {
      setSelectedLaneId(draftLaneId);
      if (!foreignDraft) selectLaneGlobal(draftLaneId);
      return;
    }
    if ((!selectedLaneId || (!foreignDraft && !isKnownLaneId(selectedLaneId))) && lanes.length) {
      // `lanes` is non-empty here, so the render-scope fallback is a real lane id.
      const nextLaneId =
        draftLaneId && isKnownLaneId(draftLaneId)
          ? draftLaneId
          : globallySelectedLaneId && isKnownLaneId(globallySelectedLaneId)
            ? globallySelectedLaneId
            : fallbackLaneId;
      setSelectedLaneId(nextLaneId);
      onDraftLaneChange?.(nextLaneId);
      if (!runMachineId || runMachineId === boundMachineId) {
        selectLaneGlobal(nextLaneId);
      }
    }
  }, [
    draftLaneId,
    runMachineId,
    boundMachineId,
    fallbackLaneId,
    foreignDraft,
    globallySelectedLaneId,
    isKnownLaneId,
    lanes,
    onDraftLaneChange,
    selectedLaneId,
    selectLaneGlobal,
  ]);

  const launchShell = async (
    laneId: string,
    pin?: Parameters<typeof onLaunchPtySession>[0]["pin"],
  ) => {
    if (!laneId || launchBusy) return;
    setLaunchBusy(true);
    try {
      await onLaunchPtySession({
        laneId,
        profile: "shell",
        title: "Shell",
        ...(pin ? { pin } : {}),
      });
    } finally {
      setLaunchBusy(false);
    }
  };

  const draftPresentation = useMemo<ChatSurfacePresentation | undefined>(
    () => (draftIsLead && draftKind === "chat"
      ? { mode: "standard", messagePlaceholder: "What should your Lead run?" }
      : undefined),
    [draftIsLead, draftKind],
  );

  if (!lanes.length && !foreignDraft) {
    return (
      <div className="flex h-full items-center justify-center px-6">
        <div className="ade-liquid-glass ade-liquid-glass-menu rounded-lg p-5 text-center">
          {lanesLoading ? (
            <CircleNotch size={18} className="mx-auto mb-2 animate-spin text-muted-fg" />
          ) : null}
          <div className="text-[12px] font-medium text-fg">
            {lanesLoading ? "Loading lanes" : lanesLoadError ? "Couldn't load lanes" : "No lanes available"}
          </div>
          <div className="mt-1.5 text-[11px] text-muted-fg">
            {lanesLoading
              ? "Reading lane state for this project."
              : lanesLoadError ?? "Create or reopen a lane before starting work."}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={inline ? "flex w-full flex-col" : "flex h-full min-h-0 w-full flex-col"}>
      <div className={inline ? "flex w-full flex-col" : "flex w-full min-h-0 flex-1 flex-col overflow-hidden"}>
        <AgentChatPane
          laneId={launchLaneId}
          laneLabel={selectedLane ? laneDisplayName(selectedLane) : launchLaneId}
          hideSessionTabs
          hideLaneToolDrawers
          forceDraftMode
          draftContextTargetId={draftContextTargetId}
          embeddedWorkLayout
          suppressDraftLaunchNavigation={suppressDraftLaunchNavigation || popupHost != null}
          popupHost={popupHost}
          composerHandleRef={composerHandleRef}
          workDraftKind={draftKind}
          draftIsLead={draftIsLead}
          presentation={draftPresentation}
          initialLinearIssueContext={initialLinearIssueContext}
          initialLinearIssueContextSource={initialLinearIssueContextSource}
          initialModelId={initialModelId}
          onInitialLinearIssueContextConsumed={onInitialLinearIssueContextConsumed}
          onSessionCreated={onOpenChatSession}
          onLaunchCliSession={onLaunchPtySession}
          onShowChatDraft={onShowChatDraft}
          onShowCliDraft={onShowCliDraft}
          onImportedSession={onImportedSession}
          onOpenExistingImportedSession={onOpenExistingImportedSession}
          onOpenShellSession={popupHost ? undefined : launchShell}
          availableLanes={lanes}
          onLaneChange={setLaneAndSync}
          initialDraftMachineId={draftMachineId}
          onDraftMachineChange={onDraftMachineChange}
          aboveComposer={aboveComposer}
          inlineDraftLayout={inline}
          isTileActive={isTileActive}
          isTileVisible={isTileVisible}
        />
      </div>
    </div>
  );
}

export const WorkStartSurface = memoWithLatestHandlers(WorkStartSurfaceUnmemoized, {
  keepIdentityFor: ["composerHandleRef"],
});
