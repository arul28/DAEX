import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AppStoreConnectVaultCredential } from "../../../shared/appStoreConnect";
import {
  buildExportOptionsPlist,
  diagnoseAppleReleaseError,
  resolveProjectKeysForRoot,
  runAppleLocalRelease,
  sanitizeReleaseChildEnv,
  withEphemeralAscKeyDir,
  type AppleLocalReleaseDeps,
} from "./appleLocalRelease";

// Throwaway EC P-256 PKCS#8 key generated per test run (never a static secret or real Apple key).
const FAKE_PEM = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const FAKE_PEM_BODY_SNIPPET = FAKE_PEM.split(/\r?\n/)[1]!.slice(0, 20);

const SAMPLE_CREDENTIAL: AppStoreConnectVaultCredential = {
  keyId: "KEY1234567",
  issuerId: "11111111-2222-3333-4444-555555555555",
  privateKeyPem: FAKE_PEM,
  keyName: "DAEX Release Key",
  teamName: "Acme Mobile",
};

const QUIET_LOGGER = { info: () => {}, warn: () => {}, debug: () => {} };

const tempRoots: string[] = [];

function makeTempDir(prefix = "daex-apple-release-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeBaseDeps(root: string, overrides: Partial<AppleLocalReleaseDeps> = {}): AppleLocalReleaseDeps {
  return {
    logger: QUIET_LOGGER,
    resolveRoot: async () => root,
    derivedDataPath: (buildRoot) => path.join(buildRoot, ".ade", "cache", "ReleaseDerivedData"),
    run: async () => ({ stdout: "", stderr: "" }),
    readCredential: () => ({ state: "ready", credential: SAMPLE_CREDENTIAL, storage: "account" }),
    resolveNodeRuntime: async () => ({ nodePath: "/usr/local/bin/node", version: "v24.0.0", binDir: "/usr/local/bin", source: "path" }),
    platform: "darwin",
    tempBaseDir: makeTempDir("daex-release-tmpbase-"),
    ...overrides,
  };
}

describe("withEphemeralAscKeyDir", () => {
  it("creates 0700 dir and 0600 .p8 file and wipes them after completion", async () => {
    const baseDir = makeTempDir();
    let observedDir = "";
    let observedP8 = "";

    await withEphemeralAscKeyDir(
      SAMPLE_CREDENTIAL,
      async ({ dir, p8Path }) => {
        observedDir = dir;
        observedP8 = p8Path;
        if (process.platform !== "win32") {
          const dirMode = fs.statSync(dir).mode & 0o777;
          const fileMode = fs.statSync(p8Path).mode & 0o777;
          expect(dirMode).toBe(0o700);
          expect(fileMode).toBe(0o600);
        }
        expect(fs.readFileSync(p8Path, "utf8")).toBe(FAKE_PEM);
      },
      { baseDir },
    );

    expect(observedDir).not.toBe("");
    expect(fs.existsSync(observedP8)).toBe(false);
    expect(fs.existsSync(observedDir)).toBe(false);
  });

  it("wipes ephemeral .p8 directory on failure and on abort", async () => {
    const baseDir = makeTempDir();
    let failedDir = "";

    await expect(
      withEphemeralAscKeyDir(
        SAMPLE_CREDENTIAL,
        async ({ dir }) => {
          failedDir = dir;
          expect(fs.existsSync(dir)).toBe(true);
          throw new Error("xcodebuild crashed");
        },
        { baseDir },
      ),
    ).rejects.toThrow("xcodebuild crashed");
    expect(fs.existsSync(failedDir)).toBe(false);

    const controller = new AbortController();
    let abortedDir = "";
    await withEphemeralAscKeyDir(
      SAMPLE_CREDENTIAL,
      async ({ dir }) => {
        abortedDir = dir;
        expect(fs.existsSync(dir)).toBe(true);
        controller.abort();
        expect(fs.existsSync(dir)).toBe(false);
      },
      { baseDir, signal: controller.signal },
    );
    expect(fs.existsSync(abortedDir)).toBe(false);
  });
});

