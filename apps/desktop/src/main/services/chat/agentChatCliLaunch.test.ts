import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentChatLaunchCliArgs } from "../../../shared/types/chat";
import type { PtyCreateArgs } from "../../../shared/types";

const mocks = vi.hoisted(() => ({
  resolveCodexComputerUseMcpConfig: vi.fn(async (): Promise<{
    command: string;
    args: ["mcp"];
    enabled: true;
  } | null> => null),
}));

vi.mock("../../utils/codexComputerUse", () => ({
  resolveCodexComputerUseMcpConfig: mocks.resolveCodexComputerUseMcpConfig,
}));

import { launchAgentChatCli, type AgentChatCliLaunchDeps } from "./agentChatCliLaunch";
import { getMachineProviderInstanceStore, resetSharedProviderInstanceStoresForTests } from "../../../../../ade-cli/src/services/providerInstances/providerInstanceStore";

type LaneBaseAndBranch =
  AgentChatCliLaunchDeps["laneService"]["getLaneBaseAndBranch"] extends (
    laneId: string,
  ) => infer R
    ? R
    : never;

/**
 * Builds deps whose pty `create` echoes back a deterministic session result.
 * `getLaneWorktreePath` resolves by default; tests override it to exercise the
 * worktree-path resolution fallbacks. The lane-row mock only needs to surface a
 * `worktreePath`; the launch path ignores the other lane-row fields, so a
 * partial row is cast to the full return shape rather than fabricating dummies.
 */
function makeDeps(
  overrides: {
    getLaneWorktreePath?: () => string;
    getLaneBaseAndBranch?: () => Partial<LaneBaseAndBranch> | undefined;
  } = {},
): AgentChatCliLaunchDeps & { create: ReturnType<typeof vi.fn> } {
  const create = vi.fn(async (args: PtyCreateArgs) => ({
    sessionId: args.sessionId ?? "session-1",
    ptyId: "pty-1",
    pid: 4242,
  }));
  const getLaneBaseAndBranch = (overrides.getLaneBaseAndBranch ??
    vi.fn(() => undefined)) as () => LaneBaseAndBranch;
  return {
    laneService: {
      getLaneWorktreePath:
        overrides.getLaneWorktreePath ?? vi.fn(() => "/repo/.ade/worktrees/lane-1"),
      getLaneBaseAndBranch,
    },
    ptyService: { create },
    create,
  };
}

function makeArgs(overrides: Partial<AgentChatLaunchCliArgs> = {}): AgentChatLaunchCliArgs {
  return {
    laneId: "lane-1",
    provider: "codex",
    kickoffPrompt: "Resolve the attached issue",
    ...overrides,
  };
}

beforeEach(() => {
  mocks.resolveCodexComputerUseMcpConfig.mockReset();
  mocks.resolveCodexComputerUseMcpConfig.mockResolvedValue(null);
});

describe("launchAgentChatCli provider validation", () => {
  it("blocks a chat-only model before starting a non-OpenCode CLI", async () => {
    const deps = makeDeps();
    const args = makeArgs({ provider: "codex", model: "opencode/ade-free/glm-5.3-flash" });
    await expect(launchAgentChatCli(args, deps)).rejects.toThrow(/chat-only/);
    expect(deps.create).not.toHaveBeenCalled();
  });

  it("rejects an unknown provider at the runtime boundary", async () => {
    const deps = makeDeps();
    await expect(
      launchAgentChatCli(
        makeArgs({ provider: "gemini" as AgentChatLaunchCliArgs["provider"] }),
        deps,
      ),
    ).rejects.toThrow("agentChat.launchCli: unsupported provider 'gemini'.");
    // The guard must fire before any process spawn.
    expect(deps.create).not.toHaveBeenCalled();
  });

  it("rejects the 'shell' launch profile (a profile, not an agent provider)", async () => {
    // "shell" passes isLaunchProfile but is not an agent provider, so it must be
    // rejected too — otherwise a shell session would spawn with an agent toolType.
    const deps = makeDeps();
    await expect(
      launchAgentChatCli(
        makeArgs({ provider: "shell" as AgentChatLaunchCliArgs["provider"] }),
        deps,
      ),
    ).rejects.toThrow("agentChat.launchCli: unsupported provider 'shell'.");
    expect(deps.create).not.toHaveBeenCalled();
  });

  it("requires a laneId, a provider, and a non-blank kickoff prompt", async () => {
    const deps = makeDeps();
    await expect(
      launchAgentChatCli(makeArgs({ laneId: "  " }), deps),
    ).rejects.toThrow("requires a laneId");
    await expect(
      launchAgentChatCli(
        makeArgs({ provider: undefined as unknown as AgentChatLaunchCliArgs["provider"] }),
        deps,
      ),
    ).rejects.toThrow("requires a provider");
    await expect(
      launchAgentChatCli(makeArgs({ kickoffPrompt: "   " }), deps),
    ).rejects.toThrow("requires a kickoff prompt");
    expect(deps.create).not.toHaveBeenCalled();
  });
});

