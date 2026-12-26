import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  assertPosixSocketPathWithinLimit,
  canonicalWindowsPath,
  isChannelRuntimePipeName,
  isMachineAdeHome,
  isMachineEndpointName,
  isSyncCapableAdeHome,
  posixUnixSocketMaxBytes,
  resolveMachineAdeLayout,
  resolveMachineEndpointNames,
  resolveReachableMachineRuntimeSocketPath,
} from "./machineLayout";
import { isSameServeSocketPath } from "../../serviceManager/common";
import { forgetResolvedAdeDirs } from "../../../../desktop/src/shared/adeDirNames";

describe("isChannelRuntimePipeName", () => {
  it.each([
    ["machine pipe", "\\\\.\\pipe\\ade-runtime-stable-0123456789abcdef", "win32", true],
    ["isolated desktop brain", "\\\\.\\pipe\\ade-runtime-stable-0123456789abcdef-1.2.3-42", "win32", false],
    ["other channel", "\\\\.\\pipe\\ade-runtime-beta-0123456789abcdef", "win32", false],
    ["non-Windows", "\\\\.\\pipe\\ade-runtime-stable-0123456789abcdef", "linux", false],
  ] as const)("recognizes %s", (_label, name, platform, expected) => {
    expect(isChannelRuntimePipeName(name, {}, platform)).toBe(expected);
  });
});

describe("isMachineAdeHome", () => {
  it("accepts only the default machine state root", () => {
    const machineHome = path.join(os.homedir(), ".ade");
    expect(isMachineAdeHome(machineHome, machineHome)).toBe(true);
    expect(isMachineAdeHome(path.join(os.tmpdir(), "ade-isolated-home"), machineHome)).toBe(false);
  });
});

describe("isSyncCapableAdeHome", () => {
  // Alpha must keep phone sync: it is how a branch build is tested end to end.
  // Any other home, and a channel brain in someone else's home, must not. The
  // removed Beta package channel's home is no longer a sync home.
  it.each([
    ["the default home", ".ade", {}, true],
    ["Alpha in its own home", ".ade-alpha", { ADE_PACKAGE_CHANNEL: "alpha" }, true],
    ["the removed Beta channel in its old home", ".ade-beta", { ADE_PACKAGE_CHANNEL: "beta" }, false],
    ["Alpha's home without the channel", ".ade-alpha", {}, false],
    ["Alpha pointed at Beta's home", ".ade-beta", { ADE_PACKAGE_CHANNEL: "alpha" }, false],
    ["a scratch home", ".ade-scratch", { ADE_PACKAGE_CHANNEL: "alpha" }, false],
  ])("%s", (_label, home, env, expected) => {
    expect(isSyncCapableAdeHome(path.join(os.homedir(), home), env)).toBe(expected);
  });
});

