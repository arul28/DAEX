import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { BellRinging, CaretRight, Desktop, DotsThree, Key, LinkBreak, UserCircle } from "@phosphor-icons/react";
import type {
  RemoteMcpAction,
  RemoteMcpActivityEntry,
  RemoteMcpConnectionSummary,
  RemoteMcpCreatedToken,
  RemoteMcpMachine,
  RemoteMcpScope,
  RemoteMcpStatus,
  RemoteMcpWebhookAuthMode,
} from "../../../shared/types/remoteMcp";
import { AnchoredMenu } from "../ui/AnchoredMenu";
import { confirmDialog } from "../ui/dialog";
import { Banner } from "../ui/notice";
import { useMenuKeys } from "../ui/useMenuKeys";
import { ipcErrorMessage } from "../../lib/format";
import { ModernRows, ModernSection, SettingsLead, SettingsMore, SettingsMoreRow, SettingsSegmented, SettingsToggle } from "./primitives";
import { McpArt, type McpArtApp } from "./art/McpArt";
import { SkyWindow } from "./art/SettingsSky";
import {
  GALLERY_APPS,
  galleryApp,
  galleryIdForKnownApp,
  LocalConnectionMark,
  McpAppLogo,
  type GalleryAppId,
  type TokenSnippetId,
} from "./adeMcp/adeMcpApps";
import {
  agoText,
  connectionHow,
  heroPanelNote,
  isAnswering,
  isLocalConnection,
  machinesNeedingAttention,
  machineState,
  overallState,
  recentUseEndsAt,
  secretWaitEndsAt,
} from "./adeMcp/adeMcpState";
import { CopyButton } from "./adeMcp/adeMcpParts";
import { AppSetupSheet } from "./adeMcp/AppSetupSheet";
import { TokenDialog } from "./adeMcp/TokenDialog";
import { WebhookDialog } from "./adeMcp/WebhookDialog";
import { settingsRouteFor } from "./settingsManifest";
import "./integrations/integrationPage.css";
import "./adeMcp/adeMcp.css";
import { BRAND } from "../../../shared/brand";

/**
 * Settings → DAEX MCP: one MCP server for the person's DAEX account,
 * reached through ADE Relay (services/remoteMcp in the brain). Any included
 * computer on the account can answer its one URL, and a call meant for
 * another computer is forwarded there.
 *
 * Account-wide, so every call goes to this desktop's own brain with no pin:
 * the switch, the computer list and the connections live in the account
 * (settings store and vault), and any brain on the account reads and writes
 * the same values. Only "What AI apps did" is this computer's own log.
 */

const ACCESS_OPTIONS = [
  { value: "write" as const, label: "Read & write" },
  { value: "read" as const, label: "Read only" },
];

const ACTIVITY_PREVIEW = 8;

/** Connected apps the lead's picture has room for. */
const ART_APPS = 3;

const OUTCOME_TONE: Record<RemoteMcpActivityEntry["outcome"], string | undefined> = {
  ok: "ok",
  failed: "warn",
  timeout: "warn",
  busy: "warn",
  refused: "crit",
};

const OUTCOME_LABEL: Record<RemoteMcpActivityEntry["outcome"], string> = {
  ok: "Done",
  failed: "Failed",
  timeout: "Timed out",
  busy: "Busy",
  refused: "Refused",
};

function errorText(error: unknown, fallback: string): string {
  return ipcErrorMessage(error) || fallback;
}

type TokenRequest = { label?: string; snippet?: TokenSnippetId };

function isOfflineMachine(machine: RemoteMcpMachine): boolean {
  return machine.online === false || machine.notServingReason === "offline";
}

