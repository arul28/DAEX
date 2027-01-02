/**
 * How a project starts, for reviews that look at the running app: a proposal read from its files
 * (`detectVerifyEnvironment`), and a test that the steps work on a clean checkout (`testVerifyBoot`).
 */
import fs from "node:fs";
import path from "node:path";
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
}): Promise<VerifyAppBootResult> {
  const { cwd, environment: { bootRecipe: recipe, readyCheckUrl }, signal, runInstall = false } = options;
  const until = Date.now() + options.timeoutMs;
  const left = () => Math.max(1_000, until - Date.now());
  const tiers: VerifyBootTier[] = [];
  const finish = (app: VerifyApp | null, detail: string | null = null): VerifyAppBootResult => {
    const filled: VerifyBootTier[] = TIERS.map((tier) => tiers.find((entry) => entry.tier === tier) ?? { tier, status: "skipped", detail: null });
    const ok = detail === null && filled.every((tier) => tier.status !== "failed");
    return ok ? { ok: true, app, tiers: filled, detail: null } : { ok: false, app: null, tiers: filled, detail };
  };
  if (signal?.aborted) return finish(null, "Stopped.");
  const during = signal ? { signal } : {};
  if (runInstall) {
    for (const command of recipe?.install ?? []) {
      const run = await runVerifyCommand(command, { cwd, timeoutMs: left(), env: options.env, ...during });
      if (run.exitCode !== 0) return finish(null, `\`${command}\` ${run.timedOut ? "took too long" : "failed"}.\n${run.output.slice(-800)}`);
    }
  }
  if (!recipe?.start || !recipe.port) return finish(null, recipe?.start ? "Say which port the app uses." : null);

  let app: VerifyApp;
  try {
    app = await startVerifyApp({ cwd, env: options.env, command: recipe.start, port: recipe.port, readyUrl: null, secrets: options.secrets, timeoutMs: left(), ...during });
  } catch (error) {
    tiers.push({ tier: "port", status: "failed", detail: error instanceof Error ? error.message : String(error) });
    return finish(null);
  }
  let handedOff = false;
  try {
    tiers.push({ tier: "port", status: "passed", detail: `The app listens on port ${recipe.port}.` });
    // A dev server listens before its first page is built.
    let problem: string | null = null;
    for (let turn = 0; turn < 5; turn += 1) {
      if (signal?.aborted) {
        problem = "Stopped.";
        break;
      }
      problem = await pageProblem(await readVerifyPage(app.url, signal));
      if (!problem || Date.now() >= until) break;
      await pause(Math.min(2_000, Math.max(100, until - Date.now())), signal);
    }
    tiers.push({ tier: "content", status: problem ? "failed" : "passed", detail: problem ?? "The first page has content." });
    if (problem) return finish(null, signal?.aborted ? "Stopped." : null);
    if (readyCheckUrl) {
      let ready: Response | null = null;
      for (let turn = 0; turn < 5; turn += 1) {
        if (signal?.aborted) break;
        ready = await readVerifyPage(readyCheckUrl, signal);
        if (ready?.ok || Date.now() >= until) break;
        await pause(Math.min(1_000, Math.max(100, until - Date.now())), signal);
      }
      const healthy = !signal?.aborted && Boolean(ready?.ok);
      tiers.push({
        tier: "health",
        status: healthy ? "passed" : "failed",
        detail: signal?.aborted ? "Stopped." : ready ? `${readyCheckUrl} answered ${ready.status}.` : `${readyCheckUrl} did not answer.`,
      });
      if (!healthy) return finish(null, signal?.aborted ? "Stopped." : null);
    }
    for (const command of recipe.smoke) {
      if (signal?.aborted) {
        tiers.push({ tier: "smoke", status: "failed", detail: "Stopped." });
        return finish(null);
      }
      const run = await runVerifyCommand(command, { cwd, timeoutMs: left(), env: { ...options.env, DAEX_VERIFY_URL: app.url }, ...during });
      if (run.exitCode !== 0) {
        // The app holds the project's secrets and may have answered the command with one.
        tiers.push({ tier: "smoke", status: "failed", detail: `\`${command}\` ${run.timedOut ? "took too long" : "failed"}.\n${withoutSecrets(run.output, options.secrets).slice(-800)}` });
        return finish(null);
      }
    }
    if (recipe.smoke.length) tiers.push({ tier: "smoke", status: "passed", detail: "The smoke commands passed." });
    if (signal?.aborted) return finish(null, "Stopped.");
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
