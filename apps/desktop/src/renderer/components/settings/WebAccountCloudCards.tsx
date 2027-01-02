import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CloudClaudeConnection, CloudClaudeSharingNote } from "../chat/CloudClaudeConnection";
import { useNavigate } from "react-router-dom";
import { GithubLogo, Plugs, ShareNetwork } from "@phosphor-icons/react";
import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import { captureError } from "../../../shared/sentry/capture";
import {
  PROVIDER_LOGINS_CLOUD_SETTING,
  readCloudSetting,
  saveCloudSignInSharingEnabled,
} from "../../../shared/providerLoginsCloudSetting";
import { MCP_SERVERS_SETTING_KEY, MCP_TRANSPORT_LABEL, normalizeMcpRegistry, type McpRegistryServer } from "../../../shared/mcpRegistry";
import { DAEX_CLOUD_WHERE_KEY, normalizeProjectsScope, normalizeWhereScope, whereAllowsMachine } from "../../../shared/whereScope";
import { settingsRouteFor } from "../../../shared/settingsManifest";
import { useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { accountReadStamp, isAccountReadCurrent } from "../../state/accountScopedStorage";
import { Banner } from "../ui/notice";
import { describeCloudGithubSignIn } from "./cloudDashboard/CloudSignIns";
import { mcpServerTargetLine } from "./mcp/mcpServerStatus";
import { SettingsToggle } from "./primitives/SettingsControls";
import { useProjectPageShown } from "../../lib/projectPageShown";
import { BRAND } from "../../../shared/brand";

/**
 * Settings › ADE Cloud on ADE Web with no computer of the person's own: the
 * account settings a computer would show, read from the account itself
 * (`window.ade.accountSettings`, the push relay's settings route). Nothing
 * here wakes a computer or reads a secret.
 *
 * Each card reads once when it opens and again when the window gets focus.
 * A read that fails shows one line with Try again, never an empty list.
 */

type AccountRead<T> = { state: "loading" } | { state: "failed" } | { state: "ready"; value: T };

const READ_FAILED = `${BRAND.NAME} couldn't read this from your account. Try again.`;

function readAccountSetting(key: string): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const store = window.ade?.accountSettings;
  if (!store) return Promise.resolve({ ok: false });
  return store
    .get({ scope: ACCOUNT_SCOPE_ALL, key })
    .then((answer) => (answer.ok ? { ok: true as const, value: answer.value } : { ok: false as const }))
    .catch((error: unknown) => {
      captureError(error, { level: "warning", handled: true, fingerprint: ["account-settings", "web-card-read", key] });
      return { ok: false as const };
    });
}

/** One account setting, read on open and on window focus (no poll). */
function useAccountSetting(key: string): [AccountRead<unknown>, () => void, (value: unknown) => void] {
  const pageShown = useProjectPageShown();
  const [read, setRead] = useState<AccountRead<unknown>>({ state: "loading" });
  const revision = useRef(0);
  const load = useCallback(() => {
    const request = ++revision.current;
    void readAccountSetting(key).then((answer) => {
      if (request !== revision.current) return;
      setRead(answer.ok ? { state: "ready", value: answer.value } : { state: "failed" });
    });
  }, [key]);
  useEffect(() => {
    if (!pageShown) return undefined;
    load();
    window.addEventListener("focus", load);
    return () => {
      revision.current++;
      window.removeEventListener("focus", load);
    };
  }, [load, pageShown]);
  const replace = useCallback((value: unknown) => {
    revision.current++;
    setRead({ state: "ready", value });
  }, []);
  return [read, load, replace];
}

function ReadFailed({ id, onRetry }: { id: string; onRetry: () => void }) {
  return (
    <Banner
      layout="inline"
      model={{ id, tone: "warning", title: READ_FAILED, report: false, actions: [{ label: "Try again", onClick: onRetry }] }}
    />
  );
}

/**
 * The one switch for all of ADE Cloud's sign-ins: `providerLogins.cloud`
 * `enabled` (absent = on). The write keeps every other field of the setting
 * (the picks and the keys switched off) as it is.
 */
