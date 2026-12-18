import React from "react";
import { CaretDown, CaretRight, Hourglass } from "@phosphor-icons/react";
import type { LaneShareReceivedEntry, LaneShareRequestView } from "../../../../shared/types/laneShare";
import { cn } from "../../ui/cn";
import { showToast } from "../../app/toast/toastStore";
import { formatAgo } from "../../../lib/format";
import { laneShareRoleLabel, laneShareRoleOf } from "../laneShareIdentity";
import { useActiveRepositoryTab } from "../../../state/repositoryScope";
import type { LaneShareGuestSession } from "./laneShareGuestConnection";
import {
  activeLaneShares,
  laneShareGuestProblem,
  loadLaneShareReceived,
  retainLaneShareGuestConnection,
  selectLaneShareInWork,
  useLaneShareGuestStore,
  useLaneShareGuestLaneName,
  withdrawOutgoingRequest,
} from "./laneShareGuestStore";
import { laneShareConnectionLabel, laneShareGuestSessionIcon } from "./LaneShareGuestView";

/**
 * The "Shared with me" group of the Work sidebar: lanes other accounts share
 * with this one, kept apart from this project's own lanes (a shared lane of
 * the same repository is still its own row, keyed by grant).
 *
 * Load cost: one read of the received list when the sidebar mounts (cached
 * for 5 minutes, shared with Settings). No connection opens until the user
 * expands one shared lane (its sessions are on the owner's computer) or
 * opens it. With no accepted share, the group does not render at all.
 */

const EMPTY_SESSIONS: LaneShareGuestSession[] = [];

/**
 * The accepted shares of this project tab's repository, read once for the
 * sidebar. A share of another repository is not this project's lane: it opens
 * in its own tab (`LaneShareTabs`), or in the tab of its repository.
 */
export function useLaneShareGuestShelfShares(): LaneShareReceivedEntry[] {
  const received = useLaneShareGuestStore((state) => state.received);
  const tab = useActiveRepositoryTab();
  const repoKeys = tab?.kind === "account" ? tab.repoKeys : null;
  React.useEffect(() => {
    void loadLaneShareReceived();
  }, []);
  return React.useMemo(
    () => (repoKeys ? activeLaneShares(received).filter((entry) => entry.repoKey != null && repoKeys.includes(entry.repoKey)) : []),
    [received, repoKeys],
  );
}

/**
 * One shared lane and its sessions, as a tree: the Work sidebar's group and
 * the Shared with me page both use it. Expanding it opens the connection.
 */
export function LaneShareGuestLaneTree({
  entry,
  selected,
  onSelect = selectLaneShareInWork,
  defaultExpanded = false,
}: {
  entry: LaneShareReceivedEntry;
  selected: { grantId: string; sessionId: string | null } | null;
  onSelect?: (grantId: string, sessionId: string | null) => void;
  defaultExpanded?: boolean;
}) {
  const [expanded, setExpanded] = React.useState(defaultExpanded);
  React.useEffect(() => { if (defaultExpanded) setExpanded(true); }, [defaultExpanded]);
  React.useEffect(() => (expanded ? retainLaneShareGuestConnection(entry) : undefined), [expanded, entry.grantId, entry.laneId]); // eslint-disable-line react-hooks/exhaustive-deps
  const sessions = useLaneShareGuestStore((state) => state.sessions[entry.grantId] ?? EMPTY_SESSIONS);
  const connectionState = useLaneShareGuestStore((state) => state.connections[entry.grantId]);
  const laneName = useLaneShareGuestLaneName(entry);
  const label = laneShareConnectionLabel(connectionState);
  const laneSelected = selected?.grantId === entry.grantId && selected.sessionId == null;
  const roots = sessions.filter((session) => session.kind !== "subagent");
  const children = (parentId: string) => sessions.filter((session) => session.kind === "subagent" && session.parentSessionId === parentId);
  const orphanSubagents = sessions.filter((session) => session.kind === "subagent" && !sessions.some((parent) => parent.sessionId === session.parentSessionId));

  const sessionRow = (session: LaneShareGuestSession, depth: number) => (
    <button
      key={session.sessionId}
      type="button"
      className={cn(
        "flex w-full min-w-0 items-center gap-1.5 rounded-md py-1 pr-2 text-left text-[11.5px] text-fg/75 transition-colors duration-150 hover:bg-fg/[0.05]",
        selected?.grantId === entry.grantId && selected.sessionId === session.sessionId && "bg-fg/[0.07] text-fg",
      )}
      style={{ paddingLeft: 22 + depth * 12 }}
      onClick={() => onSelect(entry.grantId, session.sessionId)}
    >
      <span className="shrink-0 text-fg/45">{laneShareGuestSessionIcon(session.kind, 12)}</span>
      <span className="min-w-0 flex-1 truncate" title={session.title}>{session.title}</span>
    </button>
  );

  return (
    <div className="flex min-w-0 flex-col" data-testid="lane-share-shelf-lane">
      <div className={cn("flex min-w-0 items-center gap-1 rounded-lg pr-1 transition-colors duration-150 hover:bg-fg/[0.045]", laneSelected && "bg-fg/[0.075]")}>
        <button
          type="button"
          className="shrink-0 p-1 text-fg/45"
          aria-label={expanded ? "Hide sessions" : "Show sessions"}
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? <CaretDown size={11} /> : <CaretRight size={11} />}
        </button>
        <button
          type="button"
          className="flex min-w-0 flex-1 flex-col py-1 text-left"
          onClick={() => onSelect(entry.grantId, null)}
        >
          <span className="ade-ls-shelf-title" title={laneName ?? undefined}>{laneName ?? "Shared lane"}</span>
          <span className="ade-ls-shelf-sub inline-flex items-center gap-1.5" title={entry.giverLabel ?? undefined}>
            {connectionState?.kind === "connected" ? <span className="kit-dot shrink-0" data-state="ok" aria-label="Connected" /> : null}
            <span className="min-w-0 truncate">{connectionState && connectionState.kind !== "connected" ? label.text : `From ${entry.giverLabel ?? "another account"}`}</span>
          </span>
        </button>
      </div>
      {expanded ? (
        <div className="flex min-w-0 flex-col">
          {connectionState?.kind === "connected" && sessions.length === 0 ? (
            <span className="py-1 pl-[22px] text-[11px] text-fg/45">Nothing to see yet</span>
          ) : null}
          {connectionState && connectionState.kind !== "connected" ? (
            <span className="truncate py-1 pl-[22px] text-[11px] text-fg/45">{label.text}</span>
          ) : null}
          {roots.map((session) => (
            <React.Fragment key={session.sessionId}>
              {sessionRow(session, 0)}
              {children(session.sessionId).map((child) => sessionRow(child, 1))}
            </React.Fragment>
          ))}
          {orphanSubagents.map((session) => sessionRow(session, 0))}
        </div>
      ) : null}
    </div>
  );
}

