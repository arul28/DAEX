import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CaretDown, CaretRight, Moon, Plus } from "@phosphor-icons/react";
import { BRAND } from "../../../../../shared/brand";
import { ADE_CLOUD_SIGNED_OUT_SENTENCE } from "../../../../../shared/adeCloudMachine";
import type { CloudMachine } from "../../../../../shared/adeCloud";
import { CLOUD_COMPUTER_SIGNED_OUT_CONNECT } from "../../../../../shared/cloudMac";
import type { CloudLaneMachine } from "../../../../../shared/cloudLaneLaunch";
import { laneDisplayName } from "../../../../../shared/laneDisplayName";
import { MachineConnectError, sameMachineKey } from "../../../../../shared/machineAddress";
import { THIS_MACHINE_ID } from "../../../../../shared/machineIdentity";
import { machineScopePin } from "../../../../../shared/machineScope";
import type { OpenProjectBinding } from "../../../../../shared/types";
import { providerKeyEligible } from "../../../../../shared/types/apiCredentials";
import { isProviderInstanceProvider, providerAccountCanTakeChats, type ProviderInstanceProvider } from "../../../../../shared/types/providerInstances";
import { DAEX_CLOUD_WHERE_KEY } from "../../../../../shared/whereScope";
import { useTicker } from "../../../../lib/ticker";
import { invalidateAiDiscoveryCache } from "../../../../lib/aiDiscoveryCache";
import { connectMachine } from "../../../../lib/machineConnect";
import { plainErrorText } from "../../../../lib/plainError";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { useAdeCloudEnabled } from "../../../../state/cloudAccess";
import { cloudLaneLifeAvailable } from "../../../cloudLane/cloudLaneActions";
import { useCloudLanesWithoutComputer } from "../../../cloudLane/cloudLaneStores";
import { useCloudMachines } from "../../../remoteTargets/useCloudMachines";
import { showToast } from "../../../app/toast/toastStore";
import { AnchoredMenu } from "../../../ui/AnchoredMenu";
import { confirmDialog } from "../../../ui/dialog/confirm";
import { Banner } from "../../../ui/notice/Banner";
import { useMenuKeys } from "../../../ui/useMenuKeys";
import { dashLanes, removedReasonText, STATE_LABEL, type DashLane } from "../../cloudDashboard/cloudDashboardModel";
import { ProviderPanel } from "../../providerSectionPrimitives";
import { settingsMachineScope, SettingsMachineScopeProvider, useSettingsMachineScope, type SettingsMachineScope } from "../../SettingsMachineScope";
import { AntigravityAccounts, antigravityLoginSummary, antigravityMethodOf } from "../accounts/AntigravityAccounts";
import { CopilotAccounts } from "../accounts/CopilotAccounts";
import { copilotLoginSummary, useCopilotAccounts } from "../accounts/useCopilotAccounts";
import { AddApiKeyButton, ApiKeyAccountCard, ApiKeySuggestionCard, useApiKeySheet, useKeySuggestion } from "../accounts/ApiKeyAccountCard";
import { MachineAccountsView, useMachineAccounts, useMachineProviderKeys } from "../accounts/ProviderAccountsPanel";
import { useAntigravitySignIn } from "../accounts/useAntigravitySignIn";
import { ComputerMenuItem } from "../computers/ComputerMenus";
import { CLOUD_COMPUTER_PLACE, KeyPlaceProvider, type ProviderKeyState } from "../keys/useAccountProviderKeys";
import type { MachineFirstSettingsProvider } from "../providerPageModel";
import { CloudProviderSignInSheet, wakeUsesCredits } from "./CloudProviderSignInSheet";

