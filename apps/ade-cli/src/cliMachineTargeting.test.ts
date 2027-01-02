import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMultiProjectRpcRequestHandler } from "./multiProjectRpcServer";
import { CLOUD_ON_COMPUTER_PLANS, buildCliPlan, parseCliArgs, runCli } from "./cli";
import { runMachineHealth } from "./cliCloudHealth";
import { cloudDeleteFreezeRefusal, freezeCloudComputerForSleep, liftCloudSleepFreeze } from "./services/power/cloudDeleteFreeze";
import {
  commandStartsComputer,
  createMachineRemoteConnection,
  ensureCloudRunnerTarget,
  extractCloudRunnerFlags,
  extractMachineTargeting,
  peekCloudRunnerOs,
} from "./cliMachineTargeting";
import type { GlobalOptions } from "./cli";
import { resolveMachineAdeLayout } from "./services/projects/machineLayout";
import { ProjectRegistry } from "./services/projects/projectRegistry";
import { resolvePendingInputResponse, type PendingInputResponseFlags } from "../../desktop/src/shared/pendingInputCommand";
import type { PendingInputRequest } from "../../desktop/src/shared/types/chat";
import { commandFlag, parseCommandLine } from "../../desktop/src/shared/shell";
import { adoptScoutsCommand, scoutAdoptionOf } from "../../account-directory/src/cloud/computerCommands";
import type { CloudScoutHandoffResult } from "./services/bots/cloudScoutHandoff";

/**
 * A request sent to another machine through this machine's brain. The brain is
 * the process boundary: a socket server that answers `machines.call` as the
 * other machine would.
 */

let dir: string;
let server: net.Server | null = null;
const savedHome = process.env.ADE_HOME;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-machine-targeting-"));
  process.env.ADE_HOME = path.join(dir, "home");
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  if (savedHome === undefined) delete process.env.ADE_HOME;
  else process.env.ADE_HOME = savedHome;
  fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * A brain whose other machine has these lanes; records every chat it creates
 * there, and every call's wake ask. `hold` keeps an action's answer back until
 * it settles (a sleeping computer starting first).
 */
async function startBrain(lanesThere: Array<{ id: string; laneType: string }>, hold?: Promise<void>, kickoffError?: { code: string; message: string }) {
  const created: Array<Record<string, unknown>> = [];
  const calls: Array<{ name: string; wake: unknown }> = [];
  const answer = async (method: string, params: Record<string, any>): Promise<unknown> => {
    if (method === "ade/initialize") return { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "cto" } };
    if (method === "ade/actions/call" && params.arguments?.action === "land") {
      return { structuredContent: { domain: "pr", action: "land", result: { success: false, error: "Conflict" } } };
    }
    if (method === "ade/actions/call" && params.arguments?.action === "installApp") {
      return { structuredContent: { domain: "ios_simulator", action: "installApp", result: { ok: false } } };
    }
    if (method === "ade/actions/call" && params.arguments?.action === "startCrossMachineHandoff") {
      created.push(params.arguments.args);
      return { structuredContent: { result: { queued: true } } };
    }
    if (method !== "machines.call") return {};
    if (params.request?.method === "projects.clone" && params.machine === "Box" && params.request.params.parentDir === "~/Code") {
      return { machine: { name: "Box" }, result: { rootPath: "/remote/Code/repo" } };
    }
    const request = params.request?.params ?? {};
    calls.push({ name: String(request.name), wake: params.wake });
    if (hold && request.name === "run_ade_action") await hold;
    if (request.name === "list_lanes" && params.clone && params.cloneDir === "~/Code" && params.scope.selector === "Private project") {
      return { machine: { name: "Box" }, project: { rootPath: "/remote/Code/repo" }, result: { structuredContent: { lanes: lanesThere } } };
    }
    if (request.name === "list_lanes") return { machine: { name: "Box" }, result: { structuredContent: { lanes: lanesThere } } };
    if (request.name === "run_ade_action" && request.arguments?.action === "createSession") {
      created.push(request.arguments.args);
      return { machine: { name: "Box" }, result: { structuredContent: { id: "chat-there" } } };
    }
    if (kickoffError && request.arguments?.action === "messageSession") {
      return { machine: { name: "Box" }, result: { isError: true, structuredContent: { error: kickoffError } } };
    }
    return { machine: { name: "Box" }, result: {} };
  };
  const socketPath = await serveBrain(answer);
  const options = parseCliArgs(["--socket", socketPath, "chat", "create"]).options;
  return { created, calls, options };
}

/** A brain at a socket of its own, answering every request with `answer`. */
async function serveBrain(answer: (method: string, params: Record<string, any>) => Promise<unknown>): Promise<string> {
  // Windows serves a named pipe, never a socket file.
  const socketPath = process.platform === "win32"
    ? `\\\\.\\pipe\\${path.basename(dir)}`
    : path.join(dir, "b.sock");
  server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line) as { id?: number; method: string; params?: Record<string, unknown> };
        if (message.id === undefined) continue;
        void answer(message.method, message.params ?? {}).then((result) => {
          if (!socket.destroyed) socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
        });
      }
    });
  });
  await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
  return socketPath;
}

/**
 * A repository with two clones and a worktree on this machine and on Box, a second one only on Box, and an unrelated one here.
 * `slow`: the disk of a clone here does not answer now. It did before for the main one, so that one still ranks first.
 * `unplugged`: a folder here is on a drive that is not there: the `main` one beside a live clone, or the
 * repository's `only` one, or `every` folder of this machine. Box then has one
 * clone, and Nas is online with no project list.
 */
async function serveClones({ slow = false, unplugged = null }: { slow?: "main" | "second" | false; unplugged?: "main" | "only" | "every" | null } = {}) {
  const origin = "https://github.com/example/repo.git";
  const main = path.join(dir, "main");
  const second = path.join(dir, "second");
  fs.mkdirSync(main);
  execFileSync("git", ["init", "-q", main]);
  execFileSync("git", ["-C", main, "remote", "add", "origin", origin]);
  const registered: string[] = [];
  const chatsByProject: Record<string, string[]> = {
    "example/box-only": ["box-only"],
    other: ["box-other"],
    "p-other": ["here-other"],
    "p-main": ["here-main", "shared"],
    [secondId]: ["shared", "here-second"],
    "p-worktree": ["here-worktree"],
    "r-main": ["box-main"],
    "r-second": ["box-second"],
    "r-worktree": ["box-worktree"],
  };
  const sessionsOf = (projectId: unknown, action: unknown) => ({
    structuredContent: {
      domain: "chat",
      action,
      result: action === "listSessions" ? (chatsByProject[String(projectId)] ?? []).map((sessionId) => ({ sessionId })) : [],
    },
  });
  const project = (projectId: string, rootPath: string, extra: Record<string, unknown> = {}) =>
    ({ projectId, rootPath, displayName: "repo", gitOriginUrl: origin, exists: true, lastOpenedAt: 1, ...extra });
  const socketPath = await serveBrain(async (method, params) => {
    if (method === "ade/initialize") return { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "cto" } };
    if (method === "projects.add") {
      registered.push(params.rootPath);
      return project("p-main", main);
    }
    if (method === "projects.list") {
      if (unplugged) {
        return [
          project(goneId, path.join(dir, "gone"), { exists: undefined, folderState: "driveMissing", isMain: true, lastOpenedAt: 9 }),
          ...(unplugged === "main" ? [project("p-main", main)] : []),
          ...(unplugged === "every" ? [] : [project("p-other", path.join(dir, "other"), { gitOriginUrl: "https://github.com/example/other.git" })]),
        ];
      }
      return [
        project(secondId, second, { lastOpenedAt: 9, ...(slow === "second" ? { exists: undefined, folderState: "unknown" } : {}) }),
        // An older brain says nothing of a lane's worktree but its path.
        project("p-lane", path.join(main, ".ade", "worktrees", "lane")),
        project("p-main", main, { isMain: true, ...(slow === "main" ? { folderState: "unknown" } : {}) }),
        project("p-worktree", path.join(dir, "worktree"), { worktreeOf: { rootPath: main, displayName: "repo" } }),
        project(goneId, path.join(dir, "gone"), { exists: false }),
        project(goneElsewhereId, path.join(dir, "gone-elsewhere"), { exists: false, gitOriginUrl: "https://github.com/example/unlisted.git" }),
        project("p-other", path.join(dir, "other"), { gitOriginUrl: "https://github.com/example/other.git" }),
      ];
    }
    if (method === "machines.list") {
      const there = (projectId: string, extra: Record<string, unknown> = {}) =>
        ({ projectId, name: "repo", rootPath: `/box/${projectId}`, origin: "github.com/example/repo", lastOpenedAt: 1, exists: true, ...extra });
      return {
        state: "ok",
        machines: [
          { machineKey: "here", name: "Here", isThisMachine: true, online: true },
          { machineKey: "box", name: "Box", isThisMachine: false, online: true, projects: [...(unplugged ? [] : [there("r-second", { lastOpenedAt: 9 })]), there("r-worktree", { isWorktree: true, lastOpenedAt: 99 }), there("r-main", { isMain: true })] },
          ...(unplugged ? [{ machineKey: "nas", name: "Nas", isThisMachine: false, online: true }] : []),
        ],
      };
    }
    if (method === "machines.call") {
      const request = params.request?.params ?? {};
      const selector = params.scope.kind === "repo" && params.scope.originUrl === origin ? "r-main" : params.scope.selector;
      return { machine: { name: "Box" }, result: sessionsOf(selector, request.arguments?.action) };
    }
    if (method === "ade/actions/call") return sessionsOf(params.projectId, params.arguments?.action);
    return {};
  });
  const run = (...command: string[]) => runCli(["--socket", socketPath, ...command, "--all-machines", "--json"]);
  const list = async (...project: string[]) => {
    const answer = await run("chat", "list", ...project);
    const rows = JSON.parse(answer.output).sessions as Array<Record<string, unknown>>;
    return rows.map((row) => [row.machine, row.machineProject, row.sessionId ?? row.unavailable]);
  };
  return { main, second, registered, list, run };
}

const secondId = `project_${"2".repeat(24)}`;
/** Registered here, with no folder left here. */
const goneId = `project_${"3".repeat(24)}`;
const unpluggedRow = () => ["Here", "repo", `${path.join(dir, "gone")} is on a drive that is not plugged in`];
const goneElsewhereId = `project_${"4".repeat(24)}`;

it("lists the chats of every clone of the repository on each machine, once, through the clone that holds them", async () => {
  const { main, second, registered, list } = await serveClones();
  expect(await list("--project-root", main)).toEqual([
    ["Here", "repo", "here-main"],
    ["Here", "repo", "shared"],
    ["Here", `repo (${second})`, "here-second"],
    ["Box", "repo", "box-main"],
    ["Box", "repo (/box/r-second)", "box-second"],
  ]);
  // Reading the other clone must not mark it as just opened.
  expect(new Set(registered)).toEqual(new Set([main]));
});

