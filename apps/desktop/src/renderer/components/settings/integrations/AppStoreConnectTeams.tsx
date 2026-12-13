import { useRef, useState } from "react";
import { ArrowLeft, ArrowsClockwise, CircleNotch, Plus, Star, Trash, UsersThree } from "@phosphor-icons/react";
import {
  appleIdTeamsLeft,
  type AppStoreConnectStatus,
  type AppStoreConnectTeamSummary,
  type AppleIdSignInSnapshot,
} from "../../../../shared/appStoreConnect";
import { relativeWhen } from "../../../lib/format";
import { confirmDialog } from "../../ui/dialog";
import { AppleIdSignInFlow, type ManualP8Prefill } from "./AppleIdSignInFlow";
import { AppStoreConnectP8Form } from "./AppStoreConnectP8Form";
import { IntegrationCard } from "./IntegrationChrome";
import "../IntegrationsSettings.css";

/**
 * Settings › App Store Connect: connecting a team (Apple ID sign-in, or a
 * `.p8` key as the quiet alternative) and the Teams card (default team,
 * check, remove, and "Add a team" inline, with no second Apple sign-in while
 * the last one is still fresh).
 */

type AppStoreConnectApi = NonNullable<Window["ade"]["appStoreConnect"]>;

/** The page's write runner: one change at a time, a toast when it worked, the new status (or null). */
export type AppStoreConnectRun = (
  key: "connect" | "verify" | "disconnect" | "where" | "team",
  call: () => Promise<AppStoreConnectStatus>,
  done?: string,
) => Promise<AppStoreConnectStatus | null>;

export function teamDisplayTitle(team: Pick<AppStoreConnectTeamSummary, "teamName" | "keyName" | "keyId">): string {
  return team.teamName?.trim() || team.keyName?.trim() || `Key ${team.keyId}`;
}

/**
 * Apple ID sign-in, or a `.p8` key, for the first team or another one.
 * `resume` opens on the team step of a sign-in that is still fresh.
 */
export function AppStoreConnectConnectFlow({
  api,
  addTeam,
  multiTeam,
  connectedIssuerIds,
  resume,
  busy,
  run,
  onConnected,
  onKeySaved,
  onModeChange,
}: {
  api: AppStoreConnectApi;
  addTeam: boolean;
  multiTeam: boolean;
  connectedIssuerIds: readonly string[];
  resume?: AppleIdSignInSnapshot | null;
  busy: string | null;
  run: AppStoreConnectRun;
  /** Apple ID sign-in connected a team (the page shows the status and a toast). */
  onConnected: (status: AppStoreConnectStatus) => void;
  /** A `.p8` key was saved (`run` already showed the status and the toast). */
  onKeySaved?: () => void;
  /** The person switched between Apple ID sign-in and a `.p8` key. */
  onModeChange?: (mode: "appleId" | "key") => void;
}) {
  const canAppleId = Boolean(api.appleIdStart);
  const [manualOpen, setManualOpenState] = useState(!canAppleId);
  const setManualOpen = (open: boolean) => {
    setManualOpenState(open);
    onModeChange?.(open ? "key" : "appleId");
  };
  const [p8Prefill, setP8Prefill] = useState<ManualP8Prefill | null>(null);
  const [pendingCancels, setPendingCancels] = useState(0);
  const [signingIn, setSigningIn] = useState(false);

  if (!manualOpen) {
    return (
      <AppleIdSignInFlow
        variant="settings"
        resume={resume}
        connectedIssuerIds={connectedIssuerIds}
        onSigningInChange={setSigningIn}
        onCancelStarted={(promise) => {
          setPendingCancels((count) => count + 1);
          void promise.finally(() => setPendingCancels((count) => count - 1));
        }}
        disabled={busy != null || pendingCancels > 0}
        onConnected={onConnected}
        onSwitchToManual={(prefill) => {
          if (prefill) setP8Prefill(prefill);
          setManualOpen(true);
        }}
      />
    );
  }

  return (
    <div className="ade-asc-settings-stack">
      <AppStoreConnectP8Form
        variant="settings"
        busy={busy === "connect" || pendingCancels > 0}
        submitLabel={addTeam ? "Verify and add team" : "Verify and connect"}
        prefill={p8Prefill}
        showTeamName={addTeam || multiTeam}
        onSubmit={(args) => {
          void run(
            "connect",
            () => api.connect({ ...args, addTeam }),
            addTeam ? "Team added to App Store Connect." : "App Store Connect connected.",
          ).then((next) => { if (next) onKeySaved?.(); });
        }}
      />
      {canAppleId ? (
        <button
          type="button"
          className="ade-asc-link ade-asc-link-muted ade-asc-back-link"
          disabled={busy != null || pendingCancels > 0 || signingIn}
          onClick={() => { setManualOpen(false); setP8Prefill(null); }}
        >
          <ArrowLeft size={12} /> Sign in with Apple ID instead
        </button>
      ) : null}
    </div>
  );
}

type AddTeam = { warm: { state: "checking" } | { state: "ready"; snapshot: AppleIdSignInSnapshot | null } };

