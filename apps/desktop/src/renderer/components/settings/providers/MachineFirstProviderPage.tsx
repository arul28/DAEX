import { useEffect, useMemo, useRef, useState } from "react";
import { CaretDown } from "@phosphor-icons/react";
import { useSearchParams } from "react-router-dom";
import { BRAND } from "../../../../shared/brand";
import { countProviderLogins, providerInstanceHasAccount, type ProviderInstanceProvider } from "../../../../shared/types/providerInstances";
import { isClaudePassAccountId } from "../../../../shared/types/providerLogins";
import { useAccountOwnedDropEpoch } from "../../../state/accountOwnedCaches";
import { CloudLogo } from "../../remoteTargets/cloudBrand";
import { AnchoredMenu } from "../../ui/AnchoredMenu";
import { useMenuKeys } from "../../ui/useMenuKeys";
import { useSettingsMachines } from "../machines/settingsMachinesContext";
import { PROVIDER_COMPUTER_PARAM } from "../SettingsMachineScope";
import { ProviderAccountsView, useMachineAccounts } from "./accounts/ProviderAccountsPanel";
import { accountSignedOut } from "./accounts/accountPresentation";
import { subscribeProviderAccounts } from "./accounts/useProviderInstances";
import { ComputerFace, ComputerMenuItem } from "./computers/ComputerMenus";
import { computerLabel, computerRow, ownComputersOf, type SignInComputer } from "./computers/computerSignInsModel";
import { useComputerSignIns, type ComputerSignIns } from "./computers/useComputerSignIns";
import { CloudComputerList, useProviderCloudLanes } from "./cloud/CloudComputerList";
import { providerDescriptor } from "./descriptors";
import { useAddAccountLink, useFocusAccountLink, useReplaceSearch, type ProviderOnComputerView } from "./ProviderDetailPage";
import { ProviderDetailsBody } from "./ProviderDetails";
import { ProviderLogo3d } from "./ProviderHero";
import { providerBrand, providerThemeVars } from "./providerBrand";
import { useHasActiveSignIn } from "./signInTransport";
import type { ProviderDescriptor, ProvidersViewContext } from "./types";
import "./machineFirst.css";

