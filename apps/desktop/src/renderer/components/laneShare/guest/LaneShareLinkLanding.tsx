import React from "react";
import { useNavigate } from "react-router-dom";
import * as RadixDialog from "@radix-ui/react-dialog";
import { LinkBreak, SignIn, UsersThree, X } from "@phosphor-icons/react";
import type { LaneShareLinkVisitResponse, LaneShareRequestView } from "../../../../shared/types/laneShare";
import { sameMachineKey } from "../../../../shared/machineAddress";
import { settingsRouteFor } from "../../../../shared/settingsManifest";
import { BRAND } from "../../../../shared/brand";
import { showToast } from "../../app/toast/toastStore";
import { Dialog } from "../../ui/dialog";
import { usePortalContainer } from "../../ui/portalContainer";
import { useAccountStatus } from "../../../lib/account";
import { logRendererDebugEvent } from "../../../lib/debugLog";
import { readOtherMachines } from "../../../lib/otherMachineNavigation";
import { openLaneInLanesTabPath, openLaneOnMachinePath } from "../../../lib/laneNavigation";
import { localProjectBindingForRoot, rootAppStoreApi, useAppStore, useRootAppStore } from "../../../state/appStore";
import { useThisMachineKeyRead } from "../../../state/accountProjectListStore";
import { useRemoteConnectionSnapshot } from "../../../state/projectMachines";
import { LaneShareAvatar, laneShareRoleGuestHint, laneShareRoleLabel, laneShareRoleOf, type LaneShareRole } from "../laneShareIdentity";
import { LaneShareDrawnCheck, LaneShareRoleChip, LaneShareRoleIcon } from "../laneShareRoleSeg";
import {
  currentLaneShareAccountEpoch,
  forgetLaneShareOutgoingRequest,
  laneShareGuestProblem,
  loadLaneShareOutgoing,
  loadLaneShareReceived,
  noteLaneShareOutgoingRequest,
  openLaneShareTab,
  useLaneShareGuestStore,
  watchLaneShareRequestInDialog,
  withdrawOutgoingRequest,
  type LaneShareGuestProblem,
} from "./laneShareGuestStore";
import { laneShareGuestPath } from "./laneShareGuestRoute";
import "./laneShareLanding.css";

/**
 * Where a share link lands (`daex://lane-share-link/<token>`,
 * `/shared?link=<token>`): one centred 420 px dialog. Opened from inside the
 * app it sits over the workspace the person was in (the shell hosts it, see
 * `AppShell`), so closing it (backdrop, Esc, ✕, Keep working) leaves them
 * exactly where they were. Opened cold (a browser tab on the web client) the
 * same dialog sits over a quiet shell with a way into the workspace.
 *
 * A knock link asks the owner first: an optional note, then "Request sent",
 * which never blocks: Keep working closes it, the ask stays listed as
 * Waiting (Settings › Sharing, the `/shared` rail) and a toast says when the
 * owner lets you in. A one-time link lets the first account in. Nothing of
 * the lane shows before access. The owner's own link goes to the lane.
 */

type State =
  | { kind: "loading" }
  | { kind: "problem"; problem: LaneShareGuestProblem }
  | { kind: "visit"; visit: LaneShareLinkVisitResponse };

/** `dialog`: over the workspace (closing keeps the route). `page`: the route itself (closing leaves it). */
export type LaneShareLinkPresentation = "dialog" | "page";

const NOTE_MAX = 280;
/** How long the owner's own link looks for its lane (lanes and other computers may still be loading). */
const OWN_LANE_LOOKUP_MS = 4_000;

/** The lane of the owner's own link, when the directory names it (newer directories do). */
function ownerLaneOf(visit: LaneShareLinkVisitResponse): string | null {
  const laneId = visit.ownerLaneId;
  return typeof laneId === "string" && laneId.trim() ? laneId.trim() : null;
}

function ownerMachineOf(visit: LaneShareLinkVisitResponse): string | null {
  const machineKey = visit.ownerMachineKey;
  return typeof machineKey === "string" && machineKey.trim() ? machineKey.trim() : null;
}

/** "Arul" from "Arul Sharma"; an address or a handle stays whole. */
function firstName(name: string): string {
  if (name.includes("@")) return name;
  return name.trim().split(/\s+/)[0] || name;
}

