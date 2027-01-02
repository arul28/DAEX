// The DAEX Cloud Mac's update at each start (drive/update.sh): which build a
// drive ends up running. It runs the real env.sh and update.sh in a made-up
// home, with a stand-in `ade` binary and file:// feeds. Then what stays off the
// drive (drive/layout.sh), and what a promotion does to the server's floor.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { settingsOfMove } from "../ade-cloud/move-settings.mjs";

const execFileAsync = promisify(execFile);

const drive = path.join(path.dirname(fileURLToPath(import.meta.url)), "drive");
const target = ["arm64", "aarch64"].includes(execFileSync("uname", ["-m"], { encoding: "utf8" }).trim()) ? "darwin-arm64" : "darwin-x64";

// `ade --version` reads its version file; `ade brain update --version X` records
// the call, walks the update states FAKE_STEPS names ("staged:2 applying:3": a
// state and how long it holds it), then installs X into ADE_HOME as
// `brain update` does. The time bounds in the cases leave the stand-in seconds
// to start before any bound can fall.
const FAKE_ADE = `#!/bin/bash
here=$(cd "$(dirname "$0")" && pwd)
case "$1" in
  --version) echo asked >> "$HOME/version-asks"; echo "ade $(cat "$here/version")" ;;
  brain)
    echo "$4" >> "$FAKE_CALLS"
    mkdir -p "$ADE_HOME/runtime"
    for step in \${FAKE_STEPS:-}; do
      [ "\${step%%:*}" = staging ] && mkdir -p "$ADE_HOME/runtime/updates/update-1"
      echo "{\\"state\\":\\"\${step%%:*}\\"}" > "$ADE_HOME/runtime/update-status.json"
      sleep "\${step#*:}"
    done
    mkdir -p "$ADE_HOME/bin" "$ADE_HOME/runtime/${target}/node_modules"
    cp "$0" "$ADE_HOME/bin/ade"
    echo "$4" > "$ADE_HOME/bin/version" ;;
esac
`;

function setUp({ template, home }) {
  const root = mkdtempSync(path.join(os.tmpdir(), "daex-mac-update-"));
  const daex = path.join(root, "drive", ".daex");
  mkdirSync(path.join(daex, "ade", "bin"), { recursive: true });
  mkdirSync(path.join(daex, "ade", "runtime", target, "node_modules"), { recursive: true });
  for (const name of ["env.sh", "update.sh"]) copyFileSync(path.join(drive, name), path.join(daex, name));
  const ade = path.join(daex, "ade", "bin", "ade");
  writeFileSync(ade, FAKE_ADE);
  chmodSync(ade, 0o755);
  writeFileSync(path.join(daex, "ade", "bin", "version"), `${template}\n`);
  if (home) {
    const adeHome = path.join(root, ".ade");
    mkdirSync(path.join(adeHome, "bin"), { recursive: true });
    mkdirSync(path.join(adeHome, "runtime", target, "node_modules"), { recursive: true });
    copyFileSync(ade, path.join(adeHome, "bin", "ade"));
    writeFileSync(path.join(adeHome, "bin", "version"), `${home}\n`);
  }
  return root;
}

function feed(root, name, tag) {
  const file = path.join(root, name);
  if (tag) writeFileSync(file, JSON.stringify({ schema: 1, version: tag.replace(/^v/, ""), tag, syncProtocol: { version: 1 } }, null, 2));
  return `file://${file}`;
}

async function runUpdate(root, { beta, stable, env = {} }) {
  const calls = path.join(root, "calls");
  const { stdout } = await execFileAsync("/bin/bash", ["-c", '. "$HOME/drive/.daex/env.sh"; . "$HOME/drive/.daex/update.sh"; daex_update_at_start "$HOME/update.log"; rc=$?; daex_pick; echo "$rc $daex_running_version"'], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: root,
      FAKE_CALLS: calls,
      DAEX_BETA_FEED_URL: feed(root, "beta.json", beta),
      DAEX_STABLE_FEED_URL: feed(root, "stable.json", stable),
      ...env,
    },
  });
  const [rc, running] = stdout.trim().split(" ");
  return { rc: Number(rc), running, installs: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
}

