import React from "react";
import { useNavigate } from "react-router-dom";
import { ChatCircleText, Check, Eye, LinkBreak, SignIn, SlidersHorizontal, UsersThree } from "@phosphor-icons/react";
import type { LaneShareLinkVisitResponse, LaneShareRequestView } from "../../../../shared/types/laneShare";
import { sameMachineKey } from "../../../../shared/machineAddress";
import { settingsRouteFor } from "../../../../shared/settingsManifest";
import { BRAND } from "../../../../shared/brand";
import { showToast } from "../../app/toast/toastStore";
import { useAccountStatus } from "../../../lib/account";
import { readOtherMachines } from "../../../lib/otherMachineNavigation";
import { openLaneInLanesTabPath, openLaneOnMachinePath } from "../../../lib/laneNavigation";
import { localProjectBindingForRoot, rootAppStoreApi, useAppStore, useRootAppStore } from "../../../state/appStore";
import { useThisMachineKeyRead } from "../../../state/accountProjectListStore";
import { useRemoteConnectionSnapshot } from "../../../state/projectMachines";
import { LaneShareAvatar, laneShareRoleGuestHint, laneShareRoleLabel, laneShareRoleOf, type LaneShareRole } from "../laneShareIdentity";
import { laneShareGuestProblem, loadLaneShareReceived, openLaneShareTab, type LaneShareGuestProblem } from "./laneShareGuestStore";
import { laneShareGuestPath } from "./laneShareGuestRoute";
import "./laneShareLanding.css";

/**
 * Where a share link lands (`/shared?link=<token>`). A knock link asks the
 * owner first: the visitor adds an optional note and waits for an approve. A
 * one-use link lets the first account that opens it in. The page says what
 * the lane is, who shares it and what the visitor would be able to do; it
 * never shows anything of the lane itself before access. The owner opening
 * their own link goes straight to the lane.
 */

type State =
  | { kind: "loading" }
  | { kind: "problem"; problem: LaneShareGuestProblem }
  | { kind: "visit"; visit: LaneShareLinkVisitResponse };

const NOTE_MAX = 280;
/** How often a waiting ask is read again, to open the lane on approve or show a no. */
const ASKED_REFRESH_MS = 15_000;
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

function RoleGlyph({ role }: { role: LaneShareRole | "custom" }) {
  switch (role) {
    case "view": return <Eye size={15} weight="duotone" />;
    case "feedback": return <ChatCircleText size={15} weight="duotone" />;
    case "collaborate": return <UsersThree size={15} weight="duotone" />;
    default: return <SlidersHorizontal size={15} weight="duotone" />;
  }
}

