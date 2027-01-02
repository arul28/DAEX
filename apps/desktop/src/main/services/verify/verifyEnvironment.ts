/**
 * How a project starts, for reviews that look at the running app: a proposal read from its files
 * (`detectVerifyEnvironment`), and a test that the steps work on a clean checkout (`testVerifyBoot`).
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { compareTextNatural } from "../../../shared/formatting";
import { quoteShellArg } from "../../../shared/shell";
import type { LaneTemplate } from "../../../shared/types";
import {
  VERIFY_LIMITS,
  type VerifyBootRecipe,
  type VerifyBootTest,
  type VerifyBootTier,
  type VerifyEnvironmentConfig,
  type VerifyEnvironmentProposal,
} from "../../../shared/verify/verifyTypes";
import { quoteWindowsCmdArg } from "../shared/processExecution";
import { runReapedCommand } from "../shared/runReapedCommand";
import { isValidSimulatorUdid } from "./verifyProofMedia";
import { COMPOSE_FILES, readVerifyPage, runVerifyCommand, startVerifyApp, withoutSecrets, type VerifyApp } from "./verifyWorkspace";

const READ_LIMIT = 256 * 1024;

function readFile(root: string, name: string): string | null {
  try {
    const file = path.join(root, name);
    const size = fs.statSync(file).size;
    return size <= READ_LIMIT ? fs.readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

type PackageJson = { scripts?: Record<string, unknown>; dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown>; packageManager?: unknown };

const LOCKFILES: ReadonlyArray<{ file: string; manager: string; install: string }> = [
  { file: "pnpm-lock.yaml", manager: "pnpm", install: "pnpm install --frozen-lockfile" },
  { file: "yarn.lock", manager: "yarn", install: "yarn install --immutable" },
  { file: "bun.lock", manager: "bun", install: "bun install --frozen-lockfile" },
  { file: "bun.lockb", manager: "bun", install: "bun install --frozen-lockfile" },
  { file: "package-lock.json", manager: "npm", install: "npm ci" },
];

/** The port each tool opens when its command names none. */
const TOOL_PORTS: ReadonlyArray<readonly [RegExp, number]> = [
  [/\bastro\b/, 4321], [/\bng serve\b/, 4200], [/\bvite preview\b/, 4173], [/\b(?:vite|svelte-kit)\b/, 5173], [/\bgatsby\b/, 8000], [/\b(?:next|nuxt|remix|react-scripts)\b/, 3000],
];
const portIn = (command: string): number | null => {
  const named = /(?:--port[= ]|-p[= ]|\bPORT=)(\d{2,5})\b/.exec(command)?.[1];
  const port = named ? Number(named) : TOOL_PORTS.find(([tool]) => tool.test(command))?.[1];
  return port && port <= 65_535 ? port : null;
};

