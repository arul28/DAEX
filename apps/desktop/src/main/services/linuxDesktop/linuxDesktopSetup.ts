/**
 * The system packages a Linux lane screen needs, and installing them.
 *
 * A Linux machine running ADE's headless brain is usually a plain server: no
 * X server, no window manager, no accessibility bus, often no ffmpeg. ADE
 * does not ship any of them (an X server and a codec are not things to bundle
 * into a CLI download); the helper reports which are missing on `ping`, the
 * status names the one command that installs them, and `ade screen setup`
 * runs it when the machine allows a non-interactive sudo (most cloud VMs and
 * dev boxes) or ADE already runs as root.
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  LINUX_DESKTOP_ENCODER_REQUIREMENT,
  type LinuxDesktopSetupResult,
} from "../../../shared/types/macDesktop";
import { BRAND } from "../../../shared/brand";

/** The helper's names for what it needs, in the order they are installed. */
export const LINUX_DESKTOP_REQUIREMENTS = ["xvfb", "openbox", "dbus", "at-spi2-core", "ffmpeg"] as const;
export type LinuxDesktopRequirement = (typeof LINUX_DESKTOP_REQUIREMENTS)[number];

/** The installer's message for that state; status names the encoder and why. */
export const LINUX_DESKTOP_ENCODER_MESSAGE =
  "The installed ffmpeg has no H.264 encoder, so lane recordings cannot be encoded. Install a full ffmpeg build, or one with libopenh264; reinstalling the same package will not add it.";

/** What a package manager installs: the lane screen's requirements, and git. */
export type LinuxPackageName = LinuxDesktopRequirement | "git";

type PackageManager = {
  id: "apt" | "dnf" | "pacman" | "zypper" | "apk";
  binary: string;
  install: string[];
  packages: Record<LinuxPackageName, string>;
};

const PACKAGE_MANAGERS: PackageManager[] = [
  {
    id: "apt",
    binary: "apt-get",
    install: ["install", "-y", "--no-install-recommends"],
    packages: { xvfb: "xvfb", openbox: "openbox", dbus: "dbus", "at-spi2-core": "at-spi2-core", ffmpeg: "ffmpeg", git: "git" },
  },
  {
    id: "dnf",
    binary: "dnf",
    install: ["install", "-y"],
    // Fedora's ffmpeg-free encodes H.264 through Cisco's OpenH264.
    packages: { xvfb: "xorg-x11-server-Xvfb", openbox: "openbox", dbus: "dbus-daemon", "at-spi2-core": "at-spi2-core", ffmpeg: "ffmpeg-free", git: "git" },
  },
  {
    id: "pacman",
    binary: "pacman",
    install: ["-S", "--noconfirm", "--needed"],
    packages: { xvfb: "xorg-server-xvfb", openbox: "openbox", dbus: "dbus", "at-spi2-core": "at-spi2-core", ffmpeg: "ffmpeg", git: "git" },
  },
  {
    id: "zypper",
    binary: "zypper",
    install: ["--non-interactive", "install"],
    packages: { xvfb: "xorg-x11-server-Xvfb", openbox: "openbox", dbus: "dbus-1", "at-spi2-core": "at-spi2-core", ffmpeg: "ffmpeg", git: "git" },
  },
  {
    id: "apk",
    binary: "apk",
    install: ["add"],
    packages: { xvfb: "xvfb", openbox: "openbox", dbus: "dbus", "at-spi2-core": "at-spi2-core", ffmpeg: "ffmpeg", git: "git" },
  },
];

function onPath(binary: string): string | null {
  for (const dir of (process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin").split(":")) {
    if (!dir) continue;
    const candidate = path.join(dir, binary);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not here.
    }
  }
  return null;
}

function packageManager(): PackageManager | null {
  return PACKAGE_MANAGERS.find((pm) => onPath(pm.binary)) ?? null;
}

/** The package manager setup would use, for reports; null when none is found. */
export function linuxPackageManagerId(): PackageManager["id"] | null {
  return packageManager()?.id ?? null;
}

const isRoot = (): boolean => typeof process.getuid === "function" && process.getuid() === 0;

