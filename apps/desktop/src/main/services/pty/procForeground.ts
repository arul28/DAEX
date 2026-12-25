/** What a terminal's shell is doing, read from `/proc` on Linux or `ps` on macOS. */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseEtcShells } from "./terminalShells";

export type ProcChildEntry = { pid: number; state: string; name: string; args?: string[] | null };
export type ProcChildren = Map<number, ProcChildEntry[]>;

export type DarwinProcEntry = {
  pid: number;
  ppid: number;
  pgid: number;
  tpgid: number;
  state: string;
  name: string;
  args: string[] | null;
};

const darwinByPidByChildren = new WeakMap<ProcChildren, Map<number, DarwinProcEntry>>();
let darwinPsWarned = false;

/** Parses `ps -axo pid=,ppid=,pgid=,tpgid=,stat=,command=` output on macOS. */
export function parseDarwinPsOutput(stdout: string): {
  children: ProcChildren;
  byPid: Map<number, DarwinProcEntry>;
} {
  const children: ProcChildren = new Map();
  const byPid = new Map<number, DarwinProcEntry>();
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const pgid = Number(match[3]);
    const tpgid = Number(match[4]);
    const state = match[5] ?? "";
    const command = (match[6] ?? "").trim();
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;
    const tokens = command ? command.split(/\s+/).filter(Boolean) : [];
    const rawName = tokens[0] ? path.basename(tokens[0]).replace(/^-/, "") : "";
    const entry: DarwinProcEntry = {
      pid,
      ppid,
      pgid,
      tpgid,
      state,
      name: rawName,
      args: tokens.length ? tokens : null,
    };
    byPid.set(pid, entry);
    const list = children.get(ppid) ?? [];
    list.push({ pid, state, name: rawName, args: entry.args });
    children.set(ppid, list);
  }
  darwinByPidByChildren.set(children, byPid);
  return { children, byPid };
}

/** Every process's direct children, from one pass over `/proc` (Linux) or `ps` (macOS). */
export function readProcChildren(): ProcChildren {
  if (process.platform === "darwin") {
    try {
      const stdout = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,tpgid=,stat=,command="], {
        encoding: "utf8",
        timeout: 2_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      });
      darwinPsWarned = false;
      return parseDarwinPsOutput(stdout).children;
    } catch (error) {
      if (!darwinPsWarned) {
        darwinPsWarned = true;
        console.warn("[pty] failed to read macOS process table via /bin/ps", error instanceof Error ? error.message : String(error));
      }
      return new Map();
    }
  }
  if (process.platform !== "linux") return new Map();
  const children: ProcChildren = new Map();
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
      const open = stat.indexOf("(");
      const close = stat.lastIndexOf(")");
      const comm = stat.slice(open + 1, close);
      const fields = stat.slice(close + 2).split(" ");
      const ppid = Number(fields[1]);
      const list = children.get(ppid) ?? [];
      list.push({ pid: Number(name), state: fields[0] ?? "", name: comm });
      children.set(ppid, list);
    } catch {
      // The process just ended.
    }
  }
  return children;
}

/** How old a shared process table may be. A check asks every open project's service in one go. */
const SHARED_TABLE_MS = 1_000;
let sharedTable: { at: number; children: ProcChildren } | null = null;

/** `readProcChildren`, once for all projects of one check: `ps` blocks this process for about 50 ms each time. */
export function readSharedProcChildren(): ProcChildren {
  const age = sharedTable ? Date.now() - sharedTable.at : -1;
  if (!sharedTable || age < 0 || age >= SHARED_TABLE_MS) sharedTable = { children: readProcChildren(), at: Date.now() };
  return sharedTable.children;
}

type PtyForeground = { atPrompt: boolean; name: string | null; args: string[] | null };

const COMMON_SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

/** Whether a program is a shell to type at: a common one, or any that the terminal's shell picker offers (`detectPosixShells`). */
function isPromptShell(name: string): boolean {
  if (COMMON_SHELLS.has(name)) return true;
  const listed = process.env.SHELL ? [process.env.SHELL] : [];
  try {
    listed.push(...parseEtcShells(fs.readFileSync("/etc/shells", "utf8")));
  } catch {
    // No /etc/shells (some containers): $SHELL alone.
  }
  return listed.some((file) => path.basename(file) === name);
}

/**
 * Whether a terminal's own process is one command (`bash -c "npm test"`, `node build.js`: a run on a borrowed
 * computer) and not a shell to type at. Such a command holds the terminal's foreground from its start to its
 * end, exactly as a shell at its prompt does, so the process groups can't tell them apart.
 */
