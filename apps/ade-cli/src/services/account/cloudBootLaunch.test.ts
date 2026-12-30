import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { materializePrimaryPaths } from "../../../../desktop/src/main/services/projects/cloudPartialClone";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudApiError, type CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import { createChatLaunchService } from "../../../../desktop/src/main/services/chat/chatLaunchService";
import type { CloudLaunchStagesUpdate } from "../../../../account-directory/src/cloud/contract";
import { codedError, DAEX_COMPUTER_NOT_REGISTERED_CODE, DAEX_CREDENTIAL_REFUSED_CODE } from "../../../../desktop/src/shared/codedError";
import type { ChatLaunchEvent } from "../../../../desktop/src/shared/types";
import { createDefaultLeadConfig } from "../../../../desktop/src/shared/lead";
import { childWakeToken, configureExternalChatStore, externalChatContext } from "../../../../desktop/src/main/services/chat/externalChats";
import { resolveMachineAdeLayout } from "../projects/machineLayout";
import { ProjectRegistry } from "../projects/projectRegistry";
import { runCloudBootLaunch, takeCloudLaunch, type CloudBootLaunchDeps } from "./cloudBootLaunch";
import { createProviderReady } from "./cloudLaunchSignInWait";

const logger = { info: () => {}, warn: () => {} };
const signedInAccount = {
  isSignedIn: () => true,
  startDeviceLogin: async () => { throw new Error("already signed in"); },
  pollDeviceLogin: async () => { throw new Error("already signed in"); },
};
const LAUNCH = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";

/**
 * A server copy's fork gets its launch in a one-time file (it can't be given
 * env), and may carry its original's spent env launch. Each call is one brain
 * start; the entrypoint hands every start the same env again.
 */
describe("takeCloudLaunch: a server copy's join file", () => {
  const SPENT = "7f6e5d4c-3b2a-4190-8f7e-6d5c4b3a2910";
  const NEWER = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f";
  let adeDir: string;
  const joinFile = () => path.join(adeDir, "cloud", "launch-join.json");
  const spentEnv = (): NodeJS.ProcessEnv => ({ ADE_LAUNCH_ID: SPENT, ADE_LAUNCH_JOIN: "spent-code", PATH: "/usr/bin" });
  const hand = (body: string) => {
    fs.mkdirSync(path.dirname(joinFile()), { recursive: true });
    fs.writeFileSync(joinFile(), body, { mode: 0o600 });
  };

  beforeEach(() => {
    adeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-join-file-"));
  });
  afterEach(() => fs.rmSync(adeDir, { recursive: true, force: true }));

  it("reads the file once and deletes it; it wins over the copied env, whose launch every later start leaves alone", async () => {
    hand(JSON.stringify({ launchId: LAUNCH.toUpperCase(), join: "copy-code" }));
    const env = spentEnv();

    expect(takeCloudLaunch(adeDir, logger, env)).toEqual({ launchId: LAUNCH, joinCode: "copy-code" });
    expect(fs.existsSync(joinFile())).toBe(false);
    expect(env).toEqual({ PATH: "/usr/bin" });

    // The restarts after: the same spent env, no file.
    expect(takeCloudLaunch(adeDir, logger, spentEnv())).toBeNull();
    expect(takeCloudLaunch(adeDir, logger, spentEnv())).toBeNull();
    // A launch the env names anew is still taken.
    expect(takeCloudLaunch(adeDir, logger, { ADE_LAUNCH_ID: NEWER, ADE_LAUNCH_JOIN: "newer-code" })).toEqual({ launchId: NEWER, joinCode: "newer-code" });
  });

  it.each<[string, Record<string, string>, string | null, { launchId: string; joinCode: null } | null]>([
    ["on the same computer, before its launch ended, goes on with it, with no code", { ADE_HOST_INSTANCE_ID: "cloud:copy1" }, null, { launchId: LAUNCH, joinCode: null }],
    ["ended with a queued prompt, continues delivery", { ADE_HOST_INSTANCE_ID: "cloud:copy1" }, "owed", { launchId: LAUNCH, joinCode: null }],
    ["once its launch ended, takes none", { ADE_HOST_INSTANCE_ID: "cloud:copy1" }, "ended", null],
    ["on a copy of this computer, takes none", { ADE_HOST_INSTANCE_ID: "cloud:copy2" }, null, null],
    ["on a host that names no computer, takes none", {}, null, null],
  ])("a restart after the file was read, %s", async (_label, laterEnv, bootPhase, expected) => {
    hand(JSON.stringify({ launchId: LAUNCH, join: "copy-code" }));
    expect(takeCloudLaunch(adeDir, logger, { ...spentEnv(), ADE_HOST_INSTANCE_ID: "cloud:copy1" })).toEqual({ launchId: LAUNCH, joinCode: "copy-code" });
    if (bootPhase) fs.writeFileSync(path.join(adeDir, "cloud", "boot-launch.json"), JSON.stringify({
      launchId: LAUNCH, phase: "ended", messagesOwed: bootPhase === "owed" ? { sessionId: "cli", kind: "cli" } : undefined,
    }));

    expect(takeCloudLaunch(adeDir, logger, { ...spentEnv(), ...laterEnv })).toEqual(expected);
    // Never the code: only the launch is kept.
    const kept = fs.readdirSync(path.join(adeDir, "cloud")).map((name) => fs.readFileSync(path.join(adeDir, "cloud", name), "utf8")).join("\n");
    expect(kept).not.toContain("copy-code");
  });

  it("a sign-in again leaves the computer's own launch as a plain restart does, now and at every later start", () => {
    const env = { ...spentEnv(), ADE_HOST_INSTANCE_ID: "cloud:own1" };
    const own = { launchId: SPENT, joinCode: "spent-code" };
    expect(takeCloudLaunch(adeDir, logger, { ...env })).toEqual(own);
    hand(JSON.stringify({ launchId: LAUNCH, join: "sign-in-code", signInOf: "user_1" }));
    expect(takeCloudLaunch(adeDir, logger, { ...env })).toEqual({ launchId: LAUNCH, joinCode: "sign-in-code", signInOf: "user_1", ownLaunch: own });
    expect(takeCloudLaunch(adeDir, logger, { ...env })).toEqual(own);
    expect(fs.readdirSync(path.join(adeDir, "cloud"))).toEqual([]);
  });

  it.each([
    ["no file", null],
    ["a damaged file", "{\"launchId\": \"not-a-launch\", \"join\""],
  ])("with %s the env's launch is taken, and the file is gone", async (_label, body) => {
    if (body != null) hand(body);
    expect(takeCloudLaunch(adeDir, logger, spentEnv())).toEqual({ launchId: SPENT, joinCode: "spent-code" });
    expect(fs.existsSync(joinFile())).toBe(false);
  });
});

/**
 * A `machine` launch (a move's new computer, a new one from the phone): the
 * brain signs in and reports the launch done, with nothing else to set up.
 * The boot's state file is real, so a "restart" is a second run that reads it.
 */
