import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowSquareOut,
  Check,
  CheckCircle,
  Copy,
  GlobeHemisphereWest,
  Key,
  LockSimple,
  SpinnerGap,
} from "@phosphor-icons/react";
import type { GitHubStatus, OpenProjectBinding, PublishProjectErrorCode, PublishProjectResult } from "../../../shared/types";
import { extractCodeFromMessage, parseCodedErrorMessage } from "../../lib/codedError";
import { openConnectionsPanel } from "../../lib/connectionsPanel";
import { extractError } from "../../lib/format";
import { useAccountStatus } from "../../lib/account";
import { connectGithubForCloud } from "../../lib/githubConnect";
import { clearGithubReturnForm, keepGithubReturnForm, type PublishFormDraft } from "../../lib/githubReturnForm";
import { describeGithubPatVerification } from "../../lib/githubIntegrationStatus";
import { useGithubConnectMode } from "../../lib/githubConnectMode";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";
import { GITHUB_CREDENTIAL_STORE_UNREADABLE_COPY } from "../../../shared/types";
import { GITHUB_OWNER_NOT_FOUND_CODE } from "../../../shared/githubApiPath";
import { Dialog, type DialogAction } from "../ui/dialog";
import { Banner, noticeKindModel, type NoticeKind } from "../ui/notice";
import { BrandMark } from "../terminals/workToolBrandMarks";
import "./projectFlow.css";
import "./PublishToGitHubDialog.css";
import { useAppStore } from "../../state/appStore";
import { useOnlineCopyPins } from "../../state/repositoryScope";
import { isWebClientMode } from "../../lib/webClientMode";
import { BRAND } from "../../../shared/brand";
import type {
  PublishCredentialSource,
  PublishStorageKind,
  PublishTrigger,
} from "../../../shared/types/productAnalytics";
import { githubStatusHasWriteCredential } from "../../lib/githubIntegrationStatus";
import { useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { GithubConnectBox, GithubRepoFields } from "./GithubRepoFields";
import { GITHUB_REPO_APPROVAL_CODE, GithubRepoApprovalBanner, githubRepoApprovalOf, type GithubRepoApproval } from "./GithubRepoApprovalBanner";
import {
  capturePublishToGithub,
  classifyPublishFailureKind,
  normalizePublishCredentialSource,
} from "./publishAnalytics";

const GITHUB_CLASSIC_TOKEN_NEW_URL =
  `https://github.com/settings/tokens/new?description=${BRAND.NAME}%20desktop%20PR%20workflows&scopes=repo,workflow`;

export type PublishToGitHubDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultRepoName: string;
  /** Runs once the repository exists (before the person closes the done screen). */
  onPublished: (result: PublishProjectResult, pin: OpenProjectBinding) => void;
  /** The computers that clone the project once it is published: the description names them. */
  copyToNames?: readonly string[];
  /** Current project storage backing before publish (`daex` vs `local`). */
  storageKind?: PublishStorageKind;
  /** A DAEX-hosted project the account publishes from the web, by its account id. No computer has to be on. */
  hostedBinding?: OpenProjectBinding | null;
  /** What the person typed before "Connect GitHub" left the page. */
  restoredForm?: PublishFormDraft | null;
  /** Which UI entry point opened the dialog. */
  trigger?: PublishTrigger;
};

type PublishError = { code: string; message: string; detail?: string; approval?: GithubRepoApproval };
type TokenError = { message: string; kind: NoticeKind };

/** As wide as Add a project, so the same fields read the same. */
const DIALOG_WIDTH = 540;

type NameValidation = { ok: true } | { ok: false; reason: string };
type OwnerValidation = { ok: true } | { ok: false; reason: string };

const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

function validateRepoName(rawName: string): NameValidation {
  const name = rawName.trim();
  if (name.length === 0) return { ok: false, reason: "Enter a repository name" };
  if (name.length > 100) return { ok: false, reason: "Name must be 100 characters or fewer" };
  if (name.startsWith(".")) return { ok: false, reason: "Name cannot start with a dot" };
  if (name.includes("..")) return { ok: false, reason: "Name cannot contain '..'" };
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    return { ok: false, reason: "Use letters, numbers, '-', '_' or '.'" };
  }
  return { ok: true };
}

function validateOwner(rawOwner: string): OwnerValidation {
  const owner = rawOwner.trim();
  if (owner.length === 0) return { ok: true };
  if (owner.length > 39) return { ok: false, reason: "Owner must be 39 characters or fewer" };
  if (!OWNER_PATTERN.test(owner)) {
    return { ok: false, reason: "Use a GitHub user or organization name" };
  }
  return { ok: true };
}

