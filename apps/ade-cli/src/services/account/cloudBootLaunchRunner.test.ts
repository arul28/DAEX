import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import type { CloudLaunchStagesUpdate } from "../../../../account-directory/src/cloud/contract";
import { resolveMachineAdeLayout } from "../projects/machineLayout";
import { ProjectRegistry } from "../projects/projectRegistry";
import { ensureRunnerWorkspaceProject, runCloudBootLaunch, type CloudBootLaunchDeps } from "./cloudBootLaunch";

const logger = { info: () => {}, warn: () => {} };
const signedInAccount = {
  isSignedIn: () => true,
  startDeviceLogin: async () => { throw new Error("already signed in"); },
  pollDeviceLogin: async () => { throw new Error("already signed in"); },
};
const LAUNCH = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";

const doneReport = {
  state: "done",
  stages: [
    expect.objectContaining({ id: "computer", status: "done" }),
    expect.objectContaining({ id: "join", status: "done" }),
  ],
};

describe("runCloudBootLaunch: a borrowed runner with no repository", () => {
  let dir: string;
  let stateFile: string;
  let reports: CloudLaunchStagesUpdate[];
  let runnerOrigin: string | null;
  let setUps: number;
  let workspaces: number;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-boot-runner-"));
    stateFile = path.join(dir, "cloud-launch.json");
    reports = [];
    runnerOrigin = null;
    setUps = 0;
    workspaces = 0;
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const api = {
    launchStatus: async () => ({
      launchId: LAUNCH,
      kind: "runner",
      state: "joined",
      request: null,
      stages: [],
      runner: { ...(runnerOrigin ? { projectOrigin: runnerOrigin } : {}) },
    }),
    reportLaunchStages: async (_launchId: string, update: CloudLaunchStagesUpdate) => {
      reports.push(update);
      return {};
    },
  } as unknown as CloudApiClient;

  const boot = (overrides: Partial<CloudBootLaunchDeps> = {}) => runCloudBootLaunch({
    launchId: LAUNCH, joinCode: null, instanceId: "maderunner12345", stateFile, logger, api: () => api,
    account: signedInAccount,
    approveHeadless: null,
    setUpProject: async () => {
      setUps += 1;
      return { projectId: "project-repo", rootPath: dir, freshClone: true };
    },
    ensureRunnerWorkspace: () => {
      workspaces += 1;
      return { projectId: "project-runner", rootPath: path.join(dir, "runner-workspace") };
    },
    launches: async () => { throw new Error("a runner launch starts no chat"); },
    sleep: async () => {},
    ...overrides,
  } satisfies CloudBootLaunchDeps);

  it("registers one managed empty project when no origin is named, and a restart does not repeat it", async () => {
    await boot();
    expect(workspaces).toBe(1);
    expect(setUps).toBe(0);
    expect(reports).toEqual([doneReport]);

    await boot();
    expect(workspaces).toBe(1);
    expect(reports).toHaveLength(1);
  });

  it("still registers the managed project when the warm clone fails", async () => {
    runnerOrigin = "github.com/acme/app";
    await boot({
      setUpProject: async () => {
        setUps += 1;
        throw new Error("repository not found");
      },
    });
    expect(setUps).toBe(1);
    expect(workspaces).toBe(1);
    expect(reports.map((update) => update.state)).toEqual(["joined", "done"]);
    expect(reports.at(-1)).toEqual(doneReport);
  });

  it("does not register an empty workspace project when the warm clone succeeds", async () => {
    runnerOrigin = "github.com/acme/app";
    await boot();
    expect(setUps).toBe(1);
    expect(workspaces).toBe(0);
    expect(reports.at(-1)).toMatchObject({
      state: "done",
      stages: expect.arrayContaining([expect.objectContaining({ id: "clone", status: "done", detail: "acme/app" })]),
    });
  });
});

it("a runner workspace project is an empty system project inside the brain home and is idempotent", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-runner-workspace-")));
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  vi.stubEnv("ADE_HOME", home);
  try {
    const registry = new ProjectRegistry(resolveMachineAdeLayout());
    const first = ensureRunnerWorkspaceProject(registry, home);
    expect(first.rootPath).toBe(path.join(home, "runner-workspace"));
    expect(first.gitOriginUrl).toBeNull();
    expect(first.catalogVisibility).toBe("system");
    expect(fs.readdirSync(first.rootPath).filter((name) => name !== ".daex" && name !== ".ade")).toEqual([]);
    expect(registry.list().map((record) => record.projectId)).toContain(first.projectId);

    const second = ensureRunnerWorkspaceProject(registry, home);
    expect(second.projectId).toBe(first.projectId);
    expect(registry.list()).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
