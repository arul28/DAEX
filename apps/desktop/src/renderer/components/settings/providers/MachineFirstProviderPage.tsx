import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { CaretDown, Desktop, SignIn } from "@phosphor-icons/react";
import { useSearchParams } from "react-router-dom";
import { BRAND } from "../../../../shared/brand";
import type { UsageSnapshot } from "../../../../shared/types";
import type { AntigravityAuthMethod, AntigravitySignInState } from "../../../../shared/types/config";
import { isProviderInstanceProvider, providerInstanceHasAccount, type ProviderInstance, type ProviderInstanceProvider } from "../../../../shared/types/providerInstances";
import { isClaudePassAccountId } from "../../../../shared/types/providerLogins";
import { useAccountOwnedDropEpoch } from "../../../state/accountOwnedCaches";
import { CloudLogo } from "../../remoteTargets/cloudBrand";
import { AnchoredMenu } from "../../ui/AnchoredMenu";
import { useMenuKeys } from "../../ui/useMenuKeys";
import { useSettingsMachines } from "../machines/settingsMachinesContext";
import { claudeMachineParam } from "../settingsManifest";
import { PROVIDER_COMPUTER_PARAM, useSettingsMachineScope } from "../SettingsMachineScope";
import { ProviderAccountsView, useMachineAccounts } from "./accounts/ProviderAccountsPanel";
import { accountSignedOut } from "./accounts/accountPresentation";
import { subscribeProviderAccounts } from "./accounts/useProviderInstances";
import { AntigravitySignIn } from "./bodies/AntigravitySignIn";
import { ComputerFace, ComputerMenuItem } from "./computers/ComputerMenus";
import { SignOutHere } from "./computers/SignOutHere";
import { computerLabel, computerRow, type SignInComputer } from "./computers/computerSignInsModel";
import { useComputerSignIns, type ComputerSignIns } from "./computers/useComputerSignIns";
import { CloudComputerList, useProviderCloudLanes } from "./cloud/CloudComputerList";
import { providerDescriptor, providerStatusFor } from "./descriptors";
import { useAddAccountLink, useFocusAccountLink, useReplaceSearch, type ProviderOnComputerView } from "./ProviderDetailPage";
import { ProviderDetailsBody } from "./ProviderDetails";
import { ProviderLogo3d } from "./ProviderHero";
import { providerBrand, providerThemeVars } from "./providerBrand";
import { providerComputerRoute, type MachineFirstSettingsProvider } from "./providerPageModel";
import { useHasActiveSignIn } from "./signInTransport";
import type { ProviderDescriptor, ProvidersViewContext } from "./types";
import "./machineFirst.css";

// The selected computer also has a live usage snapshot. Keep the strip and
// Status in sync when the poller detects a broken login before the registry.
const ReportSummary = createContext<((summary: { id: string; text: string } | null) => void) | null>(null);

function canSignOutAntigravity(recordedMethod: AntigravityAuthMethod | null | undefined): boolean {
  return !recordedMethod || recordedMethod === "oauth-personal" || recordedMethod === "oauth-business";
}

function machineLogins(provider: ProviderInstanceProvider, instances: readonly ProviderInstance[], snapshot: UsageSnapshot | null) {
  const accounts = instances.filter((entry) => entry.provider === provider && !entry.sameLoginAs
    && !(provider === "claude" && isClaudePassAccountId(entry.id)) && providerInstanceHasAccount(entry));
  const signedIn = accounts.filter((entry) => !accountSignedOut(snapshot, provider, entry)).length;
  const broken = accounts.length - signedIn;
  // The registry can't tell whether an API key or the environment supplies credentials.
  const text = signedIn ? `${signedIn} ${signedIn === 1 ? "account" : "accounts"}` : broken ? "Sign-in expired" : "No accounts";
  return { signedIn, broken, text };
}

function computerSummary(provider: MachineFirstSettingsProvider, computer: SignInComputer, signIns: ComputerSignIns) {
  if (!computer.online) return "Offline";
  if (!isProviderInstanceProvider(provider)) {
    // Antigravity sign-ins are never carried (`carry === "never"`), so the
    // account-wide login pass leaves `local.state` as `not_checked`. Avoid
    // falsely reporting "Online" for signed-out or uninstalled computers;
    // selecting a computer probes it directly and caches the live summary.
    return "Select to check";
  }
  const read = signIns.reads.get(computer.id);
  if (!read || read.state === "loading") return "Checking…";
  if (read.state !== "ok" || !read.instances) return "Online";
  return machineLogins(provider, read.instances, null).text;
}

