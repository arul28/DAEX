// `npm run dev:desktop -- --harness`: the dev app on scratch folders, for a
// test that drives it. It opens past the sign-in screen, signed out, and asks
// nothing before it quits, so it must never open on a person's own state.
//
// This half picks and seeds the folders. `apps/desktop/src/main/harnessIsolation.ts`
// owns the rule for what counts as scratch; the app checks it again itself.

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertHarnessIsolationPaths,
  HARNESS_LAUNCH_ID_NAME,
  HARNESS_MARKER,
  projectDatabaseIds,
} from "../apps/desktop/src/main/harnessIsolation.ts";
import { isReallyInside } from "../apps/desktop/src/main/services/shared/pathCompare.ts";
import { ADE_WELCOME_VIDEO_ID, ADE_WELCOME_VIDEO_VERSION } from "../apps/desktop/src/shared/welcomeVideo.ts";
import { canConnectToSocket, repoRoot, resolveDevSocketPath } from "./dev-shared.mjs";
import { userDataInUse } from "./dev-user-data.mjs";

/** What a harness launch keeps of the shell's `ADE_*` names: how the app is built, watched and drawn, never whose state it opens. */
const KEPT_ADE_ENV = /^ADE_(?:APP_CONTROL_\w+|ELECTRON_REMOTE_DEBUGGING_PORT|DEV_NO_WATCH|DEV_FAKE_MEDIA|DEV_RUNTIME_IDLE_EXIT_MS|DISABLE_HARDWARE_ACCEL|VITE_\w+|CLI_VERSION|LOG_LEVEL)$/;

/**
 * Takes the launching shell's DAEX state out of `env`: a chat's or another
 * app's home, sockets, project, account token and sync choices. `DAEX_*` names
 * go too, because the app and the brain read them over the `ADE_*` ones, and so
 * does Node's compile cache: a DAEX shell names the one in its own home.
 */
function clearInheritedDaexEnv(env) {
  for (const key of Object.keys(env)) {
    if (/^(?:(?:ADE|DAEX)_|NODE_COMPILE_CACHE$)/i.test(key) && !KEPT_ADE_ENV.test(key)) delete env[key];
  }
}