describe("resolveMachineAdeLayout", () => {
  const arulEnv = {
    USERDOMAIN: "ADEBOX",
    USERNAME: "arul",
    USERPROFILE: "C:\\Users\\arul",
  };

  it("derives stable Windows pipe names from the canonical ADE home and user identity", () => {
    const first = resolveMachineAdeLayout(
      { ...arulEnv, ADE_HOME: "C:\\Users\\arul\\.ade" },
      "win32",
    );
    const equivalent = resolveMachineAdeLayout(
      { ...arulEnv, ADE_HOME: "C:/Users/arul/.ade" },
      "win32",
    );

    expect(first.socketPath).toMatch(/^\\\\\.\\pipe\\ade-runtime-stable-[a-f0-9]{16}$/);
    expect(equivalent.socketPath).toBe(first.socketPath);
    expect(first.desktopBridgeSocketPath).toMatch(
      /^\\\\\.\\pipe\\ade-desktop-bridge-stable-[a-f0-9]{16}$/,
    );
    expect(equivalent.desktopBridgeSocketPath).toBe(first.desktopBridgeSocketPath);
  });

  it("uses distinct Windows runtime pipes for release channels, and Stable's for a leftover beta value", () => {
    const alpha = resolveMachineAdeLayout(
      {
        ...arulEnv,
        ADE_HOME: "C:\\Users\\arul\\.ade-alpha",
        ADE_PACKAGE_CHANNEL: "alpha",
      },
      "win32",
    );
    const stable = resolveMachineAdeLayout(
      { ...arulEnv, ADE_HOME: "C:\\Users\\arul\\.ade" },
      "win32",
    );
    // Beta is a track of the normal install: a brain started with a leftover
    // ADE_PACKAGE_CHANNEL=beta must listen where every Stable client looks.
    const leftoverBeta = resolveMachineAdeLayout(
      { ...arulEnv, ADE_HOME: "C:\\Users\\arul\\.ade", ADE_PACKAGE_CHANNEL: "beta" },
      "win32",
    );

    expect(alpha.socketPath).not.toBe(stable.socketPath);
    expect(alpha.socketPath).toContain("ade-runtime-alpha-");
    expect(leftoverBeta.socketPath).toBe(stable.socketPath);
    expect(leftoverBeta.desktopBridgeSocketPath).toBe(stable.desktopBridgeSocketPath);
  });

  // On a Windows host the user is read from the process token, which one
  // process cannot vary; off Windows the env's profile stands for it.
  it.skipIf(process.platform === "win32")("isolates Windows runtime and desktop-bridge pipes for different users", () => {
    const arul = resolveMachineAdeLayout(
      { ...arulEnv, ADE_HOME: "D:\\Shared\\ADE" },
      "win32",
    );
    const other = resolveMachineAdeLayout(
      {
        USERDOMAIN: "ADEBOX",
        USERNAME: "other",
        USERPROFILE: "C:\\Users\\other",
        ADE_HOME: "D:\\Shared\\ADE",
      },
      "win32",
    );

    expect(arul.socketPath).not.toBe(other.socketPath);
    expect(arul.desktopBridgeSocketPath).not.toBe(other.desktopBridgeSocketPath);
  });

  // One account reaches one brain however it logged in. The env differs per
  // logon (OpenSSH says WORKGROUP where the desktop says the machine name), so
  // none of it may move the name. Each row is one session of the same user.
  it.each([
    ["an OpenSSH session", { USERDOMAIN: "WORKGROUP" }],
    ["a session without a domain", { USERDOMAIN: "" }],
    ["a SID hint in the env", { ADE_WINDOWS_USER_SID: "S-1-5-21-1000" }],
    ["a different account label", { USERDOMAIN: "NEWDOMAIN", USERNAME: "ARUL" }],
  ])("keeps one Windows pipe name for %s", (_label, sessionEnv) => {
    const desktop = resolveMachineAdeLayout({ ...arulEnv, ADE_HOME: "C:\\Users\\arul\\.ade" }, "win32");
    const session = resolveMachineAdeLayout(
      { ...arulEnv, ...sessionEnv, ADE_HOME: "C:\\Users\\arul\\.ade" },
      "win32",
    );
    expect(session.socketPath).toBe(desktop.socketPath);
    expect(session.desktopBridgeSocketPath).toBe(desktop.desktopBridgeSocketPath);
  });

  it("still names the pipes ADE up to v1.2.125 listened on, from any session", () => {
    // Measured on a Windows PC on 2026-10-28: the brain started at the desktop
    // (USERDOMAIN=ARUL) listened on ...23b8c33b935af5fb, and an SSH session
    // (USERDOMAIN=WORKGROUP) computed ...ac69688075680682. A newer ade must
    // find either, and a newer brain must answer on both.
    const sshEnv = {
      ADE_HOME: "C:\\Users\\arul2\\.ade",
      USERDOMAIN: "WORKGROUP",
      USERNAME: "arul2",
      COMPUTERNAME: "ARUL",
      USERPROFILE: "C:\\Users\\arul2",
    };
    const names = resolveMachineEndpointNames(sshEnv, "win32");
    expect(names.runtime[0]).toBe(resolveMachineAdeLayout(sshEnv, "win32").socketPath);
    expect(names.runtime).toEqual(expect.arrayContaining([
      "\\\\.\\pipe\\ade-runtime-stable-23b8c33b935af5fb",
      "\\\\.\\pipe\\ade-runtime-stable-ac69688075680682",
    ]));
    expect(names.desktopBridge).toEqual(expect.arrayContaining([
      "\\\\.\\pipe\\ade-desktop-bridge-stable-23b8c33b935af5fb",
      "\\\\.\\pipe\\ade-desktop-bridge-stable-ac69688075680682",
    ]));
  });

  it.runIf(process.platform === "win32")(
    "canonicalizes existing Windows ancestor casing before ADE_HOME is created",
    () => {
      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-machine-layout-case-"));
      const mixedCaseParent = path.join(tempRoot, "MiXeD-Parent");
      fs.mkdirSync(mixedCaseParent);
      const canonicalHome = path.join(mixedCaseParent, "Missing-ADE-Home");
      const alternateHome = path.join(
        tempRoot,
        "mixed-parent",
        "Missing-ADE-Home",
      );
      try {
        const canonical = resolveMachineAdeLayout(
          { ...arulEnv, ADE_HOME: canonicalHome },
          "win32",
        );
        const alternate = resolveMachineAdeLayout(
          { ...arulEnv, ADE_HOME: alternateHome },
          "win32",
        );

        expect(alternate.socketPath).toBe(canonical.socketPath);
        expect(alternate.desktopBridgeSocketPath).toBe(canonical.desktopBridgeSocketPath);
      } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    },
  );

  it("derives the desktop-bridge socket from the ADE home", () => {
    const stable = resolveMachineAdeLayout(
      { ADE_HOME: "/Users/arul/.ade" },
      "darwin",
    );
    const alpha = resolveMachineAdeLayout(
      { ADE_HOME: "/Users/arul/.ade-alpha" },
      "darwin",
    );
    expect(stable.desktopBridgeSocketPath).toBe(
      path.join(path.resolve("/Users/arul/.ade"), "sock", "desktop-bridge.sock"),
    );
    expect(alpha.desktopBridgeSocketPath).toBe(
      path.join(path.resolve("/Users/arul/.ade-alpha"), "sock", "desktop-bridge.sock"),
    );
  });

  it.runIf(process.platform === "win32")(
    "keeps the Windows pipe identity stable across the creation of ADE_HOME",
    () => {
      // `canonicalWindowsPath` re-joins the components that do not exist yet.
      // Joining them verbatim meant `.ADE` hashed one way before the directory
      // existed and as the on-disk `.ade` after, so a brain started in that
      // window listened on a pipe every later CLI computed differently: an
      // orphaned, unreachable runtime.
      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pipe-casing-"));
      const adeHome = path.join(tempRoot, ".ADE");
      try {
        const beforeCreation = resolveMachineAdeLayout(
          { ...arulEnv, ADE_HOME: adeHome },
          "win32",
        ).socketPath;
        fs.mkdirSync(adeHome, { recursive: true });
        const afterCreation = resolveMachineAdeLayout(
          { ...arulEnv, ADE_HOME: adeHome },
          "win32",
        ).socketPath;
        expect(afterCreation).toBe(beforeCreation);
      } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    },
  );

  it("uses distinct Windows desktop-bridge pipes for channel ADE homes", () => {
    const stable = resolveMachineAdeLayout(
      { ...arulEnv, ADE_HOME: "C:\\Users\\arul\\.ade" },
      "win32",
    );
    const alpha = resolveMachineAdeLayout(
      {
        ...arulEnv,
        ADE_HOME: "C:\\Users\\arul\\.ade-alpha",
        ADE_PACKAGE_CHANNEL: "alpha",
      },
      "win32",
    );
    expect(stable.desktopBridgeSocketPath).not.toBe(alpha.desktopBridgeSocketPath);
    expect(stable.desktopBridgeSocketPath).toContain("ade-desktop-bridge-stable-");
    expect(alpha.desktopBridgeSocketPath).toContain("ade-desktop-bridge-alpha-");
  });

  it.skipIf(process.platform === "win32")(
    "matches a symlinked legacy .ade home socket to the migrated .daex machine endpoint",
    () => {
      // Migrated Linux cloud containers link ~/.ade -> .daex while the
      // entrypoint still starts `ade serve --socket ~/.ade/sock/ade.sock`.
      // Endpoint checks must agree both before and after the socket file exists
      // so keep-awake, heartbeat, and entrypoint-supervisor guards stay active.
      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-symlink-sock-"));
      try {
        const daexHome = path.join(tempRoot, ".daex");
        const adeLink = path.join(tempRoot, ".ade");
        fs.mkdirSync(path.join(daexHome, "sock"), { recursive: true });
        fs.symlinkSync(".daex", adeLink);
        const daexSocket = path.join(daexHome, "sock", "ade.sock");
        const legacySocket = path.join(adeLink, "sock", "ade.sock");
        const otherSocket = path.join(daexHome, "sock", "other.sock");

        expect(isMachineEndpointName(legacySocket, [daexSocket])).toBe(true);
        expect(isSameServeSocketPath(legacySocket, daexSocket)).toBe(true);
        expect(isMachineEndpointName(otherSocket, [daexSocket])).toBe(false);

        fs.writeFileSync(daexSocket, "");
        expect(isMachineEndpointName(legacySocket, [daexSocket])).toBe(true);
        expect(isSameServeSocketPath(legacySocket, daexSocket)).toBe(true);
      } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    },
  );
});

