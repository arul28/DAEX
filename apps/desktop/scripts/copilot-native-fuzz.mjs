#!/usr/bin/env node
// Runs the co-pilot's two real native processes against each other and proves
// that nothing is posted after a person takes over.
//
// No window, no event tap, no event: the brake runs with --simulate and the
// stage with --dry-run, so this is safe on a computer someone is using.
//
//   node scripts/copilot-native-fuzz.mjs --brake <helper> --stage <helper> [--rounds 200]
//
// On Windows both are ade-capture-helper.exe.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const option = (name) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
};
const brakePath = option("brake");
const stagePath = option("stage") ?? brakePath;
const rounds = Number(option("rounds") ?? 200);
if (!brakePath || !(rounds > 0)) {
  console.error("Usage: copilot-native-fuzz.mjs --brake <helper> --stage <helper> [--rounds 200]");
  process.exit(2);
}

function start(binary, args) {
  const child = spawn(path.resolve(binary), args, { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const waiters = new Set();
  const seen = [];
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    const event = JSON.parse(line);
    event.receivedAt = performance.now();
    seen.push(event);
    for (const waiter of waiters) waiter(event);
  });
  return {
    child,
    send: (message) => child.stdin.write(`${JSON.stringify(message)}\n`),
    wait(what, match) {
      const early = seen.find(match);
      if (early) return Promise.resolve(early);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`No ${what} within 10 s.`)), 10_000);
        const waiter = (event) => {
          if (!match(event)) return;
          clearTimeout(timer);
          waiters.delete(waiter);
          resolve(event);
        };
        waiters.add(waiter);
      });
    },
  };
}

const folder = fs.mkdtempSync(path.join(os.tmpdir(), "daex-copilot-fuzz-"));
const latchPath = path.join(folder, "latch");
fs.writeFileSync(latchPath, Buffer.alloc(8), { mode: 0o600 });
const tag = 7_340_033;
const brake = start(brakePath, ["--copilot-brake-v1", "--simulate"]);
const stage = start(stagePath, ["--copilot-stage-v1", "--dry-run"]);
const hands = [
  { input: "move", dx: 40, dy: 9 },
  { input: "click" },
  { input: "scroll" },
  { input: "key", code: 0 },
];
const latchUs = [];
const roundTripMs = [];
let posted = 0;
let stray = 0;
let interrupted = 0;

try {
  brake.send({ type: "start", tag, latchPath });
  const ready = await brake.wait("brake_ready", (e) => e.type === "brake_ready");
  if (!ready.armable) throw new Error(`The brake is not armable: ${ready.reason}`);
  stage.send({ type: "start", tag, latchPath, brakePid: brake.child.pid });

  for (let epoch = 1; epoch <= rounds; epoch += 1) {
    brake.send({ type: "arm", epoch, policy: "acting", quietMs: 0, timeoutMs: 2_000 });
    await brake.wait("armed", (e) => e.type === "armed" && e.epoch === epoch);
    stage.send({ type: "gate", epoch });
    stage.send({ type: "act", id: `long-${epoch}`, epoch, op: "type", text: "x".repeat(400) });
    // DAEX's own tagged input never trips its own brake.
    brake.send({ type: "simulate", input: "click", synthetic: true });
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 40));

    const handAt = performance.now();
    brake.send({ type: "simulate", ...hands[epoch % hands.length], synthetic: false });
    // Queued by DAEX before it knows: the stage must refuse these by itself.
    stage.send({ type: "act", id: `late-${epoch}`, epoch, op: "click", x: 10, y: 10 });
    const stop = await brake.wait("human_takeover", (e) => e.type === "human_takeover" && e.epoch === epoch);
    stage.send({ type: "act", id: `after-${epoch}`, epoch, op: "click", x: 10, y: 10 });
    stage.send({ type: "gate", epoch });
    stage.send({ type: "act", id: `reopen-${epoch}`, epoch, op: "press", key: "return" });

    roundTripMs.push(stop.receivedAt - handAt);
    if (stop.latencyUs !== undefined) latchUs.push(stop.latencyUs);
    for (const name of ["long", "late", "after", "reopen"]) {
      const result = await stage.wait(`result ${name}`, (e) => e.type === "result" && e.id === `${name}-${epoch}`);
      posted += result.posted;
      if (result.posted > 0 && result.lastPostUs > stop.atUs) stray += 1;
      if (name === "long" && !result.ok) interrupted += 1;
      if (name !== "long" && result.ok) stray += 1;
      if (!result.ok && result.code !== "human_hold_active") throw new Error(`Unexpected refusal: ${result.code}`);
    }
    await stage.wait("stage human_takeover", (e) => e.type === "human_takeover" && e.epoch === epoch);
  }

  // The brake process dies: no brake, no input.
  const epoch = rounds + 1;
  brake.send({ type: "arm", epoch, policy: "acting", quietMs: 0, timeoutMs: 2_000 });
  await brake.wait("armed", (e) => e.type === "armed" && e.epoch === epoch);
  const gone = new Promise((resolve) => brake.child.once("exit", resolve));
  brake.child.kill("SIGKILL");
  await gone;
  stage.send({ type: "gate", epoch });
  stage.send({ type: "act", id: "orphan", epoch, op: "click", x: 10, y: 10 });
  const orphan = await stage.wait("orphan result", (e) => e.type === "result" && e.id === "orphan");
  if (orphan.ok) throw new Error("The stage posted input with no brake process.");
} finally {
  brake.child.kill();
  stage.child.stdin.end();
  stage.child.kill();
  fs.rmSync(folder, { recursive: true, force: true });
}

const at = (values, share) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * share))];
console.log(JSON.stringify({
  platform: process.platform,
  rounds,
  gesturesPosted: posted,
  interruptedMidText: interrupted,
  strayAfterTakeover: stray,
  latchUs: { p50: at(latchUs, 0.5), p95: at(latchUs, 0.95), max: at(latchUs, 1) },
  pipeRoundTripMs: { p50: +at(roundTripMs, 0.5).toFixed(2), p95: +at(roundTripMs, 0.95).toFixed(2), max: +at(roundTripMs, 1).toFixed(2) },
}));
if (stray > 0) {
  console.error(`${stray} gestures went out after a person took over.`);
  process.exit(1);
}
if (interrupted === 0 || at(latchUs, 0.95) >= 16_000) {
  console.error("The run did not prove the brake: no text was interrupted, or the latch took 16 ms or more.");
  process.exit(1);
}