const cases = [
  { name: "a beta drive moves to the Beta feed's newest", template: "1.2.138-beta.7", beta: "v1.2.138-beta.21", stable: "v1.2.137", want: { rc: 0, running: "1.2.138-beta.21", installs: ["1.2.138-beta.21"] } },
  { name: "a stable drive follows the stable feed, never the beta one", template: "1.2.137", beta: "v1.2.139-beta.3", stable: "v1.2.138", want: { rc: 0, running: "1.2.138", installs: ["1.2.138"] } },
  { name: "ADE_CLOUD_CHANNEL=beta moves a stable-numbered drive onto the beta feed", template: "1.2.138", beta: "v1.2.139-beta.3", stable: "v1.2.138", env: { ADE_CLOUD_CHANNEL: "beta" }, want: { rc: 0, running: "1.2.139-beta.3", installs: ["1.2.139-beta.3"] } },
  { name: "a beta drive moves to the stable release of its version", template: "1.2.138-beta.21", beta: "v1.2.138", stable: "v1.2.138", want: { rc: 0, running: "1.2.138", installs: ["1.2.138"] } },
  { name: "the channel's newest already runs: nothing is installed", template: "1.2.138-beta.21", beta: "v1.2.138-beta.21", want: { rc: 0, running: "1.2.138-beta.21", installs: [] } },
  { name: "a feed that names an older build never moves the drive back", template: "1.2.138-beta.7", home: "1.2.138-beta.21", beta: "v1.2.138-beta.9", env: { ADE_MIN_VERSION: "1.2.138-beta.20" }, want: { rc: 0, running: "1.2.138-beta.21", installs: [] } },
  { name: "an unreadable feed falls back to the server's floor", template: "1.2.138-beta.7", env: { ADE_MIN_VERSION: "1.2.138-beta.20" }, want: { rc: 1, running: "1.2.138-beta.20", installs: ["1.2.138-beta.20"] } },
  { name: "the server's floor above the feed's build is installed", template: "1.2.150", stable: "v1.2.150", env: { ADE_MIN_VERSION: "1.2.151" }, want: { rc: 0, running: "1.2.151", installs: ["1.2.151"] } },
  { name: "a feed update below the server's floor goes straight to the floor", template: "1.2.149", stable: "v1.2.150", env: { ADE_MIN_VERSION: "1.2.151" }, want: { rc: 0, running: "1.2.151", installs: ["1.2.151"] } },
  { name: "an update that is swapping files in is never stopped", template: "1.2.138-beta.7", beta: "v1.2.138-beta.21", env: { FAKE_STEPS: "staged:0 applying:5", DAEX_UPDATE_SECONDS: "3", DAEX_UPDATE_APPLY_SECONDS: "1" }, want: { rc: 0, running: "1.2.138-beta.21", installs: ["1.2.138-beta.21"] } },
  { name: "a staged release gets the apply time from the moment it is staged", template: "1.2.138-beta.7", beta: "v1.2.138-beta.21", env: { FAKE_STEPS: "staged:4", DAEX_UPDATE_SECONDS: "5", DAEX_UPDATE_APPLY_SECONDS: "1" }, want: { rc: 1, running: "1.2.138-beta.7", installs: ["1.2.138-beta.21"] } },
  { name: "an unreadable feed and a floor below the drive install nothing", template: "1.2.138-beta.21", env: { ADE_MIN_VERSION: "1.2.138-beta.7" }, want: { rc: 1, running: "1.2.138-beta.21", installs: [] } },
];

