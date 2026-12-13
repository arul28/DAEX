import React from "react";
import {
  ArrowSquareOut,
  ArrowsClockwise,
  DotsThree,
  LinkSimple,
  PencilSimple,
  Robot,
  SignOut,
  Tray,
  UserMinus,
  UsersThree,
} from "@phosphor-icons/react";
import { useNavigate } from "react-router-dom";
import {
  laneSharePresetRights,
  type LaneSharePresetName,
} from "../../../shared/laneShareRights";
import type { LaneShareGivenEntry, LaneShareGiverRequestView, LaneShareReceivedEntry } from "../../../shared/types/laneShare";
import type { OpenProjectBinding, RemoteRuntimeConnectionStatus } from "../../../shared/types";
import type { AccountProjectView } from "../../../shared/accountProject";
import { BRAND } from "../../../shared/brand";
import { LANE_SHARING_UNAVAILABLE } from "../../../shared/laneShareDirectory";
import { accountRepoScopeKey } from "../../../shared/accountSettingsScope";
import { sameRepository } from "../../../shared/repositoryAliases";
import { sameMachineKey } from "../../../shared/machineAddress";
import { remoteProjectBindingKey } from "../../../shared/projectIdentity";
import { isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { THIS_MACHINE_NAME } from "../../../shared/machineIdentity";
import { localProjectBindingForRoot, rootAppStoreApi, useAppStore, useRootAppStore } from "../../state/appStore";
import { useActiveRepositoryReader } from "../../state/repositoryScope";
import { useAccountProjectList, useThisMachineKey } from "../../state/accountProjectListStore";
import { useRemoteConnectionSnapshot } from "../../state/projectMachines";
import { originUrlForBinding } from "../lanes/laneMachines";
import { ModernPage, ModernRows, ModernSection } from "../settings/primitives";
import { ContextMenu, type ContextMenuEntry, type ContextMenuState } from "../ui/ContextMenu";
import { Banner } from "../ui/notice";
import { confirmDialog } from "../ui/dialog";
import { showToast } from "../app/toast/toastStore";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";
import { formatAgo } from "../../lib/format";
import { LaneShareRightsPanel, LaneShareRiskSummary } from "./LaneShareRightsPanel";
import { LaneShareRiskWord, LaneShareState } from "./laneShareUi";
import { revokeGivenShares, revokeLaneShares } from "./laneShareActions";
import { useLaneShareDefaults, writeLaneShareDefaults, type LaneShareDefaults } from "./laneShareDefaults";
import {
  formatLaneShareEnd,
  laneShareAccessText,
  laneShareGuestLabel,
  isLiveLaneShare,
  laneSharePresetText,
  laneShareGrantStateLabel,
  laneShareInviteExpired,
  laneShareProblem,
  laneShareRightsPreset,
  laneShareStateLabel,
  laneShareUsageText,
  sameLaneShareRights,
  type LaneShareProblem,
} from "./laneShareModel";
import { forgetLaneShareRequest, laneShareListKey, openLaneShareSheet, useLaneShareStore } from "./laneShareStore";
import { RolePicker } from "./LaneSharePanel";
import {
  LANE_SHARE_ROLES,
  LaneShareAvatar,
  laneSharePerson,
  laneSharePresenceText,
  laneSharePresetOf,
  laneShareRequester,
  laneShareRoleLabel,
  laneShareRoleOf,
  type LaneShareRole,
} from "./laneShareIdentity";
import {
  acceptLaneShare,
  laneShareGuestProblem,
  leaveLaneShare,
  loadLaneShareReceived,
  useLaneShareGuestLaneName,
  useLaneShareGuestStore,
} from "./guest/laneShareGuestStore";
import { openLaneShare } from "./guest/laneShareOpen";
import "./sharingSettings.css";

/**
 * Settings › Sharing (account level), one page:
 *
 * - "Requests": open asks for your lanes (to join, for more access, to wake),
 *   shown only when there are some. Each is answered through the computer
 *   that holds its lane: any open tab, any connected computer or this
 *   computer's own copy of the project, not only the tab this window shows.
 * - "Lanes you shared": every share the account gave, on any machine, grouped
 *   by project, one row per person. Rows of the machine and project this
 *   window is bound to carry rights and usage and can be changed; a share on
 *   another computer can be stopped from here (the directory records it at
 *   once; that computer drops the guest at its next grant read).
 * - "Lanes shared with you": the shares given to this account (an account
 *   call, no project needed), with Accept, Open and Leave.
 * - "Default access": where the share sheet starts for a new person.
 */

type ListState<T> = { status: "loading" | "ready" | "error"; data: T | null; problem: LaneShareProblem | null };

function projectTitle(entry: { projectLabel: string | null; repoKey: string | null }): string {
  if (entry.projectLabel) return entry.projectLabel;
  const repo = entry.repoKey?.replace(/^repo:/, "") ?? "";
  return repo.split("/").slice(-1)[0] || "Project";
}

function groupBy<T extends { repoKey: string | null; projectLabel: string | null }>(rows: readonly T[]): Array<{ key: string; title: string; rows: T[] }> {
  const groups = new Map<string, { key: string; title: string; rows: T[] }>();
  for (const row of rows) {
    const key = row.repoKey ?? row.projectLabel ?? "unknown";
    const group = groups.get(key) ?? { key, title: projectTitle(row), rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => a.title.localeCompare(b.title));
}

function countText(count: number, one: string, many: string): string {
  return count === 1 ? `1 ${one}` : `${count} ${many}`;
}

/** One person can hold shares of several lanes: count each email once. */
function peopleCount(rows: readonly LaneShareGivenEntry[]): number {
  return new Set(rows.map((row) => row.receiverEmail ?? row.grantId)).size;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function useBoundRuntimeReady(): { boundKey: string | null; active: boolean; pin: OpenProjectBinding | null } {
  const boundKey = useAppStore((s) => s.projectBinding?.key ?? null);
  const activeKey = useRootAppStore((s) => s.projectBinding?.key ?? null);
  const tabActive = Boolean(boundKey) && boundKey === activeKey;
  const pin = useActiveRepositoryReader(tabActive);
  return { boundKey, active: tabActive && pin != null, pin };
}

/** A project's name and how many rows it holds, with an optional action on the right. */
function GroupHead({ title, count, action }: { title: string; count: string; action?: React.ReactNode }) {
  return (
    <div className="ade-shr-group-head">
      <span className="ade-shr-group-name" title={title}>{title}</span>
      <span className="ade-shr-group-count kit-num">{count}</span>
      {action ? <span className="ade-shr-group-action">{action}</span> : null}
    </div>
  );
}

/** An empty list: one quiet row, a glyph and a sentence. */
function EmptyRow({ icon, title, hint }: { icon: React.ReactNode; title: string; hint: string }) {
  return (
    <ModernRows>
      <div className="ade-shr-empty">
        <span className="ade-shr-empty-glyph" aria-hidden>{icon}</span>
        <span className="ade-shr-empty-text">
          <span className="ade-shr-empty-title">{title}</span>
          <span className="ade-shr-empty-hint">{hint}</span>
        </span>
      </div>
    </ModernRows>
  );
}

/** Facts on one line, separated by a quiet dot. Empty parts are skipped. */
function Facts({ parts, className }: { parts: Array<React.ReactNode | null | false | undefined>; className?: string }) {
  const shown = parts.filter((part): part is React.ReactNode => part != null && part !== false && part !== "");
  if (shown.length === 0) return null;
  return (
    <span className={className ? `ade-shr-facts ${className}` : "ade-shr-facts"}>
      {shown.map((part, index) => (
        <React.Fragment key={index}>
          {index > 0 ? <span className="ade-shr-sep" aria-hidden>·</span> : null}
          <span className="ade-shr-fact">{part}</span>
        </React.Fragment>
      ))}
    </span>
  );
}

function RiskDot({ level }: { level: "low" | "medium" | "high" | null | undefined }) {
  if (level !== "medium" && level !== "high") return null;
  return (
    <span className="ade-shr-risk" data-tone={level === "high" ? "crit" : "warn"} title={level === "high" ? "High risk" : "Medium risk"}>
      <span className="kit-dot" data-state={level === "high" ? "crit" : "warn"} aria-hidden />
      <LaneShareRiskWord level={level} />
    </span>
  );
}

// ── Lanes you shared ─────────────────────────────────────────────────────

function LanesYouShared() {
  const { boundKey, active, pin } = useBoundRuntimeReady();
  const pinKey = pin?.key ?? null;
  const pinRef = React.useRef(pin);
  pinRef.current = pin;
  const revokePending = useLaneShareStore((s) => s.revokePending);
  const [state, setState] = React.useState<ListState<LaneShareGivenEntry[]>>({ status: "loading", data: null, problem: null });
  const [menu, setMenu] = React.useState<{ point: ContextMenuState; entry: LaneShareGivenEntry } | null>(null);
  const [busyGroup, setBusyGroup] = React.useState<string | null>(null);

  // A local runtime shares this desktop's account, so its account-scoped list
  // avoids a duplicate `GET /lane-shares/given` call. A remote runtime may be
  // paired to another account, so keep the merged desktop-directory read there.
  const loadSeq = React.useRef(0);
  const load = React.useCallback(async () => {
    const seq = ++loadSeq.current;
    const listPin = active ? pinRef.current : null;
    if (listPin?.kind === "local") {
      try {
        const result = await window.ade.laneShare.list({ scope: "account" }, listPin);
        if (seq !== loadSeq.current) return;
        setState({ status: "ready", data: result?.shares ?? [], problem: null });
        return;
      } catch (error) {
        if (seq !== loadSeq.current) return;
        logRendererDebugEvent("lane_share.by_me_runtime_list_failed", { error: errorText(error) });
      }
    }
    const [account, runtime] = await Promise.allSettled([
      window.ade.laneShareGuest.listGiven(),
      listPin?.kind === "remote" ? window.ade.laneShare.list({ scope: "account" }, listPin) : Promise.resolve(null),
    ]);
    if (seq !== loadSeq.current) return;
    if (account.status === "rejected" && (runtime.status === "rejected" || runtime.value == null)) {
      setState((current) => ({ status: "error", data: current.data, problem: laneShareProblem(account.reason) }));
      return;
    }
    if (runtime.status === "rejected") {
      logRendererDebugEvent("lane_share.by_me_runtime_list_failed", { error: errorText(runtime.reason) });
    }
    const enriched = runtime.status === "fulfilled" && runtime.value ? runtime.value.shares ?? [] : [];
    const byId = new Map<string, LaneShareGivenEntry>();
    for (const entry of account.status === "fulfilled" ? account.value : []) byId.set(entry.grantId, entry);
    for (const entry of enriched) if (entry.local || !byId.has(entry.grantId)) byId.set(entry.grantId, entry);
    setState({ status: "ready", data: [...byId.values()], problem: null });
    // `pinKey` carries the pin's identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, pinKey]);

  React.useEffect(() => {
    void load();
    const subscribedPin = active ? pinRef.current : null;
    // A read still out when this effect ends is not this effect's answer.
    if (!subscribedPin) return () => { loadSeq.current += 1; };
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = window.ade.laneShare.onEvent((event) => {
      if (event.type === "lane_share_guest_turn_running") return;
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void load();
      }, 400);
    }, subscribedPin);
    return () => {
      loadSeq.current += 1;
      off();
      if (timer) clearTimeout(timer);
    };
  }, [active, boundKey, load]);

  const rows = (state.data ?? []).filter((entry) => isLiveLaneShare(entry) || entry.state === "expired");
  const groups = groupBy(rows);
  const listKey = laneShareListKey(pin, boundKey);

  const edit = (entry: LaneShareGivenEntry) => {
    openLaneShareSheet({
      listKey,
      laneId: entry.laneId,
      laneName: entry.laneLabel ?? "Lane",
      pin,
      machineName: null,
      grantId: entry.grantId,
    });
  };

  const resend = async (entry: LaneShareGivenEntry) => {
    if (!pin) return;
    try {
      await window.ade.laneShare.resendInvite({ grantId: entry.grantId }, pin);
      showToast({ tone: "success", title: "Invite sent again", message: "It works for 24 hours." });
      await load();
    } catch (error) {
      showToast({ tone: "error", title: "Couldn't send the invite again", message: laneShareProblem(error).message });
    }
  };

  const copyInvite = async (entry: LaneShareGivenEntry) => {
    if (!entry.link) return;
    const copied = await copyTextToClipboard(entry.link);
    showToast(copied ? { tone: "success", title: "Invite link copied" } : { tone: "error", title: "Couldn't copy the invite link" });
  };

  const revoke = async (
    entries: LaneShareGivenEntry[],
    dialog: { title: string; message: string; confirmLabel: string },
    groupKey: string | null,
  ) => {
    const ok = await confirmDialog({ ...dialog, destructive: true, size: "md" });
    if (!ok) return;
    setBusyGroup(groupKey);
    try {
      // A share of the copy that answered stops on its computer, which drops
      // the guest at once; any other stops at the account (`revokeGivenShares`).
      const here = pin ? entries.filter((entry) => entry.local) : [];
      const elsewhere = entries.filter((entry) => !here.includes(entry));
      if (here.length > 0) await revokeLaneShares(here, pin, listKey);
      if (elsewhere.length > 0) await revokeGivenShares(elsewhere);
      await load();
    } finally {
      setBusyGroup(null);
    }
  };

  const menuEntries = (entry: LaneShareGivenEntry): ContextMenuEntry[] => {
    const live = isLiveLaneShare(entry);
    const pending = revokePending[entry.grantId] === true;
    const who = laneShareGuestLabel(entry, "this person");
    const invited = entry.state === "pending";
    return [
      {
        kind: "item",
        key: "edit",
        label: "Customize access…",
        icon: PencilSimple,
        disabled: !entry.local || !live || pending,
        ...(entry.local ? {} : { title: "You can change this from the lane's menu while its computer is online." }),
        onSelect: () => edit(entry),
      },
      ...(invited && entry.link ? [{
        kind: "item" as const,
        key: "copy",
        label: "Copy invite link",
        icon: LinkSimple,
        onSelect: () => { void copyInvite(entry); },
      }] : []),
      {
        kind: "item",
        key: "resend",
        label: "Re-send invite",
        icon: ArrowsClockwise,
        disabled: !entry.local || !invited || pending,
        onSelect: () => { void resend(entry); },
      },
      { kind: "separator", key: "sep" },
      {
        kind: "item",
        key: "revoke",
        label: pending ? "Retry removing access" : "Remove access",
        icon: UserMinus,
        danger: true,
        disabled: !live && !pending,
        onSelect: () => {
          void revoke([entry], {
            title: `Remove ${who}?`,
            message: "They lose access to this lane now. A turn they started keeps running.",
            confirmLabel: "Remove access",
          }, null);
        },
      },
    ];
  };

  let body: React.ReactNode = null;
  if (state.status === "loading") {
    body = <p className="ade-modern-muted">Loading…</p>;
  } else if (groups.length === 0 && state.status === "ready") {
    body = (
      <EmptyRow
        icon={<UsersThree size={15} weight="duotone" />}
        title="You haven't shared a lane yet"
        hint="Press Share in a lane or chat header to invite someone."
      />
    );
  } else if (groups.length > 0) {
    body = (
      <div className="ade-shr-groups">
        {groups.map((group) => {
          const live = group.rows.filter((row) => isLiveLaneShare(row) && revokePending[row.grantId] !== true);
          const people = peopleCount(group.rows);
          return (
            <div key={group.key} className="ade-shr-group">
              <GroupHead
                title={group.title}
                count={countText(people, "person", "people")}
                action={live.length > 0 ? (
                  <button
                    type="button"
                    className="ade-modern-btn ade-shr-quiet"
                    data-variant="ghost"
                    data-size="sm"
                    disabled={busyGroup != null}
                    onClick={() => {
                      void revoke(live, {
                        title: `Stop sharing every lane in ${group.title}?`,
                        message: `${countText(peopleCount(live), "person loses", "people lose")} access now. Turns they started keep running.`,
                        confirmLabel: "Stop sharing",
                      }, group.key);
                    }}
                  >
                    Stop sharing all
                  </button>
                ) : null}
              />
              <ModernRows>
                {group.rows.map((entry) => (
                  <SharedByMeRow
                    key={entry.grantId}
                    entry={entry}
                    revokePending={revokePending[entry.grantId] === true}
                    onMenu={(point) => setMenu({ point, entry })}
                  />
                ))}
              </ModernRows>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <ModernSection
      group="Sharing"
      anchor="sharing-by-me"
      title="Lanes you shared"
      hint="People with access to your lanes, on all your computers."
    >
      <div className="ade-modern-stack" data-testid="sharing-by-me">
        {state.problem ? (
          <Banner layout="inline" model={{ id: "sharing-by-me-problem", tone: state.problem.blocking ? "warning" : "error", title: state.problem.message, report: false, actions: [{ label: "Try again", onClick: () => { void load(); } }] }} />
        ) : null}
        {body}
      </div>
      {menu ? (
        <ContextMenu
          menu={menu.point}
          entries={menuEntries(menu.entry)}
          onClose={() => setMenu(null)}
          label="Share actions"
          portal
        />
      ) : null}
    </ModernSection>
  );
}

/** One person you shared a lane with: who and which lane on the left, what they hold under it, actions on the right. */
function SharedByMeRow({ entry, revokePending, onMenu }: {
  entry: LaneShareGivenEntry;
  revokePending: boolean;
  onMenu: (point: ContextMenuState) => void;
}) {
  const now = Date.now();
  const state = revokePending
    ? { label: "Removed here", tone: "warn" as const, title: "Removed on this computer. The account directory has not confirmed it yet; retry from the menu." }
    : { ...laneShareStateLabel(entry, now), title: undefined };
  const risk = entry.risk?.level ?? entry.directoryRisk;
  const usage = laneShareUsageText(entry);
  const person = laneSharePerson(entry);
  const pending = entry.state === "pending";
  const here = entry.state === "active" && entry.connectedDevices > 0;
  // The second line names where the share stands; a warning state (lane
  // deleted, paused, needs rights) shows on the right instead, so it reads.
  const flagged = state.tone === "warn" || state.tone === "crit";
  const presence = flagged ? null : laneSharePresenceText(entry, now);
  return (
    <div className="ade-shr-row" data-list="by-me" data-testid="sharing-by-me-row">
      <LaneShareAvatar person={person} size={26} pending={pending} here={here} />
      <div className="ade-shr-main">
        <div className="ade-shr-line">
          <span className="ade-shr-title" title={person.handle ?? person.name}>{person.name}</span>
          <span className="ade-shr-lane" title={entry.laneLabel ?? undefined}>{entry.laneLabel ?? "Lane"}</span>
        </div>
        <Facts
          parts={[
            laneShareAccessText(entry),
            presence,
            entry.endsAt != null ? formatLaneShareEnd(entry.endsAt) : null,
            usage ? <span className="kit-num">{usage}</span> : null,
            entry.createdBy === "agent" ? (
              <span className="ade-shr-agent" data-testid="lane-share-made-by-agent"><Robot size={11} aria-hidden />Made by an agent</span>
            ) : null,
          ]}
        />
      </div>
      <div className="ade-shr-end">
        <RiskDot level={risk} />
        {flagged ? <LaneShareState label={state.label} tone={state.tone} title={state.title} /> : null}
        <button
          type="button"
          className="ade-modern-btn ade-shr-more"
          data-variant="ghost"
          data-icon="true"
          aria-label={`Actions for ${person.name}`}
          title="Actions"
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            onMenu({ x: rect.left, y: rect.bottom + 4 });
          }}
        >
          <DotsThree size={16} weight="bold" />
        </button>
      </div>
    </div>
  );
}

// ── Lanes shared with you ────────────────────────────────────────────────

function LanesSharedWithYou() {
  // Account level: the guest calls go from this device to the account
  // directory (no project and no machine needed). Opening a lane connects
  // to the owner's computer with a one-use ticket (`/shared`).
  const received = useLaneShareGuestStore((s) => s.received);
  const status = useLaneShareGuestStore((s) => s.receivedStatus);
  const problem = useLaneShareGuestStore((s) => s.receivedProblem);
  const pendingInvitesUnavailable = useLaneShareGuestStore((s) => s.pendingInvitesUnavailable);
  const [busy, setBusy] = React.useState<string | null>(null);

  React.useEffect(() => {
    void loadLaneShareReceived({ force: true });
  }, []);

  const accept = async (entry: LaneShareReceivedEntry) => {
    setBusy(entry.grantId);
    try {
      await acceptLaneShare(entry.grantId);
      showToast({ tone: "success", title: "Invite accepted" });
    } catch (error) {
      showToast({ tone: "error", title: "Couldn't accept the invite", message: laneShareGuestProblem(error).message });
    } finally {
      setBusy(null);
    }
  };

  const leave = async (entry: LaneShareReceivedEntry) => {
    const declining = entry.state === "pending";
    const ok = await confirmDialog({
      title: declining ? "Decline this invite?" : "Leave this lane?",
      message: declining ? "The invite closes." : "You lose access to this lane. The owner can invite you again.",
      confirmLabel: declining ? "Decline" : "Leave",
      destructive: true,
    });
    if (!ok) return;
    try {
      await leaveLaneShare(entry.grantId);
      showToast({ tone: "success", title: declining ? "Invite declined" : "You left the lane" });
    } catch (error) {
      showToast({ tone: "error", title: "Couldn't leave the lane", message: laneShareGuestProblem(error).message });
    }
  };

  const rows = (received ?? []).filter((entry) => entry.state === "pending" || entry.state === "active" || entry.state === "expired");
  const groups = groupBy(rows);

  let body: React.ReactNode = null;
  if (status === "loading" && rows.length === 0) {
    body = <p className="ade-modern-muted">Loading…</p>;
  } else if (status === "ready" && rows.length === 0) {
    body = (
      <EmptyRow
        icon={<Tray size={15} weight="duotone" />}
        title="Nothing shared with you yet"
        hint="Lanes people share with you show up here."
      />
    );
  } else if (groups.length > 0) {
    body = (
      <div className="ade-shr-groups">
        {groups.map((group) => (
          <div key={group.key} className="ade-shr-group">
            <GroupHead title={group.title} count={countText(group.rows.length, "lane", "lanes")} />
            <ModernRows>
              {group.rows.map((entry) => (
                <SharedWithMeRow
                  key={entry.grantId}
                  entry={entry}
                  busy={busy === entry.grantId}
                  onAccept={() => { void accept(entry); }}
                  onLeave={() => { void leave(entry); }}
                />
              ))}
            </ModernRows>
          </div>
        ))}
      </div>
    );
  }

  return (
    <ModernSection
      group="Sharing"
      anchor="sharing-with-me"
      title="Lanes shared with you"
      hint="Lanes other people shared with you. Open one to work in it."
    >
      <div className="ade-modern-stack" data-testid="sharing-with-me">
        {problem ? (
          <Banner
            layout="inline"
            model={{
              id: "sharing-with-me-problem",
              tone: problem.code === "signed_out" || problem.code === "no_directory" || problem.code === LANE_SHARING_UNAVAILABLE ? "info" : "warning",
              title: problem.message,
              report: false,
              actions: [{ label: "Try again", onClick: () => { void loadLaneShareReceived({ force: true, retry: true }); } }],
            }}
          />
        ) : null}
        {pendingInvitesUnavailable ? (
          <p className="ade-modern-muted">Some invites may be missing right now. Lanes you already accepted still show.</p>
        ) : null}
        {body}
      </div>
    </ModernSection>
  );
}

/** One lane someone shared with you: the owner's face, the lane, what you hold, and what you can do. */
function SharedWithMeRow({ entry, busy, onAccept, onLeave }: {
  entry: LaneShareReceivedEntry;
  busy: boolean;
  onAccept: () => void;
  onLeave: () => void;
}) {
  const navigate = useNavigate();
  const laneName = useLaneShareGuestLaneName(entry) ?? "Lane";
  const connection = useLaneShareGuestStore((s) => s.connections[entry.grantId]);
  const offline = connection?.kind === "host_offline";
  const paused = connection?.kind === "stopped" && connection.reason === "paused";
  const state = offline ? { label: "Owner offline", tone: "warn" as const }
    : paused ? { label: "Paused", tone: "warn" as const }
      : laneShareGrantStateLabel(entry);
  const expired = laneShareInviteExpired(entry);
  const owner = entry.giverLabel ?? "another account";
  return (
    <div className="ade-shr-row" data-list="with-me" data-testid="sharing-with-me-row">
      <LaneShareAvatar person={{ name: owner, seed: owner.toLowerCase() }} size={26} pending={entry.state === "pending"} />
      <div className="ade-shr-main">
        <div className="ade-shr-line">
          <span className="ade-shr-title" title={laneName}>{laneName}</span>
          <span className="ade-shr-role">{laneSharePresetText(entry.preset)}</span>
        </div>
        <Facts
          parts={[
            `From ${owner}`,
            entry.state === "active" && !offline && !paused ? null : state.label,
            entry.endsAt != null ? formatLaneShareEnd(entry.endsAt) : null,
          ]}
        />
      </div>
      <div className="ade-shr-end">
        <RiskDot level={entry.risk} />
        {entry.state === "pending" && !expired ? (
          <button type="button" className="ade-modern-btn" data-tone="primary" data-size="sm" disabled={busy} onClick={onAccept}>
            Accept
          </button>
        ) : null}
        {entry.state === "active" ? (
          <button type="button" className="ade-modern-btn" data-tone="primary" data-size="sm" onClick={() => { void openLaneShare(entry, navigate); }}>
            <ArrowSquareOut size={12} aria-hidden />
            Open
          </button>
        ) : null}
        {entry.state !== "expired" ? (
          <button
            type="button"
            className="ade-modern-btn ade-shr-quiet"
            data-variant="ghost"
            data-size="sm"
            onClick={onLeave}
            title={entry.state === "pending" ? "Decline the invite" : "Leave this lane"}
          >
            {entry.state === "pending" ? null : <SignOut size={12} aria-hidden />}
            {entry.state === "pending" ? "Decline" : "Leave"}
          </button>
        ) : null}
      </div>
    </div>
  );
}

// ── Default access ───────────────────────────────────────────────────────

/** The three roles of the share popover, as one segmented control. An older Comment default reads as Feedback. */
function RoleSegments({ value, onChange }: { value: LaneSharePresetName | "custom"; onChange: (preset: LaneSharePresetName) => void }) {
  const current = laneShareRoleOf(value);
  return (
    <div className="ade-shr-seg" role="radiogroup" aria-label="Default access" data-testid="lane-share-preset">
      {LANE_SHARE_ROLES.map((role) => {
        const selected = current === role.role;
        return (
          <button
            key={role.role}
            type="button"
            role="radio"
            aria-checked={selected}
            title={role.hint}
            // A selected role still answers a click: it resets custom rights to the role's own.
            onClick={() => onChange(role.preset)}
          >
            {role.label}
          </button>
        );
      })}
    </div>
  );
}

function DefaultAccess() {
  const { defaults, loaded, reload } = useLaneShareDefaults();
  const [draft, setDraft] = React.useState<LaneShareDefaults | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [note, setNote] = React.useState<{ text: string; failed: boolean } | null>(null);
  React.useEffect(() => {
    if (loaded) setDraft(defaults);
  }, [defaults, loaded]);
  const dirty = draft != null && (!sameLaneShareRights(draft.rights, defaults.rights) || draft.preset !== defaults.preset);
  const change = (next: LaneShareDefaults) => {
    setDraft(next);
    setNote(null);
  };
  const pickPreset = (preset: LaneSharePresetName) => change({ preset, rights: laneSharePresetRights(preset) });
  const role = draft ? laneShareRoleOf(draft.preset) : null;
  const roleHint = role && role !== "custom" && draft?.preset !== "comment"
    ? LANE_SHARE_ROLES.find((entry) => entry.role === role)?.hint ?? null
    : null;
  // The older fourth level, kept as saved until a role is picked.
  const legacy = draft?.preset === "comment"
    ? "Starts as the older Comment level: Feedback without drafts. Pick Feedback to include them."
    : draft?.preset === "custom" ? "Custom rights, set below. Pick a level to start from it instead." : null;

  return (
    <ModernSection
      group="Sharing"
      anchor="sharing-defaults"
      title="Default access"
      hint="Where each new share starts. Saved to your account, so every computer starts the same."
    >
      {!draft ? <p className="ade-modern-muted">Loading…</p> : (
        <div className="ade-shr-defaults" data-testid="sharing-defaults">
          <div className="ade-shr-defaults-pick">
            <RoleSegments value={draft.preset} onChange={pickPreset} />
            {roleHint ? <span className="ade-shr-defaults-hint">{roleHint}</span> : null}
          </div>
          {legacy ? <p className="ade-shr-defaults-note">{legacy}</p> : null}
          <div className="ade-shr-defaults-risk">
            <LaneShareRiskSummary rights={draft.rights} />
          </div>
          <LaneShareRightsPanel
            rights={draft.rights}
            endsAt={null}
            now={Date.now()}
            showEnd={false}
            onChange={(rights) => change({ preset: laneShareRightsPreset(rights), rights })}
            // A default carries no end: each share picks its own.
            onEndsAtChange={() => {}}
          />
          <div className="ade-shr-save">
            {note ? (
              <span className="ade-shr-save-note" data-tone={note.failed ? "crit" : undefined} role="status">{note.text}</span>
            ) : dirty ? <span className="ade-shr-save-note">Unsaved changes</span> : null}
            <button
              type="button"
              className="ade-modern-btn"
              data-tone="primary"
              data-size="sm"
              disabled={!dirty || saving}
              onClick={() => {
                setSaving(true);
                setNote(null);
                void writeLaneShareDefaults(draft).then((error) => {
                  setSaving(false);
                  setNote(error ? { text: error, failed: true } : { text: "Saved", failed: false });
                  if (!error) reload();
                });
              }}
            >
              {saving ? "Saving…" : "Save default access"}
            </button>
          </div>
        </div>
      )}
    </ModernSection>
  );
}

// ── Requests ─────────────────────────────────────────────────────────────

/** A project this window can reach now, and the computer and repository it is on. */
type ReachablePin = {
  pin: OpenProjectBinding;
  /** The account machine key of its computer, when known. */
  machineKey: string | null;
  /** The repository it holds (`repo:<host>/<owner>/<name>`), when known. */
  repoKey: string | null;
};

type RequestTopology = {
  activePin: OpenProjectBinding | null;
  thisMachineKey: string | null;
  connections: readonly RemoteRuntimeConnectionStatus[];
  projects: readonly AccountProjectView[] | null;
  machineNames: Readonly<Record<string, string>>;
};

function connectionOf(connections: readonly RemoteRuntimeConnectionStatus[], targetId: string): RemoteRuntimeConnectionStatus | null {
  return connections.find((entry) => entry.target.id === targetId) ?? null;
}

function connectionForMachine(connections: readonly RemoteRuntimeConnectionStatus[], machineKey: string): RemoteRuntimeConnectionStatus | null {
  return connections.find((entry) => sameMachineKey(entry.target.pairedMachine?.machineKey, machineKey)) ?? null;
}

/** This window's open projects (every tab, local and remote) whose computer answers now. */
function openTabPins(topology: RequestTopology): ReachablePin[] {
  const root = rootAppStoreApi.getState();
  const bindings: OpenProjectBinding[] = [];
  if (topology.activePin) bindings.push(topology.activePin);
  if (root.projectBinding) bindings.push(root.projectBinding);
  bindings.push(...root.openRemoteProjectTabs);
  for (const rootPath of root.openProjectTabRoots) {
    const info = root.projectInfoByRoot[rootPath];
    const binding = localProjectBindingForRoot(rootPath, info?.displayName ?? rootPath.split(/[\\/]/).filter(Boolean).pop() ?? rootPath);
    const origin = originUrlForBinding(binding);
    bindings.push(origin ? { ...binding, gitOriginUrl: origin } : binding);
  }
  const pins: ReachablePin[] = [];
  for (const binding of bindings) {
    // DAEX Cloud's tab answers through the account, not a computer's lane store.
    if (isAdeCloudBinding(binding)) continue;
    if (pins.some((entry) => entry.pin.key === binding.key)) continue;
    if (binding.kind === "local") {
      pins.push({ pin: binding, machineKey: topology.thisMachineKey, repoKey: accountRepoScopeKey(originUrlForBinding(binding)) });
      continue;
    }
    const connection = connectionOf(topology.connections, binding.targetId);
    if (connection?.state !== "connected") continue;
    const project = connection.projects.find((entry) => entry.projectId === binding.projectId);
    pins.push({
      pin: binding,
      machineKey: connection.target.pairedMachine?.machineKey ?? null,
      repoKey: accountRepoScopeKey(originUrlForBinding(binding) ?? project?.gitOriginUrl ?? null),
    });
  }
  return pins;
}

/**
 * Every copy of `request`'s project on its computer (main copy first) when no
 * open tab holds it, or all matching copies on that machine when multiple
 * checkouts exist so approve can fall back past a checkout that lacks the lane.
 */
function pinsForRequest(request: LaneShareGiverRequestView, topology: RequestTopology): ReachablePin[] {
  const projects = topology.projects;
  const project = projects?.find((entry) => sameRepository(entry.repoKey, request.repoKey, projects)) ?? null;
  if (topology.thisMachineKey && sameMachineKey(request.machineKey, topology.thisMachineKey)) {
    const copies = (project?.copies ?? [])
      .filter((copy) => sameMachineKey(copy.machineKey, topology.thisMachineKey))
      .sort((a, b) => Number(Boolean(b.isMain)) - Number(Boolean(a.isMain)));
    return copies.map((copy) => ({
      pin: localProjectBindingForRoot(copy.rootPath, project?.name ?? request.projectLabel ?? "Project"),
      machineKey: topology.thisMachineKey,
      repoKey: project?.repoKey ?? request.repoKey,
    }));
  }
  const connection = connectionForMachine(topology.connections, request.machineKey);
  if (connection?.state !== "connected") return [];
  const candidates = connection.projects
    .filter((entry) => entry.exists !== false && (
      (project != null && entry.accountProjectId === project.id)
      || sameRepository(accountRepoScopeKey(entry.gitOriginUrl), request.repoKey, projects)
    ))
    .sort((a, b) => Number(Boolean(b.isMain)) - Number(Boolean(a.isMain)));
  const target = connection.target;
  return candidates.map((found) => ({
    pin: {
      kind: "remote" as const,
      key: remoteProjectBindingKey(target.id, found.projectId),
      targetId: target.id,
      runtimeName: target.name,
      transport: target.transport ?? "paired",
      ...(target.hostname ? { hostname: target.hostname } : {}),
      projectId: found.projectId,
      rootPath: found.rootPath,
      displayName: found.displayName,
      gitOriginUrl: found.gitOriginUrl,
    },
    machineKey: target.pairedMachine?.machineKey ?? request.machineKey,
    repoKey: accountRepoScopeKey(found.gitOriginUrl) ?? request.repoKey,
  }));
}

/** The name of a computer of the account, for a sentence. */
function machineNameOf(machineKey: string, topology: RequestTopology): string {
  if (topology.thisMachineKey && sameMachineKey(machineKey, topology.thisMachineKey)) return THIS_MACHINE_NAME;
  const connection = connectionForMachine(topology.connections, machineKey);
  if (connection?.target.name) return connection.target.name;
  const named = Object.entries(topology.machineNames).find(([key]) => sameMachineKey(key, machineKey));
  return named?.[1] ?? "Its computer";
}

/**
 * How well a pin can answer a request: its own project on its own computer
 * is best; a wake ask can go through any computer of the owner's; a pin on
 * the right computer with no known repository may hold the lane.
 */
function answerScore(request: LaneShareGiverRequestView, route: ReachablePin, projects: readonly AccountProjectView[] | null): number {
  const sameMachine = route.machineKey != null && sameMachineKey(route.machineKey, request.machineKey);
  if (sameMachine && route.repoKey && sameRepository(route.repoKey, request.repoKey, projects)) return 3;
  if (request.kind === "wake") return sameMachine ? 2 : 1;
  if (sameMachine && !route.repoKey) return 0.5;
  return 0;
}

type RequestAnswer =
  | { kind: "here"; pins: readonly OpenProjectBinding[] }
  /** Its computer can't be reached: say which, and let a no go through any computer of the owner's. */
  | { kind: "away"; text: string; denyPin: OpenProjectBinding | null };

/**
 * People asking for a lane of yours (a knock link, an upgrade, a wake), on
 * any computer: the account directory's list. Each is answered through the
 * computer that holds its lane, wherever this window reaches it: an open
 * tab, a connected computer, or this computer's own copy of the project.
 */
function RequestsForYou() {
  const { boundKey, active, pin } = useBoundRuntimeReady();
  const activePin = active ? pin : null;
  const thisMachineKey = useThisMachineKey(true);
  const { snapshot } = useRemoteConnectionSnapshot(true);
  const accountList = useAccountProjectList();
  const tabKeys = useRootAppStore((s) => [
    s.projectBinding?.key ?? "",
    ...s.openRemoteProjectTabs.map((tab) => tab.key),
    ...s.openProjectTabRoots,
  ].join("|"));

  const connections = React.useMemo(() => snapshot?.connections ?? [], [snapshot]);
  const topology = React.useMemo<RequestTopology>(() => ({
    activePin,
    thisMachineKey,
    connections,
    projects: accountList.state === "ready" ? accountList.projects : null,
    machineNames: accountList.machineNames ?? {},
  }), [accountList, activePin, connections, thisMachineKey]);
  const topologyRef = React.useRef(topology);
  topologyRef.current = topology;
  // Read again only when a computer comes or goes, a tab opens or closes, or the account list changes.
  const topologyKey = [
    activePin?.key ?? "",
    thisMachineKey ?? "",
    tabKeys,
    connections.filter((entry) => entry.state === "connected").map((entry) => `${entry.target.id}:${entry.projects.length}`).join(","),
    accountList.state,
    accountList.projects.length,
  ].join("\n");

  const [requests, setRequests] = React.useState<LaneShareGiverRequestView[] | null>(null);
  const [routes, setRoutes] = React.useState<ReadonlyMap<string, readonly OpenProjectBinding[]>>(() => new Map());
  const [listened, setListened] = React.useState<readonly OpenProjectBinding[]>([]);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [line, setLine] = React.useState<{ text: string; tone: "ok" | "crit" | null } | null>(null);

  const loadSeq = React.useRef(0);
  const load = React.useCallback(async () => {
    const seq = ++loadSeq.current;
    const current = topologyRef.current;
    let account: LaneShareGiverRequestView[] | null = null;
    try {
      account = await window.ade.laneShareGuest.givenRequests();
    } catch (error) {
      logRendererDebugEvent("lane_share.requests_account_list_failed", { error: errorText(error) });
    }
    if (seq !== loadSeq.current) return;
    const pending = (account ?? []).filter((request) => request.state === "pending");

    // Every project this window reaches, plus every copy of a request's repo
    // on its computer so multiple checkouts on one machine can all be tried.
    const reachable = openTabPins(current);
    for (const request of pending) {
      for (const extra of pinsForRequest(request, current)) {
        if (!reachable.some((route) => route.pin.key === extra.pin.key)) reachable.push(extra);
      }
    }
    // Ask the computers that hold a request (and the tab's own, which also
    // shows requests the account list missed). With no account list, ask the tabs.
    const askedMachines = pending.map((request) => request.machineKey);
    const asked = account == null
      ? reachable
      : reachable.filter((route) => route.pin.key === current.activePin?.key
        || (route.machineKey != null && askedMachines.some((key) => sameMachineKey(key, route.machineKey)))
        || pending.some((request) => request.kind === "wake" && answerScore(request, route, current.projects) > 0));
    const answers = await Promise.allSettled(asked.map((route) => window.ade.laneShare.listRequests(route.pin)));
    if (seq !== loadSeq.current) return;

    const byId = new Map<string, LaneShareGiverRequestView>();
    for (const request of pending) byId.set(request.id, request);
    const candidatesById = new Map<string, Array<{ pin: OpenProjectBinding; score: number }>>();
    const fulfilledPins: OpenProjectBinding[] = [];
    answers.forEach((answer, index) => {
      const route = asked[index]!;
      if (answer.status === "rejected") {
        logRendererDebugEvent("lane_share.requests_runtime_list_failed", { kind: route.pin.kind, error: errorText(answer.reason) });
        return;
      }
      fulfilledPins.push(route.pin);
      for (const request of answer.value?.requests ?? []) {
        if (request.state !== "pending") continue;
        byId.set(request.id, request);
        // The computer listed it, so it is that computer's: its project scores by repository.
        const score = answerScore(request, { ...route, machineKey: route.machineKey ?? request.machineKey }, current.projects);
        if (score <= 0) continue;
        const list = candidatesById.get(request.id) ?? [];
        if (!list.some((entry) => entry.pin.key === route.pin.key)) list.push({ pin: route.pin, score });
        candidatesById.set(request.id, list);
      }
    });
    const nextRoutes = new Map<string, readonly OpenProjectBinding[]>();
    for (const [id, list] of candidatesById) {
      list.sort((a, b) => b.score - a.score);
      nextRoutes.set(id, list.map((entry) => entry.pin));
    }
    setRoutes(nextRoutes);
    setListened(fulfilledPins);
    setRequests([...byId.values()].sort((a, b) => b.createdAt - a.createdAt));
  }, []);

  React.useEffect(() => {
    void load();
    return () => { loadSeq.current += 1; };
  }, [load, topologyKey]);

  // New or answered requests on any computer asked: read again (once per burst).
  const listenKey = listened.map((entry) => entry.key).sort().join("|");
  React.useEffect(() => {
    if (listened.length === 0) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const offs: Array<() => void> = [];
    for (const target of listened) {
      try {
        offs.push(window.ade.laneShare.onEvent((event) => {
          if (event.type !== "lane_share_requests_changed" || timer) return;
          timer = setTimeout(() => {
            timer = null;
            void load();
          }, 300);
        }, target));
      } catch (error) {
        logRendererDebugEvent("lane_share.requests_events_unavailable", { kind: target.kind, error: errorText(error) });
      }
    }
    return () => {
      for (const off of offs) off();
      if (timer) clearTimeout(timer);
    };
    // `listenKey` carries the pins' identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listenKey, load]);

  const answerOf = (request: LaneShareGiverRequestView): RequestAnswer => {
    const routed = routes.get(request.id);
    if (routed && routed.length > 0) return { kind: "here", pins: routed };
    const name = machineNameOf(request.machineKey, topology);
    const connection = connectionForMachine(topology.connections, request.machineKey);
    const reachable = name === THIS_MACHINE_NAME || connection?.state === "connected";
    const text = request.kind === "wake"
      ? "No computer of yours is online to wake it"
      : reachable ? `Open ${request.projectLabel ?? "its project"} on ${name === THIS_MACHINE_NAME ? "this computer" : name} to answer`
        : `${name} is offline`;
    // A no needs no lane: any reachable computer of this account can send it.
    const sameMachine = listened.find((entry) => {
      if (entry.kind !== "remote") return false;
      const conn = connectionOf(topology.connections, entry.targetId);
      return conn?.state === "connected" && sameMachineKey(conn.target.pairedMachine?.machineKey, request.machineKey);
    });
    const localTab = openTabPins(topology).find((route) => route.pin.kind === "local")?.pin ?? null;
    const denyPin = sameMachine ?? listened.find((entry) => entry.kind === "local") ?? localTab;
    return { kind: "away", text, denyPin };
  };

  const decide = async (request: LaneShareGiverRequestView, approve: boolean, targets: readonly OpenProjectBinding[], role?: LaneShareRole) => {
    const first = targets[0];
    if (!first) return;
    setBusy(request.id);
    setLine(null);
    let usedTarget = first;
    try {
      let wake: string | null = null;
      if (approve) {
        const preset = role ? laneSharePresetOf(role) : request.wantedPreset ?? undefined;
        let lastError: unknown = null;
        let approved = false;
        // Multiple checkouts of the same repo on one machine can all list a request;
        // if the first checkout doesn't hold the lane (`not_found`), try the next one.
        for (let i = 0; i < targets.length; i += 1) {
          const candidate = targets[i]!;
          usedTarget = candidate;
          try {
            wake = (await window.ade.laneShare.approveRequest({ requestId: request.id, ...(preset ? { preset } : {}) }, candidate)).wake ?? null;
            approved = true;
            break;
          } catch (error) {
            lastError = error;
            if (i + 1 < targets.length && laneShareProblem(error, { pin: candidate }).code === "not_found") continue;
            throw error;
          }
        }
        if (!approved && lastError) throw lastError;
      } else {
        await window.ade.laneShare.denyRequest({ requestId: request.id }, first);
      }
      forgetLaneShareRequest(laneShareListKey(usedTarget, boundKey), request.id);
      if (usedTarget.key !== boundKey) forgetLaneShareRequest(laneShareListKey(pin, boundKey), request.id);
      setRequests((current) => (current ?? []).filter((entry) => entry.id !== request.id));
      const who = laneShareRequester(request).name;
      if (approve && wake === "refused") {
        // The cloud said no (credits, the awake limit): the ask stays open to approve again.
        setLine({ text: `${BRAND.CLOUD_NAME} refused the wake (credits or the awake limit). The request stays open.`, tone: "crit" });
        void load();
      } else if (approve) {
        const upgradeRole = laneShareRoleOf(request.wantedPreset);
        const text = request.kind === "wake"
          ? `Waking the computer for ${who}.`
          : request.kind === "upgrade"
            ? `${who} now has ${laneShareRoleLabel(upgradeRole)}.`
            : `${who} is in.`;
        setLine({ text, tone: "ok" });
      } else {
        setLine({ text: `Denied. ${who} can ask again tomorrow.`, tone: null });
      }
    } catch (error) {
      setLine({ text: laneShareProblem(error, { pin: usedTarget }).message, tone: "crit" });
    } finally {
      setBusy(null);
    }
  };

  if (!requests || requests.length === 0) return null;
  return (
    <ModernSection
      group="Sharing"
      anchor="sharing-requests"
      title="Requests"
      hint="People asking to join one of your lanes, or for more access. Nothing changes until you say so."
    >
      <div className="ade-modern-stack" data-testid="sharing-requests">
        {line ? <div className="ade-shr-line-note" data-tone={line.tone ?? undefined} role={line.tone === "crit" ? "alert" : "status"}>{line.text}</div> : null}
        <ModernRows>
          {requests.map((request) => (
            <RequestItem
              key={request.id}
              request={request}
              answer={answerOf(request)}
              disabled={busy != null}
              busy={busy === request.id}
              onDecide={(approve, targets, role) => { void decide(request, approve, targets, role); }}
            />
          ))}
        </ModernRows>
      </div>
    </ModernSection>
  );
}

/** One ask: who, for which lane, and its answer on the right. */
function RequestItem({ request, answer, disabled, busy, onDecide }: {
  request: LaneShareGiverRequestView;
  answer: RequestAnswer;
  disabled: boolean;
  busy: boolean;
  onDecide: (approve: boolean, targets: readonly OpenProjectBinding[], role?: LaneShareRole) => void;
}) {
  const person = laneShareRequester(request);
  const wanted = laneShareRoleOf(request.wantedPreset);
  const [role, setRole] = React.useState<LaneShareRole>(wanted === "custom" ? "feedback" : wanted);
  const ask = request.kind === "wake" ? "Asks you to wake its computer"
    : request.kind === "upgrade" ? `Asks for ${laneShareRoleLabel(wanted)}`
      : "Wants to join";
  const giving = request.kind === "join" ? role : request.kind === "upgrade" ? wanted : null;
  const approveLabel = request.kind === "wake" ? "Wake"
    : request.kind === "upgrade" ? (wanted !== "custom" ? `Give ${laneShareRoleLabel(wanted)}` : "Allow")
      : "Approve";
  return (
    <div className="ade-shr-row ade-shr-req" data-list="requests" data-testid="lane-share-request-row">
      <LaneShareAvatar person={person} size={28} />
      <div className="ade-shr-main">
        <div className="ade-shr-line">
          <span className="ade-shr-title" title={person.handle ?? person.name}>{person.name}</span>
          {person.handle ? <span className="ade-shr-handle" title={person.handle}>{person.handle}</span> : null}
        </div>
        <Facts parts={[ask, request.laneLabel ?? "A lane", request.projectLabel, formatAgo(request.createdAt, Date.now())]} />
        {request.note ? <q className="ade-shr-note" title={request.note}>{request.note}</q> : null}
        {giving === "collaborate" && answer.kind === "here" ? (
          <span className="ade-shr-caution">Collaborate can send messages to this lane's agents and start chats.</span>
        ) : null}
      </div>
      <div className="ade-shr-end ade-shr-req-actions">
        {answer.kind === "here" ? (
          <>
            {request.kind === "join" ? (
              <RolePicker value={role} onChange={(next) => { if (next !== "custom") setRole(next); }} disabled={disabled} compact />
            ) : null}
            <button type="button" className="ade-modern-btn ade-shr-quiet" data-variant="ghost" data-size="sm" disabled={disabled} onClick={() => onDecide(false, answer.pins)}>
              Deny
            </button>
            <button
              type="button"
              className="ade-modern-btn"
              data-tone="primary"
              data-size="sm"
              disabled={disabled}
              onClick={() => onDecide(true, answer.pins, request.kind === "join" ? role : undefined)}
              aria-label={request.kind === "join" ? `Approve ${person.name} as ${laneShareRoleLabel(role)}` : undefined}
            >
              {busy ? "…" : approveLabel}
            </button>
          </>
        ) : (
          <>
            <span className="ade-shr-pill" title={`${answer.text}. Answer it there, or on your phone.`}>
              <span className="kit-dot" aria-hidden />
              <span className="ade-shr-pill-text">{answer.text}</span>
            </span>
            {answer.denyPin ? (
              <button type="button" className="ade-modern-btn ade-shr-quiet" data-variant="ghost" data-size="sm" disabled={disabled} onClick={() => onDecide(false, [answer.denyPin!])}>
                Deny
              </button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

export function SharingSettingsPage() {
  // Each section carries its own anchor, so search and links (`#sharing-with-me`) land on it.
  return (
    <ModernPage>
      <RequestsForYou />
      <LanesYouShared />
      <LanesSharedWithYou />
      <DefaultAccess />
    </ModernPage>
  );
}
