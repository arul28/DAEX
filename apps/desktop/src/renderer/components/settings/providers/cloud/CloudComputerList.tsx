import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowSquareOut, CaretDown, Key, Moon } from "@phosphor-icons/react";
import { BRAND } from "../../../../../shared/brand";
import { ADE_CLOUD_SIGNED_OUT_SENTENCE } from "../../../../../shared/adeCloudMachine";
import type { CloudMachine } from "../../../../../shared/adeCloud";
import { CLOUD_SIGN_INS } from "../../../../../shared/cloudSignIns";
import { CLOUD_COMPUTER_SIGNED_OUT_CONNECT } from "../../../../../shared/cloudMac";
import type { CloudLaneMachine } from "../../../../../shared/cloudLaneLaunch";
import { laneDisplayName } from "../../../../../shared/laneDisplayName";
import { MachineConnectError, sameMachineKey } from "../../../../../shared/machineAddress";
import { THIS_MACHINE_ID } from "../../../../../shared/machineIdentity";
import { machineScopePin } from "../../../../../shared/machineScope";
import { isAntigravitySignInRunning, type AntigravitySignInState } from "../../../../../shared/types/config";
import { isProviderInstanceProvider, providerAccountCanTakeChats, type ProviderInstanceProvider } from "../../../../../shared/types/providerInstances";
import { extractError, ipcErrorMessage } from "../../../../lib/format";
import { connectMachine } from "../../../../lib/machineConnect";
import { openExternalUrl } from "../../../../lib/openExternal";
import { plainErrorText } from "../../../../lib/plainError";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { accountReadStamp, accountScope, isAccountReadCurrent, onAccountScopeChange } from "../../../../state/accountScopedStorage";
import { useAdeCloudEnabled } from "../../../../state/cloudAccess";
import { cloudLaneLifeAvailable } from "../../../cloudLane/cloudLaneActions";
import { useCloudLanesWithoutComputer } from "../../../cloudLane/cloudLaneStores";
import { useCloudMachines } from "../../../remoteTargets/useCloudMachines";
import { showToast } from "../../../app/toast/toastStore";
import { confirmDialog } from "../../../ui/dialog/confirm";
import { NoticeBadge } from "../../../ui/notice/NoticeParts";
import { SettingsTextField } from "../../primitives";
import { dashLanes, removedReasonText, STATE_LABEL, type DashLane } from "../../cloudDashboard/cloudDashboardModel";
import { settingsMachineScope, SettingsMachineScopeProvider, useSettingsMachineScope, type SettingsMachineScope } from "../../SettingsMachineScope";
import { ProviderAccountsView, useMachineAccounts } from "../accounts/ProviderAccountsPanel";
import { SignOutHere } from "../computers/SignOutHere";
import { providerActionMessage } from "../providerErrorMessage";
import type { MachineFirstSettingsProvider } from "../providerPageModel";
import { AntigravitySignInSheetView } from "../ProviderSignInSheet";
import { retryTransientSignInCall, useSignInPoll } from "../signInTransport";
import { CloudProviderSignInSheet, wakeUsesCredits } from "./CloudProviderSignInSheet";

const ANTIGRAVITY_POLL_MS = 1_000;
const ANTIGRAVITY_SIGN_IN_TIMEOUT_MS = 300_000;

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
};

