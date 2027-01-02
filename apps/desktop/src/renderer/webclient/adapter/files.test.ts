import { afterEach, expect, it, vi } from "vitest";
import { connectSentry } from "../../../shared/sentry/capture";
import { AdeSyncError, type AdeSyncClient } from "../sync";
import { createFilesNamespace } from "./files";
import { CommandCaller } from "./infra/commandCaller";
import { EventBus } from "./infra/eventBus";
import { createLocalState } from "./infra/localState";
import { createProjectState } from "./infra/projectState";
import { TerminalRegistry } from "./infra/registries";
import type { AdapterEvents } from "./types";

const pin = {
  kind: "remote", key: "remote:env:project", targetId: "env", runtimeName: "private-machine",
  projectId: "project", rootPath: "/private", displayName: "private-project",
} as const;
const input = { laneId: "private-lane", path: "private-path", text: "private-content" };

function saves(action = "files.writeTextAtomic") {
  const sendCommand = vi.fn();
  const requestFile = vi.fn();
  const client = {
    getStatus: () => ({ selectedEnvId: pin.targetId }),
    getCommandDescriptors: () => action ? [{ action, scope: "project" }] : [],
    onProjectCatalog: () => () => {},
    sendCommand, requestFile,
  } as unknown as AdeSyncClient;
  const state = createProjectState(client);
  state.bindProject({ ...pin, baseRef: "main" }, pin.projectId);
  const files = createFilesNamespace({
    client, state, commands: new CommandCaller(client, state), events: new EventBus(), addDispose() {},
    localState: createLocalState(() => state.getProjectId()), terminalRegistry: new TerminalRegistry(),
  });
  return {
    sendCommand, requestFile,
    diff: () => files.writeTextAtomic!(input, pin),
    editor: () => files.writeText!({ ...input, workspaceId: "private-workspace" }, pin),
  };
}

function record() {
  const sent: unknown[] = [];
  const tags: Record<string, string> = {};
  let fingerprint: string[] = [];
  connectSentry({
    withScope: (run) => run({
      setTag: (key, value) => { tags[key] = value; },
      setFingerprint: (value) => { fingerprint = value; },
      setExtras: (extras) => sent.push(extras),
      setLevel() {},
    }),
    captureException: (error) => sent.push({ tags: { ...tags }, fingerprint, message: (error as Error).message }),
    addBreadcrumb: (crumb) => sent.push(crumb),
    logger: { warn() {}, error() {} },
  });
  return sent;
}

afterEach(() => connectSentry(null as never));

it("reports a lost diff save before dispatch once, excluding opt-out and version skew", async () => {
  const { diff, sendCommand } = saves("");
  await expect(diff()).rejects.toMatchObject({ code: "unsupported_action" });
  const sent = record();
  await expect(saves("other").diff()).rejects.toMatchObject({ code: "unsupported_action" });
  expect(sent).toHaveLength(0);
  await expect(diff()).rejects.toMatchObject({ code: "unsupported_action" });
  await expect(diff()).rejects.toMatchObject({ code: "unsupported_action" });
  expect(sendCommand).not.toHaveBeenCalled();
  expect(sent).toEqual([{
    tags: { daex_isolated: "renderer_failure", area: "renderer", stage: "web_diff_save", failure_kind: "missing_descriptor" },
    fingerprint: ["renderer", "web_diff_save", "missing_descriptor"],
    message: "DAEX operation failed",
  }]);
});

it("distinguishes terminal diff timeouts from peer replies and retryable editor timeouts", async () => {
  const { diff, editor, sendCommand, requestFile } = saves();
  const sent = record();
  const peer = new AdeSyncError(input.text, "timeout", { message: input.path });
  const timeout = new AdeSyncError(input.text, "timeout");
  sendCommand.mockRejectedValueOnce(peer).mockRejectedValueOnce(timeout);
  requestFile.mockRejectedValueOnce(timeout);
  await expect(diff()).rejects.toBe(peer);
  await expect(editor()).rejects.toBe(timeout);
  expect(sent).toHaveLength(0);
  await expect(diff()).rejects.toBe(timeout);
  expect(sent).toMatchObject([{ fingerprint: ["renderer", "web_diff_save", "timeout"] }]);
  expect(JSON.stringify(sent)).not.toContain("private");
});