/** The first port a Compose file opens on this computer. */
const composePort = (text: string): number | null => {
  const port = Number(/^\s*-\s*["']?(?:127\.0\.0\.1:|0\.0\.0\.0:)?(\d{2,5}):\d{2,5}/m.exec(text)?.[1] ?? 0);
  return port > 0 && port <= 65_535 ? port : null;
};

/** Commands the README shows in code blocks: what a person is told to type. */
const readmeCommands = (text: string): string[] =>
  [...text.matchAll(/```(?:bash|sh|shell|console|zsh)?\r?\n([\s\S]*?)```/g)]
    .flatMap((block) => block[1]!.split(/\r?\n/).map((line) => line.replace(/^\s*\$\s+/, "").trim()))
    .filter((line) => /^(?:npm|pnpm|yarn|bun|npx|docker compose|docker-compose|make|python3?|uv|poetry|cargo|go|just)\s/.test(line) && line.length <= VERIFY_LIMITS.command)
    .slice(0, 12);

/** For the shell that runs a recipe. cmd.exe reads `&`, `|` and `<` in any word that is not in quotes. */
const quoted = (word: string): string => (process.platform === "win32" ? quoteWindowsCmdArg(word) : quoteShellArg(word));

/** What a person would be proposed for this project. Reads files only; nothing is run or saved. */
export function detectVerifyEnvironment(root: string, template: LaneTemplate | null = null): VerifyEnvironmentProposal {
  const evidence: string[] = [];
  const found = (text: string) => { evidence.push(text); };
  const own = readFile(root, "VERIFY.md");
  if (own) found("VERIFY.md says how to run the project.");

  let pkg: PackageJson | null = null;
  try { pkg = JSON.parse(readFile(root, "package.json") ?? "null") as PackageJson | null; } catch { found("package.json could not be read."); }
  const scripts = Object.fromEntries(Object.entries(pkg?.scripts ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const lock = LOCKFILES.find(({ file }) => fs.existsSync(path.join(root, file)));
  const manager = lock?.manager ?? (pkg ? "npm" : null);
  const readme = readFile(root, "README.md") ?? readFile(root, "readme.md") ?? "";
  const shownInReadme = readmeCommands(readme);

  const install: string[] = [];
  for (const dependency of template?.dependencies ?? []) {
    const command = dependency.command.map((part) => (/^[\w@%+=:,./-]+$/.test(part) ? part : quoted(part))).join(" ");
    if (command) install.push(dependency.cwd ? `cd ${quoted(dependency.cwd)} && ${command}` : command);
  }
  if (install.length) found(`The lane template “${template!.name}” installs the dependencies.`);
  else if (lock) { install.push(lock.install); found(`${lock.file} is there, so ${lock.manager} installs the dependencies.`); }
  else if (pkg) { install.push("npm install"); found("package.json is there, without a lockfile."); }
  else if (fs.existsSync(path.join(root, "uv.lock"))) { install.push("uv sync --frozen"); found("uv.lock is there."); }
  else if (fs.existsSync(path.join(root, "requirements.txt"))) { install.push("python -m pip install -r requirements.txt"); found("requirements.txt is there."); }

  let start: string | null = null;
  let port: number | null = null;
  const script = ["dev", "start", "serve", "preview"].find((name) => scripts[name]);
  const composeFile = COMPOSE_FILES.find((name) => fs.existsSync(path.join(root, name)));
  const compose = composeFile ? readFile(root, composeFile) ?? "" : "";
  if (script) {
    start = `${manager} run ${script}`;
    port = portIn(scripts[script]!);
    found(`The “${script}” script starts the app${port ? ` on port ${port}` : ""}.`);
  } else if (fs.existsSync(path.join(root, "manage.py"))) {
    [start, port] = ["python manage.py runserver 8000", 8000];
    found("manage.py is there, so this is a Django app.");
  } else if (composeFile) {
    start = "docker compose up";
    port = composePort(compose);
    found(`${composeFile} starts the app.`);
  }
  if (composeFile && start !== "docker compose up") {
    install.push("docker compose up -d");
    found(`${composeFile} starts the services the app needs.`);
  }
  const smoke = scripts["test:smoke"] ? [`${manager} run test:smoke`] : scripts.smoke ? [`${manager} run smoke`] : [];
  if (smoke.length) found("There is a smoke test script.");
  if (shownInReadme.length) found(`The README shows ${shownInReadme.length} command${shownInReadme.length === 1 ? "" : "s"}.`);

  const bootRecipe: VerifyBootRecipe | null = install.length || start ? { install: install.slice(0, VERIFY_LIMITS.listItems), start, smoke, port } : null;
  return {
    mode: start && port ? "code_and_ui" : "code_only",
    bootRecipe,
    readyCheckUrl: start && port ? `http://localhost:${port}/` : null,
    verifyMd: own?.trim().slice(0, VERIFY_LIMITS.verifyMd) ?? proposedVerifyMd({ bootRecipe, test: scripts.test ? `${manager} test` : null, shownInReadme }),
    evidence,
  };
}

function proposedVerifyMd({ bootRecipe, test, shownInReadme }: { bootRecipe: VerifyBootRecipe | null; test: string | null; shownInReadme: string[] }): string {
  const block = (commands: readonly string[]) => `\`\`\`sh\n${commands.join("\n")}\n\`\`\``;
  return [
    "# How to run this project",
    ...(bootRecipe?.install.length ? ["## Install", block(bootRecipe.install)] : []),
    ...(bootRecipe?.start ? [`## Start${bootRecipe.port ? ` (port ${bootRecipe.port})` : ""}`, block([bootRecipe.start])] : []),
    ...(test ? ["## Test", block([test])] : []),
    ...(shownInReadme.length ? ["## Commands the README shows", block(shownInReadme)] : []),
    "## Good to know", "Add what a new person would have to be told: test accounts, sample data, slow parts.",
  ].join("\n\n");
}

const TIERS: readonly VerifyBootTier["tier"][] = ["port", "content", "health", "smoke"];

/** Whether a page shows something, rather than an empty shell or an error. */
async function pageProblem(response: Response | null): Promise<string | null> {
  if (!response) return "Nothing answered.";
  if (response.status >= 500) return `The app answered ${response.status}.`;
  // A redirect, such as to a sign-in page, is the app answering.
  if (response.status >= 300 && response.status < 400) return null;
  const body = (await response.text().catch(() => "")).replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "").trim();
  return body ? null : "The page is empty.";
}

const pause = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal?.aborted) {
    resolve();
    return;
  }
  const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  timer.unref?.();
  signal?.addEventListener("abort", done, { once: true });
});

