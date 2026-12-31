import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BRAND } from "../../../shared/brand";
import { checkProjectFolderName } from "../../../shared/projectFolderName";
import { remoteProjectBindingKey } from "../../../shared/projectIdentity";
import { isCodedError, parseCodedErrorMessage } from "../../../shared/codedError";
import type { CreateProjectInput, CreateProjectResult, OpenProjectBinding, WebCreateGithubRepoResult } from "../../../shared/types";
import { useAccountStatus } from "../../lib/account";
import { extractError } from "../../lib/format";
import { connectGithubForCloud } from "../../lib/githubConnect";
import { clearGithubReturnForm, keepGithubReturnForm, readGithubReturnForm } from "../../lib/githubReturnForm";
import {
  getDefaultProjectsFolder,
  repoSlugFromProjectName,
  validateGithubOwner,
  validateGithubRepoName,
} from "../../lib/projectActions";
import { useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { isWebClientMode } from "../../lib/webClientMode";
import { noteAccountProjectChange } from "../../state/accountProjectListClient";
import { adeCloudProjectOf } from "../../state/adeCloudTabs";
import { useAppStore } from "../../state/appStore";
import { arePathsEqual } from "../../lib/pathUtils";
import { reportQuietFailure } from "../../lib/quietFailure";
import { usePendingGithubRepo } from "../../webclient/github/repositoryCreate";
import { githubRepoApprovalOf, type GithubRepoApproval } from "./GithubRepoApprovalBanner";
import { githubStatusPinOn, isGithubStatusLoading } from "./githubMachineStatus";
import { createHostedProjectTracked, openCreatedCloudProject } from "./hostedProjectCreate";
import { joinMachinePath } from "./projectCopies";
import { addRepoToAccount } from "./useAddToAccount";

type RetainedWebGithubRepo = WebCreateGithubRepoResult & {
  accountUserId: string | null;
  requestedOwner: string;
  requestedName: string;
};

/** A folder made for GitHub whose publish or open did not finish: the same form continues with it. */
type RetainedLocalCreation = CreateProjectResult & {
  displayName: string;
  projectId?: string;
  targetId: string | null;
  /** The parent folder the form named. Another one asks for another folder. */
  parentDir: string;
  /** What the folder was made as: a GitHub folder has no DAEX remote, so it does not sync by itself. */
  storage: StorageChoice;
  binding: OpenProjectBinding;
  /** GitHub has it: a retry only opens it. */
  published?: boolean;
};

/** Where the project's code is kept. */
type StorageChoice = "github" | "daex" | "local";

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

function sameParentFolder(left: string, right: string): boolean {
  return left === right || (left !== "" && right !== "" && arePathsEqual(left, right));
}

/** The sentence of a failure: without the code a service put before it. */
function failureText(cause: unknown): string {
  const parsed = parseCodedErrorMessage(cause);
  return parsed.code?.includes("_") ? parsed.message : extractError(cause);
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
  /** ADE Web with no computer: the browser's own account makes the project. */
  const serverless = webMode && !targetId;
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

  // What the person picked, and null until they pick. A late GitHub answer sets
  // only the default under it: Publish starts ON when GitHub is connected.
  const [storageChoice, setStorageChoice] = useState<StorageChoice | null>(null);
  const [defaultPublish, setDefaultPublish] = useState<boolean | null>(null);
  const publishToGithub = storageChoice ? storageChoice === "github" : defaultPublish === true;
  const [githubStatusChecked, setGithubStatusChecked] = useState(false);
  const [githubWriteLogin, setGithubWriteLogin] = useState<string | null>(null);
  const [githubConnected, setGithubConnected] = useState(false);
  const [owner, setOwner] = useState(restored?.owner ?? "");
  const [visibility, setVisibility] = useState<ProjectCreationVisibility>(restored && !restored.isPrivate ? "public" : "private");

  // Desktop-only: keep strictly local until published. Signed-out desktop locks ON.
  const desktopSignedOut = !webMode && !accountLoading && !accountStatus.signedIn;
  const keepLocalOnly = !webMode && !publishToGithub && (desktopSignedOut || storageChoice === "local");

  const [parentDir, setParentDir] = useState("");
  const [parentDirLoading, setParentDirLoading] = useState(!webMode);
  const [pending, setPending] = useState(false);
  const [pendingPhase, setPendingPhase] = useState<"idle" | "creating" | "publishing">("idle");
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [repoNameTaken, setRepoNameTaken] = useState(false);
  /** GitHub asks the person to approve repository creation: shown in place of `error`. */
  const [githubApproval, setGithubApproval] = useState<GithubRepoApproval | null>(null);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  // The person asked for Publish by connecting GitHub: it turns on once the account is connected.
  const [pendingConnectPublish, setPendingConnectPublish] = useState(restored != null);
  const [retainedLocal, setRetainedLocal] = useState<RetainedLocalCreation | null>(null);
  const hostedRequestId = useRef<string | null>(null);
  useEffect(() => {
    hostedRequestId.current = null;
  }, [name, publishToGithub, keepLocalOnly, targetId]);
  const createdWebRepoRef = useRef<RetainedWebGithubRepo | null>(null);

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
    if (serverless) {
      setParentDirLoading(false);
      return undefined;
    }
    let cancelled = false;
    setParentDirLoading(true);
    const read = async () => {
      const fromSetting = await getDefaultProjectsFolder(targetId);
      if (fromSetting) return fromSetting;
      // Without its own reader, another computer's default folder is unknown: this one's says nothing about it.
      const fallbackFn = loadDefaultParentRef.current ?? (targetId ? undefined : window.ade?.project?.getDefaultParentDir);
      if (typeof fallbackFn !== "function") return "";
      return fallbackFn().catch((cause: unknown) => {
        reportQuietFailure("project_flow", "default_parent_folder", cause);
        return "";
      });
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
  }, [serverless, targetId]);

  // Who publishes: ADE Web with no computer uses the browser account's own
  // GitHub connection and asks no computer. Any other project is published by
  // the computer it is made on, so that computer's answer counts.
  const githubAppLogin = githubApp.status?.githubLogin ?? null;
  const accountGithubSettled = !accountLoading && (!githubApp.supported || githubApp.loaded);
  useEffect(() => {
    if (!accountGithubSettled) return undefined;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe: (() => void) | undefined;
    const apply = (connected: boolean, login: string | null) => {
      if (cancelled) return;
      setGithubConnected(connected);
      setGithubWriteLogin(login);
      if (login) setOwner((current) => current || login);
      setGithubStatusChecked(true);
      setDefaultPublish((current) => current ?? connected);
      if (connected && pendingConnectPublish) {
        setPendingConnectPublish(false);
        setStorageChoice("github");
      }
    };
    const applyAccount = () => apply(githubApp.connected, githubAppLogin);
    if (serverless) {
      applyAccount();
      return () => {
        cancelled = true;
      };
    }
    const probe = async (pin: OpenProjectBinding | null, attempt = 1) => {
      const status = await window.ade.github.getStatus({ forceRefresh: pendingConnectPublish && githubApp.connected }, pin);
      if (cancelled) return;
      if (isGithubStatusLoading(status)) {
        // No answer yet is not "not connected": ask again before the default is set for good.
        if (!githubApp.connected && attempt < GITHUB_STATUS_TRIES) {
          retryTimer = setTimeout(() => void probe(pin, attempt + 1).catch(failed), GITHUB_STATUS_RETRY_MS * attempt);
        } else applyAccount();
        return;
      }
      // An older computer does not say whether it has the account's connection.
      const accountApp = status.accountApp ? status.accountApp : { connected: githubApp.connected, githubLogin: githubAppLogin };
      apply(
        status.connected || accountApp.connected === true,
        (status.connected ? status.writeUserLogin || status.userLogin : null) || (accountApp.connected ? accountApp.githubLogin ?? null : null),
      );
    };
    const failed = (cause: unknown) => {
      if (cancelled) return;
      reportQuietFailure("project_flow", "github_status", cause);
      applyAccount();
    };
    const run = async () => {
      if (typeof window.ade?.github?.getStatus !== "function") return applyAccount();
      const pin = await githubStatusPinOn(targetId);
      if (cancelled) return;
      if (pin === undefined) return applyAccount();
      unsubscribe = window.ade.github.onStatusChanged?.(() => void probe(pin).catch(failed), pin);
      await probe(pin);
    };
    void run().catch(failed);
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      unsubscribe?.();
    };
  }, [accountGithubSettled, githubApp.connected, githubAppLogin, pendingConnectPublish, serverless, targetId]);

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

  /** Connects or switches GitHub for account verification without flipping a private DAEX project to GitHub publish. */
  const handleVerifyGithub = useCallback((options?: { pickAccount?: boolean }) => {
    if (!targetId) {
      keepGithubReturnForm(accountStatus.userId, {
        kind: "new-project",
        form: { name, repoSlug: customRepoSlug, owner, description, isPrivate: visibility === "private" },
      });
    }
    connectGithubForCloud("tool_gate", { waitingToast: true, ...(options?.pickAccount ? { pickAccount: true } : {}) });
  }, [accountStatus.userId, customRepoSlug, description, name, owner, targetId, visibility]);

  const setPublishToGithub = useCallback((next: boolean) => {
    if (next && !githubConnected) {
      handleConnectGithub();
      return;
    }
    // Turned off by hand: a connect that finishes later must not turn it back on.
    if (!next) setPendingConnectPublish(false);
    setStorageChoice(next ? "github" : "daex");
  }, [githubConnected, handleConnectGithub]);

  const setKeepLocalOnly = useCallback((next: boolean) => {
    if (desktopSignedOut) return;
    // A connect that finishes later must not publish what the person keeps here.
    if (next) setPendingConnectPublish(false);
    setStorageChoice(next ? "local" : "daex");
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

  // The folder an earlier try made, while the form still asks for that folder.
  const retainedHere = retainedLocal
    && retainedLocal.targetId === targetId
    && retainedLocal.displayName === trimmedName
    && sameParentFolder(retainedLocal.parentDir, parentDir.trim())
    ? retainedLocal
    : null;

  const previewPath = useMemo(() => {
    if (serverless) return "";
    if (retainedHere) return retainedHere.rootPath;
    if (!parentDir) return trimmedName;
    return trimmedName ? joinMachinePath(parentDir, trimmedName) : parentDir;
  }, [parentDir, retainedHere, serverless, trimmedName]);

  const requestedOwner = (owner.trim() || githubWriteLogin || "").trim();
  const requestedName = repoSlug || trimmedName;
  /** GitHub never answered a create of this repository: the next press looks for it first. */
  const pendingRepo = usePendingGithubRepo(serverless && publishToGithub ? accountStatus.userId : null, requestedOwner, requestedName);
  const checkGithubFirst = pendingRepo?.state === "unconfirmed";

  const cancel = useCallback((close: () => void) => {
    clearGithubReturnForm();
    close();
  }, []);

  const canSubmit = !pending
    && (githubStatusChecked || storageChoice != null)
    && !unavailableReason
    && !nameError
    && !repoNameError
    && !ownerError
    && (webMode || !parentDirLoading);

  const submitLabel = pending
    ? (pendingPhase === "publishing" ? "Publishing to GitHub..." : "Creating...")
    : checkGithubFirst
      ? "Check GitHub"
    : publishToGithub && visibility === "public"
      ? "Create public repository"
      : "Create project";

  const finishLocalCreation = useCallback(async (created: RetainedLocalCreation) => {
    await onCreated({
      rootPath: created.rootPath,
      displayName: created.displayName,
      ...(created.projectId ? { projectId: created.projectId } : {}),
    });
    setRetainedLocal(null);
  }, [onCreated]);

  /** Opens the folder a failed publish left, as it is. Publish stays in the top bar for later. */
  const openWithoutGithub = useCallback(async () => {
    if (!retainedHere || pending) return;
    setPending(true);
    setError(null);
    setErrorCode(null);
    setGithubApproval(null);
    try {
      await finishLocalCreation(retainedHere);
    } catch (cause) {
      setErrorCode(parseCodedErrorMessage(cause).code ?? null);
      setError(failureText(cause) || `${BRAND.NAME} couldn't open the project.`);
    } finally {
      setPending(false);
    }
  }, [finishLocalCreation, pending, retainedHere]);

  /** The GitHub repository for a web project: the one an earlier try made, else a new one. */
  const webGithubRepo = async (existingEmptyRepo: boolean): Promise<RetainedWebGithubRepo> => {
    const isPrivate = visibility === "private";
    const accountUserId = accountStatus.userId ?? null;
    const made = createdWebRepoRef.current;
    if (
      made
      && made.accountUserId === accountUserId
      && made.requestedOwner.toLowerCase() === requestedOwner.toLowerCase()
      && made.requestedName.toLowerCase() === requestedName.toLowerCase()
    ) {
      if (made.isPrivate !== isPrivate) {
        throw new Error(
          `${made.owner}/${made.name} was already created as ${made.isPrivate ? "private" : "public"}. Keep that visibility to finish adding it, or choose a different repository name.`,
        );
      }
      return made;
    }
    const createRepository = window.ade?.githubDirect?.createProjectRepository;
    if (typeof createRepository !== "function") {
      throw new Error("Creating a GitHub repository from the web requires updating DAEX.");
    }
    const created = await createRepository({
      owner: requestedOwner || null,
      name: requestedName,
      ...(description.trim() ? { description: description.trim() } : {}),
      isPrivate,
      personalLogin: githubWriteLogin,
      existingEmptyRepo,
    });
    const repo = { ...created, accountUserId, requestedOwner, requestedName };
    createdWebRepoRef.current = repo;
    return repo;
  };

  /** ADE Web with no computer: a GitHub repository added to the account, or a project DAEX keeps. */
  const submitWeb = async (existingEmptyRepo: boolean) => {
    if (publishToGithub) {
      setPendingPhase("publishing");
      const repo = await webGithubRepo(existingEmptyRepo);
      const { answer, accountChanged } = await addRepoToAccount(repo.htmlUrl);
      if (accountChanged) return;
      if (!answer.ok) {
        throw new Error(answer.message || "Created the GitHub repository, but couldn't add it to your account. Try again.");
      }
      createdWebRepoRef.current = null;
      noteAccountProjectChange({ added: answer.project });
      await onCreated(await openCreatedCloudProject(adeCloudProjectOf(answer.project), trimmedName));
    } else {
      const { project, remoteUrl } = await createHostedProjectTracked({
        name: trimmedName,
        initialSeed: true,
        requestId: hostedRequestId.current ??= crypto.randomUUID(),
      });
      hostedRequestId.current = null;
      await onCreated(await openCreatedCloudProject({
        accountProjectId: project.id,
        displayName: project.name || trimmedName,
        gitOriginUrl: remoteUrl,
        iconDataUrl: null,
      }, trimmedName));
    }
    clearGithubReturnForm();
  };

  /** Makes the folder on this computer or `targetId`, with its private DAEX remote when it syncs. */
  const createLocalFolder = async (): Promise<RetainedLocalCreation> => {
    const createLocal = createProject ?? window.ade.project.createLocal;
    const effectiveParent = parentDir.trim()
      || (await getDefaultProjectsFolder(targetId))
      || (targetId ? "" : await window.ade.project.getDefaultParentDir().catch((cause: unknown) => {
        reportQuietFailure("project_flow", "default_parent_folder", cause);
        return "";
      }));
    if (!effectiveParent) throw new Error("Choose a folder for the new project.");
    const storage: StorageChoice = publishToGithub ? "github" : keepLocalOnly || desktopSignedOut ? "local" : "daex";
    let daexRemoteUrl: string | undefined;
    if (storage === "daex") {
      await createLocal({ name: trimmedName, parentDir: effectiveParent, validateOnly: true });
      daexRemoteUrl = (await createHostedProjectTracked({
        name: trimmedName,
        initialSeed: false,
        requestId: hostedRequestId.current ??= crypto.randomUUID(),
      })).remoteUrl;
    }
    const created: CreateProjectResult & { projectId?: string } = await createLocal({
      name: trimmedName,
      parentDir: effectiveParent,
      initialCommit: true,
      ...(daexRemoteUrl ? { daexRemoteUrl } : {}),
    });
    hostedRequestId.current = null;
    return {
      ...created,
      displayName: trimmedName,
      targetId,
      parentDir: parentDir.trim(),
      storage,
      binding: targetId && created.projectId
        ? {
            kind: "remote",
            key: remoteProjectBindingKey(targetId, created.projectId),
            targetId,
            projectId: created.projectId,
            rootPath: created.rootPath,
            displayName: trimmedName,
            runtimeName: machineName || targetId,
            hostname: "",
          }
        : { kind: "local", key: created.rootPath, rootPath: created.rootPath, displayName: trimmedName },
    };
  };

  /** This desktop, or a computer (`targetId`): a folder there, then GitHub when asked for. */
  const submitDesktop = async () => {
    // The folder of a failed publish or local-only create has no DAEX remote.
    // Opening it as synced would sync nothing, so changing storage takes an explicit action.
    if (retainedHere && !retainedHere.published && !publishToGithub && !keepLocalOnly) {
      if (retainedHere.storage === "github") {
        throw new Error(`The folder is at ${retainedHere.rootPath} and does not sync. Turn on Publish to GitHub to try again, or open it without GitHub.`);
      }
      if (retainedHere.storage === "local" && !desktopSignedOut) {
        throw new Error(`The folder is at ${retainedHere.rootPath} and stays only on this computer. Check "Keep only on this computer" to open it, or choose another folder to sync privately.`);
      }
    }
    let created = retainedHere;
    if (!created) {
      created = await createLocalFolder();
      setRetainedLocal(created);
    }
    if (publishToGithub && !created.published) {
      // Publish to the project just made, by its own address. This window
      // stays in front until it worked, so an error or an approval shows here.
      setPendingPhase("publishing");
      if (created.binding.kind === "local") {
        // This window may only reach a folder it has open: open it behind Home.
        await useAppStore.getState().switchProjectToPath(created.rootPath, { behindHome: true });
      }
      await window.ade.github.publishCurrentProject({
        name: requestedName,
        ...(requestedOwner ? { owner: requestedOwner } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        isPrivate: visibility === "private",
      }, created.binding);
      created = { ...created, published: true };
      setRetainedLocal(created);
    }
    await finishLocalCreation(created);
  };

  const submit = async (existingEmptyRepo = false) => {
    setSubmitAttempted(true);
    if (!canSubmit) return;
    setPending(true);
    setPendingPhase("creating");
    setError(null);
    setErrorCode(null);
    setRepoNameTaken(false);
    setGithubApproval(null);
    try {
      await (serverless ? submitWeb(existingEmptyRepo) : submitDesktop());
    } catch (cause) {
      const approval = publishToGithub ? githubRepoApprovalOf(cause, requestedName) : null;
      setGithubApproval(approval);
      setRepoNameTaken(Boolean(!approval && serverless && publishToGithub && isCodedError(cause, "repo_name_taken")));
      if (!approval) {
        setErrorCode(parseCodedErrorMessage(cause).code ?? null);
        setError(failureText(cause) || `${BRAND.NAME} couldn't create the project.`);
      }
    } finally {
      setPending(false);
      setPendingPhase("idle");
    }
  };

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
    handleVerifyGithub,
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
    // An invalid value disables the button, so its reason shows as soon as there is text.
    nameError: submitAttempted || trimmedName ? nameError : null,
    repoNameError: submitAttempted || trimmedName || customRepoSlug ? repoNameError : null,
    ownerError: submitAttempted || owner.trim() ? ownerError : null,
    error,
    errorCode,
    githubApproval,
    cancel,
    openWithoutGithub: retainedHere && !retainedHere.published && (publishToGithub || retainedHere.storage === "github")
      ? () => void openWithoutGithub() : undefined,
    /** What is known of a repository GitHub never confirmed: `unconfirmed` checks first, `not_found` may create. */
    pendingRepoState: pendingRepo?.state ?? null,
    canUseExistingRepo: Boolean(serverless && publishToGithub && repoNameTaken),
    pending,
    canSubmit,
    submitLabel,
    submit: () => submit(),
    useExistingRepo: serverless ? () => void submit(true) : undefined,
  };
}
