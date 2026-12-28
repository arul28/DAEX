import { afterEach, expect, it, vi } from "vitest";
import { connectSentry } from "../../../shared/sentry/capture";
import { AdeSyncError, type AdeSyncClient } from "../sync";
import { createFilesNamespace } from "./files";
import { CommandCaller } from "./infra/commandCaller";
import { EventBus } from "./infra/eventBus";
import { createLocalState } from "./infra/localState";
import { createProjectState } from "./infra/projectState";
import { TerminalRegistry } from "./infra/registries";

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
