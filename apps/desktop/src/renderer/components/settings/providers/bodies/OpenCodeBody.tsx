/**
 * OpenCode's own page, reparented.
 *
 * OpenCode is one provider on the grid but ~40 model sources behind it, so its
 * detail page carries the sub-provider catalog (`OpenCodeSignIn`, under
 * OpenCode's own plans, `OpenCodeServices`), the local model servers, and the
 * advanced custom-provider escape hatch (`OpenCodeBody`). Sub-providers
 * open in a dialog: they are inside OpenCode, not peers of it.
 */
import React, { useState } from "react";
import { ArrowsClockwise, CaretRight, Cpu, MagnifyingGlass } from "@phosphor-icons/react";
import {
  COLORS,
  MONO_FONT,
} from "../../../lanes/laneDesignTokens";
import { ProviderLogo } from "../../../shared/ProviderLogos";
import {
  getLocalModelIdTail,
  getLocalProviderDefaultEndpoint,
  getModelById,
  LOCAL_PROVIDER_LABELS,
  parseLocalProviderFromModelId,
} from "../../../../../shared/modelRegistry";
import { isOpenCodeHouseProvider } from "../../../../../shared/opencodeProviders";
import type { OpenCodeProviderDetail } from "../../OpenCodeProviderDetailModal";
import { OpenCodeTile } from "../opencode/OpenCodeTile";
import "../opencode/openCodeAccounts.css";
import { OpenCodeCustomProvidersPanel } from "../keys/OpenCodeCustomProvidersPanel";
import type { ProvidersViewContext } from "../types";
import { ProjectConfigNote } from "../ProjectConfigNote";
import { BRAND } from "../../../../../shared/brand";

function formatLocalModelLabel(modelId: string): string {
  const descriptor = getModelById(modelId);
  if (descriptor) return descriptor.displayName;
  const provider = parseLocalProviderFromModelId(modelId);
  if (provider) {
    const tail = getLocalModelIdTail(modelId, provider);
    const brand = LOCAL_PROVIDER_LABELS[provider];
    return tail.length ? `${tail} (${brand})` : String(modelId ?? "").trim();
  }
  return String(modelId ?? "").trim();
}

/** What a provider takes, or what it already gives. */
function providerLine(provider: OpenCodeProviderDetail): string {
  if ((provider.connected || provider.hasKey) && typeof provider.modelCount === "number") {
    return provider.modelCount === 0 ? "No models" : `${provider.modelCount} model${provider.modelCount === 1 ? "" : "s"}`;
  }
  const signsIn = provider.methods.some((method) => method.type === "oauth" || method.type === "cloud");
  const takesKey = provider.methods.some((method) => method.type === "api") || Boolean(provider.envVars?.length || provider.envVar);
  return signsIn ? takesKey ? "Sign in or API key" : "Sign in" : "API key";
}