describe("the machine home after a failed .ade → .daex move", () => {
  // A brain whose move failed (Windows: a file open inside) kept `~/.ade` real
  // with the project list, and something then made a real `~/.daex` beside it.
  // A service started with `ADE_HOME=~/.ade` (as definitions written before the
  // move say) read the near-empty `.daex`: no projects, every one refused.
  function withHome(run: (home: string) => void): void {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-home-pick-"));
    // A worker thread's `process.env` never reaches `os.homedir()`.
    const homedir = vi.spyOn(os, "homedir").mockReturnValue(home);
    forgetResolvedAdeDirs();
    try {
      run(home);
    } finally {
      homedir.mockRestore();
      forgetResolvedAdeDirs();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  it("keeps the .ade that holds the project list, explicit or default, and follows a home that did move", () => {
    withHome((home) => {
      fs.mkdirSync(path.join(home, ".ade"));
      fs.writeFileSync(path.join(home, ".ade", "projects.json"), '{"version":2,"projects":[]}');
      fs.mkdirSync(path.join(home, ".daex", "secrets"), { recursive: true });
      fs.writeFileSync(path.join(home, ".daex", "model-manifest.json"), "{}");
      const legacy = path.join(home, ".ade");
      expect(resolveMachineAdeLayout({ ADE_HOME: legacy }).projectsPath).toBe(path.join(legacy, "projects.json"));
      expect(resolveMachineAdeLayout({}).projectsPath).toBe(path.join(legacy, "projects.json"));
      // A home that did move (`.ade` now the link to `.daex`) is followed.
      fs.rmSync(path.join(home, ".daex"), { recursive: true });
      fs.renameSync(legacy, path.join(home, ".daex"));
      fs.symlinkSync(path.join(home, ".daex"), legacy, process.platform === "win32" ? "junction" : "dir");
      forgetResolvedAdeDirs();
      expect(resolveMachineAdeLayout({ ADE_HOME: legacy }).adeDir).toBe(path.join(home, ".daex"));
    });
  });
});

describe("POSIX sun_path byte-length validation and canonicalWindowsPath memoization", () => {
  it("enforces 103-byte macOS and 107-byte Linux sun_path limits with an actionable error", () => {
    expect(posixUnixSocketMaxBytes("darwin")).toBe(103);
    expect(posixUnixSocketMaxBytes("linux")).toBe(107);
    expect(posixUnixSocketMaxBytes("win32")).toBeNull();

    const exactDarwin = `/${"a".repeat(102)}`;
    const overDarwin = `/${"a".repeat(103)}`;
    const exactLinux = `/${"a".repeat(106)}`;
    const overLinux = `/${"a".repeat(107)}`;

    expect(() => assertPosixSocketPathWithinLimit(exactDarwin, "darwin")).not.toThrow();
    expect(() => assertPosixSocketPathWithinLimit(overDarwin, "darwin")).toThrow(/sun_path.*103|--socket/i);
    expect(() => assertPosixSocketPathWithinLimit(exactLinux, "linux")).not.toThrow();
    expect(() => assertPosixSocketPathWithinLimit(overLinux, "linux")).toThrow(/sun_path.*107|--socket/i);
    // Multi-byte UTF-8 counts UTF-8 bytes, not UTF-16 code units.
    expect(() => assertPosixSocketPathWithinLimit(`/${"é".repeat(52)}`, "darwin")).toThrow(/105 bytes/);
    // Windows named pipes and TCP endpoints are exempt.
    expect(() => assertPosixSocketPathWithinLimit(`\\\\.\\pipe\\${"p".repeat(140)}`, "win32")).not.toThrow();
    expect(() => assertPosixSocketPathWithinLimit(`tcp://127.0.0.1:9999/${"x".repeat(140)}`, "darwin")).not.toThrow();

    // Long lane worktree ADE_HOME fails cleanly when resolving default POSIX runtime socket.
    const longHome = `/Users/dev/Documents/ADE/.ade/worktrees/${"long-lane-name-".repeat(4)}/ade-home`;
    expect(() => resolveReachableMachineRuntimeSocketPath({ ADE_HOME: longHome }, "darwin")).toThrow(/--socket.*ADE_HOME|ADE_HOME/i);
  });

  it.runIf(process.platform === "win32")("memoizes canonicalWindowsPath for existing paths only and clears on forgetResolvedAdeDirs", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-canon-memo-"));
    const existingDir = path.join(tempRoot, "ExistingDir");
    const missingDir = path.join(tempRoot, "NotYetCreated");
    fs.mkdirSync(existingDir);
    forgetResolvedAdeDirs();
    const realpathSpy = vi.spyOn(fs.realpathSync, "native");
    try {
      const first = canonicalWindowsPath(existingDir);
      const callsAfterFirst = realpathSpy.mock.calls.length;
      const second = canonicalWindowsPath(existingDir);
      expect(second).toBe(first);
      expect(realpathSpy.mock.calls.length).toBe(callsAfterFirst);

      // Missing paths are never cached, so creating the directory is picked up.
      const beforeCreate = canonicalWindowsPath(missingDir);
      const callsAfterMissing = realpathSpy.mock.calls.length;
      expect(callsAfterMissing).toBeGreaterThan(callsAfterFirst);
      fs.mkdirSync(missingDir);
      const afterCreate = canonicalWindowsPath(missingDir);
      expect(afterCreate.toLowerCase()).toBe(beforeCreate.toLowerCase());
      expect(realpathSpy.mock.calls.length).toBeGreaterThan(callsAfterMissing);

      // Clearing resolved dirs drops the memo.
      forgetResolvedAdeDirs();
      const callsBeforeClearHit = realpathSpy.mock.calls.length;
      canonicalWindowsPath(existingDir);
      expect(realpathSpy.mock.calls.length).toBeGreaterThan(callsBeforeClearHit);
    } finally {
      realpathSpy.mockRestore();
      forgetResolvedAdeDirs();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