/** On other tabs (`selected` false) only the count beside "DAEX Cloud" is needed: no clock, and no read of lanes that have no computer. */
export function useProviderCloudLanes(selected: boolean) {
  const enabled = useAdeCloudEnabled();
  const { result, loadError, loading, refresh } = useCloudMachines(enabled, { settle: selected });
  const without = useCloudLanesWithoutComputer(enabled && selected && cloudLaneLifeAvailable());
  const now = useTicker(60_000, enabled && selected);
  const rows = useMemo(() => {
    if (!enabled || result?.state !== "ok" || result.computersUnread) return [];
    return dashLanes({
      machines: result.machines as CloudLaneMachine[], account: result.account, without: without.lanes, now,
    }).sort((a, b) => Number(b.state === "awake") - Number(a.state === "awake"));
  }, [enabled, now, result, without.lanes]);
  const unread = loadError || result?.computersUnread || (result != null && result.state !== "ok");
  return {
    enabled, rows, awake: rows.filter((row) => row.state === "awake").length, refresh,
    // A lane kept without a computer is a row, not a computer.
    computers: rows.filter((row) => row.state !== "none").length,
    account: result?.state === "ok" ? result.account : null,
    loading: enabled && !rows.length && (loading || without.loading),
    error: unread ? loadError || result?.message || "Cloud computers are unavailable right now." : null,
  };
}

type Provider = { provider: MachineFirstSettingsProvider; label: string };
type LaneProps = Provider & {
  lane: DashLane;
  expanded: boolean;
  toggle: () => void;
  autoStartSignIn?: boolean;
  onAutoStartConsumed?: () => void;
  /** The connection to this awake computer came up, or went away. */
  onConnected?: (pin: OpenProjectBinding, connected: boolean) => void;
  /** Whether an account is signed in on this awake computer; null while unknown. */
  onAccount?: (laneKey: string, signedIn: boolean | null) => void;
};

function useReportAccount(onAccount: LaneProps["onAccount"], laneKey: string, signedIn: boolean | null) {
  useEffect(() => {
    onAccount?.(laneKey, signedIn);
    return () => onAccount?.(laneKey, null);
  }, [laneKey, onAccount, signedIn]);
}

/** An awake computer that takes a connection. Every other row is only text: a read could wake it. */
function connectable(lane: DashLane): string | null {
  const machine = lane.machine;
  return lane.state === "awake" && machine?.state === "running" && machine.machineKey && !machine.signedOut && !lane.unavailable
    ? machine.machineKey
    : null;
}

/** "Add account" for DAEX Cloud: an account is signed in on one cloud computer, so it asks which. */
function CloudAddAccount({ lanes, canWake, onPick }: {
  lanes: readonly DashLane[];
  /** Antigravity can wake a sleeping computer for its sign-in. */
  canWake: (lane: DashLane) => boolean;
  onPick: (lane: DashLane) => void;
}) {
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const keys = useMenuKeys(open, anchorRef);
  const choices = lanes.filter((lane) => connectable(lane) || lane.state === "asleep");
  const blocked = choices.some((lane) => connectable(lane) || canWake(lane)) ? null
    : `No cloud computer is awake. Start a cloud lane, then add an account on it.`;
  return (
    <>
      <button ref={anchorRef} type="button" className="kit-btn" data-size="sm" aria-haspopup="menu" aria-expanded={open}
        aria-disabled={blocked ? true : undefined} title={blocked ?? undefined}
        onClick={() => { if (!blocked) setOpen((value) => !value); }}>
        <Plus size={11} weight="bold" /> Add account <CaretDown size={10} weight="bold" aria-hidden />
        {blocked ? <span className="sr-only">{blocked}</span> : null}
      </button>
      <AnchoredMenu open={open} anchorRef={anchorRef} onClose={() => setOpen(false)} placement="bottom-end" role="menu"
        aria-label="Add an account on" className="ade-mpick-menu ade-pv-cmenu" id={keys.id} onKeyDown={keys.onKeyDown}>
        {choices.map((lane) => {
          const awake = connectable(lane) !== null;
          const wakes = !awake && canWake(lane);
          return (
            <ComputerMenuItem
              key={lane.key}
              role="menuitem"
              computer={{ id: lane.key, name: laneDisplayName(lane), kind: "cloud", online: true, lastSeenAt: null, machineKey: null, platform: lane.isMac ? "mac" : "linux" }}
              line={{ text: awake ? "Awake" : wakes ? "Sleeping. Wakes to sign in." : "Sleeping. Start it to add an account.", tone: "muted" }}
              disabled={!awake && !wakes}
              onClick={() => { setOpen(false); onPick(lane); }}
            />
          );
        })}
      </AnchoredMenu>
    </>
  );
}