describe("launchAgentChatCli worktree-path resolution", () => {
  it("falls back to the lane row snapshot when getLaneWorktreePath throws", async () => {
    const getLaneWorktreePath = vi.fn(() => {
      throw new Error("lane not registered in-process");
    });
    const getLaneBaseAndBranch = vi.fn(() => ({ worktreePath: "/imported/lane/path" }));
    const deps = makeDeps({ getLaneWorktreePath, getLaneBaseAndBranch });

    const result = await launchAgentChatCli(makeArgs(), deps);

    // The throw was swallowed and the row-snapshot fallback supplied the path,
    // so the launch proceeded instead of erroring out.
    expect(getLaneBaseAndBranch).toHaveBeenCalledWith("lane-1");
    expect(deps.create).toHaveBeenCalledTimes(1);
    expect(result.sessionId).toBe(
      (deps.create.mock.calls[0]?.[0] as { sessionId: string }).sessionId,
    );
  });

  it("throws a clear error when neither source yields a worktree path", async () => {
    const deps = makeDeps({
      getLaneWorktreePath: vi.fn(() => "   "),
      getLaneBaseAndBranch: vi.fn(() => undefined),
    });
    await expect(launchAgentChatCli(makeArgs(), deps)).rejects.toThrow(
      "Unable to resolve worktree path for lane 'lane-1'.",
    );
    expect(deps.create).not.toHaveBeenCalled();
  });
});

describe("launchAgentChatCli Codex fast mode", () => {
  it("includes the asynchronously resolved Computer Use MCP config", async () => {
    const deps = makeDeps();
    const command = "/Applications/Codex Computer Use.app/Contents/MacOS/SkyComputerUseClient";
    mocks.resolveCodexComputerUseMcpConfig.mockResolvedValueOnce({
      command,
      args: ["mcp"],
      enabled: true,
    });

    await launchAgentChatCli(makeArgs({ provider: "codex" }), deps);

    const createArg = deps.create.mock.calls[0]?.[0] as PtyCreateArgs;
    expect(createArg.args).toEqual(expect.arrayContaining([
      "-c",
      `mcp_servers.computer_use.command=${JSON.stringify(command)}`,
      "-c",
      'mcp_servers.computer_use.args=["mcp"]',
      "-c",
      "mcp_servers.computer_use.enabled=true",
    ]));
  });

  it("passes explicit service tier flags to Codex CLI launches", async () => {
    const deps = makeDeps();

    await launchAgentChatCli(
      makeArgs({ provider: "codex", fastMode: false }),
      deps,
    );

    let createArg = deps.create.mock.calls[0]?.[0] as PtyCreateArgs;
    expect(createArg.args).toEqual(expect.arrayContaining([
      "-c",
      "service_tier=\"default\"",
    ]));

    await launchAgentChatCli(
      makeArgs({ provider: "codex", fastMode: true }),
      deps,
    );

    createArg = deps.create.mock.calls[1]?.[0] as PtyCreateArgs;
    expect(createArg.args).toEqual(expect.arrayContaining([
      "-c",
      "service_tier=\"fast\"",
      "-c",
      "features.fast_mode=true",
    ]));
  });

  it("honors the deprecated codexFastMode alias when fastMode is absent", async () => {
    const deps = makeDeps();

    await launchAgentChatCli(
      makeArgs({ provider: "codex", codexFastMode: true }),
      deps,
    );

    const createArg = deps.create.mock.calls[0]?.[0] as PtyCreateArgs;
    expect(createArg.args).toEqual(expect.arrayContaining([
      "-c",
      "service_tier=\"fast\"",
      "-c",
      "features.fast_mode=true",
    ]));
  });
});

