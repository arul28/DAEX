import React from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowLeft, ArrowSquareOut, UsersThree } from "@phosphor-icons/react";
import type { LaneShareOpenResult, LaneShareReceivedEntry } from "../../../../shared/types/laneShare";
import { LANE_SHARE_GRANT_ID_PATTERN, LANE_SHARING_UNAVAILABLE, LANE_SHARING_UNAVAILABLE_MESSAGE, laneShareLinkTokenOf } from "../../../../shared/laneShareDirectory";
import { Banner } from "../../ui/notice";
import { showToast } from "../../app/toast/toastStore";
import { formatLaneShareEnd, laneShareInviteExpired, laneSharePresetText } from "../laneShareModel";
import { useLaneShareList } from "../laneShareStore";
import { settingsRouteFor } from "../../../../shared/settingsManifest";
import { LaneShareGuestLaneTree, LaneShareWaitingRows } from "./LaneShareGuestShelf";
import {
  acceptLaneShare,
  closeLaneShareTab,
  laneShareGuestProblem,
  leaveLaneShare,
  loadLaneShareReceived,
  openLaneShareTab,
  useLaneShareGuestStore,
  type LaneShareGuestProblem,
} from "./laneShareGuestStore";
import { LaneShareGuestView } from "./LaneShareGuestView";
import { LaneShareState } from "../laneShareUi";
import { LaneShareAvatar, laneShareRoleOf } from "../laneShareIdentity";
import { LaneShareRoleChip } from "../laneShareRoleSeg";
import { LANE_SHARE_GUEST_ROUTE, laneShareGuestPath, useShellLaneShareLink } from "./laneShareGuestRoute";
import { openLaneShare } from "./laneShareOpen";
import { LaneShareLinkDialog, LaneShareRequestAsThisAccount } from "./LaneShareLinkLanding";
import { BRAND } from "../../../../shared/brand";
import { buildDeeplink } from "../../../../shared/deeplinks";
import { isWebClientMode } from "../../../lib/webClientMode";

/**
 * Lanes shared with me (`/shared`), a page of this machine, not of a project:
 * it works with no project open, and in the web client with no machine of
 * its own. `?grant=<id>` is where an invite link lands: signed out, sign in;
 * not this account's grant, say so; the owner's own link, open the owner's
 * lane; pending, the lane with one Accept strip; active, the lane itself,
 * on its newest chat.
 */

