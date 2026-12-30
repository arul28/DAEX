/**
 * Settings → Agents & Models.
 *
 * A grid of providers, and one page per provider. This file owns the data —
 * one status probe, one set of handlers — and nothing about how any individual
 * provider looks: that lives in `providers/descriptors.tsx`. Before the split,
 * each provider was its own hand-written block here and the file had grown past
 * 1800 lines with six different vocabularies for "connected".
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AiConfig,
  AiApiKeyVerificationResult,
  AiProviderSignInCheck,
  AiSettingsStatus,
  ProjectConfigSnapshot,
  CursorSdkAuthEvent,
  CursorSdkAuthStatus,
} from "../../../shared/types";
import type { OpenCodeAccountActionResult, OpenCodeProviderAuthMethods } from "../../../shared/types/config";
import { isUnsupportedAdeActionError } from "../../../shared/codedError";
import { toggleDisabledProvider } from "../../../shared/providerEnablement";
import { LOCAL_PROVIDER_LABELS, type LocalProviderFamily } from "../../../shared/modelRegistry";
import { AdeCloudEntry, EverywhereGrid, ProviderGrid, providerSummary } from "./providers/ProviderList";
import { connectionKeyFor, providerSignIn } from "./providers/providerSignInCommands";
import { invalidateAiDiscoveryCache } from "../../lib/aiDiscoveryCache";
import { catalogRefreshProviderOf, refreshRuntimeCatalogsForMachine } from "../shared/ModelPicker/sharedCatalogFetch";
import { checkProviderSignIn } from "../../lib/providerSignInCheck";
import { shouldRefreshAiStatusForChatEvent } from "../../lib/aiProviderStatus";
import { showToast } from "../app/toast/toastStore";
import { OpenCodeProviderDetailModal, useOpenCodeProviderDetail } from "./OpenCodeProviderDetailModal";
import { SettingsToggle } from "./primitives";
import "./ProvidersSection.css";
import { CustomProvidersSection } from "./harnesses/CustomProvidersSection";
import { setUsageHeaderVisible, useUsageHeaderPreferences } from "../usage/usageHeaderPreferences";
import { availableProviderDescriptors, providerDescriptor } from "./providers/descriptors";
import { useProviderAccountCounts } from "./providers/accounts/useProviderInstances";
import { MachineFirstProviderPage, MachineProviderBody } from "./providers/MachineFirstProviderPage";
import { ProviderDetailPage, type ProviderComputerPart } from "./providers/ProviderDetailPage";
import { ProviderCatalogBody, ProviderDetailsBody, ProviderSignInControls } from "./providers/ProviderDetails";
import type { CursorSignInOutcome } from "./providers/ProviderSignInSheet";
import { CliSignInSheet, agentCliSignInSupported } from "./providers/CliSignInSheet";
import { TerminalSignInSheet } from "./providers/TerminalSignInSheet";
import { useAdeCloudEnabled } from "../../state/cloudAccess";
import { useProvidersPlace, useSettingsMachineScope } from "./SettingsMachineScope";
import { useSettingsProjectPin, withProjectSettingsBound } from "./ProjectCopyScope";
import { PROJECT_AI_CONFIG_ACTION, isMachineScopePin, machineScopeActionAllowed } from "../../../shared/machineScope";
import { AdeCloudProvidersView } from "./providers/cloud/AdeCloudProvidersView";
import { MachineRouted, MachineUnavailableNotice, machineSectionAvailable, useSettingsMachinePage } from "./SettingsMachinesNav";
import { signInMachineWords } from "./providers/signInSheetParts";
import { useHasActiveSignIn } from "./providers/signInTransport";
import { useProviderComputers } from "./providers/computers/providerComputers";
import { useAcpDiagnostics } from "./providers/useAcpDiagnostics";
import {
  apiKeyProviderLabel,
  apiKeySourcesOf,
  apiKeyStoreNoticeOf,
  buildLocalProviderDrafts,
  localRuntimeRows,
  openCodeCatalogOf,
  connectedOpenCodeProvidersOf,
  popularOpenCodeProvidersOf,
  searchOpenCodeProviders,
} from "./providers/providersStatusModel";
import { settingsProviderLabel } from "./providers/providerLabels";
import type { ProjectMachine } from "../../state/projectMachines";
import { isAgentCliLoginProvider, type AgentCliLoginProvider } from "../../../shared/types";

import { AlertBanner } from "./providers/providerUi";
import type { LocalProviderDraft, ProvidersViewContext, SettingsProviderId } from "./providers/types";
import { requirePin } from "../../state/repositoryScope";
import { plainErrorText } from "../../lib/plainError";
import { useProjectPageShown } from "../../lib/projectPageShown";
import { isMachineFirstPageProvider } from "./providers/providerPageModel";
import { BRAND } from "../../../shared/brand";

const PROVIDER_STATUS_FAILED = `${BRAND.NAME} couldn't read the provider status.`;

type ProvidersSectionProps = {
  /** `?provider=<id>` — which provider's page to show, if any. */
  providerParam?: string | null;
  /** Lets the settings shell keep the URL in step with the sub-view. */
  onProviderChange?: (providerId: string | null) => void;
  /** `#ai-harnesses` — scroll the Custom section into view on mount. */
  harnessesParam?: boolean;
};

/** What another computer's part of a provider's page draws (`ProviderOnComputer`). */
const PART_VIEW = { machine: MachineProviderBody, details: ProviderDetailsBody, signin: ProviderSignInControls, catalog: ProviderCatalogBody } as const;

function toastActionError(title: string, err: unknown): void {
  showToast({ tone: "error", title, message: plainErrorText(err, "That didn't work.") });
}

/**
 * Settings › Providers, for what the page is about (`useProvidersPlace`): the
 * person's computers, one of them, or ADE Cloud. Two components, so switching place never changes a component's
 * hooks (the machine scope stays This computer's on ADE Cloud, so nothing
 * above remounts).
 */