/** A group of rows that opens on a click. */
function LaneGroup({ title, startOpen, children }: { title: string; startOpen: boolean; children: ReactNode }) {
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? startOpen;
  return (
    <section className="ade-pv-lane-group">
      <button type="button" className="ade-pv-lane-group-head" aria-expanded={open} onClick={() => setChosen(!open)}>
        <CaretRight size={12} weight="bold" aria-hidden /> {title}
      </button>
      {open ? children : null}
    </section>
  );
}

export function CloudComputerList({ provider, label, lanes, keys, onLanePin }: Provider & {
  lanes: ReturnType<typeof useProviderCloudLanes>;
  /** The account's API key, as DAEX Cloud has it. */
  keys: ProviderKeyState;
  /** An awake cloud computer that can answer for the account's key when none of the person's own is online. */
  onLanePin: (pin: OpenProjectBinding, connected: boolean) => void;
}) {
  const name = provider === "claude" ? "Claude" : provider === "codex" ? "Codex" : label;
  const isAntigravity = provider === "antigravity";
  const isCopilot = provider === "copilot";
  const cloudCopilot = useCopilotAccounts({ pin: null, enabled: isCopilot });
  const [selected, setSelected] = useState<string | null>(null);
  const [accountOn, setAccountOn] = useState<ReadonlyMap<string, boolean>>(new Map());
  const onAccount = useCallback((laneKey: string, signedIn: boolean | null) => setAccountOn((current) => {
    if ((current.get(laneKey) ?? null) === signedIn) return current;
    const next = new Map(current);
    if (signedIn === null) next.delete(laneKey);
    else next.set(laneKey, signedIn);
    return next;
  }), []);
  const [autoStartKey, setAutoStartKey] = useState<string | null>(null);
  const [wakingKey, setWakingKey] = useState<string | null>(null);
  const [cloudSignInMachine, setCloudSignInMachine] = useState<CloudMachine | null>(null);
  const keySheet = useApiKeySheet(keys, BRAND.CLOUD_NAME);
  const suggestion = useKeySuggestion(keys, provider, DAEX_CLOUD_WHERE_KEY);
  if (!lanes.enabled) return <div className="kit-card ade-pv-machine-note">{ADE_CLOUD_SIGNED_OUT_SENTENCE}</div>;

  const canWakeToSignIn = (lane: DashLane) => isAntigravity
    && lane.state === "asleep"
    && lane.machine != null
    && !lane.machine.signedOut
    && !lane.unavailable
    && (Boolean(window.ade?.cloudLaunches) || Boolean(lane.machine.machineKey));

  const wakeSleepingForAntigravity = async (lane: DashLane) => {
    const machine = lane.machine;
    if (!machine || wakingKey) return;
    if (window.ade?.cloudLaunches) {
      // Web uses CloudProviderSignInSheet, which asks credit consent before waking.
      setCloudSignInMachine(machine);
      return;
    }
    const computerName = laneDisplayName(lane);
    if (wakeUsesCredits(machine, lanes.account)) {
      const ok = await confirmDialog({
        title: `Wake ${computerName}?`,
        message: `${computerName} is asleep and uses credits while it's awake. It goes back to sleep by itself.`,
        confirmLabel: "Wake it and sign in",
      });
      if (!ok) return;
    }
    if (!machine.machineKey) return;
    setWakingKey(lane.key);
    try {
      await connectMachine(machine.machineKey);
      setAutoStartKey(lane.key);
      lanes.refresh();
      setSelected(lane.key);
    } catch (error) {
      showToast({
        tone: "error",
        title: `Couldn't wake ${computerName}`,
        message: plainErrorText(error, "Try again."),
      });
    } finally {
      setWakingKey((current) => (current === lane.key ? null : current));
    }
  };

  const row = (lane: DashLane) => {
    const machineKey = connectable(lane);
    // Never even mount a connection or accounts reader on a sleeping or transitioning computer.
    if (machineKey) {
      const expanded = selected === lane.key;
      return (
        <AwakeLane
          key={machineKey}
          machineKey={machineKey}
          lane={lane}
          provider={provider}
          label={label}
          expanded={expanded}
          toggle={() => setSelected(expanded ? null : lane.key)}
          autoStartSignIn={autoStartKey === lane.key}
          onAutoStartConsumed={() => setAutoStartKey((current) => (current === lane.key ? null : current))}
          onConnected={onLanePin}
          onAccount={onAccount}
        />
      );
    }
    return (
      <LaneRow
        key={lane.key}
        lane={lane}
        action={canWakeToSignIn(lane) ? {
          label: wakingKey === lane.key ? "Waking…" : "Sign in",
          disabled: wakingKey !== null,
          onClick: () => void wakeSleepingForAntigravity(lane),
        } : undefined}
      />
    );
  };

  const awake = lanes.rows.filter((lane) => lane.state === "awake");
  const copilotOAuthOnCloud = isCopilot && Boolean(
    cloudCopilot.snapshot?.accounts.some((account) => account.state === "active" && account.availableOnCloud),
  );
  // An awake computer that has not answered may have an account, so the key is not called the one in use.
  const keyInUse = keys.saved !== null && providerKeyEligible(keys.saved) && !copilotOAuthOnCloud && !lanes.loading && !lanes.error && awake.every((lane) => accountOn.get(lane.key) === false);
  const asleep = lanes.rows.filter((lane) => lane.state === "asleep");
  const gone = lanes.rows.filter((lane) => lane.state === "none" || lane.state === "failed");
  const moving = lanes.rows.filter((lane) => ![awake, asleep, gone].some((group) => group.includes(lane)));
  return (
    <div className="ade-pv-cloud-lanes">
      {isCopilot ? <CopilotAccounts flow={cloudCopilot} keys={null} mode="cloud" onChanged={() => invalidateAiDiscoveryCache()} /> : null}
      {/* Only the key every cloud computer shares. An account is signed in on one computer, so accounts are in its row below. */}
      <ProviderPanel title={isCopilot ? "Copilot token" : "API key"} bodyStyle={{ gap: 10 }} actions={<AddApiKeyButton keys={keys} offered={suggestion.shown} onOpen={keySheet.open} />}>
        {keys.error ? (
          <Banner layout="inline" model={{
            id: "cloud-key-read", tone: "warning", title: keys.error,
            actions: [{ label: "Try again", variant: "secondary", onClick: () => void keys.reload() }],
          }} />
        ) : null}
        <ApiKeyAccountCard keys={keys} inUse={keyInUse} onSelect={null} onManage={keySheet.open} onReplace={keySheet.replace}
          note={!keyInUse
            ? (isCopilot ? "Used where no GitHub account is signed in" : "Used where no account is signed in")
            : isCopilot ? "Uses your Copilot plan" : isAntigravity ? "No quota for API key" : undefined} />
        {suggestion.shown ? <ApiKeySuggestionCard keys={keys} onDismiss={suggestion.dismiss} placeName={BRAND.CLOUD_NAME} onManage={keySheet.open} /> : null}
        {!keys.loading && !keys.error && !keys.saved?.here && !suggestion.shown ? (
          <p>
            {isCopilot
              ? "With a fine-grained Copilot token, chats on every cloud computer can start without a GitHub account."
              : "With a key, chats on every cloud computer can start without an account."}
          </p>
        ) : null}
      </ProviderPanel>

      <header className="ade-pv-lanes-head">
        <h3>Cloud computers</h3>
        {lanes.computers ? <span>{lanes.awake} of {lanes.computers} awake</span> : null}
        {isCopilot ? null : (
          <CloudAddAccount lanes={lanes.rows} canWake={canWakeToSignIn} onPick={(lane) => {
            if (!connectable(lane)) return void wakeSleepingForAntigravity(lane);
            setAutoStartKey(lane.key);
            setSelected(lane.key);
          }} />
        )}
      </header>

      {!lanes.rows.length ? (
        <div className="kit-card ade-pv-machine-note">
          {lanes.loading ? "Checking cloud computers…" : lanes.error ? (
            <>{lanes.error} <button type="button" className="kit-btn" onClick={lanes.refresh}>Try again</button></>
          ) : isCopilot
            ? `No cloud computers yet. Your GitHub accounts above are ready whenever you start a ${name} lane on ${BRAND.CLOUD_NAME}.`
            : `No cloud computers yet. When you start a ${name} lane on ${BRAND.CLOUD_NAME}, you sign in there.`}
        </div>
      ) : null}
      {awake.map(row)}
      {moving.map(row)}
      {asleep.length ? (
        <LaneGroup title={`Sleeping computers (${asleep.length})`} startOpen={false}>{asleep.map(row)}</LaneGroup>
      ) : null}
      {gone.length ? <LaneGroup title={`Other cloud lanes (${gone.length})`} startOpen={false}>{gone.map(row)}</LaneGroup> : null}
      {keySheet.element}
      {cloudSignInMachine ? (
        <CloudProviderSignInSheet
          key={`antigravity:${cloudSignInMachine.instanceId}`}
          providerId="antigravity"
          providerLabel={label}
          machine={cloudSignInMachine}
          account={lanes.account}
          onClose={() => setCloudSignInMachine(null)}
          onSignedIn={() => {
            lanes.refresh();
          }}
        />
      ) : null}
    </div>
  );
}