function InviteStrip({
  entry,
  onAccepted,
}: {
  entry: LaneShareReceivedEntry;
  onAccepted: (entry: LaneShareReceivedEntry) => void;
}) {
  const [busy, setBusy] = React.useState<"accept" | "decline" | null>(null);
  const [problem, setProblem] = React.useState<LaneShareGuestProblem | null>(null);
  const expired = laneShareInviteExpired(entry);
  const owner = entry.giverLabel ?? "The owner";
  const accept = async () => {
    setBusy("accept");
    setProblem(null);
    try {
      onAccepted(await acceptLaneShare(entry.grantId));
    } catch (error) {
      setProblem(laneShareGuestProblem(error));
    } finally {
      setBusy(null);
    }
  };
  const decline = async () => {
    setBusy("decline");
    try {
      await leaveLaneShare(entry.grantId);
      showToast({ tone: "success", title: "Invite declined" });
    } catch (error) {
      setProblem(laneShareGuestProblem(error));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col" data-testid="lane-share-invite">
      <div className="ade-ls-guest-bar">
        <div className="ade-ls-guest-who">
          <LaneShareAvatar person={{ name: owner, seed: owner.toLowerCase() }} size={28} pending />
          <div className="ade-ls-guest-text">
            <span className="ade-ls-guest-title">{entry.laneLabel ?? "Shared lane"}</span>
            <span className="ade-ls-guest-line">
              <LaneShareRoleChip role={laneShareRoleOf(entry.preset)} label={laneSharePresetText(entry.preset)} />
              <span>From <strong>{owner}</strong>{entry.projectLabel ? ` in ${entry.projectLabel}` : null}</span>
              {entry.endsAt != null ? <span>{formatLaneShareEnd(entry.endsAt)}</span> : null}
            </span>
          </div>
        </div>
      </div>
      <div className="mx-auto flex w-full max-w-[640px] flex-col gap-3 px-4 pt-6">
        <div className="ade-ls-invite-strip" data-testid="lane-share-accept-strip">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-[13.5px] font-semibold tracking-[-0.01em] text-fg">
              {expired ? "This invite expired" : `${owner} invited you to this lane`}
            </span>
            <span className="text-[12px] leading-[1.5] text-fg/65">
              {expired
                ? `Ask ${owner} to send a new invite.`
                : `${laneSharePresetText(entry.preset)} access on ${owner}'s computer. They can end sharing anytime.`}
            </span>
          </div>
          {!expired ? (
            <div className="flex shrink-0 items-center gap-2">
              <button type="button" className="kit-btn" data-size="sm" disabled={busy != null} onClick={() => { void decline(); }}>Decline</button>
              <button type="button" className="kit-btn kit-btn-primary" data-size="sm" disabled={busy != null} onClick={() => { void accept(); }}>
                {busy === "accept" ? "Opening…" : "Accept & open"}
              </button>
            </div>
          ) : null}
        </div>
        {problem ? <Banner layout="inline" model={{ id: "lane-share-accept-problem", tone: "error", title: problem.message, report: false }} /> : null}
      </div>
    </div>
  );
}

/**
 * The owner opened its own invite link: open the shared lane in the Work tab
 * with a short note, or Settings › Sharing when this tab does not hold it.
 */
function OwnShareRedirect({ grantId }: { grantId: string }) {
  const navigate = useNavigate();
  const { key, entry } = useLaneShareList(null);
  const done = React.useRef(false);
  // The list starts loading after the first render; give it a few seconds
  // before this falls back to Settings (a tab that cannot read it never fills).
  const [waitedLong, setWaitedLong] = React.useState(false);
  React.useEffect(() => {
    const timer = window.setTimeout(() => setWaitedLong(true), 5_000);
    return () => window.clearTimeout(timer);
  }, []);
  React.useEffect(() => {
    if (done.current) return;
    const share = entry?.shares.find((candidate) => candidate.grantId === grantId) ?? null;
    const stillLoading = entry?.status === "loading" || (key != null && entry == null);
    if (!share && stillLoading && !waitedLong) return;
    done.current = true;
    closeLaneShareTab(grantId);
    showToast({
      tone: "info",
      title: "This is your own share link",
      message: share
        ? (share.receiverEmail ? `Shared with ${share.receiverEmail}.` : "Send this link to your invited guest.")
        : "Manage shared lanes in Settings.",
    });
    navigate(share ? `/work?laneId=${encodeURIComponent(share.laneId)}` : settingsRouteFor("sharing.by-me"), { replace: true });
  }, [entry, grantId, key, navigate, waitedLong]);
  return <div className="p-6 text-[12px] text-fg/50">Opening your lane…</div>;
}

type LinkState =
  | { kind: "loading" }
  | { kind: "problem"; problem: LaneShareGuestProblem }
  | { kind: "result"; result: LaneShareOpenResult };

export function LaneShareGuestPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const params = React.useMemo(() => new URLSearchParams(location.search), [location.search]);
  const rawGrant = params.get("grant")?.trim() ?? "";
  const grantId = LANE_SHARE_GRANT_ID_PATTERN.test(rawGrant) ? rawGrant : null;
  const sessionId = grantId ? params.get("session") : null;
  /** `view=lane`: the lane's own page (start a chat), not its newest chat. */
  const laneView = params.get("view") === "lane";
  /** `link=<token>`: a share link (`daex://lane-share-link/<token>`): ask to join, or take a one-time link. */
  const linkToken = grantId ? null : laneShareLinkTokenOf(params.get("link"));
  const received = useLaneShareGuestStore((state) => state.received);
  const waitingCount = useLaneShareGuestStore((state) => state.outgoingRequests.length);
  const receivedStatus = useLaneShareGuestStore((state) => state.receivedStatus);
  const receivedProblem = useLaneShareGuestStore((state) => state.receivedProblem);
  const [link, setLink] = React.useState<LinkState | null>(null);
  const [retries, setRetries] = React.useState(0);
  /** The shell shows this link over the workspace: this route only lasts until the URL goes back. */
  const shellLink = useShellLaneShareLink();

  React.useEffect(() => {
    void loadLaneShareReceived();
  }, []);

  const listed = grantId ? (received ?? []).find((entry) => entry.grantId === grantId) ?? null : null;
  const active = React.useMemo(() => (received ?? []).filter((entry) => entry.state === "active"), [received]);
  const invites = React.useMemo(() => (received ?? []).filter((entry) => entry.state === "pending"), [received]);

  // A link to a grant this list does not show as active: ask the directory.
  React.useEffect(() => {
    if (!grantId || listed?.state === "active") {
      setLink(null);
      return;
    }
    let cancelled = false;
    setLink({ kind: "loading" });
    void window.ade.laneShareGuest.open({ grantId }).then(
      (result) => {
        if (cancelled) return;
        setLink({ kind: "result", result });
        // Accepted on another device, or a brand-new invite not yet in the
        // 5-minute received cache: refresh the list so the sidebar and top-bar
        // tab show it right away.
        if (result.grant?.state === "active" || result.grant?.state === "pending") {
          openLaneShareTab(grantId);
          void loadLaneShareReceived({ force: true });
        }
      },
      (error) => { if (!cancelled) setLink({ kind: "problem", problem: laneShareGuestProblem(error) }); },
    );
    return () => {
      cancelled = true;
    };
  }, [grantId, listed?.state, retries]);

  const select = React.useCallback((id: string | null, session: string | null = null, options: { lane?: boolean; replace?: boolean } = {}) => {
    const path = id ? laneShareGuestPath(id, session) : LANE_SHARE_GUEST_ROUTE;
    navigate(options.lane && id ? `${path}&view=lane` : path, options.replace ? { replace: true } : undefined);
  }, [navigate]);

  // Accepted: the lane opens where it belongs. With my own copy of the
  // repository open, that is its Work tab (this page's tab then closes);
  // else this page shows it.
  const openAccepted = React.useCallback((accepted: LaneShareReceivedEntry) => {
    void openLaneShare(accepted, (path) => navigate(path, { replace: true }));
  }, [navigate]);

  // Nothing picked: open the first shared lane (or invite) instead of a
  // "pick one" page.
  const first = active[0] ?? invites[0] ?? null;
  React.useEffect(() => {
    if (!grantId && !linkToken && first) select(first.grantId, null, { replace: true });
  }, [first, grantId, linkToken, select]);

  // An open lane with no chat picked opens its newest chat.
  const sessions = useLaneShareGuestStore((state) => (listed?.state === "active" ? state.sessions[listed.grantId] : undefined));
  const newestChat = React.useMemo(
    () => (sessions ?? []).find((session) => session.kind === "chat") ?? null,
    [sessions],
  );
  React.useEffect(() => {
    if (listed?.state === "active" && !sessionId && !laneView && newestChat) {
      select(listed.grantId, newestChat.sessionId, { replace: true });
    }
  }, [laneView, listed?.grantId, listed?.state, newestChat, select, sessionId]);

  const signedOut = receivedProblem?.code === "signed_out" || receivedProblem?.code === "no_directory"
    || (link?.kind === "problem" && (link.problem.code === "signed_out" || link.problem.code === "no_directory"));

  // The directory has no lane sharing yet: one notice, asked again only on Try again.
  const unavailable = receivedProblem?.code === LANE_SHARING_UNAVAILABLE
    || (link?.kind === "problem" && link.problem.code === LANE_SHARING_UNAVAILABLE);

  const centered = (child: React.ReactNode) => <div className="mx-auto mt-8 w-full max-w-[560px] px-4">{child}</div>;
  const pendingListed = listed && (listed.state === "pending" || listed.state === "expired") ? listed : null;

  // A share link opened cold (a browser tab, nothing behind it): the link
  // dialog over a quiet page. Opened from inside the app, the shell shows the
  // same dialog over the workspace instead and this route shows nothing.
  if (linkToken) return shellLink === linkToken ? null : <LaneShareLinkPage key={linkToken} token={linkToken} />;

  let main: React.ReactNode;
  if (unavailable) {
    main = centered(
      <Banner
        layout="inline"
        model={{
          id: "lane-sharing-unavailable",
          tone: "info",
          title: LANE_SHARING_UNAVAILABLE_MESSAGE,
          report: false,
          actions: [{
            label: "Try again",
            onClick: () => {
              void loadLaneShareReceived({ force: true, retry: true });
              if (grantId) setRetries((count) => count + 1);
            },
          }],
        }}
      />,
    );
  } else if (signedOut) {
    main = centered(
      <Banner
        layout="inline"
        model={{
          id: "lane-share-sign-in",
          tone: "info",
          title: `Sign in to ${BRAND.NAME}`,
          detail: "Sign in to your account, then open this link again.",
          report: false,
          actions: [{ label: "Sign in", onClick: () => navigate("/account") }],
        }}
      />,
    );
  } else if (listed?.state === "active") {
    main = (
      <LaneShareGuestView
        key={listed.grantId}
        entry={listed}
        sessionId={sessionId}
        onSelectSession={(next) => select(listed.grantId, next, { lane: next == null })}
      />
    );
  } else if (pendingListed) {
    main = <InviteStrip entry={pendingListed} onAccepted={openAccepted} />;
  } else if (grantId && link?.kind === "loading") {
    main = <div className="p-6 text-[12px] text-fg/50">Opening the lane…</div>;
  } else if (grantId && link?.kind === "problem") {
    main = centered(<Banner layout="inline" model={{ id: "lane-share-link-problem", tone: "error", title: link.problem.message, report: false }} />);
  } else if (grantId && link?.kind === "result") {
    const { role, grant } = link.result;
    if (role === "giver") {
      main = <OwnShareRedirect grantId={grantId} />;
    } else if (role === "none" || !grant) {
      main = centered(
        <div className="flex flex-col gap-3">
          <Banner
            layout="inline"
            model={{
              id: "lane-share-not-yours",
              tone: "warning",
              title: "Invite is for another account",
              detail: "Sign in with the invited account, or request access with this one.",
              report: false,
              actions: [{ label: "Switch account", onClick: () => navigate("/account") }],
            }}
          />
          <LaneShareRequestAsThisAccount grantId={grantId} />
        </div>,
      );
    } else if (grant.state === "pending" || grant.state === "expired") {
      main = <InviteStrip entry={grant} onAccepted={openAccepted} />;
    } else if (grant.state === "active") {
      // Accepted on another device: the list catches up.
      main = <div className="p-6 text-[12px] text-fg/50">Opening the lane…</div>;
    } else {
      main = centered(
        <Banner layout="inline" model={{ id: "lane-share-closed", tone: "neutral", title: "This share has ended", detail: "Ask the owner for a new invite.", report: false }} />,
      );
    }
  } else {
    main = (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <UsersThree size={22} className="text-fg/30" />
        <div className="text-[13px] text-fg/75">{receivedStatus === "loading" ? "Loading…" : waitingCount > 0 ? "Waiting for approval" : "No shared lanes yet"}</div>
        {receivedStatus !== "loading" ? (
          <div className="max-w-[340px] text-[12px] text-fg/50">
            {waitingCount > 0
              ? "Your request is listed under Waiting. You'll be notified when approved."
              : <>Lanes shared with your {BRAND.NAME} account appear here.</>}
          </div>
        ) : null}
      </div>
    );
  }

  const selectedTree = grantId ? { grantId, sessionId } : null;
  const goBack = () => (window.history.length > 1 ? navigate(-1) : navigate("/"));
  return (
    <div className="flex h-full min-h-0 w-full" data-testid="lane-share-guest-page">
      <aside className="flex w-[260px] shrink-0 flex-col border-r border-fg/[0.06] max-md:hidden">
        <div className="flex items-center gap-1 px-2 pb-1 pt-2">
          <button
            type="button"
            className="kit-icon-btn"
            aria-label="Back"
            title="Back"
            onClick={goBack}
          >
            <ArrowLeft size={14} />
          </button>
          <h2 className="ade-ls-pane-title min-w-0 flex-1">Shared with me</h2>
        </div>
        {receivedProblem && !signedOut && !unavailable ? (
          <div className="px-3 pb-2 text-[11.5px] text-fg/60">{receivedProblem.message}</div>
        ) : null}
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-1 pb-3">
          {invites.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="ade-ls-shelf-label">Invites</span>
              {invites.map((entry) => (
                <InviteRow key={entry.grantId} entry={entry} selected={entry.grantId === grantId} onSelect={() => select(entry.grantId)} />
              ))}
            </div>
          ) : null}
          {active.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-0.5">
              {invites.length > 0 ? <span className="ade-ls-shelf-label">Lanes</span> : null}
              {active.map((entry) => (
                <LaneShareGuestLaneTree
                  key={entry.grantId}
                  entry={entry}
                  selected={selectedTree}
                  defaultExpanded={entry.grantId === grantId}
                  onSelect={(id, session) => select(id, session, { lane: session == null })}
                />
              ))}
            </div>
          ) : null}
          <LaneShareWaitingRows />
        </div>
      </aside>
      <main className="min-h-0 min-w-0 flex-1">{main}</main>
    </div>
  );
}

