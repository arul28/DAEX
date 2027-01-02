import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { settingsRouteFor } from "../../settingsManifest";
import type {
  AccountCloudLaunchesBridge,
  CloudAccountSignIn,
  CloudAccountSignIns,
  CloudCatalogProvider,
} from "../../../../../shared/accountCloudLaunches";
import type { CloudMachine } from "../../../../../shared/adeCloud";
import { isOpenCodeApiConnectionProviderId } from "../../../../../shared/apiConnections";
import { isPlanProvider, PLAN_PROVIDERS, planNeedsSignIn, savedPlanRuns } from "../../../../../shared/providerPlans";
import { refreshConnectionPreferences } from "../../../../hooks/useConnectionPreferences";
import { useCloudModelCatalog } from "../../../../state/cloudModelCatalog";
import { accountReadStamp, accountScope, isAccountReadCurrent, onAccountScopeChange } from "../../../../state/accountScopedStorage";
import { useAppStore } from "../../../../state/appStore";
import { extractError } from "../../../../lib/format";
import { useProviderPlans, type ProviderPlanState } from "../../../../lib/providerPlanSwitch";
import { Banner } from "../../../ui/notice";
import { availableProviderDescriptors } from "../descriptors";
import { ONLY_CLOUD, ProviderApiKeySheet } from "../keys/ProviderApiKeySheet";
import { providerBrand } from "../providerBrand";
import { isMachineFirstPageProvider } from "../providerPageModel";
import { nativeKeyProvider } from "../../../../../shared/types/apiCredentials";
import { NOT_SIGNED_IN_LABEL, SIGNED_IN_LABEL, UNKNOWN_LABEL } from "../providerSignInView";
import { ProviderTileView, withApiKeysTile, type ProviderTileAction } from "../ProviderTileView";
import { refreshCloudMachines, useCloudMachines, watchedCloudMachines, watchedCloudMachinesError } from "../../../remoteTargets/useCloudMachines";
import { useHomeComposerDraftStore } from "../../../home/homeLayout";
import { useLeaveSettingsForHome } from "../../useLeaveSettingsForHome";
import { CloudKeyDialog } from "./CloudKeyDialog";
import { cloudComputerForSignIn, CloudProviderSignInSheet, SignInAtFirstChatDialog } from "./CloudProviderSignInSheet";
import { BRAND } from "../../../../../shared/brand";
import "../../ProvidersSection.css";

/** These logins stay on the computer they were made on, so one made here would not reach the next chat. */
const STAYS_ON_ITS_COMPUTER: ReadonlySet<string> = new Set(["claude", "codex", "antigravity", "muse"]);
/** After a sign-in, when to read the account again: the computer saves the login there within a minute. */
const SAVED_READS_MS = [3_000, 12_000, 30_000, 60_000];
const SAVED_WINDOW_MS = SAVED_READS_MS[SAVED_READS_MS.length - 1]!;

/** The list, plus which providers' own sign-ins the account carries to ADE Cloud. */
type AccountSignIns = Awaited<ReturnType<AccountCloudLaunchesBridge["signIns"]>>;

/**
 * Settings › Providers in ADE Web, with or without a computer connected. The
 * same tiles as the Providers page of a computer, filled from the account server
 * (`GET /cloud/models`, `GET /cloud/sign-ins`). API keys save to the account
 * vault (`PUT /cloud/sign-ins/:id`) and every later cloud computer reads them.
 * A provider with its own sign-in runs it on one of the account's cloud
 * computers (`CloudProviderSignInSheet`), or at the first chat while there is
 * none; one that signs in only in ADE desktop says so. Every provider keeps its
 * tile when the account server can't be reached.
 *
 * `onOpenAccounts`: a computer of the person's own is connected, so the providers
 * that keep accounts on each computer open there, and no tile starts a sign-in on (or wakes) a cloud
 * computer in its place.
 */
