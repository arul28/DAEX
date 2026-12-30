/**
 * One provider's page, in the provider's own colors.
 *
 * - The banner: the logo, the name, where it is signed in ("Signed in on 3 of
 *   4 computers") and the 30-day usage.
 * - The Accounts box: every account once, with the computers it is on. Each
 *   account's list of computers moves it on or off a computer, and "Add
 *   account ▾" signs in a new one on the computer picked from its menu.
 * - "Details on [computer ▾]" (`?on=`): the state, models and troubleshooting
 *   on the left, the provider's own settings, compaction, API keys and the
 *   initial context window on the right, all about the computer picked. For
 *   Claude and Codex the computer's account choice (which account new chats
 *   use, and Smart balance for Claude) heads it.
 *
 * The page's scope is This computer. Another computer's details and sign-in
 * run under that computer's own scope (`OnComputer`), so nothing they do can
 * land here. The page scrolls as one column; the model list scrolls inside
 * its card, so a provider with 83 models stays short.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { SignIn, SignOut } from "@phosphor-icons/react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { normalizeProviderVersion } from "./providerUi";
import { SIGNED_IN_LABEL } from "./providerSignInView";
import { ProviderHero } from "./ProviderHero";
import { providerBrand, providerThemeVars } from "./providerBrand";
import "./providerPage.css";
import { providerStatusFor } from "./descriptors";
import { providerSignedIn } from "./providerConnected";
import { ProviderAccountsPanel } from "./accounts/ProviderAccountsPanel";
import type { ProviderDescriptor, ProviderStatusView, ProvidersViewContext } from "./types";
import { isAgentCliLoginProvider } from "../../../../shared/types/agentCliLogin";
import { ProviderSignInsPanel } from "./cloud/ProviderSignInsPanel";
import { PROVIDER_COMPUTER_PARAM, useProvidersPlace, useSettingsMachineScope } from "../SettingsMachineScope";
import { signInMachineWords } from "./signInSheetParts";
import { useSettingsMachines } from "../machines/settingsMachinesContext";
import { useComputerSignIns, type ComputerSignIns } from "./computers/useComputerSignIns";
import { SignOutHere } from "./computers/SignOutHere";
import { accountsOn, computerLabel, countedAccounts, ownComputersOf, providerAccounts, providerWhere, signedInWhere, signsInOnEach, type ProviderAccounts, type SignInComputer } from "./computers/computerSignInsModel";
import { SignInUsedOn } from "./computers/AccountComputersMenu";
import { choosesComputers, type AccountsWhere } from "./computers/AccountPlaces";
import { ProviderComputersContext, type ProviderComputers } from "./computers/providerComputers";
import { useHasActiveSignIn } from "./signInTransport";
import { AddAccountMenu, ComputerSignInDrawer, DetailsComputerMenu, type ComputerLine } from "./computers/ComputerMenus";
import { agentCliSignInSupported, useCliSignInOnEach } from "./CliSignInSheet";
import type { ProjectMachine } from "../../../state/projectMachines";
import { OfflineDetails, ProviderDetailsBody, ProviderSignInControls } from "./ProviderDetails";
import { multiAccountOf, scopeComputerIn, showsAuthActions, signInLivesInDetails, signInsProviderOf, whereProviderOf } from "./providerPageModel";

/** Edits the page's link in place (`replace`), so Back never steps through the edit. */
export function useReplaceSearch(): (edit: (params: URLSearchParams) => void) => void {
  const location = useLocation();
  const navigate = useNavigate();
  const locationRef = useRef(location);
  locationRef.current = location;
  return useCallback((edit) => {
    const { pathname, search, hash } = locationRef.current;
    const next = new URLSearchParams(search);
    edit(next);
    navigate({ pathname, search: `?${next.toString()}`, hash }, { replace: true });
  }, [navigate]);
}

/**
 * "Add account" on another computer's page opens its sheet once (`?add=1`),
 * and leaves the link without it, so Back or a reload never opens it again.
 */
export function useAddAccountLink(): (() => void) | null {
  const [params] = useSearchParams();
  const replaceSearch = useReplaceSearch();
  const asked = params.get("add") === "1";
  return useMemo(() => (asked ? () => replaceSearch((next) => next.delete("add")) : null), [asked, replaceSearch]);
}

/**
 * Top-bar signed-out chip (`?account=<instanceId>`): focuses that account's
 * card once and clears the param so Back or a reload never re-triggers it.
 */
