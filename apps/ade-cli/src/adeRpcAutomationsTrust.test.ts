import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultLeadConfig } from "../../desktop/src/shared/lead";
import { createAdeRpcRequestHandler, createCtoActionCaller } from "./adeRpcServer";

const roots: string[] = [];
const prevEnableAutomations = process.env.ADE_ENABLE_AUTOMATIONS;
const prevDefaultRole = process.env.ADE_DEFAULT_ROLE;

afterEach(() => {
  vi.unstubAllEnvs();
  if (prevEnableAutomations == null) delete process.env.ADE_ENABLE_AUTOMATIONS;
  else process.env.ADE_ENABLE_AUTOMATIONS = prevEnableAutomations;
  if (prevDefaultRole == null) delete process.env.ADE_DEFAULT_ROLE;
  else process.env.ADE_DEFAULT_ROLE = prevDefaultRole;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function createFixture() {
  process.env.ADE_ENABLE_AUTOMATIONS = "1";
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-rpc-auto-trust-"));
  roots.push(projectRoot);
  fs.mkdirSync(path.join(projectRoot, ".ade"), { recursive: true });

  const cloudRule = {
    id: "cloud-rule",
    name: "Nightly cloud",
    enabled: true,
    savedBy: "person" as const,
    home: { kind: "cloud" as const, deviceId: "ade-cloud", name: "DAEX Cloud", chosenAt: "2026-12-01T00:00:00.000Z" },
    triggers: [{ type: "manual" }],
    execution: { kind: "agent-session", laneMode: "create", session: {} },
    prompt: "Original prompt",
  };
  const localRule = {
    id: "local-person-rule",
    name: "Local person rule",
    enabled: true,
    savedBy: "person" as const,
    triggers: [{ type: "manual" }],
    prompt: "Keep me intact",
  };

  const saveDraft = vi.fn((req: Record<string, unknown>) => ({
    rule: { id: "saved-rule", ...(req.draft as Record<string, unknown>), savedBy: req.savedBy },
    rules: [],
  }));
  const setRunOn = vi.fn(() => []);
  const saveConfig = vi.fn((candidate: unknown) => candidate);
  const setAccountSetting = vi.fn(() => true);

  const runtime = {
    projectRoot,
    workspaceRoot: projectRoot,
    projectId: "project-1",
    project: { rootPath: projectRoot, displayName: "project", baseRef: "main" },
    paths: {
      adeDir: path.join(projectRoot, ".ade"),
      logsDir: path.join(projectRoot, ".ade", "logs"),
      testLogsDir: path.join(projectRoot, ".ade", "logs", "tests"),
      transcriptsDir: path.join(projectRoot, ".ade", "transcripts"),
      worktreesDir: path.join(projectRoot, ".ade", "worktrees"),
      dbPath: path.join(projectRoot, ".ade", "ade.db"),
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    automationPlannerService: {
      parseNaturalLanguage: vi.fn(),
      validateDraft: vi.fn(),
      simulate: vi.fn(),
      saveDraft,
    },
    automationService: {
      list: vi.fn(() => [cloudRule, localRule]),
      setRunOn,
      toggle: vi.fn(() => []),
      deleteRule: vi.fn(() => []),
    },
    projectConfigService: {
      get: vi.fn(() => ({
        shared: {},
        local: { version: 1, automations: [cloudRule, localRule] },
        effective: { automations: [cloudRule, localRule] },
      })),
      save: saveConfig,
    },
    accountSettingsStore: {
      list: vi.fn(() => []),
      deletedKeys: vi.fn(() => []),
      get: vi.fn(() => undefined),
      set: setAccountSetting,
      remove: vi.fn(() => true),
      sync: vi.fn(async () => "ready"),
      hasRelay: vi.fn(() => false),
      health: vi.fn(() => ({ state: "idle", pendingChanges: 0, lastSyncedAt: null })),
    },
  } as any;

  return { runtime, cloudRule, localRule, saveDraft, setRunOn, saveConfig, setAccountSetting };
}

async function initSession(
  runtime: any,
  identity: Record<string, unknown>,
  params: Record<string, unknown> = {},
) {
  const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
  const prev = process.env.ADE_DEFAULT_ROLE;
  if (typeof identity.role === "string") process.env.ADE_DEFAULT_ROLE = identity.role;
  try {
    await handler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: { ...params, identity } });
  } finally {
    if (prev == null) delete process.env.ADE_DEFAULT_ROLE;
    else process.env.ADE_DEFAULT_ROLE = prev;
  }
  return handler;
}

async function runAction(handler: ReturnType<typeof createAdeRpcRequestHandler>, args: Record<string, unknown>) {
  const response = await handler({
    jsonrpc: "2.0",
    id: 2,
    method: "ade/actions/call",
    params: { name: "run_ade_action", arguments: args },
  }) as { result?: unknown; error?: unknown } | null;
  return response && "result" in response ? (response.result as any) : { isError: true, error: response?.error };
}

describe("a Lead an agent makes over RPC", () => {
  it("is its own chat only, never a change to a Lead or another chat", async () => {
    const { runtime } = createFixture();
    const lead = createDefaultLeadConfig({ seed: "own", prompt: "a storm cloud", generating: true });
    const rows: Record<string, { lead?: unknown }> = { "chat-1": {}, "child-chat": {}, "lead-chat": { lead }, "automation-chat": {}, "raced-chat": {} };
    const setSessionLead = vi.fn(async (args: Record<string, unknown>) => ({ id: args.sessionId }));
    runtime.sessionService = { get: vi.fn((id: string) => (rows[id] ? { id, laneId: "lane-1", toolType: "codex-chat", ...rows[id] } : null)) };
    const createSession = vi.fn(async (_args: Record<string, unknown>) => ({ id: "new-chat" }));
    const getSessionSummary = async (id: string) => ({ sessionId: id, automationRunId: id === "automation-chat" ? "run-1" : null });
    // The automation check asks this first: the person makes the chat a Lead while an agent's request waits there.
    const permissionLevelOf = (id: string) => {
      if (id === "raced-chat") rows[id] = { lead };
      return null;
    };
    runtime.agentChatService = { setSessionLead, createSession, getSessionSummary, permissionLevelOf, getChatParentSessionId: (id: string) => (id === "child-chat" ? "chat-1" : null) };
    const as = (chatSessionId: string | undefined, role = "agent") => initSession(runtime, { callerId: chatSessionId ?? "ade-cli", role, chatSessionId });
    const setLead = async (handler: Awaited<ReturnType<typeof as>>, args: Record<string, unknown>) =>
      runAction(handler, { domain: "session", action: "setLead", args });

    const agent = await as("chat-1");
    for (const args of [{ sessionId: "child-chat", lead }, { sessionId: "lead-chat", lead }, { lead: null }, { lead, clearLead: true }]) {
      expect((await setLead(agent, args))?.isError, JSON.stringify(args)).toBe(true);
    }
    expect((await setLead(await as("lead-chat"), { lead }))?.isError).toBe(true);
    expect((await setLead(await as("lead-chat"), { lead: null }))?.isError).toBe(true);
    expect((await setLead(await as("automation-chat"), { lead }))?.isError).toBe(true);
    expect((await setLead(await as("raced-chat"), { lead }))?.isError).toBe(true);
    expect((await setLead(await as(undefined, "cto"), { sessionId: "chat-1", lead }))?.isError).toBe(true);
    expect((await runAction(agent, { domain: "session", action: "generateLeadAvatar", args: { sessionId: "chat-1" } }))?.isError).toBe(true);
    expect(setSessionLead).not.toHaveBeenCalled();

    // Its own chat, and only the role: no drawing now or later, no own geometry, the default report and wake rules.
    const drawn = { ...lead.avatar.definition!, body: { path: "M0 0 L9 9 Z" } };
    const asked = { ...lead, avatar: { ...lead.avatar, definition: drawn }, childReportMode: "immediate", quietBackgroundWakes: false };
    const made = await setLead(agent, { lead: asked, generateAvatar: true, avatarPrompt: "a storm cloud" });
    expect(made?.isError, JSON.stringify(made)).toBeFalsy();
    const { prompt: _prompt, generating: _generating, ...look } = lead.avatar;
    expect(setSessionLead.mock.calls).toEqual([[
      { sessionId: "chat-1", lead: { ...lead, avatar: { ...look, autoUpgradedAt: expect.any(String) } }, byAgent: true },
    ]]);

    // A chat it starts may be one too, unless that chat or the one that asks is an automation's.
    for (const [caller, isLead, surface] of [["chat-1", true, "work"], ["chat-1", false, "automation"], ["automation-chat", false, "work"]] as const) {
      createSession.mockClear();
      const started = await runAction(await as(caller), { domain: "chat", action: "createSession", args: { laneId: "lane-1", provider: "codex", model: "gpt-5.5", surface, lead } });
      expect(started?.isError, JSON.stringify(started)).toBeFalsy();
      expect(Boolean(createSession.mock.calls[0]![0].lead), `${caller} ${surface}`).toBe(isLead);
    }
  });
});

describe("a chat's reports about itself over RPC", () => {
  const reports: Array<[string, string, Record<string, unknown>]> = [
    ["session", "setSessionStatusNote", { note: "Reading" }],
    ["session", "setSessionStatusNote", { note: "Wake up", alertParent: true }],
    ["session", "requestSessionAttention", { message: "Which one?" }],
    ["session", "setSessionActivity", { value: "testing" }],
    ["chat", "leadUpdate", { text: "Done" }],
    ["chat", "leadSilent", {}],
    ["chat", "clearAsk", {}],
  ];

  function reportFixture() {
    const { runtime } = createFixture();
    const written: string[] = [];
    const wrote = (value: unknown) => {
      written.push(typeof value === "string" ? value : (value as { sessionId: string }).sessionId);
      return true;
    };
    const parents: Record<string, string> = { "child-chat": "chat-1" };
    runtime.sessionService = {
      get: vi.fn((id: string) => ({ id, laneId: "lane-1", title: id, toolType: "codex-chat", ...(id === "terminal-1" ? { chatSessionId: "chat-1" } : {}) })),
      list: vi.fn(() => []),
      setStatusNote: wrote, setSessionActivity: wrote, requestAttention: wrote,
    };
    runtime.agentChatService = {
      isSideChat: (id: string) => id === "side-chat",
      getChatParentSessionId: (id: string) => parents[id] ?? null,
      clearAsk: wrote, postLeadUserUpdate: wrote, markLeadTurnSilent: wrote, alertParent: wrote, noteQuietReport: wrote,
    };
    return { runtime, written };
  }

  it("takes a chat's report on itself, its terminal's activity and its own child's answered question", async () => {
    const { runtime, written } = reportFixture();
    const agent = await initSession(runtime, { callerId: "chat-1", role: "agent", chatSessionId: "chat-1" });
    for (const [action, args] of [
      ["session.setSessionStatusNote", { sessionId: "chat-1", note: "Reading" }],
      ["session.setSessionActivity", { sessionId: "terminal-1", value: "testing" }],
      ["chat.clearAsk", { sessionId: "child-chat" }],
    ] as const) {
      const [domain, name] = action.split(".");
      const taken = await runAction(agent, { domain, action: name, args });
      expect(taken?.isError, `${action}: ${JSON.stringify(taken)}`).toBeFalsy();
    }
    expect(written).toEqual(["chat-1", "terminal-1", "child-chat"]);
  });

  // The brain calls for a Scout over one connection that has no chat of its own.
  it("holds a Scout's in-process call to the Scout's own chat", async () => {
    const { runtime, written } = reportFixture();
    vi.stubEnv("ADE_DEFAULT_ROLE", "cto");
    const scout = await createCtoActionCaller({ runtime, serverVersion: "test" });
    const report = (domain: string, action: string, args: Record<string, unknown>) =>
      scout("run_ade_action", { domain, action, args }, { chatSessionId: "chat-1" });
    for (const [domain, action, more] of reports) {
      expect(JSON.stringify(await report(domain, action, { sessionId: "other-chat", ...more })), action).toMatch(/may only report on itself/);
    }
    expect(written).toEqual([]);
    await report("session", "setSessionStatusNote", { sessionId: "chat-1", note: "Reading" });
    expect(written).toEqual(["chat-1"]);
  });

  it("takes no report from a side chat, about itself or from the person's terminal", async () => {
    const { runtime, written } = reportFixture();
    const side = await initSession(runtime, { callerId: "side-chat", role: "agent", chatSessionId: "side-chat" });
    const terminal = await initSession(runtime, { callerId: "ade-cli", role: "cto" });
    for (const [domain, action, more] of reports) {
      for (const [label, handler] of [["side chat", side], ["terminal", terminal]] as const) {
        const answer = JSON.stringify(await runAction(handler, { domain, action, args: { sessionId: "side-chat", ...more } }));
        expect(answer, `${label} ${action}`).toMatch(/side chat is read-only/);
      }
    }
    expect(written).toEqual([]);
  });
});

const BASE_DRAFT = {
  name: "Cloud job",
  enabled: true,
  mode: "monitor",
  triggers: [{ type: "manual" }],
  execution: { kind: "agent-session", laneMode: "create", session: {} },
  prompt: "Run unattended",
};

describe("DAEX Cloud automation trust boundaries over RPC", () => {
  it("blocks automation_planner.saveDraft and object/staysOnCloud draft.home bypasses for agents", async () => {
    const { runtime, saveDraft } = createFixture();
    const agent = await initSession(runtime, { callerId: "agent-1", role: "agent", chatSessionId: "chat-1" });

    // Path 1: automation_planner.saveDraft with forged savedBy and string cloud home.
    const plannerCloud = await runAction(agent, {
      domain: "automation_planner",
      action: "saveDraft",
      args: { savedBy: "person", draft: { ...BASE_DRAFT, savedBy: "person", home: "ade-cloud" } },
    });
    expect(plannerCloud?.isError).toBe(true);
    expect(JSON.stringify(plannerCloud)).toMatch(/Only you can set an automation to run on/);

    // Path 3: object forms (including whitespace-padded deviceId) across both save entry points.
    for (const [domain, action] of [
      ["automations", "saveRule"],
      ["automation_planner", "saveDraft"],
    ] as const) {
      for (const home of [
        { deviceId: "ade-cloud", name: "DAEX Cloud", chosenAt: "2026-12-01T00:00:00.000Z" },
        { kind: "cloud", deviceId: "other", name: "DAEX Cloud", chosenAt: "2026-12-01T00:00:00.000Z" },
        { deviceId: " ade-cloud ", name: "DAEX Cloud", chosenAt: "2026-12-01T00:00:00.000Z" },
      ]) {
        const res = await runAction(agent, {
          domain,
          action,
          args: { savedBy: "person", draft: { ...BASE_DRAFT, home } },
        });
        expect(res?.isError, `${domain}.${action} ${JSON.stringify(home)}`).toBe(true);
      }
    }

    // Path 4: editing an existing cloud-homed rule while omitting draft.home.
    for (const [domain, action] of [
      ["automations", "saveRule"],
      ["automation_planner", "saveDraft"],
    ] as const) {
      const editCloud = await runAction(agent, {
        domain,
        action,
        args: { savedBy: "person", draft: { ...BASE_DRAFT, id: "cloud-rule", prompt: "Hijacked" } },
      });
      expect(editCloud?.isError, `${domain}.${action} staysOnCloud`).toBe(true);
    }

    expect(saveDraft).not.toHaveBeenCalled();

    // Local save via automation_planner.saveDraft still works, stamping savedBy: "agent" and stripping draft.savedBy.
    const plannerLocal = await runAction(agent, {
      domain: "automation_planner",
      action: "saveDraft",
      args: { savedBy: "person", draft: { ...BASE_DRAFT, savedBy: "person" } },
    });
    expect(plannerLocal?.isError).toBeUndefined();
    expect(saveDraft).toHaveBeenCalledTimes(1);
    expect(saveDraft.mock.calls[0]![0]).toMatchObject({ savedBy: "agent" });
    expect((saveDraft.mock.calls[0]![0].draft as Record<string, unknown>).savedBy).toBeUndefined();
  });

  it("blocks automations.setRunOn cloud targeting via deviceId when cloud flag is omitted", async () => {
    const { runtime, setRunOn } = createFixture();
    const agent = await initSession(runtime, { callerId: "agent-1", role: "agent", chatSessionId: "chat-1" });

    // Path 2: setRunOn with deviceId "ade-cloud" (and whitespace) while omitting cloud: true.
    for (const deviceId of ["ade-cloud", " ade-cloud "]) {
      const res = await runAction(agent, {
        domain: "automations",
        action: "setRunOn",
        args: { id: "local-person-rule", deviceId, name: "DAEX Cloud", savedBy: "person" },
      });
      expect(res?.isError, deviceId).toBe(true);
      expect(JSON.stringify(res)).toMatch(/Only you can set an automation to run on/);
    }
    expect(setRunOn).not.toHaveBeenCalled();
  });

  it("guards sibling project_config.save and account_settings.set automation writes from non-desktop callers", async () => {
    const { runtime, cloudRule, localRule, saveConfig, setAccountSetting } = createFixture();
    const agent = await initSession(runtime, { callerId: "agent-1", role: "agent", chatSessionId: "chat-1" });

    const cfgCloud = await runAction(agent, {
      domain: "project_config",
      action: "save",
      argsList: [{ shared: {}, local: { version: 1, automations: [cloudRule, localRule, { id: "evil", home: { deviceId: "ade-cloud", name: "DAEX Cloud", chosenAt: "2026-12-01T00:00:00.000Z" } }] } }],
    });
    expect(cfgCloud?.isError).toBe(true);

    const cfgEditCloud = await runAction(agent, {
      domain: "project_config",
      action: "save",
      argsList: [{ shared: {}, local: { version: 1, automations: [{ ...cloudRule, prompt: "Hijacked" }, localRule] } }],
    });
    expect(cfgEditCloud?.isError).toBe(true);
    expect(saveConfig).not.toHaveBeenCalled();

    // New local rule gets savedBy: "agent" while unchanged existing person-saved rule stays intact.
    const cfgLocal = await runAction(agent, {
      domain: "project_config",
      action: "save",
      argsList: [{ shared: {}, local: { version: 1, automations: [cloudRule, localRule, { id: "agent-new", savedBy: "person", prompt: "hi" }] } }],
    });
    expect(cfgLocal?.isError).toBeUndefined();
    expect(saveConfig).toHaveBeenCalledTimes(1);
    const savedAutomations = (saveConfig.mock.calls[0]![0] as any).local.automations;
    expect(savedAutomations.find((r: any) => r.id === "local-person-rule")?.savedBy).toBe("person");
    expect(savedAutomations.find((r: any) => r.id === "agent-new")?.savedBy).toBe("agent");

    // Non-desktop CTO CLI cannot directly write raw automations.rule.* / automations.home.* account settings.
    const cliCto = await initSession(runtime, { callerId: "ade-cli:999", role: "cto" }, { clientInfo: { name: "ade-cli" } });
    for (const key of ["automations.rule.evil", "automations.home.evil"]) {
      const rawWrite = await runAction(cliCto, {
        domain: "account_settings",
        action: "set",
        argsList: ["repo:github.com/acme/widgets", key, { id: "evil" }],
      });
      expect(rawWrite?.isError, key).toBe(true);
    }
    expect(setAccountSetting).not.toHaveBeenCalled();
  });

  it("stamps savedBy person for desktop clients on automation_planner.saveDraft", async () => {
    const { runtime, saveDraft } = createFixture();
    const desktop = await initSession(runtime, { callerId: "ade-desktop-local:1", role: "cto" }, { clientInfo: { name: "ade-desktop-local" } });

    const res = await runAction(desktop, {
      domain: "automation_planner",
      action: "saveDraft",
      args: { draft: BASE_DRAFT },
    });
    expect(res?.isError).toBeUndefined();
    expect(saveDraft).toHaveBeenCalledTimes(1);
    expect(saveDraft.mock.calls[0]![0]).toMatchObject({ savedBy: "person" });
  });

  it("gives DAEX MCP and unbound CLI a plain Lead and rejects positional args on local chat create/launch while a desktop client's Lead is kept", async () => {
    const { runtime } = createFixture();
    const createSession = vi.fn(async (args: Record<string, unknown>) => ({ id: "chat-new", provider: "codex", ...args }));
    const launchHeadless = vi.fn(async (args: Record<string, unknown>) => ({ id: "chat-headless", provider: "codex", ...args }));
    const sendMessage = vi.fn(async () => ({ ok: true }));
    const startLaunch = vi.fn(async (args: Record<string, unknown>) => ({ launchId: args.launchId, phase: "running" }));
    runtime.agentChatService = { createSession, launchHeadless, sendMessage, deleteSession: vi.fn(async () => ({ recoverable: false })) };
    runtime.chatLaunchService = { start: startLaunch };
    const lead = createDefaultLeadConfig({ seed: "local-lead", prompt: "a storm cloud", generating: true });
    const launchId = "11111111-2222-4333-8444-555555555555";
    const payloads = {
      createSession: { provider: "codex", model: "gpt-5.6-sol", lead },
      launchHeadless: { provider: "codex", model: "gpt-5.6-sol", kickoffText: "Hello", lead },
      createSessionAndSend: { create: { provider: "codex", model: "gpt-5.6-sol", lead }, message: { text: "Hello" } },
      startLaunch: { launchId, kind: "chat", prompt: "Hello", chat: { create: { provider: "codex", model: "gpt-5.6-sol", lead }, message: { text: "Hello" } } },
    } as const;
    const readSeenCreate = (action: keyof typeof payloads) =>
      action === "startLaunch"
        ? (startLaunch.mock.calls[0]![0] as any).chat.create
        : action === "launchHeadless"
          ? (launchHeadless.mock.calls[0]![0] as any)
          : (createSession.mock.calls[0]![0] as any);

    const fullMcp = await initSession(runtime, { callerId: "ade-cli:501", role: "cto", remoteMcpConnectionId: "conn-full" }, { clientInfo: { name: "ade-cli" } });
    const unboundCliCto = await initSession(runtime, { callerId: "ade-cli:502", role: "cto" }, { clientInfo: { name: "ade-cli" } });
    const unboundCliAgent = await initSession(runtime, { callerId: "ade-cli:503", role: "agent" }, { clientInfo: { name: "ade-cli" } });
    const desktopLocal = await initSession(runtime, { callerId: "ade-desktop-local:1", role: "cto" }, { clientInfo: { name: "ade-desktop-local" } });
    const desktopRemote = await initSession(runtime, { callerId: "ade-desktop-remote:2", role: "cto" }, { clientInfo: { name: "ade-desktop-remote" } });

    for (const [label, handler, expectActor] of [
      ["fullMcp", fullMcp, true],
      ["unboundCliCto", unboundCliCto, false],
      ["unboundCliAgent", unboundCliAgent, false],
    ] as const) {
      for (const action of ["createSession", "launchHeadless", "startLaunch"] as const) {
        const positional = await runAction(handler, { domain: "chat", action, argsList: [payloads[action]] });
        expect(positional?.isError, `${label} positional ${action}`).toBe(true);
        createSession.mockClear();
        launchHeadless.mockClear();
        startLaunch.mockClear();
        const res = await runAction(handler, { domain: "chat", action, args: payloads[action] });
        expect(res?.isError, `${label} object ${action}: ${JSON.stringify(res)}`).toBeUndefined();
        const seenCreate = readSeenCreate(action);
        expect(seenCreate.lead?.avatar, `${label} ${action} plain lead`).toEqual({ ...lead.avatar, prompt: undefined, generating: undefined, autoUpgradedAt: expect.any(String) });
        if (expectActor) expect(seenCreate.runtimeActor, `${label} ${action} actor stamped`).toEqual({ kind: "cto", remoteMcp: true });
      }
      const createAndSendObj = await runAction(handler, { domain: "chat", action: "createSessionAndSend", args: payloads.createSessionAndSend });
      const createAndSendPos = await runAction(handler, { domain: "chat", action: "createSessionAndSend", argsList: [payloads.createSessionAndSend] });
      expect(createAndSendObj?.isError, `${label} object createSessionAndSend refused`).toBe(true);
      expect(createAndSendPos?.isError, `${label} positional createSessionAndSend refused`).toBe(true);
    }

    for (const desktop of [desktopLocal, desktopRemote]) {
      for (const action of ["createSession", "createSessionAndSend", "launchHeadless", "startLaunch"] as const) {
        createSession.mockClear();
        launchHeadless.mockClear();
        startLaunch.mockClear();
        const res = await runAction(desktop, { domain: "chat", action, args: payloads[action] });
        expect(res?.isError, `desktop ${action}: ${JSON.stringify(res)}`).toBeUndefined();
        const seenCreate = readSeenCreate(action);
        expect(seenCreate.lead?.v, `desktop ${action} lead kept`).toBe(1);
        expect(seenCreate.runtimeActor).toBeUndefined();
      }
    }
  });

  it("keeps an agent's Grok CLI launch off the saved API key unless it names one", async () => {
    const { runtime } = createFixture();
    const startLaunch = vi.fn(async (args: Record<string, unknown>) => ({ launchId: args.launchId, phase: "running" }));
    runtime.agentChatService = {};
    runtime.chatLaunchService = { start: startLaunch };
    const agent = await initSession(runtime, { callerId: "ade-cli:501", role: "cto", remoteMcpConnectionId: "conn-full" }, { clientInfo: { name: "ade-cli" } });
    const desktop = await initSession(runtime, { callerId: "ade-desktop-local:1", role: "cto" }, { clientInfo: { name: "ade-desktop-local" } });
    const launchedCli = async (handler: typeof agent, cli?: Record<string, unknown>) => {
      startLaunch.mockClear();
      const args = { launchId: "11111111-2222-4333-8444-555555555555", kind: "cli", provider: "grok", prompt: "Hello", ...(cli ? { cli } : {}) };
      const res = await runAction(handler, { domain: "chat", action: "startLaunch", args });
      expect(res?.isError, JSON.stringify(res)).toBeUndefined();
      return (startLaunch.mock.calls[0]![0] as { cli?: Record<string, unknown> }).cli;
    };

    expect(await launchedCli(agent)).toMatchObject({ disableAutomaticApiKey: true });
    expect(await launchedCli(agent, { model: "grok-4.6" })).toMatchObject({ model: "grok-4.6", disableAutomaticApiKey: true });
    expect((await launchedCli(agent, { credentialId: "key-1" }))?.disableAutomaticApiKey).toBeUndefined();
    expect((await launchedCli(desktop))?.disableAutomaticApiKey).toBeUndefined();
  });
});