export function WebSignInSharingCard() {
  const navigate = useNavigate();
  const accountApp = useGithubAccountApp();
  const [read, reload, replace] = useAccountSetting(PROVIDER_LOGINS_CLOUD_SETTING);
  const [pending, setPending] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const on = read.state === "ready" ? readCloudSetting(read.value).enabled : null;
  const githubSummary = useMemo(
    () => describeCloudGithubSignIn({
      appLoaded: accountApp.loaded,
      appConnected: accountApp.connected,
      appNeedsReauth: accountApp.needsReauth,
      appLogin: accountApp.status?.githubLogin ?? null,
      appUnreadable: accountApp.loaded && (accountApp.status === null || (!accountApp.status.available && accountApp.status.error === "unavailable")),
      // Standalone web has no computer vault read; only the GitHub App state is known here.
      vaultLoaded: true,
      vaultAvailable: false,
      ghCli: false,
      pat: false,
    }),
    [accountApp.connected, accountApp.loaded, accountApp.needsReauth, accountApp.status],
  );

  const setOn = async (next: boolean) => {
    const store = window.ade?.accountSettings;
    if (!store || read.state !== "ready") return;
    const stamp = accountReadStamp();
    if (stamp.scope === null) return;
    setPending(next);
    setError(null);
    // Read the latest row + server revision and write with atomic `ifRevision`
    // CAS, merging and retrying on conflict so a concurrent edit from another
    // device (e.g. excluding a sign-in or changing a pick) is never clobbered.
    const expectedAccountUserId = stamp.scope ?? undefined;
    try {
      const saved = await saveCloudSignInSharingEnabled(store, next, expectedAccountUserId);
      if (!isAccountReadCurrent(stamp)) return;
      if (saved.ok) replace(saved.value);
      else if (saved.reason === "read_failed") setError(READ_FAILED);
      else setError(`${BRAND.NAME} couldn't save that to your account. Try again.`);
    } catch (err: unknown) {
      captureError(err, { level: "warning", handled: true, fingerprint: ["account-settings", "web-card-write", PROVIDER_LOGINS_CLOUD_SETTING] });
      if (isAccountReadCurrent(stamp)) setError(`${BRAND.NAME} couldn't save that to your account. Try again.`);
    } finally {
      setPending(null);
    }
  };

  return (
    <section id="cloud-sign-ins" className="kit-card adecd-card" aria-label={`Sign-ins on ${BRAND.CLOUD_NAME}`}>
      <header className="kit-card-head">
        <ShareNetwork size={14} />
        Sign-ins on {BRAND.CLOUD_NAME}
      </header>
      <div className="kit-card-body adecd-signins">
        <CloudClaudeConnection />
        <ul className="kit-panel adecd-signin-list">
          <li>
            <button type="button" className="adecd-signin" onClick={() => navigate(settingsRouteFor("integrations.github"))}>
              <span className="adecd-signin-logo" aria-hidden="true"><GithubLogo size={20} weight="duotone" /></span>
              <span className="adecd-signin-text">
                <b>GitHub</b>
                <span className="adecd-signin-wrap">{githubSummary.detail}</span>
              </span>
              <span
                className="kit-dot"
                data-state={githubSummary.tone === "neutral" ? undefined : githubSummary.tone}
                aria-label={githubSummary.dotLabel}
              />
            </button>
          </li>
        </ul>
        {read.state === "failed" ? <ReadFailed id="web-sign-in-sharing-read" onRetry={reload} /> : null}
        <div className="adecd-signin-switch">
          <div>
            <b>Share my sign-ins with {BRAND.CLOUD_NAME}</b>
            <small>
              {on === false
                ? "Off: you sign in to AI providers on each cloud computer yourself. GitHub is managed in Settings › Integrations › GitHub."
                : "Cloud computers use the AI provider sign-ins and keys saved in your account. GitHub is managed in Settings › Integrations › GitHub."}
              {on === false ? <CloudClaudeSharingNote /> : null}
            </small>
          </div>
          <SettingsToggle
            checked={pending ?? on ?? false}
            disabled={read.state !== "ready" || pending !== null}
            label={`Share my sign-ins with ${BRAND.CLOUD_NAME}`}
            onChange={(next) => void setOn(next)}
          />
        </div>
        {error ? (
          <Banner layout="inline" model={{ id: "web-sign-in-sharing-error", tone: "error", title: error, report: false, actions: [{ label: "Dismiss", onClick: () => setError(null) }] }} />
        ) : null}
      </div>
    </section>
  );
}

function webMcpProjectNote(projects: ReturnType<typeof normalizeProjectsScope>): string | null {
  switch (projects.mode) {
    case "only":
      return projects.projects.length === 1 ? "1 project" : `${projects.projects.length} projects`;
    case "except":
      return projects.projects.length > 0 ? `All except ${projects.projects.length}` : null;
    default:
      return null;
  }
}

