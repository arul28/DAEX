import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudApiClient } from "../cloudApiClient";
import { connectSentry, type SentryApi } from "../sentry/capture";
import { runAdeCloudAccountCall } from "./accountCalls";
import { createAdeCloudAccountReader } from "./accountReader";
import { createAdeCloudIntegrationReads } from "./integrationReads";

/**
 * The account calls the web client and the desktop's main process both send:
 * what reaches the account server from a surface's input. The client is the
 * network boundary, so it is the one fake.
 */
function client(overrides: Partial<Record<keyof CloudApiClient, unknown>> = {}): CloudApiClient {
  return {
    saveAlwaysAllow: vi.fn(async (update: unknown) => ({ limits: (update as { limits: unknown }).limits, revision: "r2", stored: true })),
    macView: vi.fn(async (_id: string, input?: { control?: boolean }) => ({ url: "https://nomac.app/mac/view/tok?embed=1", expiresAt: 1, control: input?.control === true, provider: "nomac" })),
    ...overrides,
  } as unknown as CloudApiClient;
}

describe("account calls", () => {
  it("an always-allowed save sends the normalized rules alone", async () => {
    const api = client();
    const valid = [{ id: "all:linux", scope: "all", os: "linux", target: null, label: null, createdAt: 42 }];
    const ok = await runAdeCloudAccountCall(api, { call: "saveLimits", update: { limits: { alwaysAllow: valid, machinesPerDay: 3 }, ifRevision: "r1" } });
    expect(ok.ok).toBe(true);
    expect(api.saveAlwaysAllow).toHaveBeenCalledWith({ limits: { alwaysAllow: valid }, ifRevision: "r1" });
  });

  it("a malformed always-allowed list is refused, so the saved rules stay", async () => {
    const api = client();
    const bad = await runAdeCloudAccountCall(api, { call: "saveLimits", update: { limits: { alwaysAllow: [{ scope: "project", os: "linux", target: "" }] } } });
    expect(bad.ok).toBe(false);
    expect(api.saveAlwaysAllow).not.toHaveBeenCalled();
  });

  it("a Mac's screen link asks the account server for that computer, watch only unless control is true", async () => {
    const api = client();
    const watch = await runAdeCloudAccountCall(api, { call: "macView", instanceId: "mac-1" });
    const drive = await runAdeCloudAccountCall(api, { call: "macView", instanceId: "mac-1", control: true });
    expect(api.macView).toHaveBeenNthCalledWith(1, "mac-1", { control: false });
    expect(api.macView).toHaveBeenNthCalledWith(2, "mac-1", { control: true });
    expect(watch).toMatchObject({ ok: true, result: { control: false } });
    expect(drive).toMatchObject({ ok: true, result: { control: true } });
  });

  it.each([
    ["a computer id that isn't one", { instanceId: "../../cloud/account" }],
    ["a control that isn't true or false", { instanceId: "mac-1", control: "yes" }],
  ])("a Mac's screen link refuses %s before anything is sent", async (_name, given) => {
    const api = client();
    const answer = await runAdeCloudAccountCall(api, { call: "macView", ...given });
    expect(answer).toMatchObject({ ok: false, code: "invalid", status: 400 });
    expect(api.macView).not.toHaveBeenCalled();
  });
});

describe("Jira with no computer", () => {
  // Jira Cloud's own rule: 400 for a search with no restriction.
  const unbounded = (jql: string) => /^\s*(order\s+by\b|$)/i.test(jql);
  const connected = (jql: string) => unbounded(jql)
    ? { ok: false as const, code: "integration_failed", status: 502, message: "Jira didn't answer that request. Try again soon." }
    : { ok: true as const, result: { siteUrl: "https://acme.atlassian.net", issues: [], nextPageToken: null } };
  const refused = (code: string, message: string) => () => ({ ok: false as const, code, status: 409, message });

  it.each([
    ["a working connection", connected, { connected: true, siteUrl: "https://acme.atlassian.net", error: null }],
    ["a token Jira refuses", refused("jira_refused", "Jira refused it."), { connected: false, error: { reason: "unauthenticated", message: "Jira refused it." } }],
    ["nothing saved", refused("jira_not_connected", "Not connected."), { connected: false, error: null }],
  ])("the project's status says %s, and every issue list is a search Jira takes", async (_name, jira, expected) => {
    const sent: string[] = [];
    const reads = createAdeCloudIntegrationReads(() => (async (input: { jql: string }) => {
      sent.push(input.jql);
      return jira(input.jql);
    }) as never);
    const ask = (action: string, args?: unknown) => reads.answer({ origin: "github.com/acme/widgets" }, { domain: "jira", action, args });
    expect(await ask("getConnectionStatus")).toMatchObject({ handled: true, result: expected });
    await Promise.allSettled((["open", "done", "all"] as const).map((state) => ask("listIssues", { state })));
    expect(sent).toHaveLength(4);
    expect(sent.filter(unbounded)).toEqual([]);
  });
});

describe("accountReader hosted workspace listing", () => {
  afterEach(() => {
    connectSentry(null as unknown as SentryApi);
  });

  it("surfaces hosted lane-listing failures with cause attached and skips Sentry on transient network drops", async () => {
    const captured: unknown[] = [];
    connectSentry({
      withScope: (cb) => cb({ setTag: () => {}, setExtras: () => {}, setFingerprint: () => {}, setLevel: () => {} }),
      captureException: (err) => {
        captured.push(err);
        return "evt-1";
      },
      addBreadcrumb: () => {},
      logger: { warn: () => {}, error: () => {} },
    });

    const scope = { origin: "https://git.ade-app.dev/p/abcdefghijklmnopqrstuvwx.git", machineKey: null };

    // Transient browser fetch drop: rejects (never fakes empty lane list) and stays out of Sentry.
    const transientReader = createAdeCloudAccountReader({
      hosted: async () => ({}),
      cloud: () => ({
        projectOverview: async () => { throw new TypeError("Failed to fetch"); },
        gitSummary: async () => null,
      }),
      github: () => null,
    });
    await expect(transientReader.answer(scope, { domain: "file", action: "listWorkspaces" })).rejects.toThrow();
    expect(captured).toHaveLength(0);

    // Unexpected server error: rejects with its message, reports once per origin with cause attached.
    const rootCause = Object.assign(new Error("HTTP 500 Internal Server Error"), { status: 500 });
    const serverErrReader = createAdeCloudAccountReader({
      hosted: async () => ({}),
      cloud: () => ({
        projectOverview: async () => { throw rootCause; },
        gitSummary: async () => null,
      }),
      github: () => null,
    });
    await expect(serverErrReader.answer(scope, { domain: "file", action: "listWorkspaces" }))
      .rejects.toThrow("HTTP 500 Internal Server Error");
    // A second retry for the same origin does not flood Sentry.
    await expect(serverErrReader.answer(scope, { domain: "file", action: "listWorkspaces" })).rejects.toThrow();
    expect(captured).toHaveLength(1);
    expect(captured[0]).toBeInstanceOf(Error);
    expect((captured[0] as Error).cause).toBe(rootCause);

    // Clearing the reader (sign-out / account switch) resets the Sentry dedupe set too.
    serverErrReader.clear();
    await expect(serverErrReader.answer(scope, { domain: "file", action: "listWorkspaces" })).rejects.toThrow();
    expect(captured).toHaveLength(2);
  });
});