/** GitHub's own "New repository" form, filled in. */
function newGithubRepoUrl(name: string, owner: string, isPrivate: boolean): string {
  return `https://github.com/new?name=${encodeURIComponent(name)}${owner ? `&owner=${encodeURIComponent(owner)}` : ""}&visibility=${isPrivate ? "private" : "public"}`;
}

function detectTokenType(token: string): "classic" | "fine-grained" | "unknown" {
  if (token.startsWith("github_pat_")) return "fine-grained";
  if (token.startsWith("ghp_")) return "classic";
  return "unknown";
}

const TOKEN_TYPE_LABEL: Record<ReturnType<typeof detectTokenType>, string> = {
  classic: "Classic token",
  "fine-grained": "Fine-grained token",
  unknown: "Unknown format",
};

const DESTINATION_NOT_EMPTY: PublishProjectErrorCode = "destination_not_empty";
const PUBLIC_NEEDS_DESKTOP: PublishProjectErrorCode = "public_publish_requires_desktop";

/** The web can't read the whole history for secrets, so a public publish starts on a computer. */
const PUBLIC_NEEDS_DESKTOP_NOTE =
  `To publish publicly, open this project in ${BRAND.NAME} on your computer. It checks the full history for secrets first. You can publish privately from here.`;

/**
 * Answers about the project or the chosen name, not failures: the project
 * already has a remote, or the name is taken. A warning with nothing to report.
 */
const PUBLISH_STATE_CODES = new Set<string>([
  "remote_already_exists",
  "repo_name_taken",
  DESTINATION_NOT_EMPTY,
  PUBLIC_NEEDS_DESKTOP,
  GITHUB_OWNER_NOT_FOUND_CODE,
]);

/**
 * The login a publish runs as: the write credential's, which the service
 * compares the owner against, falling back to the read login for runtimes that
 * predate `writeUserLogin`.
 */
function publishLogin(status: GitHubStatus): string | null {
  const appLogin = status.accountApp?.connected ? status.accountApp.githubLogin : null;
  if (!status.connected) return appLogin;
  return status.writeUserLogin || status.userLogin || appLogin;
}

/** GitHub's avatar for a login, or the GitHub mark while the owner is blank or not a login yet. */
function OwnerAvatar({ login, size = 20 }: { login: string; size?: number }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [login]);
  if (!login || failed || !OWNER_PATTERN.test(login)) {
    return (
      <span className="ade-gh-publish-avatar" data-fallback="true" style={{ width: size, height: size }}>
        <BrandMark brand="github" size={Math.round(size * 0.7)} />
      </span>
    );
  }
  return (
    <img
      className="ade-gh-publish-avatar"
      src={`https://avatars.githubusercontent.com/${encodeURIComponent(login)}?size=${size * 2}`}
      alt=""
      width={size}
      height={size}
      onError={() => setFailed(true)}
    />
  );
}