export type VerifyAppBootResult =
  | { ok: true; app: VerifyApp | null; tiers: VerifyBootTier[]; detail: null }
  | { ok: false; app: null; tiers: VerifyBootTier[]; detail: string | null };

/**
 * Starts the app with the full four-tier readiness check (`port`, `content`, `health`, `smoke`),
 * keeping strict port/process tracking and guaranteed teardown whenever any tier fails, times out,
 * or is aborted. Callers that receive `{ ok: true, app }` with a non-null `app` own `app.stop()`.
 */
export async function bootVerifyApp(options: {
  cwd: string;
  /** Goes to every command (`VerifyCheckout.env`). */
  env: Record<string, string>;
  environment: Pick<VerifyEnvironmentConfig, "bootRecipe" | "readyCheckUrl">;
  secrets: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Run `bootRecipe.install` commands before booting (used by `testVerifyBoot`; pipeline installs once per checkout). */
  runInstall?: boolean;
  /**
   * Run `bootRecipe.smoke` commands after port/content/health pass (default `true` for `testVerifyBoot`).
   * Reviews pass `false` so a PR that breaks a smoke check keeps the app running for HEAD vs BASE proof.
   */
  runSmoke?: boolean;
}): Promise<VerifyAppBootResult> {
  const { cwd, environment: { bootRecipe: recipe, readyCheckUrl }, signal, runInstall = false, runSmoke = true } = options;
  const until = Date.now() + options.timeoutMs;
  const remaining = () => until - Date.now();
  const boundedSignal = (capMs: number): AbortSignal => {
    const budget = Math.max(100, Math.min(capMs, remaining()));
    const timeout = AbortSignal.timeout(budget);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  };
  const tiers: VerifyBootTier[] = [];
  const finish = (app: VerifyApp | null, detail: string | null = null): VerifyAppBootResult => {
    const filled: VerifyBootTier[] = TIERS.map((tier) => tiers.find((entry) => entry.tier === tier) ?? { tier, status: "skipped", detail: null });
    const ok = detail === null && filled.every((tier) => tier.status !== "failed");
    return ok ? { ok: true, app, tiers: filled, detail: null } : { ok: false, app: null, tiers: filled, detail };
  };
  if (signal?.aborted) return finish(null, "Stopped.");
  if (remaining() <= 0) return finish(null, "The app did not finish starting in time.");
  const during = signal ? { signal } : {};
  if (runInstall) {
    for (const command of recipe?.install ?? []) {
      const leftMs = remaining();
      if (leftMs <= 0) return finish(null, `\`${command}\` took too long.`);
      const run = await runVerifyCommand(command, { cwd, timeoutMs: leftMs, env: options.env, ...during });
      if (run.exitCode !== 0) return finish(null, `\`${command}\` ${run.timedOut ? "took too long" : "failed"}.\n${run.output.slice(-800)}`);
    }
  }
  if (!recipe?.start || !recipe.port) return finish(null, recipe?.start ? "Say which port the app uses." : null);
  if (remaining() <= 0) {
    tiers.push({ tier: "port", status: "failed", detail: "The app did not answer in time." });
    return finish(null);
  }

  let app: VerifyApp;
  try {
    app = await startVerifyApp({ cwd, env: options.env, command: recipe.start, port: recipe.port, readyUrl: null, secrets: options.secrets, timeoutMs: remaining(), ...during });
  } catch (error) {
    tiers.push({ tier: "port", status: "failed", detail: error instanceof Error ? error.message : String(error) });
    return finish(null);
  }
  let handedOff = false;
  try {
    tiers.push({ tier: "port", status: "passed", detail: `The app listens on port ${recipe.port}.` });
    // A dev server often listens before its first page finishes building; retry until the shared boot
    // deadline (or immediately stop if the app process dies or the run is aborted).
    let problem: string | null = null;
    while (true) {
      if (signal?.aborted) {
        problem = "Stopped.";
        break;
      }
      if (remaining() <= 0) {
        problem = "The app did not answer in time.";
        break;
      }
      if (app.isAlive && !app.isAlive()) {
        problem = "The app exited before its first page was ready.";
        break;
      }
      problem = await pageProblem(await readVerifyPage(app.url, boundedSignal(5_000)));
      if (!problem || remaining() <= 0) break;
      await pause(Math.min(1_000, Math.max(100, remaining())), signal);
    }
    tiers.push({ tier: "content", status: problem ? "failed" : "passed", detail: problem ?? "The first page has content." });
    if (problem) return finish(null, signal?.aborted ? "Stopped." : null);
    if (readyCheckUrl) {
      let ready: Response | null = null;
      while (true) {
        if (signal?.aborted || remaining() <= 0) break;
        if (app.isAlive && !app.isAlive()) break;
        ready = await readVerifyPage(readyCheckUrl, boundedSignal(5_000));
        if (ready?.ok || remaining() <= 0) break;
        await pause(Math.min(500, Math.max(100, remaining())), signal);
      }
      const died = Boolean(app.isAlive && !app.isAlive());
      const healthy = !signal?.aborted && !died && Boolean(ready?.ok) && remaining() > 0;
      tiers.push({
        tier: "health",
        status: healthy ? "passed" : "failed",
        detail: signal?.aborted
          ? "Stopped."
          : died
            ? "The app exited before its health check passed."
            : ready
              ? ready.ok
                ? "The health check took too long."
                : `${readyCheckUrl} answered ${ready.status}.`
              : `${readyCheckUrl} did not answer.`,
      });
      if (!healthy) return finish(null, signal?.aborted ? "Stopped." : null);
    }
    if (runSmoke) {
      for (const command of recipe.smoke) {
        if (signal?.aborted) {
          tiers.push({ tier: "smoke", status: "failed", detail: "Stopped." });
          return finish(null);
        }
        const leftMs = remaining();
        if (leftMs <= 0) {
          tiers.push({ tier: "smoke", status: "failed", detail: `\`${command}\` took too long.` });
          return finish(null);
        }
        const run = await runVerifyCommand(command, { cwd, timeoutMs: leftMs, env: { ...options.env, DAEX_VERIFY_URL: app.url }, ...during });
        if (run.exitCode !== 0) {
          // The app holds the project's secrets and may have answered the command with one.
          tiers.push({ tier: "smoke", status: "failed", detail: `\`${command}\` ${run.timedOut ? "took too long" : "failed"}.\n${withoutSecrets(run.output, options.secrets).slice(-800)}` });
          return finish(null);
        }
      }
      if (recipe.smoke.length) {
        if (remaining() <= 0) {
          tiers.push({ tier: "smoke", status: "failed", detail: "The smoke commands took too long." });
          return finish(null);
        }
        tiers.push({ tier: "smoke", status: "passed", detail: "The smoke commands passed." });
      }
    }
    if (signal?.aborted) return finish(null, "Stopped.");
    if (remaining() <= 0) return finish(null, "The app did not finish starting in time.");
    handedOff = true;
    return finish(app);
  } finally {
    if (!handedOff) await app.stop().catch(() => undefined);
  }
}