export function useFocusAccountLink(): { instanceId: string; onHandled: () => void } | null {
  const [params] = useSearchParams();
  const replaceSearch = useReplaceSearch();
  const instanceId = params.get("account")?.trim() || null;
  return useMemo(
    () => (instanceId ? { instanceId, onHandled: () => replaceSearch((next) => next.delete("account")) } : null),
    [instanceId, replaceSearch],
  );
}

/** A part of the page drawn under another computer's scope: its Details, or a sign-in for a new account there. */
export type ProviderComputerPart = "details" | "signin" | "machine" | "catalog";
/** How the page shows a part of the provider on another of the person's computers: under that computer's own scope (`ProvidersSection`). */
export type ProviderOnComputerView = ComponentType<{ providerId: string; machine: ProjectMachine; part: ProviderComputerPart }>;

/** Each account of the provider once, with the computers it is on; null with nothing to tell apart. */
function useProviderAccounts(descriptor: ProviderDescriptor, ctx: ProvidersViewContext, signIns: ComputerSignIns, enabled: boolean): ProviderAccounts | null {
  const whereProvider = whereProviderOf(descriptor.id);
  const { computers, reads, account, names, available } = signIns;
  const show = enabled && whereProvider != null && available && computers.length > 1;
  const status = ctx.status;
  return useMemo(
    () => (show && whereProvider
      // The provider's own answer is This computer's.
      ? providerAccounts({ provider: whereProvider, computers, reads, account, names, now: Date.now(), live: providerSignedIn(descriptor.id, status) })
      : null),
    [account, computers, descriptor.id, names, reads, show, status, whereProvider],
  );
}

/** "Signed in on 3 of 4 computers". */
function signedInOnWords(on: number, of: number): string {
  if (on < of) return `Signed in on ${on} of ${of} computers`;
  return of === 2 ? "Signed in on both computers" : `Signed in on all ${of} computers`;
}

/** Scrolls a section into view and focuses it: the section, not its first control, which can be a refresh or a search. */
function bringIntoView(node: HTMLElement | null) {
  if (!node) return;
  const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
  node.scrollIntoView?.({ block: "start", behavior: reduceMotion ? "auto" : "smooth" });
  node.focus({ preventScroll: true });
}

/** The words under a computer in "Add account": the account it would replace. */
function usesNow(line: ComputerLine): ComputerLine {
  return line.held ? { ...line, text: `Uses ${line.held} now` } : line;
}

/**
 * The page: the banner, the Accounts box (every computer, from This
 * computer's scope) and the Details of the picked computer. The Details of
 * another computer, and a sign-in started on one, run under that computer's
 * own scope (`OnComputer`), so nothing they do can land here.
 */
