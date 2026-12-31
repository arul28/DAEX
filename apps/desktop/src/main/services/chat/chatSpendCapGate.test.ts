import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentChatEvent, AgentChatSession } from "../../../shared/types";
import { UNATTENDED_CLAUDE_NOTICE, UNATTENDED_CODEX_NOTICE } from "../../../shared/unattendedModel";
import * as nativeAccounts from "../usage/providerAccountIdentity";
import { claudeUnattendedRouteAllowedSync, unattendedSubscriptionRefusal } from "../bots/unattendedClaude";
import { createChatSpendCapGate, type RefusedSend } from "./chatSpendCapGate";

describe("unattended Claude and Codex turns without a spend cap", () => {
  function setup(env: NodeJS.ProcessEnv = {}, launchEnv?: NodeJS.ProcessEnv, laneWorktreePath?: string, codexConfigToml?: string, localScoutChats = false) {
    const events: AgentChatEvent[] = [];
    const gate = createChatSpendCapGate({
      check: null,
      localScoutChats,
      logger: { info: vi.fn(), warn: vi.fn() },
      env: {
        CLAUDE_CONFIG_DIR: path.join(os.tmpdir(), "absent-claude-config"),
        CODEX_HOME: path.join(os.tmpdir(), "absent-codex-home"),
        ...env,
      },
      resolveLaunchPlan: () => (launchEnv || codexConfigToml !== undefined)
        ? { env: launchEnv, ...(codexConfigToml !== undefined ? { codexConfigToml } : {}) }
        : null,
      lookupInstance: () => null,
      lookupParent: (id) => id === "child" ? { launchedBySessionId: "scout" }
        : id === "scout" ? { identityKey: "cto" } : { surface: "work" },
      emitEvent: (_, event) => events.push(event),
      emitRefusedUserMessage: vi.fn(),
      persist: vi.fn(),
    });
    const turn = (fields: Partial<AgentChatSession>, sent: RefusedSend | null = null) => gate.refuse({
      laneWorktreePath,
      session: { id: "chat", model: "sonnet", provider: "claude", ...fields },
    }, sent);
    return { turn, events };
  }

  it("lets local Scout chats use their sign-in while keeping automated work gated", async () => {
    const { turn } = setup({}, undefined, undefined, undefined, true);
    for (const provider of ["claude", "codex"] as const) {
      const scout = { provider, identityKey: "cto" } as const;
      expect(await turn(scout)).toBeNull();
      expect(await turn({ ...scout, automationId: "rule" })).toBeTruthy();
      expect(await turn({ ...scout, inheritedUnattended: true })).toBeTruthy();

      // A lane deletion can redirect an existing review's reports to the project Scout.
      const review = { provider, surface: "work", orchestrationParentSessionId: "scout" } as const;
      expect(await turn(review, { text: "Continue" })).toBeNull();
      expect(await turn({ ...review, surface: undefined }, { text: "Continue" })).toBeNull();
      expect(await turn(review, { text: "Continue", metadata: { remoteMcp: { connectionId: "app", label: "App" } } })).toBeTruthy();
      expect(await turn({ ...review, spawnKind: "peer", reportingTakenOver: true })).toBeNull();
      expect(await turn({ ...review, inheritedUnattended: true })).toBeTruthy();
      expect(await turn({ ...review, automationRunId: "run" })).toBeTruthy();
      expect(await turn({ ...review, launchedBySessionId: "scout" })).toBeTruthy();
      expect(await turn({ ...review, sideChatParentSessionId: "child" })).toBeTruthy();
      expect(await turn(review, { text: "Continue", metadata: { agentRelay: { fromSessionId: "helper" } } })).toBeTruthy();
      expect(await turn(review, { text: "Run", metadata: { automationRun: { name: "Report", automationId: "rule" } } })).toBeTruthy();
    }
  });

  it("keeps the local Scout sign-in for the person's messages, Scout asks and CTO sends, and refuses agent and automation sends", async () => {
    const { turn } = setup({}, undefined, undefined, undefined, true);
    const scout = { provider: "claude", identityKey: "cto" } as const;
    expect(await turn(scout, { text: "Continue" } as RefusedSend)).toBeNull();
    expect(await turn(scout, { text: "Continue", runtimeActor: null } as unknown as RefusedSend)).toBeNull();
    expect(await turn(scout, { text: "Continue", runtimeActor: { kind: "cto" } } as unknown as RefusedSend)).toBeNull();
    expect(await turn(scout, { text: "Ask", metadata: { sentBy: { kind: "bot", botId: "b", name: "Scout", requestId: "r" } } } as RefusedSend)).toBeNull();
    expect(await turn(scout, { text: "Continue", metadata: { sentBy: { kind: "cto", sessionId: "cto-thread" } } } as RefusedSend)).toBeNull();
    expect(await turn(scout, { text: "Continue", metadata: { agentRelay: { fromSessionId: "helper" } } })).toBe(UNATTENDED_CLAUDE_NOTICE);
    expect(await turn(scout, { text: "Continue", metadata: { spawnDispatch: { parentSessionId: "parent", dispatchedAt: new Date().toISOString() } } })).toBe(UNATTENDED_CLAUDE_NOTICE);
    // An agent's call is never the person's words, even when its chat is not automated.
    expect(await turn(scout, { text: "Continue", runtimeActor: { kind: "agent", chatSessionId: null } } as unknown as RefusedSend)).toBe(UNATTENDED_CLAUDE_NOTICE);
    expect(await turn(scout, { text: "Continue", runtimeActor: { kind: "agent", chatSessionId: "work" } } as unknown as RefusedSend)).toBe(UNATTENDED_CLAUDE_NOTICE);
  });

  it("refuses an automation's message into an existing local Scout on either provider, and a caller cannot forge the mark away", async () => {
    const { turn, events } = setup({}, undefined, undefined, undefined, true);
    const stamped = { text: "Run the report", metadata: { automationRun: { automationId: "rule", runId: "run" } } } as RefusedSend;
    expect(await turn({ provider: "claude", identityKey: "cto" }, stamped)).toBe(UNATTENDED_CLAUDE_NOTICE);
    expect(await turn({ provider: "codex", identityKey: "cto" }, stamped)).toBe(UNATTENDED_CODEX_NOTICE);
    expect(events.at(-1)).toMatchObject({ type: "done", status: "failed" });
    // Any object under `automationRun` marks automation (the gate only denies on it, so no caller gains a bypass).
    expect(await turn({ provider: "claude", identityKey: "cto" }, { text: "Run", metadata: { automationRun: {} } } as unknown as RefusedSend)).toBe(UNATTENDED_CLAUDE_NOTICE);
    // A person's message into a plain chat with no automation lineage keeps its own login, as the planner's bound-session rule says.
    expect(await turn({ provider: "claude", surface: "work" }, stamped)).toBeNull();
  });

  it("refuses standalone and Cloud automation runs and Scout retries before the provider starts", async () => {
    const { turn, events } = setup();
    for (const fields of [{ surface: "automation" }, { surface: "work", automationRunId: "run" }, { identityKey: "cto" }] as const) {
      expect(await turn(fields)).toBe(UNATTENDED_CLAUDE_NOTICE);
      expect(events.at(-1)).toMatchObject({ type: "done", status: "failed" });
    }
    for (const fields of [
      { provider: "codex", surface: "automation" },
      { provider: "codex", surface: "work", automationRunId: "run" },
      { provider: "codex", identityKey: "cto" },
      { provider: "codex", surface: "work", orchestrationParentSessionId: "scout" },
      { provider: "codex", orchestrationParentSessionId: "child" },
    ] as const) {
      expect(await turn(fields)).toBe(UNATTENDED_CODEX_NOTICE);
      expect(events.at(-1)).toMatchObject({ type: "done", status: "failed" });
    }
    expect(await turn({ surface: "work", launchedBySessionId: "person" })).toBeNull();
    expect(await turn({ provider: "codex", surface: "work" })).toBeNull();
    expect(await turn({ identityKey: "cto", provider: "grok" })).toBeNull();
  });

  it("leaves a normal chat and its own waits, loops and cron turns on native Claude and Codex", async () => {
    const { turn, events } = setup();
    for (const provider of ["claude", "codex"] as const) {
      for (const kind of ["wakeup", "loop", "cron"] as const) {
        expect(await turn({ provider, surface: "work" }, {
          text: "Continue",
          metadata: { scheduledWake: { scheduleId: "schedule", kind, firedAt: new Date().toISOString() } },
        })).toBeNull();
      }
    }
    expect(events).toEqual([]);
  });

  it("allows Codex unattended turns with API keys or non-OpenAI base URLs and refuses ChatGPT OAuth", async () => {
    for (const env of [
      { OPENAI_API_KEY: "sk-proj-test" },
      { ADE_PRESET_OPENAI_API_KEY: "sk-proj-preset" },
      { ADE_PRESET_API_KEY: "sk-openrouter-preset" },
      { OPENAI_BASE_URL: "https://openrouter.ai/api/v1" },
    ]) {
      expect(await setup(env).turn({ provider: "codex", identityKey: "cto" })).toBeNull();
    }
    expect(await setup({ OPENAI_BASE_URL: "https://api.openai.com/v1" }).turn({ provider: "codex", surface: "automation" }))
      .toBe(UNATTENDED_CODEX_NOTICE);
    expect(await setup({ OPENAI_BASE_URL: "https://chatgpt.com/backend-api/codex" }).turn({ provider: "codex", surface: "automation" }))
      .toBe(UNATTENDED_CODEX_NOTICE);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-"));
    try {
      const codexHome = path.join(root, ".codex");
      fs.mkdirSync(codexHome);
      fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-key-only" }));
      expect(await setup({ CODEX_HOME: codexHome }).turn({ provider: "codex", identityKey: "cto" })).toBeNull();

      // OAuth tokens in auth.json without an API key are refused even if OPENAI_API_KEY is empty.
      fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({
        OPENAI_API_KEY: "",
        tokens: { access_token: "oauth-token", refresh_token: "oauth-refresh" },
      }));
      expect(await setup({ CODEX_HOME: codexHome }).turn({ provider: "codex", identityKey: "cto" })).toBe(UNATTENDED_CODEX_NOTICE);

      const turn = (env = {}) => setup({ CODEX_HOME: codexHome, ...env }).turn({ provider: "codex", surface: "automation" });
      const tokens = { access_token: "oauth-token" };
      for (const OPENAI_API_KEY of [null, "", "sk-key"]) {
        fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens, OPENAI_API_KEY }));
        expect(await turn({ OPENAI_API_KEY: "sk-inherited" })).toBe(UNATTENDED_CODEX_NOTICE);
      }
      const config = path.join(codexHome, "config.toml");
      const custom = 'base_url = "https://gateway.example.org/v1"';
      for (const body of [
        '# ' + custom, '[mcp_servers.foo]\n' + custom, '[model_providers.unused]\n' + custom,
        'model_provider = "work"\n[model_providers.work]\nbase_url = "https://api.openai.com/v1"',
        'model_provider = "work"\n[model_providers.work]\nrequires_openai_auth = true\n' + custom,
        'model_provider = "work"\nprofile = "native"\n[profiles.native]\nmodel_provider = "openai"\n[model_providers.work]\n' + custom,
      ]) {
        fs.writeFileSync(config, body);
        expect(await turn()).toBe(UNATTENDED_CODEX_NOTICE);
      }
      fs.writeFileSync(config, 'model_provider = "work" # active\n[model_providers."work"]\n' + custom);
      expect(await turn()).toBeNull();
      for (const provider of ["ollama", "lmstudio", "amazon-bedrock", "amazon-bedrock-runtime", "gcp"]) {
        fs.writeFileSync(config, `model_provider = "${provider}"`);
        expect(await turn()).toBeNull();
      }
      const probe = vi.spyOn(nativeAccounts, "readNativeCodexAccount");
      try {
        fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-test" }));
        for (const store of ["auto", "keyring"]) {
          fs.writeFileSync(config, `cli_auth_credentials_store = "${store}"`);
          expect(unattendedSubscriptionRefusal("codex", { CODEX_HOME: codexHome })).toBe(UNATTENDED_CODEX_NOTICE);
          const ambient = { OPENAI_API_KEY: "sk-inherited" };
          expect(unattendedSubscriptionRefusal("codex", { CODEX_HOME: codexHome, ...ambient })).toBe(UNATTENDED_CODEX_NOTICE);
          probe.mockResolvedValue({ type: "chatgpt" });
          expect(await turn()).toBe(UNATTENDED_CODEX_NOTICE);
          expect(await turn(ambient)).toBe(UNATTENDED_CODEX_NOTICE);
          probe.mockResolvedValue(null);
          expect(await turn()).toBe(UNATTENDED_CODEX_NOTICE);
          expect(await turn(ambient)).toBeNull();
          probe.mockRejectedValue(new Error("locked"));
          expect(await turn()).toBe(UNATTENDED_CODEX_NOTICE);
          expect(await turn(ambient)).toBe(UNATTENDED_CODEX_NOTICE);
          probe.mockResolvedValue({ type: "apiKey" });
          expect(await turn()).toBeNull();
        }
      } finally {
        probe.mockRestore();
      }
      fs.unlinkSync(config);
      for (const auth_mode of ["bedrockApiKey", "bedrockAccessKeys"]) {
        fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ auth_mode }));
        expect(await turn()).toBeNull();
      }
      // Dry-resolved Codex proxy route: config.toml not written on disk yet, passed via codexConfigToml.
      const proxyToml = 'model_provider = "ade_proxy"\n[model_providers.ade_proxy]\nbase_url = "http://127.0.0.1:43123/v1"\nexperimental_bearer_token = "proxy-secret"\n';
      expect(await setup({}, { CODEX_HOME: path.join(root, "unwritten-proxy-home") }, undefined, proxyToml).turn({ provider: "codex", surface: "automation" })).toBeNull();
      expect(await setup({}, { CODEX_HOME: path.join(root, "unwritten-proxy-home") }, undefined, 'model_provider = "openai"\n').turn({ provider: "codex", surface: "automation" })).toBe(UNATTENDED_CODEX_NOTICE);
      fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ tokens, OPENAI_API_KEY: "sk-key" }));
      expect(await turn()).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses the executing lane and launch config for Claude key helpers without running them or allowing explicit OAuth", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-helper-"));
    const config = path.join(root, ".claude");
    const scout = { identityKey: "cto" } as const;
    try {
      fs.mkdirSync(config);
      fs.writeFileSync(path.join(config, "settings.json"), JSON.stringify({ apiKeyHelper: "get-work-key" }));
      expect(await setup({}, undefined, root).turn(scout)).toBeNull();
      expect(await setup({}, { CLAUDE_CONFIG_DIR: config }).turn({ surface: "automation" })).toBeNull();
      expect(await setup({ CLAUDE_CODE_OAUTH_TOKEN: "subscription" }, undefined, root).turn(scout)).toBe(UNATTENDED_CLAUDE_NOTICE);
      fs.writeFileSync(path.join(config, "settings.local.json"), JSON.stringify({ apiKeyHelper: " " }));
      expect(await setup({}, undefined, root).turn(scout)).toBe(UNATTENDED_CLAUDE_NOTICE);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("counts a Claude settings-file API, endpoint, Bedrock or Vertex route and keeps OAuth and bad settings refused", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-settings-route-"));
    const config = path.join(root, ".claude");
    const scout = { identityKey: "cto" } as const;
    // Keep the user's own Claude config out of the check.
    const isolated = { CLAUDE_CONFIG_DIR: path.join(root, "no-user-config") };
    const writeSettings = (body: unknown) => fs.writeFileSync(path.join(config, "settings.json"), typeof body === "string" ? body : JSON.stringify(body));
    try {
      fs.mkdirSync(config);
      // Process env alone has no route; the settings file's env supplies it.
      for (const env of [
        { ANTHROPIC_API_KEY: "sk-ant-api-settings" },
        { ANTHROPIC_AUTH_TOKEN: "sk-ant-api-settings" },
        { ANTHROPIC_BASE_URL: "https://gateway.example.org" },
        { CLAUDE_CODE_USE_BEDROCK: "1" },
        { CLAUDE_CODE_USE_VERTEX: "true" },
      ]) {
        writeSettings({ env });
        expect(claudeUnattendedRouteAllowedSync(isolated, root)).toBe(true);
        expect(unattendedSubscriptionRefusal("claude", isolated, root)).toBeNull();
        expect(await setup(isolated, undefined, root).turn(scout)).toBeNull();
      }

      // Explicit OAuth in either source refuses, even beside a settings route.
      writeSettings({ env: { ANTHROPIC_API_KEY: "sk-ant-api-settings" } });
      expect(await setup({ CLAUDE_CODE_OAUTH_TOKEN: "subscription" }, undefined, root).turn(scout)).toBe(UNATTENDED_CLAUDE_NOTICE);
      writeSettings({ env: { CLAUDE_CODE_OAUTH_TOKEN: "subscription", ANTHROPIC_BASE_URL: "https://gateway.example.org" } });
      expect(claudeUnattendedRouteAllowedSync(isolated, root)).toBe(false);
      expect(await setup({}, undefined, root).turn(scout)).toBe(UNATTENDED_CLAUDE_NOTICE);

      // An explicit empty value in settings clears an ambient key, leaving the login.
      writeSettings({ env: { ANTHROPIC_API_KEY: "" } });
      expect(await setup({ ANTHROPIC_API_KEY: "sk-ambient" }, undefined, root).turn(scout)).toBe(UNATTENDED_CLAUDE_NOTICE);

      // Unsupported, unreadable or non-string settings supply no route.
      for (const body of [
        '{ "env": { "ANTHROPIC_API_KEY": "sk-broken"',
        { env: { CLAUDE_CODE_USE_BEDROCK: "0" } },
        { env: { ANTHROPIC_API_KEY: true } },
        { env: { ANTHROPIC_BASE_URL: "file:///tmp/gateway" } },
      ]) {
        writeSettings(body);
        expect(claudeUnattendedRouteAllowedSync(isolated, root)).toBe(false);
        expect(await setup(isolated, undefined, root).turn(scout)).toBe(UNATTENDED_CLAUDE_NOTICE);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("allows API and custom routes on the executing computer and rejects OAuth credentials", async () => {
    for (const env of [{ ANTHROPIC_API_KEY: "key" }, { CLAUDE_CODE_USE_BEDROCK: "1" }, { CLAUDE_CODE_USE_VERTEX: "true" }]) {
      expect(await setup(env).turn({ identityKey: "cto" })).toBeNull();
    }
    const custom = setup({ CLAUDE_CODE_OAUTH_TOKEN: "host-token" }, {
      ANTHROPIC_BASE_URL: "https://example.org",
      CLAUDE_CODE_OAUTH_TOKEN: "",
    });
    expect(await custom.turn({ surface: "automation" })).toBeNull();
    expect(await setup({ ANTHROPIC_AUTH_TOKEN: "sk-ant-oat01-example" }).turn({ identityKey: "cto" })).toMatch(/Claude subscription/);
  });

  it("classifies Codex spend-cap billing as unknown when OPENAI_API_KEY is present", async () => {
    const seen: string[] = [];
    const check = vi.fn(async ({ billing }: { billing: string }) => {
      seen.push(billing);
      return { action: "allow" as const, message: null, noticeKey: null, capSource: "none" as const };
    });
    const signedInInstance = {
      id: "codex",
      provider: "codex" as const,
      label: "me@example.com",
      configHome: path.join(os.tmpdir(), "codex-billing-home"),
      isDefault: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      signedIn: true,
      account: { email: "me@example.com" },
    };
    const makeGate = (env: NodeJS.ProcessEnv) => createChatSpendCapGate({
      check,
      logger: { info: vi.fn(), warn: vi.fn() },
      env,
      resolveLaunchPlan: () => null,
      lookupInstance: () => signedInInstance,
      emitEvent: vi.fn(),
      emitRefusedUserMessage: vi.fn(),
      persist: vi.fn(),
    });
    const session = { id: "chat-billing", model: "gpt-5.4", provider: "codex" as const, surface: "work" as const };
    await makeGate({}).refuse({ session }, null);
    await makeGate({ OPENAI_API_KEY: "sk-openai" }).refuse({ session }, null);
    expect(seen).toEqual(["plan", "unknown"]);
  });
});