/** One line of what the visitor could do, in the owner's first name. */
function accessLine(role: LaneShareRole | "custom", owner: string): string {
  return laneShareRoleGuestHint(role, owner) ?? `Access set by ${owner}.`;
}

const isMacLike = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/**
 * The link dialog. `onClose` dismisses it: over the workspace the shell
 * just drops it; as a page it leaves for the workspace.
 */
export function LaneShareLinkDialog({
  token,
  presentation = "dialog",
  onClose,
}: {
  token: string;
  presentation?: LaneShareLinkPresentation;
  onClose: () => void;
}) {
  const portalContainer = usePortalContainer();
  if (presentation === "dialog") {
    return (
      <Dialog
        open
        onOpenChange={(open) => { if (!open) onClose(); }}
        title="Shared lane"
        hideHeader
        titleInBody
        hideClose
        width={420}
        placement="top"
        material="none"
        panelClassName="ade-lsl-card"
        bodyPadding={false}
        scrollBody={true}
        container={portalContainer}
        testId="lane-share-link-landing"
      >
        <div className="ade-lsl-body">
          <LaneShareLinkBody token={token} presentation={presentation} onClose={onClose} />
        </div>
      </Dialog>
    );
  }
  return (
    <RadixDialog.Root open modal={false} onOpenChange={(open) => { if (!open) onClose(); }}>
      {/* As a page: the scrim covers the page only, so the app's top bar stays usable. */}
      <div className="ade-lsl-scrim" data-presentation={presentation} aria-hidden onClick={onClose} />
      <div className="ade-lsl-center" data-presentation={presentation}>
        <RadixDialog.Content
          className="ade-lsl-card"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            // Focus the note (or the primary action), not the ✕ in the corner.
            const card = event.currentTarget as HTMLElement | null;
            const target = card?.querySelector<HTMLElement>("[data-autofocus]");
            if (target) {
              event.preventDefault();
              target.focus();
            }
          }}
          // As a page, only the scrim and Esc close it (a click on the top bar is its own action).
          onInteractOutside={(event) => event.preventDefault()}
          data-testid="lane-share-link-landing"
        >
          <div className="ade-lsl-body">
            <LaneShareLinkBody token={token} presentation={presentation} onClose={onClose} />
          </div>
        </RadixDialog.Content>
      </div>
    </RadixDialog.Root>
  );
}