it("preserves the editor rejection if reporting a project handoff fails", async () => {
  const { editor, requestFile } = saves();
  const handoff = new AdeSyncError(input.text, "project_changed");
  requestFile.mockRejectedValueOnce(handoff);
  const withScope = vi.fn(() => { throw new Error("transport unavailable"); });
  connectSentry({ withScope, captureException() {}, addBreadcrumb() {}, logger: { warn() {}, error() {} } });
  await expect(editor()).rejects.toBe(handoff);
  expect(withScope).toHaveBeenCalledOnce();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function searchFixture() {
  let status: { selectedEnvId: string; state: string; readiness: string; activeProjectId: string } = {
    selectedEnvId: pin.targetId,
    state: "connected",
    readiness: "ready",
    activeProjectId: pin.projectId,
  };
  const requestFile = vi.fn();
  const events = new EventBus<AdapterEvents>();
  const client = {
    getStatus: () => status,
    getCommandDescriptors: () => [],
    onProjectCatalog: () => () => {},
    sendCommand: vi.fn(),
    requestFile,
  } as unknown as AdeSyncClient;
  const state = createProjectState(client);
  state.bindProject({ ...pin, baseRef: "main" }, pin.projectId);
  const files = createFilesNamespace({
    client, state, commands: new CommandCaller(client, state), events, addDispose() {},
    localState: createLocalState(() => state.getProjectId()), terminalRegistry: new TerminalRegistry(),
  });
  return {
    files,
    events,
    state,
    requestFile,
    setStatus(next: Partial<typeof status>) {
      status = { ...status, ...next };
    },
  };
}

it("surfaces search failures, preserves empty results, coalesces overlapping queries without stale post-resolution caching, and isolates refreshIndex", async () => {
  const { files, events, requestFile, setStatus } = searchFixture();
  const disconnect = new AdeSyncError("Reconnecting to this computer.", "not_connected");

  // Failed searches reject instead of returning fake empty arrays, and errors are never cached.
  requestFile.mockRejectedValueOnce(disconnect).mockRejectedValueOnce(disconnect);
  await expect(files.quickOpen!({ workspaceId: "primary", query: "app", limit: 30, includeIgnored: false }, pin))
    .rejects.toBe(disconnect);
  await expect(files.searchText!({ workspaceId: "primary", query: "TODO", limit: 300, includeIgnored: false }, pin))
    .rejects.toBe(disconnect);
  expect(requestFile).toHaveBeenCalledTimes(2);

  // Genuine empty answers are preserved cleanly.
  requestFile.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
  await expect(files.quickOpen!({ workspaceId: "primary", query: "empty", limit: 30, includeIgnored: false }, pin))
    .resolves.toEqual([]);
  await expect(files.searchText!({ workspaceId: "primary", query: "empty", limit: 300, includeIgnored: false }, pin))
    .resolves.toEqual([]);

  // Overlapping equivalent searches coalesce onto one wire request.
  const inflightQuick = deferred<Array<{ path: string }>>();
  const inflightText = deferred<Array<{ path: string; line: number; column: number; preview: string }>>();
  requestFile.mockReturnValueOnce(inflightQuick.promise).mockReturnValueOnce(inflightText.promise);

  const q1 = files.quickOpen!({ workspaceId: "primary", query: "app", limit: 30, includeIgnored: false }, pin);
  const q2 = files.quickOpen!({ workspaceId: "primary", query: " app ", limit: 30 }, pin);
  const t1 = files.searchText!({ workspaceId: "primary", query: "TODO", limit: 300, includeIgnored: false }, pin);
  const t2 = files.searchText!({ workspaceId: "primary", query: " TODO ", limit: 300 }, pin);
  expect(requestFile).toHaveBeenCalledTimes(6);
  inflightQuick.resolve([{ path: "src/app.ts" }]);
  inflightText.resolve([{ path: "src/app.ts", line: 1, column: 1, preview: "// TODO" }]);
  await expect(Promise.all([q1, q2])).resolves.toEqual([[{ path: "src/app.ts" }], [{ path: "src/app.ts" }]]);
  await expect(Promise.all([t1, t2])).resolves.toEqual([
    [{ path: "src/app.ts", line: 1, column: 1, preview: "// TODO" }],
    [{ path: "src/app.ts", line: 1, column: 1, preview: "// TODO" }],
  ]);

  // Sequential searches after resolution ask the host fresh so external host edits
  // are never masked while web watchChanges is a no-op.
  requestFile.mockResolvedValueOnce([{ path: "src/external-edit.ts" }])
    .mockResolvedValueOnce([{ path: "src/external-edit.ts", line: 2, column: 1, preview: "// updated" }]);
  await expect(files.quickOpen!({ workspaceId: "primary", query: "app", limit: 30, includeIgnored: false }, pin))
    .resolves.toEqual([{ path: "src/external-edit.ts" }]);
  await expect(files.searchText!({ workspaceId: "primary", query: "TODO", limit: 300, includeIgnored: false }, pin))
    .resolves.toEqual([{ path: "src/external-edit.ts", line: 2, column: 1, preview: "// updated" }]);
  expect(requestFile).toHaveBeenCalledTimes(8);

  // While reconnecting/disconnected, search bypasses coalescing and surfaces the live disconnect error.
  setStatus({ state: "reconnecting", readiness: "disconnected" });
  requestFile.mockRejectedValueOnce(disconnect);
  await expect(files.quickOpen!({ workspaceId: "primary", query: "app", limit: 30, includeIgnored: false }, pin))
    .rejects.toBe(disconnect);
  expect(requestFile).toHaveBeenCalledTimes(9);

  // Reconnect invalidation notifies files.onChange listeners for the workspace.
  setStatus({ state: "connected", readiness: "ready" });
  const received: unknown[] = [];
  const off = files.onChange!((event) => received.push(event), pin);
  events.emit("filesInvalidated", { tables: [], domains: ["files"], at: "2026-12-29T00:00:00.000Z" });
  off();
  expect(received).toContainEqual({
    workspaceId: "primary",
    type: "modified",
    path: "",
    ts: "2026-12-29T00:00:00.000Z",
  });

  // refreshIndex evicts in-flight quickOpen entries and prevents concurrent non-refresh
  // queries from sharing pre-refresh in-flight promises.
  const inflightRefresh = deferred<Array<{ path: string }>>();
  const inflightOther1 = deferred<Array<{ path: string }>>();
  const inflightOther2 = deferred<Array<{ path: string }>>();
  requestFile
    .mockReturnValueOnce(inflightRefresh.promise)
    .mockReturnValueOnce(inflightOther1.promise)
    .mockReturnValueOnce(inflightOther2.promise);
  const refreshPromise = files.quickOpen!({ workspaceId: "primary", query: "app", limit: 30, refreshIndex: true }, pin);
  const other1 = files.quickOpen!({ workspaceId: "primary", query: "other", limit: 30, includeIgnored: false }, pin);
  const other2 = files.quickOpen!({ workspaceId: "primary", query: "other", limit: 30, includeIgnored: false }, pin);
  expect(requestFile).toHaveBeenCalledTimes(12);
  inflightOther1.resolve([{ path: "src/pre-refresh.ts" }]);
  inflightOther2.resolve([{ path: "src/post-refresh.ts" }]);
  inflightRefresh.resolve([{ path: "src/refreshed.ts" }]);
  await expect(other1).resolves.toEqual([{ path: "src/pre-refresh.ts" }]);
  await expect(other2).resolves.toEqual([{ path: "src/post-refresh.ts" }]);
  await expect(refreshPromise).resolves.toEqual([{ path: "src/refreshed.ts" }]);
});

it("rejects in-flight searches across a project switch and never leaks prior-project cached results", async () => {
  const { files, events, state, requestFile, setStatus } = searchFixture();
  const pinB = {
    ...pin,
    key: "remote:env:project-b",
    projectId: "project-b",
    rootPath: "/private-b",
    displayName: "private-project-b",
  } as const;

  const inflightQuick = deferred<Array<{ path: string }>>();
  const inflightText = deferred<Array<{ path: string; line: number; column: number; preview: string }>>();
  requestFile.mockReturnValueOnce(inflightQuick.promise).mockReturnValueOnce(inflightText.promise);

  const quickPromise = files.quickOpen!({ workspaceId: "primary", query: "shared", limit: 30 }, pin);
  const textPromise = files.searchText!({ workspaceId: "primary", query: "shared", limit: 300 }, pin);

  // Switch active project before the host answers.
  events.emit("projectBoundary", { projectId: pinB.projectId });
  setStatus({ activeProjectId: pinB.projectId });
  state.bindProject({ ...pinB, baseRef: "main" }, pinB.projectId);
  events.emit("projectChanged", { ...pinB, baseRef: "main" });

  inflightQuick.resolve([{ path: "project-a/secret.ts" }]);
  inflightText.resolve([{ path: "project-a/secret.ts", line: 1, column: 1, preview: "secret" }]);

  await expect(quickPromise).rejects.toMatchObject({ code: "project_changed", adeExpected: "environment" });
  await expect(textPromise).rejects.toMatchObject({ code: "project_changed", adeExpected: "environment" });

  // Searching the same workspaceId and query on project-b hits the host under project-b.
  requestFile.mockResolvedValueOnce([{ path: "project-b/index.ts" }]);
  await expect(files.quickOpen!({ workspaceId: "primary", query: "shared", limit: 30 }, pinB))
    .resolves.toEqual([{ path: "project-b/index.ts" }]);
  expect(requestFile).toHaveBeenLastCalledWith(
    "quickOpen",
    { workspaceId: "primary", query: "shared", limit: 30 },
    { projectId: pinB.projectId },
  );
});