export function ProviderDetailPage({
  descriptor,
  ctx,
  OnComputer,
}: {
  descriptor: ProviderDescriptor;
  ctx: ProvidersViewContext;
  OnComputer: ProviderOnComputerView;
}) {
  const { machineId, pin, isThisMachine, machineName } = useSettingsMachineScope();
  const place = useProvidersPlace();
  const { machines } = useSettingsMachines();
  const [searchParams] = useSearchParams();
  const onAddOpened = useAddAccountLink();
  const focusAccount = useFocusAccountLink();
  const status = providerStatusFor(descriptor, ctx);
  const version = normalizeProviderVersion(descriptor.version?.(ctx));
  const connected = status.state === "connected";
  const AuthActions = descriptor.AuthActions;
  const SignInList = descriptor.SignIn;
  const multiAccountProvider = multiAccountOf(descriptor.id);
  const signInsProvider = signInsProviderOf(descriptor.id);
  const whereProvider = whereProviderOf(descriptor.id);
  const refreshStatus = ctx.actions.refreshStatus;

  // Every computer's sign-ins, read once for the page: one read per computer
  // on open and on Refresh, never DAEX Cloud's. Picking a computer for the
  // Details reads nothing again.
  const signIns = useComputerSignIns({ accounts: multiAccountProvider != null, enabled: whereProvider != null });
  const { computers, refresh: askComputers } = signIns;
  const pageComputer = scopeComputerIn(computers, machineId, isThisMachine);
  const accounts = useProviderAccounts(descriptor, ctx, signIns, pageComputer != null);
  const where = useMemo<AccountsWhere | null>(() => accounts && pageComputer && whereProvider
    ? { ...accounts, provider: whereProvider, computers, computerId: pageComputer.id, refreshing: signIns.refreshing, refresh: signIns.refresh, providerLabel: descriptor.label, signIns }
    : null, [accounts, computers, descriptor.label, pageComputer, signIns, whereProvider]);
  /** The page's own computer, also before the machines list names it. */
  const scopeComputer = useMemo<SignInComputer>(
    () => pageComputer ?? { id: machineId, name: machineName, kind: isThisMachine ? "this" : "own", online: true, lastSeenAt: null, machineKey: null, platform: "unknown" },
    [isThisMachine, machineId, machineName, pageComputer],
  );

  // ── Details on [computer ▾]: the person's own computers. DAEX Cloud has a page of its own. ──
  const ownComputers = useMemo(() => ownComputersOf(computers), [computers]);
  const several = ownComputers.length > 1 && pageComputer != null;
  const requested = searchParams.get(PROVIDER_COMPUTER_PARAM);
  const picked = (several ? ownComputers.find((computer) => computer.id === requested) : null) ?? scopeComputer;
  const pickedIsPage = picked.id === scopeComputer.id;
  const signingInOnPicked = useHasActiveSignIn(picked.id);
  const pickable = useMemo(() => new Set(several ? ownComputers.map((computer) => computer.id) : []), [ownComputers, several]);
  const replaceSearch = useReplaceSearch();
  const pick = useCallback((computerId: string) => replaceSearch((next) => {
    next.set(PROVIDER_COMPUTER_PARAM, computerId);
    // Picked here, Back is the Providers list's; a link's one-time asks were for the computer it named.
    for (const name of ["from", "add", "account"]) next.delete(name);
  }), [replaceSearch]);
  const detailsRef = useRef<HTMLElement | null>(null);
  const signInRef = useRef<HTMLElement | null>(null);
  // A computer's chip in an account's list shows its Details, and brings them into view.
  const show = useCallback((computerId: string) => {
    pick(computerId);
    bringIntoView(detailsRef.current);
  }, [pick]);
  // Another computer's Details hold their own status: a sign-in or sign-out there tells them to read it again.
  const [detailsRevision, setDetailsRevision] = useState(0);
  const detailsOnRef = useRef<string | null>(null);
  detailsOnRef.current = pickedIsPage ? null : picked.id;
  const changedOn = useCallback((computerId: string) => {
    if (computerId === detailsOnRef.current) setDetailsRevision((revision) => revision + 1);
  }, []);
  const computersValue = useMemo<ProviderComputers>(
    () => ({ signIns, where, pickedId: picked.id, pick: show, pickable, signInRef, detailsRevision, changedOn }),
    [changedOn, detailsRevision, pickable, picked.id, show, signIns, where],
  );
  /** A sign-in waits for its computer's Details to be the ones on screen. */
  const pendingSignIn = useRef(false);
  useEffect(() => {
    if (!pendingSignIn.current) return undefined;
    pendingSignIn.current = false;
    const frame = window.requestAnimationFrame(() => bringIntoView((pickedIsPage ? signInRef.current : null) ?? detailsRef.current));
    return () => window.cancelAnimationFrame(frame);
  }, [picked.id, pickedIsPage]);

  // ── The banner: with several computers, it speaks for all of them ──
  const found = several && accounts ? providerWhere(accounts, computers) : null;
  const signedIn = found ? signedInWhere(found, status.state) : null;
  const ownOn = signedIn ? ownComputersOf(signedIn.computers) : [];
  const asking = found?.checking === true && !ownOn.length;
  const heroStatus = ((): ProviderStatusView => {
    if (!found) return status;
    if (ownOn.length) return { ...status, state: "connected", label: signedInOnWords(ownOn.length, ownComputers.length), account: undefined };
    if (asking) return { ...status, state: "checking", label: "Checking…", account: undefined };
    return { ...status, account: undefined, ...(status.state === "disabled" ? { label: "Off on this computer" } : {}) };
  })();
  const models = useMemo(() => descriptor.models(ctx), [descriptor, ctx]);
  const modelLabels = useMemo(() => {
    const labels = new Map<string, string>();
    for (const model of models) {
      labels.set(model.id, model.label);
      const bare = model.id.includes("/") ? model.id.slice(model.id.indexOf("/") + 1) : model.id;
      if (!labels.has(bare)) labels.set(bare, model.label);
    }
    return labels;
  }, [models]);
  const modelLabel = useCallback((id: string) => modelLabels.get(id) ?? id, [modelLabels]);

  // ── Signing in ──
  // OpenCode and Pi sign in once per model provider, and a provider with no
  // accounts to list has only its own sign-in: both are in the Details.
  const signInInDetails = signInLivesInDetails(descriptor);
  const cliProvider = signInsProvider && isAgentCliLoginProvider(signInsProvider) && agentCliSignInSupported() ? signInsProvider : null;
  const cliSheet = useCliSignInOnEach({
    provider: cliProvider,
    providerLabel: descriptor.label,
    onChanged: (computerId) => {
      void signIns.askAgain([computerId]);
      if (computerId === scopeComputer.id) void refreshStatus({ force: true, silent: true });
      else changedOn(computerId);
    },
  });
  /** Signed in there now: a new sign-in takes its place. */
  const signedInOn = (computerId: string) => (computerId === scopeComputer.id
    ? connected
    : accountsOn(accounts, computerId, { lastKnown: false }).length > 0);
  const [drawerFor, setDrawerFor] = useState<string | null>(null);
  /** A new account on a computer (null: the page's own): its own sheet, the Details' list, or the drawer under the Accounts header. */
  const startSignIn = (computerId: string | null) => {
    const computer = (computerId ? computers.find((entry) => entry.id === computerId) : null) ?? scopeComputer;
    if (cliProvider) {
      const reach = computer.id === scopeComputer.id ? { pin } : signIns.reach(computer.id);
      if (!reach) return;
      cliSheet.openEach([{ id: computer.id, pin: reach.pin, isThisMachine: computer.kind === "this", machineName: computer.name, switchAccount: signedInOn(computer.id) }]);
      return;
    }
    if (signInInDetails) {
      if (computer.id === picked.id) bringIntoView(signInRef.current ?? detailsRef.current);
      else {
        pendingSignIn.current = true;
        pick(computer.id);
      }
      return;
    }
    setDrawerFor(computer.id);
  };
  const signInOnEach = (targets: readonly SignInComputer[]) => cliSheet.openEach(targets.flatMap((computer) => {
    const reach = signIns.reach(computer.id);
    return reach ? [{ id: computer.id, pin: reach.pin, isThisMachine: computer.kind === "this", machineName: computer.name }] : [];
  }));

  // The banner's "Sign in", while it is signed in nowhere.
  const hasSignIn = Boolean(SignInList) || Boolean(descriptor.SignInExtra) || showsAuthActions(descriptor, connected);
  const needsSignIn = status.state === "sign-in"
    || status.state === "unknown"
    || (status.state === "connected" && status.label !== SIGNED_IN_LABEL);
  const goToSignIn = () => {
    if (multiAccountProvider) bringIntoView(signInRef.current);
    else startSignIn(scopeComputer.id);
  };

  // ── The sign-in drawer, under the Accounts header ──
  const drawerComputer = drawerFor ? (drawerFor === scopeComputer.id ? scopeComputer : computers.find((computer) => computer.id === drawerFor) ?? null) : null;
  const drawerMachine = drawerComputer && drawerComputer.id !== scopeComputer.id
    ? machines.find((machine) => machine.machineId === drawerComputer.id) ?? null
    : null;
  const resendUsedOn = useRef<(() => void) | null>(null);
  // Its login is copied to the person's other computers: which ones, before it signs in.
  const usedOn = drawerComputer && where && several && !signsInOnEach(where.provider) && signIns.reach(drawerComputer.id)
    ? { ...where, computerId: drawerComputer.id }
    : null;
  const closeDrawer = () => {
    const computerId = drawerFor;
    setDrawerFor(null);
    if (!computerId) return;
    void signIns.askAgain([computerId]);
    if (computerId === scopeComputer.id) void refreshStatus({ force: true, silent: true });
    else changedOn(computerId);
  };
  const drawer = drawerComputer ? (
    <ComputerSignInDrawer
      key={drawerComputer.id}
      computer={drawerComputer}
      providerLabel={descriptor.label}
      onClose={closeDrawer}
      onBodyClick={() => resendUsedOn.current?.()}
      footer={usedOn ? <SignInUsedOn where={usedOn} resendRef={resendUsedOn} /> : null}
    >
      {drawerComputer.id === scopeComputer.id
        ? <ProviderSignInControls descriptor={descriptor} ctx={ctx} />
        : drawerMachine
          ? <OnComputer providerId={descriptor.id} machine={drawerMachine} part="signin" />
          : null}
    </ComputerSignInDrawer>
  ) : null;

  // ── The Accounts box ──
  /** Each account's list of computers moves it; with none, the header signs out here. */
  const checklist = choosesComputers(place, where);
  const anyAccount = where ? countedAccounts(where.accounts).length > 0 : connected;
  const signOut = connected && signInsProvider && !SignInList && !checklist
    ? descriptor.signOut
      ? (
          <button type="button" className="kit-btn" data-size="sm" onClick={() => void descriptor.signOut?.(ctx)}>
            <SignOut size={12} /> Sign out
          </button>
        )
      : <SignOutHere provider={signInsProvider} label={descriptor.label} onDone={() => { void refreshStatus({ force: true, silent: true }); askComputers(); }} />
    : null;
  const addMenu = signInsProvider && (Boolean(AuthActions) || Boolean(SignInList) || Boolean(descriptor.SignInExtra) || cliProvider != null) ? (
    <AddAccountMenu
      computers={checklist ? ownComputers : null}
      title="Sign in a new account on"
      note="The sign-in runs on the computer you pick."
      lineFor={usesNow}
      label={anyAccount ? "Add account" : "Sign in"}
      onPick={startSignIn}
    />
  ) : null;
  // Claude or Codex not signed in here: its own sign-in heads the cards.
  const multiLead = multiAccountProvider && AuthActions && !connected ? (
    <section ref={signInRef} tabIndex={-1} aria-label={`Sign in to ${descriptor.label}`} data-testid="provider-sign-in" className="ade-pv-signin ade-pv-signin-strip">
      <span className="ade-pv-signin-words" data-ph-mask="">Sign in{several ? ` on ${signInMachineWords(isThisMachine, machineName)}` : ""}</span>
      <div className="ade-pv-signin-body"><AuthActions ctx={ctx} /></div>
    </section>
  ) : null;
  const accountsBox = multiAccountProvider ? (
    <ProviderAccountsPanel
      provider={multiAccountProvider}
      providerLabel={descriptor.label}
      signIn={multiLead}
      signInAnchorRef={signInRef}
      where={where}
      onAddOpened={onAddOpened}
      focusInstanceId={focusAccount?.instanceId ?? null}
      onFocusHandled={focusAccount?.onHandled ?? null}
      routing={false}
    />
  ) : signInsProvider ? (
    <ProviderSignInsPanel
      provider={signInsProvider}
      providerLabel={descriptor.label}
      signIn={drawer}
      actions={signOut || addMenu ? <>{signOut}{addMenu}</> : null}
      onSignInEach={cliProvider ? signInOnEach : null}
      where={where}
    />
  ) : null;

  // ── The Details ──
  const pickedMachine = pickedIsPage ? null : machines.find((machine) => machine.machineId === picked.id) ?? null;
  const details = pickedIsPage
    ? <ProviderDetailsBody descriptor={descriptor} ctx={ctx} />
    // A sign-in running there keeps its Details through a short drop, as `MachineRouted` keeps its route.
    : !picked.online && !signingInOnPicked
      ? <OfflineDetails computer={picked} accounts={accounts} label={descriptor.label} />
      : pickedMachine
        ? <OnComputer providerId={descriptor.id} machine={pickedMachine} part="details" />
        : null;

  return (
    <div className="ade-pv-provider" style={providerThemeVars(providerBrand(descriptor.id))}>
      <ProviderHero
        descriptor={descriptor}
        status={heroStatus}
        version={several ? null : version}
        pin={pin}
        modelLabel={modelLabel}
        action={hasSignIn && needsSignIn && !ownOn.length && !asking ? (
          <button type="button" className="ade-pv-hero-signin" onClick={goToSignIn}>
            <SignIn size={14} weight="bold" />
            {status.state === "unknown" ? "Sign in or re-check" : "Sign in"}
          </button>
        ) : null}
      />
      <ProviderComputersContext.Provider value={computersValue}>
        {accountsBox}
        {cliSheet.element}
        <section
          ref={detailsRef}
          tabIndex={-1}
          className="ade-pv-details"
          aria-label={several ? `${descriptor.label} on ${computerLabel(picked)}` : `${descriptor.label} details`}
        >
          <header className="ade-pv-details-head">
            <span className="ade-pv-details-label">{several ? "Details on" : "Details"}</span>
            {several ? (
              <DetailsComputerMenu computers={ownComputers} picked={picked} onPick={pick} />
            ) : null}
            <span className="ade-pv-details-hint">
              {several ? "Version, models, settings and API keys, on each computer" : "Version, models, settings and API keys"}
            </span>
          </header>
          {/* Keyed by computer: nothing one computer loaded lingers into the next one's Details. */}
          <div key={picked.id} className="ade-pv-details-body">{details}</div>
        </section>
      </ProviderComputersContext.Provider>
    </div>
  );
}