function LocalModelServers({ ctx }: { ctx: ProvidersViewContext }) {
  const ready = ctx.localRuntimes.filter((entry) => entry.runtimeAvailable || (entry.detected && entry.hasModels)).length;
  return (
    <details className="ade-oc-fold">
      <summary><CaretRight size={11} weight="bold" aria-hidden /> Local models <span>{ready ? `${ready} running` : "None running"}</span></summary>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <button
          type="button"
          className="kit-btn"
          data-size="sm"
          style={{ alignSelf: "flex-start" }}
          disabled={ctx.loading}
          onClick={() => void ctx.actions.refreshStatus({ force: true, refreshOpenCodeInventory: true })}
        >
          <ArrowsClockwise size={11} weight="bold" /> {ctx.loading ? "Checking…" : "Refresh"}
        </button>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 260px), 1fr))", gap: 8 }}>
        {ctx.localRuntimes.map((entry) => {
          const isEditing = ctx.editingLocalProvider === entry.provider;
          const isSaving = ctx.savingLocalProvider === entry.provider;
          const draft = ctx.localProviderDrafts[entry.provider];
          const hasReadyRuntime = entry.runtimeAvailable || (entry.detected && entry.hasModels);
          const needsModelLoad = !hasReadyRuntime && !entry.hasModels && (entry.health === "reachable" || entry.health === "reachable_no_models");
          const tone = hasReadyRuntime
            ? { color: COLORS.success, label: entry.hasModels ? "Ready" : "Connected" }
            : needsModelLoad
              ? { color: COLORS.warning, label: "Load a model" }
              // A local server that simply is not running is not "blocked":
              // start it and refresh. Blocked is kept for a real refusal.
              : entry.health === "unreachable"
                ? { color: COLORS.textMuted, label: "Not running" }
                : entry.blocker
                  ? { color: COLORS.warning, label: "Blocked" }
                  : { color: COLORS.textMuted, label: "Not detected" };
          const loadedModels = entry.modelIds.slice(0, 4);
          const extraModelCount = Math.max(0, entry.modelIds.length - loadedModels.length);
          const message = entry.blocker
            ? entry.blocker
            : entry.detected
              ? entry.hasModels
                ? `${entry.modelIds.length} model${entry.modelIds.length === 1 ? "" : "s"} loaded.`
                : `Load a model in ${entry.label}, then refresh.`
              : `Start ${entry.label} and load a model, then refresh.`;

          return (
            <div
              key={entry.provider}
              className="ade-oc-local"
            >
              <div className="ade-oc-local-head">
                <span className="ade-oc-tile-mark" aria-hidden><ProviderLogo family={entry.provider} size={16} /></span>
                <span className="ade-oc-tile-text">
                  <span>{entry.label}</span>
                  <small>{entry.description}</small>
                </span>
                <span className="ade-oc-tile-state" style={{ color: tone.color }}>{tone.label}</span>
              </div>

              <p className="ade-oc-hint">{message}</p>

              {isEditing && draft ? null : (
                <code className="ade-oc-local-address">{draft?.endpoint?.trim() || entry.endpoint}</code>
              )}

              {loadedModels.length > 0 ? (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {loadedModels.map((modelId) => (
                      <span key={modelId} style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "3px 8px", border: `1px solid ${COLORS.border}`, background: "color-mix(in srgb, var(--color-muted-fg) 10%, transparent)", fontSize: 10, fontFamily: MONO_FONT, color: COLORS.textPrimary }} title={modelId}>
                        <Cpu size={11} />
                        {formatLocalModelLabel(modelId)}
                      </span>
                    ))}
                    {extraModelCount > 0 ? (
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "3px 8px", border: `1px solid ${COLORS.border}`, background: "color-mix(in srgb, var(--color-muted-fg) 10%, transparent)", fontSize: 10, fontFamily: MONO_FONT, color: COLORS.textMuted }}>
                        +{extraModelCount} more
                      </span>
                    ) : null}
                </div>
              ) : null}

              {isEditing && draft ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 10, paddingTop: 4, borderTop: `1px solid ${COLORS.border}` }}>
                  <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: COLORS.textSecondary }}>
                    <input type="checkbox" checked={draft.enabled} onChange={(event) => ctx.actions.updateLocalProviderDraft(entry.provider, { enabled: event.target.checked })} />
                    Enable {entry.label}
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12, color: COLORS.textSecondary }}>
                    <span>Address</span>
                    <input value={draft.endpoint} onChange={(event) => ctx.actions.updateLocalProviderDraft(entry.provider, { endpoint: event.target.value })} placeholder={getLocalProviderDefaultEndpoint(entry.provider)} className="kit-input" style={{ width: "100%" }} />
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: COLORS.textSecondary }}>
                    <input type="checkbox" checked={draft.autoDetect} onChange={(event) => ctx.actions.updateLocalProviderDraft(entry.provider, { autoDetect: event.target.checked })} />
                    If this address doesn't answer, try the default one
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12, color: COLORS.textSecondary }}>
                    <span>Preferred model</span>
                    <select value={draft.preferredModelId} onChange={(event) => ctx.actions.updateLocalProviderDraft(entry.provider, { preferredModelId: event.target.value })} className="kit-input" style={{ width: "100%" }}>
                      <option value="">None</option>
                      {entry.modelIds.map((modelId) => (
                        <option key={modelId} value={modelId}>{formatLocalModelLabel(modelId)}</option>
                      ))}
                    </select>
                  </label>
                </div>
              ) : null}

              <div className="ade-oc-local-foot">
                {isEditing ? (
                  <>
                    <button type="button" className="kit-btn kit-btn-primary" data-size="sm" disabled={isSaving} onClick={() => void ctx.actions.saveLocalProvider(entry.provider)}>{isSaving ? "Saving…" : "Save"}</button>
                    <button type="button" className="kit-btn" data-size="sm" disabled={isSaving} onClick={ctx.actions.cancelEditingLocalRuntime}>Cancel</button>
                  </>
                ) : (
                  <>
                    {ctx.projectConfigEditable ? (
                      <button type="button" className="kit-btn" data-size="sm" onClick={() => ctx.actions.beginEditingLocalRuntime(entry.provider)}>Edit</button>
                    ) : null}
                    <button type="button" className="kit-btn" data-size="sm" disabled={ctx.loading} onClick={() => void ctx.actions.refreshStatus({ force: true })}>Test</button>
                  </>
                )}
              </div>
            </div>
          );
        })}
        </div>
      </div>
    </details>
  );
}

