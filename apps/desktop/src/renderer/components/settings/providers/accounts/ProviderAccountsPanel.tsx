import { Link as CloudSettingsLink } from "react-router-dom";
import { settingsRouteFor as cloudRouteFor } from "../../../../../shared/settingsManifest";
import { useProviderPlan } from "../../../../lib/providerPlanSwitch";
/**
 * Settings → Agents & Models → Claude Code / Codex CLI → Accounts.
 *
 * One machine can hold several logins for these two providers, because both
 * keep their whole signed-in identity inside one config directory and both
 * honour an env var that names it. This panel is the only place that set of
 * accounts is visible: which ones exist, which one new chats use, how much room
 * each has left, and how to add another without disturbing the ones already
 * signed in.
 *
 * Layout: one slim routing strip (smart balance for Claude; on a provider's
 * page it is each computer's, in its Details), then one card per account in a
 * responsive grid, so a wide window shows accounts side by side
 * instead of stretching one row across it. Each card's usage IS the top-bar
 * popover's `UsageAccountRow` (email, pace pill, reset credit, meters), so the
 * two surfaces draw one account the same way.
 *
 * On a provider's page each account, key and saved API connection has a switch
 * for new chats. Off never moves the default: new chats stop until the person
 * picks another one.
 *
 * With `where` (the provider page), each card also names the computers its
 * account is on, and the accounts that are only on other computers follow.
 * "Add account" then asks which computer the sign-in runs on.
 *
 * The routing switch is gated on the fact that makes it meaningful — smart
 * balance for Claude on there being more than one account — because an inert
 * switch still reads as a promise.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowsClockwise, EyeSlash } from "@phosphor-icons/react";
import { COLORS, SANS_FONT } from "../../../lanes/laneDesignTokens";
import { ProviderPanel } from "../../providerSectionPrimitives";
import { confirmDialog, promptDialog } from "../../../ui/dialog";
import { Banner } from "../../../ui/notice/Banner";
import { useUsageSnapshot } from "../../../usage/useUsageSnapshot";
import { usePrefersReducedMotion } from "../../../../hooks/usePrefersReducedMotion";
import {
  countProviderLogins,
  isBaseProviderInstance,
  providerAccountDisplayName,
  providerAccountName,
  providerInstanceHasAccount,
  type ProviderInstance,
  type ProviderInstanceProvider,
  type ProviderInstanceSettings,
} from "../../../../../shared/types/providerInstances";
import { accountLimitRow, accountSignedOut, providerInstanceUsesOutsideLogin } from "./accountPresentation";
import { AccountCard, type CardState, type ClaudeAccountSettingPatch, type RowMenuAction } from "./AccountCard";
import { useAccountSignInSheet } from "../AccountSignInSheet";
import { announceProviderAccounts, pinnedProviderInstances, useProviderInstances } from "./useProviderInstances";
import { useProvidersPlace, useSettingsMachineScope } from "../../SettingsMachineScope";
import { checkProviderSignIn } from "../../../../lib/providerSignInCheck";
import { providerActionMessage } from "../providerErrorMessage";
import { CompactionSettings } from "../CompactionSettings";
import { isClaudePassAccountId } from "../../../../../shared/types/providerLogins";
import { BRAND } from "../../../../../shared/brand";
import { AccountPlaces, AccountRows, AskComputersButton, choosesComputers, type AccountsWhere } from "../computers/AccountPlaces";
import { AddAccountMenu } from "../computers/ComputerMenus";
import { picksComputers } from "../computers/AccountComputersMenu";
import { ElsewhereAccountCard } from "./ElsewhereAccountCard";
import { pageRemoveLoginTarget, removeLoginTargets, removeOwnLoginFlow, type RemoveLoginTarget } from "../computers/removeOwnLogin";
import { accountOfInstance, countedAccounts, linkedAccountTarget, ownComputersOf, signsInOnEach, type AccountCardRef, type ProviderAccount, type SignInComputer } from "../computers/computerSignInsModel";
import { useProviderComputers } from "../computers/providerComputers";
import { RoutingSwitches, routingSwitchesShown } from "./routingSwitches";
import { useAccountProviderKeys, useKeyPlace, type ProviderKeyState } from "../keys/useAccountProviderKeys";
import type { MachineFirstSettingsProvider } from "../providerPageModel";
import { signInMachineWords } from "../signInSheetParts";
import { AddApiKeyButton, ApiKeyAccountCard, ApiKeySuggestionCard, EnvironmentKeyCard, ExtraKeyCards, useApiKeySheet, useKeySuggestion } from "./ApiKeyAccountCard";
import { ACCOUNT_SOURCE, accountConnectionId, KEY_SOURCE_LABEL, keyConnectionId } from "./connectionChoices";
import { ConnectionDefaults, ConnectionOffNote, ConnectionSwitch, type ConnectionSource } from "./connectionParts";
import { ConnectionProblems, ConnectionRows, DefaultMismatch } from "./ConnectionRows";
import { keyChoice, outsideLogins, SMART_BALANCE_BLOCKS_KEY } from "./keyChoice";
import { useHarnessConnections } from "./useHarnessConnections";
import type { ConnectionId, ConnectionSelection } from "../../../../../shared/connectionPreferences";

/**
 * An account in a sentence: its email, or "this account" when it has none.
 * `startsSentence` capitalizes the fallback.
 */
function accountPhrase(instance: ProviderInstance, startsSentence = false): string {
  return instance.account?.email?.trim() || (startsSentence ? "This account" : "this account");
}

const CARD_MIN_WIDTH = 290;
const CARD_GAP = 10;

/** Only an unused slot (for example, a cancelled add) can be reused for Add account. */
function hasAccountCard(instance: ProviderInstance): boolean {
  return providerInstanceHasAccount(instance) || instance.previouslySignedIn === true || Boolean(instance.nickname);
}

/**
 * How many card columns the grid uses. As many as fit, then evened out over
 * the rows: four cards that fit three across go two by two instead of three
 * and a widow, and two cards never leave an empty column beside them.
 */
