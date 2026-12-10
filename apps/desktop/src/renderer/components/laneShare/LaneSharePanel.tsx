import React from "react";
import { useNavigate } from "react-router-dom";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  ArrowSquareOut,
  CaretDown,
  Check,
  DotsThree,
  GearSix,
  GithubLogo,
  Link as LinkIcon,
  SlidersHorizontal,
} from "@phosphor-icons/react";
import {
  laneShareRightsForHost,
  laneShareRiskLevel,
  type LaneSharePresetName,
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
import { cn } from "../ui/cn";
import { Z_LAYERS } from "../ui/zLayers";
import { formatAgo } from "../../lib/format";
import { BRAND } from "../../../shared/brand";
import { SettingsToggle } from "../settings/primitives/SettingsControls";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS, MENU_SEPARATOR_CLASS } from "../ui/paneMenuTokens";
import { confirmHighRiskShare, useLaneShareDefaults } from "./laneShareDefaults";
import { LANE_SHARE_UNDO_MS, removeLaneShareWithUndo, revokeGivenShares, undoLaneShareRemoval } from "./laneShareActions";
import {
  isLiveLaneShare,
  laneShareEmailNote,
  laneShareProblem,
  laneShareRightsPreset,
  laneSharesForLane,
  withLaneSharePreset,
} from "./laneShareModel";
import {
  forgetLaneShareRequest,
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
  laneShareRequester,
  laneShareRoleLabel,
  laneShareRoleOf,
  type LaneShareRole,
} from "./laneShareIdentity";
import { LaneShareCustomPane } from "./LaneShareCustomPane";
import { useLaneShareDefaultModels } from "./laneShareDefaultModels";
import { laneShareGuestShortName, startLaneShareMove } from "./LaneShareOwnerMove";
import { useLaneSharePeopleSuggestions, type LaneShareSuggestion } from "./laneShareSuggestions";