function laneStatus(lane: DashLane, summary?: string) {
  if (lane.unavailable) return lane.unavailable;
  if (lane.machine?.signedOut) return CLOUD_COMPUTER_SIGNED_OUT_CONNECT;
  if (lane.state === "none") return removedReasonText(lane) ?? STATE_LABEL.none;
  if (lane.state === "asleep") return "Sleeping · signs in when started";
  if (lane.state === "failed" && lane.machine?.failure) return lane.machine.failure;
  if (lane.state === "awake" && lane.machine?.state === "running") {
    return `Awake · ${summary ?? "Waiting for a machine connection"}`;
  }
  return lane.mac?.label ?? STATE_LABEL[lane.state];
}

function LaneRow({ lane, summary, expanded, toggle, retry, action }: {
  lane: DashLane; summary?: string; expanded?: boolean; toggle?: () => void; retry?: () => void;
  action?: { label: string; disabled?: boolean; onClick: () => void };
}) {
  const sleeping = lane.state === "asleep";
  const os = lane.isMac ? "Mac" : lane.tier ? `Linux · ${lane.tier.label}` : "Linux";
  const content = (
    <>
      <span className="ade-pv-lane-id">
        {sleeping ? <Moon weight="fill" size={13} /> : <i aria-hidden data-awake={lane.state === "awake" || undefined} />}
        <strong data-ph-mask="">{laneDisplayName(lane)}</strong>
        <span className="kit-tag">{os}</span>
      </span>
      <span className="ade-pv-lane-auth" data-ph-mask="">
        {laneStatus(lane, summary)}
      </span>
      {retry ? <button type="button" className="kit-btn" onClick={retry}>Retry connection</button> : null}
      {action ? (
        <button type="button" className="kit-btn" data-size="sm" disabled={action.disabled} onClick={action.onClick}>
          {action.label}
        </button>
      ) : null}
      {toggle ? <CaretDown size={14} weight="bold" /> : null}
    </>
  );
  return toggle
    ? <button type="button" className="ade-pv-lane-row" aria-expanded={expanded} onClick={toggle}>{content}</button>
    : <div className="kit-card ade-pv-lane-row">{content}</div>;
}