/** One invite in the list: the lane, who sent it, and that it waits for an answer. */
function InviteRow({ entry, selected, onSelect }: { entry: LaneShareReceivedEntry; selected: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      className="ade-ls-shelf-row"
      data-selected={selected || undefined}
      onClick={onSelect}
    >
      <LaneShareAvatar person={{ name: entry.giverLabel ?? "Guest", seed: (entry.giverLabel ?? entry.grantId).toLowerCase() }} size={22} pending />
      <span className="ade-ls-shelf-text">
        <span className="ade-ls-shelf-title" title={entry.laneLabel ?? undefined}>{entry.laneLabel ?? "Shared lane"}</span>
        <span className="ade-ls-shelf-sub">From {entry.giverLabel ?? "another account"}</span>
      </span>
      <LaneShareState label={laneShareInviteExpired(entry) ? "Expired" : "New"} tone={laneShareInviteExpired(entry) ? null : "ok"} />
    </button>
  );
}

/**
 * A share link opened with nothing behind it (a cold browser tab on the web
 * client): the same centred link dialog the app shows over a workspace, at
 * the same place, over a quiet page. The app's own top bar stays above it;
 * a small Back to workspace sits top left. Every way out (✕, Esc, the scrim,
 * Back) goes to the workspace.
 */
function LaneShareLinkPage({ token }: { token: string }) {
  const navigate = useNavigate();
  const web = isWebClientMode();
  const leave = React.useCallback(() => {
    navigate("/", { replace: true });
  }, [navigate]);
  const openInApp = React.useMemo(() => {
    if (!web) return null;
    try {
      return buildDeeplink({ kind: "lane-share-link", token });
    } catch {
      return null;
    }
  }, [token, web]);
  return (
    <div className="ade-lsl-page" data-testid="lane-share-guest-page">
      <div className="ade-lsl-page-actions">
        <button type="button" className="kit-btn kit-btn-ghost ade-lsl-btn" onClick={leave} data-testid="lane-share-link-go-workspace">
          <ArrowLeft size={13} aria-hidden />
          Back to workspace
        </button>
        <span className="ade-lsl-foot-spacer" />
        {openInApp ? (
          <a className="kit-btn kit-btn-ghost ade-lsl-btn" href={openInApp}>
            <ArrowSquareOut size={13} aria-hidden />
            Open in {BRAND.NAME}
          </a>
        ) : null}
      </div>
      <LaneShareLinkDialog token={token} presentation="page" onClose={leave} />
    </div>
  );
}
