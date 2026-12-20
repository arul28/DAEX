import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { takeCliSessionsToReopen } from "../../../../desktop/src/main/services/pty/cliReopenAfterRestart";
import {
  closeLiveTurnProjectsRecord,
  enableLiveTurnProjectsRecord,
  noteLiveTurn,
  noteProjectWatch,
  recordPlannedBrainStop,
  takeLiveTurnProjectsFromStoppedBrains,
} from "../../../../desktop/src/main/services/runtime/liveTurnProjects";
import { isBotsScopeRoot } from "../bots/botsScopeRouting";
import { openLiveTurnScopesAfterStop } from "./liveTurnProjectsOpen";

const SIX_HOURS_MS = 6 * 60 * 60_000;

describe("a brain start after an update stopped a scout mid-turn", () => {
  let dir = "";
  let runtimeDir = "";
  let socketPath = "";
  let botsRoot = "";
  let projectRoot = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-live-turn-open-"));
    runtimeDir = path.join(dir, "home", "runtime");
    socketPath = path.join(dir, "home", "ade.sock");
    botsRoot = path.join(dir, "home", "bots", "state");
    projectRoot = path.join(dir, "project");
    fs.mkdirSync(botsRoot, { recursive: true });
    fs.mkdirSync(projectRoot, { recursive: true });
  });

  afterEach(() => {
    closeLiveTurnProjectsRecord();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(["pr", "terminal"] as const)("reopens an idle project for a %s watch without continuing the chat", async (kind) => {
    enableLiveTurnProjectsRecord({ runtimeDir, socketPath });
    noteLiveTurn(projectRoot, "chat:idle", true);
    noteProjectWatch(projectRoot, "pr", true);
    noteProjectWatch(projectRoot, "terminal", true);
    noteLiveTurn(projectRoot, "chat:idle", false);
    noteProjectWatch(projectRoot, kind === "pr" ? "terminal" : "pr", false);
    expect(recordPlannedBrainStop({ runtimeDir, socketPath })).toMatchObject({ projects: 1, chats: 0 });
    const roots = takeLiveTurnProjectsFromStoppedBrains({ runtimeDir, socketPath });
    expect(roots).toEqual([projectRoot]);
    expect(takeCliSessionsToReopen(projectRoot, SIX_HOURS_MS)).toEqual([]);
  });

  it("opens the bots scope (no registered project) and its chat service finds the scout's chat to continue", async () => {
    // The stopped brain: a scout turn in the bots scope and a chat turn in a project.
    enableLiveTurnProjectsRecord({ runtimeDir, socketPath });
    noteLiveTurn(botsRoot, "chat:scout-chat", true);
    noteLiveTurn(projectRoot, "chat:project-chat", true);
    expect(recordPlannedBrainStop({ runtimeDir, socketPath })).toMatchObject({ projects: 2, chats: 2, failed: 0 });

    // The next brain.
    const roots = takeLiveTurnProjectsFromStoppedBrains({ runtimeDir, socketPath, maxStoppedAgeMs: SIX_HOURS_MS });
    expect(roots).toEqual(expect.arrayContaining([path.resolve(botsRoot), path.resolve(projectRoot)]));
    const openProject = vi.fn(async () => undefined);
    // Booting the bots scope starts its chat service, which takes its list at start.
    let continuedInBots: ReturnType<typeof takeCliSessionsToReopen> = [];
    const openBots = vi.fn(async () => {
      continuedInBots = takeCliSessionsToReopen(botsRoot, SIX_HOURS_MS);
    });
    const warn = vi.fn();

    const result = await openLiveTurnScopesAfterStop(roots, {
      projectIdAt: (root) => (root === path.resolve(projectRoot) ? "project-1" : null),
      openProject,
      botsScope: { isRoot: (root) => isBotsScopeRoot(root, botsRoot), open: openBots },
      stopping: () => false,
      logger: { warn },
    });

    expect(result).toEqual({ opened: 2 });
    expect(openProject).toHaveBeenCalledWith("project-1");
    expect(openBots).toHaveBeenCalledTimes(1);
    expect(continuedInBots).toEqual([
      expect.objectContaining({ sessionId: "scout-chat", kind: "chat", midTurn: true }),
    ]);
    expect(warn).not.toHaveBeenCalled();
    // Both settled: a crash now leaves nothing for the brain after this one to reopen.
    expect(fs.readdirSync(path.join(runtimeDir, "live-turns")).filter((name) => name.includes(".pending."))).toEqual([]);
  });

  it("keeps the bots scope for the next brain when its boot fails, and settles a root nothing here owns", async () => {
    enableLiveTurnProjectsRecord({ runtimeDir, socketPath });
    noteLiveTurn(botsRoot, "chat:scout-chat", true);
    noteLiveTurn(projectRoot, "chat:gone-project-chat", true);
    recordPlannedBrainStop({ runtimeDir, socketPath });
    const roots = takeLiveTurnProjectsFromStoppedBrains({ runtimeDir, socketPath, maxStoppedAgeMs: SIX_HOURS_MS });

    const result = await openLiveTurnScopesAfterStop(roots, {
      projectIdAt: () => null,
      openProject: vi.fn(),
      botsScope: { isRoot: (root) => isBotsScopeRoot(root, botsRoot), open: async () => { throw new Error("boot failed"); } },
      stopping: () => false,
      logger: { warn: vi.fn() },
    });

    expect(result).toEqual({ opened: 0 });
    const pendingName = fs.readdirSync(path.join(runtimeDir, "live-turns")).find((name) => name.endsWith(".pending.json"));
    const pending = JSON.parse(fs.readFileSync(path.join(runtimeDir, "live-turns", pendingName!), "utf8")) as { projects: string[] };
    expect(pending.projects).toEqual([path.resolve(botsRoot)]);
  });
});