function AwakeLane({ machineKey, onConnected, ...props }: LaneProps & { machineKey: string }) {
  const [connection, setConnection] = useState<SettingsMachineScope | { message: string; retryable: boolean } | null>(null);
  const [retry, setRetry] = useState(0);
  const name = laneDisplayName(props.lane);
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;
  useEffect(() => {
    let current = true;
    let connected: OpenProjectBinding | null = null;
    setConnection(null);
    // Background is essential even for a running box. It may fall asleep after the list was read.
    void connectMachine(machineKey, { background: true }).then((address) => {
      if (!current) return;
      // A desktop running on the lane can reach itself. A browser can never use a local pin.
      const local = address.kind === "this";
      const verifyKey = !local || address.machineKey != null;
      if ((local && isWebClientMode()) || (verifyKey && !sameMachineKey(machineKey, address.machineKey))) {
        setConnection({ message: "The connection doesn’t match this cloud computer.", retryable: false });
        return;
      }
      const binding = machineScopePin(local ? { kind: "this", name } : { kind: "remote", targetId: address.targetId, name });
      if (!local) {
        connected = binding;
        onConnectedRef.current?.(binding, true);
      }
      setConnection(settingsMachineScope({
        machineId: local ? THIS_MACHINE_ID : address.targetId, machineName: name, isThisMachine: local, isActiveBinding: false,
        isCloudComputer: true,
        online: true, target: { kind: "pinned", binding },
      }));
    }, (error: unknown) => {
      if (!current) return;
      // A background connection deliberately respects a manual disconnect.
      // A foreground retry could wake a machine that has since gone to sleep.
      const refusal = error instanceof MachineConnectError ? error.failure : null;
      setConnection({
        message: refusal?.message || plainErrorText(error, "Couldn’t connect to this cloud computer."),
        retryable: !refusal || refusal.reason === "unreachable" || refusal.reason === "no_room",
      });
    });
    return () => {
      current = false;
      if (connected) onConnectedRef.current?.(connected, false);
    };
  }, [machineKey, name, retry]);
  if (!connection) return <LaneRow lane={props.lane} summary="Checking accounts…" />;
  if ("message" in connection) return (
    <LaneRow lane={props.lane} summary={connection.message}
      retry={connection.retryable ? () => setRetry((value) => value + 1) : undefined} />
  );
  return (
    <SettingsMachineScopeProvider key={connection.pin?.key} scope={connection}>
      <KeyPlaceProvider value={CLOUD_COMPUTER_PLACE}>
        {isProviderInstanceProvider(props.provider)
          ? <CloudAccounts {...props} provider={props.provider} />
          : props.provider === "copilot"
            ? <CloudCopilotLane {...props} />
            : <CloudAntigravityLane {...props} />}
      </KeyPlaceProvider>
    </SettingsMachineScopeProvider>
  );
}

