#!/usr/bin/env node
/**
 * Starts the built brain (`apps/ade-cli/dist/cli.cjs`) with nobody signed in
 * and asks it for its status again some seconds later. Work that starts a few
 * seconds after the start can stop the whole process, and no unit test runs
 * the brain that long: v1.2.154-beta.5 did nothing more after 3 s.
 *
 * It has a home of its own and `--no-sync`, so it never meets an installed DAEX.
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const FIRST_ANSWER_LIMIT_MS = 60_000;
/** Longer than each delay of the brain's own first work. */
const SETTLE_MS = 8_000;
const ANSWER_LIMIT_MS = 30_000;

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "apps", "ade-cli", "dist", "cli.cjs");
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "daex-start-")));
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ADE|DAEX)_/.test(name)));
Object.assign(env, { HOME: home, USERPROFILE: home, ADE_HOME: path.join(home, ".ade"), ADE_DISABLE_TOOLS_FETCH: "1", DO_NOT_TRACK: "1" });

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** The brain's pid when it answers, else null. */
async function answeringPid(timeout) {
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, "runtime", "status", "--json"], { cwd: home, env, timeout });
    const status = JSON.parse(stdout);
    return status.running === true ? status.pid : null;
  } catch {
    return null;
  }
}

const logFile = path.join(home, "brain.log");
const log = fs.openSync(logFile, "w");
const brain = spawn(process.execPath, [cli, "--role", "cto", "serve", "--no-sync"], { cwd: home, env, stdio: ["ignore", log, log] });
let problem = null;
try {
  const deadline = Date.now() + FIRST_ANSWER_LIMIT_MS;
  let first = null;
  while (first === null && brain.exitCode === null && Date.now() < deadline) {
    first = await answeringPid(ANSWER_LIMIT_MS);
    if (first === null) await wait(500);
  }
  if (first === null) {
    problem = `The brain gave no answer in ${FIRST_ANSWER_LIMIT_MS / 1000} s after its start.`;
  } else {
    await wait(SETTLE_MS);
    if (await answeringPid(ANSWER_LIMIT_MS) !== first) {
      problem = `The brain answered at its start, but gave no answer ${SETTLE_MS / 1000} s later (nobody signed in).`;
    }
  }
} finally {
  if (problem) console.error(fs.readFileSync(logFile, "utf8").slice(-4_000));
  brain.kill("SIGKILL");
  fs.closeSync(log);
  await wait(500);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
if (problem) {
  console.error(problem);
  process.exit(1);
}
console.log("The brain still answers some seconds after its start.");