export function ProvidersSection(props: ProvidersSectionProps = {}) {
  const place = useProvidersPlace();
  const machineFirstProvider = isMachineFirstPageProvider(props.providerParam) ? props.providerParam : null;
  if (place === "ade-cloud" && !machineFirstProvider) return <AdeCloudProvidersView providerParam={props.providerParam ?? null} onProviderChange={props.onProviderChange} />;
  if (machineFirstProvider) {
    return <MachineFirstProviderPage key={machineFirstProvider} provider={machineFirstProvider} OnComputer={ProviderOnComputer} InScope={ProviderCatalogInScope} />;
  }
  return <MachineProvidersSection {...props} />;
}

/**
 * A part of a provider's page on another of the person's computers (its
 * Details, or a sign-in there): that computer's own scope (its machine route,
 * held while a sign-in runs there), and its own status, sheets and errors.
 * Nothing it does can fall through to This computer.
 */
function ProviderOnComputer({ providerId, machine, part }: { providerId: string; machine: ProjectMachine; part: ProviderComputerPart }) {
  const page = useSettingsMachinePage(machine);
  // Only a sign-in on this computer holds its part: another computer's sign-in can't keep it on screen.
  const hasActiveSignIn = useHasActiveSignIn(machine.machineId);
  const titles = [settingsProviderLabel(providerId) ?? "These settings"];
  if (!page) return null;
  if (!machineSectionAvailable("machine", page) && !hasActiveSignIn) {
    return <MachineUnavailableNotice machine={page} unavailableTitles={titles} />;
  }
  return (
    <MachineRouted page={page} titles={titles} holdWhileActiveSignIn={hasActiveSignIn}>
      <MachineProvidersSection providerParam={providerId} part={part} />
    </MachineRouted>
  );
}

/** The model providers inside OpenCode on the computer whose scope is already set: an awake cloud computer's row. */
function ProviderCatalogInScope({ providerId }: { providerId: string }) {
  return <MachineProvidersSection providerParam={providerId} part="catalog" />;
}

/**
 * `part`: the whole Providers page, or one part of a provider's page about the
 * scope's computer, rendered by `ProviderOnComputer` under that computer's
 * scope (no list, no Custom section).
 */