function isOneCommand(args: readonly string[] | null | undefined): boolean {
  if (!args?.length) return false;
  if (!isPromptShell(path.basename(args[0]!).replace(/^-/, ""))) return true;
  // A shell to type at gets options only (`-l`); `-c <line>` and a script are a command.
  return args.slice(1).some((arg) => arg !== "" && !arg.startsWith("-"));
}

/** The foreground of a terminal that runs one command: what its `bash -c` started, else its own process. */
function oneCommandForeground(own: { name: string; args: string[] | null }, child: { name: string; args: string[] | null } | null): PtyForeground {
  const running = isPromptShell(own.name) && child ? child : own;
  return { atPrompt: false, name: running.name || null, args: running.args };
}

/**
 * Resolves a macOS shell's foreground state from a parsed `ps` snapshot:
 * at prompt when its tty foreground pgrp matches its own pgrp (or it has no
 * running non-zombie child processes when tpgid is unavailable).
 */
export function readDarwinPtyForeground(
  pid: number,
  snapshot: { children: ProcChildren; byPid: Map<number, DarwinProcEntry> },
): PtyForeground | null {
  const self = snapshot.byPid.get(pid);
  if (!self) return null;
  const running = (snapshot.children.get(pid) ?? []).filter((child) => !child.state.startsWith("Z"));
  if (isOneCommand(self.args)) return oneCommandForeground(self, running[0] ? { name: running[0].name, args: running[0].args ?? null } : null);
  if (Number.isFinite(self.pgid) && Number.isFinite(self.tpgid) && self.tpgid > 0) {
    if (self.tpgid === self.pgid) return { atPrompt: true, name: null, args: null };
    let fg: DarwinProcEntry | null = null;
    for (const candidate of snapshot.byPid.values()) {
      if (candidate.pgid === self.tpgid && !candidate.state.startsWith("Z")) {
        fg = candidate;
        if (candidate.pid === self.tpgid) break;
      }
    }
    if (fg) return { atPrompt: false, name: fg.name || null, args: fg.args };
    return { atPrompt: false, name: null, args: null };
  }
  return running.length === 0
    ? { atPrompt: true, name: null, args: null }
    : { atPrompt: false, name: running[0]!.name || null, args: running[0]!.args ?? null };
}

/**
 * Who has the terminal's foreground, on Linux (`/proc`) or macOS (`ps`): a
 * shell at its prompt owns it, and a running command takes it. Output can't
 * tell the two apart: a quiet `sleep 300` and an idle prompt both read `idle`
 * 12.5 s after the last byte. gVisor (a default computer) reports no tty
 * fields in `/proc`, so there the shell's own children answer. Null when the
 * OS cannot answer at all.
 */
export function readPtyForeground(pid: number, children: () => ProcChildren): PtyForeground | null {
  if (process.platform === "darwin") {
    try {
      const table = children();
      const byPid = darwinByPidByChildren.get(table);
      if (!byPid) return null;
      return readDarwinPtyForeground(pid, { children: table, byPid });
    } catch {
      return null;
    }
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // "pid (comm) state ppid pgrp session tty_nr tpgid …"; comm may hold spaces.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const own = { name: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")), args: readArgs(pid) };
    if (isOneCommand(own.args)) {
      const child = (children().get(pid) ?? []).find((entry) => entry.state !== "Z");
      return oneCommandForeground(own, child ? { name: child.name, args: readArgs(child.pid) } : null);
    }
    const pgrp = Number(fields[2]);
    const tpgid = Number(fields[5]);
    if (Number.isFinite(pgrp) && Number.isFinite(tpgid) && tpgid > 0) {
      if (tpgid === pgrp) return { atPrompt: true, name: null, args: null };
      return { atPrompt: false, name: fs.readFileSync(`/proc/${tpgid}/comm`, "utf8").trim() || null, args: readArgs(tpgid) };
    }
    const running = (children().get(pid) ?? []).filter((child) => child.state !== "Z");
    return running.length === 0
      ? { atPrompt: true, name: null, args: null }
      : { atPrompt: false, name: running[0]!.name, args: readArgs(running[0]!.pid) };
  } catch {
    return null;
  }
}

/** A process's command line (`node …/cli.cjs cloud resize …`), or null when it ended or `/proc` hides it. */
function readArgs(pid: number): string[] | null {
  try {
    const args = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    return args.length ? args : null;
  } catch {
    return null;
  }
}
