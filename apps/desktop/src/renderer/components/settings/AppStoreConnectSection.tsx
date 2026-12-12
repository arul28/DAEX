import { useCallback, useEffect, useState } from "react";
import {
  ArrowsClockwise,
  CaretDown,
  CaretRight,
  CircleNotch,
  FolderSimple,
  Key,
  LinkBreak,
  Plus,
  ShieldCheck,
  Star,
  Trash,
  UsersThree,
} from "@phosphor-icons/react";
import {
  APP_STORE_CONNECT_OFF_HERE,
  appStoreConnectSummary,
  normalizeAppStoreConnectProjectKey,
  type AppStoreConnectStatus,
  type AppStoreConnectTeamSummary,
} from "../../../shared/appStoreConnect";
import { DEFAULT_WHERE_SCOPE, formatWhereLabel, type WhereScope } from "../../../shared/whereScope";
import { relativeTimeCompact } from "../../lib/format";
import { showToast } from "../app/toast/toastStore";
import { Banner } from "../ui/notice";
import { confirmDialog } from "../ui/dialog";
import {
  IntegrationCard,
  IntegrationColumns,
  IntegrationHero,
  IntegrationPage,
  type IntegrationFact,
  type IntegrationTone,
} from "./integrations/IntegrationChrome";
import { AppleIdSignInFlow, type ManualP8Prefill } from "./integrations/AppleIdSignInFlow";
import { AppStoreConnectP8Form } from "./integrations/AppStoreConnectP8Form";
import { WhereScopePicker } from "./integrations/WhereScopePicker";
import { useIntegrationScopes } from "./integrations/useIntegrationScopes";
import { settingsErrorMessage, useSettingsAction } from "./useSettingsAction";
import "./IntegrationsSettings.css";
import { BRAND } from "../../../shared/brand";

