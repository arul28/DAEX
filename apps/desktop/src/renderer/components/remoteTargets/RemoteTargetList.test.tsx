// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { __resetDialogRequestsForTests } from "../ui/dialog/confirm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdeAccountMachine, UpdateImpact } from "../../../shared/types";
import { DEFAULT_ADE_TUNNEL_RELAY_URL } from "../../../shared/accountDirectory";
import { RemoteTargetList } from "./RemoteTargetList";
import { resetReconnectFlowForTests } from "../../lib/reconnectThisComputer";

const remoteRuntimeMock = {
  listTargets: vi.fn(),
  listDiscoveredMachines: vi.fn(),
  saveTarget: vi.fn(),
  removeTarget: vi.fn(),
  getSshHostKeyTrust: vi.fn(),
  trustSshHostKey: vi.fn(),
  connect: vi.fn(),
  listProjects: vi.fn(),
  addProject: vi.fn(),
  openProject: vi.fn(),
  callAction: vi.fn(),
  streamEvents: vi.fn(),
  disconnect: vi.fn(),
  setAutoConnect: vi.fn(),
  onConnectionSnapshotChanged: vi.fn(),
  getLocalPairingInfo: vi.fn(),
  parsePairingInput: vi.fn(),
  pairWithMachine: vi.fn(),
  runDoctor: vi.fn(),
  updateAndRestart: vi.fn(),
  getUpdateImpact: vi.fn(async (_id: string): Promise<UpdateImpact> => ({ checked: true, chats: [], cliSessions: 0, terminals: 0 })),
};

const updateGetStateMock = vi.fn();
const onUpdateEventMock = vi.fn();

/** Steady-state auto-update snapshot: this computer runs `currentVersion`. */
function autoUpdateSnapshot(currentVersion: string, latestKnownVersion: string | null = null) {
  return {
    status: "idle",
    currentVersion,
    latestKnownVersion,
    version: null,
    progressPercent: null,
    bytesPerSecond: null,
    transferredBytes: null,
    totalBytes: null,
    releaseNotesUrl: null,
    error: null,
    errorDetails: null,
    recentlyInstalled: null,
    parked: null,
    lastInstallFailed: null,
    autoApplyPending: null,
    autoApplySuppressedUntil: null,
  };
}

const lanesMock = {
  list: vi.fn(),
  listSnapshots: vi.fn(),
};

const appMock = {
  writeClipboardText: vi.fn(),
  getInfo: vi.fn(),
  restartBackgroundService: vi.fn(),
  openExternal: vi.fn(async () => undefined),
};

const accountMock = {
  pairMachine: vi.fn(),
  renameMachine: vi.fn(),
  getLocalMachineIdentity: vi.fn(),
  onPairMachineProgress: vi.fn(),
  repairMachinePairing: vi.fn(),
  startDeviceLogin: vi.fn(),
  pollDeviceLogin: vi.fn(),
  cancelDeviceLogin: vi.fn(async () => ({})),
};

function installAdeMock(): void {
  remoteRuntimeMock.onConnectionSnapshotChanged.mockReturnValue(() => {});
  remoteRuntimeMock.getSshHostKeyTrust.mockResolvedValue({ state: "trusted" });
  remoteRuntimeMock.getLocalPairingInfo.mockResolvedValue({
    url: "https://ade-app.dev/pair#payload",
    pin: "123456",
    machineName: "This computer",
    relayAvailable: false,
  });
  remoteRuntimeMock.runDoctor.mockResolvedValue({ checks: [] });
  onUpdateEventMock.mockReturnValue(() => {});
  updateGetStateMock.mockResolvedValue(autoUpdateSnapshot("1.0.0"));
  appMock.getInfo.mockResolvedValue({ localRuntime: null });
  accountMock.getLocalMachineIdentity.mockResolvedValue({ machineKey: "local-mk", deviceId: "local-dev" });
  accountMock.onPairMachineProgress.mockReturnValue(() => {});
  accountMock.repairMachinePairing.mockResolvedValue({
    repaired: false,
    wasRevoked: true,
    published: false,
    pushRestored: false,
    state: "not_revoked",
    reason: null,
  });
  accountMock.renameMachine.mockImplementation(async (machineKey: string, customName: string | null) => ({
    ...accountMachine({ machineKey, name: customName ?? "Studio" }),
    customName,
  }));
  Object.defineProperty(window, "ade", {
    configurable: true,
    value: {
      remoteRuntime: remoteRuntimeMock,
      lanes: lanesMock,
      app: appMock,
      account: accountMock,
      updateGetState: updateGetStateMock,
      onUpdateEvent: onUpdateEventMock,
    },
  });
}