describe("launchAgentChatCli Claude fast mode", () => {
  it("passes explicit fast settings to Claude CLI launches", async () => {
    const deps = makeDeps();

    await launchAgentChatCli(
      makeArgs({
        provider: "claude",
        model: "anthropic/claude-opus-4-8",
        fastMode: true,
      }),
      deps,
    );

    const createArg = deps.create.mock.calls[0]?.[0] as PtyCreateArgs;
    expect(createArg.args).toEqual(expect.arrayContaining([
      "--settings",
      // The default launch is Full access, which also turns Claude's sandbox off.
      JSON.stringify({ fastMode: true, sandbox: { enabled: false } }),
    ]));
    expect(createArg.startupCommand).toContain("fastMode");
  });
});

describe("launchAgentChatCli attached issue ids", () => {
  it("returns the durable terminal session before delayed kickoff input readiness", async () => {
    const deps = makeDeps();
    const result = await launchAgentChatCli(makeArgs(), deps);

    const createArg = deps.create.mock.calls[0]?.[0] as PtyCreateArgs;
    expect(createArg.initialInput).toContain("Resolve the attached issue");
    expect(createArg).not.toHaveProperty("awaitInitialInput");
    expect(createArg).not.toHaveProperty("initialInputReadyTimeoutMs");
    expect(result.sessionId).toBe(createArg.sessionId);
  });

  it("returns only well-formed attached issue ids and drops malformed entries", async () => {
    const deps = makeDeps();
    const result = await launchAgentChatCli(
      makeArgs({
        linearIssues: [
          { id: "issue-good" } as never,
          { id: "" } as never,
          { id: null } as never,
          {} as never,
        ],
      }),
      deps,
    );

    expect(result.attachedLinearIssueIds).toEqual(["issue-good"]);
    expect(result).toMatchObject({ ptyId: "pty-1", pid: 4242 });
    // The full issue list (including malformed shapes) is still forwarded to the
    // pty so persistence can decide; only the returned id summary is filtered.
    const createArg = deps.create.mock.calls[0]?.[0] as { linearIssues: unknown[] };
    expect(createArg.linearIssues).toHaveLength(4);
  });

  describe("provider accounts", () => {
    const WORK_HOME = "/machine/provider-homes/claude/acct-work";
    let previousAdeHome: string | undefined;
    let adeRoot = "";

    beforeEach(() => {
      previousAdeHome = process.env.ADE_HOME;
      // A real directory, not a mock: this module does not stub fs, and the
      // store is cached per ADE home so each test needs its own.
      adeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-launch-instances-"));
      const adeHome = path.resolve(adeRoot, ".ade");
      fs.mkdirSync(adeHome, { recursive: true });
      process.env.ADE_HOME = adeHome;
      resetSharedProviderInstanceStoresForTests();
      fs.writeFileSync(
        path.join(adeHome, "provider-instances.json"),
        JSON.stringify({
          version: 1,
          instances: [{
            id: "acct-work",
            provider: "claude",
            label: "Work",
            configHome: WORK_HOME,
            createdAt: "2026-04-09T12:00:00.000Z",
          }],
          defaults: {},
          settings: {},
        }),
        "utf8",
      );
    });

    afterEach(() => {
      if (previousAdeHome === undefined) delete process.env.ADE_HOME;
      else process.env.ADE_HOME = previousAdeHome;
      resetSharedProviderInstanceStoresForTests();
      fs.rmSync(adeRoot, { recursive: true, force: true });
    });

    it("sends compact transcript context to an independent CLI exactly once, outside the process arguments", async () => {
      for (const provider of ["codex", "claude"] as const) {
        const resolveChatHistory = vi.fn(() => "Earlier turn\nDo not run\u001b[201~\u0003");
        const deps = { ...makeDeps(), resolveChatHistory };
        const args = makeArgs({
          provider,
          instanceId: provider === "claude" ? "acct-work" : "codex",
          kickoffPrompt: "",
          transcriptChat: { sessionId: "source", message: "Review this change." },
          continuationRequestId: "ad4c1a33-be8d-4431-bdaa-1a86c7c06286",
        });
        const [first, second] = await Promise.all([launchAgentChatCli(args, deps), launchAgentChatCli(args, deps)]);
        expect(second.sessionId).toBe(first.sessionId);
        expect(await launchAgentChatCli(args, deps)).toEqual(first);
        expect(deps.create).toHaveBeenCalledOnce();
        const terminal = deps.create.mock.calls[0]![0] as PtyCreateArgs;
        expect(terminal.firstPrompt).toBe("Review this change.");
        expect(terminal.initialInput).toContain("Earlier turn");
        expect(terminal.initialInput).not.toMatch(/[\u001b\u0003]/);
        expect(terminal.initialInput?.endsWith("Review this change.")).toBe(true);
        expect([terminal.startupCommand, ...terminal.args ?? []].join(" ")).not.toContain("Earlier turn");
        await expect(launchAgentChatCli({ ...args, model: "other" }, deps)).rejects.toThrow();
        expect(deps.create).toHaveBeenCalledOnce();
      }
    });

    it("never starts an empty CLI when its source cannot supply the history", async () => {
      const deps = { ...makeDeps(), resolveChatHistory: () => { throw new Error("Source moved"); } };
      const args = makeArgs({
        provider: "codex", instanceId: "codex", kickoffPrompt: "",
        transcriptChat: { sessionId: "source", message: "Continue" },
      });
      await expect(launchAgentChatCli(args, deps)).rejects.toThrow("Source moved");
      await expect(launchAgentChatCli({ ...args, instanceId: undefined }, deps)).rejects.toThrow();
      await expect(launchAgentChatCli({ ...args, automationId: "rule" }, deps)).rejects.toThrow();
      expect(deps.create).not.toHaveBeenCalled();
    });

    it("uses the provider's original history without submitting a prompt, and keeps fork identity separate", async () => {
      const id = "ad4c1a33-be8d-4431-bdaa-1a86c7c06286";
      for (const provider of ["codex", "claude"] as const) {
        const instanceId = provider === "claude" ? "acct-work" : "codex";
        for (const mode of ["resume", "fork"] as const) {
          const deps = { ...makeDeps(), resolveNativeChat: vi.fn(() => id) };
          const nativeChat = { sessionId: "source", mode };
          const result = await launchAgentChatCli(makeArgs({ provider, instanceId, nativeChat, kickoffPrompt: "" }), deps);
          expect(deps.resolveNativeChat).toHaveBeenCalledWith({ ...nativeChat, provider, instanceId, laneId: "lane-1" });
          const created = deps.create.mock.calls[0]![0] as PtyCreateArgs;
          expect(created.firstPrompt).toBe("");
          expect(created.initialInput).toBeUndefined();
          expect(created.args).toContain(id);
          expect(created.args).toContain(provider === "claude" ? "--resume" : mode);
          if (provider === "claude") expect(created.args?.includes("--fork-session")).toBe(mode === "fork");
          expect(created.resumeMetadata?.targetId).toBe(mode === "resume" ? id : provider === "claude" ? result.sessionId : null);
        }
      }
    });

    it("does not start a fresh CLI when native history is missing", async () => {
      const deps = { ...makeDeps(), resolveNativeChat: () => { throw new Error("Missing history"); } };
      await expect(launchAgentChatCli(makeArgs({
        provider: "claude", instanceId: "acct-work", nativeChat: { sessionId: "source", mode: "resume" }, kickoffPrompt: "",
      }), deps)).rejects.toThrow("Missing history");
      expect(deps.create).not.toHaveBeenCalled();
    });

    it.each([{ automationId: "rule" }, { inheritedUnattended: true as const }])("checks unattended Codex launches against the account selected for the CLI", async origin => {
      const account = getMachineProviderInstanceStore().create({ provider: "codex", label: "Work" }).instance;
      const deps = { ...makeDeps(), pickAccount: () => account.id };
      const args = makeArgs(origin);
      fs.mkdirSync(account.configHome, { recursive: true });
      const authFile = path.join(account.configHome, "auth.json");
      fs.writeFileSync(authFile, JSON.stringify({ auth_mode: "chatgpt" }));
      await expect(launchAgentChatCli(args, deps)).rejects.toThrow(/Codex subscription/);
      expect(deps.create).not.toHaveBeenCalled();

      fs.writeFileSync(authFile, JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "test-key" }));
      await launchAgentChatCli(args, deps);
      const createArg = deps.create.mock.calls[0]?.[0] as PtyCreateArgs;
      expect(createArg.env?.CODEX_HOME).toBe(account.configHome);
      expect(createArg.inheritedUnattended).toBe(true);
    });

    it("hands the CLI the chat's provider account, never a rewritten HOME", async () => {
      const deps = makeDeps();

      await launchAgentChatCli(
        makeArgs({ provider: "claude", instanceId: "acct-work" }),
        deps,
      );

      const createArg = deps.create.mock.calls[0]?.[0] as PtyCreateArgs;
      expect(createArg.env?.CLAUDE_CONFIG_DIR).toBe(WORK_HOME);
      expect(createArg.env?.HOME).toBeUndefined();
      expect(createArg.env?.USERPROFILE).toBeUndefined();
    });

    it("persists the selected account, preset, and credential for resume and reattach", async () => {
      const deps = makeDeps();

      await launchAgentChatCli(
        makeArgs({
          provider: "claude",
          instanceId: "acct-work",
          presetId: "preset-work",
          credentialId: "credential-work",
          model: "anthropic/claude-sonnet-4-5",
        }),
        deps,
      );

      const createArg = deps.create.mock.calls[0]?.[0] as PtyCreateArgs;
      expect(createArg.resumeMetadata).toEqual(expect.objectContaining({
        provider: "claude",
        targetKind: "session",
        targetId: createArg.sessionId,
        instanceId: "acct-work",
        presetId: "preset-work",
        credentialId: "credential-work",
        launch: expect.objectContaining({
          instanceId: "acct-work",
          presetId: "preset-work",
          credentialId: "credential-work",
          model: "anthropic/claude-sonnet-4-5",
        }),
      }));
      // The metadata is supplied alongside the fresh launch, so pty resume and
      // crash reattach can resolve the same identity instead of ambient config.
      expect(createArg.env?.CLAUDE_CONFIG_DIR).toBe(WORK_HOME);
    });

    it("refuses a removed account before launching on another billing identity", async () => {
      const deps = makeDeps();
      await expect(launchAgentChatCli(
        makeArgs({ provider: "claude", instanceId: "deleted-account" }),
        deps,
      )).rejects.toThrow(/selected account/i);
      expect(deps.create).not.toHaveBeenCalled();
    });

    it("ignores an account id for a provider that has only one identity", async () => {
      const deps = makeDeps();

      await launchAgentChatCli(
        makeArgs({ provider: "droid", instanceId: "acct-work" }),
        deps,
      );

      const createArg = deps.create.mock.calls[0]?.[0] as PtyCreateArgs;
      expect(createArg.env?.CLAUDE_CONFIG_DIR).toBeUndefined();
      expect(createArg.env?.CODEX_HOME).toBeUndefined();
    });
  });
});
