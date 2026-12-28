import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { localDiskRoute } from "../storage/localDisk";
import type { KeepAwakeLevel, KeepAwakeSnapshot } from "../../../../shared/types";
import type { RemoteMcpStatus } from "../../../../shared/types/remoteMcp";
import { isAnswering, machineState } from "../adeMcp/adeMcpState";
import { isAdeCloudProjectMachine, type ProjectMachine } from "../../../state/projectMachines";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { routesAvailable, useMachineRoutesControl, type RoutesRow } from "../../account/useMachineRoutes";
import { showToast } from "../../app/toast/toastStore";
import { ModernRow, ModernRows, SettingsMore, SettingsMoreRow, SettingsSelect, SettingsToggle } from "../primitives";
import { formatStorageBytes } from "../../../../shared/formatting";
import { KeepAwakeSection } from "../KeepAwakeSection";
import { SettingsMachineScopeProvider } from "../SettingsMachineScope";
import { machineRouteNeedsUpdate, routedPageFor, machineSectionAvailable, type SettingsMachinePage } from "../SettingsMachinesNav";
import { DefaultProjectsFolderRow } from "./DefaultProjectsFolderRow";
import { osLabel, platformWord, type MachineFacts } from "./machineFacts";
import { useSettingsMachines } from "./settingsMachinesContext";
import type { useThisComputerFacts } from "./useThisComputerFacts";
import { MachineCapabilitiesArea, MachineChecksRow, MachinePreferenceRow } from "./machineSeams";
import { MachineMemoryPanel } from "../../machineStress/MachineMemoryPanel";
import { MachineWorkCopies } from "./MachineWorkCopies";
import { MachineOnThisComputer } from "./MachineOnThisComputer";
import { TerminalShellRow } from "./TerminalShellRow";
import { plainErrorText } from "../../../lib/plainError";
import { BRAND } from "../../../../shared/brand";
import {
  ACCOUNT_MACHINE_REMOVE_CONFIRM_LABEL,
  THIS_COMPUTER_REMOVE_CONFIRM,
  ACCOUNT_MACHINE_REMOVE_CONFIRM_BODY,
  accountMachineRemoveConfirmTitle,
  accountMachineRemovedToast,
  localMachineRemoveConfirmBody,
  localMachineRemoveConfirmTitle,
} from "../../../../shared/accountDirectory";
import { confirmDialog } from "../../ui/dialog";
import { Banner } from "../../ui/notice";
import { cachedAccountMachinesNow, invalidateAccountMachines, onAccountMachinesRead } from "../../../lib/account";
import type { AdeAccountMachine } from "../../../../shared/types/account";
import { useAdeCloudLaneComputers } from "../../../state/adeCloudLaneIndex";
import { useScoutsLivingOnDeviceWarning } from "../../../state/botsStore";
import { useAppStore } from "../../../state/appStore";
import { useOptionalWebWorkspace } from "../../../webclient/workspace/WebWorkspaceContext";
import { isWebClientMode } from "../../../lib/webClientMode";

/**
 * One computer's settings, in the shape every settings page has
 * (docs/features/onboarding-and-settings/settings-map.md): the few things
 * people change first, then what is on it, then the rest closed under "More"
 * with each value visible. Every control acts on this computer through its own
 * pin; what only that computer can change says so.
 */