/**
 * Starts the app the way a review would and checks it in four steps, each only after the one before:
 * it listens, it answers with something, its ready address says yes, and its smoke commands pass.
 */
export async function testVerifyBoot(options: {
  cwd: string;
  /** Goes to every command (`VerifyCheckout.env`). */
  env: Record<string, string>;
  environment: Pick<VerifyEnvironmentConfig, "bootRecipe" | "readyCheckUrl">;
  secrets: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<VerifyBootTest> {
  const booted = await bootVerifyApp({ ...options, runInstall: true });
  try {
    return { ok: booted.ok, tiers: booted.tiers, detail: booted.detail };
  } finally {
    await booted.app?.stop().catch(() => undefined);
  }
}

export type VerifyIosSimulator = {
  udid: string;
  output(): string;
  stop(): Promise<void>;
};

export type VerifyIosSimulatorBootResult = {
  ok: boolean;
  simulator: VerifyIosSimulator | null;
  detail: string | null;
};

function pickIosRuntimeAndDevice(
  runtimesJson: string,
  deviceTypesJson: string,
): { runtimeId: string; deviceTypeId: string } | null {
  try {
    const parsedRuntimes = JSON.parse(runtimesJson) as { runtimes?: Array<{ identifier?: string; isAvailable?: boolean; version?: string }> };
    const parsedDevices = JSON.parse(deviceTypesJson) as { devicetypes?: Array<{ identifier?: string; name?: string }> };
    const runtimes = (parsedRuntimes.runtimes ?? [])
      .filter((entry) => typeof entry.identifier === "string" && entry.identifier.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-") && entry.isAvailable !== false)
      .sort((a, b) => compareTextNatural(b.version ?? b.identifier ?? "", a.version ?? a.identifier ?? ""));
    const devices = (parsedDevices.devicetypes ?? [])
      .filter((entry) => typeof entry.identifier === "string" && entry.identifier.startsWith("com.apple.CoreSimulator.SimDeviceType.iPhone-"))
      .sort((a, b) => compareTextNatural(b.name ?? b.identifier ?? "", a.name ?? a.identifier ?? ""));
    const runtimeId = runtimes[0]?.identifier;
    const deviceTypeId = devices[0]?.identifier;
    return runtimeId && deviceTypeId ? { runtimeId, deviceTypeId } : null;
  } catch {
    return null;
  }
}

/**
 * Provisions a dedicated Verify-owned macOS iOS Simulator for one checkout, boots it, runs the
 * configured `startCommand` with `DAEX_VERIFY_SIMULATOR_UDID` set, and guarantees `simctl shutdown`
 * + `simctl delete` of ONLY that owned UDID on stop, failure, or abort.
 */
export async function bootVerifyIosSimulator(options: {
  cwd: string;
  env: Record<string, string>;
  startCommand: string;
  secrets: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<VerifyIosSimulatorBootResult> {
  if (process.platform !== "darwin") {
    return { ok: false, simulator: null, detail: "iOS Simulator proof requires macOS." };
  }
  if (options.signal?.aborted) {
    return { ok: false, simulator: null, detail: "Stopped." };
  }
  const until = Date.now() + options.timeoutMs;
  const left = () => Math.max(2_000, until - Date.now());
  const during = options.signal ? { signal: options.signal } : {};

  const [runtimesRes, devicesRes] = await Promise.all([
    runReapedCommand("xcrun", ["simctl", "list", "runtimes", "available", "--json"], { cwd: options.cwd, timeoutMs: Math.min(15_000, left()), maxBuffer: 2 * 1024 * 1024, ...during }).catch(() => null),
    runReapedCommand("xcrun", ["simctl", "list", "devicetypes", "--json"], { cwd: options.cwd, timeoutMs: Math.min(15_000, left()), maxBuffer: 2 * 1024 * 1024, ...during }).catch(() => null),
  ]);
  if (options.signal?.aborted) return { ok: false, simulator: null, detail: "Stopped." };
  if (runtimesRes?.exitCode !== 0 || devicesRes?.exitCode !== 0) {
    return { ok: false, simulator: null, detail: "Could not inspect available iOS Simulator runtimes." };
  }
  const target = pickIosRuntimeAndDevice(runtimesRes.stdout, devicesRes.stdout);
  if (!target) {
    return { ok: false, simulator: null, detail: "No available iOS Simulator runtime or iPhone device type found." };
  }

  const label = `DAEX · Verify ${randomUUID().slice(0, 8)}`;
  const created = await runReapedCommand("xcrun", ["simctl", "create", label, target.deviceTypeId, target.runtimeId], {
    cwd: options.cwd,
    timeoutMs: Math.min(20_000, left()),
    maxBuffer: 512 * 1024,
    ...during,
  }).catch(() => null);
  const udid = created?.exitCode === 0 ? created.stdout.trim() : "";
  if (!isValidSimulatorUdid(udid)) {
    return { ok: false, simulator: null, detail: "Could not create a Verify-owned iOS Simulator." };
  }

  let stopped: Promise<void> | null = null;
  const onAbort = () => void stop();
  const stop = (): Promise<void> => stopped ??= (async () => {
    options.signal?.removeEventListener("abort", onAbort);
    await runReapedCommand("xcrun", ["simctl", "shutdown", udid], { cwd: options.cwd, timeoutMs: 15_000, maxBuffer: 512 * 1024 }).catch(() => undefined);
    await runReapedCommand("xcrun", ["simctl", "delete", udid], { cwd: options.cwd, timeoutMs: 30_000, maxBuffer: 512 * 1024 }).catch(() => undefined);
  })();
  options.signal?.addEventListener("abort", onAbort, { once: true });

  let handedOff = false;
  try {
    if (options.signal?.aborted) return { ok: false, simulator: null, detail: "Stopped." };
    const booted = await runReapedCommand("xcrun", ["simctl", "boot", udid], {
      cwd: options.cwd,
      timeoutMs: Math.min(30_000, left()),
      maxBuffer: 512 * 1024,
      ...during,
    }).catch(() => null);
    const alreadyBooted = Boolean(booted?.stderr && /current state:\s*Booted/i.test(booted.stderr));
    if (!booted || (booted.exitCode !== 0 && !alreadyBooted)) {
      return { ok: false, simulator: null, detail: "Could not boot the Verify-owned iOS Simulator." };
    }
    const ready = await runReapedCommand("xcrun", ["simctl", "bootstatus", udid, "-b"], {
      cwd: options.cwd,
      timeoutMs: Math.min(60_000, left()),
      maxBuffer: 512 * 1024,
      ...during,
    }).catch(() => null);
    if (!ready || ready.exitCode !== 0 || options.signal?.aborted) {
      return { ok: false, simulator: null, detail: options.signal?.aborted ? "Stopped." : "The Verify-owned iOS Simulator did not finish booting in time." };
    }
    const run = await runVerifyCommand(options.startCommand, {
      cwd: options.cwd,
      timeoutMs: left(),
      env: { ...options.secrets, ...options.env, DAEX_VERIFY_SIMULATOR_UDID: udid },
      ...during,
    });
    const shownOutput = withoutSecrets(run.output, options.secrets);
    if (run.exitCode !== 0 || options.signal?.aborted) {
      return {
        ok: false,
        simulator: null,
        detail: options.signal?.aborted
          ? "Stopped."
          : `\`${options.startCommand}\` ${run.timedOut ? "took too long" : "failed"}.\n${shownOutput.slice(-800)}`,
      };
    }
    handedOff = true;
    return {
      ok: true,
      simulator: { udid, output: () => shownOutput, stop },
      detail: null,
    };
  } finally {
    if (!handedOff) await stop();
  }
}