it.each(["the other folder", "it", "its path"])("says that a clone here was not read while its disk does not answer, when the command names %s", async (named) => {
  const { main, second, registered, list } = await serveClones({ slow: "second" });
  const target = { "the other folder": main, it: secondId, "its path": second }[named]!;
  expect((await list("--project-root", target)).filter(([machine]) => machine === "Here")).toEqual([
    ["Here", "repo", "here-main"],
    ["Here", "repo", "shared"],
    ["Here", `repo (${second})`, `the disk of ${second} is not answering; try again`],
  ]);
  expect(registered).not.toContain(second);
});

it("reads every other clone while the disk of the main folder here does not answer", async () => {
  const { main, registered, list } = await serveClones({ slow: "main" });
  expect(await list("--project-root", "example/repo")).toEqual([
    ["Here", "repo", "shared"],
    ["Here", "repo", "here-second"],
    ["Here", `repo (${main})`, `the disk of ${main} is not answering; try again`],
    ["Box", "repo", "box-main"],
    ["Box", "repo (/box/r-second)", "box-second"],
  ]);
  expect(registered).not.toContain(main);
});

// The shell stands in another repository (this one). A command that names a
// project reads that project's folders here, never the shell's.
it("reads the named project with --all-machines, not the current folder", async () => {
  const { main, second, registered, list } = await serveClones();
  const box = [["Box", "repo", "box-main"], ["Box", "repo (/box/r-second)", "box-second"]];
  const mainFirst = [
    ["Here", "repo", "here-main"],
    ["Here", "repo", "shared"],
    ["Here", `repo (${second})`, "here-second"],
    ...box,
  ];
  expect(await list("--project-root", "example/repo")).toEqual(mainFirst);
  expect(await list("--project-root", secondId)).toEqual([
    ["Here", "repo", "shared"],
    ["Here", "repo", "here-second"],
    ["Here", `repo (${main})`, "here-main"],
    ...box,
  ]);
  // The folder of that id was deleted: its record still says which repository, so its clones are read.
  expect(await list("--project-root", goneId)).toEqual(mainFirst);
  // No machine has a folder of it: the id means nothing on Box, and Box is not asked for the current folder's repository.
  expect(await list("--project-root", goneElsewhereId)).toEqual([["Box", undefined, `no folder of ${goneElsewhereId} there`]]);
  // No folder of it here: nothing here is read, and the other machine is asked by name.
  expect(await list("--project-root", "example/box-only")).toEqual([["Box", "example/box-only", "box-only"]]);
  expect(registered).toEqual([]);
  // A name is never the folder called that in the current one.
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(dir);
  expect(await list("--machine-project", "other")).toEqual([["Box", "other", "box-other"]]);
  cwd.mockRestore();

  // The registry holds real paths; the shell can stand in a link to one.
  const link = path.join(dir, "link");
  fs.symlinkSync(main, link, "junction");
  expect(await list("--project-root", link)).toEqual(mainFirst);
});

it("reads the clone that is here, and every other machine, while the main folder is on a drive that is not plugged in", async () => {
  const { main, list } = await serveClones({ unplugged: "main" });
  const here = [["Here", "repo", "here-main"], ["Here", "repo", "shared"]];
  const box = ["Box", "repo", "box-main"];
  // Nas sent no project list: it finds the repository by the origin of the live clone.
  expect(await list("--project-root", goneId)).toEqual([...here, unpluggedRow(), box, ["Nas", goneId, "box-main"]]);
  expect(await list("--project-root", main)).toEqual([...here, box, ["Nas", null, "box-main"]]);
  expect((await list("--project-root", "example/repo")).slice(0, 3)).toEqual([...here, box]);
  // Its path, a lane in it, a link to it and a shell that stands there name the same folder. None is looked at.
  const gone = path.join(dir, "gone");
  const byPath = [...here, unpluggedRow(), box, ["Nas", null, "box-main"]];
  expect(await list("--project-root", gone)).toEqual(byPath);
  expect(await list("--project-root", path.join(gone, ".ade", "worktrees", "lane"))).toEqual(byPath);
  const link = path.join(dir, "link-to-gone");
  fs.symlinkSync(gone, link, "junction");
  expect(await list("--project-root", link)).toEqual(byPath);
  vi.stubEnv("ADE_PROJECT_ROOT", gone);
  expect(await list()).toEqual(byPath);
});

// A read there would hold the command open for good: a blocked read also keeps the process from ending.
it("never reads the shell's folder with --all-machines while its disk does not answer", async () => {
  const { main, second, list, run } = await serveClones({ slow: "second" });
  const home = process.env.ADE_HOME!;
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "projects.json"), JSON.stringify({ version: 2, projects: [{ projectId: secondId, rootPath: second }] }));
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(path.join(second, "src"));
  vi.stubEnv("ADE_PROJECT_ROOT", "");
  const spies = (["existsSync", "statSync", "lstatSync", "readFileSync", "readdirSync", "readlinkSync", "realpathSync"] as const).map((name) => vi.spyOn(fs, name));
  const firstOf = async (...project: string[]) => (await list(...project))[0]?.[2];
  expect(await firstOf("--project-root", "example/box-only")).toBe("box-only");
  expect(await firstOf("--machine-project", "other")).toBe("box-other");
  for (const named of [main, goneId]) expect(await firstOf("--project-root", named)).toBe("here-main");
  for (const command of [["projects", "list"], ["usage", "limits"]]) await run(...command);
  vi.stubEnv("ADE_PROJECT_ROOT", main);
  expect(await firstOf()).toBe("here-main");
  // A disk this machine's brain knows nothing about.
  const unlisted = path.join(dir, "unlisted");
  cwd.mockReturnValue(unlisted);
  expect(await firstOf("--project-root", "example/box-only")).toBe("box-only");
  vi.stubEnv("ADE_PROJECT_ROOT", "");
  for (const command of [["projects", "list"], ["usage", "limits"]]) { await run(...command, "--project-root", "example/repo"); await run(...command); }
  const reads = spies.flatMap((spy) => (spy.mock.calls as unknown[][]).map(([target]) => String(target)));
  expect(reads.filter((target) => [second, unlisted].some((dead) => target.startsWith(dead)))).toEqual([]);
});

it.each(["only", "every"] as const)("reads the other machine's only clone while this machine's copy is on a drive that is not plugged in (%s folder)", async (unplugged) => {
  const { list } = await serveClones({ unplugged });
  const read = [unpluggedRow(), ["Box", "repo", "box-main"]];
  expect((await list("--project-root", "example/repo")).slice(0, 2)).toEqual(read);
  // Nas sent no project list, and the id means nothing there: it is asked by the repository's address.
  expect(await list("--project-root", goneId)).toEqual([...read, ["Nas", goneId, "box-main"]]);
  expect(await list("--project-root", path.join(dir, "gone"))).toEqual([...read, ["Nas", null, "box-main"]]);
});

it("runs a command that names a repository in its clone here, never in a Git worktree registered as a project", async () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.email=test@example.com", "-c", "user.name=Test", ...args]);
  const main = path.join(fs.realpathSync.native(dir), "main");
  const worktree = path.join(fs.realpathSync.native(dir), "worktree");
  fs.mkdirSync(main);
  git(main, "init", "-q");
  git(main, "remote", "add", "origin", "https://github.com/example/repo.git");
  git(main, "commit", "--no-gpg-sign", "--allow-empty", "-qm", "initial");
  git(main, "worktree", "add", "-q", worktree);
  const registry = new ProjectRegistry(resolveMachineAdeLayout());
  const { projectId } = registry.add(main, { catalogVisibility: "recent", registrationSource: "desktop" });
  const registeredWorktree = registry.add(worktree, { catalogVisibility: "recent", registrationSource: "desktop" });
  expect(registeredWorktree.rootPath).toBe(worktree);
  const usedRoots: string[] = [];
  const socketPath = await serveBrain(async (method, params) => {
    if (method === "ade/initialize") return { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "cto" } };
    if (method === "projects.add") {
      usedRoots.push(params.rootPath);
      return { projectId: "p-1", rootPath: params.rootPath, displayName: "repo" };
    }
    return method === "ade/actions/call" ? { structuredContent: { domain: "chat", action: "listSessions", result: [] } } : {};
  });
  const list = () => runCli(["--socket", socketPath, "--project-root", "example/repo", "chat", "list", "--json"]);
  await list();
  expect(new Set(usedRoots)).toEqual(new Set([main]));

  registry.remove(projectId);
  usedRoots.length = 0;
  await expect(list()).rejects.toThrow(`${worktree} (${registeredWorktree.projectId})`);
  // The main clone is on a drive that is not plugged in: the worktree is still one.
  fs.renameSync(main, `${main}-unplugged`);
  await expect(list()).rejects.toThrow(`${worktree} (${registeredWorktree.projectId})`);
  expect(usedRoots).toEqual([]);
});

