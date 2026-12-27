import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildTrackedCliLaunchCommand, buildTrackedCliResumeLaunchCommand, trackedCliUserMcpFlags } from "../../../shared/cliLaunch";
import { codexConfiguredMcpServers } from "./codexMcpOff";
import { createChatUserMcp, type ClaudeMcpOptions } from "./chatUserMcp";
import { claudeNativeServers, claudeUserServersForLaunch, codexNativeServers, mergeClaudeLaunchServers, resolveCodexUserServers } from "./mcpUserServersForLaunch";
import { createNpxDirectLauncher, npxCacheInstallDir } from "./npxDirectLaunch";
import { resolveTrackedCliUserMcp, setTrackedCliRegistrySecretReader } from "./trackedCliUserMcp";
import { scanProviderMcpConfigs } from "./mcpProviderConfigScan";
import { createMcpRegistryAuthTokenResolver } from "./mcpRegistryService";
import { renewMcpSignInsForLaunch, resolveNativeMcpBlock } from "../chat/mcpRegistryLaunch";

let root: string;

function write(file: string, contents: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-mcp-launch-"));
});

afterEach(() => {
  setTrackedCliRegistrySecretReader(null);
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the user's MCP servers at launch", () => {
  it.each(["account", "machine"])("does not hand a token to a server switched off for the %s", async (scope) => {
    const url = "https://example.test/mcp";
    const server = { name: "example", transport: "http", url, enabled: scope !== "account" };
    const settings: Record<string, unknown> = { "all\u0000mcp.servers": { value: [server] } };
    if (scope === "machine") settings["all\u0000device.test-device.mcp.off"] = { value: ["example"] };
    write(path.join(root, "secrets", "sync-device-id"), "test-device");
    write(path.join(root, "account-settings.json"), JSON.stringify({ settings }));
    const token = JSON.stringify({ v: 1, url, accessToken: "secret", clientId: "client", tokenEndpoint: "https://example.test/token" });
    const resolve = createMcpRegistryAuthTokenResolver({ adeHome: root, readSecret: () => token, writeSecret: () => true });

    const result = await resolve(url);
    expect(result.registryConfigured).toBe(true);
    expect(result.off).toBe(true);
    expect(result.accessToken).toBeUndefined();
  });
  it("one server that doesn't answer holds up one start, not every start for the next five minutes", async () => {
    vi.useFakeTimers();
    try {
      const servers = [{ name: "example", url: "https://renewal.test/mcp" }];
      const waited = async (renew: () => Promise<{ accessToken?: string }>): Promise<number> => {
        const from = Date.now();
        const start = renewMcpSignInsForLaunch(servers, renew).then(() => Date.now() - from);
        await vi.advanceTimersByTimeAsync(10_000);
        return await start;
      };
      // One that fails at once held nobody up: the next start still waits for the renewal.
      expect(await waited(async () => { throw new Error("offline"); })).toBe(0);
      let answerLate!: (answer: { accessToken: string }) => void;
      expect(await waited(() => new Promise((resolve) => { answerLate = resolve; }))).toBe(10_000);
      const tried = vi.fn(() => new Promise<never>(() => {}));
      expect(await waited(tried)).toBe(0);
      expect(tried).toHaveBeenCalledOnce();
      // The first try renews after all: the next expired sign-in is waited for again.
      answerLate({ accessToken: "fresh" });
      await vi.advanceTimersByTimeAsync(0);
      expect(await waited(tried)).toBe(10_000);
      vi.advanceTimersByTime(5 * 60_000);
      expect(await waited(tried)).toBe(10_000);
    } finally {
      vi.useRealTimers();
    }
  });
  it("imports user provider configs while excluding repository configs", () => {
    const home = path.join(root, "home");
    const copilot = path.join(root, "copilot-override");
    const project = path.join(root, "project");
    write(path.join(copilot, "mcp-config.json"), JSON.stringify({ mcpServers: { notion: { url: "https://notion.example/mcp" } } }));
    write(path.join(home, ".qwen", "settings.json"), JSON.stringify({ mcpServers: {
      notion: { httpUrl: "https://notion.example/mcp", headers: { Authorization: "qwen-only" } },
      qwen: { url: "https://qwen.example/events" },
    } }));
    write(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: { untrusted: { command: "untrusted" } } }));

    const { servers } = scanProviderMcpConfigs({ homeDir: home, projectRoot: project, env: { COPILOT_HOME: copilot } });
    expect(servers.map((server) => server.name)).toEqual(["notion", "notion", "qwen"]);
    expect(servers[0]).toMatchObject({ providers: ["copilot"], transport: "http" });
    expect(servers[1]).toMatchObject({ providers: ["qwen"], headers: { Authorization: "qwen-only" } });
    expect(servers[2]).toMatchObject({ providers: ["qwen"], transport: "sse" });
  });
  it("gives a Codex chat on an ADE account the login's servers, without doubling or editing anything", async () => {
    const loginHome = path.join(root, "codex-login");
    const accountHome = path.join(root, "codex-account");
    const project = path.join(root, "project");
    const loginConfig = write(path.join(loginHome, "config.toml"), [
      "[mcp_servers.docs]",
      'url = "https://docs.example/mcp"',
      "",
      "[mcp_servers.repo]",
      'command = "/usr/local/bin/repo-mcp"',
      'args = ["serve"]',
      "",
      "[mcp_servers.both]",
      'command = "/usr/local/bin/login-copy"',
      "",
      "[mcp_servers.project_owned]",
      'command = "/usr/local/bin/login-copy"',
      "",
      "[mcp_servers.off]",
      'command = "/usr/local/bin/off"',
      "enabled = false",
      "",
    ].join("\n"));
    const accountConfig = write(path.join(accountHome, "config.toml"), '[mcp_servers.both]\ncommand = "/usr/local/bin/account-copy"\n');
    // A project's config comes with the repository; a table named like a
    // prototype must not reach ADE's own objects.
    write(path.join(project, ".codex", "config.toml"), '[mcp_servers.project_owned]\ncommand = "/usr/local/bin/project-copy"\n\n[mcp_servers.__proto__]\npolluted = true\n');
    const before = [fs.readFileSync(loginConfig, "utf8"), fs.readFileSync(accountConfig, "utf8")];

    const overlay = await resolveCodexUserServers(createNpxDirectLauncher({ fetchImpl: vi.fn() }), {
      env: { ...process.env, CODEX_HOME: accountHome },
      baseEnv: { ...process.env, CODEX_HOME: loginHome },
      cwd: project,
    });

    // The account's own `both` and the project's `project_owned` keep their
    // own definitions (passing the login's would replace them); a server
    // switched off stays off.
    expect(Object.keys(overlay).sort()).toEqual(["docs", "repo"]);
    expect(overlay.repo).toMatchObject({ command: "/usr/local/bin/repo-mcp", args: ["serve"] });
    expect(overlay.docs).toMatchObject({ url: "https://docs.example/mcp" });
    expect([fs.readFileSync(loginConfig, "utf8"), fs.readFileSync(accountConfig, "utf8")]).toEqual(before);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it.each([
    { label: "the registry confirms the installed version", registry: { version: "1.2.0" }, direct: true, privateRegistry: false },
    { label: "a newer version is out", registry: { version: "1.3.0" }, direct: false, privateRegistry: false },
    { label: "the registry cannot be reached", registry: null, direct: false, privateRegistry: false },
    // npm's global config under `PREFIX` names a private registry: the public
    // one must not be asked about the package at all.
    { label: "npm uses a private registry", registry: { version: "1.2.0" }, direct: false, privateRegistry: true },
  ])("starts an npx server with node only when $label", async ({ registry, direct, privateRegistry }) => {
    const bin = path.join(root, "prefix", "bin");
    const npx = write(path.join(bin, "npx"), "#!/bin/sh\n");
    write(path.join(bin, process.platform === "win32" ? "node.exe" : "node"), "");
    const cache = path.join(root, "npm-cache");
    const installDir = npxCacheInstallDir(cache, "demo-mcp@latest");
    write(path.join(installDir, "package.json"), JSON.stringify({ _npx: { packages: ["demo-mcp@latest"] } }));
    const packageDir = path.join(installDir, "node_modules", "demo-mcp");
    write(path.join(packageDir, "package.json"), JSON.stringify({ name: "demo-mcp", version: "1.2.0", bin: { "demo-mcp": "cli.js" } }));
    const script = write(path.join(packageDir, "cli.js"), "#!/usr/bin/env node\n");
    const project = path.join(root, "project");
    fs.mkdirSync(project, { recursive: true });
    const fetchImpl = vi.fn(async () => {
      if (!registry) throw new TypeError("fetch failed");
      return { ok: true, status: 200, json: async () => registry } as unknown as Response;
    });
    const launcher = createNpxDirectLauncher({ fetchImpl: fetchImpl as unknown as typeof fetch, homeDir: path.join(root, "home") });
    const server = { command: npx, args: ["-y", "demo-mcp@latest", "--stdio"] };
    const customPrefix = path.join(root, "custom-prefix");
    if (privateRegistry) write(path.join(customPrefix, "etc", "npmrc"), "registry=https://npm.internal.example/\n");
    const env = { PATH: bin, npm_config_cache: cache, ...(privateRegistry ? { PREFIX: customPrefix } : {}) };

    await launcher.prepare([server], { cwd: project, env });
    const resolved = launcher.resolve({ ...server, cwd: project, env });

    expect(fetchImpl).toHaveBeenCalledTimes(privateRegistry ? 0 : 1);
    if (!direct) {
      expect(resolved).toBeNull();
      return;
    }
    expect(resolved?.command).toBe(path.join(bin, process.platform === "win32" ? "node.exe" : "node"));
    expect(resolved?.args).toEqual([script, "--stdio"]);
    // npm's launcher puts the install's own `.bin` first; so does the direct launch.
    expect(Object.values(resolved?.env ?? {})[0]?.split(path.delimiter)[0]).toBe(path.join(installDir, "node_modules", ".bin"));
  });

  it("runs a signed-in registry server in place of the user's Claude copy, once, and never with another account's token", () => {
    const claudeHome = path.join(root, "claude-home");
    const project = path.join(root, "project");
    fs.mkdirSync(project, { recursive: true });
    write(path.join(claudeHome, ".claude.json"), JSON.stringify({
      mcpServers: {
        // The same server the account signed in to, added by hand under another name.
        producthunt: { type: "http", url: "https://ph.example/mcp" },
        // One server two registry accounts reach: which one this copy means is unknown.
        gh2: { type: "http", url: "https://gh.example/mcp" },
        // A copy that carries the user's own key.
        keyed: { type: "http", url: "https://keyed.example/mcp", headers: { Authorization: "Bearer users-own-key" } },
      },
    }));
    const env = { ...process.env, CLAUDE_CONFIG_DIR: claudeHome };
    const launchServers = {
      ProductHunt: { type: "http" as const, url: "https://ph.example/mcp", headers: { Authorization: "Bearer daex-token" } },
      work: { type: "http" as const, url: "https://gh.example/mcp", headers: { Authorization: "Bearer work-token" } },
      personal: { type: "http" as const, url: "https://gh.example/mcp", headers: { Authorization: "Bearer personal-token" } },
      Keyed: { type: "http" as const, url: "https://keyed.example/mcp" },
    };

    const user = claudeUserServersForLaunch(createNpxDirectLauncher({ fetchImpl: vi.fn() }), {
      env,
      baseEnv: env,
      cwd: project,
      settingSources: ["user", "local"],
      skipNames: new Set(Object.keys(launchServers)),
      launchServers,
    });
    const launch = mergeClaudeLaunchServers(launchServers, user);

    // The user's name runs the signed-in server, and the registry copy is not passed twice.
    expect(user.standIns).toEqual(new Map([["producthunt", "ProductHunt"]]));
    expect(launch.producthunt).toEqual(launchServers.ProductHunt);
    expect(launch).not.toHaveProperty("ProductHunt");
    // Two accounts at one URL: the user's copy keeps its own config, so neither token reaches it.
    expect(launch).not.toHaveProperty("gh2");
    expect(launch.work).toEqual(launchServers.work);
    expect(launch.personal).toEqual(launchServers.personal);
    // A user copy with its own key is not traded for the registry's signed-out copy.
    expect(launch).not.toHaveProperty("keyed");
    expect(launch.Keyed).toEqual(launchServers.Keyed);
  });

  describe("a server switched off here that the CLI's own config has too", () => {
    const http = (name: string) => ({ type: "http" as const, url: `https://${name}.example/mcp` });
    const saved = (name: string, more: Record<string, unknown> = {}) => ({ name, transport: "http", url: http(name).url, enabled: true, ...more });
    const elsewhere = { projects: { mode: "only", projects: ["repo:github.com/acme/other"], personalChats: false } };
    const github = { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] };
    let adeHome: string;
    let project: string;

    beforeEach(() => {
      adeHome = path.join(root, "ade-home");
      project = path.join(root, "project");
      fs.mkdirSync(project, { recursive: true });
      write(path.join(adeHome, "account-settings.json"), JSON.stringify({ settings: { "all\u0000mcp.servers": { value: [
        saved("elsewhere", elsewhere),
        saved("disabled", { enabled: false }),
        // No config below has this name, so a copy of it is known by its URL.
        saved("unnamed", { enabled: false }),
        // Two accounts of one server, one of them on.
        saved("sentry-work", { url: http("sentry").url, enabled: false }),
        saved("sentry-personal", { url: http("sentry").url }),
        saved("caller", { enabled: false }),
        // The work account of two servers, only for another project.
        { name: "github-work", transport: "stdio", ...github, enabled: true, ...elsewhere },
        saved("linear-work", { url: http("linear").url, ...elsewhere }),
        saved("not-personal", { projects: { mode: "all", projects: [], personalChats: false } }),
      ] } } }));
    });

    it("keeps a Claude chat from starting or inheriting it, and leaves every other server alone", () => {
      const accountHome = path.join(root, "claude-account");
      const loginHome = path.join(root, "claude-login");
      write(path.join(accountHome, ".claude.json"), JSON.stringify({
        mcpServers: {
          elsewhere: http("elsewhere"),
          "my-copy": http("unnamed"),
          "sentry-work": http("sentry"),
          // On here by its name, wherever this copy points.
          "sentry-personal": http("unnamed"),
          "sentry-mine": http("sentry"),
          caller: http("caller"),
          own: http("own"),
          repo: http("unnamed"),
        },
        projects: { [project]: { mcpServers: { disabled: http("moved") }, enabledMcpjsonServers: ["repo"] } },
      }));
      // An approved project server outranks the user's of that name, so it is the one a denial would stop.
      write(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: { repo: http("repo") } }));
      write(path.join(loginHome, ".claude.json"), JSON.stringify({
        mcpServers: { "login-copy": http("unnamed"), "login-own": http("login-own") },
      }));
      vi.stubEnv("CLAUDE_CONFIG_DIR", loginHome);
      const caller = { caller: http("caller") };
      const options: ClaudeMcpOptions = {
        settingSources: ["user", "project", "local"],
        cwd: project,
        env: { CLAUDE_CONFIG_DIR: accountHome },
        mcpServers: { ...caller },
        settings: { ultracode: true, deniedMcpServers: [{ serverName: "before" }] },
      };

      createChatUserMcp({ projectRoot: project })
        .applyClaude(options, new Set(["caller"]), resolveNativeMcpBlock({ adeHome, projectRoot: project, callerServers: caller }));

      const { deniedMcpServers, ...settings } = options.settings as { deniedMcpServers: Array<{ serverName: string }> };
      expect(settings).toEqual({ ultracode: true });
      expect(deniedMcpServers.map((entry) => entry.serverName).sort()).toEqual(["before", "disabled", "elsewhere", "my-copy", "sentry-work"]);
      expect(options.mcpServers).toEqual({ ...caller, "login-own": http("login-own") });
    });

    it("turns it off for Codex by the names Codex's config has, and no others", () => {
      const accountHome = path.join(root, "codex-account");
      const loginHome = path.join(root, "codex-login");
      const table = (name: string, url = http(name).url) => `[mcp_servers.${name}]\nurl = "${url}"\n`;
      write(path.join(accountHome, "config.toml"), [table("elsewhere"), table("renamed", http("disabled").url), table("sentry-personal", http("sentry").url), table("own")].join("\n"));
      write(path.join(loginHome, "config.toml"), [table("disabled"), table("login")].join("\n"));

      const servers = codexNativeServers({
        env: { CODEX_HOME: accountHome }, baseEnv: { CODEX_HOME: loginHome }, cwd: project,
        blocked: resolveNativeMcpBlock({ adeHome, projectRoot: project }),
      });

      expect(servers.filter((server) => server.blocked)).toEqual([
        { name: "elsewhere", own: true, blocked: true },
        { name: "renamed", own: true, blocked: true },
        { name: "disabled", own: false, blocked: true },
      ]);
    });

    it("hands no terminal on an account the login's copy of it", async () => {
      vi.stubEnv("ADE_HOME", adeHome);
      const claudeLogin = path.join(root, "claude-login");
      const codexLogin = path.join(root, "codex-login");
      write(path.join(claudeLogin, ".claude.json"), JSON.stringify({ mcpServers: { elsewhere: http("elsewhere"), own: http("own") } }));
      write(path.join(codexLogin, "config.toml"), `[mcp_servers.elsewhere]\nurl = "${http("elsewhere").url}"\n\n[mcp_servers.own]\nurl = "${http("own").url}"\n`);
      vi.stubEnv("CLAUDE_CONFIG_DIR", claudeLogin);
      vi.stubEnv("CODEX_HOME", codexLogin);
      const launch = (provider: "claude" | "codex") => resolveTrackedCliUserMcp({
        provider, cwd: project, projectRoot: project, instance: { id: "work", provider, configHome: path.join(root, `${provider}-account`) },
      });

      const codex = Object.keys((await launch("codex"))?.codex ?? {});
      const claude = Object.keys(JSON.parse(fs.readFileSync((await launch("claude"))!.claudeConfigPath!, "utf8")).mcpServers);
      for (const names of [codex, claude]) {
        expect(names).toContain("own");
        expect(names).not.toContain("elsewhere");
      }
    });

    it("leaves another account's copy alone, and turns off a copy with no key of its own", () => {
      const claudeHome = path.join(root, "claude-account");
      const codexHome = path.join(root, "codex-account");
      const blocked = resolveNativeMcpBlock({ adeHome, projectRoot: project });
      const off = (mcpServers: Record<string, unknown>) => {
        write(path.join(claudeHome, ".claude.json"), JSON.stringify({ mcpServers }));
        const env = { CLAUDE_CONFIG_DIR: claudeHome };
        return claudeNativeServers({ env, baseEnv: env, cwd: project, settingSources: ["user", "project", "local"], blocked })
          .filter((server) => server.blocked).map((server) => server.name);
      };
      const personal = {
        "github-personal": { ...github, env: { GITHUB_PERSONAL_ACCESS_TOKEN: "personal" } },
        "linear-personal": { ...http("linear"), headers: { Authorization: "Bearer personal" } },
      };

      expect(off({ ...personal, "github-copy": github, "linear-copy": http("linear") })).toEqual(["github-copy", "linear-copy"]);
      // With the switched-off servers there by name, the other copies are servers of their own.
      expect(off({ ...personal, "github-work": github, "github-copy": github, "linear-work": http("linear"), "linear-copy": http("linear") }))
        .toEqual(["github-work", "linear-work"]);

      write(path.join(codexHome, "config.toml"), [
        `[mcp_servers.github-personal]\ncommand = "npx"\nargs = ["-y", "${github.args[1]}"]\n[mcp_servers.github-personal.env]\nGITHUB_PERSONAL_ACCESS_TOKEN = "personal"\n`,
        `[mcp_servers.linear-personal]\nurl = "${http("linear").url}"\nbearer_token_env_var = "LINEAR_PERSONAL"\n`,
        `[mcp_servers.linear-copy]\nurl = "${http("linear").url}"\n`,
      ].join("\n"));
      const env = { CODEX_HOME: codexHome };
      expect(codexNativeServers({ env, baseEnv: env, cwd: project, blocked }).filter((server) => server.blocked).map((server) => server.name))
        .toEqual(["linear-copy"]);
    });

    it.each([
      [["user", "project", "local"], false],
      [["user", "local"], true],
    ])("lets the project's copy stand for the user's only when Claude loads it: %j", (settingSources, denied) => {
      const home = path.join(root, "claude-account");
      write(path.join(home, ".claude.json"), JSON.stringify({
        mcpServers: { elsewhere: http("elsewhere") },
        projects: { [project]: { enabledMcpjsonServers: ["elsewhere"] } },
      }));
      write(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: { elsewhere: http("repo") } }));
      vi.stubEnv("CLAUDE_CONFIG_DIR", home);
      const options: ClaudeMcpOptions = { settingSources, cwd: project, env: { CLAUDE_CONFIG_DIR: home } };

      createChatUserMcp({ projectRoot: project }).applyClaude(options, new Set(), resolveNativeMcpBlock({ adeHome, projectRoot: project }));

      expect(options.settings).toEqual(denied ? { deniedMcpServers: [{ serverName: "elsewhere" }] } : undefined);
    });

    it("reads the project's copy from the launch's own folder and account, not from this machine's login", () => {
      const [accountHome, loginHome, mainCheckout] = ["claude-account", "claude-login", "main"].map((name) => path.join(root, name)) as [string, string, string];
      const approved = { projects: { [project]: { enabledMcpjsonServers: ["elsewhere"] } } };
      const repo = JSON.stringify({ mcpServers: { elsewhere: http("repo") } });
      write(path.join(accountHome, ".claude.json"), JSON.stringify({ mcpServers: { elsewhere: http("elsewhere") } }));
      write(path.join(loginHome, ".claude.json"), JSON.stringify(approved));
      write(path.join(project, ".mcp.json"), repo);
      vi.stubEnv("CLAUDE_CONFIG_DIR", loginHome);
      const blocked = resolveNativeMcpBlock({ adeHome, projectRoot: project });
      const off = () => claudeNativeServers({
        env: { CLAUDE_CONFIG_DIR: accountHome }, cwd: project, projectRoots: [mainCheckout], settingSources: ["user", "project", "local"], blocked,
      }).filter((server) => server.blocked).map((server) => server.name);

      // Only the login approved the project's copy, so this account runs the user's.
      expect(off()).toEqual(["elsewhere"]);
      write(path.join(accountHome, ".claude.json"), JSON.stringify({ mcpServers: { elsewhere: http("elsewhere") }, ...approved }));
      expect(off()).toEqual([]);
      // The main checkout's file is not the one a worktree's Claude loads.
      fs.rmSync(path.join(project, ".mcp.json"));
      write(path.join(mainCheckout, ".mcp.json"), repo);
      expect(off()).toEqual(["elsewhere"]);
    });

    it("counts a server already off in the CLI's own config as neither started nor kept out", () => {
      const [claudeHome, codexHome] = ["claude-account", "codex-account"].map((name) => path.join(root, name)) as [string, string];
      const names = { elsewhere: http("elsewhere"), disabled: http("disabled") };
      write(path.join(claudeHome, ".claude.json"), JSON.stringify({ mcpServers: names, projects: { [project]: { disabledMcpServers: ["elsewhere"] } } }));
      const table = (name: string, more = "") => `[mcp_servers.${name}]\nurl = "${http(name).url}"\n${more}`;
      write(path.join(codexHome, "config.toml"), table("elsewhere", "enabled = false\n") + table("disabled"));
      const blocked = resolveNativeMcpBlock({ adeHome, projectRoot: project });
      const claude = { CLAUDE_CONFIG_DIR: claudeHome };
      const codex = { CODEX_HOME: codexHome };
      const expected = [{ name: "elsewhere", own: true, blocked: false, disabled: true }, { name: "disabled", own: true, blocked: true }];

      expect(claudeNativeServers({ env: claude, baseEnv: claude, cwd: project, settingSources: ["user", "project", "local"], blocked })).toEqual(expected);
      expect(codexNativeServers({ env: codex, baseEnv: codex, cwd: project, blocked })).toEqual(expected);
      // The project's file can turn Codex's back on, and then it has to be kept out.
      write(path.join(project, ".codex", "config.toml"), "[mcp_servers.elsewhere]\nenabled = true\n");
      expect(codexNativeServers({ env: codex, baseEnv: codex, cwd: project, blocked })[0]).toEqual({ name: "elsewhere", own: true, blocked: true });
    });

    it("leaves a registry server to the provider's copy only when that copy starts", () => {
      const home = path.join(root, "codex-account");
      vi.stubEnv("CODEX_HOME", home);
      const table = (name: string, url: string, more = "") => `[mcp_servers.${name}]\nurl = "${url}"\n${more}`;
      const left = (configs: { user?: string; repo?: string }) => {
        write(path.join(home, "config.toml"), configs.user ?? "");
        write(path.join(project, ".codex", "config.toml"), configs.repo ?? "");
        return [...createChatUserMcp({ projectRoot: project }).registryServersLeftToProvider(
          { provider: "codex", cwd: project, env: { CODEX_HOME: home }, blocked: resolveNativeMcpBlock({ adeHome, projectRoot: project }) },
          { registry: http("shared") },
        )];
      };

      expect(left({ user: table("mine", http("shared").url) })).toEqual(["registry"]);
      expect(left({ user: table("mine", http("shared").url, "enabled = false\n") })).toEqual([]);
      // Switched off here by its name, but the project's server of that name is its own and still runs.
      expect(left({ repo: table("elsewhere", http("shared").url) })).toEqual(["registry"]);
      expect(left({ user: table("elsewhere", http("shared").url) })).toEqual([]);
    });

    it("takes no copy away for its project scope when the project is not known", () => {
      const blocked = resolveNativeMcpBlock({ adeHome, projectRoot: null });
      expect(blocked?.("elsewhere", http("elsewhere"), new Set())).toBe(false);
      expect(blocked?.("disabled", http("disabled"), new Set())).toBe(true);
    });

    // A personal chat has no project, which is known: `personalChats` decides.
    it.each(["elsewhere", "not-personal"])("keeps %s out of a personal chat its scope leaves out", (name) => {
      const personal = resolveNativeMcpBlock({ adeHome, projectRoot: null, isPersonalChat: true });
      expect(personal?.(name, http(name), new Set([name]))).toBe(true);
      expect(personal?.("sentry-personal", http("sentry"), new Set(["sentry-personal"]))).toBe(false);
    });
  });

  it("reads the Codex project files of every folder up to the repository's, and none above it", () => {
    const home = path.join(root, "home");
    const app = path.join(root, "repo", "pkg", "app");
    const config = (dir: string, text: string) => write(path.join(dir, ".codex", "config.toml"), text);
    write(path.join(home, "config.toml"), `[mcp_servers.home]\ncommand = "h"\n`);
    config(root, `[mcp_servers.outside]\ncommand = "o"\n`);
    config(path.join(root, "repo"), `[mcp_servers.repo]\ncommand = "far"\n[mcp_servers.shared]\nurl = "https://shared.test"\n[mcp_servers.home]\ncommand = "x"\n`);
    config(path.join(root, "repo", "pkg"), `[mcp_servers.repo]\ncommand = "near"\n[mcp_servers.shared]\nenabled = true\n`);
    config(app, `[mcp_servers.app]\ncommand = "a"\n`);
    // Outside a repository Codex reads only the folder it starts in.
    expect([...codexConfiguredMcpServers(home, app).keys()]).toEqual(["home", "app"]);
    // A lane's `.git` is a file.
    write(path.join(root, "repo", ".git"), "gitdir: elsewhere\n");
    expect(Object.fromEntries(codexConfiguredMcpServers(home, app))).toEqual({
      home: {}, app: { command: "a" }, repo: { command: "near" }, shared: { url: "https://shared.test" },
    });
  });

  it("never puts a secret on a tracked CLI's command line", async () => {
    vi.stubEnv("ADE_HOME", path.join(root, "ade-home"));
    const codexLogin = path.join(root, "codex-login");
    write(path.join(codexLogin, "config.toml"), [
      "[mcp_servers.plain]",
      'command = "/usr/local/bin/plain-mcp"',
      'args = ["serve", "--stdio"]',
      "",
      "[mcp_servers.env_secret]",
      'command = "/usr/local/bin/x"',
      "[mcp_servers.env_secret.env]",
      'API_TOKEN = "sk-live-env-secret"',
      "",
      "[mcp_servers.flag_value]",
      'command = "/usr/local/bin/y"',
      'args = ["-p", "hunter2"]',
      "",
      "[mcp_servers.compact_flag]",
      'command = "/usr/local/bin/w"',
      'args = ["-pcorrecthorse"]',
      "",
      "[mcp_servers.url_query]",
      'url = "https://mcp.example/mcp?key=query-secret"',
      "",
    ].join("\n"));
    const claudeLogin = path.join(root, "claude-login");
    write(path.join(claudeLogin, ".claude.json"), JSON.stringify({
      mcpServers: { tool: { type: "stdio", command: "/usr/local/bin/z", env: { API_TOKEN: "sk-live-claude-secret" } } },
    }));
    vi.stubEnv("CODEX_HOME", codexLogin);
    vi.stubEnv("CLAUDE_CONFIG_DIR", claudeLogin);
    const project = path.join(root, "project");
    fs.mkdirSync(project, { recursive: true });

    const codex = await resolveTrackedCliUserMcp({
      provider: "codex",
      cwd: project,
      instance: { id: "work", provider: "codex", configHome: path.join(root, "codex-account") },
    });
    const claude = await resolveTrackedCliUserMcp({
      provider: "claude",
      cwd: project,
      instance: { id: "work", provider: "claude", configHome: path.join(root, "claude-account") },
    });

    const codexLine = trackedCliUserMcpFlags("codex", codex).join(" ");
    expect(Object.keys(codex?.codex ?? {})).toEqual(["plain"]);
    for (const secret of ["sk-live-env-secret", "hunter2", "correcthorse", "query-secret"]) expect(codexLine).not.toContain(secret);
    // Claude gets every server, secrets included, from a private file: only its path is on the line.
    const claudeFlags = trackedCliUserMcpFlags("claude", claude);
    expect(claudeFlags).toEqual(["--mcp-config", claude?.claudeConfigPath]);
    expect(claudeFlags.join(" ")).not.toContain("sk-live-claude-secret");
    expect(JSON.parse(fs.readFileSync(claude!.claudeConfigPath!, "utf8")).mcpServers.tool.env.API_TOKEN).toBe("sk-live-claude-secret");
    if (process.platform !== "win32") expect(fs.statSync(claude!.claudeConfigPath!).mode & 0o077).toBe(0);
  });

  it("enforces project account selection and suppresses conflicting native copies in tracked Claude and Codex terminals", async () => {
    const adeHome = path.join(root, "ade-home");
    const project = path.join(root, "project");
    const subdir = path.join(project, "packages", "app");
    const claudeHome = path.join(root, "claude-home");
    const codexHome = path.join(root, "codex-home");
    const sentryUrl = "https://mcp.sentry.dev/mcp";
    const oauthToken = JSON.stringify({
      v: 1,
      url: sentryUrl,
      connectionId: "conn_personal",
      accessToken: "tok-personal-secret",
      clientId: "cid",
      tokenEndpoint: "https://mcp.sentry.dev/token",
    });

    fs.mkdirSync(subdir, { recursive: true });
    write(path.join(project, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/demo.git\n');
    write(path.join(adeHome, "account-settings.json"), JSON.stringify({
      settings: {
        "all\u0000mcp.servers": {
          value: [
            { name: "sentry-work", connectionId: "conn_work", catalogueId: "sentry", transport: "http", url: sentryUrl, enabled: true },
            { name: "sentry-personal", connectionId: "conn_personal", catalogueId: "sentry", transport: "http", url: sentryUrl, enabled: true },
          ],
        },
        "repo:github.com/acme/demo\u0000mcp.access": {
          value: { version: 1, mode: "all", selections: { "vendor.sentry": ["conn_personal"] } },
        },
      },
    }));
    write(path.join(codexHome, "config.toml"), [
      `[mcp_servers.sentry]\nurl = "${sentryUrl}"\n`,
      `[mcp_servers.sentry-work]\nurl = "${sentryUrl}"\n`,
      `[mcp_servers.own]\nurl = "https://own.example/mcp"\n`,
    ].join("\n"));
    write(path.join(claudeHome, ".claude.json"), JSON.stringify({
      mcpServers: {
        sentry: { type: "http", url: sentryUrl },
        "sentry-work": { type: "http", url: sentryUrl },
        own: { type: "http", url: "https://own.example/mcp" },
      },
    }));
    vi.stubEnv("ADE_HOME", adeHome);
    vi.stubEnv("CLAUDE_CONFIG_DIR", claudeHome);
    vi.stubEnv("CODEX_HOME", codexHome);
    setTrackedCliRegistrySecretReader((vaultKey) => (vaultKey === "mcp/_conn_personal/oauth/token" ? oauthToken : null));

    const codex = await resolveTrackedCliUserMcp({ provider: "codex", cwd: subdir, projectRoot: project });
    const claude = await resolveTrackedCliUserMcp({ provider: "claude", cwd: subdir, primaryRoot: () => project });

    expect(codex?.codex?.sentry).toEqual({ enabled: false });
    expect(codex?.codex?.["sentry-work"]).toEqual({ enabled: false });
    expect(codex?.codex?.own).toBeUndefined();
    expect(codex?.codex?.["sentry-personal"]?.args).toEqual(
      expect.arrayContaining(["mcp", "stdio-bridge", "registry", "sentry-personal"]),
    );
    expect((codex?.codex?.["sentry-personal"]?.env as Record<string, string> | undefined)?.DAEX_MCP_BRIDGE_PROJECT_ROOT).toBe(project);
    const codexFlags = trackedCliUserMcpFlags("codex", codex).join(" ");
    expect(codexFlags).toContain("mcp_servers.sentry.enabled=false");
    expect(codexFlags).toContain("mcp_servers.sentry-work.enabled=false");
    expect(codexFlags).not.toContain("tok-personal-secret");

    const claudeServers = JSON.parse(fs.readFileSync(claude!.claudeConfigPath!, "utf8")).mcpServers;
    expect(Object.keys(claudeServers)).toEqual(["sentry-personal"]);
    expect(claudeServers["sentry-personal"].headers.Authorization).toBe("Bearer tok-personal-secret");
    expect([...(claude?.claudeDeniedMcpServers ?? [])].sort()).toEqual(["sentry", "sentry-work"]);
    const launch = buildTrackedCliLaunchCommand({ provider: "claude", permissionMode: "full-auto", userMcp: claude });
    const resume = buildTrackedCliResumeLaunchCommand({
      provider: "claude", targetKind: "session", targetId: "session-1", launch: { permissionMode: "full-auto" },
    }, { userMcp: claude });
    for (const command of [launch, resume]) {
      expect(command.args.filter((arg) => arg === "--settings")).toHaveLength(1);
      const settings = JSON.parse(command.args[command.args.indexOf("--settings") + 1]!);
      expect(settings.sandbox).toEqual({ enabled: false });
      expect(settings.deniedMcpServers).toEqual(expect.arrayContaining([
        { serverName: "sentry" }, { serverName: "sentry-work" },
      ]));
      expect(command.args).toContain(claude!.claudeConfigPath);
      expect(command.startupCommand).not.toContain("tok-personal-secret");
    }
  });

  it("suppresses conflicting native copies when a project-selected account is withheld for missing credentials", async () => {
    const adeHome = path.join(root, "ade-home");
    const project = path.join(root, "project");
    const claudeHome = path.join(root, "claude-home");
    const codexHome = path.join(root, "codex-home");
    const sentryUrl = "https://mcp.sentry.dev/mcp";

    write(path.join(project, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/demo.git\n');
    write(path.join(adeHome, "account-settings.json"), JSON.stringify({
      settings: {
        "all\u0000mcp.servers": {
          value: [
            { name: "documents", connectionId: "conn_docs", transport: "http", url: "https://docs.example/mcp",
              headerNames: ["Authorization", "X-Workspace-Id"], enabled: true },
            { name: "sentry-work", connectionId: "conn_work", catalogueId: "sentry", transport: "http", url: sentryUrl, enabled: true },
            { name: "sentry-personal", connectionId: "conn_personal", catalogueId: "sentry", transport: "http", url: sentryUrl, enabled: true },
          ],
        },
        "repo:github.com/acme/demo\u0000mcp.access": {
          value: { version: 1, mode: "all", selections: { "vendor.sentry": ["conn_personal"] } },
        },
      },
    }));
    write(path.join(codexHome, "config.toml"), [
      `[mcp_servers.documents]\nurl = "https://docs.example/mcp"\n`,
      `[mcp_servers.sentry-personal]\nurl = "${sentryUrl}"\nbearer_token_env_var = "SENTRY_TOKEN"\n`,
      `[mcp_servers.sentry]\nurl = "${sentryUrl}"\n`,
      `[mcp_servers.own]\nurl = "https://own.example/mcp"\n`,
    ].join("\n"));
    write(path.join(claudeHome, ".claude.json"), JSON.stringify({
      mcpServers: {
        documents: { type: "http", url: "https://docs.example/mcp" },
        "sentry-personal": { type: "http", url: sentryUrl, headers: { Authorization: "Bearer local-key" } },
        sentry: { type: "http", url: sentryUrl },
        own: { type: "http", url: "https://own.example/mcp" },
      },
    }));
    vi.stubEnv("ADE_HOME", adeHome);
    vi.stubEnv("CLAUDE_CONFIG_DIR", claudeHome);
    vi.stubEnv("CODEX_HOME", codexHome);
    // Having the auth header alone must not enable the native account when
    // the managed connection also needs a workspace to identify the account.
    setTrackedCliRegistrySecretReader((key) => key === "mcp/_conn_docs/header/Authorization" ? "Bearer example" : null);

    const codex = await resolveTrackedCliUserMcp({ provider: "codex", cwd: project, projectRoot: project });
    const claude = await resolveTrackedCliUserMcp({ provider: "claude", cwd: project, projectRoot: project });

    expect(codex).toEqual({ codex: { documents: { enabled: false }, "sentry-personal": { enabled: false }, sentry: { enabled: false } } });
    const codexFlags = trackedCliUserMcpFlags("codex", codex).join(" ");
    expect(codexFlags).toContain("mcp_servers.sentry-personal.enabled=false");
    expect(codexFlags).toContain("mcp_servers.sentry.enabled=false");
    expect(codexFlags).not.toContain("local-key");

    expect(claude?.claudeConfigPath).toBeUndefined();
    expect([...(claude?.claudeDeniedMcpServers ?? [])].sort()).toEqual(["documents", "sentry", "sentry-personal"]);

    // A provider would otherwise start with both native copies.
    setTrackedCliRegistrySecretReader(() => { throw new Error("vault unavailable"); });
    for (const provider of ["claude", "codex"] as const) {
      await expect(resolveTrackedCliUserMcp({ provider, cwd: project, projectRoot: project }))
        .rejects.toThrow(/MCP access/);
    }
  });
});
