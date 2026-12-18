import React from "react";
import { useNavigate } from "react-router-dom";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  ArrowSquareOut,
  CaretDown,
  Check,
  Desktop,
  DotsThree,
  GearSix,
  GitBranch,
  GithubLogo,
  Link as LinkIcon,
  Robot,
  SlidersHorizontal,
  X,
} from "@phosphor-icons/react";
import {
  laneShareRightsForHost,
  laneShareRiskLevel,
  type LaneShareRights,
} from "../../../shared/laneShareRights";
import type { LaneShareGivenEntry, LaneShareGiverRequestView, LaneShareLinksResult, LaneShareLaneSettings } from "../../../shared/types/laneShare";
import type { OpenProjectBinding } from "../../../shared/types";
import { LANE_SHARE_MAX_GUESTS } from "../../../shared/laneShareDirectory";
import { settingsRouteFor } from "../settings/settingsManifest";
import { showToast } from "../app/toast/toastStore";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";
import { requirePin } from "../../state/repositoryScope";
import { useAdeCloudLaneForBinding } from "../../state/adeCloudLaneIndex";
import { useAppStore } from "../../state/appStore";
import { cn } from "../ui/cn";
import { Z_LAYERS } from "../ui/zLayers";
import { BRAND } from "../../../shared/brand";
import { SettingsToggle } from "../settings/primitives/SettingsControls";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS, MENU_SEPARATOR_CLASS } from "../ui/paneMenuTokens";
import { confirmHighRiskShare, useLaneShareDefaults } from "./laneShareDefaults";
import { LANE_SHARE_UNDO_MS, removeLaneShareWithUndo, revokeGivenShares, undoLaneShareRemoval } from "./laneShareActions";
import {
  formatLaneShareAgo,
  isLiveLaneShare,
  laneShareEmailNote,
  laneShareProblem,
  laneShareRightsPreset,
  laneSharesForLane,
  withLaneSharePreset,
} from "./laneShareModel";
import {
  forgetLaneShareRequest,
  reloadLaneShareRequests,
  reloadLaneShares,
  useLaneShareList,
  useLaneShareRequests,
  useLaneShareStore,
} from "./laneShareStore";
import {
  LANE_SHARE_ROLES,
  LaneShareAvatar,
  laneSharePerson,
  laneSharePresenceText,
  laneSharePresetOf,
  laneShareRequester,
  laneShareRoleLabel,
  laneShareRoleOf,
  type LaneSharePerson,
  type LaneShareRole,
} from "./laneShareIdentity";
import { LaneShareCustomPane } from "./LaneShareCustomPane";
import { LaneSharePrimaryWarning, laneShareStartsAgentWork } from "./laneShareUi";
import { LaneShareDrawnCheck, LaneShareReveal, LaneShareRoleChip, LaneShareRoleSeg } from "./laneShareRoleSeg";
import { useLaneShareDefaultModels } from "./laneShareDefaultModels";
import { laneShareGuestShortName, startLaneShareMove } from "./LaneShareOwnerMove";
import { useLaneSharePeopleSuggestions, type LaneShareSuggestion } from "./laneShareSuggestions";

/**
 * The one Share panel of a lane: in the chat header's and the lane header's
 * popover, and in the floating card a lane menu or a request toast opens.
 * Access comes first, so what the top says is what both the invite and the
 * link give:
 *
 *   Share <lane>                                  [gear]
 *   Requests                    (only when someone asks)
 *   [ View | Feedback | Collaborate ]
 *   What that level lets someone do
 *   [ Email or @github          ][Invite]
 *   (link) Ask to join · Feedback v            [Copy link]
 *   People                      (only when someone has access)
 *
 * Every call goes to the lane's own machine (`pin`). The per-person Customize
 * pane slides over the list, so a change of rights never leaves the panel.
 */

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NO_PIN = "No computer with this lane is online.";
/** How often the open panel reads the requests again (the event stream can miss one). */
const REQUESTS_POLL_MS = 5_000;
const COPIED_MS = 1_800;

/** One short line per level, under the level control. */
const ROLE_LINES: Record<LaneShareRole, string> = {
  view: "Watch chats and terminals. Read-only.",
  feedback: "Comment and draft messages.",
  collaborate: "Run agent turns and start chats.",
};

/** A name short enough for a one-line row: the account name, else the address's local part. */
function shortPersonName(person: LaneSharePerson): string {
  const name = person.name;
  if (name.startsWith("@") || !name.includes("@")) return name;
  return name.split("@")[0] || name;
}

export type LaneSharePanelProps = {
  laneId: string;
  laneName: string;
  /** The lane's machine; null for the tab's own. */
  pin: OpenProjectBinding | null;
  listKey?: string | null;
  machineName?: string | null;
  /** The open chat: an accepted guest's menu offers to move it to them. */
  sessionId?: string | null;
  /** Opens straight into this person's Customize pane. */
  focusGrantId?: string | null;
  /**
   * The lane is the main checkout: a guest's agents would run in the
   * repository root on its current branch. Unset: read from this tab's lanes.
   */
  isPrimary?: boolean;
  onClose: () => void;
};

