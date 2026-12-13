import { useCallback, useEffect, useState } from "react";
import {
  ArrowLeft,
  ArrowSquareOut,
  ArrowsClockwise,
  CircleNotch,
  CloudArrowUp,
  FolderSimple,
  Key,
  Plus,
  RocketLaunch,
  Star,
  TestTube,
  Trash,
  UsersThree,
} from "@phosphor-icons/react";
import {
  APP_STORE_CONNECT_OFF_HERE,
  appStoreConnectSummary,
  normalizeAppStoreConnectProjectKey,
  type AppStoreConnectStatus,
  type AppStoreConnectTeamSummary,
  type AppleIdSignInSnapshot,
} from "../../../shared/appStoreConnect";
import { DEFAULT_WHERE_SCOPE, formatWhereLabel, type WhereScope } from "../../../shared/whereScope";
import { relativeWhen } from "../../lib/format";
import { openExternalUrl } from "../../lib/openExternal";
import { showToast } from "../app/toast/toastStore";
import { Banner } from "../ui/notice";
import { confirmDialog } from "../ui/dialog";
import {
  IntegrationCard,
  IntegrationDangerZone,
  IntegrationDetails,
  IntegrationHero,
  IntegrationPage,
  type IntegrationFact,
  type IntegrationTone,
} from "./integrations/IntegrationChrome";
import { AppleIdSignInFlow, type ManualP8Prefill } from "./integrations/AppleIdSignInFlow";
import { AppStoreConnectP8Form } from "./integrations/AppStoreConnectP8Form";
import { AppStoreConnectHome } from "./integrations/AppStoreConnectHome";
import { WhereScopePicker } from "./integrations/WhereScopePicker";
import { useIntegrationScopes } from "./integrations/useIntegrationScopes";
import { settingsErrorMessage, useSettingsAction } from "./useSettingsAction";
import "./IntegrationsSettings.css";
import "./integrations/appStoreConnectHome.css";
import { BRAND } from "../../../shared/brand";

/**
 * Settings › Integrations › App Store Connect.
 *
 * Not connected: a calm sign-in (Sign in → Verify → Choose team → Done), with
 * a `.p8` key as a quiet alternative. Connected: a home for the team (its
 * apps and where each one stands, recent activity, things to ask an agent),
 * the teams (add one without signing in again while Apple's sign-in is
 * still fresh), "Connection details" folded away, and Disconnect apart at
 * the bottom.
 */

const ASC_HOME_URL = "https://appstoreconnect.apple.com/apps";

function shortIssuer(issuerId: string | null): string {
  if (!issuerId) return "—";
  return issuerId.length > 13 ? `${issuerId.slice(0, 8)}…${issuerId.slice(-4)}` : issuerId;
}

function teamDisplayTitle(team: Pick<AppStoreConnectTeamSummary, "teamName" | "keyName" | "keyId">): string {
  return team.teamName?.trim() || team.keyName?.trim() || `Key ${team.keyId}`;
}

function heroStatus(status: AppStoreConnectStatus | null, loading: boolean): { tone: IntegrationTone; label: string } {
  if (!status) return loading ? { tone: "checking", label: "Checking…" } : { tone: "neutral", label: "Couldn't check" };
  const summary = appStoreConnectSummary(status);
  return { tone: status.offHere ? "off" : summary.tone, label: status.connected ? "Connected" : summary.label };
}

