import type * as ChildProcess from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";

// Linux bootstrap exercises these scripts in a disposable home.
const linuxRuntimeStub = (version: string) => `#!/bin/sh
test "$1" = --version || exit 1
if test -e /proc/$$/fd/9; then echo leaked > "$HOME/leaked"; fi
if test "$ADE_VERIFY_RUNTIME_DEPS" = 1 && ! test -f "$ADE_RUNTIME_ROOT/node_modules/ready"; then exit 78; fi
echo ade ${version}
`;

const interruptPromotion = `#!/bin/sh
/bin/mv "$@" || exit 1
if test "$3" = bin/ade.sha256; then touch "$HOME/offline"; kill -9 "$PPID"; fi
`;

export const renumberDevice = `#!/bin/sh
case "$2" in
  %d|%d:%i) /usr/bin/stat "$@" | sed 's/^[0-9]/99&/' ;;
  *) exec /usr/bin/stat "$@" ;;
esac
`;

export async function linuxFixture(version: string) {
  const { execFileSync, spawnSync } = await vi.importActual<typeof ChildProcess>("node:child_process");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ssh-"));
  const execute = (command: string) => {
    if (fs.existsSync(path.join(home, "offline"))) throw new Error("disconnected");
    const lease = 'if test -d "$HOME/leased"; then exec 7<"$HOME/leased"; flock -n 7 || exit 1; fi; ';
    const limit = 'if test -d "$HOME/limited"; then PATH="$HOME/limited"; fi; ';
    const { stdout, stderr, status } = spawnSync("/bin/sh", ["-c", lease + limit + command], {
      cwd: home, env: { HOME: home, PATH: home + ":/usr/bin:/bin" }, encoding: "utf8",
    });
    return { stdout, stderr, code: status };
  };
  const binary = path.join(home, ".ade/bin/ade");
  const runtime = path.join(home, ".ade/runtime/linux-x64");
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, "previous"), "keep");
  const script = linuxRuntimeStub(version);
  fs.writeFileSync(binary, script, { mode: 0o755 });
  fs.writeFileSync(binary + ".sha256", "original");
  const pack = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "ade-linux-x64"), script + "# replacement\n");
    fs.mkdirSync(path.join(home, "node_modules"), { recursive: true });
    execFileSync("tar", ["-czf", path.join(dir, "ade-linux-x64.native.tar.gz"), "-C", home, "node_modules"]);
  };
  function prepare(mode: string) {
    fs.mkdirSync(path.join(home, "node_modules"));
    fs.writeFileSync(path.join(home, "node_modules/ready"), "ok");
    pack(path.join(home, "runtime"));
    if (mode === "interrupt-marker") {
      fs.writeFileSync(path.join(home, "mv"), interruptPromotion, { mode: 0o755 });
    } else if (mode === "interrupt") {
      fs.writeFileSync(path.join(home, "mv"), interruptPromotion.replace("bin/ade.sha256", "bin/ade"), { mode: 0o755 });
    } else if (mode !== "pair") {
      fs.copyFileSync(binary, path.join(home, "runtime/ade-linux-x64"));
      // Change bytes without changing size or version just before promotion.
      if (mode === "race") fs.writeFileSync(path.join(home, "flock"), `#!/bin/sh
if test -f "$HOME"/.ade/.runtime-upload-*/runtime/linux-x64/.ade-version; then
  sed -i 's/echo ade/echo ADE/' "$HOME/.ade/bin/ade"
fi
exec /usr/bin/flock "$@"
`, { mode: 0o755 });
    }
  }

  function replace(kind: string) {
    fs.unlinkSync(path.join(home, "mv"));
    fs.unlinkSync(path.join(home, "offline"));
    fs.renameSync(path.join(home, "runtime"), path.join(home, "offline-assets"));
    fs.renameSync(binary, binary + ".interrupted");
    const foreign = (kind === "ignored" ? script.replace("exit 78", "true") : script) + "# foreign\n";
    fs.writeFileSync(binary, foreign, { mode: 0o755 });
    if (kind === "binary") return;
    fs.renameSync(runtime, runtime + ".interrupted");
    fs.mkdirSync(runtime);
    fs.renameSync(path.join(home, "node_modules"), path.join(runtime, "node_modules"));
    fs.writeFileSync(path.join(runtime, "manifest.json"), '{"target": "linux-x64"}');
    if (kind === "desktop" || kind === "checksum") {
      fs.writeFileSync(path.join(runtime, ".ade-version"), version);
      fs.writeFileSync(binary + ".version", version);
      fs.writeFileSync(binary + ".sha256", kind === "checksum" ? "wrong" : crypto.createHash("sha256").update(foreign).digest("hex"));
    } else if (kind === "changed") {
      fs.writeFileSync(binary + ".next", foreign, { mode: 0o755 });
      fs.writeFileSync(binary, foreign.replace("exit 78", 'mv "$0.next" "$0"; exit 78'));
    }
  }
  function standaloneRace(point: string) {
    prepare("deps");
    const replacement = path.join(home, "standalone");
    fs.mkdirSync(path.join(replacement, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(replacement, "node_modules/ready"), "standalone");
    fs.writeFileSync(path.join(replacement, "manifest.json"), '{"target": "linux-x64"}');
    fs.writeFileSync(path.join(home, "next"), script + "# standalone\n", { mode: 0o755 });
    // install-runtime.sh moves the tree before the executable, ignoring flock.
    fs.writeFileSync(path.join(home, "mv"), `#!/bin/sh
set -e
point=${point}
root=runtime/linux-x64
tx=.runtime-promote-v1
install_pair() {
  if test -d "$root"; then /bin/mv -T "$root" "$HOME/displaced"; fi
  /bin/mv -T "$HOME/standalone" "$root"
  if test "$point" != tree; then /bin/mv -T "$HOME/next" bin/ade; fi
}
interrupt() { touch "$HOME/offline"; kill -9 "$PPID"; }
case "$point:$3" in
  before:$tx/old/$root|tree:$tx/old/$root|interrupted:$tx/old/$root|rollback:$tx/returning) install_pair ;;
esac
/bin/mv "$@"
case "$point:$2:$3" in
  between:$root:$tx/old/$root|after:$tx/$root:$root) install_pair ;;
  interrupted:$tx/$root:$root|rollback:$tx/$root:$root|interrupted:$root:$tx/returning|rollback:$root:$tx/returning) interrupt ;;
esac
`, { mode: 0o755 });
    return () => fs.unlinkSync(path.join(home, "offline"));
  }

  function cachedRelease() {
    const cacheRoot = path.join(home, "cache");
    pack(path.join(cacheRoot, "v" + version, "linux-x64"));
    fs.writeFileSync(path.join(home, "node_modules/ready"), "ok");
    const release = path.join(home, "release");
    pack(release);
    const sums = fs.readdirSync(release).map((name) =>
      crypto.createHash("sha256").update(fs.readFileSync(path.join(release, name))).digest("hex") + "  " + name,
    ).join("\n");
    const downloadFile = vi.fn(async (url: string, dest: string) => {
      if (url.endsWith("/SHA256SUMS")) fs.writeFileSync(dest, sums);
      else fs.copyFileSync(path.join(release, path.basename(url)), dest);
    });
    return { cacheRoot, downloadFile };
  }
  function alternate(mode: string) {
    if (mode !== "unbundled") pack(path.join(home, "runtime"));
    if (mode !== "rejected") {
      fs.mkdirSync(path.join(home, ".ade/.runtime-promote"));
      fs.mkdirSync(path.join(home, "agent-skills"));
      fs.writeFileSync(path.join(home, "agent-skills/check"), "unused");
    }
    fs.mkdirSync(path.join(home, ".ade-alpha/bin"), { recursive: true });
    fs.writeFileSync(path.join(home, ".ade-alpha/bin/ade"), script, { mode: 0o755 });
  }
  function copy(local: string, remote: string, _options: unknown, done: () => void) {
    fs.copyFileSync(local, remote);
    done();
  }
  return { home, binary, runtime, script, pack, execute, prepare, replace, standaloneRace, cachedRelease, alternate, copy };
}

