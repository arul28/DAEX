import { useEffect, useMemo, useState } from "react";
import { CaretDown, Moon } from "@phosphor-icons/react";
import { BRAND } from "../../../../../shared/brand";
import { ADE_CLOUD_SIGNED_OUT_SENTENCE } from "../../../../../shared/adeCloudMachine";
import { CLOUD_COMPUTER_SIGNED_OUT_CONNECT } from "../../../../../shared/cloudMac";
import type { CloudLaneMachine } from "../../../../../shared/cloudLaneLaunch";
import { laneDisplayName } from "../../../../../shared/laneDisplayName";
import { MachineConnectError, sameMachineKey } from "../../../../../shared/machineAddress";
import { THIS_MACHINE_ID } from "../../../../../shared/machineIdentity";
import { machineScopePin } from "../../../../../shared/machineScope";
import { providerAccountCanTakeChats, type ProviderInstanceProvider } from "../../../../../shared/types/providerInstances";
import { connectMachine } from "../../../../lib/machineConnect";
import { plainErrorText } from "../../../../lib/plainError";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { useAdeCloudEnabled } from "../../../../state/cloudAccess";
import { cloudLaneLifeAvailable } from "../../../cloudLane/cloudLaneActions";
import { useCloudLanesWithoutComputer } from "../../../cloudLane/cloudLaneStores";
import { useCloudMachines } from "../../../remoteTargets/useCloudMachines";
import { dashLanes, removedReasonText, STATE_LABEL, type DashLane } from "../../cloudDashboard/cloudDashboardModel";
import { settingsMachineScope, SettingsMachineScopeProvider, type SettingsMachineScope } from "../../SettingsMachineScope";
import { ProviderAccountsView, useMachineAccounts } from "../accounts/ProviderAccountsPanel";

/** Only lane metadata is needed for the Cloud badge on other tabs. */
export function useProviderCloudLanes(selected: boolean) {
  const enabled = useAdeCloudEnabled();
  const { result, loadError, loading, refresh } = useCloudMachines(enabled, { settle: selected });
  const without = useCloudLanesWithoutComputer(enabled && cloudLaneLifeAvailable());
  const rows = useMemo(() => {
    if (!enabled || result?.state !== "ok" || result.computersUnread) return [];
    return dashLanes({
      machines: result.machines as CloudLaneMachine[], account: result.account, without: without.lanes, now: Date.now(),
    }).sort((a, b) => Number(b.state === "awake") - Number(a.state === "awake"));
  }, [enabled, result, without.lanes]);
  const unread = loadError || result?.computersUnread || (result != null && result.state !== "ok");
  return {
    enabled, rows, awake: rows.filter((row) => row.state === "awake").length, refresh,
    loading: enabled && !rows.length && (loading || without.loading),
    error: unread ? loadError || result?.message || "Cloud computers are unavailable right now." : null,
  };
}

type Provider = { provider: ProviderInstanceProvider; label: string };
type LaneProps = Provider & { lane: DashLane; expanded: boolean; toggle: () => void };

export function CloudComputerList({ provider, label, lanes }: Provider & { lanes: ReturnType<typeof useProviderCloudLanes> }) {
  const name = provider === "claude" ? "Claude" : provider === "codex" ? "Codex" : label;
  const [selected, setSelected] = useState<string | null>(null);
  if (!lanes.enabled) return <div className="kit-card ade-pv-machine-note">{ADE_CLOUD_SIGNED_OUT_SENTENCE}</div>;
  return (
    <div className="ade-pv-cloud-lanes">
      <p>{name} runs as a CLI session on {BRAND.CLOUD_NAME}. Each cloud computer signs in individually when started.</p>
      {!lanes.rows.length ? (
        <div className="kit-card ade-pv-machine-note">
          {lanes.loading ? "Checking cloud computers…" : lanes.error ? (
            <>{lanes.error} <button type="button" className="kit-btn" onClick={lanes.refresh}>Try again</button></>
          ) : `When you start a ${name} CLI lane on ${BRAND.CLOUD_NAME}, you’ll sign in directly on that cloud computer.`}
        </div>
      ) : null}
      {lanes.rows.map((lane) => {
        const expanded = selected === lane.key;
        const machine = lane.machine;
        // Never even mount a connection or accounts reader on a sleeping or transitioning computer.
        return lane.state === "awake" && machine?.state === "running" && machine.machineKey && !machine.signedOut && !lane.unavailable
          ? <AwakeLane key={machine.machineKey} machineKey={machine.machineKey} lane={lane} provider={provider} label={label}
              expanded={expanded} toggle={() => setSelected(expanded ? null : lane.key)} />
          : <LaneRow key={lane.key} lane={lane} />;
      })}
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

function LaneRow({ lane, summary, expanded, toggle, retry }: {
  lane: DashLane; summary?: string; expanded?: boolean; toggle?: () => void; retry?: () => void;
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
      {toggle ? <CaretDown size={14} weight="bold" /> : null}
    </>
  );
  return toggle
    ? <button type="button" className="ade-pv-lane-row" aria-expanded={expanded} onClick={toggle}>{content}</button>
    : <div className="kit-card ade-pv-lane-row">{content}</div>;
}

function AwakeLane({ machineKey, ...props }: LaneProps & { machineKey: string }) {
  const [connection, setConnection] = useState<SettingsMachineScope | { message: string; retryable: boolean } | null>(null);
  const [retry, setRetry] = useState(0);
  const name = laneDisplayName(props.lane);
  useEffect(() => {
    let current = true;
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
    return () => { current = false; };
  }, [machineKey, name, retry]);
  if (!connection) return <LaneRow lane={props.lane} summary="Checking accounts…" />;
  if ("message" in connection) return (
    <LaneRow lane={props.lane} summary={connection.message}
      retry={connection.retryable ? () => setRetry((value) => value + 1) : undefined} />
  );
  return (
    <SettingsMachineScopeProvider key={connection.pin?.key} scope={connection}>
      <CloudAccounts {...props} />
    </SettingsMachineScopeProvider>
  );
}

function CloudAccounts({ lane, provider, label, expanded, toggle }: LaneProps) {
  const accounts = useMachineAccounts(provider, expanded);
  const logins = accounts.instances.filter(providerAccountCanTakeChats);
  const summary = accounts.loading ? "Checking accounts…" : accounts.error || accounts.bridgeMissing ? "Accounts unavailable"
    : !logins.length ? "Not signed in" : logins.length === 1 ? logins[0]?.account?.email || "1 account" : `${logins.length} accounts`;
  return (
    <section className="kit-card ade-pv-awake">
      <LaneRow lane={lane} summary={summary} expanded={expanded} toggle={toggle} />
      {expanded ? <ProviderAccountsView provider={provider} providerLabel={label} machineFirst accounts={accounts} /> : null}
    </section>
  );
}
