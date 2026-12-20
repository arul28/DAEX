#!/usr/bin/env node
// Runs the co-pilot's two real native processes against each other and proves
// that nothing is posted after a person takes over.
//
// No window, no event tap, no event: the brake runs with --simulate and the
// stage with --dry-run, so this is safe on a computer someone is using.
//
//   node scripts/screen-control-native-fuzz.mjs --brake <helper> --stage <helper> [--rounds 200]
//
// On Windows both are ade-capture-helper.exe. `--live` then also installs the
// real hooks, posts real input and draws real windows. It moves the pointer,
// so it runs only on a Windows CI machine.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import zlib from "node:zlib";

const option = (name) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
};
const brakePath = option("brake");
const stagePath = option("stage") ?? brakePath;
const rounds = Number(option("rounds") ?? 200);
if (!brakePath || !(rounds > 0)) {
  console.error("Usage: screen-control-native-fuzz.mjs --brake <helper> --stage <helper> [--rounds 200]");
  process.exit(2);
}
const live = process.argv.includes("--live");
if (live && !(process.platform === "win32" && process.env.CI)) {
  console.error("--live moves the pointer of this computer, so it runs only on a Windows CI machine.");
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
    seen,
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

/** Arms a policy, plays input, and returns the cause that stopped it, or null. */
let policyEpoch = 1_000_000;
async function outcome(policy, inputs) {
  const epoch = (policyEpoch += 1);
  brake.send({ type: "arm", epoch, policy, quietMs: 0, timeoutMs: 2_000 });
  await brake.wait("armed", (e) => e.type === "armed" && e.epoch === epoch);
  for (const input of inputs) brake.send({ type: "simulate", ...input });
  // A second arming answers after everything before it.
  const after = (policyEpoch += 1);
  brake.send({ type: "arm", epoch: after, policy: "teach", quietMs: 0, timeoutMs: 2_000 });
  await brake.wait("armed", (e) => e.type === "armed" && e.epoch === after);
  return brake.seen.find((e) => e.type === "human_takeover" && e.epoch === epoch)?.cause ?? null;
}

async function checkPolicies() {
  const click = { input: "click" };
  const escape = { input: "key", code: 53 };
  for (const [policy, inputs, wanted] of [
    ["teach", [click, { input: "move", dx: 400 }, { input: "key", code: 0 }, escape], null],
    ["teach", [escape, escape], "double_escape"],
    ["review", [{ input: "move", dx: 300 }, click], null],
    ["review", [{ input: "key", code: 0 }], "key"],
    ["acting", [{ input: "move", dx: 6 }], null],
    ["acting", [{ input: "move", dx: 4 }, { input: "move", dx: 4 }], "mouse_move"],
    ["acting", [{ ...click, synthetic: true }], null],
  ]) {
    const cause = await outcome(policy, inputs);
    if (cause !== wanted) throw new Error(`${policy} after ${JSON.stringify(inputs)}: ${cause}, not ${wanted}.`);
  }
}

/** Unpacks the stage's 24-bit PNG: filters 0 to 4, no interlace. */
function pixels(file) {
  const png = fs.readFileSync(file);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const channels = png[25] === 6 ? 4 : 3;
  const data = [];
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) {
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  const raw = zlib.inflateSync(Buffer.concat(data));
  const row = width * channels;
  const out = Buffer.alloc(row * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (row + 1)];
    for (let x = 0; x < row; x += 1) {
      const a = x >= channels ? out[y * row + x - channels] : 0;
      const b = y > 0 ? out[(y - 1) * row + x] : 0;
      const c = x >= channels && y > 0 ? out[(y - 1) * row + x - channels] : 0;
      const p = a + b - c;
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      out[y * row + x] = raw[y * (row + 1) + 1 + x] + [0, a, b, (a + b) >> 1, paeth][filter];
    }
  }
  return { width, height, at: (x, y) => [...out.subarray(y * row + x * channels, y * row + x * channels + 3)] };
}