export function createLinuxLeases(home: string) {
  const stage = path.join(home, ".ade/.runtime-upload-23-1700000000000-abcd1234.tmp");
  const unknown = stage.replace("abcd1234", "abcd1235");
  fs.mkdirSync(stage);
  fs.mkdirSync(unknown);
  fs.writeFileSync(path.join(stage, ".daex-upload"), path.basename(stage));
  const active = stage.replace("abcd1234", "abcd1236");
  fs.mkdirSync(active);
  fs.writeFileSync(path.join(active, ".daex-upload"), path.basename(active));
  fs.symlinkSync(active, path.join(home, "leased"));
  for (const dir of [stage, unknown, active]) fs.utimesSync(dir, 1, 1);
  const connected = stage.replace("abcd1234", "abcd1237");
  const transferring = stage.replace("abcd1234", "abcd1238");
  for (const dir of [connected, transferring]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, ".daex-upload"), path.basename(dir));
  }
  const lease = path.join(connected, ".lease");
  fs.writeFileSync(lease, `${process.pid} ${fs.statSync("/proc/" + process.pid).ino}\n`);
  fs.mkdirSync(path.join(transferring, "bin"));
  fs.writeFileSync(path.join(transferring, "bin/ade.tmp"), "chunk");
  for (const dir of [connected, lease, transferring, path.join(transferring, "bin")]) fs.utimesSync(dir, 1, 1);
  const empty = stage.replace("abcd1234", "abcd1239");
  const recent = stage.replace("abcd1234", "abcd123a");
  const unsafe = stage.replace("abcd1234", "abcd123b");
  for (const dir of [empty, recent, unsafe]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, ".daex-upload"), path.basename(dir));
    const record = path.join(dir, ".lease");
    if (dir === unsafe) fs.symlinkSync(lease, record);
    else fs.writeFileSync(record, "");
    if (dir !== recent) fs.lutimesSync(record, 1, 1);
    fs.utimesSync(dir, 1, 1);
  }
  return { removed: [stage, empty], kept: [unknown, active, connected, transferring, recent, unsafe] };
}