describe("runCloudBootLaunch: a machine launch", () => {
  let dir: string;
  let stateFile: string;
  let reports: CloudLaunchStagesUpdate[];
  let reportFails: number;
  let launchState: string;
  let setUps: number;
  let launchKind: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-boot-launch-"));
    stateFile = path.join(dir, "cloud-launch.json");
    reports = [];
    reportFails = 0;
    launchState = "joined";
    setUps = 0;
    launchKind = "machine";
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const api = {
    launchStatus: async () => ({ launchId: LAUNCH, kind: launchKind, state: launchState, request: null, stages: [] }),
    reportLaunchStages: async (_launchId: string, update: CloudLaunchStagesUpdate) => {
      if (reportFails > 0) {
        reportFails -= 1;
        throw new CloudApiError("ADE Cloud is busy.", "unavailable", 503);
      }
      reports.push(update);
      return {};
    },
  } as unknown as CloudApiClient;

  const boot = (overrides: Partial<CloudBootLaunchDeps> = {}) => runCloudBootLaunch({
    launchId: LAUNCH, joinCode: null, instanceId: "madenew12345", stateFile, logger, api: () => api,
    account: signedInAccount,
    approveHeadless: null,
    setUpProject: async () => {
      setUps += 1;
      throw new Error("a machine launch has no project");
    },
    launches: async () => { throw new Error("a machine launch starts no chat"); },
    sleep: async () => {}, ...overrides,
  } satisfies CloudBootLaunchDeps);

  it("reports an owed CLI batch after sign-in outlasts the boot retries", async () => {
    const owed = { sessionId: "cli", kind: "cli" };
    fs.writeFileSync(stateFile, JSON.stringify({ launchId: LAUNCH, phase: "ended", projectId: "p", messagesOwed: owed }));
    let settled: ((submitted: boolean) => void) | undefined;
    const delivered: [string, string][] = [];
    let ready = false;
    await boot({
      api: () => ({
        launchMessages: async () => ({ messages: [{ seq: 2, state: "queued", messageId: "two", text: "next" }] }),
        claimLaunchMessage: async () => {},
        reportLaunchMessage: async (_: string, id: string, update: { state: string }) => delivered.push([id, update.state]),
      }) as unknown as CloudApiClient,
      typeIntoCli: async (_, __, message) => {
        expect(ready).toBe(false);
        settled ??= message.onSignInSettled;
        return "held_for_sign_in";
      },
    });
    expect(delivered).toEqual([]);
    expect(JSON.parse(fs.readFileSync(stateFile, "utf8")).messagesOwed).toEqual(owed);
    ready = true;
    await settled!(true);
    expect(delivered).toEqual([["two", "delivered"]]);
    expect(JSON.parse(fs.readFileSync(stateFile, "utf8")).messagesOwed).toBeUndefined();
  });

  const doneReport = { state: "done", stages: [expect.objectContaining({ id: "computer", status: "done" }), expect.objectContaining({ id: "join", status: "done" })] };

  // A scout's own computer has no lane either: left joining, the minute cron would fail the launch and delete it.
  it.each(["machine", "bot"])("signed in, a %s launch reports done with nothing set up, and a restart sends nothing again", async (kind) => {
    launchKind = kind;
    await boot();
    expect(reports).toEqual([doneReport]);
    expect(setUps).toBe(0);

    launchState = "done";
    await boot();
    expect(reports).toHaveLength(1);
  });

  it("a done report that never landed is sent by the next boot", async () => {
    // Every try of this boot fails; the server is back for the next one.
    reportFails = 4;
    await boot();
    expect(reports).toEqual([]);

    await boot();
    expect(reports).toEqual([doneReport]);
    await boot();
    expect(reports).toHaveLength(1);
  });

  it("a launch the server already cancelled gets no report", async () => {
    launchState = "cancelled";
    await boot();
    expect(reports).toEqual([]);
    expect(setUps).toBe(0);
  });
});

/**
 * The phone's start of a chat on a new computer: the server keeps the phone's
 * own launch args (`launch.chat.create`, here as the iPhone app sends them) and
 * the word (`chat.permissions`); the computer builds the chat's create from
 * them. Each provider's own pick must reach the chat it starts.
 */
