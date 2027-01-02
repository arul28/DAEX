/**
 * How a project starts, for reviews that look at the running app: a proposal read from its files
 * (`detectVerifyEnvironment`), and a test that the steps work on a clean checkout (`testVerifyBoot`).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { compareTextNatural } from "../../../shared/formatting";
import { quoteShellArg } from "../../../shared/shell";
import type { LaneTemplate } from "../../../shared/types";
import { verifyIsIosSimulatorStartCommand } from "../../../shared/verify/verifyPolicy";
import {
  VERIFY_LIMITS,
  type VerifyBootRecipe,
  type VerifyBootTest,
  type VerifyBootTier,
  type VerifyEnvironmentConfig,
  type VerifyEnvironmentProposal,
} from "../../../shared/verify/verifyTypes";
import { quoteWindowsCmdArg, terminateProcessTreeAsync } from "../shared/processExecution";
import { runReapedCommand } from "../shared/runReapedCommand";
import { isValidSimulatorUdid } from "./verifyProofMedia";
import { COMPOSE_FILES, readVerifyPage, runVerifyCommand, startVerifyApp, verifyCommandEnv, withoutSecrets, type VerifyApp } from "./verifyWorkspace";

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
   * Check that `/` returns non-empty non-5xx HTML (default `true` for `testVerifyBoot`).
   * Reviews pass `false` so API servers whose `/` returns 404 (while `readyCheckUrl` passes) or
   * PRs that introduce a `/` 500 error stay booted for HEAD vs BASE reproduction scripts.
   */
  runContentCheck?: boolean;
  /**
   * Run `bootRecipe.smoke` commands after port/content/health pass (default `true` for `testVerifyBoot`).
   * Reviews pass `false` so a PR that breaks a smoke check keeps the app running for HEAD vs BASE proof.
   */
  runSmoke?: boolean;
}): Promise<VerifyAppBootResult> {
  const { cwd, environment: { bootRecipe: recipe, readyCheckUrl }, signal, runInstall = false, runContentCheck = true, runSmoke = true } = options;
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
    if (runContentCheck) {
      // A dev server often listens before its first page finishes building; retry briefly (up to 15s,
      // bounded by the shared deadline) and preserve the last real HTTP/body problem instead of
      // overwriting it with a generic timeout message.
      const contentUntil = Math.min(until, Date.now() + 15_000);
      let problem: string | null = null;
      while (true) {
        if (signal?.aborted) {
          problem = "Stopped.";
          break;
        }
        if (Date.now() >= contentUntil) {
          problem ??= "The app did not answer in time.";
          break;
        }
        if (app.isAlive && !app.isAlive()) {
          problem = "The app exited before its first page was ready.";
          break;
        }
        problem = await pageProblem(await readVerifyPage(app.url, boundedSignal(5_000)));
        if (!problem || Date.now() >= contentUntil) break;
        await pause(Math.min(1_000, Math.max(100, contentUntil - Date.now())), signal);
      }
      tiers.push({ tier: "content", status: problem ? "failed" : "passed", detail: problem ?? "The first page has content." });
      if (problem) return finish(null, signal?.aborted ? "Stopped." : null);
    }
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
  const recipe = options.environment.bootRecipe;
  // Support testing portless iOS Simulator recipes (xcodebuild / simctl / daex apple / expo run:ios / flutter run).
  if (recipe?.start && !recipe.port && verifyIsIosSimulatorStartCommand(recipe.start)) {
    const until = Date.now() + options.timeoutMs;
    const remaining = () => until - Date.now();
    const during = options.signal ? { signal: options.signal } : {};
    for (const command of recipe.install) {
      const leftMs = remaining();
      if (leftMs <= 0) {
        return { ok: false, tiers: TIERS.map((tier) => ({ tier, status: "skipped", detail: null })), detail: `\`${command}\` took too long.` };
      }
      const run = await runVerifyCommand(command, { cwd: options.cwd, timeoutMs: leftMs, env: options.env, ...during });
      if (run.exitCode !== 0) {
        return {
          ok: false,
          tiers: TIERS.map((tier) => ({ tier, status: "skipped", detail: null })),
          detail: `\`${command}\` ${run.timedOut ? "took too long" : "failed"}.\n${run.output.slice(-800)}`,
        };
      }
    }
    const booted = await bootVerifyIosSimulator({
      cwd: options.cwd,
      env: options.env,
      startCommand: recipe.start,
      secrets: options.secrets,
      timeoutMs: Math.max(5_000, remaining()),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    try {
      const tiers: VerifyBootTier[] = [
        { tier: "port", status: booted.ok ? "passed" : "failed", detail: booted.ok ? "The Verify-owned iOS Simulator started." : booted.detail ?? "The iOS Simulator could not start." },
        { tier: "content", status: "skipped", detail: null },
        { tier: "health", status: "skipped", detail: null },
        { tier: "smoke", status: "skipped", detail: null },
      ];
      if (!booted.ok || !booted.simulator) return { ok: false, tiers, detail: booted.detail };
      for (const command of recipe.smoke) {
        const leftMs = remaining();
        if (leftMs <= 0) {
          tiers[3] = { tier: "smoke", status: "failed", detail: `\`${command}\` took too long.` };
          return { ok: false, tiers, detail: null };
        }
        const run = await runVerifyCommand(command, {
          cwd: options.cwd,
          timeoutMs: leftMs,
          env: { ...options.env, DAEX_VERIFY_SIMULATOR_UDID: booted.simulator.udid },
          ...during,
        });
        if (run.exitCode !== 0) {
          tiers[3] = { tier: "smoke", status: "failed", detail: `\`${command}\` ${run.timedOut ? "took too long" : "failed"}.\n${withoutSecrets(run.output, options.secrets).slice(-800)}` };
          return { ok: false, tiers, detail: null };
        }
      }
      if (recipe.smoke.length) tiers[3] = { tier: "smoke", status: "passed", detail: "The smoke commands passed." };
      return { ok: true, tiers, detail: null };
    } finally {
      await booted.simulator?.stop().catch(() => undefined);
    }
  }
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

type SimctlRuntimeEntry = {
  identifier?: string;
  isAvailable?: boolean;
  version?: string;
  supportedDeviceTypes?: Array<{ identifier?: string; name?: string }>;
};

type SimctlDeviceTypeEntry = {
  identifier?: string;
  name?: string;
  minRuntimeVersion?: number;
  maxRuntimeVersion?: number;
};

/** Encodes a dotted iOS version string (e.g. "26.0") into simctl's packed integer (`major << 16 | minor << 8 | patch`). */
function packSimRuntimeVersion(version: string | undefined): number | null {
  if (!version) return null;
  const parts = version.split(".").map((part) => Number(part));
  if (!parts.length || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  const [major = 0, minor = 0, patch = 0] = parts;
  return (major << 16) | (minor << 8) | patch;
}

/** Numeric iPhone generation rank (so `iPhone 17 Pro` > `iPhone 16` > `iPhone 11` > `iPhone Xs Max`). */
function iphoneModelRank(entry: { identifier?: string; name?: string }): number {
  const text = `${entry.name ?? ""} ${entry.identifier ?? ""}`;
  const numbered = /\biPhone[\s-](\d+)\b/i.exec(text);
  if (numbered) return Number(numbered[1]) * 10 + (/\bPro\b/i.test(text) ? 2 : /\bPlus|Max\b/i.test(text) ? 1 : 0);
  if (/\bSE\b/i.test(text)) return 5;
  return 1;
}

function compareIosDevices(a: { identifier?: string; name?: string }, b: { identifier?: string; name?: string }): number {
  const rankDiff = iphoneModelRank(b) - iphoneModelRank(a);
  if (rankDiff !== 0) return rankDiff;
  return compareTextNatural(b.name ?? b.identifier ?? "", a.name ?? a.identifier ?? "");
}

/**
 * Picks the newest available iOS runtime paired ONLY with an iPhone model that runtime actually
 * supports (via `runtime.supportedDeviceTypes`, or `minRuntimeVersion`/`maxRuntimeVersion` bounds),
 * ranking numbered iPhones ahead of legacy X-series models.
 */
export function pickIosRuntimeAndDevice(
  runtimesJson: string,
  deviceTypesJson: string,
): { runtimeId: string; deviceTypeId: string } | null {
  try {
    const parsedRuntimes = JSON.parse(runtimesJson) as { runtimes?: SimctlRuntimeEntry[] };
    const parsedDevices = JSON.parse(deviceTypesJson) as { devicetypes?: SimctlDeviceTypeEntry[] };
    const runtimes = (parsedRuntimes.runtimes ?? [])
      .filter((entry) => typeof entry.identifier === "string" && entry.identifier.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-") && entry.isAvailable !== false)
      .sort((a, b) => compareTextNatural(b.version ?? b.identifier ?? "", a.version ?? a.identifier ?? ""));
    const allIphones = (parsedDevices.devicetypes ?? [])
      .filter((entry) => typeof entry.identifier === "string" && entry.identifier.startsWith("com.apple.CoreSimulator.SimDeviceType.iPhone-"));
    const byId = new Map(allIphones.map((entry) => [entry.identifier!, entry]));

    for (const runtime of runtimes) {
      let candidates: Array<{ identifier?: string; name?: string }> = [];
      if (Array.isArray(runtime.supportedDeviceTypes) && runtime.supportedDeviceTypes.length > 0) {
        const supportedIphones = runtime.supportedDeviceTypes.filter(
          (entry) => typeof entry.identifier === "string" && entry.identifier.startsWith("com.apple.CoreSimulator.SimDeviceType.iPhone-"),
        );
        // Intersect with `devicetypes` when populated, else use `supportedDeviceTypes` directly.
        candidates = allIphones.length
          ? supportedIphones.filter((entry) => byId.has(entry.identifier!)).map((entry) => byId.get(entry.identifier!) ?? entry)
          : supportedIphones;
      } else {
        const packed = packSimRuntimeVersion(runtime.version);
        candidates = allIphones.filter((device) => {
          if (packed === null) return true;
          if (typeof device.minRuntimeVersion === "number" && packed < device.minRuntimeVersion) return false;
          if (typeof device.maxRuntimeVersion === "number" && packed > device.maxRuntimeVersion) return false;
          return true;
        });
      }
      candidates.sort(compareIosDevices);
      const chosen = candidates[0]?.identifier;
      if (chosen && runtime.identifier) return { runtimeId: runtime.identifier, deviceTypeId: chosen };
    }
    return null;
  } catch {
    return null;
  }
}

const VERIFY_SIMULATOR_LABEL_RE = /^DAEX · Verify p(\d+)-/;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function deleteVerifySimulator(udid: string, cwd: string): Promise<void> {
  if (!isValidSimulatorUdid(udid)) return;
  await runReapedCommand("xcrun", ["simctl", "shutdown", udid], { cwd, timeoutMs: 15_000, maxBuffer: 512 * 1024 }).catch(() => undefined);
  await runReapedCommand("xcrun", ["simctl", "delete", udid], { cwd, timeoutMs: 30_000, maxBuffer: 512 * 1024 }).catch(() => undefined);
}

async function deleteVerifySimulatorsByLabel(label: string, cwd: string): Promise<void> {
  const listed = await runReapedCommand("xcrun", ["simctl", "list", "devices", "--json"], { cwd, timeoutMs: 15_000, maxBuffer: 4 * 1024 * 1024 }).catch(() => null);
  if (listed?.exitCode !== 0) return;
  try {
    const parsed = JSON.parse(listed.stdout) as { devices?: Record<string, Array<{ udid?: string; name?: string }>> };
    for (const group of Object.values(parsed.devices ?? {})) {
      for (const device of group) {
        if (device.name === label && isValidSimulatorUdid(device.udid)) {
          await deleteVerifySimulator(device.udid, cwd);
        }
      }
    }
  } catch {
    // Ignore malformed simctl JSON.
  }
}

/**
 * Removes any stale `DAEX · Verify p<pid>-...` iOS Simulators left behind by a previously crashed
 * or force-killed DAEX process. Never touches simulators owned by live processes or unrelated lanes.
 */
export async function sweepOrphanedVerifySimulators(cwd: string): Promise<void> {
  if (process.platform !== "darwin") return;
  const listed = await runReapedCommand("xcrun", ["simctl", "list", "devices", "--json"], { cwd, timeoutMs: 15_000, maxBuffer: 4 * 1024 * 1024 }).catch(() => null);
  if (listed?.exitCode !== 0) return;
  try {
    const parsed = JSON.parse(listed.stdout) as { devices?: Record<string, Array<{ udid?: string; name?: string }>> };
    for (const group of Object.values(parsed.devices ?? {})) {
      for (const device of group) {
        const match = typeof device.name === "string" ? VERIFY_SIMULATOR_LABEL_RE.exec(device.name) : null;
        if (!match || !isValidSimulatorUdid(device.udid)) continue;
        const ownerPid = Number(match[1]);
        if (!isPidAlive(ownerPid)) {
          await deleteVerifySimulator(device.udid, cwd);
        }
      }
    }
  } catch {
    // Ignore malformed simctl JSON.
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
    return { ok: false, simulator: null, detail: "No available iOS Simulator runtime or supported iPhone device type found." };
  }

  // Embed PID in the unique label so startup sweep can safely reclaim orphaned simulators after a crash
  // without ever touching simulators owned by another running DAEX process.
  const label = `DAEX · Verify p${process.pid}-${randomUUID().slice(0, 8)}`;
  // Do NOT pass the review abort signal to `simctl create`: killing the CLI client mid-create can leave
  // CoreSimulator finishing device creation without returning a UDID. Always let create finish (bounded
  // by timeout) and immediately delete if aborted or if a timed-out create left a device with `label`.
  const created = await runReapedCommand("xcrun", ["simctl", "create", label, target.deviceTypeId, target.runtimeId], {
    cwd: options.cwd,
    timeoutMs: Math.min(20_000, left()),
    maxBuffer: 512 * 1024,
  }).catch(() => null);
  const udid = created?.exitCode === 0 ? created.stdout.trim() : "";
  if (!isValidSimulatorUdid(udid)) {
    await deleteVerifySimulatorsByLabel(label, options.cwd);
    return { ok: false, simulator: null, detail: "Could not create a Verify-owned iOS Simulator." };
  }
  if (options.signal?.aborted) {
    await deleteVerifySimulator(udid, options.cwd);
    return { ok: false, simulator: null, detail: "Stopped." };
  }

  let runnerChild: ChildProcess | null = null;
  let stopped: Promise<void> | null = null;
  const onAbort = () => void stop();
  const stop = (): Promise<void> => stopped ??= (async () => {
    options.signal?.removeEventListener("abort", onAbort);
    if (runnerChild && runnerChild.exitCode === null) {
      await terminateProcessTreeAsync(runnerChild, "SIGKILL").catch(() => undefined);
    }
    await deleteVerifySimulator(udid, options.cwd);
  })();
  options.signal?.addEventListener("abort", onAbort, { once: true });

  // Output signals indicating a long-running attached mobile runner (`flutter run`, `expo run:ios`,
  // `react-native run-ios`) has finished installing & launching the app on the simulator and is now
  // waiting attached for hot-reload/Metro logs.
  const IOS_RUNNER_READY_RE = /waiting for another flutter command|flutter run key commands|to hot reload|metro waiting on|logs for your project will appear|successfully launched|application has been launched|launched\s+\S+\s+on|opening\s+\S+\s+on/i;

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
    // Spawn the start command detached so BOTH one-shot launch scripts (exiting 0) AND long-running
    // attached mobile runners (`flutter run`, `expo run:ios`) succeed and stay alive until `stop()`.
    const child = spawn("sh", ["-c", options.startCommand], {
      cwd: options.cwd,
      env: verifyCommandEnv({ ...options.secrets, ...options.env, DAEX_VERIFY_SIMULATOR_UDID: udid }),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      windowsHide: true,
    });
    runnerChild = child;
    let output = "";
    let runnerReady = false;
    let exitCode: number | null = null;
    let spawnErr: string | null = null;
    const onData = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-8_000);
      if (IOS_RUNNER_READY_RE.test(output)) runnerReady = true;
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", (err) => { spawnErr = err.message; });
    child.once("exit", (code) => { exitCode = code; });

    while (Date.now() < until && !options.signal?.aborted && !runnerReady && exitCode === null && spawnErr === null) {
      await pause(300, options.signal);
    }
    const shownOutput = () => withoutSecrets(output, options.secrets);
    const succeeded = !options.signal?.aborted && spawnErr === null && (runnerReady || exitCode === 0);
    if (!succeeded) {
      const timedOut = !options.signal?.aborted && spawnErr === null && exitCode === null;
      return {
        ok: false,
        simulator: null,
        detail: options.signal?.aborted
          ? "Stopped."
          : `\`${options.startCommand}\` ${timedOut ? "took too long" : "failed"}.\n${(spawnErr ?? shownOutput()).slice(-800)}`,
      };
    }
    handedOff = true;
    return {
      ok: true,
      simulator: { udid, output: shownOutput, stop },
      detail: null,
    };
  } finally {
    if (!handedOff) await stop();
  }
}