function LaneShareLinkBody({ token, presentation, onClose }: { token: string; presentation: LaneShareLinkPresentation; onClose: () => void }) {
  const navigate = useNavigate();
  // The account the ask goes out as, so someone with two accounts can tell.
  const { status: account } = useAccountStatus();
  const [state, setState] = React.useState<State>({ kind: "loading" });
  const [note, setNote] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [asked, setAsked] = React.useState<LaneShareRequestView | null>(null);
  const [problem, setProblem] = React.useState<LaneShareGuestProblem | null>(null);
  /** Over the workspace, a jump adds a history entry (Back returns to it); as a page it replaces the link. */
  const replace = presentation === "page";
  const mountedRef = React.useRef(true);
  const tokenRef = React.useRef(token);
  tokenRef.current = token;
  React.useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  React.useEffect(() => {
    let live = true;
    const epoch = currentLaneShareAccountEpoch();
    setState({ kind: "loading" });
    setNote("");
    setAsked(null);
    setBusy(false);
    setProblem(null);
    void window.ade.laneShareGuest.openLink({ token }).then(
      (visit) => {
        if (!live || epoch !== currentLaneShareAccountEpoch()) return;
        setState({ kind: "visit", visit });
        if (visit.request?.state === "pending") {
          setAsked(visit.request);
          noteLaneShareOutgoingRequest(visit.request, epoch);
        }
      },
      (error) => { if (live && epoch === currentLaneShareAccountEpoch()) setState({ kind: "problem", problem: laneShareGuestProblem(error) }); },
    );
    return () => { live = false; };
  }, [account.signedIn, account.userId, token]);

  const askedId = asked?.id ?? null;

  const openGrant = React.useCallback((grantId: string, options: { skipReload?: boolean } = {}) => {
    if (!mountedRef.current) return;
    if (askedId) forgetLaneShareOutgoingRequest(askedId);
    openLaneShareTab(grantId);
    if (!options.skipReload) void loadLaneShareReceived({ force: true });
    navigate(laneShareGuestPath(grantId), { replace });
    if (presentation === "dialog") onClose();
  }, [askedId, navigate, onClose, presentation, replace]);

  const openGrantRef = React.useRef(openGrant);
  openGrantRef.current = openGrant;

  // While the dialog shows the ask, `loadLaneShareOutgoing()` owns the single
  // poll and notifies this dialog directly on answer (no duplicate timer, and
  // closing the dialog mid-flight falls back cleanly to the approval toast).
  React.useEffect(() => {
    if (!askedId) return undefined;
    let live = true;
    let retryTimer: number | null = null;
    let retryCount = 0;
    const MAX_APPROVED_RETRIES = 10;
    const clearRetry = () => {
      if (retryTimer != null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };
    const scheduleApprovedRetry = () => {
      if (!live || retryCount >= MAX_APPROVED_RETRIES) return;
      clearRetry();
      retryCount += 1;
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        if (live) refreshVisit(true);
      }, 2_000);
    };
    const refreshVisit = (awaitingGrant = false) => {
      void window.ade.laneShareGuest.openLink({ token }).then(
        (visit) => {
          if (!live) return;
          if (visit.grantId) {
            clearRetry();
            setState({ kind: "visit", visit });
            return;
          }
          const request = visit.request;
          // Approved before result_grant_id is readable: retry briefly until the grant appears.
          if (request?.id === askedId && request.state === "approved") {
            scheduleApprovedRetry();
            return;
          }
          if (request?.id === askedId && request.state === "pending") return;
          clearRetry();
          setAsked(null);
          forgetLaneShareOutgoingRequest(askedId);
          if (request?.id === askedId && request.state === "denied") {
            setProblem({ code: "denied", message: `${visit.giverLabel ?? "The owner"} said no for now. You can ask again tomorrow.` });
          }
          setState({ kind: "visit", visit });
        },
        (error) => {
          logRendererDebugEvent("lane_share.link_poll_failed", { error: error instanceof Error ? error.message : String(error) });
          if (awaitingGrant) scheduleApprovedRetry();
        },
      );
    };
    const unwatch = watchLaneShareRequestInDialog(askedId, ({ request, now, grantId }) => {
      if (!live) return;
      if (grantId) {
        clearRetry();
        openGrantRef.current(grantId, { skipReload: true });
        return;
      }
      if (now?.state === "approved") {
        refreshVisit(true);
        return;
      }
      clearRetry();
      setAsked(null);
      if (now?.state === "denied") {
        const ownerLabel = now.giverLabel?.trim() || request.giverLabel?.trim() || "The owner";
        setProblem({ code: "denied", message: `${ownerLabel} said no for now. You can ask again tomorrow.` });
      } else if (now?.state === "expired") {
        setProblem({ code: "expired", message: "Your request expired before the owner answered." });
      }
      refreshVisit();
    });
    const onFocus = () => {
      if (document.visibilityState === "visible") void loadLaneShareOutgoing();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      live = false;
      clearRetry();
      unwatch();
      window.removeEventListener("focus", onFocus);
    };
  }, [askedId, token]);

  // Already in (or just let in): straight to the lane.
  const readyGrant = state.kind === "visit" && state.visit.grantId && !state.visit.isOwner ? state.visit.grantId : null;
  React.useEffect(() => {
    if (readyGrant) openGrantRef.current(readyGrant);
  }, [readyGrant]);

  const join = async () => {
    if (busy) return;
    const epoch = currentLaneShareAccountEpoch();
    const joinToken = token;
    setBusy(true);
    setProblem(null);
    try {
      const result = await window.ade.laneShareGuest.joinLink({ token: joinToken, note: note.trim() || null });
      if (epoch !== currentLaneShareAccountEpoch()) return;
      const stillHere = mountedRef.current && tokenRef.current === joinToken;
      if (result.outcome === "requested") {
        noteLaneShareOutgoingRequest(result.request, epoch);
        if (stillHere) setAsked(result.request);
      } else {
        const grantId = result.outcome === "joined" ? result.grant.grantId : result.grantId;
        if (stillHere) openGrant(grantId);
        else void loadLaneShareReceived({ force: true });
      }
    } catch (error) {
      if (mountedRef.current && tokenRef.current === joinToken && epoch === currentLaneShareAccountEpoch()) {
        setProblem(laneShareGuestProblem(error));
      }
    } finally {
      if (mountedRef.current && tokenRef.current === joinToken && epoch === currentLaneShareAccountEpoch()) {
        setBusy(false);
      }
    }
  };

  const withdraw = async () => {
    if (!asked) return;
    const withdrawToken = token;
    const epoch = currentLaneShareAccountEpoch();
    setBusy(true);
    try {
      const updated = await withdrawOutgoingRequest(asked.id);
      if (epoch !== currentLaneShareAccountEpoch()) return;
      const stillHere = mountedRef.current && tokenRef.current === withdrawToken;
      if (stillHere) setAsked(null);
      if (updated?.state === "approved") {
        const received = useLaneShareGuestStore.getState().received ?? [];
        const grantId = updated.resultGrantId
          ?? received.find((entry) => entry.state === "active" && entry.laneId === updated.laneId && (updated.repoKey == null || entry.repoKey === updated.repoKey))?.grantId
          ?? null;
        if (grantId && stillHere) {
          openGrant(grantId, { skipReload: true });
          return;
        }
        showToast({ tone: "info", title: "Already approved", message: "The owner approved this request before it could be withdrawn.", report: false });
      } else if (updated && updated.state !== "withdrawn") {
        if (stillHere) setProblem({ code: updated.state, message: updated.state === "denied" ? "The owner already denied this request." : "This request is no longer pending." });
      } else {
        showToast({ tone: "info", title: "Request withdrawn", report: false });
      }
    } catch (error) {
      if (mountedRef.current && tokenRef.current === withdrawToken && epoch === currentLaneShareAccountEpoch()) {
        setProblem(laneShareGuestProblem(error));
      }
    } finally {
      if (mountedRef.current && tokenRef.current === withdrawToken && epoch === currentLaneShareAccountEpoch()) {
        setBusy(false);
      }
    }
  };

  const goTo = (path: string) => {
    navigate(path, { replace });
    if (presentation === "dialog") onClose();
  };

  if (state.kind === "loading") return <DialogStatus text="Opening the link…" />;
  if (state.kind === "problem") {
    const signedOut = state.problem.code === "signed_out" || state.problem.code === "no_directory";
    return (
      <DialogNotice
        icon={signedOut ? <SignIn size={18} /> : <LinkBreak size={18} />}
        title={signedOut ? `Sign in to ${BRAND.NAME} to open this link` : "This link can't be opened"}
        detail={signedOut ? "Sign in to your account, then open this link again." : state.problem.message}
      >
        <button type="button" className="kit-btn kit-btn-ghost ade-lsl-btn" onClick={onClose}>Close</button>
        {signedOut ? (
          <button type="button" className="kit-btn kit-btn-primary ade-lsl-btn" data-autofocus onClick={() => goTo("/account")}>Sign in</button>
        ) : null}
      </DialogNotice>
    );
  }
  const { visit } = state;
  if (visit.isOwner) return <OwnLinkJump visit={visit} replace={replace} onDone={presentation === "dialog" ? onClose : null} onClose={onClose} />;
  const owner = visit.giverLabel ?? "The owner";
  const ownerFirst = firstName(owner);
  const lane = visit.laneLabel ?? "a lane";
  const role = laneShareRoleOf(visit.preset);
  if (visit.state !== "open") {
    const why = visit.state === "used" ? "This single-use link was already claimed." : visit.state === "expired" ? "This link expired." : "The owner disabled this link.";
    return (
      <DialogNotice icon={<LinkBreak size={18} />} title="This link no longer works" detail={`${why} Ask ${owner} for a new one.`}>
        <button type="button" className="kit-btn kit-btn-primary ade-lsl-btn" data-autofocus onClick={onClose}>Close</button>
      </DialogNotice>
    );
  }
  if (visit.grantId) return <DialogStatus text="Opening the lane…" />;

  const submitOnShortcut = (event: React.KeyboardEvent) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void join();
    }
  };

  return (
    <>
      {/* The role's crest: a 1 px luminous edge and a faint wash at the top of the card. */}
      <span className="ade-lsl-role ade-lsl-crest" data-role={role} aria-hidden />
      <header className="ade-lsl-head">
        <LaneShareAvatar person={{ name: owner, seed: owner.toLowerCase() }} size={44} className="ade-lsl-face" />
        <div className="ade-lsl-head-text">
          <RadixDialog.Title className="ade-lsl-title" title={lane}>{lane}</RadixDialog.Title>
          <span className="ade-lsl-byline">
            <span className="ade-lsl-owner" title={owner}>{owner}</span>
            {visit.projectLabel ? <span className="ade-lsl-project" title={visit.projectLabel}>in {visit.projectLabel}</span> : null}
          </span>
        </div>
        <LaneShareRoleChip role={role} label={laneShareRoleLabel(role)} className="ade-lsl-role-chip" />
        <CloseButton />
      </header>

      <p className="ade-lsl-role ade-lsl-access" data-role={role}>
        <span className="ade-lsl-access-glyph" aria-hidden><LaneShareRoleIcon role={role} size={14} weight="bold" /></span>
        <span className="ade-lsl-access-hint">{accessLine(role, ownerFirst)}</span>
      </p>

      {asked ? (
        <>
          <div className="ade-lsl-sent" role="status" data-testid="lane-share-link-asked">
            <span className="ade-lsl-sent-badge" aria-hidden><LaneShareDrawnCheck size={26} ring /></span>
            <span className="ade-lsl-sent-text">
              <span className="ade-lsl-sent-title">Request sent to {owner}</span>
              <span className="ade-lsl-sent-sub">
                We'll notify you when approved. Track or withdraw in{" "}
                <button type="button" className="ade-lsl-inline-link" onClick={() => goTo(settingsRouteFor("sharing.with-me"))}>Settings › Sharing</button>.
              </span>
            </span>
          </div>
          <footer className="ade-lsl-foot">
            <button type="button" className="kit-btn kit-btn-ghost ade-lsl-btn" disabled={busy} onClick={() => { void withdraw(); }} data-testid="lane-share-link-withdraw">
              {busy ? "Withdrawing…" : "Withdraw"}
            </button>
            <span className="ade-lsl-foot-spacer" />
            <button type="button" className="kit-btn kit-btn-primary ade-lsl-btn" data-autofocus onClick={onClose} data-testid="lane-share-link-keep-working">
              Keep working
            </button>
          </footer>
        </>
      ) : visit.kind === "knock" ? (
        <>
          <label className="ade-lsl-field">
            <span className="ade-lsl-label">
              <span>Note for {ownerFirst}</span>
              <span className="ade-lsl-optional">Optional</span>
            </span>
            <textarea
              className="ade-lsl-textarea"
              rows={2}
              maxLength={NOTE_MAX}
              value={note}
              data-autofocus
              placeholder="Add a quick note (optional)"
              onChange={(event) => setNote(event.target.value)}
              onKeyDown={submitOnShortcut}
            />
          </label>
          <footer className="ade-lsl-foot">
            <span className="ade-lsl-as" title={account.email ?? undefined}>
              {account.email ? <>As <strong>{account.email}</strong></> : `${ownerFirst} approves each person`}
            </span>
            <button
              type="button"
              className="kit-btn kit-btn-primary ade-lsl-btn"
              disabled={busy}
              onClick={() => { void join(); }}
              title={`Request access (${isMacLike ? "⌘" : "Ctrl"}+Enter)`}
              data-testid="lane-share-link-ask"
            >
              <span>{busy ? "Requesting…" : "Request access"}</span>
              {busy ? null : <kbd className="ade-lsl-kbd" aria-hidden>{isMacLike ? "⌘↵" : "Ctrl ↵"}</kbd>}
            </button>
          </footer>
        </>
      ) : (
        <footer className="ade-lsl-foot">
          <span className="ade-lsl-as" title="Single-use link: grants access to the first account that joins.">Single-use link</span>
          <button type="button" className="kit-btn kit-btn-primary ade-lsl-btn" data-autofocus disabled={busy} onClick={() => { void join(); }} data-testid="lane-share-link-join">
            {busy ? "Joining…" : "Join lane"}
          </button>
        </footer>
      )}
      {problem ? <div className="ade-lsl-problem" role="alert">{problem.message}</div> : null}
    </>
  );
}