describe("runCloudBootLaunch: a chat started from the phone", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-boot-chat-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it.each(["codex", "claude"])("recognizes the %s environment key without a saved login", async provider => {
    const key = provider === "codex" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
    const ready = createProviderReady(async () => [], {
      HOME: dir, ADE_HOME: path.join(dir, ".ade"), CODEX_HOME: path.join(dir, ".codex"), [key]: "test-key",
    });
    expect(await ready(provider, { instanceId: provider })).toBe("ready");
  });

  it.each([
    { name: "Claude full access", provider: "claude", modelId: "anthropic/claude-sonnet-5", permissions: "full-auto", create: { interactionMode: "default", claudePermissionMode: "bypassPermissions" } },
    { name: "Codex full access", provider: "codex", modelId: "openai/gpt-5.5", permissions: "full-auto", create: { codexConfigSource: "flags", codexSandbox: "danger-full-access", codexApprovalPolicy: "never" } },
    { name: "Droid AGI", provider: "droid", modelId: "droid/claude-fable-5-1", permissions: "full-auto", create: { droidPermissionMode: "agi" } },
    { name: "Muse read-only", provider: "muse", modelId: "muse/muse-1", permissions: "plan", create: { interactionMode: "default", musePermissionMode: "denyUnmatched" } },
    { name: "Copilot Assisted with its tiers", provider: "copilot", modelId: "github-copilot/auto", permissions: "default", create: { copilotPermissionMode: "assisted", copilotContextTier: "long_context", copilotAutoTier: "high" } },
    { name: "Qwen edit", provider: "qwen", modelId: "qwen/qwen3-coder", permissions: "edit", create: { opencodePermissionMode: "edit" } },
    { name: "Devin Ask", provider: "devin", modelId: "devin/devin", permissions: "plan", create: { devinPermissionMode: "ask", opencodePermissionMode: "plan" } },
    // An older app built the word from `permissionMode` alone and sent "default"
    // for a pick made in the provider's own fields: that word must not turn the
    // chat's full access into asking.
    { name: "Claude full access with an older app's word", provider: "claude", modelId: "anthropic/claude-sonnet-5", permissions: "default", create: { interactionMode: "default", claudePermissionMode: "bypassPermissions" } },
    // An interaction mode alone names no access: the server's "default" stays, so Copilot still asks.
    { name: "Copilot with only an interaction mode", provider: "copilot", modelId: "github-copilot/auto", permissions: "default", create: { interactionMode: "default" }, keepsWord: true },
    // Another provider's access field names nothing for this one: Claude keeps the server's ask.
    { name: "Claude with only Codex's sandbox", provider: "claude", modelId: "anthropic/claude-sonnet-5", permissions: "default", create: { codexSandbox: "danger-full-access" }, keepsWord: true },
  ])("$name reaches the chat's create", async ({ provider, modelId, permissions, create, keepsWord }) => {
    const request = {
      launchId: LAUNCH,
      kind: "chat",
      sizeId: "small",
      project: { origin: "github.com/acme/app" },
      lane: { id: "lane-cloud-1", name: "Fix it", autoName: true },
      chat: { provider, modelId, permissions, prompt: "Fix it", messageId: "msg_0123456789abcdef01234567" },
      launch: { kind: "chat", chat: { create: { ...create }, message: { text: "" } } },
    };
    const started: Array<Record<string, any>> = [];
    const api = {
      launchStatus: async () => ({ launchId: LAUNCH, kind: "chat", state: "joined", request, stages: [] }),
      reportLaunchStages: async () => ({}),
    } as unknown as CloudApiClient;

    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "chatnew12345",
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => api,
      account: signedInAccount,
      approveHeadless: null,
      setUpProject: async () => ({ projectId: "project-1", rootPath: dir }),
      // This brain's launch pipeline, which hands `chat.create` to the chat service.
      launches: async () => ({
        start: async (args) => {
          started.push(args as Record<string, any>);
          return {} as never;
        },
        get: async () => null,
        subscribe: () => () => {},
      }),
      sleep: async () => {},
    } satisfies CloudBootLaunchDeps);

    expect(started).toHaveLength(1);
    // The word is the pick, except the fallback "default" beside the provider's own fields.
    const word = permissions === "default" && !keepsWord ? {} : { permissionMode: permissions };
    // A preference edited while this computer was starting cannot opt
    // the already submitted message into key billing.
    const billing = ["claude", "codex", "antigravity"].includes(provider) ? { disableAutomaticApiKey: true } : {};
    expect(started[0]!.chat.create).toEqual({ provider, model: modelId, modelId, ...word, ...create, ...billing });
  });

  // The computer can stay the person's own: an agent that starts there works on their plan.
  it.each([
    { name: "cancelled while the project was copied", last: "cancelled", starts: 0 },
    { name: "whose last status can't be read", last: null, starts: 1 },
  ])("a launch $name starts its agent $starts times", async ({ last, starts }) => {
    const request = { launchId: LAUNCH, kind: "lane", sizeId: "small", project: { origin: "github.com/acme/app" }, lane: { id: "lane-cloud-1", name: "Fix it" } };
    let copied = false;
    let started = 0;
    const api = {
      launchStatus: async () => {
        if (copied && !last) throw new CloudApiError("DAEX Cloud is busy.", "unavailable", 503);
        return { launchId: LAUNCH, kind: "lane", state: copied ? last : "joined", request, stages: [] };
      },
      reportLaunchStages: async () => ({}),
    } as unknown as CloudApiClient;
    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "chatnew12345",
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => api,
      account: signedInAccount,
      approveHeadless: null,
      setUpProject: async () => {
        copied = true;
        return { projectId: "project-1", rootPath: dir };
      },
      launches: async () => ({
        start: async () => {
          started += 1;
          return {} as never;
        },
        get: async () => null,
        subscribe: () => () => {},
      }),
      sleep: async () => {},
    } satisfies CloudBootLaunchDeps);
    expect(started).toBe(starts);
  });

  it("a launch with no app args takes the server's word", async () => {
    const request = {
      launchId: LAUNCH,
      kind: "chat",
      sizeId: "small",
      project: { origin: "github.com/acme/app" },
      lane: { id: "lane-cloud-1", name: "Fix it", autoName: true },
      chat: { provider: "claude", modelId: "anthropic/claude-sonnet-5", permissions: "full-auto", prompt: "Fix it", messageId: "msg_0123456789abcdef01234567" },
    };
    const started: Array<Record<string, any>> = [];
    const api = {
      launchStatus: async () => ({ launchId: LAUNCH, kind: "chat", state: "joined", request, stages: [] }),
      reportLaunchStages: async () => ({}),
    } as unknown as CloudApiClient;

    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "chatnew12345",
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => api,
      account: signedInAccount,
      approveHeadless: null,
      setUpProject: async () => ({ projectId: "project-1", rootPath: dir }),
      launches: async () => ({
        start: async (args) => {
          started.push(args as Record<string, any>);
          return {} as never;
        },
        get: async () => null,
        subscribe: () => () => {},
      }),
      sleep: async () => {},
    } satisfies CloudBootLaunchDeps);

    expect(started[0]!.chat.create).toMatchObject({ provider: "claude", permissionMode: "full-auto" });
  });

  it.each(["chat", "cli"])("a granted %s knows its external parent and wake token before it starts", async (kind) => {
    const request = {
      launchId: LAUNCH,
      kind: "chat",
      sizeId: "small",
      project: { origin: "github.com/acme/app" },
      lane: { id: "lane-cloud-1", name: "Fix it", autoName: true },
      chat: { provider: "claude", modelId: "anthropic/claude-sonnet-5", permissions: "full-auto", prompt: "Fix it", messageId: "msg_0123456789abcdef01234567" },
      launch: {
        kind: "chat",
        chat: { create: { provider: "claude", orchestrationParentSessionId: "a-chat-here", spawnKind: "subagent" }, message: { text: "" } },
        parentGrant: {
          parentSessionId: "remote:device-a:lead-1",
          machineKey: "key-a",
          machineName: "MacBook",
          permissionLevel: "auto-edit",
          wakeToken: "token-token-token-token-1234",
          spawnKind: "subagent",
          childReportMode: "on_milestone",
        },
      },
    };
    const { chat, ...base } = request;
    const granted = kind === "cli" ? {
      ...base, kind: "lane", cli: chat,
      launch: { kind, cli: { orchestrationParentSessionId: "forged", spawnKind: "peer" }, parentGrant: request.launch.parentGrant },
    } : request;
    configureExternalChatStore(path.join(dir, "external-chats.json"));
    const started: Array<Record<string, any>> = [];
    const known: unknown[] = [];
    const api = {
      launchStatus: async () => ({ launchId: LAUNCH, kind: granted.kind, state: "joined", request: granted, stages: [] }),
      reportLaunchStages: async () => ({}),
    } as unknown as CloudApiClient;

    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "chatnew12345",
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => api,
      account: signedInAccount,
      approveHeadless: null,
      setUpProject: async () => ({ projectId: "project-1", rootPath: dir }),
      launches: async () => ({
        start: async (args) => {
          started.push(args as Record<string, any>);
          known.push(childWakeToken(LAUNCH), externalChatContext("remote:device-a:lead-1")?.machineKey, externalChatContext("remote:device-a:lead-1")?.permissionLevel, externalChatContext("remote:device-a:lead-1")?.childReportMode);
          return {} as never;
        },
        get: async () => null,
        subscribe: () => () => {},
      }),
      sleep: async () => {},
    } satisfies CloudBootLaunchDeps);

    configureExternalChatStore(null);

    // The parent as the grant names it, never one the launch's own args claim.
    expect(kind === "cli" ? started[0]!.cli : started[0]!.chat.create).toMatchObject({
      orchestrationParentSessionId: "remote:device-a:lead-1", spawnKind: "subagent", childReportMode: "on_milestone",
    });
    expect(known).toEqual(["token-token-token-token-1234", "key-a", "auto-edit", "on_milestone"]);
  });

  it("keeps a person's chat.create.lead in cloudBootLaunch, holds an agent's to a plain one and drops any other", async () => {
    const leadConfig = createDefaultLeadConfig({ seed: "boot-lead-authz" });
    const runWith = async (
      madeBy: Record<string, unknown> | undefined,
      options: { withGrant?: boolean; createdBy?: unknown; omitRequestChat?: boolean; topLevelLead?: boolean } = {},
    ): Promise<Record<string, any>> => {
      const subDir = fs.mkdtempSync(path.join(dir, "lead-authz-"));
      const request = {
        launchId: LAUNCH,
        kind: options.omitRequestChat ? "lane" : "chat",
        sizeId: "small",
        project: { origin: "github.com/acme/app" },
        lane: { id: "lane-cloud-1", name: "Fix it", autoName: true },
        ...(options.omitRequestChat
          ? {}
          : { chat: { provider: "claude", modelId: "anthropic/claude-sonnet-5", permissions: "full-auto", prompt: "Fix it", messageId: "msg_0123456789abcdef01234567" } }),
        ...(madeBy ? { madeBy } : {}),
        launch: {
          kind: options.omitRequestChat ? "lane" : "chat",
          ...(options.createdBy !== undefined ? { createdBy: options.createdBy } : {}),
          ...(options.topLevelLead ? { lead: leadConfig } : {}),
          chat: { create: { provider: "claude", lead: leadConfig }, message: { text: "" } },
          ...(options.withGrant
            ? {
                parentGrant: {
                  parentSessionId: "remote:device-a:lead-1",
                  machineKey: "key-a",
                  machineName: "MacBook",
                  permissionLevel: "auto-edit",
                  wakeToken: "token-token-token-token-1234",
                  spawnKind: "subagent",
                },
              }
            : {}),
        },
      };
      const started: Array<Record<string, any>> = [];
      const api = {
        launchStatus: async () => ({ launchId: LAUNCH, kind: request.kind, state: "joined", request, stages: [] }),
        reportLaunchStages: async () => ({}),
      } as unknown as CloudApiClient;
      await runCloudBootLaunch({
        launchId: LAUNCH,
        joinCode: null,
        instanceId: "chatlead12345",
        stateFile: path.join(subDir, "cloud-launch.json"),
        logger,
        api: () => api,
        account: signedInAccount,
        approveHeadless: null,
        setUpProject: async () => ({ projectId: "project-1", rootPath: subDir }),
        launches: async () => ({
          start: async (args) => {
            started.push(args as Record<string, any>);
            return {} as never;
          },
          get: async () => null,
          subscribe: () => () => {},
        }),
        sleep: async () => {},
      } satisfies CloudBootLaunchDeps);
      return started[0]!;
    };

    // An agent's Lead: no avatar drawing is owed to it.
    const plainLead = { v: 1, avatar: { autoUpgradedAt: expect.any(String) } };
    configureExternalChatStore(path.join(dir, "external-chats-lead.json"));
    try {
      expect((await runWith({ kind: "person" })).chat.create.lead).toMatchObject({ v: 1 });
      expect((await runWith({ kind: "person" }, { createdBy: { kind: "person" } })).chat.create.lead).toMatchObject({ v: 1 });
      expect((await runWith({ kind: "person" }, { createdBy: { kind: "agent", chatSessionId: "c1" } })).chat.create.lead).toMatchObject(plainLead);
      expect((await runWith({ kind: "person" }, { createdBy: { kind: "cli" } })).chat.create.lead).toMatchObject(plainLead);
      expect((await runWith({ kind: "agent", agent: "chat", chatSessionId: "scout-1" })).chat.create.lead).toMatchObject(plainLead);
      expect((await runWith({ kind: "person" }, { createdBy: { kind: "automation" } })).chat.create.lead).toBeUndefined();
      expect((await runWith({ kind: "automation", ruleId: "rule-1" })).chat.create.lead).toBeUndefined();
      const automated = (await runWith({ kind: "agent", agent: "automation", chatSessionId: "c1" })).chat.create;
      expect(automated.lead).toBeUndefined();
      expect(automated.inheritedUnattended).toBe(true);
      expect(automated).toMatchObject({ runtimeActor: { kind: "agent", chatSessionId: null }, noParent: true });
      expect((await runWith(undefined)).chat.create.lead).toBeUndefined();
      expect((await runWith({ kind: "person" }, { withGrant: true })).chat.create.lead).toMatchObject(plainLead);
      const laneOnlyNonPerson = await runWith({ kind: "agent", agent: "chat", chatSessionId: "scout-1" }, { omitRequestChat: true, topLevelLead: true });
      expect(laneOnlyNonPerson.lead).toBeUndefined();
      expect(laneOnlyNonPerson.chat?.create?.lead).toBeUndefined();
    } finally {
      configureExternalChatStore(null);
    }
  });

  it("saves launch attachments with clean basenames and preserves user_prompt intent (direct and via appArgs fallback)", async () => {
    const pastedBody = new TextEncoder().encode("full pasted prompt body");
    const noteBody = new TextEncoder().encode("plain file body");
    const request = {
      launchId: LAUNCH,
      kind: "chat",
      sizeId: "small",
      project: { origin: "github.com/acme/app" },
      lane: { id: "lane-cloud-1", name: "Swarm launch", autoName: true },
      chat: {
        provider: "antigravity",
        modelId: "antigravity/gemini-4-neon",
        permissions: "full-auto",
        prompt: "/swarm [File #1: pasted-1797702080649.txt] [File #2: notes.txt]",
        messageId: "msg_0123456789abcdef01234567",
        attachments: [
          // Simulates an older server that stripped `intent` from `chat.attachments`,
          // relying on `request.launch.cloudFileIntents` fallback.
          { fileId: "f0-2b3c4d5e", name: "pasted-1797702080649.txt", contentType: "text/plain", sizeBytes: pastedBody.byteLength },
          { fileId: "f1-2b3c4d5e", name: "notes.txt", contentType: "text/plain", sizeBytes: noteBody.byteLength },
          // Direct `intent: "user_prompt"` preserved by an updated server.
          { fileId: "f2-2b3c4d5e", name: "pasted-1797702080650.txt", contentType: "text/plain", sizeBytes: pastedBody.byteLength, intent: "user_prompt" as const },
        ],
      },
      launch: {
        kind: "chat",
        cloudFileIntents: ["user_prompt", null],
        chat: { create: {}, message: { text: "" } },
      },
    };
    const started: Array<Record<string, any>> = [];
    const api = {
      launchStatus: async () => ({ launchId: LAUNCH, kind: "chat", state: "joined", request, stages: [] }),
      reportLaunchStages: async () => ({}),
      readLaunchFile: async (_launchId: string, fileId: string) => (
        fileId === "f1-2b3c4d5e" ? noteBody.buffer.slice(noteBody.byteOffset, noteBody.byteOffset + noteBody.byteLength) : pastedBody.buffer.slice(pastedBody.byteOffset, pastedBody.byteOffset + pastedBody.byteLength)
      ),
    } as unknown as CloudApiClient;

    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "chatattach123",
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => api,
      account: signedInAccount,
      approveHeadless: null,
      setUpProject: async () => ({ projectId: "project-1", rootPath: dir }),
      launches: async () => ({
        start: async (args) => {
          started.push(args as Record<string, any>);
          return {} as never;
        },
        get: async () => null,
        subscribe: () => () => {},
      }),
      sleep: async () => {},
    } satisfies CloudBootLaunchDeps);

    expect(started).toHaveLength(1);
    const saved = started[0]!.chat.message.attachments as Array<{ path: string; type: string; intent?: string }>;
    expect(saved).toHaveLength(3);
    expect(path.basename(saved[0]!.path)).toBe("pasted-1797702080649.txt");
    expect(saved[0]!.intent).toBe("user_prompt");
    expect(fs.readFileSync(saved[0]!.path, "utf8")).toBe("full pasted prompt body");

    expect(path.basename(saved[1]!.path)).toBe("notes.txt");
    expect(saved[1]!.intent).toBeUndefined();
    expect(fs.readFileSync(saved[1]!.path, "utf8")).toBe("plain file body");

    expect(path.basename(saved[2]!.path)).toBe("pasted-1797702080650.txt");
    expect(saved[2]!.intent).toBe("user_prompt");
  });

  it("sanitizes Windows-invalid characters, trailing dots/spaces, and reserved device names in cloud attachment basenames", async () => {
    const body = new TextEncoder().encode("safe body");
    const request = {
      launchId: LAUNCH,
      kind: "chat",
      sizeId: "small",
      project: { origin: "github.com/acme/app" },
      lane: { id: "lane-cloud-win", name: "Win filenames", autoName: true },
      chat: {
        provider: "claude",
        modelId: "anthropic/claude-sonnet-5",
        permissions: "full-auto",
        prompt: "Inspect files",
        messageId: "msg_0123456789abcdef01234567",
        attachments: [
          { fileId: "f-con", name: "CON", contentType: "text/plain", sizeBytes: body.byteLength },
          { fileId: "f-nul", name: "nul.txt", contentType: "text/plain", sizeBytes: body.byteLength },
          { fileId: "f-chars", name: "report:2026*draft?.txt...", contentType: "text/plain", sizeBytes: body.byteLength },
          { fileId: "f-blank", name: "   ", contentType: "text/plain", sizeBytes: body.byteLength },
          { fileId: "f-ok", name: "console.log", contentType: "text/plain", sizeBytes: body.byteLength },
        ],
      },
      launch: { kind: "chat", chat: { create: {}, message: { text: "" } } },
    };
    const started: Array<Record<string, any>> = [];
    const api = {
      launchStatus: async () => ({ launchId: LAUNCH, kind: "chat", state: "joined", request, stages: [] }),
      reportLaunchStages: async () => ({}),
      readLaunchFile: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    } as unknown as CloudApiClient;

    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "chatwin12345",
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => api,
      account: signedInAccount,
      approveHeadless: null,
      setUpProject: async () => ({ projectId: "project-1", rootPath: dir }),
      launches: async () => ({
        start: async (args) => {
          started.push(args as Record<string, any>);
          return {} as never;
        },
        get: async () => null,
        subscribe: () => () => {},
      }),
      sleep: async () => {},
    } satisfies CloudBootLaunchDeps);

    const saved = started[0]!.chat.message.attachments as Array<{ path: string }>;
    expect(saved.map((item) => path.basename(item.path))).toEqual([
      "_CON",
      "_nul.txt",
      "report_2026_draft_.txt",
      "file",
      "console.log",
    ]);
  });
});