function CloudAccounts({ lane, provider, label, expanded, toggle, autoStartSignIn = false, onAutoStartConsumed, onAccount }: Omit<LaneProps, "provider"> & { provider: ProviderInstanceProvider }) {
  const accounts = useMachineAccounts(provider, expanded);
  const keys = useMachineProviderKeys(provider);
  const logins = accounts.instances.filter(providerAccountCanTakeChats);
  const hasKey = keys.saved?.here === true || accounts.instances.some((instance) => instance.apiKeyLogin);
  const summary = accounts.loading ? "Checking accounts…" : accounts.error || accounts.bridgeMissing ? "Accounts unavailable"
    : logins.length > 1 ? `${logins.length} accounts`
      : logins.length ? logins[0]?.account?.email || "1 account"
        : hasKey ? "API key"
          : accounts.instances.some((instance) => instance.environmentLogin) ? "Signed in"
            : keys.loading ? "Checking accounts…" : "Not signed in";
  // A login that stopped working counts: new chats there ask for a sign-in and do not move to the key.
  useReportAccount(onAccount, lane.key, accounts.loading || accounts.error || accounts.bridgeMissing ? null
    : accounts.instances.some((instance) => instance.signedIn || instance.loginBroken || instance.environmentLogin));
  return (
    <section className="kit-card ade-pv-awake">
      <LaneRow lane={lane} summary={summary} expanded={expanded} toggle={toggle} />
      {expanded ? (
        <MachineAccountsView provider={provider} providerLabel={label} accounts={accounts} keys={keys}
          onAddOpened={autoStartSignIn ? onAutoStartConsumed : null} />
      ) : null}
    </section>
  );
}

