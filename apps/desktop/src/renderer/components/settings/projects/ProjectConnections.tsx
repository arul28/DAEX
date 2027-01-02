import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router-dom";
import { CaretRight, Cloud, Plugs } from "@phosphor-icons/react";
import { captureProblem } from "../../../../shared/sentry/capture";
import { MCP_EDIT_CONFLICT } from "../../../../shared/mcpRegistration";
import { compareTextInsensitive } from "../../../../shared/formatting";
import { Banner } from "../../ui/notice";
import { BRAND } from "../../../../shared/brand";
import { accountDeviceSettingKey } from "../../../../shared/accountSettingsScope";
import { matchMcpCatalogue, mcpCatalogueEntry } from "../../../../shared/mcpCatalogue";
import {
  mcpAccessRow, mcpProjectAccountId, mcpProjectAllowsConnection, mcpServiceKey, selectMcpAccounts, type McpProjectAccess,
} from "../../../../shared/mcpProjectAccess";
import {
  MCP_OFF_SETTING_KEY, mcpRegistryState, normalizeMcpOffList, type McpRegistryServer,
} from "../../../../shared/mcpRegistry";
import {
  DAEX_CLOUD_WHERE_KEY, formatWhereLabel, normalizeWhereScope, projectsAllowsProject, type WhereMachineOption,
} from "../../../../shared/whereScope";
import { cachedAccountMachinesNow, fetchAccountMachines, onAccountMachinesRead } from "../../../lib/account";
import { plainErrorText } from "../../../lib/plainError";
import { rendererHostPlatform } from "../../../lib/platform";
import { useAdeCloudLaneComputers } from "../../../state/adeCloudLaneIndex";
import { cloudRunnerMachineKeys, isCloudAccountMachine } from "../integrations/useIntegrationScopes";
import type { RepositoryCopySources } from "../../../state/useRepositoryCopies";
import { showToast } from "../../app/toast/toastStore";
import { MachineAvatar, machineFormFactor, machinePlatform } from "../../remoteTargets/MachineIdentity";
import { ModernRows, ModernSection } from "../primitives";
import { MCP_CHATS_PICK_UP } from "../mcp/mcpChatsPickUp";
import { mcpCatalogueBrand } from "../mcp/mcpCatalogueBrand";
import type { McpSettingsIndex, useProjectMcpSettings } from "../mcp/mcpProjectSettings";
import type { ProjectEntry } from "./projectEntries";

function projectKeys(entry: ProjectEntry) {
  return [...new Set([entry.project.repoKey, ...entry.project.aliases])];
}

/** Counts are for the project before any particular computer or sign-in is considered. */
export function projectConnectionSummary(entry: ProjectEntry, index: McpSettingsIndex) {
  const keys = projectKeys(entry);
  const access = index.access(keys);
  const off = index.off(keys);
  const count = index.servers.filter((s) => s.enabled && !off.includes(s.name) && mcpProjectAllowsConnection(s, keys, access)).length;
  const exceptions = Object.keys(access.selections).length;
  const label = access.mode === "only" ? "Only selected" : exceptions
    ? `${exceptions} ${exceptions === 1 ? "exception" : "exceptions"}` : "Account defaults";
  return { count, label };
}

/** The directory already holds the names, identities and copies. Never connect
 * to a computer just to explain what its settings allow. */
function usePreviewOptions(entry: ProjectEntry, sources: RepositoryCopySources) {
  const isCloud = sources.isAdeCloudMachine;
  const cloudIndex = useAdeCloudLaneComputers();
  // Fetch only when a detail is open. This coalesced directory read
  // neither wakes a computer nor opens a project's folder.
  useEffect(() => { void fetchAccountMachines(); }, []);
  const directory = useSyncExternalStore(onAccountMachinesRead, cachedAccountMachinesNow);
  return useMemo(() => {
    const choices = new Map<string, WhereMachineOption>();
    const runners = cloudRunnerMachineKeys(cloudIndex);
    const local = sources.thisMachine?.machineKey;
    if (local) choices.set(local, { key: local, name: "This computer", isThisMachine: true });
    for (const copy of entry.copies) {
      if (!copy.machineKey || copy.machineKey === DAEX_CLOUD_WHERE_KEY || runners.has(copy.machineKey) || copy.isAdeCloud) continue;
      choices.set(copy.machineKey, {
        key: copy.machineKey, name: copy.machineName, isThisMachine: copy.isThisMachine,
      });
    }
    for (const machine of directory ?? []) {
      const key = machine.machineKey;
      if (!key || isCloudAccountMachine(machine, cloudIndex, runners)
        || isCloud?.({ machineKey: key, hostname: machine.name })
        || entry.copies.some((c) => c.isAdeCloud && c.machineKey === key)) {
        choices.delete(key);
        continue;
      }
      choices.set(key, {
        key, name: machine.customName?.trim() || machine.name || choices.get(key)?.name || "Computer",
        deviceId: machine.deviceId, platform: machinePlatform(machine.platform, machine.name), isThisMachine: key === local,
      });
    }
    const cloud: WhereMachineOption = { key: DAEX_CLOUD_WHERE_KEY, name: BRAND.CLOUD_NAME, platform: "cloud" };
    return { machines: [...choices.values(), cloud], first: choices.values().next().value ?? cloud };
  }, [cloudIndex, directory, entry.copies, isCloud, sources.thisMachine?.machineKey]);
}