/** The quiet ✕ in the dialog's corner. */
function CloseButton() {
  return (
    <RadixDialog.Close asChild>
      <button type="button" className="ade-lsl-close" aria-label="Close" title="Close (Esc)">
        <X size={14} />
      </button>
    </RadixDialog.Close>
  );
}

/**
 * The owner opened their own link: open the lane on the exact computer that
 * owns it (`ownerMachineKey`), checking the active tab, other open local and
 * remote project tabs, and connected computers. Only when none of those holds
 * it does a compact card say where to go instead.
 */
function OwnLinkJump({ visit, replace, onDone, onClose }: {
  visit: LaneShareLinkVisitResponse;
  /** Replace the link's history entry (as a page) or add one (over the workspace). */
  replace: boolean;
  /** Over the workspace: drop the dialog once the jump navigated. */
  onDone: (() => void) | null;
  onClose: () => void;
}) {
  const navigateTo = useNavigate();
  const onDoneRef = React.useRef(onDone);
  onDoneRef.current = onDone;
  const navigate = React.useCallback((path: string) => {
    navigateTo(path, { replace });
    onDoneRef.current?.();
  }, [navigateTo, replace]);
  const laneId = ownerLaneOf(visit);
  const ownerMachineKey = ownerMachineOf(visit);
  const lanes = useAppStore((s) => s.lanes);
  const binding = useAppStore((s) => s.projectBinding);
  // Other computers' lanes fill in after the page opens; follow them.
  const otherLanes = useRootAppStore((s) => s.crossMachineLanesByMachineId);
  const { machineKey: thisMachineKey, settled: thisMachineSettled } = useThisMachineKeyRead(ownerMachineKey != null);
  const { snapshot: remoteSnapshot } = useRemoteConnectionSnapshot(ownerMachineKey != null);
  const [gaveUp, setGaveUp] = React.useState(laneId == null);
  const done = React.useRef(false);
  const probedTabsRef = React.useRef(false);
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  React.useEffect(() => {
    if (!laneId || done.current) return;
    if (ownerMachineKey && !thisMachineSettled) return;

    const connections = remoteSnapshot?.connections ?? [];
    const ownerIsThisMachine = !ownerMachineKey
      || (thisMachineKey != null && sameMachineKey(ownerMachineKey, thisMachineKey));
    const remoteConnection = ownerMachineKey && !ownerIsThisMachine
      ? connections.find((entry) => sameMachineKey(entry.target.pairedMachine?.machineKey, ownerMachineKey)) ?? null
      : null;

    // 1. Check the active surface only when its binding matches the owning computer.
    const activeMatchesOwner = !ownerMachineKey
      || (binding?.kind === "local" && ownerIsThisMachine)
      || (binding?.kind === "remote" && remoteConnection != null && binding.targetId === remoteConnection.target.id);
    if (activeMatchesOwner && lanes.some((lane) => lane.id === laneId)) {
      done.current = true;
      navigate(openLaneInLanesTabPath(laneId));
      return;
    }

    // 2. Check cross-machine union strictly for the owning computer (or any computer if legacy directory omitted ownerMachineKey).
    if (!ownerMachineKey || remoteConnection) {
      const targetMachineId = remoteConnection ? remoteConnection.target.id : undefined;
      const machineId = readOtherMachines(binding, lanes).machineIdForLane(laneId, targetMachineId);
      if (machineId) {
        done.current = true;
        navigate(openLaneOnMachinePath(laneId, machineId));
        return;
      }
    }

    // 3. Probe other open tabs on the owning computer (local tabs when owned here, or remote tabs on the owning machine).
    // Guarded by `mountedRef` rather than effect cleanup so switching tabs (which changes `binding`)
    // never cancels the final `navigate` back into the target lane.
    if (probedTabsRef.current) return;
    probedTabsRef.current = true;
    const root = rootAppStoreApi.getState();
    void (async () => {
      if (ownerIsThisMachine) {
        const activeLocalRoot = binding?.kind === "local" ? binding.rootPath : null;
        const otherRoots = root.openProjectTabRoots.filter((rootPath) => rootPath !== activeLocalRoot);
        for (const rootPath of otherRoots) {
          if (!mountedRef.current || done.current) return;
          const info = root.projectInfoByRoot[rootPath];
          const tabPin = localProjectBindingForRoot(rootPath, info?.displayName ?? rootPath.split(/[\\/]/).filter(Boolean).pop() ?? rootPath);
          const tabLanes = await window.ade.lanes.list(undefined, tabPin).catch(() => null);
          if (!mountedRef.current || done.current) return;
          if (tabLanes?.some((lane) => lane.id === laneId)) {
            done.current = true;
            await rootAppStoreApi.getState().switchProjectToPath(rootPath, { skipWorktreeGate: true }).catch(() => undefined);
            if (mountedRef.current) navigate(openLaneInLanesTabPath(laneId));
            return;
          }
        }
      } else if (remoteConnection?.state === "connected") {
        const matchingTabs = root.openRemoteProjectTabs.filter((tab) =>
          tab.targetId === remoteConnection.target.id && tab.key !== binding?.key,
        );
        for (const tabPin of matchingTabs) {
          if (!mountedRef.current || done.current) return;
          const tabLanes = await window.ade.lanes.list(undefined, tabPin).catch(() => null);
          if (!mountedRef.current || done.current) return;
          if (tabLanes?.some((lane) => lane.id === laneId)) {
            done.current = true;
            await rootAppStoreApi.getState().switchRemoteProject(tabPin.targetId, tabPin.projectId).catch(() => undefined);
            if (mountedRef.current) navigate(openLaneInLanesTabPath(laneId));
            return;
          }
        }
      }
    })();
  }, [binding, laneId, lanes, navigate, otherLanes, ownerMachineKey, remoteSnapshot, thisMachineKey, thisMachineSettled]);

  React.useEffect(() => {
    if (!laneId) return undefined;
    const timer = window.setTimeout(() => { if (!done.current) setGaveUp(true); }, OWN_LANE_LOOKUP_MS);
    return () => window.clearTimeout(timer);
  }, [laneId]);

  if (!gaveUp) return <DialogStatus text="Opening your lane…" />;
  const lane = visit.laneLabel ?? "This lane";
  return (
    <DialogNotice
      icon={<UsersThree size={18} />}
      title="This is your own share link"
      detail={`${lane}${visit.projectLabel ? ` (${visit.projectLabel})` : ""} isn't open in this window. Open its project, or manage access in Settings › Sharing.`}
    >
      <button type="button" className="kit-btn kit-btn-ghost ade-lsl-btn" onClick={onClose}>Close</button>
      <button type="button" className="kit-btn kit-btn-primary ade-lsl-btn" data-autofocus onClick={() => navigate(settingsRouteFor("sharing.by-me"))}>Open Sharing settings</button>
    </DialogNotice>
  );
}

