import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { adeCloudBinding, openAdeCloudTabFor } from "../../../shared/adeCloud/binding";
import { BRAND } from "../../../shared/brand";
import { checkProjectFolderName } from "../../../shared/projectFolderName";
import { remoteProjectBindingKey } from "../../../shared/projectIdentity";
import type { CreateProjectInput, CreateProjectResult, OpenProjectBinding, WebCreateGithubRepoResult } from "../../../shared/types";
import { useAccountStatus } from "../../lib/account";
import { extractError } from "../../lib/format";
import { connectGithubForCloud } from "../../lib/githubConnect";
import { clearGithubReturnForm, keepGithubReturnForm, readGithubReturnForm } from "../../lib/githubReturnForm";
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
  /** GitHub has it: a retry only opens it. */
  published?: boolean;
};

const GITHUB_STATUS_TRIES = 4;
const GITHUB_STATUS_RETRY_MS = 600;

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

  // What the person typed before "Connect GitHub" left the page (web).
  const [restored] = useState(() => {
    const kept = targetId ? null : readGithubReturnForm(accountStatus.userId);
    return kept?.kind === "new-project" ? kept.form : null;
  });
  const [name, setName] = useState(restored?.name ?? "");
  // Null follows the project name. An empty string is a field the user cleared:
  // it stays empty to type in, and follows the name again (see `settleRepoSlug`).
  const [customRepoSlug, setCustomRepoSlug] = useState<string | null>(restored?.repoSlug ?? null);
  const [description, setDescription] = useState(restored?.description ?? "");

  // Publish to GitHub defaults ON when GitHub is connected, OFF when disconnected,
  // resolved once per draft so late refreshes never flip a user-touched choice.
  const [publishToGithub, setPublishToGithubState] = useState(false);
  const publishTouchedRef = useRef(false);
  const publishInitializedRef = useRef(false);
  const [githubStatusChecked, setGithubStatusChecked] = useState(false);
  const [githubWriteLogin, setGithubWriteLogin] = useState<string | null>(null);
  const [githubConnected, setGithubConnected] = useState(false);
  const [owner, setOwner] = useState(restored?.owner ?? "");
  const [visibility, setVisibility] = useState<ProjectCreationVisibility>(restored && !restored.isPrivate ? "public" : "private");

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
  // The person asked for Publish by connecting GitHub: it turns on once the account is connected.
  const [pendingConnectPublish, setPendingConnectPublish] = useState(restored != null);
  /** The folder exists and its publish failed: the person can go on without GitHub. */
  const [createdUnpublished, setCreatedUnpublished] = useState(false);
  const hostedRequestId = useRef<string | null>(null);
  useEffect(() => {
    hostedRequestId.current = null;
  }, [name, publishToGithub, keepLocalOnly, targetId]);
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
  const accountGithubSettled = !accountLoading && (!githubApp.supported || githubApp.loaded);
  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const probe = async (attempt = 1) => {
      if (!accountGithubSettled) return;
      let connected = githubApp.connected;
      let login: string | null = githubAppLogin;
      if (typeof window.ade?.github?.getStatus === "function") {
        try {
          const status = await window.ade.github.getStatus();
          const isUnknownStub = status?.authFailure?.message === "GitHub status is still loading.";
          // No answer yet is not "not connected": ask again before the default is set for good.
          if (isUnknownStub && !connected && attempt < GITHUB_STATUS_TRIES) {
            if (!cancelled) retryTimer = setTimeout(() => void probe(attempt + 1), GITHUB_STATUS_RETRY_MS * attempt);
            return;
          }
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
      if (retryTimer) clearTimeout(retryTimer);
      unsub?.();
    };
  }, [accountGithubSettled, githubApp.connected, githubAppLogin, pendingConnectPublish]);

  const handleConnectGithub = useCallback(() => {
    setPendingConnectPublish(true);
    // On the web the connect leaves this page: keep what was typed for the way back.
    if (!targetId) {
      keepGithubReturnForm(accountStatus.userId, {
        kind: "new-project",
        form: { name, repoSlug: customRepoSlug, owner, description, isPrivate: visibility === "private" },
      });
    }
    connectGithubForCloud("repo_picker");
  }, [accountStatus.userId, customRepoSlug, description, name, owner, targetId, visibility]);

  const setPublishToGithub = useCallback((next: boolean) => {
    publishTouchedRef.current = true;
    if (next && !githubConnected) {
      handleConnectGithub();
      return;
    }
    // Turned off by hand: a connect that finishes later must not turn it back on.
    if (!next) setPendingConnectPublish(false);
    setPublishToGithubState(next);
    if (next) setKeepLocalOnlyState(false);
  }, [githubConnected, handleConnectGithub]);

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

  const cancel = useCallback((close: () => void) => {
    clearGithubReturnForm();
    close();
  }, []);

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

  const finishLocalCreation = useCallback(async (created: RetainedLocalCreation) => {
    await onCreated({
      rootPath: created.rootPath,
      displayName: created.displayName,
      ...(created.projectId ? { projectId: created.projectId } : {}),
    });
    createdLocalRef.current = null;
  }, [onCreated]);

  /** Opens the folder a failed publish left, as it is. Publish stays in the top bar for later. */
  const openWithoutGithub = useCallback(async () => {
    const created = createdLocalRef.current;
    if (!created || pending) return;
    setPending(true);
    setError(null);
    setGithubApproval(null);
    try {
      await finishLocalCreation(created);
    } catch (cause) {
      setError(extractError(cause) || `${BRAND.NAME} couldn't open the project.`);
    } finally {
      setPending(false);
    }
  }, [finishLocalCreation, pending]);

  const submit = useCallback(async (existingEmptyRepo = false) => {
    setSubmitAttempted(true);
    if (!canSubmit) return;
    setPending(true);
    setPendingPhase("creating");
    setError(null);
    setGithubApproval(null);
    setCreatedUnpublished(false);
    try {
      // Web (no local folder required): either create + register GitHub repo directly,
      // or create a private DAEX-hosted project on the account directory.
      if (webMode && !targetId) {
        clearGithubReturnForm();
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
            const directApi = window.ade?.githubDirect;
            if (typeof directApi?.createProjectRepository !== "function") {
              throw new Error("Creating a GitHub repository from the web requires updating DAEX.");
            }
            const createdRepo = await directApi.createProjectRepository({
              owner: requestedOwner || null,
              name: requestedName,
              ...(description.trim() ? { description: description.trim() } : {}),
              isPrivate: wantPrivate,
              personalLogin: githubWriteLogin,
              existingEmptyRepo,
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
            requestId: hostedRequestId.current ??= crypto.randomUUID(),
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
        hostedRequestId.current = null;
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
        const createLocal = createProject ?? window.ade.project.createLocal;
        const effectiveParent = parentDir.trim()
          || (await getDefaultProjectsFolder(targetId))
          || (await window.ade.project.getDefaultParentDir().catch(() => ""));
        if (!effectiveParent) {
          setError("Choose a folder for the new project.");
          return;
        }
        let daexRemoteUrl: string | undefined;
        if (!publishToGithub && !keepLocalOnly && !desktopSignedOut) {
          const preflight = { name: trimmedName, parentDir: effectiveParent, validateOnly: true };
          await createLocal(preflight);
          const hostedStartedAt = Date.now();
          try {
            const hosted = await createHostedProject({
              name: trimmedName,
              initialSeed: false,
              requestId: hostedRequestId.current ??= crypto.randomUUID(),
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

        const createdLocal: CreateProjectResult & { projectId?: string } = await createLocal({
          name: trimmedName,
          parentDir: effectiveParent,
          initialCommit: true,
          ...(daexRemoteUrl ? { daexRemoteUrl } : {}),
        });
        hostedRequestId.current = null;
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

      if (publishToGithub && !createdEntry.published && typeof window.ade?.github?.publishCurrentProject === "function") {
        // Publish to the project just made, by its own address. This window
        // stays in front until it worked, so an error or an approval shows here.
        setPendingPhase("publishing");
        if (createdEntry.binding.kind === "local") {
          // This window may only reach a folder it has open: open it behind Home.
          await useAppStore.getState().switchProjectToPath(createdEntry.rootPath, { behindHome: true });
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
        createdEntry.published = true;
      }

      await finishLocalCreation(createdEntry);
    } catch (cause) {
      setCreatedUnpublished(publishToGithub && createdLocalRef.current != null && !createdLocalRef.current.published);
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
    finishLocalCreation,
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
    cancel,
    openWithoutGithub: createdUnpublished ? () => void openWithoutGithub() : undefined,
    pending,
    canSubmit,
    submitLabel,
    submit: () => submit(),
    useExistingRepo: webMode && !targetId ? () => void submit(true) : undefined,
  };
}