function balancedColumns(count: number, width: number): number {
  if (count <= 1 || width <= 0) return 1;
  const fit = Math.max(1, Math.floor((width + CARD_GAP) / (CARD_MIN_WIDTH + CARD_GAP)));
  const rows = Math.ceil(count / Math.min(fit, count));
  return Math.ceil(count / rows);
}

/** The grid's content width, kept current as the window resizes. */
function useElementWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    setWidth(node.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width;
      if (next !== undefined) setWidth(next);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** One read for the cards, the account chooser and the selected computer's status. */
export function useMachineAccounts(provider: ProviderInstanceProvider, readSnapshot = true) {
  const { pin } = useSettingsMachineScope();
  const accounts = useProviderInstances(provider);
  const { snapshot } = useUsageSnapshot({ pin, readSnapshot });
  const instances = useMemo(() => provider === "claude"
    ? accounts.instances.filter((entry) => !isClaudePassAccountId(entry.id))
    : accounts.instances, [accounts.instances, provider]);
  return { ...accounts, instances, snapshot };
}

/** The page's computer's API key for `provider`. This computer's is read through desktop IPC, so without a pin. */
export function useMachineProviderKeys(provider: MachineFirstSettingsProvider, enabled = true): ProviderKeyState {
  const { pin, isThisMachine } = useSettingsMachineScope();
  return useAccountProviderKeys({ provider, pin: isThisMachine ? null : pin, place: useKeyPlace(), enabled });
}

type AccountsPanelProps = {
  provider: ProviderInstanceProvider;
  providerLabel: string;
  /** The provider's own sign-in on the page's machine. Never folded: it can hold an open sheet. */
  signIn?: React.ReactNode;
  /** Where the page's "Sign in" goes: the empty default account's card while it stands in for `signIn`. */
  signInAnchorRef?: React.MutableRefObject<HTMLElement | null> | null;
  /** The computers each account is on. */
  where?: AccountsWhere | null;
  /** Set when the link here asks to add an account: the sheet opens once, then this runs. */
  onAddOpened?: (() => void) | null;
  /** Set when a link targets one account's card (e.g. top-bar signed-out chip). */
  focusInstanceId?: string | null;
  /** Clears the link parameter once the target card has been focused. */
  onFocusHandled?: (() => void) | null;
  /** False: the routing switches are elsewhere (each computer's Details). */
  routing?: boolean;
};

export function ProviderAccountsPanel(props: AccountsPanelProps) {
  const accounts = useMachineAccounts(props.provider);
  return <ProviderAccountsView {...props} accounts={accounts} />;
}

/** A machine-first page: its accounts, and the computer's API key beside them. */
export function MachineAccountsView(props: AccountsPanelProps & {
  accounts: ReturnType<typeof useMachineAccounts>;
  keys: ProviderKeyState;
  onSignInChanged?: () => void;
}) {
  return <ProviderAccountsView {...props} machineKeys={props.keys} />;
}

function ProviderAccountsView({
  accounts,
  machineKeys = null,
  onSignInChanged,
  provider,
  providerLabel,
  signIn = null,
  signInAnchorRef = null,
  where = null,
  onAddOpened = null,
  focusInstanceId = null,
  onFocusHandled = null,
  routing = true,
}: AccountsPanelProps & { accounts: ReturnType<typeof useMachineAccounts>; machineKeys?: ProviderKeyState | null; onSignInChanged?: () => void }) {
  const cloudPlan = useProviderPlan(provider);
  const machineFirst = machineKeys !== null;
  const inCloudLane = machineKeys?.place.kind === "cloud-computer";
  const { instances, settings, loading, bridgeMissing, error, reload, saveSettings, announce, snapshot } = accounts;
  // Accounts belong to the machine the Settings page is showing.
  const { pin, isThisMachine, machineName, machineId } = useSettingsMachineScope();
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const place = useProvidersPlace();
  /** The computers an account can be put on, when there is more than one. */
  const choosing = choosesComputers(place, where);
  const signInSheet = useAccountSignInSheet({
    provider,
    providerLabel,
    // DAEX Cloud uses the main account, never an added one. Only from This
    // computer's card: another computer's add lands there alone.
    useOn: choosing && isThisMachine && !signsInOnEach(provider) ? ownComputersOf(where.computers) : null,
    onChanged: (signedIn, at) => {
      void reload();
      onSignInChanged?.();
      // Every other view of these accounts (this computer's Details) reads them again too.
      announce();
      where?.refresh();
      // Added on another computer: its Details read its accounts and status again.
      if ((at?.key ?? null) !== (pin?.key ?? null)) {
        announceProviderAccounts(at, provider);
        const there = where?.computers.find((computer) => where.signIns.reach(computer.id)?.pin?.key === at?.key);
        if (there) page?.changedOn(there.id);
      }
      // A new login may be another account: the provider's own check on the
      // machine it ran on, which also drops the caches the pickers and cards read.
      if (signedIn) void checkProviderSignIn(provider, at);
    },
  });
  const openSheet = signInSheet.open;
  const reducedMotion = usePrefersReducedMotion();
  const nowMs = Date.now();

  const [actionError, setActionError] = useState<string | null>(null);
  // The card a link just landed on, flashed for a moment: an account of this computer's, or one from elsewhere.
  const [highlighted, setHighlighted] = useState<AccountCardRef | null>(null);
  const elsewhereRefs = useRef(new Map<string, HTMLDivElement>());
  const page = useProviderComputers();
  const errorRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef(new Map<string, HTMLDivElement>());
  const gridWidth = useElementWidth(gridRef);

  // A copy of another account's login is a card, not an account: it adds no
  // quota, so it does not count in the header.
  const cards = machineFirst ? instances.filter(hasAccountCard) : instances;
  const loginCount = countProviderLogins(machineFirst ? cards.filter(providerInstanceHasAccount) : cards);
  const shown = routingSwitchesShown(provider, machineFirst ? cards.filter(providerInstanceHasAccount) : instances, settings);
  const smartBalanceActive = provider !== "codex" && settings.smartBalance;
  const connections = useHarnessConnections({
    harness: provider, machineKey: machineKeys?.place.whereKey ?? null, placeName: signInMachineWords(isThisMachine, machineName),
  });
  // Set: new chats start on a saved API connection, whatever this computer's own registry says.
  const apiDefault = machineFirst ? connections.apiDefault : null;
  const savedDefault = machineFirst ? connections.savedDefault : null;
  const choice = machineKeys ? keyChoice(provider, instances, settings, machineKeys) : null;
  const keyInUse = choice?.inUse === true && !apiDefault;
  const keyStopped = choice?.stopped === true && !apiDefault;
  const cloudKeyStartsChats = inCloudLane && (keyInUse || apiDefault !== null);
  const outside = machineFirst ? outsideLogins(instances).filter((instance) => !hasAccountCard(instance)) : [];
  // The environment's keys by name; a login the registry found and the key list did not stands for itself.
  const environmentKeys = machineKeys?.environment ?? [];
  const nextPickId = snapshot?.balanceNext?.find((entry) => entry.provider === provider)?.instanceId ?? null;
  /** A checked computer signs in right here when the login can't be copied to it. */
  const signInOn = (email: string | null) => (computers: readonly SignInComputer[]) => signInSheet.openEach(computers.flatMap((computer) => {
    const read = where?.signIns.reads.get(computer.id);
    const reach = where?.signIns.reach(computer.id);
    if (!reach) return [];
    // Its signed-out login first, so the sign-in lands there and not beside it.
    const empty = read?.state === "ok" ? read.instances?.find((entry) => entry.provider === provider && !entry.signedIn && !isClaudePassAccountId(entry.id)) : undefined;
    return [{
      existing: empty ?? null,
      ...(email ? { email } : {}),
      machine: { pin: reach.pin, isThisMachine: computer.kind === "this", machineName: computer.name },
    }];
  }));
  /** "Add account" on a computer: the page's own opens here; another one's, through its connection. */
  const addOn = (computerId: string | null) => {
    const computer = computerId && computerId !== where?.computerId ? where?.computers.find((entry) => entry.id === computerId) : null;
    if (computer) signInOn(null)([computer]);
    else openSheet({ existing: machineFirst ? instances.find((entry) => !hasAccountCard(entry)) ?? null : null });
  };
  const addOnRef = useRef(addOn);
  addOnRef.current = addOn;
  useEffect(() => {
    if (!onAddOpened || loading || bridgeMissing) return;
    // The link names the computer to add on (`on`, the Details'): another one's sign-in runs there.
    const linked = page && page.pickable.size > 0 ? page.pickedId : null;
    if (linked && !where) return;
    addOnRef.current(linked && where && linked !== where.computerId ? linked : null);
    onAddOpened();
  }, [bridgeMissing, loading, onAddOpened, page, where]);

  useEffect(() => {
    if (!focusInstanceId || loading || bridgeMissing) return;
    // Shows the card and focuses its sign-in button (a link is for an account that is signed out), else the card.
    const flash = (target: AccountCardRef) => {
      const node = (target.kind === "instance" ? cardRefs : elsewhereRefs).current.get(target.id);
      if (node) {
        node.scrollIntoView?.({ block: "center", behavior: reducedMotion ? "auto" : "smooth" });
        (node.querySelector<HTMLElement>("[data-account-sign-in-button]") ?? node).focus?.({ preventScroll: true });
      }
      setHighlighted(target);
    };
    // The link (the top bar's) names an account of the computer it came from:
    // the one the Details show, when that is another computer.
    const linkComputer = page && where && page.pickedId !== where.computerId ? page.pickedId : null;
    if (linkComputer && where) {
      const read = where.signIns.reads.get(linkComputer);
      if (read?.state === "loading") return;
      const remote = read?.state === "ok" ? read.instances?.find((entry) => entry.id === focusInstanceId) : undefined;
      const target = linkedAccountTarget(where.accounts, remote, linkComputer, instances, where.computerId);
      if (target) flash(target);
      onFocusHandled?.();
      return;
    }
    const matched = instances.find((entry) => entry.id === focusInstanceId);
    if (!matched) {
      if (instances.length > 0) onFocusHandled?.();
      return;
    }
    flash({ kind: "instance", id: matched.id });
    onFocusHandled?.();
  }, [bridgeMissing, focusInstanceId, instances, loading, onFocusHandled, page, reducedMotion, where]);

  useEffect(() => {
    if (!highlighted) return;
    const timer = window.setTimeout(() => setHighlighted((current) => (current === highlighted ? null : current)), 1400);
    return () => window.clearTimeout(timer);
  }, [highlighted]);

  const run = useCallback(
    async (work: () => Promise<unknown>): Promise<boolean> => {
      setActionError(null);
      try {
        await work();
        await reload();
        announce();
        return true;
      } catch (err) {
        // The store is the authority on what is allowed, so its sentence is
        // shown verbatim rather than replaced with a guess about why.
        setActionError(providerActionMessage(err, "That account change did not go through."));
        return false;
      }
    },
    [announce, reload],
  );

  const onAction = useCallback(
    (action: RowMenuAction, instance: ProviderInstance) => {
      const api = pinnedProviderInstances(pinRef.current);
      if (!api) return;
      if (action === "signIn") {
        openSheet({ existing: instance });
        return;
      }
      if (action === "signOut") {
        void confirmDialog({
          title: "Sign out",
          message: isBaseProviderInstance(instance)
            ? `Sign ${accountPhrase(instance)} out of ${providerLabel}? This is this computer's own login, so the ${providerLabel} command in your terminal is signed out too.`
            : `Sign ${accountPhrase(instance)} out of ${providerLabel}? The card stays; Sign in puts a login back.`,
          confirmLabel: "SIGN OUT",
          destructive: true,
        }).then((ok) => {
          if (ok) void run(() => api.signOut({ id: instance.id }));
        });
        return;
      }
      // "Remove login" has its own flow (`removeLoginOf`); nothing else removes an account.
      if (action !== "remove") return;
      const signedIn = providerInstanceHasAccount(instance);
      void confirmDialog({
        title: "Remove account",
        message: signedIn
          ? `Remove ${accountPhrase(instance)} from ${providerLabel}? It is signed out first, so adding it again starts from a fresh sign-in.`
          : `Remove ${accountPhrase(instance)} from ${providerLabel}?`,
        confirmLabel: "REMOVE",
        destructive: true,
      }).then((ok) => {
        if (!ok) return;
        let signOutError: string | undefined;
        void run(async () => {
          signOutError = (await api.remove({ id: instance.id })).signOutError;
        }).then(() => {
          if (signOutError) setActionError(`${accountPhrase(instance, true)} was removed, but its sign-in could not be cleared. ${signOutError}`);
        });
      });
    },
    [openSheet, providerLabel, run],
  );

  const setClaudeSetting = useCallback(
    (instance: ProviderInstance, settings: ClaudeAccountSettingPatch) => {
      const api = pinnedProviderInstances(pinRef.current);
      if (!api) return;
      void run(async () => {
        await api.setSettings({ provider, instanceId: instance.id, settings });
        // An older ADE on the target machine accepts a setting it does not
        // know and saves nothing. Read the account back, so that is an error
        // and not a menu that closes with the old value still in it.
        const saved = (await api.list({ provider })).find((entry) => entry.id === instance.id);
        const dropped = (Object.keys(settings) as Array<keyof ClaudeAccountSettingPatch>)
          .some((key) => (saved?.[key] ?? null) !== (settings[key] ?? null));
        if (dropped) throw new Error(`That setting was not saved — update ${BRAND.NAME} on that computer and try again.`);
      });
    },
    [provider, run],
  );

  const rename = async (instance: ProviderInstance) => {
    const value = await promptDialog({
      title: "Rename account",
      message: `Choose a name for ${accountPhrase(instance)} on ${isThisMachine ? "this computer" : machineName}. Leave it blank to use the email.`,
      defaultValue: instance.nickname ?? "",
      placeholder: instance.account?.email,
      confirmLabel: "Save",
      allowEmpty: true,
      validate: (text) => text.trim().length > 60 ? "Use up to 60 characters." : null,
    });
    if (value == null) return;
    const nickname = value.trim().replace(/\s+/g, " ") || null;
    if (nickname !== (instance.nickname ?? null)) setClaudeSetting(instance, { nickname });
  };

  const signedOutById = useMemo(() => {
    const out = new Map<string, boolean>();
    for (const instance of instances) out.set(instance.id, accountSignedOut(snapshot, provider, instance));
    return out;
  }, [instances, provider, snapshot]);

  /**
   * The computer's registry has the default already, and an older DAEX reads
   * only that. The account's choice follows, so every picker shows the same
   * one. A cloud computer's accounts are its own: nothing to share.
   */
  const shareDefault = async (selection: ConnectionSelection) => {
    if (!machineFirst || inCloudLane || !connections.signedIn) return;
    if (connections.lockedReason || !(await connections.makeDefault(selection))) {
      setActionError("The computer saved this default, but your DAEX account didn’t. Check the default before starting a new chat.");
      connections.refresh();
    }
  };

  /**
   * Picking an account means "use this one": it turns smart balance off when
   * it was on, then makes the account the one new chats start on.
   */
  const selectAccount = async (instance: ProviderInstance) => {
    const api = pinnedProviderInstances(pinRef.current);
    if (!api) return;
    // Choosing the default account again also turns off "use the API key".
    const change = !instance.isDefault || settings.preferApiKey === true;
    if (!smartBalanceActive && !change && (!savedDefault || savedDefault.id === accountConnectionId(instance.id))) return;
    if (smartBalanceActive && !(await saveSettings({ smartBalance: false }))) return;
    if (change && !(await run(() => api.setDefault({ id: instance.id })))) return;
    await shareDefault({ source: ACCOUNT_SOURCE[provider].id, id: accountConnectionId(instance.id) });
  };

  /** Smart balance picks among the accounts, so no saved connection stays the default. */
  const saveRouting = async (patch: Partial<ProviderInstanceSettings>): Promise<boolean> => {
    const saved = await saveSettings(patch);
    // Second, so a failure can't leave new chats on an account nobody chose.
    if (saved && patch.smartBalance && savedDefault && !inCloudLane) await connections.clearDefault(savedDefault.source);
    return saved;
  };

  const [choosingKey, setChoosingKey] = useState(false);
  /** New chats use the API key. */
  const selectKey = async () => {
    const api = pinnedProviderInstances(pinRef.current);
    if (!api) return;
    // The version the person sees now: a key replaced while this saves is not the one they chose.
    const keyVersion = machineKeys?.storedKeyVersion;
    if (machineFirst && connections.signedIn && !keyVersion) {
      setActionError("Update DAEX on this computer and save the key again to confirm its version.");
      return;
    }
    setChoosingKey(true);
    const saved = await run(async () => {
      const next = await api.setSettings({ provider, settings: { preferApiKey: true } });
      // An older host accepts a setting it does not know and saves nothing.
      if (next.preferApiKey !== true) throw new Error(`Update ${BRAND.NAME} on ${isThisMachine ? "this computer" : machineName} to use an API key for new chats.`);
    });
    if (saved && machineKeys) await shareDefault({ source: machineKeys.spec.store, id: keyConnectionId(machineKeys.spec.store), ...(keyVersion ? { keyVersion } : {}) });
    setChoosingKey(false);
  };

  /**
   * Bring a replaced login back. A copy of THIS account is the natural slot:
   * signing it in to the replaced email turns two cards of one login back into
   * two accounts. A copy of a different login is not that slot, and neither is
   * the machine's own login (re-signing it would move the terminal's `claude`
   * too), so without one a new account is added, named after the email.
   */
  const restoreReplaced = useCallback(
    (instance: ProviderInstance, email: string) => {
      const slot = instances.find((candidate) => (
        candidate.sameLoginAs === instance.id && !isBaseProviderInstance(candidate)
      ));
      if (slot) openSheet({ existing: slot, email });
      else openSheet({ existing: null, email });
    },
    [instances, openSheet],
  );

  /**
   * One notice for each lost login. A login copied into several accounts, then
   * replaced in each, would otherwise warn on every card. The notice goes on
   * the card that lost it last.
   */
  const replacedNoticeIds = useMemo(() => {
    const latest = new Map<string, ProviderInstance>();
    for (const instance of instances) {
      const email = instance.replacedAccount?.email.trim().toLowerCase();
      if (!email) continue;
      const held = latest.get(email);
      if (!held || (held.replacedAccount?.replacedAt ?? "") < (instance.replacedAccount?.replacedAt ?? "")) {
        latest.set(email, instance);
      }
    }
    return new Set([...latest.values()].map((instance) => instance.id));
  }, [instances]);

  /** Dismissing the notice forgets the lost login on every card that held it. */
  const dismissReplaced = useCallback(
    (email: string) => {
      const api = pinnedProviderInstances(pinRef.current);
      if (!api?.dismissReplaced) return;
      const key = email.trim().toLowerCase();
      const ids = instances
        .filter((instance) => instance.replacedAccount?.email.trim().toLowerCase() === key)
        .map((instance) => instance.id);
      void run(async () => {
        for (const id of ids) await api.dismissReplaced({ id });
      });
    },
    [instances, run],
  );

  // A refusal is filed at the top of the panel, which on a machine with ten
  // accounts is far above the card whose menu you just used. Scrolled out of
  // sight it reads as "nothing happened", so the alert brings itself into view.
  useEffect(() => {
    const node = errorRef.current;
    if (!node || typeof node.scrollIntoView !== "function") return;
    node.scrollIntoView({ block: "nearest" });
  }, [actionError, error]);

  const suggestion = useKeySuggestion(machineKeys, provider, machineId);
  const keySheet = useApiKeySheet(machineKeys, signInMachineWords(isThisMachine, machineName), () => onSignInChanged?.());

  // No bridge means no accounts to talk about. The page is still complete
  // without this panel, so it says nothing rather than apologising.
  if (bridgeMissing) {
    return signIn || where ? (
      <ProviderPanel title="Accounts" lead={signIn} actions={where ? <AskComputersButton where={where} /> : null}>
        {where ? <AccountRows provider={provider} accounts={where.accounts} where={where} /> : null}
      </ProviderPanel>
    ) : null;
  }

  const shownError = actionError ?? error;
  const addComputers = choosing ? ownComputersOf(where.computers) : null;
  const chooseFor = (account: ProviderAccount) => (choosing && picksComputers(provider, account)
    ? { where, account, onSignIn: signInOn(account.kind === "account" ? account.title : null) }
    : null);
  // Match each account to its entry in the computers list.
  const whereOf = new Map(where
    ? instances.flatMap((instance) => {
        const account = accountOfInstance(where.accounts, instance, where.computerId);
        return account ? [[instance.id, account] as const] : [];
      })
    : []);
  const carded = new Set(whereOf.values());
  const elsewhere = !where || (loading && instances.length === 0)
    ? []
    : where.accounts.filter((account) => !carded.has(account)
      && (!account.named || !account.places.length || account.places.some((entry) => entry.computer.id !== where.computerId)));
  // A card shows an account's usage; a saved key, a copy in the account alone and a sign-in that names nobody are slim rows.
  const elsewhereCards = elsewhere.filter((account) => account.kind === "account" && account.named && account.places.length > 0);
  const elsewhereRows = elsewhere.filter((account) => !elsewhereCards.includes(account));
  const titles = where?.accounts.map((account) => account.title) ?? [];
  /** Usage is kept per email, so two accounts with one email have none to show apart. */
  const usageEmail = (title: string) => (title.includes("@") && titles.filter((entry) => entry === title).length === 1 ? title : null);

  const runRemoveLogin = (email: string, targets: RemoveLoginTarget[]) => void removeOwnLoginFlow({
    provider,
    email,
    targets,
    onDone: () => {
      void reload();
      where?.refresh();
      // Each computer's Details read its accounts and status again.
      announce();
      for (const target of targets) {
        if ((target.pin?.key ?? null) === (pin?.key ?? null)) continue;
        announceProviderAccounts(target.pin, provider);
        page?.changedOn(target.computer.id);
      }
    },
  });
  /** "Remove login" from this computer's card: every computer the account is on, or the page's one. */
  const removeLoginOf = (instance: ProviderInstance) => {
    const email = instance.account?.email?.trim();
    if (!email) return;
    const account = whereOf.get(instance.id);
    const targets = where && account ? removeLoginTargets(where, account, provider, email) : [];
    runRemoveLogin(email, targets.length ? targets : [pageRemoveLoginTarget({ instances, provider, email, pin, isThisMachine, machineName })]);
  };
  /** An account only on other computers: offered where one of them has it as its own login. */
  const removeLoginOfElsewhere = (account: ProviderAccount): (() => void) | null => {
    if (!where || !account.title.includes("@")) return null;
    const targets = removeLoginTargets(where, account, provider, account.title);
    return targets.some((target) => !target.blocked) ? () => runRemoveLogin(account.title, targets) : null;
  };
  const restoreOwnLogin = () => {
    const api = pinnedProviderInstances(pin);
    if (!api) return;
    void run(async () => {
      await api.restoreOwnLogin({ provider });
      where?.refresh();
    });
  };

  const keyHere = machineKeys?.saved?.here === true;
  // Detection on a Cloud computer says nothing about billing consent.
  const outsideInUse = (instance: ProviderInstance) =>
    !(inCloudLane && instance.apiKeyLogin) && instance.isDefault && !keyInUse && !apiDefault && !keyStopped && !choice?.smartBalance;
  const outsideCount = outside.length + (outside.some((instance) => instance.apiKeyLogin) ? Math.max(0, environmentKeys.length - 1) : environmentKeys.length);
  const keyCount = !machineKeys ? 0
    : outsideCount + machineKeys.extra.length + (keyHere ? 1 : 0);

  // Accounts have quotas to compare side by side. Keys have none, so they are rows below the grid.
  const columns = balancedColumns(cards.length + elsewhereCards.length, gridWidth);

  // An empty default account's card has its own Sign in, for the same
  // account: the page's sign-in row would only say it twice while it shows.
  const defaultCard = instances.find((instance) => instance.isDefault);
  const cardSignsIn = Boolean(defaultCard && !providerInstanceHasAccount(defaultCard) && !providerInstanceUsesOutsideLogin(defaultCard));

  // A copy of another account's login is not a choice of its own, and a signed-out one can't take a chat.
  const choosable = cards.filter((instance) => !instance.sameLoginAs && signedOutById.get(instance.id) !== true);
  const accountOptions = [...choosable, ...outside.filter((instance) => !(inCloudLane && instance.apiKeyLogin))].map((instance) => {
    const id = accountConnectionId(instance.id);
    return {
      id, off: !connections.enabled(id),
      label: instance.nickname ?? (providerInstanceHasAccount(instance) || instance.cloudToken ? providerAccountDisplayName(instance)
        : `${instance.apiKeyLogin ? "API key" : "Login token"} set outside ${BRAND.NAME}`),
    };
  });
  const keyId = machineKeys ? keyConnectionId(machineKeys.spec.store) : null;
  const storedVersion = machineKeys?.storedKeyVersion ? { keyVersion: machineKeys.storedKeyVersion } : {};
  const sources: ConnectionSource[] = [{ ...ACCOUNT_SOURCE[provider], options: accountOptions }];
  // Smart balance never picks a key, so a key is no choice while that is on (its card says so).
  if (machineKeys && keyId && !inCloudLane && !smartBalanceActive) {
    if (keyHere && choice?.usable) {
      sources.push({ id: machineKeys.spec.store, label: KEY_SOURCE_LABEL[machineKeys.spec.store], options: [{ id: keyId, label: machineKeys.saved!.label, off: !connections.enabled(keyId), ...storedVersion }] });
    }
    for (const entry of connections.used) {
      if (entry.problem) continue;
      const option = { id: entry.id, label: entry.row.name, off: !connections.enabled(entry.id), ...(entry.row.revision ? { keyVersion: entry.row.revision } : {}) };
      const source = sources.find((row) => row.id === entry.source);
      if (source) source.options.push(option);
      else sources.push({ id: entry.source, label: entry.sourceLabel, options: [option] });
    }
  }
  const defaultAccount = accountOptions.find((option) => defaultCard && option.id === accountConnectionId(defaultCard.id));
  /** What new chats start on. Null while Smart balance picks, or while nothing is chosen. */
  const currentId: ConnectionId | null = apiDefault ? apiDefault.id
    : keyInUse ? keyId : smartBalanceActive || keyStopped ? null : defaultAccount?.id ?? null;
  const conflictingDefault = !inCloudLane && !!savedDefault && savedDefault.id !== currentId;
  const currentLabel = sources.flatMap((source) => source.options).find((option) => option.id === currentId)?.label
    ?? (keyInUse ? machineKeys?.saved?.label : null) ?? "The default connection";
  const defaultOff = machineFirst && currentId !== null && !loading && !connections.enabled(currentId)
    // The key's own row says so on the page of a cloud computer.
    && !(inCloudLane && currentId === keyId);
  const pickDefault = (selection: ConnectionSelection) => {
    if (selection.id === keyId) return void selectKey();
    const instance = instances.find((entry) => accountConnectionId(entry.id) === selection.id);
    if (instance) void selectAccount(instance);
    else void connections.makeDefault(selection);
  };

  return (
    <>
      <ProviderPanel
        title="Accounts"
        count={where ? countedAccounts(where.accounts).length : machineFirst ? loginCount || undefined : loginCount}
        bodyStyle={{ gap: 12 }}
        lead={signIn}
        hideLeadWhenOpen={cardSignsIn}
        actions={
          <>
            {where ? <AskComputersButton where={where} /> : null}
            <AddAccountMenu
              computers={addComputers}
              title="Add an account on"
              note="The sign-in runs on the computer you pick. To put an account on more computers, use its list of computers."
              onPick={addOn}
            />
            {/* DAEX Cloud's key is managed at the top of its tab, for every cloud computer at once. */}
            {machineKeys && !inCloudLane ? <AddApiKeyButton keys={machineKeys} offered={suggestion.shown} onOpen={keySheet.open} /> : null}
          </>
        }
      >
        {shownError ? (
          <div ref={errorRef} tabIndex={-1}>
            <Banner
              layout="inline"
              model={{ id: "provider-accounts-error", tone: "error", title: shownError }}
            />
          </div>
        ) : null}

        {machineFirst ? <ConnectionProblems connections={connections} /> : null}
        {machineFirst && !inCloudLane && !loading && !machineKeys?.loading && (currentId !== null || smartBalanceActive) ? (
          <DefaultMismatch connections={connections} currentLabel={smartBalanceActive ? "Smart balance" : currentLabel}
            current={currentId === null ? null : currentId === keyId ? { source: machineKeys!.spec.store, id: currentId, ...storedVersion } : { source: ACCOUNT_SOURCE[provider].id, id: currentId }}
            savedLabel={sources.flatMap((source) => source.options).find((option) => option.id === connections.savedDefault?.id)?.label ?? null} />
        ) : null}
        {inCloudLane && cloudPlan.enabled ? (
          <CloudSettingsLink className="ade-pv-signcard-note" to={cloudRouteFor("integrations.ade-cloud-sign-ins")}>Manage {provider === "claude" ? "Claude" : "ChatGPT"} for all {BRAND.CLOUD_NAME} computers →</CloudSettingsLink>
        ) : inCloudLane ? (
          <span className="ade-pv-signcard-note">
            {`On ${BRAND.CLOUD_NAME}, ${provider === "claude" ? "Claude" : "ChatGPT"} subscriptions run in the CLI only. Chats need an API key. A switch here applies to every cloud computer.`}
          </span>
        ) : null}
        {machineFirst ? !cloudKeyStartsChats && !(loading && !instances.length) && (
          <ConnectionDefaults connections={connections} sources={sources} current={conflictingDefault ? null : currentId} busy={choosingKey || connections.saving}
            placeholder={smartBalanceActive ? "Smart balance picks" : "Choose a connection"} onPick={pickDefault}>
            {shown.smartBalance ? <RoutingSwitches shown={shown} settings={settings} saveSettings={saveRouting} /> : null}
          </ConnectionDefaults>
        ) : routing && shown.smartBalance ? (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              flexWrap: "wrap",
              columnGap: 22,
              rowGap: 8,
              padding: "8px 12px",
              borderRadius: 10,
              border: `1px solid ${COLORS.borderMuted}`,
              background: COLORS.recessedBg,
            }}
          >
            <RoutingSwitches shown={shown} settings={settings} saveSettings={saveSettings} />
            {shown.smartBalance ? (
              <span style={{ marginLeft: "auto", fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textDim }}>
                {settings.smartBalance
                  ? "New chats go to the account furthest behind the pace needed to use its weekly room before it resets."
                  : "New chats use the default account."}
              </span>
            ) : null}
          </div>
        ) : null}

        {defaultOff ? (
          <Banner layout="inline" model={{
            id: "provider-default-off", tone: "warning",
            title: <span data-ph-mask="">{currentLabel} is the default, and it is off for new chats.</span>,
            ariaLabel: "The default connection is off for new chats",
            detail: "New chats wait until you turn it on or choose another default.",
            actions: connections.lockedReason ? [] : [{ label: "Turn it on", variant: "secondary", busy: connections.saving, onClick: () => void connections.setEnabled(currentId, true) }],
          }} />
        ) : null}
        {machineFirst && smartBalanceActive && !apiDefault && choosable.length > 0 && choosable.every((instance) => !connections.enabled(accountConnectionId(instance.id))) ? (
          <Banner layout="inline" model={{
            id: "provider-balance-all-off", tone: "warning", title: "Smart balance has no account to pick.",
            detail: "Every account here is off for new chats. Turn one on, or choose another default.",
          }} />
        ) : null}
        {keyStopped ? (
          <Banner layout="inline" model={{
            id: "provider-chosen-key-missing",
            tone: "warning",
            title: choice?.rejected
              ? "New chats are set to use an API key that was rejected."
              : "New chats are set to use an API key that isn't on this computer.",
            detail: choice?.rejected ? "Test or replace the key, or choose an account below." : "Choose an account below, or add the key.",
          }} />
        ) : null}
        {machineKeys?.error ? (
          <Banner layout="inline" model={{
            id: "provider-key-read", tone: "warning", title: machineKeys.error,
            actions: [machineKeys.cloudReplacementId || machineKeys.personalCloudAccess
              ? { label: "Cloud key settings", variant: "secondary", onClick: keySheet.replace }
              : { label: "Try again", variant: "secondary", onClick: () => void machineKeys.reload() }],
          }} />
        ) : null}

        {loading && instances.length === 0 ? (
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textDim }}>
            <ArrowsClockwise size={12} className="animate-spin motion-reduce:animate-none" />
            Reading accounts…
          </div>
        ) : null}

        {machineKeys && !cards.length && !keyCount && !loading && !machineKeys.loading && !machineKeys.error && !shownError && !settings.ownLoginRemoved ? (
          <span className="text-xs text-muted-fg">Nothing signed in here yet. Add an account{inCloudLane ? "." : " or an API key."}</span>
        ) : null}
        <div
          ref={gridRef}
          className="ade-pv-acctgrid"
          style={{
            display: "grid",
            gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
            gap: CARD_GAP,
            // Cards in one row share a height, so the grid's edges line up.
            alignItems: "stretch",
          }}
        >
          {cards.map((instance) => {
            const signedOut = signedOutById.get(instance.id) === true
              && (!providerInstanceUsesOutsideLogin(instance) || (inCloudLane && instance.apiKeyLogin === true));
            const state: CardState = signedOut
              ? { kind: "signedOut" }
              : instance.sameLoginAs
                ? { kind: "copy" }
                : { kind: "ok" };
            const usable = state.kind === "ok";
            const connectionId = accountConnectionId(instance.id);
            const off = machineFirst && !connections.enabled(connectionId);
            const badge = !usable || cloudKeyStartsChats || apiDefault || conflictingDefault
              ? null
              : settings.smartBalance && shown.smartBalance
                ? (nextPickId === instance.id && !off ? "Next chat" : null)
                : instance.isDefault && !keyInUse && !keyStopped ? (off ? "Default is off" : "Default") : null;
            const replaced = replacedNoticeIds.has(instance.id) ? instance.replacedAccount : undefined;
            const replacedNote = replaced ? (
              <Banner
                layout="inline"
                model={{
                  id: `replaced-${instance.id}`,
                  tone: "warning",
                  title: `${replaced.email} is signed out on this computer`,
                  detail: `A sign-in to ${providerAccountName(instance)} took its place, for example /login in a terminal. To change the account of a running CLI, use its actions pane.`,
                  actions: [{ label: "Sign it back in", onClick: () => restoreReplaced(instance, replaced.email) }],
                  dismiss: { onDismiss: () => dismissReplaced(replaced.email), label: `Dismiss: ${replaced.email} is signed out` },
                }}
              />
            ) : null;
            return (
              <AccountCard
                key={instance.id}
                instance={instance}
                cardRef={(node) => {
                  const previous = cardRefs.current.get(instance.id);
                  if (node) cardRefs.current.set(instance.id, node);
                  else cardRefs.current.delete(instance.id);
                  if (!signInAnchorRef) return;
                  // Points the page's "Sign in" here only while the row is hidden; clears only its own node.
                  if (node && cardSignsIn && instance.id === defaultCard?.id) signInAnchorRef.current = node;
                  else if (!node && previous && signInAnchorRef.current === previous) signInAnchorRef.current = null;
                }}
                highlighted={highlighted?.kind === "instance" && highlighted.id === instance.id}
                machineFirst={machineFirst}
                compactionControl={cards.length > 1 || Boolean(instance.compaction) ? (
                  <CompactionSettings provider={provider} account value={instance.compaction} onChange={async (compaction) => {
                    await window.ade.providerInstances.setSettings({ provider, instanceId: instance.id, settings: { compaction } }, pin);
                    await reload();
                  }} />
                ) : null}
                onRename={machineFirst && provider === "claude" ? () => void rename(instance) : undefined}
                onSetClaudeSetting={provider === "claude" ? setClaudeSetting : undefined}
                limitRow={accountLimitRow(snapshot, provider, instance, nowMs)}
                pin={pin}
                state={state}
                badge={badge}
                badgeTone={off ? "warning" : "accent"}
                off={off}
                control={machineFirst && state.kind !== "copy" ? <ConnectionSwitch connections={connections} id={connectionId} name={instance.nickname ?? providerAccountName(instance)} /> : null}
                offNote={off ? <ConnectionOffNote connections={connections} id={connectionId} /> : null}
                selectable={usable && !cloudKeyStartsChats && (smartBalanceActive || conflictingDefault
                  || !instance.isDefault || (machineFirst && !inCloudLane && (settings.preferApiKey === true || apiDefault !== null)))}
                nowMs={nowMs}
                reducedMotion={reducedMotion}
                onSelect={() => void selectAccount(instance)}
                onAction={(action, target) => (action === "removeLogin" ? removeLoginOf(target) : onAction(action, target))}
                onSignIn={(target) => openSheet({ existing: target })}
                replacedNote={replacedNote}
                places={state.kind !== "copy" && whereOf.has(instance.id)
                  ? <AccountPlaces provider={provider} account={providerAccountName(instance)} places={whereOf.get(instance.id)!.places} choose={chooseFor(whereOf.get(instance.id)!)} />
                  : null}
              />
            );
          })}
          {elsewhereCards.map((account) => (
            <ElsewhereAccountCard
              key={account.id}
              provider={provider}
              name={account.title}
              email={usageEmail(account.title)}
              snapshot={snapshot}
              places={<AccountPlaces provider={provider} account={account.title} places={account.places} choose={chooseFor(account)} />}
              nowMs={nowMs}
              reducedMotion={reducedMotion}
              onRemoveLogin={removeLoginOfElsewhere(account)}
              cardRef={(node) => {
                if (node) elsewhereRefs.current.set(account.id, node);
                else elsewhereRefs.current.delete(account.id);
              }}
              highlighted={highlighted?.kind === "account" && highlighted.id === account.id}
            />
          ))}
        </div>

        {machineKeys && (keyCount || suggestion.shown) ? (
          <div className="ade-pv-signcards">
            <ApiKeyAccountCard keys={machineKeys} connections={connections} inUse={keyInUse} busy={choosingKey}
              blockedReason={choice?.smartBalance ? SMART_BALANCE_BLOCKS_KEY : null}
              onSelect={() => void selectKey()} onManage={keySheet.open} onReplace={keySheet.replace} />
            {outside.map((instance) => {
              const row = instance.apiKeyLogin ? environmentKeys[0] : undefined;
              const inUse = !conflictingDefault && outsideInUse(instance);
              const connectionId = accountConnectionId(instance.id);
              const name = instance.cloudToken ? instance.label : instance.environmentLogin ? `${providerLabel} login token` : machineKeys.spec.name;
              return (
                <EnvironmentKeyCard key={instance.id} inUse={inUse} fromAccount={instance.cloudToken === true} detectedOnCloud={inCloudLane && instance.apiKeyLogin}
                  off={!connections.enabled(connectionId)}
                  control={<ConnectionSwitch connections={connections} id={connectionId} name={name} />}
                  note={<ConnectionOffNote connections={connections} id={connectionId} />}
                  name={name}
                  envVar={instance.cloudToken ? null : instance.environmentLogin ? "CLAUDE_CODE_OAUTH_TOKEN" : row?.envVar ?? null}
                  tail={row?.maskedTail ?? null}
                  onSelect={instance.isDefault && !settings.preferApiKey && !choice?.smartBalance && !apiDefault ? null : () => void selectAccount(instance)}
                  blockedReason={choice?.smartBalance ? "Turn off Smart balance to use this login for new chats." : null} />
              );
            })}
            {environmentKeys.slice(outside.some((instance) => instance.apiKeyLogin) ? 1 : 0).map((row) => (
              <EnvironmentKeyCard key={`${row.source}:${row.credentialId}:${row.envVar ?? ""}`} name={machineKeys.spec.name} envVar={row.envVar ?? null} tail={row.maskedTail ?? null} inUse={false} detectedOnCloud={inCloudLane} />
            ))}
            <ExtraKeyCards keys={machineKeys} connections={connections} placeName={signInMachineWords(isThisMachine, machineName)} onChanged={onSignInChanged} />
            {suggestion.shown ? (
              <ApiKeySuggestionCard keys={machineKeys} onDismiss={suggestion.dismiss} placeName={signInMachineWords(isThisMachine, machineName)}
                onManage={keySheet.open} onAdded={onSignInChanged} />
            ) : null}
          </div>
        ) : null}
        {/* DAEX Cloud's saved connections are at the top of its tab, for every cloud computer at once. */}
        {machineFirst && !inCloudLane ? (
          <div className="ade-pv-signcards">
            <ConnectionRows connections={connections}
              defaultBlockedReason={smartBalanceActive ? "Turn off Smart balance to make this the default for new chats." : null} />
          </div>
        ) : null}
        {settings.ownLoginRemoved ? (
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textDim, whiteSpace: "nowrap" }}>
            <EyeSlash size={12} aria-hidden />
            <span>A removed login is hidden</span>
            <button type="button" className="kit-btn kit-btn-ghost" data-size="xs" onClick={restoreOwnLogin}>
              Use again
            </button>
          </div>
        ) : null}

        {where ? (
          <AccountRows
            provider={provider}
            accounts={elsewhereRows}
            where={where}
            choose={chooseFor}
          />
        ) : null}
      </ProviderPanel>

      {/* Outside the panel: a folded panel must still open its own sheet. */}
      {signInSheet.element}
      {keySheet.element}
    </>
  );
}