function webMcpCloudLead(cloudActiveCount: number, totalCount: number): string {
  if (cloudActiveCount === totalCount) {
    return `All ${totalCount} MCP ${totalCount === 1 ? "server is" : "servers are"} enabled for ${BRAND.CLOUD_NAME}.`;
  }
  if (cloudActiveCount > 0) {
    return `${cloudActiveCount} of ${totalCount} MCP servers ${cloudActiveCount === 1 ? "runs" : "run"} on ${BRAND.CLOUD_NAME}.`;
  }
  return `None of your ${totalCount} MCP servers are enabled for ${BRAND.CLOUD_NAME}.`;
}

function webMcpCloudSummary(server: McpRegistryServer): {
  onCloud: boolean;
  tone: "ok" | "neutral";
  statusLabel: string;
  detail: string;
} {
  const where = normalizeWhereScope(server.where);
  const projects = normalizeProjectsScope(server.projects);
  const allowedOnCloud = whereAllowsMachine(where, DAEX_CLOUD_WHERE_KEY, true);
  const target = mcpServerTargetLine(server, { compact: true });
  const projectNote = webMcpProjectNote(projects);

  if (!server.enabled) {
    return {
      onCloud: false,
      tone: "neutral",
      statusLabel: "Turned off",
      detail: [MCP_TRANSPORT_LABEL[server.transport], target, "Turned off"].filter(Boolean).join(" · "),
    };
  }
  if (!allowedOnCloud) {
    return {
      onCloud: false,
      tone: "neutral",
      statusLabel: `Excluded from ${BRAND.CLOUD_NAME}`,
      detail: [MCP_TRANSPORT_LABEL[server.transport], target, `Not on ${BRAND.CLOUD_NAME}`].filter(Boolean).join(" · "),
    };
  }
  return {
    onCloud: true,
    tone: "ok",
    statusLabel: `Active on ${BRAND.CLOUD_NAME}`,
    detail: [MCP_TRANSPORT_LABEL[server.transport], target, projectNote].filter(Boolean).join(" · "),
  };
}

/**
 * The account's MCP servers (`mcp.servers`), showing accurate DAEX Cloud
 * availability and scope. Credentials and vault scope updates stay native
 * (desktop or iOS app): the standalone web client never reads or writes secrets.
 */
export function WebMcpServersCard() {
  const [read, reload] = useAccountSetting(MCP_SERVERS_SETTING_KEY);
  const rows = useMemo(() => {
    const servers = read.state === "ready" ? normalizeMcpRegistry(read.value) : [];
    return servers.map((server) => ({ server, summary: webMcpCloudSummary(server) }));
  }, [read]);
  const cloudActiveCount = rows.filter((row) => row.summary.onCloud).length;
  return (
    <section id="web-mcp-servers" className="kit-card adecd-card" aria-label="MCP servers">
      <header className="kit-card-head">
        <Plugs size={14} />
        MCP servers
        {cloudActiveCount > 0 ? <span className="kit-card-head-count">{cloudActiveCount}</span> : null}
      </header>
      <div className="kit-card-body">
        {read.state === "loading" ? <p className="adecd-lead" role="status">Loading MCP servers…</p> : null}
        {read.state === "failed" ? <ReadFailed id="web-mcp-servers-read" onRetry={reload} /> : null}
        {read.state === "ready" && rows.length === 0 ? (
          <p className="adecd-lead">
            No MCP servers in your account. Add one in the {BRAND.NAME} desktop or iOS app and choose which computers and {BRAND.CLOUD_NAME} receive it.
          </p>
        ) : null}
        {rows.length ? (
          <>
            <p className="adecd-lead">
              {webMcpCloudLead(cloudActiveCount, rows.length)}
              {" "}Manage computers, projects, and credentials in the {BRAND.NAME} desktop or iOS app.
            </p>
            <ul className="kit-panel adecd-signin-list">
              {rows.map(({ server, summary }) => (
                <li key={server.name} className="adecd-signin">
                  <span className="adecd-signin-text">
                    <b>{server.label ? `${server.name} · ${server.label}` : server.name}</b>
                    <span className="adecd-signin-wrap">{summary.detail}</span>
                  </span>
                  <span
                    className="kit-dot"
                    data-state={summary.tone === "ok" ? "ok" : undefined}
                    aria-label={summary.statusLabel}
                    title={summary.statusLabel}
                  />
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
    </section>
  );
}
