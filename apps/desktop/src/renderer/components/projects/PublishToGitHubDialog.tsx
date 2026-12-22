import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowSquareOut,
  Check,
  CheckCircle,
  Copy,
  GithubLogo,
  GlobeHemisphereWest,
  Key,
  LockSimple,
  SpinnerGap,
} from "@phosphor-icons/react";
import type { PublishProjectResult } from "../../../shared/types";
import { extractCodeFromMessage, parseCodedErrorMessage } from "../../lib/codedError";
import { openConnectionsPanel } from "../../lib/connectionsPanel";
import { extractError } from "../../lib/format";
import { connectGithubForCloud } from "../../lib/githubConnect";
import { describeGithubPatVerification } from "../../lib/githubIntegrationStatus";
import { useGithubConnectMode } from "../../lib/githubConnectMode";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";
import { GITHUB_CREDENTIAL_STORE_UNREADABLE_COPY } from "../../../shared/types";
import { GITHUB_OWNER_NOT_FOUND_CODE } from "../../../shared/githubApiPath";
import { Dialog, type DialogAction } from "../ui/dialog";
import { Banner, noticeKindModel, type NoticeKind } from "../ui/notice";
import { ProjectCraftStage } from "./ProjectCraftStage";
import "./projectFlow.css";
import "./PublishToGitHubDialog.css";
import { useOnlineCopyPins } from "../../state/repositoryScope";
import { BRAND } from "../../../shared/brand";
import type {
  PublishCredentialSource,
  PublishStorageKind,
  PublishTrigger,
} from "../../../shared/types/productAnalytics";
import { githubStatusHasWriteCredential } from "../../lib/githubIntegrationStatus";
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
  onPublished: (result: PublishProjectResult) => void;
  /** The computers that clone the project once it is published: the description names them. */
  copyToNames?: readonly string[];
  /** Current project storage backing before publish (`daex` vs `local`). */
  storageKind?: PublishStorageKind;
  /** Which UI entry point opened the dialog. */
  trigger?: PublishTrigger;
};

type PublishError = { code: string; message: string; manageUrl?: string | null };
type TokenError = { message: string; kind: NoticeKind };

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

/**
 * Answers about the project or the chosen name, not failures: the project
 * already has a remote, or the name is taken. A warning with nothing to report.
 */
const PUBLISH_STATE_CODES = new Set([
  "remote_already_exists",
  "repo_name_taken",
  GITHUB_OWNER_NOT_FOUND_CODE,
]);

/**
 * The login a publish runs as: the write credential's, which the service
 * compares the owner against, falling back to the read login for runtimes that
 * predate `writeUserLogin`.
 */
function publishLogin(status: { connected: boolean; userLogin: string | null; writeUserLogin?: string | null }): string | null {
  if (!status.connected) return null;
  return status.writeUserLogin || status.userLogin || null;
}

const VISIBILITY = [
  { value: true, label: "Private", detail: "Only you and people you add", icon: LockSimple },
  { value: false, label: "Public", detail: "Anyone can see it", icon: GlobeHemisphereWest },
] as const;