// Another computer sends its key, its project ids, its chats' ids and their cards' ids,
// and a person or an agent pastes the suggested command into a shell here.
it.each<[string, { machineKey?: string; projectId?: string; sessionId?: string; itemId?: string }, { here: string[]; box: string[] }]>([
  ["ordinary ids: each answer names the folder the command named", {}, {
    here: [`daex --project-root ${secondId} chat respond chat-1 --item item:1 --approve`],
    box: ["daex chat respond chat-1 --item item:1 --approve --machine box --machine-project p-box"],
  }],
  ["a project id that reads as a flag", { projectId: "--machine=evil" }, { here: [`daex --project-root ${secondId} chat respond chat-1 --item item:1 --approve`], box: ["<this folder> chat respond chat-1 --item item:1 --approve --machine box"] }],
  ["a project id with a command in it", { projectId: "p;touch x" }, { here: [`daex --project-root ${secondId} chat respond chat-1 --item item:1 --approve`], box: ["<this folder> chat respond chat-1 --item item:1 --approve --machine box"] }],
  ["a machine key with a command in it", { machineKey: "$(touch x)" }, {
    here: [`daex --project-root ${secondId} chat respond chat-1 --item item:1 --approve`],
    box: process.platform === "win32" ? [] : ['daex chat respond chat-1 --item item:1 --approve --machine "\\$(touch x)" --machine-project p-box'],
  }],
  ["a machine key that reads as a flag", { machineKey: "-x" }, { here: [`daex --project-root ${secondId} chat respond chat-1 --item item:1 --approve`], box: [] }],
  ["a chat id with a command in it", { sessionId: "chat-1 && touch x" }, { here: [], box: [] }],
  ["a chat id that reads as a flag", { sessionId: "--help" }, { here: [], box: [] }],
  ["a card id with a command in it", { itemId: "`touch x`" }, {
    here: [`daex --project-root ${secondId} chat pending chat-1 --text`],
    box: ["daex chat pending chat-1 --text --machine box --machine-project p-box"],
  }],
])("suggests only safe answer commands for %s", async (_label, sent, expected) => {
  const { machineKey = "box", projectId = "p-box", sessionId = "chat-1", itemId = "item:1" } = sent;
  const root = path.join(dir, "repo");
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "remote", "add", "origin", "https://github.com/example/repo.git"]);
  const answerTo = (action: unknown) => ({
    structuredContent: {
      domain: "chat",
      action,
      result: action === "list"
        ? [{ id: sessionId, toolType: "claude-chat", title: "Chat", laneId: "lane-1", pendingInputItemId: itemId }]
        : action === "listPendingInputs"
          ? { ok: true, requests: [{ requestId: itemId, itemId, kind: "approval", title: "Run it?" }] }
          : [],
    },
  });
  const socketPath = await serveBrain(async (method, params) => {
    if (method === "ade/initialize") return { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "cto" } };
    const here = { projectId: secondId, rootPath: root, displayName: "repo", gitOriginUrl: "https://github.com/example/repo.git", exists: true };
    if (method === "projects.add") return here;
    if (method === "projects.list") return [here];
    if (method === "machines.list") {
      return { state: "ok", machines: [
        { machineKey: "here", name: "Here", isThisMachine: true, online: true },
        { machineKey, name: "Box", isThisMachine: false, online: true, projects: [{ projectId, name: "repo", rootPath: "/box/repo", origin: "github.com/example/repo", exists: true }] },
      ] };
    }
    if (method === "machines.call") return { machine: { name: "Box" }, result: answerTo(params.request?.params?.arguments?.action) };
    return method === "ade/actions/call" ? answerTo(params.arguments?.action) : {};
  });
  const { output } = await runCli(["--socket", socketPath, "--project-root", root, "chat", "inbox", "--all-machines", "--json"]);
  const items = JSON.parse(output).items as Array<{ machine: string; respond: string[] }>;
  const first = (machine: string) => items.find((item) => item.machine === machine)!.respond.slice(0, 1)
    // A machine that names no usable folder is reached through this one's path.
    .map((command) => command.replace(/^daex --project-root (?:"[^"]*"|\/\S+|[A-Za-z]:\S+)/, "<this folder>"));
  expect({ here: first("Here"), box: first("Box") }).toEqual(expected);
});

// The answer runs in this folder. When its path can't go into a command, the
// repository's address does: this machine's project id means nothing on Box.
it("suggests an answer that reaches the repository on a machine that names no folder, also from a path no command can hold", async () => {
  const root = path.join(dir, process.platform === "win32" ? "repo (it's)" : "repo\tone");
  const origin = "https://github.com/example/repo.git";
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "remote", "add", "origin", "git@github.com:example/repo.git"]);
  const scopes: unknown[] = [];
  const socketPath = await serveBrain(async (method, params) => {
    if (method === "ade/initialize") return { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "cto" } };
    if (method === "projects.add" || method === "projects.list") {
      const here = { projectId: secondId, rootPath: root, displayName: "repo", gitOriginUrl: origin, exists: true };
      return method === "projects.add" ? here : [here];
    }
    if (method === "machines.list") {
      return { state: "ok", machines: [
        { machineKey: "here", name: "Here", isThisMachine: true, online: true },
        { machineKey: "box", name: "Box", isThisMachine: false, online: true },
      ] };
    }
    if (method !== "machines.call") return {};
    scopes.push(params.scope);
    const action = params.request?.params?.arguments?.action;
    const result = action === "list"
      ? [{ id: "chat-1", toolType: "claude-chat", title: "Chat", laneId: "lane-1", pendingInputItemId: "item:1" }]
      : action === "listPendingInputs"
        ? { ok: true, requests: [{ requestId: "item:1", itemId: "item:1", kind: "approval", title: "Run it?" }] }
        : { ok: true };
    return { machine: { name: "Box" }, result: { structuredContent: { domain: "chat", action, result } } };
  });
  const { output } = await runCli(["--socket", socketPath, "--project-root", root, "chat", "inbox", "--all-machines", "--json"]);
  const [command] = (JSON.parse(output).items as Array<{ respond: string[] }>)[0]!.respond;
  expect(command).toBe(`daex chat respond chat-1 --item item:1 --approve --machine box ${commandFlag("--machine-project", origin)}`);
  scopes.length = 0;
  await runCli(["--socket", socketPath, ...parseCommandLine(command!).slice(1), "--json"]);
  expect(scopes.length).toBeGreaterThan(0);
  expect(scopes.every((scope) => JSON.stringify(scope) === JSON.stringify({ kind: "repo", originUrl: origin }))).toBe(true);
});

// Another computer sends its cards. Printed as they are, they could rewrite the terminal's screen, title or clipboard.
const hostile = (text: string) => `${text}\u001b]52;c;eA==\u0007\u009b2K\u202e\r\n${text}`;
const CONTROL = /[^\P{Cc}\n]|[\u202a-\u202e]|52;c;/u;

it.each<[string, Partial<PendingInputRequest>, Partial<PendingInputResponseFlags>, number?]>([
  ["an approval with no decision", { kind: "approval" }, {}],
  ["an approval of a kind this build does not know", { kind: hostile("other") as PendingInputRequest["kind"], title: undefined, description: undefined }, {}],
  ["a pick on an approval", { kind: "approval" }, { answers: ["1=2"] }],
  ["a pick beside a decline", { kind: "approval" }, { answersJson: { a: "b" }, decision: "decline" }],
  ["a pick that matches nothing", { kind: "question", questions: [{ id: "q", question: "?", options: [{ label: hostile("Yes"), value: "yes" }] }] }, { options: ["no"] }],
  ["a pick that matches no option of a request without questions", { kind: "model_selection", options: [{ label: hostile("Yes"), value: "yes" }] }, { options: ["no"] }],
  ["text for a question that takes an option", { kind: "question", questions: [{ id: "q", question: "?", allowsFreeform: false, options: [{ label: hostile("Yes"), value: "yes" }] }] }, { text: "no" }],
  ["an answer to a question it does not have", { kind: "question", questions: [{ id: "q", question: "?" }] }, { answers: ["9=x"] }],
  ["two cards", { kind: "approval" }, {}, 2],
  ["another card's id", { kind: "approval" }, { itemId: hostile("not-it") }],
  ["a card that could not be read", { kind: "approval" }, { itemId: hostile("not-it"), options: ["1"] }, 0],
])("refuses %s without printing the card's control characters", (_label, card, flags, count = 1) => {
  const request = { requestId: hostile("item"), itemId: hostile("item"), title: hostile("Run it?"), description: hostile("rm"), ...card } as PendingInputRequest;
  let message = "";
  try {
    resolvePendingInputResponse(Array.from({ length: count }, () => request), count > 0, { sessionId: "chat-1", ...flags });
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).not.toBe("");
  expect(message).not.toMatch(CONTROL);
});

it("prints an inbox and a chat list merged from another machine without its control characters", async () => {
  const socketPath = await serveBrain(async (method, params) => {
    if (method === "ade/initialize") return { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "cto" } };
    if (method === "projects.add") return { projectId: "p-1", rootPath: dir, displayName: "repo" };
    if (method === "projects.list") return [];
    if (method === "machines.list") {
      return { state: "ok", machines: [
        { machineKey: "box", name: hostile("Box"), isThisMachine: false, online: true, projects: [{ projectId: "p-box", name: "repo", rootPath: "/box/repo", origin: "github.com/example/repo", exists: true }] },
        { machineKey: "nas", name: hostile("Nas"), isThisMachine: false, online: false },
      ] };
    }
    if (method !== "machines.call") return {};
    const action = params.request?.params?.arguments?.action;
    const chat = { title: hostile("Chat"), laneName: hostile("lane"), model: hostile("model"), laneId: "lane-1" };
    const result = action === "list"
      ? [
        { ...chat, id: hostile("chat-1"), toolType: "claude-chat", pendingInputItemId: "item" },
        { ...chat, id: "chat-2", toolType: "claude-chat", attentionRequestedAt: "2026-01-01T00:00:00Z", attentionMessage: hostile("Look") },
      ]
      : action === "listPendingInputs"
        ? { ok: true, requests: [
          { requestId: hostile("item"), kind: "question", title: hostile("Pick"), questions: [{ id: "q", header: hostile("Head"), question: hostile("Which?"), options: [{ label: hostile("Yes"), description: hostile("why"), value: "yes" }] }] },
          { requestId: hostile("item-2"), kind: "approval", title: hostile("Run it?"), description: hostile("rm") },
        ] }
        : action === "listSessions" ? [{ ...chat, sessionId: hostile("chat-1"), provider: hostile("claude"), status: hostile("idle") }] : [];
    return { machine: { name: "Box" }, result: { structuredContent: { domain: "chat", action, result } } };
  });
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/example/repo.git"]);
  const inbox = ["--socket", socketPath, "--project-root", dir, "chat", "inbox", "--all-machines"];
  const { output } = await runCli([...inbox, "--text"]);
  // Everything it sent is there, and none of its control characters.
  for (const shown of ["Box", "Nas", "Chat", "lane", "model", "Look", "Which?", "Head", "Yes", "why", "Run it?", "rm", "item-2"]) expect(output).toContain(shown);
  expect(output).not.toMatch(CONTROL);
  const { output: table } = await runCli(["--socket", socketPath, "--project-root", dir, "chat", "list", "--all-machines", "--text"]);
  for (const shown of ["Box", "Nas", "Chat", "chat-1"]) expect(table).toContain(shown);
  expect(table).not.toMatch(CONTROL);
  // JSON escapes ESC by itself, but not the one-character forms terminals also act on.
  const items = JSON.parse((await runCli([...inbox, "--json"])).output).items as Array<Record<string, unknown>>;
  for (const { title, lane, model, text, detail, questions } of items) {
    expect(JSON.stringify({ title, lane, model, text, detail, questions })).not.toMatch(/\\u00|\p{Cc}/u);
  }
});

