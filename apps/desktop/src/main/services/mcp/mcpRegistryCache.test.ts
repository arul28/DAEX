import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readCachedMcpRegistry } from "./mcpRegistryCache";
import { resolveMcpRegistryForLaunch } from "../chat/mcpRegistryLaunch";
import {
  mcpOAuthVaultKey,
  mcpRegistryToCallerServers,
  nextUniqueMcpServerName,
  type McpRegistryServer,
} from "../../../shared/mcpRegistry";
import { defaultProjectScopeForMcpCatalogue, mcpCatalogueEntry } from "../../../shared/mcpCatalogue";
import { defaultProjectScopeForComposioApp } from "../../../shared/composioConnections";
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

    // Direct MCP shares one default. Connected apps retain their own defaults.
    expect(defaultProjectScopeForMcpCatalogue(mcpCatalogueEntry("sentry")!)).toBe("all_projects");
    expect(defaultProjectScopeForMcpCatalogue(mcpCatalogueEntry("notion")!)).toBe("all_projects");
    expect(defaultProjectScopeForComposioApp("asana")).toBe("current_project");
    expect(defaultProjectScopeForComposioApp("gmail")).toBe("all_projects");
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
    function write(selections: Record<string, string[]>, mode = "all") {
      fs.writeFileSync(path.join(home, "account-settings.json"), JSON.stringify({
        accountUserId: "user_a",
        settings: {
          "all\u0000mcp.servers": { value: servers },
          [`${NEW}\u0000mcp.access`]: { value: { version: 1, mode, selections } },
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