export function LaneShareLinkLanding({ token }: { token: string }) {
  const navigate = useNavigate();
  // The account the ask goes out as, so someone with two accounts can tell.
  const { status: account } = useAccountStatus();
  const [state, setState] = React.useState<State>({ kind: "loading" });
  const [note, setNote] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [asked, setAsked] = React.useState<LaneShareRequestView | null>(null);
  const [problem, setProblem] = React.useState<LaneShareGuestProblem | null>(null);

  React.useEffect(() => {
    let live = true;
    setState({ kind: "loading" });
    void window.ade.laneShareGuest.openLink({ token }).then(
      (visit) => {
        if (!live) return;
        setState({ kind: "visit", visit });
        if (visit.request?.state === "pending") setAsked(visit.request);
      },
      (error) => { if (live) setState({ kind: "problem", problem: laneShareGuestProblem(error) }); },
    );
    return () => { live = false; };
  }, [token]);

  // While the ask waits: read the link again (every 15 s and when the window
  // comes back), so an approve opens the lane and a no is said here.
  const askedId = asked?.id ?? null;
  React.useEffect(() => {
    if (!askedId) return;
    let live = true;
    const check = () => {
      void window.ade.laneShareGuest.openLink({ token }).then((visit) => {
        if (!live) return;
        if (visit.grantId) {
          setState({ kind: "visit", visit });
          return;
        }
        const request = visit.request;
        // Approved but its grant isn't readable yet: keep reading.
        if (request?.id === askedId && (request.state === "pending" || request.state === "approved")) return;
        setAsked(null);
        if (request?.id === askedId && request.state === "denied") {
          setProblem({ code: "denied", message: `${visit.giverLabel ?? "The owner"} said no for now. You can ask again tomorrow.` });
        }
        setState({ kind: "visit", visit });
      }, () => undefined);
    };
    const timer = window.setInterval(check, ASKED_REFRESH_MS);
    window.addEventListener("focus", check);
    return () => {
      live = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, [askedId, token]);

  const openGrant = React.useCallback((grantId: string) => {
    openLaneShareTab(grantId);
    void loadLaneShareReceived({ force: true });
    navigate(laneShareGuestPath(grantId), { replace: true });
  }, [navigate]);

  // Already in: straight to the lane.
  React.useEffect(() => {
    if (state.kind === "visit" && state.visit.grantId && !state.visit.isOwner) openGrant(state.visit.grantId);
  }, [openGrant, state]);

  const join = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const result = await window.ade.laneShareGuest.joinLink({ token, note: note.trim() || null });
      if (result.outcome === "requested") setAsked(result.request);
      else if (result.outcome === "joined") openGrant(result.grant.grantId);
      else openGrant(result.grantId);
    } catch (error) {
      setProblem(laneShareGuestProblem(error));
    } finally {
      setBusy(false);
    }
  };

  const withdraw = async () => {
    if (!asked) return;
    setBusy(true);
    try {
      await window.ade.laneShareGuest.withdrawRequest({ requestId: asked.id });
      setAsked(null);
      showToast({ tone: "info", title: "Request withdrawn" });
    } catch (error) {
      setProblem(laneShareGuestProblem(error));
    } finally {
      setBusy(false);
    }
  };

  if (state.kind === "loading") return <LandingStatus text="Opening the link…" />;
  if (state.kind === "problem") {
    const signedOut = state.problem.code === "signed_out" || state.problem.code === "no_directory";
    return (
      <LandingCard
        icon={signedOut ? <SignIn size={18} /> : <LinkBreak size={18} />}
        title={signedOut ? `Sign in to ${BRAND.NAME} to open this link` : "This link can't be opened"}
        detail={signedOut ? "Shared lanes are tied to your account. Sign in, then open the link again." : state.problem.message}
      >
        {signedOut ? <button type="button" className="kit-btn kit-btn-primary" data-size="sm" onClick={() => navigate("/account")}>Sign in</button> : null}
      </LandingCard>
    );
  }
  const { visit } = state;
  if (visit.isOwner) return <OwnLinkJump visit={visit} />;
  const owner = visit.giverLabel ?? "The owner";
  const lane = visit.laneLabel ?? "a lane";
  const role = laneShareRoleOf(visit.preset);
  const roleHint = laneShareRoleGuestHint(role, firstName(owner));
  if (visit.state !== "open") {
    const why = visit.state === "used" ? "Someone already used this one-time link." : visit.state === "expired" ? "This link expired." : "The owner turned this link off.";
    return <LandingCard icon={<LinkBreak size={18} />} title="This link no longer works" detail={`${why} Ask ${owner} for a new one.`} />;
  }
  if (visit.grantId) return <LandingStatus text="Opening the lane…" />;

  return (
    <div className="ade-lsl" data-testid="lane-share-link-landing">
      <div className="ade-lsl-card">
        <header className="ade-lsl-head">
          <LaneShareAvatar person={{ name: owner, seed: owner.toLowerCase() }} size={40} />
          <div className="ade-lsl-head-text">
            <span className="ade-lsl-kicker">{owner} invited you to</span>
            <h1 className="ade-lsl-title" title={lane}>{lane}</h1>
            <span className="ade-lsl-meta">
              {visit.projectLabel ? <span className="ade-lsl-meta-part">{visit.projectLabel}</span> : null}
              {visit.projectLabel ? <span className="ade-lsl-meta-sep" aria-hidden>·</span> : null}
              <span className="ade-lsl-meta-part">Hosted on {firstName(owner)}'s computer</span>
            </span>
          </div>
        </header>

        <div className="ade-lsl-access" data-role={role}>
          <span className="ade-lsl-access-glyph" aria-hidden><RoleGlyph role={role} /></span>
          <span className="ade-lsl-access-text">
            <span className="ade-lsl-access-name">{laneShareRoleLabel(role)} access</span>
            {roleHint ? <span className="ade-lsl-access-hint">{roleHint}</span> : null}
          </span>
        </div>

        {asked ? (
          <div className="ade-lsl-wait" role="status" data-testid="lane-share-link-asked">
            <span className="ade-lsl-pulse" aria-hidden />
            <span className="ade-lsl-wait-text">
              <span className="ade-lsl-wait-title">Waiting for {owner} to approve</span>
              <span className="ade-lsl-wait-sub">This lane will open automatically once approved.</span>
            </span>
            <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" disabled={busy} onClick={() => { void withdraw(); }}>Withdraw</button>
          </div>
        ) : visit.kind === "knock" ? (
          <>
            <label className="ade-lsl-field">
              <span className="ade-lsl-label">Note for {firstName(owner)} <span className="ade-lsl-optional">optional</span></span>
              <textarea
                className="ade-lsl-textarea"
                rows={2}
                maxLength={NOTE_MAX}
                value={note}
                placeholder="Who you are, or why you'd like in"
                onChange={(event) => setNote(event.target.value)}
              />
            </label>
            <div className="ade-lsl-foot">
              <span className="ade-lsl-as" title={account.email ?? undefined}>
                {account.email ? <>Asking as <strong>{account.email}</strong></> : `${firstName(owner)} approves each person`}
              </span>
              <button type="button" className="kit-btn kit-btn-primary ade-lsl-cta" disabled={busy} onClick={() => { void join(); }} data-testid="lane-share-link-ask">
                {busy ? "Requesting…" : "Request access"}
              </button>
            </div>
          </>
        ) : (
          <div className="ade-lsl-foot">
            <span className="ade-lsl-as ade-lsl-as-wrap" title="One-time link: lets in the first account that uses it.">
              One-time link · first account gets in.
            </span>
            <button type="button" className="kit-btn kit-btn-primary ade-lsl-cta" disabled={busy} onClick={() => { void join(); }} data-testid="lane-share-link-join">
              <Check size={13} weight="bold" aria-hidden />{busy ? "Joining…" : "Join the lane"}
            </button>
          </div>
        )}
        {problem ? <div className="ade-lsl-problem" role="alert">{problem.message}</div> : null}
      </div>
    </div>
  );
}

