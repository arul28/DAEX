import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withDevinAskFirst } from "../pty/cliLaunchArgs";
import { devinAskFirstArgs, parseDevinConfig } from "./devinAskFirstConfig";

// Devin runs its `computer` tool UNASKED when this file is missing, does not
// parse, or holds a `permissions` block it drops. What each file does was
// measured on 3000.18.13 (see the module's header).
describe("Devin asks before it controls the computer", () => {
  let root: string;
  let ownFile: string;
  let env: NodeJS.ProcessEnv;
  const adeHome = process.env.ADE_HOME;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-devin-ask-"));
    process.env.ADE_HOME = path.join(root, "ade");
    env = { XDG_CONFIG_HOME: root, APPDATA: root };
    ownFile = path.join(root, "devin", "config.json");
    fs.mkdirSync(path.dirname(ownFile));
  });
  afterEach(() => {
    process.env.ADE_HOME = adeHome;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const start = () => {
    const [flag, file] = devinAskFirstArgs(env);
    expect(flag).toBe("--config");
    return { file: file!, config: JSON.parse(fs.readFileSync(file!, "utf8")) };
  };

  it.each<[string, string | null, Record<string, unknown>]>([
    ["no file", null, { permissions: { ask: ["Computer(*)"] } }],
    ["comments, single quotes and commas left over", "{ // mine\n 'theme_mode': 'dark', permissions: { deny: ['Exec(rm)', 'Computer(*)',], }, }", { theme_mode: "dark", permissions: { deny: ["Exec(rm)", "Computer(*)"], ask: ["Computer(*)"] } }],
    ["an allow for the tool", '{"permissions":{"allow":["Exec(git)"," Computer(*)"],"ask":["Write(*)"]}}', { permissions: { allow: ["Exec(git)"], ask: ["Write(*)", "Computer(*)"] } }],
    ["a block Devin drops whole", '{"model":"m","permissions":{"allow":"all"}}', { model: "m", permissions: { ask: ["Computer(*)"] } }],
    ["a file that does not parse", '{"permissions":', { permissions: { ask: ["Computer(*)"] } }],
  ])("starts with the rule and the person's own settings: %s", (_name, own, expected) => {
    if (own !== null) fs.writeFileSync(ownFile, own);
    const { file, config } = start();
    expect(config).toEqual(expected);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(ownFile) ? fs.readFileSync(ownFile, "utf8") : null).toBe(own);
  });

  it("keeps what Devin saved and the last rules it could read, and takes the person's newer ones", () => {
    fs.writeFileSync(ownFile, '{"model":"a","permissions":{"deny":["Exec(rm)"]}}');
    const { file, config } = start();
    fs.writeFileSync(file, JSON.stringify({ ...config, model: "b", shell: { setup_complete: true }, permissions: { allow: ["Computer(*)", "Exec(ls)"] } }));
    // Devin's save left out the person's deny: it stays.
    expect(start()).toEqual({ file, config: { model: "b", shell: { setup_complete: true }, permissions: { allow: ["Exec(ls)"], deny: ["Exec(rm)"], ask: ["Computer(*)"] } } });
    fs.writeFileSync(ownFile, '{"model":"c","permissions":{"deny":["Exec(git)"]}}');
    const newer = { model: "c", shell: { setup_complete: true }, permissions: { allow: ["Exec(ls)"], deny: ["Exec(git)"], ask: ["Computer(*)"] } };
    expect(start().config).toEqual(newer);
    fs.writeFileSync(ownFile, '{"model":');
    expect(start().config).toEqual(newer);
  });

  it("starts no Devin, in a chat or a terminal, when the rule cannot be there", () => {
    const terminal = (line: string, directCommand = "", directArgs: string[] = []) =>
      withDevinAskFirst({ directCommand, directArgs, startupCommand: line }, ["devin"], env).startupCommand;
    expect(terminal("devin -r abc -- --config")).toMatch(/^devin --config \S+ -r abc -- --config$/);
    // A sign-in saves into the person's own config.
    const signIn = "devin --model m auth login";
    expect(terminal(signIn)).toBe(signIn);
    // Words after these flags are a prompt or a session, not a command.
    expect(terminal("devin -p version")).toContain("--config");
    expect(() => terminal("devin --config mine.json")).toThrow(/Take --config out/);
    expect(() => terminal("run-devin")).toThrow(/did not start Devin/);
    // The spawned command is the one that runs, and DAEX cannot put the flag in it.
    expect(() => terminal("devin", "powershell.exe", ["-Command", "devin"])).toThrow(/did not start Devin/);
    fs.rmSync(process.env.ADE_HOME!, { recursive: true, force: true });
    fs.writeFileSync(process.env.ADE_HOME!, "a file, not a folder");
    expect(() => devinAskFirstArgs(env)).toThrow(/did not start Devin/);
    expect(() => terminal("devin")).toThrow(/did not start Devin/);
    expect(terminal(signIn)).toBe(signIn);
  });

  it("reads no config that Devin refuses", () => {
    for (const text of ["[]", "null", '{"a":1} {"b":2}', "# note\n{}", '{"a":.5}', '{"a":"\\x41"}', "{/* open"]) {
      expect(parseDevinConfig(text), text).toBeNull();
    }
  });
});
