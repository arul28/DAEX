import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLOUD_SCOUTS_TO_TAKE_FILE, MOVE_EXIT_COMMAND, MOVE_RECEIVED_COMMAND, MOVE_SERVED_COMMAND, adoptScoutsCommand, landScoutsCommand, leaveScoutsToTakeCommand, moveCopyProblem, moveFitReadCommand,
  moveFitStartCommand, pauseAndServeHomeCommand, receiveHomeOnceCommand, scoutAdoptionOf, stopTakingScoutsCommand,
} from "../src/cloud/computerCommands";

/**
 * The commands a move runs on its two computers, run for real between two
 * throwaway home folders: what of a Scout's data arrives, what never does,
 * and that the size check counts exactly that.
 */
describe.runIf(process.platform === "linux")("a Scout's data on a move", () => {
  const SCOUT = `bot_${"a".repeat(26)}`;
  const JOB = "6f0e1d2c-3b4a-4c5d-8e7f-9a0b1c2d3e4f";
  let root: string;

  /** The command as one computer would run it: its home folder and its /tmp are folders of the test's own. */
  function on(name: "old" | "new", command: string): string {
    const own = (text: string) => text.replaceAll("/tmp/", `${path.join(root, `${name}-tmp`)}/`).replaceAll("/home/node", path.join(root, name));
    const script = own(command).replace(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d/g, (_all, encoded: string) =>
      `printf %s '${Buffer.from(own(Buffer.from(encoded, "base64").toString("utf8"))).toString("base64")}' | base64 -d`);
    return execFileSync("/bin/sh", ["-c", script], {
      encoding: "utf8", env: { PATH: `${path.join(root, `${name}-bin`)}:${process.env.PATH}`, ADE_HOME: path.join(root, name, ".ade"), HOME: path.join(root, name) },
    });
  }
  const write = (home: string, files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      const full = path.join(root, home, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text);
    }
  };
  const program = (name: string, command: string, script: string) => {
    write(`${name}-bin`, { [command]: `#!/bin/sh\n${script}\n` });
    fs.chmodSync(path.join(root, `${name}-bin`, command), 0o755);
  };
  const filesIn = (home: string, folder = ""): string[] => fs.readdirSync(path.join(root, home, folder), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesIn(home, path.join(folder, entry.name)) : [path.join(folder, entry.name)]).sort();
  /** The disk a folder takes, as the size check counts it. */
  const taken = (folder: string): number => {
    const facts = fs.lstatSync(folder);
    if (!facts.isDirectory()) return Math.ceil(facts.size / 4096) * 4096;
    return fs.readdirSync(folder).reduce((total, name) => total + taken(path.join(folder, name)), 4096);
  };
  const freePort = async (): Promise<number> => await new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-move-"));
    for (const name of ["old", "new"]) {
      for (const folder of [name, `${name}-tmp`, `${name}-bin`]) fs.mkdirSync(path.join(root, folder));
      // The brain, asked to stop, takes a moment to close its database.
      program(name, "pkill", `case "$*" in -9*ade.sock*) touch "${root}/killed" "${root}/${name}-tmp/stopped" ;; *ade.sock*) (sleep 0.6; [ -e "$ADE_HOME/bots/state/.ade/ade.db" ] && printf closed > "$ADE_HOME/bots/state/.ade/ade.db"; touch "${root}/${name}-tmp/stopped") >/dev/null 2>&1 & ;; esac`);
      program(name, "pgrep", `[ ! -e "${root}/${name}-tmp/stopped" ]`);
    }
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const bots = ".ade/bots";
  const lanes = ".ade/linux-desktop/lanes";
  const folder = ".ade/remote-work/folders/" + "b".repeat(24);
  const target = ".ade/remote-work/targets/" + "c".repeat(64);
  const GOES = {
    [`${folder}/files/generated.ts`]: "still awaiting sync",
    [`${folder}/folder.json`]: "{}",
    [`${target}/workspace.json`]: "{}",
    [`${target}/state/workspace-apply/journal.ndjson`]: "pending",
    ".claude/projects/-repo-credentials/session.jsonl": "resume",
    ".ade/provider-homes/claude/work/projects/-repo/session.jsonl": "resume",
    ".gemini/antigravity-cli/settings.json": "{}",
    ".codex/config.toml": "config",
    ".codex/sessions/2026/auth-flow/rollout-1.jsonl": "resume",
    ".daex/provider-homes/codex/work/session_index.jsonl": "index",
    ".ade/provider-homes/codex/work/workspaces.json": "workspaces",
    ".codex/archived_sessions/rollout-2.jsonl": "resume",
    ".ade/provider-homes/codex/work/sessions/rollout-3.jsonl": "resume",
    "app/src/main.ts": "code",
    [`${bots}/state/.ade/ade.db`]: "being written",
    [`${bots}/state/.ade/ade.db-wal`]: "",
    [`${bots}/state/cto/${SCOUT}/cto/MEMORY.md`]: "x".repeat(9000),
    [`${bots}/workspaces/${SCOUT}/report.md`]: "report",
    [`${bots}/texting.json`]: "{}",
    [`${bots}/bot-asks.json`]: "{}",
    [`${lanes}/${SCOUT}/profiles/chromium/Default/Cookies`]: "signed in",
    // Only named like something that stays behind.
    [`${bots}/state/.ade/attachments/yarn.lock`]: "sent to it",
    [`${bots}/state/.ade/notes.locked.md`]: "notes",
    [`${bots}/state/.ade/skills/py/.ade/sock`]: "a skill's",
    [`${bots}/workspaces/${SCOUT}/cloud-home-plan.json`]: "a plan",
    [`${lanes}/${SCOUT}/profiles/chromium/Default/IndexedDB/https_app/Cache/1`]: "an app's data",
    [`${lanes}/${SCOUT}/profiles/chromium/Default/Extensions/x/cache2/x.js`]: "an extension",
  };
  const STAYS = {
    [`${folder}/incoming/upload.part`]: "incomplete",
    [`${target}/state/workspace-relay/stage/transfer.part`]: "incomplete",
    ".ade/remote-work/sources/local/base.json": "another source",
    ".claude.json": JSON.stringify({ oauthAccount: { emailAddress: "old@example.test" } }),
    ".claude/.credentials.json": "private",
    ".claude/.credentials.json.bak": "private",
    ".claude/oauth.json": "private",
    ".ade/provider-homes/claude/work/.credentials.json": "private",
    ".daex/provider-homes/claude/work/.credentials.json": "private",
    ".gemini/antigravity-cli/antigravity-oauth-token": "private",
    ".gemini/antigravity-cli/antigravity-oauth-token-unified": "private",
    ".codex/auth.json": "private",
    ".codex/auth.json.bak": "private",
    ".codex/credentials.json": "private",
    ".ade/provider-homes/codex/work/session-state/run/auth.json": "private",
    ".ade/provider-homes/codex/work/projects/repo/chat.jsonl": "unrelated",
    ".ade/provider-homes/codex/work/auth.json": "private",
    ".daex/provider-homes/codex/work/auth.json": "private",
    [`${bots}/cloud-home-${SCOUT}.json`]: "the old computer's claim",
    [`${bots}/state/.ade/secrets/sync-site-id`]: "old",
    [`${bots}/state/.ade/sock/x`]: "",
    [`${bots}/state/.ade/host.lock`]: "",
    [`${lanes}/${SCOUT}/profiles/chromium/SingletonLock`]: "",
    [`${lanes}/${SCOUT}/profiles/chromium/ShaderCache/1`]: "cached",
    [`${lanes}/${SCOUT}/profiles/chromium/Default/Cache/data_0`]: "cached",
    [`${lanes}/${SCOUT}/profiles/chromium/Default/Service Worker/CacheStorage/1`]: "cached",
    [`${lanes}/${SCOUT}/profiles/firefox/cache2/entries/1`]: "cached",
    [`${lanes}/3f2b7c1a-0000-4000-8000-000000000000/profiles/chromium/Default/Cookies`]: "a lane's",
    ".ade/secrets/account.json": "the computer's sign-in",
    ".ade/cloud/moving.json": "{}",
    ".ade/cloud/holds/move": "",
  };

  it("arrives whole, closed and alone, takes the disk the size check said, and runs only once it is all there", async () => {
    write("old", { ...GOES, ...STAYS });
    // What the new computer's own first start left: a journal that would be played into the database that arrives.
    write("new", { [`${bots}/state/.ade/ade.db-wal`]: "stale", [`${bots}/state/.ade/stale`]: "stale", ".ade/secrets/account.json": "the new computer's sign-in" });
    const measured = (options: { scouts?: boolean; runner?: boolean }) => {
      on("old", moveFitStartCommand(JOB, options));
      let bytes = "";
      for (let n = 0; n < 100 && !/\d/.test(bytes); n += 1) bytes = on("old", `sleep 0.1; ${moveFitReadCommand(JOB)}`);
      for (const name of fs.readdirSync(path.join(root, "old-tmp"))) fs.rmSync(path.join(root, "old-tmp", name));
      return Number(bytes);
    };
    const withoutScouts = measured({});
    const runnerBytes = measured({ runner: true }) - withoutScouts;
    const scoutsTake = measured({ scouts: true, runner: true }) - withoutScouts - runnerBytes;
    expect(runnerBytes).toBe(taken(path.join(root, "old", folder, "files")) + 4096
      + taken(path.join(root, "old", target, "state/workspace-apply")) + 4096);

    const port = await freePort();
    expect(on("old", pauseAndServeHomeCommand(port, { scouts: true, runner: true }))).toMatch(/^started$/m);
    expect(on("new", receiveHomeOnceCommand(`http://127.0.0.1:${port}/home.tar.gz?token=t`, { scouts: true }))).toMatch(/^started$/m);
    let exit = "";
    for (let n = 0; n < 100 && !exit.trim(); n += 1) exit = on("new", `sleep 0.1; ${MOVE_EXIT_COMMAND} || true`);

    expect(exit.trim()).toBe("0");
    expect(moveCopyProblem(on("old", MOVE_SERVED_COMMAND), on("new", MOVE_RECEIVED_COMMAND))).toBeNull();
    expect(filesIn("new")).toEqual([...Object.keys(GOES), ".ade/brain.paused", ".ade/secrets/account.json"].sort());
    const read = (file: string) => fs.readFileSync(path.join(root, "new", file), "utf8");
    // Copied after the brain closed it by itself, not while it was written or cut off.
    expect(fs.existsSync(path.join(root, "killed"))).toBe(false);
    expect([read(`${bots}/state/.ade/ade.db`), read(`${bots}/state/.ade/ade.db-wal`), read(".ade/secrets/account.json")]).toEqual(["closed", "", "the new computer's sign-in"]);
    expect(scoutsTake).toBe(taken(path.join(root, "new", bots)) + taken(path.join(root, "new", lanes, SCOUT)));

    // The brain starts again on what arrived, told that it was moved here.
    program("new", "ade", "exit 0");
    fs.mkdirSync(path.join(root, "new/.ade/bin"), { recursive: true });
    expect(on("new", landScoutsCommand()).trim()).toBe("ready");
    expect(filesIn("new", ".ade").filter((file) => !(file in GOES))).toEqual([".ade/bots/state/.ade/secrets/sync-host-copied", ".ade/cloud/scouts-arriving", ".ade/secrets/account.json"]);
  });

  it("ends a copy that hangs once nobody asks again, so the computer it lands on runs", () => {
    const pull = path.join(root, "pull");
    program("new", "curl", `echo "curl $*" > "${pull}"; echo $$ > "${pull}.pid"; exec sleep 60`);
    program("new", "pkill", `case "$*" in *home*) grep -Eq "$2" "${pull}" && kill "$(cat "${pull}.pid")" ;; *) touch "${root}/new-tmp/stopped" ;; esac`);
    program("new", "ade", "exit 0");
    fs.mkdirSync(path.join(root, "new/.ade/bin"), { recursive: true });
    expect(on("new", receiveHomeOnceCommand("http://127.0.0.1:1/home.tar.gz?token=t", { scouts: true }))).toMatch(/^started$/m);
    on("new", `i=0; until [ -e "${pull}.pid" ] || [ "$i" -gt 100 ]; do sleep 0.1; i=$((i+1)); done`);

    expect(on("new", landScoutsCommand()).trim()).toBe("copying");
    const last = landScoutsCommand({ endPull: true });
    expect(on("new", last).trim()).toBe("ready");
    expect(fs.existsSync(path.join(root, "new/.ade/brain.paused"))).toBe(false);
    // It ends the pull only, not the shell it runs in.
    expect(new RegExp(/pkill -f "(curl [^"]+)"/.exec(last)![1]!).test(last)).toBe(false);
  });

  it("leaves its ask whole or not at all", () => {
    const leave = leaveScoutsToTakeCommand({ jobId: JOB, fromInstanceId: "old12345", fromMachineKey: "mk_old", ownScoutId: SCOUT });
    program("new", "base64", "printf '{\"from\"'; exit 1");
    expect(() => on("new", leave)).toThrow();
    expect(fs.existsSync(path.join(root, "new/.ade/cloud", CLOUD_SCOUTS_TO_TAKE_FILE))).toBe(false);
  });

  it("asks the computer that takes a Scout over once at a time, and reads its answer", () => {
    const ask = { jobId: JOB, fromInstanceId: "old12345", fromMachineKey: "mk_old", ownScoutId: SCOUT };
    const answers = (line: string, code: number) => program("new", "ade", `case "$1" in cloud) echo "$*" >> "${root}/asked"; echo starting; echo '${line}'; exit ${code};; esac`);
    answers('{"ok":false,"retry":true,"error":"the account did not answer"}', 1);
    expect(scoutAdoptionOf(on("new", adoptScoutsCommand(ask)))).toEqual({ kind: "failed", retry: true, error: "the account did not answer" });
    // DAEX there takes nothing over without this mark, and a run that ends takes it away: each ask leaves it anew.
    expect(fs.existsSync(path.join(root, "new/.ade/cloud/scouts-arriving"))).toBe(true);
    answers('{"ok":false,"retry":false,"error":"its chat did not arrive"}', 1);
    expect(scoutAdoptionOf(on("new", adoptScoutsCommand(ask)))).toEqual({ kind: "failed", retry: false, error: "its chat did not arrive" });
    answers(`{"ok":true,"scouts":["${SCOUT}"],"warnings":[]}`, 0);
    expect(scoutAdoptionOf(on("new", adoptScoutsCommand({ ...ask, sourceGone: true })))).toEqual({ kind: "done", scouts: [SCOUT], warnings: [] });

    const asked = `cloud adopt-scouts --from old12345 --from-key mk_old --own-scout ${SCOUT}`;
    expect(fs.readFileSync(path.join(root, "asked"), "utf8").trim().split("\n")).toEqual([`${asked} --json`, `${asked} --json`, `${asked} --source-gone --json`]);

    // An undo ends a run still going, with its brain, and never its own shell. The ask after it starts anew instead of waiting for the ended one.
    const started = path.join(root, "new-tmp", /touch \/tmp\/(\S+\.started)/.exec(adoptScoutsCommand(ask))![1]!);
    fs.writeFileSync(started, "");
    fs.rmSync(started.replace(".started", ".exit"));
    // Nor does one it was left on its disk, or a home it wrote that the account hasn't heard of, outlast the undo.
    write("new", { ".ade/account-settings.json": "{}" });
    on("new", leaveScoutsToTakeCommand({ ...ask, sourceGone: true }));
    const stop = stopTakingScoutsCommand(JOB);
    expect(on("new", stop)).not.toContain("brain_running");
    expect([fs.existsSync(path.join(root, "new-tmp/stopped")), fs.existsSync(path.join(root, "new/.ade/brain.paused"))]).toEqual([true, true]);
    expect(filesIn("new", ".ade")).toEqual([".ade/brain.paused"]);
    const ends = new RegExp(/pkill -f "(cloud [^"]+)"/.exec(stop)![1]!);
    expect([ends.test(adoptScoutsCommand(ask)), ends.test(stop)]).toEqual([true, false]);
    expect(scoutAdoptionOf(on("new", adoptScoutsCommand(ask))).kind).toBe("done");
  });
});
