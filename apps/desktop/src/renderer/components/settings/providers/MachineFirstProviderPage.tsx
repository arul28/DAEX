import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { CaretDown, Desktop } from "@phosphor-icons/react";
import { useSearchParams } from "react-router-dom";
import { BRAND } from "../../../../shared/brand";
import type { OpenProjectBinding, UsageSnapshot } from "../../../../shared/types";
import { providerKeyEligible } from "../../../../shared/types/apiCredentials";
import { isProviderInstanceProvider, providerInstanceHasAccount, type ProviderInstance, type ProviderInstanceProvider } from "../../../../shared/types/providerInstances";
import { isClaudePassAccountId } from "../../../../shared/types/providerLogins";
import { whereAllowsMachine } from "../../../../shared/whereScope";
import { useAccountOwnedDropEpoch } from "../../../state/accountOwnedCaches";
import { CloudLogo } from "../../remoteTargets/cloudBrand";
import { AnchoredMenu } from "../../ui/AnchoredMenu";
import { useMenuKeys } from "../../ui/useMenuKeys";
import { useSettingsMachines } from "../machines/settingsMachinesContext";
import { useIntegrationScopes } from "../integrations/useIntegrationScopes";
import { SettingsSubPageHeader } from "../primitives/SettingsHeaderActions";
import { claudeMachineParam } from "../settingsManifest";
import { PROVIDER_COMPUTER_PARAM, useSettingsMachineScope } from "../SettingsMachineScope";
import { MachineAccountsView, useMachineAccounts, useMachineProviderKeys } from "./accounts/ProviderAccountsPanel";
import { accountSignedOut } from "./accounts/accountPresentation";
import { AntigravityAccounts, antigravityKeySummary, antigravityLoginSummary } from "./accounts/AntigravityAccounts";
import { CopilotAccounts } from "./accounts/CopilotAccounts";
import { copilotLoginSummary, useCopilotAccounts } from "./accounts/useCopilotAccounts";
import { keyChoice } from "./accounts/keyChoice";
import { useAntigravitySignIn } from "./accounts/useAntigravitySignIn";
import { subscribeProviderAccounts } from "./accounts/useProviderInstances";
import { ComputerFace, ComputerMenuItem } from "./computers/ComputerMenus";
import { computerLabel, computerRow, type SignInComputer } from "./computers/computerSignInsModel";
import { useComputerSignIns, type ComputerSignIns } from "./computers/useComputerSignIns";
import { CloudComputerList, useProviderCloudLanes, type ProviderInScopeView } from "./cloud/CloudComputerList";
import { providerDescriptor } from "./descriptors";
import { useAddAccountLink, useFocusAccountLink, useReplaceSearch, type ProviderOnComputerView } from "./ProviderDetailPage";
import { ProviderDetailsBody } from "./ProviderDetails";
import { KeyPlaceProvider, useAccountProviderKeys, WHOLE_CLOUD_PLACE, type KeyPlace } from "./keys/useAccountProviderKeys";
import { ProviderLogo3d } from "./ProviderHero";
import { providerBrand, providerThemeVars } from "./providerBrand";
import { openCodeAccountsSummary, useOpenCodeAccounts, useOpenCodeComputerSummaries } from "./opencode/OpenCodeAccounts";
import { OpenCodeServices } from "./opencode/OpenCodeServices";
import { providerComputerRoute, type MachineFirstPageProvider } from "./providerPageModel";
import { useHasActiveSignIn } from "./signInTransport";
import type { ProviderDescriptor, ProvidersViewContext } from "./types";
import "./machineFirst.css";

// The selected computer also has a live usage snapshot. Keep the strip and
// the banner in sync when the poller detects a broken login before the registry.
const ReportSummary = createContext<((summary: { id: string; text: string } | null) => void) | null>(null);