/** A quiet line while something loads, in the dialog's own chrome. */
function DialogStatus({ text }: { text: string }) {
  return (
    <div className="ade-lsl-status-row" role="status">
      <RadixDialog.Title className="ade-lsl-status">
        <span className="ade-lsl-pulse" aria-hidden />
        {text}
      </RadixDialog.Title>
      <CloseButton />
    </div>
  );
}

/** A dead link, signed out, your own link: the same chrome, with a way on. */
function DialogNotice({ icon, title, detail, children }: {
  icon?: React.ReactNode;
  title: string;
  detail: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="ade-lsl-notice">
      <header className="ade-lsl-notice-head">
        {icon ? <span className="ade-lsl-notice-glyph" aria-hidden>{icon}</span> : null}
        <span className="ade-lsl-foot-spacer" />
        <CloseButton />
      </header>
      <div className="ade-lsl-notice-text">
        <RadixDialog.Title className="ade-lsl-notice-title">{title}</RadixDialog.Title>
        <p className="ade-lsl-notice-detail">{detail}</p>
      </div>
      {children ? <footer className="ade-lsl-foot ade-lsl-foot-end">{children}</footer> : null}
    </div>
  );
}

/**
 * An invite opened by another account than the one it went to: ask the owner
 * to let this account in instead. The owner sees who asks and approves or not.
 */
export function LaneShareRequestAsThisAccount({ grantId }: { grantId: string }) {
  const [state, setState] = React.useState<"idle" | "busy" | "asked">("idle");
  const [error, setError] = React.useState<string | null>(null);
  const ask = async () => {
    setState("busy");
    setError(null);
    try {
      await window.ade.laneShareGuest.knock({ grantId });
      setState("asked");
    } catch (failure) {
      setError(laneShareGuestProblem(failure).message);
      setState("idle");
    }
  };
  if (state === "asked") {
    return <div className="ade-ls-line" role="status">Request sent. The owner can approve this account.</div>;
  }
  return (
    <div className="flex flex-col gap-1">
      <button type="button" className="kit-btn" data-size="sm" disabled={state === "busy"} onClick={() => { void ask(); }} data-testid="lane-share-request-as-this-account">
        {state === "busy" ? "Asking…" : "Request access as this account"}
      </button>
      {error ? <div className="ade-ls-line" data-tone="crit" role="alert">{error}</div> : null}
    </div>
  );
}