type ProjectMcpSettings = ReturnType<typeof useProjectMcpSettings>;

export function ProjectConnections({ entry, sources, settings, webMode }: {
  entry: ProjectEntry;
  sources: RepositoryCopySources;
  settings: ProjectMcpSettings;
  webMode: boolean;
}) {
  const navigate = useNavigate();
  const { index, save } = settings;
  const [draft, setDraft] = useState<{ original: McpSettingsIndex; access: McpProjectAccess } | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [preview, setPreview] = useState<string>("");
  const { machines, first } = usePreviewOptions(entry, sources);
  const machine = machines.find((option) => option.key === preview) ?? first;
  const keys = projectKeys(entry);
  const access = draft?.access ?? index?.access(keys);
  const groups = useMemo(() => {
    const services = new Map<string, McpRegistryServer[]>();
    for (const server of index?.servers ?? []) {
      const key = mcpServiceKey(server);
      const accounts = services.get(key) ?? [];
      accounts.push(server);
      services.set(key, accounts);
    }
    // A missing account should be visible and recoverable, never replaced by
    // another login to the same service.
    for (const key of Object.keys(access?.selections ?? {})) {
      if (!services.has(key)) services.set(key, []);
    }
    return [...services.entries()].map(([service, accounts]) => {
      const vendor = service.startsWith("vendor.") ? mcpCatalogueEntry(service.slice(7)) : null;
      const name = vendor?.name ?? service.slice(7);
      return { service, accounts, name, vendor };
    }).sort((a, b) => compareTextInsensitive(a.name, b.name));
  }, [access, index]);

  const readError = settings.error ? (
    <Banner layout="inline" model={{
      id: "project-mcp-load", tone: "error", title: "Couldn’t read connections", detail: settings.error,
      actions: [{ label: "Try again", onClick: () => void settings.refresh() }],
    }} />
  ) : null;
  if (!index || !access) return (
    <ModernSection group="Connections" anchor="projects-connections" title="Connections">
      {readError ?? <p role="status">Loading connections…</p>}
    </ModernSection>
  );
  const deviceOffKey = accountDeviceSettingKey(machine.deviceId, MCP_OFF_SETTING_KEY);
  const off = { project: index.off(keys), machine: deviceOffKey ? normalizeMcpOffList(index.get("all", deviceOffKey)) : [] };
  const launch = {
    projectKeys: keys, projectAccess: access, machineKey: machine.key, isCloud: machine.key === DAEX_CLOUD_WHERE_KEY,
  };
  const allowed = (server: McpRegistryServer) => mcpRegistryState(server, off, launch) === "on";
  const change = (next: McpProjectAccess) => {
    setProblem(null);
    setDraft((old) => ({ original: old?.original ?? index, access: next }));
  };
  const apply = async () => {
    if (!draft || saving) return;
    setSaving(true);
    try {
      await save(keys, draft.access, draft.original);
      setDraft(null);
      setProblem(null);
      showToast({ tone: "success", title: `Updated connections for ${entry.name}`, message: MCP_CHATS_PICK_UP });
    } catch (error) {
      if (!(error instanceof Error && error.message === MCP_EDIT_CONFLICT)) {
        captureProblem("mcp_project_write_failed", { fingerprint: ["mcp_registry", "project_write"] });
      }
      setProblem(plainErrorText(error, "Couldn’t update this project."));
    } finally {
      setSaving(false);
    }
  };
  const writable = Boolean(mcpAccessRow(entry.project.repoKey)) && !webMode;
  const locked = !writable || saving || Boolean(settings.error);
  const count = index.servers.filter(allowed).length;
  const total = index.servers.length;
  const previewCount = total === 1 && count === 1
    ? "1 connection"
    : `${count} of ${total} ${total === 1 ? "connection" : "connections"}`;
  const integrationsLink = (
    <button type="button" className="ade-modern-btn" data-variant="link" onClick={() => navigate("/settings?tab=integrations")}>
      Integrations
    </button>
  );
  const isCloudPreview = machine.key === DAEX_CLOUD_WHERE_KEY;
  const previewPlatform = machinePlatform(
    machine.isThisMachine ? rendererHostPlatform() : null,
    machine.platform,
    machine.name,
  );
  return (
    <ModernSection group="Connections" anchor="projects-connections" title="Connections"
      hint={groups.length > 0
        ? <>Choose which MCP accounts agents can use in <span data-ph-mask="">{entry.name}</span>. Manage accounts in {integrationsLink}.</>
        : <>Choose which MCP accounts agents can use in <span data-ph-mask="">{entry.name}</span>.</>}>
      <div className="ade-project-mcp-policy">
        <div className="ade-project-mcp-policy-cell">
          <div className="ade-project-mcp-policy-head">
            <strong>Project access</strong>
            <select className="kit-input" aria-label="Project access" disabled={locked} value={access.mode}
              onChange={(e) => change({ ...access, mode: e.target.value === "all" ? "all" : "only" })}>
              <option value="all">Use account defaults</option>
              <option value="only">Only selected connections</option>
            </select>
          </div>
          <p>{access.mode === "only"
            ? "Shared connections stay off unless you select them. Connections added specifically to this project are included."
            : "Include new shared connections automatically. Your choices below take priority."}</p>
        </div>
        <div className="ade-project-mcp-policy-cell">
          <div className="ade-project-mcp-policy-head">
            <strong>Preview on</strong>
            <span className="ade-project-mcp-preview-picker" data-ph-mask="">
              {isCloudPreview ? (
                <span className="ade-projects-cloud-glyph" data-size="xs" aria-hidden>
                  <Cloud size={12} weight="duotone" />
                </span>
              ) : (
                <MachineAvatar
                  colorKey={machine.key}
                  name={machine.name}
                  platform={previewPlatform}
                  formFactor={machineFormFactor({ name: machine.name })}
                  size={22}
                />
              )}
              <select className="kit-input" aria-label="Preview on" value={machine.key} onChange={(e) => setPreview(e.target.value)}>
                {machines.map((m) => <option key={m.key} value={m.key}>{m.name}{m.isThisMachine && m.name !== "This computer" ? " (this computer)" : ""}</option>)}
              </select>
            </span>
          </div>
          <p role="status" className="ade-project-mcp-preview-status">
            <span className="ade-project-status-dot" data-state={count > 0 ? "ok" : "off"} aria-hidden />
            <span>{previewCount} allowed by these settings. Sign-ins and installed commands aren’t checked.</span>
          </p>
        </div>
      </div>
      {readError ?? (!writable ? (
        <p className="ade-project-mcp-note">{webMode ? "Edit project access on your computer." : "Publish this project before choosing connections."}</p>
      ) : null)}
      {groups.length ? (
        <ModernRows>
          {groups.map(({ service, accounts, name, vendor }) => {
            const explicit = access.selections[service];
            const picked = accounts.filter((s) => mcpProjectAllowsConnection(s, keys, access));
            const active = accounts.filter(allowed);
            const missing = explicit?.filter((id) => !accounts.some((s) => mcpProjectAccountId(s) === id)) ?? [];
            const resolvedVendor = vendor ?? accounts.map((account) => matchMcpCatalogue(account)).find(Boolean) ?? null;
            const brand = resolvedVendor ? mcpCatalogueBrand(resolvedVendor) : null;
            const choose = (ids: string[] | null) => change(selectMcpAccounts(access, service, ids));
            const selected = explicit ?? picked.map(mcpProjectAccountId);
            const activeNames = active.map((s) => (s.label || s.name).trim()).filter(Boolean);
            const names = activeNames.join(", ");
            const sameAsService = activeNames.length === 1 && activeNames[0]!.toLowerCase() === name.trim().toLowerCase();
            const summary = sameAsService ? `Allowed on ${machine.name}` : names
              || (missing.length ? "Account unavailable" : picked.length ? `Unavailable on ${machine.name}` : "Off here");
            const isActive = active.length > 0;
            return (
              <details key={service} className="ade-project-mcp-service">
                <summary>
                  <span
                    className="ade-project-mcp-icon"
                    data-brand={brand ? "catalogue" : "custom"}
                    data-ph-mask={brand ? undefined : ""}
                    style={brand ? { ...brand.banner, color: brand.logo.face } : undefined}
                    aria-hidden
                  >
                    {brand ? brand.logo.mark(18) : <Plugs size={16} weight="duotone" />}
                  </span>
                  <span className="ade-project-mcp-label" data-ph-mask=""><strong>{name}</strong>
                    <span className="ade-project-mcp-detail" data-ph-mask="">{summary}</span>
                  </span>
                  <span className="ade-project-mcp-state" data-on={isActive}>
                    <span className="ade-project-status-dot" data-state={isActive ? "ok" : "off"} aria-hidden />
                    <span>{explicit ? explicit.length ? "Selected" : "Off here" : "Project rule"}</span>
                  </span>
                  <CaretRight size={12} aria-hidden />
                </summary>
                <div className="ade-project-mcp-options">
                  <div className="ade-project-mcp-options-head">
                    <button className="ade-modern-btn" type="button" disabled={locked || !explicit} onClick={() => choose(null)}>Follow project rule</button>
                    <button className="ade-modern-btn" type="button" disabled={locked || explicit?.length === 0} onClick={() => choose([])}>Turn off here</button>
                  </div>
                  {accounts.map((account) => {
                    const id = mcpProjectAccountId(account);
                    const excluded = !projectsAllowsProject(account.projects, keys, false) || off.project.includes(account.name);
                    const checked = selected.includes(id);
                    const status = excluded ? "Excluded by connection settings" : !account.enabled ? "Paused on your account"
                      : !checked ? "Off here" : !allowed(account) ? `Off on ${machine.name}` : `Allowed on ${machine.name}`;
                    const toggle = (on: boolean) => choose(on ? [...selected, id] : selected.filter((value) => value !== id));
                    const page = vendor ? `vendor-${vendor.id}` : `custom-${account.name}`;
                    return (
                      <div className="ade-project-mcp-option" key={id}>
                        <label data-ph-mask="">
                          <input type="checkbox" aria-label={account.label || account.name} checked={checked} disabled={locked || (excluded && !checked)}
                            onChange={(e) => toggle(e.target.checked)} />
                          <span><strong>{account.label || account.name}</strong>
                            <span className="ade-project-mcp-detail">{status} · {formatWhereLabel(normalizeWhereScope(account.where), machines)}</span>
                          </span>
                        </label>
                        <button type="button" className="ade-modern-btn" data-variant="ghost"
                          disabled={locked || excluded || (explicit?.length === 1 && checked)}
                          onClick={() => choose([id])}>Use only</button>
                        <button type="button" className="ade-modern-btn" data-variant="ghost"
                          onClick={() => navigate(`/settings?tab=integrations&integration=${encodeURIComponent(page)}&mcpServer=${encodeURIComponent(account.name)}`)}>{webMode ? "View" : "Manage"}</button>
                      </div>
                    );
                  })}
                  {missing.length || !accounts.length ? (
                    <p role="status" className="ade-project-mcp-note">A saved account is no longer available. Choose a replacement or follow the project rule.</p>
                  ) : null}
                </div>
              </details>
            );
          })}
        </ModernRows>
      ) : (
        <p className="ade-project-mcp-note">
          No MCP connections yet. Add one in {integrationsLink}.
        </p>
      )}
      {draft ? (
        <div className="ade-project-mcp-actions">
          {problem
            ? <Banner layout="inline" model={{ id: "project-mcp-save", tone: "error", title: problem }} />
            : <span role="status">Unsaved changes for {entry.name}</span>}
          <button type="button" className="ade-modern-btn" disabled={saving}
            onClick={() => { setDraft(null); setProblem(null); }}>Cancel</button>
          <button type="button" className="ade-modern-btn" data-tone="primary" disabled={locked}
            onClick={() => void apply()}>{saving ? "Saving…" : "Apply changes"}</button>
        </div>
      ) : null}
      <p className="ade-project-mcp-note">
        Other tools may also have their own MCP settings. Use the latest {BRAND.NAME} on each computer to apply project choices.
      </p>
    </ModernSection>
  );
}