function isExecutable(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The browsers the lane screen's "browser" opens, as the helper looks for them
 * (`BROWSERS` in the Linux driver's launch.rs). `/snap/bin` is checked by
 * itself: a brain started by systemd often has no `/snap/bin` on its PATH.
 */
const LINUX_BROWSER_BINARIES = [
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
  "microsoft-edge",
  "microsoft-edge-stable",
  "brave-browser",
  "firefox",
] as const;

/** True when no browser the lane screen can open is installed. */
export function linuxBrowserMissing(): boolean {
  return !LINUX_BROWSER_BINARIES.some((name) => onPath(name) || isExecutable(path.join("/snap/bin", name)));
}

/**
 * The requirements this machine is missing, read from the machine itself. The
 * helper's `ping` is the source of truth once it runs; this is for callers
 * with no helper yet (`daex setup` right after the install).
 */
export function linuxDesktopMissingRequirements(): LinuxDesktopRequirement[] {
  const atspiLaunchers = [
    "/usr/libexec/at-spi-bus-launcher",
    "/usr/lib/at-spi2-core/at-spi-bus-launcher",
    "/usr/lib/at-spi2/at-spi-bus-launcher",
    "/usr/lib/x86_64-linux-gnu/at-spi2-core/at-spi-bus-launcher",
    "/usr/lib/aarch64-linux-gnu/at-spi2-core/at-spi-bus-launcher",
    "/usr/lib64/at-spi2-core/at-spi-bus-launcher",
    "/usr/libexec/at-spi2/at-spi-bus-launcher",
    "/usr/lib/at-spi-bus-launcher",
  ];
  const present: Record<LinuxDesktopRequirement, boolean> = {
    xvfb: onPath("Xvfb") !== null,
    openbox: onPath("openbox") !== null,
    dbus: onPath("dbus-daemon") !== null,
    "at-spi2-core": atspiLaunchers.some(isExecutable),
    ffmpeg: onPath("ffmpeg") !== null,
  };
  return LINUX_DESKTOP_REQUIREMENTS.filter((req) => !present[req]);
}

/**
 * Whether this machine's ffmpeg has an H.264 encoder (libx264 or
 * libopenh264), the same probe the Linux helper makes before it streams.
 * Null when ffmpeg is missing or does not answer.
 */
export function linuxFfmpegHasH264(): boolean | null {
  const ffmpeg = onPath("ffmpeg");
  if (!ffmpeg) return null;
  const probe = spawnSync(ffmpeg, ["-hide_banner", "-encoders"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
  if (probe.status !== 0 || typeof probe.stdout !== "string") return null;
  return /\blib(x264|openh264)\b/.test(probe.stdout);
}

function isUbuntu(): boolean {
  try {
    const release = fs.readFileSync("/etc/os-release", "utf8");
    return /^ID(_LIKE)?=.*\bubuntu\b/m.test(release);
  } catch {
    return false;
  }
}

/**
 * The command that installs Chromium. Ubuntu ships it only as a snap (its
 * `chromium-browser` package is a stub that installs the snap), so Ubuntu asks
 * snap directly; every other supported distribution has a `chromium` package.
 */
function browserInstall(manager: PackageManager): [string, ...string[]] {
  if (manager.id === "apt" && isUbuntu() && onPath("snap")) return ["snap", "install", "chromium"];
  return [manager.binary, ...manager.install, "chromium"];
}

/**
 * The one description of an install: the argvs, whether this process may run
 * them, and the sentence that names them.
 *
 * Built once, then rendered twice: `argvs` is what ADE executes
 * (non-interactive `sudo -n`, so a blocked password fails instead of hanging a
 * brain with no terminal), and `command` is what a person copies into their
 * own shell (`sudo`, no `-n`, so their terminal can prompt). The two must not
 * be swapped: `-n` makes the copyable line fail on exactly the machine that
 * needs it.
 */
type LinuxDesktopInstallPlan = {
  /** The missing requirements a package manager can install. */
  wanted: LinuxDesktopRequirement[];
  /** True when the plan also installs a browser. */
  browser: boolean;
  /** The exact commands ADE runs, in order (packages, then the browser). */
  argvs: Array<[string, ...string[]]>;
  /** The manager that would run the install, or null when none was found. */
  manager: PackageManager | null;
  /** True when only the user can run it (no package manager, or no sudo). */
  needsUser: boolean;
  /** What a person at a terminal would type for `argvs`, or the instruction when no manager exists. */
  command: string | null;
};

/** `argv` as this process runs it: as is for root, else behind `sudo` (`-n` when nobody can answer a prompt). */
function asThisUser(argv: [string, ...string[]], interactive: boolean): [string, ...string[]] {
  if (isRoot()) return argv;
  return interactive ? ["sudo", ...argv] : ["sudo", "-n", ...argv];
}

/**
 * The copyable form. It names `sudo` whenever this is not root, even when
 * ADE's own PATH has none: the brain's PATH is not the user's shell, and it is
 * their shell that will run this. Never `-n` here.
 */
function userCommand(installs: ReadonlyArray<[string, ...string[]]>): string {
  return installs.map((install) => asThisUser(install, true).join(" ")).join(" && ");
}

function linuxDesktopInstallPlan(missing: readonly string[], browserMissing: boolean): LinuxDesktopInstallPlan {
  const wanted = LINUX_DESKTOP_REQUIREMENTS.filter((req) => missing.includes(req));
  const browser = browserMissing;
  if (!wanted.length && !browser) {
    return { wanted, browser, argvs: [], manager: null, needsUser: false, command: null };
  }
  const manager = packageManager();
  if (!manager) {
    const names = [...wanted, ...(browser ? ["chromium"] : [])];
    return {
      wanted,
      browser,
      argvs: [],
      manager: null,
      needsUser: true,
      command: `Install these packages with your distribution's package manager: ${names.join(", ")}`,
    };
  }
  const installs: Array<[string, ...string[]]> = [];
  if (wanted.length) installs.push([manager.binary, ...manager.install, ...wanted.map((req) => manager.packages[req])]);
  if (browser) installs.push(browserInstall(manager));
  const command = userCommand(installs);
  const needsUser = !isRoot() && !onPath("sudo");
  return { wanted, browser, argvs: installs.map((install) => asThisUser(install, false)), manager, needsUser, command };
}

/**
 * The one shell command a person runs to install what is missing (a browser
 * included when the machine has none), or null when nothing is.
 *
 * This is the copyable form (`sudo`, no `-n`), never the argv ADE executes.
 * `browserMissing` is the caller's own check when it has one (the status
 * computes it once per helper report); otherwise it is read here.
 */
export function linuxDesktopInstallCommand(missing: readonly string[], browserMissing: boolean = linuxBrowserMissing()): string | null {
  return linuxDesktopInstallPlan(missing, browserMissing).command;
}

const INSTALL_TIMEOUT_MS = 10 * 60_000;

/**
 * Runs `argvs` in order (after `apt-get update` on apt), stopping at the first
 * failure. `DEBIAN_FRONTEND=noninteractive` keeps apt from asking questions.
 * Never prompts (`sudo -n`): a caller with a terminal asks for the sudo
 * password once beforehand (`sudo -v`). Output is kept (the last 4000
 * characters) for the answer.
 */
async function runInstalls(
  manager: PackageManager,
  argvs: ReadonlyArray<[string, ...string[]]>,
): Promise<{ code: number; output: string }> {
  const env = { ...process.env, DEBIAN_FRONTEND: "noninteractive" };
  let output = "";
  const run = (cmd: readonly [string, ...string[]]): Promise<number> => new Promise((resolve) => {
    const [binary, ...rest] = cmd;
    const child = spawn(binary, rest, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const timer = setTimeout(() => child.kill("SIGTERM"), INSTALL_TIMEOUT_MS);
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-4000);
    };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    child.on("error", (error) => {
      output += `\n${error.message}`;
      clearTimeout(timer);
      resolve(127);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
  });
  if (manager.id === "apt") await run(asThisUser(["apt-get", "update"], false));
  let code = 0;
  for (const argv of argvs) {
    code = await run(argv);
    if (code !== 0) break;
  }
  return { code, output };
}

const SUDO_NEEDS_PASSWORD = /a password is required|a terminal is required/i;

/** What {@link installLinuxPackages} answers. */
export type LinuxPackageInstallResult = {
  ok: boolean;
  /** The copyable install command, or null when no package manager was found. */
  command: string | null;
  /** True when only a person can finish it (no manager, no sudo, or sudo wants a password). */
  needsUser: boolean;
  message: string;
};

/**
 * Installs system packages by name (`git`, or a lane screen requirement) with
 * this machine's package manager: as root directly, otherwise through sudo.
 * Always `sudo -n`, so a password requirement fails instead of waiting: a
 * caller with a terminal asks for the password once first (`primeSudo` in
 * apps/ade-cli/src/commands/setupSudo.ts).
 */
export async function installLinuxPackages(
  names: readonly LinuxPackageName[],
): Promise<LinuxPackageInstallResult> {
  const manager = packageManager();
  if (!manager) {
    return {
      ok: false,
      command: null,
      needsUser: true,
      message: `No supported package manager was found. Install with your distribution's package manager: ${names.join(", ")}`,
    };
  }
  const install: [string, ...string[]] = [manager.binary, ...manager.install, ...names.map((name) => manager.packages[name])];
  const command = userCommand([install]);
  if (!isRoot() && !onPath("sudo")) {
    return { ok: false, command, needsUser: true, message: `Not root, and sudo is not on ${BRAND.NAME}'s PATH. Run as root, or in your shell: ${command}` };
  }
  const { code, output } = await runInstalls(manager, [asThisUser(install, false)]);
  if (code === 0) return { ok: true, command, needsUser: false, message: `Installed ${names.join(", ")}.` };
  const needsPassword = SUDO_NEEDS_PASSWORD.test(output);
  return {
    ok: false,
    command,
    needsUser: needsPassword,
    message: needsPassword
      ? `sudo needs a password on this machine. Run: ${command}`
      : `The install failed (exit ${code})${output.trim() ? `: ${output.trim().split("\n").slice(-3).join(" ")}` : ""}`,
  };
}

/**
 * Installs the missing packages, and Chromium when the machine has no browser
 * (a lane screen with no browser cannot open a page). Never prompts: with no
 * root and no passwordless sudo it answers with the command for the user to
 * run.
 */
export async function installLinuxDesktopPackages(missing: readonly string[]): Promise<LinuxDesktopSetupResult> {
  const plan = linuxDesktopInstallPlan(missing, linuxBrowserMissing());
  const encoderProblem = missing.includes(LINUX_DESKTOP_ENCODER_REQUIREMENT);
  if (!plan.wanted.length && !plan.browser) {
    if (encoderProblem) {
      return { installed: false, alreadyInstalled: false, command: null, needsUser: true, message: LINUX_DESKTOP_ENCODER_MESSAGE };
    }
    return { installed: true, alreadyInstalled: true, command: null, needsUser: false, message: "Everything a Linux lane screen needs is installed." };
  }
  const manager = plan.manager;
  if (!manager || !plan.argvs.length) {
    return { installed: false, alreadyInstalled: false, command: plan.command, needsUser: true, message: `No supported package manager was found. ${plan.command ?? ""}` };
  }
  if (plan.needsUser) {
    return {
      installed: false,
      alreadyInstalled: false,
      command: plan.command,
      needsUser: true,
      message: `${BRAND.NAME} cannot run the install itself here (not root, and sudo is not on ${BRAND.NAME}'s own PATH). Run as root, or in your shell: ${plan.command}`,
    };
  }
  const { code, output } = await runInstalls(manager, plan.argvs);
  if (code === 0) {
    const names = [...plan.wanted, ...(plan.browser ? ["Chromium"] : [])];
    // The encoder is not a package this can install: the screen still
    // cannot stream, so setup is not done, and the person is told why.
    if (encoderProblem) {
      return {
        installed: false,
        alreadyInstalled: false,
        command: null,
        needsUser: true,
        message: `Installed ${names.join(", ")}. ${LINUX_DESKTOP_ENCODER_MESSAGE}`,
      };
    }
    return {
      installed: true,
      alreadyInstalled: false,
      command: plan.command,
      needsUser: false,
      message: `Installed ${names.join(", ")}.`,
    };
  }
  const needsPassword = SUDO_NEEDS_PASSWORD.test(output);
  return {
    installed: false,
    alreadyInstalled: false,
    command: plan.command,
    needsUser: needsPassword,
    message: needsPassword
      ? `sudo needs a password on this machine, so ${BRAND.NAME} cannot install the packages itself. Run on that machine: ${plan.command}`
      : `The install failed (exit ${code}): ${output.trim().split("\n").slice(-3).join(" ")}`,
  };
}
