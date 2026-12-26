/**
 * `machineDesktop.*` over sync: a private desktop on this machine, or its own
 * screen once a person there allowed it, for the owner's own paired controller
 * devices, with no project.
 *
 * Served by both sync ingresses, like `machine_stats.*` and `bots.*`: the
 * brain's projectless ingress (`brainProjectActionsSyncHandler.ts`) and a
 * project host (`syncRemoteCommandService.ts`), both reaching the brain's one
 * host (`machineDesktopProcessHost.ts`).
 *
 * Who may call is the host's word from the pairing record, checked twice: the
 * descriptor policy (controller-only, never a viewer) at the ingress's policy
 * gate, then `machineDesktopCallerRefusal` here, which also refuses a
 * lane-share guest and any peer without a pairing record. This computer's own
 * screen is narrower still (`machineDesktopPhysicalAllowed`): only the owner's
 * paired iPhone or iPad app, because no web client uses it yet and a browser
 * paired inside a profile an agent drives would hand that agent the real
 * screen. Agents have no way
 * in: there is no action domain, RPC method or CLI verb for it. The one related
 * CLI command (`daex machines share-screen`) only records or removes the
 * permission, and turning it on needs the person at the computer.
 */
import type { SyncRemoteCommandDescriptor } from "../../../../desktop/src/shared/types";
import type { MacDesktopSyncStreamSink } from "../../../../desktop/src/main/services/macDesktop/macDesktopSyncStream";
import {
  MACHINE_DESKTOP_ERROR_CODES,
  MACHINE_DESKTOP_SYNC_ACTIONS,
  isMachineDesktopSyncAction,
  type MachineDesktopSyncAction,
} from "../../../../desktop/src/shared/types/machineDesktop";
import { MachineDesktopError, type MachineDesktopHost } from "./machineDesktopHost";

export { MACHINE_DESKTOP_SYNC_ACTIONS, isMachineDesktopSyncAction };

/** Controller-only, never queued: a replayed start or input could act twice. */
const CONTROLLER_ONLY = { viewerAllowed: false, controllerAllowed: true, queueable: false } as const;

export function machineDesktopRemoteCommandDescriptors(): SyncRemoteCommandDescriptor[] {
  return MACHINE_DESKTOP_SYNC_ACTIONS.map((action) => ({
    action,
    scope: "runtime" as const,
    policy: { ...CONTROLLER_ONLY },
  }));
}

/** The subscribe/unsubscribe pair needs the socket's stream sink. */
export function isMachineDesktopStreamAction(action: string): boolean {
  return action === "machineDesktop.streamSubscribe" || action === "machineDesktop.streamUnsubscribe";
}

/** What the ingress knows about the peer. Never the wire's claims. */
export type MachineDesktopPeerFacts = {
  /** Set only for a peer that authenticated with its pairing secret. */
  pairingRecord: { accountOwnerUserId?: string | null; peerPlatform?: string | null; peerDeviceType?: string | null } | null;
  /** Set for a lane-share guest. */
  laneShareGuest?: unknown;
};

export type MachineDesktopCommandContext = {
  peer: MachineDesktopPeerFacts;
  /** The socket's host-assigned id. */
  connectionId: string | null | undefined;
  /** The paired device id from its verified hello. */
  deviceId: string | null | undefined;
  sink?: MacDesktopSyncStreamSink;
};

/**
 * Null when the peer is the owner's own paired controller device (a phone,
 * iPad or browser it paired); otherwise why not.
 */
export function machineDesktopCallerRefusal(peer: MachineDesktopPeerFacts): string | null {
  if (peer.laneShareGuest) return "This is not available on a shared lane.";
  const record = peer.pairingRecord;
  if (!record) return "Only your own paired phone or browser can open this computer's desktop.";
  const controller = record.peerPlatform === "iOS" || record.peerDeviceType === "phone" || record.peerDeviceType === "browser";
  return controller ? null : "Only your own paired phone or browser can open this computer's desktop.";
}

/**
 * Whether the peer may see or drive this computer's own screen: the owner's
 * paired iPhone or iPad app only, by its pairing record (written when it paired,
 * never the wire's claim). A browser reports `deviceType: "browser"` and never
 * the `iOS` platform, even on an iPhone, so no web client qualifies until one
 * ships this feature and this check names it.
 */
export function machineDesktopPhysicalAllowed(peer: MachineDesktopPeerFacts): boolean {
  if (peer.laneShareGuest || machineDesktopCallerRefusal(peer) !== null) return false;
  const record = peer.pairingRecord;
  return record?.peerPlatform === "iOS" && record.peerDeviceType === "phone";
}

export async function runMachineDesktopRemoteCommand(
  host: MachineDesktopHost | null | undefined,
  action: MachineDesktopSyncAction,
  payload: Record<string, unknown>,
  context: MachineDesktopCommandContext,
): Promise<unknown> {
  const refusal = machineDesktopCallerRefusal(context.peer);
  if (refusal) throw new MachineDesktopError(MACHINE_DESKTOP_ERROR_CODES.notController, refusal);
  if (!host) throw new MachineDesktopError(MACHINE_DESKTOP_ERROR_CODES.unsupported, "This computer cannot open a desktop.");
  const connectionId = context.connectionId?.trim();
  if (!connectionId) throw new MachineDesktopError(MACHINE_DESKTOP_ERROR_CODES.invalidArgs, "This needs a live sync connection.");
  const ownerIosApp = machineDesktopPhysicalAllowed(context.peer);
  const caller = {
    connectionId,
    deviceId: context.deviceId?.trim() || null,
    physicalScreen: ownerIosApp,
    accountOwnerUserId: context.peer.pairingRecord?.accountOwnerUserId ?? null,
    sendFile: ownerIosApp,
  };
  switch (action) {
    case "machineDesktop.capabilities": return await host.capabilities(caller);
    case "machineDesktop.setup": return await host.setup(caller, payload);
    case "machineDesktop.targets": return await host.targets(caller);
    case "machineDesktop.list": return host.list(caller);
    case "machineDesktop.start": return await host.start(caller, payload);
    case "machineDesktop.status": return host.status(caller, payload);
    case "machineDesktop.stop": return await host.stop(caller, payload);
    case "machineDesktop.open": return await host.open(caller, payload);
    case "machineDesktop.windows": return await host.windows(caller, payload);
    case "machineDesktop.closeWindow": return await host.closeWindow(caller, payload);
    case "machineDesktop.streamSubscribe": {
      // The stream's connection is the sink's; it must be this socket's.
      const sink = context.sink && context.sink.connectionId === connectionId ? context.sink : undefined;
      return await host.streamSubscribe(caller, payload, sink);
    }
    case "machineDesktop.streamUnsubscribe": return host.streamUnsubscribe(caller, payload);
    case "machineDesktop.takeControl": return await host.takeControl(caller, payload);
    case "machineDesktop.renewLease": return await host.renewLease(caller, payload);
    case "machineDesktop.returnControl": return await host.returnControl(caller, payload);
    case "machineDesktop.input": return await host.input(caller, payload);
    case "machineDesktop.fileBegin": return await host.fileBegin(caller, payload);
    case "machineDesktop.fileChunk": return await host.fileChunk(caller, payload);
    case "machineDesktop.fileCancel": return host.fileCancel(caller, payload);
  }
}