/** The rows of the group. The header is the sidebar's own shelf header. */
export function LaneShareGuestShelfRows({ shares, onSelect }: {
  shares: readonly LaneShareReceivedEntry[];
  onSelect?: (grantId: string, sessionId: string | null) => void;
}) {
  const selected = useLaneShareGuestStore((state) => state.workSelection);
  return (
    <div className="flex min-w-0 flex-col gap-0.5 px-1" data-testid="shelf-body-shared-with-me">
      {shares.map((entry) => <LaneShareGuestLaneTree key={entry.grantId} entry={entry} selected={selected} onSelect={onSelect} />)}
      <LaneShareWaitingRows />
    </div>
  );
}

/**
 * "Waiting": my asks to join a lane (share links) the owner has not answered
 * yet, each with Withdraw, so an ask left behind with Keep working is never
 * lost. Renders nothing when none waits (the store polls only while one does).
 */
export function LaneShareWaitingRows({ className }: { className?: string }) {
  const waiting = useLaneShareGuestStore((state) => state.outgoingRequests);
  if (waiting.length === 0) return null;
  return (
    <div className={cn("flex min-w-0 flex-col gap-0.5", className)} data-testid="lane-share-waiting">
      <span className="ade-ls-shelf-label">Waiting</span>
      {waiting.map((request) => <LaneShareWaitingRow key={request.id} request={request} />)}
    </div>
  );
}

function LaneShareWaitingRow({ request }: { request: LaneShareRequestView }) {
  const [busy, setBusy] = React.useState(false);
  const owner = request.giverLabel?.trim() || "the owner";
  const lane = request.laneLabel?.trim() || "Shared lane";
  const role = laneShareRoleOf(request.wantedPreset);
  const withdraw = async () => {
    setBusy(true);
    try {
      await withdrawOutgoingRequest(request.id);
      showToast({ tone: "info", title: "Request withdrawn", report: false });
    } catch (error) {
      showToast({ tone: "error", title: "Couldn't withdraw the request", message: laneShareGuestProblem(error).message, report: false });
      setBusy(false);
    }
  };
  return (
    <div className="group flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1 transition-colors duration-150 hover:bg-fg/[0.045]" data-testid="lane-share-waiting-row">
      <Hourglass size={12} weight="bold" className="ade-ls-waiting-glyph" aria-hidden />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="ade-ls-shelf-title" title={lane}>{lane}</span>
        <span
          className="ade-ls-shelf-sub"
          title={`Waiting for ${owner}${role !== "custom" ? `, asked for ${laneShareRoleLabel(role)}` : ""}${request.projectLabel ? ` in ${request.projectLabel}` : ""}`}
        >
          Waiting for {owner}, {formatAgo(request.createdAt, Date.now())}
        </span>
      </span>
      <button
        type="button"
        className="kit-btn kit-btn-ghost shrink-0 opacity-70 group-hover:opacity-100 focus-visible:opacity-100"
        data-size="xs"
        disabled={busy}
        onClick={() => { void withdraw(); }}
        title="Withdraw the request"
      >
        {busy ? "Withdrawing…" : "Withdraw"}
      </button>
    </div>
  );
}
