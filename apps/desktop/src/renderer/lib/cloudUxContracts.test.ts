import { describe, expect, it, vi } from "vitest";
import type { CloudMachine } from "../../shared/adeCloud";
import type { RemoteRuntimeConnectionStatus } from "../../shared/types/remoteRuntime";
import { describeAppleError, makeAppleWakeRefusalError } from "../components/apple/appleErrors";
import { retryRoutedNotCloud } from "../components/chat/sponsored/sponsoredTurn";
import { resolveCloudTurnCutShort } from "../components/chat/chatTurnState";
import { inlineCodeWorkspacePath, looksLikeWorkspacePath } from "../components/chat/chatWorkspacePaths";
import { shouldGateCloudTool } from "../components/terminals/cloudToolGate";
import type { AdeCloudLaneComputer } from "../state/adeCloudLaneIndex";
import { selectUnpairedRunningCloudLaneKeys } from "../state/crossMachineLanes";
import { connectOnlineUnconnectedMachinesForTarget, findOnOtherMachines, type OtherMachines } from "./otherMachineNavigation";
import {
  assertConnectionApplied,
  chatConnection,
  connectionBillingLine,
  grokAccountConnection,
  nativeKeyConnection,
  payerCreateFields,
  sessionRunsOnConnection,
} from "./connectionLaunch";
import { DAEX_CLOUD_WHERE_KEY } from "../../shared/whereScope";
import {
  EMPTY_PAYER,
  applyHomeGrokModelPick,
  assertWorkChatPayer,
  buildHomeGrokSubmitLaunch,
  clearIncompatibleDraftPayer,
  grokBillingTriggerLabel,
  homeLaunchPayer,
  implicitCloudKeyProblem,
  payerForChoice,
  pickedPayer,
  preserveGrokDraftPayer,
  resolveCloudGrokDraftPayer,
  resolveHomeGrokBilling,
  resolveStagedGrokModelPick,
  workPayerFields,
  workPayerProblem,
} from "../components/chat/workDraftConnections";
import { buildLinearLaunchIssue, issueAdeCloudLaunchArgs, runBatchLaunch } from "./linearBatchLaunch";
import { lastFailure } from "../components/chat/useCloudChatRecovery";
import { readCloudKeys } from "./readCloudKeys";