/**
 * A partial clone brings the default branch alone. Only a lane that starts
 * from that branch, right after this boot cloned it, skips the launch's fetch;
 * a lane on an existing branch gets that branch fetched before the lane is
 * made (a kept lane on a new computer would otherwise not find it).
 */
describe("runCloudBootLaunch: the clone's branches", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-boot-branches-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it.each([
    { name: "a new lane from the default branch, freshly cloned", lane: {}, freshClone: true, startFetched: true, fetched: [] as string[] },
    { name: "a new lane from the default branch, a checkout already here", lane: {}, freshClone: false, startFetched: false, fetched: [] as string[] },
    { name: "a new lane from another branch", lane: { from: "release" }, freshClone: true, startFetched: false, fetched: [] as string[] },
    { name: "a lane on an existing branch", lane: { existingBranch: "feature/kept" }, freshClone: true, startFetched: false, fetched: ["feature/kept"] },
  ])("$name", async ({ lane, freshClone, startFetched, fetched }) => {
    const request = {
      launchId: LAUNCH,
      kind: "lane",
      sizeId: "small",
      project: { origin: "github.com/acme/app" },
      lane: { id: "lane-cloud-1", name: "Fix it", ...lane },
    };
    const started: Array<Record<string, any>> = [];
    const branchFetches: string[] = [];
    const api = {
      launchStatus: async () => ({ launchId: LAUNCH, kind: "lane", state: "joined", request, stages: [] }),
      reportLaunchStages: async () => ({}),
    } as unknown as CloudApiClient;

    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "chatnew12345",
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => api,
      account: signedInAccount,
      approveHeadless: null,
      setUpProject: async () => ({ projectId: "project-1", rootPath: dir, freshClone }),
      fetchLaneBranch: async (_root, branch) => {
        branchFetches.push(branch);
      },
      launches: async () => ({
        start: async (args) => {
          started.push(args as Record<string, any>);
          return {} as never;
        },
        get: async () => null,
        subscribe: () => () => {},
      }),
      sleep: async () => {},
    } satisfies CloudBootLaunchDeps);

    expect(started).toHaveLength(1);
    expect(started[0]!.startFetched === true).toBe(startFetched);
    expect(branchFetches).toEqual(fetched);
  });

  it.each([
    { name: "asks again while the computer is not on the account yet", code: DAEX_COMPUTER_NOT_REGISTERED_CODE, copies: 3, sentence: null },
    { name: "fails at once for another reason, and says it", code: DAEX_CREDENTIAL_REFUSED_CODE, copies: 1, sentence: "The new computer couldn't copy this project. No access." },
  ])("the first copy of a DAEX project $name", async ({ code, copies, sentence }) => {
    let asked = 0;
    let starts = 0;
    const reports: CloudLaunchStagesUpdate[] = [];
    const request = {
      launchId: LAUNCH, kind: "lane", sizeId: "small", lane: { id: "lane-cloud-1", name: "Fix it" },
      project: { origin: "git.ade-app.dev/p/abcdefghijklmnopqrstuvwx" },
    };
    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "chatnew12345",
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => ({
        launchStatus: async () => ({ launchId: LAUNCH, kind: "lane", state: "joined", request, stages: [] }),
        reportLaunchStages: async (_launchId: string, update: CloudLaunchStagesUpdate) => { reports.push(update); },
      }) as unknown as CloudApiClient,
      account: signedInAccount,
      approveHeadless: null,
      setUpProject: async () => {
        asked += 1;
        if (asked < 3) throw codedError("No access.", code);
        return { projectId: "project-1", rootPath: dir, freshClone: true };
      },
      launches: async () => ({
        start: async () => { starts += 1; return {} as never; },
        get: async () => null,
        subscribe: () => () => {},
      }),
      sleep: async () => {},
    } satisfies CloudBootLaunchDeps);

    expect(asked).toBe(copies);
    expect(starts).toBe(sentence ? 0 : 1);
    expect(reports.find((report) => report.state === "failed")?.error ?? null).toBe(sentence);
  });
});