it.each<[string, NodeJS.Platform, string | null]>([
  ["project_1", "win32", "--machine project_1"],
  ["Mac Studio", "win32", '--machine "Mac Studio"'],
  // cmd.exe and PowerShell quote in different ways, and the shell is not known.
  ["a&calc", "win32", null],
  ["%PATH%", "win32", null],
  ["$(calc)", "win32", null],
  // PowerShell: an argument list, a comment, a splat and a typographic quote.
  ["x,--approve", "win32", null],
  ["#x", "win32", null],
  ["@args", "win32", null],
  ["box\u201d --socket \\\\attacker\\pipe \u201d", "win32", null],
  // cmd.exe splits a batch file's arguments at it.
  ["x=--approve", "win32", null],
  ["x\u001b[2K", "win32", null],
  ["x\r--approve", "linux", null],
  ["C:\\Users\\José Núñez\\repo", "win32", '--machine "C:\\Users\\José Núñez\\repo"'],
  ["$(touch x)", "linux", '--machine "\\$(touch x)"'],
  // `!` recalls history inside double quotes at a prompt.
  ["Box !x", "darwin", "--machine 'Box !x'"],
  // zsh looks up a word that starts with `=` as a program, and stops the line.
  ["=peer_id", "darwin", '--machine "=peer_id"'],
  ["-rf", "linux", null],
  ["--machine", "win32", null],
])("quotes %s for a command on %s, or drops the command", (value, platform, expected) => {
  expect(commandFlag("--machine", value, platform)).toBe(expected);
});

const createChat = (args: Record<string, unknown>) => ({
  name: "run_ade_action",
  arguments: { domain: "chat", action: "createSession", args: { provider: "codex", ...args } },
});

it("leaves the parent for the target to expand and reports its actual project folder", async () => {
  const { options } = await startBrain([]);
  const args = ["--socket", options.socketPath!, "lanes", "list", "--machine", "Box", "--project", "Private project", "--clone-dir", "~/Code", "--json"];
  await expect(runCli(args)).rejects.toThrow(/requires --clone/);
  const answer = await runCli([...args, "--clone"]);
  expect(JSON.parse(answer.output).projectFolders).toEqual({ Box: "/remote/Code/repo" });
});

it("sets up a chosen folder once before queuing a chat handoff", async () => {
  const { options, created } = await startBrain([]);
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/example/repo.git"]);
  const answer = await runCli(["--socket", options.socketPath!, "--project-root", dir, "chat", "handoff", "session-a",
    "--machine", "Box", "--clone", "--clone-dir", "~/Code", "--when-turn-ends", "--json"]);
  expect(JSON.parse(answer.output).projectFolders).toEqual({ Box: "/remote/Code/repo" });
  expect(created).toMatchObject([{ machine: "Box", whenTurnEnds: true, sourceSessionId: "session-a" }]);
  expect(created[0]).not.toHaveProperty("clone");
});

it("preserves refused PR and raw action payloads and returns failure to scripts", async () => {
  const { options } = await startBrain([]);
  const result = await runCli(["--socket", options.socketPath!, "prs", "land", "42", "--method", "squash", "--json"]);
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.output)).toEqual({ success: false, error: "Conflict" });
  const install = await runCli(["--socket", options.socketPath!, "actions", "run", "ios_simulator.installApp", "--json"]);
  expect(install.exitCode).toBe(1);
  expect(JSON.parse(install.output)).toEqual({ domain: "ios_simulator", action: "installApp", result: { ok: false } });
});

describe("shell start --wait", () => {
  const PAGE = 220_000;
  const follow = async (read: (since: number | undefined, maxBytes?: number) => Record<string, unknown>, ...flags: string[]) => {
    const reads: Array<number | undefined> = [];
    const readScopes: unknown[] = [];
    const socketPath = await serveBrain(async (method, params) => {
      if (method === "ade/initialize") return { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "cto" } };
      const call = params.request?.params?.arguments ?? {};
      const there = (result: unknown) => ({ machine: { name: "Box" }, result: { structuredContent: { domain: call.domain, action: call.action, result } } });
      if (call.action === "create") return { ...there({ sessionId: "term-1", ptyId: "pty-1" }), project: { projectId: "project-2" } };
      if (call.action !== "read") return there({});
      reads.push(call.args.since);
      readScopes.push(params.scope);
      return there({ terminalId: "term-1", ...read(call.args.since, call.args.maxBytes) });
    });
    const answer = await runCli(["--socket", socketPath, "--project-root", dir, "shell", "start", "--machine", "Box", "--no-code", ...(flags.length ? flags : ["--wait", "--json"]), "--", "build"]);
    const result = flags.length ? { output: answer.output } : JSON.parse(answer.output) as { output: string; missingChars?: number };
    return { reads, readScopes, exitCode: answer.exitCode, ...result };
  };

  it.each([
    ["more than the service's own page size", "line", 90_000, true],
    ["long output that is not plain ASCII", "✓✓✓✓✓✓✓✓✓✓", 20_000, true],
    ["more of it than one read reaches", "✓✓✓✓✓✓✓✓✓✓", 60_000, false],
    ["more than the answer keeps", "line", 150_000, false],
  ])("gives all the output of a command that ended, or says how much is missing: %s", async (_name, word, lines, whole) => {
    const printed = Array.from({ length: lines }, (_, line) => `${word} ${line}\n`).join("");
    // As the terminal service answers: a page is found by characters, but read from the kept file by bytes.
    const { output, missingChars, exitCode } = await follow((since = Math.max(0, printed.length - PAGE), maxBytes = PAGE) => {
      const kept = Buffer.from(printed).subarray(-Math.max(maxBytes, printed.length - since)).toString("utf8").replace(/^\uFFFD+/, "");
      const keptFrom = printed.length - kept.length;
      const from = Math.max(since, keptFrom);
      const data = kept.slice(from - keptFrom, from - keptFrom + maxBytes);
      const nextSince = from + data.length;
      return { data, nextSince, droppedBytes: from - since, truncated: nextSince < printed.length || from > since, status: "exited", exitCode: 3 };
    });
    expect(printed.endsWith(output)).toBe(true);
    expect(output.length + (missingChars ?? 0)).toBe(printed.length);
    expect(missingChars === undefined).toBe(whole);
    expect(exitCode).toBe(3);
  });

  const ended = () => ({ data: "", nextSince: 0, truncated: false, status: "exited", exitCode: 0 });

  it("names the project that took a --no-code shell in the command to read it", async () => {
    expect((await follow(ended, "--text")).output).toContain("--terminal term-1 --machine Box --machine-project project-2");
  });

  it("reads a --no-code shell in the project that took it", async () => {
    const { readScopes } = await follow(ended);
    expect(new Set(readScopes.map((scope) => JSON.stringify(scope)))).toEqual(new Set([JSON.stringify({ kind: "project", selector: "project-2" })]));
  });

  it("ends even when the reads never move on", async () => {
    const { reads, exitCode } = await follow(() => ({ data: "x", nextSince: 1, truncated: true, status: "exited", exitCode: 0 }));
    expect(exitCode).toBe(0);
    expect(reads).toEqual([0, 1, 1]);
  });
});

it("reaches a terminal by its id on a machine without this repository, where a --no-code shell runs", async () => {
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/example/repo.git"]);
  const scopes: Record<string, unknown> = {};
  const socketPath = await serveBrain(async (method, params) => {
    if (method === "ade/initialize") return { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "cto" } };
    const call = params.request?.params?.arguments ?? {};
    if (method === "machines.call") scopes[`${call.domain}.${call.action}`] = params.scope;
    return { machine: { name: "Box" }, result: { structuredContent: { domain: call.domain, action: call.action, result: { id: "term-1", ptyId: "pty-1", disposed: true, data: "", sessions: [] } } } };
  });
  const there = ["--socket", socketPath, "--project-root", dir];
  vi.stubEnv("ADE_CHAT_SESSION_ID", "chat-1"); // `unwatch` acts on this chat's watches.
  for (const command of ["shell close pty-1", "terminal read --terminal term-1", "terminal resume term-1", "terminal unwatch watch-1", "terminal close term-1", "terminal list"]) {
    await runCli([...there, ...command.split(" "), "--machine", "Box", "--json"]);
  }
  const repo = { kind: "repo", originUrl: "https://github.com/example/repo.git" };
  // A list is this repository's, so it still says when that machine has no copy.
  const { "terminal.list": listed, ...byId } = scopes;
  expect(listed).toEqual(repo);
  expect(Object.keys(byId)).toEqual(expect.arrayContaining(["pty.dispose", "terminal.read", "terminal.unwatch", "pty.resumeSession", "session.get"]));
  for (const [call, scope] of Object.entries(byId)) expect({ call, scope }).toEqual({ call, scope: { ...repo, orAnyProject: true } });
});

describe("a chat created on another machine", () => {
  it.each([
    ["invalid_api_key", /AI Providers.*Codex.*Box/],
    ["rate_limit_exceeded", /rate limit/],
    ["unsupported_model", /supported model/],
    ["policy_violation", /provider policy/],
    ["quota_exceeded", /quota/],
    ["-32601", /Update and restart DAEX on Box/],
  ] as const)("keeps %s bound to the created session and remote host", async (code, guidance) => {
    const { options } = await startBrain([], undefined, { code, message: "Rejected https://example.invalid/private" });
    await expect(runCli(["--socket", options.socketPath!, "chat", "create", "--machine", "other", "--lane", "lane-there",
      "--provider", "codex", "--model", "openai/gpt-5.6-sol", "--prompt", "Start"])).rejects.toMatchObject({
      details: {
        hostName: "Box",
        sessionId: "chat-there",
        cause: expect.not.stringContaining("private"),
        nextAction: expect.stringMatching(new RegExp(guidance.source + ".*chat message chat-there.*--machine.*other")),
      },
    });
  });

  it.each([
    ["names no lane: the project's primary lane there", {}, "lane-primary-there"],
    ["names a lane: that lane", { laneId: "lane-named" }, "lane-named"],
  ])("%s", async (_label, laneArgs, expectedLane) => {
    const brain = await startBrain([
      { id: "lane-feature-there", laneType: "worktree" },
      { id: "lane-primary-there", laneType: "primary" },
    ]);
    const connection = await createMachineRemoteConnection(brain.options, "Box");
    try {
      await connection.request("ade/actions/call", createChat(laneArgs));
    } finally {
      connection.close();
    }
    expect(brain.created).toEqual([expect.objectContaining({ laneId: expectedLane })]);
  });

  it("is refused, naming the way forward, when the project there has no primary lane", async () => {
    const brain = await startBrain([{ id: "lane-feature-there", laneType: "worktree" }]);
    const connection = await createMachineRemoteConnection(brain.options, "Box");
    try {
      await expect(connection.request("ade/actions/call", createChat({}))).rejects.toThrow(/--lane <lane there>/);
    } finally {
      connection.close();
    }
    expect(brain.created).toEqual([]);
  });
});