describe("runAppleLocalRelease", () => {
  it("refuses on non-macOS platforms with actionable --machine guidance", async () => {
    const root = makeTempDir();
    const deps = makeBaseDeps(root, { platform: "win32" });
    await expect(runAppleLocalRelease({}, deps)).rejects.toMatchObject({
      name: "AppleLocalReleaseError",
      code: "not_macos",
      message: expect.stringContaining("--machine"),
    });
  });

  it("refuses cleanly when App Store Connect is missing, disabled on this computer, or unknown team", async () => {
    const root = makeTempDir();
    fs.mkdirSync(path.join(root, "Demo.xcodeproj"), { recursive: true });

    await expect(
      runAppleLocalRelease({}, makeBaseDeps(root, { readCredential: () => ({ state: "missing" }) })),
    ).rejects.toMatchObject({
      code: "not_connected",
      message: expect.stringContaining("integrations connect appstore"),
    });

    await expect(
      runAppleLocalRelease({}, makeBaseDeps(root, { readCredential: () => ({ state: "off_here" }) })),
    ).rejects.toMatchObject({
      code: "off_here",
      message: expect.stringContaining("this computer"),
    });

    await expect(
      runAppleLocalRelease(
        { team: "UnknownCorp" },
        makeBaseDeps(root, {
          readCredential: () => ({
            state: "unknown_team",
            selector: "UnknownCorp",
            ambiguous: false,
            available: ["Acme Mobile (KEY1234567)"],
          }),
        }),
      ),
    ).rejects.toMatchObject({
      code: "unknown_team",
      message: expect.stringContaining("Acme Mobile (KEY1234567)"),
    });
  });

  it("preserves hand-edited Expo ios/ (never runs expo prebuild when ios/*.xcodeproj exists) and honors testflight: false", async () => {
    const root = makeTempDir();
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { expo: "~54.0.0" } }));
    fs.writeFileSync(path.join(root, ".gitignore"), "ios/\n");
    fs.writeFileSync(path.join(root, "eas.json"), "{}");
    fs.mkdirSync(path.join(root, "node_modules", "expo", "bin"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", "expo", "bin", "cli"), "#!/usr/bin/env node\n");
    fs.mkdirSync(path.join(root, "ios", "HandEdited.xcodeproj"), { recursive: true });
    fs.writeFileSync(path.join(root, "ios", "HandEdited.xcodeproj", "project.pbxproj"), "// hand-edited");

    const commands: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const deps = makeBaseDeps(root, {
      run: async (command, args, opts) => {
        commands.push({ command, args, env: opts?.env });
        if (command === "xcodebuild" && args.includes("-list")) {
          return { stdout: JSON.stringify({ project: { schemes: ["HandEdited"] } }), stderr: "" };
        }
        if (command === "xcodebuild" && args.includes("-showBuildSettings")) {
          return {
            stdout: [
              "Build settings for action build and target HelperFramework:",
              "  WRAPPER_EXTENSION = framework",
              "  PRODUCT_NAME = HelperFramework",
              "  PRODUCT_BUNDLE_IDENTIFIER = com.acme.framework",
              "  DEVELOPMENT_TEAM = WRONGTEAM",
              "Build settings for action build and target HandEdited:",
              "  WRAPPER_EXTENSION = app",
              "  PRODUCT_NAME = HandEdited",
              "  PRODUCT_BUNDLE_IDENTIFIER = com.acme.hand",
              "  MARKETING_VERSION = 1.2.0",
              "  CURRENT_PROJECT_VERSION = 7",
              "  DEVELOPMENT_TEAM = APPTEAM123",
            ].join("\n"),
            stderr: "",
          };
        }
        if (command === "xcodebuild" && args.includes("-exportArchive")) {
          const exportPath = args[args.indexOf("-exportPath") + 1]!;
          fs.writeFileSync(path.join(exportPath, "HandEdited.ipa"), "fake-ipa");
        }
        return { stdout: "", stderr: "" };
      },
    });

    const result = await runAppleLocalRelease({ testflight: false }, deps);

    expect(result.ok).toBe(true);
    expect(result.projectKind).toBe("expo");
    expect(result.bundleId).toBe("com.acme.hand");
    expect(result.uploaded).toBe(false);
    expect(result.ipaPath).toContain("HandEdited.ipa");
    expect(result.warnings.some((w) => w.includes("eas.json"))).toBe(true);
    // Must NEVER invoke prebuild when ios/*.xcodeproj already exists!
    expect(commands.some((c) => c.args.includes("prebuild"))).toBe(false);
    // Must select the .app target's DEVELOPMENT_TEAM, NOT the framework's!
    const archiveCall = commands.find((c) => c.command === "xcodebuild" && c.args.includes("archive"));
    expect(archiveCall?.args).toContain("DEVELOPMENT_TEAM=APPTEAM123");
    expect(archiveCall?.args).not.toContain("DEVELOPMENT_TEAM=WRONGTEAM");
    expect(archiveCall?.args).toContain("-allowProvisioningUpdates");
    expect(archiveCall?.args).toContain(SAMPLE_CREDENTIAL.keyId);
    // Ephemeral .p8 dir must be wiped after run
    const p8Idx = archiveCall!.args.indexOf("-authenticationKeyPath");
    const p8Path = archiveCall!.args[p8Idx + 1]!;
    expect(fs.existsSync(p8Path)).toBe(false);
    expect(fs.existsSync(path.dirname(p8Path))).toBe(false);
  });

  it("runs expo prebuild --platform ios --no-install when ios/ has no .xcodeproj or .xcworkspace and rejects out-of-root outDir", async () => {
    const root = makeTempDir();
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { expo: "~54.0.0" } }));
    fs.writeFileSync(path.join(root, "app.json"), JSON.stringify({ expo: { ios: { bundleIdentifier: "com.acme.fresh" } } }));
    fs.mkdirSync(path.join(root, "node_modules", "expo", "bin"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", "expo", "bin", "cli"), "#!/usr/bin/env node\n");

    await expect(
      runAppleLocalRelease({ exportOnly: true, outDir: "../outside" }, makeBaseDeps(root)),
    ).rejects.toMatchObject({ code: "path_outside_root" });

    const commands: Array<{ command: string; args: string[] }> = [];
    const deps = makeBaseDeps(root, {
      run: async (command, args) => {
        commands.push({ command, args });
        if (args.includes("prebuild")) {
          fs.mkdirSync(path.join(root, "ios", "FreshApp.xcodeproj"), { recursive: true });
          return { stdout: "prebuild ok", stderr: "" };
        }
        if (command === "xcodebuild" && args.includes("-list")) {
          return { stdout: JSON.stringify({ project: { schemes: ["FreshApp"] } }), stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const result = await runAppleLocalRelease({}, deps);
    expect(result.ok).toBe(true);
    expect(result.uploaded).toBe(true);
    const prebuildCall = commands.find((c) => c.args.includes("prebuild"));
    expect(prebuildCall?.args).toEqual(expect.arrayContaining(["prebuild", "--platform", "ios", "--no-install"]));
  });

  it("surfaces the first archive or export diagnostic without exposing signing material", async () => {
    const root = makeTempDir();
    fs.mkdirSync(path.join(root, "Demo.xcodeproj"));
    for (const stage of ["archive", "export"] as const) {
      const deps = makeBaseDeps(root, {
        run: async (_command, args, options) => {
          if (args.includes(stage === "archive" ? "archive" : "-exportArchive")) {
            fs.writeFileSync(options!.logPath!, `CodeSign /tmp/error-demo/Demo.app\nDemo: error: broken resource myacinfo=private\n${"other output\n".repeat(100)}`);
            throw Object.assign(new Error("xcodebuild failed"), {
              stdout: `resource fork, Finder information, or similar detritus not allowed\n${FAKE_PEM}`,
            });
          }
          return { stdout: "", stderr: "" };
        },
      });
      const failure = await runAppleLocalRelease({ scheme: "Demo", teamId: "ABCDE12345" }, deps).then(() => null, (error: Error) => error);
      expect(failure).toMatchObject({ code: `${stage}_failed` });
      expect(failure?.message).toMatch(/CodeSign.*Finder information[\s\S]*broken resource[\s\S]*Full log:/);
      expect(failure?.message).toContain(`-${stage}.log`);
      expect(failure?.message).not.toContain("myacinfo=private");
      expect(failure?.message).not.toContain(FAKE_PEM_BODY_SNIPPET);
    }
  });

  it("redacts raw private key PEM in fallback diagnostics, strips ambient ASC env, and inherits lane owner project keys", async () => {
    // Fallback diagnostic path (no fixed keyword match) must still redact raw PEM material
    const fallback = diagnoseAppleReleaseError(`Unexpected compiler error:\n${FAKE_PEM}`, "archive");
    expect(fallback).toContain("[private key]");
    expect(fallback).not.toContain(FAKE_PEM_BODY_SNIPPET);

    const agreement = diagnoseAppleReleaseError("HTTP 403 FORBIDDEN: Apple Developer Program License Agreement expired", "export");
    expect(agreement).toContain("Account Holder");

    const sanitized = sanitizeReleaseChildEnv({
      PATH: "/usr/bin",
      ASC_PRIVATE_KEY: FAKE_PEM,
      ASC_WEB_PASSWORD: "secret",
    });
    expect(sanitized.PATH).toBe("/usr/bin");
    expect(sanitized.ASC_PRIVATE_KEY).toBeUndefined();
    expect(sanitized.ASC_WEB_PASSWORD).toBeUndefined();

    const keys = await resolveProjectKeysForRoot("/Volumes/Dev/MyApp/.ade/worktrees/lane-123");
    expect(keys).toContain("local:/volumes/dev/myapp");
    expect(keys).toContain("local:/volumes/dev/myapp/.ade/worktrees/lane-123");

    const plist = buildExportOptionsPlist({ destination: "upload", teamId: "TEAM123456", manageAppVersionAndBuildNumber: false });
    expect(plist).toContain("<string>app-store-connect</string>");
    expect(plist).toContain("<string>TEAM123456</string>");
  });
});

describe("apple release on an app with an extension", () => {
  // What Xcode 27 prints for one scheme: a block per target, the widget's first, a quoted name with a space.
  const settingsFor = (team: string | null) => [
    "Build settings for action archive and target DemoWidget:",
    "    PRODUCT_TYPE = com.apple.product-type.app-extension",
    "    TARGET_NAME = DemoWidget",
    "    PRODUCT_BUNDLE_IDENTIFIER = dev.daex.demo.widget",
    ...(team ? [`    DEVELOPMENT_TEAM = ${team}`] : []),
    "",
    'Build settings for action archive and target "Demo App":',
    "    PRODUCT_TYPE = com.apple.product-type.application",
    "    PLATFORM_NAME = iphoneos",
    "    TARGET_NAME = Demo App",
    "    PRODUCT_BUNDLE_IDENTIFIER = dev.daex.demo",
    "    MARKETING_VERSION = 1.2",
    ...(team ? [`    DEVELOPMENT_TEAM = ${team}`] : []),
    "    INFOPLIST_KEY_ITSAppUsesNonExemptEncryption = NO",
    "",
  ].join("\n");
  const setup = (team: string | null) => {
    const root = makeTempDir();
    fs.mkdirSync(path.join(root, "Demo.xcodeproj"));
    const calls: string[][] = [];
    const deps = makeBaseDeps(root, {
      run: async (_command, args) => {
        calls.push(args);
        if (args.includes("-version")) return { stdout: "Xcode 27.0\nBuild version 27A1", stderr: "" };
        if (args.includes("-list")) return { stdout: JSON.stringify({ project: { schemes: ["Demo"] } }), stderr: "" };
        if (args.includes("-showBuildSettings")) return { stdout: settingsFor(team), stderr: "" };
        if (args.includes("archive")) throw new Error("stop at the archive");
        return { stdout: "", stderr: "" };
      },
    });
    return { deps, archives: () => calls.filter((args) => args.includes("archive") && !args.includes("-showBuildSettings")) };
  };

  it("reads the app's own block, so a declared export compliance is not reported missing", async () => {
    const { deps } = setup("TEAM123456");
    const result = await runAppleLocalRelease({ dryRun: true }, deps);
    const byId = Object.fromEntries((result.checks ?? []).map((entry) => [entry.id, entry]));
    expect(byId.exportCompliance?.status).toBe("pass");
    expect(byId.version?.detail).toContain("1.2");
  });

  it("gives --bundle-id to the app target only: the widget keeps its own ID", async () => {
    const { deps, archives } = setup("TEAM123456");
    await runAppleLocalRelease({ bundleId: "dev.daex.other" }, deps).catch(() => undefined);
    const [archive] = archives();
    expect(archive).toContain("DAEX_BUNDLE_ID_Demo App=dev.daex.other");
    expect(archive?.filter((arg) => arg.startsWith("PRODUCT_BUNDLE_IDENTIFIER=")))
      .toEqual(["PRODUCT_BUNDLE_IDENTIFIER=$(DAEX_BUNDLE_ID_$(TARGET_NAME):default=$(inherited))"]);
  });

  it("stops a real release before the archive when no Apple team is known, and goes on with --team-id", async () => {
    const { deps, archives } = setup(null);
    await expect(runAppleLocalRelease({}, deps)).rejects.toMatchObject({ code: "no_signing_team" });
    expect(archives()).toEqual([]);
    await runAppleLocalRelease({ teamId: "ABCDE12345" }, deps).catch(() => undefined);
    expect(archives()[0]).toContain("DEVELOPMENT_TEAM=ABCDE12345");
  });
});

describe("apple release --dry-run preflight", () => {
  it("checks the whole project even when App Store Connect is not connected, and never archives", async () => {
    const root = makeTempDir();
    fs.mkdirSync(path.join(root, "Demo.xcodeproj"), { recursive: true });
    const calls: string[][] = [];
    const deps = makeBaseDeps(root, {
      readCredential: () => ({ state: "missing" }),
      run: async (command, args) => {
        calls.push([command, ...args]);
        if (args.includes("-version")) return { stdout: "Xcode 27.0\nBuild version 27A1", stderr: "" };
        if (args.includes("-list")) return { stdout: JSON.stringify({ project: { schemes: ["Demo"] } }), stderr: "" };
        if (args.includes("-showBuildSettings")) {
          return { stdout: "Build settings for action build and target Demo:\n    WRAPPER_EXTENSION = app\n    PRODUCT_BUNDLE_IDENTIFIER = dev.daex.demo\n    MARKETING_VERSION = 1.2\n    CURRENT_PROJECT_VERSION = 7\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });
    const result = await runAppleLocalRelease({ dryRun: true }, deps);
    expect(result.ok).toBe(false);
    const byId = Object.fromEntries((result.checks ?? []).map((entry) => [entry.id, entry.status]));
    expect(byId).toMatchObject({ xcode: "pass", appStoreConnect: "fail", project: "pass", scheme: "pass", bundleId: "warn", appRecord: "skip", version: "pass", developmentTeam: "fail" });
    expect(result.checks?.map((entry) => entry.id)).toEqual([
      "xcode", "appStoreConnect", "project", "scheme", "bundleId", "appRecord", "version", "developmentTeam", "signingKeychain", "infoPlist", "appIcon", "exportCompliance",
    ]);
    expect(calls.some((argv) => argv.includes("archive") || argv.includes("-exportArchive"))).toBe(false);
  });

  it("never passes the App Store Connect lines without Apple's answer: a missing app fails, an unasked one is not a pass", async () => {
    const root = makeTempDir();
    fs.mkdirSync(path.join(root, "Demo.xcodeproj"), { recursive: true });
    const run = async (_command: string, args: string[]) => {
      if (args.includes("-version")) return { stdout: "Xcode 27.0\nBuild version 27A1", stderr: "" };
      if (args.includes("-list")) return { stdout: JSON.stringify({ project: { schemes: ["Demo"] } }), stderr: "" };
      if (args.includes("-showBuildSettings")) {
        return { stdout: "Build settings for action build and target Demo:\n    WRAPPER_EXTENSION = app\n    PRODUCT_BUNDLE_IDENTIFIER = dev.daex.demo\n    DEVELOPMENT_TEAM = TEAM123456\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    const statuses = async (lookupAppRecord?: AppleLocalReleaseDeps["lookupAppRecord"]) => {
      const result = await runAppleLocalRelease({ dryRun: true }, makeBaseDeps(root, { run, ...(lookupAppRecord ? { lookupAppRecord } : {}) }));
      return { ok: result.ok, byId: Object.fromEntries((result.checks ?? []).map((entry) => [entry.id, entry.status])) };
    };
    const missing = await statuses(async () => ({ state: "no_app", bundleIdRegistered: false }));
    expect(missing.ok).toBe(false);
    expect(missing.byId).toMatchObject({ appStoreConnect: "pass", bundleId: "fail", appRecord: "fail" });
    const unasked = await statuses();
    expect([unasked.byId.appStoreConnect, unasked.byId.bundleId, unasked.byId.appRecord]).not.toContain("pass");
    const found = await statuses(async () => ({ state: "found", bundleIdRegistered: true, appName: "Demo", appId: "1" }));
    expect(found.byId).toMatchObject({ appStoreConnect: "pass", bundleId: "pass", appRecord: "pass" });
  });

  it("names a CI job's keychain that Xcode could sign from, before the release and when codesign fails on it", async () => {
    const root = makeTempDir();
    fs.mkdirSync(path.join(root, "Demo.xcodeproj"), { recursive: true });
    const login = "/Users/me/Library/Keychains/login.keychain-db";
    const [ci, plain] = ["ci-signing.keychain-db", "notes.keychain-db"].map((name) => path.join(root, name));
    for (const file of [ci!, plain!]) fs.writeFileSync(file, "");
    // On a drive that is not mounted now.
    const away = path.join(root, "my $keys.keychain-db");
    const run: AppleLocalReleaseDeps["run"] = async (command, args) => {
      if (command === "security") {
        if (args[0] === "list-keychains") return { stdout: [ci, away, login, plain].map((file) => `    "${file}"\n`).join(""), stderr: "" };
        return { stdout: args.includes(ci!) ? `  1) ${"A".repeat(40)} "Apple Distribution: Demo (TEAM123456)"\n     1 valid identities found\n` : "     0 valid identities found\n", stderr: "" };
      }
      if (args.includes("-list")) return { stdout: JSON.stringify({ project: { schemes: ["Demo"] } }), stderr: "" };
      if (args.includes("-showBuildSettings")) {
        return { stdout: "Build settings for action build and target Demo:\n    WRAPPER_EXTENSION = app\n    PRODUCT_BUNDLE_IDENTIFIER = dev.daex.demo\n    DEVELOPMENT_TEAM = TEAM123456\n", stderr: "" };
      }
      if (args.includes("archive")) throw Object.assign(new Error("Command failed: xcodebuild"), { stderr: "Demo.app: errSecInternalComponent\nCommand CodeSign failed with a nonzero exit code" });
      return { stdout: "Xcode 27.0\n", stderr: "" };
    };
    // The list is replaced whole: the command keeps every keychain but the CI one.
    const advice = `security list-keychains -d user -s "${root}/my \\$keys.keychain-db" "${login}" "${plain}"`;
    const dry = await runAppleLocalRelease({ dryRun: true }, makeBaseDeps(root, { run }));
    const line = dry.checks?.find((entry) => entry.id === "signingKeychain");
    expect(line?.status).toBe("warn");
    expect(line?.detail).toContain(ci);
    expect(line?.detail).toContain(advice);
    await expect(runAppleLocalRelease({}, makeBaseDeps(root, { run }))).rejects.toThrow(advice);
  });

  it("carries the project's bound App Store Connect team (and --team) into credential resolution", async () => {
    const root = makeTempDir();
    fs.mkdirSync(path.join(root, "Demo.xcodeproj"), { recursive: true });
    const seen: Array<{ teamSelector: string | null; projectKeys: readonly string[] }> = [];
    const readCredential: AppleLocalReleaseDeps["readCredential"] = (options) => {
      seen.push(options);
      return { state: "ready", credential: SAMPLE_CREDENTIAL, storage: "account" };
    };
    await runAppleLocalRelease({ dryRun: true }, makeBaseDeps(root, { readCredential }));
    await runAppleLocalRelease({ dryRun: true, team: "Acme Mobile" }, makeBaseDeps(root, { readCredential }));
    expect(seen[0]?.teamSelector).toBeNull();
    expect(seen[0]?.projectKeys).toEqual(await resolveProjectKeysForRoot(root));
    expect(seen[1]?.teamSelector).toBe("Acme Mobile");
  });
});