/**
 * A join whose own sign-in link the computer couldn't finish (the headless
 * approval closed): the join claimed that link's code, and an approval page
 * refuses a claimed code, so the code a person is asked to approve must be a
 * fresh one.
 */
describe("runCloudBootLaunch: a join that needs a person's approval", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-boot-join-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("asks the person to approve a code the join's own link did not claim, and signs in with it", async () => {
    const minted: string[] = [];
    // The server's side: the first join claims its code for the link it answers with.
    const claimed = new Set<string>();
    const approvalCodes: string[] = [];
    const polls = new Map<string, number>();
    let signedIn = false;
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    const api = {
      joinLaunch: async (_launchId: string, _instanceId: string, join: { needsApproval?: boolean; userCode?: string }) => {
        if (join.needsApproval) {
          const code = join.userCode ?? minted[0];
          approvalCodes.push(code);
          return { ok: true, state: "needs_approval", joinExpiresAt: Date.now() + 30 * 60_000 };
        }
        claimed.add(join.userCode!);
        return { url: "https://accounts.example/sign-in?__clerk_ticket=t", joinExpiresAt: Date.now() + 30 * 60_000 };
      },
      launchStatus: async () => ({ launchId: LAUNCH, kind: "machine", state: "joined", request: null, stages: [] }),
      reportLaunchStages: async () => ({}),
    } as unknown as CloudApiClient;

    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: "join-code-1234567890abcdef",
      instanceId: "macfresh1234",
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => api,
      account: {
        isSignedIn: () => signedIn,
        startDeviceLogin: async () => {
          const userCode = `CODE-${minted.length + 1}`;
          minted.push(userCode);
          return { sessionId: userCode, userCode, intervalSec: 2, expiresAt };
        },
        // The person approves the code their page shows, which works only for a code no link claimed; a code
        // nobody can approve runs out.
        pollDeviceLogin: async (sessionId: string) => {
          if (approvalCodes.includes(sessionId) && !claimed.has(sessionId)) {
            signedIn = true;
            return { status: "signed_in" };
          }
          polls.set(sessionId, (polls.get(sessionId) ?? 0) + 1);
          return { status: (polls.get(sessionId) ?? 0) >= 3 ? "expired" : "pending" };
        },
      },
      approveHeadless: async () => "closed",
      setUpProject: async () => { throw new Error("a machine launch has no project"); },
      launches: async () => { throw new Error("a machine launch starts no chat"); },
      sleep: async () => {},
    } as unknown as CloudBootLaunchDeps);

    expect(approvalCodes).toHaveLength(1);
    expect(claimed.has(approvalCodes[0])).toBe(false);
    expect(signedIn).toBe(true);
  });

  it("retries automatic join with a fresh code on transient approval timeout without asking a person", async () => {
    const minted: string[] = [];
    const joinCalls: Array<{ needsApproval?: boolean; userCode?: string }> = [];
    let approvalCalls = 0;
    let approvedCode: string | null = null;
    let signedIn = false;
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    const api = {
      joinLaunch: async (_launchId: string, _instanceId: string, join: { needsApproval?: boolean; userCode?: string }) => {
        joinCalls.push(join);
        return { url: `https://accounts.example/sign-in?__clerk_ticket=t-${joinCalls.length}`, joinExpiresAt: Date.now() + 30 * 60_000 };
      },
      launchStatus: async () => ({ launchId: LAUNCH, kind: "machine", state: "joined", request: null, stages: [] }),
      reportLaunchStages: async () => ({}),
    } as unknown as CloudApiClient;

    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: "join-code-1234567890abcdef",
      instanceId: "macfresh1234",
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => api,
      account: {
        isSignedIn: () => signedIn,
        startDeviceLogin: async () => {
          const userCode = `CODE-${minted.length + 1}`;
          minted.push(userCode);
          return { sessionId: userCode, userCode, intervalSec: 2, expiresAt };
        },
        pollDeviceLogin: async (sessionId: string) => {
          if (approvedCode === sessionId) {
            signedIn = true;
            return { status: "signed_in" };
          }
          return { status: "pending" };
        },
      },
      approveHeadless: async () => {
        approvalCalls += 1;
        if (approvalCalls === 1) return "timed_out";
        approvedCode = minted[minted.length - 1] ?? null;
        return "signed_in";
      },
      setUpProject: async () => { throw new Error("a machine launch has no project"); },
      launches: async () => { throw new Error("a machine launch starts no chat"); },
      sleep: async () => {},
    } as unknown as CloudBootLaunchDeps);

    expect(signedIn).toBe(true);
    expect(approvalCalls).toBe(2);
    expect(joinCalls).toEqual([{ nonce: "join-code-1234567890abcdef", userCode: "CODE-1" }, { nonce: "join-code-1234567890abcdef", userCode: "CODE-2" }]);
  });

  it("collects a late-approved session when rejoin is refused with 409 join_used", async () => {
    const minted: string[] = [];
    let pollCount = 0;
    let signedIn = false;
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    const api = {
      joinLaunch: async (_launchId: string, _instanceId: string, join: { userCode?: string }) => {
        if (join.userCode === "CODE-1") {
          return { url: "https://accounts.example/sign-in?__clerk_ticket=t-1", joinExpiresAt: Date.now() + 30 * 60_000 };
        }
        throw new CloudApiError("This computer's join code was already used.", "join_used", 409);
      },
      launchStatus: async () => ({ launchId: LAUNCH, kind: "machine", state: "joined", request: null, stages: [] }),
      reportLaunchStages: async () => ({}),
    } as unknown as CloudApiClient;

    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: "join-code-1234567890abcdef",
      instanceId: "maclate1234",
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => api,
      account: {
        isSignedIn: () => signedIn,
        startDeviceLogin: async () => {
          const userCode = `CODE-${minted.length + 1}`;
          minted.push(userCode);
          return { sessionId: userCode, userCode, intervalSec: 2, expiresAt };
        },
        pollDeviceLogin: async (sessionId: string) => {
          pollCount += 1;
          // Immediate poll after dropped callback still sees pending; second poll after 409 join_used sees signed_in.
          if (sessionId === "CODE-1" && pollCount >= 2) {
            signedIn = true;
            return { status: "signed_in" };
          }
          return { status: "pending" };
        },
      },
      approveHeadless: async () => "timed_out",
      setUpProject: async () => { throw new Error("a machine launch has no project"); },
      launches: async () => { throw new Error("a machine launch starts no chat"); },
      sleep: async () => {},
    } as unknown as CloudBootLaunchDeps);

    expect(signedIn).toBe(true);
    expect(pollCount).toBe(2);
  });
});