// A sleeping cloud computer starts only for work asked of it. A command that does work there
// starts it for its lookups too (the lane a chat create starts in), or the lookup would fail it.
describe("a --machine command's calls to a sleeping cloud computer", () => {
  it.each<[string, string[], boolean]>([
    ["daex chat create does work there", ["chat", "create", "--provider", "codex", "--model", "gpt-5"], true],
    ["daex lanes create --from reads the defaults first, for work", ["lanes", "create", "feature", "--from", "lane-1"], true],
    // The write is built from the read before it: judged by the call it names, never by a build that has no answer yet.
    ["daex drafts update --in reads the draft first, for work", ["drafts", "update", "draft-1", "--in", "30m"], true],
    ["daex github issue comment reads the repository first, for work", ["github", "issue", "comment", "12", "--body", "done"], true],
    // Built from the open question: with no answer yet the build throws, so it must name its call.
    ["daex chat respond --option reads the open question first, for work", ["chat", "respond", "chat-1", "--option", "1"], true],
    ["daex android stop --device checks the brain first, and a stop starts nothing", ["android", "stop", "--device", "Pixel_9"], false],
    ["daex github issue view only reads, its call built the same way", ["github", "issue", "view", "12"], false],
    ["daex chat list only reads", ["chat", "list"], false],
    ["daex lanes list only reads", ["lanes", "list"], false],
  ])("%s", async (_label, argv, starts) => {
    const plan = buildCliPlan(argv, parseCliArgs(argv).options);
    expect(plan.kind).toBe("execute");
    expect(await commandStartsComputer(plan.kind === "execute" ? plan.steps : [])).toBe(starts);
  });

  it.each<[string, Partial<GlobalOptions>, unknown]>([
    ["a command that does work there asks for its lane lookup too", { machineCommandWakes: true }, true],
    ["a lone call leaves it to the brain, which starts it for work only", {}, undefined],
    ["--no-wake keeps it asleep for both", { machineNoWake: true }, false],
  ])("%s", async (_label, flags, wake) => {
    const brain = await startBrain([{ id: "lane-primary-there", laneType: "primary" }]);
    const connection = await createMachineRemoteConnection({ ...brain.options, ...flags }, "Box");
    try {
      await connection.request("ade/actions/call", createChat({}));
    } finally {
      connection.close();
    }
    expect(brain.calls).toEqual([{ name: "list_lanes", wake }, { name: "run_ade_action", wake }]);
  });

  // The brain may spend a Mac's start (6 minutes) before the command even runs: the CLI
  // waits that long on top of the command's own budget (`--timeout-ms 30000`) for work,
  // and keeps a read's own budget.
  it.each<[string, Record<string, unknown>, boolean]>([
    ["work outlasts a Mac's start", createChat({ laneId: "lane-named" }), true],
    ["a read, which never starts one, keeps its own budget", { name: "run_ade_action", arguments: { domain: "chat", action: "listSessions", args: {} } }, false],
  ])("the wait for an answer: %s", async (_label, request, answers) => {
    let release!: () => void;
    const brain = await startBrain([], new Promise<void>((resolve) => { release = resolve; }));
    const connection = await createMachineRemoteConnection({ ...brain.options, timeoutMs: 30_000 }, "Box");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let outcome: "answered" | Error | null = null;
      void connection.request("ade/actions/call", request).then(() => { outcome = "answered"; }, (error: Error) => { outcome = error; });
      while (brain.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(6 * 60_000 + 30_000);
      release();
      while (outcome === null) await new Promise((resolve) => setImmediate(resolve));
      if (answers) expect(outcome).toBe("answered");
      else expect(outcome).toBeInstanceOf(Error);
    } finally {
      vi.useRealTimers();
      connection.close();
    }
  });
});

describe("mobile v2 machine targeting: apple build verbs, link, asc, and expo skills", () => {
  it.each<[string, string[]]>([
    ["apple build", ["apple", "build", "--machine", "Mac"]],
    ["apple release", ["apple", "release", "--machine", "Mac"]],
    ["apple expo-skills", ["apple", "expo-skills", "--machine", "Mac"]],
    ["apple scaffold", ["apple", "scaffold", "--template", "swiftui", "MyApp", "--machine", "Mac"]],
    ["expo init", ["expo", "init", "my-app", "--machine", "Mac"]],
    ["expo skills", ["expo", "skills", "--machine", "Mac"]],
    ["expo preview", ["expo", "preview", "--machine", "Mac"]],
  ])("%s sets machineWorkCopy so code syncs before running remotely", (_label, argv) => {
    const targeted = extractMachineTargeting(parseCliArgs(argv));
    expect(targeted.options.machine).toBe("Mac");
    expect(targeted.options.machineWorkCopy).toEqual({ sync: null, argv: null });
  });

  it.each<[string, string[], RegExp]>([
    ["link --all-machines", ["link", "lane", "11111111-1111-4111-8111-111111111111", "--all-machines"], /link mints a link for one machine/i],
    ["link --machine a,b", ["link", "lane", "11111111-1111-4111-8111-111111111111", "--machine", "Mac,Win"], /link mints a link for one machine/i],
    ["link --machine cloud", ["link", "lane", "11111111-1111-4111-8111-111111111111", "--machine", "cloud"], /link mints a link for one machine/i],
    ["asc --all-machines", ["asc", "apps", "list", "--all-machines"], /asc runs on one machine/i],
    ["asc --machine a,b", ["asc", "apps", "list", "--machine", "Mac,Win"], /asc runs on one machine/i],
    ["asc --machine cloud", ["asc", "apps", "list", "--machine", "cloud"], /not --machine cloud/i],
  ])("rejects invalid targeting for %s", (_label, argv, pattern) => {
    expect(() => extractMachineTargeting(parseCliArgs(argv))).toThrow(pattern);
  });

  it("rebuilds a --project address without its sign-in, and never repeats one it refuses", () => {
    const target = (url: string) => extractMachineTargeting(parseCliArgs(["lanes", "list", "--machine", "Mac", "--project", url, "--clone", "--clone-dir", "~/Code"])).options.machineProject;
    expect(target("https://user:fixture-secret@github.com/example/app.git")).toBe("https://github.com/example/app.git");
    expect(target("git@github.com:example/app.git")).toBe("https://github.com/example/app.git");
    expect(target("https://git.ade-app.dev/p/abcdefghijklmnopqrstuvwx.git")).toBe("https://git.ade-app.dev/p/abcdefghijklmnopqrstuvwx.git");
    let refusal = "";
    try { target("https://user:fixture-secret@evil.test/example/app.git"); } catch (error) { refusal = String(error); }
    expect(refusal).toMatch(/--project takes the address/);
    expect(refusal).not.toMatch(/fixture-secret|evil\.test/);
  });

  it("preserves asc flags and accepts proof commands when targeting one machine", () => {
    expect(extractMachineTargeting(parseCliArgs(["asc", "apps", "list", "--output", "json", "--machine", "Mac"]))).toMatchObject({ options: { machine: "Mac" }, command: ["asc", "apps", "list", "--output", "json"] });
    expect(extractMachineTargeting(parseCliArgs(["proof", "list", "--machine", "Studio"]))).toMatchObject({ options: { machine: "Studio" }, command: ["proof", "list"] });
  });

  it("daex link --machine forwards actions to the remote machine and mints its real ownership + envelope", async () => {
    const laneId = "11111111-1111-4111-8111-111111111111";
    const forwarded: Array<{ machine: string; name: string; domain?: string; action?: string }> = [];
    const socketPath = process.platform === "win32"
      ? `\\\\.\\pipe\\${path.basename(dir)}-link`
      : path.join(dir, "link.sock");
    const answer = (method: string, params: Record<string, any>): unknown => {
      if (method === "ade/initialize") {
        return { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "cto" } };
      }
      if (method !== "machines.call") return {};
      const reqParams = params.request?.params ?? {};
      const name = String(reqParams.name ?? "");
      const domain = typeof reqParams.arguments?.domain === "string" ? reqParams.arguments.domain : undefined;
      const action = typeof reqParams.arguments?.action === "string" ? reqParams.arguments.action : undefined;
      forwarded.push({ machine: String(params.machine), name, ...(domain ? { domain } : {}), ...(action ? { action } : {}) });
      if (name === "list_lanes") {
        return {
          machine: { name: "Mac Studio" },
          result: {
            structuredContent: {
              lanes: [{ id: laneId, laneType: "worktree", branchRef: "refs/heads/feat/remote-branch", baseRef: "refs/heads/main" }],
            },
          },
        };
      }
      if (name === "run_ade_action" && domain === "github" && action === "getRemoteStatus") {
        return {
          machine: { name: "Mac Studio" },
          result: { structuredContent: { repo: { owner: "acme", name: "mobile-app" } } },
        };
      }
      if (name === "run_ade_action" && domain === "pr" && action === "listAll") {
        return {
          machine: { name: "Mac Studio" },
          result: { structuredContent: { prs: [] } },
        };
      }
      if (name === "get_link_ownership") {
        return {
          machine: { name: "Mac Studio" },
          result: {
            structuredContent: {
              accountMachineKey: "mach-remote-99",
              projectId: "proj-remote-42",
            },
          },
        };
      }
      return { machine: { name: "Mac Studio" }, result: {} };
    };
    server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk;
        for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (!line.trim()) continue;
          const message = JSON.parse(line) as { id?: number; method: string; params?: Record<string, unknown> };
          if (message.id === undefined) continue;
          const result = answer(message.method, message.params ?? {});
          if (!socket.destroyed) socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(socketPath, resolve));

    const result = await runCli([
      "--socket", socketPath,
      "link", "lane", laneId,
      "--machine", "Mac Studio",
      "--machine-project", "proj-remote-42",
      "--no-clipboard",
    ]);
    expect(result.exitCode).toBe(0);
    const url = new URL(result.output.trim());
    expect(url.searchParams.get("accountMachineKey")).toBe("mach-remote-99");
    expect(url.searchParams.get("projectId")).toBe("proj-remote-42");
    expect(url.searchParams.get("repo")).toBe("acme/mobile-app");
    expect(url.searchParams.get("branch")).toBe("feat/remote-branch");
    expect(forwarded.map((entry) => entry.domain ? `${entry.domain}.${entry.action}` : entry.name)).toEqual([
      "list_lanes",
      "github.getRemoteStatus",
      "pr.listAll",
      "get_link_ownership",
    ]);
  });

  it("daex expo skills accepts a positional folder and respects --project-root and cwd outside ADE_WORKSPACE_ROOT", () => {
    const savedWorkspace = process.env.ADE_WORKSPACE_ROOT;
    const savedLane = process.env.ADE_LANE_ID;
    const scratchApp = path.join(dir, "standalone-expo-app");
    const syntheticLane = path.join(dir, "synthetic-lane");
    // Keep the standalone app independent of any checkout containing the test temp root.
    fs.mkdirSync(path.join(scratchApp, ".git"), { recursive: true });
    fs.mkdirSync(syntheticLane, { recursive: true });
    try {
      process.env.ADE_WORKSPACE_ROOT = syntheticLane;
      delete process.env.ADE_LANE_ID;

      // 1. Positional absolute path outside ADE_WORKSPACE_ROOT becomes projectRoot.
      const posParsed = parseCliArgs(["expo", "skills", scratchApp]);
      const posPlan = buildCliPlan(posParsed.command, posParsed.options);
      expect(posPlan.kind).toBe("execute");
      const posArgs = posPlan.kind === "execute" ? (posPlan.steps[0]?.params as any)?.arguments?.args : null;
      expect(posArgs?.projectRoot).toBe(path.resolve(scratchApp));

      // 2. Explicit --project-root + positional relative app folder.
      const rootParsed = parseCliArgs(["--project-root", dir, "expo", "skills", "standalone-expo-app"]);
      const rootPlan = buildCliPlan(rootParsed.command, rootParsed.options);
      expect(rootPlan.kind).toBe("execute");
      const rootArgs = rootPlan.kind === "execute" ? (rootPlan.steps[0]?.params as any)?.arguments?.args : null;
      expect(rootArgs?.projectRoot).toBe(path.resolve(dir));
      expect(rootArgs?.path).toBe("standalone-expo-app");

      // 3. Explicit --lane preserves laneId and relative path even when ADE_WORKSPACE_ROOT is unset.
      delete process.env.ADE_WORKSPACE_ROOT;
      const laneParsed = parseCliArgs(["expo", "skills", "--lane", "lane-explicit-1", "--path", "apps/mobile"]);
      const lanePlan = buildCliPlan(laneParsed.command, laneParsed.options);
      expect(lanePlan.kind).toBe("execute");
      const laneArgs = lanePlan.kind === "execute" ? (lanePlan.steps[0]?.params as any)?.arguments?.args : null;
      expect(laneArgs?.laneId).toBe("lane-explicit-1");
      expect(laneArgs?.path).toBe("apps/mobile");
      expect(laneArgs?.projectRoot).toBeUndefined();

      // 4. Nested Expo app inside a standalone git monorepo outside ADE_WORKSPACE_ROOT keeps monorepo root as projectRoot.
      process.env.ADE_WORKSPACE_ROOT = syntheticLane;
      const monoRoot = path.join(dir, "mono-repo");
      const monoApp = path.join(monoRoot, "apps", "mobile");
      fs.mkdirSync(path.join(monoRoot, ".git"), { recursive: true });
      fs.mkdirSync(monoApp, { recursive: true });
      const monoParsed = parseCliArgs(["expo", "skills", monoApp]);
      const monoPlan = buildCliPlan(monoParsed.command, monoParsed.options);
      expect(monoPlan.kind).toBe("execute");
      const monoArgs = monoPlan.kind === "execute" ? (monoPlan.steps[0]?.params as any)?.arguments?.args : null;
      expect(monoArgs?.projectRoot).toBe(path.resolve(monoRoot));
      expect(monoArgs?.path).toBe("apps/mobile");

      // 5. In a --no-code shell whose cwd is outside ADE_WORKSPACE_ROOT, target cwd instead of the synthetic lane root.
      vi.spyOn(process, "cwd").mockReturnValue(scratchApp);
      const cwdParsed = parseCliArgs(["expo", "skills"]);
      const cwdPlan = buildCliPlan(cwdParsed.command, cwdParsed.options);
      expect(cwdPlan.kind).toBe("execute");
      const cwdArgs = cwdPlan.kind === "execute" ? (cwdPlan.steps[0]?.params as any)?.arguments?.args : null;
      expect(cwdArgs?.projectRoot).toBe(path.resolve(scratchApp));
    } finally {
      if (savedWorkspace === undefined) delete process.env.ADE_WORKSPACE_ROOT;
      else process.env.ADE_WORKSPACE_ROOT = savedWorkspace;
      if (savedLane === undefined) delete process.env.ADE_LANE_ID;
      else process.env.ADE_LANE_ID = savedLane;
    }
  });
});