function machineLogins(provider: ProviderInstanceProvider, instances: readonly ProviderInstance[], snapshot: UsageSnapshot | null) {
  const accounts = instances.filter((entry) => entry.provider === provider && !entry.sameLoginAs
    && !(provider === "claude" && isClaudePassAccountId(entry.id)) && providerInstanceHasAccount(entry));
  const signedIn = accounts.filter((entry) => !accountSignedOut(snapshot, provider, entry)).length;
  const broken = accounts.length - signedIn;
  const outside = instances.filter((entry) => entry.provider === provider);
  const text = signedIn ? `${signedIn} ${signedIn === 1 ? "account" : "accounts"}`
    : outside.some((entry) => entry.apiKeyLogin) ? "API key"
      : outside.some((entry) => entry.environmentLogin) ? "Signed in"
        : broken ? "Sign-in expired" : "Not signed in";
  return { signedIn, broken, text };
}

function computerSummary(provider: MachineFirstPageProvider, computer: SignInComputer, signIns: ComputerSignIns, openCode: ReadonlyMap<string, string>) {
  if (!computer.online) return "Offline";
  // Its accounts belong to the model providers inside it, so they have a read of their own.
  // One that this app can't reach is never asked.
  if (provider === "opencode") return openCode.get(computer.id) ?? (signIns.reads.get(computer.id)?.state === "unreachable" ? "Unknown" : "Checking…");
  const read = signIns.reads.get(computer.id);
  if (!read || read.state === "loading") return "Checking…";
  if (read.state !== "ok") return "Unknown";
  if (isProviderInstanceProvider(provider)) {
    if (!read.instances) return "Unknown";
    return machineLogins(provider, read.instances, null).text;
  }
  const own = read.status.providers.find((entry) => entry.provider === provider)?.ownLogin;
  if (provider === "copilot") {
    return own ? (own.signedIn ? (own.account ? `@${own.account}` : "Signed in") : "Not signed in") : "Unknown";
  }
  // An older DAEX there does not say.
  return own ? antigravityLoginSummary({ ...own, accountEmail: own.account }) : "Unknown";
}

/** Streamer mode hides an email, not a plain word. */
function SummaryLine({ text }: { text: string }) {
  return <small title={text.includes("@") ? undefined : text} data-ph-mask={text.includes("@") ? "" : undefined}>{text}</small>;
}