/** Real hooks, real input, real windows. `other` plays another person's hand. */
async function checkLive() {
  const realBrake = start(brakePath, ["--screen-control-brake-v1"]);
  const realStage = start(stagePath, ["--screen-control-stage-v1"]);
  const other = start(stagePath, ["--screen-control-stage-v1"]);
  const latches = ["live", "other"].map((name) => {
    const file = path.join(folder, name);
    fs.writeFileSync(file, Buffer.alloc(8), { mode: 0o600 });
    return file;
  });
  try {
    realBrake.send({ type: "start", tag, latchPath: latches[0] });
    const ready = await realBrake.wait("live brake_ready", (e) => e.type === "brake_ready");
    if (!ready.armable) throw new Error(`The hooks are not installed: ${ready.reason}`);
    realStage.send({ type: "start", tag, latchPath: latches[0], brakePid: realBrake.child.pid });
    other.send({ type: "start", tag: tag + 1, latchPath: latches[1], brakePid: realBrake.child.pid });
    realBrake.send({ type: "arm", epoch: 1, policy: "acting", quietMs: 100, timeoutMs: 5_000 });
    await realBrake.wait("live armed", (e) => e.type === "armed");
    realStage.send({ type: "gate", epoch: 1 });

    // The agent never sees its own drawings.
    const look = async (id) => {
      realStage.send({ type: "look", id, maxSide: 8192, path: path.join(folder, `${id}.png`) });
      const result = await realStage.wait(id, (e) => e.type === "result" && e.id === id);
      if (!result.ok) throw new Error(`look: ${result.code}`);
      return { ...result, image: pixels(path.join(folder, `${id}.png`)) };
    };
    const before = await look("before");
    const box = { x: before.x + 200, y: before.y + 200, width: 160, height: 60 };
    realStage.send({ type: "ring", id: "mark", ...box, label: "1. Not in any capture", tone: "crimson" });
    realStage.send({ type: "border", state: "acting" });
    const drawn = await realStage.wait("windows", (e) => e.type === "windows" && e.windowIds.length >= 5);
    await new Promise((resolve) => setTimeout(resolve, 700));
    const after = await look("after");
    let changed = 0;
    for (let x = box.x - 7; x < box.x + box.width + 7; x += 1) {
      const point = [x - before.x, box.y - 7 - before.y];
      if (String(before.image.at(...point)) !== String(after.image.at(...point))) changed += 1;
    }
    if (changed > 0) throw new Error(`${changed} pixels of the ring are in the capture.`);

    // DAEX's own real input passes its own hooks.
    realStage.send({ type: "act", id: "own", epoch: 1, op: "scroll", x: box.x, y: box.y, dx: 0, dy: 3 });
    const own = await realStage.wait("own input", (e) => e.type === "result" && e.id === "own");
    if (!own.ok) throw new Error(`DAEX's own input failed: ${own.code}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (realBrake.seen.some((e) => e.type === "human_takeover")) throw new Error(`DAEX's own input stopped DAEX: ${JSON.stringify(realBrake.seen)}`);

    // Anyone else's stops it.
    other.send({ type: "gate", epoch: 1 });
    other.send({ type: "act", id: "hand", epoch: 1, op: "click", x: box.x + 90, y: box.y + 90 });
    const stop = await realBrake.wait("live human_takeover", (e) => e.type === "human_takeover");
    await realStage.wait("live stage stop", (e) => e.type === "human_takeover");
    realStage.send({ type: "act", id: "late", epoch: 1, op: "click", x: box.x, y: box.y });
    const late = await realStage.wait("late input", (e) => e.type === "result" && e.id === "late");
    if (late.ok) throw new Error("Input went out after a real hand.");
    return { cause: stop.cause, hookToLatchUs: stop.latencyUs, windowsExcluded: drawn.windowIds.length };
  } finally {
    for (const process of [realStage, other, realBrake]) process.child.kill();
  }
}

const folder = fs.mkdtempSync(path.join(os.tmpdir(), "daex-screen-control-fuzz-"));
const latchPath = path.join(folder, "latch");
fs.writeFileSync(latchPath, Buffer.alloc(8), { mode: 0o600 });
const tag = 7_340_033;
const brake = start(brakePath, ["--screen-control-brake-v1", "--simulate"]);
const stage = start(stagePath, ["--screen-control-stage-v1", "--dry-run"]);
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

  if (live) console.log(JSON.stringify({ live: await checkLive() }));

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

  await checkPolicies();

  // The brake process dies: no brake, no input.
  const epoch = 2_000_000;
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