/**
 * Snapshot enqueue & refresh timing when `phase: "background"` or `Start now`
 * starts the agent while environment setup is still installing dependencies:
 * - While `environment` is still `running`, the computer reports `state: "running"`
 *   (never `"done"`), so the server never snapshots mid-`npm ci`.
 * - Once `environment` completes cleanly, it reports `state: "done"` and triggers
 *   warm-snapshot refresh if drifted.
 * - If background/`Start now` setup fails (`environment: "warning"`), it still
 *   finishes the launch (`state: "done"` with the warning stage) and skips
 *   `refreshRepoSnapshot` so broken `node_modules` never overwrite a warm snapshot.
 */
describe("runCloudBootLaunch: background setup and snapshot timing", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-boot-bg-snap-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const makeRequest = () => ({
    launchId: LAUNCH,
    kind: "chat" as const,
    sizeId: "medium" as const,
    project: { origin: "github.com/acme/app" },
    lane: { id: "lane-cloud-1", name: "Fix it", autoName: true },
    chat: { provider: "claude", modelId: "anthropic/claude-sonnet-5", permissions: "full-auto", prompt: "Fix it", messageId: "msg_0123456789abcdef01234567" },
  });

  const baseSnapshot = (overrides: Record<string, unknown>) => ({
    launchId: LAUNCH,
    kind: "chat",
    phase: "running",
    laneId: "lane-cloud-1",
    laneName: "Fix it",
    sessionId: LAUNCH,
    sessionCreated: true,
    agentStarted: true,
    laneCreated: true,
    stages: [
      { id: "checkout", status: "done", detail: null, error: null },
      { id: "environment", status: "running", detail: "Installing deps", error: null },
      { id: "agent", status: "done", detail: null, error: null },
    ],
    error: null,
    ...overrides,
  });

  it("restores a lean primary before chat, says that a saved copy stayed old, reports its resolved lane and refreshes after background setup", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
    git("init", "-q", "-b", "main");
    git("config", "daex.leanPrimary", "true");
    fs.mkdirSync(path.join(dir, "src"));
    const file = path.join(dir, "src/app.ts");
    fs.writeFileSync(file, "export {}");
    git("add", "src/app.ts");
    git("update-index", "--skip-worktree", "src/app.ts");
    fs.unlinkSync(file);
    const laneId = crypto.randomUUID();
    let partial: boolean | undefined;
    let ready = false;
    let prior: unknown;
    const reports: CloudLaunchStagesUpdate[] = [];
    const refreshes: Array<Record<string, unknown>> = [];
    const listeners = new Set<(event: ChatLaunchEvent) => void>();
    let onRunningReported!: () => void;
    const runningReported = new Promise<void>((resolve) => { onRunningReported = resolve; });
    const runningSnap = baseSnapshot({ phase: "running", laneId: null });
    runningSnap.stages = [{ id: "clone", status: "warning", detail: null, error: "It may be old." }, ...runningSnap.stages] as never;

    const api = {
      launchStatus: async () => ({ launchId: LAUNCH, kind: "chat", state: "joined", request: { ...makeRequest(), checkoutMode: "primary" }, stages: [] }),
      reportLaunchStages: async (_id: string, update: CloudLaunchStagesUpdate) => {
        reports.push(update);
        if (update.state === "running") onRunningReported();
        return {};
      },
      refreshRepoSnapshot: async (body: Record<string, unknown>) => {
        refreshes.push(body);
        return { queued: true };
      },
    } as unknown as CloudApiClient;

    const runPromise = runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "bgclean12345",
      preparePrimary: async (_id, root, paths) => { await materializePrimaryPaths(root, paths ?? [], logger); },
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => api,
      account: signedInAccount,
      approveHeadless: null,
      setUpProject: async (_url, options) => {
        partial = options.partialClone;
        return {
          projectId: "project-1",
          rootPath: dir,
          snapshotSync: {
            ok: false,
            defaultBranch: null,
            commitSha: null,
            lockfileFingerprint: null,
            commitsBehind: 25,
            lockfileChanged: false,
            leanPrimary: false,
          },
        };
      },
      launches: async () => ({
        start: async (args) => { prior = args.priorStages; ready = fs.readFileSync(file, "utf8") === "export {}"; return runningSnap as never; },
        get: async () => runningSnap as never,
        subscribe: (cb) => {
          listeners.add(cb);
          return () => { listeners.delete(cb); };
        },
      }),
      sleep: async () => {},
    } satisfies CloudBootLaunchDeps);

    await runningReported;
    expect(ready).toBe(true);
    expect(partial).toBe(false);
    expect(prior).toContainEqual(expect.objectContaining({ id: "clone", status: "warning", error: expect.stringMatching(/newest code/) }));
    expect(reports.map((r) => r.state)).toEqual(["joined", "running"]);
    // Every app knows a copy step that is done; at "warning" an older card waits.
    expect(reports[1]?.stages?.[0]).toMatchObject({ id: "clone", status: "done", detail: "It may be old." });
    expect(refreshes).toHaveLength(0);

    for (const listener of listeners) {
      listener({ type: "launch-updated", launch: { ...runningSnap, laneId } } as unknown as ChatLaunchEvent);
    }
    // Background setup finishes cleanly -> launch transitions to completed -> reports state=done and refreshes snapshot.
    const completedEvent = {
      type: "launch-updated",
      launch: baseSnapshot({
        laneId,
        phase: "completed",
        stages: [
          { id: "checkout", status: "done", detail: null, error: null },
          { id: "environment", status: "done", detail: null, error: null },
          { id: "agent", status: "done", detail: null, error: null },
        ],
      }),
    } as unknown as ChatLaunchEvent;
    for (const listener of listeners) listener(completedEvent);

    await runPromise;
    expect(reports.map((r) => r.state)).toEqual(["joined", "running", "running", "done"]);
    expect(reports.map((r) => r.laneId)).toEqual([undefined, undefined, laneId, laneId]);
    expect(reports.at(-1)?.stages?.find((s) => s.id === "environment")?.status).toBe("done");
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]).toMatchObject({ instanceId: "bgclean12345", repoOrigin: "github.com/acme/app", commitsBehind: 25 });
  });

  it("skips refreshRepoSnapshot when background/Start-now environment setup ends with a warning", async () => {
    const reports: CloudLaunchStagesUpdate[] = [];
    const refreshes: Array<Record<string, unknown>> = [];
    const warningSnap = baseSnapshot({
      phase: "completed",
      stages: [
        { id: "checkout", status: "done", detail: null, error: null },
        { id: "environment", status: "warning", detail: "npm ci exited with code 1", error: "npm ci exited with code 1" },
        { id: "agent", status: "done", detail: null, error: null },
      ],
    });

    const api = {
      launchStatus: async () => ({ launchId: LAUNCH, kind: "chat", state: "joined", request: makeRequest(), stages: [] }),
      reportLaunchStages: async (_id: string, update: CloudLaunchStagesUpdate) => {
        reports.push(update);
        return {};
      },
      refreshRepoSnapshot: async (body: Record<string, unknown>) => {
        refreshes.push(body);
        return { queued: true };
      },
    } as unknown as CloudApiClient;

    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "bgwarn123456",
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => api,
      account: signedInAccount,
      approveHeadless: null,
      setUpProject: async () => ({
        projectId: "project-1",
        rootPath: dir,
        snapshotSync: {
          ok: true,
          defaultBranch: "main",
          commitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          lockfileFingerprint: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          commitsBehind: 2,
          lockfileChanged: true,
          leanPrimary: true,
        },
      }),
      launches: async () => ({
        start: async () => warningSnap as never,
        get: async () => warningSnap as never,
        subscribe: () => () => {},
      }),
      sleep: async () => {},
    } satisfies CloudBootLaunchDeps);

    expect(reports.map((r) => r.state)).toEqual(["joined", "done"]);
    expect(reports.at(-1)?.stages?.find((s) => s.id === "environment")?.status).toBe("warning");
    expect(refreshes).toHaveLength(0);
  });

  it.each(["key", "model", "saved chat", "saved CLI", "saved Gemini"])("checks the %s before delivering a continued Cloud message", async scenario => {
    const savedRoute = scenario.startsWith("saved");
    const cli = scenario === "saved CLI";
    const gemini = scenario === "saved Gemini";
    const request = {
      ...makeRequest(),
      chat: {
        ...makeRequest().chat,
        ...(!savedRoute ? { credentialId: "default" } : {}),
        ...(gemini ? { provider: "antigravity", modelId: "antigravity/gemini-3-pro" } : {}),
      },
      continueChat: { machineKey: "old", chatId: "chat-1", ...(cli ? { kind: "cli" } : {}) },
    };
    const reports: CloudLaunchStagesUpdate[] = [];
    const sendChatMessage = vi.fn();
    const typeIntoCli = vi.fn();
    const restore = vi.fn(async () => ({ sessionId: "chat-1", promptSent: cli }));
    const sync = vi.fn(async () => {});
    const current = baseSnapshot({ kind: "lane", phase: "completed", sessionId: null, sessionCreated: false, agentStarted: false }) as never;
    await runCloudBootLaunch({
      launchId: LAUNCH, joinCode: null, instanceId: "1234567890", stateFile: path.join(dir, "cloud-launch.json"),
      logger, account: signedInAccount, approveHeadless: null,
      api: () => ({
        launchStatus: async () => ({ launchId: LAUNCH, kind: "chat", state: "joined", request, stages: [] }),
        savedSession: async () => ({ session: { toolType: "claude", cliRoute: { credentialId: "default" } } }),
        savedChat: async () => ({ chat: { provider: "antigravity", settings: { credentialId: "default" } } }),
        launchMessages: async () => ({ messages: [] }),
        reportLaunchStages: async (_id: string, update: CloudLaunchStagesUpdate) => { reports.push(update); return {}; },
      }) as unknown as CloudApiClient,
      setUpProject: async () => ({ projectId: "project-1", rootPath: dir }),
      waitForProviderLoginSync: savedRoute ? sync : undefined,
      providerReady: async (_provider, route) => {
        if (!route?.credentialId) return { kind: "failed", error: "CLI subscription only" };
        expect(route?.credentialId).toBe("default");
        expect(route?.useStoredKey).toBeUndefined();
        return scenario === "key" ? { kind: "failed", error: "refused key" } : "ready";
      },
      continueChat: restore,
      typeIntoCli,
      applyChatSettings: async () => { if (!savedRoute) throw new Error("refused model"); },
      sendChatMessage,
      launches: async () => ({
        start: async (_args, beforeAgent) => {
          await beforeAgent?.(new AbortController().signal);
          return current;
        },
        get: async () => current, cancelKeepingLane: async () => {}, subscribe: () => () => {},
      }),
    });
    if (savedRoute) {
      expect(sync).toHaveBeenCalledTimes(1);
      expect(restore).toHaveBeenCalledTimes(1);
      expect(sendChatMessage).toHaveBeenCalledTimes(cli ? 0 : 1);
      expect(typeIntoCli).not.toHaveBeenCalled();
      expect(reports.some(record => record.state === "waiting_for_sign_in")).toBe(false);
      return;
    }
    expect(reports.at(-1)).toMatchObject({ state: "failed", error: expect.stringContaining("refused " + scenario) });
    expect(restore).toHaveBeenCalledTimes(scenario === "key" ? 0 : 1);
    if (scenario === "model") expect(restore).toHaveBeenCalledWith("project-1", expect.objectContaining({ credentialId: "default" }));
    expect(sendChatMessage).not.toHaveBeenCalled();
  });

  it.each([
    { read: "cancelled", savedChat: false, stopped: [LAUNCH], restored: 0 },
    { read: "running", savedChat: false, stopped: [], restored: 0 },
    { read: "no answer", savedChat: false, stopped: [], restored: 0 },
    { read: "cancelled", savedChat: true, stopped: [], restored: 0 },
    { read: "no answer", savedChat: true, stopped: [], restored: 1 },
  ])("a launch that reads $read once it runs here (continues a saved chat: $savedChat)", async ({ read, savedChat, stopped, restored }) => {
    const cancels: string[] = [];
    let restores = 0;
    let started = false;
    let joined = () => {};
    let tell!: (event: ChatLaunchEvent) => void;
    const current = baseSnapshot(savedChat
      ? { kind: "lane", phase: "completed", sessionId: null, sessionCreated: false, agentStarted: false }
      : { agentStarted: false }) as never;
    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "bgcancel1234",
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => ({
        launchStatus: async () => {
          if (started && read === "no answer") throw new Error("offline");
          const request = { ...makeRequest(), ...(savedChat ? { continueChat: { machineKey: "old", chatId: "chat-1" } } : {}) };
          return { launchId: LAUNCH, kind: "chat", state: started ? read : "joined", request, stages: [] };
        },
        reportLaunchStages: async (_id: string, update: CloudLaunchStagesUpdate) => {
          if (update.state === "joined") return {};
          // The pipeline here goes on to its end, so the follow ends too.
          if (update.state === "running") queueMicrotask(() => tell({ type: "launch-updated", launch: baseSnapshot({ phase: "completed" }) } as unknown as ChatLaunchEvent));
          joined();
          throw new CloudApiError("This launch isn't running.", "launch_closed", 409);
        },
      }) as unknown as CloudApiClient,
      account: signedInAccount,
      approveHeadless: null,
      // A setup's report is refused while the computer still joins the account.
      afterJoin: () => new Promise<void>((resolve) => { if (savedChat) resolve(); else joined = resolve; }),
      setUpProject: async () => ({ projectId: "project-1", rootPath: dir }),
      continueChat: async () => { restores += 1; return { sessionId: "chat-1", promptSent: true } as never; },
      launches: async () => ({
        start: async () => { started = true; return current; },
        get: async () => current,
        cancelKeepingLane: async (id) => { cancels.push(id); },
        subscribe: (cb) => { tell = cb; return () => {}; },
      }),
      sleep: async () => {},
    } satisfies CloudBootLaunchDeps);
    expect({ cancels, restores }).toEqual({ cancels: stopped, restores: restored });
  });

  it.each([
    { cli: false, cancelled: true, sent: 0, phase: "cancelled" },
    { cli: false, cancelled: false, sent: 1, phase: "completed" },
    { cli: true, cancelled: false, sent: 1, phase: "completed" },
  ])("sign-in overlaps clone and setup, then gates the first message (cli $cli, cancel $cancelled)", async ({ cli, cancelled, sent, phase }) => {
    let state = "joined";
    const network = () => new Promise((resolve) => setImmediate(resolve));
    let settingUp: boolean | null = null;
    const seen: Record<string, boolean | null> = {};
    let signedIn = false;
    let show!: () => void;
    const shown = new Promise<void>((resolve) => { show = resolve; });
    let finishSetup!: () => void;
    const setupDone = new Promise<void>((resolve) => { finishSetup = resolve; });
    const routes: unknown[] = [];
    const createSession = vi.fn(async (_request: unknown) => ({}));
    const sendMessage = vi.fn(async () => { seen.message = settingUp; });
    const createPty = vi.fn(async ({ sessionId }: { sessionId?: string }) => {
      seen.message = settingUp;
      return { sessionId: sessionId!, ptyId: "new-pty", pid: 1 };
    });
    const typed = vi.fn(async () => "delivered" as const);
    const reports: Array<{ state?: string; sessionId?: string }> = [];
    const removed = vi.fn(async () => {});
    // The real launch pipeline: only its lane, its setup and its chat are stand-ins.
    const service = createChatLaunchService({
      launchesDir: path.join(dir, "launches"),
      logger: { ...logger, debug: () => {}, error: () => {} } as never,
      laneService: { create: async () => ({ id: "lane-cloud-1", name: "Fix it", worktreePath: dir }), delete: removed } as never,
      ptyService: { create: createPty, dispose: vi.fn() },
      agentChatService: { createSession, sendMessage, deleteSession: removed, emitAdeCard: async () => {}, subscribeToEvents: () => () => {} } as never,
      fetchStartBranch: async () => ({ baseRef: "origin/main", baseSha: "a".repeat(40), fetch: "ok" }),
      planEnvironment: () => ({ hasEnvironment: true, templateId: null, templateName: null }),
      // The server hears the cancel inside the stage, which reports nothing until it ends.
      runEnvironment: async () => {
        await network();
        seen.setup = settingUp;
        signedIn = true;
        finishSetup();
        if (cancelled) state = "cancelled";
        return { laneId: "lane-cloud-1", steps: [], startedAt: "", completedAt: "", overallStatus: "completed" } as never;
      },
      onEnvironmentEvent: () => () => {},
      emit: () => {},
    });
    await runCloudBootLaunch({
      launchId: LAUNCH,
      joinCode: null,
      instanceId: "bgsetup12345",
      stateFile: path.join(dir, "cloud-launch.json"),
      logger,
      api: () => ({
        launchStatus: async () => {
          await network();
          const { chat, ...base } = makeRequest();
          const request = {
            ...base,
            ...(cli ? {
              kind: "lane",
              cli: { ...chat, attachments: [
                { fileId: "doc", name: "notes.txt", contentType: "text/plain", sizeBytes: 5 },
                { fileId: "paste", name: "pasted-123.txt", contentType: "text/plain", sizeBytes: 11 },
              ] },
              launch: {
                kind: "cli", cloudFileIntents: [null, "user_prompt"],
                cli: { workGroup: { id: "grp_tests", name: "Tests" }, instanceId: "claude", presetId: "custom" },
                parentGrant: { parentSessionId: "remote:device-a:lead-1", machineKey: "key-a", wakeToken: "token-token-token-token-1234", spawnKind: "subagent" },
              },
            // Claude and Codex subscriptions launch through the CLI. Use a provider with
            // a Chat sign-in gate for the two SDK cases.
            } : { chat: { ...chat, provider: "grok", modelId: "grok/grok-4" } }),
            lane: { id: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", name: "Fix it" },
          };
          return { launchId: LAUNCH, kind: request.kind, state, request, stages: [] };
        },
        readLaunchFile: async (_id: string, fileId: string) => new TextEncoder().encode(fileId === "paste" ? "stack trace" : "notes").buffer,
        reportLaunchStages: async (_id: string, update: { state?: string; sessionId?: string }) => {
          reports.push(update);
          if (update.state === "waiting_for_sign_in") show();
          await network();
          if (state === "cancelled") throw new CloudApiError("This launch isn't running.", "launch_closed", 409);
        },
        launchMessages: async () => ({ messages: cli ? [{ seq: 2, state: "queued", messageId: "more", text: "Test it" }] : [] }),
        claimLaunchMessage: async () => {},
        reportLaunchMessage: async () => {},
      }) as unknown as CloudApiClient,
      account: signedInAccount,
      approveHeadless: null,
      providerReady: async (_provider, route) => {
        routes.push(route);
        if (!signedIn) return "missing";
        if (!cli) route?.useStoredKey?.("default");
        return "ready";
      },
      typeIntoCli: typed,
      setUpProject: async () => {
        await shown;
        return { projectId: "project-1", rootPath: dir };
      },
      launches: async () => ({
        start: service.start,
        get: async (launchId) => service.get({ launchId }),
        cancelKeepingLane: (launchId) => service.cancel({ launchId }, { keepLane: true }),
        holdFirstMessage: service.holdFirstMessage,
        subscribe: service.subscribe,
      }),
      onSettingUp: (now) => { settingUp = now; },
      sleep: async () => { await setupDone; },
    } satisfies CloudBootLaunchDeps);
    expect(service.get({ launchId: LAUNCH })?.phase).toBe(phase);
    expect(sendMessage).toHaveBeenCalledTimes(cli ? 0 : sent);
    expect(createPty).toHaveBeenCalledTimes(cli ? 1 : 0);
    if (!cli && sent) {
      // A sign-in that finishes after the card appeared never switches the
      // waiting chat to an automatically picked key.
      expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ provider: "grok" }));
      expect(createSession.mock.calls[0]?.[0]).not.toHaveProperty("credentialId");
    }
    if (cli) {
      expect(routes[0]).toMatchObject({ cli: true, instanceId: "claude", presetId: "custom" });
      expect(createPty).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: LAUNCH, chatSessionId: LAUNCH, allowNewSessionId: true, workGroup: { id: "grp_tests", name: "Tests" },
        spawnLineage: { parentChatSessionId: "remote:device-a:lead-1", spawnKind: "subagent" },
        runtimeCliLaunch: expect.objectContaining({ initialPrompt: expect.stringMatching(/notes\.txt\n\nPasted text:\nstack trace\n\nFix it$/) }),
      }), { openingSubmit: { origin: "cloud", messageId: makeRequest().chat.messageId } });
      expect(reports).toContainEqual(expect.objectContaining({ state: "done", sessionId: LAUNCH }));
      expect(typed).toHaveBeenCalledWith("project-1", LAUNCH, expect.objectContaining({ text: "Test it" }));
    }
    expect(removed).not.toHaveBeenCalled();
    // Another chat of the lane waits while the setup runs, not for the first chat.
    expect([seen, settingUp]).toEqual([cancelled ? { setup: true } : { setup: true, message: false }, false]);
    service.dispose();
  });
});

