import React from "react";
import { useNavigate } from "react-router-dom";
import { Check, Hourglass } from "@phosphor-icons/react";
import type { LaneShareLinkVisitResponse, LaneShareRequestView } from "../../../../shared/types/laneShare";
import { settingsRouteFor } from "../../../../shared/settingsManifest";
import { BRAND } from "../../../../shared/brand";
import { showToast } from "../../app/toast/toastStore";
import { useAccountStatus } from "../../../lib/account";
import { LaneShareAvatar, laneShareRoleGuestHint, laneShareRoleLabel, laneShareRoleOf } from "../laneShareIdentity";
import { laneShareGuestProblem, loadLaneShareReceived, openLaneShareTab, type LaneShareGuestProblem } from "./laneShareGuestStore";
import { laneShareGuestPath } from "./laneShareGuestRoute";

/**
 * Where a share link lands (`/shared?link=<token>`). A knock link asks the
 * owner first: the visitor adds an optional note and waits for an approve. A
 * one-use link lets the first account that opens it in. The page says what
 * the lane is, who shares it and what the visitor would be able to do; it
 * never shows anything of the lane itself before access.
 */

type State =
  | { kind: "loading" }
  | { kind: "problem"; problem: LaneShareGuestProblem }
  | { kind: "visit"; visit: LaneShareLinkVisitResponse };

const NOTE_MAX = 280;
/** How often a waiting ask is read again, to open the lane on approve or show a no. */
const ASKED_REFRESH_MS = 15_000;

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
    if (state.kind === "visit" && state.visit.grantId) openGrant(state.visit.grantId);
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

  if (state.kind === "loading") return <div className="p-6 text-[12px] text-fg/50">Opening the link…</div>;
  if (state.kind === "problem") {
    const signedOut = state.problem.code === "signed_out" || state.problem.code === "no_directory";
    return (
      <LandingCard title={signedOut ? `Sign in to ${BRAND.NAME} to open this link` : "This link can't be opened"} detail={signedOut ? "Shared lanes are tied to your account. Sign in, then open the link again." : state.problem.message}>
        {signedOut ? <button type="button" className="kit-btn kit-btn-primary" data-size="sm" onClick={() => navigate("/account")}>Sign in</button> : null}
      </LandingCard>
    );
  }
  const { visit } = state;
  const owner = visit.giverLabel ?? "The owner";
  const lane = visit.laneLabel ?? "a lane";
  const role = laneShareRoleOf(visit.preset);
  const roleHint = laneShareRoleGuestHint(role, owner);
  if (visit.isOwner) {
    return (
      <LandingCard title="This is your own share link" detail="People who open it ask you to join. You see their asks in the lane's Share panel.">
        <button type="button" className="kit-btn" data-size="sm" onClick={() => navigate(settingsRouteFor("sharing.by-me"))}>Open Sharing settings</button>
      </LandingCard>
    );
  }
  if (visit.state !== "open") {
    const why = visit.state === "used" ? "Someone already used this one-time link." : visit.state === "expired" ? "This link expired." : "The owner turned this link off.";
    return <LandingCard title="This link no longer works" detail={`${why} Ask ${owner} for a new one.`} />;
  }
  if (visit.grantId) return <div className="p-6 text-[12px] text-fg/50">Opening the lane…</div>;

  return (
    <div className="ade-ls-landing" data-testid="lane-share-link-landing">
      <div className="ade-ls-landing-card">
        <div className="ade-ls-landing-who">
          <LaneShareAvatar person={{ name: owner, seed: owner.toLowerCase() }} size={36} />
          <div className="min-w-0">
            <h1 className="ade-ls-landing-title">{owner} shared <span className="ade-ls-landing-lane">{lane}</span></h1>
            <p className="ade-ls-landing-sub">{visit.projectLabel ? `In ${visit.projectLabel}. ` : ""}The lane stays on {owner}'s computer.</p>
          </div>
        </div>
        <div className="ade-ls-landing-role">
          <span className="ade-ls-landing-role-name">{laneShareRoleLabel(role)} access</span>
          {roleHint ? <span className="ade-ls-landing-role-hint">{roleHint}</span> : null}
        </div>
        {asked ? (
          <div className="ade-ls-landing-asked" role="status" data-testid="lane-share-link-asked">
            <Hourglass size={16} aria-hidden />
            <div className="min-w-0 flex-1">
              <div className="ade-ls-landing-asked-title">Asked {owner} to let you in</div>
              <div className="ade-ls-landing-sub">The lane opens here, and under Shared with me, once {owner} approves.</div>
            </div>
            <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" disabled={busy} onClick={() => { void withdraw(); }}>Withdraw</button>
          </div>
        ) : visit.kind === "knock" ? (
          <>
            <label className="ade-ls-landing-note">
              <span className="ade-ls-landing-sub">Add a note for {owner} (optional)</span>
              <textarea
                className="kit-input"
                rows={2}
                maxLength={NOTE_MAX}
                value={note}
                placeholder="Who you are, or why you'd like in"
                onChange={(event) => setNote(event.target.value)}
              />
            </label>
            <div className="ade-ls-landing-actions">
              <span className="ade-ls-landing-sub">
                {account.email ? <>Asking as <strong className="font-medium text-fg/80">{account.email}</strong>. </> : null}
                {owner} approves each person.
              </span>
              <button type="button" className="kit-btn kit-btn-primary" disabled={busy} onClick={() => { void join(); }} data-testid="lane-share-link-ask">
                {busy ? "Asking…" : `Ask ${owner} to join`}
              </button>
            </div>
          </>
        ) : (
          <div className="ade-ls-landing-actions">
            <span className="ade-ls-landing-sub">One-time link: it lets in the first account that uses it.</span>
            <button type="button" className="kit-btn kit-btn-primary" disabled={busy} onClick={() => { void join(); }} data-testid="lane-share-link-join">
              <Check size={13} weight="bold" aria-hidden />{busy ? "Joining…" : "Join the lane"}
            </button>
          </div>
        )}
        {problem ? <div className="ade-ls-line" data-tone="crit" role="alert">{problem.message}</div> : null}
      </div>
    </div>
  );
}

function LandingCard({ title, detail, children }: { title: string; detail: string; children?: React.ReactNode }) {
  return (
    <div className="ade-ls-landing">
      <div className="ade-ls-landing-card">
        <h1 className="ade-ls-landing-title">{title}</h1>
        <p className="ade-ls-landing-sub">{detail}</p>
        {children ? <div className="ade-ls-landing-actions">{children}</div> : null}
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