/** The one thing to know about the server now, and the next step. */
function leadWords(
  status: RemoteMcpStatus | null,
  loading: boolean,
  onOpenComputers: () => void,
): { fact: string; sub: ReactNode } {
  const can = `AI apps can use ${BRAND.NAME}`;
  const cannot = `AI apps can't use ${BRAND.NAME}`;
  const computersLink = (
    <button
      type="button"
      className="ade-modern-btn"
      data-variant="link"
      style={{ fontSize: "inherit", lineHeight: "inherit", verticalAlign: "baseline" }}
      onClick={onOpenComputers}
    >
      Computers
    </button>
  );
  if (!status) {
    return loading
      ? { fact: "Checking…", sub: `Reading your account's ${BRAND.NAME} MCP settings.` }
      : { fact: `Couldn't check ${BRAND.NAME} MCP`, sub: "Try again to see if AI apps can use it." };
  }
  if (!status.signedIn) return { fact: cannot, sub: heroPanelNote(status) };
  if (!status.enabled) {
    const waiting = status.connections.length;
    return {
      fact: cannot,
      sub: waiting
        ? `Turn it on to let ${waiting === 1 ? "your connected app or token" : `your ${waiting} connected apps and tokens`} work again.`
        : heroPanelNote(status),
    };
  }
  if (!status.serverUrl) return { fact: "Setting up your address…", sub: "You can connect apps when it's ready." };
  const included = status.machines.filter((machine) => machine.included);
  const silent = included.filter((machine) => !isAnswering(machine));
  const onlyOffline = silent.length > 0 && silent.every(isOfflineMachine);
  if (!included.length) return { fact: "No computer is included", sub: "Choose which of your computers AI apps can use." };
  if (silent.length === included.length) {
    if (onlyOffline) {
      return {
        fact: silent.length === 1 ? "1 computer is offline" : `${silent.length} computers are offline`,
        sub: <>Apps reach {silent.length === 1 ? "it" : "them"} again when back online. See {computersLink}.</>,
      };
    }
    return {
      fact: silent.length === 1 ? "Your computer doesn't answer" : `None of your ${silent.length} computers answers`,
      sub: <>See why under {computersLink}.</>,
    };
  }
  if (silent.length) {
    if (onlyOffline) {
      return {
        fact: can,
        sub: <>{silent.length === 1 ? "1 computer is offline." : `${silent.length} computers are offline.`} See {computersLink}.</>,
      };
    }
    return {
      fact: can,
      sub: <>{silent.length === 1 ? "One computer doesn't" : `${silent.length} computers don't`} answer. See why under {computersLink}.</>,
    };
  }
  return { fact: can, sub: "Pick an app below, or give it this address." };
}

/** What else a person can do with one connection, so the row keeps only its access. */
function ConnectionMenu({ connection, busy, onWebhook, onRemove }: {
  connection: RemoteMcpConnectionSummary;
  busy: boolean;
  onWebhook: () => void;
  onRemove: () => void;
}) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const keys = useMenuKeys(open, anchorRef);
  const label = `More for ${connection.label}`;
  const pick = (action: () => void) => () => {
    setOpen(false);
    action();
  };
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className="ade-modern-btn"
        data-variant="ghost"
        data-icon="true"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <DotsThree size={16} weight="bold" />
      </button>
      <AnchoredMenu open={open} anchorRef={anchorRef} onClose={() => setOpen(false)} placement="bottom-end" role="menu" aria-label={label} className="ade-amcp-menu" id={keys.id} onKeyDown={keys.onKeyDown}>
        <button type="button" role="menuitem" disabled={busy} onClick={pick(onWebhook)}>
          <BellRinging size={14} />
          {connection.webhook ? "Change webhook…" : "Add webhook…"}
        </button>
        <button type="button" role="menuitem" data-danger="true" disabled={busy} onClick={pick(onRemove)}>
          <LinkBreak size={14} />
          {connection.kind === "token" ? "Revoke…" : "Disconnect…"}
        </button>
      </AnchoredMenu>
    </>
  );
}

