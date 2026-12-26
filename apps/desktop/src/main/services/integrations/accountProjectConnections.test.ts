import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAccountProjectSettings } from "../account/accountProjectSettings";
import { createAccountVaultBridge } from "../account/accountVaultBridge";
import { desktopMachineVaultService } from "../adeCloud/cloudVaultItems";
import { ADE_LINEAR_APP_CLIENT_ID } from "../cto/linearAppClient";
import type { AccountSettingRow } from "../../../shared/types";
import { createAccountProjectConnections } from "./accountProjectConnections";

// Another process on this computer can hold Linear's fixed port, so a sign-in here listens on a free one.
vi.mock("../shared/loopbackPort", async (importOriginal) => {
  const real = await importOriginal<typeof import("../shared/loopbackPort")>();
  return { ...real, listenOnLoopbackPort: (server: http.Server, host: "127.0.0.1" | "::1") => real.listenOnLoopbackPort(server, host, 0) };
});

const HOSTED = "repo:git.ade-app.dev/p/abcdefghijklmnopqrstuvwx";
const CURRENT = "repo:github.com/acme/renamed";
const OLD = "repo:github.com/acme/app";
/** The account lists it for the same repository, but this computer never proved it. */
const UNPROVED = "repo:github.com/acme/first-name";

type Item = { value: string | null; refreshOwner?: string | null };

const settingRow = (scope: string, key: string, value: unknown): AccountSettingRow =>
  ({ scope, key, value, updatedAt: "2026-12-25T00:00:00.000Z", changedAt: "2026-12-25T00:00:00.000Z", writerDeviceId: null });