// Supervisor startup sequence (`supervise.sh`): `daex_prepare_start` updates a
// drive below the server's floor before its first brain; any other drive starts
// on its own build, with the newer one noted for an idle moment
// (`mac-update-due`, installed by `daex_update_when_asked`).
async function runStart(root, { beta, stable, env = {}, asked = null, tried = 0 }) {
  const calls = path.join(root, "calls");
  const due = path.join(root, ".ade", "runtime", "mac-update-due");
  const script = [
    '. "$HOME/drive/.daex/env.sh"; . "$HOME/drive/.daex/update.sh"',
    'rm -f "$ADE_HOME/runtime/mac-update-now" "$ADE_HOME/runtime/mac-update-tries" "$ADE_HOME/runtime/mac-update-due"',
    'daex_prepare_start "$HOME/update.log"; wait',
    'daex_pick; started=$daex_running_version',
    tried ? `mkdir -p "$ADE_HOME/runtime"; echo ${tried} > "$ADE_HOME/runtime/mac-update-tries"` : "true",
    asked ? `mkdir -p "$ADE_HOME/runtime"; echo ${asked} > "$ADE_HOME/runtime/mac-update-now"; daex_update_when_asked "$HOME/update.log"` : "true",
    'daex_pick; echo "$started $daex_running_version"',
  ].join("\n");
  const { stdout } = await execFileAsync("/bin/bash", ["-c", script], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: root, FAKE_CALLS: calls, DAEX_BETA_FEED_URL: feed(root, "beta.json", beta), DAEX_STABLE_FEED_URL: feed(root, "stable.json", stable), ...env },
  });
  const [started, running] = stdout.trim().split(" ");
  return {
    started,
    running,
    due: existsSync(due) ? readFileSync(due, "utf8").trim() : null,
    installs: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
  };
}

const stuckInstall = { FAKE_STEPS: "staging:30", DAEX_UPDATE_SECONDS: "3", DAEX_UPDATE_APPLY_SECONDS: "1" };
const startCases = [
  { name: "a drive at the floor starts its brain on its own build and notes the newer release", template: "1.2.150", stable: "v1.2.152", env: { ADE_MIN_VERSION: "1.2.150" }, want: { started: "1.2.150", running: "1.2.150", due: "1.2.152", installs: [] } },
  { name: "a current drive installs and notes nothing", template: "1.2.152", stable: "v1.2.152", want: { started: "1.2.152", running: "1.2.152", due: null, installs: [] } },
  { name: "a drive below the floor updates before its brain starts", template: "1.2.149", stable: "v1.2.152", env: { ADE_MIN_VERSION: "1.2.151" }, want: { started: "1.2.152", running: "1.2.152", due: null, installs: ["1.2.152"] } },
  { name: "a failed floor update keeps the drive's build and notes the target for idle retry", template: "1.2.150", stable: "v1.2.152", env: { ADE_MIN_VERSION: "1.2.151", ...stuckInstall }, want: { started: "1.2.150", running: "1.2.150", due: "1.2.152", installs: ["1.2.152", "1.2.151"] } },
  { name: "the brain's idle ask installs the noted build", template: "1.2.150", stable: "v1.2.152", asked: "1.2.152", want: { started: "1.2.150", running: "1.2.152", due: null, installs: ["1.2.152"] } },
  { name: "an ask for an older build installs nothing", template: "1.2.152", stable: "v1.2.152", asked: "1.2.150", want: { started: "1.2.152", running: "1.2.152", due: null, installs: [] } },
  { name: "a failed idle install keeps its target for one more try", template: "1.2.150", stable: "v1.2.152", asked: "1.2.152", env: stuckInstall, want: { started: "1.2.150", running: "1.2.150", due: "1.2.152", installs: ["1.2.152"] } },
  { name: "a second failed idle install gives up until the next start", template: "1.2.150", stable: "v1.2.152", asked: "1.2.152", tried: 1, env: stuckInstall, want: { started: "1.2.150", running: "1.2.150", due: null, installs: ["1.2.152"] } },
];