export function CloudComputerList({ provider, label, lanes }: Provider & { lanes: ReturnType<typeof useProviderCloudLanes> }) {
  const name = provider === "claude" ? "Claude" : provider === "codex" ? "Codex" : label;
  const isAntigravity = provider === "antigravity";
  const [selected, setSelected] = useState<string | null>(null);
  const [autoStartKey, setAutoStartKey] = useState<string | null>(null);
  const [wakingKey, setWakingKey] = useState<string | null>(null);
  const [cloudSignInMachine, setCloudSignInMachine] = useState<CloudMachine | null>(null);
  if (!lanes.enabled) return <div className="kit-card ade-pv-machine-note">{ADE_CLOUD_SIGNED_OUT_SENTENCE}</div>;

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

  return (
    <div className="ade-pv-cloud-lanes">
      <p>
        {isAntigravity
          ? `Antigravity runs native chats and CLI sessions on ${BRAND.CLOUD_NAME}. Sign in with Google on each cloud computer, or save a Gemini API key below.`
          : `${name} runs as a CLI session on ${BRAND.CLOUD_NAME}. Each cloud computer signs in individually when started.`}
      </p>
      {!lanes.rows.length ? (
        <div className="kit-card ade-pv-machine-note">
          {lanes.loading ? "Checking cloud computers…" : lanes.error ? (
            <>{lanes.error} <button type="button" className="kit-btn" onClick={lanes.refresh}>Try again</button></>
          ) : isAntigravity
            ? `When you start an Antigravity lane on ${BRAND.CLOUD_NAME}, you’ll sign in with Google on that cloud computer, or you can save a Gemini API key below.`
            : `When you start a ${name} CLI lane on ${BRAND.CLOUD_NAME}, you’ll sign in directly on that cloud computer.`}
        </div>
      ) : null}
      {lanes.rows.map((lane) => {
        const expanded = selected === lane.key;
        const machine = lane.machine;
        // Never even mount a connection or accounts reader on a sleeping or transitioning computer.
        if (lane.state === "awake" && machine?.state === "running" && machine.machineKey && !machine.signedOut && !lane.unavailable) {
          return (
            <AwakeLane
              key={machine.machineKey}
              machineKey={machine.machineKey}
              lane={lane}
              provider={provider}
              label={label}
              expanded={expanded}
              toggle={() => setSelected(expanded ? null : lane.key)}
              autoStartSignIn={autoStartKey === lane.key}
              onAutoStartConsumed={() => setAutoStartKey((current) => (current === lane.key ? null : current))}
            />
          );
        }
        const canExplicitWakeSignIn = isAntigravity
          && lane.state === "asleep"
          && machine != null
          && !machine.signedOut
          && !lane.unavailable
          && (Boolean(window.ade?.cloudLaunches) || Boolean(machine.machineKey));
        return (
          <LaneRow
            key={lane.key}
            lane={lane}
            action={canExplicitWakeSignIn ? {
              label: wakingKey === lane.key ? "Waking…" : "Sign in",
              disabled: wakingKey !== null,
              onClick: () => void wakeSleepingForAntigravity(lane),
            } : undefined}
          />
        );
      })}
      {isAntigravity ? <CloudGeminiApiKeyCard /> : null}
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
      {isProviderInstanceProvider(props.provider)
        ? <CloudAccounts {...props} provider={props.provider} />
        : <CloudAntigravityLane {...props} />}
    </SettingsMachineScopeProvider>
  );
}