describe("a project's connections with no computer that has it on", () => {
  let home: string;
  const account = { userId: "user_ada" as string | null, isOnline: true };
  /** The account's items, by `<address> <key>`. A null value is a removed one. */
  const items = new Map<string, Item>();
  const linear = vi.fn(async (_url: unknown, _init?: RequestInit): Promise<unknown> => ({}));
  const settingRows: AccountSettingRow[] = [];
  const github = {
    listRepoAutolinks: vi.fn(async (_owner: string, _name: string) => []),
    createRepoAutolink: vi.fn(async (_owner: string, _name: string, args: { keyPrefix: string; urlTemplate: string }) => ({ id: 1, isAlphanumeric: false, ...args })),
  };

  // The brain's vault with no project open, as `accountVault.call` serves it to the desktop app.
  const write = (scope: string, key: string, item: Item, options?: { expectedAccountUserId?: string }) => {
    if (!account.userId || options?.expectedAccountUserId !== account.userId) return false;
    items.set(`${scope} ${key}`, item);
    return true;
  };
  const brain = desktopMachineVaultService({
    list: (scope: string) => [...items].filter(([id]) => id.startsWith(`${scope} `)).map(([id, item]) => ({
      scope, kind: "integration", key: id.split(" ")[1], value: null, updatedAt: "2026-12-25T00:00:00.000Z", ...(item.value === null ? { deleted: true } : {}),
    })),
    get: (scope: string, _kind: string, key: string) => items.get(`${scope} ${key}`)?.value ?? null,
    set: (scope: string, _kind: string, key: string, value: string, options?: { expectedAccountUserId?: string; refreshOwner?: string | null }) =>
      write(scope, key, { value, refreshOwner: options?.refreshOwner }, options),
    remove: (scope: string, _kind: string, key: string, options?: object) => write(scope, key, { value: null }, options),
    sync: () => (account.isOnline ? "ready" : "failed"),
  }) as Record<string, (...args: unknown[]) => unknown>;

  const connections = createAccountProjectConnections({
    vault: createAccountVaultBridge({
      getPool: () => ({
        callActionForRoot: async () => { throw new Error("No project is open here."); },
        callSync: async (_method, params) => brain[params!.action as string]!(...params!.argsList as unknown[]),
      }),
      getRootPath: () => null,
      machineFallback: true,
    }),
    accountUserId: () => account.userId,
    accountAccessToken: async () => "account-token",
    settings: { list: async (scope) => ({ ok: true, value: settingRows.filter((row) => row.scope === scope) }) },
    github: () => github,
    fetchImpl: linear as unknown as typeof fetch,
  });
  const call = async (projectId: string, name: string, input: { arg?: unknown; args?: unknown } = {}): Promise<any> => {
    const [domain, action] = name.split(".") as [string, string];
    const answer = await connections.answer({ projectId, domain, action, ...input });
    return answer.handled ? answer.result : "not handled";
  };
  const saved = (key: string) => Object.fromEntries([...items]
    .filter(([id, item]) => id.endsWith(` ${key}`) && item.value !== null)
    .map(([id, item]) => [id.split(" ")[0], JSON.parse(item.value!)]));
  const approve = (session: { authUrl: string; redirectUri: string }): Promise<number> => new Promise((resolve) => {
    http.get(`${session.redirectUri}?code=ok&state=${new URL(session.authUrl).searchParams.get("state")}`, { agent: false }, (answer) => {
      answer.resume();
      resolve(answer.statusCode ?? 0);
    }).on("error", () => resolve(0));
  });

  beforeEach(() => {
    Object.assign(account, { userId: "user_ada", isOnline: true });
    items.clear();
    settingRows.length = 0;
    linear.mockReset();
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-account-connections-"));
    vi.stubEnv("ADE_HOME", home);
    const project = (id: string, repoId: number | null, repoKey: string, aliases: string[]) => ({
      id, host: "github.com", repoId, repoKey, owner: "x", name: "x", defaultBranch: null, addedAt: 0, removedAt: null, mergedInto: null, aliases, copies: [],
    });
    const found = (repoId: number) => ({ status: "found", repoId, checkedAt: Date.now() - 60_000, foundAt: Date.now() - 60_000, failures: 0, nextAt: Date.now() + 3_600_000 });
    // The account's project list, as the brain keeps it on this computer.
    fs.writeFileSync(path.join(home, "account-projects.json"), JSON.stringify({
      version: 1, userId: "user_ada", cursor: 4,
      projects: {
        ap_github: project("ap_github", 42, CURRENT, [OLD, CURRENT, UNPROVED]),
        ap_hosted: { ...project("ap_hosted", null, HOSTED, [HOSTED]), host: "daex", storageKind: "daex", stableId: "abcdefghijklmnopqrstuvwx" },
        ap_local: project("ap_local", null, "local:machine:checkout", ["local:machine:checkout"]),
        ap_gitlab: project("ap_gitlab", null, "repo:gitlab.com/acme/app", ["repo:gitlab.com/acme/app"]),
        ap_moved: project("ap_moved", 7, "repo:github.com/acme/taken", []),
      },
      firstFill: null, fills: {}, published: null, publishFailures: null, mainCheckouts: [],
      repoLookups: { [OLD]: found(42), [CURRENT]: found(42) },
    }));
  });
  afterEach(async () => {
    await connections.endLinearSignIn();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each([
    { project: "ap_github", proved: [CURRENT, OLD] },
    { project: "ap_hosted", proved: [HOSTED] },
    { project: HOSTED, proved: [HOSTED] },
  ])("saves and removes a Linear API key at the proved addresses only: $project", async ({ project, proved }) => {
    await call(project, "linear_credentials.setToken", { arg: " lin_api_key " });
    const connection = { v: 1, authMode: "manual", token: "lin_api_key", refreshToken: null, expiresAt: null };
    expect(saved("linear")).toEqual(Object.fromEntries(proved.map((address) => [address, connection])));
    expect([...items.values()].every((item) => item.refreshOwner === null)).toBe(true);

    await call(project, "linear_credentials.clearToken");
    expect(saved("linear")).toEqual({});
    expect(items.size).toBe(proved.length);
  });

  it("gives a browser sign-in only to the project it started for, with nobody here as the one that renews it", async () => {
    linear.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ access_token: "secret-access", refresh_token: "secret-refresh", expires_in: 86_400 }) }));
    const first = await call("ap_github", "linear_oauth.startSession");
    const second = await call("ap_hosted", "linear_oauth.startSession");
    expect(await approve(first)).toBe(0);
    expect(await approve(second)).toBe(200);

    expect(saved("linear")).toEqual({ [HOSTED]: {
      v: 1, authMode: "oauth", token: "secret-access", refreshToken: "secret-refresh", expiresAt: expect.any(String), clientId: ADE_LINEAR_APP_CLIENT_ID,
    } });
    expect(items.get(`${HOSTED} linear`)?.refreshOwner).toBeNull();
    const ended = await call("ap_hosted", "linear_oauth.getSession", { arg: second.sessionId });
    expect(ended.status).toBe("completed");
    expect(JSON.stringify([second, ended])).not.toContain("secret");
  });

  it("does not save a sign-in that ends after another account signed in, after a cancel, or after a disconnect", async () => {
    linear.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ access_token: "secret-access" }) }));
    const switched = await call("ap_hosted", "linear_oauth.startSession");
    account.userId = "user_eve";
    await approve(switched);
    expect(await call("ap_hosted", "linear_oauth.getSession", { arg: switched.sessionId })).toMatchObject({ status: "failed" });

    account.userId = "user_ada";
    const cancelled = await call("ap_hosted", "linear_oauth.startSession");
    expect(await call("ap_hosted", "linear_oauth.cancelSession", { args: { sessionId: cancelled.sessionId } })).toMatchObject({ status: "expired" });
    expect(await approve(cancelled)).toBe(0);
    expect(items.size).toBe(0);

    const disconnected = await call("ap_hosted", "linear_oauth.startSession");
    await call("ap_hosted", "linear_credentials.clearToken");
    await approve(disconnected);
    expect(saved("linear")).toEqual({});
    expect((await call("ap_hosted", "linear_oauth.getSession", { arg: disconnected.sessionId })).status).not.toBe("completed");
  });

  it("connects Jira after Jira took the token, and answers without it", async () => {
    const args = { siteUrl: "acme.atlassian.net", email: "ada@example.test", apiToken: "secret-jira" };
    linear.mockImplementation(async (_url, init) => {
      const isRight = new Headers(init?.headers).get("authorization") === `Basic ${Buffer.from("ada@example.test:secret-jira").toString("base64")}`;
      return isRight ? Response.json({ accountId: "a1", displayName: "Ada" }) : Response.json({}, { status: 401 });
    });
    expect(await call("ap_github", "jira.getConnectionStatus")).toBe("not handled");
    const connected = await call("ap_github", "jira.connect", { args });
    await expect(call("ap_github", "jira.connect", { args: { ...args, apiToken: "wrong" } })).rejects.toThrow();

    const connection = { v: 1, ...args, siteUrl: "https://acme.atlassian.net" };
    expect(saved("jira")).toEqual({ [CURRENT]: connection, [OLD]: connection });
    const status = await call("ap_github", "jira.getConnectionStatus");
    for (const answer of [connected, status]) {
      expect(answer).toMatchObject({
        connected: true, siteUrl: "https://acme.atlassian.net", email: "ada@example.test", account: { displayName: "Ada" }, credentialStorage: { storage: "account" },
      });
      expect(JSON.stringify(answer)).not.toContain("secret-jira");
    }

    expect(await call("ap_github", "jira.disconnect")).toMatchObject({ connected: false, email: null });
    expect(saved("jira")).toEqual({});
  });

  it("asks for the Linear agent with the project's own sign-in, never renews one that ended, and changes nothing with an unchecked one", async () => {
    linear.mockImplementation(async () => Response.json({ ok: true, installed: false }));
    const grant = (expiresAt: string) => ({ value: JSON.stringify({ v: 1, authMode: "oauth", token: "secret-access", refreshToken: "secret-refresh", expiresAt }) });
    settingRows.push(settingRow(CURRENT, "automations.rule.r1", { name: "Bugs", triggers: [{ type: "linear.agent_delegated" }] }));

    items.set(`${CURRENT} linear`, grant("2000-01-01T00:00:00.000Z"));
    expect(await call("ap_github", "linear_agent.getOverview")).toMatchObject({ available: false, message: expect.stringContaining("being renewed"), rules: [{ id: "r1", name: "Bugs" }] });
    expect(linear).not.toHaveBeenCalled();

    items.set(`${CURRENT} linear`, grant("2999-01-01T00:00:00.000Z"));
    const overview = await call("ap_github", "linear_agent.getOverview");
    expect(overview).toMatchObject({ available: true, status: { installed: false } });
    expect(new Headers(linear.mock.calls[0]![1]?.headers).get("authorization")).toBe("Bearer secret-access");
    expect(JSON.stringify(overview)).not.toContain("secret");

    // Another computer can have connected another workspace since the last sync.
    linear.mockClear();
    account.isOnline = false;
    for (const change of ["registerMember", "unregisterMember", "updateSettings", "uninstall"]) {
      await expect(call("ap_github", `linear_agent.${change}`)).rejects.toThrow("could not reach your account");
    }
    expect(linear).not.toHaveBeenCalled();
  });

  it("adds a GitHub link to the project's own repository, not to one that the caller names", async () => {
    const link = { keyPrefix: "ACME-", urlTemplate: "https://linear.app/acme/issue/ACME-<num>" };
    await call("ap_github", "github.createRepoAutolink", { args: { owner: "someone", name: "else", ...link } });
    expect(github.createRepoAutolink).toHaveBeenCalledWith("acme", "renamed", expect.objectContaining(link));
    expect(await call("ap_hosted", "github.detectRepo")).toBeNull();
    await expect(call("ap_hosted", "github.listRepoAutolinks")).rejects.toThrow("not on GitHub");
  });

  it("changes a project's account settings at its own address, for the signed-in account only", async () => {
    const rows = new Map<string, unknown>([[`${OLD} prs.pollIntervalSeconds`, 60], [`${UNPROVED} prs.transcriptGists`, true]]);
    const settings = createAccountProjectSettings({
      settings: {
        list: async (scope) => ({ ok: true, value: [...rows].filter(([id]) => id.startsWith(`${scope} `)).map(([id, value]) => settingRow(scope!, id.split(" ")[1]!, value)) }),
        deletedKeys: async () => ({ ok: true, value: [] }),
        set: async (scope, key, value, options) => {
          if (options?.expectedAccountUserId !== account.userId) return { ok: false, rejected: true, message: "Another account." };
          rows.set(`${scope} ${key}`, value);
          return { ok: true, value: null };
        },
        remove: async (scope, key) => {
          rows.delete(`${scope} ${key}`);
          return { ok: true, value: null };
        },
      },
      accountUserId: () => account.userId,
    });
    const ask = async (name: string, args?: unknown): Promise<any> => {
      const [domain, action] = name.split(".") as [string, string];
      const answer = await settings.answer({ projectId: "ap_github", domain, action, args });
      return answer.handled ? answer.result : "not handled";
    };
    // The address that nobody proved here is not read.
    expect(await ask("account_project_settings.get")).toEqual({ "prs.transcriptGists": null, "prs.pollIntervalSeconds": 60, "jira.projectKeys": null });
    const [first, second] = await Promise.all([
      ask("lane.setNewLaneDefaults", { defaults: { branchPattern: "{user}/{slug}" } }),
      ask("account_project_settings.set", { key: "jira.projectKeys", value: ["ade", "ADE", "not a key"] }),
    ]);
    expect(first).toMatchObject({ defaults: { branchPattern: "{user}/{slug}" }, primaryBranch: "" });
    expect(second["jira.projectKeys"]).toEqual(["ADE"]);
    expect(rows.get(`${CURRENT} jira.projectKeys`)).toEqual(["ADE"]);
    expect(await ask("lane.getNewLaneDefaults")).toMatchObject({ defaults: { branchPattern: "{user}/{slug}" } });

    await expect(ask("account_project_settings.set", { key: "prs.pollIntervalSeconds", value: 1 })).rejects.toThrow("can't be used");
    account.userId = "user_eve";
    await expect(ask("account_project_settings.set", { key: "prs.transcriptGists", value: true })).rejects.toThrow("account");
    expect(rows.has(`${CURRENT} prs.transcriptGists`)).toBe(false);
  });

  it.each([
    ["nobody is signed in", "ap_github", null],
    ["another account is signed in", "ap_github", "user_eve"],
    ["the project is only on one computer", "ap_local", "user_ada"],
    ["the repository is on another host", "ap_gitlab", "user_ada"],
    ["another repository has the project's address now", "ap_moved", "user_ada"],
    ["the account does not have the project", "repo:github.com/someone/else", "user_ada"],
    ["the address is an old one that nobody proved here", UNPROVED, "user_ada"],
  ])("changes nothing when %s", async (_why, project, userId) => {
    account.userId = userId;
    for (const [name, input] of [
      ["linear_credentials.setToken", { arg: "lin_api_key" }],
      ["linear_credentials.clearToken", {}],
      ["linear_oauth.startSession", {}],
      ["jira.connect", { args: { siteUrl: "acme.atlassian.net", email: "a@example.test", apiToken: "t" } }],
      ["jira.disconnect", {}],
      ["linear_agent.startInstall", {}],
      ["linear_agent.uninstall", {}],
      ["github.createRepoAutolink", { args: { keyPrefix: "A-", urlTemplate: "https://x/<num>" } }],
    ] as const) {
      await expect(call(project, name, input)).rejects.toThrow(/account/);
    }
    expect(items.size).toBe(0);
    expect(linear).not.toHaveBeenCalled();
  });

  it("says that a change is not complete while the account can't have it, or still has an older copy", async () => {
    account.isOnline = false;
    await expect(call("ap_github", "linear_credentials.setToken", { arg: "lin_api_key" })).rejects.toThrow("could not reach your account");

    account.isOnline = true;
    items.set(`${UNPROVED} linear`, { value: JSON.stringify({ token: "older" }) });
    await expect(call("ap_github", "linear_credentials.clearToken")).rejects.toThrow("earlier address");
    expect(saved("linear")).toEqual({ [UNPROVED]: { token: "older" } });
  });

  it("opens only a shared repository's Linear and Jira items to a window with no project", () => {
    for (const [scope, kind, key] of [
      [CURRENT, "integration", "github"],
      [CURRENT, "secret", "linear"],
      ["local:machine:checkout", "integration", "linear"],
      ["repo:gitlab.com/acme/app", "integration", "jira"],
      ["all", "integration", "linear"],
    ]) {
      expect(() => brain.get!(scope, kind, key)).toThrow("With no project");
      expect(() => brain.set!(scope, kind, key, "value", { expectedAccountUserId: "user_ada" })).toThrow("With no project");
    }
    items.set(`${CURRENT} github`, { value: "x" }).set(`${CURRENT} linear`, { value: "x" });
    expect(brain.list!(CURRENT)).toEqual([expect.objectContaining({ scope: CURRENT, key: "linear" })]);
  });
});
