import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readCachedMcpRegistry } from "./mcpRegistryCache";
import { resolveMcpRegistryForLaunch } from "../chat/mcpRegistryLaunch";
import {
  mcpOAuthVaultKey,
  mcpSecretVaultKey,
  mcpRegistryToCallerServers,
  nextUniqueMcpServerName,
  type McpRegistryServer,
} from "../../../shared/mcpRegistry";
import { editMcpConnection, MCP_REENTER_VALUES, MCP_SERVICE_CHANGE } from "../../../shared/mcpRegistration";
import { DAEX_CLOUD_WHERE_KEY, normalizeLocalProjectKey } from "../../../shared/whereScope";

const OLD = "repo:github.com/acme/project";
const NEW = "repo:github.com/acme/renamed";
const roots: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/**
 * MCP servers switched off for one project are filed under its repository's
 * address. After a rename (acme/project became acme/renamed) a checkout of the
 * renamed repository still has them off: they must not start in its chats.
 */
describe("MCP servers switched off for a project", () => {
  it.each([
    { label: "with the account's list, a renamed checkout keeps them off", list: true, off: ["github"] },
    { label: "without a list, only the checkout's own address counts (as before)", list: false, off: [] },
  ])("$label", ({ list, off }) => {
    const home = tempDir("ade-mcp-off-home-");
    vi.stubEnv("ADE_HOME", home);
    fs.writeFileSync(path.join(home, "account-settings.json"), JSON.stringify({
      accountUserId: "user_a",
      settings: { [`${OLD}\u0000mcp.off`]: { scope: OLD, key: "mcp.off", value: ["github"], updatedAt: "2026-11-01T00:00:00.000Z" } },
    }));
    if (list) {
      const found = { status: "found", repoId: 42, checkedAt: Date.now() - 60_000, foundAt: Date.now() - 60_000, failures: 0, nextAt: Date.now() + 3_600_000 };
      fs.writeFileSync(path.join(home, "account-projects.json"), JSON.stringify({
        version: 1, userId: "user_a", cursor: 1,
        projects: { ap_1: { id: "ap_1", host: "github.com", repoId: 42, repoKey: NEW, owner: "acme", name: "renamed", defaultBranch: null, addedAt: 0, removedAt: null, mergedInto: null, aliases: [OLD, NEW], copies: [] } },
        firstFill: null, fills: {}, published: null, publishFailures: null, mainCheckouts: [], repoLookups: { [NEW]: found },
      }));
    }
    const projectRoot = tempDir("ade-mcp-off-project-");
    fs.mkdirSync(path.join(projectRoot, ".git"));
    fs.writeFileSync(path.join(projectRoot, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/renamed.git\n');

    const registry = readCachedMcpRegistry(home, projectRoot);
    expect(registry.cached?.off.project).toEqual(off);
    // A change here is saved to the repository's current address.
    expect(registry.repoScope).toBe(NEW);
  });

  // A tab on another computer: this one has no folder to read and never asked
  // GitHub about the repository, so only the account's list joins its addresses.
  it.each([
    { label: "its current address", origin: "https://github.com/acme/renamed.git", savedAt: NEW },
    { label: "its current address, saved before the rename", origin: "https://github.com/acme/renamed.git", savedAt: OLD },
    { label: "the address from before the rename", origin: "git@github.com:acme/project.git", savedAt: NEW },
  ])("reads the list of a checkout on another computer from $label", ({ origin, savedAt }) => {
    const home = tempDir("ade-mcp-off-home-");
    vi.stubEnv("ADE_HOME", home);
    fs.writeFileSync(path.join(home, "account-settings.json"), JSON.stringify({
      accountUserId: "user_a",
      settings: { [`${savedAt}\u0000mcp.off`]: { scope: savedAt, key: "mcp.off", value: ["github"], updatedAt: "2026-11-01T00:00:00.000Z" } },
    }));
    fs.writeFileSync(path.join(home, "account-projects.json"), JSON.stringify({
      version: 1, userId: "user_a", cursor: 1,
      projects: { ap_1: { id: "ap_1", host: "github.com", repoId: 42, repoKey: NEW, owner: "acme", name: "renamed", defaultBranch: null, addedAt: 0, removedAt: null, mergedInto: null, aliases: [OLD, NEW], copies: [] } },
      firstFill: null, fills: {}, published: null, publishFailures: null, mainCheckouts: [], repoLookups: {},
    }));

    const registry = readCachedMcpRegistry(home, null, origin);
    expect(registry.cached?.off.project).toEqual(["github"]);
    expect(registry.repoScope).toBe(NEW);
    // No project named: nothing is off for one.
    expect(readCachedMcpRegistry(home, null)).toMatchObject({ repoScope: null, cached: { off: { project: [] } } });
  });
});

describe("Vendor MCP multi-account naming and Computers/Projects scoping", () => {
  it("generates unique registry names and filters servers by computer, project, and personal chat scope", () => {
    const workSentry: McpRegistryServer = {
      name: "sentry",
      label: "Work Sentry",
      catalogueId: "sentry",
      transport: "http",
      url: "https://mcp.sentry.dev/mcp",
      envNames: [],
      headerNames: [],
      enabled: true,
      where: { mode: "only", machines: ["mac-work"] },
      projects: { mode: "only", projects: [OLD], personalChats: false },
    };
    const personalSentry: McpRegistryServer = {
      name: nextUniqueMcpServerName("sentry", "Personal", [workSentry.name]),
      label: "Personal Sentry",
      catalogueId: "sentry",
      transport: "http",
      url: "https://mcp.sentry.dev/mcp",
      envNames: [],
      headerNames: [],
      enabled: true,
      where: { mode: "only", machines: ["mac-home"] },
      projects: { mode: "all", projects: [], personalChats: true },
    };
    expect(personalSentry.name).toBe("sentry-personal");

    // Work computer in renamed repo matches Work Sentry via alias, never Personal Sentry.
    const workLaunch = mcpRegistryToCallerServers(
      [workSentry, personalSentry],
      { machine: [], project: [] },
      () => null,
      Date.now(),
      { machineKey: "mac-work", projectKeys: [NEW, OLD], isPersonalChat: false },
    );
    expect(Object.keys(workLaunch.servers ?? {})).toEqual(["sentry"]);

    // Work computer in a different project gets neither Sentry instance.
    const otherProjectLaunch = mcpRegistryToCallerServers(
      [workSentry, personalSentry],
      { machine: [], project: [] },
      () => null,
      Date.now(),
      { machineKey: "mac-work", projectKeys: ["repo:github.com/acme/other"], isPersonalChat: false },
    );
    expect(otherProjectLaunch.servers).toBeNull();

    // Home computer in a personal chat gets Personal Sentry only.
    const homePersonalLaunch = mcpRegistryToCallerServers(
      [workSentry, personalSentry],
      { machine: [], project: [] },
      () => null,
      Date.now(),
      { machineKey: "mac-home", projectKeys: [], isPersonalChat: true },
    );
    expect(Object.keys(homePersonalLaunch.servers ?? {})).toEqual(["sentry-personal"]);

  });

  it("launches only explicitly chosen sign-ins, including after expiry, deletion or a third account", () => {
    const home = tempDir("ade-mcp-accounts-");
    const projectRoot = tempDir("ade-mcp-repo-");
    vi.stubEnv("ADE_HOME", home);
    fs.mkdirSync(path.join(projectRoot, ".git"));
    fs.writeFileSync(path.join(projectRoot, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/renamed.git\n');
    const url = "https://mcp.sentry.dev/mcp";
    const servers = ["work", "personal", "third"].map((name) => ({
      name, connectionId: `id-${name}`, transport: "http", url, enabled: true,
    }));
    function write(selections: Record<string, string[]>, mode = "all", deleted = false) {
      fs.writeFileSync(path.join(home, "account-settings.json"), JSON.stringify({
        accountUserId: "user_a",
        settings: {
          "all\u0000mcp.servers": { value: servers },
          [`${NEW}\u0000mcp.access`]: { deleted, value: { version: 1, mode, selections } },
        },
      }));
    }
    const readSecret = vi.fn((key: string) => key === "mcp/_id-work/oauth/token" ? JSON.stringify({
      v: 1, url, connectionId: "id-work", accessToken: "work", clientId: "client", tokenEndpoint: "https://example.org/token",
    }) : null);
    const launch = () => resolveMcpRegistryForLaunch({ provider: "claude", adeHome: home, projectRoot, readSecret });
    write({ "vendor.sentry": ["id-work"] });
    expect(launch().servers).toMatchObject({ work: { headers: { Authorization: "Bearer work" } } });
    expect(new Set(readSecret.mock.calls.map(([key]) => key.split("/")[1]))).toEqual(new Set(["_id-work"]));
    readSecret.mockImplementation((key) => key === mcpOAuthVaultKey({ name: "work", connectionId: "id-work" }) ? JSON.stringify({
      v: 1, url, connectionId: "id-work", accessToken: "work", expiresAt: "2001-01-01T00:00:00Z", clientId: "client", tokenEndpoint: "https://example.org/token",
    }) : null);
    expect(launch()).toMatchObject({ servers: null, withheld: [{ server: "work", reason: "sign_in_expired" }] });
    // Reusing the old tool name is not consent for a different login.
    servers[0]!.connectionId = "id-recreated";
    write({ "vendor.sentry": ["id-work"] });
    readSecret.mockClear();
    expect(launch().servers).toBeNull();
    expect(readSecret).not.toHaveBeenCalled();
    // Even with explicit approval for the replacement, a late vault sync
    // must not let it use the old account at the exact same URL.
    write({ "vendor.sentry": ["id-recreated"] });
    readSecret.mockImplementation((key) => key === mcpOAuthVaultKey({ name: "work", connectionId: "id-work" }) ? JSON.stringify({
      v: 1, url, connectionId: "id-work", accessToken: "previous", clientId: "client", tokenEndpoint: "https://example.org/token",
    }) : null);
    expect(launch()).toMatchObject({ servers: null, withheld: [{ server: "work", reason: "needs_sign_in" }] });
    expect(readSecret).toHaveBeenCalledWith("mcp/_id-recreated/oauth/token");
    write({}, "only");
    expect(launch().servers).toBeNull();
    write({ "vendor.sentry": ["id-personal", "id-third"] }, "only");
    expect(launch().withheld.map(({ server }) => server)).toEqual(["personal", "third"]);
    // A removed rule no longer pins the remaining accounts, even if its old
    // payload is still present in the same cache entry during sync.
    write({ "vendor.sentry": ["id-personal", "id-third"] }, "only", true);
    expect(launch().withheld.map(({ server }) => server).sort()).toEqual(["personal", "third", "work"]);
  });

  it("keeps project choices but switches credential slots only when a destination edit commits", async () => {
    const home = tempDir("ade-mcp-retarget-");
    const projectRoot = tempDir("ade-mcp-project-");
    vi.stubEnv("ADE_HOME", home);
    fs.mkdirSync(path.join(projectRoot, ".git"));
    fs.writeFileSync(path.join(projectRoot, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/project.git\n');
    const original: McpRegistryServer = {
      name: "docs", connectionId: "first", enabled: true, transport: "http",
      url: "https://old.example/mcp", headerNames: ["Authorization"], envNames: [],
    };
    const next = { ...original, url: "https://new.example/mcp" };
    const values = new Map([[mcpSecretVaultKey(original, "header", "Authorization"), "first-value"]]);
    let registry = [original];
    let allowed = true;
    const launch = () => {
      fs.writeFileSync(path.join(home, "account-settings.json"), JSON.stringify({
        settings: {
          "all\u0000mcp.servers": { value: registry },
          [OLD + "\u0000mcp.access"]: { value: { version: 1, mode: "all", selections: { "server.docs": allowed ? ["first"] : [] } } },
        },
      }));
      return resolveMcpRegistryForLaunch({
        provider: "claude", adeHome: home, projectRoot, readSecret: (key) => values.get(key) ?? null,
      }).servers;
    };
    let conflict = true;
    const edit = (server: McpRegistryServer, previous = original) => editMcpConnection({
      original: previous, server,
      secrets: [{ field: "header", name: "Authorization", value: "second-value" }],
      store: {
        get: async () => registry,
        remove: async () => { throw new Error("unexpected removal"); },
        set: async (_row, value) => {
          // A chat can launch while the new credentials have reached this computer
          // but the matching settings revision has not.
          expect(launch()?.docs).toMatchObject({ url: original.url, headers: { Authorization: "first-value" } });
          if (conflict) throw new Error("conflict");
          registry = value as McpRegistryServer[];
        },
      },
      vault: {
        setSecret: async (input) => {
          values.set(mcpSecretVaultKey({ name: input.server, connectionId: input.connectionId }, input.field, input.name), input.value);
          return { ok: true, value: null };
        },
        pruneSecrets: async (input) => {
          values.delete(mcpSecretVaultKey({ name: input.server, connectionId: input.connectionId }, "header", "Authorization"));
          return { ok: true, value: null };
        },
        syncWhere: async () => ({ ok: true, value: null }),
      },
    });
    await expect(edit({ ...next, headerNames: ["Authorization", "X-Team"] })).rejects.toThrow(MCP_REENTER_VALUES);
    await expect(edit(original)).rejects.toThrow("conflict");
    await expect(edit(next)).rejects.toThrow("conflict");
    expect([...values.values()]).toEqual(["first-value"]);
    conflict = false;
    await edit(next);
    expect(launch()?.docs).toMatchObject({ url: next.url, headers: { Authorization: "second-value" } });
    expect([...values.values()]).toEqual(["second-value"]);
    allowed = false;
    expect(launch()).toBeNull();
    await expect(edit({ ...registry[0]!, url: "https://mcp.sentry.dev/mcp" }, registry[0]!)).rejects.toThrow(MCP_SERVICE_CHANGE);
    expect(launch()).toBeNull();
    const vendor = { ...registry[0]!, catalogueId: "sentry", url: "https://mcp.sentry.dev/mcp" };
    registry = [vendor];
    // A vendor label cannot carry the original project's grants to a new service.
    await expect(edit({ ...vendor, url: "https://mcp.notion.com/mcp" }, vendor)).rejects.toThrow(MCP_SERVICE_CHANGE);
    expect(registry).toEqual([vendor]);
  });

  it("waits for declared command values before starting an imported or custom server", () => {
    const home = tempDir("ade-mcp-command-");
    const projectRoot = tempDir("ade-mcp-project-");
    vi.stubEnv("ADE_HOME", home);
    vi.stubEnv("DB_PASSWORD", "unrelated-process-value");
    const servers = [
      { name: "mongo", command: "npx", args: ["-y", "mongodb-mcp-server@latest", "--readOnly"], envNames: ["MDB_MCP_CONNECTION_STRING"] },
      { name: "custom", command: "demo", envNames: ["DB_PASSWORD", "REGION"] },
    ].map((server) => ({ ...server, transport: "stdio", enabled: true }));
    fs.writeFileSync(path.join(home, "account-settings.json"), JSON.stringify({
      settings: { "all\u0000mcp.servers": { value: servers } },
    }));
    const secrets = new Map([["mcp/custom/env/REGION", "east"]]);
    const launch = () => resolveMcpRegistryForLaunch({
      provider: "claude", adeHome: home, projectRoot, readSecret: (key) => secrets.get(key) ?? null,
    });
    expect(launch()).toMatchObject({ servers: null, missing: ["mongo: MDB_MCP_CONNECTION_STRING", "custom: DB_PASSWORD"] });
    secrets.set("mcp/custom/env/DB_PASSWORD", "selected-account");
    expect(launch().servers).toMatchObject({ custom: { env: { DB_PASSWORD: "selected-account", REGION: "east" } } });
  });

  it("enforces DAEX Cloud env, local-only project keys, missing machine keys, and proved-only repo aliases at launch", () => {
    const home = tempDir("ade-mcp-launch-home-");
    const localProject = tempDir("ade-mcp-local-proj-");
    const otherLocalProject = tempDir("ade-mcp-local-other-");
    const localKey = normalizeLocalProjectKey(localProject)!;

    const servers: McpRegistryServer[] = [
      {
        name: "cloud-only",
        transport: "http",
        url: "https://cloud-only.example/mcp",
        envNames: [],
        headerNames: [],
        enabled: true,
        where: { mode: "only", machines: [DAEX_CLOUD_WHERE_KEY] },
      },
      {
        name: "no-cloud",
        transport: "http",
        url: "https://no-cloud.example/mcp",
        envNames: [],
        headerNames: [],
        enabled: true,
        where: { mode: "except", machines: [DAEX_CLOUD_WHERE_KEY] },
      },
      {
        name: "mac-only",
        transport: "http",
        url: "https://mac-only.example/mcp",
        envNames: [],
        headerNames: [],
        enabled: true,
        where: { mode: "only", machines: ["mac-other"] },
      },
      {
        name: "local-scoped",
        transport: "http",
        url: "https://local-scoped.example/mcp",
        envNames: [],
        headerNames: [],
        enabled: true,
        projects: { mode: "only", projects: [localKey], personalChats: false },
      },
      {
        name: "old-alias-only",
        transport: "http",
        url: "https://old-alias.example/mcp",
        envNames: [],
        headerNames: [],
        enabled: true,
        projects: { mode: "only", projects: [OLD], personalChats: false },
      },
    ];
    fs.writeFileSync(
      path.join(home, "account-settings.json"),
      JSON.stringify({
        accountUserId: "user_a",
        settings: { "all\u0000mcp.servers": { value: servers } },
      }),
    );

    // 1. Missing machine key (no sync-cloud-relay.json) fails closed for restricted `where` servers,
    //    while matching a local-only project key by normalized path.
    vi.stubEnv("ADE_HOME", home);
    vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "");
    const localLaunch = resolveMcpRegistryForLaunch({
      provider: "claude",
      adeHome: home,
      projectRoot: localProject,
      readSecret: () => null,
    });
    expect(Object.keys(localLaunch.servers ?? {})).toEqual(["local-scoped"]);

    const otherLocalLaunch = resolveMcpRegistryForLaunch({
      provider: "claude",
      adeHome: home,
      projectRoot: otherLocalProject,
      readSecret: () => null,
    });
    expect(otherLocalLaunch.servers).toBeNull();

    // 2. DAEX Cloud (`ADE_CLOUD_INSTANCE_ID` 10-char id) includes `only:[__ade_cloud__]` and excludes `except:[__ade_cloud__]`.
    vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "abcde12345");
    const cloudLaunch = resolveMcpRegistryForLaunch({
      provider: "claude",
      adeHome: home,
      projectRoot: otherLocalProject,
      readSecret: () => null,
    });
    expect(Object.keys(cloudLaunch.servers ?? {})).toEqual(["cloud-only"]);

    // 3. Unproved alias (lookup failed / mismatched repoId) must NOT grant access to `old-alias-only`.
    vi.stubEnv("ADE_CLOUD_INSTANCE_ID", "");
    fs.mkdirSync(path.join(home, "secrets"), { recursive: true });
    fs.writeFileSync(path.join(home, "secrets", "sync-cloud-relay.json"), JSON.stringify({ machineKey: "mac-local" }));
    fs.writeFileSync(path.join(home, "account-projects.json"), JSON.stringify({
      version: 1,
      userId: "user_a",
      cursor: 1,
      projects: {
        ap_1: {
          id: "ap_1",
          host: "github.com",
          repoId: 42,
          repoKey: NEW,
          owner: "acme",
          name: "renamed",
          defaultBranch: null,
          addedAt: 0,
          removedAt: null,
          mergedInto: null,
          aliases: [OLD, NEW],
          copies: [],
        },
      },
      firstFill: null,
      fills: {},
      published: null,
      publishFailures: null,
      mainCheckouts: [],
      // Checkout reports a different repoId (99 != 42), so OLD is unproven and must not grant access.
      repoLookups: {
        [NEW]: { status: "found", repoId: 99, checkedAt: Date.now() - 60_000, foundAt: Date.now() - 60_000, failures: 0, nextAt: Date.now() + 3_600_000 },
      },
    }));
    const renamedProject = tempDir("ade-mcp-unproven-proj-");
    fs.mkdirSync(path.join(renamedProject, ".git"));
    fs.writeFileSync(path.join(renamedProject, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/renamed.git\n');
    const unprovenLaunch = resolveMcpRegistryForLaunch({
      provider: "claude",
      adeHome: home,
      projectRoot: renamedProject,
      readSecret: () => null,
    });
    expect(Object.keys(unprovenLaunch.servers ?? {})).toEqual(["no-cloud"]);
  });
});
