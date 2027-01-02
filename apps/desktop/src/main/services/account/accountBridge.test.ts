import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as sentry from "../../../shared/sentry/capture";
import { runInCapturedIpcCall } from "../../sentry/ipcCallScope";
import { createAccountSettingsSyncService } from "./accountSettingsSync";
import { createAccountVaultBridge } from "./accountVaultBridge";
import { desktopMachineVaultService } from "../adeCloud/cloudVaultItems";
import { AdeExpectedError } from "../../../shared/expectedError";
import { accountDeleteFailureReason, stripElectronErrorWrapper } from "../../../shared/codedError";
import { EncryptedFileCredentialStore } from "../../../../../ade-cli/src/services/credentials/credentialStore";
import {
  createAccountBridge,
  createBrainAccountActionCaller,
  describeAccountDeviceLoginFailure,
  describeMachinePairingRepairFailure,
  readAccountDeviceLoginProgress,
  readAccountDeviceLoginStart,
  readMachinePairingRepairResult,
  type BrainAccountActionCaller,
} from "./accountBridge";

// The bridge constructs the shared ade-cli account services at call time, so
// every one of them is stubbed at the module boundary. One stub serves the
// whole file: the device-login suite needs the richer shape, and the repair
// suite never exercises these beyond construction.
const startLogin = vi.fn();
// Mutable so the auto-repair suite can put the store into the one state that
// path exists for. Everything else in this file reads "available".
const session = vi.hoisted(() => ({
  readState: "available" as "available" | "missing" | "unreadable",
  signedIn: true,
  userId: "user_1",
}));
vi.mock(
  "../../../../../ade-cli/src/services/account/sharedAccountAuthService",
  () => ({
    getSharedAccountAuthService: () => ({
      getStatus: () => ({
        signedIn: session.signedIn,
        userId: session.userId,
        email: "ada@example.com",
        name: "Ada",
        expiresAt: null,
      }),
      getSessionReadState: () => session.readState,
      getAccessToken: async () => `token-of-${session.userId}`,
      startLogin,
      pollLogin: vi.fn(),
      cancelLogin: vi.fn(),
      signOut: vi.fn(),
    }),
    resolveAccountOAuthConfig: () => ({ issuer: "https://clerk.test", clientId: "id" }),
    getSharedAccountDirectoryBaseUrl: () => "https://directory.test",
  }),
);

// The bridge builds a directory service per call, so the stub forwards to a
// mutable hook the removal suite can point at a success or a rejection.
const deleteMachine = vi.fn();
vi.mock(
  "../../../../../ade-cli/src/services/account/accountMachineDirectoryService",
  async (importActual) => {
    const actual = await importActual<
      typeof import("../../../../../ade-cli/src/services/account/accountMachineDirectoryService")
    >();
    return {
      ...actual,
      AccountMachineDirectoryService: class {
        deleteMachine(machineKey: string) {
          return deleteMachine(machineKey);
        }
      },
    };
  },
);

vi.mock(
  "../../../../../ade-cli/src/services/projects/machineLayout",
  () => ({ resolveMachineAdeLayout: () => ({ secretsDir: "/tmp/ade-account-bridge-test" }) }),
);

const DEVICE_START = {
  domain: "account",
  action: "startDeviceLogin",
  result: {
    sessionId: "sess_1",
    userCode: "WDJB-MJHT",
    verificationUri: "https://directory.test/device",
    verificationUriComplete: "https://directory.test/device?user_code=WDJB-MJHT",
    expiresAt: "2026-08-05T00:15:00.000Z",
    intervalSec: 5,
  },
  statusHints: {},
};