export function PublishToGitHubDialog({
  open,
  onOpenChange,
  defaultRepoName,
  onPublished,
  storageKind = "local",
  hostedBinding = null,
  restoredForm = null,
  trigger = "dialog",
}: PublishToGitHubDialogProps) {
  // Publish is offered for a project with no GitHub remote, which has one
  // copy: the tab's. Every call goes to that copy's machine. On the web the
  // account itself publishes a project synced with DAEX, with the account's
  // GitHub connection: no computer has to be on, and `hostedBinding` names the project.
  const accountPublishes = isWebClientMode() && (hostedBinding != null || storageKind === "daex");
  const onlinePin = useOnlineCopyPins(open)[0] ?? null;
  const openBinding = useAppStore((state) => state.projectBinding);
  const pin = hostedBinding ?? onlinePin ?? (accountPublishes ? openBinding : null);
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const [owner, setOwner] = useState("");
  const [name, setName] = useState(defaultRepoName);
  const [description, setDescription] = useState("");
  const [isPrivate, setIsPrivate] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<PublishError | null>(null);
  const [success, setSuccess] = useState<PublishProjectResult | null>(null);
  // What the form asked for, shown when an older runtime doesn't report the repo's own visibility.
  const [publishedPrivate, setPublishedPrivate] = useState(true);

  const [connectMode, setConnectMode] = useState(false);
  const githubCliOnly = useGithubConnectMode().mode === "cli_only";
  const [tokenDraft, setTokenDraft] = useState("");
  const [tokenSaving, setTokenSaving] = useState(false);
  const [checkingGh, setCheckingGh] = useState(false);
  const [tokenError, setTokenError] = useState<TokenError | null>(null);
  const [storeUnreadable, setStoreUnreadable] = useState(false);
  const [credentialSource, setCredentialSource] = useState<PublishCredentialSource>("none");
  /** "disconnected" only when the project's computer says so; until then the form shows. */
  const [connection, setConnection] = useState<"unknown" | "connected" | "disconnected">("unknown");
  const githubApp = useGithubAccountApp();
  const [copiedUrl, setCopiedUrl] = useState(false);
  const attemptedRef = useRef(false);
  const { status: accountStatus } = useAccountStatus();
  const restoredFormRef = useRef(restoredForm);
  restoredFormRef.current = restoredForm;

  const connectButtonRef = useRef<HTMLButtonElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const ownerRef = useRef<HTMLInputElement | null>(null);
  const tokenRef = useRef<HTMLInputElement | null>(null);
  const doneButtonRef = useRef<HTMLButtonElement | null>(null);
  const copyResetTimerRef = useRef<number | null>(null);

  const applyStatus = useCallback((status: GitHubStatus) => {
    setCredentialSource(normalizePublishCredentialSource(status.writeAuthSource ?? status.authSource));
    const login = publishLogin(status);
    // The status read can answer after the user has typed an owner; keep theirs.
    if (login) setOwner((current) => (current.trim() ? current : login));
    // "Not connected" would be a guess for an unreadable store: it reports no
    // credential whether or not one is saved.
    const unreadable = status.credentialStoreUnreadable === true;
    setStoreUnreadable(unreadable);
    if (status.authFailure?.message === "GitHub status is still loading.") return;
    setConnection(status.connected || status.accountApp?.connected || unreadable ? "connected" : "disconnected");
  }, []);

  // Reset all local state whenever the dialog opens.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const restored = restoredFormRef.current;
    setOwner(restored?.owner ?? "");
    setName(restored?.name.trim() ? restored.name : defaultRepoName);
    setDescription(restored?.description ?? "");
    setIsPrivate(restored?.isPrivate ?? true);
    setPending(false);
    setError(null);
    setSuccess(null);
    setConnectMode(false);
    setTokenDraft("");
    setTokenSaving(false);
    setCheckingGh(false);
    setTokenError(null);
    setStoreUnreadable(false);
    setCredentialSource("none");
    setConnection("unknown");
    setCopiedUrl(false);
    if (copyResetTimerRef.current != null) {
      window.clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = null;
    }
    attemptedRef.current = false;
    if (!pinRef.current || accountPublishes) return undefined;
    void window.ade.github.getStatus({ forceRefresh: false }, pinRef.current).then((status) => {
      if (!cancelled) applyStatus(status);
    }).catch(() => {});
    return () => {
      cancelled = true;
      if (copyResetTimerRef.current != null) {
        window.clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
    };
  }, [accountPublishes, applyStatus, open, defaultRepoName, pin?.key]);

  // The account publishes: its own GitHub connection decides the form and the owner.
  const accountLogin = githubApp.status?.githubLogin ?? null;
  const accountConnectionKnown = accountPublishes && githubApp.supported && githubApp.loaded;
  useEffect(() => {
    if (!open || !accountConnectionKnown) return;
    setCredentialSource(githubApp.connected ? "account_app" : "none");
    setConnection(githubApp.connected ? "connected" : "disconnected");
    if (accountLogin) setOwner((current) => (current.trim() ? current : accountLogin));
  }, [accountConnectionKnown, accountLogin, githubApp.connected, open, pin?.key]);

  // GitHub connected while the dialog is open (its button, or anywhere else): the form follows.
  const waitsForConnect = open && connection === "disconnected";
  useEffect(() => {
    if (!waitsForConnect || accountPublishes || !pinRef.current) return undefined;
    let cancelled = false;
    const read = (forceRefresh: boolean) => {
      void window.ade.github.getStatus({ forceRefresh }, pinRef.current).then((status) => {
        if (!cancelled) applyStatus(status);
      }).catch(() => {});
    };
    if (githubApp.connected) read(true);
    // The change already refreshed the computer's answer; a forced read here would announce another one.
    const unsubscribe = window.ade.github.onStatusChanged?.(() => read(false));
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [accountPublishes, applyStatus, githubApp.connected, waitsForConnect]);

  const ownerValidation = useMemo(() => validateOwner(owner), [owner]);
  const validation = useMemo(() => validateRepoName(name), [name]);
  const trimmedOwner = owner.trim();
  const trimmedName = name.trim();
  const publicNeedsDesktop = accountPublishes && !isPrivate;
  const canSubmit = ownerValidation.ok && validation.ok && !pending && pin != null && !publicNeedsDesktop;

  const handleSubmit = useCallback(async (existingEmptyRepo = false) => {
    const pin = pinRef.current;
    if (!ownerValidation.ok || !validation.ok || pending || !pin || publicNeedsDesktop) return;
    // The way round a missing permission stays on screen until one attempt works.
    const openApproval = error?.approval;
    setPending(true);
    setError(null);
    attemptedRef.current = true;
    capturePublishToGithub({
      stage: "started",
      storageKind,
      credentialSource,
      trigger,
    });
    try {
      const result = await window.ade.github.publishCurrentProject({
        ...(existingEmptyRepo ? { existingEmptyRepo } : {}),
        ...(trimmedOwner ? { owner: trimmedOwner } : {}),
        name: trimmedName,
        description: description.trim() || undefined,
        isPrivate,
      }, pin);
      setPublishedPrivate(isPrivate);
      setSuccess(result);
      capturePublishToGithub({
        stage: "completed",
        storageKind,
        credentialSource,
        trigger,
      });
      onPublished(result, pin);
    } catch (err) {
      const code = extractCodeFromMessage(err);
      const parsedMessage = parseCodedErrorMessage(err).message || extractError(err);
      capturePublishToGithub({
        stage: "failed",
        storageKind,
        credentialSource,
        trigger,
        failureKind: classifyPublishFailureKind(code, parsedMessage),
      });
      const approval = githubRepoApprovalOf(err, trimmedName);
      if (approval) {
        setError({ code: GITHUB_REPO_APPROVAL_CODE, message: parsedMessage, approval });
      } else if (
        code === DESTINATION_NOT_EMPTY
        || (code === "repo_name_taken" && /branches or tags/i.test(parsedMessage))
      ) {
        setError({
          code: DESTINATION_NOT_EMPTY,
          message: `${trimmedOwner ? `${trimmedOwner}/` : ""}${trimmedName} is not empty`,
          detail: "The repository must have no commits, README, branches, or tags. Empty it, or use another name.",
          ...(openApproval ? { approval: openApproval } : {}),
        });
      } else if (code === PUBLIC_NEEDS_DESKTOP) {
        setError({ code, message: `Publishing publicly needs ${BRAND.NAME} on your computer`, detail: PUBLIC_NEEDS_DESKTOP_NOTE });
      } else if (code === "github_not_connected" && accountPublishes) {
        setConnection("disconnected");
      } else if (code === "github_not_connected") {
        // Re-read before offering a fix. "Not connected" is also what an
        // unreadable store looks like, and the answer to that one is repair,
        // not a replacement token.
        const status = await window.ade.github
          .getStatus({ forceRefresh: true }, pin)
          .catch(() => null);
        if (status) applyStatus(status);
        // Connected, and still refused: only the CLI or a token can create it.
        if (!status || status.connected || status.credentialStoreUnreadable) setConnectMode(true);
      } else if (code === "github_app_cannot_create_repo") {
        setError({
          code,
          message: `${BRAND.NAME} for GitHub can't create new repositories.`,
        });
      } else if (code === "remote_already_exists") {
        setError({
          code,
          message: "This project already has a GitHub remote.",
        });
      } else {
        setError({
          code: code ?? "unknown",
          // Without the transport wrapper and the `code:` prefix the action adds.
          message: parsedMessage,
        });
      }
    } finally {
      setPending(false);
    }
  }, [accountPublishes, applyStatus, credentialSource, description, error?.approval, isPrivate, onPublished, ownerValidation.ok, pending, publicNeedsDesktop, storageKind, trigger, trimmedName, trimmedOwner, validation.ok]);

  const handleSaveToken = useCallback(async () => {
    const token = tokenDraft.trim();
    if (!token) {
      setTokenError({ message: "Paste a personal access token first.", kind: "hint" });
      return;
    }
    const pin = pinRef.current;
    setTokenSaving(true);
    setTokenError(null);
    try {
      const result = await window.ade.github.setToken(token, pin);
      const verification = describeGithubPatVerification(result);
      if (!verification.verified) {
        setTokenError({ message: verification.message, kind: "hint" });
        return;
      }
      setTokenDraft("");
      setConnectMode(false);
      // The token just worked, so the form shows while the status is read.
      setConnection("connected");
      void window.ade.github.getStatus({ forceRefresh: true }, pin).then(applyStatus).catch(() => {});
    } catch (err) {
      setTokenError({ message: extractError(err), kind: "failure" });
    } finally {
      setTokenSaving(false);
    }
  }, [applyStatus, tokenDraft]);

  const handleCheckGh = useCallback(async () => {
    const pin = pinRef.current;
    if (!pin) return;
    setCheckingGh(true);
    setTokenError(null);
    try {
      const status = await window.ade.github.getStatus({ forceRefresh: true }, pin);
      if (status.credentialStoreUnreadable === true) {
        setStoreUnreadable(true);
        return;
      }
      const writeSource = status.writeAuthSource ?? status.authSource;
      setCredentialSource(normalizePublishCredentialSource(writeSource));
      const hasRepoCreateWrite = Boolean(
        status.connected
        && writeSource !== "none"
        && writeSource !== "app"
        && (writeSource === "account_app" || githubStatusHasWriteCredential(status)),
      );
      if (hasRepoCreateWrite) {
        const login = publishLogin(status);
        if (login) setOwner((current) => (current.trim() ? current : login));
        setConnection("connected");
        setConnectMode(false);
        return;
      }
      setTokenError({
        message: "No GitHub sign-in with repository creation access found yet. Connect GitHub, run gh auth login, or paste a token.",
        kind: "hint",
      });
    } catch (err) {
      setTokenError({ message: extractError(err), kind: "failure" });
    } finally {
      setCheckingGh(false);
    }
  }, []);

  // After a failed publish, put the cursor where the fix goes. The fields are
  // disabled while publishing, so this waits for `pending` to clear.
  useEffect(() => {
    if (!error || pending) return;
    (error.code === GITHUB_OWNER_NOT_FOUND_CODE ? ownerRef : nameRef).current?.focus();
  }, [error, pending]);

  const handleDone = useCallback(() => {
    onOpenChange(false);
  }, [onOpenChange]);

  // On the web the connect leaves this page: keep what was typed for the way back.
  const handleConnectGithub = useCallback((entry: "tool_gate" | "repo_picker") => {
    if (hostedBinding?.kind === "remote") {
      keepGithubReturnForm(accountStatus.userId, {
        kind: "publish",
        form: { accountProjectId: hostedBinding.projectId, owner: trimmedOwner, name: trimmedName, description, isPrivate },
      });
    }
    connectGithubForCloud(entry);
  }, [accountStatus.userId, description, hostedBinding, isPrivate, trimmedName, trimmedOwner]);

  const handleCopyUrl = useCallback((url: string) => {
    void copyTextToClipboard(url).then((ok) => {
      if (!ok) return;
      setCopiedUrl(true);
      if (copyResetTimerRef.current != null) window.clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = window.setTimeout(() => {
        setCopiedUrl(false);
        copyResetTimerRef.current = null;
      }, 2000);
    });
  }, []);

  const closeUnpublished = useCallback((next: boolean) => {
    if (!next && !success && (attemptedRef.current || connectMode)) {
      capturePublishToGithub({
        stage: "failed",
        storageKind,
        credentialSource,
        trigger,
        failureKind: "cancelled",
      });
    }
    if (!next) clearGithubReturnForm();
    onOpenChange(next);
  }, [connectMode, credentialSource, onOpenChange, storageKind, success, trigger]);

  // The repair lives in the Connections panel, which is a header popover — this
  // modal has to get out of its way first.
  const handleOpenConnections = useCallback(() => {
    onOpenChange(false);
    openConnectionsPanel("machines");
  }, [onOpenChange]);

  if (success) {
    const pushed = success.state === "pushed";
    const repoPrivate = success.isPrivate ?? publishedPrivate;
    return (
      <Dialog
        panelClassName="ade-project-panel ade-project-flow"
        material="none"
        open={open}
        onOpenChange={(next) => (next ? onOpenChange(true) : handleDone())}
        title="Published to GitHub"
        description={pushed ? "The repository is live and this project pushes to it." : "The repository is ready. Nothing was pushed yet."}
        icon={<CheckCircle size={20} weight="fill" className="ade-project-ok" />}
        tone="success"
        width={DIALOG_WIDTH}
        focusKey="success"
        initialFocusRef={doneButtonRef}
        footer={
          <div className="ade-project-actions">
            <button
              ref={doneButtonRef}
              type="button"
              className="kit-btn ade-project-primary"
              onClick={handleDone}
            >
              Done
            </button>
          </div>
        }
      >
        <div className="ade-gh-publish-body">
          <div className="ade-gh-publish-repo">
            <div className="ade-gh-publish-repo-top">
              <OwnerAvatar login={success.owner} size={32} />
              <div className="ade-gh-publish-repo-text">
                <span className="ade-gh-publish-repo-name">{success.fullName || success.htmlUrl}</span>
                <span className="ade-gh-publish-repo-url">{success.htmlUrl}</span>
              </div>
              <span className="kit-tag">
                {repoPrivate ? <LockSimple size={10} weight="bold" /> : <GlobeHemisphereWest size={10} weight="bold" />}
                {repoPrivate ? "Private" : "Public"}
              </span>
            </div>
            <div className="ade-gh-publish-repo-actions">
              <button
                type="button"
                className="kit-btn"
                data-size="sm"
                onClick={() => handleCopyUrl(success.htmlUrl)}
              >
                {copiedUrl ? <Check size={12} weight="bold" aria-hidden /> : <Copy size={12} aria-hidden />}
                {copiedUrl ? "Copied" : "Copy link"}
              </button>
              <button
                type="button"
                className="kit-btn"
                data-size="sm"
                onClick={() => void window.ade.app.openExternal(success.htmlUrl)}
              >
                <ArrowSquareOut size={12} aria-hidden />
                Open on GitHub
              </button>
            </div>
          </div>
          {success.recoveryNote ? <p>{success.recoveryNote}</p>
            : success.retainedPrivateSaves?.length
              ? <p>Private autosaves remain available for recovery and were not pushed to GitHub.</p> : null}
          {!pushed ? (
            <Banner
              layout="inline"
              model={{
                id: "publish-github-nothing-pushed",
                tone: "info",
                title: "No commits to push yet",
                detail: "The remote is set. Commit, then push to fill the repository.",
              }}
            />
          ) : null}
        </div>
      </Dialog>
    );
  }

  if (connectMode) {
    // Creating a new GitHub repository cannot use the GitHub App OAuth flow
    // (`github_app_cannot_create_repo`), so go straight to GitHub CLI / PAT.
    const connectView: "unreadable" | "cli_only" | "cli_or_pat" = storeUnreadable
      ? "unreadable"
      : githubCliOnly
        ? "cli_only"
        : "cli_or_pat";
    const bannerCopy = {
      unreadable: {
        title: GITHUB_CREDENTIAL_STORE_UNREADABLE_COPY.title,
        detail: GITHUB_CREDENTIAL_STORE_UNREADABLE_COPY.detail,
      },
      cli_only: {
        title: "Sign in with GitHub CLI",
        detail: "Creating a new repository needs the GitHub CLI. Run gh auth login (repo and workflow scopes) on this computer, then check again.",
      },
      cli_or_pat: {
        title: "Connect GitHub to publish",
        detail: `Connect ${BRAND.NAME} for GitHub for one-click publishing, or use the GitHub CLI (gh auth login) or a personal access token below.`,
      },
    }[connectView];
    const notConnectedBanner = (
      <Banner
        layout="inline"
        model={{
          id: "publish-github-not-connected",
          tone: "warning",
          icon: <BrandMark brand="github" size={16} />,
          title: bannerCopy.title,
          detail: bannerCopy.detail,
        }}
      />
    );
    const back = () => setConnectMode(false);

    // Unreadable is NOT "not connected": the saved sign-in may still be on disk,
    // just unopenable here. Saving a token over it would destroy a credential
    // that repair can recover, so this state offers only the repair route.
    let actions: DialogAction[];
    if (connectView === "unreadable") {
      actions = [
        { label: GITHUB_CREDENTIAL_STORE_UNREADABLE_COPY.action, variant: "solid", onClick: handleOpenConnections, autoFocus: true },
        { label: "Back", variant: "secondary", onClick: back },
      ];
    } else if (connectView === "cli_only") {
      actions = [
        {
          label: "Check again",
          variant: "solid",
          onClick: () => void handleCheckGh(),
          busy: checkingGh,
          autoFocus: true,
        },
        { label: "Back", variant: "secondary", onClick: back, disabled: checkingGh },
      ];
    } else {
      actions = [
        {
          label: tokenDraft.trim().length > 0 ? "Save token" : "Connect GitHub",
          variant: "solid",
          icon: tokenDraft.trim().length > 0 ? <Key size={12} weight="bold" /> : <BrandMark brand="github" size={13} />,
          onClick: () => {
            if (tokenDraft.trim().length > 0) {
              void handleSaveToken();
            } else {
              handleConnectGithub("repo_picker");
            }
          },
          disabled: checkingGh,
          busy: tokenSaving,
        },
        {
          label: "Check again",
          variant: "secondary",
          onClick: () => void handleCheckGh(),
          disabled: tokenSaving,
          busy: checkingGh,
        },
        { label: "Back", variant: "secondary", onClick: back, disabled: tokenSaving || checkingGh },
      ];
    }

    const detected = tokenDraft.trim() ? detectTokenType(tokenDraft.trim()) : null;
    return (
      <Dialog
        panelClassName="ade-project-panel ade-project-flow"
        material="none"
        open={open}
        onOpenChange={closeUnpublished}
        title="Connect GitHub"
        description="Connect GitHub, use the GitHub CLI, or paste a personal access token."
        icon={<BrandMark brand="github" size={20} color="var(--color-fg)" />}
        size="md"
        focusKey="connect"
        initialFocusRef={connectView === "cli_or_pat" ? tokenRef : undefined}
        dismissible={!tokenSaving && !checkingGh}
        actions={actions}
      >
        <div className="ade-gh-publish-body">
          {notConnectedBanner}
          {connectView === "unreadable" ? null : connectView === "cli_only" ? (
            tokenError ? (
              <Banner
                layout="inline"
                model={{
                  id: "publish-github-token-error",
                  ...noticeKindModel(tokenError.kind, tokenError.kind === "failure" ? { surface: "publish_github_token" } : undefined),
                  title: tokenError.message,
                }}
              />
            ) : null
          ) : (
            <form
              className="ade-gh-publish-body"
              onSubmit={(event) => {
                event.preventDefault();
                if (tokenDraft.trim() && !tokenSaving) void handleSaveToken();
              }}
            >
              <label className="ade-gh-publish-field">
                <span className="ade-gh-publish-label">
                  Personal access token
                  {detected ? <span className="kit-tag">{TOKEN_TYPE_LABEL[detected]}</span> : null}
                </span>
                <input
                  ref={tokenRef}
                  className="kit-input ade-gh-publish-input"
                  type="password"
                  value={tokenDraft}
                  placeholder="ghp_... or github_pat_..."
                  onChange={(event) => setTokenDraft(event.target.value)}
                  disabled={tokenSaving}
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>
              <button
                type="button"
                className="kit-btn kit-btn-ghost ade-gh-publish-link"
                data-size="sm"
                onClick={() => void window.ade.app.openExternal(GITHUB_CLASSIC_TOKEN_NEW_URL)}
              >
                Create a token on GitHub
                <ArrowSquareOut size={11} />
              </button>
              {tokenError ? (
                <Banner
                  layout="inline"
                  model={{
                    id: "publish-github-token-error",
                    ...noticeKindModel(tokenError.kind, tokenError.kind === "failure" ? { surface: "publish_github_token" } : undefined),
                    title: tokenError.message,
                  }}
                />
              ) : null}
              <button type="submit" hidden aria-hidden tabIndex={-1} />
            </form>
          )}
        </div>
      </Dialog>
    );
  }

  if (connection === "disconnected") {
    return (
      <Dialog
        panelClassName="ade-project-panel ade-project-flow"
        material="none"
        open={open}
        onOpenChange={closeUnpublished}
        title="Publish to GitHub"
        description="This project is not on GitHub yet."
        icon={<BrandMark brand="github" size={20} color="var(--color-fg)" />}
        width={DIALOG_WIDTH}
        focusKey="disconnected"
        initialFocusRef={connectButtonRef}
        footer={
          <div className="ade-project-actions ade-gh-publish-footer">
            {/* The CLI and a token work on a computer; the account has neither. */}
            {accountPublishes ? null : (
              <button type="button" className="kit-btn kit-btn-ghost" onClick={() => setConnectMode(true)}>
                {githubCliOnly ? "Use GitHub CLI" : "Use GitHub CLI or a token"}
              </button>
            )}
            <button type="button" className="kit-btn" onClick={() => closeUnpublished(false)}>Cancel</button>
            <button
              ref={connectButtonRef}
              type="button"
              className="kit-btn ade-project-primary"
              aria-busy={githubApp.connecting}
              onClick={() => handleConnectGithub("tool_gate")}
            >
              {githubApp.connecting ? <SpinnerGap size={14} weight="bold" className="motion-safe:animate-spin" aria-hidden /> : null}
              {githubApp.connecting ? "Finish on GitHub" : "Connect GitHub"}
            </button>
          </div>
        }
      >
        <GithubConnectBox
          detail={`${BRAND.NAME} creates the repository in your account. You choose its name and who can see it next.`}
        />
      </Dialog>
    );
  }

  return (
    <Dialog
      panelClassName="ade-project-panel ade-project-flow"
      material="none"
      open={open}
      onOpenChange={closeUnpublished}
      title="Publish to GitHub"
      description="Publishes all committed branches and tags. Chats and lanes stay here."
      icon={<BrandMark brand="github" size={20} color="var(--color-fg)" />}
      width={DIALOG_WIDTH}
      focusKey="form"
      initialFocusRef={nameRef}
      dismissible={!pending}
      footer={
        <div className="ade-project-actions">
          <button
            type="button"
            className="kit-btn"
            disabled={pending}
            onClick={() => closeUnpublished(false)}
          >
            Cancel
          </button>
          <button
            type="button"
            className="kit-btn ade-project-primary"
            disabled={!canSubmit && !pending}
            aria-busy={pending}
            onClick={() => void handleSubmit()}
          >
            {pending ? <SpinnerGap size={14} weight="bold" className="motion-safe:animate-spin" aria-hidden /> : null}
            {isPrivate ? "Publish to GitHub" : "Publish publicly"}
          </button>
        </div>
      }
    >
      <form
        className="ade-gh-publish-body"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        <GithubRepoFields
          owner={{
            value: owner,
            onChange: setOwner,
            placeholder: "Your account or an organization",
            error: ownerValidation.ok ? null : ownerValidation.reason,
            inputRef: ownerRef,
          }}
          name={{
            value: name,
            onChange: setName,
            placeholder: "my-project",
            error: !validation.ok && name.length > 0 ? validation.reason : null,
            inputRef: nameRef,
          }}
          avatarLogin={ownerValidation.ok ? trimmedOwner : ""}
          shownOwner={trimmedOwner}
          shownName={trimmedName}
          description={description}
          onDescriptionChange={setDescription}
          isPrivate={isPrivate}
          onPrivateChange={setIsPrivate}
          visibilityNote={publicNeedsDesktop ? PUBLIC_NEEDS_DESKTOP_NOTE : null}
          disabled={pending}
        />

        {pin == null && open ? (
          <Banner
            layout="inline"
            model={{
              id: "publish-github-offline",
              tone: "warning",
              report: false,
              title: "This computer is offline",
              detail: "Publish works once the computer with this project is back online.",
            }}
          />
        ) : null}
        {error?.detail ? (
          <Banner
            layout="inline"
            model={{
              id: "publish-github-destination",
              tone: "warning",
              report: false,
              title: error.message,
              detail: error.detail,
              ...(error.code === DESTINATION_NOT_EMPTY && !error.approval
                ? {
                    actions: [
                      {
                        label: "Create empty repo on GitHub",
                        variant: "link" as const,
                        href: newGithubRepoUrl(trimmedName, trimmedOwner, isPrivate),
                      },
                      ...(accountPublishes
                        ? [{ label: "Use existing empty repo", variant: "link" as const, onClick: () => void handleSubmit(true) }]
                        : []),
                    ],
                  }
                : {}),
            }}
          />
        ) : null}
        {error?.approval ? (
          <GithubRepoApprovalBanner
            approval={error.approval}
            useExistingRepo={accountPublishes ? () => void handleSubmit(true) : undefined}
            retryLabel={isPrivate ? "Publish to GitHub" : "Publish publicly"}
            extraAction={accountPublishes ? undefined : {
              label: githubCliOnly ? "Use GitHub CLI" : "Use CLI or token",
              variant: "link",
              onClick: () => {
                setError(null);
                setConnectMode(true);
              },
            }}
          />
        ) : error?.code === "github_app_cannot_create_repo" ? (
          <Banner
            layout="inline"
            model={{
              id: "publish-github-app-cannot-create",
              tone: "info",
              report: false,
              title: error.message,
              detail: "Create an empty repository with this name on GitHub and publish again, or use the gh CLI or a token on this computer.",
              actions: [
                {
                  label: "Create on GitHub",
                  href: newGithubRepoUrl(trimmedName, trimmedOwner, isPrivate),
                },
                {
                  label: githubCliOnly ? "Use GitHub CLI" : "Use gh CLI or paste a token",
                  onClick: () => {
                    setError(null);
                    setConnectMode(true);
                  },
                },
              ],
            }}
          />
        ) : error && !error.detail ? (
          <Banner
            layout="inline"
            model={{
              id: "publish-github-error",
              tone: PUBLISH_STATE_CODES.has(error.code) ? "warning" : "error",
              title: error.message,
              report: PUBLISH_STATE_CODES.has(error.code) ? false : { surface: "publish_to_github", code: error.code },
            }}
          />
        ) : null}
        {/* Return in a field submits. */}
        <button type="submit" hidden aria-hidden tabIndex={-1} />
      </form>
    </Dialog>
  );
}
