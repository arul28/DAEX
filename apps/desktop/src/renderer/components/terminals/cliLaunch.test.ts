import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildClaudeForkLaunchCommand,
  buildTrackedCliLaunchCommand,
  buildTrackedCliResumeLaunchCommand,
  buildTrackedCliResumeCommand,
  buildTrackedCliStartupCommand,
  resolveCleanShellLaunchFields,
  resolvePiCliModelForLaunch,
  piSdkToolPolicyForPermissionMode,
  piToolsForPermissionMode,
} from "./cliLaunch";
// Built inside each test: the file runs as Linux, and the guidance lists only the skills the host can run.

const originalPlatform = process.platform;

function withProcessPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const previousPlatform = process.platform;
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, "platform", { value: previousPlatform, configurable: true });
  }
}

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
});

afterEach(() => {
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
});

describe("resolveCleanShellLaunchFields", () => {

  it("starts Windows PowerShell without profile scripts", () => {
    expect(resolveCleanShellLaunchFields({ platform: "win32", comSpec: "cmd.exe" })).toEqual({
      command: "powershell.exe",
      args: ["-NoLogo", "-NoProfile"],
    });
  });

  it("honors native PowerShell 7, cmd, and Git Bash shell selections", () => {
    expect(resolveCleanShellLaunchFields({
      platform: "win32",
      shell: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    })).toEqual({
      command: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      args: ["-NoLogo", "-NoProfile"],
    });
    expect(resolveCleanShellLaunchFields({ platform: "win32", shell: "cmd.exe" })).toEqual({
      command: "cmd.exe",
      args: ["/d"],
    });
    expect(resolveCleanShellLaunchFields({
      platform: "win32",
      shell: '"C:\\Program Files\\Git\\bin\\bash.exe"',
    })).toEqual({
      command: "C:\\Program Files\\Git\\bin\\bash.exe",
      args: ["--noprofile", "--norc"],
      env: { BASH_ENV: "" },
    });
    expect(resolveCleanShellLaunchFields({
      platform: "win32",
      shell: "D:\\PortableGit\\usr\\bin\\bash.exe",
    })).toEqual({
      command: "D:\\PortableGit\\usr\\bin\\bash.exe",
      args: ["--noprofile", "--norc"],
      env: { BASH_ENV: "" },
    });
  });

  it("does not treat WSL or an ambiguous bash alias as a native Windows shell", () => {
    expect(resolveCleanShellLaunchFields({ platform: "win32", shell: "wsl.exe" })).toEqual({
      command: "powershell.exe",
      args: ["-NoLogo", "-NoProfile"],
    });
    expect(resolveCleanShellLaunchFields({ platform: "win32", shell: "bash.exe" })).toEqual({
      command: "powershell.exe",
      args: ["-NoLogo", "-NoProfile"],
    });
    for (const shell of [
      "\\\\wsl$\\Ubuntu\\usr\\bin\\bash.exe",
      "\\\\wsl.localhost\\Ubuntu\\usr\\bin\\bash.exe",
    ]) {
      expect(resolveCleanShellLaunchFields({ platform: "win32", shell })).toEqual({
        command: "powershell.exe",
        args: ["-NoLogo", "-NoProfile"],
      });
    }
  });
});

