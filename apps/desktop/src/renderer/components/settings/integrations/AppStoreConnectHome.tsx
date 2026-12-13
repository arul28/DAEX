import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  ArrowSquareOut,
  ArrowsClockwise,
  ChatCircleText,
  ClockCounterClockwise,
  CloudArrowUp,
  Copy,
  Package,
  PaperPlaneTilt,
  RocketLaunch,
  Storefront,
  TestTube,
  WarningCircle,
} from "@phosphor-icons/react";
import type {
  AppStoreConnectActivityEntry,
  AppStoreConnectActivityKind,
  AppStoreConnectApp,
  AppStoreConnectAppStatus,
  AppStoreConnectAppsResult,
} from "../../../../shared/appStoreConnectOverview";
import { BRAND } from "../../../../shared/brand";
import { relativeWhen } from "../../../lib/format";
import { openExternalUrl } from "../../../lib/openExternal";
import { showToast } from "../../app/toast/toastStore";
import { useGoTo } from "../../onboarding/spotlight/useGoTo";
import { settingsErrorMessage } from "../useSettingsAction";
import { IntegrationCard, IntegrationSection } from "./IntegrationChrome";
import "./appStoreConnectHome.css";

/**
 * The App Store Connect home, shown once a team is connected: the team's
 * apps as cards (where each one stands with Apple, and the next step in
 * plain words), what DAEX agents shipped through the connection, and a few
 * things to ask an agent.
 *
 * The list loads first (one read), then each card fills in on its own, so
 * nothing waits on the slowest app. Both stay cached for the session, so
 * coming back to the page shows the last answer at once while it refreshes.
 */

type AppLoad =
  | { state: "loading" }
  | { state: "ok"; status: AppStoreConnectAppStatus }
  | { state: "error"; message: string };

type Overview = {
  apps: AppStoreConnectAppsResult | null;
  appsError: string | null;
  loadingApps: boolean;
  statuses: Record<string, AppLoad>;
  activity: AppStoreConnectActivityEntry[];
};

/** Per team, for the life of the window: the last answer, shown at once on the next visit. */
const overviewMemory = new Map<string, Overview>();

const EMPTY: Overview = { apps: null, appsError: null, loadingApps: true, statuses: {}, activity: [] };

function useAppStoreConnectOverview(teamId: string | null, enabled: boolean) {
  const api = window.ade.appStoreConnect;
  const key = teamId ?? "default";
  const [overview, setOverview] = useState<Overview>(() => overviewMemory.get(key) ?? EMPTY);
  const generation = useRef(0);

  const update = useCallback((next: (prev: Overview) => Overview) => {
    setOverview((prev) => {
      const value = next(prev);
      overviewMemory.set(key, value);
      return value;
    });
  }, [key]);

  const load = useCallback(async (fresh: boolean) => {
    if (!api?.listApps || !enabled) return;
    const gen = ++generation.current;
    update((prev) => ({ ...prev, loadingApps: true, appsError: null }));
    void api.activity?.().then(
      (result) => { if (gen === generation.current) update((prev) => ({ ...prev, activity: result.entries })); },
      () => undefined,
    );
    let apps: AppStoreConnectAppsResult;
    try {
      apps = await api.listApps({ ...(teamId ? { teamId } : {}), ...(fresh ? { fresh: true } : {}) });
    } catch (error) {
      if (gen === generation.current) update((prev) => ({ ...prev, loadingApps: false, appsError: settingsErrorMessage(error) }));
      return;
    }
    if (gen !== generation.current) return;
    update((prev) => ({
      ...prev,
      apps,
      loadingApps: false,
      // Keep each card's last answer on screen while its fresh one loads.
      statuses: Object.fromEntries(apps.apps.map((app) => [app.id, prev.statuses[app.id]?.state === "ok" ? prev.statuses[app.id]! : { state: "loading" as const }])),
    }));
    for (const app of apps.apps) {
      if (!api.appStatus) break;
      void api.appStatus({ appId: app.id, ...(teamId ? { teamId } : {}), ...(fresh ? { fresh: true } : {}) }).then(
        (status) => {
          if (gen === generation.current) update((prev) => ({ ...prev, statuses: { ...prev.statuses, [app.id]: { state: "ok", status } } }));
        },
        (error) => {
          if (gen !== generation.current) return;
          update((prev) => ({
            ...prev,
            statuses: {
              ...prev.statuses,
              [app.id]: prev.statuses[app.id]?.state === "ok" ? prev.statuses[app.id]! : { state: "error", message: settingsErrorMessage(error) },
            },
          }));
        },
      );
    }
  }, [api, enabled, teamId, update]);

  useEffect(() => {
    setOverview(overviewMemory.get(key) ?? EMPTY);
    void load(false);
    return () => {
      generation.current += 1;
    };
  }, [key, load]);

  return { overview, refresh: () => void load(true), supported: Boolean(api?.listApps) };
}