export function MachineSettings({
  scope,
  machine,
  name,
  fact,
  local,
}: {
  scope: SettingsMachinePage;
  machine: ProjectMachine | null;
  name: string;
  fact: MachineFacts | undefined;
  local: ReturnType<typeof useThisComputerFacts>;
}) {
  const { openMachine, openTab } = useSettingsMachines();
  const navigate = useNavigate();
  const isThis = scope.isThisMachine;
  const computers = useAdeCloudLaneComputers();
  const web = isWebClientMode();
  // Reachable through its own brain: pinned calls (or unpinned on the tab's own machine).
  const reach = machineSectionAvailable("routed", scope);
  // The computer's own values reach it through its machine route, which needs
  // no project, so a project's stalled drive never holds them up (its copy of
  // this repository only for an older DAEX there).
  const machineScope = useMemo(() => routedPageFor(scope), [scope]);
  const machineReach = machineScope != null && scope.online;
  const machineRowScope = machineScope ?? scope;
  // Its load, capabilities and memory: through the machine route, or this computer's own brain.
  const canReach = machineReach || (reach && isThis);
  // Keep awake on This computer is plain IPC to this desktop's main process
  // (which asks this computer's brain); elsewhere it is the machine route's.
  const keepAwakeScope = useMemo(
    () => (isThis ? { ...scope, target: { kind: "this" as const }, pin: null } : routedPageFor(scope, "keep_awake")),
    [isThis, scope],
  );
  const mac = fact?.platform === "mac";
  const connection = fact?.connection ?? null;
  // "darwin-arm64" from a connection: the platform is already in `os`.
  const rawArch = isThis ? local.info?.arch ?? null : connection?.arch ?? null;
  const arch = rawArch ? rawArch.split("-").pop() ?? rawArch : null;
  const os = isThis ? osLabel(local.info?.platform) : platformWord(fact?.platform);
  const projects = connection?.projects.filter((project) => project.catalogVisibility !== "system") ?? null;
  const isCloud = machine != null && isAdeCloudProjectMachine(machine, computers);
  const hasProject = useAppStore((state) => Boolean(state.project?.rootPath));
  const toolsReach = machineSectionAvailable("machine", scope);

  return (
    <div className="ade-mx-groups">
      <ModernRows>
        <KeepAwakeRow
          scope={keepAwakeScope ?? scope}
          reach={keepAwakeScope != null && scope.online}
          needsUpdate={!isThis && machineRouteNeedsUpdate(scope, "keep_awake")}
        />
        <TerminalShellRow scope={machineRowScope} reach={machineReach} />
        <ContinueRow scope={machineRowScope} reach={machineReach} />
        {isThis && !web ? <AskBeforeQuitRow /> : null}
        {!web ? <AiAppsRow machineKey={fact?.colorKey ?? null} name={name} isThis={isThis} onOpen={() => openTab("ade-mcp")} /> : null}
        {!isCloud ? (
          <DefaultProjectsFolderRow
            key={scope.machineId}
            machineName={name}
            online={isThis || scope.online}
            targetId={isThis ? null : connection?.target.id ?? scope.machineId}
          />
        ) : null}
        {/* How often "Least loaded" sends new work here (kept in the account). */}
        <MachinePreferenceRow machineKey={fact?.colorKey ?? null} name={name} />
        {/* Zero-nag local simulator/emulator checks (account-wide, dimmed for Cloud / signed out). */}
        <MachineChecksRow machineKey={fact?.colorKey ?? null} name={name} isCloud={isCloud} />
      </ModernRows>

      {/* What it has: AI sign-ins, logins and passkeys, secrets, connected apps (read-only). */}
      <MachineOnThisComputer scope={scope} machine={machine} isMac={mac} />

      <ModernRows>
        <ModernRow
          title="AI tools"
          hint={hasProject ? "Versions, sign-ins and settings on this computer" : "Open a project to manage AI tools"}
          control={!hasProject ? <span className="ade-modern-muted">No project open</span> : toolsReach ? <OpenButton label="Open AI tools" onClick={() => openMachine(scope.machineId, "agents")} /> : <UnreachableHint isThis={isThis} />}
        />
        <ModernRow
          title="Simulators"
          hint={mac ? "iPhone and Android" : "Android"}
          control={toolsReach ? <OpenButton label="Open simulators" onClick={() => openMachine(scope.machineId, "simulators")} /> : <UnreachableHint isThis={isThis} />}
        />
      </ModernRows>

      <SettingsMore>
        <ConnectionLine scope={scope} machine={machine} name={name} fact={fact} />
        {canReach ? (
          <SettingsMoreRow title="Load and what it can run" value="CPU, memory, builds, signed-in tools" sections>
            <MachineCapabilitiesArea pin={machineRowScope.pin} reach={canReach} isThisMachine={isThis} />
          </SettingsMoreRow>
        ) : null}
        {canReach ? (
          <SettingsMoreRow title="What uses its memory" value="By project, lane and app" anchor="memory" entryIds={["machines.memory"]}>
            <MachineMemoryPanel pin={machineRowScope.pin} machineName={name} />
          </SettingsMoreRow>
        ) : null}
        <SettingsMoreRow title="About this computer" entryIds={["machines.disk"]} value={[os, arch].filter(Boolean).join(", ") || (isThis && local.error.info ? "Couldn't read" : "Unknown")}>
          <ModernRows>
            <ModernRow
              title="System"
              hint={[os, arch].filter(Boolean).join(", ") || (isThis && local.error.info ? "Couldn't read" : "Unknown")}
              control={isThis && local.error.info ? <OpenButton word="Try again" label="Read the system again" onClick={local.retry} /> : null}
            />
            {isThis ? (
              <ModernRow
                anchor="machine-disk"
                title="Disk"
                hint={local.pressure && local.pressure.totalBytes > 0
                  ? `${formatStorageBytes(local.pressure.freeBytes, local.info?.platform)} free of ${formatStorageBytes(local.pressure.totalBytes, local.info?.platform)}`
                  : local.error.pressure ? "Couldn't read" : "Checking…"}
                control={local.error.pressure
                  ? <OpenButton word="Try again" label="Read the disk again" onClick={local.retry} />
                  : hasProject
                    ? <OpenButton label="Open disk space" onClick={() => navigate(localDiskRoute())} />
                    : <span className="ade-modern-muted">No project open</span>}
              />
            ) : null}
            {projects ? (
              <ModernRow
                title="Projects"
                hint={projects.length === 0 ? "None yet" : projects.slice(0, 3).map((project) => project.displayName).join(", ") + (projects.length > 3 ? ` and ${projects.length - 3} more` : "")}
              />
            ) : null}
            {!isThis && connection?.target.hostname ? <ModernRow title="Address" hint={connection.target.hostname} /> : null}
          </ModernRows>
        </SettingsMoreRow>
        <MachineWorkCopies pin={scope.pin} reach={reach} isThisMachine={isThis} />
      </SettingsMore>

      <MachineRemoveSection
        scope={scope}
        machine={machine}
        name={name}
        connection={connection}
        onRemoved={() => openMachine(null, "machines")}
      />
    </div>
  );
}