describe("piSdkToolPolicyForPermissionMode", () => {
  it("keeps plan mode read-only and states it, rather than leaving it inferred", () => {
    const plan = piSdkToolPolicyForPermissionMode("plan", "linux");
    // The shells come along; a read-only worker runs only commands that read.
    expect(plan.tools).toEqual(["read", "grep", "find", "ls", "bash"]);
    expect(piSdkToolPolicyForPermissionMode("plan", "win32").tools).toEqual(["read", "grep", "find", "ls", "bash", "powershell"]);
    expect(plan.approvalTools).toEqual([]);
    // Chat gates real capabilities (extension loading) on this flag, so it must
    // not be re-derived from the tool list.
    expect(plan.readOnly).toBe(true);
    // An MCP tool can change anything, so plan mode starts no MCP server.
    expect(plan.mcp).toBe("off");
  });

  it("offers the write tools behind an approval card for the ask-first modes", () => {
    for (const mode of ["default", "auto", "config-toml"] as const) {
      const policy = piSdkToolPolicyForPermissionMode(mode, "linux");
      expect(policy.tools).toEqual(["read", "bash", "edit", "write", "grep", "find", "ls"]);
      expect(policy.approvalTools).toEqual(["bash", "edit", "write"]);
      expect(policy.readOnly).toBe(false);
      expect(policy.mcp).toBe("ask");
    }
    // On Windows the shell is PowerShell too, behind the same card as bash.
    const windows = piSdkToolPolicyForPermissionMode("default", "win32");
    expect(windows.tools).toContain("powershell");
    expect(windows.approvalTools).toEqual(["bash", "powershell", "edit", "write"]);
  });

  it("pre-approves the modes the user already widened, and never gates a tool it withholds", () => {
    expect(piSdkToolPolicyForPermissionMode("full-auto", "linux")).toMatchObject({ approvalTools: [], readOnly: false, mcp: "allow" });
    expect(piSdkToolPolicyForPermissionMode("edit", "linux")).toMatchObject({
      tools: ["read", "edit", "write", "grep", "find", "ls"],
      approvalTools: [],
      // Edit mode allows edits, but an MCP call can do anything, so it asks.
      mcp: "ask",
    });
    for (const mode of ["default", "auto", "config-toml", "edit", "plan", "full-auto"] as const) {
      const policy = piSdkToolPolicyForPermissionMode(mode, "win32");
      expect(policy.approvalTools.every((tool) => policy.tools.includes(tool))).toBe(true);
    }
  });

  it("marks exactly the modes that may load extensions, since extension tools cannot be gated", () => {
    // Chat loads Pi extensions only where the mode grants its tools outright.
    // A read-only or ask-first mode makes a promise an ungated extension tool
    // would break, so those must stay identifiable from the policy alone.
    const grantsOutright = (mode: Parameters<typeof piSdkToolPolicyForPermissionMode>[0]) => {
      const policy = piSdkToolPolicyForPermissionMode(mode);
      return !policy.readOnly && policy.approvalTools.length === 0;
    };
    expect(grantsOutright("edit")).toBe(true);
    expect(grantsOutright("full-auto")).toBe(true);
    expect(grantsOutright("plan")).toBe(false);
    for (const mode of ["default", "auto", "config-toml"] as const) {
      expect(grantsOutright(mode)).toBe(false);
    }
  });

  it("leaves the tracked-terminal mapping stricter, because a CLI has no approval gate", () => {
    expect(piToolsForPermissionMode("default")).toEqual(["read", "grep", "find", "ls"]);
    expect(piSdkToolPolicyForPermissionMode("default", "linux").tools).toContain("bash");
  });
});