function ComputerBar({ computers, picked, cloud, onPick, summary, awake, total, shortPrompt = false }: {
  computers: SignInComputer[];
  picked: SignInComputer | null;
  cloud: boolean;
  onPick: (id: string) => void;
  summary: (computer: SignInComputer) => string;
  awake: number;
  total: number;
  /** "Computers" on a phone, where "Choose a computer" is cut (`openCodeAccounts.css`). */
  shortPrompt?: boolean;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const keys = useMenuKeys(open, anchor);
  const face = (computer: SignInComputer) => (
    <>
      <ComputerFace computer={computer} size={27} />
      <span className="ade-pv-computer-copy">
        <strong data-ph-mask="">{computerLabel(computer)}</strong>
        <SummaryLine text={summary(computer)} />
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
            {picked ? face(picked) : <><Desktop aria-hidden size={20} />{shortPrompt
              ? <><strong className="ade-oc-pick-long">Choose a computer</strong><strong className="ade-oc-pick-short">Computers</strong></>
              : <strong>Choose a computer</strong>}</>}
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
export function MachineFirstProviderPage({ provider, OnComputer, InScope }: {
  provider: MachineFirstPageProvider;
  OnComputer: ProviderOnComputerView;
  InScope: ProviderInScopeView;
}) {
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
  // The open computer reports its own, so another pick is what makes these old.
  const openCodeTexts = useOpenCodeComputerSummaries(provider === "opencode"
    ? computers.filter((computer) => computer.online && computer.id !== selectedId).flatMap((computer) => {
        const target = reach(computer.id);
        return target ? [{ id: computer.id, pin: target.pin }] : [];
      })
    : []);
  const pickedKind = picked?.kind;
  // Another view shows the last read: a sign-in changed on the open page makes that one old.
  const readSummary = picked ? computerSummary(provider, picked, signIns, openCodeTexts) : null;
  const readSummaryRef = useRef(readSummary);
  readSummaryRef.current = readSummary;
  useEffect(() => {
    if (!summary || multiAccount || provider === "opencode" || readSummaryRef.current === summary.text) return;
    void askAgain([summary.id]);
  }, [askAgain, multiAccount, provider, summary]);
  const pinKey = selectedId ? reach(selectedId)?.pin?.key : null;
  useEffect(() => {
    if (!selectedId) return;
    const target = reach(selectedId);
    if (!target) return;
    const again = () => void askAgain([selectedId]);
    if (isProviderInstanceProvider(provider)) return subscribeProviderAccounts(target.pin, provider, again);
    // This computer's own changes are read already (`useComputerSignIns`).
    return pickedKind === "this" ? undefined : window.ade?.providerLogins?.onChanged?.(again, target.pin);
  }, [askAgain, pickedKind, pinKey, provider, reach, selectedId]);

  const pickedKey = picked?.machineKey ?? null;
  const keyPlace = useMemo<KeyPlace>(() => ({ kind: "computer", whereKey: pickedKey }), [pickedKey]);
  // DAEX Cloud's key belongs to the account: any own computer that is online answers for it.
  const keyHost = computers.find((computer) => computer.kind === "this") ?? computers.find((computer) => reach(computer.id)) ?? null;
  const [lanePin, setLanePin] = useState<OpenProjectBinding | null>(null);
  const onLanePin = useCallback((pin: OpenProjectBinding, connected: boolean) => {
    setLanePin((current) => (connected ? current ?? pin : current?.key === pin.key ? null : current));
  }, []);
  // OpenCode has no key slot of its own (`OpenCodeCloudKeys`), so nothing is read for it.
  const cloudKeys = useAccountProviderKeys({
    provider: provider === "opencode" ? "claude" : provider, place: WHOLE_CLOUD_PLACE,
    enabled: provider !== "opencode" && (keyHost !== null || cloud),
    pin: !keyHost ? lanePin : keyHost.kind === "this" ? null : reach(keyHost.id)?.pin ?? null,
  });

  // Only a key that new chats start on by themselves says how a signed-out computer runs.
  const keyWhere = cloudKeys.saved && providerKeyEligible(cloudKeys.saved) ? cloudKeys.saved.where : null;
  const { machines: scopeMachines } = useIntegrationScopes({ enabled: keyWhere !== null });
  const keyReaches = (machineKey: string | null) => keyWhere !== null && machineKey !== null
    && whereAllowsMachine(keyWhere, machineKey, false, scopeMachines.some((entry) => entry.key === machineKey && entry.keptSeparate));

  const offline = picked && !picked.online && !signingIn
    ? computerRow(provider, picked, { state: "offline" }, signIns.account, signIns.names, Date.now())
    : null;
  const seen = offline?.held.map((entry) => entry.name).filter(Boolean).join(", ");
  return (
    <div id={`ai-provider-${provider}`} className="ade-pv-provider ade-pv-machine" style={providerThemeVars(brand)} key={epoch}>
      {provider === "opencode" ? (
        // The page's title has the icon, and the computers come first.
        <SettingsSubPageHeader iconKey={provider} icon={descriptor.logo(22)} title={descriptor.label} />
      ) : (
        <div className="ade-pv-hero ade-pv-machine-hero" data-shade={brand.banner.backgroundImage ? "text" : undefined} style={brand.banner}>
          <ProviderLogo3d descriptor={descriptor} />
          <div>
            <strong>{descriptor.label}</strong>
            <span data-ph-mask="">{cloud ? BRAND.CLOUD_NAME : picked ? computerLabel(picked) : "Choose a computer"}</span>
          </div>
          {brand.bannerArt ? <img src={brand.bannerArt.src} alt="" draggable={false} /> : null}
        </div>
      )}
      <ComputerBar computers={computers} picked={picked} cloud={cloud} onPick={pick}
        summary={(computer) => {
          if (!computer.online) return "Offline";
          if (computer.id === picked?.id && summary?.id === computer.id) return summary.text;
          const text = computerSummary(provider, computer, signIns, openCodeTexts);
          // Nobody signed in, but the account's key is for this computer too.
          return text === "Not signed in" && keyReaches(computer.machineKey) ? "API key" : text;
        }}
        awake={lanes.awake} total={lanes.computers} shortPrompt={provider === "opencode"} />
      {cloud ? <CloudComputerList provider={provider} label={descriptor.label} lanes={lanes} keys={cloudKeys} onLanePin={onLanePin} InScope={InScope} />
        : view === "checking" ? <div className="kit-card ade-pv-machine-note">Checking computer…</div>
        : offline ? (
          <div className="kit-card ade-pv-machine-note" data-ph-mask="">
            <strong>{picked?.name} is offline{offline.gap?.detail ? ` · ${offline.gap.detail}` : ""}</strong>
            {seen ? <span>Last signed in with {seen}</span> : null}
            Accounts and settings will be available when this computer is back online.
          </div>
        ) : machine ? (
          <ReportSummary.Provider value={setSummary}>
            <KeyPlaceProvider value={keyPlace}>
              <OnComputer key={machine.machineId} providerId={provider} machine={machine} part="machine" />
            </KeyPlaceProvider>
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
  if (descriptor.id === "opencode") return <OpenCodeMachineProviderBody descriptor={descriptor} ctx={ctx} />;
  if (descriptor.id === "copilot") {
    return <CopilotMachineProviderBody descriptor={descriptor} ctx={ctx} />;
  }
  return <AntigravityMachineProviderBody descriptor={descriptor} ctx={ctx} />;
}

/** OpenCode's own plans, then the model providers inside OpenCode, each with its own accounts on this computer. */
function OpenCodeMachineProviderBody({ descriptor, ctx }: { descriptor: ProviderDescriptor; ctx: ProvidersViewContext }) {
  const { machineId, pin } = useSettingsMachineScope();
  const state = useOpenCodeAccounts(null, pin);
  const { reload } = state;
  // A sign-in, a key or a switch in a provider's sheet refreshes the page's status.
  const { status } = ctx;
  const seen = useRef(status);
  useEffect(() => {
    if (seen.current === status) return;
    seen.current = status;
    void reload();
  }, [reload, status]);
  const report = useContext(ReportSummary);
  const summary = openCodeAccountsSummary(state);
  useEffect(() => {
    if (!report) return;
    report({ id: machineId, text: summary });
    return () => report(null);
  }, [machineId, report, summary]);
  return <ProviderDetailsBody descriptor={descriptor} ctx={ctx} machineFirst={<OpenCodeServices state={state} />} />;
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
  const keys = useMachineProviderKeys(provider);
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
    hasApiKey: keys.saved?.here === true || keys.environment.length > 0
      || accounts.instances.some((entry) => entry.apiKeyLogin)
      || ctx.hasKeyFor(provider === "claude" ? "anthropic" : "openai"),
    savedKeyUsable: keys.saved?.here === true && !keys.saved.rejectedAt && !keys.saved.endpoint,
  };
  const report = useContext(ReportSummary);
  const { machineId } = useSettingsMachineScope();
  const otherKey = keys.environment.length > 0 || accounts.instances.some((entry) => entry.apiKeyLogin);
  // A saved key that new chats don't start on is not how this computer is signed in.
  const idleKey = !otherKey && keys.saved?.here === true && !keyChoice(provider, accounts.instances, accounts.settings, keys).inUse ? keys.saved : null;
  const summary = logins?.signedIn !== 0 || !logins.hasApiKey ? logins?.text
    : idleKey?.rejectedAt ? "Key rejected" : idleKey && !idleKey.useWhenSignedOut ? logins.text : "API key";
  useEffect(() => {
    if (!summary || !report) return;
    report({ id: machineId, text: summary });
    return () => report(null);
  }, [machineId, report, summary]);
  return (
    <>
      <ProviderDetailsBody descriptor={descriptor} ctx={ctx} machineAccounts={logins} machineFirst={(
        <MachineAccountsView provider={provider} providerLabel={descriptor.label} accounts={accounts} keys={keys}
          onSignInChanged={() => void ctx.actions.refreshStatus({ force: true, silent: true, refreshProvider: provider })}
          onAddOpened={onAddOpened} focusInstanceId={focus?.instanceId} onFocusHandled={focus?.onHandled} />
      )} />
    </>
  );
}

function AntigravityMachineProviderBody({ descriptor, ctx }: { descriptor: ProviderDescriptor; ctx: ProvidersViewContext }) {
  const { refreshStatus, verifySignIn } = ctx.actions;
  const refresh = useCallback(() => void refreshStatus({ force: true, silent: true, refreshProvider: "antigravity" }), [refreshStatus]);
  const signIn = useAntigravitySignIn({
    onFinished: (watched) => {
      if (watched) void verifySignIn("antigravity");
      else refresh();
    },
  });
  const keys = useMachineProviderKeys("antigravity");
  const onAddOpened = useAddAccountLink();
  const { signIn: start, state, unsupported, recheck } = signIn;
  useEffect(() => {
    if (!onAddOpened || !state) return;
    start("oauth-personal");
    onAddOpened();
  }, [onAddOpened, start, state]);
  // Re-check under Troubleshooting may have found another sign-in.
  const check = ctx.signInChecks.antigravity;
  useEffect(() => {
    if (check) void recheck();
  }, [check, recheck]);

  const report = useContext(ReportSummary);
  const { machineId } = useSettingsMachineScope();
  // The sign-in only: a download on its way or a fault in Antigravity is the banner's to say.
  const summary = !state || unsupported ? null : antigravityKeySummary(state, keys.saved) ?? antigravityLoginSummary(state);
  useEffect(() => {
    if (!summary || !report) return;
    report({ id: machineId, text: summary });
    return () => report(null);
  }, [machineId, report, summary]);
  return (
    <>
      <ProviderDetailsBody descriptor={descriptor} ctx={ctx} machineFirst={<AntigravityAccounts signIn={signIn} keys={keys} onChanged={refresh} />} />
    </>
  );
}

function CopilotMachineProviderBody({ descriptor, ctx }: { descriptor: ProviderDescriptor; ctx: ProvidersViewContext }) {
  const { pin, machineId } = useSettingsMachineScope();
  const { refreshStatus } = ctx.actions;
  const refresh = useCallback(() => void refreshStatus({ force: true, silent: true, refreshProvider: "copilot" }), [refreshStatus]);
  const flow = useCopilotAccounts({ pin, onChanged: refresh });
  const keys = useMachineProviderKeys("copilot");
  const check = ctx.signInChecks.copilot;
  const { reload } = flow;
  useEffect(() => {
    if (check) void reload(true);
  }, [check, reload]);

  const report = useContext(ReportSummary);
  const baseSummary = flow.snapshot ? copilotLoginSummary(flow.snapshot) : null;
  const keyHere = keys.saved?.here === true;
  const summary = baseSummary === "Not signed in" && keyHere
    ? (keys.saved?.rejectedAt ? "Token rejected" : keys.saved?.useWhenSignedOut ? "Copilot token" : "Not signed in")
    : baseSummary;
  useEffect(() => {
    if (!summary || !report) return;
    report({ id: machineId, text: summary });
    return () => report(null);
  }, [machineId, report, summary]);
  return (
    <>
      <ProviderDetailsBody
        descriptor={descriptor}
        ctx={ctx}
        machineFirst={<CopilotAccounts flow={flow} keys={keys} onChanged={refresh} />}
      />
    </>
  );
}