function ComputerBar({ computers, picked, cloud, onPick, summary, awake, total }: {
  computers: SignInComputer[];
  picked: SignInComputer | null;
  cloud: boolean;
  onPick: (id: string) => void;
  summary: (computer: SignInComputer) => string;
  awake: number;
  total: number;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const keys = useMenuKeys(open, anchor);
  const face = (computer: SignInComputer) => (
    <>
      <ComputerFace computer={computer} size={27} />
      <span className="ade-pv-computer-copy">
        <strong data-ph-mask="">{computerLabel(computer)}</strong>
        <small>{summary(computer)}</small>
      </span>
    </>
  );
  const cloudLabel = total > 0 ? `${BRAND.CLOUD_NAME}, ${awake} of ${total} awake` : BRAND.CLOUD_NAME;
  return (
    <div className="ade-pv-computers" role="group" aria-label="Computer" data-many={computers.length >= 5 || undefined}>
      {computers.length < 5 && computers.map((computer) => (
        <button type="button" key={computer.id} className="ade-pv-computer" aria-pressed={picked?.id === computer.id}
          onClick={() => onPick(computer.id)}>
          {face(computer)}
        </button>
      ))}
      {computers.length > 0 ? (
        <>
          <button type="button" className="ade-pv-computer-picker" ref={anchor} aria-haspopup="menu" aria-expanded={open}
            aria-pressed={!!picked} onClick={() => setOpen(!open)}>
            {picked ? face(picked) : <><Desktop aria-hidden size={20} /><strong>Choose computer</strong></>}
            <CaretDown size={13} />
          </button>
          <AnchoredMenu open={open} anchorRef={anchor} onClose={() => setOpen(false)} placement="bottom-start"
            role="menu" aria-label="Your computers" className="ade-mpick-menu ade-pv-cmenu" id={keys.id} onKeyDown={keys.onKeyDown}>
            {computers.map((computer) => (
              <ComputerMenuItem key={computer.id} computer={computer} role="menuitemradio" picked={computer.id === picked?.id}
                line={{ text: summary(computer), tone: "muted" }} onClick={() => { setOpen(false); onPick(computer.id); }} />
            ))}
          </AnchoredMenu>
          <span className="ade-pv-computer-rule" aria-hidden />
        </>
      ) : null}
      <button type="button" className="ade-pv-cloud-choice" aria-label={cloudLabel} aria-pressed={cloud} onClick={() => onPick("cloud")}>
        <CloudLogo size={18} />
        <strong>{BRAND.CLOUD_NAME}</strong>
        {total > 0 ? <span title={`${awake} of ${total} awake`}>{awake}/{total}</span> : null}
      </button>
    </div>
  );
}

/** Only the selected computer mounts a settings subtree. A missing link target must never run an add here. */
export function MachineFirstProviderPage({ provider, OnComputer }: { provider: MachineFirstSettingsProvider; OnComputer: ProviderOnComputerView }) {
  const descriptor = providerDescriptor(provider)!;
  const brand = providerBrand(provider);
  const epoch = useAccountOwnedDropEpoch();
  const { machines } = useSettingsMachines();
  const multiAccount = isProviderInstanceProvider(provider);
  const signIns = useComputerSignIns({ accounts: multiAccount });
  const [params] = useSearchParams();
  const replaceSearch = useReplaceSearch();
  const tab = params.get("tab");
  const raw = tab === "cloud" || tab === "ade-cloud" ? "cloud" : params.get(PROVIDER_COMPUTER_PARAM) ?? params.get("machine");
  const requested = raw ? claudeMachineParam(raw) : raw;
  const activeId = machines.find((entry) => entry.isActiveBinding)?.machineId;
  const { computers, view, picked, fallback } = useMemo(
    () => providerComputerRoute(requested, activeId, signIns.computers, signIns.reads),
    [requested, activeId, signIns.computers, signIns.reads],
  );
  const cloud = view === "cloud";
  const selectedId = view === "machine" ? picked.id : undefined;
  const [summary, setSummary] = useState<{ id: string; text: string } | null>(null);
  const [cachedSummaries, setCachedSummaries] = useState<ReadonlyMap<string, string>>(() => new Map());
  useEffect(() => {
    setCachedSummaries(new Map());
  }, [epoch, provider]);
  const reportSummary = useCallback((next: { id: string; text: string } | null) => {
    setSummary(next);
    if (next && !isProviderInstanceProvider(provider)) {
      setCachedSummaries((prev) => (prev.get(next.id) === next.text ? prev : new Map(prev).set(next.id, next.text)));
    }
  }, [provider]);
  const machine = machines.find((entry) => entry.machineId === selectedId);
  const signingIn = useHasActiveSignIn(picked?.id);
  const lanes = useProviderCloudLanes(cloud);
  const hasAction = params.has("add") || params.has("account");
  useEffect(() => {
    if (!fallback && !(cloud && hasAction)) return;
    replaceSearch((next) => {
      if (fallback) {
        next.set(PROVIDER_COMPUTER_PARAM, fallback);
        next.delete("machine");
        next.delete("from");
      }
      if (cloud) {
        next.delete("add");
        next.delete("account");
      }
    });
  }, [cloud, fallback, hasAction, replaceSearch]);
  const pick = (id: string) => replaceSearch((next) => {
    next.set(PROVIDER_COMPUTER_PARAM, id);
    for (const name of ["machine", "from", "add", "account"]) next.delete(name);
  });
  const { askAgain, reach } = signIns;
  const pinKey = selectedId ? reach(selectedId)?.pin?.key : null;
  useEffect(() => {
    if (!selectedId || !isProviderInstanceProvider(provider)) return;
    const target = reach(selectedId);
    if (target) return subscribeProviderAccounts(target.pin, provider, () => void askAgain([selectedId]));
  }, [askAgain, pinKey, provider, reach, selectedId]);

  const offline = picked && !picked.online && !signingIn
    ? computerRow(provider, picked, { state: "offline" }, signIns.account, signIns.names, Date.now())
    : null;
  const seen = offline?.held.map((entry) => entry.name).filter(Boolean).join(", ");
  return (
    <div id={`ai-provider-${provider}`} className="ade-pv-provider ade-pv-machine" style={providerThemeVars(brand)} key={epoch}>
      <div className="ade-pv-hero ade-pv-machine-hero" style={brand.banner}>
        <ProviderLogo3d descriptor={descriptor} />
        <div>
          <strong>{descriptor.label}</strong>
          <span data-ph-mask="">{cloud ? BRAND.CLOUD_NAME : picked ? computerLabel(picked) : "Choose a computer"}</span>
        </div>
        {brand.bannerArt ? <img src={brand.bannerArt.src} alt="" draggable={false} /> : null}
      </div>
      <ComputerBar computers={computers} picked={picked} cloud={cloud} onPick={pick}
        summary={(computer) => {
          if (!computer.online) return "Offline";
          if (computer.id === picked?.id && summary?.id === computer.id) return summary.text;
          if (!multiAccount) {
            const cached = cachedSummaries.get(computer.id);
            if (cached) return cached;
          }
          return computerSummary(provider, computer, signIns);
        }}
        awake={lanes.awake} total={lanes.rows.length} />
      {cloud ? <CloudComputerList provider={provider} label={descriptor.label} lanes={lanes} />
        : view === "checking" ? <div className="kit-card ade-pv-machine-note">Checking computer…</div>
        : offline ? (
          <div className="kit-card ade-pv-machine-note" data-ph-mask="">
            <strong>{picked?.name} is offline{offline.gap?.detail ? ` · ${offline.gap.detail}` : ""}</strong>
            {seen ? <span>Last signed in with {seen}</span> : null}
            Accounts and settings will be available when this computer is back online.
          </div>
        ) : machine ? (
          <ReportSummary.Provider value={reportSummary}>
            <OnComputer key={machine.machineId} providerId={provider} machine={machine} part="machine" />
          </ReportSummary.Provider>
        ) : <div className="kit-card ade-pv-machine-note">This computer isn’t available. Choose another computer above.</div>}
    </div>
  );
}

/** The same scoped body is also used on an awake cloud computer, without the project settings. */
export function MachineProviderBody({ descriptor, ctx }: { descriptor: ProviderDescriptor; ctx: ProvidersViewContext }) {
  if (isProviderInstanceProvider(descriptor.id)) {
    return <MultiAccountMachineProviderBody descriptor={descriptor} provider={descriptor.id} ctx={ctx} />;
  }
  return <AntigravityMachineProviderBody descriptor={descriptor} ctx={ctx} />;
}

function MultiAccountMachineProviderBody({
  descriptor,
  provider,
  ctx,
}: {
  descriptor: ProviderDescriptor;
  provider: ProviderInstanceProvider;
  ctx: ProvidersViewContext;
}) {
  const onAddOpened = useAddAccountLink();
  const focus = useFocusAccountLink();
  const accounts = useMachineAccounts(provider);
  // A manual check may have found a changed login. Refresh both the cards and the strip.
  const check = ctx.signInChecks[provider];
  const { reload, announce } = accounts;
  useEffect(() => {
    if (check) {
      void reload();
      announce();
    }
  }, [check, reload, announce]);
  const logins = accounts.loading || accounts.bridgeMissing || accounts.error ? null : {
    ...machineLogins(provider, accounts.instances, accounts.snapshot),
    // Claude and Codex can report OAuth even when an environment or saved key supplies access.
    hasApiKey: provider === "claude" ? ctx.hasKeyFor("anthropic") : ctx.hasKeyFor("openai"),
  };
  const report = useContext(ReportSummary);
  const { machineId } = useSettingsMachineScope();
  const availability = ctx.status?.availableProviders?.[provider];
  const authReady = typeof availability === "boolean" ? availability : availability?.auth?.ready;
  const summary = logins?.signedIn === 0 && logins.hasApiKey && authReady
    ? "API key" : logins?.text;
  useEffect(() => {
    if (!summary || !report) return;
    report({ id: machineId, text: summary });
    return () => report(null);
  }, [machineId, report, summary]);
  return (
    <>
      <ProviderAccountsView provider={provider} providerLabel={descriptor.label} accounts={accounts} machineFirst
        onSignInChanged={() => void ctx.actions.refreshStatus({ force: true, silent: true, refreshProvider: provider })}
        onAddOpened={onAddOpened} focusInstanceId={focus?.instanceId} onFocusHandled={focus?.onHandled} />
      <ProviderDetailsBody descriptor={descriptor} ctx={ctx} machineAccounts={logins} />
    </>
  );
}

function AntigravityMachineProviderBody({ descriptor, ctx }: { descriptor: ProviderDescriptor; ctx: ProvidersViewContext }) {
  const status = providerStatusFor(descriptor, ctx);
  const report = useContext(ReportSummary);
  const { machineId } = useSettingsMachineScope();
  const [signInState, setSignInState] = useState<AntigravitySignInState | null>(null);
  const [signOutGen, setSignOutGen] = useState(0);
  const summary = status.state === "checking"
    ? null
    : status.state === "connected"
      ? status.account?.trim() || "Signed in"
      : status.state === "disabled"
        ? "Disabled"
        : status.state === "unknown"
          ? "Unknown"
          : status.state === "not-installed"
            ? "Not downloaded"
            : "Not signed in";
  useEffect(() => {
    if (!summary || !report) return;
    report({ id: machineId, text: summary });
    return () => report(null);
  }, [machineId, report, summary]);
  const signedIn = status.state === "connected";
  const canSignOut = signedIn
    && (signInState != null || !window.ade?.ai?.antigravitySignInStatus)
    && canSignOutAntigravity(signInState?.recordedMethod);
  const signInTitle = signedIn ? `${descriptor.label} account` : `Sign in to ${descriptor.label}`;
  return (
    <>
      <section aria-label={signInTitle} data-testid="provider-sign-in" className="kit-card ade-pv-signin">
        <header className="kit-card-head">
          <SignIn size={14} />
          {signInTitle}
          {canSignOut ? (
            <span className="ade-pv-accounts-actions">
              <SignOutHere
                provider="antigravity"
                label={descriptor.label}
                onDone={() => {
                  setSignInState(null);
                  setSignOutGen((gen) => gen + 1);
                  void ctx.actions.refreshStatus({ force: true, silent: true, refreshProvider: "antigravity" });
                }}
              />
            </span>
          ) : null}
        </header>
        <div className="kit-card-body ade-pv-signin-body">
          <AntigravitySignIn key={signOutGen} ctx={ctx} onStateChange={setSignInState} />
        </div>
      </section>
      <ProviderDetailsBody descriptor={descriptor} ctx={ctx} machineFirst />
    </>
  );
}