describe("buildTrackedCliStartupCommand", () => {

  describe("claude provider", () => {
    it("adds --dangerously-skip-permissions for full-auto", () => {
      const command = buildTrackedCliStartupCommand({ provider: "claude", permissionMode: "full-auto" });
      expect(command).toContain("--dangerously-skip-permissions");
      expect(command).not.toContain("--append-system-prompt");
    });

    it("adds --permission-mode plan for plan (else branch)", () => {
      const command = buildTrackedCliStartupCommand({ provider: "claude", permissionMode: "plan" });
      expect(command).toContain("--permission-mode plan");
      expect(command).not.toContain("--append-system-prompt");
    });

    it("keeps the Claude prompt in argv on POSIX and off the command line on Windows", () => {
      const args = {
        provider: "claude" as const,
        permissionMode: "default" as const,
        initialPrompt: "Ship the %USERPROFILE% fix\nand explain it",
      };

      withProcessPlatform("darwin", () => {
        const launch = buildTrackedCliLaunchCommand(args);
        expect(launch.args).toContain(args.initialPrompt);
        expect(launch.initialInput).toBeUndefined();
      });

      // On Windows a bare `claude` that resolves to a shim is spawned through
      // `cmd.exe /d /s /c "…"`, which expands `%USERPROFILE%`, flattens the
      // newline to a space, and hard-fails past 8191 characters. The ~2KB
      // guidance blob already eats a quarter of that budget.
      withProcessPlatform("win32", () => {
        const launch = buildTrackedCliLaunchCommand(args);
        expect(launch.args).not.toContain(args.initialPrompt);
        expect(launch.startupCommand).not.toContain("Ship the");
        expect(launch.initialInput).toBe(args.initialPrompt);
        expect(launch.initialInputDelayMs).toBe(750);
      });
    });

  });

  describe("codex provider", () => {
    it("adds the dangerous bypass flag for full-auto", () => {
      const command = buildTrackedCliStartupCommand({ provider: "codex", permissionMode: "full-auto" });
      expect(command).toContain("codex --no-alt-screen --dangerously-bypass-approvals-and-sandbox");
      expect(command).not.toContain("control plane for ADE state");
    });

    it("does not synthesize Codex MCP server config for any permission preset", () => {
      const modes = ["default", "plan", "edit", "full-auto", "config-toml"] as const;
      for (const permissionMode of modes) {
        const launch = buildTrackedCliLaunchCommand({ provider: "codex", permissionMode });
        expect(launch.args.join("\n")).not.toContain("mcp_servers.");
        expect(launch.startupCommand).not.toContain("mcp_servers.");
      }
    });

    it("injects the signed Computer Use MCP client only when main selects it", () => {
      const command = "/Users/test/.codex/computer-use/Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient";
      const launch = buildTrackedCliLaunchCommand({
        provider: "codex",
        permissionMode: "default",
        codexComputerUse: { command, args: ["mcp"] },
      });
      expect(launch.args).toEqual(expect.arrayContaining([
        "-c",
        `mcp_servers.computer_use.command=${JSON.stringify(command)}`,
        "-c",
        'mcp_servers.computer_use.args=["mcp"]',
        "-c",
        "mcp_servers.computer_use.enabled=true",
      ]));
      expect(launch.startupCommand).toContain("mcp_servers.computer_use.command");
      expect(launch.startupCommand).not.toContain("mcp_servers.computer-use");

      const resumed = buildTrackedCliResumeCommand({
        provider: "codex",
        targetKind: "thread",
        targetId: "thread-cu",
        launch: { permissionMode: "default" },
      }, { codexComputerUse: { command, args: ["mcp"] } });
      expect(resumed).toContain("mcp_servers.computer_use.command");
      expect(resumed).toContain("resume thread-cu");
    });

    it("adds on-request approval and workspace-write sandbox for edit", () => {
      const command = buildTrackedCliStartupCommand({ provider: "codex", permissionMode: "edit" });
      expect(command).toContain("codex --no-alt-screen --sandbox workspace-write -c sandbox_workspace_write.network_access=true --ask-for-approval on-request");
      expect(command).not.toContain("control plane for ADE state");
    });

    it("adds on-request approval and read-only sandbox for plan", () => {
      const command = buildTrackedCliStartupCommand({ provider: "codex", permissionMode: "plan" });
      expect(command).toContain("codex --no-alt-screen --sandbox read-only --ask-for-approval on-request");
      expect(command).not.toContain("control plane for ADE state");
    });

  });

  describe("additional CLI providers", () => {

    // `--continue` means "the most recent session for this directory". Since
    // chat and the tracked CLI share one native Pi store, that could be another
    // terminal's session or an ADE chat's — terminals were silently reopening
    // days-old transcripts. With no captured id, start fresh instead.

    it("keeps Pi launches direct on Windows and preserves encoded model ids", () => {
      expect(resolvePiCliModelForLaunch(`pi/openrouter/${encodeURIComponent("org/model")}`)).toBe("openrouter/org%2Fmodel");
      withProcessPlatform("win32", () => {
        const launch = buildTrackedCliLaunchCommand({
          provider: "pi",
          permissionMode: "plan",
          model: `pi/openrouter/${encodeURIComponent("org/model")}`,
          reasoningEffort: "medium",
          initialPrompt: "Continue in C:\\Program Files\\ADE's $lane %TEMP% & café",
        });
        expect(launch.command).toBe("pi");
        expect(launch.args.slice(0, 4)).toEqual(["--model", "openrouter/org%2Fmodel", "--thinking", "medium"]);
        expect(launch.args).toContain("--append-system-prompt");
        expect(launch.startupCommand).not.toContain("C:\\Program Files");
        expect(launch.initialInput).toContain("C:\\Program Files\\ADE's $lane %TEMP% & café");
      });
    });

    it("launches Droid through PowerShell on Windows with the prompt off the command line", () => {
      withProcessPlatform("win32", () => {
        const launch = buildTrackedCliLaunchCommand({
          provider: "droid",
          permissionMode: "edit",
          model: "droid/claude-sonnet-5",
          reasoningEffort: "high",
          initialPrompt: "Run the Droid path.",
        });
        expect(launch.command).toBe("powershell.exe");
        expect(launch.args).toEqual(["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", launch.startupCommand]);
        expect(launch.startupCommand).toContain("$env:ADE_DROID_SETTINGS");
        expect(launch.startupCommand).toContain(
          "[System.IO.File]::WriteAllText($env:ADE_DROID_SETTINGS",
        );
        expect(launch.startupCommand).toContain(
          "[System.Text.UTF8Encoding]::new($false)",
        );
        expect(launch.startupCommand).not.toContain("Set-Content");
        expect(launch.startupCommand).toContain("& 'droid' '--settings' $env:ADE_DROID_SETTINGS");
        expect(launch.startupCommand).toContain("\"model\":\"claude-sonnet-5\"");
        // `& 'droid' … '<multi-line>'` reaches a droid.cmd shim truncated at the
        // first newline, and the ADE preamble is always multi-line, so the whole
        // prompt used to be lost. It rides the PTY instead now.
        expect(launch.startupCommand).not.toContain("Run the Droid path.");
        expect(launch.initialInput).toBe("Run the Droid path.");
        expect(launch.initialInputDelayMs).toBe(750);
        // DAEX's guidance is Droid's system prompt, from a temp file the line
        // writes from one base64 line (no newline a typed fallback could submit).
        expect(launch.startupCommand).toContain("'--append-system-prompt-file' $env:ADE_DROID_GUIDANCE");
        const encoded = /FromBase64String\('([^']+)'\)/.exec(launch.startupCommand)?.[1] ?? "";
        expect(Buffer.from(encoded, "base64").toString("utf8")).toContain("DAEX session guidance");
        expect(launch.startupCommand).not.toContain("\n");
      });
    });

  });

});