function AdvancedOpenCode({ ctx }: { ctx: ProvidersViewContext }) {
  if (!ctx.projectConfigEditable) {
    return (
      <ProjectConfigNote
        machineName={ctx.machineName}
        sentence="Local servers, project endpoints and model slugs are saved per project."
      />
    );
  }
  return (
    <details className="ade-oc-fold">
      <summary><CaretRight size={11} weight="bold" aria-hidden /> Advanced</summary>
      <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
        {/* Was a six-field form with two Save buttons that both lit up when
            either was touched, and no way to see or change what it had already
            written. The provider list below is readable and editable; adding
            one opens the same key sheet every other provider page uses. */}
        <OpenCodeCustomProvidersPanel ctx={ctx} />

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="ade-oc-label">Custom models</div>
          <p className="ade-oc-hint">Add models OpenCode doesn't list. Write provider/model, with commas between them.</p>
          <input aria-label="Custom models" className="kit-input" value={ctx.customModelSlugs} onChange={(e) => ctx.actions.setCustomModelSlugs(e.target.value)} placeholder="provider/model-a, provider/model-b" />
          <div>
            <button type="button" className="kit-btn" data-size="sm" disabled={ctx.savingAdvanced} onClick={() => void ctx.actions.saveCustomModelSlugs()}>{ctx.savingAdvanced ? "Saving…" : "Save"}</button>
          </div>
        </div>
      </div>
    </details>
  );
}

/** OpenCode's own settings: local model servers and the advanced ones. Its sign-in is `OpenCodeSignIn`. */
export function OpenCodeBody({ ctx }: { ctx: ProvidersViewContext }) {
  if (ctx.status === null || ctx.status.opencodeBinaryInstalled === false) return null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <LocalModelServers ctx={ctx} />
      <AdvancedOpenCode ctx={ctx} />
    </div>
  );
}

const POPULAR_FOLDED = 6;