function TeamRow({ team, multiTeam, busy, run, api }: {
  team: AppStoreConnectTeamSummary;
  multiTeam: boolean;
  busy: string | null;
  run: AppStoreConnectRun;
  api: AppStoreConnectApi;
}) {
  const title = teamDisplayTitle(team);
  return (
    <div className="ade-asch-team">
      <span className="ade-asch-team-avatar" aria-hidden>{title.charAt(0).toUpperCase()}</span>
      <div className="ade-asch-team-text">
        <b>
          <span>{title}</span>
          {team.isDefault && multiTeam ? <span className="ade-asch-default">Default</span> : null}
        </b>
        <small>{team.verifiedAt ? `Checked with Apple ${relativeWhen(team.verifiedAt)}` : "Not checked yet"}</small>
      </div>
      {multiTeam ? (
        <div className="ade-asch-team-actions">
          <button
            type="button"
            className="ade-modern-btn"
            data-size="sm"
            data-variant="ghost"
            disabled={busy != null}
            title="Check this team's key with Apple"
            onClick={() => void run("verify", () => api.verify({ teamId: team.id }), `Apple accepted ${title}.`)}
          >
            <ArrowsClockwise size={12} /> Check
          </button>
          {!team.isDefault ? (
            <button
              type="button"
              className="ade-modern-btn"
              data-size="sm"
              data-variant="ghost"
              disabled={busy != null}
              onClick={() => void run("team", () => api.setDefaultTeam(team.id), `${title} is now the default team.`)}
            >
              <Star size={12} /> Make default
            </button>
          ) : null}
          <button
            type="button"
            className="ade-modern-btn"
            data-size="sm"
            data-variant="ghost"
            data-icon="true"
            disabled={busy != null}
            aria-label={`Remove ${title}`}
            title={`Remove ${title}`}
            onClick={() => {
              void (async () => {
                const ok = await confirmDialog({
                  title: `Remove ${title}?`,
                  message: "Agents stop using this team. Projects that picked it use your default team instead.",
                  confirmLabel: "Remove",
                  destructive: true,
                });
                if (ok) await run("team", () => api.removeTeam(team.id), `Removed ${title}.`);
              })();
            }}
          >
            <Trash size={13} />
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function AppStoreConnectTeamsCard({ api, teams, busy, run, onConnected }: {
  api: AppStoreConnectApi;
  teams: readonly AppStoreConnectTeamSummary[];
  busy: string | null;
  run: AppStoreConnectRun;
  onConnected: (status: AppStoreConnectStatus) => void;
}) {
  const [adding, setAdding] = useState<AddTeam | null>(null);
  const [withKey, setWithKey] = useState(false);
  // Each "Add a team" open asks once; an answer for an earlier open is dropped.
  const openToken = useRef(0);
  const multiTeam = teams.length > 1;
  const connectedIssuerIds = teams.map((team) => team.issuerId);

  const open = () => {
    const token = ++openToken.current;
    if (!api.appleIdWarmSession) {
      setAdding({ warm: { state: "ready", snapshot: null } });
      return;
    }
    setAdding({ warm: { state: "checking" } });
    const settle = (snapshot: AppleIdSignInSnapshot | null) => {
      if (token === openToken.current) setAdding({ warm: { state: "ready", snapshot } });
    };
    void api.appleIdWarmSession().then((snapshot) => settle(snapshot ?? null), () => settle(null));
  };
  const close = () => {
    openToken.current += 1;
    setAdding(null);
    setWithKey(false);
  };

  const warm = adding?.warm.state === "ready" ? adding.warm.snapshot : null;
  const resume = warm && appleIdTeamsLeft(warm.teams, [...connectedIssuerIds, ...(warm.connectedTeamIds ?? [])]).length > 0 ? warm : null;

  return (
    <IntegrationCard
      anchor="appstore-teams"
      span="full"
      icon={<UsersThree size={15} />}
      title={multiTeam ? "Apple Developer teams" : "Apple Developer team"}
      hint={multiTeam ? "Agents use the default team unless a project picks another." : "Agents act for this team. Add another if you publish under more than one."}
      actions={adding ? null : (
        <button type="button" className="ade-modern-btn" data-size="sm" disabled={busy != null} onClick={open}>
          <Plus size={12} /> Add a team
        </button>
      )}
    >
      <div className="ade-asch-teams">
        {teams.map((team) => <TeamRow key={team.id} team={team} multiTeam={multiTeam} busy={busy} run={run} api={api} />)}
      </div>

      {adding ? (
        <div className="ade-asch-add-team">
          <div className="ade-asch-add-team-head">
            <div>
              <b>Add a team</b>
              <span>
                {withKey || !api.appleIdStart
                  ? "Connect another team with its .p8 key."
                  : adding.warm.state === "checking"
                    ? "Checking your Apple sign-in…"
                    : resume
                      ? "You're still signed in to Apple, so just pick the team."
                      : "Apple ends each sign-in after a few minutes, so sign in once more to pick another team."}
              </span>
            </div>
            <button type="button" className="ade-modern-btn" data-size="sm" data-variant="ghost" disabled={busy === "connect"} onClick={close}>
              Cancel
            </button>
          </div>
          {adding.warm.state === "checking" ? (
            <CircleNotch size={16} className="motion-safe:animate-spin" />
          ) : (
            <AppStoreConnectConnectFlow
              api={api}
              addTeam
              multiTeam={multiTeam}
              connectedIssuerIds={connectedIssuerIds}
              resume={resume}
              busy={busy}
              run={run}
              onConnected={(status) => {
                close();
                onConnected(status);
              }}
              onKeySaved={close}
              onModeChange={(mode) => setWithKey(mode === "key")}
            />
          )}
        </div>
      ) : null}
    </IntegrationCard>
  );
}
