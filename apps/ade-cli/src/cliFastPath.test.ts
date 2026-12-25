import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli";
import { isRegisteredProjectRoot, runCliFastPath } from "./cliFastPath";
import { needsSkillsLayer } from "./lib/skillsLayerGate";

const WINDOWS = process.platform === "win32";

it("takes a lane folder for its project only when the project's Git data names the folder back", () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ade-fp-lane-")));
  try {
    const project = path.join(home, "app");
    const lane = path.join(project, ".ade", "worktrees", "lane");
    const admin = path.join(project, ".git", "worktrees", "lane");
    fs.mkdirSync(lane, { recursive: true });
    fs.mkdirSync(admin, { recursive: true });
    fs.writeFileSync(path.join(home, "projects.json"), JSON.stringify({ projects: [{ projectId: "p-1", rootPath: project }] }));
    fs.writeFileSync(path.join(lane, ".git"), `gitdir: ${admin}\n`);
    const isRoot = () => isRegisteredProjectRoot(lane, { ADE_HOME: home });
    // Any folder can hold such a pointer: an empty or left-over Git record proves nothing.
    expect(isRoot()).toBe(false);
    fs.writeFileSync(path.join(admin, "gitdir"), `${path.join(home, "elsewhere", ".git")}\n`);
    expect(isRoot()).toBe(false);
    fs.writeFileSync(path.join(admin, "gitdir"), `${path.join(lane, ".git")}\n`);
    expect(isRoot()).toBe(true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it("verifies the skills layer only for a command that uses skills here, and only when one is installed", () => {
  const layers = fs.mkdtempSync(path.join(os.tmpdir(), "ade-fp-layers-"));
  const needs = (...argv: string[]) => needsSkillsLayer(argv, layers, {});
  try {
    expect(needs("serve")).toBe(false);
    fs.mkdirSync(path.join(layers, "skills"));
    // The last known good state alone still names a layer.
    fs.writeFileSync(path.join(layers, "skills", "state.json.lkg"), "{}");
    for (const argv of [[], ["serve"], ["--role", "cto", "serve"], ["skill", "list"], ["skills"], ["runtime", "run"], ["mcp"], ["--headless", "lanes", "list"]]) {
      expect(needs(...argv), argv.join(" ")).toBe(true);
    }
    expect(needsSkillsLayer(["lanes", "list"], layers, { ADE_CLI_HEADLESS: "1" })).toBe(true);
    for (const argv of [["prs", "checks", "12"], ["git", "status"], ["lanes", "list", "--text"]]) {
      expect(needs(...argv), argv.join(" ")).toBe(false);
    }
  } finally {
    fs.rmSync(layers, { recursive: true, force: true });
  }
});

describe("fast path against a running brain", () => {
  let home: string;
  let endpoint: string;
  let brain: net.Server;
  /** The method of every request the brain got, one list per connection. */
  let connections: string[][];
  /** Every request after the greeting, with what it carried. */
  let sent: Array<{ method: string; params: any }>;
  let runtimeInfo: Record<string, unknown>;
  /** The brain's answer to a request after the greeting; null closes the connection instead, and a throw is the brain's error. */
  let answer: (method: string) => unknown;

  /** A brain on the endpoint kind this system uses: a named pipe on Windows. */
  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-fp-"));
    for (const name of Object.keys(process.env)) {
      if (/^(ADE|DAEX)_/.test(name)) vi.stubEnv(name, "");
    }
    endpoint = WINDOWS
      ? `\\\\.\\pipe\\ade-fast-path-${crypto.randomBytes(8).toString("hex")}`
      : path.join(home, "s.sock");
    vi.stubEnv("ADE_HOME", home);
    vi.stubEnv("ADE_RUNTIME_SOCKET_PATH", endpoint);
    connections = [];
    sent = [];
    answer = () => ({ runtimeInfo });
    runtimeInfo = {
      version: "1.2.3", desktopAppVersion: "1.2.4", buildHash: "abc", defaultRole: "cto",
      packageChannel: "stable", projectRoot: "/p", pid: 42, uptimeMs: 5,
    };
    brain = net.createServer((socket) => {
      const methods: string[] = [];
      connections.push(methods);
      socket.on("error", () => {});
      let buffered = "";
      socket.on("data", (chunk) => {
        buffered += String(chunk);
        for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
          const { id, method, params } = JSON.parse(buffered.slice(0, end)) as { id: number; method: string; params: unknown };
          buffered = buffered.slice(end + 1);
          methods.push(method);
          if (method !== "ade/initialize") sent.push({ method, params });
          let reply: { result: unknown } | { error: { code: number; message: string } };
          try {
            reply = { result: method === "ade/initialize" ? { runtimeInfo } : answer(method) };
          } catch (error) {
            reply = { error: { code: -32000, message: (error as Error).message } };
          }
          if ("result" in reply && reply.result === null) socket.destroy();
          else socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...reply })}\n`);
        }
      });
    });
    await new Promise<void>((resolve, reject) => brain.once("error", reject).listen(endpoint, resolve));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    delete (globalThis as { __daexBrainBoot?: unknown }).__daexBrainBoot;
    await new Promise((resolve) => brain.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each([[[]], [["--json"]], [["--text"]]])("prints what the full CLI prints for %j, and on Windows leaves the brain to it", async (flags) => {
    const argv = ["runtime", "status", ...flags];
    const full = await runCli(argv);
    expect(full.output).toContain("1.2.3");
    expect(full.exitCode).toBe(0);
    expect(connections.splice(0)).toEqual([["ade/initialize"]]);

    expect(await runCliFastPath(argv)).toEqual(WINDOWS ? { handled: false } : { handled: true, stdout: full.output });
    expect(connections).toEqual(WINDOWS ? [] : [["ade/initialize"]]);
  });

  describe("chat note and ledger record", () => {
    const note = ["chat", "note", "Fixing the build"];
    const record = ["ledger", "record", "The flag was confusing", "--category", "cli"];

    /** This build's own brain, and a shell standing in a registered project. */
    beforeEach(() => {
      const project = fs.realpathSync.native(home);
      // A project of its own, so a `.daex` or `.ade` above the temp folder is never this shell's project.
      for (const name of [".git", ".ade"]) fs.mkdirSync(path.join(project, name));
      fs.writeFileSync(path.join(home, "projects.json"), JSON.stringify({ projects: [{ projectId: "p-1", rootPath: project }] }));
      vi.spyOn(process, "cwd").mockReturnValue(project);
      vi.stubEnv("ADE_PROJECT_ROOT", project);
      vi.stubEnv("ADE_CHAT_SESSION_ID", "chat-1");
      runtimeInfo.version = "0.0.0";
      (globalThis as { __daexBrainBoot?: unknown }).__daexBrainBoot = { layerId: "abc" };
      answer = (method) => method === "ledger.record"
        ? { ok: true, entry: { id: "l-1", key: "flag", summary: "The flag was confusing", count: 1 } }
        : method === "projects.add" ? { projectId: "p-1" } : { structuredContent: { domain: "session", action: "setSessionStatusNote", result: { ok: true, sessionId: "chat-1", note: "Fixing the build" } } };
    });

    it.each([
      [note], [[...note, "--text"]], [["--json", ...note, "--session", "chat-2", "--quiet-report"]], [[...note, "--alert-parent"]],
      [record], [[...record, "--text"]], [["ledger", "log", "Slow", "--severity=annoying"]],
    ])("%j sends and prints what the full CLI does", async (argv) => {
      const full = await runCli(["--socket", endpoint, ...argv]);
      const fullSent = sent.splice(0).filter(({ method }) => method === "ledger.record" || method === "ade/actions/call");
      expect(fullSent).toHaveLength(1);
      const fast = await runCliFastPath(argv);
      expect(fast).toEqual({ handled: true, stdout: full.output, exitCode: full.exitCode });
      expect(sent).toEqual(fullSent);
    });

    it("dials a pipe path a POSIX shell broke, from the flag or the environment", async () => {
      if (!WINDOWS) return;
      const name = endpoint.split("\\").at(-1)!;
      for (const broken of [`\\.\\pipe\\${name}`, `/./pipe/${name}`]) {
        vi.stubEnv("ADE_RUNTIME_SOCKET_PATH", "");
        for (const flag of [["--socket", broken], [`--socket=${broken}`]]) {
          expect(await runCliFastPath([...flag, ...record])).toMatchObject({ handled: true, exitCode: 0 });
        }
        vi.stubEnv("ADE_RUNTIME_SOCKET_PATH", broken);
        expect(await runCliFastPath(record)).toMatchObject({ handled: true, exitCode: 0 });
      }
    });

    it("leaves a personal, remote, other-machine or unread command to the full CLI, before anything is sent", async () => {
      const unhandled = async (argv: string[]) => {
        expect(await runCliFastPath(argv), argv.join(" ")).toEqual({ handled: false });
        expect(sent).toEqual([]);
      };
      for (const flags of [["--personal"], ["--machine", "mac"], ["--all-machines"], ["--help"], ["--sesion", "chat-2"],
        ["--session", "remote:mac:chat-2"], ["--arg", "note=x"], ["--input-json", "{}"], ["--text", "Other words"]]) {
        await unhandled([...note, ...flags]);
      }
      for (const flags of [["--machine", "mac"], ["--role", "cto"], ["--timeout-ms", "5"], ["--help"], ["--unknown"]]) {
        await unhandled([...record, ...flags]);
      }
      await unhandled(["ledger", "clear"]);
      for (const [name, value] of [["ADE_CHAT_SCOPE", "personal"], ["ADE_CHAT_SESSION_ID", "remote:mac:chat-1"]] as const) {
        vi.stubEnv(name, value);
        await unhandled(note);
        vi.stubEnv(name, "");
      }
      for (const name of ["ADE_REMOTE_MCP_CONNECTION_ID", "ADE_REMOTE_MCP_SCOPE", "ADE_CLI_HEADLESS"]) {
        vi.stubEnv(name, "1");
        await unhandled(note);
        await unhandled(record);
        vi.stubEnv(name, "");
      }
      vi.mocked(process.cwd).mockReturnValue(os.tmpdir());
      await unhandled(note);
      vi.mocked(process.cwd).mockReturnValue(fs.realpathSync.native(home));
      // A named brain does not know this machine's project ids, whether or not the shell inherited a project.
      await unhandled(["--socket", endpoint, ...note]);
      for (const [name, value] of [["ADE_CHAT_SESSION_ID", "chat-1"], ["ADE_LANE_ID", "lane-1"], ["ADE_WORKSPACE_ROOT", process.cwd()]] as const) vi.stubEnv(name, value);
      await unhandled(["--socket", endpoint, "app-control", "do", "Save"]);
      const inherited = process.env.ADE_PROJECT_ROOT!;
      vi.stubEnv("ADE_PROJECT_ROOT", "");
      await unhandled([`--socket=${endpoint}`, ...note]);
      vi.stubEnv("ADE_PROJECT_ROOT", inherited);
      for (const other of [{ buildHash: "other" }, { version: "9.9.9" }, { defaultRole: null }]) {
        const own = { ...runtimeInfo };
        Object.assign(runtimeInfo, other);
        await unhandled(note);
        await unhandled(record);
        Object.assign(runtimeInfo, own);
      }
    });

    it.each([[note], [record]])("%j reports a failure after it was sent, and is never sent twice", async (argv) => {
      answer = () => null;
      expect(await runCliFastPath(argv)).toMatchObject({ handled: true, exitCode: 1, stderr: expect.stringMatching(/^daex: /) });
      expect(sent).toHaveLength(1);
    });

    it.each([[note], [record]])("%j gives the full CLI's reason and next step when the brain fails it", async (argv) => {
      answer = (method) => {
        if (method === "projects.add") return { projectId: "p-1" };
        throw new Error("The database is locked.");
      };
      const full = await runCli(["--socket", endpoint, ...argv]).then(() => null, (error) => error as Error & { details: Record<string, unknown> });
      expect(full!.details).toMatchObject({ cause: expect.stringContaining("The database is locked.") });
      const failed = await runCliFastPath(argv) as { stderr: string };
      const [headline, ...details] = failed.stderr.split("\n");
      expect(headline).toBe(`daex: ${full!.message}`);
      expect(JSON.parse(details.join("\n"))).toEqual(full!.details);
      const text = await runCliFastPath([...argv, "--text"]) as { stderr: string };
      expect(text.stderr).toBe(`daex: ${full!.message}\n${full!.details.cause}\n${full!.details.nextAction}\n`);
    });
  });
});