function MachineProvidersSection({
  providerParam = null,
  onProviderChange,
  harnessesParam = false,
  part = "page",
}: ProvidersSectionProps & { part?: "page" | ProviderComputerPart }) {
  const usageHeaderPreferences = useUsageHeaderPreferences();
  // The machine whose providers this page shows. Every runtime call below
  // carries its pin (null = the tab's binding), read through `pinRef`; the
  // page is remounted per machine, so a pin never changes under a live closure.
  const { pin, isThisMachine, machineName, machineId } = useSettingsMachineScope();
  // On a provider's page, its read of every computer: a change in another computer's part is news there too.
  const pageComputers = useProviderComputers();
  const pageComputersRef = useRef(pageComputers);
  pageComputersRef.current = pageComputers;
  // Callbacks read the pin through a ref, and effects restart only when its key changes.
  const pinKey = pin?.key ?? null;
  const pinRef = useRef(pin);
  pinRef.current = pin;
  // The AI config on this machine (local model servers, custom slugs, and the
  // providers turned off, which count for every project there) is saved
  // through a project: it goes to this repository's copy there, never the machine route (which
  // does not answer `PROJECT_AI_CONFIG_ACTION`). Everything else is the
  // computer's, on `pin`. Null with no copy there: nothing to edit.
  const projectPin = useSettingsProjectPin();
  const projectPinKey = projectPin?.key ?? null;
  const projectConfigEditable = projectPin != null
    && (!isMachineScopePin(projectPin)
      || machineScopeActionAllowed(PROJECT_AI_CONFIG_ACTION.domain, PROJECT_AI_CONFIG_ACTION.action));
  // The project's copy is read and written under a bound: its folder can sit
  // on a drive that stops answering, and the rest of the page must not wait.
  const projectCall = useCallback(<T,>(call: Promise<T>): Promise<T> =>
    withProjectSettingsBound(call, machineName, isThisMachine), [isThisMachine, machineName]);
  // Claude and Codex can hold several local logins; the row says how many so
  // the count is visible without opening the page.
  const place = useProvidersPlace();
  const accountCounts = useProviderAccountCounts(place !== "everywhere" && providerParam == null);
  const [status, setStatus] = useState<AiSettingsStatus | null>(null);
  const [projectConfigSnapshot, setProjectConfigSnapshot] = useState<ProjectConfigSnapshot | null>(null);
  const [storedProviders, setStoredProviders] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [editingLocalProvider, setEditingLocalProvider] = useState<LocalProviderFamily | null>(null);
  const [savingLocalProvider, setSavingLocalProvider] = useState<LocalProviderFamily | null>(null);
  const [localProviderDrafts, setLocalProviderDrafts] = useState<Record<LocalProviderFamily, LocalProviderDraft>>(() =>
    buildLocalProviderDrafts(null, null),
  );
  const [error, setError] = useState<string | null>(null);
  const [dismissedApiKeyStoreWarning, setDismissedApiKeyStoreWarning] = useState<string | null>(null);
  const [verifyingProvider, setVerifyingProvider] = useState<string | null>(null);
  const [verificationByProvider, setVerificationByProvider] = useState<Record<string, AiApiKeyVerificationResult>>({});
  const [authMethods, setAuthMethods] = useState<OpenCodeProviderAuthMethods | null>(null);
  const [authMethodsError, setAuthMethodsError] = useState<string | null>(null);
  const [detailProviderId, setDetailProviderId] = useState<string | null>(null);
  const [providerSearch, setProviderSearch] = useState("");
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);
  const [customModelSlugs, setCustomModelSlugs] = useState("");
  const [savingAdvanced, setSavingAdvanced] = useState(false);
  const [statusLoadError, setStatusLoadError] = useState<string | null>(null);
  const [cursorAuth, setCursorAuth] = useState<CursorSdkAuthStatus | null>(null);
  const [cursorLoginBusy, setCursorLoginBusy] = useState(false);
  const [cursorLoginUrl, setCursorLoginUrl] = useState<string | null>(null);
  const [savingDisabledFor, setSavingDisabledFor] = useState<SettingsProviderId | null>(null);
  const { acpDiagnostics, acpDiagnosticsBusy, acpDoctorBusy, acpDiagnosticsError, loadAcpDiagnostics, runAcpDoctor } = useAcpDiagnostics(pin);
  /** The sign-in sheet the tiles and the terminal fallbacks open: the headless CLI login, or a terminal. */
  const [signInRequest, setSignInRequest] = useState<
    { kind: "cli"; provider: AgentCliLoginProvider; expectedAccount: string | null } | { kind: "terminal"; provider: SettingsProviderId } | null
  >(null);
  const [signInChecks, setSignInChecks] = useState<Partial<Record<SettingsProviderId, AiProviderSignInCheck>>>({});
  const [signInCheckBusy, setSignInCheckBusy] = useState<SettingsProviderId | null>(null);
  // Which provider's page is open. Seeded and re-seeded from `?provider=`, but
  // owned here so the section works standalone (and in tests) without a router
  // that writes search params.
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(providerParam);
  const statusKnownRef = useRef(false);
  const pendingRefreshTimerRef = useRef<number | null>(null);
  // Seed the slugs field from config exactly once — saves send the full list
  // (replace semantics), so the field must start from what's persisted or a
  // save would silently wipe existing entries.
  const slugsSeededRef = useRef(false);

  useEffect(() => {
    setSelectedProviderId(providerParam);
  }, [providerParam]);

  // Custom is a section of this page now, not a sub-view: the `#ai-harnesses`
  // deeplink (and `?harnesses=1`) scroll to it instead of replacing the page.
  useEffect(() => {
    if (!harnessesParam) return;
    const frame = window.requestAnimationFrame(() => {
      document.getElementById("ai-harnesses")?.scrollIntoView?.({ block: "start" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [harnessesParam]);

  const selectProvider = useCallback((next: string | null) => {
    setSelectedProviderId(next);
    onProviderChange?.(next);
  }, [onProviderChange]);

  /**
   * `refreshProvider`: the one provider whose sign-in changed. The chat model
   * lists then re-read only that provider's, not every provider's (a full
   * refresh starts several provider processes).
   */
  const refreshStatus = useCallback(async (options?: { force?: boolean; silent?: boolean; refreshOpenCodeInventory?: boolean; refreshProvider?: SettingsProviderId }): Promise<AiSettingsStatus | null> => {
    if (!options?.silent) {
      setLoading(true);
      if (!statusKnownRef.current) setStatusLoadError(null);
    }
    setError(null);
    const reportError = (err: unknown) => setError(plainErrorText(err, PROVIDER_STATUS_FAILED));
    // Four separate reads, each shown when it lands: the tiles wait only on
    // the status, never on the config, the key list or Cursor's sign-in.
    const statusRead = window.ade.ai.getStatus({
      force: options?.force === true,
      refreshOpenCodeInventory: options?.refreshOpenCodeInventory === true,
    }, pinRef.current).then(
      (next) => {
        statusKnownRef.current = true;
        setStatusLoadError(null);
        setStatus(next as AiSettingsStatus);
        return next as AiSettingsStatus;
      },
      (err: unknown) => {
        const message = plainErrorText(err, PROVIDER_STATUS_FAILED);
        if (!statusKnownRef.current) setStatusLoadError(message);
        setError(message);
        return null;
      },
    ).finally(() => {
      if (!options?.silent) setLoading(false);
    });
    const configRead = Promise.resolve().then(() => (
      projectConfigEditable ? projectCall(window.ade.projectConfig.get(requirePin(projectPin))) : null
    )).then(
      (next) => {
        setProjectConfigSnapshot(next);
        return next;
      },
      (err: unknown) => {
        reportError(err);
        return null;
      },
    );
    const keysRead = window.ade.ai.listApiKeys(pinRef.current).then(
      (next) => setStoredProviders(next.map((entry) => entry.trim().toLowerCase()).filter(Boolean)),
      reportError,
    );
    const cursorRead = window.ade.ai.cursorAuthStatus(pinRef.current).then(
      (next) => {
        if (!next) return;
        setCursorAuth(next);
        if (next.loginInProgress) {
          setCursorLoginBusy(true);
          if (next.loginUrl) setCursorLoginUrl(next.loginUrl);
        }
      },
      () => undefined,
    );
    const [nextStatus, nextProjectConfig] = await Promise.all([statusRead, configRead, keysRead, cursorRead]);
    if (nextStatus && nextProjectConfig && editingLocalProvider == null && savingLocalProvider == null) {
      setLocalProviderDrafts(buildLocalProviderDrafts(nextProjectConfig, nextStatus));
    }
    // A forced read follows a change on this machine (a setup, a key, a
    // sign-in, a refresh). The chat's "@" menu and model picker hold their own
    // copy of this machine's model list, so read those again too, in the
    // background. An OpenCode inventory read re-probes OpenCode there as well.
    if (nextStatus && (options?.force || options?.refreshOpenCodeInventory)) {
      const catalogProvider = options.refreshOpenCodeInventory ? "opencode" : catalogRefreshProviderOf(options.refreshProvider);
      void refreshRuntimeCatalogsForMachine(pinRef.current, catalogProvider ? { refreshProvider: catalogProvider } : undefined);
    }
    // Another computer's Details or sign-in: a sign-in that finished there also
    // changes what the page's Accounts box and banner show of that computer.
    if (nextStatus && options?.force && part !== "page") void pageComputersRef.current?.signIns.askAgain([machineId]);
    return nextStatus;
  }, [editingLocalProvider, machineId, part, projectCall, projectConfigEditable, projectPin, savingLocalProvider]);

  const loadAuthMethods = useCallback(async () => {
    try {
      const result = await window.ade.ai.opencodeAuthMethods(pinRef.current);
      setAuthMethods(result.methods ?? {});
      setAuthMethodsError(null);
    } catch (err) {
      // Keep any previously loaded methods so an intermittent failure does not
      // wipe SuperGrok / ChatGPT OAuth rows mid-session.
      setAuthMethodsError(plainErrorText(err, `${BRAND.NAME} couldn't read the sign-in options.`));
    }
  }, []);

  useEffect(() => {
    // Cold paint is the plain status read: saved logins off disk and the
    // caches the main process already holds. It starts no CLI, agent or
    // server, so the page draws without waiting on any of them.
    void refreshStatus();
    // Another computer's part asks for OpenCode's sign-in options only on OpenCode's page.
    if (part === "page" || providerParam === "opencode") void loadAuthMethods();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (slugsSeededRef.current) return;
    // The project's own list, which is what a save writes; the machine
    // route's status carries no project's.
    const persisted = projectConfigSnapshot?.effective.ai?.customModelSlugs
      ?? (projectConfigEditable ? undefined : status?.customModelSlugs);
    if (!persisted) return;
    slugsSeededRef.current = true;
    // Never clobber text the user typed while the initial probe was loading.
    setCustomModelSlugs((current) => (current === "" && persisted.length ? persisted.join(", ") : current));
  }, [projectConfigEditable, projectConfigSnapshot?.effective.ai?.customModelSlugs, status?.customModelSlugs]);

  // The Cursor status feed re-subscribes only when the machine changes.
  // Re-subscribing when `refreshStatus` changes identity would re-anchor a
  // pinned feed at its live head and drop a "success" emitted in between.
  const refreshStatusRef = useRef(refreshStatus);
  refreshStatusRef.current = refreshStatus;
  // Another computer's Details: a sign-in or sign-out the page ran there changes this status.
  const detailsRevision = part === "details" ? pageComputers?.detailsRevision ?? 0 : 0;
  const seenRevisionRef = useRef(detailsRevision);
  useEffect(() => {
    if (seenRevisionRef.current === detailsRevision) return;
    seenRevisionRef.current = detailsRevision;
    void refreshStatusRef.current({ force: true, silent: true });
  }, [detailsRevision]);
  useEffect(() => {
    const unsubscribe = window.ade.ai.onCursorAuthStatus((event: CursorSdkAuthEvent) => {
      if (event.url) setCursorLoginUrl(event.url);
      if (event.state === "pending") setCursorLoginBusy(true);
      if (event.state === "success" || event.state === "error" || event.state === "cancelled" || event.state === "logged-out") {
        setCursorLoginBusy(false);
        if (event.state === "success" || event.state === "logged-out" || event.state === "cancelled") {
          setCursorLoginUrl(null);
        }
        // Cursor's sign-in says nothing about OpenCode's providers, so this
        // reads the saved logins again and leaves OpenCode's server alone;
        // only Cursor's rows in the chat model lists are read again.
        void refreshStatusRef.current({ force: true, silent: true, refreshProvider: "cursor" });
      }
      if (event.state === "error" && event.error) showToast({ tone: "error", title: "Cursor sign-in failed", message: event.error });
      if (event.state === "success") {
        showToast({ tone: "success", title: event.email ? `Signed in as ${event.email}` : "Signed in with Cursor" });
      }
    }, pinRef.current);
    return unsubscribe;
  }, [pinKey]);

  useEffect(() => {
    // A convenience refresh when this machine's chats change model state.
    // Another machine's chat feed is not subscribed here; its status refreshes
    // on open and on every action instead.
    // This computer's own chats, through its copy of the project.
    const chatPin = isThisMachine && projectPin?.kind === "local" ? projectPin : null;
    if (!chatPin) return undefined;
    const unsubscribe = window.ade.agentChat.onEvent((envelope) => {
      if (!shouldRefreshAiStatusForChatEvent(envelope)) return;
      if (pendingRefreshTimerRef.current != null) return;
      pendingRefreshTimerRef.current = window.setTimeout(() => {
        pendingRefreshTimerRef.current = null;
        void refreshStatus({ silent: true });
      }, 120);
    }, chatPin, { mode: "lifecycle" });
    return () => {
      unsubscribe();
      if (pendingRefreshTimerRef.current != null) {
        window.clearTimeout(pendingRefreshTimerRef.current);
        pendingRefreshTimerRef.current = null;
      }
    };
    // `projectPinKey` carries the copy's identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isThisMachine, projectPinKey, refreshStatus]);

  const detectedAuth = useMemo(() => status?.detectedAuth ?? [], [status?.detectedAuth]);
  // Keep provider tiles neutral while the status payload is unavailable. A
  // failed first probe must not be presented as a real "Not installed" state.
  const isInitialCheckInFlight = status == null;
  const opencodeProviders = useMemo(() => status?.opencodeProviders ?? [], [status?.opencodeProviders]);

  const apiKeySources = useMemo(() => apiKeySourcesOf(detectedAuth), [detectedAuth]);

  const hasKeyFor = useCallback(
    (providerId: string) => apiKeySources.has(providerId) || storedProviders.includes(providerId),
    [apiKeySources, storedProviders],
  );

  const localRuntimes = useMemo(
    () => localRuntimeRows(status?.availableModelIds ?? [], status?.runtimeConnections ?? {}, detectedAuth),
    [detectedAuth, status?.availableModelIds, status?.runtimeConnections],
  );

  const apiKeyStoreNotice = useMemo(() => apiKeyStoreNoticeOf(status?.apiKeyStore), [status?.apiKeyStore]);
  const visibleApiKeyStoreNotice =
    apiKeyStoreNotice && dismissedApiKeyStoreWarning !== apiKeyStoreNotice.message
      ? apiKeyStoreNotice
      : null;
  // The keychain prompt takes focus from this window, and answering it gives
  // focus back. Read the status again then, so the keys show without a manual
  // refresh. The listener exists only while the check waits.
  const pageShown = useProjectPageShown();
  const secureStorageChecking = status?.apiKeyStore?.secureStorageChecking === true;
  useEffect(() => {
    if (!pageShown || !secureStorageChecking) return undefined;
    const onFocus = () => {
      void refreshStatusRef.current({ force: true, silent: true });
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [pageShown, secureStorageChecking]);

  const openCodeCatalog = useMemo(
    () => openCodeCatalogOf(opencodeProviders, authMethods, hasKeyFor),
    [authMethods, opencodeProviders, hasKeyFor],
  );

  const connectedOpenCodeProviders = useMemo(() => connectedOpenCodeProvidersOf(openCodeCatalog), [openCodeCatalog]);

  const popularOpenCodeProviders = useMemo(
    () => popularOpenCodeProvidersOf(openCodeCatalog, authMethods),
    [openCodeCatalog, authMethods],
  );

  const searchableOpenCodeProviders = useMemo(
    () => searchOpenCodeProviders(openCodeCatalog, providerSearch),
    [openCodeCatalog, providerSearch],
  );

  const detailProvider = useOpenCodeProviderDetail(detailProviderId, openCodeCatalog);
  const openProviderDetail = useCallback((id: string) => {
    // Always use the unified provider modal (OAuth + API key), including Kimi.
    setDetailProviderId(id);
  }, []);

  /** A key change inside OpenCode. A computer too old for it says so, and nothing changes there. */
  const changeOpenCodeKey = useCallback(async (change: () => Promise<OpenCodeAccountActionResult>, failure: string) => {
    const result = await change().catch((err: unknown) => {
      if (!isUnsupportedAdeActionError(err)) throw err;
      throw new Error(`Update ${BRAND.NAME} on ${signInMachineWords(isThisMachine, machineName)} to change this. Nothing was changed.`);
    });
    if (!result.ok) throw new Error(result.error || failure);
  }, [isThisMachine, machineName]);

  const deleteApiKey = useCallback(async (provider: string) => {
    try {
      // This also removes the saved key, after it checks that no session uses
      // it. `ai.deleteApiKey` skips that check, so it is never the way around an old computer.
      await changeOpenCodeKey(
        () => window.ade.ai.clearOpencodeProviderKey({ providerId: provider }, pinRef.current),
        "OpenCode could not remove the provider key.",
      );
      invalidateAiDiscoveryCache();
      showToast({ tone: "success", title: `${apiKeyProviderLabel(provider)} disconnected` });
      setVerificationByProvider((prev) => {
        const next = { ...prev };
        delete next[provider];
        return next;
      });
      await refreshStatus({ force: true, refreshOpenCodeInventory: true });
    } catch (err) {
      toastActionError("Couldn't disconnect", err);
      // Re-throw so nested modals (detail overlay) can show the failure in-dialog.
      throw err instanceof Error ? err : new Error(String(err));
    }
  }, [changeOpenCodeKey, refreshStatus]);

  const verifyApiKey = useCallback(async (provider: string) => {
    setVerifyingProvider(provider);
    setVerificationByProvider((prev) => {
      const next = { ...prev };
      delete next[provider];
      return next;
    });
    try {
      invalidateAiDiscoveryCache();
      const result = await window.ade.ai.verifyApiKey(provider, pinRef.current);
      invalidateAiDiscoveryCache();
      await refreshStatus({ force: true, refreshOpenCodeInventory: true });
      setVerificationByProvider((prev) => ({ ...prev, [provider]: result }));
      if (result.ok) {
        showToast({ tone: "success", title: `${provider} connection verified` });
      } else {
        showToast({ tone: "error", title: `${provider} verification failed`, message: result.message || undefined });
      }
    } catch (err) {
      toastActionError("Couldn't verify the key", err);
    } finally {
      setVerifyingProvider(null);
    }
  }, [refreshStatus]);

  const loginWithCursor = useCallback(async (): Promise<CursorSignInOutcome> => {
    setCursorLoginBusy(true);
    try {
      const result = await window.ade.ai.cursorAuthLogin(pinRef.current);
      if (!result.ok) {
        showToast({ tone: "error", title: "Cursor sign-in failed", message: result.error || undefined });
        return { ok: false, error: result.error || "Cursor sign-in failed." };
      }
      setVerifyingProvider("cursor");
      invalidateAiDiscoveryCache();
      // The key check is Cursor's sign-in check: it asks Cursor itself.
      const verification = await window.ade.ai.verifyApiKey("cursor", pinRef.current);
      invalidateAiDiscoveryCache();
      await refreshStatus({ force: true, refreshProvider: "cursor" });
      setVerificationByProvider((prev) => ({ ...prev, cursor: verification }));
      setSignInChecks((prev) => ({
        ...prev,
        cursor: {
          provider: "cursor",
          state: verification.ok ? "signed-in" : "unknown",
          reason: verification.ok ? null : verification.message || null,
          account: result.email ?? null,
          checkedAt: verification.verifiedAt,
        },
      }));
      if (verification.ok) {
        showToast({ tone: "success", title: result.email ? `Signed in as ${result.email}` : "Cursor connection verified" });
        setCursorLoginUrl(null);
        return { ok: true, email: result.email ?? null };
      }
      showToast({ tone: "error", title: "Cursor verification failed", message: verification.message || undefined });
      return { ok: false, error: verification.message || "Cursor verification failed." };
    } catch (err) {
      const message = plainErrorText(err, `${BRAND.NAME} couldn't sign in to Cursor.`);
      showToast({ tone: "error", title: "Cursor sign-in failed", message });
      return { ok: false, error: message };
    } finally {
      setCursorLoginBusy(false);
      setVerifyingProvider(null);
    }
  }, [refreshStatus]);

  const logoutCursor = useCallback(async () => {
    try {
      const result = await window.ade.ai.cursorAuthLogout(pinRef.current);
      if (!result.ok) {
        showToast({ tone: "error", title: "Cursor sign-out failed", message: result.error || undefined });
        return;
      }
      invalidateAiDiscoveryCache();
      await refreshStatus({ force: true, refreshProvider: "cursor" });
      setVerificationByProvider((prev) => {
        const next = { ...prev };
        delete next.cursor;
        return next;
      });
      setSignInChecks((prev) => {
        const next = { ...prev };
        delete next.cursor;
        return next;
      });
      showToast({ tone: "success", title: "Signed out of Cursor" });
    } catch (err) {
      toastActionError("Couldn't sign out of Cursor", err);
    }
  }, [refreshStatus]);

  const cancelCursorLogin = useCallback(async () => {
    try {
      await window.ade.ai.cursorAuthCancel(pinRef.current);
    } catch (err) {
      toastActionError("Couldn't cancel Cursor sign-in", err);
    } finally {
      setCursorLoginBusy(false);
    }
  }, []);

  const handleRefreshCatalog = useCallback(async () => {
    setRefreshingCatalog(true);
    try {
      await window.ade.ai.refreshModelsDev(pinRef.current);
      await refreshStatus({ force: true, refreshOpenCodeInventory: true });
    } catch (err) {
      toastActionError("Couldn't refresh the model catalog", err);
    } finally {
      setRefreshingCatalog(false);
    }
  }, [refreshStatus]);

  /** After an account inside OpenCode changed. It shows nothing by itself: the change says what it did. */
  const refreshOpenCodeAccounts = useCallback(async () => {
    // OpenCode's own sign-in check asks its server for the provider list again
    // on the page's machine (what the inventory refresh here did), drops the
    // renderer's caches, and records the verdict; the read after it is fresh.
    const check = await checkProviderSignIn("opencode", pinRef.current);
    setSignInChecks((prev) => ({ ...prev, opencode: check }));
    const next = await refreshStatus({ force: true, silent: true });
    void loadAuthMethods();
    return next;
  }, [refreshStatus, loadAuthMethods]);

  const handleSubscriptionConnected = useCallback(async (providerId: string, providerName: string) => {
    const next = await refreshOpenCodeAccounts();
    const modelCount = next?.opencodeProviders?.find((p) => p.id === providerId)?.modelCount;
    showToast({
      tone: "success",
      title: `${providerName} connected`,
      message: modelCount ? `${modelCount} model${modelCount === 1 ? "" : "s"} in OpenCode` : undefined,
    });
  }, [refreshOpenCodeAccounts]);

  const saveCustomModelSlugs = useCallback(async () => {
    const slugs = customModelSlugs.split(",").map((s) => s.trim()).filter(Boolean);
    setSavingAdvanced(true);
    try {
      await projectCall(window.ade.ai.updateConfig({
        customModelSlugs: slugs,
      }, requirePin(projectPin)));
      invalidateAiDiscoveryCache();
      showToast({ tone: "success", title: "Custom models saved" });
      await refreshStatus({ force: true, refreshOpenCodeInventory: true });
    } catch (err) {
      toastActionError("Couldn't save custom model slugs", err);
    } finally {
      setSavingAdvanced(false);
    }
  }, [projectCall, projectPin, customModelSlugs, refreshStatus]);

  const updateLocalProviderDraft = useCallback((
    provider: LocalProviderFamily,
    patch: Partial<LocalProviderDraft>,
  ) => {
    setLocalProviderDrafts((prev) => ({
      ...prev,
      [provider]: {
        ...prev[provider],
        ...patch,
      },
    }));
  }, []);

  const beginEditingLocalRuntime = useCallback((provider: LocalProviderFamily) => {
    setEditingLocalProvider(provider);
  }, []);

  const cancelEditingLocalRuntime = useCallback(() => {
    setEditingLocalProvider(null);
    setLocalProviderDrafts(buildLocalProviderDrafts(projectConfigSnapshot, status));
  }, [projectConfigSnapshot, status]);

  const saveLocalProvider = useCallback(async (provider: LocalProviderFamily) => {
    const draft = localProviderDrafts[provider];
    if (!draft) return;
    setSavingLocalProvider(provider);
    try {
      await projectCall(window.ade.ai.updateConfig({
        localProviders: {
          [provider]: {
            enabled: draft.enabled,
            endpoint: draft.endpoint.trim(),
            autoDetect: draft.autoDetect,
            preferredModelId: draft.preferredModelId.trim() || null,
          },
        } as AiConfig["localProviders"],
      }, requirePin(projectPin)));
      invalidateAiDiscoveryCache();
      showToast({ tone: "success", title: `${LOCAL_PROVIDER_LABELS[provider]} settings saved` });
      setEditingLocalProvider(null);
      await refreshStatus({ force: true });
    } catch (err) {
      toastActionError("Couldn't save settings", err);
    } finally {
      setSavingLocalProvider(null);
    }
  }, [projectCall, projectPin, localProviderDrafts, refreshStatus]);

  const disabledProviders = useMemo(
    () => new Set((projectConfigSnapshot?.effective.ai?.disabledProviders ?? []).map((id) => id.toLowerCase())),
    [projectConfigSnapshot],
  );

  const setProviderDisabled = useCallback(async (
    provider: SettingsProviderId,
    disabled: boolean,
  ) => {
    const descriptor = providerDescriptor(provider);
    setSavingDisabledFor(provider);
    try {
      // The whole authoritative list, not a delta: `mergeAiConfig` replaces
      // this field, so a patch carrying only the change could never re-enable
      // anything.
      await projectCall(window.ade.ai.updateConfig({
        disabledProviders: toggleDisabledProvider(
          projectConfigSnapshot?.effective.ai ?? null,
          provider,
          disabled,
        ),
      } as Partial<AiConfig>, requirePin(projectPin)));
      invalidateAiDiscoveryCache();
      showToast({ tone: "success", title: `${descriptor?.label ?? provider} ${disabled ? "disabled" : "enabled"}` });
      await refreshStatus({ force: false, silent: true });
      // The computer's chats drop or regain the provider in their model lists.
      void refreshRuntimeCatalogsForMachine(projectPin);
    } catch (err) {
      toastActionError("Couldn't update the provider", err);
    } finally {
      setSavingDisabledFor(null);
    }
  }, [projectCall, projectPin, projectConfigSnapshot, refreshStatus]);

  const openSignIn = useCallback((provider: SettingsProviderId) => {
    if (isAgentCliLoginProvider(provider) && agentCliSignInSupported()) {
      setSignInRequest({
        kind: "cli",
        provider,
        // The account the machine named before this sign-in, if it names one.
        expectedAccount: status?.providerConnections?.[provider]?.accountEmail ?? null,
      });
      return;
    }
    if (providerSignIn(provider)) setSignInRequest({ kind: "terminal", provider });
  }, [status?.providerConnections]);

  // Runs only on a click (Re-check) or right after a sign-in, never on a
  // timer: the check can start the provider's CLI or agent.
  const verifySignIn = useCallback(async (provider: SettingsProviderId): Promise<AiProviderSignInCheck> => {
    setSignInCheckBusy(provider);
    try {
      const check = await checkProviderSignIn(provider, pinRef.current);
      setSignInChecks((prev) => ({ ...prev, [provider]: check }));
      await refreshStatus({ force: true, silent: true, refreshProvider: provider });
      return check;
    } finally {
      setSignInCheckBusy((current) => (current === provider ? null : current));
    }
  }, [refreshStatus]);

  // No OpenCode catalog cached yet (first run, or a cache from an older
  // layout): the provider list is only the fallback names until OpenCode's
  // server is asked once. That starts a server, so only its page asks.
  const openCodeColdProbeRef = useRef(false);
  const openCodePageOpen = selectedProviderId === "opencode";
  const openCodeCatalogCold = Boolean(status?.opencodeBinaryInstalled && !status.opencodeProviders?.length);
  useEffect(() => {
    if (!openCodePageOpen || !openCodeCatalogCold || openCodeColdProbeRef.current) return;
    openCodeColdProbeRef.current = true;
    void refreshStatus({ refreshOpenCodeInventory: true, silent: true }).then(() => loadAuthMethods());
  }, [loadAuthMethods, openCodeCatalogCold, openCodePageOpen, refreshStatus]);

  // What the project's copy saves is read from it: the machine route's status
  // carries the machine scope's own (empty) lists, and a write is a whole
  // list, so it may only be built from the project's.
  const projectConfigLoaded = projectConfigEditable && projectConfigSnapshot != null;
  const machineScoped = isMachineScopePin(pin);
  const viewStatus = useMemo((): AiSettingsStatus | null => {
    if (!status || !projectConfigLoaded || !machineScoped) return status;
    const ai = projectConfigSnapshot?.effective.ai;
    return { ...status, customProviders: ai?.customProviders ?? [], customModelSlugs: ai?.customModelSlugs ?? [] };
  }, [machineScoped, projectConfigLoaded, projectConfigSnapshot, status]);
  const ctx = useMemo((): ProvidersViewContext => ({
    status: viewStatus,
    projectConfigSnapshot,
    projectConfigEditable: projectConfigLoaded,
    projectPin,
    machineName,
    loading,
    statusLoadError,
    isInitialCheckInFlight,
    storedProviders,
    apiKeySources,
    hasKeyFor,
    verificationByProvider,
    verifyingProvider,
    cursorAuth,
    cursorLoginBusy,
    cursorLoginUrl,
    authMethods,
    authMethodsError,
    openCodeCatalog,
    connectedOpenCodeProviders,
    popularOpenCodeProviders,
    searchableOpenCodeProviders,
    providerSearch,
    refreshingCatalog,
    localRuntimes,
    localProviderDrafts,
    editingLocalProvider,
    savingLocalProvider,
    customModelSlugs,
    savingAdvanced,
    disabledProviders,
    savingDisabledFor,
    acpDiagnostics,
    acpDiagnosticsBusy,
    acpDoctorBusy,
    acpDiagnosticsError,
    signInChecks,
    signInCheckBusy,
    actions: {
      refreshStatus,
      loadAuthMethods,
      setError: (message) => { if (message) showToast({ tone: "error", title: "Something went wrong", message }); },
      deleteApiKey,
      verifyApiKey,
      loginWithCursor,
      logoutCursor,
      cancelCursorLogin,
      setProviderSearch,
      refreshCatalog: handleRefreshCatalog,
      openOpenCodeProviderDetail: openProviderDetail,
      updateLocalProviderDraft,
      beginEditingLocalRuntime,
      cancelEditingLocalRuntime,
      saveLocalProvider,
      setCustomModelSlugs,
      saveCustomModelSlugs,
      setProviderDisabled,
      loadAcpDiagnostics,
      runAcpDoctor,
      openSignIn,
      verifySignIn,
    },
  }), [
    projectConfigLoaded, projectPin, machineName,
    apiKeySources, authMethods, authMethodsError, beginEditingLocalRuntime, cancelCursorLogin,
    cancelEditingLocalRuntime, connectedOpenCodeProviders, cursorAuth, cursorLoginBusy,
    cursorLoginUrl, customModelSlugs, deleteApiKey,
    editingLocalProvider, handleRefreshCatalog, hasKeyFor, isInitialCheckInFlight,
    loadAuthMethods, loading, localProviderDrafts, localRuntimes, loginWithCursor, logoutCursor,
    openCodeCatalog, openProviderDetail, popularOpenCodeProviders,
    projectConfigSnapshot, providerSearch, refreshStatus, refreshingCatalog,
    saveCustomModelSlugs, saveLocalProvider, savingAdvanced,
    savingLocalProvider, searchableOpenCodeProviders,
    viewStatus, statusLoadError, storedProviders, updateLocalProviderDraft,
    verificationByProvider, verifyApiKey, verifyingProvider,
    disabledProviders, savingDisabledFor, setProviderDisabled, acpDiagnostics, acpDiagnosticsBusy,
    acpDoctorBusy, acpDiagnosticsError, loadAcpDiagnostics, runAcpDoctor, openSignIn,
    signInChecks, signInCheckBusy, verifySignIn,
  ]);

  const descriptors = useMemo(() => availableProviderDescriptors(), []);
  const selectedDescriptor = selectedProviderId
    ? descriptors.find((descriptor) => descriptor.id === selectedProviderId) ?? null
    : null;

  // An ACP provider's CLI facts are read by the computer's panel on its page
  // (`ProviderDetailPage`), never for the grid: that would spawn four CLIs to
  // draw four tiles.

  const Grid = place === "everywhere" ? EverywhereGrid : ProviderGrid;
  const cloudOn = useAdeCloudEnabled();

  const terminalSignIn = signInRequest?.kind === "terminal" ? providerSignIn(signInRequest.provider) : null;

  const PartView = part === "page" ? null : PART_VIEW[part];
  return (
    // The `ai-providers` anchor lives on the section below. This wrapper is
    // layout only — giving it the id too would put the anchor in the DOM twice.
    <div className={selectedDescriptor ? "ade-pv-detail" : "ade-pv-page"}>
      {error && (
        <AlertBanner tone="error" message={error} onDismiss={() => setError(null)} />
      )}

      {visibleApiKeyStoreNotice && (
        <AlertBanner
          tone={visibleApiKeyStoreNotice.tone}
          message={visibleApiKeyStoreNotice.message}
          onDismiss={() => setDismissedApiKeyStoreWarning(visibleApiKeyStoreNotice.message)}
        />
      )}

      {selectedDescriptor && PartView ? (
        <PartView descriptor={selectedDescriptor} ctx={ctx} />
      ) : selectedDescriptor ? (
        <div id={`ai-provider-${selectedDescriptor.id}`}>
          <ProviderDetailPage
            // One page per provider: nothing picked or open on one carries to the next.
            key={selectedDescriptor.id}
            descriptor={selectedDescriptor}
            ctx={ctx}
            OnComputer={ProviderOnComputer}
          />
        </div>
      ) : (
        <section className="ade-pvl" id="ai-providers" data-settings-anchor="ai-providers" data-settings-group="Connections">
          <header className="ade-pvl-head">
            <span className="ade-pvl-summary">
              {place === "everywhere" ? "Your accounts, on every computer" : providerSummary(descriptors, ctx)}
            </span>
            <label className="ade-pv-usage-toggle">
              Show usage in header
              <SettingsToggle
                label="Show usage in header"
                checked={usageHeaderPreferences.showInHeader}
                onChange={(next) => setUsageHeaderVisible(next)}
              />
            </label>
          </header>
          <Grid
            descriptors={descriptors}
            ctx={ctx}
            accountCounts={accountCounts as Partial<Record<string, number>>}
            onOpen={selectProvider}
          />
          {cloudOn && (place === "everywhere" || place === "only") ? <AdeCloudEntry /> : null}
        </section>
      )}

      {selectedDescriptor || part !== "page" ? null : <CustomProvidersSection status={status} storedProviders={storedProviders} />}

      {signInRequest?.kind === "cli" ? (
        <CliSignInSheet
          provider={signInRequest.provider}
          providerLabel={providerDescriptor(signInRequest.provider)?.label ?? signInRequest.provider}
          pin={pin}
          isThisMachine={isThisMachine}
          machineName={machineName}
          expectedAccount={signInRequest.expectedAccount}
          onClose={(changed, signedIn) => {
            const provider = signInRequest.provider;
            setSignInRequest(null);
            if (!changed) return;
            // The "login changed" path and the provider's own check, or only a fresh read.
            void (signedIn ? verifySignIn(provider) : refreshStatus({ force: true, silent: true, refreshProvider: provider }));
          }}
        />
      ) : null}

      {signInRequest?.kind === "terminal" && terminalSignIn ? (
        <TerminalSignInSheet
          pin={pin}
          isThisMachine={isThisMachine}
          machineName={machineName}
          providerId={signInRequest.provider}
          providerLabel={terminalSignIn.label}
          command={terminalSignIn.command}
          toolType={terminalSignIn.toolType}
          onClose={() => {
            setSignInRequest(null);
            void refreshStatus({ force: true, silent: true });
          }}
          onSignedIn={() => {
            showToast({ tone: "success", title: `Signed in to ${terminalSignIn.label}` });
            // The "login changed" path, then the provider's own check.
            void verifySignIn(signInRequest.provider);
          }}
          checkSignedIn={async () => {
            // Polled while the sheet is open, so only the status read, which
            // reads the saved login off disk. `authAvailable` is the credential
            // the login just wrote: the moment worth closing on.
            const next = await window.ade.ai.getStatus({ force: true }, pin).catch(() => null);
            const key = connectionKeyFor(signInRequest.provider);
            return key !== null && next?.providerConnections?.[key]?.authAvailable === true;
          }}
        />
      ) : null}

      {detailProvider ? (
        <OpenCodeProviderDetailModal
          provider={detailProvider}
          keySource={apiKeySources.get(detailProvider.id)
            ?? (storedProviders.includes(detailProvider.id) ? "store" : detailProvider.credentialSource)}
          verification={verificationByProvider[detailProvider.id]}
          verifying={verifyingProvider === detailProvider.id}
          authMethodsError={authMethodsError}
          onClose={() => setDetailProviderId(null)}
          onConnected={() => void handleSubscriptionConnected(detailProvider.id, detailProvider.name)}
          onAccountsChanged={() => void refreshOpenCodeAccounts()}
          onRetryAuthMethods={() => void loadAuthMethods()}
          onSaveKey={async (key) => {
            await changeOpenCodeKey(
              () => window.ade.ai.setOpencodeProviderKey({ providerId: detailProvider.id, key }, pin),
              "OpenCode rejected the provider key.",
            );
            invalidateAiDiscoveryCache();
            setVerificationByProvider((prev) => {
              const next = { ...prev };
              delete next[detailProvider.id];
              return next;
            });
            showToast({ tone: "success", title: `${detailProvider.name} key saved` });
            await refreshStatus({ force: true, refreshOpenCodeInventory: true });
          }}
          onDeleteKey={async () => {
            await deleteApiKey(detailProvider.id);
          }}
          onVerifyKey={async () => {
            await verifyApiKey(detailProvider.id);
          }}
        />
      ) : null}
    </div>
  );
}