export function AccountCloudProvidersPanel({ onOpenAccounts }: {
  onOpenAccounts?: (provider: string) => void;
}) {
  const navigate = useNavigate();
  const { catalog, error: catalogError, retry } = useCloudModelCatalog(true);
  const [signIns, setSignIns] = useState<AccountSignIns | null>(null);
  const [signInsError, setSignInsError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  // A change that settles makes reads still out stale: their list predates it.
  const readGeneration = useRef(0);
  const reload = useCallback(() => {
    const api = window.ade?.cloudLaunches;
    if (!api) return;
    const generation = readGeneration.current;
    const stamp = accountReadStamp();
    setSignInsError(null);
    void api.signIns().then(
      (list) => {
        if (!mountedRef.current || generation !== readGeneration.current || !isAccountReadCurrent(stamp)) return;
        setSignIns(list);
        if (!list.unknown) {
          const now = Date.now();
          setSignedInOn((current) => {
            let changed = false;
            const next: Record<string, { machine: string; at: number }> = {};
            for (const [provider, entry] of Object.entries(current)) {
              const saved = list.signIns.some((item) => item.providers.includes(provider) && item.saved);
              const carriedOn = list.carried?.[provider] === true
                && (!list.carriedOn || (list.carriedOn.enabled && list.carriedOn.providers[provider] === true));
              // Confirmed in the account, or still missing after the save window: let the account's own state show.
              if (saved || carriedOn || now - entry.at >= SAVED_WINDOW_MS - 1_000) {
                changed = true;
              } else {
                next[provider] = entry;
              }
            }
            return changed ? next : current;
          });
        }
      },
      (error: unknown) => {
        if (mountedRef.current && generation === readGeneration.current && isAccountReadCurrent(stamp)) {
          setSignInsError(extractError(error));
        }
      },
    );
  }, []);
  useEffect(() => {
    mountedRef.current = true;
    reload();
    return () => {
      mountedRef.current = false;
      readGeneration.current += 1;
    };
  }, [reload]);
  // Each answer is the whole list as the server had it then, and two rows can
  // save at once: answers can arrive out of order. One change alone applies its
  // answer; when changes overlapped, the list is read again after the last one.
  const changesInFlight = useRef(0);
  const changesOverlapped = useRef(false);
  const beginChange = useCallback(() => {
    changesInFlight.current += 1;
    if (changesInFlight.current > 1) changesOverlapped.current = true;
    const stamp = accountReadStamp();
    let settled = false;
    return (next: CloudAccountSignIns | null) => {
      if (settled) return;
      settled = true;
      readGeneration.current += 1;
      changesInFlight.current -= 1;
      if (!mountedRef.current || !isAccountReadCurrent(stamp) || changesInFlight.current > 0) return;
      // Overlapped, or this change failed (its list is unknown): read the list again.
      if (changesOverlapped.current || !next) {
        changesOverlapped.current = false;
        reload();
      } else if (next) {
        // A change answers with the keys alone: the carried sign-ins stay as last read.
        setSignIns((last) => ({ ...last, ...next }));
      }
    };
  }, [reload]);

  /** One write to the account's keys. Rejects with the reason, and the list is read again either way. */
  const changeKey = async (write: (api: AccountCloudLaunchesBridge) => Promise<CloudAccountSignIns>) => {
    const api = window.ade?.cloudLaunches;
    if (!api) throw new Error(`Reload ${BRAND.NAME} Web to change this key.`);
    const apply = beginChange();
    try {
      apply(await write(api));
    } catch (failure) {
      apply(null);
      throw failure;
    }
  };

  const [editing, setEditing] = useState<string | null>(null);
  const computers = useCloudMachines(true, { settle: false });
  const [openingProvider, setOpeningProvider] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState<{ provider: string; machine: CloudMachine | null; hasOtherComputers: boolean } | null>(null);
  /** Signed in on this page, by provider: the computer it was done on and when. */
  const [signedInOn, setSignedInOn] = useState<Record<string, { machine: string; at: number }>>({});
  useEffect(() => onAccountScopeChange(() => {
    readGeneration.current += 1;
    changesOverlapped.current = false;
    setSignIns(null);
    setSignInsError(null);
    setEditing(null);
    setOpeningProvider(null);
    setSigningIn(null);
    setSignedInOn({});
    if (accountScope()) reload();
  }), [reload]);
  useEffect(() => {
    const entries = Object.values(signedInOn);
    if (entries.length === 0) return undefined;
    const now = Date.now();
    const timers: number[] = [];
    for (const entry of entries) {
      for (const delay of SAVED_READS_MS) {
        const wait = entry.at + delay - now;
        timers.push(window.setTimeout(reload, Math.max(0, wait)));
      }
    }
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [reload, signedInOn]);
  const leaveForHome = useLeaveSettingsForHome();
  const startChatWith = (provider: CloudCatalogProvider) => {
    const listed = provider.models.some((model) => model.id === provider.defaultModelId);
    useHomeComposerDraftStore.getState().requestModel((listed ? provider.defaultModelId : provider.models[0]?.id) ?? null);
    useAppStore.getState().setShowWelcome(true);
    leaveForHome();
  };
  // The list wasn't read (the account server didn't answer): unknown, not "no computers".
  const computersUnread = computers.loadError !== null || computers.result?.state === "unreachable" || computers.result?.computersUnread === true;
  const signIn = async (provider: string) => {
    if (openingProvider) return;
    if (computersUnread) {
      computers.refresh();
      return;
    }
    const stamp = accountReadStamp();
    setOpeningProvider(provider);
    try {
      await refreshCloudMachines();
    } finally {
      if (mountedRef.current) setOpeningProvider((current) => (current === provider ? null : current));
    }
    if (!mountedRef.current || !isAccountReadCurrent(stamp)) return;
    const latest = watchedCloudMachinesError() === null ? watchedCloudMachines() : null;
    if (!latest || latest.state !== "ok" || latest.computersUnread === true) return;
    setSigningIn({
      provider,
      machine: cloudComputerForSignIn(latest.machines, latest.account),
      hasOtherComputers: latest.machines.length > 0,
    });
  };
  const signInFor = (provider: string): CloudAccountSignIn | null =>
    signIns?.signIns.find((entry) => entry.providers.includes(provider)) ?? null;
  const carried = (provider: string): boolean => {
    if (signIns?.carried?.[provider] !== true) return false;
    const on = signIns.carriedOn;
    return !on || (on.enabled && on.providers[provider] === true);
  };
  const plans = useProviderPlans();
  const sharingOff = signIns?.carriedOn?.enabled === false;
  const tiles = availableProviderDescriptors().map((descriptor) => {
    const provider = catalog?.providers.find((entry) => entry.provider === descriptor.id);
    const saved = provider ? signInFor(provider.provider) : null;
    const tile = !provider ? unlistedTile(catalog !== null, catalogError !== null) : accountTile(provider, { signIn: saved, plan: isPlanProvider(provider.provider) ? plans[provider.provider] : null, carried: carried(provider.provider), signedInOn: signedInOn[provider.provider]?.machine ?? null, read: signIns !== null, vaultUnknown: signIns?.unknown === true, sharingOff });
    return { descriptor, provider, signIn: saved, tile: onOpenAccounts ? connectedTile(descriptor.id, tile) : tile };
  });
  const retryAll = () => {
    retry();
    reload();
    computers.refresh();
  };
  const active = tiles.find(({ descriptor }) => descriptor.id === signingIn?.provider);
  const edited = tiles.find(({ descriptor }) => descriptor.id === editing);
  const editedKey = edited ? nativeKeyProvider(edited.descriptor.id) : null;
  const refreshKeys = () => {
    beginChange()(null);
    // A linked key can lose Cloud access without changing the link's revision.
    refreshConnectionPreferences();
  };

  // A subscription saved for every Cloud computer doesn't use the computers' own sign-ins there.
  const onEach = PLAN_PROVIDERS.filter((entry) => !savedPlanRuns(plans[entry])).map((entry) => (entry === "claude" ? "Claude Code, " : "Codex, ")).join("");
  return (
    <div className="ade-pv-page">
      <section className="ade-pvl" id="ai-providers" data-settings-anchor="ai-providers" data-place="ade-cloud">
        <header className="ade-pvl-head">
          <span className="ade-pvl-summary">
            {onOpenAccounts
              ? `${onEach}Antigravity and OpenCode use the sign-ins on your computers. GitHub Copilot accounts work on your computers and ${BRAND.CLOUD_NAME}. API keys saved here are available on ${BRAND.CLOUD_NAME}.`
              : sharingOff
                ? `Sign-in sharing with ${BRAND.CLOUD_NAME} is off, so provider sign-ins stay on each computer. Saved API keys still work.`
                : "Sign in once here, or when you start a chat. Your next cloud chats use the same account."}
          </span>
        </header>
        {catalogError ? (
          <Banner
            layout="inline"
            model={{
              id: "account-cloud-providers-models",
              tone: "error",
              title: "Couldn't load your provider details",
              actions: [{ label: "Try again", onClick: retryAll }],
              report: { surface: "settings_providers_account_cloud", code: "cloud_models_unavailable", technicalDetail: catalogError },
            }}
          />
        ) : null}
        {/* One failure shows once: the banner above reads these again too. */}
        {signInsError && !catalogError ? (
          <Banner
            layout="inline"
            model={{
              id: "account-cloud-providers-sign-ins",
              tone: "error",
              title: "Couldn't read your saved keys",
              actions: [{ label: "Try again", onClick: reload }],
              report: { surface: "settings_providers_account_cloud", code: "cloud_sign_ins_unavailable", technicalDetail: signInsError },
            }}
          />
        ) : null}
        {computersUnread && !catalogError && !onOpenAccounts ? (
          <Banner
            layout="inline"
            model={{
              id: "account-cloud-providers-computers",
              tone: "error",
              title: "Couldn't read your cloud computers, so you can't sign in here yet",
              actions: [{ label: "Try again", onClick: computers.refresh }],
              report: { surface: "settings_providers_account_cloud", code: "cloud_computers_unavailable", technicalDetail: computers.loadError ?? computers.result?.message ?? "unread" },
            }}
          />
        ) : null}
        <div className="ade-pvl-grid">
          {withApiKeysTile(tiles.map(({ descriptor, signIn: saved, tile }) => {
            const openCode = descriptor.id === "opencode";
            const brand = providerBrand(descriptor.id);
            const edit = tile.key && saved ? () => setEditing(descriptor.id) : undefined;
            const accounts = onOpenAccounts && isMachineFirstPageProvider(descriptor.id) ? () => onOpenAccounts(descriptor.id) : undefined;
            const action: ProviderTileAction | null = openCode
              // Its keys are on the API keys page, and an older OpenRouter key on its DAEX Cloud page and on Pi.
              ? null
              : (accounts || hasOwnKey(descriptor.id)) && edit && saved?.saved
              // The tile opens the accounts/machine-first page, so the saved key needs its own way in.
              ? { kind: "button", label: `Manage ${keyWord(descriptor.id)}`, aria: `Manage your ${descriptor.label} ${keyWord(descriptor.id)}`, run: edit }
              : tile.signsIn
                ? { kind: "button", label: "Sign in", aria: `Sign in to ${descriptor.label}`, run: () => void signIn(descriptor.id), busy: (computers.loading && !computers.result) || openingProvider === descriptor.id }
                : edit && !saved?.saved && tile.state !== "connected"
                  ? { kind: "button", label: `Add ${keyWord(descriptor.id)}`, aria: `Add your ${descriptor.label} ${keyWord(descriptor.id)}`, run: edit }
                  : null;
            return (
              <ProviderTileView
                key={descriptor.id}
                descriptor={descriptor}
                state={tile.state}
                chipLabel={tile.chipLabel}
                chipTone={tile.chipTone}
                facts={[{ text: tile.fact }]}
                accent={brand.neutral ? "var(--color-fg)" : brand.accent}
                action={action}
                onOpen={accounts ?? (isMachineFirstPageProvider(descriptor.id)
                  ? () => navigate(settingsRouteFor(`agents.provider.${descriptor.id}`, "cloud"))
                  : edit)}
                wrapFacts
              />
            );
          }))}
        </div>
      </section>
      {active && signingIn?.machine ? (
        <CloudProviderSignInSheet
          key={`${active.descriptor.id}:${signingIn.machine.instanceId}`}
          providerId={active.descriptor.id}
          providerLabel={active.descriptor.label}
          machine={signingIn.machine}
          account={computers.result?.account}
          onClose={() => setSigningIn(null)}
          onSignedIn={(name) => {
            setSignedInOn((last) => ({ ...last, [active.descriptor.id]: { machine: name, at: Date.now() } }));
            computers.refresh();
          }}
        />
      ) : active ? (
        <SignInAtFirstChatDialog
          providerLabel={active.descriptor.label}
          hasOtherComputers={signingIn?.hasOtherComputers === true}
          onStart={() => { if (active.provider) startChatWith(active.provider); }}
          onClose={() => setSigningIn(null)}
        />
      ) : null}
      {edited?.signIn && editedKey ? (
        // The account's own key: the same sheet as on the provider's page. `ONLY_CLOUD` makes DAEX Cloud
        // its target; a new Copilot token still starts on every computer (the sheet decides).
        <ProviderApiKeySheet
          provider={editedKey}
          open
          defaultWhere={ONLY_CLOUD}
          onSaved={refreshKeys}
          onDeleted={refreshKeys}
          onClose={() => setEditing(null)}
        />
      ) : edited?.signIn ? (
        <CloudKeyDialog
          key={edited.descriptor.id}
          label={edited.descriptor.label}
          keyName={edited.signIn.keyName}
          keyUrl={edited.signIn.keyUrl}
          saved={edited.signIn.saved}
          description={`It saves to your account, so every cloud computer can use ${edited.descriptor.label}.`}
          save={(key) => changeKey((api) => api.saveSignIn(edited.signIn!.id, key))}
          remove={() => changeKey((api) => api.removeSignIn(edited.signIn!.id))}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </div>
  );
}

type AccountTile = { state: string; chipLabel: string | null; chipTone: "ok" | "warn" | undefined; fact: string; key: boolean; signsIn: boolean };

const COPILOT_FACT = `Sign in with GitHub across your computers and ${BRAND.CLOUD_NAME}, or save a Copilot token`;

/** Saving one of these keys is not a sign-in: the provider has its own, and its tile opens the page or sheet for that. */
const hasOwnKey = (provider: string): boolean => provider === "codex" || provider === "antigravity" || provider === "copilot" || provider === "grok";
const keyWord = (provider: string): string => provider === "copilot" ? "token" : "key";

/** A provider the account server didn't list: still being read, not reachable now, or not on DAEX Cloud. */
function unlistedTile(listed: boolean, failed: boolean): AccountTile {
  const [state, fact] = listed ? ["not-installed", "Only on your own computers"]
    : failed ? ["unknown", "Details unavailable right now"] : ["checking", "Checking…"];
  return { state: state!, chipLabel: null, chipTone: undefined, fact: fact!, key: false, signsIn: false };
}

/** A tile while a computer is connected: accounts are its own, and other sign-ins happen on it. */
function connectedTile(provider: string, tile: AccountTile): AccountTile {
  if (tile.state === "connected") return tile;
  if (isMachineFirstPageProvider(provider)) {
    return {
      ...tile,
      state: "unknown",
      chipLabel: null,
      chipTone: undefined,
      fact: provider === "antigravity"
        ? "Manage Google sign-in on your computers, or save a Gemini API key"
        : provider === "copilot" ? COPILOT_FACT
        : "Manage accounts on your computers",
    };
  }
  return tile.signsIn ? { ...tile, signsIn: false, fact: `Sign in from ${BRAND.NAME} on your computer` } : tile;
}

/** What a provider's tile says, for how it signs in on ADE Cloud. `key`: it takes an API key here. `signsIn`: its own sign-in runs from here. */
function accountTile(
  provider: CloudCatalogProvider,
  facts: { signIn: CloudAccountSignIn | null; plan: ProviderPlanState | null; carried: boolean; signedInOn: string | null; read: boolean; vaultUnknown: boolean; sharingOff: boolean },
): AccountTile {
  const kind = provider.remoteSignIn;
  const ownKey = hasOwnKey(provider.provider);
  const key = kind === "api_key" || ownKey;
  if (provider.provider === "opencode") {
    if (provider.models.some((model) => isOpenCodeApiConnectionProviderId(model.id.split("/", 2)[1]))) {
      return { state: "connected", chipLabel: "Connected", chipTone: "ok", fact: "Uses your API keys", key: false, signsIn: false };
    }
    return {
      state: "unknown",
      chipLabel: null,
      chipTone: undefined,
      fact: facts.signIn?.saved
        ? "OpenRouter key saved. Accounts stay on each cloud computer"
        : "Zen Free needs no sign-in. Accounts stay on each cloud computer",
      key: false,
      signsIn: false,
    };
  }
  if (savedPlanRuns(facts.plan)) return { state: "connected", chipLabel: SIGNED_IN_LABEL, chipTone: "ok", fact: "On all your cloud computers", key, signsIn: false };
  if (facts.signIn?.saved && (key || !facts.sharingOff)) {
    return { state: "connected", chipLabel: ownKey ? (provider.provider === "copilot" ? "Token saved" : "Key saved") : SIGNED_IN_LABEL, chipTone: "ok", fact: ownKey ? `${facts.signIn.keyName} available for Cloud chats` : key ? `${facts.signIn.keyName} saved` : "Sign-in saved to your account", key, signsIn: false };
  }
  const codex = provider.provider === "codex";
  if (facts.plan?.enabled || codex) {
    const words = !facts.plan?.enabled ? "Signs in on each cloud computer"
      : planNeedsSignIn(facts.plan) ? "Sign-in ended. Connect it again" : "Sign in once for every cloud computer";
    return { state: "unknown", chipLabel: null, chipTone: undefined, fact: codex ? `${words}, or save an OpenAI API key` : words, key: codex, signsIn: false };
  }
  if (provider.provider === "antigravity") {
    return {
      state: "unknown",
      chipLabel: null,
      chipTone: undefined,
      fact: "Signs in with Google on each cloud computer, or save a Gemini API key",
      key: true,
      signsIn: false,
    };
  }
  if (provider.provider === "copilot") {
    return { state: "unknown", chipLabel: null, chipTone: undefined, fact: COPILOT_FACT, key: true, signsIn: false };
  }
  if (provider.provider === "grok") {
    if (facts.carried) return { state: "connected", chipLabel: SIGNED_IN_LABEL, chipTone: "ok", fact: "Sign-in saved to your account", key: true, signsIn: false };
    if (facts.signedInOn && !facts.sharingOff) return { state: "connected", chipLabel: SIGNED_IN_LABEL, chipTone: "ok", fact: `Signed in on ${facts.signedInOn}`, key: true, signsIn: false };
    if (facts.sharingOff) {
      return { state: "unknown", chipLabel: null, chipTone: undefined, fact: "Signs in on each cloud computer, or save an xAI API key", key: true, signsIn: false };
    }
    if (!facts.read) {
      return { state: "checking", chipLabel: null, chipTone: undefined, fact: "Sign in with Grok Build, or save an xAI API key", key: true, signsIn: false };
    }
    return { state: "sign-in", chipLabel: null, chipTone: undefined, fact: "Sign in with Grok Build, or save an xAI API key", key: true, signsIn: true };
  }
  if (kind === "desktop" && STAYS_ON_ITS_COMPUTER.has(provider.provider)) {
    return { state: "unknown", chipLabel: null, chipTone: undefined, fact: "Signs in on each cloud computer", key, signsIn: false };
  }
  if (facts.carried) return { state: "connected", chipLabel: SIGNED_IN_LABEL, chipTone: "ok", fact: "Sign-in saved to your account", key, signsIn: false };
  if (facts.signedInOn && !facts.sharingOff) return { state: "connected", chipLabel: SIGNED_IN_LABEL, chipTone: "ok", fact: `Signed in on ${facts.signedInOn}`, key, signsIn: false };
  if (kind === "desktop") return { state: "sign-in", chipLabel: null, chipTone: undefined, fact: `Sign in from the ${BRAND.NAME} desktop app`, key, signsIn: false };
  if (!key) {
    if (STAYS_ON_ITS_COMPUTER.has(provider.provider) || facts.sharingOff) {
      return { state: "sign-in", chipLabel: null, chipTone: undefined, fact: "Asks you to sign in when you start a chat", key, signsIn: false };
    }
    if (!facts.read) return { state: "checking", chipLabel: null, chipTone: undefined, fact: "Uses your own account", key, signsIn: false };
    return { state: "sign-in", chipLabel: null, chipTone: undefined, fact: "Uses your own account", key, signsIn: true };
  }
  const fact = facts.signIn ? `Uses your ${facts.signIn.keyName}` : "Uses an API key";
  if (!facts.read) return { state: "checking", chipLabel: null, chipTone: undefined, fact, key, signsIn: false };
  return facts.vaultUnknown
    ? { state: "unknown", chipLabel: UNKNOWN_LABEL, chipTone: undefined, fact, key, signsIn: false }
    : { state: "sign-in", chipLabel: NOT_SIGNED_IN_LABEL, chipTone: "warn", fact, key, signsIn: false };
}