describe("tracked CLI resume helpers", () => {
  it("keeps the prompt out of the Windows Droid resume command line", () => {
    const prompt = "Continue in C:\\Program Files\\ADE's $lane %TEMP% & café\nsecond line";
    const launch = buildTrackedCliResumeLaunchCommand({
      provider: "droid",
      targetKind: "session",
      targetId: "droid-session-1",
      launch: { permissionMode: "edit", model: "droid/claude-sonnet-5" },
    }, { prompt }, { platform: "win32" });

    expect(launch.command).toBe("powershell.exe");
    expect(launch.args.slice(0, 5)).toEqual([
      "-NoLogo",
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
    ]);
    // Quoting was never the problem: PowerShell hands argv to a droid.cmd shim
    // that truncates the value at the first newline and expands %TEMP% on the
    // way through. The resume path re-sends the text over the PTY instead.
    expect(launch.startupCommand).not.toContain("Continue in");
    expect(launch.startupCommand).not.toContain("%TEMP%");
    expect(launch.initialInput).toBe(prompt);
    expect(launch.startupCommand).toContain("& 'droid' '--settings' $env:ADE_DROID_SETTINGS '--resume' 'droid-session-1'");
    expect(launch.startupCommand).toContain("[System.Text.UTF8Encoding]::new($false)");
    expect(launch.startupCommand).not.toContain("Set-Content");
    expect(launch.startupCommand).not.toContain("$(mktemp");
    expect(launch.startupCommand).not.toContain("ADE_DROID_SETTINGS=\"");
  });

  it("keeps Pi resume launches direct while moving the prompt off Windows argv", () => {
    const prompt = "Continue in C:\\Program Files\\ADE's $lane %TEMP% & café";
    const launch = buildTrackedCliResumeLaunchCommand({
      provider: "pi",
      targetKind: "session",
      targetId: "pi-session-1",
      launch: { permissionMode: "plan", model: "pi/openai/gpt-5.4", reasoningEffort: "medium" },
    }, { prompt }, { platform: "win32" });

    expect(launch.command).toBe("pi");
    expect(launch.args).toEqual([
      "--model", "openai/gpt-5.4",
      "--thinking", "medium",
      "--tools", "read,grep,find,ls", "--no-mcp",
      "--tui-mode", "regular",
      "--session", "pi-session-1",
    ]);
    expect(launch.initialInput).toBe(prompt);
    expect(launch.initialInputDelayMs).toBe(750);
    expect(launch.startupCommand).toContain("pi --model \"openai/gpt-5.4\" --thinking medium --tools read,grep,find,ls --no-mcp --tui-mode regular --session pi-session-1");
    expect(launch.startupCommand).not.toContain("Continue in");
    expect(launch.startupCommand).not.toContain("%TEMP%");
    expect(launch.startupCommand).not.toContain("powershell");
    expect(launch.startupCommand).not.toContain("-lc");
  });

  it("preserves Codex native approval and sandbox pairs without escalating access", () => {
    expect(buildTrackedCliResumeCommand({
      provider: "codex",
      targetKind: "thread",
      targetId: "thread-danger-on-request",
      launch: {
        permissionMode: "full-auto",
        codexApprovalPolicy: "on-request",
        codexSandbox: "danger-full-access",
        codexConfigSource: "flags",
      },
    })).toBe(
      "codex --no-alt-screen --sandbox danger-full-access --ask-for-approval on-request resume thread-danger-on-request",
    );

    expect(buildTrackedCliResumeCommand({
      provider: "codex",
      targetKind: "thread",
      targetId: "thread-workspace-on-request",
      launch: {
        codexApprovalPolicy: "on-request",
        codexSandbox: "workspace-write",
        codexConfigSource: "flags",
      },
    })).toBe(
      "codex --no-alt-screen --sandbox workspace-write -c sandbox_workspace_write.network_access=true --ask-for-approval on-request resume thread-workspace-on-request",
    );
  });

  it("rejects unsupported resume permission/provider combinations", () => {
    expect(() => buildTrackedCliResumeCommand({
      provider: "claude",
      targetKind: "session",
      targetId: "claude-session-1",
      launch: { permissionMode: "config-toml" },
    })).toThrow("config-toml is only supported for Codex");
  });

});

