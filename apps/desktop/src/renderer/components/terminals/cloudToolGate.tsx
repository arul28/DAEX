import { useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { connectGithubForCloud } from "../../lib/githubConnect";
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { CloudGitChangedFile, CloudGitSummary, CloudGitSummaryCounts, CloudSessionRow } from "../../../../../account-directory/src/cloud/contract";
import { cloudCatalogOf, cloudOutOfHours, cloudSmallUsesHours, type CloudMachine } from "../../../shared/adeCloud";
import { isAccountAnsweredPin } from "../../../shared/adeCloud/binding";
import { normalizeGitRemoteIdentity } from "../../../shared/crossMachineHandoff";
import { cloudTierOfMachine, cloudTiers, cloudTierUsesHours } from "../../../shared/cloudTiers";
import type { FileChange, GitCommitSummary, OpenProjectBinding } from "../../../shared/types";
import { stripAnsi } from "../../../shared/ansiStrip";
import { openCloudPlanSettings } from "../remoteTargets/openCloudPlanSettings";
import { CloudLaneSavedWork } from "../cloudLane/CloudLaneSavedWork";
import { useCloudLanePendingPower } from "../cloudLane/cloudLanePendingPower";
import { signInCloudComputerAgain } from "../cloudLane/cloudSignInAgain";
import { freeWithAdsNow, type CloudLaneMachine } from "../../../shared/cloudLaneLaunch";
import { computerIsDown, useCloudComputer } from "../remoteTargets/useCloudComputer";
import { Banner } from "../ui/notice";
import { useNativeToolFeeds } from "./NativeToolFeedsContext";
import { BRAND } from "../../../shared/brand";
import { captureError } from "../../../shared/sentry/capture";
import { savedAgoLabel } from "../../lib/adeCloudAccountRead";
import {
  CloudFreeGithubHold,
  cloudFreeCreditsHoldActions,
  freePlanGithubHold,
  useCloudFreeUnlock,
} from "../settings/cloudDashboard/CloudFreeGithubNotice";
import { effectiveRuntimeBinding } from "../../lib/chatMachineRouting";
import { useAppStore } from "../../state/appStore";
import { noteCloudPersonStart } from "../../state/cloudAdsSent";
import { CLOUD_COMPUTER_SIGNED_OUT_SENTENCE, CLOUD_COMPUTER_SIGN_IN_LABEL, CLOUD_COMPUTER_UNAVAILABLE_LABEL, CLOUD_MAC_PHASE_LABEL, cloudMacPhaseOf, cloudMacSentence } from "../../../shared/cloudMac";

/**
 * DAEX Cloud's half of a Work tool: opening a tool tab on a sleeping cloud
 * computer NEVER wakes it. Instead it shows what the account already saved
 * from that lane (Git summary + changed files, saved terminal/CLI output,
 * lane backups) alongside one explicit Wake / Start button.
 *
 * Keep-awake (`useStillWatching`) only runs for live interactive streams
 * (desktop, Android, App Control, localhost Browser preview, or iOS on Mac)
 * and only while the person actively interacts inside that tool within the
 * last 2.5 minutes — passive hover or an open Files/Git/Terminal pane never
 * holds a cloud computer awake.
 */

/**
 * Tools that run on the computer; PR and Issues don't need it awake. Apple
 * Development also needs the lane's computer awake unless the user explicitly
 * routed it to another Mac (`runsElsewhere === true`).
 */
const TOOLS_NEEDING_COMPUTER = new Set<string>([
  "terminal", "git", "files", "android", "app-control", "mac-desktop", "windows-desktop", "side-chat", "browser",
]);

/** Only live interactive streams may keep an already-awake cloud computer awake. */
const LIVE_INTERACTIVE_TOOLS = new Set<string>([
  "android", "app-control", "mac-desktop", "windows-desktop", "browser",
]);

/** How long after a click-open a live interactive tool's initial mount counts as active interaction. */
const OPENED_BY_PERSON_WINDOW_MS = 4_000;
/** Once a minute, while the person actively interacted inside a live stream tool recently. */
const STILL_WATCHING_MS = 60_000;
/** Idle fallback (2.5 min): without real input inside the live stream tool, stop holding the box awake. */
const INTERACTION_IDLE_FALLBACK_MS = 150_000;
/** How often to sample `navigator.userActivation.isActive` while focus sits in a cross-origin stream iframe. */
const IFRAME_ACTIVATION_POLL_MS = 2_000;
/** Maximum saved changed files rendered in a resting Git/Files preview. */
const MAX_RESTING_PREVIEW_FILES = 120;
/** Maximum saved terminal lines rendered in a resting Terminal preview. */
const MAX_RESTING_TERMINAL_LINES = 500;

const FILE_KIND_BADGE: Record<FileChange["kind"], string> = {
  modified: "M",
  added: "A",
  deleted: "D",
  renamed: "R",
  untracked: "U",
  unknown: "?",
};

export type WorkToolOpen = { tool: string; at: number };

/** Whether the tool needs this lane's computer running for live actions. */
export function needsComputerFor(tool: string, _box: CloudMachine | null): boolean {
  return TOOLS_NEEDING_COMPUTER.has(tool) || tool === "ios";
}

/**
 * Whether `CloudToolGate` should gate `tool` while the lane's cloud computer is
 * asleep/down. A tool routed to another machine (`runsElsewhere === true`, e.g.
 * Apple Development switched to a peer Mac) stays ungated.
 */
export function shouldGateCloudTool(
  tool: string,
  box: CloudMachine | null,
  runsElsewhere?: boolean | null,
): boolean {
  return runsElsewhere !== true && needsComputerFor(tool, box);
}

/** Whether active interaction inside this tool should hold an awake cloud computer awake. */
function keepsAwakeWhileInteracting(tool: string, box: CloudMachine | null): boolean {
  return LIVE_INTERACTIVE_TOOLS.has(tool) || (tool === "ios" && box?.os === "mac");
}

function useStillWatching(
  tool: string,
  pin: OpenProjectBinding | null | undefined,
  box: CloudMachine | null,
  needsComputer: boolean,
  opened: WorkToolOpen | null,
  containerRef: RefObject<HTMLDivElement | null>,
): void {
  // No pin is the tab's bound project, the same computer `useCloudComputer` read.
  const bound = useAppStore((state) => state.projectBinding ?? null);
  const machine = effectiveRuntimeBinding(pin, bound);
  const pinRef = useRef(machine);
  pinRef.current = machine;
  const pinKey = machine?.key ?? null;
  const { browserStatus } = useNativeToolFeeds();
  // The Browser counts only on the lane's own dev server; a local page keeps it awake, the open web does not.
  const onLanePreview = tool !== "browser" || isLocalPreviewUrl(browserStatus?.url ?? null);
  const interactive = keepsAwakeWhileInteracting(tool, box);
  const watching = Boolean(box && box.state === "running") && onLanePreview && needsComputer && interactive;
  const openedByPerson = opened != null && opened.tool === tool && Date.now() - opened.at < OPENED_BY_PERSON_WINDOW_MS;
  const lastInteractionAtRef = useRef<number>(openedByPerson ? Date.now() : 0);

  useEffect(() => {
    if (openedByPerson) lastInteractionAtRef.current = Date.now();
  }, [openedByPerson, tool, pinKey]);

  useEffect(() => {
    if (!watching) return;
    const container = containerRef.current;
    const noteInteraction = () => {
      lastInteractionAtRef.current = Date.now();
    };
    // Track ONLY real user interactions inside this tool (clicks, keys, wheel, touch, input) —
    // never passive mousemove/hover and never global window presence outside this tool.
    const events: ReadonlyArray<keyof HTMLElementEventMap> = ["pointerdown", "keydown", "wheel", "touchstart", "input"];
    if (container) {
      for (const name of events) container.addEventListener(name, noteInteraction, { capture: true, passive: true });
    }
    // Embedded cross-origin stream iframes (e.g. cloud Mac desktop / browser preview)
    // do not bubble DOM events to the host; sample `navigator.userActivation.isActive`
    // only while focus is inside an iframe contained within this tool panel.
    const iframeTimer = window.setInterval(() => {
      if (!container || !document.hasFocus()) return;
      const active = document.activeElement;
      if (active?.tagName === "IFRAME" && container.contains(active) && navigator.userActivation?.isActive) {
        lastInteractionAtRef.current = Date.now();
      }
    }, IFRAME_ACTIVATION_POLL_MS);

    const beat = () => {
      const now = Date.now();
      if (!document.hasFocus()) return;
      if (now - lastInteractionAtRef.current > INTERACTION_IDLE_FALLBACK_MS) return;
      const currentPin = pinRef.current;
      if (!currentPin) return;
      void window.ade.workTools?.noteWatching?.(currentPin, tool).catch((error: unknown) => {
        console.warn("[cloud] still-watching signal failed", error);
      });
    };
    const timer = window.setInterval(beat, STILL_WATCHING_MS);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(iframeTimer);
      if (container) {
        for (const name of events) container.removeEventListener(name, noteInteraction, { capture: true });
      }
    };
    // Keyed on the stable pin key; the pin object is read through `pinRef`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinKey, watching, tool]);
}

function isLocalPreviewUrl(url: string | null): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "127.0.0.1" || host.endsWith(".localhost");
  } catch {
    return false;
  }
}