function CloudAccounts({ lane, provider, label, expanded, toggle }: Omit<LaneProps, "provider"> & { provider: ProviderInstanceProvider }) {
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

/** Awake Cloud VM row for Antigravity: passive status check + paste-code Google sign-in on tap. */
function CloudAntigravityLane({ lane, label, expanded, toggle, autoStartSignIn = false, onAutoStartConsumed }: LaneProps) {
  const { pin, isThisMachine, machineName } = useSettingsMachineScope();
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  const [state, setState] = useState<AntigravitySignInState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"start" | "complete" | null>(null);
  const [sheet, setSheet] = useState<{ fresh: true; since: AntigravitySignInState | null } | { fresh: false } | null>(null);
  const aliveRef = useRef(true);
  const startAttemptRef = useRef(0);
  const activeFlowIdRef = useRef<string | null>(null);
  activeFlowIdRef.current = state?.flowId ?? null;
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      startAttemptRef.current += 1;
    };
  }, []);

  const readStatus = useCallback(async () => {
    const read = window.ade?.ai?.antigravitySignInStatus;
    if (!read) {
      if (aliveRef.current) setLoading(false);
      return;
    }
    const attempt = startAttemptRef.current;
    try {
      const next = await retryTransientSignInCall(
        () => read(pinRef.current),
        { isCancelled: () => !aliveRef.current || startAttemptRef.current !== attempt },
      );
      if (!aliveRef.current || startAttemptRef.current !== attempt) return;
      setState(next);
      setError(null);
    } catch (err) {
      if (aliveRef.current && startAttemptRef.current === attempt) {
        setError(providerActionMessage(err, "Couldn't check Antigravity sign-in."));
      }
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    setError(null);
    void readStatus();
  }, [pinKey, readStatus]);

  useSignInPoll({
    active: isAntigravitySignInRunning(state) && busy !== "start",
    intervalMs: ANTIGRAVITY_POLL_MS,
    immediate: true,
    onError: (err) => {
      if (!aliveRef.current) return;
      const message = providerActionMessage(err, "Lost track of that sign-in.");
      setError(message);
      setState((current) => (current ? { ...current, phase: "failed", message } : current));
    },
    poll: async () => {
      const read = window.ade?.ai?.antigravitySignInStatus;
      if (!read) return;
      const attempt = startAttemptRef.current;
      let next: AntigravitySignInState | null;
      try {
        next = await read(pinRef.current);
      } catch (err) {
        if (!aliveRef.current || startAttemptRef.current !== attempt) return;
        throw err;
      }
      if (!aliveRef.current || startAttemptRef.current !== attempt) return;
      if (!next) return false;
      setError(null);
      setState(next);
    },
  });

  const startPasteSignIn = useCallback(async (sinceState?: AntigravitySignInState | null) => {
    const begin = window.ade?.ai?.antigravitySignInStart;
    if (!begin) {
      setError(`${BRAND.NAME} on ${machineName} cannot sign in to Antigravity yet.`);
      return;
    }
    const attempt = ++startAttemptRef.current;
    let settledHere = false;
    setBusy("start");
    setError(null);
    setSheet({ fresh: true, since: sinceState ?? null });
    try {
      const next = await begin({ method: "oauth-personal", transport: "paste", timeoutMs: ANTIGRAVITY_SIGN_IN_TIMEOUT_MS }, pinRef.current);
      if (!aliveRef.current || startAttemptRef.current !== attempt) {
        if (next?.flowId && isAntigravitySignInRunning(next)) {
          void window.ade?.ai?.antigravitySignInCancel?.({ flowId: next.flowId }, pinRef.current).catch(() => undefined);
        }
        return;
      }
      settledHere = true;
      startAttemptRef.current += 1;
      if (next) setState(next);
    } catch (err) {
      if (aliveRef.current && startAttemptRef.current === attempt) {
        setError(providerActionMessage(err, "Couldn't start Antigravity sign-in."));
      }
    } finally {
      if (aliveRef.current && (settledHere || startAttemptRef.current === attempt)) setBusy(null);
    }
  }, [machineName]);

  const autoStartedRef = useRef(false);
  useEffect(() => {
    if (!autoStartSignIn || autoStartedRef.current) return;
    autoStartedRef.current = true;
    onAutoStartConsumed?.();
    void startPasteSignIn(state);
  }, [autoStartSignIn, onAutoStartConsumed, startPasteSignIn, state]);

  const completePaste = async (address: string) => {
    const flowId = state?.flowId;
    const send = window.ade?.ai?.antigravitySignInComplete;
    if (!flowId || !send) return;
    setBusy("complete");
    setError(null);
    try {
      const next = await retryTransientSignInCall(
        () => send({ flowId, callbackUrl: address.trim() }, pinRef.current),
        { isCancelled: () => !aliveRef.current || activeFlowIdRef.current !== flowId },
      );
      if (aliveRef.current && next) setState(next);
    } catch (err) {
      if (aliveRef.current) setError(providerActionMessage(err, "That code was not accepted."));
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  };

  const closeSheet = () => {
    startAttemptRef.current += 1;
    setBusy((current) => (current === "start" ? null : current));
    const flowId = state?.flowId;
    if (flowId && isAntigravitySignInRunning(state)) {
      void window.ade?.ai?.antigravitySignInCancel?.({ flowId }, pinRef.current).catch(() => undefined);
    }
    setSheet(null);
  };

  const summary = loading
    ? "Checking sign-in…"
    : error && !state
      ? "Sign-in unavailable"
      : state?.signedIn
        ? "Signed in"
        : state?.authUnknown
          ? "Unknown"
          : "Not signed in";

  const canSignOut = Boolean(
    state?.signedIn
    && (!state.recordedMethod || state.recordedMethod === "oauth-personal" || state.recordedMethod === "oauth-business"),
  );
  const sheetState = !sheet ? null : sheet.fresh ? (state && state !== sheet.since ? state : null) : state;

  return (
    <section className="kit-card ade-pv-awake">
      <LaneRow lane={lane} summary={summary} expanded={expanded} toggle={toggle} />
      {expanded ? (
        <div className="kit-card-body flex flex-wrap items-center justify-between gap-3">
          <div className="text-[12px] text-muted-fg">
            {state?.signedIn
              ? `Signed in to ${label} on ${machineName}.`
              : state?.authUnknown
                ? `Couldn't read the saved sign-in on ${machineName}. Sign in with Google again if needed.`
                : `Sign in to ${label} with Google on ${machineName} using a pasted code.`}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canSignOut ? (
              <SignOutHere provider="antigravity" label={label} onDone={() => void readStatus()} />
            ) : null}
            <button
              type="button"
              className="kit-btn kit-btn-primary"
              data-size="sm"
              disabled={busy === "start"}
              onClick={() => void startPasteSignIn(state)}
            >
              {state?.signedIn ? "Sign in again" : "Sign in with Google"}
            </button>
          </div>
          {error && !sheet ? <p role="alert" className="w-full text-[12px] text-error">{error}</p> : null}
        </div>
      ) : null}
      {sheet ? (
        <AntigravitySignInSheetView
          state={sheetState}
          starting={busy === "start" || (sheet.fresh && !sheetState && !error)}
          machine={{ pin, isThisMachine, machineName }}
          submitting={busy === "complete"}
          onSubmitAddress={(address) => void completePaste(address)}
          onClose={closeSheet}
          onTryAgain={() => void startPasteSignIn(state)}
          error={error}
        />
      ) : null}
    </section>
  );
}