describe("accountBridge device sign-in", () => {
  /**
   * The load-bearing property of this whole path. The directory mints the
   * pairing grant on its `/device/*` flow, and the auth service that receives
   * it keeps it in memory for the publisher that shares its process. That
   * publisher runs in the brain — so a device flow driven by Electron main
   * would earn a grant nothing could ever spend.
   */
  it("runs the flow inside the brain, where the grant's only consumer lives", async () => {
    const callBrainAccountAction = vi.fn(async () => DEVICE_START);
    const bridge = createAccountBridge({
      callBrainAccountAction,
    });

    const start = await bridge.startDeviceLogin();

    expect(callBrainAccountAction).toHaveBeenCalledWith("startDeviceLogin", {});
    // The loopback flow is untouched: it is still the normal sign-in path.
    expect(startLogin).not.toHaveBeenCalled();
    expect(start.verificationUriComplete).toBe(
      "https://directory.test/device?user_code=WDJB-MJHT",
    );
  });

  it("re-derives the account status locally instead of trusting the RPC record", async () => {
    const bridge = createAccountBridge({
      // A poll payload with no authStatus at all — the brain persisted the
      // session to the machine credential store this process also reads.
      callBrainAccountAction: async () => ({ result: { status: "signed_in", message: null } }),
    });

    const poll = await bridge.pollDeviceLogin("sess_1");

    expect(poll.status).toBe("signed_in");
    expect(poll.authStatus).toMatchObject({
      signedIn: true,
      userId: "user_1",
      configured: true,
      sessionReadState: "available",
    });
  });

  it("reconciles locally paired machines once a device sign-in completes", async () => {
    const reconcileAccountOwnership = vi.fn(() => ({
      currentOwnerUserId: "user_1",
      removedTargetIds: [],
      removedCredentialHostIds: [],
      removedCredentials: [],
    }));
    const bridge = createAccountBridge({
      reconcileAccountOwnership,
      callBrainAccountAction: async () => ({ result: { status: "signed_in" } }),
    });

    await bridge.pollDeviceLogin("sess_1");

    expect(reconcileAccountOwnership).toHaveBeenCalledWith("user_1", undefined);
  });

  it("does not reconcile while the sign-in is still pending", async () => {
    const reconcileAccountOwnership = vi.fn();
    const bridge = createAccountBridge({
      reconcileAccountOwnership,
      callBrainAccountAction: async () => ({ result: { status: "pending", intervalSec: 7 } }),
    });

    const poll = await bridge.pollDeviceLogin("sess_1");

    expect(poll.status).toBe("pending");
    expect(poll.intervalSec).toBe(7);
    expect(reconcileAccountOwnership).not.toHaveBeenCalled();
  });

  it("explains a missing brain instead of starting a flow that cannot help", async () => {
    const bridge = createAccountBridge({});

    await expect(bridge.startDeviceLogin()).rejects.toThrow(
      /background service isn't running/i,
    );
  });

  it("keeps the raw RPC string out of the copy and on the cause", async () => {
    const raw = new Error("method account.call failed: connect ECONNREFUSED /tmp/ade.sock");
    const bridge = createAccountBridge({
      callBrainAccountAction: async () => {
        throw raw;
      },
    });

    await expect(bridge.startDeviceLogin()).rejects.toThrow(/background service isn't running/i);
    await expect(bridge.startDeviceLogin()).rejects.toMatchObject({ cause: raw });
  });

  it("cancels through the brain and never fails the caller for it", async () => {
    const callBrainAccountAction = vi.fn(async () => {
      throw new Error("session already gone");
    });
    const bridge = createAccountBridge({ callBrainAccountAction });

    await expect(bridge.cancelDeviceLogin("sess_1")).resolves.toBeUndefined();
    expect(callBrainAccountAction).toHaveBeenCalledWith("cancelLogin", { sessionId: "sess_1" });
  });
});

describe("readAccountDeviceLoginStart", () => {
  it("unwraps the account.call envelope", () => {
    expect(readAccountDeviceLoginStart(DEVICE_START).sessionId).toBe("sess_1");
  });

  it("throws rather than showing a card that names no code", () => {
    expect(() => readAccountDeviceLoginStart({ result: { sessionId: "s" } }))
      .toThrow(/couldn't start a sign-in/i);
    expect(() => readAccountDeviceLoginStart(null)).toThrow(/couldn't start a sign-in/i);
  });
});

describe("readAccountDeviceLoginProgress", () => {
  it("reads an unrecognised answer as an error, never as a sign-in", () => {
    expect(readAccountDeviceLoginProgress({ result: { status: "who knows" } }).status)
      .toBe("error");
    expect(readAccountDeviceLoginProgress(null).status).toBe("error");
  });

  it("passes the directory's backoff through", () => {
    expect(readAccountDeviceLoginProgress({ result: { status: "slow_down", intervalSec: 10 } }))
      .toEqual({ status: "slow_down", message: null, intervalSec: 10 });
  });
});

describe("describeAccountDeviceLoginFailure", () => {
  it("translates each failure class into an action the user can take", () => {
    expect(
      describeAccountDeviceLoginFailure(
        new Error("ADE_ACCOUNT_TOKEN is already providing account authentication"),
      ).message,
    ).toMatch(/signs in with ADE_ACCOUNT_TOKEN/);
    expect(describeAccountDeviceLoginFailure(new Error("ETIMEDOUT")).message)
      .toMatch(/timed out/i);
    expect(describeAccountDeviceLoginFailure(new Error("boom")).message)
      .toBe("DAEX couldn't start a sign-in on this computer. Try again in a moment.");
  });
});

const BRAIN_SUCCESS = {
  domain: "account",
  action: "repairMachinePairing",
  result: {
    repaired: true,
    wasRevoked: true,
    published: true,
    pushRestored: true,
    state: "registered",
    reason: null,
  },
  statusHints: {},
};

describe("accountBridge.removeMachine", () => {
  afterEach(() => {
    deleteMachine.mockReset();
  });

  it("reports the removal the directory accepted, with no outcome but the pair", async () => {
    deleteMachine.mockResolvedValue({ removed: true });
    const recordMachineRemoved = vi.fn();
    const bridge = createAccountBridge({ recordMachineRemoved });

    await bridge.removeMachine("machine_1");

    expect(recordMachineRemoved).toHaveBeenCalledTimes(1);
    expect(recordMachineRemoved).toHaveBeenCalledWith("completed");
    // Nothing identifying the machine may be handed to the sink.
    expect(recordMachineRemoved.mock.calls[0]).toHaveLength(1);
  });

  it("reports a refused removal as failed", async () => {
    deleteMachine.mockRejectedValue(new Error("The account directory returned HTTP 403."));
    const recordMachineRemoved = vi.fn();
    const bridge = createAccountBridge({ recordMachineRemoved });

    await expect(bridge.removeMachine("machine_1")).rejects.toThrow(/403/);

    expect(recordMachineRemoved).toHaveBeenCalledWith("failed");
  });

  /**
   * The account server clears the machine's Activity inside the removal. A
   * second, client-side purge after it was always refused (the removal signs
   * the machine out and the relay then rejects every older account token), so
   * every retry failed too. The removal is one call, and a retry after a
   * partial one is the same call, which the server finishes.
   */
  it("surfaces a partial removal and finishes it on retry with the same single call", async () => {
    const { AccountMachineActivityPurgeError } = await import(
      "../../../../../ade-cli/src/services/account/accountMachineDirectoryService"
    );
    deleteMachine
      .mockRejectedValueOnce(new AccountMachineActivityPurgeError("machine_1", "relay 502"))
      .mockResolvedValueOnce({ removed: true });
    const onMachinesDropped = vi.fn();
    const bridge = createAccountBridge({ onMachinesDropped });

    await expect(bridge.removeMachine("machine_1")).rejects.toThrow(/Activity couldn't be cleared/);
    // Off the roster either way: local targets go now, not after the retry.
    expect(onMachinesDropped).toHaveBeenCalledWith([{ machineKey: "machine_1" }]);

    await expect(bridge.removeMachine("machine_1")).resolves.toEqual({ removed: true });
    expect(deleteMachine).toHaveBeenCalledTimes(2);
  });

  it("never lets the telemetry sink break the removal", async () => {
    deleteMachine.mockResolvedValue({ removed: true });
    const bridge = createAccountBridge({
      recordMachineRemoved: () => {
        throw new Error("analytics state file is unwritable");
      },
    });

    await expect(bridge.removeMachine("machine_1")).resolves.toEqual({ removed: true });
  });
});

describe("accountBridge.repairMachinePairing", () => {
  it("forwards to the brain, because only that process owns the live push gate", async () => {
    const callBrainAccountAction = vi.fn(async () => BRAIN_SUCCESS);
    const bridge = createAccountBridge({
      callBrainAccountAction,
    });

    const result = await bridge.repairMachinePairing();

    expect(callBrainAccountAction).toHaveBeenCalledWith("repairMachinePairing");
    expect(result.repaired).toBe(true);
    expect(result.pushRestored).toBe(true);
  });

  it("reports the brain's refusal as a result, not a throw", async () => {
    const bridge = createAccountBridge({
      callBrainAccountAction: async () => ({
        result: {
          repaired: false,
          wasRevoked: true,
          published: false,
          pushRestored: false,
          state: "directory_rejected",
          reason: "The account directory did not accept this machine.",
        },
      }),
    });

    const result = await bridge.repairMachinePairing();

    expect(result.repaired).toBe(false);
    expect(result.reason).toBe("The account directory did not accept this machine.");
  });

  it("surfaces a rejected brain call as legible copy and keeps the cause", async () => {
    const raw = new Error("method account.call failed: connect ECONNREFUSED /tmp/ade.sock");
    const bridge = createAccountBridge({
      callBrainAccountAction: async () => {
        throw raw;
      },
    });

    await expect(bridge.repairMachinePairing()).rejects.toThrow(
      /background service isn't running/i,
    );
    // The raw RPC string never reaches the user, but the logs keep it.
    await expect(bridge.repairMachinePairing()).rejects.toMatchObject({ cause: raw });
  });

  it("explains a missing brain instead of pretending the machine was repaired", async () => {
    const bridge = createAccountBridge({});

    await expect(bridge.repairMachinePairing()).rejects.toThrow(
      /background service isn't running/i,
    );
  });
});

describe("accountBridge.startSyncHost", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // The renderer's IPC timer used to be the only answer a stuck start got, so
  // the card showed the raw "IPC handler ... timed out" text in red. The bridge
  // now answers first with a sentence the card shows as a warning.
  it.each([
    ["never answers", () => new Promise<never>(() => {})],
    [
      "gives up at its own sync budget",
      async () => {
        throw new Error("Remote ADE service timed out waiting for method account.call (30000ms).");
      },
    ],
  ])("answers with a human message when the brain %s", async (_label, callBrainAccountAction) => {
    vi.useFakeTimers();
    const logger = { info: vi.fn(), warn: vi.fn() };
    const bridge = createAccountBridge({
      callBrainAccountAction,
      logger,
    });

    const started = bridge.startSyncHost();
    await vi.runAllTimersAsync();

    await expect(started).resolves.toEqual({
      ok: false,
      state: "starting",
      message: expect.stringMatching(/taking longer than expected.*check again/i),
    });
    expect(logger.warn).toHaveBeenCalledWith("account.sync_host_start.timed_out", expect.any(Object));
  });
});

describe("createBrainAccountActionCaller", () => {
  it("calls the brain's account.call with a bounded budget", async () => {
    const callSync = vi.fn(async () => BRAIN_SUCCESS);
    const call = createBrainAccountActionCaller(
      { callSync } as unknown as BrainAccountActionCaller,
      30_000,
    );

    await call?.("repairMachinePairing");

    expect(callSync).toHaveBeenCalledWith(
      "account.call",
      { action: "repairMachinePairing" },
      { timeoutMs: 30_000 },
    );
  });

  it("is absent without a runtime pool, so the bridge explains instead of crashing", () => {
    expect(createBrainAccountActionCaller(null, 30_000)).toBeUndefined();
  });

  it("lets a brain rejection through for the bridge to translate", async () => {
    const call = createBrainAccountActionCaller(
      {
        callSync: async () => {
          throw new Error("Remote ADE service timed out waiting for method account.call (30000ms).");
        },
      },
      30_000,
    );

    await expect(call?.("repairMachinePairing")).rejects.toThrow(/timed out/);
  });
});

describe("readMachinePairingRepairResult", () => {
  it("unwraps the account.call envelope and normalizes partial payloads", () => {
    expect(
      readMachinePairingRepairResult({
        result: { repaired: true, published: true, state: "  registered  " },
      }),
    ).toEqual({
      repaired: true,
      wasRevoked: false,
      published: true,
      pushRestored: false,
      state: "registered",
      reason: null,
      // Absent on the wire reads as "unknown", never as a negative answer —
      // which is exactly what a brain older than `reasonCode` sends.
      reasonCode: null,
    });
  });

  it("carries the brain's refusal code through, including ones it predates", () => {
    expect(
      readMachinePairingRepairResult({
        result: {
          repaired: false,
          state: "http_error",
          reason: "Sign in to your ADE account again on this computer to reconnect it.",
          reasonCode: " pairing_authentication_required ",
        },
      }).reasonCode,
    ).toBe("pairing_authentication_required");
    // Not filtered against a known-code list: a newer brain's vocabulary stays
    // visible instead of vanishing at the boundary, and the renderer fails
    // closed on anything it does not recognise.
    expect(
      readMachinePairingRepairResult({
        repaired: false,
        state: "http_error",
        reasonCode: "some_future_refusal",
      }).reasonCode,
    ).toBe("some_future_refusal");
    // Junk is normalized to "unknown", not passed off as a code.
    expect(
      readMachinePairingRepairResult({ repaired: false, reasonCode: "   " }).reasonCode,
    ).toBeNull();
    expect(
      readMachinePairingRepairResult({ repaired: false, reasonCode: 7 }).reasonCode,
    ).toBeNull();
  });

  it("throws on an unreadable payload rather than reporting a false failure", () => {
    // A fabricated `repaired: false` would send the user to re-run a repair
    // that already worked, and would erode what `repaired: false` means.
    expect(() => readMachinePairingRepairResult({ ok: true })).toThrow(/couldn't read the result/i);
    expect(() => readMachinePairingRepairResult(null)).toThrow(/couldn't read the result/i);
  });
});

describe("describeMachinePairingRepairFailure", () => {
  it("translates each failure class into an action the user can take", () => {
    expect(
      describeMachinePairingRepairFailure(
        new Error("This ADE brain is not publishing this machine to your account yet."),
      ).message,
    ).toMatch(/Open a project on this computer/);
    expect(describeMachinePairingRepairFailure(new Error("ETIMEDOUT")).message)
      .toMatch(/timed out/i);
    expect(describeMachinePairingRepairFailure(new Error("HTTP 401 unauthorized")).message)
      .toMatch(/Sign in to DAEX again/);
    expect(describeMachinePairingRepairFailure(new Error("boom")).message)
      .toBe("DAEX couldn't reconnect this computer to your account. Try again in a moment.");
  });
});

describe("accountBridge.repairCredentialStore", () => {
  const bridgeFor = (report: {
    state: "available" | "missing" | "unreadable";
    reason: string | null;
    recoveredKeys: number;
    quarantine: { recoverable: boolean } | null;
  }) => {
    const repairSync = vi.fn(() => report);
    vi.spyOn(
      EncryptedFileCredentialStore.prototype,
      "repairSync",
    ).mockImplementation(repairSync as never);
    return createAccountBridge({});
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports a restored credential as repaired", () => {
    expect(bridgeFor({
      state: "available",
      reason: null,
      recoveredKeys: 1,
      quarantine: null,
    }).repairCredentialStore()).toEqual({
      outcome: "repaired",
      readable: true,
      recoveredKeys: 1,
    });
  });

  it("requires a sign-in only when the LIVE store cannot be read", () => {
    // An unrecoverable quarantine marker is a fact about a file set aside
    // earlier, and it is deliberately never cleared while the ciphertext is kept
    // for diagnostics. Treating it as "sign in again" made every later Repair
    // demand a sign-in on a machine that is signed in and perfectly fine.
    expect(bridgeFor({
      state: "available",
      reason: null,
      recoveredKeys: 0,
      quarantine: { recoverable: false },
    }).repairCredentialStore()).toEqual({
      outcome: "no_problem_found",
      readable: true,
      recoveredKeys: 0,
    });

    expect(bridgeFor({
      state: "unreadable",
      reason: "decrypt_failure",
      recoveredKeys: 0,
      quarantine: null,
    }).repairCredentialStore()).toEqual({
      outcome: "sign_in_required",
      readable: false,
      recoveredKeys: 0,
    });
  });
});

// "Can't read your sign-in" is the scariest thing this surface can say, and the
// overwhelmingly common cause is transient: 1,148 of these in a single day on
// one machine were all ENOSPC on the lock file. Asking the user a frightening
// question the machine could have answered itself is the bug.
describe("accountBridge.status auto-repair", () => {
  const bridgeFor = (
    reports: Array<{ state: "available" | "missing" | "unreadable"; recoveredKeys: number }>,
  ) => {
    const repairSync = vi.fn(() => {
      const next = reports.shift() ?? { state: "unreadable", recoveredKeys: 0 };
      return { ...next, reason: null, quarantine: null };
    });
    vi.spyOn(
      EncryptedFileCredentialStore.prototype,
      "repairSync",
    ).mockImplementation(repairSync as never);
    return { bridge: createAccountBridge({}), repairSync };
  };

  afterEach(() => {
    vi.restoreAllMocks();
    session.readState = "available";
    session.signedIn = true;
  });

  it("does not touch the store when the session reads fine", () => {
    const { bridge, repairSync } = bridgeFor([]);
    bridge.status();
    expect(repairSync).not.toHaveBeenCalled();
  });

  it("repairs once and reports the recovered session instead of the scare", () => {
    session.readState = "unreadable";
    session.signedIn = false;
    const { bridge, repairSync } = bridgeFor([{ state: "available", recoveredKeys: 1 }]);
    // A real repair converges the store, so the re-read that follows it is what
    // the user actually sees. Modelling that as a side effect of the repair is
    // the point of the test: flipping it beforehand would never enter the path.
    repairSync.mockImplementation((() => {
      session.readState = "available";
      session.signedIn = true;
      return { state: "available", recoveredKeys: 1, reason: null, quarantine: null };
    }) as never);

    expect(bridge.status()).toMatchObject({ signedIn: true, sessionState: "active" });
    expect(repairSync).toHaveBeenCalledTimes(1);
  });

  it("reports unreadable honestly when the repair could not fix it", () => {
    session.readState = "unreadable";
    session.signedIn = false;
    const { bridge } = bridgeFor([{ state: "unreadable", recoveredKeys: 0 }]);

    expect(bridge.status()).toMatchObject({ sessionState: "unreadable" });
  });

  // The flag is set before the attempt on purpose: a store that cannot be
  // repaired must not turn every later status read into another attempt at the
  // same broken file, and status is polled.
  it("tries exactly once per process, even while the store stays unreadable", () => {
    session.readState = "unreadable";
    session.signedIn = false;
    const { bridge, repairSync } = bridgeFor([
      { state: "unreadable", recoveredKeys: 0 },
      { state: "unreadable", recoveredKeys: 0 },
      { state: "unreadable", recoveredKeys: 0 },
    ]);

    bridge.status();
    bridge.status();
    bridge.status();
    expect(repairSync).toHaveBeenCalledTimes(1);
  });

  it("survives a repair that throws and still reports the real state", () => {
    session.readState = "unreadable";
    session.signedIn = false;
    vi.spyOn(
      EncryptedFileCredentialStore.prototype,
      "repairSync",
    ).mockImplementation((() => {
      throw new Error("ENOSPC: no space left on device");
    }) as never);
    const bridge = createAccountBridge({});

    expect(bridge.status()).toMatchObject({ sessionState: "unreadable" });
  });
});

it("reports only delegated account failures once without exposing arguments or changing local fallback", async () => {
  const active = vi.spyOn(sentry, "isSentryActive").mockReturnValue(true);
  const capture = vi.spyOn(sentry, "captureProblem").mockImplementation(() => {});
  const callActionForRoot = vi.fn().mockRejectedValue(new Error("private-message"));
  const routing = { getPool: () => ({ callActionForRoot }), getRootPath: () => "private-project" };
  const settings = createAccountSettingsSyncService(routing);
  const vault = createAccountVaultBridge(routing);
  callActionForRoot.mockResolvedValueOnce({ result: [{
    scope: "all", kind: "provider_api_key", key: "openai", updatedAt: "now", keyRevision: "revision", withheld: true,
  }] });
  expect(await vault.list("all")).toMatchObject({ ok: true, value: [{ keyRevision: "revision", value: null, withheld: true }] });
  const write = () => settings.set("private-scope", "private-key", "private-value");
  try {
    await write(); // Background project action is the host's responsibility.
    callActionForRoot.mockResolvedValueOnce({ result: false });
    await runInCapturedIpcCall(write);
    callActionForRoot.mockRejectedValueOnce(new AdeExpectedError("private-refusal", "user"));
    await runInCapturedIpcCall(write);
    expect(capture).not.toHaveBeenCalled();
    expect(await runInCapturedIpcCall(write)).toMatchObject({ ok: false, unavailable: true });
    await runInCapturedIpcCall(write);
    await runInCapturedIpcCall(() => vault.list("private-scope"));
    expect(capture.mock.calls.map(([, context]) => context?.fingerprint)).toEqual([
      ["desktop", "account_settings", "set"], ["desktop", "account_vault", "list"],
    ]);
    expect(JSON.stringify(capture.mock.calls)).not.toContain("private-");
    // No mode read on this pool: no mode tag, and an unknown error is "other".
    expect(capture.mock.calls.map(([, context]) => [context?.tags?.runtime_mode, context?.tags?.cause])).toEqual([
      [undefined, "other"], [undefined, "other"],
    ]);

    // The two diagnostic tags are fixed words. One report per action per hour, so each case uses its own action.
    capture.mockClear();
    let mode: unknown = "isolated";
    const runtimeMode = vi.fn(() => mode as string);
    const diagnosed = createAccountSettingsSyncService({ ...routing, getPool: () => ({ callActionForRoot, runtimeMode }) });
    const reply = (text: string) => Object.assign(new Error(text), { rpcCode: -32602 });
    const failures: Array<[() => Promise<unknown>, unknown, unknown, string]> = [
      [() => diagnosed.list("private-scope"), reply("Domain 'account_settings' is unavailable in this runtime."), "isolated", "domain_unavailable"],
      [() => diagnosed.get("private-scope", "private-key"),
        new Error("Remote DAEX service method ade/actions/call failed (code -32602): Unknown projectId: project_0a1b2c"), "app_fallback", "project_registration"],
      [() => diagnosed.remove("private-scope", "private-key"),
        new Error("Remote DAEX service connection lost: private-socket"), "primary", "connection"],
      [() => diagnosed.deletedKeys("private-scope"),
        reply("Domain 'private-domain' is unavailable in this runtime. connection lost"), "private-mode", "brain_reply"],
    ];
    for (const [run, error, nextMode] of failures) {
      mode = nextMode;
      callActionForRoot.mockRejectedValueOnce(error);
      expect(await runInCapturedIpcCall(run)).toMatchObject({ ok: false, unavailable: true });
    }
    expect(capture.mock.calls.map(([, context]) => [context?.tags?.runtime_mode, context?.tags?.cause])).toEqual(
      failures.map(([, , sentMode, cause]) => [sentMode === "private-mode" ? undefined : sentMode, cause]),
    );
    // Only the failure path reads the mode, one time for each report candidate.
    expect(runtimeMode).toHaveBeenCalledTimes(failures.length);
    expect(JSON.stringify(capture.mock.calls)).not.toContain("private-");
    expect(JSON.stringify(capture.mock.calls)).not.toContain("project_0a1b2c");
  } finally {
    active.mockRestore();
    capture.mockRestore();
  }
});

it("classifies machine vault read replies without reporting arguments or wire details", async () => {
  const machine = desktopMachineVaultService({ get: () => null });
  if (typeof machine?.get !== "function") throw new Error("Missing machine vault reader");
  let scopeRefusal: string | undefined;
  try {
    machine.get("private-scope", "private-kind", "private-key");
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    scopeRefusal = error.message;
  }
  expect(scopeRefusal).toBeTruthy();

  const active = vi.spyOn(sentry, "isSentryActive").mockReturnValue(true);
  const capture = vi.spyOn(sentry, "captureProblem").mockImplementation(() => {});
  const now = Date.now();
  const clock = vi.spyOn(Date, "now");
  const internal = "Remote DAEX service method accountVault.call failed (code -32603): ";
  const fault = internal + "Internal error in accountVault.call (ref deadbeef) Details: ";
  const refusal = internal + scopeRefusal;
  const policy = "Remote ADE service method accountVault.call failed (code -32010): private-policy";
  const cases = [
    [refusal, "vault_scope_refused"],
    [policy, "policy_denied"],
    [fault + JSON.stringify({ errorId: "deadbeef", frames: ["C:\\private-dir\\private-file"] }), "runtime_fault"],
    [fault + '{"errorId":"badc0ffe"}', "brain_reply"],
    [fault + "private-invalid", "brain_reply"],
    [refusal + " private-detail", "brain_reply"],
    [policy.replace("accountVault.call", "other.call"), "brain_reply"],
    [policy.replace("-32010", "-32601"), "brain_reply"],
  ];
  const callSync = vi.fn();
  const callActionForRoot = vi.fn().mockRejectedValue(new Error(policy));
  let root: string | null = null;
  const vault = createAccountVaultBridge({
    getPool: () => ({ callSync, callActionForRoot, runtimeMode: () => "primary" }),
    getRootPath: () => root, machineFallback: true,
  });
  const read = () => vault.get("private-scope", "private-kind", "private-key");
  try {
    for (const [index, [message, cause]] of cases.entries()) {
      clock.mockReturnValue(now + (index + 1) * 3_600_001);
      callSync.mockRejectedValue(new Error(message));
      expect(await read()).toMatchObject({ ok: false, unavailable: true, message });
      callSync.mockRejectedValue(new Error(internal + "private-other"));
      await read();
      expect(capture).toHaveBeenCalledTimes(index + 1);
      expect(capture.mock.calls[index][1]).toMatchObject({
        fingerprint: ["desktop", "account_vault", "get"],
        tags: { route: "machine", cause, runtime_mode: "primary", outcome: "unavailable" },
      });
    }
    clock.mockReturnValue(now + (cases.length + 1) * 3_600_001);
    callSync.mockRejectedValue(new Error(policy));
    await vault.sync();
    root = "private-project";
    await runInCapturedIpcCall(read);
    expect(capture.mock.calls.slice(cases.length).map(([, ctx]) => [ctx?.tags?.route, ctx?.tags?.cause]))
      .toEqual([["machine", "brain_reply"], ["project", "brain_reply"]]);
    expect(JSON.stringify(capture.mock.calls)).not.toMatch(/private-|deadbeef|badc0ffe|accountVault\.call|With no project/);
  } finally {
    clock.mockRestore();
    capture.mockRestore();
    active.mockRestore();
  }
});

describe("accountBridge.deleteAccount", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    session.userId = "user_1";
  });

  it("never retries a deletion with another account's credentials", async () => {
    const send = vi.fn(async () => {
      session.userId = "user_2";
      return new Response(null, { status: 401 });
    });
    vi.stubGlobal("fetch", send);
    const bridge = createAccountBridge({});
    await expect(bridge.deleteAccount("user_1")).rejects.toMatchObject({ code: "account_delete_signed_out" });
    await expect(bridge.deleteAccount("user_1")).rejects.toMatchObject({ code: "account_delete_signed_out" });
    expect(send).toHaveBeenCalledOnce();
  });

  it("waits past the ordinary mutation deadline and preserves the timeout reason through Electron", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", (_url: string, { signal }: RequestInit) => new Promise((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    }));
    const failure = vi.fn((cause: Error) => new Error(`Error invoking remote method 'ade.account.delete': Error: ${cause.message}`));
    const pending = createAccountBridge({}).deleteAccount(session.userId).catch(failure);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(failure).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(accountDeleteFailureReason(result)).toBe("timeout");
    expect(stripElectronErrorWrapper((result as Error).message)).not.toContain("account_delete_");
  });
});