/** How this app reaches the computer: its routes and the relay switch. */
function ConnectionLine({ scope, machine, name, fact }: {
  scope: SettingsMachinePage;
  machine: ProjectMachine | null;
  name: string;
  fact: MachineFacts | undefined;
}) {
  const isThis = scope.isThisMachine;
  const enabled = routesAvailable();
  const [accountMachines, setAccountMachines] = useState<readonly AdeAccountMachine[]>(() => cachedAccountMachinesNow() ?? []);
  const [localKey, setLocalKey] = useState<string | null>(null);
  useEffect(() => onAccountMachinesRead(setAccountMachines), []);
  useEffect(() => {
    if (!isThis || !enabled) return undefined;
    let stale = false;
    void window.ade.account.getLocalMachineIdentity()
      .then((identity) => { if (!stale) setLocalKey(identity.machineKey); })
      .catch(() => {});
    return () => { stale = true; };
  }, [enabled, isThis]);
  const account = accountMachines.find((entry) => (isThis
    ? entry.machineKey === localKey
    : entry.machineKey === fact?.colorKey || (machine?.deviceId != null && entry.deviceId === machine.deviceId))) ?? null;
  const route = fact?.connection?.route ?? null;
  const relayRoutedKeys = useMemo(
    () => new Set(account && route?.kind === "relay" ? [account.machineKey] : []),
    [account, route?.kind],
  );
  const row = useMemo<RoutesRow | null>(() => (account
    ? { key: account.machineKey, name, thisMac: isThis, connected: isThis || scope.online, accountMachine: account }
    : null), [account, isThis, name, scope.online]);
  const routes = useMachineRoutesControl({
    enabled,
    rows: useMemo(() => (row ? [row] : []), [row]),
    machines: accountMachines as AdeAccountMachine[],
    relayRoutedKeys,
    reloadMachines: async () => {
      const read = await window.ade.account.listMachines();
      if (read.state === "ok") setAccountMachines(read.machines);
    },
  });
  if (!enabled || !row) return null;
  const panel = routes.routesPanelFor(row);
  if (!panel) return null;
  return (
    <>
      <SettingsMoreRow title="Connection" value={isThis ? "How your other devices reach it" : scope.online ? (route ? `Connected over ${routeWord(route.kind)}` : "Connected") : "Not connected"}>
        <div>{panel}</div>
      </SettingsMoreRow>
      {routes.relayDialog}
    </>
  );
}

/**
 * Remove this computer, another account computer, or a hand-added server right
 * from Settings → Machines, including when it is offline or no longer exists.
 * DAEX Cloud computers keep their own Delete computer flow on Settings → DAEX Cloud.
 */