describe("provider account (instance) launch env", () => {

  it("points a fresh Claude launch at the account's config home", () => {
    const launch = buildTrackedCliLaunchCommand({
      provider: "claude",
      permissionMode: "full-auto",
      instance: { id: "acct-work", provider: "claude", configHome: "/home/dev/.claude-work" },
    });
    expect(launch.env?.CLAUDE_CONFIG_DIR).toBe("/home/dev/.claude-work");
    expect(launch.env?.CODEX_HOME).toBeUndefined();
    expect(launch.env?.HOME).toBeUndefined();
    expect(launch.env?.USERPROFILE).toBeUndefined();
  });

  it("refuses an account belonging to a different provider", () => {
    const launch = buildTrackedCliLaunchCommand({
      provider: "codex",
      permissionMode: "full-auto",
      instance: { id: "acct-work", provider: "claude", configHome: "/home/dev/.claude-work" },
    });
    expect(launch.env?.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(launch.env?.CODEX_HOME).toBeUndefined();
  });

});

describe("Claude fork with a pre-assigned id", () => {
  const source = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const fork = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const metadata = {
    provider: "claude" as const,
    targetKind: "session" as const,
    targetId: source,
    launch: { permissionMode: "default" as const },
  };

  it("rejects a non-Claude source, a missing source id, and a non-UUID new id", () => {
    expect(() => buildClaudeForkLaunchCommand({ ...metadata, provider: "codex", targetKind: "thread" }, fork)).toThrow(/Claude/);
    expect(() => buildClaudeForkLaunchCommand({ ...metadata, targetId: null }, fork)).toThrow(/source session id/);
    expect(() => buildClaudeForkLaunchCommand(metadata, "not-a-uuid")).toThrow(/UUID/);
  });

});
