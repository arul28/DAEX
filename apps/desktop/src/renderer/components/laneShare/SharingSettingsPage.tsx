import React from "react";
import {
  ArrowSquareOut,
  ArrowsClockwise,
  ClockCountdown,
  Desktop,
  DotsThree,
  GitBranch,
  Hourglass,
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
import type { LaneShareGivenEntry, LaneShareReceivedEntry, LaneShareRequestView } from "../../../shared/types/laneShare";
import type { OpenProjectBinding } from "../../../shared/types";
import { LANE_SHARING_UNAVAILABLE } from "../../../shared/laneShareDirectory";
import { useAppStore, useRootAppStore } from "../../state/appStore";
import { useActiveRepositoryReader } from "../../state/repositoryScope";
import { ModernRows, ModernSection, SettingsLead, SettingsMore, SettingsMoreRow } from "../settings/primitives";
import { useAccountMachines } from "../../lib/account";
import { ContextMenu, type ContextMenuEntry, type ContextMenuState } from "../ui/ContextMenu";
import { Banner } from "../ui/notice";
import { confirmDialog } from "../ui/dialog";
import { showToast } from "../app/toast/toastStore";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { BindingKeyMap, sameBindingKey } from "../../lib/pathUtils";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";
import { LaneShareRightsPanel, LaneShareRiskSummary } from "./LaneShareRightsPanel";
import { LaneShareRiskWord, LaneShareState } from "./laneShareUi";
import { revokeGivenShares, revokeLaneShares } from "./laneShareActions";
import { useLaneShareDefaults, writeLaneShareDefaults, type LaneShareDefaults } from "./laneShareDefaults";
import {
  formatLaneShareAgo,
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
import { laneShareListKey, openLaneShareSheet, useLaneShareStore } from "./laneShareStore";
import { LaneShareRoleChip, LaneShareRoleSeg } from "./laneShareRoleSeg";
import {
  LANE_SHARE_ROLES,
  LaneShareAvatar,
  laneSharePerson,
  requireVisibleRecipient,
  laneSharePresenceText,
  laneSharePresetOf,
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
  withdrawOutgoingRequestWithToast,
} from "./guest/laneShareGuestStore";
import { openLaneShare } from "./guest/laneShareOpen";
import { ownSharesAcrossCheckouts, ownSharesHere, siblingCheckoutPins, useLaneShareTopology, type OwnedShares } from "./laneShareRoutes";
import { RequestsForYou, type RequestsSummary } from "./SharingRequestsSection";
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
 * - "Default access", under More: where the share sheet starts for a new person.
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
  const tabActive = sameBindingKey(boundKey, activeKey);
  const pin = useActiveRepositoryReader(tabActive);
  return { boundKey, active: tabActive && pin != null, pin };
}

/** A project's name and how many rows it holds, with an optional action on the right. */
function GroupHead({ title, count, label, action }: { title: string; count: number; label: string; action?: React.ReactNode }) {
  return (
    <div className="ade-shr-group-head">
      <span className="ade-shr-group-name" title={title}>{title}</span>
      <span className="ade-shr-group-count" title={label} aria-label={label}>{count}</span>
      {action ? <span className="ade-shr-group-action">{action}</span> : null}
    </div>
  );
}

/** A calm single-row skeleton while a list reads. */
function LoadingRow() {
  return (
    <ModernRows>
      <div className="ade-shr-row ade-shr-loading" aria-busy="true" aria-label="Loading">
        <span className="ade-shr-skel-avatar" aria-hidden />
        <div className="ade-shr-main">
          <span className="ade-shr-skel-line" style={{ width: "36%" }} aria-hidden />
          <span className="ade-shr-skel-line" style={{ width: "58%", height: 10 }} aria-hidden />
        </div>
      </div>
    </ModernRows>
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

/** Facts on one line, set apart by space (and their own icons), never a chain of dots. Empty parts are skipped. */
function Facts({ parts, className }: { parts: Array<React.ReactNode | null | false | undefined>; className?: string }) {
  const shown = parts.filter((part): part is React.ReactNode => part != null && part !== false && part !== "");
  if (shown.length === 0) return null;
  return (
    <span className={className ? `ade-shr-facts ${className}` : "ade-shr-facts"}>
      {shown.map((part, index) => <span key={index} className="ade-shr-fact">{part}</span>)}
    </span>
  );
}

/** A fact with a small icon ahead of it. */
function Fact({ icon, children, tone }: { icon?: React.ReactNode; children: React.ReactNode; tone?: "live" }) {
  return (
    <span className="ade-shr-fact-in" data-tone={tone}>
      {tone === "live" ? <span className="ade-shr-live-dot" aria-hidden /> : icon}
      <span className="ade-shr-fact-text">{children}</span>
    </span>
  );
}

/** The role a share gives, from its rights when this computer has them. */
function accessRoleOf(entry: Pick<LaneShareGivenEntry, "rights" | "preset">): LaneShareRole | "custom" {
  return laneShareRoleOf(entry.rights ? laneShareRightsPreset(entry.rights) : entry.preset);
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

type GivenSummary = {
  status: "loading" | "ready" | "error";
  laneCount: number;
  peopleCount: number;
  expiredCount: number;
  liveGuests: number;
  signedOut: boolean;
};

type ReceivedSummary = {
  status: "idle" | "loading" | "ready" | "error";
  count: number;
  pendingInvites: number;
  waiting: number;
  signedOut: boolean;
};

const NO_OWNERS: OwnedShares["owners"] = new Map();

/** The checkouts that hold a share, other than `pinKey`'s own, each once. */
function otherOwners(owners: OwnedShares["owners"], pinKey: string | null): BindingKeyMap<OpenProjectBinding> {
  const others = new BindingKeyMap<OpenProjectBinding>();
  for (const owner of owners.values()) if (!sameBindingKey(owner.key, pinKey)) others.set(owner.key, owner);
  return others;
}

// ── Lanes you shared ─────────────────────────────────────────────────────

function LanesYouShared({ onSummary, reloadNonce = 0 }: { onSummary?: (summary: GivenSummary) => void; reloadNonce?: number }) {
  const { boundKey, active, pin } = useBoundRuntimeReady();
  const pinKey = pin?.key ?? null;
  const pinRef = React.useRef(pin);
  pinRef.current = pin;
  const revokePending = useLaneShareStore((s) => s.revokePending);
  const { machines } = useAccountMachines(true);
  const machineNames = React.useMemo(() => new Map(machines.map((machine) => [machine.machineKey, machine.name])), [machines]);
  const [state, setState] = React.useState<ListState<OwnedShares>>({ status: "loading", data: null, problem: null });
  const [menu, setMenu] = React.useState<{ point: ContextMenuState; entry: LaneShareGivenEntry } | null>(null);
  const [busyGroup, setBusyGroup] = React.useState<string | null>(null);

  // Which checkout holds each share: this tab's, or another clone of it on the
  // same computer. That one's runtime makes the change. Kept with the list, so
  // a row is never on screen without its owner.
  const owners = state.data?.owners ?? NO_OWNERS;
  const topology = useLaneShareTopology(pin);
  const topologyRef = React.useRef(topology);
  topologyRef.current = topology;
  const siblingsKey = React.useMemo(
    () => (pinRef.current ? siblingCheckoutPins(pinRef.current, topology).map((sibling) => sibling.key).join("\n") : ""),
    // `pinKey` carries the pin's identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pinKey, topology],
  );

  // A local runtime shares this desktop's account, so its account-scoped list
  // avoids a duplicate `GET /lane-shares/given` call. A remote runtime may be
  // paired to another account, so keep the merged desktop-directory read there.
  const loadSeq = React.useRef(0);
  const load = React.useCallback(async () => {
    const seq = ++loadSeq.current;
    const listPin = active ? pinRef.current : null;
    const show = async (shares: LaneShareGivenEntry[]) => {
      // The first list shows at once; the other checkouts answer after it.
      const here = ownSharesHere(shares, listPin);
      setState((current) => (current.data ? current : { status: "ready", data: here, problem: null }));
      const owned = listPin ? await ownSharesAcrossCheckouts(listPin, shares, topologyRef.current) : here;
      if (seq !== loadSeq.current) return;
      setState({ status: "ready", data: owned, problem: null });
    };
    if (listPin?.kind === "local") {
      try {
        const result = await window.ade.laneShare.list({ scope: "account" }, listPin);
        if (seq !== loadSeq.current) return;
        await show(result?.shares ?? []);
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
    await show([...byId.values()]);
    // `pinKey` and `siblingsKey` carry what is read from the refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, pinKey, siblingsKey]);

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
  }, [active, boundKey, load, reloadNonce]);

  // The other checkouts' shares change there: a guest who joins one is this list's news too.
  const siblingOwnersKey = [...otherOwners(owners, pinKey).keys()].sort().join("\n");
  React.useEffect(() => {
    if (!active || !siblingOwnersKey) return undefined;
    const pins = otherOwners(owners, pinKey);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stops = [...pins.values()].map((owner) => window.ade.laneShare.onEvent((event) => {
      if (event.type === "lane_share_guest_turn_running" || timer) return;
      timer = setTimeout(() => {
        timer = null;
        void load();
      }, 400);
    }, owner));
    return () => {
      for (const stop of stops) stop();
      if (timer) clearTimeout(timer);
    };
    // `siblingOwnersKey` carries the owners' identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, load, pinKey, siblingOwnersKey]);

  const ownerOf = (entry: LaneShareGivenEntry): OpenProjectBinding | null => owners.get(entry.grantId) ?? null;

  const rows = (state.data?.shares ?? []).filter((entry) => isLiveLaneShare(entry) || entry.state === "expired");
  const liveRows = rows.filter((entry) => isLiveLaneShare(entry) && !laneShareInviteExpired(entry));
  const laneCount = new Set(liveRows.map((entry) => `${entry.machineKey ?? ""}\0${entry.repoKey ?? ""}\0${entry.laneId}`)).size;
  const sharedPeopleCount = peopleCount(liveRows);
  const expiredCount = rows.length - liveRows.length;
  const groups = groupBy(rows);
  const liveGuests = rows.filter((entry) => entry.state === "active" && entry.connectedDevices > 0).length;
  const signedOut = state.problem?.code === "signed_out";

  React.useEffect(() => {
    onSummary?.({
      status: state.status,
      laneCount,
      peopleCount: sharedPeopleCount,
      expiredCount,
      liveGuests,
      signedOut,
    });
  }, [expiredCount, laneCount, liveGuests, onSummary, sharedPeopleCount, signedOut, state.status]);

  const edit = (entry: LaneShareGivenEntry) => {
    const owner = ownerOf(entry) ?? pin;
    openLaneShareSheet({
      listKey: laneShareListKey(owner, boundKey),
      laneId: entry.laneId,
      laneName: entry.laneLabel ?? "Lane",
      pin: owner,
      machineName: null,
      grantId: entry.grantId,
    });
  };

  const resend = async (entry: LaneShareGivenEntry) => {
    const owner = ownerOf(entry);
    if (!owner || !requireVisibleRecipient(laneSharePerson(entry).name)) return;
    try {
      await window.ade.laneShare.resendInvite({ grantId: entry.grantId }, owner);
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
      // A share stops on the checkout that holds it, which drops the guest at
      // once; one this window can't reach stops at the account (`revokeGivenShares`).
      const byOwner = new BindingKeyMap<{ owner: OpenProjectBinding; entries: LaneShareGivenEntry[] }>();
      const elsewhere: LaneShareGivenEntry[] = [];
      for (const entry of entries) {
        const owner = ownerOf(entry);
        if (!owner) {
          elsewhere.push(entry);
          continue;
        }
        const held = byOwner.get(owner.key) ?? { owner, entries: [] };
        held.entries.push(entry);
        byOwner.set(owner.key, held);
      }
      for (const { owner, entries: held } of byOwner.values()) {
        await revokeLaneShares(held, owner, laneShareListKey(owner, boundKey));
      }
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
    body = <LoadingRow />;
  } else if (groups.length === 0 && state.status === "ready") {
    body = (
      <EmptyRow
        icon={<UsersThree size={15} weight="duotone" />}
        title="No shared lanes yet"
        hint="Click Share in any lane or chat header to invite someone."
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
                count={people}
                label={countText(people, "person", "people")}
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
                    computer={entry.machineKey ? machineNames.get(entry.machineKey) ?? null : null}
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
      hint="People with access across your computers."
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
function SharedByMeRow({ entry, computer, revokePending, onMenu }: {
  entry: LaneShareGivenEntry;
  /** The name of the computer that holds the lane. */
  computer: string | null;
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
          <LaneShareRoleChip role={accessRoleOf(entry)} label={laneShareAccessText(entry)} />
        </div>
        <Facts
          parts={[
            <Fact key="lane" icon={<GitBranch size={11} weight="bold" aria-hidden />}><span className="ade-shr-lane" title={entry.laneLabel ?? undefined}>{entry.laneLabel ?? "Lane"}</span></Fact>,
            computer ? <Fact key="computer" icon={<Desktop size={11} aria-hidden />}><span title={`The lane is on ${computer}`} data-ph-mask="">{computer}</span></Fact> : null,
            presence ? <Fact key="presence" tone={here ? "live" : undefined}>{presence}</Fact> : null,
            entry.endsAt != null ? <Fact key="end" icon={<ClockCountdown size={11} aria-hidden />}>{formatLaneShareEnd(entry.endsAt)}</Fact> : null,
            usage ? <span className="ade-shr-num">{usage}</span> : null,
            entry.createdBy === "agent" ? (
              <span className="ade-shr-agent" data-testid="lane-share-made-by-agent"><Robot size={11} aria-hidden />Agent</span>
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

function LanesSharedWithYou({ onSummary }: { onSummary?: (summary: ReceivedSummary) => void }) {
  // Account level: the guest calls go from this device to the account
  // directory (no project and no machine needed). Opening a lane connects
  // to the owner's computer with a one-use ticket (`/shared`).
  const received = useLaneShareGuestStore((s) => s.received);
  const status = useLaneShareGuestStore((s) => s.receivedStatus);
  const problem = useLaneShareGuestStore((s) => s.receivedProblem);
  const pendingInvitesUnavailable = useLaneShareGuestStore((s) => s.pendingInvitesUnavailable);
  const waiting = useLaneShareGuestStore((s) => s.outgoingRequests);
  const [busy, setBusy] = React.useState<string | null>(null);

  React.useEffect(() => {
    void loadLaneShareReceived({ force: true });
  }, []);

  const accept = async (entry: LaneShareReceivedEntry) => {
    if (busy) return;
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
    if (busy) return;
    const declining = entry.state === "pending";
    const ok = await confirmDialog({
      title: declining ? "Decline this invite?" : "Leave this lane?",
      message: declining ? "The invite closes." : "You lose access to this lane. The owner can invite you again.",
      confirmLabel: declining ? "Decline" : "Leave",
      destructive: true,
    });
    if (!ok) return;
    setBusy(entry.grantId);
    try {
      await leaveLaneShare(entry.grantId);
      showToast({ tone: "success", title: declining ? "Invite declined" : "You left the lane" });
    } catch (error) {
      showToast({ tone: "error", title: declining ? "Couldn't decline the invite" : "Couldn't leave the lane", message: laneShareGuestProblem(error).message });
    } finally {
      setBusy(null);
    }
  };

  const withdraw = async (request: LaneShareRequestView) => {
    if (busy) return;
    setBusy(request.id);
    try {
      await withdrawOutgoingRequestWithToast(request.id);
    } finally {
      setBusy(null);
    }
  };

  const rows = (received ?? []).filter((entry) => entry.state === "pending" || entry.state === "active" || entry.state === "expired");
  const groups = groupBy(rows);
  const pendingInvites = rows.filter((entry) => entry.state === "pending" && !laneShareInviteExpired(entry)).length;
  const signedOut = problem?.code === "signed_out";

  React.useEffect(() => {
    onSummary?.({
      status,
      count: rows.length,
      pendingInvites,
      waiting: waiting.length,
      signedOut,
    });
  }, [onSummary, pendingInvites, rows.length, signedOut, status, waiting.length]);
  // My asks the owner has not answered: kept here (and in the `/shared` rail)
  // so an ask left with Keep working is never lost.
  const waitingRows = waiting.length > 0 ? (
    <div className="ade-shr-group" data-testid="sharing-with-me-waiting">
      <GroupHead title="Waiting" count={waiting.length} label={countText(waiting.length, "request", "requests")} />
      <ModernRows>
        {waiting.map((request) => (
          <WaitingRequestRow key={request.id} request={request} busy={busy === request.id} onWithdraw={() => { void withdraw(request); }} />
        ))}
      </ModernRows>
    </div>
  ) : null;

  let body: React.ReactNode = null;
  if (status === "loading" && rows.length === 0 && !waitingRows) {
    body = <LoadingRow />;
  } else if (rows.length === 0 && waitingRows) {
    body = <div className="ade-shr-groups">{waitingRows}</div>;
  } else if (status === "ready" && rows.length === 0) {
    body = (
      <EmptyRow
        icon={<Tray size={15} weight="duotone" />}
        title="Nothing shared with you yet"
        hint="Shared lanes appear here when someone invites you."
      />
    );
  } else if (groups.length > 0) {
    body = (
      <div className="ade-shr-groups">
        {waitingRows}
        {groups.map((group) => (
          <div key={group.key} className="ade-shr-group">
            <GroupHead title={group.title} count={group.rows.length} label={countText(group.rows.length, "lane", "lanes")} />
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
      hint="Open a shared lane to jump in."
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
          <LaneShareRoleChip role={laneShareRoleOf(entry.preset)} label={laneSharePresetText(entry.preset)} />
        </div>
        <Facts
          parts={[
            <span key="from">From <strong className="ade-shr-strong">{owner}</strong>{entry.projectLabel ? ` in ${entry.projectLabel}` : null}</span>,
            entry.state === "active" && !offline && !paused ? null : state.label,
            entry.endsAt != null ? <Fact key="end" icon={<ClockCountdown size={11} aria-hidden />}>{formatLaneShareEnd(entry.endsAt)}</Fact> : null,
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
          <button type="button" className="ade-modern-btn" data-tone="primary" data-size="sm" disabled={busy} onClick={() => { void openLaneShare(entry, navigate); }}>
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
            disabled={busy}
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

/** One of my asks to join a lane, waiting for its owner: the owner's face, the lane, the level asked, and Withdraw. */
function WaitingRequestRow({ request, busy, onWithdraw }: { request: LaneShareRequestView; busy: boolean; onWithdraw: () => void }) {
  const owner = request.giverLabel?.trim() || "the owner";
  const lane = request.laneLabel?.trim() || "Shared lane";
  const role = laneShareRoleOf(request.wantedPreset);
  return (
    <div className="ade-shr-row" data-list="with-me" data-testid="sharing-with-me-waiting-row">
      <LaneShareAvatar person={{ name: owner, seed: owner.toLowerCase() }} size={26} pending />
      <div className="ade-shr-main">
        <div className="ade-shr-line">
          <span className="ade-shr-title" title={lane}>{lane}</span>
          {role !== "custom" ? <LaneShareRoleChip role={role} label={laneShareRoleLabel(role)} /> : null}
        </div>
        <Facts
          parts={[
            <span key="wait" className="ade-shr-waiting"><Hourglass size={11} weight="bold" className="ade-ls-waiting-glyph" aria-hidden />Waiting for <strong className="ade-shr-strong">{owner}</strong>{request.projectLabel ? ` in ${request.projectLabel}` : null}</span>,
            <span key="ago" className="ade-shr-num" title="Asked">{formatLaneShareAgo(request.createdAt, Date.now())}</span>,
          ]}
        />
      </div>
      <div className="ade-shr-end">
        <button
          type="button"
          className="ade-modern-btn ade-shr-quiet"
          data-variant="ghost"
          data-size="sm"
          disabled={busy}
          onClick={onWithdraw}
          title="Withdraw the request"
        >
          {busy ? "Withdrawing…" : "Withdraw"}
        </button>
      </div>
    </div>
  );
}

// ── Default access ───────────────────────────────────────────────────────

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
    ? "An older level: comments only. Pick Feedback to add drafts."
    : draft?.preset === "custom" ? "Your own set of rights, below. Pick a level to start over." : null;
  const savedRole = laneShareRoleOf(defaults.preset);

  return (
    <SettingsMoreRow
      title="Default access"
      value={!loaded ? "Checking…" : savedRole === "custom" ? "Your own set of rights" : laneShareRoleLabel(savedRole)}
      entryIds={["sharing.defaults"]}
      anchor="sharing-defaults"
    >
      <p className="ade-modern-muted">What a new person starts with. You can change it on each share.</p>
      {!draft ? <p className="ade-modern-muted">Loading…</p> : (
        <div className="ade-shr-defaults" data-testid="sharing-defaults">
          <div className="ade-shr-defaults-pick">
            <LaneShareRoleSeg
              className="ade-shr-seg"
              semantics="radio"
              value={laneShareRoleOf(draft.preset)}
              ariaLabel="Default access"
              testId="lane-share-preset"
              // A selected role still answers a click: it resets custom rights to the role's own.
              onPick={(picked) => pickPreset(laneSharePresetOf(picked))}
            />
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
    </SettingsMoreRow>
  );
}

export function SharingSettingsPage() {
  const [reloadNonce, setReloadNonce] = React.useState(0);
  const [requests, setRequests] = React.useState<RequestsSummary>({ ready: false, count: 0, failed: false, signedOut: false });
  const [given, setGiven] = React.useState<GivenSummary>({ status: "loading", laneCount: 0, peopleCount: 0, expiredCount: 0, liveGuests: 0, signedOut: false });
  const [received, setReceived] = React.useState<ReceivedSummary>({ status: "loading", count: 0, pendingInvites: 0, waiting: 0, signedOut: false });

  const reloadAll = React.useCallback(() => {
    setReloadNonce((current) => current + 1);
    void loadLaneShareReceived({ force: true, retry: true });
  }, []);

  const signedOut = given.signedOut || received.signedOut || requests.signedOut;
  const anyLoading = given.status === "loading" || received.status === "loading" || received.status === "idle" || !requests.ready;
  const anyError = given.status === "error" || received.status === "error" || requests.failed;
  const sharingSummary = given.laneCount > 0
    ? `Sharing ${countText(given.laneCount, "lane", "lanes")} with ${countText(given.peopleCount, "person", "people")}`
    : null;

  let leadFact: string;
  let leadSub: string;
  let leadAction: React.ReactNode = undefined;

  if (signedOut) {
    leadFact = "Sign in to share lanes";
    leadSub = "Shared lanes, invites and access requests follow your account.";
  } else if (requests.count > 0) {
    leadFact = `${countText(requests.count, "access request", "access requests")} waiting`;
    const extras = [
      sharingSummary,
      given.liveGuests > 0 ? `${given.liveGuests} live now` : null,
      received.count > 0 ? `${received.count} shared with you` : null,
    ].filter(Boolean);
    leadSub = extras.length > 0 ? extras.join(" · ") : "Approve or deny requests below.";
  } else if (given.laneCount > 0 || received.count > 0 || received.waiting > 0 || given.expiredCount > 0) {
    leadFact = sharingSummary
      ?? (received.count > 0
        ? `${countText(received.count, "lane", "lanes")} shared with you`
        : received.waiting > 0
          ? `${countText(received.waiting, "request", "requests")} waiting for approval`
          : countText(given.expiredCount, "expired invite", "expired invites"));
    const details = [
      given.liveGuests > 0 ? `${given.liveGuests} live now` : null,
      given.laneCount > 0 && received.count > 0 ? `${received.count} shared with you` : null,
      received.pendingInvites > 0 ? `${countText(received.pendingInvites, "invite", "invites")} to accept` : null,
      received.waiting > 0 && (given.laneCount > 0 || received.count > 0) ? `${received.waiting} waiting` : null,
    ].filter(Boolean);
    leadSub = details.length > 0 ? details.join(" · ") : "Manage access and shared lanes across your computers.";
    if (received.pendingInvites > 0) {
      leadAction = (
        <button
          type="button"
          className="ade-modern-btn"
          onClick={() => document.getElementById("sharing-with-me")?.scrollIntoView({ behavior: "smooth", block: "start" })}
        >
          Review invites
        </button>
      );
    }
  } else if (anyLoading) {
    leadFact = "Checking shared lanes…";
    leadSub = "Reading shares, invites and access requests on your account.";
  } else if (anyError) {
    leadFact = "Couldn't check shared lanes";
    leadSub = "Try again to reload your shared lanes.";
    leadAction = (
      <button type="button" className="ade-modern-btn" onClick={reloadAll}>
        Try again
      </button>
    );
  } else {
    leadFact = "No shared lanes yet";
    leadSub = "Click Share in any lane or chat header to invite someone with a live pass.";
  }

  // Each section carries its own anchor, so search and links (`#sharing-with-me`) land on it.
  return (
    <div className="ade-settings-stack">
      <div className="ade-shr-lead">
        <SettingsLead tone="teal" fact={leadFact} sub={leadSub} action={leadAction} />
      </div>
      <RequestsForYou onSummary={setRequests} reloadNonce={reloadNonce} />
      <LanesYouShared onSummary={setGiven} reloadNonce={reloadNonce} />
      <LanesSharedWithYou onSummary={setReceived} />
      <SettingsMore>
        <DefaultAccess />
      </SettingsMore>
    </div>
  );
}