describe("accountBridge.publishAccountProject", () => {
  const id = `ap_${"a".repeat(32)}`;
  const row = (over: Record<string, unknown>) => ({
    id, stableId: null, host: "daex", repoId: null, repoKey: "repo:git.ade-app.dev/p/recipe", owner: "p", name: "recipe-box",
    defaultBranch: "main", addedAt: 1, removedAt: null, mergedInto: null, aliases: [], copies: [], storageKind: "daex", ...over,
  });
  const onGithub = row({ host: "github.com", storageKind: "github", owner: "octo", repoKey: "repo:github.com/octo/recipe-box" });
  const form = { name: "recipe-box", isPrivate: true };
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const fetchMock = vi.fn<[string, RequestInit?], Promise<Response>>();
  const sent = (part: string) => fetchMock.mock.calls.filter(([url]) => url.includes(part));

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
    session.userId = "user_1";
  });

  // GitHub may have the repository although the answer was lost. A second
  // request would make a second one, or fail on the name it just took.
  it("looks before it publishes again when the answer to a publish was lost", async () => {
    let listed: unknown = row({});
    fetchMock.mockImplementation(async (url) => {
      if (url.endsWith("/publish-direct")) throw new TypeError("fetch failed");
      return answer(200, { cursor: 1, projects: [listed] });
    });
    const bridge = createAccountBridge({});

    expect(await bridge.publishAccountProject(id, form)).toMatchObject({ ok: false, code: "publish_unconfirmed" });
    listed = onGithub;
    expect(await bridge.publishAccountProject(id, form)).toMatchObject({
      ok: true, result: { state: "pushed", fullName: "octo/recipe-box" }, project: { id, storageKind: "github" },
    });
    expect(sent("/publish-direct")).toHaveLength(1);
  });

  it("stops when another account signs in while a publish runs", async () => {
    fetchMock.mockImplementation(async (url, init) => {
      if (!url.endsWith("/publish-direct")) return answer(200, { cursor: 1, projects: [onGithub] });
      session.userId = "user_2";
      return answer(init?.headers && JSON.stringify(init.headers).includes("user_1") ? 401 : 200, {});
    });

    expect(await createAccountBridge({}).publishAccountProject(id, form)).toMatchObject({ ok: false, code: "account_changed", project: null });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