function gitStatusBadge(status: string): string {
  const code = status.trim().toUpperCase();
  if (code === "??") return "U";
  if (code.startsWith("A")) return "A";
  if (code.startsWith("D")) return "D";
  if (code.startsWith("R")) return "R";
  if (code.startsWith("M")) return "M";
  return FILE_KIND_BADGE[status as FileChange["kind"]] ?? "?";
}

function gitStatusTone(badge: string): string {
  if (badge === "A" || badge === "U") return "text-emerald-400/90";
  if (badge === "D") return "text-rose-400/90";
  if (badge === "R") return "text-sky-400/90";
  return "text-amber-300/90";
}

/**
 * Saved Git, Files, or Terminal output from the account for a resting cloud
 * lane so the user can inspect real lane state without waking the computer.
 */
function RestingCloudToolSavedPreview({
  tool,
  pin,
  box,
  laneMeta,
  machineKey,
  laneId,
}: {
  tool: string;
  pin: OpenProjectBinding | null | undefined;
  box: CloudMachine;
  laneMeta: CloudLaneMachine["lane"] | null;
  machineKey: string | null;
  laneId: string | null;
}): JSX.Element | null {
  const bound = useAppStore((state) => state.projectBinding ?? null);
  const effectivePin = effectiveRuntimeBinding(pin, bound);
  const origin =
    (pin?.kind === "remote" ? pin.gitOriginUrl ?? null : null)
    ?? laneMeta?.projectOrigin
    ?? bound?.gitOriginUrl
    ?? null;
  const pinKey = effectivePin?.key ?? null;
  const isGit = tool === "git";
  const isFiles = tool === "files";
  const isGitOrFiles = isGit || isFiles;
  const isTerminal = tool === "terminal";

  const [retryCount, setRetryCount] = useState(0);
  const [gitState, setGitState] = useState<{
    loading: boolean;
    error: boolean;
    summary: CloudGitSummary | CloudGitSummaryCounts | null;
    changed: CloudGitChangedFile[];
    commits: GitCommitSummary[];
    repoFiles: string[];
    repoFilesTruncated: boolean;
  }>({ loading: false, error: false, summary: null, changed: [], commits: [], repoFiles: [], repoFilesTruncated: false });
  const [fileFilter, setFileFilter] = useState("");

  const [termState, setTermState] = useState<{
    loading: boolean;
    error: boolean;
    sessions: CloudSessionRow[];
    selectedId: string | null;
    text: string | null;
    textLoading: boolean;
    textError: boolean;
  }>({ loading: false, error: false, sessions: [], selectedId: null, text: null, textLoading: false, textError: false });

  useEffect(() => {
    if (!isGitOrFiles || !laneId) return;
    let cancelled = false;
    setGitState({ loading: true, error: false, summary: null, changed: [], commits: [], repoFiles: [], repoFilesTruncated: false });
    const accountCall = window.ade?.adeCloud?.accountCall;
    const overviewFn = window.ade?.adeCloud?.projectOverview;
    let readFailed = false;
    const noteReadError = (step: string, error: unknown) => {
      readFailed = true;
      captureError(error, { level: "warning", handled: true, fingerprint: ["cloud-tool-resting", step] });
    };

    const normalizedOrigin = normalizeGitRemoteIdentity(origin) ?? origin;
    // Direct zero-wake saved Git summary (includes changed files with +added / -removed);
    // fall back to `projectOverview` only when `gitSummary` is unavailable or returns null.
    const summaryRead: Promise<{ direct: CloudGitSummary | null; fallback: CloudGitSummaryCounts | null }> = (async () => {
      let direct: CloudGitSummary | null = null;
      if (machineKey && typeof accountCall === "function") {
        try {
          const answer = await accountCall({ call: "gitSummary", machineKey, laneId });
          if (answer?.ok) direct = answer.result ?? null;
        } catch (error) {
          noteReadError("git-summary", error);
        }
      }
      if (direct) return { direct, fallback: null };
      if (normalizedOrigin && typeof overviewFn === "function") {
        try {
          const overview = await overviewFn({ origin: normalizedOrigin });
          const fallback =
            overview?.git.find((entry) => entry.laneId === laneId && (!machineKey || entry.machineKey === machineKey))
            ?? overview?.git.find((entry) => entry.laneId === laneId)
            ?? null;
          return { direct: null, fallback };
        } catch (error) {
          noteReadError("project-overview", error);
        }
      }
      return { direct: null, fallback: null };
    })();

    // Only call diff/git IPC when the pin is account-answered so it never dials a sleeping computer.
    const accountPin = effectivePin && isAccountAnsweredPin(effectivePin) ? effectivePin : null;
    const commitsRead: Promise<GitCommitSummary[]> = isGit && accountPin && window.ade?.git?.listRecentCommits
      ? window.ade.git.listRecentCommits({ laneId, limit: 8 }, accountPin).catch((error: unknown) => {
          noteReadError("recent-commits", error);
          return [];
        })
      : Promise.resolve([]);

    // Saved file tree index from the resting lane's mention snapshot (zero wake).
    const mentionFilesRead: Promise<{ files: string[]; truncated: boolean }> =
      isFiles && machineKey && normalizedOrigin && typeof accountCall === "function"
        ? accountCall({ call: "mentionSnapshot", machineKey, projectKey: normalizedOrigin, laneId })
            .then((answer) => {
              if (!answer?.ok || !answer.result || ("unchanged" in answer.result && answer.result.unchanged)) {
                return { files: [], truncated: false };
              }
              const snap = "snapshot" in answer.result ? answer.result.snapshot : null;
              const entry = snap?.files?.[laneId] ?? (snap?.files ? Object.values(snap.files)[0] : undefined);
              return { files: entry?.files ?? [], truncated: Boolean(entry?.truncated) };
            })
            .catch((error: unknown) => {
              noteReadError("mention-snapshot", error);
              return { files: [], truncated: false };
            })
        : Promise.resolve({ files: [], truncated: false });

    void Promise.all([summaryRead, commitsRead, mentionFilesRead]).then(
      ([{ direct, fallback }, commits, mentionFiles]) => {
        if (cancelled) return;
        const summary = direct ?? fallback;
        const changed = direct?.changed ?? [];
        setGitState({
          loading: false,
          error: readFailed && !summary && changed.length === 0 && commits.length === 0 && mentionFiles.files.length === 0,
          summary,
          changed,
          commits,
          repoFiles: mentionFiles.files,
          repoFilesTruncated: mentionFiles.truncated,
        });
      },
    );
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isGitOrFiles, isGit, isFiles, laneId, origin, machineKey, pinKey, retryCount]);

  useEffect(() => {
    if (!isTerminal || !machineKey) return;
    const listFn = window.ade?.adeCloud?.savedSessions;
    if (typeof listFn !== "function") return;
    let cancelled = false;
    setTermState({ loading: true, error: false, sessions: [], selectedId: null, text: null, textLoading: false, textError: false });
    void listFn({ machineKey })
      .then((res) => {
        if (cancelled) return;
        const rows = (res?.sessions ?? []).filter((row) => !laneId || !row.laneId || row.laneId === laneId);
        setTermState({
          loading: false,
          error: false,
          sessions: rows,
          selectedId: rows[0]?.sessionId ?? null,
          text: null,
          textLoading: rows.length > 0,
          textError: false,
        });
      })
      .catch((error: unknown) => {
        captureError(error, { level: "warning", handled: true, fingerprint: ["cloud-tool-resting", "saved-sessions"] });
        if (!cancelled) setTermState({ loading: false, error: true, sessions: [], selectedId: null, text: null, textLoading: false, textError: false });
      });
    return () => { cancelled = true; };
  }, [isTerminal, machineKey, laneId, retryCount]);

  const selectedSessionId = termState.selectedId;
  useEffect(() => {
    if (!isTerminal || !machineKey || !selectedSessionId) return;
    const accountCall = window.ade?.adeCloud?.accountCall;
    if (typeof accountCall !== "function") return;
    let cancelled = false;
    setTermState((prev) => ({ ...prev, textLoading: true, textError: false }));
    void accountCall({ call: "savedSession", machineKey, sessionId: selectedSessionId })
      .then((answer) => {
        if (cancelled) return;
        const raw = answer?.ok && answer.result?.text ? stripAnsi(answer.result.text) : "";
        const lines = raw ? raw.split("\n") : [];
        const clipped = lines.length > MAX_RESTING_TERMINAL_LINES
          ? lines.slice(-MAX_RESTING_TERMINAL_LINES).join("\n")
          : raw;
        setTermState((prev) => ({ ...prev, text: clipped || null, textLoading: false, textError: false }));
      })
      .catch((error: unknown) => {
        captureError(error, { level: "warning", handled: true, fingerprint: ["cloud-tool-resting", "saved-session-text"] });
        if (!cancelled) setTermState((prev) => ({ ...prev, text: null, textLoading: false, textError: true }));
      });
    return () => { cancelled = true; };
  }, [isTerminal, machineKey, selectedSessionId, retryCount]);

  if (isGitOrFiles) {
    if (gitState.loading) {
      return <div className="text-[11.5px] text-muted-fg/75">Reading saved lane snapshot…</div>;
    }
    if (gitState.error) {
      return (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-fg/[0.02] px-3 py-2 text-[11.5px] text-muted-fg">
          <span>Couldn't load the saved lane snapshot.</span>
          <button
            type="button"
            className="rounded border border-border/60 px-2 py-0.5 text-[11px] text-fg hover:bg-fg/[0.06]"
            onClick={() => setRetryCount((n) => n + 1)}
          >
            Retry
          </button>
        </div>
      );
    }
    const { summary, changed, commits, repoFiles, repoFilesTruncated } = gitState;
    const laneWork = box.laneWork ?? null;
    const branchLabel = summary?.branch ?? laneMeta?.laneName ?? null;
    const summaryChangedCount = summary && "changedCount" in summary ? summary.changedCount : 0;
    const summaryDirty = summary && "dirty" in summary ? summary.dirty : false;
    const effectiveChangedCount = changed.length > 0 ? changed.length : summaryChangedCount;
    const hasAnything = Boolean(summary || changed.length > 0 || commits.length > 0 || repoFiles.length > 0 || laneWork);
    if (!hasAnything) return null;
    const checkedAt = summary?.checkedAt ?? laneWork?.checkedAt ?? null;
    const checked = checkedAt ? savedAgoLabel(checkedAt, "Saved") : null;
    const shownChanged = changed.slice(0, MAX_RESTING_PREVIEW_FILES);
    const needle = fileFilter.trim().toLowerCase();
    const filteredRepoFiles = needle
      ? repoFiles.filter((filePath) => filePath.toLowerCase().includes(needle))
      : repoFiles;
    const shownRepoFiles = filteredRepoFiles.slice(0, MAX_RESTING_PREVIEW_FILES);

    return (
      <div
        className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden rounded-lg border border-border/50 bg-fg/[0.02] p-3"
        data-testid={isFiles ? "cloud-tool-resting-files-preview" : "cloud-tool-resting-git-preview"}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-muted-fg">
          <div className="flex flex-wrap items-center gap-2 font-mono text-fg/85">
            {branchLabel ? <span>{branchLabel}</span> : null}
            {summary && summary.ahead > 0 ? <span className="text-emerald-400/90">↑{summary.ahead}</span> : null}
            {summary && summary.behind > 0 ? <span className="text-amber-300/90">↓{summary.behind}</span> : null}
            {effectiveChangedCount > 0 ? (
              <span className="font-sans text-muted-fg">{effectiveChangedCount} changed {effectiveChangedCount === 1 ? "file" : "files"}</span>
            ) : summaryDirty ? (
              <span className="font-sans text-muted-fg">Uncommitted changes</span>
            ) : summary ? (
              <span className="font-sans text-muted-fg">Working tree clean</span>
            ) : laneWork ? (
              <span className="font-sans text-muted-fg">{laneWork.unpushed ? "Unpushed local work" : "Pushed to remote"}</span>
            ) : null}
            {laneWork?.prState ? (
              <span className="rounded bg-fg/[0.07] px-1.5 py-0.5 font-sans text-[10px] capitalize text-fg/80">
                PR {laneWork.prState}
              </span>
            ) : null}
          </div>
          {checked ? <span className="text-[11px] text-muted-fg/75">{checked}</span> : null}
        </div>

        {shownChanged.length > 0 ? (
          <div className="flex min-h-0 flex-col gap-1 overflow-hidden">
            <div className="text-[10.5px] font-medium uppercase tracking-wider text-muted-fg/70">Changed files</div>
            <div className="max-h-56 overflow-y-auto rounded border border-border/40 bg-bg/50 px-2 py-1.5 font-mono text-[11px] leading-relaxed">
              {shownChanged.map((file) => {
                const badge = gitStatusBadge(file.status);
                return (
                  <div key={file.path} className="flex items-center justify-between gap-2 py-0.5 text-fg/85">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className={`w-3 shrink-0 text-center text-[10px] font-semibold ${gitStatusTone(badge)}`}>
                        {badge}
                      </span>
                      <span className="truncate">{file.path}</span>
                    </div>
                    {(file.added > 0 || file.removed > 0) ? (
                      <span className="shrink-0 text-[10.5px] tabular-nums text-muted-fg">
                        {file.added > 0 ? <span className="text-emerald-400/90">+{file.added}</span> : null}
                        {file.added > 0 && file.removed > 0 ? " " : null}
                        {file.removed > 0 ? <span className="text-rose-400/90">−{file.removed}</span> : null}
                      </span>
                    ) : null}
                  </div>
                );
              })}
              {changed.length > shownChanged.length ? (
                <div className="pt-1 font-sans text-[11px] text-muted-fg/75">
                  +{changed.length - shownChanged.length} more changed files
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {isGit && commits.length > 0 ? (
          <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-hidden">
            <div className="text-[10.5px] font-medium uppercase tracking-wider text-muted-fg/70">Recent pushed commits</div>
            <div className="min-h-0 flex-1 overflow-y-auto rounded border border-border/40 bg-bg/50 px-2 py-1.5 text-[11px] leading-relaxed">
              {commits.map((commit) => (
                <div key={commit.sha} className="flex items-center justify-between gap-2 py-0.5 text-fg/85">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0 font-mono text-[10.5px] text-muted-fg">{commit.shortSha}</span>
                    <span className="truncate">{commit.subject}</span>
                  </div>
                  {commit.authorName ? <span className="shrink-0 text-[10.5px] text-muted-fg/75">{commit.authorName}</span> : null}
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {isFiles && repoFiles.length > 0 ? (
          <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10.5px] font-medium uppercase tracking-wider text-muted-fg/70">
                Saved lane files ({filteredRepoFiles.length}{repoFilesTruncated && !needle ? "+" : ""})
              </span>
              <input
                type="text"
                value={fileFilter}
                onChange={(event) => setFileFilter(event.target.value)}
                placeholder="Filter files…"
                className="w-40 rounded border border-border/50 bg-bg/70 px-2 py-0.5 text-[11px] text-fg placeholder:text-muted-fg/60 focus:border-fg/30 focus:outline-none"
              />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto rounded border border-border/40 bg-bg/50 px-2 py-1.5 font-mono text-[11px] leading-relaxed text-fg/80">
              {shownRepoFiles.map((filePath) => (
                <div key={filePath} className="truncate py-0.5">{filePath}</div>
              ))}
              {filteredRepoFiles.length > shownRepoFiles.length ? (
                <div className="pt-1 font-sans text-[11px] text-muted-fg/75">
                  +{filteredRepoFiles.length - shownRepoFiles.length} more files
                </div>
              ) : null}
              {filteredRepoFiles.length === 0 ? (
                <div className="py-1 font-sans text-[11px] text-muted-fg/75">No saved files match “{fileFilter}”.</div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    );
  }

  if (isTerminal) {
    if (termState.loading) {
      return <div className="text-[11.5px] text-muted-fg/75">Reading saved terminal output…</div>;
    }
    if (termState.error) {
      return (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-fg/[0.02] px-3 py-2 text-[11.5px] text-muted-fg">
          <span>Couldn't load saved terminal sessions.</span>
          <button
            type="button"
            className="rounded border border-border/60 px-2 py-0.5 text-[11px] text-fg hover:bg-fg/[0.06]"
            onClick={() => setRetryCount((n) => n + 1)}
          >
            Retry
          </button>
        </div>
      );
    }
    if (termState.sessions.length === 0) {
      return (
        <div className="rounded-lg border border-border/40 bg-fg/[0.02] px-3 py-2.5 text-[11.5px] text-muted-fg/80">
          No saved terminal output was recorded before this computer went to sleep.
        </div>
      );
    }
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden rounded-lg border border-border/50 bg-fg/[0.02] p-3" data-testid="cloud-tool-resting-terminal-preview">
        <div className="flex flex-wrap items-center gap-1.5">
          {termState.sessions.map((row) => {
            const active = row.sessionId === termState.selectedId;
            return (
              <button
                key={row.sessionId}
                type="button"
                className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${active ? "border-fg/30 bg-fg/[0.08] text-fg" : "border-border/50 text-muted-fg hover:bg-fg/[0.04]"}`}
                onClick={() => setTermState((prev) => ({ ...prev, selectedId: row.sessionId }))}
              >
                {row.title || (row.kind === "shell" ? "Shell" : "CLI")}
              </button>
            );
          })}
        </div>
        <div className="min-h-0 flex-1 overflow-auto rounded border border-border/40 bg-black/25 p-2.5 font-mono text-[11px] leading-relaxed text-fg/85">
          {termState.textLoading ? (
            <span className="font-sans text-muted-fg/75">Loading saved output…</span>
          ) : termState.textError ? (
            <div className="flex items-center justify-between gap-2 font-sans text-muted-fg">
              <span>Couldn't load saved output for this session.</span>
              <button
                type="button"
                className="rounded border border-border/60 px-2 py-0.5 text-[11px] text-fg hover:bg-fg/[0.06]"
                onClick={() => setRetryCount((n) => n + 1)}
              >
                Retry
              </button>
            </div>
          ) : termState.text ? (
            <pre className="m-0 whitespace-pre-wrap break-words">{termState.text}</pre>
          ) : (
            <span className="font-sans text-muted-fg/75">No saved terminal output for this session.</span>
          )}
        </div>
      </div>
    );
  }

  return null;
}

/** Wraps one Work tool panel. Renders the tool itself when the computer can answer, or a saved resting preview with a Wake action. */
export function CloudToolGate({
  tool,
  pin,
  opened,
  runsElsewhere = false,
  children,
}: {
  tool: string;
  pin: OpenProjectBinding | null | undefined;
  /**
   * This chat's device for the tool is on another machine (its choice in the
   * Runs on row): the tool never needs this computer, so it never wakes it.
   */
  runsElsewhere?: boolean | null;
  /** The last tool a person clicked open, and when. */
  opened: WorkToolOpen | null;
  children: ReactNode;
}) {
  // Apple Development is read too, to gate sleeping cloud boxes unless routed elsewhere.
  const { box, account, refresh } = useCloudComputer(pin, TOOLS_NEEDING_COMPUTER.has(tool) || tool === "ios");
  const needsComputer = shouldGateCloudTool(tool, box, runsElsewhere);
  const toolContainerRef = useRef<HTMLDivElement | null>(null);
  useStillWatching(tool, pin, box, needsComputer, opened, toolContainerRef);

  const down = computerIsDown(box);
  // Out of hours stops the sizes that use them; a Small computer keeps working.
  const tier = box ? cloudTierOfMachine(box, cloudTiers(cloudCatalogOf(account))) : null;
  // A free plan the GitHub rule holds has no hours for any size, Small too: the hold says why, not "out of credits".
  const hold = account && cloudOutOfHours(account) && !account.extraHours?.enabled ? freePlanGithubHold(account) : null;
  const outOfHours = hold != null || (cloudOutOfHours(account) && !(tier && !cloudTierUsesHours(tier)));
  // At 0 credits a person's own Wake of a size free with ads (Free's Small, ads
  // on) is its own proof of use, so the gate offers it; the server decides.
  const pressWakes = outOfHours && hold == null && box?.os !== "mac" && account != null && tier != null && freeWithAdsNow(account, tier);
  const signingIn = useCloudLanePendingPower(box?.signedOut ? box.instanceId : null) === "waking";
  const { busy: cardBusy, addCard } = useCloudFreeUnlock({ purpose: "credits", onUnlocked: refresh });
  const { connecting: githubConnecting } = useGithubAccountApp();
  const instanceId = box?.instanceId ?? null;
  // A computer the server can't wake now, or a Mac whose drive is lost: no wake to offer, its sentence instead.
  const unwakeable = box?.unavailable != null || (box?.os === "mac" && cloudMacPhaseOf(box.mac, box.status) === "drive_lost");
  const [waking, setWaking] = useState(false);
  const [wakeError, setWakeError] = useState<string | null>(null);

  // Explicit Wake / Start button click only — opening a tool tab never auto-wakes.
  const wake = useCallback(() => {
    const machineAction = window.ade.cloud?.machineAction;
    if (!instanceId || !machineAction) return;
    setWaking(true);
    setWakeError(null);
    void noteCloudPersonStart(instanceId).then(() => machineAction({ instanceId, action: "wake" })).then(
      (result) => {
        setWaking(false);
        if (result && !result.ok) setWakeError(result.message || "Couldn’t wake the computer. Try again in a few minutes.");
        refresh();
      },
      (error: unknown) => {
        setWaking(false);
        setWakeError(error instanceof Error ? error.message : `${BRAND.NAME} couldn't connect to this environment. Try again.`);
      },
    );
  }, [instanceId, refresh]);

  if (!needsComputer || !box || (!down && !waking && box.state !== "starting")) {
    return (
      <div ref={toolContainerRef} className="flex h-full min-h-0 flex-1 flex-col">
        {children}
      </div>
    );
  }
  // DAEX Cloud is one machine: the lane's computer is "This lane's computer", never its own name.
  const name = "This lane's computer";
  const laneMeta = (box as CloudLaneMachine).lane ?? null;
  const laneId = laneMeta?.laneId ?? null;
  const machineKey = box.machineKey ?? null;
  const isMac = box.os === "mac";
  const hasRichPreview = tool === "git" || tool === "files" || tool === "terminal";
  const restingBody = (banner: ReactNode) => (
    <div
      className={`flex h-full min-h-0 flex-col gap-3 p-4 ${hasRichPreview ? "" : "justify-center"}`}
      data-testid="cloud-tool-resting-gate"
    >
      <div className="shrink-0">{banner}</div>
      <RestingCloudToolSavedPreview tool={tool} pin={pin} box={box} laneMeta={laneMeta} machineKey={machineKey} laneId={laneId} />
      {laneId ? (
        <div className="shrink-0">
          <CloudLaneSavedWork laneId={laneId} />
        </div>
      ) : null}
    </div>
  );

  if (unwakeable && down) {
    return restingBody(
      <Banner
        layout="inline"
        model={{
          id: "cloud-tool-unwakeable",
          tone: "warning",
          report: false,
          title: box.unavailable ? CLOUD_COMPUTER_UNAVAILABLE_LABEL : CLOUD_MAC_PHASE_LABEL.drive_lost,
          detail: box.unavailable ?? cloudMacSentence(box.mac) ?? undefined,
        }}
      />,
    );
  }
  if (box.signedOut) {
    return restingBody(
      <Banner
        layout="inline"
        model={{
          id: "cloud-tool-signed-out",
          tone: signingIn ? "info" : "warning",
          report: false,
          busy: signingIn,
          title: signingIn ? "Signing in this lane's computer…" : `${name} is signed out of ${BRAND.NAME}`,
          detail: signingIn ? undefined : CLOUD_COMPUTER_SIGNED_OUT_SENTENCE,
          actions: signingIn
            ? undefined
            : [{ label: CLOUD_COMPUTER_SIGN_IN_LABEL, variant: "solid", onClick: () => void signInCloudComputerAgain(box.instanceId, name.toLowerCase()).then(refresh) }],
        }}
      />,
    );
  }
  if (hold && down) {
    return restingBody(
      <CloudFreeGithubHold
        hold={hold}
        purpose="credits"
        plusIncludedMilli={account?.catalog?.plans?.plus?.includedMilli ?? null}
        actions={cloudFreeCreditsHoldActions(hold, {
          addCard: () => void addCard(),
          cardBusy,
          connectGithub: () => connectGithubForCloud("tool_gate"),
          connecting: githubConnecting,
          seePlans: openCloudPlanSettings,
          checkAgain: refresh,
        })}
      />,
    );
  }
  if (outOfHours && down && !pressWakes) {
    return restingBody(
      <Banner
        layout="inline"
        model={{
          id: "cloud-tool-out-of-hours",
          tone: "warning",
          report: false,
          title: "Out of credits",
          detail: isMac
            ? `${name} uses ${BRAND.CLOUD_NAME} credits each minute it runs, so it can't start until your credits reset.`
            : `${name} needs ${BRAND.CLOUD_NAME} credits to wake at its size. They come back when your credits reset${cloudSmallUsesHours(cloudCatalogOf(account)) ? "." : "; a Small computer never uses them."}`,
          actions: [{ label: "Plans and credits", onClick: openCloudPlanSettings }],
        }}
      />,
    );
  }
  const comingUp = waking || box.state === "starting";
  return restingBody(
      <Banner
        layout="inline"
        model={{
          id: "cloud-tool-resting",
          tone: wakeError ? "error" : "info",
          report: wakeError ? { surface: "cloud_tool_wake" } : false,
          busy: comingUp,
          title: comingUp
            ? (isMac ? "Starting Mac…" : "Waking computer…")
            : (isMac ? "This lane's Mac is stopped" : "This lane's computer is asleep"),
          dismiss: wakeError ? { onDismiss: () => setWakeError(null) } : undefined,
          detail: wakeError ?? (pressWakes && !comingUp
            ? "You're out of credits. With ads on, a Small computer still starts when you wake it."
            : !comingUp
              ? (hasRichPreview
                  ? "Showing the last saved copy from your account. Wake it to edit or run live commands."
                  : "Wake it to interact with this live tool.")
              : undefined),
          actions: comingUp
            ? undefined
            : [{ label: wakeError ? "Try again" : isMac ? "Start Mac" : "Wake", variant: "solid", onClick: wake }],
        }}
      />,
  );
}