export function AppStoreConnectSection() {
  const api = window.ade.appStoreConnect;
  const scopes = useIntegrationScopes();
  const action = useSettingsAction();
  const [status, setStatus] = useState<AppStoreConnectStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [addingTeam, setAddingTeam] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [pendingCancels, setPendingCancels] = useState(0);
  const [manualOpen, setManualOpen] = useState(false);
  const [p8Prefill, setP8Prefill] = useState<ManualP8Prefill | null>(null);
  /** A finished Apple sign-in that can still add a team, read when "Add a team" opens. */
  const [warm, setWarm] = useState<AppleIdSignInSnapshot | null | "checking">(null);

  const canAppleId = Boolean(api?.appleIdStart);

  const load = useCallback(async () => {
    if (!api) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      setStatus(await api.getStatus());
      setLoadError(null);
    } catch (error) {
      setLoadError(settingsErrorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const closeAddTeam = () => {
    setAddingTeam(false);
    setManualOpen(false);
    setP8Prefill(null);
    setWarm(null);
  };

  const run = async (
    key: "connect" | "verify" | "disconnect" | "where" | "team",
    call: () => Promise<AppStoreConnectStatus>,
    done?: string,
  ) => {
    if (action.busy) return;
    const next = await action.run(key, call);
    if (!next) return;
    setStatus(next);
    if (key === "connect") closeAddTeam();
    if (done) showToast({ tone: "success", title: done });
  };

  const openAddTeam = () => {
    setAddingTeam(true);
    setManualOpen(!canAppleId);
    setWarm(api?.appleIdWarmSession ? "checking" : null);
    void api?.appleIdWarmSession?.().then(
      (snapshot) => setWarm(snapshot ?? null),
      () => setWarm(null),
    );
  };

  if (!api) {
    return (
      <IntegrationPage id="appstore">
        <IntegrationHero
          id="appstore"
          status={{ tone: "neutral", label: "Not available here" }}
          accountNote={`Open ${BRAND.NAME} on a computer to connect App Store Connect.`}
        />
      </IntegrationPage>
    );
  }

  const busy = action.busy;
  const connected = status?.connected === true;
  const offHere = status?.offHere === true;
  const onAccount = status?.storage === "account";
  const where: WhereScope = status?.where ?? DEFAULT_WHERE_SCOPE;
  const teams = status?.teams ?? [];
  const multiTeam = teams.length > 1;
  const currentProject = scopes.currentProject;
  const currentProjectKeys = currentProject
    ? [...new Set([currentProject.key, ...(currentProject.aliases ?? []), ...scopes.currentProjectKeys])]
    : scopes.currentProjectKeys;
  const normalizedProjectTeams = new Map<string, string>();
  for (const [key, teamId] of Object.entries(status?.projectTeams ?? {})) {
    const normalized = normalizeAppStoreConnectProjectKey(key);
    if (normalized && teamId) normalizedProjectTeams.set(normalized, teamId);
  }
  const boundTeamId = currentProjectKeys
    .map((key) => status?.projectTeams?.[key] ?? normalizedProjectTeams.get(normalizeAppStoreConnectProjectKey(key)) ?? "")
    .find(Boolean) ?? "";
  const pendingKeys = status?.pendingKeys ?? [];

  const defaultTeam = teams.find((team) => team.isDefault) ?? teams[0];
  const activeTeam = boundTeamId ? teams.find((team) => team.id === boundTeamId) : defaultTeam;
  const accountName = status?.teamName?.trim() || status?.keyName?.trim() || "App Store Connect";
  const activeName = activeTeam ? teamDisplayTitle(activeTeam) : boundTeamId ? "Team unavailable" : accountName;
  const connectedIssuerIds = teams.map((team) => team.issuerId);
  const verifiedAt = activeTeam?.verifiedAt ?? status?.verifiedAt ?? null;
  const warmSnapshot = warm && warm !== "checking" ? warm : null;
  const warmHasTeamLeft = Boolean(warmSnapshot?.teams?.some((team) => !connectedIssuerIds.some((id) => id.toLowerCase() === team.publicProviderId.toLowerCase())));

  const signInFlow = (options: { resume?: AppleIdSignInSnapshot | null }) => (
    <AppleIdSignInFlow
      variant="settings"
      resume={options.resume}
      connectedIssuerIds={connectedIssuerIds}
      onSigningInChange={setSigningIn}
      onCancelStarted={(promise) => {
        setPendingCancels((count) => count + 1);
        void promise.finally(() => setPendingCancels((count) => count - 1));
      }}
      disabled={busy != null || pendingCancels > 0}
      onConnected={(nextStatus) => {
        setStatus(nextStatus);
        closeAddTeam();
        showToast({ tone: "success", title: addingTeam ? "Team added." : "App Store Connect connected." });
      }}
      onSwitchToManual={(prefill) => {
        if (prefill) setP8Prefill(prefill);
        setManualOpen(true);
      }}
    />
  );

  const p8Form = (
    <div className="ade-asc-settings-stack">
      <AppStoreConnectP8Form
        variant="settings"
        busy={busy === "connect" || pendingCancels > 0}
        submitLabel={addingTeam ? "Verify and add team" : "Verify and connect"}
        prefill={p8Prefill}
        showTeamName={addingTeam || multiTeam}
        onSubmit={(args) => void run(
          "connect",
          () => api.connect({ ...args, addTeam: addingTeam }),
          addingTeam ? "Team added to App Store Connect." : "App Store Connect connected.",
        )}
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

  const detailRows: IntegrationFact[] = connected && status ? [
    { label: "Team", value: activeName },
    { label: "Key ID", value: activeTeam?.keyId ?? status.keyId ?? "—", mono: true },
    { label: "Issuer ID", value: shortIssuer(activeTeam?.issuerId ?? status.issuerId), mono: true, title: activeTeam?.issuerId ?? status.issuerId ?? undefined },
    { label: "Last checked with Apple", value: verifiedAt ? relativeWhen(verifiedAt) : "Not yet" },
    onAccount
      ? { label: "Computers", value: formatWhereLabel(where, scopes.machines) }
      : { label: "Saved", value: "This computer only", tone: "warn", title: status.storageNote ?? undefined },
  ] : [];
  const computersPicker = (onAccount || offHere) && status?.canChooseComputers ? (
    <div className="ade-asc-computers">
      <div className="ade-asc-computers-head">
        <b>Which computers can use it</b>
        {busy === "where" ? <CircleNotch size={13} className="motion-safe:animate-spin" /> : null}
      </div>
      <WhereScopePicker
        value={where}
        machines={scopes.machines}
        loading={scopes.machinesLoading}
        error={scopes.machinesError}
        onRetry={scopes.retryMachines}
        disabled={busy != null}
        onChange={(next) => void run("where", () => api.setWhere(next.mode === "everywhere" ? null : next))}
      />
    </div>
  ) : null;

  const projectTeamPicker = multiTeam && currentProject ? (
    <label className="ade-asch-project-bind">
      <span><FolderSimple size={14} weight="bold" aria-hidden /> {currentProject.name} uses</span>
      <select
        className="ade-asc-project-select"
        aria-label={`App Store Connect team for ${currentProject.name}`}
        value={boundTeamId}
        disabled={busy != null}
        data-testid="asc-project-team-select"
        onChange={(event) => {
          const nextTeamId = event.target.value || null;
          void run(
            "team",
            () => api.setProjectTeam({ projectKey: currentProject.key, projectAliases: currentProjectKeys, teamId: nextTeamId }),
            nextTeamId ? `Updated team for ${currentProject.name}.` : `${currentProject.name} now uses the default team.`,
          );
        }}
      >
        <option value="">Default ({defaultTeam ? teamDisplayTitle(defaultTeam) : accountName})</option>
        {teams.map((team) => (
          <option key={team.id} value={team.id}>{teamDisplayTitle(team)}</option>
        ))}
      </select>
    </label>
  ) : null;

  return (
    <IntegrationPage id="appstore">
      <IntegrationHero
        id="appstore"
        anchor={connected ? "appstore-connection" : undefined}
        status={heroStatus(status, loading)}
        account={connected && status ? {
          avatar: <Key size={16} weight="bold" />,
          title: activeName,
          detail: [
            multiTeam ? `${teams.length} teams` : null,
            typeof status.appsCount === "number" && !multiTeam ? `${status.appsCount} ${status.appsCount === 1 ? "app" : "apps"}` : null,
            verifiedAt ? `Checked with Apple ${relativeWhen(verifiedAt)}` : "Not checked yet",
          ].filter(Boolean).join(" · "),
        } : null}
        accountNote={offHere ? APP_STORE_CONNECT_OFF_HERE : undefined}
        actions={connected ? (
          <>
            {projectTeamPicker}
            <button
              type="button"
              className="ade-modern-btn"
              disabled={busy != null || (Boolean(boundTeamId) && !activeTeam)}
              onClick={() => void run("verify", () => api.verify(activeTeam ? { teamId: activeTeam.id } : undefined), "Apple accepted the key.")}
            >
              {busy === "verify" ? <CircleNotch size={13} className="motion-safe:animate-spin" /> : <ArrowsClockwise size={13} />}
              {busy === "verify" ? "Checking…" : "Check connection"}
            </button>
            <button type="button" className="ade-modern-btn" onClick={() => openExternalUrl(ASC_HOME_URL)}>
              <ArrowSquareOut size={13} /> Open App Store Connect
            </button>
          </>
        ) : null}
      />

      {loadError ? (
        <Banner
          layout="inline"
          model={{
            id: "appstore-load-error",
            tone: "error",
            title: "Couldn't read App Store Connect status",
            detail: loadError,
            actions: [{ label: "Try again", onClick: () => { void load(); } }],
          }}
        />
      ) : null}
      {action.error ? (
        <Banner layout="inline" model={{ id: "appstore-action-error", tone: "error", title: "App Store Connect", detail: action.error }} />
      ) : null}
      {status?.storageNote ? (
        <Banner layout="inline" model={{ id: "appstore-storage", tone: "neutral", title: "Saved on this computer only", detail: status.storageNote }} />
      ) : null}
      {pendingKeys.map((pending) => (
        <Banner
          key={pending.keyId}
          layout="inline"
          model={{
            id: `appstore-pending-${pending.keyId}`,
            tone: "warning",
            title: `Apple key ${pending.keyId} is waiting to be saved`,
            detail: "Apple made this key, but saving it didn't finish. It's kept encrypted on this computer.",
            actions: [{
              label: "Verify and save",
              onClick: () => {
                void run(
                  "connect",
                  () => api.connect({ pendingKeyId: pending.keyId, addTeam: connected }),
                  `Saved App Store Connect key ${pending.keyId}.`,
                );
              },
            }],
          }}
        />
      ))}

      {status && !connected && !offHere ? (
        <IntegrationCard
          anchor="appstore-connection"
          icon={<Key size={15} />}
          title="Connect App Store Connect"
          hint={canAppleId
            ? `Sign in with your Apple ID and pick your team. ${BRAND.NAME} makes a key so agents can upload builds and ship releases.`
            : "Sign in with Apple ID on your computer, or use a team key here: in App Store Connect, open Users and Access → Integrations → Team Keys, make an Admin key and download the .p8 file."}
          actions={loading ? <CircleNotch size={14} className="motion-safe:animate-spin" /> : null}
          tone="focus"
        >
          {canAppleId && !manualOpen ? signInFlow({}) : p8Form}
        </IntegrationCard>
      ) : null}

      {status && !connected && !offHere ? (
        <ul className="ade-asc-benefits" aria-label="What agents can do once connected">
          <li>
            <CloudArrowUp size={18} aria-hidden />
            <b>Upload builds</b>
            <span>Agents archive your app and send it to App Store Connect.</span>
          </li>
          <li>
            <TestTube size={18} aria-hidden />
            <b>Ship to TestFlight</b>
            <span>New builds reach your testers without opening Xcode.</span>
          </li>
          <li>
            <RocketLaunch size={18} aria-hidden />
            <b>Release to the App Store</b>
            <span>Listing, screenshots and App Review, start to finish.</span>
          </li>
        </ul>
      ) : null}

      {connected ? (
        <>
          <AppStoreConnectHome teamId={activeTeam?.id ?? null} teamName={activeTeam ? teamDisplayTitle(activeTeam) : null} />

          <IntegrationCard
            anchor="appstore-teams"
            span="full"
            icon={<UsersThree size={15} />}
            title={multiTeam ? "Apple Developer teams" : "Apple Developer team"}
            hint={multiTeam ? "Agents use the default team unless a project picks another." : "Agents act for this team. Add another if you publish under more than one."}
            actions={addingTeam ? null : (
              <button type="button" className="ade-modern-btn" data-size="sm" disabled={busy != null} onClick={openAddTeam}>
                <Plus size={12} /> Add a team
              </button>
            )}
          >
            <div className="ade-asch-teams">
              {teams.map((team) => (
                <div key={team.id} className="ade-asch-team">
                  <span className="ade-asch-team-avatar" aria-hidden>{teamDisplayTitle(team).charAt(0).toUpperCase()}</span>
                  <div className="ade-asch-team-text">
                    <b>
                      <span>{teamDisplayTitle(team)}</span>
                      {team.isDefault && multiTeam ? <span className="ade-asch-default">Default</span> : null}
                    </b>
                    <small>
                      {team.verifiedAt ? `Checked with Apple ${relativeWhen(team.verifiedAt)}` : "Not checked yet"}
                    </small>
                  </div>
                  <div className="ade-asch-team-actions">
                    {multiTeam ? (
                      <>
                        <button
                          type="button"
                          className="ade-modern-btn"
                          data-size="sm"
                          data-variant="ghost"
                          disabled={busy != null}
                          title="Check this team's key with Apple"
                          onClick={() => void run("verify", () => api.verify({ teamId: team.id }), `Apple accepted ${teamDisplayTitle(team)}.`)}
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
                            onClick={() => void run("team", () => api.setDefaultTeam(team.id), `${teamDisplayTitle(team)} is now the default team.`)}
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
                          aria-label={`Remove ${teamDisplayTitle(team)}`}
                          title={`Remove ${teamDisplayTitle(team)}`}
                          onClick={() => {
                            void (async () => {
                              const ok = await confirmDialog({
                                title: `Remove ${teamDisplayTitle(team)}?`,
                                message: "Agents stop using this team. Projects that picked it use your default team instead.",
                                confirmLabel: "Remove",
                                destructive: true,
                              });
                              if (ok) await run("team", () => api.removeTeam(team.id), `Removed ${teamDisplayTitle(team)}.`);
                            })();
                          }}
                        >
                          <Trash size={13} />
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>


            {addingTeam ? (
              <div className="ade-asch-add-team">
                <div className="ade-asch-add-team-head">
                  <div>
                    <b>Add a team</b>
                    <span>
                      {manualOpen
                        ? "Connect another team with its .p8 key."
                        : warm === "checking"
                          ? "Checking your Apple sign-in…"
                          : warmHasTeamLeft
                            ? "You're still signed in to Apple, so just pick the team."
                            : "Apple ends each sign-in after 15 minutes, so sign in once more to pick another team."}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="ade-modern-btn"
                    data-size="sm"
                    data-variant="ghost"
                    disabled={busy === "connect"}
                    onClick={closeAddTeam}
                  >
                    Cancel
                  </button>
                </div>
                {manualOpen || !canAppleId
                  ? p8Form
                  : warm === "checking"
                    ? <CircleNotch size={16} className="motion-safe:animate-spin" />
                    : signInFlow({ resume: warmHasTeamLeft ? warmSnapshot : null })}
              </div>
            ) : null}
          </IntegrationCard>

          <IntegrationDetails anchor="appstore-details" rows={detailRows} summary={activeTeam?.keyId ? `Key ${activeTeam.keyId}` : undefined}>
            {computersPicker}
          </IntegrationDetails>

          <IntegrationDangerZone
            title={multiTeam ? "Disconnect all teams" : "Disconnect App Store Connect"}
            detail={`Agents stop uploading and releasing for you. The key stays in App Store Connect until you revoke it there.`}
            actionLabel="Disconnect"
            busy={busy === "disconnect"}
            disabled={busy != null}
            confirm={{
              title: multiTeam ? "Disconnect all teams?" : "Disconnect App Store Connect?",
              message: multiTeam
                ? `This removes every App Store Connect team from your ${BRAND.NAME} account.`
                : `This removes your App Store Connect key from your ${BRAND.NAME} account.`,
            }}
            onConfirm={() => run("disconnect", () => api.disconnect(), "App Store Connect disconnected.")}
          />
        </>
      ) : null}

      {offHere && computersPicker ? (
        <IntegrationCard anchor="appstore-computers" icon={<Key size={15} />} title="Turn it on for this computer" hint="Your account has App Store Connect, but this computer isn't on its list.">
          {computersPicker}
        </IntegrationCard>
      ) : null}
    </IntegrationPage>
  );
}