export function LaneSharePanel(props: LaneSharePanelProps) {
  const { laneId, laneName, machineName = null, sessionId = null, onClose } = props;
  const navigate = useNavigate();
  const { key, entry, pin } = useLaneShareList(props.pin, { listKey: props.listKey ?? null });
  const removing = useLaneShareStore((s) => s.removing);
  const revokePending = useLaneShareStore((s) => s.revokePending);
  const allRequests = useLaneShareRequests(key);
  const requests = React.useMemo(() => allRequests.filter((request) => request.laneId === laneId), [allRequests, laneId]);
  const { defaults } = useLaneShareDefaults();
  const onCloud = useAdeCloudLaneForBinding(props.pin ?? null) != null;
  const primaryFromTab = useAppStore((s) => (props.isPrimary == null ? s.lanes.find((lane) => lane.id === laneId)?.laneType === "primary" : false));
  const isPrimary = props.isPrimary ?? primaryFromTab;
  const [now] = React.useState(() => Date.now());

  const laneShares = React.useMemo(() => laneSharesForLane(entry?.shares ?? [], laneId), [entry?.shares, laneId]);
  const shares = React.useMemo(() => laneShares.filter((share) => !removing[share.grantId]), [laneShares, removing]);
  /** Removed a moment ago and still undoable: shown in place with Undo. */
  const removed = React.useMemo(() => laneShares.filter((share) => removing[share.grantId]), [laneShares, removing]);
  const live = React.useMemo(() => shares.filter(isLiveLaneShare), [shares]);
  const atLimit = live.length >= LANE_SHARE_MAX_GUESTS;
  const cliTyping = entry?.cliTyping ?? null;
  const forHost = (rights: LaneShareRights) => laneShareRightsForHost(rights, cliTyping);
  const problem = entry?.problem ?? null;
  const blocked = problem?.blocking === true;
  const loading = !entry || (entry.status === "loading" && entry.shares.length === 0);

  const [customFor, setCustomFor] = React.useState<string | null>(props.focusGrantId ?? null);
  const customEntry = customFor ? shares.find((share) => share.grantId === customFor) ?? null : null;
  const [query, setQuery] = React.useState("");
  const [role, setRole] = React.useState<LaneShareRole>(() => {
    const preset = laneShareRoleOf(defaults.preset);
    return preset === "custom" ? "feedback" : preset;
  });
  /** The person picked a level here: an existing link no longer sets it. */
  const roleChosen = React.useRef(false);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [line, setLine] = React.useState<{ text: string; tone: "crit" | "ok" | null } | null>(null);
  const fail = (error: unknown) => setLine({ text: laneShareProblem(error, { pin, machineName }).message, tone: "crit" });
  /** After any change here: the people and the requests both, so the panel shows one state. */
  const refresh = () => Promise.all([reloadLaneShares(key, pin), reloadLaneShareRequests(key, pin)]).then(() => undefined);

  const [links, setLinks] = React.useState<LaneShareLinksResult | null>(null);
  const [linksStatus, setLinksStatus] = React.useState<"loading" | "ready" | "error">("loading");
  const linksRef = React.useRef<LaneShareLinksResult | null>(null);
  linksRef.current = links;
  const linksLoadRef = React.useRef<Promise<LaneShareLinksResult | null> | null>(null);
  const desiredKnockRoleRef = React.useRef<LaneShareRole | null>(null);
  const syncingKnockRoleRef = React.useRef(false);
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const [laneSettings, setLaneSettings] = React.useState<LaneShareLaneSettings | null>(null);
  const pinKey = pin?.key ?? null;

  const flushKnockRoleSync = React.useCallback(async () => {
    if (syncingKnockRoleRef.current || !pin) return;
    syncingKnockRoleRef.current = true;
    try {
      while (mountedRef.current && desiredKnockRoleRef.current != null) {
        const target = desiredKnockRoleRef.current;
        desiredKnockRoleRef.current = null;
        const currentKnock = linksRef.current?.knock ?? null;
        if (!currentKnock) break;
        if (laneShareRoleOf(currentKnock.preset) === target && currentKnock.preset === laneSharePresetOf(target)) continue;
        try {
          await window.ade.laneShare.createLink({ laneId, kind: "knock", preset: laneSharePresetOf(target) }, pin);
          if (!mountedRef.current) return;
          const refreshed = await window.ade.laneShare.links({ laneId }, pin);
          if (!mountedRef.current) return;
          linksRef.current = refreshed;
          setLinks(refreshed);
          setLinksStatus("ready");
        } catch (error) {
          if (mountedRef.current) fail(error);
          break;
        }
      }
    } finally {
      syncingKnockRoleRef.current = false;
    }
    // `pin` is read through its key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [laneId, pinKey]);

  const fetchLinks = React.useCallback((): Promise<LaneShareLinksResult | null> => {
    if (!pin) return Promise.resolve(null);
    const run = window.ade.laneShare.links({ laneId }, pin).then(
      (result) => {
        if (mountedRef.current) {
          linksRef.current = result;
          setLinks(result);
          setLinksStatus("ready");
        }
        return result;
      },
      () => {
        if (mountedRef.current) setLinksStatus("error");
        return null;
      },
    ).finally(() => {
      if (linksLoadRef.current === run) linksLoadRef.current = null;
    });
    linksLoadRef.current = run;
    return run;
    // `pin` is read through its key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [laneId, pinKey]);

  React.useEffect(() => {
    if (!pin || blocked) return;
    let current = true;
    setLinksStatus("loading");
    void fetchLinks().then((result) => {
      if (!current || !result) return;
      if (roleChosen.current && result.knock && desiredKnockRoleRef.current != null) {
        void flushKnockRoleSync();
      }
    });
    if (onCloud) {
      void window.ade.laneShare.laneSettings({ laneId }, pin).then((result) => { if (current) setLaneSettings(result); }, () => undefined);
    }
    return () => { current = false; };
    // `pin` is read through its key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [laneId, pinKey, blocked, onCloud]);

  // Requests show the moment the panel opens, and stay fresh while it is open:
  // the event stream can miss one, and its fallback read is far slower.
  React.useEffect(() => {
    if (!key || !pin || blocked) return;
    void reloadLaneShareRequests(key, pin);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void reloadLaneShareRequests(key, pin);
    }, REQUESTS_POLL_MS);
    return () => window.clearInterval(timer);
    // `pin` is read through its key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, pinKey, blocked]);

  // A lane that already has an ask-to-join link opens on that link's level,
  // so the level at the top is what the link gives.
  const knockId = links?.knock?.id ?? null;
  React.useEffect(() => {
    if (roleChosen.current || !links?.knock) return;
    const linkRole = laneShareRoleOf(links.knock.preset);
    if (linkRole !== "custom") setRole(linkRole);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [knockId]);

  const ensureLinks = React.useCallback(async (): Promise<LaneShareLinksResult | null> => {
    if (linksLoadRef.current) return linksLoadRef.current;
    if (linksStatus === "ready" && linksRef.current) return linksRef.current;
    return fetchLinks();
  }, [fetchLinks, linksStatus]);

  const chooseRole = (next: LaneShareRole) => {
    roleChosen.current = true;
    setRole(next);
    setLine(null);
    // Queue the update so rapid clicks or clicks before `links()` resolves
    // always leave the live knock link matching the chosen level.
    desiredKnockRoleRef.current = next;
    if (linksRef.current?.knock) {
      void flushKnockRoleSync();
    } else if (linksStatus === "error" && pin) {
      void fetchLinks().then((result) => {
        if (result?.knock && desiredKnockRoleRef.current != null) void flushKnockRoleSync();
      });
    }
  };

  const suggestions = useLaneSharePeopleSuggestions({ pin, query, exclude: live });
  const defaultModels = useLaneShareDefaultModels(pin);
  const roleRights = forHost(withLaneSharePreset(defaults.rights, laneSharePresetOf(role), defaultModels));
  const roleRisk = laneShareRiskLevel(roleRights).level;
  /** On the main checkout, rights that start agent work get one amber note (and the level line stays quiet). */
  const primaryWarning = isPrimary && laneShareStartsAgentWork(roleRights);

  const invite = async (target: { email: string } | { github: { id: string; login: string } }) => {
    if (atLimit) {
      setLine({ text: `This lane is at its ${LANE_SHARE_MAX_GUESTS}-person limit. Remove someone first.`, tone: "crit" });
      return;
    }
    const rights = forHost(withLaneSharePreset(defaults.rights, laneSharePresetOf(role), defaultModels));
    const who = "email" in target ? target.email : `@${target.github.login}`;
    const high = laneShareRiskLevel(rights).level === "high";
    if (high && !(await confirmHighRiskShare(who, rights))) return;
    setBusy("invite");
    setLine(null);
    try {
      const result = await window.ade.laneShare.create({
        laneId,
        ...("email" in target ? { receiverEmail: target.email } : { receiverGithub: target.github }),
        rights,
        endsAt: null,
        ...(high ? { confirmHighRisk: true } : {}),
      }, requirePin(pin, NO_PIN));
      setQuery("");
      const activated = result.directory?.grant?.state === "active";
      const note = activated
        ? `${who} is in.`
        : "github" in target
          ? `Invited @${target.github.login}. They'll see it after signing in with GitHub.`
          : laneShareEmailNote(result.directory) ?? `Invited ${who}. Expires in 24 hours.`;
      setLine({ text: note, tone: activated ? "ok" : null });
      await refresh();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  };

  const githubMatch = (text: string) => {
    const login = text.replace(/^@/, "").toLowerCase();
    const found = suggestions.find((item) => item.kind === "github" && item.login.toLowerCase() === login);
    return found && found.kind === "github" ? found : null;
  };
  const queryValid = (() => {
    const text = query.trim();
    return Boolean(text) && (EMAIL_PATTERN.test(text) || githubMatch(text) != null);
  })();

  const submitQuery = () => {
    const text = query.trim();
    if (!text) return;
    if (EMAIL_PATTERN.test(text)) {
      void invite({ email: text });
      return;
    }
    const github = githubMatch(text);
    if (github) {
      void invite({ github: { id: github.id, login: github.login } });
      return;
    }
    setLine({ text: "Enter an email address or pick a GitHub collaborator.", tone: "crit" });
  };

  const pick = (item: LaneShareSuggestion) => {
    if (item.kind === "github") void invite({ github: { id: item.id, login: item.login } });
    else void invite({ email: item.email });
  };

  const changeRole = async (share: LaneShareGivenEntry, next: LaneShareRole) => {
    if (!share.local) return;
    const preset = laneSharePresetOf(next);
    const rights = forHost(withLaneSharePreset(share.rights ?? defaults.rights, preset, defaultModels));
    const high = laneShareRiskLevel(rights).level === "high";
    if (high && !(await confirmHighRiskShare(laneSharePerson(share).name, rights))) return;
    setBusy(`role:${share.grantId}`);
    setLine(null);
    try {
      await window.ade.laneShare.updateRights({ grantId: share.grantId, rights, ...(high ? { confirmHighRisk: true } : {}) }, requirePin(pin, NO_PIN));
      await refresh();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  };

  const resend = async (share: LaneShareGivenEntry) => {
    setBusy(`resend:${share.grantId}`);
    try {
      const result = await window.ade.laneShare.resendInvite({ grantId: share.grantId }, requirePin(pin, NO_PIN));
      setLine({ text: laneShareEmailNote(result.directory) ?? "Invite resent. Expires in 24 hours.", tone: null });
      await refresh();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  };

  const remove = (share: LaneShareGivenEntry) => {
    const name = laneSharePerson(share).name;
    if (!share.local) {
      void revokeGivenShares([share]).then(() => refresh());
      return;
    }
    removeLaneShareWithUndo({ entry: share, name, pin, listKey: key });
  };

  const decide = async (request: LaneShareGiverRequestView, approve: boolean, chosen?: LaneShareRole) => {
    setBusy(`request:${request.id}`);
    setLine(null);
    try {
      const p = requirePin(pin, NO_PIN);
      if (approve) {
        const preset = chosen ? laneSharePresetOf(chosen) : request.wantedPreset ?? undefined;
        await window.ade.laneShare.approveRequest({ requestId: request.id, ...(preset ? { preset } : {}) }, p);
      } else {
        await window.ade.laneShare.denyRequest({ requestId: request.id }, p);
      }
      forgetLaneShareRequest(key, request.id);
      const who = laneShareRequester(request).name;
      setLine({
        text: !approve ? `Denied. ${who} can ask again tomorrow.`
          : request.kind === "wake" ? `Waking this computer for ${who}.`
          : request.kind === "upgrade" ? `${who} now has ${laneShareRoleLabel(chosen ?? laneShareRoleOf(request.wantedPreset))}.`
          : `${who} is in.`,
        tone: approve ? "ok" : null,
      });
      await refresh();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  };

  const openSettings = () => {
    onClose();
    navigate(settingsRouteFor("sharing.by-me"));
  };

  if (customEntry) {
    return (
      <LaneShareCustomPane
        entry={customEntry}
        laneId={laneId}
        pin={pin}
        cliTyping={cliTyping}
        isPrimary={isPrimary}
        now={now}
        onBack={() => setCustomFor(null)}
        onSaved={() => { void refresh(); setCustomFor(null); }}
      />
    );
  }

  const where = onCloud ? "Cloud" : machineName;
  const whereHint = onCloud ? "On a cloud computer. Guests get in while it's awake." : machineName ? `On ${machineName}` : undefined;
  const controlsOff = blocked || loading;

  return (
    <div className="ade-ls-panel" data-testid="lane-share-panel">
      <header className="ade-ls-head">
        <h2 className="ade-ls-title" aria-label={`Share ${laneName}`}>Share</h2>
        <span className="ade-ls-lane-chip" title={laneName}>
          <GitBranch size={11} weight="bold" aria-hidden />
          <span className="ade-ls-lane-chip-text">{laneName}</span>
        </span>
        {where ? <span className="ade-ls-tag" title={whereHint}>{where}</span> : null}
        <button type="button" className="ade-ls-icon-btn ade-ls-head-gear" title="Sharing settings" aria-label="Sharing settings" onClick={openSettings}>
          <GearSix size={15} />
        </button>
      </header>

      {problem ? (
        <div className="ade-ls-line" data-tone={blocked ? "warn" : "crit"} role="alert">{problem.message}</div>
      ) : null}

      {requests.length > 0 ? (
        <section className="ade-ls-section" aria-label="Requests" data-testid="lane-share-requests">
          <h3 className="ade-ls-section-title">Requests <span className="ade-ls-count">{requests.length}</span></h3>
          <ul className="ade-ls-rows">
            {requests.map((request) => (
              <RequestRow
                key={request.id}
                request={request}
                disabled={blocked || busy != null}
                busy={busy === `request:${request.id}`}
                onApprove={(chosen) => { void decide(request, true, chosen); }}
                onDeny={() => { void decide(request, false); }}
              />
            ))}
          </ul>
        </section>
      ) : null}

      <section className="ade-ls-level" aria-label="Access">
        <LaneShareRoleSeg
          value={role}
          onPick={chooseRole}
          disabled={controlsOff}
          ariaLabel="Access for invites and the link"
          buttonTestId={(option) => `lane-share-level-${option}`}
        />
        <p className="ade-ls-level-line" title={`${ROLE_LINES[role]} Applies to invites and the link.`}>
          {roleRisk !== "low" && !primaryWarning ? <span className="kit-dot" data-state={roleRisk === "high" ? "crit" : "warn"} aria-hidden /> : null}
          <span className="ade-ls-level-text">{ROLE_LINES[role]}</span>
        </p>
        {isPrimary ? <LaneShareReveal open={primaryWarning}><LaneSharePrimaryWarning /></LaneShareReveal> : null}
      </section>

      <AddPeople
        query={query}
        onQuery={(value) => { setLine(null); setQuery(value); }}
        roleLabel={laneShareRoleLabel(role)}
        valid={queryValid}
        suggestions={suggestions}
        disabled={controlsOff || busy != null || atLimit}
        busy={busy === "invite"}
        atLimit={atLimit}
        onSubmit={submitQuery}
        onPick={pick}
      />

      <LinkBar
        laneId={laneId}
        laneName={laneName}
        pin={pin}
        links={links}
        onLinks={(next) => {
          linksRef.current = next;
          setLinks(next);
          setLinksStatus("ready");
        }}
        ensureLinks={ensureLinks}
        role={role}
        roleChosen={roleChosen.current}
        disabled={controlsOff}
        onError={fail}
      />

      {onCloud && laneSettings ? (
        <GuestWakeRow
          settings={laneSettings}
          disabled={blocked}
          onChange={async (guestWake) => {
            try {
              setLaneSettings(await window.ade.laneShare.setLaneSettings({ laneId, guestWake, guestWakeMinutes: laneSettings.guestWakeMinutes }, requirePin(pin, NO_PIN)));
            } catch (error) {
              fail(error);
            }
          }}
        />
      ) : null}

      {line ? <div className="ade-ls-line" data-tone={line.tone ?? undefined} role={line.tone === "crit" ? "alert" : "status"}>{line.text}</div> : null}

      {loading && !blocked ? (
        <div className="ade-ls-empty" data-testid="lane-share-people">Loading…</div>
      ) : shares.length > 0 || removed.length > 0 ? (
        <section className="ade-ls-section ade-ls-people-section" aria-label="People with access" data-testid="lane-share-people">
          <h3 className="ade-ls-section-title">People <span className="ade-ls-tally">{live.length}</span></h3>
          <ul className="ade-ls-rows">
            {removed.map((share) => {
              const person = laneSharePerson(share);
              return (
                <li key={share.grantId} className="ade-ls-undo" role="status" data-testid="lane-share-undo-row" title={`Removed ${person.handle ?? person.name}. They lose access in a moment.`}>
                  <span className="ade-ls-undo-text">Removed {shortPersonName(person)}</span>
                  <button type="button" className="kit-btn kit-btn-ghost ade-ls-undo-btn" data-size="sm" onClick={() => undoLaneShareRemoval(share.grantId)}>Undo</button>
                  <span className="ade-ls-undo-bar" style={{ animationDuration: `${LANE_SHARE_UNDO_MS}ms` }} aria-hidden />
                </li>
              );
            })}
            {shares.map((share) => (
              <PersonRow
                key={share.grantId}
                share={share}
                now={now}
                revokePending={revokePending[share.grantId] === true}
                disabled={blocked || busy != null}
                busy={busy === `role:${share.grantId}`}
                role={share.rights ? laneShareRoleOf(laneShareRightsPreset(forHost(share.rights))) : laneShareRoleOf(share.preset)}
                onRole={(next) => { void changeRole(share, next); }}
                onCustomize={share.local && isLiveLaneShare(share) ? () => setCustomFor(share.grantId) : null}
                onResend={share.local && (share.state === "pending" || share.state === "expired") ? () => { void resend(share); } : null}
                onCopyInvite={share.link && share.state === "pending" ? () => { void copyLink(share.link!, "Invite link copied"); } : null}
                onMove={sessionId && share.state === "active" && share.local && share.rights
                  ? () => { onClose(); void startLaneShareMove({ pin, share, sessionId }); }
                  : null}
                onRemove={isLiveLaneShare(share) ? () => remove(share) : null}
              />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

async function copyLink(url: string, title: string | null): Promise<boolean> {
  const copied = await copyTextToClipboard(url);
  if (!copied) showToast({ tone: "error", title: "Couldn't copy the link", report: false });
  else if (title) showToast({ tone: "success", title });
  return copied;
}

// ── Add people ────────────────────────────────────────────────────────────

function AddPeople({
  query,
  onQuery,
  roleLabel,
  valid,
  suggestions,
  disabled,
  busy,
  atLimit,
  onSubmit,
  onPick,
}: {
  query: string;
  onQuery: (value: string) => void;
  /** The level the invite gives (the control above). */
  roleLabel: string;
  /** The text is an address or a known GitHub login. */
  valid: boolean;
  suggestions: LaneShareSuggestion[];
  disabled: boolean;
  busy: boolean;
  atLimit: boolean;
  onSubmit: () => void;
  onPick: (item: LaneShareSuggestion) => void;
}) {
  const [focused, setFocused] = React.useState(false);
  const [active, setActive] = React.useState(0);
  const open = focused && suggestions.length > 0;
  React.useEffect(() => setActive(0), [query]);
  const typed = query.trim().length > 0;
  return (
    <div className="ade-ls-add">
      <div className="ade-ls-add-row">
        <input
          className="ade-ls-add-input"
          type="text"
          inputMode="email"
          autoComplete="off"
          spellCheck={false}
          placeholder={atLimit ? "Guest limit reached" : "Email or @github"}
          aria-label={`Invite by email or GitHub, as ${roleLabel}`}
          aria-expanded={open}
          aria-controls="lane-share-suggestions"
          role="combobox"
          value={query}
          disabled={disabled && !busy}
          onFocus={() => setFocused(true)}
          onBlur={() => setTimeout(() => setFocused(false), 120)}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              setActive((index) => (index + (event.key === "ArrowDown" ? 1 : suggestions.length - 1)) % suggestions.length);
            } else if (event.key === "Enter") {
              event.preventDefault();
              const chosen = open && query.trim() ? suggestions[active] : null;
              if (chosen && !(chosen.kind === "email" && chosen.email === query.trim())) onPick(chosen);
              else onSubmit();
            }
          }}
          data-testid="lane-share-add-input"
        />
        <button
          type="button"
          className={cn("kit-btn ade-ls-add-btn", valid && "kit-btn-primary")}
          disabled={disabled || !typed}
          onClick={onSubmit}
          title={`Invite as ${roleLabel}`}
          data-testid="lane-share-invite"
        >
          {busy ? "Inviting…" : "Invite"}
        </button>
      </div>
      {open ? (
        <ul className="ade-ls-suggest" id="lane-share-suggestions" role="listbox" aria-label="Suggestions">
          {suggestions.map((item, index) => (
            <li key={item.key} role="option" aria-selected={index === active}>
              <button
                type="button"
                className="ade-ls-suggest-item"
                data-active={index === active || undefined}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActive(index)}
                onClick={() => onPick(item)}
              >
                {item.kind === "github" && item.avatarUrl ? (
                  <img className="ade-ls-avatar-img" src={item.avatarUrl} alt="" width={20} height={20} />
                ) : (
                  <LaneShareAvatar person={{ name: item.label, seed: item.seed }} size={20} />
                )}
                <span className="ade-ls-suggest-text">
                  <span className="ade-ls-suggest-name">{item.label}</span>
                  <span className="ade-ls-suggest-hint">{item.hint}</span>
                </span>
                {item.kind === "github" ? <GithubLogo size={12} className="ade-ls-suggest-glyph" aria-hidden /> : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

// ── Role picker ───────────────────────────────────────────────────────────

export function RolePicker({
  value,
  onChange,
  onCustomize,
  disabled,
  compact = false,
  busy = false,
}: {
  value: LaneShareRole | "custom";
  onChange: (role: LaneShareRole | "custom") => void;
  /** Adds "Customize…" under the roles. */
  onCustomize?: (() => void) | null;
  disabled?: boolean;
  compact?: boolean;
  busy?: boolean;
}) {
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild disabled={disabled}>
        <button type="button" className={cn("ade-ls-role", compact && "ade-ls-role-compact")} aria-label={`Access: ${laneShareRoleLabel(value)}`} data-busy={busy || undefined}>
          <LaneShareRoleChip role={value} label={laneShareRoleLabel(value)} />
          <CaretDown size={9} weight="bold" aria-hidden />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className={cn(MENU_CONTENT_CLASS, "ade-ls-role-menu")} side="bottom" align="end" sideOffset={4} style={{ zIndex: Z_LAYERS.dialogPopover }}>
          {LANE_SHARE_ROLES.map((option) => (
            <DropdownMenu.Item key={option.role} className={cn(MENU_ITEM_CLASS, "items-start")} onSelect={() => onChange(option.role)}>
              <span className="ade-ls-role-check" aria-hidden>{value === option.role ? <Check size={12} weight="bold" /> : null}</span>
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-[12px] text-fg">{option.label}</span>
                <span className="text-[11px] leading-snug text-fg/50">{option.hint}</span>
              </span>
            </DropdownMenu.Item>
          ))}
          {onCustomize ? (
            <>
              <DropdownMenu.Separator className={MENU_SEPARATOR_CLASS} />
              <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={onCustomize}>
                <span className="ade-ls-role-check" aria-hidden>{value === "custom" ? <Check size={12} weight="bold" /> : null}</span>
                <SlidersHorizontal size={13} aria-hidden />
                <span className="text-[12px]">Customize…</span>
              </DropdownMenu.Item>
            </>
          ) : null}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

// ── Rows ──────────────────────────────────────────────────────────────────

function PersonRow({
  share,
  now,
  role,
  revokePending,
  disabled,
  busy,
  onRole,
  onCustomize,
  onResend,
  onCopyInvite,
  onMove,
  onRemove,
}: {
  share: LaneShareGivenEntry;
  now: number;
  role: LaneShareRole | "custom";
  revokePending: boolean;
  disabled: boolean;
  busy: boolean;
  onRole: (role: LaneShareRole) => void;
  onCustomize: (() => void) | null;
  onResend: (() => void) | null;
  onCopyInvite: (() => void) | null;
  onMove: (() => void) | null;
  onRemove: (() => void) | null;
}) {
  const person = laneSharePerson(share);
  const here = share.state === "active" && share.connectedDevices > 0;
  const status = revokePending ? "Removing access…"
    : share.laneState === "archived" && isLiveLaneShare(share) ? "Paused (lane archived)"
    : share.needsRights ? "Needs rights"
    : here ? "Live"
    : share.state === "pending" ? "Invited"
    : laneSharePresenceText(share, now);
  const statusTitle = share.state === "pending" ? laneSharePresenceText(share, now) : undefined;
  const editable = share.local && isLiveLaneShare(share) && !revokePending;
  const hasMenu = Boolean(onCustomize || onMove || onResend || onCopyInvite || onRemove);
  return (
    <li className="ade-ls-row" data-testid="lane-share-guest-row" data-state={share.state}>
      <LaneShareAvatar person={person} here={here} pending={share.state === "pending"} size={24} />
      <div className="ade-ls-row-text">
        <div className="ade-ls-row-name" title={person.handle ? `${person.name} · ${person.handle}` : person.name}>
          <span className="ade-ls-row-name-text">{person.name}</span>
        </div>
        <div className="ade-ls-row-sub" data-here={here || undefined} data-tone={share.needsRights || revokePending ? "warn" : undefined} title={statusTitle}>
          <span className="ade-ls-row-status">{status}</span>
          {share.createdBy === "agent" ? <span className="ade-ls-row-flag" data-testid="lane-share-made-by-agent" title="An agent made this share"><Robot size={11} aria-hidden />Agent</span> : null}
          {!share.local ? <span className="ade-ls-row-flag" title="Shared from another computer"><Desktop size={11} aria-hidden />Other computer</span> : null}
        </div>
      </div>
      {editable ? (
        <RolePicker
          value={role}
          disabled={disabled}
          busy={busy}
          compact
          onChange={(next) => { if (next !== "custom" && next !== role) onRole(next); }}
          onCustomize={onCustomize}
        />
      ) : (
        <LaneShareRoleChip role={role} label={laneShareRoleLabel(role)} className="ade-ls-role-static" />
      )}
      {hasMenu ? (
        <DropdownMenu.Root modal={false}>
          <DropdownMenu.Trigger asChild>
            <button type="button" className="ade-ls-icon-btn ade-ls-row-more" aria-label={`More for ${person.name}`} title="More">
              <DotsThree size={15} weight="bold" />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content className={MENU_CONTENT_CLASS} side="bottom" align="end" sideOffset={4} style={{ zIndex: Z_LAYERS.dialogPopover }}>
              {onCustomize ? (
                <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={onCustomize}>
                  <SlidersHorizontal size={13} aria-hidden />Customize…
                </DropdownMenu.Item>
              ) : null}
              {onMove ? (
                <DropdownMenu.Item
                  className={MENU_ITEM_CLASS}
                  onSelect={onMove}
                  title={`${laneShareGuestShortName(share.receiverEmail)} picks one of their computers and accepts within 15 minutes.`}
                >
                  <ArrowSquareOut size={13} aria-hidden />Move chat to them…
                </DropdownMenu.Item>
              ) : null}
              {onResend ? (
                <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={onResend}>Resend invite</DropdownMenu.Item>
              ) : null}
              {onCopyInvite ? (
                <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={onCopyInvite}>
                  <LinkIcon size={13} aria-hidden />Copy invite link
                </DropdownMenu.Item>
              ) : null}
              {onRemove ? (
                <>
                  {onCustomize || onMove || onResend || onCopyInvite ? <DropdownMenu.Separator className={MENU_SEPARATOR_CLASS} /> : null}
                  <DropdownMenu.Item className={cn(MENU_ITEM_CLASS, "text-[color:var(--kit-crit)]")} onSelect={onRemove}>
                    Remove access
                  </DropdownMenu.Item>
                </>
              ) : null}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      ) : null}
    </li>
  );
}

function RequestRow({
  request,
  disabled,
  busy,
  onApprove,
  onDeny,
}: {
  request: LaneShareGiverRequestView;
  disabled: boolean;
  busy: boolean;
  onApprove: (role?: LaneShareRole) => void;
  onDeny: () => void;
}) {
  const person = laneShareRequester(request);
  const wanted = laneShareRoleOf(request.wantedPreset);
  const [role, setRole] = React.useState<LaneShareRole>(wanted === "custom" ? "feedback" : wanted);
  const ago = formatLaneShareAgo(request.createdAt, Date.now());
  const ask = request.kind === "wake" ? "Wants to wake this computer"
    : request.kind === "upgrade" ? `Asks for ${laneShareRoleLabel(wanted)}`
    : null;
  const granted = request.kind === "join" ? role : request.kind === "upgrade" ? wanted : null;
  const approveLabel = request.kind === "join" ? "Let in"
    : request.kind === "wake" ? "Wake"
    : wanted !== "custom" ? `Give ${laneShareRoleLabel(wanted)}` : "Allow";
  return (
    <li className="ade-ls-row ade-ls-request" data-testid="lane-share-request-row" aria-busy={busy || undefined}>
      <LaneShareAvatar person={person} size={24} />
      <div className="ade-ls-request-body">
        <div className="ade-ls-request-head">
          <span className="ade-ls-row-name-text ade-ls-request-name" title={person.handle ? `${person.name} (${person.handle})` : person.name}>
            {person.name}
          </span>
          <span className="ade-ls-request-ago">{ago}</span>
        </div>
        {ask ? <div className="ade-ls-row-sub"><span className="ade-ls-row-status">{ask}</span></div> : null}
        {request.note ? <q className="ade-ls-request-note" title={request.note}>{request.note}</q> : null}
        {granted === "collaborate" ? (
          <div className="ade-ls-request-risk"><span className="kit-dot" data-state="warn" aria-hidden />Can run agent turns and start chats.</div>
        ) : null}
        <div className="ade-ls-request-actions">
          {request.kind === "join" ? (
            <RolePicker value={role} onChange={(next) => { if (next !== "custom") setRole(next); }} disabled={disabled} compact />
          ) : null}
          <div className="ade-ls-request-btns">
            <button type="button" className="ade-ls-icon-btn ade-ls-request-deny" disabled={disabled} onClick={onDeny} aria-label={`Deny ${person.name}`} title="Deny">
              <X size={13} weight="bold" />
            </button>
            <button
              type="button"
              className="kit-btn kit-btn-primary ade-ls-request-approve"
              data-size="sm"
              disabled={disabled}
              onClick={() => onApprove(request.kind === "join" ? role : undefined)}
              aria-label={request.kind === "join" ? `Let ${person.name} in as ${laneShareRoleLabel(role)}` : undefined}
            >
              {busy ? "…" : approveLabel}
            </button>
          </div>
        </div>
      </div>
    </li>
  );
}

// ── Link bar ──────────────────────────────────────────────────────────────

type LinkMode = "knock" | "once";

function LinkBar({
  laneId,
  laneName,
  pin,
  links,
  onLinks,
  ensureLinks,
  role,
  roleChosen,
  disabled,
  onError,
}: {
  laneId: string;
  laneName: string;
  pin: OpenProjectBinding | null;
  links: LaneShareLinksResult | null;
  onLinks: (links: LaneShareLinksResult) => void;
  ensureLinks: () => Promise<LaneShareLinksResult | null>;
  /** The level at the top: what the link gives. */
  role: LaneShareRole;
  /** Whether the user explicitly changed the level here. */
  roleChosen: boolean;
  disabled: boolean;
  onError: (error: unknown) => void;
}) {
  const [mode, setMode] = React.useState<LinkMode>("knock");
  const [busy, setBusy] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [copyStamp, setCopyStamp] = React.useState(0);
  const [note, setNote] = React.useState<string | null>(null);
  const copiedTimer = React.useRef<number | null>(null);
  React.useEffect(() => () => { if (copiedTimer.current != null) window.clearTimeout(copiedTimer.current); }, []);
  const knock = links?.knock ?? null;
  const onceCount = links?.once.length ?? 0;
  const run = async <T,>(work: () => Promise<T>): Promise<T | null> => {
    setBusy(true);
    try {
      return await work();
    } catch (error) {
      onError(error);
      return null;
    } finally {
      setBusy(false);
    }
  };
  const reload = async () => { if (pin) onLinks(await window.ade.laneShare.links({ laneId }, pin)); };
  const flashCopied = () => {
    setCopied(true);
    setCopyStamp((stamp) => stamp + 1);
    if (copiedTimer.current != null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(false), COPIED_MS);
  };
  /** The ask-to-join link at the level shown: reads first so a quick copy never rewrites an unread existing link. */
  const knockUrl = async (reset = false): Promise<string | null> => {
    if (!reset) {
      const latest = await ensureLinks();
      if (!latest && !roleChosen) {
        onError(new Error("Could not read this lane's share link yet. Try again."));
        return null;
      }
      const existing = latest?.knock ?? knock;
      if (existing?.url && (!roleChosen || laneShareRoleOf(existing.preset) === role)) return existing.url;
    }
    const made = await run(() => window.ade.laneShare.createLink({ laneId, kind: "knock", preset: laneSharePresetOf(role), reset }, requirePin(pin, NO_PIN)));
    if (made) await reload().catch(() => undefined);
    return made?.url ?? null;
  };
  const onceUrl = async (): Promise<string | null> => {
    const made = await run(() => window.ade.laneShare.createLink({ laneId, kind: "once", preset: laneSharePresetOf(role) }, requirePin(pin, NO_PIN)));
    if (!made) return null;
    await reload().catch(() => undefined);
    return made.url;
  };
  const copy = async () => {
    if (mode === "once") {
      const url = await onceUrl();
      if (url && await copyLink(url, `Single-use link copied (${laneShareRoleLabel(role)}, expires in 24h).`)) flashCopied();
      return;
    }
    const url = await knockUrl();
    if (url && await copyLink(url, null)) flashCopied();
  };
  const reset = async () => {
    const url = await knockUrl(true);
    if (url && await copyLink(url, "New link copied. Previous link revoked.")) flashCopied();
  };
  const turnOff = async () => {
    if (!knock) return;
    const done = await run(() => window.ade.laneShare.revokeLink({ linkId: knock.id }, requirePin(pin, NO_PIN)));
    if (done) {
      await reload().catch(() => undefined);
      showToast({ tone: "success", title: "Link disabled." });
    }
  };
  const copyWithNote = async () => {
    if (note == null) return;
    const url = mode === "once" ? await onceUrl() : await knockUrl();
    if (!url) return;
    const text = note.trim() ? `${note.trim()}\n\n${url}` : url;
    const done = await copyTextToClipboard(text);
    if (!done) showToast({ tone: "error", title: "Couldn't copy", report: false });
    else {
      if (mode === "once") showToast({ tone: "success", title: `Single-use link copied (${laneShareRoleLabel(role)}, expires in 24h).` });
      setNote(null);
      flashCopied();
    }
  };
  const roleLabel = laneShareRoleLabel(role);
  const modeLabel = mode === "knock" ? "Ask to join" : "Single-use";
  const modeHint = mode === "knock"
    ? `Anyone with the link requests ${roleLabel} access. You approve each person.`
    : `First person to open gets ${roleLabel} access. Expires in 24 hours.`;
  const off = disabled || busy || !pin;
  return (
    <div className="ade-ls-linkbar" data-testid="lane-share-link-footer">
      <div className="ade-ls-linkbar-row">
        <DropdownMenu.Root modal={false}>
          <DropdownMenu.Trigger asChild disabled={off}>
            <button type="button" className="ade-ls-linkmode" title={`${modeHint}${onceCount > 0 ? ` ${onceCount} one-time link${onceCount === 1 ? "" : "s"} open.` : ""}`} aria-label={`Link: ${modeLabel}, ${roleLabel}. Change`}>
              <span className="ade-ls-linkmode-text">{modeLabel}</span>
              <LaneShareRoleChip role={role} label={roleLabel} />
              <CaretDown size={9} weight="bold" aria-hidden />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content className={cn(MENU_CONTENT_CLASS, "ade-ls-role-menu")} side="bottom" align="start" sideOffset={4} style={{ zIndex: Z_LAYERS.dialogPopover }}>
              <DropdownMenu.Item className={cn(MENU_ITEM_CLASS, "items-start")} onSelect={() => setMode("knock")}>
                <span className="ade-ls-role-check" aria-hidden>{mode === "knock" ? <Check size={12} weight="bold" /> : null}</span>
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-[12px] text-fg">Ask to join</span>
                  <span className="text-[11px] leading-snug text-fg/50">Anyone with the link can request access.</span>
                </span>
              </DropdownMenu.Item>
              <DropdownMenu.Item className={cn(MENU_ITEM_CLASS, "items-start")} onSelect={() => setMode("once")}>
                <span className="ade-ls-role-check" aria-hidden>{mode === "once" ? <Check size={12} weight="bold" /> : null}</span>
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-[12px] text-fg">Single-use link</span>
                  <span className="text-[11px] leading-snug text-fg/50">First person to open joins immediately. Expires in 24h.</span>
                </span>
              </DropdownMenu.Item>
              <DropdownMenu.Separator className={MENU_SEPARATOR_CLASS} />
              <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={() => setNote(`Join me on ${laneName} in ${BRAND.NAME}.`)}>
                <span className="ade-ls-role-check" aria-hidden />Copy with a note…
              </DropdownMenu.Item>
              {knock ? (
                <>
                  <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={() => { void reset(); }}>
                    <span className="ade-ls-role-check" aria-hidden />Reset link
                  </DropdownMenu.Item>
                  <DropdownMenu.Item className={cn(MENU_ITEM_CLASS, "text-[color:var(--kit-crit)]")} onSelect={() => { void turnOff(); }}>
                    <span className="ade-ls-role-check" aria-hidden />Turn off link
                  </DropdownMenu.Item>
                </>
              ) : null}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
        <button
          type="button"
          className="kit-btn ade-ls-copy-btn"
          data-size="sm"
          data-copied={copied || undefined}
          disabled={off}
          onClick={() => { void copy(); }}
          data-testid="lane-share-copy-link"
        >
          <span className="ade-ls-copy-glyph" aria-hidden>
            {copied ? <LaneShareDrawnCheck key={copyStamp} size={13} /> : <LinkIcon size={13} weight="bold" />}
          </span>
          <span className="ade-ls-copy-text">{copied ? "Copied" : "Copy link"}</span>
        </button>
      </div>
      {note != null ? (
        <div className="ade-ls-note">
          <textarea
            className="kit-input ade-ls-note-input"
            value={note}
            rows={2}
            maxLength={280}
            autoFocus
            onFocus={(event) => { const end = event.currentTarget.value.length; event.currentTarget.setSelectionRange(end, end); }}
            aria-label="Note to send with the link"
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void copyWithNote(); }
              if (event.key === "Escape") { event.stopPropagation(); setNote(null); }
            }}
          />
          <div className="ade-ls-note-actions">
            <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" onClick={() => setNote(null)}>Cancel</button>
            <button type="button" className="kit-btn kit-btn-primary" data-size="sm" disabled={busy} onClick={() => { void copyWithNote(); }}>Copy link and note</button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function GuestWakeRow({ settings, disabled, onChange }: { settings: LaneShareLaneSettings; disabled: boolean; onChange: (guestWake: boolean) => void }) {
  const hours = settings.guestWakeMinutes / 60;
  const cap = Number.isInteger(hours) ? `${hours} h` : `${settings.guestWakeMinutes} min`;
  const used = settings.usedMinutesToday > 0 ? ` ${Math.round(settings.usedMinutesToday)} min used today.` : "";
  const hint = settings.guestWake ? `Up to ${cap} a day of awake time they start.${used}` : "Off: they can only ask you to wake it.";
  return (
    <div className="ade-ls-wake" title={hint}>
      <span className="ade-ls-wake-text">
        Allow guests to wake
        {settings.guestWake ? <span className="ade-ls-wake-cap">{cap}/day</span> : null}
      </span>
      <SettingsToggle label="Allow guests to wake this computer" checked={settings.guestWake} disabled={disabled} onChange={onChange} />
    </div>
  );
}
