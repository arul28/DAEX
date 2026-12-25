// `npm run dev:desktop -- --harness`: the dev app on scratch folders, for a
// test that drives it. It opens past the sign-in screen, signed out, and asks
// nothing before it quits, so it must never open on a person's own state.
//
// This half picks and seeds the folders. `apps/desktop/src/main/harnessIsolation.ts`
// owns the rule for what counts as scratch; the app checks it again itself.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertHarnessIsolationPaths } from "../apps/desktop/src/main/harnessIsolation.ts";
import { isPathInside, isReallyInside } from "../apps/desktop/src/main/services/shared/pathCompare.ts";
import { ADE_WELCOME_VIDEO_ID, ADE_WELCOME_VIDEO_VERSION } from "../apps/desktop/src/shared/welcomeVideo.ts";
import {
  canConnectToSocket,
  repoRoot,
  resolveDevSocketPath,
  resolvePrimaryProjectRoot,
} from "./dev-shared.mjs";
import { userDataInUse } from "./dev-user-data.mjs";

/** Written in every folder a harness ran on. A named folder without it must be empty. */
const HARNESS_MARKER = "daex-dev-harness.json";

/** What a harness launch keeps of the shell's `ADE_*` names: how the app is built, watched and drawn, never whose state it opens. */
const KEPT_ADE_ENV = /^ADE_(?:APP_CONTROL_\w+|ELECTRON_REMOTE_DEBUGGING_PORT|DEV_NO_WATCH|DEV_FAKE_MEDIA|DEV_RUNTIME_IDLE_EXIT_MS|DISABLE_HARDWARE_ACCEL|VITE_\w+|CLI_VERSION|LOG_LEVEL)$/;

/**
 * Takes the launching shell's DAEX state out of `env`: a chat's or another
 * app's home, sockets, project, account token and sync choices. `DAEX_*` names
 * go too, because the app and the brain read them over the `ADE_*` ones.
 */
function clearInheritedDaexEnv(env) {
  for (const key of Object.keys(env)) {
    if (/^(?:ADE|DAEX)_/i.test(key) && !KEPT_ADE_ENV.test(key)) delete env[key];
  }
}

function prepareHarnessRoot(requested) {
  if (!requested) {
    // macOS's own temp folder is too long for the sockets a home holds.
    const parent = process.platform === "darwin" ? "/tmp" : os.tmpdir();
    return { root: fs.realpathSync.native(fs.mkdtempSync(path.join(parent, "daex-harness-"))), fresh: true };
  }
  const root = path.resolve(requested);
  if (fs.existsSync(root) && !fs.existsSync(path.join(root, HARNESS_MARKER)) && fs.readdirSync(root).length > 0) {
    throw new Error(`--harness-root ${root} already holds files no harness put there. Pass an empty or new folder.`);
  }
  return { root, fresh: false };
}

