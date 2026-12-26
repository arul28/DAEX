import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowClockwise,
  ArrowSquareOut,
  CheckCircle,
  CircleNotch,
  LinkSimple,
} from "@phosphor-icons/react";
import type { CtoLinearProject, GitHubAutolink, LinearConnectionStatus } from "../../../shared/types";
import { GITHUB_AUTOLINKS_SIGN_IN_LACKS_ADMIN, isGithubAutolinksRefusal } from "../../../shared/githubAutolinks";
import { captureError } from "../../../shared/sentry/capture";
import { selectActiveProjectRoot, useAppStore } from "../../state/appStore";
import {
  IntegrationCard,
  IntegrationChoices,
  IntegrationColumns,
  IntegrationDangerZone,
  IntegrationHero,
  IntegrationPage,
  type IntegrationFact,
  type IntegrationTone,
} from "./integrations/IntegrationChrome";
import { ConnectionReachLine, useConnectionReach } from "./integrations/connectionReach";
import { useRereadOnReturn } from "./integrations/useRereadOnReturn";
import { setIssueTopBarVisible, useIssueTopBarPreferences } from "../issues/issueTopBarPreferences";
import { showToast } from "../app/toast/toastStore";
import { Banner, type NoticeAction } from "../ui/notice";
import { LinearMark } from "../lanes/linearBrand";
import "./IntegrationsSettings.css";
import { LinearAgentSection } from "./LinearAgentSection";
import { announceLinearConnectionChanged, LINEAR_CONNECTION_CHANGED_EVENT } from "../../lib/linearConnectionEvents";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { useSettingsMachineScope } from "./SettingsMachineScope";
import { useOpenProjectKey } from "./ProjectCopyScope";
import { NEEDS_ONLINE_COMPUTER, NoProjectCopyNotice } from "./ProjectComputersNotice";
import { isImeComposing } from "../../lib/imeComposition";
import { requirePin } from "../../state/repositoryScope";
import { plainError, plainErrorText, type PlainError } from "../../lib/plainError";
import { linearBrowserSignInAvailable, useLinearSignIn } from "./integrations/linearSignIn";
import { isWebClientMode } from "../../lib/webClientMode";
import { isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { BRAND } from "../../../shared/brand";

const LINEAR_API_SETTINGS_URL = "https://linear.app/settings/api";

function LinearWorkspaceAvatar({
  organizationName,
  logoUrl,
}: {
  organizationName: string | null | undefined;
  logoUrl: string | null | undefined;
}) {
  const normalizedLogoUrl = logoUrl?.trim() || null;
  const [failedLogoUrl, setFailedLogoUrl] = useState<string | null>(null);
  const showLogo = normalizedLogoUrl != null && failedLogoUrl !== normalizedLogoUrl;
  const monogram = organizationName?.trim().charAt(0).toUpperCase() || "L";

  return (
    <>
      {showLogo ? (
        <img src={normalizedLogoUrl} alt="" onError={() => setFailedLogoUrl(normalizedLogoUrl)} />
      ) : monogram}
    </>
  );
}

type GitHubAutolinkCandidate = {
  id: string;
  desc: string;
  keyPrefix: string;
  urlTemplate: string;
  isAlphanumeric: boolean;
  configured: boolean;
};

// ADE adds a repository's links once, on its own, for an admin. Every link this
// computer added is remembered per repository and key, so one the admin later
// deletes on GitHub is not added again from here. (Another computer may add it
// once more; the repository itself is the truth, so nothing here is account state.)
const ADDED_STORAGE_PREFIX = "ade.linear.autolinkAdded.v1:";

function addedKey(repoSlug: string, keyPrefix: string): string {
  return `${ADDED_STORAGE_PREFIX}${repoSlug.toLowerCase()}:${keyPrefix.toUpperCase()}`;
}

function wasAdded(repoSlug: string, keyPrefix: string): boolean {
  try {
    return window.localStorage.getItem(addedKey(repoSlug, keyPrefix)) != null;
  } catch {
    return false;
  }
}

function rememberAdded(repoSlug: string, keyPrefix: string): void {
  try {
    window.localStorage.setItem(addedKey(repoSlug, keyPrefix), String(Date.now()));
  } catch {
    // Storage unavailable: at worst ADE offers the link again next time.
  }
}

/**
 * What a person GitHub refused to show the links sees. An admin whose sign-in
 * can't read them can fix that; anyone else learns who adds them, and that
 * ADE links the keys either way.
 */
function refusedLinksNote(refusal: string, repoSlug: string | null, exampleIssueKey: string): string {
  if (GITHUB_AUTOLINKS_SIGN_IN_LACKS_ADMIN.test(refusal)) return refusal;
  return `Only an admin of ${repoSlug ?? "this repository"} can add these on GitHub. In ${BRAND.NAME}'s PR view, keys like ${exampleIssueKey} already open the issue.`;
}

export function LinearSection() {
  const issueTopBar = useIssueTopBarPreferences();
  // Linear connection, GitHub repo, and team keys are all scoped to the active
  // project (credentials are project-scoped). Re-run the loaders whenever the
  // active project changes so the autolink commands target the right repo and
  // Linear workspace instead of a stale previously-loaded project.
  const projectRoot = useAppStore(selectActiveProjectRoot);
  // The connection is the project's. The pin is only the way to ask: a computer
  // that has the project, or the account while none is online.
  const { pin } = useSettingsMachineScope();
  const projectKey = useOpenProjectKey();
  // Callbacks read the latest pin through the ref and key on `pin?.key`: a
  // pin rebuilt with the same key must not restart loads.
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key;
  // DAEX Web has no account vault, so with no computer online it only reads the connection.
  const readOnly = isWebClientMode() && isAdeCloudBinding(pin);
  const [connection, setConnection] = useState<LinearConnectionStatus | null>(null);
  // Null until Linear answered with the workspace's projects.
  const [projects, setProjects] = useState<CtoLinearProject[] | null>(null);
  const [githubRepo, setGithubRepo] = useState<{ owner: string; name: string } | null>(null);
  const [githubAutolinks, setGithubAutolinks] = useState<GitHubAutolink[]>([]);
  const [autolinksLoading, setAutolinksLoading] = useState(false);
  // GitHub listed the repository's links, so `githubAutolinks` is the truth.
  const [autolinksRead, setAutolinksRead] = useState(false);
  // Why the links could not be read or added, in plain words.
  const [autolinkError, setAutolinkError] = useState<PlainError | null>(null);
  const [creatingAutolinkId, setCreatingAutolinkId] = useState<string | null>(null);
  // Why ADE's own add (nobody pressed anything) failed: a quiet note, not an error banner.
  const [autoAddFailure, setAutoAddFailure] = useState<string | null>(null);
  const [tokenInput, setTokenInput] = useState("");
  const [validating, setValidating] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  // The status read itself failed, so the page cannot say connected or not.
  const [statusReadFailed, setStatusReadFailed] = useState(false);
  const validatingRef = useRef(false);
  const requestEpochRef = useRef(0);
  const autolinksRequestIdRef = useRef(0);
  const autoAddTriedRef = useRef(new Set<string>());

  const invalidateLoadRequests = useCallback(() => {
    requestEpochRef.current += 1;
    return requestEpochRef.current;
  }, []);

  const isCurrentLoadRequest = useCallback((requestId: number) => requestEpochRef.current === requestId, []);

  const setValidatingState = useCallback((value: boolean) => {
    validatingRef.current = value;
    setValidating(value);
  }, []);

  const isConnected = Boolean(connection?.connected);
  // A sign-in or key is saved, but Linear does not take it now.
  const broken = connection != null && !isConnected && connection.tokenStored;
  const authModeLabel = !connection?.authMode ? null : connection.authMode === "oauth" ? "Linear sign-in" : "API key";
  const reach = useConnectionReach(connection?.credentialStorage);
  const workspaceLabel = connection?.organizationName?.trim() || connection?.organizationUrlKey?.trim() || null;
  const orgUrlKey = connection?.organizationUrlKey?.trim() || null;
  // Without it a link would point at a placeholder workspace, so nothing is added.
  const hasWorkspaceKey = orgUrlKey != null;
  const workspaceUrlKey = orgUrlKey ?? "YOUR-WORKSPACE";
  const githubRepoSlug = githubRepo ? `${githubRepo.owner}/${githubRepo.name}` : null;
  const teamKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const project of projects ?? []) {
      const key = project.teamKey?.trim();
      if (key) keys.add(key.toUpperCase());
    }
    return [...keys].sort((a, b) => a.localeCompare(b));
  }, [projects]);
  const autolinkCandidates = useMemo<GitHubAutolinkCandidate[]>(() => (
    teamKeys.map((teamKey) => {
      const keyPrefix = `${teamKey}-`;
      return {
        id: `linear-${teamKey}`,
        desc: "Opens in Linear",
        keyPrefix,
        urlTemplate: `https://linear.app/${encodeURIComponent(workspaceUrlKey)}/issue/${teamKey}-<num>`,
        isAlphanumeric: false,
        configured: githubAutolinks.some((autolink) => autolink.keyPrefix.toLowerCase() === keyPrefix.toLowerCase()),
      };
    })
  ), [githubAutolinks, teamKeys, workspaceUrlKey]);
  const exampleIssueKey = `${teamKeys[0] ?? "ENG"}-123`;
  const configuredAutolinkCount = autolinkCandidates.filter((candidate) => candidate.configured).length;
  // GitHub refused to show the links (not an admin, or a sign-in without
  // Administration access). What is added is unknown, so no rows and no Add:
  // pressing it could only fail the same way. Not a warning either: inside
  // ADE the keys link anyway (PR markdown and chat).
  const autolinksRefused = autolinkError != null && isGithubAutolinksRefusal(autolinkError.text);

  /* ── Load helpers ── */
  const loadProjects = useCallback(async (requestIdArg?: number) => {
    if (!window.ade?.cto) return;
    const requestId = requestIdArg ?? invalidateLoadRequests();
    try {
      const nextProjects = await window.ade.cto.getLinearProjects(requirePin(pinRef.current));
      if (!isCurrentLoadRequest(requestId)) return;
      setProjects(nextProjects);
    } catch {
      if (!isCurrentLoadRequest(requestId)) return;
      setProjects(null);
    }
  }, [invalidateLoadRequests, isCurrentLoadRequest, pinKey]);

  const loadGithubAutolinks = useCallback(async () => {
    const github = window.ade?.github;
    if (!github) return;
    // Guard against stale responses: if the active project changes while a
    // detectRepo()/listRepoAutolinks() call is in flight, an older response
    // must not repopulate the repo/autolinks (which would make the displayed
    // repo and generated `gh repo autolink` commands wrong for the new project).
    const requestId = ++autolinksRequestIdRef.current;
    setAutolinksLoading(true);
    setAutolinksRead(false);
    setAutolinkError(null);
    setAutoAddFailure(null);
    try {
      const repo = await github.detectRepo(requirePin(pinRef.current));
      if (autolinksRequestIdRef.current !== requestId) return;
      setGithubRepo(repo);
      if (!repo) {
        setGithubAutolinks([]);
        setAutolinkError(null);
        return;
      }
      const autolinks = await github.listRepoAutolinks(repo, requirePin(pinRef.current));
      if (autolinksRequestIdRef.current !== requestId) return;
      setGithubAutolinks(autolinks);
      setAutolinksRead(true);
    } catch (err) {
      if (autolinksRequestIdRef.current !== requestId) return;
      setGithubAutolinks([]);
      setAutolinkError(plainError(err, { fallback: `${BRAND.NAME} couldn't read this repository's links on GitHub.` }));
    } finally {
      if (autolinksRequestIdRef.current === requestId) {
        setAutolinksLoading(false);
      }
    }
  }, [pinKey]);

  const loadStatus = useCallback(async () => {
    if (!window.ade?.cto) {
      setStatusReadFailed(true);
      return;
    }
    const requestId = invalidateLoadRequests();
    try {
      const status = await window.ade.cto.getLinearConnectionStatus(requirePin(pinRef.current));
      if (!isCurrentLoadRequest(requestId)) return;
      setStatusReadFailed(false);
      setConnection(status);
      if (status.connected) {
        if (isCurrentLoadRequest(requestId)) {
          void loadProjects(requestId);
        }
      } else {
        setProjects(null);
      }
    } catch (err) {
      captureError(err, {
        tags: { feature: "linear_settings", action: "read_status" },
        fingerprint: ["linear_settings", "read_status"],
        handled: true,
      });
      if (!isCurrentLoadRequest(requestId)) return;
      // A connection that was read before stays shown: a failed second read says nothing about it.
      setStatusReadFailed(true);
    }
  }, [invalidateLoadRequests, isCurrentLoadRequest, loadProjects, pinKey]);

  /* ── Initial load + reload on active-project or machine change ── */
  useEffect(() => {
    void loadStatus();
  }, [loadStatus, projectRoot]);

  useEffect(() => {
    if (!readOnly) void loadGithubAutolinks();
  }, [loadGithubAutolinks, readOnly, projectRoot]);

  // Another window, another computer or a chat can change the connection.
  useRereadOnReturn(() => void loadStatus());
  const announcingRef = useRef(false);
  const announce = useCallback(() => {
    announcingRef.current = true;
    announceLinearConnectionChanged();
    announcingRef.current = false;
  }, []);
  useEffect(() => {
    const onChanged = () => {
      if (!announcingRef.current) void loadStatus();
    };
    window.addEventListener(LINEAR_CONNECTION_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(LINEAR_CONNECTION_CHANGED_EVENT, onChanged);
  }, [loadStatus]);

  /* ── Browser sign-in ── */
  const signIn = useLinearSignIn({
    purpose: "user",
    pin,
    project: projectKey,
    onDone: (session) => {
      setConnection(session.connection ?? null);
      announce();
      if (session.connection?.connected) void loadProjects();
      else void loadStatus();
    },
    onFailed: (message, failure) => showToast({
      tone: "error",
      title: failure === "start" ? "Couldn't start Linear sign-in" : failure === "timeout" ? "Linear sign-in timed out" : "Linear sign-in failed",
      message,
    }),
  });
  const signingIn = signIn.phase === "starting" || signIn.phase === "waiting";
  const canSignIn = !readOnly && linearBrowserSignInAvailable() && connection?.oauthAvailable !== false;
  // DAEX Web signs in and disconnects, but may not hand a computer a key.
  const canSetToken = isAdeAvailable(window.ade?.cto?.setLinearToken);

  /* ── Handlers ── */
  const handleValidate = useCallback(async () => {
    const submittedToken = tokenInput.trim();
    if (!window.ade?.cto || !submittedToken || validatingRef.current || signingIn) return;
    // A read that still runs would put the old answer back.
    invalidateLoadRequests();
    setValidatingState(true);
    try {
      const status = await window.ade.cto.setLinearToken({ token: submittedToken }, requirePin(pinRef.current));
      setConnection(status);
      announce();
      if (status.connected) setTokenInput("");
      else showToast({ tone: "error", title: "Linear didn't accept the key", message: status.message ?? "Check the key, then try again.", report: false });
    } catch (err) {
      showToast({ tone: "error", title: "Couldn't check the key", message: plainErrorText(err, "Try again in a moment.") });
    } finally {
      setValidatingState(false);
      void loadStatus();
    }
  }, [announce, invalidateLoadRequests, loadStatus, setValidatingState, signingIn, tokenInput]);

  const handleDisconnect = useCallback(async () => {
    if (!window.ade?.cto) return;
    invalidateLoadRequests();
    setDisconnecting(true);
    try {
      const status = await window.ade.cto.clearLinearToken(requirePin(pinRef.current));
      setConnection(status);
      announce();
      setProjects(null);
      setTokenInput("");
    } catch (err) {
      showToast({ tone: "error", title: "Couldn't disconnect Linear", message: plainErrorText(err, "Failed to disconnect Linear.") });
    } finally {
      setDisconnecting(false);
      // Also after an error: a computer that answered too late can have done it.
      void loadStatus();
    }
  }, [announce, invalidateLoadRequests, loadStatus]);

  /**
   * Adds each link, carrying on past a failure so one refused key does not
   * strand the rest. Each added link joins the list at once (so its row says
   * Added) and is remembered. Returns the first failure, or null.
   */
  const addAutolinks = useCallback(async (candidates: GitHubAutolinkCandidate[]): Promise<PlainError | null> => {
    const github = window.ade?.github;
    if (!github || !githubRepo) return null;
    const repoSlug = `${githubRepo.owner}/${githubRepo.name}`;
    let failure: PlainError | null = null;
    for (const candidate of candidates) {
      setCreatingAutolinkId(candidate.id);
      try {
        const created = await github.createRepoAutolink({
          owner: githubRepo.owner,
          name: githubRepo.name,
          keyPrefix: candidate.keyPrefix,
          urlTemplate: candidate.urlTemplate,
          isAlphanumeric: candidate.isAlphanumeric,
        }, requirePin(pinRef.current));
        rememberAdded(repoSlug, candidate.keyPrefix);
        setGithubAutolinks((current) => [...current, created]);
      } catch (err) {
        failure ??= plainError(err, { fallback: `${BRAND.NAME} couldn't add the ${candidate.keyPrefix} link on GitHub.` });
      }
    }
    setCreatingAutolinkId(null);
    return failure;
  }, [githubRepo, pinKey]);

  const addAutolinkByHand = useCallback(async (candidate: GitHubAutolinkCandidate) => {
    setAutolinkError(null);
    setAutoAddFailure(null);
    setAutolinkError(await addAutolinks([candidate]));
  }, [addAutolinks]);

  // An admin never has to press Add: once the links are read (only an admin can
  // read them) and the workspace's team keys are known, ADE adds the missing
  // ones. Each key is tried once per page visit, and never again once added.
  useEffect(() => {
    if (!githubRepoSlug || !hasWorkspaceKey) return;
    if (!autolinksRead || autolinksLoading || autolinkError || creatingAutolinkId !== null) return;
    const missing = autolinkCandidates.filter((candidate) => {
      const key = addedKey(githubRepoSlug, candidate.keyPrefix);
      return !candidate.configured && !autoAddTriedRef.current.has(key) && !wasAdded(githubRepoSlug, candidate.keyPrefix);
    });
    if (!missing.length) return;
    for (const candidate of missing) autoAddTriedRef.current.add(addedKey(githubRepoSlug, candidate.keyPrefix));
    void addAutolinks(missing).then((failure) => {
      if (failure) setAutoAddFailure(`${BRAND.NAME} couldn't add these on GitHub: ${failure.text}`);
    });
  }, [addAutolinks, autolinkCandidates, autolinkError, autolinksLoading, autolinksRead, creatingAutolinkId, githubRepoSlug, hasWorkspaceKey]);

  const openApiSettings = (event: React.MouseEvent<HTMLAnchorElement>) => {
    const openExternal = window.ade?.app?.openExternal;
    if (!openExternal) return;
    event.preventDefault();
    void openExternal(LINEAR_API_SETTINGS_URL);
  };

  const facts: IntegrationFact[] = isConnected
    ? [
        ...(authModeLabel ? [{ label: "Signed in with", value: authModeLabel }] : []),
        { label: "Linear projects", value: String(connection?.projectCount ?? projects?.length ?? "—") },
      ]
    : [];
  const cancelSignInButton = signingIn ? (
    <button type="button" className="ade-modern-btn" data-variant="ghost" onClick={signIn.cancel}>
      Cancel
    </button>
  ) : null;

  const connectCard = (
    <IntegrationCard
      span="full"
      anchor={isConnected ? undefined : "linear-connection"}
      icon={<LinearMark size={15} />}
      title={broken ? "Connect Linear again" : "Connect Linear"}
      hint="Lanes, chats and pull requests in this project can then use your team's Linear issues."
    >
      <IntegrationChoices>
        <div className="ade-ig-choice" data-primary={canSignIn ? "true" : undefined}>
          <div className="ade-ig-choice-head">
            <b>Sign in with Linear</b>
            {canSignIn ? <span className="kit-tag">Recommended</span> : null}
          </div>
          <p>
            {signingIn
              ? isWebClientMode()
                ? `Approve it in the Linear tab that opened. Keep this ${BRAND.NAME} Web tab open until then.`
                : "Approve it in the browser window that opened. You can leave this page; the sign-in goes on."
              : canSignIn
                ? "Opens Linear in your browser and connects the workspace you have selected there."
                : readOnly
                  ? NEEDS_ONLINE_COMPUTER
                  : canSetToken
                    ? "Linear can't send a sign-in back to this build. Use an API key."
                    : "Linear can't send a sign-in back to this address. Connect Linear in the desktop app."}
          </p>
          <div className="ade-ig-form-row ade-ig-choice-foot">
            <button type="button" className="ade-modern-btn" data-tone="primary" onClick={signIn.start} disabled={!canSignIn || signingIn || validating}>
              {signingIn ? <CircleNotch size={13} className="animate-spin" /> : <ArrowSquareOut size={13} />}
              {signingIn ? "Waiting for Linear…" : "Sign in with Linear"}
            </button>
            {cancelSignInButton}
          </div>
        </div>
        <div className="ade-ig-choice" data-off={canSetToken ? undefined : "true"}>
          <div className="ade-ig-choice-head">
            <b>Use an API key</b>
          </div>
          <p>
            {canSetToken ? (
              <>
                Create a personal key in{" "}
                <a href={LINEAR_API_SETTINGS_URL} target="_blank" rel="noopener noreferrer" onClick={openApiSettings} className="ade-ig-link">
                  Linear › Settings › API
                </a>{" "}
                and paste it here.
              </>
            ) : `${BRAND.NAME} Web can't save a key. ${canSignIn ? "Sign in with Linear, or add" : "Add"} the key in the desktop app.`}
          </p>
          <div className="ade-ig-form-row ade-ig-choice-foot">
            <input
              type="password"
              aria-label="Linear API key"
              placeholder="lin_api_…"
              className="ade-modern-field"
              data-mono="true"
              value={tokenInput}
              disabled={!canSetToken}
              onChange={(e) => setTokenInput(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && !validating && !signingIn && tokenInput.trim()) {
                  e.preventDefault();
                  void handleValidate();
                }
              }}
            />
            <button
              type="button"
              className="ade-modern-btn"
              onClick={() => void handleValidate()}
              disabled={!canSetToken || validating || signingIn || !tokenInput.trim()}
            >
              {validating ? <CircleNotch size={12} className="animate-spin" /> : null}
              Connect
            </button>
          </div>
        </div>
      </IntegrationChoices>
    </IntegrationCard>
  );

  // A failure that may pass offers another try.
  const autolinkActions: NoticeAction[] | undefined = autolinkError?.next === "retry"
    ? [{ label: "Reload links", onClick: () => void loadGithubAutolinks() }]
    : undefined;
  const autolinksRefusedNote = autolinksRefused ? refusedLinksNote(autolinkError.text, githubRepoSlug, exampleIssueKey) : null;

  // Detection is done and the project has no GitHub repository: there is nothing to list.
  const notOnGithub = !githubRepoSlug && !autolinksLoading && !autolinkError;
  const linksCard = (
    <IntegrationCard
      span="full"
      icon={<LinkSimple size={16} weight="bold" />}
      title="Links on GitHub"
      hint={notOnGithub
        ? `${reach.projectName} is not on GitHub, so it has no pull requests or commits there to link.`
        : <>Issue keys like {exampleIssueKey} become links to Linear in the pull requests, commits and comments of {githubRepoSlug ? <b>{githubRepoSlug}</b> : "this repository"}.</>}
      badge={autolinkCandidates.length > 0 && !autolinksRefused && !notOnGithub && autolinksRead ? (
        <span className="kit-tag" data-tone={configuredAutolinkCount === autolinkCandidates.length ? "ok" : undefined}>
          {configuredAutolinkCount === autolinkCandidates.length ? "All added" : `${configuredAutolinkCount} of ${autolinkCandidates.length} added`}
        </span>
      ) : null}
      actions={notOnGithub ? null : (
        <button
          type="button"
          className="ade-modern-btn"
          data-variant="ghost"
          data-icon="true"
          aria-label="Check again"
          title="Check again"
          onClick={() => void loadGithubAutolinks()}
          disabled={autolinksLoading || creatingAutolinkId !== null}
        >
          <ArrowClockwise size={13} className={autolinksLoading ? "ade-icon-spin" : undefined} />
        </button>
      )}
    >
      {notOnGithub ? null : (
        <>
          {autolinksRefusedNote ? (
            <p className="ade-ig-note">{autolinksRefusedNote}</p>
          ) : autolinkCandidates.length > 0 ? (
            <div className="ade-ig-tiles">
              {autolinkCandidates.map((candidate) => {
                const busy = creatingAutolinkId === candidate.id;
                return (
                  <div key={candidate.id} className="ade-ig-mini-row">
                    <code className="kit-tag" style={{ flex: "none" }}>{candidate.keyPrefix}123</code>
                    <span className="ade-ig-mini-detail">{candidate.desc}</span>
                    {candidate.configured ? (
                      <span className="kit-tag" data-tone="ok"><CheckCircle size={11} weight="fill" /> Added</span>
                    ) : busy ? (
                      <span className="kit-tag"><CircleNotch size={11} className="animate-spin" /> Adding</span>
                    ) : autolinksRead && !autolinksLoading && githubRepo && hasWorkspaceKey ? (
                      <button
                        type="button"
                        className="ade-modern-btn"
                        data-size="sm"
                        onClick={() => void addAutolinkByHand(candidate)}
                        disabled={creatingAutolinkId !== null}
                      >
                        Add
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : projects === null ? (
            <p className="ade-ig-note"><CircleNotch size={12} className="animate-spin" /> Reading your teams from Linear…</p>
          ) : (
            <p className="ade-ig-note">No team in this workspace has a project yet, so there are no issue keys to link.</p>
          )}
          {autoAddFailure ? <p className="ade-ig-note">{autoAddFailure}</p> : null}
          {autolinkError && !autolinksRefused ? (
            <Banner
              layout="inline"
              model={{
                id: "linear-autolink-error",
                tone: "error",
                title: autolinkError.text,
                actions: autolinkActions,
              }}
            />
          ) : null}
        </>
      )}
    </IntegrationCard>
  );

  const status: { tone: IntegrationTone; label: string } = signingIn
    ? { tone: "checking", label: "Waiting for Linear…" }
    : connection == null
      ? statusReadFailed ? { tone: "warn", label: "Couldn't check" } : { tone: "checking", label: "Checking…" }
      : isConnected
        ? { tone: "ok", label: "Connected" }
        : broken ? { tone: "warn", label: "Needs attention" } : { tone: "neutral", label: "Not connected" };

  return (
    <IntegrationPage id="linear">
      <ConnectionReachLine reach={reach} label="Linear" />
      <IntegrationHero
        id="linear"
        anchor={isConnected ? "linear-connection" : undefined}
        status={status}
        accountNote={signingIn ? null : statusReadFailed && !connection ? `${BRAND.NAME} couldn't read this project's Linear connection.` : undefined}
        account={isConnected ? {
          avatar: <LinearWorkspaceAvatar organizationName={connection?.organizationName} logoUrl={connection?.organizationLogoUrl} />,
          title: workspaceLabel ?? "Linear",
          detail: connection?.viewerName ? `as ${connection.viewerName}` : connection?.organizationUrlKey ? `linear.app/${connection.organizationUrlKey}` : null,
        } : null}
        actions={isConnected ? (
          <>
            <button
              type="button"
              className="ade-modern-btn"
              onClick={signIn.start}
              disabled={!canSignIn || signingIn || validating || disconnecting}
              title={readOnly ? NEEDS_ONLINE_COMPUTER : "Sign in again, for the workspace selected in Linear"}
            >
              {signingIn ? <CircleNotch size={12} className="animate-spin" /> : null}
              {signingIn ? "Waiting for Linear…" : "Switch workspace"}
            </button>
            {cancelSignInButton}
          </>
        ) : statusReadFailed && !connection ? (
          <button type="button" className="ade-modern-btn" data-size="sm" onClick={() => void loadStatus()}>
            Check again
          </button>
        ) : null}
        facts={facts}
        topBar={{
          label: "Linear issues",
          checked: issueTopBar.linear,
          onChange: (next) => setIssueTopBarVisible("linear", next),
          anchor: "linear-top-bar",
        }}
      />

      {broken ? (
        <Banner
          layout="inline"
          model={{
            id: "linear-connection-broken",
            tone: "warning",
            icon: <LinearMark size={14} />,
            title: "Linear does not accept this project's connection now",
            detail: connection.message ?? "Sign in again, or paste a new API key.",
            actions: [{ label: "Check again", onClick: () => void loadStatus() }],
          }}
        />
      ) : null}
      {readOnly ? <NoProjectCopyNotice what={isConnected ? "The agent, the links on GitHub and changes to this connection" : "Changes to this connection"} /> : null}
      {connection == null || (readOnly && isConnected) ? null : (
        <IntegrationColumns>
          {isConnected ? null : connectCard}
          {/* The agent is the workspace's: after Switch workspace nothing of the one before stays. */}
          {readOnly ? null : <LinearAgentSection key={orgUrlKey ?? ""} connected={isConnected} viewerIsAdmin={connection.viewerIsAdmin ?? null} pin={pin} project={projectKey} />}
          {isConnected ? linksCard : null}
        </IntegrationColumns>
      )}

      {isConnected || broken ? (
        <IntegrationDangerZone
          title="Disconnect Linear"
          detail={`Chats and lanes of ${reach.projectName} stop reading and updating ${workspaceLabel ? `${workspaceLabel}'s issues` : "Linear issues"}${reach.where ? `, ${reach.where}` : ""}.`}
          actionLabel="Disconnect"
          busy={disconnecting}
          disabled={signingIn || validating}
          disabledReason={readOnly ? NEEDS_ONLINE_COMPUTER : null}
          confirm={{ title: "Disconnect Linear?", message: `This disconnects Linear for ${reach.projectName}${reach.where ? ` ${reach.where}` : ""}. You can connect again anytime.` }}
          onConfirm={() => handleDisconnect()}
        />
      ) : null}
    </IntegrationPage>
  );
}