/** GitHub's avatar for a login, or the GitHub mark while the owner is blank or not a login yet. */
function OwnerAvatar({ login, size = 20 }: { login: string; size?: number }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [login]);
  if (!login || failed || !OWNER_PATTERN.test(login)) {
    return (
      <span className="ade-gh-publish-avatar" data-fallback="true" style={{ width: size, height: size }}>
        <GithubLogo size={Math.round(size * 0.7)} weight="fill" />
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
  trigger = "dialog",
}: PublishToGitHubDialogProps) {
  // Publish is offered for a project with no GitHub remote, which has one
  // copy: the tab's. Every call goes to that copy's machine.
  const pin = useOnlineCopyPins(open)[0] ?? null;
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
  const [copiedUrl, setCopiedUrl] = useState(false);
  const attemptedRef = useRef(false);

  const nameRef = useRef<HTMLInputElement | null>(null);
  const ownerRef = useRef<HTMLInputElement | null>(null);
  const tokenRef = useRef<HTMLInputElement | null>(null);
  const doneButtonRef = useRef<HTMLButtonElement | null>(null);
  const copyResetTimerRef = useRef<number | null>(null);

  // Reset all local state whenever the dialog opens.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setOwner("");
    setName(defaultRepoName);
    setDescription("");
    setIsPrivate(true);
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
    setCopiedUrl(false);
    if (copyResetTimerRef.current != null) {
      window.clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = null;
    }
    attemptedRef.current = false;
    if (!pinRef.current) return undefined;
    void window.ade.github.getStatus({ forceRefresh: false }, pinRef.current).then((status) => {
      if (cancelled) return;
      setCredentialSource(normalizePublishCredentialSource(status.writeAuthSource ?? status.authSource));
      const login = publishLogin(status);
      // The status read can land after the user has typed an owner; keep theirs.
      if (login) setOwner((current) => (current.trim() ? current : login));
      // "Not connected" would be a guess here: an unreadable store reports no
      // credential whether or not one is saved.
      setStoreUnreadable(status.credentialStoreUnreadable === true);
    }).catch(() => {});
    return () => {
      cancelled = true;
      if (copyResetTimerRef.current != null) {
        window.clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
    };
  }, [open, defaultRepoName, pin?.key]);

  const ownerValidation = useMemo(() => validateOwner(owner), [owner]);
  const validation = useMemo(() => validateRepoName(name), [name]);
  const trimmedOwner = owner.trim();
  const trimmedName = name.trim();
  const canSubmit = ownerValidation.ok && validation.ok && !pending && pin != null;

  const handleSubmit = useCallback(async () => {
    const pin = pinRef.current;
    if (!ownerValidation.ok || !validation.ok || pending || !pin) return;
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
      onPublished(result);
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
      if (code === "github_not_connected") {
        // Re-read before offering a fix. "Not connected" is also what an
        // unreadable store looks like, and the answer to that one is repair,
        // not a replacement token.
        const status = await window.ade.github
          .getStatus({ forceRefresh: true }, pin)
          .catch(() => null);
        if (status) {
          setStoreUnreadable(status.credentialStoreUnreadable === true);
          setCredentialSource(normalizePublishCredentialSource(status.writeAuthSource ?? status.authSource));
        }
        setConnectMode(true);
      } else if (code === "github_app_repo_create_needs_approval") {
        const rawErr = err as { manageUrl?: unknown; detail?: { manageUrl?: unknown } } | null;
        const rawManageUrl = typeof rawErr?.manageUrl === "string"
          ? rawErr.manageUrl
          : typeof rawErr?.detail?.manageUrl === "string"
            ? rawErr.detail.manageUrl
            : null;
        const urlInMsg = /https:\/\/github\.com\/[^\s)]+/i.exec(parsedMessage)?.[0] ?? null;
        setError({
          code,
          message: "Approve repository creation on GitHub",
          manageUrl: rawManageUrl ?? urlInMsg ?? "https://github.com/settings/installations",
        });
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
  }, [credentialSource, description, isPrivate, onPublished, ownerValidation.ok, pending, storageKind, trigger, trimmedName, trimmedOwner, validation.ok]);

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
      void window.ade.github.getStatus({ forceRefresh: true }, pin).then((status) => {
        setCredentialSource(normalizePublishCredentialSource(status.writeAuthSource ?? status.authSource));
        const login = publishLogin(status);
        if (login) setOwner((current) => (current.trim() ? current : login));
      }).catch(() => {});
    } catch (err) {
      setTokenError({ message: extractError(err), kind: "failure" });
    } finally {
      setTokenSaving(false);
    }
  }, [tokenDraft]);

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
        panelClassName="ade-project-panel ade-gh-publish-panel--success"
        panelStyle={{ ["--hz" as string]: "1" }}
        material="none"
        open={open}
        onOpenChange={(next) => (next ? onOpenChange(true) : handleDone())}
        title="Published to GitHub"
        description={pushed ? "The repository is live and this project pushes to it." : "The repository is ready. Nothing was pushed yet."}
        icon={<CheckCircle size={20} weight="fill" className="ade-project-ok" />}
        tone="success"
        size="md"
        focusKey="success"
        initialFocusRef={doneButtonRef}
        footer={
          <div className="ade-project-actions ade-gh-publish-actions">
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
          <ProjectCraftStage
            mode="publish"
            destination="github"
            projectName={defaultRepoName || success.name || "Starter folder"}
            ownerLogin={success.owner}
            repoSlug={success.name || trimmedName}
            isPrivate={repoPrivate}
            status="success"
          />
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
          icon: <GithubLogo size={16} weight="fill" />,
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
          icon: tokenDraft.trim().length > 0 ? <Key size={12} weight="bold" /> : <GithubLogo size={13} weight="fill" />,
          onClick: () => {
            if (tokenDraft.trim().length > 0) {
              void handleSaveToken();
            } else {
              connectGithubForCloud("repo_picker");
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
        panelClassName="ade-project-panel"
        material="none"
        open={open}
        onOpenChange={closeUnpublished}
        title="Connect GitHub"
        description="Connect GitHub, use the GitHub CLI, or paste a personal access token."
        icon={<GithubLogo size={20} weight="fill" className="ade-project-symbol" />}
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

  const ownerInvalid = !ownerValidation.ok;
  const nameInvalid = !validation.ok && name.length > 0;
  const repoInvalid = ownerInvalid || nameInvalid;
  return (
    <Dialog
      panelClassName="ade-project-panel"
      material="none"
      open={open}
      onOpenChange={closeUnpublished}
      title="Publish to GitHub"
      description="All committed branches and tags will be published. Your chats and lanes stay here."
      icon={<GithubLogo size={20} weight="fill" className="ade-project-symbol" />}
      size="md"
      focusKey="form"
      initialFocusRef={nameRef}
      dismissible={!pending}
      footer={
        <div className="ade-project-actions ade-gh-publish-actions">
          <button
            type="button"
            className="kit-btn kit-btn-ghost"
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
        <ProjectCraftStage
          mode="publish"
          destination="github"
          projectName={defaultRepoName || trimmedName || "Starter folder"}
          ownerLogin={trimmedOwner}
          repoSlug={trimmedName}
          isPrivate={isPrivate}
          status={pending ? "publishing" : error ? "error" : "idle"}
        />
        <div className="ade-gh-publish-field">
          <span className="ade-gh-publish-label" id="ade-gh-publish-repo-label">Repository</span>
          <div
            className="ade-gh-publish-joined"
            data-invalid={repoInvalid ? "true" : undefined}
            role="group"
            aria-labelledby="ade-gh-publish-repo-label"
          >
            <OwnerAvatar login={trimmedOwner} size={24} />
            <input
              ref={ownerRef}
              aria-label="Owner"
              aria-invalid={ownerInvalid}
              aria-describedby={ownerInvalid || !nameInvalid ? "ade-gh-publish-repo-hint" : undefined}
              className="ade-gh-publish-joined-input ade-gh-publish-joined-owner"
              type="text"
              value={owner}
              placeholder="owner"
              onChange={(event) => setOwner(event.target.value)}
              disabled={pending}
              spellCheck={false}
              autoComplete="off"
            />
            <span className="ade-gh-publish-slash" aria-hidden>/</span>
            <input
              ref={nameRef}
              aria-label="Repository name"
              aria-invalid={nameInvalid}
              aria-describedby={nameInvalid && !ownerInvalid ? "ade-gh-publish-repo-hint" : undefined}
              className="ade-gh-publish-joined-input ade-gh-publish-joined-name"
              type="text"
              value={name}
              placeholder="my-project"
              onChange={(event) => setName(event.target.value)}
              disabled={pending}
              spellCheck={false}
              autoComplete="off"
            />
          </div>
          {repoInvalid ? (
            <span className="ade-gh-publish-hint" id="ade-gh-publish-repo-hint" data-tone="crit" role="alert">
              {!ownerValidation.ok ? ownerValidation.reason : !validation.ok ? validation.reason : null}
            </span>
          ) : (
            <span className="ade-gh-publish-hint" id="ade-gh-publish-repo-hint">Use your account or organization.</span>
          )}
        </div>

        <label className="ade-gh-publish-field">
          <span className="ade-gh-publish-label">
            Description
            <span className="ade-gh-publish-optional">Optional</span>
          </span>
          <textarea
            className="kit-input ade-gh-publish-textarea"
            value={description}
            placeholder="What is this project?"
            onChange={(event) => setDescription(event.target.value)}
            disabled={pending}
            rows={2}
          />
        </label>

        <div className="ade-gh-publish-field">
          <span className="ade-gh-publish-label" id="ade-gh-publish-visibility">Visibility</span>
          <div className="ade-gh-publish-choices" role="radiogroup" aria-labelledby="ade-gh-publish-visibility">
            {VISIBILITY.map((option, index) => {
              const Icon = option.icon;
              const selected = isPrivate === option.value;
              return (
                <button
                  key={option.label}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  // One Tab stop for the group; arrows move the choice, as a radio group does.
                  tabIndex={selected ? 0 : -1}
                  className="ade-gh-publish-choice"
                  onClick={() => setIsPrivate(option.value)}
                  onKeyDown={(event) => {
                    const step = event.key === "ArrowRight" || event.key === "ArrowDown"
                      ? 1
                      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
                    const nextIndex = (index + step + VISIBILITY.length) % VISIBILITY.length;
                    const next = VISIBILITY[nextIndex];
                    if (!step || !next) return;
                    event.preventDefault();
                    setIsPrivate(next.value);
                    event.currentTarget.parentElement
                      ?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[nextIndex]
                      ?.focus();
                  }}
                  disabled={pending}
                >
                  <span className="ade-project-well"><Icon size={17} weight={selected ? "fill" : "regular"} aria-hidden /></span>
                  <span className="ade-gh-publish-copy">
                    <b>{option.label}</b>
                    <small>{option.detail}</small>
                  </span>
                  {selected ? (
                    <span className="ade-gh-publish-check" aria-hidden>
                      <Check size={11} weight="bold" />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>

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
        {error?.code === "github_app_repo_create_needs_approval" ? (
          <Banner
            layout="inline"
            model={{
              id: "publish-github-app-needs-approval",
              tone: "info",
              report: false,
              title: "Approve repository creation on GitHub",
              detail: `Grant repository creation permission to ${BRAND.NAME} for GitHub, then click Check again, or use the gh CLI or a personal access token.`,
              actions: [
                {
                  label: "Approve on GitHub",
                  variant: "primary",
                  href: error.manageUrl || "https://github.com/settings/installations",
                },
                {
                  label: "Check again",
                  variant: "secondary",
                  onClick: () => void handleSubmit(),
                },
                {
                  label: githubCliOnly ? "Use GitHub CLI" : "Use gh CLI or token",
                  variant: "secondary",
                  onClick: () => {
                    setError(null);
                    setConnectMode(true);
                  },
                },
              ],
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
                  href: `https://github.com/new?name=${encodeURIComponent(trimmedName)}${trimmedOwner ? `&owner=${encodeURIComponent(trimmedOwner)}` : ""}&visibility=${isPrivate ? "private" : "public"}`,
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
        ) : error ? (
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