/** The other model providers inside OpenCode, each signed in or given a key in its own dialog. */
export function OpenCodeSignIn({ ctx }: { ctx: ProvidersViewContext }) {
  const [showAll, setShowAll] = useState(false);
  const statusKnown = ctx.status !== null;
  const statusLoadFailed = !statusKnown && !ctx.loading && ctx.statusLoadError !== null;
  const installed = ctx.status?.opencodeBinaryInstalled !== false;
  const providersStale = ctx.status?.opencodeProvidersStale === true;

  if (!statusKnown && statusLoadFailed) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <p className="ade-oc-hint">Couldn't load the providers.</p>
        <button
          type="button"
          className="kit-btn"
          data-size="sm"
          style={{ alignSelf: "flex-start" }}
          disabled={ctx.loading}
          onClick={() => void ctx.actions.refreshStatus({ force: true, refreshOpenCodeInventory: true })}
        >
          <ArrowsClockwise size={12} weight="bold" /> {ctx.loading ? "Checking…" : "Try again"}
        </button>
      </div>
    );
  }

  if (!statusKnown) {
    return (
      <p className="ade-oc-hint" role="status">Checking OpenCode…</p>
    );
  }

  if (!installed) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <p className="ade-oc-hint">{BRAND.NAME} downloads OpenCode the first time you use it.</p>
        <div>
          <button
            type="button"
            className="kit-btn"
            data-size="sm"
            disabled={ctx.loading}
            onClick={() => void ctx.actions.refreshStatus({ force: true, refreshOpenCodeInventory: true })}
          >
            <ArrowsClockwise size={12} weight="bold" /> {ctx.loading ? "Checking…" : "Check again"}
          </button>
        </div>
      </div>
    );
  }

  // Zen and Go are above, with their own button.
  const others = (rows: readonly OpenCodeProviderDetail[]) => rows.filter((row) => !isOpenCodeHouseProvider(row.id));
  const connected = others(ctx.connectedOpenCodeProviders);
  const popular = others(ctx.popularOpenCodeProviders);
  const found = others(ctx.searchableOpenCodeProviders);
  const grid = (rows: readonly OpenCodeProviderDetail[]) => (
    <div className="ade-oc-tiles">
      {rows.map((row) => {
        const state = row.connected ? "Connected" : row.hasKey ? "Key saved" : null;
        return (
          <OpenCodeTile
            key={row.id}
            id={row.id}
            name={row.name}
            line={providerLine(row)}
            state={state}
            label={state ? `Open ${row.name}` : `Connect ${row.name}`}
            onOpen={() => ctx.actions.openOpenCodeProviderDetail(row.id)}
          />
        );
      })}
    </div>
  );

  return (
    <div className="ade-oc-providers">
      <div className="ade-oc-finder">
        <label>
          <MagnifyingGlass size={14} aria-hidden />
          <input
            className="kit-input"
            type="search"
            aria-label="Search providers"
            placeholder="Search providers"
            value={ctx.providerSearch}
            onChange={(event) => ctx.actions.setProviderSearch(event.target.value)}
          />
        </label>
        <button
          type="button"
          className="kit-icon-btn"
          aria-label="Refresh the provider list"
          title="Refresh the provider list"
          disabled={ctx.refreshingCatalog}
          onClick={() => void ctx.actions.refreshCatalog()}
        >
          <ArrowsClockwise size={14} className={ctx.refreshingCatalog || providersStale ? "animate-spin motion-reduce:animate-none" : undefined} />
        </button>
      </div>
      {ctx.providerSearch.trim() ? (
        found.length ? grid(found) : <p className="ade-oc-hint" role="status">No providers match.</p>
      ) : (
        <>
          {connected.length || popular.length ? null : (
            <p className="ade-oc-hint" role="status">
              {ctx.refreshingCatalog || providersStale ? "Loading providers…" : "No providers to show. Refresh the list."}
            </p>
          )}
          {connected.length ? grid(connected) : null}
          {connected.length && popular.length ? <h4>Popular</h4> : null}
          {popular.length ? grid(showAll ? popular : popular.slice(0, POPULAR_FOLDED)) : null}
          {popular.length > POPULAR_FOLDED ? (
            <button type="button" className="kit-btn" data-size="sm" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>{showAll ? "Show fewer" : "Show more"}</button>
          ) : null}
        </>
      )}
    </div>
  );
}
