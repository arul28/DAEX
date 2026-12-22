import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { adeCloudBinding, openAdeCloudTabFor } from "../../../shared/adeCloud/binding";
import { BRAND } from "../../../shared/brand";
import { checkProjectFolderName } from "../../../shared/projectFolderName";
import { remoteProjectBindingKey } from "../../../shared/projectIdentity";
import type { CreateProjectInput, CreateProjectResult, OpenProjectBinding } from "../../../shared/types";
import { useAccountStatus } from "../../lib/account";
import { extractError } from "../../lib/format";
import { connectGithubForCloud } from "../../lib/githubConnect";
import {
  createHostedProject,
  getDefaultProjectsFolder,
  localComputerNoun,
  repoSlugFromProjectName,
  validateGithubOwner,
  validateGithubRepoName,
} from "../../lib/projectActions";
import { useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { isWebClientMode } from "../../lib/webClientMode";
import { noteAccountProjectChange } from "../../state/accountProjectListClient";
import { adeCloudProjectOf } from "../../state/adeCloudTabs";
import { useAppStore } from "../../state/appStore";
import type { WebCreateGithubRepoInput, WebCreateGithubRepoResult } from "../../webclient/github/directAdapter";
import { captureInstantProjectCreated } from "../home/homeAnalytics";
import { classifyCloudCreateFailure } from "../../onboarding/onboardingAnalytics";
import { githubRepoApprovalOf, type GithubRepoApproval } from "./GithubRepoApprovalBanner";
import { addRepoToAccount } from "./useAddToAccount";

type RetainedWebGithubRepo = WebCreateGithubRepoResult & {
  requestedOwner: string;
  requestedName: string;
};

type RetainedLocalCreation = CreateProjectResult & {
  displayName: string;
  projectId?: string;
  targetId: string | null;
  binding: OpenProjectBinding;
};

export type ProjectCreationVisibility = "private" | "public";

export type UseProjectCreationArgs = {
  /** Machine target id when creating on a remote computer, or null for this desktop / web. */
  targetId?: string | null;
  machineName?: string;
  unavailableReason?: string | null;
  getDefaultParentDir?: () => Promise<string>;
  createProject?: (input: CreateProjectInput) => Promise<CreateProjectResult & { projectId?: string }>;
  onCreated: (result: CreateProjectResult & { displayName: string; projectId?: string; alreadyOpened?: boolean }) => Promise<void> | void;
  onBusyChange?: (busy: boolean) => void;
};

function joinParentAndName(parentDir: string, name: string): string {
  const cleanParent = parentDir.replace(/[\\/]+$/, "");
  if (!cleanParent) return name;
  const separator = cleanParent.includes("\\") ? "\\" : "/";
  return `${cleanParent}${separator}${name}`;
}

export function useProjectCreation({
  targetId = null,
  machineName,
  unavailableReason = null,
  getDefaultParentDir,
  createProject,
  onCreated,
  onBusyChange,
}: UseProjectCreationArgs) {
  const webMode = isWebClientMode();
  const { status: accountStatus, loading: accountLoading } = useAccountStatus();
  const githubApp = useGithubAccountApp();

  const [name, setName] = useState("");
  // Null follows the project name. An empty string is a field the user cleared:
  // it stays empty to type in, and follows the name again (see `settleRepoSlug`).
  const [customRepoSlug, setCustomRepoSlug] = useState<string | null>(null);
  const [description, setDescription] = useState("");

  // Publish to GitHub defaults ON when GitHub is connected, OFF when disconnected,
  // resolved once per draft so late refreshes never flip a user-touched choice.
  const [publishToGithub, setPublishToGithubState] = useState(false);
  const publishTouchedRef = useRef(false);
  const publishInitializedRef = useRef(false);
  const [githubStatusChecked, setGithubStatusChecked] = useState(false);
  const [githubWriteLogin, setGithubWriteLogin] = useState<string | null>(null);
  const [githubConnected, setGithubConnected] = useState(false);
  const [owner, setOwner] = useState("");
  const [visibility, setVisibility] = useState<ProjectCreationVisibility>("private");

  // Desktop-only: keep strictly local until published. Signed-out desktop locks ON.
  const desktopSignedOut = !webMode && !accountLoading && !accountStatus.signedIn;
  const [keepLocalOnlyState, setKeepLocalOnlyState] = useState(false);
  const keepLocalOnly = !webMode && !publishToGithub && (desktopSignedOut || keepLocalOnlyState);

  const [parentDir, setParentDir] = useState("");
  const [parentDirLoading, setParentDirLoading] = useState(!webMode);
  const [pending, setPending] = useState(false);
  const [pendingPhase, setPendingPhase] = useState<"idle" | "creating" | "publishing">("idle");
  const [error, setError] = useState<string | null>(null);
  /** GitHub asks the person to approve repository creation: shown in place of `error`. */
  const [githubApproval, setGithubApproval] = useState<GithubRepoApproval | null>(null);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [pendingConnectPublish, setPendingConnectPublish] = useState(false);
  const createdWebRepoRef = useRef<RetainedWebGithubRepo | null>(null);
  const createdLocalRef = useRef<RetainedLocalCreation | null>(null);

  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  useEffect(() => {
    onBusyChangeRef.current?.(pending);
  }, [pending]);
  useEffect(() => () => onBusyChangeRef.current?.(false), []);

  // Load default parent folder for Desktop / remote machine creation.
  const loadDefaultParentRef = useRef(getDefaultParentDir);
  loadDefaultParentRef.current = getDefaultParentDir;
  useEffect(() => {
    if (webMode && !targetId) {
      setParentDirLoading(false);
      return undefined;
    }
    let cancelled = false;
    setParentDirLoading(true);
    const read = async () => {
      const fromSetting = await getDefaultProjectsFolder(targetId);
      if (fromSetting) return fromSetting;
      const fallbackFn = loadDefaultParentRef.current ?? window.ade?.project?.getDefaultParentDir;
      if (typeof fallbackFn === "function") {
        return fallbackFn().catch(() => "");
      }
      return "";
    };
    void read()
      .then((dir) => {
        if (!cancelled && dir) setParentDir(dir);
      })
      .finally(() => {
        if (!cancelled) setParentDirLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [targetId, webMode]);

  // Probe GitHub connection once authoritative account + machine status settles
  // to set the default toggle & owner login without flipping explicit user edits.
  const githubAppLogin = githubApp.status?.githubLogin ?? null;
  const accountGithubSettled = !githubApp.supported || githubApp.loaded;
  useEffect(() => {
    let cancelled = false;
    const probe = async () => {
      if (!accountGithubSettled) return;
      let connected = githubApp.connected;
      let login: string | null = githubAppLogin;
      if (typeof window.ade?.github?.getStatus === "function") {
        try {
          const status = await window.ade.github.getStatus();
          const isUnknownStub = status?.authFailure?.message === "GitHub status is still loading.";
          if (!isUnknownStub && status?.connected) {
            connected = true;
            login = status.writeUserLogin || status.userLogin || login;
          }
        } catch {
          // Keep account-app fact on failure.
        }
      }
      if (cancelled) return;
      setGithubConnected(connected);
      setGithubWriteLogin(login);
      if (login) {
        setOwner((current) => current || login || "");
      }
      setGithubStatusChecked(true);
      if (!publishInitializedRef.current && !publishTouchedRef.current) {
        publishInitializedRef.current = true;
        setPublishToGithubState(connected);
      }
      if (connected && pendingConnectPublish) {
        setPendingConnectPublish(false);
        publishTouchedRef.current = true;
        setPublishToGithubState(true);
        setKeepLocalOnlyState(false);
      }
    };
    void probe();
    const unsub = window.ade?.github?.onStatusChanged?.(() => void probe());
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [accountGithubSettled, githubApp.connected, githubAppLogin, pendingConnectPublish]);

  const setPublishToGithub = useCallback((next: boolean) => {
    publishTouchedRef.current = true;
    if (next && !githubConnected) {
      setPendingConnectPublish(true);
      connectGithubForCloud("repo_picker");
      return;
    }
    setPublishToGithubState(next);
    if (next) setKeepLocalOnlyState(false);
  }, [githubConnected]);

  const handleConnectGithub = useCallback(() => {
    setPendingConnectPublish(true);
    connectGithubForCloud("repo_picker");
  }, []);

  const setKeepLocalOnly = useCallback((next: boolean) => {
    if (desktopSignedOut) return;
    setKeepLocalOnlyState(next);
  }, [desktopSignedOut]);

  const trimmedName = name.trim();
  const folderCheck = useMemo(() => checkProjectFolderName(trimmedName), [trimmedName]);
  const derivedSlug = useMemo(() => repoSlugFromProjectName(trimmedName), [trimmedName]);
  const repoSlugInput = customRepoSlug ?? derivedSlug;
  const repoSlug = customRepoSlug?.trim() || derivedSlug;
  const setRepoSlug = useCallback((next: string) => setCustomRepoSlug(next.replace(/\s/g, "-")), []);
  const settleRepoSlug = useCallback(() => setCustomRepoSlug((current) => current?.trim() || null), []);

  const nameError = useMemo(() => {
    if (!trimmedName) return "Enter a project name.";
    if (!folderCheck.ok) return folderCheck.problem;
    return null;
  }, [folderCheck, trimmedName]);

  const repoNameError = useMemo(() => {
    if (!publishToGithub) return null;
    return validateGithubRepoName(repoSlug);
  }, [publishToGithub, repoSlug]);

  const ownerError = useMemo(() => {
    if (!publishToGithub) return null;
    const effectiveOwner = owner.trim() || githubWriteLogin || "";
    if (!effectiveOwner) return null;
    return validateGithubOwner(effectiveOwner);
  }, [githubWriteLogin, owner, publishToGithub]);

  const previewPath = useMemo(() => {
    if (webMode && !targetId) return "";
    if (!parentDir) return trimmedName;
    return trimmedName ? joinParentAndName(parentDir, trimmedName) : parentDir;
  }, [parentDir, targetId, trimmedName, webMode]);

  const storageHelperText = useMemo(() => {
    if (publishToGithub) {
      return visibility === "public"
        ? "Anyone can see this project and its history."
        : "Only people you give access to can see this repository.";
    }
    if (keepLocalOnly) {
      return `Code stays on this ${localComputerNoun()} only. Nothing is uploaded until you publish to GitHub.`;
    }
    return `Synced privately across your ${BRAND.NAME} devices. Publish to GitHub anytime.`;
  }, [keepLocalOnly, publishToGithub, visibility]);

  const canSubmit = !pending
    && (githubStatusChecked || publishTouchedRef.current)
    && !unavailableReason
    && !nameError
    && !repoNameError
    && !ownerError
    && (webMode || !parentDirLoading);

  const submitLabel = pending
    ? (pendingPhase === "publishing" ? "Publishing to GitHub..." : "Creating...")
    : publishToGithub && visibility === "public"
      ? "Create public repository"
      : "Create project";

  const submit = useCallback(async () => {
    setSubmitAttempted(true);
    if (!canSubmit) return;
    setPending(true);
    setPendingPhase("creating");
    setError(null);
    setGithubApproval(null);
    try {
      // Web (no local folder required): either create + register GitHub repo directly,
      // or create a private DAEX-hosted project on the account directory.
      if (webMode && !targetId) {
        if (publishToGithub) {
          setPendingPhase("publishing");
          const requestedOwner = (owner.trim() || githubWriteLogin || "").trim();
          const requestedName = (repoSlug || trimmedName).trim();
          const wantPrivate = visibility === "private";
          const cached = createdWebRepoRef.current;
          let repo: RetainedWebGithubRepo | null = null;
          if (
            cached
            && cached.requestedOwner.toLowerCase() === requestedOwner.toLowerCase()
            && cached.requestedName.toLowerCase() === requestedName.toLowerCase()
          ) {
            if (cached.isPrivate !== wantPrivate) {
              throw new Error(
                `${cached.owner}/${cached.name} was already created as ${cached.isPrivate ? "private" : "public"}. Keep that visibility to finish adding it, or choose a different repository name.`,
              );
            }
            repo = cached;
          }
          if (!repo) {
            const directApi = window.ade?.githubDirect as {
              createProjectRepository?: (arg: WebCreateGithubRepoInput) => Promise<WebCreateGithubRepoResult>;
            } | undefined;
            if (typeof directApi?.createProjectRepository !== "function") {
              throw new Error("Creating a GitHub repository from the web requires updating DAEX.");
            }
            const createdRepo = await directApi.createProjectRepository({
              owner: requestedOwner || null,
              name: requestedName,
              ...(description.trim() ? { description: description.trim() } : {}),
              isPrivate: wantPrivate,
              personalLogin: githubWriteLogin,
            });
            repo = { ...createdRepo, requestedOwner, requestedName };
            createdWebRepoRef.current = repo;
          }
          const { answer, accountChanged } = await addRepoToAccount(repo.htmlUrl);
          if (accountChanged) return;
          if (!answer.ok) {
            throw new Error(answer.message || "Created the GitHub repository, but couldn't add it to your account. Try again.");
          }
          createdWebRepoRef.current = null;
          noteAccountProjectChange({ added: answer.project });
          const store = useAppStore.getState();
          const requested = openAdeCloudTabFor(store.openRemoteProjectTabs, adeCloudProjectOf(answer.project));
          await store.openAdeCloudProject(requested);
          const cloudBinding = adeCloudBinding(requested);
          await onCreated({
            rootPath: cloudBinding.rootPath,
            displayName: answer.project.name || trimmedName,
            projectId: answer.project.id,
            alreadyOpened: true,
          });
          return;
        }

        const hostedStartedAt = Date.now();
        let created: Awaited<ReturnType<typeof createHostedProject>>;
        try {
          created = await createHostedProject({
            name: trimmedName,
            initialSeed: true,
          });
        } catch (hostedError) {
          const { reason } = classifyCloudCreateFailure(hostedError);
          captureInstantProjectCreated({
            outcome: "failed",
            durationMs: Date.now() - hostedStartedAt,
            reason,
          });
          throw hostedError;
        }
        captureInstantProjectCreated({
          outcome: "completed",
          durationMs: Date.now() - hostedStartedAt,
        });
        noteAccountProjectChange({ added: created.project });
        const store = useAppStore.getState();
        const requested = openAdeCloudTabFor(store.openRemoteProjectTabs, {
          accountProjectId: created.project.id,
          displayName: created.project.name || trimmedName,
          gitOriginUrl: created.remoteUrl,
          iconDataUrl: null,
        });
        await store.openAdeCloudProject(requested);
        const cloudBinding = adeCloudBinding(requested);
        await onCreated({
          rootPath: cloudBinding.rootPath,
          displayName: created.project.name || trimmedName,
          projectId: created.project.id,
          alreadyOpened: true,
        });
        return;
      }

      // Desktop (or remote machine target): reuse an already-created folder on publish retry.
      const reusableLocal = createdLocalRef.current
        && createdLocalRef.current.displayName === trimmedName
        && createdLocalRef.current.targetId === targetId
        ? createdLocalRef.current
        : null;

      let createdEntry = reusableLocal;
      if (!createdEntry) {
        let daexRemoteUrl: string | undefined;
        if (!publishToGithub && !keepLocalOnly && !desktopSignedOut) {
          const hostedStartedAt = Date.now();
          try {
            const hosted = await createHostedProject({
              name: trimmedName,
              initialSeed: false,
            });
            noteAccountProjectChange({ added: hosted.project });
            daexRemoteUrl = hosted.remoteUrl;
            captureInstantProjectCreated({
              outcome: "completed",
              durationMs: Date.now() - hostedStartedAt,
            });
          } catch (hostedError) {
            const { reason } = classifyCloudCreateFailure(hostedError);
            captureInstantProjectCreated({
              outcome: "failed",
              durationMs: Date.now() - hostedStartedAt,
              reason,
            });
            throw hostedError;
          }
        }

        const createLocal = createProject ?? window.ade.project.createLocal;
        const effectiveParent = parentDir.trim()
          || (await getDefaultProjectsFolder(targetId))
          || (await window.ade.project.getDefaultParentDir().catch(() => ""));
        if (!effectiveParent) {
          setError("Choose a folder for the new project.");
          return;
        }
        const createdLocal: CreateProjectResult & { projectId?: string } = await createLocal({
          name: trimmedName,
          parentDir: effectiveParent,
          initialCommit: true,
          ...(daexRemoteUrl ? { daexRemoteUrl } : {}),
        });
        const pinnedBinding: OpenProjectBinding = targetId && createdLocal.projectId
          ? {
              kind: "remote",
              key: remoteProjectBindingKey(targetId, createdLocal.projectId),
              targetId,
              projectId: createdLocal.projectId,
              rootPath: createdLocal.rootPath,
              displayName: trimmedName,
              runtimeName: machineName || targetId,
              hostname: "",
            }
          : {
              kind: "local",
              key: createdLocal.rootPath,
              rootPath: createdLocal.rootPath,
              displayName: trimmedName,
            };
        createdEntry = {
          ...createdLocal,
          displayName: trimmedName,
          targetId,
          binding: pinnedBinding,
        };
        createdLocalRef.current = createdEntry;
      }

      if (publishToGithub && typeof window.ade?.github?.publishCurrentProject === "function") {
        // Keep the dialog open while publishing, and pin publish to the exact created project/machine.
        setPendingPhase("publishing");
        const store = useAppStore.getState();
        if (createdEntry.binding.kind === "remote") {
          await store.switchRemoteProject(createdEntry.binding.targetId, createdEntry.binding.projectId);
        } else {
          await store.switchProjectToPath(createdEntry.rootPath);
        }
        const effectiveOwner = owner.trim() || githubWriteLogin || undefined;
        const published = await window.ade.github.publishCurrentProject({
          name: repoSlug || trimmedName,
          ...(effectiveOwner ? { owner: effectiveOwner } : {}),
          ...(description.trim() ? { description: description.trim() } : {}),
          isPrivate: visibility === "private",
        }, createdEntry.binding);
        if (published && typeof published === "object" && "ok" in published && (published as { ok?: unknown }).ok === false) {
          const message = (published as { error?: unknown }).error;
          throw new Error(typeof message === "string" && message.trim() ? message : "Couldn't publish to GitHub.");
        }
      }

      createdLocalRef.current = null;
      await onCreated({
        rootPath: createdEntry.rootPath,
        displayName: createdEntry.displayName,
        ...(createdEntry.projectId ? { projectId: createdEntry.projectId } : {}),
      });
    } catch (cause) {
      const approval = publishToGithub ? githubRepoApprovalOf(cause, repoSlug || trimmedName) : null;
      setGithubApproval(approval);
      if (!approval) setError(extractError(cause) || `${BRAND.NAME} couldn't create the project.`);
    } finally {
      setPending(false);
      setPendingPhase("idle");
    }
  }, [
    canSubmit,
    createProject,
    description,
    desktopSignedOut,
    githubWriteLogin,
    keepLocalOnly,
    machineName,
    onCreated,
    owner,
    parentDir,
    publishToGithub,
    repoSlug,
    targetId,
    trimmedName,
    visibility,
    webMode,
  ]);

  return {
    webMode,
    name,
    setName,
    repoSlug,
    repoSlugInput,
    setRepoSlug,
    settleRepoSlug,
    description,
    setDescription,
    publishToGithub,
    setPublishToGithub,
    githubStatusChecked,
    githubConnected,
    githubWriteLogin,
    handleConnectGithub,
    owner,
    setOwner,
    visibility,
    setVisibility,
    keepLocalOnly,
    setKeepLocalOnly,
    desktopSignedOut,
    parentDir,
    setParentDir,
    parentDirLoading,
    previewPath,
    storageHelperText,
    // An invalid value disables the button, so its reason shows as soon as there is text.
    nameError: submitAttempted || trimmedName ? nameError : null,
    repoNameError: submitAttempted || trimmedName || customRepoSlug ? repoNameError : null,
    ownerError: submitAttempted || owner.trim() ? ownerError : null,
    error,
    githubApproval,
    pending,
    canSubmit,
    submitLabel,
    submit,
  };
}