describe("ade-cloud-mac update", { concurrency: true }, () => {
  for (const { name, template, home, beta, stable, env, want } of cases) {
    test(name, async () => {
      const root = setUp({ template, home });
      try {
        assert.deepEqual(await runUpdate(root, { beta, stable, env }), want);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("an update past its bound is stopped and leaves no status or partial download", async () => {
    const root = setUp({ template: "1.2.138-beta.7" });
    try {
      const result = await runUpdate(root, { beta: "v1.2.138-beta.21", env: { FAKE_STEPS: "staging:30", DAEX_UPDATE_SECONDS: "3", DAEX_UPDATE_APPLY_SECONDS: "1" } });
      assert.deepEqual(result, { rc: 1, running: "1.2.138-beta.7", installs: ["1.2.138-beta.21"] });
      assert.equal(existsSync(path.join(root, ".ade", "runtime", "update-status.json")), false);
      assert.equal(existsSync(path.join(root, ".ade", "runtime", "updates")), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a build is asked its version once, and again when its binary changes", async () => {
    const root = setUp({ template: "1.2.150", home: "1.2.152" });
    try {
      const pick = async () => {
        const { stdout } = await execFileAsync("/bin/bash", ["-c", 'set -euo pipefail; . "$HOME/drive/.daex/env.sh"; echo "$daex_running_version"'], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: root } });
        return [stdout.trim(), readFileSync(path.join(root, "version-asks"), "utf8").trim().split("\n").length];
      };
      assert.deepEqual(await pick(), ["1.2.152", 2]);
      assert.deepEqual(await pick(), ["1.2.152", 2]);
      // An update from outside this script (an agent's `daex brain update`) replaces the binary alone.
      writeFileSync(path.join(root, ".ade", "bin", "ade"), `${FAKE_ADE}# newer\n`);
      writeFileSync(path.join(root, ".ade", "bin", "version"), "1.2.153\n");
      assert.deepEqual(await pick(), ["1.2.153", 3]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  for (const { name, template, beta, stable, env, asked, tried, want } of startCases) {
    test(name, async () => {
      const root = setUp({ template });
      try {
        assert.deepEqual(await runStart(root, { beta, stable, env, asked, tried }), want);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

describe("ade-cloud-mac drive layout", () => {
  // `$HOME` as a new session finds it: the provider's links into ~/drive/.cache.
  function sessionHome() {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "daex-mac-layout-")));
    const put = (relative) => {
      mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
      writeFileSync(path.join(root, relative), "x");
    };
    const link = (target, relative) => {
      mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
      symlinkSync(path.join(root, target), path.join(root, relative));
    };
    mkdirSync(path.join(root, "drive", ".daex"), { recursive: true });
    return { root, put, link, has: (relative) => existsSync(path.join(root, relative)), isLink: (relative) => lstatSync(path.join(root, relative), { throwIfNoEntry: false })?.isSymbolicLink() === true };
  }
  const layout = async (root, env = {}) => (await execFileAsync("/bin/bash", ["-c", 'set -u; . "$1"; daex_layout "$HOME/log"; wait; echo "${npm_config_cache:-}"', "daex", path.join(drive, "layout.sh")], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, ...env } })).stdout.trim();

  test("caches a tool makes again leave the drive; build data, npx installs and a repository stay", async () => {
    const { root, put, link, has, isLink } = sessionHome();
    try {
      put("drive/.cache/npm/_cacache/x");
      put("drive/.cache/npm/_npx/server/x");
      link("drive/.cache/npm", ".npm");
      put("drive/.cache/previews/x");
      link("drive/.cache/previews", "Library/Developer/Xcode/UserData/Previews");
      put("drive/.cache/DerivedData/ROOT/App/Build/x");
      link("drive/.cache/DerivedData/ROOT", "Library/Developer/Xcode/DerivedData");
      put("drive/.cache/clone/.git/HEAD");
      put("drive/.cache/clone/logs/x");
      link("drive/.cache/clone/logs", "Library/Logs");
      put("drive/src/app/logs/x");
      link("drive/src/app/logs", "Library/Caches/Yarn");
      put("Library/Caches/pnpm/x");

      assert.equal(await layout(root, { npm_config_cache: path.join(root, "drive", ".cache", "npm") }), path.join(root, ".npm"));
      writeFileSync(path.join(root, "Library/Developer/Xcode/UserData/Previews/new"), "x");
      mkdirSync(path.join(root, ".npm/_cacache"));

      assert.deepEqual({
        npmOnDrive: has("drive/.cache/npm/_cacache"),
        npx: has(".npm/_npx/server/x"),
        previewsOnDrive: has("drive/.cache/previews"),
        buildData: has("Library/Developer/Xcode/DerivedData/App/Build/x") && isLink("Library/Developer/Xcode/DerivedData"),
        clone: has("drive/.cache/clone/logs/x") && isLink("Library/Logs"),
        repository: has("drive/src/app/logs/x") && isLink("Library/Caches/Yarn"),
        ownFolder: has("Library/Caches/pnpm/x"),
      }, { npmOnDrive: false, npx: true, previewsOnDrive: false, buildData: true, clone: true, repository: true, ownFolder: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a cache folder that is itself a link keeps what it leads to", async () => {
    const { root, put, link, has } = sessionHome();
    try {
      put("drive/work/logs/x");
      put("drive/work/npm/_cacache/x");
      link("drive/work", "drive/.cache");
      link("drive/.cache/logs", "Library/Logs");
      link("drive/.cache/npm", ".npm");

      await layout(root);

      assert.deepEqual([has("drive/work/logs/x"), has("drive/work/npm/_cacache/x")], [true, true]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a start removes the last session's dead build links, and nothing else the list names", async () => {
    const { root, put, link, has, isLink } = sessionHome();
    try {
      const dd = "drive/src/my app/.daex/cache/ios-simulator/DerivedData";
      link(".daex-scratch/build-data/gone/Build", `${dd}/Build`);
      put(".daex-scratch/build-data/live/x");
      link(".daex-scratch/build-data/live", `${dd}/Index.noindex`);
      link("drive/nowhere", `${dd}/theirs`);
      put(`${dd}/SourcePackages/x`);
      const names = ["Build", "Index.noindex", "theirs", "SourcePackages"].map((name) => path.join(root, dd, name));
      writeFileSync(path.join(root, "drive/.daex/scratch-links"), `${names.join("\n")}\n`);

      await layout(root);

      assert.deepEqual([isLink(`${dd}/Build`), isLink(`${dd}/Index.noindex`), isLink(`${dd}/theirs`), has(`${dd}/SourcePackages/x`)], [false, true, true, true]);
      assert.equal(readFileSync(path.join(root, "drive/.daex/scratch-links"), "utf8"), `${names[1]}\n`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a dead scratch link that cannot be removed stays tracked in scratch-links", async () => {
    const { root, link, isLink } = sessionHome();
    const dd = "drive/src/app/.daex/cache/ios-simulator/DerivedData";
    const ddAbs = path.join(root, dd);
    try {
      link(".daex-scratch/build-data/gone/Build", `${dd}/Build`);
      const entry = path.join(ddAbs, "Build");
      writeFileSync(path.join(root, "drive/.daex/scratch-links"), `${entry}\n`);
      chmodSync(ddAbs, 0o555);

      await layout(root);

      assert.equal(isLink(`${dd}/Build`), true);
      assert.equal(readFileSync(path.join(root, "drive/.daex/scratch-links"), "utf8"), `${entry}\n`);
    } finally {
      chmodSync(ddAbs, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// Every Mac below the floor makes its person wait for an update, so a routine release leaves the floor alone.
test("a promotion never raises the Macs' floor, and a move back clears it", () => {
  for (const channel of ["stable", "beta"]) {
    const { entries, cleared } = settingsOfMove(12, channel, "v1.2.160");
    assert.deepEqual([entries.some(([name]) => name.startsWith("mac_min_version")), cleared], [false, []]);
    // A Mac goes back from Beta to Stable only when this says which release Stable is on.
    assert.deepEqual(entries.find(([name]) => name === `mac_release_version_${channel}`), [`mac_release_version_${channel}`, "1.2.160"]);
    assert.ok(settingsOfMove(11, channel, null, { back: true }).cleared.includes(`mac_min_version_${channel}`));
  }
});
