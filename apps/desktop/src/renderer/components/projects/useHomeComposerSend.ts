import { useCallback, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { adeCloudBinding, isAdeCloudBinding, openAdeCloudTabFor } from "../../../shared/adeCloud/binding";
import { BRAND } from "../../../shared/brand";
import { GIT_MISSING_CODE } from "../../../shared/codedError";
import { THIS_MACHINE_ID } from "../../../shared/machineIdentity";
import { askBeforeLeaving } from "../../lib/askBeforeLeaving";
import { notePendingHomeOperation, peekHomePromptHandoff, queueHomePromptHandoff, readPendingHomeOperation, setPendingWorktreeHomeSend, type HomePromptHandoffAction } from "../../lib/homePromptHandoff";
import type { QuickPromptProjectPick } from "../../../shared/quickPrompt";
import type { HomePickerNewItem, HomePickerSelection } from "../home/homeProjectPickerModel";
import type { CreateProjectInput, CreateProjectResult } from "../../../shared/types";
import { fetchAccountStatus } from "../../lib/account";
import { extractCodeFromMessage } from "../../lib/codedError";
import { connectGithubForCloud } from "../../lib/githubConnect";
import { cloudAccountNow } from "../../state/cloudAccountStore";
import { openCloudPlanSettings } from "../remoteTargets/openCloudPlanSettings";
import { arePathsEqual } from "../../lib/pathUtils";
import { plainErrorText } from "../../lib/plainError";
import {
  getDefaultProjectsFolder,
  resolveHomeProjectName,
} from "../../lib/projectActions";
import { accountProjectListUserId } from "../../state/accountProjectListClient";
import { readAccountProjectList } from "../../state/accountProjectListStore";
import { isSupersededRemoteOpenError, useAppStore } from "../../state/appStore";
import type { useOptionalWebWorkspace, useWebMachines } from "../../webclient/workspace/WebWorkspaceContext";
import { ACCOUNT_MACHINE_TARGET_PREFIX } from "../app/projectTabGrouping";
import type { HomeComposerSubmitPayload } from "../home/HomeComposer";
import { useHomeComposerDraftStore } from "../home/homeLayout";
import type { NoticeAction } from "../ui/notice";
import { openHomeWorkDraft } from "./openHomeWorkDraft";
import { createHostedProjectTracked } from "./hostedProjectCreate";

/** How many numbered folders a name DAEX chose tries before it gives up. */
const FOLDER_NAME_TRIES = 20;

/**
 * Creates the project's folder, or with `validateOnly` finds the name it can
 * have. A name DAEX chose from the prompt can meet a folder of an earlier
 * project: it takes the next free number ("notes-2"). A name the person typed
 * is theirs, so a taken one is an error to read.
 */
async function createLocalProject(input: CreateProjectInput, autoNamed: boolean): Promise<CreateProjectResult & { name: string }> {
  for (let attempt = 1; ; attempt += 1) {
    const name = attempt === 1 ? input.name : `${input.name}-${attempt}`;
    try {
      return { ...(await window.ade.project.createLocal({ ...input, name })), name };
    } catch (error) {
      if (!autoNamed || attempt >= FOLDER_NAME_TRIES || extractCodeFromMessage(error) !== "target_exists") throw error;
    }
  }
}

/**
 * The synced project a send needs, made once: a retry of the same send takes
 * the one an earlier try made.
 */
async function hostedProjectForSend(args: {
  operationId: string | undefined;
  name: string;
  initialSeed: boolean;
}): Promise<{ id: string; name: string; remoteUrl: string }> {
  const userId = accountProjectListUserId();
  const open = readPendingHomeOperation(userId);
  const operation = args.operationId && open?.requestId === args.operationId ? open : null;
  if (operation?.createdProject) {
    const { createdProject } = operation;
    const list = readAccountProjectList();
    // Deleted since: make a new one, under a new id.
    if (list.state !== "ready" || list.projects.some((project) => project.id === createdProject.id)) return createdProject;
    notePendingHomeOperation(userId, args.operationId, { createdProject: undefined, rootPath: undefined, createRequestId: crypto.randomUUID() });
  }
  notePendingHomeOperation(userId, args.operationId, { phase: "creating", projectName: args.name });
  const current = readPendingHomeOperation(userId);
  const requestId = args.operationId && current?.requestId === args.operationId ? current.createRequestId : args.operationId;
  const created = await createHostedProjectTracked({
    name: args.name,
    initialSeed: args.initialSeed,
    ...(requestId ? { requestId } : {}),
  });
  const project = { id: created.project.id, name: created.project.name || args.name, remoteUrl: created.remoteUrl };
  notePendingHomeOperation(userId, args.operationId, { phase: "created", createdProject: project });
  return project;
}

type WebMachine = ReturnType<typeof useWebMachines>[number];

export type HomeShelfActionPayload = {
  action: HomePromptHandoffAction;
  target: HomePickerSelection;
  pick: QuickPromptProjectPick;
  laneMode: "new-lane" | "primary" | null;
  laneId: string | null;
};

/**
 * Sends a Home prompt to its destination: opens the project (a personal chat,
 * DAEX Cloud, a remote copy or a local folder), opens its Work draft, and
 * queues the prompt for that pane (`homePromptHandoff.ts`). True when the
 * prompt is on its way; false keeps it on Home, with `setRowError` saying why.
 */
export function useHomeComposerSend(args: {
  webMode: boolean;
  workspace: ReturnType<typeof useOptionalWebWorkspace>;
  activeWebMachine: WebMachine | null;
  webMachineByKey: ReadonlyMap<string, WebMachine>;
  webMachineByAccountKey: ReadonlyMap<string, WebMachine>;
  projectRootPath: string | null;
  setRowError: (message: string | null, action?: NoticeAction) => void;
  /** The synced project couldn't be made: keep the prompt and work on this computer alone. */
  onContinueLocally: (target: HomePickerNewItem) => void;
  /** This computer can't make a project (no Git): keep the prompt and point it at DAEX Cloud. */
  onUseCloud: (target: HomePickerNewItem) => void;
  /** A send held for a worktree prompt went out: clear Home's box. */
  onWorktreeSendConsumed: () => void;
}): {
  submit: (payload: HomeComposerSubmitPayload) => Promise<boolean>;
  openShelfAction: (payload: HomeShelfActionPayload) => Promise<boolean>;
  submitting: boolean;
} {
  const {
    webMode,
    workspace,
    activeWebMachine,
    webMachineByKey,
    webMachineByAccountKey,
    projectRootPath,
    setRowError,
    onContinueLocally,
    onUseCloud,
    onWorktreeSendConsumed,
  } = args;
  const navigate = useNavigate();
  const switchProjectToPath = useAppStore((s) => s.switchProjectToPath);
  const switchRemoteProject = useAppStore((s) => s.switchRemoteProject);
  const cancelNewTab = useAppStore((s) => s.cancelNewTab);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const submit = useCallback(async (payload: HomeComposerSubmitPayload): Promise<boolean> => {
    if (submittingRef.current) return false;
    // One prompt on its way at a time: a second would replace the first, which
    // Home has already cleared. It is taken within moments, or comes back here.
    if (peekHomePromptHandoff()) {
      setRowError("Your last prompt is still opening. Send this one in a moment.");
      return false;
    }
    submittingRef.current = true;
    setRowError(null);
    setSubmitting(true);
    const store = useAppStore.getState();
    const { target, text, modelId, attachments, launch, laneId, onLaunchAccepted, onLaunchRejected } = payload;
    const { pick } = launch;
    // Seed Work with the exact machine too. A null machine would first mount
    // the user's saved "Start on" copy and hydrate its draft and lane list.
    const prompt = {
      text,
      modelId,
      attachments,
      launch,
      laneId,
      homeDestination: useHomeComposerDraftStore.getState().destination,
      ...(payload.action ? { action: payload.action } : {}),
      ...(onLaunchAccepted ? { onLaunchAccepted } : {}),
      ...(onLaunchRejected ? { onLaunchRejected } : {}),
    };

    // DAEX Web: only this tab has the message while its computer or project opens. The handoff asks from then on.
    const stopAsking = webMode && (text.trim() || attachments.length) ? askBeforeLeaving(() => true) : null;
    try {
      if (target.kind === "personal") {
        try {
          if (webMode) {
            if (!workspace || !activeWebMachine) {
              setRowError("No online computer is available for personal chats right now.");
              return false;
            }
            // Something else opened meanwhile: the prompt stays here, never on another machine.
            if (!await workspace.adapter.activateChats((choice) => workspace.connectMachineEntry(activeWebMachine, choice))) return false;
          } else {
            cancelNewTab();
          }
          queueHomePromptHandoff({ ...prompt, target: { kind: "personal" } });
          navigate("/bots");
          return true;
        } catch (error) {
          setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open personal chats.`));
          return false;
        }
      }

      const finishLocalOpen = (requestedRootPath: string): boolean => {
        const latest = useAppStore.getState();
        const activeRootPath = latest.project?.rootPath ?? null;
        const activeBinding = latest.projectBinding;
        const matchesProject = activeRootPath != null && arePathsEqual(activeRootPath, requestedRootPath);
        const matchesBinding = activeBinding == null
          || (activeBinding.kind === "local" && arePathsEqual(activeBinding.rootPath, requestedRootPath));
        if (!matchesProject || !matchesBinding) {
          // The folder was made, but another project is in front: say so, and a retry opens this one.
          if (target.kind === "new") {
            onLaunchRejected?.("project_open_failed");
            setRowError("Your project was made, but it didn't open. Send your prompt again.");
          }
          return false;
        }
        const activeBindingKey = activeBinding?.key ?? null;
        if (!openHomeWorkDraft(laneId ?? "", THIS_MACHINE_ID)) return false;
        queueHomePromptHandoff({
          ...prompt,
          // The new project exists now: a prompt that comes back must not make another.
          ...(target.kind === "new" ? {
            homeDestination: {
              target: { kind: "local-folder" as const, id: `folder:${activeRootPath}`, rootPath: activeRootPath, displayName: latest.project?.displayName ?? "" },
              machine: null,
            },
          } : {}),
          target: { kind: "project", rootPath: activeRootPath, bindingKey: activeBindingKey },
        });
        navigate("/work");
        return true;
      };

      if (target.kind === "new") {
        try {
          const operationId = launch.operationId?.trim() || undefined;
          const userId = accountProjectListUserId();
          const open = readPendingHomeOperation(userId);
          const earlier = operationId && open?.requestId === operationId ? open : null;
          const resolvedName = target.name.trim()
            || earlier?.projectName
            || await resolveHomeProjectName({ prompt: text, modelId });
          if (!webMode && (target.keepLocalOnly || launch.executionDestination !== "cloud")) {
            if (earlier?.rootPath) {
              // An earlier try made the folder and stopped later: open that one.
              try {
                await switchProjectToPath(earlier.rootPath);
                return finishLocalOpen(earlier.rootPath);
              } catch (error) {
                notePendingHomeOperation(userId, operationId, { rootPath: undefined });
                throw error;
              }
            }
            const parentDir = (await getDefaultProjectsFolder())
              ?? (await window.ade.project.getDefaultParentDir().catch(() => ""));
            if (!parentDir) {
              setRowError("Choose a folder for this new project first.");
              return false;
            }
            const autoNamed = !target.name.trim();
            // The folder first: a name or a place that can't work must not leave a synced project behind.
            const { name } = await createLocalProject({ name: resolvedName, parentDir, validateOnly: true }, autoNamed);
            let daexRemoteUrl: string | undefined;
            // Signed out, the project has no account to sync with: it stays on this computer.
            const { signedIn } = await fetchAccountStatus();
            if (signedIn && !target.keepLocalOnly) {
              try {
                daexRemoteUrl = (await hostedProjectForSend({ operationId, name, initialSeed: false })).remoteUrl;
              } catch (hostedError) {
                setRowError(
                  `${plainErrorText(hostedError, `${BRAND.NAME} couldn't sync the new project.`)} You can still work on this computer and sync it later.`,
                  { label: "Continue locally", onClick: () => onContinueLocally(target) },
                );
                return false;
              }
            }
            const createdLocal = await createLocalProject({
              name,
              parentDir,
              initialCommit: true,
              ...(daexRemoteUrl ? { daexRemoteUrl } : {}),
            }, autoNamed);
            notePendingHomeOperation(userId, operationId, { phase: "opened", projectName: createdLocal.name, rootPath: createdLocal.rootPath });
            await switchProjectToPath(createdLocal.rootPath);
            return finishLocalOpen(createdLocal.rootPath);
          }
          const created = await hostedProjectForSend({ operationId, name: resolvedName, initialSeed: true });
          const requested = openAdeCloudTabFor(store.openRemoteProjectTabs, {
            accountProjectId: created.id,
            displayName: created.name,
            gitOriginUrl: created.remoteUrl,
            iconDataUrl: null,
          });
          const { key } = adeCloudBinding(requested);
          await store.openAdeCloudProject(requested);
          notePendingHomeOperation(userId, operationId, { phase: "opened" });
          const latest = useAppStore.getState();
          const activeBinding = latest.projectBinding;
          if (!isAdeCloudBinding(activeBinding) || activeBinding.key !== key) return false;
          if (!openHomeWorkDraft("", activeBinding.targetId, key)) return false;
          queueHomePromptHandoff({
            ...prompt,
            launch: {
              ...prompt.launch,
              pick: { kind: "cloud", binding: activeBinding },
              laneMode: prompt.launch.laneMode ?? "primary",
              cloudSizeId: prompt.launch.cloudSizeId ?? "small",
              cloudOs: prompt.launch.cloudOs ?? "linux",
            },
            homeDestination: { target: { kind: "project", id: `account:${activeBinding.projectId}` }, machine: null },
            target: { kind: "project", accountProjectId: activeBinding.projectId, bindingKey: key },
          });
          navigate("/work");
          return true;
        } catch (error) {
          const code = extractCodeFromMessage(error);
          const message = plainErrorText(error, `${BRAND.NAME} couldn't create the new project.`);
          let action: NoticeAction | undefined;
          onLaunchRejected?.(code);
          if (code === GIT_MISSING_CODE) {
            action = { label: `Use ${BRAND.CLOUD_NAME}`, onClick: () => onUseCloud(target) };
          } else if (code === "verification_required" || code === "unverified_ip_rate_limited") {
            const account = cloudAccountNow();
            const isDeviceCreditRefusal = code === "verification_required" && (
              account?.freePlan?.state === "refused"
              || /another account already used this computer|paid plan|another computer/i.test(message)
            );
            if (isDeviceCreditRefusal) {
              action = { label: "See plans", onClick: openCloudPlanSettings };
            } else {
              const gh = account?.freePlan?.github;
              const shouldSwitch = gh?.state === "too_new"
                || gh?.state === "used"
                || Boolean(gh?.githubLogin?.trim() && gh?.oldEnoughAt != null);
              action = shouldSwitch
                ? { label: "Switch GitHub account", onClick: () => connectGithubForCloud("tool_gate", { pickAccount: true, waitingToast: true }) }
                : { label: "Connect GitHub", onClick: () => connectGithubForCloud("tool_gate", { waitingToast: true }) };
            }
          }
          setRowError(message, action);
          return false;
        }
      }

      if (!pick) return false;
      if (pick.kind === "cloud") {
        if (!isAdeCloudBinding(pick.binding)) return false;
        try {
          const { projectId, gitOriginUrl } = pick.binding;
          const requested = openAdeCloudTabFor(store.openRemoteProjectTabs, {
            accountProjectId: projectId,
            displayName: target.displayName,
            gitOriginUrl,
            iconDataUrl: pick.binding.iconDataUrl,
          });
          const { key } = adeCloudBinding(requested);
          await store.openAdeCloudProject(requested);
          const latest = useAppStore.getState();
          const activeBinding = latest.projectBinding;
          if (!isAdeCloudBinding(activeBinding) || activeBinding.key !== key) return false;
          if (!openHomeWorkDraft(laneId ?? "", activeBinding.targetId, key)) return false;
          queueHomePromptHandoff({
            ...prompt,
            target: { kind: "project", accountProjectId: activeBinding.projectId, bindingKey: key },
          });
          navigate("/work");
          return true;
        } catch (error) {
          setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open ${target.displayName} on ${BRAND.CLOUD_NAME}.`));
          return false;
        }
      }

      if (pick.kind === "remote" && target.kind === "project") {
        const { targetId, projectId } = pick;
        const finishRemoteOpen = (expectedTargetId: string, openedBinding?: { key: string; targetId: string; projectId: string; rootPath?: string | null } | null): boolean => {
          const latest = useAppStore.getState();
          const activeBinding = latest.projectBinding;
          const matchesStore = activeBinding?.kind === "remote"
            && !isAdeCloudBinding(activeBinding)
            && activeBinding.targetId === expectedTargetId
            && activeBinding.projectId === projectId;
          const adapterKey = webMode && workspace
            && openedBinding != null
            && openedBinding.targetId === expectedTargetId
            && openedBinding.projectId === projectId
            && workspace.adapter.getActiveBinding()?.key === openedBinding.key
            ? openedBinding.key
            : null;
          const resolvedBindingKey = matchesStore ? activeBinding.key : adapterKey;
          if (!resolvedBindingKey) return false;
          const resolvedRootPath = matchesStore
            ? (latest.project?.rootPath ?? activeBinding.rootPath ?? null)
            : (openedBinding?.rootPath ?? null);
          if (!openHomeWorkDraft(laneId ?? "", expectedTargetId, resolvedBindingKey)) return false;
          queueHomePromptHandoff({
            ...prompt,
            target: {
              kind: "project",
              rootPath: resolvedRootPath,
              bindingKey: resolvedBindingKey,
              accountProjectId: target.row.kind === "account" ? target.row.key : null,
            },
          });
          navigate("/work");
          return true;
        };
        try {
          if (webMode && workspace) {
            const machineKey = targetId.startsWith(ACCOUNT_MACHINE_TARGET_PREFIX)
              ? targetId.slice(ACCOUNT_MACHINE_TARGET_PREFIX.length)
              : null;
            const machine = machineKey
              ? webMachineByAccountKey.get(machineKey) ?? null
              : webMachineByKey.get(targetId) ?? null;
            if (machine) {
              const connectedTargetId = await workspace.connectMachineEntry(machine);
              const opened = await workspace.adapter.openProject(connectedTargetId, projectId);
              return finishRemoteOpen(connectedTargetId, opened);
            }
            setRowError("That computer is offline. Choose another destination or try again.");
            return false;
          }
          if (targetId.startsWith(ACCOUNT_MACHINE_TARGET_PREFIX)) {
            setRowError("That computer is offline. Choose another destination or try again.");
            return false;
          }
          await switchRemoteProject(targetId, projectId);
          return finishRemoteOpen(targetId);
        } catch (error) {
          if (isSupersededRemoteOpenError(error)) return false;
          setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open ${target.displayName}.`));
          return false;
        }
      }

      if (pick.kind !== "local") return false;
      try {
        const inspection = target.kind === "local-folder"
          ? await window.ade.project.inspectPath(pick.rootPath).catch(() => null)
          : null;
        const rootPath = inspection?.kind === "ade-managed-worktree" && inspection.parent?.rootPath
          ? inspection.parent.rootPath
          : inspection?.kind === "repo-root" && inspection.worktreeRoot
            ? inspection.worktreeRoot
            : pick.rootPath;
        if (projectRootPath && arePathsEqual(projectRootPath, rootPath) && store.projectBinding?.kind !== "remote") {
          cancelNewTab();
        } else {
          await switchProjectToPath(rootPath);
        }
        const opened = finishLocalOpen(rootPath);
        const wtPrompt = useAppStore.getState().worktreeOpenPrompt;
        if (!opened && wtPrompt) {
          setPendingWorktreeHomeSend({
            ...prompt,
            parentRoot: wtPrompt.inspection.parent?.rootPath ?? null,
            worktreeRoot: wtPrompt.inspection.worktreeRoot ?? rootPath,
            ...(payload.action ? {} : { onConsumed: onWorktreeSendConsumed }),
          });
        }
        return opened;
      } catch (error) {
        setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open ${target.displayName}.`));
        return false;
      }
    } finally {
      stopAsking?.();
      submittingRef.current = false;
      setSubmitting(false);
    }
  }, [
    activeWebMachine,
    cancelNewTab,
    navigate,
    onContinueLocally,
    onUseCloud,
    onWorktreeSendConsumed,
    projectRootPath,
    setRowError,
    switchProjectToPath,
    switchRemoteProject,
    webMachineByAccountKey,
    webMachineByKey,
    webMode,
    workspace,
  ]);

  const openShelfAction = useCallback(
    (payload: HomeShelfActionPayload): Promise<boolean> =>
      submit({
        text: "",
        modelId: null,
        attachments: [],
        target: payload.target,
        launch: {
          fastMode: false,
          pick: payload.pick,
          laneMode: payload.laneMode,
          reasoningEffort: null,
          fastTier: null,
          permissionMode: null,
        },
        laneId: payload.laneId,
        action: payload.action,
      }),
    [submit],
  );

  return { submit, openShelfAction, submitting };
}