function gitPath(cwd, flag) {
  try {
    return execFileSync("git", ["rev-parse", "--path-format=absolute", flag], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

/** Refuses a project whose database a person may be using, reached directly, from a subfolder or from a worktree. */
function assertScratchProject(projectRoot, root) {
  if (!fs.existsSync(projectRoot)) throw new Error(`--project-root ${projectRoot} does not exist.`);
  const checkout = gitPath(projectRoot, "--show-toplevel");
  const commonDir = gitPath(projectRoot, "--git-common-dir");
  for (const folder of new Set([projectRoot, checkout, commonDir && path.dirname(commonDir)].filter(Boolean))) {
    if (isReallyInside(folder, root)) continue;
    const database = [".ade", ".daex"].map((dir) => path.join(folder, dir, "ade.db")).find((file) => fs.existsSync(file));
    if (database) {
      throw new Error(`--harness refuses --project-root ${projectRoot}: DAEX already keeps a database for it (${database}). Pass a throwaway copy, or one inside --harness-root to open it again later.`);
    }
  }
}

function assertOutsideThisCheckout(name, folder) {
  for (const checkout of [repoRoot, resolvePrimaryProjectRoot(repoRoot)]) {
    if (isReallyInside(folder, checkout) || isReallyInside(checkout, folder)) {
      throw new Error(`--harness refuses ${name} ${folder}: it is in, or holds, the DAEX checkout ${checkout}.`);
    }
  }
}

function seedDesktopState(userData) {
  const file = path.join(userData, "ade-state.json");
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // First use of this folder.
  }
  const welcomeVideo = {
    videoId: ADE_WELCOME_VIDEO_ID,
    version: ADE_WELCOME_VIDEO_VERSION,
    completedAt: null,
    dismissedAt: new Date().toISOString(),
  };
  fs.writeFileSync(file, `${JSON.stringify({ ...state, welcomeVideo, askBeforeQuit: false }, null, 2)}\n`);
}

/**
 * Sets this process up for a harness launch and returns what to open. After
 * it, `env` names scratch folders only, so every child started from it does.
 *
 * `finish(ok)` removes a folder this launch made once the app closed cleanly;
 * after a failure it stays, for its logs.
 */
export async function prepareHarness({ harnessRoot = null, projectRoot = null, socketPath = null, env = process.env } = {}) {
  clearInheritedDaexEnv(env);
  const { root, fresh } = prepareHarnessRoot(harnessRoot);
  const finish = (ok) => {
    if (!fresh) return;
    if (!ok) {
      process.stdout.write(`[ade] harness kept its folder: ${root}\n`);
      return;
    }
    try {
      // Windows holds a just-exited process's files for a moment.
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (error) {
      process.stderr.write(`[ade] harness could not remove ${root}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  };
  try {
    env.ADE_HOME = path.join(root, "home");
    env.ADE_DESKTOP_USER_DATA_PATH = path.join(root, "desktop-app");
    // Agent tools download beside the real home whatever ADE_HOME says.
    env.ADE_TOOLS_ROOT = path.join(root, "tools");
    env.ADE_DEV_ALLOW_ALT_HOME = "1";
    const { userDataPath } = assertHarnessIsolationPaths({ env });
    assertOutsideThisCheckout("--harness-root", root);

    const project = projectRoot ? path.resolve(projectRoot) : path.join(root, "project");
    if (projectRoot) {
      assertHarnessIsolationPaths({ env: { ADE_HOME: project, ADE_DESKTOP_USER_DATA_PATH: userDataPath } });
      assertOutsideThisCheckout("--project-root", project);
      assertScratchProject(project, root);
    }

    // One pipe or socket per folder, so two harnesses never meet on one.
    const folderHash = createHash("sha256").update(root).digest("hex").slice(0, 12);
    const socket = resolveDevSocketPath(socketPath ?? `/tmp/ade-runtime-harness-${folderHash}.sock`);
    if (await canConnectToSocket(socket)) {
      throw new Error(`--harness needs a brain of its own, and one is already listening at ${socket}.`);
    }
    if (userDataInUse(userDataPath)) {
      throw new Error(`A harness app is still open on ${userDataPath}. Quit it first.`);
    }

    for (const folder of [env.ADE_HOME, userDataPath, ...(isPathInside(project, root) ? [project] : [])]) {
      fs.mkdirSync(folder, { recursive: true });
    }
    fs.writeFileSync(path.join(root, HARNESS_MARKER), `${JSON.stringify({ lastUsedAt: new Date().toISOString() })}\n`);
    seedDesktopState(userDataPath);
    process.stdout.write(`[ade] harness   : ${root} (signed out, no sync${fresh ? "; removed when the app closes" : ""})\n`);
    // Home unless a project was named: the brain still gets the empty scratch
    // one, or it would look for a project above its working folder.
    return { projectRoot: project, socketPath: socket, home: !projectRoot, interrupted: false, finish };
  } catch (error) {
    finish(true);
    throw error;
  }
}