// ── Apple's states, in plain words ──

type Tone = "ok" | "info" | "warn" | "crit" | "neutral";

function titleCase(raw: string): string {
  const words = raw.toLowerCase().split("_").join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function appStoreStateLabel(state: string | null): { label: string; tone: Tone } {
  switch (state) {
    case "READY_FOR_DISTRIBUTION":
    case "READY_FOR_SALE":
      return { label: "Live on the App Store", tone: "ok" };
    case "PENDING_APPLE_RELEASE":
    case "PROCESSING_FOR_DISTRIBUTION":
      return { label: "Approved, going live", tone: "ok" };
    case "PENDING_DEVELOPER_RELEASE":
      return { label: "Approved, waiting for you to release", tone: "info" };
    case "PREPARE_FOR_SUBMISSION":
      return { label: "Getting ready to submit", tone: "neutral" };
    case "READY_FOR_REVIEW":
      return { label: "Ready to submit for review", tone: "neutral" };
    case "WAITING_FOR_REVIEW":
      return { label: "Waiting for App Review", tone: "info" };
    case "IN_REVIEW":
      return { label: "In App Review", tone: "info" };
    case "REJECTED":
    case "METADATA_REJECTED":
    case "INVALID_BINARY":
      return { label: "Rejected by App Review", tone: "crit" };
    case "DEVELOPER_REJECTED":
      return { label: "Pulled from review", tone: "warn" };
    case "WAITING_FOR_EXPORT_COMPLIANCE":
      return { label: "Needs export compliance", tone: "warn" };
    case "REPLACED_WITH_NEW_VERSION":
      return { label: "Replaced by a newer version", tone: "neutral" };
    case "REMOVED_FROM_SALE":
    case "DEVELOPER_REMOVED_FROM_SALE":
      return { label: "Removed from sale", tone: "warn" };
    case null:
      return { label: "No version yet", tone: "neutral" };
    default:
      return { label: titleCase(state), tone: "neutral" };
  }
}

export function testflightStateLabel(state: string | null): { label: string; tone: Tone } {
  switch (state) {
    case "IN_BETA_TESTING":
      return { label: "Testing", tone: "ok" };
    case "READY_FOR_BETA_TESTING":
    case "READY_FOR_BETA_SUBMISSION":
      return { label: "Ready to test", tone: "info" };
    case "BETA_APPROVED":
      return { label: "Approved for testing", tone: "ok" };
    case "WAITING_FOR_BETA_REVIEW":
      return { label: "Waiting for beta review", tone: "info" };
    case "IN_BETA_REVIEW":
      return { label: "In beta review", tone: "info" };
    case "BETA_REJECTED":
      return { label: "Rejected in beta review", tone: "crit" };
    case "EXPIRED":
      return { label: "Expired", tone: "neutral" };
    case "MISSING_EXPORT_COMPLIANCE":
      return { label: "Needs export compliance", tone: "warn" };
    case "PROCESSING":
      return { label: "Processing", tone: "info" };
    case "PROCESSING_EXCEPTION":
      return { label: "Processing failed", tone: "crit" };
    case null:
      return { label: "Not in TestFlight", tone: "neutral" };
    default:
      return { label: titleCase(state), tone: "neutral" };
  }
}

function buildStateLabel(build: NonNullable<AppStoreConnectAppStatus["latestBuild"]>): { label: string; tone: Tone } {
  if (build.expired) return { label: "Expired", tone: "neutral" };
  switch (build.processingState) {
    case "VALID":
      return { label: "Ready", tone: "ok" };
    case "PROCESSING":
      return { label: "Processing", tone: "info" };
    case "FAILED":
    case "INVALID":
      return { label: "Failed", tone: "crit" };
    default:
      return { label: build.processingState ? titleCase(build.processingState) : "Uploaded", tone: "neutral" };
  }
}

function healthLabel(status: AppStoreConnectAppStatus): { label: string; tone: Tone } {
  if (status.health === "green") return { label: "All good", tone: "ok" };
  if (status.health === "red") return { label: "Needs attention", tone: "crit" };
  if (status.health === "yellow") return { label: "Next step", tone: "warn" };
  return { label: "Unknown", tone: "neutral" };
}

function versionText(version: string | null, build?: string | null): string {
  if (!version && !build) return "";
  return build ? `${version ?? "?"} (${build})` : version ?? "";
}

// ── Pieces ──

function monogramHue(name: string): number {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % 360;
}

function AppIcon({ app, iconUrl }: { app: AppStoreConnectApp; iconUrl: string | null }) {
  const [broken, setBroken] = useState(false);
  if (iconUrl && !broken) {
    return <img className="ade-asch-icon" src={iconUrl} alt="" draggable={false} loading="lazy" onError={() => setBroken(true)} />;
  }
  const hue = monogramHue(app.name);
  const letter = app.name.replace(/[^\p{L}\p{N}]/gu, "").charAt(0).toUpperCase() || "?";
  return (
    <span className="ade-asch-icon" data-monogram="true" style={{ "--asch-hue": hue } as CSSProperties} aria-hidden>
      {letter}
    </span>
  );
}

function StateRow({ icon, label, value, detail, tone }: { icon: ReactNode; label: string; value: string; detail?: string; tone: Tone }) {
  return (
    <div className="ade-asch-state">
      <span className="ade-asch-state-label">
        {icon}
        {label}
      </span>
      <span className="ade-asch-state-value">
        {detail ? <span className="ade-asch-state-detail">{detail}</span> : null}
        <span className="ade-asch-pill" data-tone={tone}>{value}</span>
      </span>
    </div>
  );
}

function AppCard({ app, load }: { app: AppStoreConnectApp; load: AppLoad | undefined }) {
  const status = load?.state === "ok" ? load.status : null;
  const health = status ? healthLabel(status) : null;
  const appStore = status ? appStoreStateLabel(status.appStore?.state ?? null) : null;
  const testflight = status ? testflightStateLabel(status.testflight?.state ?? null) : null;
  const build = status?.latestBuild ? buildStateLabel(status.latestBuild) : null;
  const ascLink = status?.links.appStoreConnect ?? `https://appstoreconnect.apple.com/apps/${app.id}`;
  return (
    <article className="ade-asch-app" data-health={status?.health ?? undefined} aria-busy={!status && load?.state !== "error"}>
      <header className="ade-asch-app-head">
        <AppIcon app={app} iconUrl={status?.iconUrl ?? null} />
        <div className="ade-asch-app-id">
          <h3 title={app.name}>{app.name}</h3>
          {app.bundleId ? <code title={app.bundleId}>{app.bundleId}</code> : null}
        </div>
        {health ? <span className="ade-asch-health" data-tone={health.tone}><i />{health.label}</span> : null}
      </header>

      {status ? (
        <div className="ade-asch-states">
          <StateRow
            icon={<Storefront size={13} />}
            label="App Store"
            detail={status.appStore?.version ?? undefined}
            value={appStore!.label}
            tone={appStore!.tone}
          />
          <StateRow
            icon={<TestTube size={13} />}
            label="TestFlight"
            detail={status.testflight && status.latestBuild ? versionText(status.latestBuild.version, status.latestBuild.buildNumber) : undefined}
            value={testflight!.label}
            tone={testflight!.tone}
          />
          <StateRow
            icon={<Package size={13} />}
            label="Latest build"
            detail={status.latestBuild?.uploadedAt ? relativeWhen(status.latestBuild.uploadedAt) : undefined}
            value={build?.label ?? "None yet"}
            tone={build?.tone ?? "neutral"}
          />
        </div>
      ) : load?.state === "error" ? (
        <p className="ade-asch-app-error">
          <WarningCircle size={13} weight="fill" aria-hidden />
          <span>Couldn't load this app's status. {load.message}</span>
        </p>
      ) : (
        <div className="ade-asch-states" aria-hidden>
          {[0, 1, 2].map((i) => (
            <div key={i} className="ade-asch-state">
              <span className="ade-asch-skeleton" style={{ width: 84 }} />
              <span className="ade-asch-skeleton" style={{ width: 120 + i * 14 }} />
            </div>
          ))}
        </div>
      )}

      {status && status.health !== "green" && (status.nextAction || status.blockers.length) ? (
        <div className="ade-asch-next" data-tone={/^waiting\b/i.test(status.nextAction ?? "") ? "info" : health?.tone}>
          <span className="ade-asch-next-label">Next</span>
          <span className="ade-asch-next-text">
            {status.nextAction ?? ""}
            {status.blockers.length ? <span className="ade-asch-blockers">{status.blockers.join(" ")}</span> : null}
          </span>
        </div>
      ) : !status && load?.state !== "error" ? (
        <div className="ade-asch-next" aria-hidden><span className="ade-asch-skeleton" style={{ width: "70%" }} /></div>
      ) : null}

      <footer className="ade-asch-app-links">
        {status ? <span className="ade-asch-checked" title="When Apple last answered for this app">Checked {relativeWhen(status.fetchedAt)}</span> : null}
        <button type="button" className="ade-asch-link" onClick={() => openExternalUrl(ascLink)}>
          App Store Connect <ArrowSquareOut size={11} />
        </button>
        {status?.links.testFlight ? (
          <button type="button" className="ade-asch-link" onClick={() => openExternalUrl(status.links.testFlight)}>
            TestFlight <ArrowSquareOut size={11} />
          </button>
        ) : null}
      </footer>
    </article>
  );
}

// ── Activity ──

type ActivityRow = {
  key: string;
  at: string;
  kind: AppStoreConnectActivityKind;
  title: string;
  appName: string | null;
  byAgent: boolean;
};

const ACTIVITY_ICON: Record<AppStoreConnectActivityKind, ReactNode> = {
  upload: <CloudArrowUp size={14} />,
  testflight: <TestTube size={14} />,
  review: <PaperPlaneTilt size={14} />,
  release: <RocketLaunch size={14} />,
  listing: <Storefront size={14} />,
};

function activityRows(apps: AppStoreConnectApp[], statuses: Record<string, AppLoad>, entries: AppStoreConnectActivityEntry[]): ActivityRow[] {
  const nameFor = (ref: string | null): string | null => {
    if (!ref) return null;
    const lower = ref.toLowerCase();
    return apps.find((app) => app.id === ref || app.bundleId?.toLowerCase() === lower || app.name.toLowerCase() === lower)?.name ?? ref;
  };
  const rows: ActivityRow[] = entries.map((entry, index) => ({
    key: `daex-${index}-${entry.at}`,
    at: entry.at,
    kind: entry.kind,
    title: entry.title,
    appName: nameFor(entry.app),
    byAgent: true,
  }));
  // What Apple shows for each app: when its latest build landed and when it
  // went to review. Skipped when an agent's own line already tells it.
  const agentSaid = (appName: string, at: string, kinds: AppStoreConnectActivityKind[]) => rows.some((row) =>
    row.byAgent && row.appName === appName && kinds.includes(row.kind) && Math.abs(Date.parse(row.at) - Date.parse(at)) < 45 * 60_000);
  for (const app of apps) {
    const load = statuses[app.id];
    if (load?.state !== "ok") continue;
    const { latestBuild, review, testflight } = load.status;
    if (latestBuild?.uploadedAt && !agentSaid(app.name, latestBuild.uploadedAt, ["upload"])) {
      rows.push({ key: `build-${app.id}`, at: latestBuild.uploadedAt, kind: "upload", title: `Build ${versionText(latestBuild.version, latestBuild.buildNumber)} uploaded`, appName: app.name, byAgent: false });
    }
    if (testflight?.submittedAt && !agentSaid(app.name, testflight.submittedAt, ["upload", "testflight"])) {
      rows.push({ key: `tf-${app.id}`, at: testflight.submittedAt, kind: "testflight", title: "Sent to TestFlight review", appName: app.name, byAgent: false });
    }
    if (review?.submittedAt && !agentSaid(app.name, review.submittedAt, ["review"])) {
      rows.push({ key: `review-${app.id}`, at: review.submittedAt, kind: "review", title: "Submitted for App Review", appName: app.name, byAgent: false });
    }
  }
  return rows
    .filter((row) => !Number.isNaN(Date.parse(row.at)))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, 6);
}