/**
 * The one Share panel of a lane: in the chat header's and the lane header's
 * popover, and in the floating card a lane menu or a request toast opens.
 *
 *   Share <lane>                                   [gear]
 *   [ Add people by email or GitHub ][Feedback v][Invite]
 *   Asks to join                     (requests, newest first)
 *   People with access               (avatar, name, presence, role v, ...)
 *   [link] Anyone with the link can ask to join   [Copy link][v]
 *
 * Every call goes to the lane's own machine (`pin`). The per-person Customize
 * pane slides over the list, so a change of rights never leaves the panel.
 */

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NO_PIN = "No computer with this lane is online.";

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
  const [now] = React.useState(() => Date.now());

  const laneShares = React.useMemo(() => laneSharesForLane(entry?.shares ?? [], laneId), [entry?.shares, laneId]);
  const shares = React.useMemo(() => laneShares.filter((share) => !removing[share.grantId]), [laneShares, removing]);
  /** Removed a moment ago and still undoable: shown in place with Undo. */
  const removed = React.useMemo(() => laneShares.filter((share) => removing[share.grantId]), [laneShares, removing]);
  const live = shares.filter(isLiveLaneShare);
  const atLimit = live.length >= LANE_SHARE_MAX_GUESTS;
  const cliTyping = entry?.cliTyping ?? null;
  const forHost = (rights: LaneShareRights) => laneShareRightsForHost(rights, cliTyping);
  const problem = entry?.problem ?? null;
  const blocked = problem?.blocking === true;
  const loading = !entry || (entry.status === "loading" && entry.shares.length === 0);

  const [customFor, setCustomFor] = React.useState<string | null>(props.focusGrantId ?? null);
  const customEntry = customFor ? shares.find((share) => share.grantId === customFor) ?? null : null;
  const [query, setQuery] = React.useState("");
  const [inviteRole, setInviteRole] = React.useState<LaneShareRole>(() => {
    const role = laneShareRoleOf(defaults.preset);
    return role === "custom" ? "feedback" : role;
  });
  const [busy, setBusy] = React.useState<string | null>(null);
  const [line, setLine] = React.useState<{ text: string; tone: "crit" | "ok" | null } | null>(null);
  const fail = (error: unknown) => setLine({ text: laneShareProblem(error, { pin, machineName }).message, tone: "crit" });
  const refresh = () => reloadLaneShares(key, pin);

  const [links, setLinks] = React.useState<LaneShareLinksResult | null>(null);
  const [laneSettings, setLaneSettings] = React.useState<LaneShareLaneSettings | null>(null);
  const pinKey = pin?.key ?? null;
  React.useEffect(() => {
    if (!pin || blocked) return;
    let live = true;
    void window.ade.laneShare.links({ laneId }, pin).then((result) => { if (live) setLinks(result); }, () => { if (live) setLinks({ knock: null, once: [] }); });
    if (onCloud) {
      void window.ade.laneShare.laneSettings({ laneId }, pin).then((result) => { if (live) setLaneSettings(result); }, () => undefined);
    }
    return () => { live = false; };
    // `pin` is read through its key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [laneId, pinKey, blocked, onCloud]);

  const suggestions = useLaneSharePeopleSuggestions({ pin, query, exclude: live });
  const defaultModels = useLaneShareDefaultModels(pin);

  const invite = async (target: { email: string } | { github: { id: string; login: string } }) => {
    if (atLimit) {
      setLine({ text: `A lane can have ${LANE_SHARE_MAX_GUESTS} people. Remove someone to add another.`, tone: "crit" });
      return;
    }
    const preset = LANE_SHARE_ROLES.find((role) => role.role === inviteRole)?.preset ?? "suggest";
    const rights = forHost(withLaneSharePreset(defaults.rights, preset, defaultModels));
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
      const note = "github" in target
        ? `@${target.github.login} is invited. They see it when they sign in to ${BRAND.NAME} with that GitHub account.`
        : laneShareEmailNote(result.directory) ?? `${who} is invited. The invite works for 24 hours.`;
      setLine({ text: note, tone: null });
      await refresh();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  };

  const submitQuery = () => {
    const text = query.trim();
    if (!text) return;
    if (EMAIL_PATTERN.test(text)) {
      void invite({ email: text });
      return;
    }
    const github = suggestions.find((item) => item.kind === "github" && item.login.toLowerCase() === text.replace(/^@/, "").toLowerCase());
    if (github && github.kind === "github") {
      void invite({ github: { id: github.id, login: github.login } });
      return;
    }
    setLine({ text: "Enter an email address, or pick a GitHub collaborator from the list.", tone: "crit" });
  };

  const pick = (item: LaneShareSuggestion) => {
    if (item.kind === "github") void invite({ github: { id: item.id, login: item.login } });
    else void invite({ email: item.email });
  };

  const changeRole = async (share: LaneShareGivenEntry, role: LaneShareRole) => {
    const preset = LANE_SHARE_ROLES.find((entry) => entry.role === role)?.preset;
    if (!preset || !share.local) return;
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
      setLine({ text: laneShareEmailNote(result.directory) ?? "Invite sent again. It works for 24 hours.", tone: null });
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

  const decide = async (request: LaneShareGiverRequestView, approve: boolean, role?: LaneShareRole) => {
    setBusy(`request:${request.id}`);
    setLine(null);
    try {
      const p = requirePin(pin, NO_PIN);
      if (approve) {
        const preset = role ? LANE_SHARE_ROLES.find((entry) => entry.role === role)?.preset : request.wantedPreset ?? undefined;
        await window.ade.laneShare.approveRequest({ requestId: request.id, ...(preset ? { preset } : {}) }, p);
      } else {
        await window.ade.laneShare.denyRequest({ requestId: request.id }, p);
      }
      forgetLaneShareRequest(key, request.id);
      const who = laneShareRequester(request).name;
      setLine({
        text: !approve ? `Denied. ${who} can ask again tomorrow.`
          : request.kind === "wake" ? `Waking this computer for ${who}.`
          : request.kind === "upgrade" ? `${who} now has ${laneShareRoleLabel(role ?? laneShareRoleOf(request.wantedPreset))}.`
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
        now={now}
        onBack={() => setCustomFor(null)}
        onSaved={() => { void refresh(); setCustomFor(null); }}
      />
    );
  }

  return (
    <div className="ade-ls-panel" data-testid="lane-share-panel">
      <header className="ade-ls-panel-head">
        <div className="min-w-0">
          <h2 className="ade-ls-panel-title" title={laneName}>Share {laneName}</h2>
          {machineName || onCloud ? (
            <p className="ade-ls-panel-sub">{onCloud ? "On a cloud computer. Guests get in while it's awake." : `On ${machineName}`}</p>
          ) : null}
        </div>
        <button type="button" className="ade-ls-icon-btn" title="Sharing settings" aria-label="Sharing settings" onClick={openSettings}>
          <GearSix size={15} />
        </button>
      </header>

      {problem ? (
        <div className="ade-ls-line" data-tone={blocked ? "warn" : "crit"} role="alert">{problem.message}</div>
      ) : null}

      {requests.length > 0 ? (
        <section className="ade-ls-section" aria-label="Requests" data-testid="lane-share-requests">
          <h3 className="ade-ls-section-title">
            Requests
            <span className="ade-ls-count">{requests.length}</span>
          </h3>
          <ul className="ade-ls-rows">
            {requests.map((request) => (
              <RequestRow
                key={request.id}
                request={request}
                disabled={blocked || busy != null}
                busy={busy === `request:${request.id}`}
                onApprove={(role) => { void decide(request, true, role); }}
                onDeny={() => { void decide(request, false); }}
              />
            ))}
          </ul>
        </section>
      ) : null}

      <AddPeople
        query={query}
        onQuery={(value) => { setLine(null); setQuery(value); }}
        role={inviteRole}
        onRole={setInviteRole}
        suggestions={suggestions}
        disabled={blocked || loading || busy != null || atLimit}
        busy={busy === "invite"}
        atLimit={atLimit}
        onSubmit={submitQuery}
        onPick={pick}
      />

      {line ? <div className="ade-ls-line" data-tone={line.tone ?? undefined} role={line.tone === "crit" ? "alert" : "status"}>{line.text}</div> : null}

      <section className="ade-ls-section" aria-label="People with access" data-testid="lane-share-people">
        {loading ? (
          <div className="ade-ls-empty">Loading…</div>
        ) : shares.length === 0 && removed.length === 0 ? (
          <div className="ade-ls-empty-state">
            Only you can see this lane. Add someone above, or send them the link below.
          </div>
        ) : (
          <>
            <h3 className="ade-ls-section-title">People with access</h3>
            <ul className="ade-ls-rows">
              {removed.map((share) => (
                <li key={share.grantId} className="ade-ls-row ade-ls-undo" role="status" data-testid="lane-share-undo-row">
                  <span className="ade-ls-row-text ade-ls-row-sub">Removed {laneSharePerson(share).name}. They lose access in a moment.</span>
                  <button type="button" className="kit-btn" data-size="sm" onClick={() => undoLaneShareRemoval(share.grantId)}>Undo</button>
                  <span className="ade-ls-undo-bar" style={{ animationDuration: `${LANE_SHARE_UNDO_MS}ms` }} aria-hidden />
                </li>
              ))}
              {shares.map((share) => (
                <PersonRow
                  key={share.grantId}
                  share={share}
                  now={now}
                  revokePending={revokePending[share.grantId] === true}
                  disabled={blocked || busy != null}
                  busy={busy === `role:${share.grantId}`}
                  role={share.rights ? laneShareRoleOf(laneShareRightsPreset(forHost(share.rights))) : laneShareRoleOf(share.preset)}
                  onRole={(role) => { void changeRole(share, role); }}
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
          </>
        )}
      </section>

      <LinkFooter
        laneId={laneId}
        laneName={laneName}
        pin={pin}
        links={links}
        onLinks={setLinks}
        inviteRole={inviteRole}
        disabled={blocked || loading}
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
    </div>
  );
}

async function copyLink(url: string, title: string): Promise<boolean> {
  const copied = await copyTextToClipboard(url);
  showToast(copied ? { tone: "success", title } : { tone: "error", title: "Couldn't copy the link", report: false });
  return copied;
}

// ── Add people ────────────────────────────────────────────────────────────

function AddPeople({
  query,
  onQuery,
  role,
  onRole,
  suggestions,
  disabled,
  busy,
  atLimit,
  onSubmit,
  onPick,
}: {
  query: string;
  onQuery: (value: string) => void;
  role: LaneShareRole;
  onRole: (role: LaneShareRole) => void;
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
  return (
    <div className="ade-ls-add">
      <div className="ade-ls-add-row">
        <div className="ade-ls-add-field">
          <input
            className="ade-ls-add-input"
            type="text"
            inputMode="email"
            autoComplete="off"
            spellCheck={false}
            placeholder={atLimit ? `${LANE_SHARE_MAX_GUESTS} people have access, the most a lane can have` : "Add people by email or GitHub"}
            aria-label="Add people by email or GitHub"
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
          <RolePicker value={role} onChange={(next) => { if (next !== "custom") onRole(next); }} disabled={disabled} compact />
        </div>
        <button type="button" className="kit-btn kit-btn-primary ade-ls-add-btn" disabled={disabled || !query.trim()} onClick={onSubmit} data-testid="lane-share-invite">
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
                  <img className="ade-ls-avatar-img" src={item.avatarUrl} alt="" width={22} height={22} />
                ) : (
                  <LaneShareAvatar person={{ name: item.label, seed: item.seed }} size={22} />
                )}
                <span className="ade-ls-suggest-text">
                  <span className="ade-ls-suggest-name">{item.label}</span>
                  <span className="ade-ls-suggest-hint">{item.hint}</span>
                </span>
                {item.kind === "github" ? <GithubLogo size={13} className="ade-ls-suggest-glyph" aria-hidden /> : null}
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
          <span>{laneShareRoleLabel(value)}</span>
          <CaretDown size={10} weight="bold" aria-hidden />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className={cn(MENU_CONTENT_CLASS, "ade-ls-role-menu")} side="bottom" align="end" sideOffset={4} style={{ zIndex: Z_LAYERS.dialogPopover }}>
          {LANE_SHARE_ROLES.map((role) => (
            <DropdownMenu.Item key={role.role} className={cn(MENU_ITEM_CLASS, "items-start")} onSelect={() => onChange(role.role)}>
              <span className="ade-ls-role-check" aria-hidden>{value === role.role ? <Check size={12} weight="bold" /> : null}</span>
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-[12px] text-fg">{role.label}</span>
                <span className="text-[11px] leading-snug text-fg/50">{role.hint}</span>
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
  const status = revokePending ? "Removed here. Finishing at the account…"
    : share.laneState === "archived" && isLiveLaneShare(share) ? "Paused while the lane is archived"
    : share.needsRights ? "No rights on this computer yet"
    : laneSharePresenceText(share, now);
  const editable = share.local && isLiveLaneShare(share) && !revokePending;
  return (
    <li className="ade-ls-row" data-testid="lane-share-guest-row" data-state={share.state}>
      <LaneShareAvatar person={person} here={here} pending={share.state === "pending"} />
      <div className="ade-ls-row-text">
        <div className="ade-ls-row-name" title={person.handle ?? person.name}>
          {person.name}
          {person.handle ? <span className="ade-ls-row-handle">{person.handle}</span> : null}
        </div>
        <div className="ade-ls-row-sub" data-here={here || undefined} data-tone={share.needsRights || revokePending ? "warn" : undefined}>
          {status}
          {share.createdBy === "agent" ? <span className="ade-ls-row-flag" data-testid="lane-share-made-by-agent">Shared by an agent</span> : null}
          {!share.local ? <span className="ade-ls-row-flag">On another computer</span> : null}
        </div>
      </div>
      {editable ? (
        <RolePicker
          value={role}
          disabled={disabled}
          busy={busy}
          onChange={(next) => { if (next !== "custom" && next !== role) onRole(next); }}
          onCustomize={onCustomize}
        />
      ) : (
        <span className="ade-ls-role-static">{laneShareRoleLabel(role)}</span>
      )}
      <DropdownMenu.Root modal={false}>
        <DropdownMenu.Trigger asChild>
          <button type="button" className="ade-ls-icon-btn" aria-label={`More for ${person.name}`} title="More">
            <DotsThree size={16} weight="bold" />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content className={MENU_CONTENT_CLASS} side="bottom" align="end" sideOffset={4} style={{ zIndex: Z_LAYERS.dialogPopover }}>
            {onCustomize ? (
              <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={onCustomize}>
                <SlidersHorizontal size={13} aria-hidden />Customize access…
              </DropdownMenu.Item>
            ) : null}
            {onMove ? (
              <DropdownMenu.Item
                className={MENU_ITEM_CLASS}
                onSelect={onMove}
                title={`${laneShareGuestShortName(share.receiverEmail)} picks one of their computers and accepts within 15 minutes.`}
              >
                <ArrowSquareOut size={13} aria-hidden />Move this chat to them…
              </DropdownMenu.Item>
            ) : null}
            {onResend ? (
              <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={onResend}>Send the invite again</DropdownMenu.Item>
            ) : null}
            {onCopyInvite ? (
              <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={onCopyInvite}>
                <LinkIcon size={13} aria-hidden />Copy their invite link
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
    </li>
  );
}

export function RequestRow({
  request,
  disabled,
  busy,
  onApprove,
  onDeny,
  context = null,
  elsewhere = null,
}: {
  request: LaneShareGiverRequestView;
  disabled: boolean;
  busy: boolean;
  onApprove: (role?: LaneShareRole) => void;
  onDeny: () => void;
  /** Where the lane is, for a list of every lane's requests. */
  context?: string | null;
  /** Why this window can't answer it (the lane is on another computer). */
  elsewhere?: string | null;
}) {
  const person = laneShareRequester(request);
  const wanted = laneShareRoleOf(request.wantedPreset);
  const [role, setRole] = React.useState<LaneShareRole>(wanted === "custom" ? "feedback" : wanted);
  const ask = request.kind === "wake" ? "Asks you to wake this computer"
    : request.kind === "upgrade" ? `Asks for ${laneShareRoleLabel(wanted)}, ${formatAgo(request.createdAt, Date.now())}`
    : `Asked ${formatAgo(request.createdAt, Date.now())}`;
  return (
    <li className="ade-ls-row ade-ls-request" data-testid="lane-share-request-row">
      <LaneShareAvatar person={person} />
      <div className="ade-ls-row-text">
        <div className="ade-ls-row-name" title={person.handle ?? person.name}>
          {person.name}
          {person.handle ? <span className="ade-ls-row-handle">{person.handle}</span> : null}
        </div>
        {context ? <div className="ade-ls-row-sub ade-ls-row-context" title={context}>{context}</div> : null}
        <div className="ade-ls-row-sub">{ask}</div>
        {request.note ? <q className="ade-ls-request-note">{request.note}</q> : null}
        {(request.kind === "join" ? role : request.kind === "upgrade" ? wanted : null) === "collaborate" ? (
          <div className="ade-ls-row-sub ade-ls-request-risk">Collaborate can send messages to this lane's agents and start chats.</div>
        ) : null}
      </div>
      {elsewhere ? <div className="ade-ls-request-actions ade-ls-row-sub">{elsewhere}</div> : (
      <div className="ade-ls-request-actions">
        <button type="button" className="kit-btn" data-size="sm" disabled={disabled} onClick={onDeny}>Deny</button>
        {request.kind === "join" ? (
          <>
            <RolePicker value={role} onChange={(next) => { if (next !== "custom") setRole(next); }} disabled={disabled} compact />
            <button type="button" className="kit-btn kit-btn-primary" data-size="sm" disabled={disabled} onClick={() => onApprove(role)} aria-label={`Let ${person.name} in as ${laneShareRoleLabel(role)}`}>
              {busy ? "Letting in…" : "Let in"}
            </button>
          </>
        ) : (
          <button type="button" className="kit-btn kit-btn-primary" data-size="sm" disabled={disabled} onClick={() => onApprove()}>
            {busy ? "…" : request.kind === "wake" ? "Wake it" : laneShareRoleOf(request.wantedPreset) !== "custom" ? `Give ${laneShareRoleLabel(laneShareRoleOf(request.wantedPreset))}` : "Allow"}
          </button>
        )}
      </div>
      )}
    </li>
  );
}

// ── Link footer ───────────────────────────────────────────────────────────

function LinkFooter({
  laneId,
  laneName,
  pin,
  links,
  onLinks,
  inviteRole,
  disabled,
  onError,
}: {
  laneId: string;
  laneName: string;
  pin: OpenProjectBinding | null;
  links: LaneShareLinksResult | null;
  onLinks: (links: LaneShareLinksResult) => void;
  inviteRole: LaneShareRole;
  disabled: boolean;
  onError: (error: unknown) => void;
}) {
  const [busy, setBusy] = React.useState(false);
  const [note, setNote] = React.useState<string | null>(null);
  const knock = links?.knock ?? null;
  const presetOf = (role: LaneShareRole): LaneSharePresetName => LANE_SHARE_ROLES.find((entry) => entry.role === role)?.preset ?? "suggest";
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
  const knockUrl = async (reset = false): Promise<string | null> => {
    if (knock?.url && !reset) return knock.url;
    const made = await run(() => window.ade.laneShare.createLink({ laneId, kind: "knock", preset: presetOf(inviteRole), reset }, requirePin(pin, NO_PIN)));
    if (made) await reload().catch(() => undefined);
    return made?.url ?? null;
  };
  const copyKnock = async () => {
    const url = await knockUrl();
    if (url) await copyLink(url, "Link copied. People who open it ask you to join.");
  };
  const copyOnce = async () => {
    const made = await run(() => window.ade.laneShare.createLink({ laneId, kind: "once", preset: presetOf(inviteRole) }, requirePin(pin, NO_PIN)));
    if (made) {
      await copyLink(made.url, `One-time link copied. The first person to open it gets ${laneShareRoleLabel(inviteRole)} within 24 hours.`);
      await reload().catch(() => undefined);
    }
  };
  const reset = async () => {
    const url = await knockUrl(true);
    if (url) await copyLink(url, "New link copied. The old link no longer works.");
  };
  const turnOff = async () => {
    if (!knock) return;
    const done = await run(() => window.ade.laneShare.revokeLink({ linkId: knock.id }, requirePin(pin, NO_PIN)));
    if (done) await reload().catch(() => undefined);
  };
  const copyWithNote = async () => {
    const url = await knockUrl();
    if (!url || note == null) return;
    const text = note.trim() ? `${note.trim()}\n\n${url}` : url;
    const copied = await copyTextToClipboard(text);
    showToast(copied ? { tone: "success", title: "Link and note copied" } : { tone: "error", title: "Couldn't copy", report: false });
    if (copied) setNote(null);
  };
  const onceCount = links?.once.length ?? 0;
  return (
    <footer className="ade-ls-link" data-testid="lane-share-link-footer">
      <div className="ade-ls-link-row">
        <span className="ade-ls-link-glyph" aria-hidden><LinkIcon size={14} weight="bold" /></span>
        <div className="ade-ls-link-text">
          <span className="ade-ls-link-title">{knock ? "Anyone with the link can ask to join" : "Share a link"}</span>
          <span className="ade-ls-link-hint">
            {knock
              ? `People who open it ask for ${laneShareRoleLabel(laneShareRoleOf(knock.preset ?? null))}. You approve each person.`
              : "People who open it ask you first."}
            {onceCount > 0 ? ` ${onceCount} one-time link${onceCount === 1 ? "" : "s"} open.` : ""}
          </span>
        </div>
        <div className="ade-ls-split">
          <button type="button" className="kit-btn" data-size="sm" disabled={disabled || busy || !pin} onClick={() => { void copyKnock(); }} data-testid="lane-share-copy-link">
            Copy link
          </button>
          <DropdownMenu.Root modal={false}>
            <DropdownMenu.Trigger asChild disabled={disabled || busy || !pin}>
              <button type="button" className="kit-btn ade-ls-split-caret" data-size="sm" aria-label="More link options">
                <CaretDown size={10} weight="bold" />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content className={MENU_CONTENT_CLASS} side="top" align="end" sideOffset={4} style={{ zIndex: Z_LAYERS.dialogPopover }}>
                <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={() => setNote(`Join me on ${laneName} in ${BRAND.NAME}.`)}>Copy with a note…</DropdownMenu.Item>
                <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={() => { void copyOnce(); }}>
                  Copy a one-time link ({laneShareRoleLabel(inviteRole)})
                </DropdownMenu.Item>
                {knock ? (
                  <>
                    <DropdownMenu.Separator className={MENU_SEPARATOR_CLASS} />
                    <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={() => { void reset(); }}>Reset link</DropdownMenu.Item>
                    <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={() => { void turnOff(); }}>Turn off link</DropdownMenu.Item>
                  </>
                ) : null}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>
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
    </footer>
  );
}

function GuestWakeRow({ settings, disabled, onChange }: { settings: LaneShareLaneSettings; disabled: boolean; onChange: (guestWake: boolean) => void }) {
  const hours = settings.guestWakeMinutes / 60;
  const cap = Number.isInteger(hours) ? `${hours} h` : `${settings.guestWakeMinutes} min`;
  const used = settings.usedMinutesToday > 0 ? ` ${Math.round(settings.usedMinutesToday)} min used today.` : "";
  return (
    <div className="ade-ls-wake">
      <span className="ade-ls-link-text">
        <span className="ade-ls-link-title">Guests can wake this computer</span>
        <span className="ade-ls-link-hint">
          {settings.guestWake ? `Up to ${cap} a day of awake time they start.${used}` : "Off: they can only ask you to wake it."}
        </span>
      </span>
      <SettingsToggle label="Guests can wake this computer" checked={settings.guestWake} disabled={disabled} onChange={onChange} />
    </div>
  );
}