function prepareHarnessRoot(requested) {
  if (requested == null) {
    // macOS's own temp folder is too long for the sockets a home holds.
    const parent = process.platform === "darwin" ? "/tmp" : os.tmpdir();
    return { root: fs.realpathSync.native(fs.mkdtempSync(path.join(parent, "daex-harness-"))), fresh: true };
  }
  if (!requested.trim()) throw new Error("--harness-root requires a path.");
  const root = path.resolve(requested);
  if (fs.existsSync(root) && !fs.existsSync(path.join(root, HARNESS_MARKER)) && fs.readdirSync(root).length > 0) {
    throw new Error(`--harness-root ${root} already holds files no harness put there. Pass an empty or new folder.`);
  }
  return { root, fresh: false };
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

/** How often a launch looks for the database DAEX makes in its project. */
const DATABASE_CHECK_MS = 1_000;

/**
 * Writes the marker of a launch on `root`, and keeps it true while the launch
 * runs. A `project` outside `root` can be opened again only with the database
 * this launch made there (`HarnessApproval`), which appears after the brain
 * starts. A launch that ends before that leaves no approval of any database.
 */
function keepMarker(root, project) {
  const file = path.join(root, HARNESS_MARKER);
  const lastUsedAt = new Date().toISOString();
  const approvedProjectRoot = project && fs.realpathSync.native(project);
  const launchId = project && randomUUID();
  let written = null;
  const write = (runningId) => {
    const text = `${JSON.stringify({
      lastUsedAt,
      ...(project ? { approvedProjectRoot, databases: projectDatabaseIds(approvedProjectRoot), launchId: runningId } : {}),
    })}\n`;
    if (text === written) return;
    // In one step: the app reads it on every restart.
    fs.writeFileSync(`${file}.tmp`, text);
    fs.renameSync(`${file}.tmp`, file);
    written = text;
  };
  const tryWrite = (runningId) => {
    try {
      write(runningId);
    } catch {
      // Busy for a moment, or the folder is gone. Unrecorded, a database is refused next time.
    }
  };
  write(launchId);
  // Until the end: DAEX can put another file in the first one's place.
  const timer = project ? setInterval(tryWrite, DATABASE_CHECK_MS, launchId).unref() : null;
  return {
    launchId,
    end: () => {
      clearInterval(timer);
      tryWrite(null);
    },
  };
}

/**
 * Sets this process up for a harness launch and returns what to open. After
 * it, `env` names scratch folders only, so every child started from it does.
 *
 * `finish(ok)` ends the launch. It removes a folder this launch made once the
 * app closed cleanly; after a failure it stays, for its logs.
 */
export async function prepareHarness({ harnessRoot = null, projectRoot = null, socketPath = null, env = process.env } = {}) {
  clearInheritedDaexEnv(env);
  if (projectRoot != null && !projectRoot.trim()) throw new Error("--project-root requires a path.");
  const { root, fresh } = prepareHarnessRoot(harnessRoot);
  let marker = null;
  let finished = false;
  const finish = (ok) => {
    if (finished) return;
    finished = true;
    marker?.end();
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
  /** The first folder made for the project, until the marker says a harness made it. */
  let madeForProject;
  try {
    env.ADE_HOME = path.join(root, "home");
    env.ADE_DESKTOP_USER_DATA_PATH = path.join(root, "desktop-app");
    // Neither follows ADE_HOME: agent tools download beside the real home, and Node's compiled code goes in the user's cache folder.
    env.ADE_TOOLS_ROOT = path.join(root, "tools");
    env.ADE_COMPILE_CACHE_DIR = path.join(root, "compile-cache");
    env.NODE_COMPILE_CACHE = env.ADE_COMPILE_CACHE_DIR;
    env.ADE_DEV_ALLOW_ALT_HOME = "1";
    const project = projectRoot ? path.resolve(projectRoot) : path.join(root, "project");
    // One pipe or socket per folder, so two harnesses never meet on one.
    const folderHash = createHash("sha256").update(root).digest("hex").slice(0, 12);
    const typedSocket = socketPath?.trim() || `/tmp/ade-runtime-harness-${folderHash}.sock`;
    const socket = resolveDevSocketPath(typedSocket);
    const assertScratch = (projectEnv) => assertHarnessIsolationPaths({
      env: {
        ...env,
        ...projectEnv,
        // Both: Windows turns a file path into a pipe named after it, and repairs a pipe Git Bash made a file path.
        ADE_DEV_RUNTIME_SOCKET_PATH: typedSocket,
        ADE_RUNTIME_SOCKET_PATH: socket,
      },
      checkoutRoot: repoRoot,
    });
    const { userDataPath } = assertScratch({});
    const isOutside = !isReallyInside(project, root);
    if (projectRoot) {
      // The root has passed, so a project inside it may be made here. One anywhere else has to exist.
      if (!isOutside) madeForProject = fs.mkdirSync(project, { recursive: true });
      assertScratch({ ADE_PROJECT_ROOT: project });
    }

    // Asked again when the brain starts (`ensureRuntime`'s `exclusive`), after the CLI build; here it saves that wait.
    if (await canConnectToSocket(socket)) {
      throw new Error(`--harness needs a brain of its own, and one is already listening at ${socket}.`);
    }
    if (userDataInUse(userDataPath)) {
      throw new Error(`A harness app is still open on ${userDataPath}. Quit it first.`);
    }

    for (const folder of [env.ADE_HOME, userDataPath, ...(projectRoot ? [] : [project])]) {
      fs.mkdirSync(folder, { recursive: true });
    }
    marker = keepMarker(root, isOutside ? project : null);
    // The app checks its folders on every restart, and by then DAEX keeps a database in the project.
    if (marker.launchId) env[HARNESS_LAUNCH_ID_NAME] = marker.launchId;
    madeForProject = undefined;
    seedDesktopState(userDataPath);
    process.stdout.write(`[ade] harness   : ${root} (signed out, no sync${fresh ? "; removed when the app closes" : ""})\n`);
    // Home unless a project was named: the brain still gets the empty scratch
    // one, or it would look for a project above its working folder.
    return { projectRoot: project, socketPath: socket, home: !projectRoot, finish };
  } catch (error) {
    // Left there, it would make a new --harness-root look like a folder somebody else uses.
    if (madeForProject) fs.rmSync(madeForProject, { recursive: true, force: true });
    finish(true);
    throw error;
  }
}