function MachineRemoveSection({
  scope,
  machine,
  name,
  connection,
  onRemoved,
}: {
  scope: SettingsMachinePage;
  machine: ProjectMachine | null;
  name: string;
  connection: MachineFacts["connection"];
  onRemoved: () => void;
}) {
  const workspace = useOptionalWebWorkspace();
  const cloudIndex = useAdeCloudLaneComputers();
  const [busy, setBusy] = useState(false);
  const target = connection?.target ?? null;
  const deviceId = target?.pairedMachine?.hostIdentity?.trim() ?? machine?.deviceId ?? null;
  const scoutWarning = useScoutsLivingOnDeviceWarning(deviceId);
  const [signedInHere, setSignedInHere] = useState<boolean | null>(null);
  const [desktopAccountMachines, setDesktopAccountMachines] = useState<readonly AdeAccountMachine[]>(
    () => (workspace ? [] : (cachedAccountMachinesNow() ?? [])),
  );
  const isThis = scope.isThisMachine;

  useEffect(() => {
    if (workspace) return;
    return onAccountMachinesRead((machines) => setDesktopAccountMachines(machines));
  }, [workspace]);

  useEffect(() => {
    if (!isThis || isWebClientMode()) {
      setSignedInHere(null);
      return;
    }
    const readStatus = window.ade?.account?.status;
    if (!isAdeAvailable(readStatus)) {
      setSignedInHere(false);
      return;
    }
    let cancelled = false;
    void readStatus()
      .then((status) => { if (!cancelled) setSignedInHere(Boolean(status?.signedIn)); })
      .catch((error: unknown) => {
        console.warn("[MachineSettings] failed to read account status", error);
        if (!cancelled) setSignedInHere(false);
      });
    return () => { cancelled = true; };
  }, [isThis]);

  const knownAccountMachines = workspace ? workspace.account.machines : desktopAccountMachines;
  const accountMachineKey = target?.pairedMachine?.machineKey?.trim()
    || (knownAccountMachines.find((entry) =>
      (deviceId && entry.deviceId === deviceId)
      || entry.machineKey === scope.machineId)?.machineKey ?? null);
  const targetId = target?.id ?? (!isThis ? scope.machineId : null);
  const isLiveCloudComputer = Boolean(
    (machine && isAdeCloudProjectMachine(machine, cloudIndex))
    || (accountMachineKey && cloudIndex.computers.some(
      (computer) => computer.machineKey?.trim().toLowerCase() === accountMachineKey.toLowerCase(),
    )),
  );
  if (isLiveCloudComputer) return null;

  if (isThis) {
    const removeThisComputer = window.ade?.account?.removeThisComputer;
    if (isWebClientMode() || !signedInHere || !isAdeAvailable(removeThisComputer)) {
      return null;
    }
    const handleRemoveThis = async () => {
      if (busy) return;
      const confirmed = await confirmDialog({
        title: THIS_COMPUTER_REMOVE_CONFIRM.title,
        message: THIS_COMPUTER_REMOVE_CONFIRM.body,
        children: scoutWarning
          ? <Banner layout="inline" model={{ id: "machine-remove-this-scouts", tone: "warning", title: scoutWarning }} />
          : undefined,
        confirmLabel: THIS_COMPUTER_REMOVE_CONFIRM.confirmLabel,
        destructive: true,
        size: "md",
      });
      if (!confirmed) return;
      setBusy(true);
      try {
        await removeThisComputer();
        invalidateAccountMachines();
        showToast({ tone: "success", title: "Signed out and removed this computer" });
      } catch (error) {
        showToast({ tone: "error", title: `Couldn't remove ${name}`, message: plainErrorText(error, `Couldn't remove ${name}.`, name) });
      } finally {
        setBusy(false);
      }
    };
    return (
      <ModernRows>
        <ModernRow
          title="Sign out and remove this computer"
          hint="Takes it off every device and clears your account data here."
          control={(
            <button
              type="button"
              className="ade-modern-btn ade-modern-btn-danger"
              disabled={busy}
              onClick={() => void handleRemoveThis()}
              data-testid="machine-settings-remove"
            >
              {busy ? "Removing…" : "Sign out and remove…"}
            </button>
          )}
        />
      </ModernRows>
    );
  }

  const desktopRemoveMachine = window.ade?.account?.removeMachine;
  const canRemoveAccount = Boolean(
    accountMachineKey && (workspace ? true : isAdeAvailable(desktopRemoveMachine)),
  );
  const desktopRemoveTarget = window.ade?.remoteRuntime?.removeTarget;
  const canRemoveLocal = Boolean(
    targetId && (workspace ? true : isAdeAvailable(desktopRemoveTarget)),
  );
  if (!canRemoveAccount && !canRemoveLocal) return null;

  const handleRemoveOther = async () => {
    if (busy) return;
    if (canRemoveAccount && accountMachineKey) {
      const confirmed = await confirmDialog({
        title: accountMachineRemoveConfirmTitle(name),
        message: ACCOUNT_MACHINE_REMOVE_CONFIRM_BODY,
        children: scoutWarning
          ? <Banner layout="inline" model={{ id: "machine-remove-scouts", tone: "warning", title: scoutWarning }} />
          : undefined,
        confirmLabel: ACCOUNT_MACHINE_REMOVE_CONFIRM_LABEL,
        destructive: true,
        size: "md",
      });
      if (!confirmed) return;
      setBusy(true);
      try {
        if (workspace) {
          await workspace.removeAccountMachine(accountMachineKey);
        } else if (isAdeAvailable(desktopRemoveMachine)) {
          await desktopRemoveMachine(accountMachineKey);
          invalidateAccountMachines();
        }
        showToast({ tone: "success", title: accountMachineRemovedToast(name) });
        onRemoved();
      } catch (error) {
        showToast({ tone: "error", title: `Couldn't remove ${name}`, message: plainErrorText(error, `Couldn't remove ${name}.`, name) });
      } finally {
        setBusy(false);
      }
      return;
    }

    if (canRemoveLocal && targetId) {
      const confirmed = await confirmDialog({
        title: localMachineRemoveConfirmTitle(name),
        message: localMachineRemoveConfirmBody(name),
        confirmLabel: "Remove",
        destructive: true,
        size: "md",
      });
      if (!confirmed) return;
      setBusy(true);
      try {
        if (workspace) {
          await workspace.forgetEnvironment(targetId);
        } else if (isAdeAvailable(desktopRemoveTarget)) {
          await desktopRemoveTarget(targetId);
        }
        showToast({ tone: "success", title: `Removed ${name}` });
        onRemoved();
      } catch (error) {
        showToast({ tone: "error", title: `Couldn't remove ${name}`, message: plainErrorText(error, `Couldn't remove ${name}.`, name) });
      } finally {
        setBusy(false);
      }
    }
  };

  return (
    <ModernRows>
      <ModernRow
        title={canRemoveAccount ? "Remove from your account" : "Remove from this list"}
        hint={canRemoveAccount
          ? "Signs it out, clears your account data there, and takes it off every device."
          : "Only this computer forgets it."}
        control={(
          <button
            type="button"
            className="ade-modern-btn ade-modern-btn-danger"
            disabled={busy}
            onClick={() => void handleRemoveOther()}
            data-testid="machine-settings-remove"
          >
            {busy ? "Removing…" : canRemoveAccount ? "Remove from account…" : "Remove…"}
          </button>
        )}
      />
    </ModernRows>
  );
}