/** An awake cloud computer's Antigravity: the same Accounts box as on the person's own computers. */
function CloudAntigravityLane({ lane, expanded, toggle, autoStartSignIn = false, onAutoStartConsumed, onAccount }: LaneProps) {
  const signIn = useAntigravitySignIn({ subscribe: expanded, onFinished: () => invalidateAiDiscoveryCache() });
  const keys = useMachineProviderKeys("antigravity", expanded);
  const start = signIn.signIn;
  useEffect(() => {
    if (!autoStartSignIn) return;
    onAutoStartConsumed?.();
    start("oauth-personal");
  }, [autoStartSignIn, onAutoStartConsumed, start]);
  const method = signIn.state ? antigravityMethodOf(signIn.state) : null;
  useReportAccount(onAccount, lane.key, signIn.unsupported || !signIn.state || signIn.state.authUnknown ? null
    : method !== null && method !== "gemini-api-key");
  const summary = signIn.unsupported ? `Update ${BRAND.NAME} there to see its sign-in`
    : signIn.unreadable ? "Sign-in unavailable"
      : signIn.state ? antigravityLoginSummary(signIn.state) : "Checking sign-in…";
  return (
    <section className="kit-card ade-pv-awake">
      <LaneRow lane={lane} summary={summary} expanded={expanded} toggle={toggle} />
      {expanded ? <AntigravityAccounts signIn={signIn} keys={keys} onChanged={() => invalidateAiDiscoveryCache()} /> : signIn.sheet}
    </section>
  );
}

/** An awake cloud computer's GitHub Copilot view: shares the account OAuth grants plus any local login there. */
function CloudCopilotLane({ lane, expanded, toggle, onAccount }: LaneProps) {
  const { pin } = useSettingsMachineScope();
  const flow = useCopilotAccounts({ pin, enabled: true, onChanged: () => invalidateAiDiscoveryCache() });
  const keys = useMachineProviderKeys("copilot", expanded);
  const hasOAuthOrLocal = flow.snapshot
    ? flow.snapshot.accounts.some((account) => account.state === "active" && account.availableHere)
      || Boolean(flow.snapshot.localCopilotLogin || flow.snapshot.localGhLogin)
    : null;
  useReportAccount(onAccount, lane.key, hasOAuthOrLocal);
  const summary = flow.error ? "Sign-in unavailable" : copilotLoginSummary(flow.snapshot);
  return (
    <section className="kit-card ade-pv-awake">
      <LaneRow lane={lane} summary={summary} expanded={expanded} toggle={toggle} />
      {expanded ? <CopilotAccounts flow={flow} keys={keys} onChanged={() => invalidateAiDiscoveryCache()} /> : null}
    </section>
  );
}