function accountMachine(
  overrides: Partial<AdeAccountMachine> & Pick<AdeAccountMachine, "machineKey" | "name">,
): AdeAccountMachine {
  return {
    deviceId: `${overrides.machineKey}-device`,
    platform: "darwin",
    deviceType: "desktop",
    reachableEndpoints: [
      {
        kind: "relay",
        url: `${DEFAULT_ADE_TUNNEL_RELAY_URL.replace("https:", "wss:")}/connect/${overrides.machineKey}`,
      },
    ],
    lastSeenAt: Date.now(),
    online: true,
    ...overrides,
  };
}

function openAddMode(label: "Find nearby" | "SSH"): void {
  fireEvent.click(screen.getByRole("button", { name: "Add machine" }));
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${label}`) }));
}

/** Opens a machine row's ⋯ menu (the first row's, unless named). */
function openRowMenu(machine?: string): void {
  const triggers = screen.getAllByRole("button", {
    name: machine ? `Actions for ${machine}` : /^Actions for /,
  });
  fireEvent.click(triggers[0]!);
}

/** A row's action, from its ⋯ menu. The menu stays open until an item is chosen. */
function menuAction(name: string, machine?: string): HTMLElement {
  openRowMenu(machine);
  return screen.getByRole("menuitem", { name });
}

/** Whether a row's ⋯ menu offers an action; closes the menu again. */

// The reconnect flow is one per window, so it outlives each test's render.
afterEach(() => {
  resetReconnectFlowForTests();
});

describe("RemoteTargetList", () => {
  afterEach(() => {
    __resetDialogRequestsForTests();
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    Reflect.deleteProperty(remoteRuntimeMock, "getConnectionSnapshot");
    Reflect.deleteProperty(window, "ade");
  });

  it("pairs a discovered ADE machine with its 6-digit code instead of creating an SSH target", async () => {
    remoteRuntimeMock.listTargets.mockResolvedValue([]);
    remoteRuntimeMock.listDiscoveredMachines.mockResolvedValue({
      machines: [
        {
          id: "device-1::service",
          serviceName: "ADE Sync Studio",
          machineName: "Studio",
          hostIdentity: "device-1",
          hostName: "studio.local",
          port: 8787,
          addresses: ["192.168.1.42"],
          primaryRoute: "192.168.1.42",
          tailscaleAddress: "studio.tailnet.ts.net",
          runtimeKind: "daemon",
          runtimeVersion: "0.0.0",
          connectable: true,
          projectIds: ["project-1", "project-2"],
          projectCount: 2,
          lastSeenAt: 1234,
        },
      ],
      diagnostics: [],
    });
    remoteRuntimeMock.parsePairingInput.mockResolvedValue({
      hostIdentity: {
        deviceId: "device-1",
        siteId: "",
        name: "Studio",
        platform: "unknown",
        deviceType: "desktop",
      },
      machineName: "Studio",
      endpoints: [
        "wss://192.168.1.42:8787",
        "wss://studio.local:8787",
        "wss://studio.tailnet.ts.net:8787",
      ],
      requiresPin: true,
    });
    const pairedTarget = {
      id: "target-1",
      name: "Studio",
      hostname: "192.168.1.42",
      transport: "paired",
      sshUser: null,
      port: null,
      sshKeyPath: null,
      routes: [],
      lastSeenArch: null,
      runtimeBinaryVersion: null,
      lastConnectedAt: null,
    };
    remoteRuntimeMock.pairWithMachine.mockResolvedValue({ targetId: "target-1" });
    remoteRuntimeMock.connect.mockResolvedValue({
      target: pairedTarget,
      arch: "darwin-arm64",
      version: "1.0.0",
      projects: [],
    });
    installAdeMock();

    render(<RemoteTargetList />);

    openAddMode("Find nearby");

    await waitFor(() => expect(screen.getByText("Studio")).toBeTruthy());
    expect(screen.getByText(/ready to pair/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Pair" }));
    await screen.findByText(/Studio ready to pair/);

    fireEvent.change(screen.getByLabelText("6-digit code"), {
      target: { value: "654321" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    await waitFor(() => expect(remoteRuntimeMock.pairWithMachine).toHaveBeenCalledWith({
      input: expect.stringMatching(/^https:\/\/ade-app\.dev\/pair#/),
      pin: "654321",
      deviceName: "This computer",
    }));
    await waitFor(() => expect(remoteRuntimeMock.connect).toHaveBeenCalledWith("target-1"));
    expect(remoteRuntimeMock.saveTarget).not.toHaveBeenCalled();
  });

  it("does not treat a raw Tailscale peer as an implicit SSH pairing", async () => {
    remoteRuntimeMock.listTargets.mockResolvedValue([]);
    remoteRuntimeMock.listDiscoveredMachines.mockResolvedValue({
      machines: [
        {
          id: "tailscale:peer-linux",
          serviceName: "Tailscale peer",
          machineName: "Linux box",
          hostIdentity: "peer-linux",
          hostName: "linux-box",
          port: 22,
          addresses: ["100.64.0.20"],
          primaryRoute: "100.64.0.20",
          tailscaleAddress: "100.64.0.20",
          runtimeKind: "tailscale-peer",
          runtimeVersion: null,
          os: "linux",
          connectable: true,
          projectIds: [],
          projectCount: null,
          lastSeenAt: 1234,
        },
      ],
      diagnostics: [],
    });
    installAdeMock();

    render(<RemoteTargetList />);

    openAddMode("Find nearby");

    await screen.findByText(/No computers found/);
    expect(screen.queryByText("Linux box")).toBeNull();
    expect(screen.queryByText(/SSH/i)).toBeNull();
  });

  it("keeps a paired target and creates one manual SSH route when its host changes", async () => {
    const target = {
      id: "target-paired",
      name: "Paired Studio",
      hostname: "studio.local",
      transport: "paired" as const,
      pairedMachine: {
        hostIdentity: "host-device-1",
        machineKey: "machine-key-1",
      },
      sshUser: "admin",
      port: 22,
      sshKeyPath: "/Users/admin/.ssh/id_ed25519",
      routes: [
        {
          hostname: "studio.local",
          port: null,
          source: "bonjour" as const,
          lastSucceededAt: null,
        },
      ],
      lastSeenArch: "darwin-arm64",
      runtimeBinaryVersion: "1.0.0",
      lastConnectedAt: null,
    };
    const updatedTarget = {
      ...target,
      name: "Renamed Studio",
      hostname: "100.75.20.64",
    };
    remoteRuntimeMock.listTargets.mockResolvedValue([target]);
    remoteRuntimeMock.listDiscoveredMachines.mockResolvedValue({
      machines: [],
      diagnostics: [],
    });
    remoteRuntimeMock.saveTarget.mockResolvedValue(updatedTarget);
    remoteRuntimeMock.connect.mockResolvedValue({
      target: updatedTarget,
      arch: "darwin-arm64",
      version: "1.0.0",
      projects: [],
    });
    installAdeMock();

    render(<RemoteTargetList />);

    await screen.findByText("Paired Studio");
    fireEvent.click(menuAction("Edit"));
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Renamed Studio" },
    });
    fireEvent.change(screen.getByLabelText("Host"), {
      target: { value: "100.75.20.64" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));

    await waitFor(() =>
      expect(remoteRuntimeMock.saveTarget).toHaveBeenCalled(),
    );
    const savedInput = remoteRuntimeMock.saveTarget.mock.calls[0]?.[0];
    expect(savedInput.transport).toBe("paired");
    expect(savedInput.pairedMachine).toEqual(target.pairedMachine);
    expect(savedInput.hostname).toBe("100.75.20.64");
    expect(savedInput.routes).toEqual([
      {
        hostname: "100.75.20.64",
        port: 22,
        source: "manual",
        lastSucceededAt: null,
      },
    ]);
    expect(remoteRuntimeMock.removeTarget).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(remoteRuntimeMock.connect).toHaveBeenCalledWith("target-paired"),
    );
  });

  it("shows an actionable message when the SSH host-key probe is reset", async () => {
    const target = {
      id: "target-1",
      name: "Mac Studio",
      hostname: "100.75.20.63",
      sshUser: "admin",
      port: 22,
      sshKeyPath: null,
      lastSeenArch: null,
      runtimeBinaryVersion: null,
      lastConnectedAt: null,
    };
    remoteRuntimeMock.listTargets.mockResolvedValue([target]);
    remoteRuntimeMock.listDiscoveredMachines.mockResolvedValue({
      machines: [],
      diagnostics: [],
    });
    installAdeMock();
    remoteRuntimeMock.getSshHostKeyTrust.mockRejectedValue(
      new Error(
        "Error invoking remote method 'ade.remoteRuntime.getSshHostKeyTrust': Error: read ECONNRESET",
      ),
    );

    render(<RemoteTargetList />);

    await waitFor(() =>
      expect(screen.getAllByText("Mac Studio").length).toBeGreaterThan(0),
    );
    const connectButton = screen
      .getAllByRole("button", { name: "Connect" })
      .find((button) => !button.hasAttribute("disabled"));
    expect(connectButton).toBeTruthy();
    fireEvent.click(connectButton!);

    await waitFor(() =>
      expect(
        screen.getByText(
          /SSH server closed the connection before DAEX could finish the SSH handshake/,
        ),
      ).toBeTruthy(),
    );
    expect(screen.queryByText(/Error invoking remote method/)).toBeNull();
    expect(screen.queryByText(/read ECONNRESET/)).toBeNull();
    expect(remoteRuntimeMock.connect).not.toHaveBeenCalled();
  });

  it("prompts to trust a new machine identity before connecting", async () => {
    const target = {
      id: "target-1",
      name: "Mac Studio",
      hostname: "studio.local",
      sshUser: "ade",
      port: 22,
      sshKeyPath: null,
      lastSeenArch: null,
      runtimeBinaryVersion: null,
      lastConnectedAt: null,
    };
    remoteRuntimeMock.listTargets.mockResolvedValue([target]);
    remoteRuntimeMock.listDiscoveredMachines.mockResolvedValue({
      machines: [],
      diagnostics: [],
    });
    remoteRuntimeMock.getSshHostKeyTrust.mockResolvedValueOnce({
      state: "needs_trust",
      targetId: "target-1",
      host: "studio.local",
      port: 22,
      route: {
        hostname: "studio.local",
        port: 22,
        source: "manual",
        lastSucceededAt: null,
      },
      keyType: "ssh-ed25519",
      fingerprintSha256: "SHA256:abc123",
      knownHostsPath: "/Users/test/.ssh/known_hosts",
    });
    remoteRuntimeMock.trustSshHostKey.mockResolvedValue({
      trusted: true,
      identity: {
        targetId: "target-1",
        host: "studio.local",
        port: 22,
        route: {
          hostname: "studio.local",
          port: 22,
          source: "manual",
          lastSucceededAt: null,
        },
        keyType: "ssh-ed25519",
        fingerprintSha256: "SHA256:abc123",
        knownHostsPath: "/Users/test/.ssh/known_hosts",
      },
    });
    remoteRuntimeMock.connect.mockResolvedValue({
      target,
      arch: "darwin-arm64",
      version: "1.0.0",
      projects: [],
    });
    installAdeMock();

    render(<RemoteTargetList />);

    await waitFor(() =>
      expect(screen.getAllByText("Mac Studio").length).toBeGreaterThan(0),
    );
    const connectButton = screen
      .getAllByRole("button", { name: "Connect" })
      .find((button) => !button.hasAttribute("disabled"));
    fireEvent.click(connectButton!);

    await waitFor(() =>
      expect(screen.getByText("Trust this machine")).toBeTruthy(),
    );
    expect(screen.getByText("SHA256:abc123")).toBeTruthy();
    expect(remoteRuntimeMock.connect).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Trust & connect" }));

    await waitFor(() =>
      expect(remoteRuntimeMock.trustSshHostKey).toHaveBeenCalledWith(
        "target-1",
        "SHA256:abc123",
      ),
    );
    await waitFor(() =>
      expect(remoteRuntimeMock.connect).toHaveBeenCalledWith("target-1"),
    );
    expect(screen.getByText("Connected")).toBeTruthy();
  });

  it("surfaces SSH trust when a paired connection falls back after connect starts", async () => {
    const target = {
      id: "target-paired",
      name: "Paired Studio",
      hostname: "studio.local",
      transport: "paired" as const,
      pairedMachine: { hostIdentity: "host-device-1", machineKey: null },
      sshUser: "ade",
      port: 22,
      sshKeyPath: null,
      lastSeenArch: null,
      runtimeBinaryVersion: null,
      lastConnectedAt: null,
    };
    const trustRequired = {
      state: "needs_trust" as const,
      targetId: target.id,
      host: target.hostname,
      port: 22,
      route: {
        hostname: target.hostname,
        port: 22,
        source: "manual" as const,
        lastSucceededAt: null,
      },
      keyType: "ssh-ed25519",
      fingerprintSha256: "SHA256:fallback",
      knownHostsPath: "/Users/test/.ssh/known_hosts",
    };
    remoteRuntimeMock.listTargets.mockResolvedValue([target]);
    remoteRuntimeMock.listDiscoveredMachines.mockResolvedValue({
      machines: [],
      diagnostics: [],
    });
    remoteRuntimeMock.connect.mockRejectedValue(
      new Error("SSH host key verification failed during paired fallback."),
    );
    installAdeMock();
    remoteRuntimeMock.getSshHostKeyTrust
      .mockResolvedValueOnce({ state: "trusted" })
      .mockResolvedValueOnce(trustRequired);

    render(<RemoteTargetList />);

    await screen.findByText("Paired Studio");
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    await screen.findByText("Trust this machine");
    expect(screen.getByText("SHA256:fallback")).toBeTruthy();
    expect(remoteRuntimeMock.connect).toHaveBeenCalledTimes(1);
    expect(remoteRuntimeMock.getSshHostKeyTrust).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/SSH host-key verification failed/)).toBeNull();
  });

  // --- Update & restart on a connected machine ----------------------------

  // Each signal the list holds reaches the updating verdict: a machine
  // installing an update reads "Updating", never "Can't reach", and fails
  // closed on this computer's own doubt. Which signal wins, the time limits
  // and the failure kinds are the resolver's (`shared/machineUpdating.test.ts`).
});