// ── Small parts ────────────────────────────────────────────────────────────

function OpenButton({ word = "Open", label, onClick }: { word?: string; label: string; onClick: () => void }) {
  return <button type="button" className="ade-modern-btn" aria-label={label} onClick={onClick}>{word}</button>;
}

/**
 * A control this window cannot reach. Another computer: change it there. This
 * one: the project tab is bound to another computer and this one has no
 * checkout, so its routed calls have nowhere to go from this tab.
 */
function UnreachableHint({ isThis }: { isThis: boolean }) {
  return <span className="ade-modern-muted">{isThis ? "Not from this project tab" : "Change it on that computer"}</span>;
}

function routeWord(kind: string): string {
  if (kind === "tailnet") return "Tailscale";
  if (kind === "lan") return "your network";
  if (kind === "relay") return `${BRAND.NAME} relay`;
  if (kind === "ssh") return "SSH";
  return kind;
}

/**
 * A read through the machine's pin, keyed on the pin's key (a rebuilt pin is
 * the same machine). `undefined` while reading, `null` when that machine
 * could not answer (an older brain, or a failed call).
 */
function usePinnedRead<T>(
  scope: SettingsMachinePage,
  enabled: boolean,
  read: (pin: SettingsMachinePage["pin"]) => Promise<T>,
): [T | null | undefined, (next: T) => void] {
  const [value, setValue] = useState<T | null | undefined>(undefined);
  const readRef = useRef(read);
  readRef.current = read;
  const pinRef = useRef(scope.pin);
  pinRef.current = scope.pin;
  const pinKey = scope.pin?.key ?? null;
  useEffect(() => {
    if (!enabled) {
      setValue(null);
      return undefined;
    }
    let cancelled = false;
    setValue(undefined);
    void Promise.resolve()
      .then(() => readRef.current(pinRef.current))
      .then((next) => {
        if (!cancelled) setValue(next);
      })
      .catch(() => {
        if (!cancelled) setValue(null);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, pinKey]);
  return [value, setValue];
}

// ── Rows that read or change the machine ───────────────────────────────────

/** "Continue chats after restarts": each computer decides its own resumes. */
function ContinueRow({ scope, reach }: { scope: SettingsMachinePage; reach: boolean }) {
  const available = isAdeAvailable(window.ade.ai?.getContinueAfterRestart);
  const can = available && (scope.isThisMachine || reach);
  const [value, setValue] = usePinnedRead(scope, can, (pin) => window.ade.ai.getContinueAfterRestart(pin));
  const [saving, setSaving] = useState(false);
  if (!available) return null;
  const save = async (next: boolean) => {
    setSaving(true);
    setValue({ enabled: next });
    try {
      setValue(await window.ade.ai.setContinueAfterRestart(next, scope.pin));
    } catch (error) {
      setValue({ enabled: !next });
      showToast({ tone: "error", title: "Couldn't save the setting", message: plainErrorText(error, `${BRAND.NAME} couldn't save the setting.`, scope.isThisMachine ? null : scope.machineName) });
    } finally {
      setSaving(false);
    }
  };
  return (
    <ModernRow
      anchor="continue-after-restart"
      title="Continue chats after a restart"
      hint="After an update, a crash or a reboot, a chat picks up where it stopped. One that waits for your answer keeps waiting."
      control={value === null
        ? <UnreachableHint isThis={scope.isThisMachine} />
        : <SettingsToggle label="Continue chats after a restart" checked={value?.enabled ?? true} disabled={!value || saving} onChange={(next) => void save(next)} />}
    />
  );
}

/** Whether DAEX asks before it quits while agents work. The way back from the prompt's "Don't ask again". */
function AskBeforeQuitRow() {
  const api = window.ade?.app;
  const [ask, setAsk] = useState<boolean | null>(null);
  useEffect(() => {
    let stale = false;
    void api?.getAskBeforeQuit?.()
      .then((value) => { if (!stale) setAsk(value); })
      .catch(() => { if (!stale) setAsk(true); });
    return () => { stale = true; };
  }, [api]);
  if (!api?.setAskBeforeQuit) return null;
  const change = (next: boolean) => {
    setAsk(next);
    void api.setAskBeforeQuit?.(next).then(setAsk).catch(() => {
      setAsk(!next);
      showToast({ tone: "error", title: "Couldn't save the setting" });
    });
  };
  return (
    <ModernRow
      anchor="quit-confirmation"
      title="Ask before quitting"
      hint={`Asks while agents are working. ${BRAND.NAME} always warns you when quitting would stop them.`}
      control={<SettingsToggle checked={ask ?? true} disabled={ask == null} onChange={change} label="Ask before quitting" />}
    />
  );
}

/** Whether AI apps outside DAEX may use this computer (`AdeMcpPage` holds the rest of DAEX MCP). */
function AiAppsRow({ machineKey, name, isThis, onOpen }: { machineKey: string | null; name: string; isThis: boolean; onOpen: () => void }) {
  const [status, setStatus] = useState<RemoteMcpStatus | null | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let stale = false;
    // The account's, so this desktop's own brain answers for every computer: no pin.
    void Promise.resolve()
      .then(() => window.ade.remoteMcpCall<RemoteMcpStatus>("getStatus", undefined, null))
      .then((next) => { if (!stale) setStatus(next); })
      .catch(() => { if (!stale) setStatus(null); });
    return () => { stale = true; };
  }, []);
  const entry = status?.machines.find((candidate) => (isThis ? candidate.isThisMachine : candidate.machineKey === machineKey)) ?? null;
  const blocked = status === undefined ? "Checking…"
    : status === null ? "Couldn't read this right now."
      : !status.enabled ? `${BRAND.NAME} MCP is off.`
        : !entry ? `${isThis ? "This computer" : name} isn't signed in to your account yet.`
          : !entry.supported ? `Update ${BRAND.NAME} on ${isThis ? "this computer" : name} first.`
            : null;
  const change = async (included: boolean) => {
    if (!entry) return;
    setSaving(true);
    try {
      setStatus(await window.ade.remoteMcpCall<RemoteMcpStatus>("setMachineIncluded", { machineKey: entry.machineKey, included }, null));
    } catch (error) {
      showToast({ tone: "error", title: "Couldn't save the setting", message: plainErrorText(error, `${BRAND.NAME} couldn't change ${entry.name}.`, entry.name) });
    } finally {
      setSaving(false);
    }
  };
  return (
    <ModernRow
      anchor="ade-mcp-computers"
      title="AI apps can use it"
      hint={blocked ?? (entry?.included && !isAnswering(entry)
        ? machineState(entry, status?.relayTurnedOff === true).detail
        : "ChatGPT, Claude and other apps you connected can start work here.")}
      control={(
        <>
          {status && !status.enabled ? <OpenButton word="Set up" label={`Open ${BRAND.NAME} MCP`} onClick={onOpen} /> : null}
          <SettingsToggle label="AI apps can use it" checked={entry?.included === true && status?.enabled === true} disabled={blocked != null || saving} onChange={(next) => void change(next)} />
        </>
      )}
    />
  );
}

