import { jiraErrorMessage } from "../../../shared/jiraErrors";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowSquareOut, Check, CircleNotch, Kanban } from "@phosphor-icons/react";
import type { JiraConnectionStatus, JiraProject } from "../../../shared/types/jira";
import {
  JIRA_CONNECTION_CHANGED_EVENT,
  JIRA_PROJECT_BINDINGS_CHANGED_EVENT,
  jiraConnectionIdentity,
  rememberJiraConnectionStatus,
} from "../issues/jiraIssueStore";
import { setIssueTopBarVisible, useIssueTopBarPreferences } from "../issues/issueTopBarPreferences";
import { JiraMark } from "../lanes/jiraBrand";
import { SettingsTextField } from "./primitives";
import {
  IntegrationCard,
  IntegrationColumns,
  IntegrationDangerZone,
  IntegrationHero,
  IntegrationPage,
  type IntegrationFact,
} from "./integrations/IntegrationChrome";
import { ConnectionReachLine, useConnectionReach } from "./integrations/connectionReach";
import { useRereadOnReturn } from "./integrations/useRereadOnReturn";
import { useSettingsMachineScope } from "./SettingsMachineScope";
import { NoProjectCopyNotice } from "./ProjectComputersNotice";
import { connectionChangeBlocked } from "../../lib/changeBlocked";
import { isWebClientMode } from "../../lib/webClientMode";
import { useActiveProjectRoot } from "../../state/appStore";
import { Banner } from "../ui/notice";
import { AccountSettingNotices } from "./AccountSettingNotices";
import "./IntegrationsSettings.css";
import { saveProjectLocalConfig } from "../../lib/projectLocalConfig";
import { requirePin } from "../../state/repositoryScope";
import { isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { BRAND } from "../../../shared/brand";

const JIRA_API_TOKENS_URL = "https://id.atlassian.com/manage-profile/security/api-tokens";

const JIRA_ACCOUNT_KEYS = ["jira.projectKeys"] as const;

export function JiraSection() {
  const { pin } = useSettingsMachineScope();
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  // No copy is online: the account answers for the connection, the Jira
  // projects and this repository's choice.
  const fromAccount = isAdeCloudBinding(pin);
  // DAEX Web has no account vault, so with no computer online it only reads the connection.
  const readOnly = isWebClientMode() && fromAccount;
  const connectBlocked = connectionChangeBlocked("jira.connect", pin);
  const disconnectBlocked = connectionChangeBlocked("jira.disconnect", pin);
  const projectRoot = useActiveProjectRoot();
  const issueTopBar = useIssueTopBarPreferences();
  const [connection, setConnection] = useState<JiraConnectionStatus | null>(null);
  const [siteUrl, setSiteUrl] = useState("");
  const [email, setEmail] = useState("");
  const [apiToken, setApiToken] = useState("");
  const [projects, setProjects] = useState<JiraProject[]>([]);
  // Null until read: a save from an unread list would replace the saved projects.
  const [projectKeys, setProjectKeys] = useState<string[] | null>(null);
  // The status read failed: the page can't say whether Jira is connected.
  const [readError, setReadError] = useState<string | null>(null);
  // A connect or a disconnect failed.
  const [connectionError, setConnectionError] = useState<{ title: string; detail: string } | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [projectLoading, setProjectLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [projectBusy, setProjectBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [projectQuery, setProjectQuery] = useState("");

  // The page stays while its computer changes, so an answer from the one before is late.
  const readRef = useRef(0);
  const loadStatus = useCallback(async () => {
    const read = ++readRef.current;
    setLoading(true);
    setReadError(null);
    try {
      const status = await window.ade.jira.getConnectionStatus(pinRef.current);
      if (readRef.current !== read) return;
      setConnection(status);
      // Only into an empty field: a read also runs while the person types.
      if (status.siteUrl) setSiteUrl((typed) => typed || status.siteUrl!);
      if (status.email) setEmail((typed) => typed || status.email!);
      rememberJiraConnectionStatus(projectRoot, status, pinRef.current);
    } catch (error) {
      if (readRef.current === read) setReadError(jiraErrorMessage(error, "Try again in a moment."));
    } finally {
      if (readRef.current === read) setLoading(false);
    }
  }, [projectRoot]);

  const projectsReadRef = useRef(0);
  const loadProjects = useCallback(async () => {
    const read = ++projectsReadRef.current;
    setProjectLoading(true);
    setProjectError(null);
    try {
      const listed = await window.ade.jira.listProjects({}, pinRef.current);
      if (projectsReadRef.current === read) setProjects(listed);
    } catch (error) {
      if (projectsReadRef.current !== read) return;
      setProjects([]);
      setProjectError(jiraErrorMessage(error, "Couldn't load Jira projects."));
    } finally {
      if (projectsReadRef.current === read) setProjectLoading(false);
    }
  }, []);

  const loadProjectBinding = useCallback(async () => {
    setProjectError(null);
    try {
      const target = requirePin(pinRef.current);
      const keys = isAdeCloudBinding(target)
        ? (await window.ade.projectConfig.getAccountValues(target))["jira.projectKeys"]
        : (await window.ade.projectConfig.get(target)).effective.issueTrackers?.jira?.projectKeys;
      if (pinRef.current?.key === target.key) setProjectKeys(keys ?? []);
    } catch (error) {
      setProjectKeys(null);
      setProjectError(jiraErrorMessage(error, "Couldn't load this project's Jira project bindings."));
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    if (!readOnly) void loadProjectBinding();
    // The settings scope keeps the binding identity stable by key. The ref
    // supplies the current object to each call without restarting on rebuilds.
  }, [loadProjectBinding, loadStatus, readOnly, pinKey]);

  const connectionIdentity = jiraConnectionIdentity(connection);
  useEffect(() => {
    // The projects of the site before this one can't be chosen for this one.
    projectsReadRef.current += 1;
    setProjects([]);
    setProjectLoading(false);
    if (connectionIdentity !== null && !readOnly) void loadProjects();
  }, [connectionIdentity, loadProjects, readOnly, pinKey]);

  // Another window, another computer or a chat can change the connection.
  useRereadOnReturn(() => void loadStatus());

  const handleConnect = async () => {
    const token = apiToken.trim();
    if (busy || !siteUrl.trim() || !email.trim() || !token) return;
    // A read that still runs would put the old answer back.
    readRef.current += 1;
    setLoading(false);
    setBusy(true);
    setConnectionError(null);
    try {
      const status = await window.ade.jira.connect({ siteUrl: siteUrl.trim(), email: email.trim(), apiToken: token }, pinRef.current);
      setConnection(status);
      if (status.connected) setApiToken("");
      rememberJiraConnectionStatus(projectRoot, status, pinRef.current);
      window.dispatchEvent(new Event(JIRA_CONNECTION_CHANGED_EVENT));
      if (!status.connected) setConnectionError({ title: "Couldn't connect Jira", detail: status.error?.message ?? "Jira did not accept these credentials." });
    } catch (error) {
      setConnectionError({ title: "Couldn't connect Jira", detail: jiraErrorMessage(error, "Try again in a moment.") });
    } finally {
      setBusy(false);
      // Also after an error: a computer that answered too late can have saved it.
      void loadStatus();
    }
  };

  const handleDisconnect = async () => {
    if (busy) return;
    // A read that still runs would put the old answer back.
    readRef.current += 1;
    setLoading(false);
    setBusy(true);
    setConnectionError(null);
    try {
      const status = await window.ade.jira.disconnect(pinRef.current);
      setConnection(status);
      rememberJiraConnectionStatus(projectRoot, status, pinRef.current);
      window.dispatchEvent(new Event(JIRA_CONNECTION_CHANGED_EVENT));
    } catch (error) {
      setConnectionError({ title: "Couldn't disconnect Jira", detail: jiraErrorMessage(error, "Try again in a moment.") });
    } finally {
      setBusy(false);
      void loadStatus();
    }
  };

  const saveProjectKeys = async (nextKeys: string[]) => {
    setProjectBusy(true);
    setProjectError(null);
    try {
      const target = pinRef.current;
      if (isAdeCloudBinding(target)) {
        await window.ade.projectConfig.setAccountValue({ key: "jira.projectKeys", value: nextKeys }, target);
      } else {
        // The shared layer is never written (`.ade/ade.yaml` is not config
        // input any more), so the binding lives in that computer's `local.yaml`.
        await saveProjectLocalConfig(({ local }) => ({
          ...local,
          issueTrackers: {
            ...(local.issueTrackers ?? {}),
            jira: { projectKeys: nextKeys },
          },
        }), target);
      }
      setProjectKeys(nextKeys);
      window.dispatchEvent(new Event(JIRA_PROJECT_BINDINGS_CHANGED_EVENT));
    } catch (error) {
      // The read clears the notice, so the save's own failure comes after it.
      await loadProjectBinding();
      setProjectError(jiraErrorMessage(error, "Couldn't save Jira project bindings."));
    } finally {
      setProjectBusy(false);
    }
  };

  const account = connection?.account;
  const connected = connection?.connected === true;

  const siteHost = (connection?.siteUrl ?? siteUrl).replace(/^https?:\/\//, "").replace(/\/$/, "");
  const reach = useConnectionReach(connection?.credentialStorage);
  // A token is saved, but Jira does not take it now.
  const broken = !connected && connection?.error != null;
  const status = !connection
    ? readError ? { tone: "warn" as const, label: "Couldn't check" } : { tone: "checking" as const, label: "Checking…" }
    : connection.error
      ? { tone: "warn" as const, label: "Needs attention" }
      : connected
        ? { tone: "ok" as const, label: "Connected" }
        : { tone: "neutral" as const, label: "Not connected" };
  const facts: IntegrationFact[] = connected
    ? [
        { label: "Site", value: siteHost || "—" },
        ...(readOnly ? [] : [{ label: "Projects here", value: !projectKeys ? "—" : projectKeys.length ? projectKeys.join(", ") : "None chosen" }]),
      ]
    : [];
  const query = projectQuery.trim().toLowerCase();
  const shownProjects = query
    ? projects.filter((project) => project.key.toLowerCase().includes(query) || project.name.toLowerCase().includes(query))
    : projects;
  const toggleProject = (key: string) => {
    if (projectBusy || !projectKeys) return;
    void saveProjectKeys(projectKeys.includes(key) ? projectKeys.filter((entry) => entry !== key) : [...projectKeys, key]);
  };

  const projectsCard = (
    <IntegrationCard
      span="full"
      anchor="jira-projects"
      icon={<Kanban size={16} weight="duotone" />}
      title="Projects for this repository"
      hint={`New issues from ${reach.projectName} default to these, and ${BRAND.NAME} recognizes their issue keys in chat.`}
      badge={projectKeys?.length ? <span className="kit-tag" data-tone="ok">{projectKeys.length} chosen</span> : null}
      actions={projects.length > 8 ? (
        <SettingsTextField value={projectQuery} onChange={setProjectQuery} placeholder="Search projects" ariaLabel="Search Jira projects" />
      ) : null}
    >
      {projectLoading && projects.length === 0 ? (
        <p className="ade-ig-note"><CircleNotch size={12} className="animate-spin" /> Loading projects…</p>
      ) : projects.length === 0 ? projectError ? null : (
        <p className="ade-ig-note">This Jira account can&rsquo;t see any projects.</p>
      ) : (
        <div className="ade-ig-checklist" role="group" aria-label="Jira projects">
          {shownProjects.map((project) => {
            const on = projectKeys?.includes(project.key) ?? false;
            return (
              <button
                key={project.key}
                type="button"
                className="ade-ig-check"
                aria-pressed={on}
                disabled={projectBusy || !projectKeys}
                onClick={() => toggleProject(project.key)}
              >
                <span className="ade-ig-check-box" aria-hidden>{on ? <Check size={11} weight="bold" /> : null}</span>
                <span className="ade-ig-check-key">{project.key}</span>
                <span className="ade-ig-check-name">{project.name}</span>
              </button>
            );
          })}
        </div>
      )}
      {projectBusy ? (
        <p className="ade-ig-note ade-ig-foot"><CircleNotch size={12} className="animate-spin" /> Saving…</p>
      ) : null}
      <AccountSettingNotices
        pin={fromAccount ? null : pin}
        keys={JIRA_ACCOUNT_KEYS}
        onResolved={() => {
          // The applied value changes the bindings, as a save here does.
          void loadProjectBinding().then(() => window.dispatchEvent(new Event(JIRA_PROJECT_BINDINGS_CHANGED_EVENT)));
        }}
      />
      {projectError ? <Banner layout="inline" model={{ id: "jira-project-binding-error", tone: "error", title: "Couldn't load or save the projects", detail: projectError, actions: [{ label: "Retry", onClick: () => { void loadProjectBinding(); if (connected) void loadProjects(); } }] }} /> : null}
    </IntegrationCard>
  );

  const connectCard = (
    <IntegrationCard
      span="full"
      anchor="jira-connection"
      icon={<JiraMark size={15} />}
      title={broken ? "Connect Jira again" : "Connect Jira Cloud"}
      hint={connectBlocked ?? "Sign in with your Atlassian email and an API token. The token is stored encrypted and never shown to agents."}
    >
      <ol className="ade-ig-steps" data-across="true">
        <li className="ade-ig-step" data-waiting={connectBlocked ? "true" : undefined}>
          <span className="ade-ig-step-num" aria-hidden>1</span>
          <div className="ade-ig-step-main">
            <div className="ade-ig-step-head"><b>Create an API token</b></div>
            <p className="ade-ig-note">Atlassian makes them in your account&rsquo;s security settings. Copy it when it&rsquo;s shown.</p>
            <div className="ade-ig-step-actions">
              <a className="ade-modern-btn" href={JIRA_API_TOKENS_URL} target="_blank" rel="noreferrer" style={{ textDecoration: "none" }}>
                <ArrowSquareOut size={12} /> Open Atlassian
              </a>
            </div>
          </div>
        </li>
        <li className="ade-ig-step" data-waiting={connectBlocked ? "true" : undefined}>
          <span className="ade-ig-step-num" aria-hidden>2</span>
          <div className="ade-ig-step-main">
            <div className="ade-ig-step-head"><b>Paste your details</b></div>
            <fieldset className="ade-ig-form" style={{ margin: "6px 0 0", padding: 0, border: 0, minWidth: 0 }} disabled={connectBlocked != null}>
              <SettingsTextField value={siteUrl} onChange={setSiteUrl} type="url" placeholder="https://your-team.atlassian.net" ariaLabel="Jira site URL" autoCapitalize="none" autoCorrect="off" />
              <SettingsTextField value={email} onChange={setEmail} type="email" placeholder="you@example.com" ariaLabel="Atlassian account email" autoComplete="username" autoCapitalize="none" autoCorrect="off" />
              <SettingsTextField value={apiToken} onChange={setApiToken} type="password" placeholder="API token" ariaLabel="Jira API token" autoComplete="new-password" />
              <button type="button" className="ade-modern-btn" data-tone="primary" style={{ justifySelf: "start" }} disabled={busy || !siteUrl.trim() || !email.trim() || !apiToken.trim()} onClick={() => void handleConnect()}>
                {busy ? <CircleNotch size={12} className="animate-spin" /> : null}
                Connect
              </button>
            </fieldset>
          </div>
        </li>
        <li className="ade-ig-step" data-waiting="true" id="jira-projects" data-settings-anchor="jira-projects">
          <span className="ade-ig-step-num" aria-hidden>3</span>
          <div className="ade-ig-step-main">
            <div className="ade-ig-step-head"><b>Choose projects</b></div>
            <p className="ade-ig-note">Pick the Jira projects you use in {reach.projectName}. New issues default to them.</p>
          </div>
        </li>
      </ol>
    </IntegrationCard>
  );

  return (
    <IntegrationPage id="jira">
      <ConnectionReachLine reach={reach} label="Jira" />
      <IntegrationHero
        id="jira"
        anchor={connected ? "jira-connection" : undefined}
        status={status}
        accountNote={!connection && readError ? `${BRAND.NAME} couldn't read this project's Jira connection.` : undefined}
        account={connected ? {
          avatar: account?.avatarUrl ? <img src={account.avatarUrl} alt="" /> : (account?.displayName?.charAt(0).toUpperCase() ?? <JiraMark size={16} />),
          // The account server's read names only the site.
          title: account?.displayName ?? (connection?.email || siteHost),
          detail: connection?.email,
        } : null}
        actions={!connection && readError ? (
          <button type="button" className="ade-modern-btn" data-size="sm" onClick={() => void loadStatus()} disabled={loading}>
            Check again
          </button>
        ) : null}
        facts={facts}
        topBar={{
          label: "Jira issues",
          checked: issueTopBar.jira,
          onChange: (visible) => setIssueTopBarVisible("jira", visible),
          anchor: "jira-top-bar",
        }}
      />

      {connectionError ? (
        <Banner layout="inline" model={{ id: "jira-connection-error", tone: "error", title: connectionError.title, detail: connectionError.detail }} />
      ) : connection?.error ? (
        <Banner
          layout="inline"
          model={{
            id: "jira-saved-credential-error",
            tone: "warning",
            icon: <JiraMark size={14} />,
            title: connection.error.reason === "unauthenticated" ? "Jira rejected the saved API token" : "Jira needs attention",
            detail: connection.error.message,
            actions: [{ label: "Check again", busy: loading, onClick: () => void loadStatus() }],
          }}
        />
      ) : null}

      {readOnly ? <NoProjectCopyNotice what={connected ? "The projects to choose from and changes to this connection" : "Changes to this connection"} /> : null}
      {!connection || (readOnly && connected) ? null : (
        <IntegrationColumns>{connected ? projectsCard : connectCard}</IntegrationColumns>
      )}

      {connected || broken ? (
        <IntegrationDangerZone
          title="Disconnect Jira"
          detail={`${BRAND.NAME} forgets the API token of ${reach.projectName}${reach.where ? `, ${reach.where}` : ""}. Issues stay in Jira.`}
          actionLabel="Disconnect"
          busy={busy}
          disabledReason={disconnectBlocked}
          confirm={{ title: "Disconnect Jira?", message: `This disconnects Jira for ${reach.projectName}${reach.where ? ` ${reach.where}` : ""}, and removes the saved API token. You can connect again anytime.` }}
          onConfirm={() => handleDisconnect()}
        />
      ) : null}
    </IntegrationPage>
  );
}