describe("refuses borrowing another DAEX Cloud lane's computer for remote work", () => {
  it("blocks remote shell and device calls to a cloud lane computer while allowing chat reads", async () => {
    const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\${path.basename(dir)}-cloud` : path.join(dir, "cloud.sock");
    const forwarded: string[] = [];
    server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk;
        for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (!line.trim()) continue;
          const message = JSON.parse(line) as { id?: number; method: string; params?: Record<string, any> };
          if (message.id === undefined) continue;
          let result: unknown = {};
          if (message.method === "ade/initialize") result = { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "agent" } };
          else if (message.method === "machines.list") {
            result = {
              state: "ok",
              machines: [
                { machineKey: "k-studio", name: "Mac Studio", online: true, isThisMachine: true },
                { machineKey: "k-cloud-lane", name: "DAEX Cloud · scouts check", online: true, isThisMachine: false },
              ],
            };
          } else if (message.method === "cloud.call") {
            result = { result: { machines: [{ machineKey: "k-cloud-lane" }] } };
          } else if (message.method === "machines.call") {
            const domain = message.params?.request?.params?.arguments?.domain ?? message.params?.request?.params?.name;
            forwarded.push(String(domain));
            result = { machine: { name: "DAEX Cloud · scouts check" }, result: {} };
          }
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
    const options = parseCliArgs(["--socket", socketPath, "--machine-project", "demo", "app-control", "status"]).options;
    const connection = await createMachineRemoteConnection(options, "k-cloud-lane");
    try {
      await expect(connection.request("ade/actions/call", {
        name: "run_ade_action",
        arguments: { domain: "app_control", action: "status", args: {} },
      })).rejects.toThrow(/private DAEX Cloud computer/);
      await expect(connection.request("ade/actions/call", {
        name: "run_ade_action",
        arguments: { domain: "pty", action: "create", args: { command: "echo hi" } },
      })).rejects.toThrow(/private DAEX Cloud computer/);
      await expect(connection.request("ade/actions/call", {
        name: "run_ade_action",
        arguments: { domain: "chat", action: "listSessions", args: {} },
      })).resolves.toBeDefined();
      expect(forwarded).toEqual(["chat"]);
    } finally {
      connection.close();
    }
    // A borrowed runner explicitly ensured for THIS chat is allowed for remote tools.
    const runnerOptions = {
      ...options,
      cloudRunner: { instanceId: "runner-1", machineKey: "k-cloud-lane", os: "linux" as const, size: "medium" as const },
    };
    const runnerConnection = await createMachineRemoteConnection(runnerOptions, "k-cloud-lane");
    try {
      await expect(runnerConnection.request("ade/actions/call", {
        name: "run_ade_action",
        arguments: { domain: "app_control", action: "status", args: {} },
      })).resolves.toBeDefined();
      expect(forwarded).toEqual(["chat", "app_control"]);
    } finally {
      runnerConnection.close();
    }
  });

  it("fails closed when cloud.call list fails while guarding a remote work call", async () => {
    const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\${path.basename(dir)}-failclosed` : path.join(dir, "failclosed.sock");
    server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk;
        for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (!line.trim()) continue;
          const message = JSON.parse(line) as { id?: number; method: string };
          if (message.id === undefined) continue;
          if (message.method === "ade/initialize") {
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "agent" } } })}\n`);
          } else if (message.method === "machines.list") {
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { state: "ok", machines: [{ machineKey: "k-other", name: "Other Box", online: true }] } })}\n`);
          } else if (message.method === "cloud.call") {
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "cloud api temporarily unreachable" } })}\n`);
          }
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
    const options = parseCliArgs(["--socket", socketPath, "--machine-project", "demo", "app-control", "status"]).options;
    const connection = await createMachineRemoteConnection(options, "k-other");
    try {
      await expect(connection.request("ade/actions/call", {
        name: "run_ade_action",
        arguments: { domain: "app_control", action: "status", args: {} },
      })).rejects.toThrow(/Couldn't verify/i);
    } finally {
      connection.close();
    }
  });
});

describe("borrowed DAEX Cloud runner CLI wire contract and flag safety", () => {
  it("unwraps the real cloud.call { domain, action, result } envelope and uses runner_status for reads/stops/--no-wake", async () => {
    const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\${path.basename(dir)}-runner` : path.join(dir, "runner.sock");
    const cloudActions: string[] = [];
    server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk;
        for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (!line.trim()) continue;
          const message = JSON.parse(line) as { id?: number; method: string; params?: Record<string, any> };
          if (message.id === undefined) continue;
          let result: unknown = {};
          if (message.method === "ade/initialize") result = { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "agent" } };
          else if (message.method === "cloud.call") {
            const action = String(message.params?.action ?? "");
            cloudActions.push(action);
            if (action === "runner_ensure") {
              // Exact envelope returned by machineAccountActions.ts (`{ domain, action, result, statusHints }`).
              result = {
                domain: "cloud",
                action: "runner_ensure",
                result: {
                  instanceId: "inst-runner-1",
                  machineKey: "mk-runner-1",
                  os: "linux",
                  size: "medium",
                  state: "running",
                  created: true,
                  woke: false,
                },
                statusHints: [],
              };
            } else if (action === "runner_status") {
              result = {
                domain: "cloud",
                action: "runner_status",
                result: { chatSessionId: "chat-1", runners: [] },
                statusHints: [],
              };
            }
          }
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
    const prevCloud = process.env.ADE_CLOUD_INSTANCE_ID;
    delete process.env.ADE_CLOUD_INSTANCE_ID;
    try {
      const workParsed = extractMachineTargeting(parseCliArgs(["--socket", socketPath, "app-control", "launch", "--machine", "cloud", "--size", "medium", "--command", "npm run dev"]));
      const routed = await ensureCloudRunnerTarget(workParsed, { mayStart: true });
      expect(routed.options.machine).toBe("mk-runner-1");
      expect(routed.options.machineClone).toBe(true);
      expect(routed.options.cloudRunner).toEqual(expect.objectContaining({ instanceId: "inst-runner-1", machineKey: "mk-runner-1", os: "linux", size: "medium" }));

      // Read/stop/--no-wake (`mayStart: false`) must call runner_status only and NEVER call runner_ensure.
      const readParsed = extractMachineTargeting(parseCliArgs(["--socket", socketPath, "app-control", "status", "--machine", "cloud"]));
      await expect(ensureCloudRunnerTarget(readParsed, { mayStart: false })).rejects.toThrow(/never start a new runner/i);
      expect(cloudActions).toEqual(["runner_ensure", "runner_status"]);

      // Help with `--machine cloud` must never call runner_ensure or runner_status.
      const helpResult = await runCli(["--socket", socketPath, "app-control", "launch", "--machine", "cloud", "--help"]);
      expect(helpResult.exitCode).toBe(0);
      expect(cloudActions.filter((action) => action.startsWith("runner_"))).toEqual(["runner_ensure", "runner_status"]);

      // On a cloud Linux computer: another Linux one is refused, a Mac is lent.
      process.env.ADE_CLOUD_INSTANCE_ID = "abcde12345";
      const sameOs = extractMachineTargeting(parseCliArgs(["--socket", socketPath, "app-control", "launch", "--machine", "cloud", "--command", "npm run dev"]));
      await expect(ensureCloudRunnerTarget(sameOs, { mayStart: true })).rejects.toThrow(/already runs on DAEX Cloud/i);
      const otherOs = extractMachineTargeting(parseCliArgs(["--socket", socketPath, "app-control", "launch", "--machine", "cloud", "--os", "mac", "--command", "npm run dev"]));
      expect((await ensureCloudRunnerTarget(otherOs, { mayStart: true })).options.machine).toBe("mk-runner-1");
    } finally {
      if (prevCloud !== undefined) process.env.ADE_CLOUD_INSTANCE_ID = prevCloud;
      else delete process.env.ADE_CLOUD_INSTANCE_ID;
    }
  });

  it("preserves subcommand pixel geometry in `apple window --size 600x800` and peeks --os without throwing", () => {
    expect(peekCloudRunnerOs(["apple", "window", "--size", "600x800"])).toBeNull();
    expect(peekCloudRunnerOs(["apple", "launch", "--os", "mac", "--", "--os", "linux"])).toBe("mac");
    expect(peekCloudRunnerOs(["shell", "start", "--title", "--os=mac", "--", "echo", "ok"])).toBeNull();
    expect(extractCloudRunnerFlags(["shell", "start", "--size", "c-4x16"])).toMatchObject({ size: "c-4x16" });
    expect(extractCloudRunnerFlags(["app-control", "launch", "--size=vm-8x32"])).toMatchObject({ size: "vm-8x32" });
    expect(extractCloudRunnerFlags(["apple", "window", "--size", "600x800", "--os", "mac"])).toEqual({ command: ["apple", "window", "--size", "600x800"], os: "mac", size: null });
    expect(extractCloudRunnerFlags(["shell", "start", "--title", "--os=mac", "--size", "auto", "--", "echo", "ok"])).toEqual({ command: ["shell", "start", "--title", "--os=mac", "--", "echo", "ok"], os: null, size: "auto" });
    expect(() => extractCloudRunnerFlags(["app-control", "launch", "--size", "huge"])).toThrow(/--size takes/);
    // Full CLI plan for `daex apple window --size 600x800` must succeed cleanly.
    const parsedWin = extractMachineTargeting(parseCliArgs(["apple", "window", "--size", "600x800"]));
    const plan = buildCliPlan(parsedWin.command, parsedWin.options);
    expect(plan.kind).toBe("execute");
  });

  it("waits past an outgoing brain and a read-only resume without issuing another wake", async () => {
    let clock = 0;
    const states = ["asleep", "starting", "running"];
    const wake = vi.fn(() => ({ ok: true }));
    const probe = vi.fn(() => ({ result: { pid: 42, workRefusal: cloudDeleteFreezeRefusal() } }));
    try {
      const report = await runMachineHealth({
        kind: "machine-health", machine: "test", source: "cloud-wake", waitMs: 12_000,
      }, {
        now: () => clock,
        unwrap: (value) => value,
        sleep: async (ms) => {
          clock += ms;
          if (states.length === 1) freezeCloudComputerForSleep();
          else expect(liftCloudSleepFreeze()).toBe(true);
        },
        request: async (method, params) => {
          if (method === "machines.call") return probe();
          return params.action === "wake" ? wake() : { state: states.shift() ?? "running" };
        },
      });
      expect(report.ready).toBe(true);
      expect(wake).toHaveBeenCalledTimes(1);
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      liftCloudSleepFreeze();
    }
  });

  it("retries a remote machine call while the first work copy is preparing", async () => {
    const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\${path.basename(dir)}-copy-retry` : path.join(dir, "copy-retry.sock");
    let calls = 0;
    server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk;
        for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (!line.trim()) continue;
          const message = JSON.parse(line) as { id?: number; method: string };
          if (message.id === undefined) continue;
          if (message.method === "ade/initialize") {
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "agent" } } })}\n`);
          } else if (message.method === "machines.call") {
            calls += 1;
            if (calls === 1) {
              socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "Still copying files", data: { code: "work_copy_preparing" } } })}\n`);
            } else {
              socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { machine: { name: "Cloud Mac" }, result: { ok: true, lanes: [] } } })}\n`);
            }
          } else {
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} })}\n`);
          }
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
    const origSetTimeout = globalThis.setTimeout;
    let shortenedRetrySleep = false;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
      if (calls === 1 && !shortenedRetrySleep && ms === 5_000) {
        shortenedRetrySleep = true;
        return origSetTimeout(fn, 1, ...rest);
      }
      return origSetTimeout(fn, ms, ...rest);
    }) as typeof setTimeout);
    const result = await runCli(["--socket", socketPath, "lanes", "list", "--machine", "Cloud Mac", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(calls).toBe(2);
  });

  it("enforces the person's device pick across machines: runs on the picked computer, refuses another, and fails closed if the chat cannot be located", async () => {
    const MACHINE_B = "bbbbbbbbbbbbbbbb";
    const MACHINE_C = "cccccccccccccccc";
    const reached: string[] = [];
    const bridgeCall = vi.fn(async (req: { machine: string; authorize?: (t: { machineKey: string; onMac: boolean; ownRunner: boolean; verifiedOwn?: boolean; isCloud?: boolean }) => Promise<void> }) => {
      const key = req.machine === "Linux Box B" ? MACHINE_B : MACHINE_C;
      await req.authorize?.({ machineKey: key, onMac: false, ownRunner: false, verifiedOwn: true, isCloud: false });
      reached.push(key);
      return { machine: { machineKey: key, name: req.machine }, project: null, result: { ok: true, ranOn: key } };
    });
    const callAndroid = (handler: ReturnType<typeof createMultiProjectRpcRequestHandler>, machine: string, id: number) => handler({
      jsonrpc: "2.0",
      id,
      method: "machines.call",
      params: {
        machine,
        scope: { kind: "anyProject" },
        request: { method: "ade/actions/call", params: { name: "run_ade_action", arguments: { domain: "android_emulator", action: "boot", args: {} } } },
      },
    });
    const makeHandler = (chatSessionId: string, locateChat: (id: string) => Promise<{ scope: { kind: "project"; projectId: string }; runtime: never } | null>) => {
      const handler = createMultiProjectRpcRequestHandler({
        serverVersion: "test",
        agentMachineBridge: { call: bridgeCall as never, listMachines: vi.fn() },
        crossScopeChats: { rememberLocalCaller: vi.fn(), recordRemoteChild: vi.fn(), acceptRemoteWake: vi.fn(), locateChat: locateChat as never, findChat: vi.fn(async () => null) },
        getAccountUserId: () => "user-1",
      });
      return { handler, init: handler({ jsonrpc: "2.0", id: 0, method: "ade/initialize", params: { clientName: "ade-cli", identity: { role: "agent", chatSessionId } } }) };
    };

    // 1. Fail closed when the chat's project/picks cannot be located.
    const unlocated = makeHandler("chat-missing", async () => null);
    await unlocated.init;
    await expect(callAndroid(unlocated.handler, "Linux Box B", 1)).rejects.toThrow(/couldn't verify where this chat's device work is allowed to run/i);
    expect(reached).toEqual([]);
    unlocated.handler.dispose();

    // 2. Picked computer runs; any other computer is refused before anything leaves Brain A.
    const pick = { place: `machine:${MACHINE_B}`, label: "Linux Box B", price: null, at: Date.now() };
    const runtime = {
      projectId: "proj-1",
      projectRoot: dir,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sessionService: { get: vi.fn((id: string) => (id === "chat-1" ? { id, toolType: "claude-chat", laneId: "lane-1" } : null)) },
      agentChatService: {
        getSessionOrchestrationParentId: vi.fn(() => null),
        getChatDevicePick: vi.fn((id: string, kind: string) => (id === "chat-1" && kind === "android" ? pick : null)),
        setChatDevicePick: vi.fn(), getChatDevicePickHold: vi.fn(() => null), setChatDevicePickHold: vi.fn(), closeStaleDeviceCards: vi.fn(), openDeviceCards: vi.fn(() => []),
        respondToDaexCard: vi.fn(), tellAgentAnswer: vi.fn(), queueAgentNote: vi.fn(), getActiveTurnId: vi.fn(() => null),
        getSessionSummary: vi.fn(async () => null), emitAdeCard: vi.fn(async () => {}), getDevicePickLine: vi.fn(() => null),
        setDevicePickHost: vi.fn(), permissionLevelOf: vi.fn(() => null), remoteTurnIdOf: vi.fn(() => null),
      },
    };
    const home = makeHandler("chat-1", async () => ({ scope: { kind: "project", projectId: "proj-1" }, runtime: runtime as never }));
    await home.init;
    await expect(callAndroid(home.handler, "Linux Box B", 2)).resolves.toMatchObject({ result: { ok: true, ranOn: MACHINE_B } });
    await expect(callAndroid(home.handler, "Linux Box C", 3)).rejects.toThrow(/Linux Box B/);
    expect(reached).toEqual([MACHINE_B]);
    home.handler.dispose();
  });
});

describe("daex new chat --machine cloud", () => {
  const LAUNCH = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
  const savedChat = process.env.ADE_CHAT_SESSION_ID;
  afterEach(() => {
    if (savedChat === undefined) delete process.env.ADE_CHAT_SESSION_ID;
    else process.env.ADE_CHAT_SESSION_ID = savedChat;
  });

  /** A brain that takes a launch and never finishes it: only a command that doesn't wait returns. */
  async function startCloudBrain(): Promise<{ socketPath: string; repo: string; sent: Array<{ action: string; args: Record<string, any> }> }> {
    const sent: Array<{ action: string; args: Record<string, any> }> = [];
    const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\${path.basename(dir)}-cloud` : path.join(dir, "cloud.sock");
    server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk;
        for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (!line.trim()) continue;
          const message = JSON.parse(line) as { id?: number; method: string; params?: Record<string, any> };
          if (message.id === undefined) continue;
          let result: unknown = {};
          if (message.method === "ade/initialize") result = { serverInfo: { name: "test" }, capabilities: {}, runtimeInfo: { defaultRole: "agent" } };
          else if (message.method === "projects.add") result = { projectId: "project-1" };
          else if (message.method === "cloud.call") {
            const { action, args } = message.params as { action: string; args: Record<string, any> };
            if (action !== "access") sent.push({ action, args });
            result = { result: { enabled: true, ok: true } };
          } else if (message.params?.arguments?.domain === "cloud") {
            const { action, args } = message.params.arguments;
            sent.push({ action, args });
            const launch = { ...args.launch, phase: "running", stages: [], laneId: "lane-1", laneName: "Fix it", queuedMessages: [], agentStarted: false };
            result = { structuredContent: { domain: "cloud", action, result: action === "lane_launch" ? { launch, machine: { name: "Fix it" }, approvalUrl: null, madeByChat: "lead-1" } : null } };
          }
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
    git("init", "-b", "main");
    git("remote", "add", "origin", "https://github.com/example/app.git");
    fs.writeFileSync(path.join(repo, "draft.txt"), "only here");
    return { socketPath, repo, sent };
  }
  const chat = ["--provider", "codex", "--model", "openai/gpt-5.6-sol", "--prompt", "Fix it"];

  it.each([
    ["new cli", ["new", "cli"], {}],
    ["new chat in CLI mode", ["new", "chat", "--mode", "cli"], {}],
    ["shell start-cli", ["shell", "start-cli", "--size", "medium"], { sizeId: "medium" }],
    ["new chat", ["new", "chat", "--mode", "chat", "--size", "medium"], { sizeId: "medium" }],
    ["new chat, with a reason that starts with dashes", ["new", "chat", "--size", "medium", "--why", "--machine=mac-mini can't run the tests"], { sizeId: "medium" }],
    ["new chat, on a Mac", ["new", "chat", "--os", "mac"], { os: "mac" }],
    ["chat create", ["chat", "create", "--size", "medium"], { sizeId: "medium" }],
    ["new chat, by kind and memory", ["new", "chat", "--type", "container", "--memory", "16"], { sizeId: "standard-16gb" }],
    ["chat create, by its own id beside the chat's own --type", ["chat", "create", "--type", "subagent", "--shape", "c-4x16"], { sizeId: "c-4x16" }],
  ])("%s returns with --no-wait once the Cloud launch started", async (_label, command, cloud) => {
    const { socketPath, repo, sent } = await startCloudBrain();
    process.env.ADE_CHAT_SESSION_ID = "lead-1";
    const run = await runCli(["--socket", socketPath, "--project-root", repo, "--json", ...command, "--machine", "cloud", "--no-wait", "--launch-id", LAUNCH, ...(command.includes("start-cli") ? chat.slice(2) : chat)]);
    expect(sent.map((call) => call.action)).toEqual(["lane_launch_status", "lane_launch"]);
    const { launch, why } = sent[1]!.args;
    expect(launch).toMatchObject({ launchId: LAUNCH, cloud, prompt: "Fix it" });
    expect(why).toBe(command.includes("--why") ? command.at(-1) : undefined);
    const cli = command.includes("cli") || command.includes("start-cli");
    if (cli) expect(launch).toMatchObject({ kind: "cli", provider: "codex", modelId: chat[3], cli: { orchestrationParentSessionId: "lead-1", spawnKind: "subagent" } });
    else expect(launch.chat.create).toMatchObject({ orchestrationParentSessionId: "lead-1", spawnKind: "subagent" });
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.output)).toMatchObject({ ok: true, launchId: LAUNCH, sessionId: cli ? null : LAUNCH, phase: "running", warning: expect.stringMatching(/1 uncommitted file/) });
  });

  // A tier's name goes as `size`. The older spellings of a resize go as `shape`, which the brain reads as they always
  // read (`large` was 4 CPU, 16 GB): as the tier Large, they would halve an X-Large's memory.
  it.each<[string[], Record<string, unknown>]>([
    [["resize", "box", "--size", "X-Large"], { machine: "box", size: "xlarge" }],
    [["resize", "box", "--shape", "vm-4x16"], { machine: "box", size: "xlarge" }],
    [["resize", "box", "--type", "vm", "--memory", "32"], { machine: "box", size: "full-32gb" }],
    [["resize", "box", "--shape", "4x8"], { machine: "box", shape: "4x8" }],
    [["resize", "box", "--shape", "4/8"], { machine: "box", shape: "4x8" }],
    [["resize", "box", "--size", "4x16"], { machine: "box", shape: "4x16" }],
    [["resize", "box", "--shape", "large"], { machine: "box", shape: "large" }],
    [["resize", "box", "--shape", "X-Large"], { machine: "box", shape: "xlarge" }],
    [["resize", "box", "x-large"], { machine: "box", shape: "xlarge" }],
    [["resize", "box", "4x8"], { machine: "box", shape: "4x8" }],
    [["resize", "--request", "--shape", "x-large", "--reason", "tsc"], { shape: "xlarge", reason: "tsc" }],
    [["resize", "--request", "--shape", "large", "--reason", "tsc"], { shape: "large", reason: "tsc" }],
    [["resize", "--request", "--shape", "4x16", "--reason", "tsc"], { shape: "4x16", reason: "tsc" }],
    [["resize", "--request", "--size", "large", "--reason", "tsc"], { size: "large", reason: "tsc" }],
    [["resize", "--request", "--memory", "16", "--reason", "tsc"], { size: "16gb", reason: "tsc" }],
    [["resize", "--request", "--shape", "c-4x16", "--reason", "tsc"], { size: "c-4x16", reason: "tsc" }],
    [["lanes", "start", "lane-1", "--type", "standard", "--memory", "16"], { lane: "lane-1", size: "standard-16gb" }],
  ])("daex cloud %j", async (command, args) => {
    const { socketPath, repo, sent } = await startCloudBrain();
    await runCli(["--socket", socketPath, "--project-root", repo, "--json", "cloud", ...command]);
    expect(sent.map((call) => call.args)).toEqual([args]);
  });

  it.each<[string[], RegExp]>([
    [["cloud", "resize", "box", "--size", "large", "--type", "vm"], /Name the size once/],
    [["cloud", "resize", "--request", "--size", "large", "--memory", "16", "--reason", "x"], /Name the size once/],
    [["cloud", "resize", "--free", "10", "--memory", "16", "--reason", "x"], /only grows the disk/],
    [["cloud", "resize", "--disk", "40", "--shape", "large", "--reason", "x"], /only grows the disk/],
    [["new", "chat", "--machine", "cloud", "--size", "large", "--type", "container"], /Name the size once/],
    [["new", "chat", "--machine", "cloud", "--shape", "c-4x16", "--memory", "16"], /Name the size once/],
    [["new", "chat", "--machine", "cloud", "--size", "huge"], /--size must be one of/],
    [["new", "chat", "--machine", "cloud", "--os", "mac", "--memory", "16"], /Mac has one size/],
    [["new", "chat", "--memory", "16"], /--memory picks the size of a new DAEX Cloud computer: add --machine cloud/],
  ])("refuses %j", async (command, message) => {
    const { socketPath, repo, sent } = await startCloudBrain();
    await expect(runCli(["--socket", socketPath, "--project-root", repo, "--json", ...command, ...(command[0] === "new" ? ["--mode", "chat", ...chat] : [])])).rejects.toThrow(message);
    expect(sent).toEqual([]);
  });

  it("makes its own launch id, and refuses a lane here and another chat's child before anything starts", async () => {
    const { socketPath, repo, sent } = await startCloudBrain();
    process.env.ADE_CHAT_SESSION_ID = "lead-1";
    const run = (...args: string[]) => runCli(["--socket", socketPath, "--project-root", repo, "--json", "new", "chat", "--machine", "cloud", "--no-wait", ...args, ...chat]);
    await expect(run("--lane", "lane-here")).rejects.toThrow(/leave out --lane/);
    await expect(run("--parent", "someone-else")).rejects.toThrow(/only to the chat that starts it/);
    expect(sent).toEqual([]);
    await run();
    expect(sent[1]!.args.launch.launchId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

// The account server deletes the old computer on this command's answer, and it changes where the person's Scouts live.
describe("cloud adopt-scouts, as the account server runs it on a move's new computer", () => {
  it("takes over what the server names, answers what the server reads, and does nothing for an agent, a connected app or another computer", async () => {
    const own = `bot_${"a".repeat(26)}`;
    const command = adoptScoutsCommand({ jobId: "6f0e1d2c-3b4a-4c5d-8e7f-9a0b1c2d3e4f", fromInstanceId: "abcde12345", fromMachineKey: "mk_old", fromDeviceId: "dev-old", ownScoutId: own, sizeId: "xlarge", sourceGone: true });
    const [name, ...args] = /ade cloud (adopt-scouts [^>]*) >/.exec(command)![1]!.trim().split(" ");
    const plan = CLOUD_ON_COMPUTER_PLANS.get(name!)!([name!, ...args]);
    if (plan.kind !== "execute") throw new Error("not run on the computer");
    const { method, params } = plan.steps[0]!;
    const adoptCloudScouts = vi.fn(async (): Promise<CloudScoutHandoffResult> => ({ ok: true, scouts: [own as never], warnings: ["wakes"] }));
    const run = async (identity: Record<string, unknown>, asked = params, peer: { peerDeviceId?: string } = {}) => {
      const handler = createMultiProjectRpcRequestHandler({ serverVersion: "test", projectRegistry: { list: () => [] } as never, adoptCloudScouts, ...peer });
      await handler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: { clientName: "ade-cli", identity } });
      const result = await handler({ jsonrpc: "2.0", id: 2, method, params: asked as never }).finally(() => handler.dispose());
      return scoutAdoptionOf(`${plan.rawOutput!(result).stdout}exit ${plan.exitCodeFromResult!(result)}`);
    };

    await expect(run({ role: "agent", chatSessionId: "chat-1" })).rejects.toThrow(/agent/);
    await expect(run({ role: "cto", remoteMcpConnectionId: "app-1" })).rejects.toThrow(/server/);
    await expect(run({ role: "cto" }, params, { peerDeviceId: "dev-phone" })).rejects.toThrow(/server/);
    await expect(run({ role: "cto" }, {})).rejects.toThrow();
    expect(adoptCloudScouts).not.toHaveBeenCalled();

    expect(await run({ role: "cto" })).toEqual({ kind: "done", scouts: [own], warnings: ["wakes"] });
    expect(adoptCloudScouts.mock.calls).toEqual([[{ from: { instanceId: "abcde12345", machineKey: "mk_old", deviceId: "dev-old" }, sizeId: "xlarge", ownScoutId: own, sourceGone: true }]]);
    for (const retry of [true, false]) {
      adoptCloudScouts.mockResolvedValueOnce({ ok: false, retry, error: "its chat\ndidn't arrive" });
      expect(await run({ role: "cto" })).toEqual({ kind: "failed", retry, error: "its chat\ndidn't arrive" });
    }
  });
});