function computerSummary(provider: ProviderInstanceProvider, computer: SignInComputer, signIns: ComputerSignIns) {
  if (!computer.online) return "Offline";
  const read = signIns.reads.get(computer.id);
  if (!read || read.state === "loading") return "Checking…";
  if (read.state !== "ok" || !read.instances) return "Online";
  const count = countProviderLogins(read.instances.filter((entry) =>
    entry.provider === provider && !isClaudePassAccountId(entry.id) && providerInstanceHasAccount(entry)));
  return count === 0 ? "Not signed in" : count === 1 ? "1 account" : `${count} accounts`;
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
  const primary = picked ?? computers[0];
  return (
    <div className="ade-pv-computers" role="group" aria-label="Computer" data-many={computers.length >= 5 || undefined}>
      {computers.length < 5 && computers.map((computer) => (
        <button type="button" key={computer.id} className="ade-pv-computer" aria-pressed={picked?.id === computer.id}
          onClick={() => onPick(computer.id)}>
          {face(computer)}
        </button>
      ))}
      {primary ? (
        <>
          <button type="button" className="ade-pv-computer-picker" ref={anchor} aria-haspopup="menu" aria-expanded={open}
            aria-pressed={!!picked} onClick={() => setOpen(!open)}>
            {face(primary)}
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
      <button type="button" className="ade-pv-cloud-choice" aria-label={BRAND.CLOUD_NAME} aria-pressed={cloud} onClick={() => onPick("cloud")}>
        <CloudLogo size={18} />
        <strong>{BRAND.CLOUD_NAME}</strong>
        {total > 0 ? <span title={`${awake} of ${total} awake`}>{awake}/{total}</span> : null}
      </button>
    </div>
  );
}

/** Only the selected computer mounts a settings subtree. A missing link target must never run an add here. */
export function MachineFirstProviderPage({ provider, OnComputer }: { provider: ProviderInstanceProvider; OnComputer: ProviderOnComputerView }) {
  const descriptor = providerDescriptor(provider)!;
  const brand = providerBrand(provider);
  const epoch = useAccountOwnedDropEpoch();
  const { machines } = useSettingsMachines();
  const signIns = useComputerSignIns({ accounts: true });
  const computers = useMemo(() => {
    // A just-connected cloud target may answer before the machine index catches up.
    const own = ownComputersOf(signIns.computers).filter((computer) => {
      const read = signIns.reads.get(computer.id);
      return read?.state !== "ok" || !read.status.thisComputer.cloudComputer;
    });
    return own.sort((a, b) => Number(b.kind === "this") - Number(a.kind === "this") || a.name.localeCompare(b.name));
  }, [signIns.computers, signIns.reads]);
  const [params] = useSearchParams();
  const replaceSearch = useReplaceSearch();
  const requested = params.get(PROVIDER_COMPUTER_PARAM) ?? params.get("machine");
  const cloud = requested === "cloud" || requested === "ade-cloud"
    || params.get("tab") === "cloud" || params.get("tab") === "ade-cloud"
    || (!requested && !computers.length);
  const activeId = machines.find((entry) => entry.isActiveBinding)?.machineId;
  const defaultComputer = computers.find((computer) => computer.kind === "this")
    ?? computers.find((computer) => computer.id === activeId) ?? computers[0];
  const picked = cloud ? null : (requested ? computers.find((computer) => computer.id === requested) : defaultComputer) ?? null;
  const machine = machines.find((entry) => entry.machineId === picked?.id);
  const signingIn = useHasActiveSignIn(picked?.id);
  const lanes = useProviderCloudLanes(cloud);
  const pick = (id: string) => replaceSearch((next) => {
    next.set(PROVIDER_COMPUTER_PARAM, id);
    for (const name of ["machine", "from", "add", "account"]) next.delete(name);
  });
  const { askAgain, reach } = signIns;
  const selectedId = picked?.id;
  const pinKey = selectedId ? reach(selectedId)?.pin?.key : null;
  useEffect(() => {
    if (!selectedId) return;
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
      <ComputerBar computers={computers} picked={picked} cloud={cloud} onPick={pick} summary={(computer) => computerSummary(provider, computer, signIns)}
        awake={lanes.awake} total={lanes.rows.length} />
      {cloud ? <CloudComputerList provider={provider} label={descriptor.label} lanes={lanes} />
        : offline ? (
          <div className="kit-card ade-pv-machine-note" data-ph-mask="">
            <strong>{picked?.name} is offline{offline.gap?.detail ? ` · ${offline.gap.detail}` : ""}</strong>
            {seen ? <span>Last signed in with {seen}</span> : null}
            Accounts and settings will be available when this computer is back online.
          </div>
        ) : machine ? <OnComputer key={machine.machineId} providerId={provider} machine={machine} part="machine" />
          : <div className="kit-card ade-pv-machine-note">This computer isn’t available. Choose another computer above.</div>}
    </div>
  );
}

/** The same scoped accounts view is also used on an awake cloud computer, without the project settings. */
export function MachineProviderBody({ descriptor, ctx }: { descriptor: ProviderDescriptor; ctx: ProvidersViewContext }) {
  const provider = descriptor.id as ProviderInstanceProvider;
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
  const count = accounts.loading || accounts.bridgeMissing || accounts.error ? null : accounts.instances.filter((entry) =>
    !entry.sameLoginAs && !accountSignedOut(accounts.snapshot, provider, entry)).length;
  return (
    <>
      <ProviderAccountsView provider={provider} providerLabel={descriptor.label} accounts={accounts} machineFirst
        onSignInChanged={() => void ctx.actions.refreshStatus({ force: true, silent: true, refreshProvider: provider })}
        onAddOpened={onAddOpened} focusInstanceId={focus?.instanceId} onFocusHandled={focus?.onHandled} />
      <ProviderDetailsBody descriptor={descriptor} ctx={ctx} machineAccounts={count} />
    </>
  );
}