function ActivityCard({ rows, loading }: { rows: ActivityRow[]; loading: boolean }) {
  return (
    <IntegrationCard
      anchor="appstore-activity"
      icon={<ClockCounterClockwise size={15} />}
      title="Recent activity"
      hint={`Uploads, TestFlight and review, including what ${BRAND.NAME} agents did.`}
    >
      {rows.length ? (
        <ol className="ade-asch-activity">
          {rows.map((row) => (
            <li key={row.key}>
              <span className="ade-asch-activity-icon" data-kind={row.kind} aria-hidden>{ACTIVITY_ICON[row.kind]}</span>
              <span className="ade-asch-activity-text">
                <b>{row.title}</b>
                <span>
                  {row.appName ? <>{row.appName} · </> : null}
                  {relativeWhen(row.at)}
                </span>
              </span>
              {row.byAgent ? <span className="ade-asch-agent-tag">{BRAND.NAME} agent</span> : null}
            </li>
          ))}
        </ol>
      ) : loading ? (
        <div className="ade-asch-activity" aria-hidden>
          {[0, 1, 2].map((i) => <span key={i} className="ade-asch-skeleton" style={{ height: 30, width: "100%" }} />)}
        </div>
      ) : (
        <p className="ade-asch-empty">Nothing yet. When an agent uploads a build or submits a release, it shows up here.</p>
      )}
    </IntegrationCard>
  );
}