/**
 * Settings › Integrations › App Store Connect.
 *
 * Leads with 1-click Sign in with Apple ID; collapses manual `.p8` key setup
 * cleanly underneath. Single-team users see zero team-switcher clutter;
 * multi-team users get a crisp team list + per-project team binding.
 */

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
  const [managing, setManaging] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [pendingCancels, setPendingCancels] = useState(0);
  const [manualOpen, setManualOpen] = useState(false);
  const [p8Prefill, setP8Prefill] = useState<ManualP8Prefill | null>(null);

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

  const run = async (
    key: "connect" | "verify" | "disconnect" | "where" | "team",
    call: () => Promise<AppStoreConnectStatus>,
    done?: string,
  ) => {
    if (action.busy) return;
    const next = await action.run(key, call);
    if (!next) return;
    setStatus(next);
    if (key === "connect") {
      setAddingTeam(false);
      setManualOpen(false);
      setP8Prefill(null);
    }
    if (done) showToast({ tone: "success", title: done });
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

  const defaultTeam = teams.find((team) => team.isDefault);
  const activeTeam = boundTeamId ? teams.find((team) => team.id === boundTeamId) : defaultTeam;
  const accountName = status?.teamName?.trim() || status?.keyName?.trim() || "App Store Connect";
  const activeName = activeTeam ? teamDisplayTitle(activeTeam) : boundTeamId ? "Team unavailable" : accountName;
  const disconnectTitle = multiTeam ? "Disconnect all teams" : "Disconnect";
  const facts: IntegrationFact[] = managing && connected && status ? [
    { label: "Key ID", value: activeTeam?.keyId ?? status.keyId ?? "—", mono: true },
    { label: "Issuer", value: shortIssuer(activeTeam?.issuerId ?? status.issuerId), mono: true, title: activeTeam?.issuerId ?? status.issuerId ?? undefined },
    onAccount
      ? { label: "Computers", value: formatWhereLabel(where, scopes.machines) }
      : { label: "Saved", value: "This computer only", tone: "warn", title: status.storageNote ?? undefined },
  ] : [];

  const showOnboardingCard = Boolean((status && !connected && !offHere) || addingTeam);

  return (
    <IntegrationPage id="appstore">
      <IntegrationHero
        id="appstore"
        anchor={connected ? "appstore-connection" : undefined}
        status={heroStatus(status, loading)}
        account={connected && status ? {
          avatar: <Key size={16} weight="bold" />,
          title: multiTeam && currentProject ? currentProject.name + " uses " + activeName : "Connected to " + activeName,
          detail: multiTeam
            ? "Account default · " + (defaultTeam ? teamDisplayTitle(defaultTeam) : accountName)
            : [
                typeof status.appsCount === "number" ? status.appsCount + (status.appsCount === 1 ? " app" : " apps") : null,
                status.verifiedAt ? "Verified " + relativeTimeCompact(status.verifiedAt) : "Not yet verified",
              ].filter(Boolean).join(" · "),
        } : null}
        accountNote={offHere ? APP_STORE_CONNECT_OFF_HERE : undefined}
        actions={connected ? (
          <>
            <button
              type="button"
              className="ade-modern-btn"
              data-size="sm"
              disabled={busy != null || (Boolean(boundTeamId) && !activeTeam)}
              onClick={() => void run("verify", () => api.verify(activeTeam ? { teamId: activeTeam.id } : undefined), "Apple accepted the key.")}
            >
              {busy === "verify" ? <CircleNotch size={12} className="motion-safe:animate-spin" /> : <ArrowsClockwise size={12} />}
              {busy === "verify" ? "Verifying…" : "Verify"}
            </button>
            <button type="button" className="ade-modern-btn" data-size="sm" data-variant="ghost"
              aria-expanded={managing} onClick={() => setManaging((open) => !open)}>
              {managing ? "Done" : "Manage connection"}
            </button>
            {managing && (
              <>
                <button
                  type="button"
                  className="ade-modern-btn"
                  data-size="sm"
                  data-variant="ghost"
                  disabled={busy != null}
                  onClick={() => {
                    setAddingTeam(true);
                    setManualOpen(!canAppleId);
                  }}
                >
                  <Plus size={12} /> Add team
                </button>
                <button
                  type="button"
                  className="ade-modern-btn"
                  data-size="sm"
                  data-variant="ghost"
                  disabled={busy != null}
                  onClick={() => {
                    void (async () => {
                      const ok = await confirmDialog({
                        title: multiTeam ? "Disconnect all teams?" : "Disconnect App Store Connect?",
                        message: multiTeam
                          ? "This removes all connected App Store Connect teams from your account."
                          : "This removes your App Store Connect key from your account.",
                        confirmLabel: disconnectTitle,
                        destructive: true,
                      });
                      if (ok) await run("disconnect", () => api.disconnect(), "App Store Connect disconnected.");
                    })();
                  }}
                >
                  <LinkBreak size={12} /> {disconnectTitle}
                </button>
              </>
            )}
          </>
        ) : null}
        facts={facts}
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
            title: `Saved Apple API key ${pending.keyId} pending finish`,
            detail: "This key was created by Apple and kept encrypted on this computer after an incomplete save.",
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

      <IntegrationColumns>
        {showOnboardingCard ? (
          <IntegrationCard
            anchor="appstore-connection"
            icon={<Key size={15} />}
            title={addingTeam ? "Add an Apple Developer team" : "Connect App Store Connect"}
            hint={canAppleId
              ? "Sign in with Apple ID, then confirm your team."
              : "Sign in with Apple ID on your computer, or use a team key here. To create one, choose Users and Access → Integrations → Team Keys, select Admin and download the .p8 file."}
            actions={addingTeam ? (
              <button
                type="button"
                className="ade-modern-btn"
                data-size="sm"
                data-variant="ghost"
                disabled={busy != null}
                onClick={() => {
                  setAddingTeam(false);
                  setManualOpen(false);
                  setP8Prefill(null);
                }}
              >
                Cancel
              </button>
            ) : loading ? <CircleNotch size={14} className="motion-safe:animate-spin" /> : null}
            tone="focus"
          >
            {(() => {
              const p8Form = (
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
              );
              return (
                <div className="ade-asc-settings-stack">
                  {canAppleId ? (
                    <>
                      {!manualOpen && <AppleIdSignInFlow
                        variant="settings"
                        onSigningInChange={setSigningIn}
                        onCancelStarted={(promise) => {
                          setPendingCancels((count) => count + 1);
                          void promise.finally(() => setPendingCancels((count) => count - 1));
                        }}
                        disabled={busy != null || pendingCancels > 0}
                        onConnected={(nextStatus) => {
                          setStatus(nextStatus);
                          setAddingTeam(false);
                          setManualOpen(false);
                          setP8Prefill(null);
                          showToast({ tone: "success", title: "App Store Connect connected." });
                        }}
                        onSwitchToManual={(prefill) => {
                          if (prefill) setP8Prefill(prefill);
                          setManualOpen(true);
                        }}
                      />}
                      <div className="ade-asc-disclosure">
                        <button
                          type="button"
                          className="ade-asc-disclosure-trigger"
                          disabled={busy != null || pendingCancels > 0}
                          aria-expanded={manualOpen}
                          data-testid="asc-settings-manual-toggle"
                          onClick={() => setManualOpen((prev) => !prev)}
                        >
                          {manualOpen ? <CaretDown size={13} weight="bold" /> : <CaretRight size={13} weight="bold" />}
                          <span>{manualOpen ? "Back to Apple ID" : signingIn ? "Cancel sign-in and use a .p8 key" : "Use an existing .p8 key"}</span>
                        </button>
                        {manualOpen ? <div className="ade-asc-disclosure-body">{p8Form}</div> : null}
                      </div>
                    </>
                  ) : p8Form}
                </div>
              );
            })()}
          </IntegrationCard>
        ) : null}

        {/* Multi-team card: strictly hidden for single-team users (zero clutter). */}
        {connected && multiTeam ? (
          <IntegrationCard
            anchor="appstore-teams"
            span="full"
            icon={<UsersThree size={15} />}
            title="Apple Developer teams"
          >
            <div className="ade-asc-teams-list">
              {currentProject ? (
                <div className="ade-asc-project-bind">
                  <span className="ade-asc-project-bind-label">
                    <FolderSimple size={14} weight="bold" />
                    <span>Team for <strong>{currentProject.name}</strong></span>
                  </span>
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
                        () => api.setProjectTeam({
                          projectKey: currentProject.key,
                          projectAliases: currentProjectKeys,
                          teamId: nextTeamId,
                        }),
                        nextTeamId ? `Updated team for ${currentProject.name}.` : `${currentProject.name} now uses the default team.`,
                      );
                    }}
                  >
                    <option value="">Account default ({teamDisplayTitle(teams.find((t) => t.isDefault) ?? teams[0]!)})</option>
                    {teams.map((team) => (
                      <option key={team.id} value={team.id}>
                        {teamDisplayTitle(team)} · {team.keyId}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}

              {managing && teams.map((team) => (
                <div key={team.id} className="ade-asc-team-row" data-default={team.isDefault ? "true" : undefined}>
                  <div className="ade-asc-team-meta">
                    <div className="ade-asc-team-title">
                      <span>{teamDisplayTitle(team)}</span>
                      {team.isDefault ? <span className="ade-asc-badge">Default</span> : null}
                    </div>
                    <div className="ade-asc-team-sub">
                      Key <code>{team.keyId}</code> · Issuer <code>{shortIssuer(team.issuerId)}</code>
                      {team.verifiedAt ? ` · Verified ${relativeTimeCompact(team.verifiedAt)}` : ""}
                    </div>
                  </div>
                  <div className="ade-asc-team-actions">
                    <button
                      type="button"
                      className="ade-modern-btn"
                      data-size="sm"
                      data-variant="ghost"
                      disabled={busy != null}
                      title="Verify this team's key with Apple"
                      onClick={() => void run("verify", () => api.verify({ teamId: team.id }), `Apple accepted ${teamDisplayTitle(team)}.`)}
                    >
                      <ArrowsClockwise size={12} /> Verify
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
                        <Star size={12} /> Set default
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="ade-modern-btn"
                      data-size="sm"
                      data-variant="ghost"
                      disabled={busy != null}
                      aria-label={`Remove ${teamDisplayTitle(team)}`}
                      onClick={() => {
                        void (async () => {
                          const ok = await confirmDialog({
                            title: `Remove ${teamDisplayTitle(team)}?`,
                            message: "Projects bound to this team will fall back to your default team.",
                            confirmLabel: "Remove",
                            destructive: true,
                          });
                          if (ok) await run("team", () => api.removeTeam(team.id), `Removed ${teamDisplayTitle(team)}.`);
                        })();
                      }}
                    >
                      <Trash size={12} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </IntegrationCard>
        ) : null}

        {((onAccount && managing) || offHere) && status?.canChooseComputers ? (
          <IntegrationCard
            anchor="appstore-computers"
            icon={<ShieldCheck size={15} />}
            title="Computers"
            hint="Choose which computers can use your App Store Connect credentials."
            actions={busy === "where" ? <CircleNotch size={14} className="motion-safe:animate-spin" /> : null}
          >
            <WhereScopePicker
              value={where}
              machines={scopes.machines}
              loading={scopes.machinesLoading}
              error={scopes.machinesError}
              onRetry={scopes.retryMachines}
              disabled={busy != null}
              onChange={(next) => void run("where", () => api.setWhere(next.mode === "everywhere" ? null : next))}
            />
          </IntegrationCard>
        ) : null}
      </IntegrationColumns>
    </IntegrationPage>
  );
}