/** Optional Cloud Gemini API key row (`PUT /cloud/sign-ins/antigravity`) for both Desktop and Hosted Web. */
function CloudGeminiApiKeyCard() {
  const spec = CLOUD_SIGN_INS.find((entry) => entry.id === "antigravity");
  const [keyState, setKeyState] = useState<"loading" | "saved" | "absent" | "unknown">("loading");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const readGenRef = useRef(0);
  const removeConfirmAbortRef = useRef<AbortController | null>(null);

  const load = useCallback(() => {
    const gen = ++readGenRef.current;
    const stamp = accountReadStamp();
    const read = async (): Promise<"saved" | "absent" | "unknown"> => {
      if (window.ade?.cloudLaunches?.signIns) {
        const res = await window.ade.cloudLaunches.signIns();
        if (res.unknown) return "unknown";
        return res.signIns.some((entry) => entry.id === "antigravity" && entry.saved) ? "saved" : "absent";
      }
      if (window.ade?.cloud?.cloudSignInStatus) {
        const res = await window.ade.cloud.cloudSignInStatus();
        if (!res || res.unknown) return "unknown";
        return res.saved.some((entry) => entry.id === "antigravity" && entry.saved) ? "saved" : "absent";
      }
      return "unknown";
    };
    void read().then(
      (next) => {
        if (mountedRef.current && gen === readGenRef.current && isAccountReadCurrent(stamp)) {
          setKeyState(next);
        }
      },
      () => {
        if (mountedRef.current && gen === readGenRef.current && isAccountReadCurrent(stamp)) {
          setKeyState("unknown");
        }
      },
    );
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    load();
    const offCloud = window.ade?.cloud?.onCloudSignInChanged?.(load);
    const offAccount = onAccountScopeChange(() => {
      readGenRef.current += 1;
      removeConfirmAbortRef.current?.abort();
      removeConfirmAbortRef.current = null;
      setKeyState("loading");
      setEditing(false);
      setDraft("");
      setError(null);
      if (accountScope()) load();
    });
    return () => {
      mountedRef.current = false;
      readGenRef.current += 1;
      removeConfirmAbortRef.current?.abort();
      removeConfirmAbortRef.current = null;
      offCloud?.();
      offAccount();
    };
  }, [load]);

  if (!spec) return null;

  const saved = keyState === "saved";

  const save = async () => {
    const trimmed = draft.trim();
    if (!trimmed || saving) return;
    const stamp = accountReadStamp();
    readGenRef.current += 1;
    setSaving(true);
    setError(null);
    try {
      if (window.ade?.cloudLaunches?.saveSignIn) {
        const next = await window.ade.cloudLaunches.saveSignIn("antigravity", trimmed);
        readGenRef.current += 1;
        if (mountedRef.current && isAccountReadCurrent(stamp)) {
          setKeyState(next.signIns.some((entry) => entry.id === "antigravity" && entry.saved) ? "saved" : "absent");
        }
      } else if (window.ade?.cloud?.cloudSignInSaveKey) {
        const next = await window.ade.cloud.cloudSignInSaveKey("antigravity", trimmed);
        readGenRef.current += 1;
        if (next && mountedRef.current && isAccountReadCurrent(stamp)) {
          setKeyState(next.saved.some((entry) => entry.id === "antigravity" && entry.saved) ? "saved" : "absent");
        }
      } else {
        throw new Error(`Couldn't save a ${spec.keyName} from this window.`);
      }
      if (mountedRef.current) {
        setDraft("");
        setEditing(false);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(ipcErrorMessage(err) || extractError(err) || `${BRAND.NAME} couldn't save the key. Try again.`);
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const remove = async () => {
    if (removing) return;
    const stamp = accountReadStamp();
    removeConfirmAbortRef.current?.abort();
    const controller = new AbortController();
    removeConfirmAbortRef.current = controller;
    let ok = false;
    try {
      ok = await confirmDialog({
        title: `Remove your ${spec.keyName}?`,
        message: `${BRAND.CLOUD_NAME} computers signed in with Google keep working; computers without a Google sign-in will ask you to sign in.`,
        confirmLabel: "Remove",
        destructive: true,
        signal: controller.signal,
      });
    } finally {
      if (removeConfirmAbortRef.current === controller) removeConfirmAbortRef.current = null;
    }
    if (!ok || !mountedRef.current || !isAccountReadCurrent(stamp)) return;
    readGenRef.current += 1;
    setRemoving(true);
    setError(null);
    try {
      if (window.ade?.cloudLaunches?.removeSignIn) {
        const next = await window.ade.cloudLaunches.removeSignIn("antigravity");
        readGenRef.current += 1;
        if (mountedRef.current && isAccountReadCurrent(stamp)) {
          setKeyState(next.signIns.some((entry) => entry.id === "antigravity" && entry.saved) ? "saved" : "absent");
        }
      } else if (window.ade?.cloud?.cloudSignInRemove) {
        const next = await window.ade.cloud.cloudSignInRemove("antigravity");
        readGenRef.current += 1;
        if (next && mountedRef.current && isAccountReadCurrent(stamp)) {
          setKeyState(next.saved.some((entry) => entry.id === "antigravity" && entry.saved) ? "saved" : "absent");
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(ipcErrorMessage(err) || extractError(err) || `${BRAND.NAME} couldn't remove the key. Try again.`);
      }
    } finally {
      if (mountedRef.current) setRemoving(false);
    }
  };

  const statusText = keyState === "loading"
    ? "· Checking…"
    : keyState === "saved"
      ? "· Saved"
      : keyState === "absent"
        ? "· Not saved"
        : "· Status unavailable";

  return (
    <section className="kit-card" data-testid="ade-cloud-key-antigravity">
      <header className="kit-card-head">
        <Key size={14} />
        Saved {spec.keyName} for {BRAND.CLOUD_NAME}
      </header>
      <div className="kit-card-body flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-medium text-fg">{spec.keyName}</span>
          <span className="text-[12px] text-muted-fg">{statusText}</span>
          {saved ? <NoticeBadge tone="accent">Optional fallback</NoticeBadge> : null}
          <span className="flex-1" />
          <button
            type="button"
            className="kit-btn"
            data-size="sm"
            disabled={saving || removing}
            onClick={() => {
              setDraft("");
              setError(null);
              setEditing((open) => !open);
            }}
          >
            {editing ? "Cancel" : saved ? "Replace" : "Add key"}
          </button>
          {saved ? (
            <button
              type="button"
              className="kit-btn kit-btn-ghost"
              data-size="sm"
              data-tone="crit"
              disabled={saving || removing}
              onClick={() => void remove()}
            >
              {removing ? "Removing…" : "Remove"}
            </button>
          ) : null}
        </div>
        <p className="m-0 text-[12px] leading-[1.45] text-muted-fg">
          {spec.note}
          {spec.keyUrl ? (
            <>
              {" "}
              <button
                type="button"
                className="inline-flex items-center gap-0.5 text-accent hover:underline"
                onClick={() => openExternalUrl(spec.keyUrl!)}
              >
                Get a key <ArrowSquareOut size={11} aria-hidden />
              </button>
            </>
          ) : null}
        </p>
        {editing ? (
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <SettingsTextField
                type="password"
                value={draft}
                onChange={setDraft}
                placeholder={`Paste your ${spec.keyName}`}
                ariaLabel={spec.keyName}
                mono
                autoFocus
                autoComplete="off"
                spellCheck={false}
                onKeyDown={(event) => { if (event.key === "Enter") void save(); }}
              />
            </div>
            <button
              type="button"
              className="ade-modern-btn"
              data-tone="primary"
              disabled={saving || !draft.trim()}
              onClick={() => void save()}
            >
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        ) : null}
        {error ? <span role="alert" className="text-[12px] text-error">{error}</span> : null}
      </div>
    </section>
  );
}