// ── Next steps ──

function NextStepsCard({ apps, statuses }: { apps: AppStoreConnectApp[]; statuses: Record<string, AppLoad> }) {
  const goTo = useGoTo();
  const prompts = useMemo(() => {
    const first = apps[0]?.name ?? "my app";
    const preparing = apps.find((app) => {
      const load = statuses[app.id];
      return load?.state === "ok" && load.status.appStore?.state === "PREPARE_FOR_SUBMISSION";
    });
    const rejected = apps.find((app) => {
      const load = statuses[app.id];
      return load?.state === "ok" && (load.status.health === "red" || /REJECTED/.test(load.status.appStore?.state ?? ""));
    });
    const list = [`Ship an update of ${first} to TestFlight`];
    if (rejected) list.push(`Find out why ${rejected.name} was rejected and fix it`);
    if (preparing) list.push(`Get ${preparing.name} ready and submit it for App Review`);
    if (list.length < 3) list.push(`Write release notes for the next version of ${first}`);
    if (list.length < 3) list.push(`Refresh the App Store screenshots for ${first}`);
    return list.slice(0, 3);
  }, [apps, statuses]);

  const start = (prompt: string) => {
    void navigator.clipboard?.writeText(prompt).then(
      () => showToast({ tone: "success", title: "Copied. Paste it into the new chat." }),
      () => undefined,
    );
    goTo("draft");
  };

  return (
    <IntegrationCard
      anchor="appstore-next-steps"
      icon={<ChatCircleText size={15} />}
      title="Ask your agent"
      hint="Agents use this connection to build, upload and release. Try one:"
    >
      <ul className="ade-asch-prompts">
        {prompts.map((prompt) => (
          <li key={prompt}>
            <span>“{prompt}”</span>
            <button type="button" className="ade-modern-btn" data-size="sm" onClick={() => start(prompt)} title="Copy and open a new chat">
              <Copy size={12} /> Copy & open chat
            </button>
          </li>
        ))}
      </ul>
    </IntegrationCard>
  );
}