it("uses only the selected Cloud key's eligibility and revision for draft billing", async () => {
  const personal = { provider: "antigravity-gemini", availableOnCloud: true, useForCloudChats: true, keyVersion: "a".repeat(32) };
  const claude = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  const antigravity = "vault:" + "c".repeat(64);
  const grok = "d".repeat(32);
  const eligible = { saved: true, eligibleForExplicitUse: true, eligibleForAutomaticUse: true, useForCloudChats: true };
  const legacy = async () => ({ saved: [{ id: "codex", saved: true }] });
  const apiCredentials = { listAccount: async () => [personal] };
  const providerKeys = async () => [
    { id: "codex", saved: false, eligibleForExplicitUse: false, useForCloudChats: false },
    { id: "antigravity", ...eligible, keyVersion: antigravity, useForCloudChats: false, eligibleForAutomaticUse: false },
    { id: "claude", ...eligible, keyVersion: claude },
    { id: "grok", ...eligible, keyVersion: grok, useForCloudChats: false, eligibleForAutomaticUse: false },
  ];
  try {
    vi.stubGlobal("window", { ade: { apiCredentials, cloud: { cloudSignInStatus: legacy, providerKeys } } });
    expect(await readCloudKeys()).toEqual({
      codex: "absent", antigravity: "manual", claude: "saved", grok: "manual", versions: { claude, antigravity, grok },
    });
    vi.stubGlobal("window", { ade: {
      apiCredentials: { listAccount: async () => [{ provider: "anthropic", availableOnCloud: false, settingsIssue: "unreadable" }] },
      cloud: { providerKeys: async () => [{ id: "codex", ...eligible }, { id: "antigravity", ...eligible, keyVersion: "malformed" }] },
    } });
    expect(await readCloudKeys()).toEqual({ codex: "unknown", antigravity: "unknown", claude: "unknown", grok: "unknown", versions: {} });
    vi.stubGlobal("window", { ade: { cloud: { cloudSignInStatus: legacy } } });
    expect(await readCloudKeys()).toEqual({
      codex: "unknown", antigravity: "unknown", claude: "unknown", grok: "unknown", versions: {},
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("confirms explicit Grok Build account:grok and key:xai:default switches and rejects stale or mismatched state", async () => {
  const keyV1 = "a".repeat(32);
  const keyV2 = "b".repeat(32);
  const keyConn = nativeKeyConnection("grok", keyV1);
  const accountConn = grokAccountConnection();
  expect(keyConn).toEqual({ harness: "grok", source: "xai", id: "key:xai:default", keyVersion: keyV1 });
  expect(accountConn).toEqual({ harness: "grok", source: "grok", id: "account:grok" });

  const keyed = {
    provider: "grok",
    modelId: "xai/grok-4-6",
    presetId: undefined as string | undefined,
    credentialId: "default" as string | undefined,
    instanceId: undefined as string | undefined,
    connectionKeyVersion: keyV1 as string | undefined,
    openCodeSelection: undefined,
    antigravityGoogle: undefined,
  };
  const subscription = { ...keyed, credentialId: undefined, connectionKeyVersion: undefined };

  expect(chatConnection(keyed, [])).toEqual(keyConn);
  expect(chatConnection(subscription, [])).toEqual(accountConn);
  expect(sessionRunsOnConnection(keyed, "key:xai:default", keyV1)).toBe(true);
  expect(sessionRunsOnConnection(keyed, "key:xai:default", keyV2)).toBe(false);
  expect(sessionRunsOnConnection(subscription, "account:grok")).toBe(true);
  expect(sessionRunsOnConnection(keyed, "account:grok")).toBe(false);

  // Switching account:grok -> key:xai:default (including Cloud subscription override) passes confirmation.
  expect(() => assertConnectionApplied(
    { modelId: "xai/grok-4-6", connection: { id: "key:xai:default", keyVersion: keyV1 } },
    keyed,
    "grok",
  )).not.toThrow();

  // Switching key:xai:default -> account:grok passes confirmation when credential is cleared.
  expect(() => assertConnectionApplied(
    { modelId: "xai/grok-4-6", connection: { id: "account:grok" } },
    subscription,
    "grok",
  )).not.toThrow();

  // Unkeyed Grok session cannot confirm key:xai:default; keyed session cannot confirm account:grok.
  expect(() => assertConnectionApplied(
    { modelId: "xai/grok-4-6", connection: { id: "key:xai:default", keyVersion: keyV1 } },
    subscription,
    "grok",
  )).toThrow();
  expect(() => assertConnectionApplied(
    { modelId: "xai/grok-4-6", connection: { id: "account:grok" } },
    keyed,
    "grok",
  )).toThrow();

  // Stale key version or unexpected preset/instance is rejected.
  expect(() => assertConnectionApplied(
    { modelId: "xai/grok-4-6", connection: { id: "key:xai:default", keyVersion: keyV2 } },
    keyed,
    "grok",
  )).toThrow();
  expect(() => assertConnectionApplied(
    { modelId: "xai/grok-4-6", connection: { id: "key:xai:default", keyVersion: keyV1 } },
    { ...keyed, presetId: "custom-preset" },
    "grok",
  )).toThrow();
  expect(() => assertConnectionApplied(
    { modelId: "xai/grok-4-6", connection: { id: "account:grok" } },
    { ...subscription, instanceId: "grok-1" },
    "grok",
  )).toThrow();

  // Explicit Grok Build account draft choice passes disableAutomaticApiKey for both Chat and CLI.
  const grokSubDraft = { brain: {}, grokAccount: true };
  expect(payerCreateFields(grokSubDraft, "grok")).toEqual({ disableAutomaticApiKey: true });
  expect(workPayerFields(grokSubDraft, "grok", "xai/grok-4-6", "cli")).toEqual({ disableAutomaticApiKey: true });
  expect(connectionBillingLine(accountConn, null, false)).toContain("Grok Build sign-in");
  expect(connectionBillingLine(keyConn, null, false)).toContain("xAI API key");

  // Finding 1 (renderer): automatic Cloud Grok key pins cloudKeyVersion without granting one-time credentialId consent.
  const autoCloudGrokDraft = {
    brain: {},
    automaticCloudKey: { provider: "grok" as const, version: keyV1 },
    grokMachineKey: DAEX_CLOUD_WHERE_KEY,
    baseModelId: "xai/grok-4-6",
    homeDefault: "automaticKey" as const,
  };
  expect(workPayerFields(autoCloudGrokDraft, "grok", "xai/grok-4-6", "chat")).toEqual({ cloudKeyVersion: keyV1 });
  expect(() => workPayerFields(autoCloudGrokDraft, "grok", "xai/grok-4-6", "cli")).toThrow();

  const cloudPicker = { machineKey: DAEX_CLOUD_WHERE_KEY, loading: false, error: null, harnesses: {}, active: null } as never;
  const localPicker = { machineKey: "local-machine", loading: false, error: null, harnesses: {}, active: null } as never;
  const remotePicker = { machineKey: "remote-machine", loading: false, error: null, harnesses: {}, active: null } as never;
  expect(implicitCloudKeyProblem(cloudPicker, "grok", keyV1, "xai/grok-4-6")).toBeNull();
  expect(implicitCloudKeyProblem(cloudPicker, "grok", undefined, "xai/grok-4-6")).toBeTruthy();
  expect(implicitCloudKeyProblem(localPicker, "grok", keyV1, "xai/grok-4-6")).toBeTruthy();

  // Home handoff preserves automatic Cloud Grok key version and rejects wrong destination or conflicting consent.
  const homeOk = homeLaunchPayer(
    {
      connectionAutomaticKey: true,
      connectionMachineKey: DAEX_CLOUD_WHERE_KEY,
      connectionDefaultModelId: "xai/grok-4-6",
      grokAutomaticCloudKeyVersion: keyV1,
    },
    "xai/grok-4-6",
    cloudPicker,
    false,
  );
  expect(homeOk.problem).toBeNull();
  expect(homeOk.payer).toEqual(autoCloudGrokDraft);

  // Home handoff for Cloud Grok Build sign-in freezes grokAccount + Cloud destination so automatic xAI keys stay off.
  const homeGrokAccountOk = homeLaunchPayer(
    {
      grokAccount: true,
      connectionMachineKey: DAEX_CLOUD_WHERE_KEY,
    },
    "xai/grok-4-6",
    cloudPicker,
    false,
  );
  expect(homeGrokAccountOk.problem).toBeNull();
  expect(homeGrokAccountOk.payer).toEqual({ brain: {}, grokAccount: true, grokMachineKey: DAEX_CLOUD_WHERE_KEY });
  expect(workPayerFields(homeGrokAccountOk.payer, "grok", "xai/grok-4-6", "chat")).toEqual({ disableAutomaticApiKey: true });

  // Home handoff rejects Cloud Grok sign-in or automatic Grok key if model changed to another provider, wrong destination, or conflicting key fields.
  expect(homeLaunchPayer(
    { grokAccount: true, connectionMachineKey: DAEX_CLOUD_WHERE_KEY },
    "claude-opus-4-6",
    cloudPicker,
    false,
  ).payer.invalid).toBe(true);
  expect(homeLaunchPayer(
    {
      connectionAutomaticKey: true,
      connectionMachineKey: DAEX_CLOUD_WHERE_KEY,
      connectionDefaultModelId: "claude-opus-4-6",
      grokAutomaticCloudKeyVersion: keyV1,
    },
    "claude-opus-4-6",
    cloudPicker,
    false,
  ).payer.invalid).toBe(true);
  expect(homeLaunchPayer(
    { grokAccount: true, connectionMachineKey: DAEX_CLOUD_WHERE_KEY },
    "xai/grok-4-6",
    localPicker,
    false,
  ).payer.invalid).toBe(true);
  expect(homeLaunchPayer(
    { grokAccount: true, connectionMachineKey: DAEX_CLOUD_WHERE_KEY, credentialId: "default" },
    "xai/grok-4-6",
    cloudPicker,
    false,
  ).payer.invalid).toBe(true);
  expect(homeLaunchPayer(
    { grokAccount: true, connectionMachineKey: DAEX_CLOUD_WHERE_KEY, grokAutomaticCloudKeyVersion: keyV1 },
    "xai/grok-4-6",
    cloudPicker,
    false,
  ).payer.invalid).toBe(true);

  const homeWrongDest = homeLaunchPayer(
    {
      connectionAutomaticKey: true,
      connectionMachineKey: DAEX_CLOUD_WHERE_KEY,
      connectionDefaultModelId: "xai/grok-4-6",
      grokAutomaticCloudKeyVersion: keyV1,
    },
    "xai/grok-4-6",
    localPicker,
    false,
  );
  expect(homeWrongDest.problem).toBeTruthy();
  expect(homeWrongDest.payer.invalid).toBe(true);

  const homeWithCred = homeLaunchPayer(
    {
      connectionAutomaticKey: true,
      connectionMachineKey: DAEX_CLOUD_WHERE_KEY,
      connectionDefaultModelId: "xai/grok-4-6",
      grokAutomaticCloudKeyVersion: keyV1,
      credentialId: "default",
    },
    "xai/grok-4-6",
    cloudPicker,
    false,
  );
  expect(homeWithCred.problem).toBeTruthy();
  expect(homeWithCred.payer.invalid).toBe(true);

  // Post-create confirmation (assertWorkChatPayer) validates Grok Build sign-in and xAI key routes without false failures.
  const localKeyDraft = {
    brain: { credentialId: "default", connectionKeyVersion: keyV1 },
    grokMachineKey: "local-machine",
  };
  const explicitCloudKeyDraft = {
    brain: { credentialId: "default" },
    cloudKey: { provider: "grok" as const, version: keyV1 },
    grokMachineKey: DAEX_CLOUD_WHERE_KEY,
  };
  const cloudAccountDraft = { brain: {}, grokAccount: true, grokMachineKey: DAEX_CLOUD_WHERE_KEY };

  expect(() => assertWorkChatPayer(cloudAccountDraft, "xai/grok-4-6", subscription, "grok")).not.toThrow();
  expect(() => assertWorkChatPayer(cloudAccountDraft, "xai/grok-4-6", keyed, "grok")).toThrow();
  expect(() => assertWorkChatPayer(cloudAccountDraft, "xai/grok-4-6", { ...subscription, provider: "claude" }, "grok")).toThrow();

  expect(() => assertWorkChatPayer(explicitCloudKeyDraft, "xai/grok-4-6", keyed, "grok")).not.toThrow();
  expect(() => assertWorkChatPayer(explicitCloudKeyDraft, "xai/grok-4-6", subscription, "grok")).toThrow();
  expect(() => assertWorkChatPayer(explicitCloudKeyDraft, "xai/grok-4-6", { ...keyed, connectionKeyVersion: keyV2 }, "grok")).toThrow();
  expect(() => assertWorkChatPayer(explicitCloudKeyDraft, "xai/grok-4-6", { ...keyed, connectionKeyVersion: undefined }, "grok")).toThrow();

  expect(() => assertWorkChatPayer(autoCloudGrokDraft, "xai/grok-4-6", keyed, "grok")).not.toThrow();
  expect(() => assertWorkChatPayer(autoCloudGrokDraft, "xai/grok-4-6", subscription, "grok")).toThrow();

  expect(() => assertWorkChatPayer(localKeyDraft, "xai/grok-4-6", keyed, "grok")).not.toThrow();
  expect(() => assertWorkChatPayer(localKeyDraft, "xai/grok-4-6", subscription, "grok")).toThrow();
  expect(() => assertWorkChatPayer(
    { brain: { credentialId: "default" }, grokMachineKey: "local-machine" },
    "xai/grok-4-6",
    keyed,
    "grok",
  )).toThrow();

  // Unpinned local Grok drafts and custom presets stay valid on both subscription and signed-out fallback routes.
  expect(() => assertWorkChatPayer(EMPTY_PAYER, "xai/grok-4-6", subscription, "grok")).not.toThrow();
  expect(() => assertWorkChatPayer(EMPTY_PAYER, "xai/grok-4-6", keyed, "grok")).not.toThrow();
  expect(() => assertWorkChatPayer(
    { brain: { presetId: "custom-grok-preset" } },
    "xai/grok-4-6",
    { ...subscription, presetId: "custom-grok-preset" },
    "grok",
  )).not.toThrow();

  // Target binding blocks Grok draft billing drift across local/remote/Cloud destinations and provider changes.
  expect(workPayerProblem(localKeyDraft, "xai/grok-4-6", "grok", localPicker, false)).toBeNull();
  expect(workPayerProblem(localKeyDraft, "xai/grok-4-6", "grok", undefined, false)).toBeNull();
  expect(workPayerProblem(localKeyDraft, "xai/grok-4-6", "grok", remotePicker, false)).toMatch(/destination changed/i);
  expect(workPayerProblem(localKeyDraft, "xai/grok-4-6", "grok", cloudPicker, false)).toMatch(/destination changed/i);
  expect(workPayerProblem(cloudAccountDraft, "xai/grok-4-6", "grok", cloudPicker, false)).toBeNull();
  expect(workPayerProblem(cloudAccountDraft, "xai/grok-4-6", "grok", localPicker, false)).toMatch(/destination changed/i);
  expect(workPayerProblem(cloudAccountDraft, "claude-opus-4-6", "claude", cloudPicker, false)).toBeTruthy();
  expect(workPayerProblem(autoCloudGrokDraft, "xai/grok-4-6", "grok", cloudPicker, false)).toBeNull();
  expect(workPayerProblem(autoCloudGrokDraft, "xai/grok-4-6", "grok", localPicker, false)).toMatch(/destination changed/i);
  // Generic cloudKey destination mismatch uses neutral copy (non-Grok providers included) without regressing valid non-Grok launches.
  const genericCloudKeyProblem = workPayerProblem(
    { brain: {}, cloudKey: { provider: "claude", version: keyV1 } },
    "claude-opus-4-6",
    "claude",
    localPicker,
    false,
  );
  expect(genericCloudKeyProblem).toMatch(/destination changed/i);
  expect(genericCloudKeyProblem).not.toMatch(/grok|xai/i);
  expect(workPayerProblem(EMPTY_PAYER, "claude-opus-4-6", "claude", localPicker, false)).toBeNull();
  expect(workPayerFields(EMPTY_PAYER, "claude", "claude-opus-4-6", "chat")).toEqual({});

  // Cross-provider draft switching: Claude/Codex/Antigravity native payers never leak into Grok, and Grok payers never leak into other providers.
  for (const harness of ["claude", "codex", "antigravity"] as const) {
    const nativeKeyPayer = payerForChoice({
      connection: nativeKeyConnection(harness, keyV1),
      machineKey: "local-machine",
      by: "person",
    });
    expect(nativeKeyPayer.brain.credentialId).toBe("default");
    expect(preserveGrokDraftPayer(nativeKeyPayer, harness, "grok", "local-machine")).toBeNull();
    const switchedToGrok = pickedPayer(undefined, "local-machine");
    expect(switchedToGrok).toEqual(EMPTY_PAYER);
    expect(workPayerProblem(switchedToGrok, "xai/grok-4-7", "grok", localPicker, false)).toBeNull();
    expect(clearIncompatibleDraftPayer(nativeKeyPayer, "grok", false, "local-machine")).toEqual(EMPTY_PAYER);
  }
  const googleSignInPayer = { brain: {}, google: true as const };
  expect(preserveGrokDraftPayer(googleSignInPayer, "antigravity", "grok", DAEX_CLOUD_WHERE_KEY)).toBeNull();
  expect(clearIncompatibleDraftPayer(googleSignInPayer, "grok", true, DAEX_CLOUD_WHERE_KEY)).toEqual(EMPTY_PAYER);
  expect(preserveGrokDraftPayer({ brain: { credentialId: "default" } }, "claude", "grok", "local-machine")).toBeNull();

  // Same-provider Grok model switch keeps Grok billing on the same target, while switching Grok -> Claude/Codex/Antigravity clears all Grok fields.
  const localGrokKeyPayer = { brain: { credentialId: "default", connectionKeyVersion: keyV1 }, grokMachineKey: "local-machine" };
  expect(preserveGrokDraftPayer(localGrokKeyPayer, "grok", "grok", "local-machine")).toBe(localGrokKeyPayer);
  expect(preserveGrokDraftPayer(localGrokKeyPayer, "grok", "grok", DAEX_CLOUD_WHERE_KEY)).toBeNull();
  expect(preserveGrokDraftPayer(cloudAccountDraft, "grok", "grok", DAEX_CLOUD_WHERE_KEY)).toBe(cloudAccountDraft);
  expect(preserveGrokDraftPayer(cloudAccountDraft, "grok", "claude", DAEX_CLOUD_WHERE_KEY)).toBeNull();
  for (const grokPayer of [cloudAccountDraft, explicitCloudKeyDraft, autoCloudGrokDraft, localGrokKeyPayer]) {
    for (const targetProvider of ["claude", "codex", "antigravity"] as const) {
      expect(clearIncompatibleDraftPayer(grokPayer, targetProvider, true, DAEX_CLOUD_WHERE_KEY)).toEqual(EMPTY_PAYER);
      expect(clearIncompatibleDraftPayer(grokPayer, targetProvider, false, "local-machine")).toEqual(EMPTY_PAYER);
    }
  }

  // Work Cloud Grok unsettled key handling & parallel slot automatic key vs explicit sign-in.
  expect(resolveCloudGrokDraftPayer({
    payer: EMPTY_PAYER, modelId: "xai/grok-4-7", keyStatus: "loading",
  })).toEqual({ kind: "blocked", reason: "Checking the xAI API key…" });
  const unknownSingle = resolveCloudGrokDraftPayer({
    payer: EMPTY_PAYER, modelId: "xai/grok-4-7", keyStatus: "unknown",
  });
  expect(unknownSingle.kind).toBe("blocked");
  if (unknownSingle.kind === "blocked") expect(unknownSingle.reason).toMatch(/Couldn’t check your Cloud xAI API key/i);

  // Explicit Grok Build subscription is preserved even when Cloud key lookup fails or key is rejected.
  for (const status of ["loading", "unknown", "rejected", "absent"] as const) {
    const explicitSub = resolveCloudGrokDraftPayer({
      payer: cloudAccountDraft, modelId: "xai/grok-4-7", keyStatus: status,
    });
    expect(explicitSub).toEqual({ kind: "ready", payer: cloudAccountDraft });
    expect(resolveCloudGrokDraftPayer({
      payer: cloudAccountDraft, modelId: "xai/grok-4-7", keyStatus: status, parallel: true,
    })).toEqual({ kind: "ready", payer: cloudAccountDraft });
  }

  // Unbound single-chat Cloud Grok uses automaticCloudKey when saved, blocks on drift, and pins grokAccount only once settled non-saved.
  expect(resolveCloudGrokDraftPayer({
    payer: EMPTY_PAYER, modelId: "xai/grok-4-7", keyStatus: "saved", keyVersion: keyV1,
  })).toEqual({
    kind: "ready",
    payer: { brain: {}, automaticCloudKey: { provider: "grok", version: keyV1 }, grokMachineKey: DAEX_CLOUD_WHERE_KEY },
  });
  expect(resolveCloudGrokDraftPayer({
    payer: EMPTY_PAYER, modelId: "xai/grok-4-7", keyStatus: "saved", keyVersion: keyV2, seenAutoKeyVersion: keyV1,
  }).kind).toBe("blocked");
  expect(resolveCloudGrokDraftPayer({
    payer: EMPTY_PAYER, modelId: "xai/grok-4-7", keyStatus: "absent",
  })).toEqual({ kind: "ready", payer: cloudAccountDraft });

  // Parallel Cloud Grok slots never force grokAccount while loading/unknown or when an automatic Cloud key is saved.
  for (const status of ["loading", "unknown", "saved"] as const) {
    expect(resolveCloudGrokDraftPayer({
      payer: EMPTY_PAYER, modelId: "xai/grok-4-7", keyStatus: status, keyVersion: keyV1, parallel: true,
    }).kind).toBe("blocked");
  }
  expect(resolveCloudGrokDraftPayer({
    payer: explicitCloudKeyDraft, modelId: "xai/grok-4-7", keyStatus: "saved", keyVersion: keyV1, parallel: true,
  })).toEqual({ kind: "ready", payer: explicitCloudKeyDraft });
  expect(resolveCloudGrokDraftPayer({
    payer: explicitCloudKeyDraft, modelId: "xai/grok-4-7", keyStatus: "saved", keyVersion: keyV2, parallel: true,
  }).kind).toBe("blocked");
  expect(resolveCloudGrokDraftPayer({
    payer: EMPTY_PAYER, modelId: "xai/grok-4-7", keyStatus: "absent", parallel: true,
  })).toEqual({ kind: "ready", payer: cloudAccountDraft });

  // Cross-provider Grok billing staging preserves explicit subscription even when key lookup fails and refuses changed/rejected keys visibly.
  const stagedAccount = resolveStagedGrokModelPick({
    staged: { mode: "account" }, keyStatus: "unavailable", keyVersion: null,
  });
  expect(stagedAccount).toEqual({ kind: "select", connection: grokAccountConnection() });
  if (stagedAccount.kind === "select") {
    expect(pickedPayer({ grokConnection: stagedAccount.connection }, DAEX_CLOUD_WHERE_KEY)).toEqual(cloudAccountDraft);
  }
  const stagedKeyOk = resolveStagedGrokModelPick({
    staged: { mode: "key", keyVersion: keyV1 }, keyStatus: "available", keyVersion: keyV1,
  });
  expect(stagedKeyOk).toEqual({ kind: "select", connection: nativeKeyConnection("grok", keyV1) });
  if (stagedKeyOk.kind === "select") {
    expect(pickedPayer({ grokConnection: stagedKeyOk.connection }, DAEX_CLOUD_WHERE_KEY)).toEqual(explicitCloudKeyDraft);
    expect(pickedPayer({ grokConnection: stagedKeyOk.connection }, "local-machine")).toEqual(localKeyDraft);
  }
  const stagedKeyChanged = resolveStagedGrokModelPick({
    staged: { mode: "key", keyVersion: keyV1 }, keyStatus: "available", keyVersion: keyV2,
  });
  expect(stagedKeyChanged.kind).toBe("refuse");
  if (stagedKeyChanged.kind === "refuse") expect(stagedKeyChanged.reason).toMatch(/changed/i);
  const stagedKeyRejected = resolveStagedGrokModelPick({
    staged: { mode: "key", keyVersion: keyV1 }, keyStatus: "rejected", keyVersion: keyV1,
  });
  expect(stagedKeyRejected.kind).toBe("refuse");
  if (stagedKeyRejected.kind === "refuse") expect(stagedKeyRejected.reason).toMatch(/rejected/i);

  // Home Grok billing: visible effective billing for manual/auto/rejected, explicit choice + revision preservation through Home -> Work/Cloud, no transfer on destination/project/provider change, and stale-key refusal without silent rerouting.
  const cloudScopeA = JSON.stringify(["new", "cloud", true, DAEX_CLOUD_WHERE_KEY]);
  const cloudScopeB = JSON.stringify(["proj-2", "cloud", true, DAEX_CLOUD_WHERE_KEY]);
  const localScope = JSON.stringify(["proj-1", "local", false, "local-machine"]);
  const baseHomeArgs = {
    enabled: true,
    personal: false,
    isCloudTarget: true,
    machineKey: DAEX_CLOUD_WHERE_KEY,
    scopeKey: cloudScopeA,
    provider: "grok",
    modelId: "xai/grok-4-7",
    hasExplicitOtherRoute: false,
    choice: null,
    reading: false,
  };
  // Manual Cloud key: switcher shown, effective billing is Grok Build sign-in until user picks xAI API key.
  expect(resolveHomeGrokBilling({
    ...baseHomeArgs,
    grokKey: { status: "available", version: keyV1, tail: null },
    cloudKeyStatus: "manual",
  })).toEqual({ activeChoice: null, effectiveMode: "account", problem: null, showControl: true });
  // Auto Cloud key ("saved"): switcher shown, effective billing is xAI API key.
  expect(resolveHomeGrokBilling({
    ...baseHomeArgs,
    grokKey: { status: "available", version: keyV1, tail: null },
    cloudKeyStatus: "saved",
  })).toEqual({ activeChoice: null, effectiveMode: "key", problem: null, showControl: true });
  // Rejected Cloud key: switcher shown (so user sees Rejected disabled and Grok Build active).
  expect(resolveHomeGrokBilling({
    ...baseHomeArgs,
    grokKey: { status: "rejected", version: null, tail: null },
    cloudKeyStatus: "rejected",
  })).toEqual({ activeChoice: null, effectiveMode: "account", problem: null, showControl: true });
  // Absent Cloud key: no switcher clutter, effective billing is Grok Build sign-in.
  expect(resolveHomeGrokBilling({
    ...baseHomeArgs,
    grokKey: { status: "unavailable", version: null, tail: null },
    cloudKeyStatus: "absent",
  })).toEqual({ activeChoice: null, effectiveMode: "account", problem: null, showControl: false });

  // Explicit Cloud xAI API key choice preserves reviewed revision and refuses rotated/rejected/unavailable keys without silent rerouting.
  const explicitHomeCloudKey = {
    scopeKey: cloudScopeA,
    machineKey: DAEX_CLOUD_WHERE_KEY,
    projectId: "new",
    isCloud: true,
    mode: "key" as const,
    keyVersion: keyV1,
  };
  expect(resolveHomeGrokBilling({
    ...baseHomeArgs,
    choice: explicitHomeCloudKey,
    grokKey: { status: "available", version: keyV1, tail: null },
    cloudKeyStatus: "manual",
  })).toEqual({ activeChoice: explicitHomeCloudKey, effectiveMode: "key", problem: null, showControl: true });
  const rotatedHomeKey = resolveHomeGrokBilling({
    ...baseHomeArgs,
    choice: explicitHomeCloudKey,
    grokKey: { status: "available", version: keyV2, tail: null },
    cloudKeyStatus: "manual",
  });
  expect(rotatedHomeKey.effectiveMode).toBe("key");
  expect(rotatedHomeKey.problem).toMatch(/changed/i);
  const rejectedHomeKey = resolveHomeGrokBilling({
    ...baseHomeArgs,
    choice: explicitHomeCloudKey,
    grokKey: { status: "rejected", version: null, tail: null },
    cloudKeyStatus: "rejected",
  });
  expect(rejectedHomeKey.effectiveMode).toBe("key");
  expect(rejectedHomeKey.problem).toMatch(/rejected/i);
  const removedHomeKey = resolveHomeGrokBilling({
    ...baseHomeArgs,
    choice: explicitHomeCloudKey,
    grokKey: { status: "unavailable", version: null, tail: null },
    cloudKeyStatus: "absent",
  });
  expect(removedHomeKey.effectiveMode).toBe("key");
  expect(removedHomeKey.problem).toMatch(/no longer available/i);

  // Explicit Home Grok choice never transfers across project, destination, or provider changes.
  expect(resolveHomeGrokBilling({
    ...baseHomeArgs,
    scopeKey: cloudScopeB,
    choice: explicitHomeCloudKey,
    grokKey: { status: "available", version: keyV1, tail: null },
    cloudKeyStatus: "manual",
  })).toMatchObject({ activeChoice: null, effectiveMode: "account", problem: null });
  expect(resolveHomeGrokBilling({
    ...baseHomeArgs,
    isCloudTarget: false,
    machineKey: "local-machine",
    scopeKey: localScope,
    choice: explicitHomeCloudKey,
    grokKey: { status: "available", version: keyV1, tail: "7k9Q" },
    cloudKeyStatus: undefined,
  })).toMatchObject({ activeChoice: null, effectiveMode: "account", problem: null });
  expect(resolveHomeGrokBilling({
    ...baseHomeArgs,
    provider: "claude",
    modelId: "anthropic/claude-sonnet-4-6",
    choice: explicitHomeCloudKey,
    grokKey: { status: "available", version: keyV1, tail: null },
    cloudKeyStatus: "manual",
  })).toMatchObject({ activeChoice: null, effectiveMode: "account", problem: null });

  // Explicit Grok Build sign-in choice overrides an automatic ("saved") Cloud xAI key.
  const explicitHomeCloudAccount = {
    scopeKey: cloudScopeA,
    machineKey: DAEX_CLOUD_WHERE_KEY,
    projectId: "new",
    isCloud: true,
    mode: "account" as const,
  };
  expect(resolveHomeGrokBilling({
    ...baseHomeArgs,
    choice: explicitHomeCloudAccount,
    grokKey: { status: "available", version: keyV1, tail: null },
    cloudKeyStatus: "saved",
  })).toEqual({ activeChoice: explicitHomeCloudAccount, effectiveMode: "account", problem: null, showControl: true });

  // Cross-provider staged Home pick validates reviewed keyVersion and refuses stale/rejected keys.
  expect(applyHomeGrokModelPick({
    connection: nativeKeyConnection("grok", keyV1),
    nextProvider: "grok",
    machineKey: DAEX_CLOUD_WHERE_KEY,
    selectedId: "new",
    personal: false,
    isCloudTarget: true,
    scopeKey: cloudScopeA,
    grokKey: { status: "available", version: keyV1, tail: null },
  })).toEqual({ ok: true, choice: explicitHomeCloudKey });
  const staleHomeStage = applyHomeGrokModelPick({
    connection: nativeKeyConnection("grok", keyV1),
    nextProvider: "grok",
    machineKey: DAEX_CLOUD_WHERE_KEY,
    selectedId: "new",
    personal: false,
    isCloudTarget: true,
    scopeKey: cloudScopeA,
    grokKey: { status: "available", version: keyV2, tail: null },
  });
  expect(staleHomeStage.ok).toBe(false);
  if (!staleHomeStage.ok) expect(staleHomeStage.reason).toMatch(/changed/i);

  // Home -> Work/Cloud handoff preserves explicit reviewed grokKeyVersion (Cloud & personal) and explicit grokAccount (Cloud & personal), and rejects destination/field mismatches.
  const homeCloudExplicitKey = homeLaunchPayer(
    { connectionMachineKey: DAEX_CLOUD_WHERE_KEY, credentialId: "default", grokKeyVersion: keyV1 },
    "xai/grok-4-7",
    cloudPicker,
    false,
  );
  expect(homeCloudExplicitKey.problem).toBeNull();
  expect(homeCloudExplicitKey.payer).toEqual(explicitCloudKeyDraft);
  expect(workPayerFields(homeCloudExplicitKey.payer, "grok", "xai/grok-4-7", "chat")).toEqual({
    credentialId: "default",
    cloudKeyVersion: keyV1,
  });
  expect(() => assertWorkChatPayer(homeCloudExplicitKey.payer, "xai/grok-4-7", {
    provider: "grok",
    credentialId: "default",
    connectionKeyVersion: keyV1,
  }, "grok")).not.toThrow();
  expect(() => assertWorkChatPayer(homeCloudExplicitKey.payer, "xai/grok-4-7", {
    provider: "grok",
    credentialId: "default",
    connectionKeyVersion: keyV2,
  }, "grok")).toThrow();

  const homeLocalExplicitKey = homeLaunchPayer(
    { connectionMachineKey: "local-machine", credentialId: "default", grokKeyVersion: keyV1 },
    "xai/grok-4-7",
    localPicker,
    false,
  );
  expect(homeLocalExplicitKey.problem).toBeNull();
  expect(homeLocalExplicitKey.payer).toEqual(localKeyDraft);
  expect(workPayerFields(homeLocalExplicitKey.payer, "grok", "xai/grok-4-7", "chat")).toEqual({
    credentialId: "default",
    connectionKeyVersion: keyV1,
  });

  const homeLocalExplicitAccount = homeLaunchPayer(
    { connectionMachineKey: "local-machine", grokAccount: true },
    "xai/grok-4-7",
    localPicker,
    false,
  );
  expect(homeLocalExplicitAccount.problem).toBeNull();
  expect(homeLocalExplicitAccount.payer).toEqual({
    brain: {},
    grokAccount: true,
    grokMachineKey: "local-machine",
  });
  expect(workPayerFields(homeLocalExplicitAccount.payer, "grok", "xai/grok-4-7", "chat")).toEqual({
    disableAutomaticApiKey: true,
  });

  // Handoff refuses cross-destination key transfer, unversioned default key, and mixed flags.
  expect(homeLaunchPayer(
    { connectionMachineKey: DAEX_CLOUD_WHERE_KEY, credentialId: "default", grokKeyVersion: keyV1 },
    "xai/grok-4-7",
    localPicker,
    false,
  ).problem).toMatch(/destination changed/i);
  expect(homeLaunchPayer(
    { connectionMachineKey: DAEX_CLOUD_WHERE_KEY, grokKeyVersion: keyV1 },
    "xai/grok-4-7",
    cloudPicker,
    false,
  ).payer.invalid).toBe(true);
  expect(homeLaunchPayer(
    { connectionMachineKey: DAEX_CLOUD_WHERE_KEY, credentialId: "default", grokKeyVersion: keyV1, grokAccount: true },
    "xai/grok-4-7",
    cloudPicker,
    false,
  ).payer.invalid).toBe(true);

  // Home submit-to-Work contract: displayed "Grok Build" pins grokAccount on local/remote/Cloud targets;
  // targets without a displayed payer preserve signed-out xAI key fallback; automatic Cloud key pins modelId
  // even before cloudModels loads; explicit overrides and changed models never emit mismatched fields.
  const localDisplayedBilling = resolveHomeGrokBilling({
    ...baseHomeArgs,
    isCloudTarget: false,
    machineKey: "local-machine",
    scopeKey: localScope,
    grokKey: { status: "available", version: keyV1, tail: "7k9Q" },
    cloudKeyStatus: undefined,
  });
  expect(grokBillingTriggerLabel({ active: localDisplayedBilling.effectiveMode, keyStatus: "available", appliesImmediately: true }))
    .toBe("Grok Build");
  const localDisplayedSubmit = buildHomeGrokSubmitLaunch({
    submittedModelId: "xai/grok-4-7",
    effectiveModelId: "xai/grok-4-7",
    baseModelId: "xai/grok-4-7",
    provider: "grok",
    personal: false,
    isCloudTarget: false,
    machineKey: "local-machine",
    hasExplicitOtherRoute: false,
    homeGrokBilling: localDisplayedBilling,
    grokKeyStatus: "available",
  });
  expect(localDisplayedSubmit).toEqual({
    modelId: "xai/grok-4-7",
    fields: { connectionMachineKey: "local-machine", grokAccount: true },
  });
  const localDisplayedHandoff = homeLaunchPayer(localDisplayedSubmit.fields, localDisplayedSubmit.modelId, localPicker, false);
  expect(localDisplayedHandoff.problem).toBeNull();
  expect(workPayerFields(localDisplayedHandoff.payer, "grok", "xai/grok-4-7", "chat")).toEqual({ disableAutomaticApiKey: true });
  expect(() => assertWorkChatPayer(localDisplayedHandoff.payer, "xai/grok-4-7", subscription, "grok")).not.toThrow();
  expect(() => assertWorkChatPayer(localDisplayedHandoff.payer, "xai/grok-4-7", keyed, "grok")).toThrow();

  // Remote computer with rejected xAI key displays "Grok Build · Key rejected" and pins grokAccount for that remote machine.
  const remoteScope = JSON.stringify(["proj-r", "remote", false, "remote-machine"]);
  const remoteRejectedBilling = resolveHomeGrokBilling({
    ...baseHomeArgs,
    isCloudTarget: false,
    machineKey: "remote-machine",
    scopeKey: remoteScope,
    grokKey: { status: "rejected", version: null, tail: "7k9Q" },
    cloudKeyStatus: undefined,
  });
  expect(grokBillingTriggerLabel({ active: remoteRejectedBilling.effectiveMode, keyStatus: "rejected", appliesImmediately: true }))
    .toBe("Grok Build · Key rejected");
  const remoteSubmit = buildHomeGrokSubmitLaunch({
    submittedModelId: null,
    effectiveModelId: "xai/grok-4-7",
    baseModelId: "xai/grok-4-7",
    provider: "grok",
    personal: false,
    isCloudTarget: false,
    machineKey: "remote-machine",
    hasExplicitOtherRoute: false,
    homeGrokBilling: remoteRejectedBilling,
    grokKeyStatus: "rejected",
  });
  expect(remoteSubmit).toEqual({
    modelId: "xai/grok-4-7",
    fields: { connectionMachineKey: "remote-machine", grokAccount: true },
  });
  const remoteHandoff = homeLaunchPayer(remoteSubmit.fields, remoteSubmit.modelId, remotePicker, false);
  expect(remoteHandoff.problem).toBeNull();
  expect(workPayerFields(remoteHandoff.payer, "grok", "xai/grok-4-7", "chat")).toEqual({ disableAutomaticApiKey: true });

  // Local/remote with no displayed payer (key unavailable or no account control) preserves signed-out xAI key fallback.
  const localNoPayerBilling = resolveHomeGrokBilling({
    ...baseHomeArgs,
    isCloudTarget: false,
    machineKey: "local-machine",
    scopeKey: localScope,
    grokKey: { status: "unavailable", version: null, tail: null },
    cloudKeyStatus: undefined,
  });
  expect(localNoPayerBilling.showControl).toBe(false);
  expect(buildHomeGrokSubmitLaunch({
    submittedModelId: "xai/grok-4-7",
    effectiveModelId: "xai/grok-4-7",
    baseModelId: "xai/grok-4-7",
    provider: "grok",
    personal: false,
    isCloudTarget: false,
    machineKey: "local-machine",
    hasExplicitOtherRoute: false,
    homeGrokBilling: localNoPayerBilling,
    grokKeyStatus: "unavailable",
  })).toEqual({ modelId: "xai/grok-4-7", fields: {} });

  // Automatic Cloud Grok key pins modelId even when cloudModels has not loaded (submittedModelId === null) and passes Work handoff.
  const autoCloudBilling = resolveHomeGrokBilling({
    ...baseHomeArgs,
    grokKey: { status: "available", version: keyV1, tail: null },
    cloudKeyStatus: "saved",
  });
  const autoCloudSubmit = buildHomeGrokSubmitLaunch({
    submittedModelId: null,
    effectiveModelId: "xai/grok-4-7",
    baseModelId: "xai/grok-4-7",
    provider: "grok",
    personal: false,
    isCloudTarget: true,
    machineKey: DAEX_CLOUD_WHERE_KEY,
    hasExplicitOtherRoute: false,
    homeGrokBilling: autoCloudBilling,
    grokKeyStatus: "available",
    automaticCloudKey: { provider: "grok", version: keyV1 },
  });
  expect(autoCloudSubmit).toEqual({
    modelId: "xai/grok-4-7",
    fields: {
      connectionAutomaticKey: true,
      connectionMachineKey: DAEX_CLOUD_WHERE_KEY,
      connectionDefaultModelId: "xai/grok-4-7",
      grokAutomaticCloudKeyVersion: keyV1,
    },
  });
  const autoCloudHandoff = homeLaunchPayer(autoCloudSubmit.fields, autoCloudSubmit.modelId, cloudPicker, false);
  expect(autoCloudHandoff.problem).toBeNull();
  expect(workPayerFields(autoCloudHandoff.payer, "grok", "xai/grok-4-7", "chat")).toEqual({ cloudKeyVersion: keyV1 });
  expect(() => assertWorkChatPayer(autoCloudHandoff.payer, "xai/grok-4-7", keyed, "grok")).not.toThrow();

  // Explicit overrides (explicit Grok choice or other route) and changed model never emit mismatched automatic Cloud key fields.
  const explicitOverrideBilling = resolveHomeGrokBilling({
    ...baseHomeArgs,
    choice: { ...explicitHomeCloudKey, mode: "account", keyVersion: undefined },
    grokKey: { status: "available", version: keyV1, tail: null },
    cloudKeyStatus: "saved",
  });
  expect(buildHomeGrokSubmitLaunch({
    submittedModelId: null,
    effectiveModelId: "xai/grok-4-7",
    baseModelId: "xai/grok-4-7",
    provider: "grok",
    personal: false,
    isCloudTarget: true,
    machineKey: DAEX_CLOUD_WHERE_KEY,
    hasExplicitOtherRoute: false,
    homeGrokBilling: explicitOverrideBilling,
    grokKeyStatus: "available",
    automaticCloudKey: { provider: "grok", version: keyV1 },
  })).toEqual({
    modelId: "xai/grok-4-7",
    fields: { connectionMachineKey: DAEX_CLOUD_WHERE_KEY, grokAccount: true },
  });
  expect(buildHomeGrokSubmitLaunch({
    submittedModelId: "anthropic/claude-sonnet-5",
    effectiveModelId: "xai/grok-4-7",
    baseModelId: "xai/grok-4-7",
    provider: "grok",
    personal: false,
    isCloudTarget: true,
    machineKey: DAEX_CLOUD_WHERE_KEY,
    hasExplicitOtherRoute: false,
    homeGrokBilling: autoCloudBilling,
    grokKeyStatus: "available",
    automaticCloudKey: { provider: "grok", version: keyV1 },
  })).toEqual({ modelId: "anthropic/claude-sonnet-5", fields: {} });
  expect(buildHomeGrokSubmitLaunch({
    submittedModelId: "xai/grok-4-7",
    effectiveModelId: "xai/grok-4-7",
    baseModelId: "xai/grok-4-6",
    provider: "grok",
    personal: false,
    isCloudTarget: true,
    machineKey: DAEX_CLOUD_WHERE_KEY,
    hasExplicitOtherRoute: false,
    homeGrokBilling: autoCloudBilling,
    grokKeyStatus: "available",
    automaticCloudKey: { provider: "grok", version: keyV1 },
  })).toEqual({ modelId: "xai/grok-4-7", fields: {} });
  expect(buildHomeGrokSubmitLaunch({
    submittedModelId: "xai/grok-4-7",
    effectiveModelId: "xai/grok-4-7",
    baseModelId: "xai/grok-4-7",
    provider: "grok",
    personal: false,
    isCloudTarget: true,
    machineKey: DAEX_CLOUD_WHERE_KEY,
    hasExplicitOtherRoute: true,
    homeGrokBilling: autoCloudBilling,
    grokKeyStatus: "available",
    automaticCloudKey: { provider: "grok", version: keyV1 },
  })).toEqual({ modelId: "xai/grok-4-7", fields: {} });

  // Alternate Cloud/batch launch paths keep non-Grok Linear launches intact, emit Cloud Grok disableAutomaticApiKey, and block target drift.
  const baseIssue = buildLinearLaunchIssue({
    id: "lin-42",
    identifier: "ENG-42",
    title: "Verify Grok billing",
    url: "https://linear.app/daex/issue/ENG-42",
    projectId: "proj-1",
    projectSlug: "daex",
    teamId: "team-1",
    teamKey: "ENG",
    stateId: "state-1",
    stateName: "Todo",
    stateType: "unstarted",
    priority: 2,
    priorityLabel: "high",
    labels: [],
    assigneeId: null,
    assigneeName: null,
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
  });
  const baseConfig = {
    laneOnly: false,
    sessionType: "chat" as const,
    modelId: "xai/grok-4-6",
    presetId: null,
    presetLaunch: null,
    reasoningEffort: null,
    fastMode: false,
    branchOverride: "",
    kickoffPrompt: "Check Grok Cloud billing.",
  };

  // Non-Grok Linear batch launch on local and Cloud keeps existing behavior with zero regression.
  const claudeBatchArgs = issueAdeCloudLaunchArgs(
    { issue: baseIssue, config: { ...baseConfig, modelId: "claude-opus-4-6", payer: EMPTY_PAYER } },
    { launchId: "launch-claude-1", laneId: "lane-claude-1" },
  );
  expect(claudeBatchArgs.provider).toBe("claude");
  expect(claudeBatchArgs.chat?.create?.disableAutomaticApiKey).toBeUndefined();
  const okClaudeLane = vi.fn(async () => ({ id: "lane-claude-local" }));
  const okClaudeLaunch = vi.fn(async () => ({ id: "session-claude-local" }));
  const okClaudeBatch = await runBatchLaunch(
    [{ issue: baseIssue, config: { ...baseConfig, modelId: "claude-opus-4-6", payer: EMPTY_PAYER } }],
    { createLane: okClaudeLane, launch: okClaudeLaunch },
    { machineKey: "local-machine", onItem: () => {} },
  );
  expect(okClaudeBatch.failedIssueIds).toEqual([]);
  expect(okClaudeBatch.createdLaneIds).toEqual(["lane-claude-local"]);
  expect(okClaudeBatch.createdSessionIds).toEqual(["session-claude-local"]);
  expect(okClaudeLane).toHaveBeenCalledTimes(1);
  expect(okClaudeLaunch).toHaveBeenCalledTimes(1);

  const cloudIssueArgs = issueAdeCloudLaunchArgs(
    { issue: baseIssue, config: { ...baseConfig, payer: cloudAccountDraft } },
    { launchId: "launch-1", laneId: "lane-1" },
  );
  expect(cloudIssueArgs.chat?.create?.disableAutomaticApiKey).toBe(true);
  expect(() => issueAdeCloudLaunchArgs(
    { issue: baseIssue, config: { ...baseConfig, payer: { brain: {}, grokAccount: true, grokMachineKey: "local-machine" } } },
    { launchId: "launch-2", laneId: "lane-2" },
  )).toThrow(/DAEX Cloud/);

  // runBatchLaunch blocks Grok target drift before creating a lane or launching a session.
  const createLane = vi.fn(async () => ({ id: "lane-should-not-create" }));
  const launch = vi.fn(async () => ({ id: "session-should-not-create" }));
  const states: Array<{ status?: string; error?: string | null }> = [];
  const driftedBatch = await runBatchLaunch(
    [{ issue: baseIssue, config: { ...baseConfig, payer: autoCloudGrokDraft } }],
    { createLane, launch },
    { machineKey: "local-machine", onItem: (_id, patch) => states.push(patch) },
  );
  expect(driftedBatch.failedIssueIds).toEqual([baseIssue.id]);
  expect(driftedBatch.createdLaneIds).toEqual([]);
  expect(driftedBatch.createdSessionIds).toEqual([]);
  expect(createLane).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
  expect(states.some((entry) => entry.status === "failed" && /this computer/i.test(entry.error ?? ""))).toBe(true);

  // Finding 7: rejected xAI API key turn is classified as reviewKey failure for Cloud chat recovery.
  const rejectedEvents = [
    {
      sessionId: "cloud-grok-1",
      timestamp: "2027-01-01T00:00:01.000Z",
      event: { type: "error" as const, message: "Invalid xAI API key", errorInfo: { category: "auth" as const, credentialFailure: "invalid_api_key" as const } },
    },
  ];
  expect(lastFailure(rejectedEvents, "cloud-grok-1")).toEqual({
    reason: "rejected",
    timestamp: "2027-01-01T00:00:01.000Z",
    reviewKey: true,
  });
});

describe("Bug B4: sleeping cloud simulator gating and backoff error routing", () => {
  const linuxCloudBox = { instanceId: "box-1", os: "linux", state: "stopped" } as unknown as CloudMachine;

  it("gates ios on a sleeping Linux cloud box unless explicitly routed to a peer Mac", () => {
    expect(shouldGateCloudTool("ios", linuxCloudBox, false)).toBe(true);
    expect(shouldGateCloudTool("ios", linuxCloudBox, null)).toBe(true);
    expect(shouldGateCloudTool("ios", linuxCloudBox, true)).toBe(false);
  });

  it("classifies sleeping-computer and remote connect backoff errors as calm notices", () => {
    const asleepErr = Object.assign(
      new Error("Remote DAEX service connection failed recently (the computer is asleep). Retrying in 274s."),
      { code: "REMOTE_CONNECT_BACKOFF" },
    );
    const described = describeAppleError(asleepErr);
    expect(described.notice).toBe(true);
    expect(described.action).toBe("wake");
    expect(described.sentence).toMatch(/asleep/i);

    const genericBackoff = Object.assign(
      new Error("Remote DAEX service connection failed recently (unreachable). Retrying in 45s."),
      { code: "REMOTE_CONNECT_BACKOFF" },
    );
    const describedBackoff = describeAppleError(genericBackoff);
    expect(describedBackoff.notice).toBe(true);
    expect(describedBackoff.action).toBe("reconnect");

    // M13: Structured cloud wake refusal surfaces its exact server sentence.
    const refusal = describeAppleError(makeAppleWakeRefusalError("You have used all your cloud hours this month."));
    expect(refusal.sentence).toBe("You have used all your cloud hours this month.");
  });
});

describe("Bug B5: auto-attach only already-running unpaired cloud lane computers", () => {
  const makeComputer = (overrides: Partial<AdeCloudLaneComputer>): AdeCloudLaneComputer => ({
    instanceId: "inst-1",
    laneId: "lane-1",
    laneName: "feat-cloud",
    projectOrigin: "github.com/org/repo",
    machineKey: "mk-running",
    state: "running",
    ...overrides,
  });

  it("selects running unpaired matching cloud lanes and NEVER selects sleeping, stopped, or starting boxes", () => {
    const computers: AdeCloudLaneComputer[] = [
      makeComputer({ instanceId: "i1", machineKey: "mk-running", state: "running" }),
      makeComputer({ instanceId: "i2", machineKey: "mk-stopped", state: "stopped" }),
      makeComputer({ instanceId: "i3", machineKey: "mk-starting", state: "starting" }),
      makeComputer({ instanceId: "i4", machineKey: "mk-paired", state: "running" }),
      makeComputer({ instanceId: "i5", machineKey: "mk-other-repo", projectOrigin: "github.com/org/other", state: "running" }),
    ];
    const connections = [
      {
        state: "connected",
        target: { id: "t-paired", pairedMachine: { machineKey: "mk-paired" } },
      },
    ] as unknown as RemoteRuntimeConnectionStatus[];

    const selected = selectUnpairedRunningCloudLaneKeys({
      computers,
      connections,
      projectKey: "github.com/org/repo",
      isForgotten: () => false,
      matchesRepo: (a, b) => a === b,
    });

    expect(selected).toEqual(["mk-running"]);
  });
});

describe("Bug B6: deeplink auto-connect for online-but-unconnected cloud machines", () => {
  it("background-connects an online-but-unconnected cloud machine targeting the session", async () => {
    const connectMachine = vi.fn().mockResolvedValue({ ok: true, address: { kind: "remote", machineKey: "mk-online", targetId: "t-1", name: "Cloud" } });

    const result = await connectOnlineUnconnectedMachinesForTarget(
      { sessionId: "sess-1", accountMachineKey: "mk-online" },
      {
        getConnectionSnapshot: async () => ({ connections: [] } as never),
        listCloudMachines: async () => ({
          state: "ok",
          machines: [{ instanceId: "i1", machineKey: "mk-online", state: "running" }],
        } as never),
        listAccountMachines: async () => ({ state: "ok", machines: [] } as never),
        listSavedChats: async () => ({ chats: [] } as never),
        connectMachine,
      },
    );

    expect(result).toEqual({ kind: "connected", machineKeys: ["mk-online"], targetIds: ["t-1"] });
    expect(connectMachine).toHaveBeenCalledTimes(1);
    expect(connectMachine).toHaveBeenCalledWith("mk-online", { background: true });
  });

  it("treats explicit accountMachineKey as authoritative (M8), paginates saved chats & recovers after failed live connect (M9), and respects lane replacement selection (M10)", async () => {
    // M8: Explicit owner + another running box sharing laneId -> ONLY explicit owner is dialed.
    const connectExplicit = vi.fn().mockResolvedValue({
      ok: true,
      address: { kind: "remote", machineKey: "mk-owner", targetId: "t-owner", name: "Owner" },
    });
    const rExplicit = await connectOnlineUnconnectedMachinesForTarget(
      { laneId: "shared-lane", accountMachineKey: "mk-owner", repoOrigin: "github.com/org/repo" },
      {
        getConnectionSnapshot: async () => ({ connections: [] } as never),
        listCloudMachines: async () => ({
          state: "ok",
          machines: [
            { instanceId: "i1", machineKey: "mk-owner", state: "running", lane: { laneId: "shared-lane", laneName: "l", projectOrigin: "github.com/org/repo" } },
            { instanceId: "i2", machineKey: "mk-other", state: "running", lane: { laneId: "shared-lane", laneName: "l", projectOrigin: "github.com/org/other" } },
          ],
        } as never),
        listAccountMachines: async () => ({ state: "ok", machines: [] } as never),
        listSavedChats: async () => ({ chats: [], nextCursor: null } as never),
        connectMachine: connectExplicit,
      },
    );
    expect(rExplicit).toEqual({ kind: "connected", machineKeys: ["mk-owner"], targetIds: ["t-owner"] });
    expect(connectExplicit).toHaveBeenCalledTimes(1);

    // M9: Paginated saved-chat lookup reaches past page 10, and recovers saved-copy when live connect fails!
    const connectFailing = vi.fn().mockResolvedValue({ ok: false, reason: "unreachable", machineKey: "mk-flaky", message: "down" });
    let savedPageCall = 0;
    const listSavedPaged = vi.fn(async () => {
      savedPageCall += 1;
      if (savedPageCall < 11) {
        return { chats: [{ chatId: `other-${savedPageCall}`, machineKey: "mk-flaky", laneId: "l1" }], nextCursor: `page-${savedPageCall + 1}` };
      }
      return { chats: [{ chatId: "sess-page11", machineKey: "mk-flaky", laneId: "l2" }], nextCursor: null };
    });
    const rFallback = await connectOnlineUnconnectedMachinesForTarget(
      { sessionId: "sess-page11", accountMachineKey: "mk-flaky" },
      {
        getConnectionSnapshot: async () => ({ connections: [] } as never),
        listCloudMachines: async () => ({
          state: "ok",
          machines: [{ instanceId: "i3", machineKey: "mk-flaky", state: "running" }],
        } as never),
        listAccountMachines: async () => ({ state: "ok", machines: [] } as never),
        listSavedChats: listSavedPaged as never,
        connectMachine: connectFailing,
      },
    );
    expect(connectFailing).toHaveBeenCalledTimes(1);
    expect(listSavedPaged).toHaveBeenCalledTimes(11);
    expect(rFallback).toMatchObject({ kind: "saved-copy", sessionId: "sess-page11", laneId: "l2" });
    expect(rFallback.kind === "saved-copy" ? rFallback.savedRow?.chatId : null).toBe("sess-page11");

    // M10: Cold discovery uses `laneComputersOf` so an in-progress replacement box does not hijack the active lane.
    const connectMove = vi.fn().mockResolvedValue({
      ok: true,
      address: { kind: "remote", machineKey: "mk-old", targetId: "t-old", name: "Old" },
    });
    const rMove = await connectOnlineUnconnectedMachinesForTarget(
      { laneId: "moving-lane", repoOrigin: "github.com/org/repo" },
      {
        getConnectionSnapshot: async () => ({ connections: [] } as never),
        listCloudMachines: async () => ({
          state: "ok",
          machines: [
            { instanceId: "old-box", machineKey: "mk-old", state: "running", lane: { laneId: "moving-lane", laneName: "m", projectOrigin: "github.com/org/repo" } },
            { instanceId: "new-box", machineKey: "mk-new", state: "running", replacesInstanceId: "old-box", lane: { laneId: "moving-lane", laneName: "m", projectOrigin: "github.com/org/repo" } },
          ],
        } as never),
        listAccountMachines: async () => ({ state: "ok", machines: [] } as never),
        listSavedChats: async () => ({ chats: [], nextCursor: null } as never),
        connectMachine: connectMove,
        matchesRepo: (a, b) => a === b,
      },
    );
    expect(rMove).toEqual({ kind: "connected", machineKeys: ["mk-old"], targetIds: ["t-old"] });
    expect(connectMove).toHaveBeenCalledTimes(1);
  });

  it("never wakes a sleeping cloud machine and falls back to saved-copy when a saved chat matches", async () => {
    const connectMachine = vi.fn();

    const result = await connectOnlineUnconnectedMachinesForTarget(
      { sessionId: "sess-asleep", repoOrigin: "github.com/org/repo" },
      {
        getConnectionSnapshot: async () => ({ connections: [] } as never),
        listCloudMachines: async () => ({
          state: "ok",
          machines: [{ instanceId: "i2", machineKey: "mk-asleep", state: "stopped" }],
        } as never),
        listAccountMachines: async () => ({ state: "ok", machines: [] } as never),
        listSavedChats: async () => ({
          chats: [{ chatId: "sess-asleep", machineKey: "mk-asleep", laneId: "lane-9" }],
        } as never),
        connectMachine,
      },
    );

    expect(connectMachine).not.toHaveBeenCalled();
    expect(result).toMatchObject({ kind: "saved-copy", sessionId: "sess-asleep", laneId: "lane-9" });
    expect(result.kind === "saved-copy" ? result.savedRow?.chatId : null).toBe("sess-asleep");
  });

  it("checks saved-copy for a sleeping cloud machine even when accountMachineKey is explicit", async () => {
    const connectMachine = vi.fn();
    const listSavedChats = vi.fn().mockResolvedValue({
      chats: [{ chatId: "sess-explicit-asleep", machineKey: "mk-asleep", laneId: "lane-11" }],
    });

    const result = await connectOnlineUnconnectedMachinesForTarget(
      { sessionId: "sess-explicit-asleep", accountMachineKey: "mk-asleep" },
      {
        getConnectionSnapshot: async () => ({ connections: [] } as never),
        listCloudMachines: async () => ({
          state: "ok",
          machines: [{ instanceId: "i2", machineKey: "mk-asleep", state: "stopped" }],
        } as never),
        listAccountMachines: async () => ({ state: "ok", machines: [] } as never),
        listSavedChats,
        connectMachine,
      },
    );

    expect(connectMachine).not.toHaveBeenCalled();
    expect(listSavedChats).toHaveBeenCalledWith({ machineKey: "mk-asleep", limit: 500 });
    expect(result).toMatchObject({ kind: "saved-copy", sessionId: "sess-explicit-asleep", laneId: "lane-11" });
    expect(result.kind === "saved-copy" ? result.savedRow?.chatId : null).toBe("sess-explicit-asleep");
  });

  it("skips connect when the target machine is already connected", async () => {
    const connectMachine = vi.fn();

    const result = await connectOnlineUnconnectedMachinesForTarget(
      { sessionId: "sess-2", accountMachineKey: "mk-already" },
      {
        getConnectionSnapshot: async () => ({
          connections: [{ state: "connected", target: { id: "t-already", pairedMachine: { machineKey: "mk-already" } } }],
        } as never),
        listCloudMachines: async () => ({ state: "ok", machines: [] } as never),
        listAccountMachines: async () => ({ state: "ok", machines: [] } as never),
        listSavedChats: async () => ({ chats: [] } as never),
        connectMachine,
      },
    );

    expect(connectMachine).not.toHaveBeenCalled();
    // M8: When explicit owner is already connected under a distinct targetId, surface that
    // targetId so the caller checks that exact live connection before saved-copy fallback.
    expect(result).toEqual({ kind: "connected", machineKeys: ["mk-already"], targetIds: ["t-already"] });
  });
});

describe("Bug B10: chat link routing accepts ~/ harness artifacts while rejecting other ~/ paths", () => {
  it("lets allowlisted ~/ harness artifact paths through looksLikeWorkspacePath and inlineCodeWorkspacePath", () => {
    expect(looksLikeWorkspacePath("~/.claude/plans/plan.md")).toBe(true);
    expect(inlineCodeWorkspacePath("~/.claude/plans/plan.md")?.path).toBe("~/.claude/plans/plan.md");
    expect(inlineCodeWorkspacePath("~/.gemini/antigravity-cli/brain/conv-1/plan.md")?.path).toBe(
      "~/.gemini/antigravity-cli/brain/conv-1/plan.md",
    );

    // Other ~/ paths stay rejected.
    expect(looksLikeWorkspacePath("~/.ssh/id_rsa")).toBe(false);
    expect(inlineCodeWorkspacePath("~/.ssh/id_rsa")).toBeNull();
    expect(inlineCodeWorkspacePath("~/.gemini/antigravity-cli/brain/conv-1/.system_generated/a.md")).toBeNull();
  });
});

describe("Cloud open UX: cut-short suppression while awaiting live history & 0 ms allowedMachineIds miss", () => {
  it("suppresses false 'stopped' cut-short banner while awake cloud chat awaits live history, while keeping 'slept' immediate", () => {
    const base = {
      hasSession: true,
      renderedMatchesSelected: true,
      subagentView: false,
      turnActive: false,
      usageLimitLive: false,
      cloudBackgroundWorking: false,
      sendStarting: false,
      launchStartingFirstTurn: false,
      cloudWaking: false,
      cloudQueueWait: false,
      awaitingInput: false,
      closingInput: false,
      computerGone: false,
      chatCold: false,
      detachedFromTail: false,
      cloudConversationPending: false,
      sending: false,
      optimisticOutgoing: false,
      isCloudChat: true,
      events: [
        { sessionId: "c1", timestamp: "2026-12-23T00:00:00.000Z", event: { type: "user_message" as const, text: "hi", turnId: "t1" } },
        { sessionId: "c1", timestamp: "2026-12-23T00:00:01.000Z", event: { type: "reasoning" as const, text: "thinking...", turnId: "t1" } },
      ],
    };

    // Awake + stale cache ahead of live openBundle -> suppress false "stopped".
    expect(resolveCloudTurnCutShort({ ...base, computerResting: false, awaitingLiveHistory: true })).toBeNull();
    // Once live history settles and confirms an interrupted turn -> show "stopped".
    expect(resolveCloudTurnCutShort({ ...base, computerResting: false, awaitingLiveHistory: false })).toBe("stopped");
    // Resting cloud computer -> show "slept" immediately even without live history.
    expect(resolveCloudTurnCutShort({ ...base, computerResting: true, awaitingLiveHistory: true })).toBe("slept");
  });

  it("returns null immediately from findOnOtherMachines when allowedMachineIds is not among online connections", async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      ade: {
        remoteRuntime: {
          getConnectionSnapshot: vi.fn(async () => ({
            connections: [
              { state: "connected", target: { id: "t-unrelated", pairedMachine: { machineKey: "mk-unrelated" } } },
            ],
          })),
        },
      },
    };
    try {
      const other: OtherMachines = {
        machineIdForLane: () => null,
        hasSession: () => false,
        hasLiveSession: () => false,
        isActiveMachine: () => false,
      };
      const onWaitChange = vi.fn();
      const hit = await findOnOtherMachines(
        () => other,
        () => null,
        onWaitChange,
        { allowedMachineIds: ["mk-cloud-target"] },
      );
      expect(hit).toBeNull();
      // Never enters the 3 s wait because the explicit target machine is not online yet.
      expect(onWaitChange).not.toHaveBeenCalled();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});

it("bounds routed not_cloud retries for a CLI with no chat events", () => {
  const turn = { turnId: "turn", submittedAt: 1000, active: true, origin: "cloud" as const };
  expect(retryRoutedNotCloud(3, [], null, 2000)).toBe(true);
  expect(retryRoutedNotCloud(4, [], null, 2000)).toBe(false);
  expect(retryRoutedNotCloud(4, [], turn, 2000)).toBe(true);
  expect(retryRoutedNotCloud(4, [], { ...turn, endedAt: 1500 }, 2000)).toBe(false);
  expect(retryRoutedNotCloud(4, [], turn, 1000 + 15 * 60_000)).toBe(false);
  expect(retryRoutedNotCloud(4, [], undefined, 2000)).toBe(true);
});
