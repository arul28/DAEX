import { useCallback, useEffect, useState } from "react";
import {
  ArrowSquareOut,
  ArrowsClockwise,
  CircleNotch,
  CloudArrowUp,
  FolderSimple,
  Key,
  RocketLaunch,
  TerminalWindow,
  TestTube,
} from "@phosphor-icons/react";
import {
  APP_STORE_CONNECT_OFF_HERE,
  appStoreConnectSummary,
  normalizeAppStoreConnectProjectKey,
  type AppStoreConnectLocalWebSessionStatus,
  type AppStoreConnectStatus,
} from "../../../shared/appStoreConnect";
import { DEFAULT_WHERE_SCOPE, formatWhereLabel, type WhereScope } from "../../../shared/whereScope";
import { relativeWhen } from "../../lib/format";
import { openExternalUrl } from "../../lib/openExternal";
import { isMacRuntimeTarget } from "../../lib/platform";
import { showToast } from "../app/toast/toastStore";
import { SettingsToggle } from "./primitives/SettingsControls";
import { Banner } from "../ui/notice";
import {
  IntegrationCard,
  IntegrationDangerZone,
  IntegrationDetails,
  IntegrationHero,
  IntegrationPage,
  type IntegrationFact,
  type IntegrationTone,
} from "./integrations/IntegrationChrome";
import {
  AppStoreConnectConnectFlow,
  AppStoreConnectTeamsCard,
  teamDisplayTitle,
  type AppStoreConnectRun,
} from "./integrations/AppStoreConnectTeams";
import { AppStoreConnectHome } from "./integrations/AppStoreConnectHome";
import { WhereScopePicker } from "./integrations/WhereScopePicker";
import { useIntegrationScopes } from "./integrations/useIntegrationScopes";
import { settingsErrorMessage, useSettingsAction } from "./useSettingsAction";
import "./IntegrationsSettings.css";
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
  const [localWebSession, setLocalWebSession] = useState<AppStoreConnectLocalWebSessionStatus | null>(null);
  const [webSessionLoading, setWebSessionLoading] = useState(false);

  const canAppleId = Boolean(api?.appleIdStart);
  const hostNoun = isMacRuntimeTarget() ? "Mac" : "computer";
  const localAscTitle = `Use this ${hostNoun}'s local asc login`;

  const loadLocalWebSession = useCallback(async (fresh = false) => {
    if (!api?.getLocalWebSessionStatus) return;
    setWebSessionLoading(true);
    try {
      setLocalWebSession(await api.getLocalWebSessionStatus({ fresh }));
    } catch (error) {
      setLocalWebSession({
        state: "unknown",
        authenticated: false,
        expiresAt: null,
        lastUsed: null,
        autoSignIn: false,
        autoSignInPausedUntil: null,
        summary: `Could not check local Apple web session: ${settingsErrorMessage(error)}`,
        checkedAt: new Date().toISOString(),
      });
    } finally {
      setWebSessionLoading(false);
    }
  }, [api]);

  const load = useCallback(async () => {
    if (!api) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const next = await api.getStatus();
      setStatus(next);
      setLoadError(null);
      if (next.allowLocalAscLogin && api.getLocalWebSessionStatus) {
        void loadLocalWebSession(false);
      } else {
        setLocalWebSession(null);
      }
    } catch (error) {
      setLoadError(settingsErrorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [api, loadLocalWebSession]);

  useEffect(() => {
    void load();
  }, [load]);

  const run: AppStoreConnectRun = async (key, call, done) => {
    if (action.busy) return null;
    const next = await action.run(key, call);
    if (!next) return null;
    setStatus(next);
    if (done) showToast({ tone: "success", title: done });
    return next;
  };
  const connectedBySignIn = (added: boolean) => (next: AppStoreConnectStatus) => {
    setStatus(next);
    showToast({ tone: "success", title: added ? "Team added." : "App Store Connect connected." });
  };
  const toggleLocalAscLogin = async (enabled: boolean) => {
    if (!api?.setAllowLocalAscLogin || action.busy) return;
    const next = await action.run("local-login", () => api.setAllowLocalAscLogin!(enabled));
    if (!next) return;
    setStatus(next);
    showToast({
      tone: "success",
      title: enabled ? `Enabled local asc login on this ${hostNoun}.` : `Turned off local asc login on this ${hostNoun}.`,
    });
    if (next.allowLocalAscLogin) void loadLocalWebSession(true);
    else setLocalWebSession(null);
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
  const allowLocalAscLogin = status?.allowLocalAscLogin === true;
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
  const verifiedAt = activeTeam?.verifiedAt ?? status?.verifiedAt ?? null;

  const detailRows: IntegrationFact[] = connected && status ? [
    { label: "Team", value: activeName },
    { label: "Key ID", value: activeTeam?.keyId ?? status.keyId ?? "—", mono: true },
    { label: "Issuer ID", value: shortIssuer(activeTeam?.issuerId ?? status.issuerId), mono: true, title: activeTeam?.issuerId ?? status.issuerId ?? undefined },
    { label: "Last checked with Apple", value: verifiedAt ? relativeWhen(verifiedAt) : "Not yet" },
    onAccount
      ? { label: "Computers", value: formatWhereLabel(where, scopes.machines) }
      : { label: "Saved", value: "This computer only", tone: "warn", title: status.storageNote ?? undefined },
    {
      label: "Portal",
      value: (
        <button type="button" className="ade-modern-btn" data-variant="link" onClick={() => openExternalUrl(ASC_HOME_URL)}>
          Open App Store Connect <ArrowSquareOut size={12} />
        </button>
      ),
    },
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
      <span title={currentProject.name}><FolderSimple size={14} weight="bold" aria-hidden /> This project uses</span>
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

  const webSessionTone = localWebSession?.state === "authenticated"
    ? "ok"
    : localWebSession?.state === "expiring_soon"
      ? "warn"
      : localWebSession?.state === "expired"
        ? "crit"
        : "neutral";
  const webSessionBadge = webSessionLoading && !localWebSession
    ? "Checking…"
    : localWebSession?.state === "authenticated"
      ? "Active"
      : localWebSession?.state === "expiring_soon"
        ? "Expiring soon"
        : localWebSession?.state === "expired"
          ? "Needs re-login"
          : localWebSession?.state === "not_signed_in"
            ? "Not signed in"
            : "Unknown";

  const localAscLoginCard = status && !offHere && api.setAllowLocalAscLogin ? (
    <IntegrationCard
      anchor="appstore-local-asc"
      icon={<TerminalWindow size={15} />}
      title={localAscTitle}
      hint={`Default is off (strict isolation with ASC_BYPASS_KEYCHAIN=1). Only you can change this setting on this ${hostNoun}.`}
      actions={(
        <span data-testid="asc-local-login-toggle">
          <SettingsToggle
            checked={allowLocalAscLogin}
            disabled={busy != null}
            label={localAscTitle}
            onChange={(next) => { void toggleLocalAscLogin(next); }}
          />
        </span>
      )}
    >
      <p className="ade-asc-local-copy">
        {allowLocalAscLogin
          ? `Allowed on this ${hostNoun}: daex asc can use local asc profiles, OS Keychain credentials, and Apple Account web sessions (including daex asc web … even without a ${BRAND.NAME} .p8 key).`
          : `Turn this on if you already signed in to asc on this ${hostNoun} and want daex asc (including daex asc web …) to reuse your local Keychain and web session.`}
      </p>
      {allowLocalAscLogin ? (
        <div className="ade-asc-web-session" data-testid="asc-local-web-session">
          <div className="ade-asc-web-session-head">
            <span className="ade-asc-web-session-title">
              <b>Apple web session</b>
              <span className="ade-asc-web-pill" data-tone={webSessionTone}>{webSessionBadge}</span>
            </span>
            {api.getLocalWebSessionStatus ? (
              <button
                type="button"
                className="ade-modern-btn"
                data-size="sm"
                data-variant="ghost"
                disabled={webSessionLoading}
                onClick={() => { void loadLocalWebSession(true); }}
              >
                <ArrowsClockwise size={12} className={webSessionLoading ? "motion-safe:animate-spin" : undefined} />
                {webSessionLoading ? "Checking…" : "Check status"}
              </button>
            ) : null}
          </div>
          <p className="ade-asc-web-session-detail">
            {localWebSession?.summary ?? (webSessionLoading ? "Checking local asc web session…" : "Run `daex asc web auth login` in your terminal to cache an Apple web session for `daex asc web …`.")}
          </p>
        </div>
      ) : null}
    </IntegrationCard>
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
          <AppStoreConnectConnectFlow
            api={api}
            addTeam={false}
            multiTeam={multiTeam}
            connectedIssuerIds={[]}
            busy={busy}
            run={run}
            onConnected={connectedBySignIn(false)}
          />
        </IntegrationCard>
      ) : null}

      {!connected ? localAscLoginCard : null}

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

          <AppStoreConnectTeamsCard api={api} teams={teams} busy={busy} run={run} onConnected={connectedBySignIn(true)} />

          {localAscLoginCard}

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
            onConfirm={async () => { await run("disconnect", () => api.disconnect(), "App Store Connect disconnected."); }}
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