// ── The home ──

export function AppStoreConnectHome({ teamId, teamName }: { teamId: string | null; teamName: string | null }) {
  const { overview, refresh, supported } = useAppStoreConnectOverview(teamId, true);
  if (!supported) return null;
  const apps = overview.apps?.apps ?? [];
  const showSkeleton = overview.loadingApps && !overview.apps;
  const rows = activityRows(apps, overview.statuses, overview.activity);
  const statusesLoading = apps.some((app) => overview.statuses[app.id]?.state === "loading");
  // Problems first once every card has answered (sorting earlier would make cards jump).
  const healthOf = (app: AppStoreConnectApp) => {
    const load = overview.statuses[app.id];
    return load?.state === "ok" ? load.status.health : "unknown";
  };
  const RANK: Record<string, number> = { red: 0, yellow: 1, green: 2, unknown: 3 };
  const shown = statusesLoading ? apps : [...apps].sort((a, b) => RANK[healthOf(a)]! - RANK[healthOf(b)]!);
  const needsAttention = apps.filter((app) => healthOf(app) === "red").length;
  return (
    <>
      <IntegrationSection
        anchor="appstore-apps"
        title={teamName ? `Apps in ${teamName}` : "Your apps"}
        count={overview.apps ? `${apps.length}${overview.apps.truncated ? "+" : ""}` : undefined}
        note={needsAttention ? <span className="ade-asch-attention"><WarningCircle size={12} weight="fill" aria-hidden /> {needsAttention} {needsAttention === 1 ? "needs" : "need"} attention</span> : null}
        action={(
          <button
            type="button"
            className="ade-modern-btn"
            data-size="sm"
            data-variant="ghost"
            disabled={overview.loadingApps}
            onClick={refresh}
            title="Ask Apple again"
          >
            <ArrowsClockwise size={12} className={overview.loadingApps ? "motion-safe:animate-spin" : undefined} />
            {overview.loadingApps ? "Refreshing…" : "Refresh"}
          </button>
        )}
      >
        {overview.appsError && !overview.apps ? (
          <div className="ade-asch-error" role="alert">
            <WarningCircle size={16} weight="fill" aria-hidden />
            <div>
              <b>Couldn't load your apps</b>
              <span>{overview.appsError}</span>
            </div>
            <button type="button" className="ade-modern-btn" data-size="sm" onClick={refresh}>Try again</button>
          </div>
        ) : showSkeleton ? (
          <div className="ade-asch-grid" aria-busy="true" aria-label="Loading your apps">
            {[0, 1, 2].map((i) => (
              <div key={i} className="ade-asch-app" data-skeleton="true">
                <div className="ade-asch-app-head">
                  <span className="ade-asch-icon ade-asch-skeleton" />
                  <div className="ade-asch-app-id">
                    <span className="ade-asch-skeleton" style={{ width: 140, height: 14 }} />
                    <span className="ade-asch-skeleton" style={{ width: 110 }} />
                  </div>
                </div>
                <div className="ade-asch-states">
                  {[0, 1, 2].map((j) => <span key={j} className="ade-asch-skeleton" style={{ width: "100%", height: 14 }} />)}
                </div>
              </div>
            ))}
          </div>
        ) : apps.length === 0 ? (
          <div className="ade-asch-empty-card">
            <Storefront size={22} aria-hidden />
            <b>No apps in this team yet</b>
            <span>Create one in App Store Connect, or ask an agent to set up your app and it will appear here.</span>
          </div>
        ) : (
          <div className="ade-asch-grid">
            {shown.map((app) => <AppCard key={app.id} app={app} load={overview.statuses[app.id]} />)}
          </div>
        )}
        {overview.appsError && overview.apps ? (
          <p className="ade-asch-stale">Showing the last answer. Refresh failed: {overview.appsError}</p>
        ) : null}
      </IntegrationSection>

      <div className="ade-ig-body">
        <ActivityCard rows={rows} loading={(overview.loadingApps && !overview.apps) || (statusesLoading && rows.length === 0)} />
        <NextStepsCard apps={apps} statuses={overview.statuses} />
      </div>
    </>
  );
}