/**
 * The owner opened their own link: open the lane on the exact computer that
 * owns it (`ownerMachineKey`), checking the active tab, other open local and
 * remote project tabs, and connected computers. Only when none of those holds
 * it does a compact card say where to go instead.
 */
function OwnLinkJump({ visit }: { visit: LaneShareLinkVisitResponse }) {
  const navigate = useNavigate();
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
      navigate(openLaneInLanesTabPath(laneId), { replace: true });
      return;
    }

    // 2. Check cross-machine union strictly for the owning computer (or any computer if legacy directory omitted ownerMachineKey).
    if (!ownerMachineKey || remoteConnection) {
      const targetMachineId = remoteConnection ? remoteConnection.target.id : undefined;
      const machineId = readOtherMachines(binding, lanes).machineIdForLane(laneId, targetMachineId);
      if (machineId) {
        done.current = true;
        navigate(openLaneOnMachinePath(laneId, machineId), { replace: true });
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
            if (mountedRef.current) navigate(openLaneInLanesTabPath(laneId), { replace: true });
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
            if (mountedRef.current) navigate(openLaneInLanesTabPath(laneId), { replace: true });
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

  if (!gaveUp) return <LandingStatus text="Opening your lane…" />;
  const lane = visit.laneLabel ?? "This lane";
  return (
    <LandingCard
      icon={<UsersThree size={18} />}
      title="This is your own share link"
      detail={`${lane}${visit.projectLabel ? ` (${visit.projectLabel})` : ""} isn't open in this window. Open its project to work in it. People who open the link ask you to join, and you answer in Settings › Sharing.`}
    >
      <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" onClick={() => (window.history.length > 1 ? navigate(-1) : navigate("/"))}>Go back</button>
      <button type="button" className="kit-btn kit-btn-primary" data-size="sm" onClick={() => navigate(settingsRouteFor("sharing.by-me"), { replace: true })}>Open Sharing settings</button>
    </LandingCard>
  );
}

/** A quiet line while something loads, centred where the card will be. */
function LandingStatus({ text }: { text: string }) {
  return (
    <div className="ade-lsl" role="status">
      <div className="ade-lsl-status">
        <span className="ade-lsl-pulse" aria-hidden />
        {text}
      </div>
    </div>
  );
}

function LandingCard({ icon, title, detail, children }: { icon?: React.ReactNode; title: string; detail: string; children?: React.ReactNode }) {
  return (
    <div className="ade-lsl">
      <div className="ade-lsl-card" data-variant="notice">
        {icon ? <span className="ade-lsl-notice-glyph" aria-hidden>{icon}</span> : null}
        <div className="ade-lsl-notice-text">
          <h1 className="ade-lsl-notice-title">{title}</h1>
          <p className="ade-lsl-notice-detail">{detail}</p>
        </div>
        {children ? <div className="ade-lsl-actions">{children}</div> : null}
      </div>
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
    return <div className="ade-ls-line" role="status">Asked. The owner sees your request and can let this account in.</div>;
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