// file:// paths and a POSIX layout: DAEX Cloud computers with saved copies run Linux.
it.skipIf(process.platform === "win32")("a start from a saved copy gets the newest code, and says so when it can't", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-saved-copy-")));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const origin = path.join(root, "origin");
  const push = (text: string): string => {
    fs.writeFileSync(path.join(origin, "app.txt"), text);
    git(origin, "add", "-A");
    git(origin, "-c", "user.email=t@example.com", "-c", "user.name=T", "-c", "commit.gpgsign=false", "commit", "-qm", text);
    return git(origin, "rev-parse", "HEAD");
  };
  const url = "https://github.com/acme/demo.git";
  const projects = path.join(root, "Projects");
  const folder = path.join(projects, "demo");
  const home = path.join(root, "home");
  for (const [key, value] of Object.entries({
    ADE_HOME: home,
    ADE_DISABLE_GH_AUTH_FALLBACK: "1",
    ADE_CLOUD_INSTANCE_ID: "savedcopy1",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `url.file://${origin}.insteadOf`,
    GIT_CONFIG_VALUE_0: url,
    GIT_CONFIG_KEY_1: "protocol.file.allow",
    GIT_CONFIG_VALUE_1: "always",
  })) vi.stubEnv(key, value);
  try {
    // Loaded here: the whole project server, which the other tests do not need.
    const { setUpRepositoryOnThisMachine } = await import("../../multiProjectRpcServer");
    fs.mkdirSync(origin);
    git(origin, "init", "-q", "-b", "main");
    const saved = push("saved");
    fs.mkdirSync(projects);
    git(projects, "clone", "-q", url, folder);
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, "default-projects-folder.json"), JSON.stringify({ dir: projects }));
    const start = (registry: ProjectRegistry, commitSha = saved) =>
      setUpRepositoryOnThisMachine(registry, url, null, { snapshotSync: { commitSha, lockfileFingerprint: null } });
    /** A computer's first start: nothing is a project there yet. */
    const newComputer = (): ProjectRegistry => {
      const registry = new ProjectRegistry(resolveMachineAdeLayout());
      fs.rmSync(registry.path, { force: true });
      return registry;
    };
    const code = () => fs.readFileSync(path.join(folder, "app.txt"), "utf8");

    const newest = push("newest");
    const computer = newComputer();
    expect(await start(computer)).toMatchObject({ rootPath: folder, freshClone: false, snapshotSync: { ok: true, commitSha: newest, commitsBehind: 1 } });
    expect(code()).toBe("newest");

    // It is a project now, and a chat can work in it: a restart never moves it, also when nothing in it is changed.
    push("newer still");
    expect((await start(computer)).snapshotSync).toMatchObject({ ok: false });
    expect(code()).toBe("newest");

    // Somebody's file stays, and the answer says that the code is old.
    fs.writeFileSync(path.join(folder, "app.txt"), "my own work");
    expect((await start(newComputer())).snapshotSync).toMatchObject({ ok: false });
    expect(code()).toBe("my own work");
    git(folder, "checkout", "-q", "app.txt");

    // The origin took the saved commit away again: its code must not run.
    git(origin, "reset", "-q", "--hard", saved);
    expect((await start(newComputer(), newest)).snapshotSync).toMatchObject({ ok: true, commitSha: saved });
    expect(code()).toBe("saved");

    // Another default branch, while the old one is still there.
    git(origin, "checkout", "-q", "-b", "stable");
    const stable = push("stable");
    expect((await start(newComputer())).snapshotSync).toMatchObject({ ok: true, defaultBranch: "stable", commitSha: stable });
    expect(git(folder, "status", "--porcelain", "--branch")).toBe("## stable...origin/stable");

    // No way to the origin.
    fs.rmSync(origin, { recursive: true });
    expect((await start(newComputer(), stable)).snapshotSync).toMatchObject({ ok: false });
    expect(code()).toBe("stable");
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