const KEEP_AWAKE_LABEL: Record<KeepAwakeLevel, string> = {
  never: "Never",
  "while-away": "While I'm away",
  "lid-closed": "Even with the lid closed",
};

/**
 * Keep awake. This computer opens to every choice (`KeepAwakeSection`: the
 * lid, the battery, the system's own sleep timer); another one takes the
 * level here, because its lid mode needs that Mac's own password.
 */
function KeepAwakeRow({ scope, reach, needsUpdate }: { scope: SettingsMachinePage; reach: boolean; needsUpdate: boolean }) {
  const [snapshot, setSnapshot] = usePinnedRead<KeepAwakeSnapshot>(scope, reach || scope.isThisMachine, (pin) => window.ade.keepAwakeGet(pin));
  const [saving, setSaving] = useState(false);
  const title = "Keep awake while agents work";
  if (scope.isThisMachine) {
    return (
      <SettingsMoreRow title={title} value={snapshot ? KEEP_AWAKE_LABEL[snapshot.preferences.level] : snapshot === null ? "Couldn't read" : "…"} entryIds={["general.keep-awake"]}>
        <SettingsMachineScopeProvider scope={scope}>
          <KeepAwakeSection onLevel={setSnapshot} />
        </SettingsMachineScopeProvider>
      </SettingsMoreRow>
    );
  }
  if (needsUpdate) return <ModernRow anchor="keep-awake" title={title} hint={`Update ${BRAND.NAME} on ${scope.machineName} to change this here.`} />;
  if (!snapshot || snapshot.platform === "other") {
    return (
      <ModernRow
        anchor="keep-awake"
        title={title}
        hint={snapshot === undefined ? "Checking…" : snapshot ? "That computer can't do this." : null}
        control={snapshot === null ? <UnreachableHint isThis={false} /> : null}
      />
    );
  }
  const levels: KeepAwakeLevel[] = ["never", "while-away"];
  if (snapshot.preferences.level === "lid-closed") levels.push("lid-closed");
  return (
    <ModernRow
      anchor="keep-awake"
      title={title}
      hint={snapshot.levelError ?? "A sleeping computer pauses every agent."}
      control={(
        <SettingsSelect
          ariaLabel="Keep awake"
          value={snapshot.preferences.level}
          options={levels.map((level) => ({ value: level, label: KEEP_AWAKE_LABEL[level] }))}
          disabled={saving}
          onChange={(level) => {
            setSaving(true);
            void window.ade.keepAwakeSetLevel(level, scope.pin)
              .then((next) => setSnapshot(next))
              .catch((error: unknown) => showToast({ tone: "error", title: "Couldn't change keep awake", message: plainErrorText(error, `${BRAND.NAME} couldn't change keep awake.`, scope.machineName) }))
              .finally(() => setSaving(false));
          }}
        />
      )}
    />
  );
}