export function AdeMcpPage() {
  const navigate = useNavigate();
  const mounted = useRef(true);
  const loadRequest = useRef(0);
  const [status, setStatus] = useState<RemoteMcpStatus | null>(null);
  const [loading, setLoading] = useState(true);
  // Null until the first read answers.
  const [activity, setActivity] = useState<RemoteMcpActivityEntry[] | null>(null);
  const [activityError, setActivityError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [setupApp, setSetupApp] = useState<GalleryAppId | null>(null);
  // Only what the dialog opens with. The token itself lives inside
  // TokenDialog and goes when it unmounts; the page never holds it.
  const [tokenRequest, setTokenRequest] = useState<TokenRequest | null>(null);
  const [webhookConnection, setWebhookConnection] = useState<RemoteMcpConnectionSummary | null>(null);
  const [showAllActivity, setShowAllActivity] = useState(false);
  const [computersOpenNonce, setComputersOpenNonce] = useState(0);

  const openComputersRow = useCallback(() => {
    setComputersOpenNonce((current) => current + 1);
    requestAnimationFrame(() => {
      document.getElementById("ade-mcp-computers-list")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // No pin, on purpose: DAEX MCP is the account's, so this desktop's own brain
  // reads and writes it for every computer (see the note at the top).
  const call = useCallback(async <T,>(action: RemoteMcpAction, args?: Record<string, unknown>): Promise<T> =>
    window.ade.remoteMcpCall<T>(action, args, null), []);

  const load = useCallback(async () => {
    const request = ++loadRequest.current;
    setLoading(true);
    const [next, recent] = await Promise.all([
      call<RemoteMcpStatus>("getStatus")
        .then((value) => ({ value, error: null }))
        .catch((error: unknown) => ({ value: null, error: errorText(error, `Couldn't load ${BRAND.NAME} MCP.`) })),
      call<RemoteMcpActivityEntry[]>("listActivity", { limit: 50 })
        .then((value) => ({ value: Array.isArray(value) ? value : [], error: null }))
        .catch((error: unknown) => ({ value: null, error: errorText(error, "Couldn't load recent activity.") })),
    ]);
    if (!mounted.current || request !== loadRequest.current) return;
    // A failed read keeps what was shown and says so, rather than looking empty.
    if (next.value) setStatus(next.value);
    setLoadError(next.error);
    if (recent.value) setActivity(recent.value);
    setActivityError(recent.error);
    setLoading(false);
  }, [call]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!status || busy || loading) return;
    const now = Date.now();
    let nextCheck = Infinity;
    for (const machine of status.machines) {
      if (machine.notServingReason !== "waiting_for_account_secret") continue;
      const deadline = secretWaitEndsAt(machine);
      if (deadline !== null && deadline > now) nextCheck = Math.min(nextCheck, deadline);
    }
    if (!Number.isFinite(nextCheck)) return;
    const timer = setTimeout(() => void load(), nextCheck - now);
    return () => clearTimeout(timer);
  }, [busy, load, loading, status]);

  const run = useCallback(async (work: () => Promise<void>, fallback: string) => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await work();
    } catch (error) {
      if (mounted.current) setActionError(errorText(error, fallback));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, [busy]);

  // Both actions answer with the account's status.
  const setEnabled = (enabled: boolean) => void run(async () => {
    const next = await call<RemoteMcpStatus>("setEnabled", { enabled });
    if (mounted.current) setStatus(next);
  }, `${BRAND.NAME} couldn't change that.`);

  // The dialog shows its own error; the page only refreshes its list.
  const createToken = useCallback(async (label: string, scope: RemoteMcpScope): Promise<RemoteMcpCreatedToken> => {
    const created = await call<RemoteMcpCreatedToken>("createToken", { label, scope });
    void load();
    return created;
  }, [call, load]);

  const setScope = (connection: RemoteMcpConnectionSummary, scope: RemoteMcpScope) => void run(async () => {
    await call("updateConnection", { id: connection.id, scope });
    await load();
  }, `${BRAND.NAME} couldn't change that.`);

  const saveWebhook = useCallback(async (
    connectionId: string,
    input: { url: string | null; secret?: string; authMode?: RemoteMcpWebhookAuthMode },
  ) => {
    await call("setConnectionWebhook", { id: connectionId, ...input });
    await load();
  }, [call, load]);

  const confirmRemove = async (connection: RemoteMcpConnectionSummary) => {
    const isToken = connection.kind === "token";
    const ok = await confirmDialog({
      title: isToken ? `Revoke ${connection.label}?` : `Disconnect ${connection.label}?`,
      message: "It stops working on every computer within about a minute. Connecting it again needs a new sign-in or token.",
      confirmLabel: isToken ? "Revoke" : "Disconnect",
      destructive: true,
    });
    if (!ok) return;
    await run(async () => {
      await call("removeConnection", { id: connection.id });
      await load();
    }, `${BRAND.NAME} couldn't disconnect that.`);
  };

  const signedIn = status?.signedIn === true;
  const enabled = signedIn && status?.enabled === true;
  const serverUrl = enabled ? status?.serverUrl ?? null : null;
  const connections = useMemo(() => status?.connections ?? [], [status]);
  const [activityClock, setActivityClock] = useState(Date.now);
  useEffect(() => {
    const now = Math.max(Date.now(), activityClock);
    const expiry = connections.reduce((next, connection) => {
      const at = recentUseEndsAt(connection);
      return at > now && at < next ? at : next;
    }, Infinity);
    if (!Number.isFinite(expiry)) return;
    const timer = setTimeout(() => setActivityClock(Date.now()), expiry - now);
    return () => clearTimeout(timer);
  }, [activityClock, connections]);
  const now = Math.max(Date.now(), activityClock);
  const machines = status?.machines ?? [];
  const included = machines.filter((machine) => machine.included);
  const answering = included.filter(isAnswering).length;
  // Only the ones apps can't reach now, with the reason.
  const silent = included.filter((machine) => !isAnswering(machine));
  const onlyOffline = silent.length > 0 && silent.every(isOfflineMachine);
  const overall = overallState(status, loading);
  const artTone = enabled && Boolean(serverUrl) && onlyOffline
    ? (answering > 0 ? "ok" : "neutral")
    : overall.tone;
  const lead = leadWords(status, loading, openComputersRow);
  // One mark for each app, the last used first.
  const artApps: McpArtApp[] = [];
  for (const connection of [...connections].sort((left, right) => (right.lastUsedAt ?? "").localeCompare(left.lastUsedAt ?? ""))) {
    const app = connection.app ?? null;
    if (artApps.length === ART_APPS) break;
    if (connection.kind !== "app" || artApps.some((shown) => shown.app === app)) continue;
    artApps.push({ app, label: connection.label, live: recentUseEndsAt(connection) > now });
  }
  const shownActivity = showAllActivity ? activity ?? [] : (activity ?? []).slice(0, ACTIVITY_PREVIEW);
  const connectedByApp = useMemo(() => {
    const counts = new Map<GalleryAppId, number>();
    for (const connection of connections) {
      const id = galleryIdForKnownApp(connection.app ?? null);
      if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }, [connections]);

  const goSignIn = () => navigate(settingsRouteFor("account.profile"));
  const goComputers = () => navigate(settingsRouteFor("machines.list"));

  const sheetApp = setupApp ? galleryApp(setupApp) : null;
  // The Computers line opens by itself when a computer needs the person. A line
  // reads `startOpen` only when it mounts, so its key changes the first time.
  const needsAttention = machinesNeedingAttention(status).length > 0;
  const [attentionSeen, setAttentionSeen] = useState(false);
  if (needsAttention && !attentionSeen) setAttentionSeen(true);
  const lastCall = agoText(activity?.[0]?.at ?? null);
  const activityValue = activity?.length
    ? activityError ? "Couldn't refresh" : lastCall ? `Last call ${lastCall}` : null
    : activityError ? "Couldn't load" : activity ? "Nothing yet" : loading ? "Checking…" : null;
  // This computer's account sync, when it is signed in and the sync isn't working.
  const unsyncedVault = status?.signedIn && status.vault.state !== "ok" ? status.vault : null;

  const connectWait = serverUrl ? null
    : enabled ? "Setting up your address…"
      : status ? "Sign in to connect apps."
        : loading ? null : `${BRAND.NAME} couldn't check your address.`;

  return (
    <div className="ade-settings-stack ade-amcp-page">
      {/* ── The account's server: whether apps can use it, the switch, the address ── */}
      <div id="ade-mcp" data-settings-anchor="ade-mcp">
        <SettingsLead
          window={<SkyWindow at="58% 44%"><McpArt on={enabled || !status} tone={artTone} apps={artApps} /></SkyWindow>}
          fact={lead.fact}
          sub={lead.sub}
          action={status && !signedIn ? (
            <button type="button" className="ade-modern-btn" data-tone="primary" onClick={goSignIn}>
              <UserCircle size={14} />
              Sign in
            </button>
          ) : (
            <>
              {enabled && !included.length ? (
                <button type="button" className="ade-modern-btn" onClick={goComputers}>Your computers</button>
              ) : null}
              <SettingsToggle
                checked={enabled}
                disabled={busy || !status}
                onChange={setEnabled}
                label={`Let AI apps use ${BRAND.NAME}`}
              />
            </>
          )}
        >
          {serverUrl ? (
            <div className="ade-amcp-url">
              <code title={serverUrl}>{serverUrl}</code>
              <CopyButton value={serverUrl} label="Copy server URL" />
            </div>
          ) : null}
        </SettingsLead>
      </div>

      {loadError ? (
        <Banner
          layout="inline"
          model={{
            id: "ade-mcp-load-error",
            tone: "warning",
            title: loadError,
            detail: status ? "What you see here may be out of date." : undefined,
            actions: [{ label: "Retry", onClick: () => { void load(); } }],
          }}
        />
      ) : null}

      {unsyncedVault ? (
        <Banner
          layout="inline"
          model={{
            id: "ade-mcp-vault",
            tone: unsyncedVault.state === "failing" ? "error" : "warning",
            title: "Account sync isn't working on this computer",
            detail: [
              unsyncedVault.message ?? `${BRAND.NAME} MCP's settings and connections can't reach this computer until it syncs.`,
              unsyncedVault.pendingChanges > 0 ? `${unsyncedVault.pendingChanges} change${unsyncedVault.pendingChanges === 1 ? "" : "s"} waiting to upload.` : null,
              agoText(unsyncedVault.lastSyncedAt) ? `Last synced ${agoText(unsyncedVault.lastSyncedAt)}.` : null,
            ].filter(Boolean).join(" "),
            report: { surface: "ade_mcp_vault", code: `vault_${unsyncedVault.state}` },
            actions: [{ label: "Check again", onClick: () => { void load(); } }],
          }}
        />
      ) : null}

      {actionError ? (
        <Banner
          layout="inline"
          model={{
            id: "ade-mcp-action-error",
            tone: "error",
            title: actionError,
            report: { surface: "ade_mcp_action" },
            dismiss: { onDismiss: () => setActionError(null) },
          }}
        />
      ) : null}

      {/* ── Connect an app ── */}
      <ModernSection
        group={`${BRAND.NAME} MCP`}
        anchor="ade-mcp-connect"
        title={`Connect an AI app to ${BRAND.NAME}`}
        hint={serverUrl ? "Pick your app for its steps. When it signs in, you choose read only or read & write." : undefined}
        actions={serverUrl ? (
          <button type="button" className="ade-modern-btn" data-size="sm" onClick={() => setTokenRequest({})}>
            <Key size={12} />
            Use a token
          </button>
        ) : undefined}
      >
        {signedIn && !enabled ? (
          <ModernRows>
            <ol className="ade-ig-steps ade-amcp-panel">
              {[
                ["Turn it on", "Your account gets one address. It's the same on every computer."],
                ["Connect an app", `claude.ai, ChatGPT, Grok, Cursor, Claude Code and others sign in with your ${BRAND.NAME} account. Scripts and APIs use a token.`],
                ["Choose what it can do", "Read only or read & write, for each app. Change it or revoke it here any time."],
              ].map(([title, detail], index) => (
                <li key={title} className="ade-ig-step">
                  <span className="ade-ig-step-num">{index + 1}</span>
                  <div className="ade-ig-step-main">
                    <div className="ade-ig-step-head"><b>{title}</b></div>
                    <p className="ade-amcp-step-detail">{detail}</p>
                  </div>
                </li>
              ))}
            </ol>
          </ModernRows>
        ) : (
          <>
            {connectWait ? (
              <div className="ade-amcp-wait">
                <span>{connectWait}</span>
                {enabled ? (
                  <button type="button" className="ade-modern-btn" data-size="sm" disabled={loading} onClick={() => void load()}>
                    {loading ? "Checking…" : "Check again"}
                  </button>
                ) : null}
              </div>
            ) : null}
            <div className="ade-amcp-gallery">
              {GALLERY_APPS.map((app) => {
                const connected = connectedByApp.get(app.id) ?? 0;
                return (
                  <button
                    key={app.id}
                    type="button"
                    className="ade-amcp-app"
                    data-other={app.id === "other" ? "true" : undefined}
                    data-testid={`ade-mcp-app-${app.id}`}
                    disabled={!serverUrl}
                    title={connectWait ?? undefined}
                    onClick={() => setSetupApp(app.id)}
                  >
                    <McpAppLogo app={app.id} size={34} />
                    <span className="ade-amcp-app-text">
                      <b>{app.label}</b>
                      <small>
                        {connected ? (
                          <><i className="ade-ig-dot" data-tone="ok" /> Connected</>
                        ) : app.token ? "Sign in or token" : "Sign in"}
                      </small>
                    </span>
                    <CaretRight size={12} weight="bold" className="ade-amcp-app-caret" />
                  </button>
                );
              })}
            </div>
          </>
        )}
      </ModernSection>

      {/* ── Connections: also while the server is off, so a person can still remove one ── */}
      <ModernSection
        group={`${BRAND.NAME} MCP`}
        anchor="ade-mcp-connections"
        title="Connected AI apps and tokens"
        hint={connections.length ? "Each one works on every computer you include." : undefined}
      >
        <ModernRows>
          {connections.length ? connections.map((connection) => {
            const used = agoText(connection.lastUsedAt);
            const isToken = connection.kind === "token";
            return (
              <div key={connection.id} className="ade-amcp-row">
                {isLocalConnection(connection) ? (
                  <LocalConnectionMark app={connection.app ?? "other"} active={enabled && recentUseEndsAt(connection) > now} />
                ) : (
                  <McpAppLogo app={connection.app ?? (isToken ? "token" : "other")} size={30} />
                )}
                <div className="ade-amcp-row-main">
                  <div className="ade-amcp-row-title"><b title={connection.label}>{connection.label}</b></div>
                  <div className="ade-amcp-row-detail ade-amcp-row-detail-quiet">
                    <span>{connectionHow(connection)}</span>
                    <span>{used ? `Used ${used}` : "Not used yet"}</span>
                  </div>
                  {/* Kept to one computer: made before DAEX MCP covered the account, or signed in on that computer's own address. */}
                  {connection.onlyMachine ? (
                    <span className="ade-amcp-row-meta" data-tone="warn">
                      Reaches only {connection.onlyMachine.name}. Connect it with your account's address to reach every computer.
                    </span>
                  ) : null}
                  {connection.webhook ? (
                    <span className="ade-amcp-row-meta" data-tone={connection.webhook.failingSince ? "warn" : undefined}>
                      {connection.webhook.failingSince
                        ? `Webhook to ${connection.webhook.host} is failing`
                        : `Webhook to ${connection.webhook.host}`}
                    </span>
                  ) : null}
                </div>
                <div className="ade-amcp-row-side" aria-busy={busy || undefined}>
                  <SettingsSegmented
                    value={connection.scope}
                    options={ACCESS_OPTIONS}
                    onChange={(scope) => {
                      if (!busy) void setScope(connection, scope);
                    }}
                    ariaLabel={`${connection.label} access`}
                  />
                  <ConnectionMenu
                    connection={connection}
                    busy={busy}
                    onWebhook={() => setWebhookConnection(connection)}
                    onRemove={() => void confirmRemove(connection)}
                  />
                </div>
              </div>
            );
          }) : (
            <div className="ade-amcp-empty-state">
              {status && signedIn ? (
                <>
                  <b>No apps connected yet</b>
                  <span>Apps you connect, and tokens you make, show here.</span>
                </>
              ) : (
                <span>{status ? "Sign in to see your connected apps and tokens." : loading ? "Checking…" : "Couldn't load your connected apps and tokens."}</span>
              )}
            </div>
          )}
        </ModernRows>
      </ModernSection>

      <SettingsMore>
        {/* Which computers take part is set on each computer's own page. */}
        {enabled && status ? (
          <SettingsMoreRow
            key={`computers-${attentionSeen ? "attention" : "idle"}-${computersOpenNonce}`}
            anchor="ade-mcp-computers-list"
            title="Computers"
            value={included.length ? `${answering} of ${included.length} answer` : "None included"}
            startOpen={needsAttention || computersOpenNonce > 0}
          >
            <div className="ade-modern-stack">
              <div className="ade-amcp-wait">
                <span>
                  {machines.length === 0
                    ? "Computers show here once they sign in to your account."
                    : `Apps can use ${included.length} of your ${machines.length} ${machines.length === 1 ? "computer" : "computers"}. Open one to change that.`}
                </span>
                <button type="button" className="ade-modern-btn" data-size="sm" disabled={busy || loading} onClick={() => void load()}>
                  {loading ? "Checking…" : "Check again"}
                </button>
                <button type="button" className="ade-modern-btn" data-size="sm" onClick={goComputers}>Your computers</button>
              </div>
              {silent.length > 0 ? (
                <ModernRows>
                  {silent.map((machine) => {
                    const state = machineState(machine, status.relayTurnedOff === true);
                    const reported = machine.isThisMachine ? null : agoText(machine.reportedAt);
                    return (
                      <div key={machine.machineKey} className="ade-amcp-row ade-amcp-machine" data-tone={state.tone}>
                        <span className="ade-amcp-machine-icon" aria-hidden><Desktop size={16} /></span>
                        <div className="ade-amcp-row-main">
                          <div className="ade-amcp-row-title">
                            <b>{machine.name}</b>
                            {machine.isThisMachine ? <span className="kit-tag">This computer</span> : null}
                          </div>
                          <div className="ade-amcp-row-detail">
                            <span className="ade-amcp-state" data-tone={state.tone}>
                              <i className="ade-ig-dot" data-tone={state.tone} />
                              {state.label}
                            </span>
                            <span>{state.detail}</span>
                          </div>
                          {reported ? <span className="ade-amcp-row-meta">Reported {reported}</span> : null}
                        </div>
                        {machine.isThisMachine && machine.notServingReason === "signed_out" ? (
                          <div className="ade-amcp-row-side">
                            <button type="button" className="ade-modern-btn" data-size="sm" onClick={goSignIn}>Sign in</button>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </ModernRows>
              ) : null}
            </div>
          </SettingsMoreRow>
        ) : null}

        {/* This computer's own log. */}
        <SettingsMoreRow title="What AI apps did" value={activityValue} entryIds={["ade-mcp.activity"]} anchor="ade-mcp-activity">
          <div className="ade-modern-stack">
            <p className="ade-modern-muted">
              Only calls that {status?.machineName || "this computer"} took, newest first. Each computer keeps its own log.
            </p>
            {activityError ? (
              <Banner
                layout="inline"
                model={{
                  id: "ade-mcp-activity-error",
                  tone: "warning",
                  title: activityError,
                  actions: [{ label: "Retry", onClick: () => { void load(); } }],
                }}
              />
            ) : null}
            {shownActivity.length ? (
              <div className="ade-modern-rows" role="list">
                {shownActivity.map((entry, index) => (
                  <div key={`${entry.at}-${index}`} role="listitem" className="ade-amcp-activity-row">
                    <time className="kit-num ade-amcp-activity-time" dateTime={entry.at}>
                      {new Date(entry.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
                    </time>
                    <span className="ade-amcp-activity-app" title={entry.label}>{entry.label}</span>
                    <code className="ade-amcp-activity-cmd" title={entry.detail ?? `${BRAND.CLI} ${entry.command}`}>{BRAND.CLI} {entry.command}</code>
                    <span className="ade-amcp-activity-hop" title={entry.via ? `${entry.via} took the call and sent it here` : entry.forwardedTo ? `Sent on to ${entry.forwardedTo}` : undefined}>
                      {entry.via ? `via ${entry.via}` : entry.forwardedTo ? `→ ${entry.forwardedTo}` : null}
                    </span>
                    <span className="kit-tag" data-tone={OUTCOME_TONE[entry.outcome]}>{OUTCOME_LABEL[entry.outcome]}</span>
                  </div>
                ))}
              </div>
            ) : activity && !activityError ? (
              <p className="ade-modern-muted">Nothing yet. A call shows here after an AI app makes one.</p>
            ) : null}
            {activity && activity.length > ACTIVITY_PREVIEW ? (
              <button
                type="button"
                className="ade-modern-btn"
                data-size="sm"
                style={{ alignSelf: "flex-start" }}
                onClick={() => setShowAllActivity((value) => !value)}
              >
                {showAllActivity ? "Show less" : `Show all ${activity.length}`}
              </button>
            ) : null}
          </div>
        </SettingsMoreRow>
      </SettingsMore>

      {/* Outside every condition on the status: TokenDialog holds the only copy
          of a new token, so a failed reload must never unmount it. */}
      {sheetApp && serverUrl ? (
        <AppSetupSheet
          app={sheetApp}
          serverUrl={serverUrl}
          connectedCount={connectedByApp.get(sheetApp.id) ?? 0}
          onClose={() => setSetupApp(null)}
          onUseToken={() => {
            setSetupApp(null);
            setTokenRequest({
              label: sheetApp.tokenLabel ?? sheetApp.label,
              snippet: sheetApp.tokenSnippet,
            });
          }}
        />
      ) : null}

      {tokenRequest ? (
        <TokenDialog
          initialLabel={tokenRequest.label}
          initialSnippet={tokenRequest.snippet}
          serverUrl={status?.serverUrl ?? null}
          createToken={createToken}
          onClose={() => setTokenRequest(null)}
        />
      ) : null}

      {webhookConnection ? (
        <WebhookDialog
          connection={webhookConnection}
          saveWebhook={(input) => saveWebhook(webhookConnection.id, input)}
          onClose={() => setWebhookConnection(null)}
        />
      ) : null}
    </div>
  );
}
