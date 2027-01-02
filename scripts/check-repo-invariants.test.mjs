import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  checkAccountAddressSource,
  checkAgentSkillFreshness,
  checkAppVersionReads,
  checkBrainServicesWithoutElectron,
  checkCopilotMcpSignInsInMemory,
  checkD1MigrationNumbers,
  checkDeployWebPaths,
  checkDevHarnessGuards,
  checkSkillAppleExpoCliVerbs,
  checkDestructiveKvDbMigrationsDiff,
  checkIosMinimumConsistency,
  checkIosNoAppStorage,
  checkIosNoConfirmationDialogs,
  checkIosSvgArcFlags,
  checkKvDbSchemaFingerprintCoverage,
  checkNoSettingsFromProjectFolder,
  checkRendererWorkerErrorHandlers,
  checkSettingsMap,
  checkLinuxBrowserLists,
  checkNoSubAppSelfInstall,
  checkPackagedAdeCliHelp,
  checkRootInstructions,
  checkWorkArtifacts,
  prewarmFileCachesAsync,
} from "./check-repo-invariants.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ade-repo-inv-"));
}

describe("check-repo-invariants", () => {
  it("flags --harness code that a shipped build could keep", () => {
    const dir = makeTempDir();
    try {
      const write = (rel, content) => {
        const full = path.join(dir, "apps/desktop", rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      };
      const guard = 'typeof __ADE_DEV_HARNESS__ === "boolean" && __ADE_DEV_HARNESS__';
      const mainWith = (body) => write("src/main/main.ts", [
        "declare const __ADE_DEV_HARNESS__: boolean | undefined;",
        "let devHarnessActive = false;",
        body,
        "",
      ].join("\n"));
      const turnsOn = `if (${guard} && !app.isPackaged && process.env.ADE_DEV_HARNESS === "1") {\n  delete process.env.ADE_DEV_HARNESS;\n  devHarnessActive = true;\n}`;
      write("tsup.config.ts", "x = {\n  __ADE_DEV_HARNESS__: JSON.stringify(Boolean(devMainReadyMarker) && !releaseBuild),\n};\n");
      mainWith(`${turnsOn}\nif (${guard} && devHarnessActive) skip();`);
      const inShim = `if (${guard} && !app.isPackaged\n  && (process.env.ADE_DEV_HARNESS === "1" || process.env.DAEX_DEV_HARNESS === "1")) check();`;
      write("src/main/bootShimEntry.ts", `declare const __ADE_DEV_HARNESS__: boolean | undefined;\n${inShim}\n`);
      write("src/preload/preload.ts", [
        'import {',
        '  DEV_HARNESS_ARGV,',
        '} from "../shared/packageChannel";',
        "declare const __ADE_DEV_HARNESS__: boolean | undefined;",
        `const app = { ...(${guard} && process.argv.includes(DEV_HARNESS_ARGV)\n  ? { devHarness: true }\n  : {}) };`,
        "",
      ].join("\n"));
      write("src/renderer/Page.tsx", [
        "declare const __ADE_DEV_HARNESS__: boolean | undefined;",
        `const shown = open && !(${guard} && window.ade?.app?.devHarness);`,
        "",
      ].join("\n"));
      assert.deepEqual(checkDevHarnessGuards(dir), []);

      for (const broken of [
        turnsOn.replace(" && !app.isPackaged", ""),
        inShim.replace(" && !app.isPackaged", ""),
        "if (devHarnessActive) skip();",
        "if (__ADE_DEV_HARNESS__) skip();",
        `const harness = ${guard};`,
        `const isHarness = () => ${guard};`,
        // The guard is written out, but the build keeps the code after it.
        `if (${guard} && devHarnessActive || true) skip();`,
        `if (${guard} || devHarnessActive) skip();`,
        `if (${guard} && devHarnessActive) skip(); else logDevHarness("off");`,
        `run(${guard} && devHarnessActive);`,
        `const options = { on: ${guard} && devHarnessActive };`,
        // Another name of the mode, with no guard at all.
        "devHarnessActive = true;",
        'if (process.env.DAEX_DEV_HARNESS === "1") skip();',
        "if (process.argv.includes(DEV_HARNESS_ARGV)) skip();",
        "if (window.ade?.app?.devHarness) skip();",
        'import { DEV_HARNESS_ARGV as flag } from "../shared/packageChannel";',
      ]) {
        mainWith(broken);
        assert.ok(checkDevHarnessGuards(dir).length > 0, broken);
      }
      mainWith("");
      write("tsup.config.ts", "x = {\n  __ADE_DEV_HARNESS__: JSON.stringify(Boolean(devMainReadyMarker)),\n};\n");
      assert.equal(checkDevHarnessGuards(dir).length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags sub-app self-install dependency pointing to file:../..", () => {
    const dir = makeTempDir();
    try {
      fs.mkdirSync(path.join(dir, "apps", "desktop"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "apps", "desktop", "package.json"),
        JSON.stringify({ name: "ade-desktop", dependencies: { ade: "file:../.." } }),
      );
      const errors = checkNoSubAppSelfInstall(dir);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /npm --prefix/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows clean sub-app package.json files", () => {
    const dir = makeTempDir();
    try {
      fs.mkdirSync(path.join(dir, "apps", "desktop"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "apps", "desktop", "package.json"),
        JSON.stringify({ name: "ade-desktop", dependencies: { react: "19.0.0" } }),
      );
      assert.deepEqual(checkNoSubAppSelfInstall(dir), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags committed plans and known-gaps docs", () => {
    const errors = checkWorkArtifacts("/unused", [
      "docs/plans/new-feature-plan.md",
      ".cursor/plans/fix.plan.md",
      "docs/features/foo/known-gaps.md",
    ]);
    assert.equal(errors.length, 3);
    assert.ok(errors.some((e) => e.includes("new-feature-plan.md")));
    assert.ok(errors.some((e) => e.includes(".cursor/plans/fix.plan.md")));
    assert.ok(errors.some((e) => e.includes("known-gaps.md")));
  });

  it("requires CLAUDE.md to import @AGENTS.md and enforces byte budget", () => {
    const dir = makeTempDir();
    try {
      fs.writeFileSync(path.join(dir, "AGENTS.md"), "# Rules\n");
      fs.writeFileSync(path.join(dir, "CLAUDE.md"), "# Copied rules\n");
      const bad = checkRootInstructions(dir);
      assert.ok(bad.some((e) => e.includes("@AGENTS.md")));

      fs.writeFileSync(path.join(dir, "CLAUDE.md"), "@AGENTS.md\n");
      assert.deepEqual(checkRootInstructions(dir), []);

      fs.writeFileSync(path.join(dir, "AGENTS.md"), "x".repeat(20_000));
      const over = checkRootInstructions(dir);
      assert.ok(over.some((e) => e.includes("exceeding the")));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires the Linux helper's and the desktop's browser lists to match", () => {
    const dir = makeTempDir();
    try {
      const rust = path.join(dir, "apps/desktop/native/ADEDesktopDriverLinux/src/launch.rs");
      const ts = path.join(dir, "apps/desktop/src/main/services/linuxDesktop/linuxDesktopSetup.ts");
      fs.mkdirSync(path.dirname(rust), { recursive: true });
      fs.mkdirSync(path.dirname(ts), { recursive: true });
      fs.writeFileSync(rust, 'const BROWSERS: [&str; 2] = [\n    "chromium",\n    "firefox",\n];\n');
      fs.writeFileSync(ts, 'const LINUX_BROWSER_BINARIES = [\n  "chromium",\n  "firefox",\n] as const;\n');
      assert.deepEqual(checkLinuxBrowserLists(dir), []);

      fs.writeFileSync(ts, 'const LINUX_BROWSER_BINARIES = [\n  "firefox",\n  "chromium",\n] as const;\n');
      assert.ok(checkLinuxBrowserLists(dir).some((e) => e.includes("same order")));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires apps/desktop/resources/ade-cli-help.txt to be packaged in build.extraResources", () => {
    const dir = makeTempDir();
    try {
      fs.mkdirSync(path.join(dir, "apps/desktop/resources"), { recursive: true });
      fs.writeFileSync(path.join(dir, "apps/desktop/resources/ade-cli-help.txt"), "# help\n");
      fs.writeFileSync(
        path.join(dir, "apps/desktop/package.json"),
        JSON.stringify({ name: "ade-desktop", build: { extraResources: [] } }),
      );
      assert.ok(checkPackagedAdeCliHelp(dir).some((e) => e.includes("ade-cli-help.txt")));

      fs.writeFileSync(
        path.join(dir, "apps/desktop/package.json"),
        JSON.stringify({
          name: "ade-desktop",
          build: { extraResources: [{ from: "resources/ade-cli-help.txt", to: "resources/ade-cli-help.txt" }] },
        }),
      );
      assert.deepEqual(checkPackagedAdeCliHelp(dir), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks iOS minimum version/build against the Xcode project", () => {
    const dir = makeTempDir();
    try {
      const compat = path.join(dir, "apps/desktop/src/shared/syncMobileCompatibility.ts");
      const pbx = path.join(dir, "apps/ios/ADE.xcodeproj/project.pbxproj");
      fs.mkdirSync(path.dirname(compat), { recursive: true });
      fs.mkdirSync(path.dirname(pbx), { recursive: true });
      fs.writeFileSync(pbx, "MARKETING_VERSION = 1.1.12;\nCURRENT_PROJECT_VERSION = 5;\n");
      fs.writeFileSync(
        compat,
        'export const MIN_SUPPORTED_MOBILE_APP_VERSION = "1.1.12";\nexport const MIN_SUPPORTED_MOBILE_APP_BUILD = 5;\n',
      );
      assert.deepEqual(checkIosMinimumConsistency(dir), []);

      fs.writeFileSync(
        compat,
        'export const MIN_SUPPORTED_MOBILE_APP_VERSION = "1.1.13";\nexport const MIN_SUPPORTED_MOBILE_APP_BUILD = 1;\n',
      );
      assert.ok(checkIosMinimumConsistency(dir).some((e) => e.includes("exceeds")));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags destructive kvDb.ts DDL added without raising DB_COMPAT_LEVEL", () => {
    const compat1 = "export const DB_COMPAT_LEVEL = 1;\n";
    const compat2 = "export const DB_COMPAT_LEVEL = 2;\n";

    // Additive nullable/defaulted column is fine at level 1.
    const additiveDiff = '+  safeAddColumn(db, "alter table lanes add column note text");\n+  safeAddColumn(db, "alter table lanes add column flag integer not null default 0");\n';
    assert.deepEqual(
      checkDestructiveKvDbMigrationsDiff({ kvDbDiff: additiveDiff, releaseCompatBefore: compat1, releaseCompatAfter: compat1 }),
      [],
    );

    // Dropping a column or adding NOT NULL without DEFAULT fails when DB_COMPAT_LEVEL is unchanged.
    const destructiveDiff = '+  db.run("ALTER TABLE lanes DROP COLUMN old_col");\n+  db.run("ALTER TABLE lanes ADD COLUMN req text NOT NULL");\n';
    const flagged = checkDestructiveKvDbMigrationsDiff({
      kvDbDiff: destructiveDiff,
      releaseCompatBefore: compat1,
      releaseCompatAfter: compat1,
    });
    assert.equal(flagged.length, 2);
    assert.match(flagged[0], /DROP COLUMN/);
    assert.match(flagged[1], /NOT NULL/);

    // Multiline SQL destructive DDL must also be caught when DB_COMPAT_LEVEL is unchanged.
    const multilineDiff = [
      "+  db.run(`",
      "+    ALTER TABLE lanes",
      "+      DROP COLUMN old_col",
      "+  `);",
    ].join("\n");
    const multilineFlagged = checkDestructiveKvDbMigrationsDiff({
      kvDbDiff: multilineDiff,
      releaseCompatBefore: compat1,
      releaseCompatAfter: compat1,
    });
    assert.equal(multilineFlagged.length, 1);
    assert.match(multilineFlagged[0], /DROP COLUMN/);

    // Quoted SQL table/column identifiers must also be caught.
    const quotedDiff = [
      '+  db.run(\'ALTER TABLE "lanes" DROP COLUMN "old_col"\');',
      '+  db.run(\'ALTER TABLE "lanes" RENAME TO "lanes_v2"\');',
      '+  db.run(\'ALTER TABLE "lanes" ADD COLUMN "req" text NOT NULL\');',
    ].join("\n");
    const quotedFlagged = checkDestructiveKvDbMigrationsDiff({
      kvDbDiff: quotedDiff,
      releaseCompatBefore: compat1,
      releaseCompatAfter: compat1,
    });
    assert.equal(quotedFlagged.length, 3);

    // Partial multiline template additions (backticks outside zero-context diff) must also be caught.
    const partialTemplateDiff = [
      '+  DROP TABLE IF EXISTS "old_table";',
      '+  ALTER TABLE "lanes"',
      '+    DROP COLUMN "old_col";',
    ].join("\n");
    const partialFlagged = checkDestructiveKvDbMigrationsDiff({
      kvDbDiff: partialTemplateDiff,
      releaseCompatBefore: compat1,
      releaseCompatAfter: compat1,
    });
    assert.equal(partialFlagged.length, 2);

    // Raising DB_COMPAT_LEVEL in the same diff satisfies the check.
    assert.deepEqual(
      checkDestructiveKvDbMigrationsDiff({ kvDbDiff: destructiveDiff, releaseCompatBefore: compat1, releaseCompatAfter: compat2 }),
      [],
    );

    // Explicit db-compat-exempt comment skips staging-table drops.
    const exemptDiff = '+  db.run("DROP TABLE IF EXISTS tmp_stage"); // db-compat-exempt: scratch staging table\n';
    assert.deepEqual(
      checkDestructiveKvDbMigrationsDiff({ kvDbDiff: exemptDiff, releaseCompatBefore: compat1, releaseCompatAfter: compat1 }),
      [],
    );
  });

  it("flags hard-coded credit rates and wrapped Cloud iPhone idle timers in bundled skills", () => {
    const dir = makeTempDir();
    try {
      const skillDir = path.join(dir, "apps", "desktop", "resources", "agent-skills", "daex-apple");
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, "SKILL.md"),
        [
          "# Clean line",
          "Costs 2 cr/min while running.",
          "It stops after 5 minutes",
          "with no input.",
        ].join("\n"),
      );
      const errors = checkAgentSkillFreshness(dir);
      assert.equal(errors.length, 2);
      assert.match(errors[0], /SKILL\.md:2:.*cr\/min/);
      assert.match(errors[1], /SKILL\.md:3:.*idle stop timer/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags unknown daex apple / daex expo verbs in bundled skills", () => {
    const dir = makeTempDir();
    try {
      const cliDir = path.join(dir, "apps", "ade-cli", "src");
      const skillDir = path.join(dir, "apps", "desktop", "resources", "agent-skills", "daex-apple");
      fs.mkdirSync(cliDir, { recursive: true });
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(
        path.join(cliDir, "cli.ts"),
        [
          'const EXPO_VERBS_AS_APPLE = { preview: "expo", plan: "plan" };',
          'function buildIosSimulatorPlan() { if (sub === "plan") {} if (sub === "launch") {} }',
          'function nextFn() {}',
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(cliDir, "cliCloudIphone.ts"),
        'const VERBS: Record<string, unknown> = {\n  release: () => {},\n};\n',
      );
      fs.writeFileSync(path.join(cliDir, "cliAppleDevice.ts"), 'if (sub === "run") return {};');
      fs.writeFileSync(
        path.join(skillDir, "SKILL.md"),
        [
          "Run `daex apple run --on my-iphone`.",
          "Run `daex apple plan preview --ask` and `daex apple release --machine cloud`.",
          "Run `daex expo plan ship --ask`.",
          "Bogus `daex apple hallucinated-verb --text` and `daex expo bogus-expo --text`.",
        ].join("\n"),
      );
      const errors = checkSkillAppleExpoCliVerbs(dir);
      assert.equal(errors.length, 2);
      assert.match(errors[0], /hallucinated-verb/);
      assert.match(errors[1], /bogus-expo/);
      fs.writeFileSync(path.join(skillDir, "SKILL.md"), 'Run `daex apple proof \\\n  --machine "cloud"`.');
      assert.match(checkSkillAppleExpoCliVerbs(dir).join("\n"), /unsupported Cloud iPhone command/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags DDL-bearing modules imported by kvDb.ts that are missing from KV_DB_SCHEMA_FINGERPRINT_FILES", () => {
    const dir = makeTempDir();
    try {
      const write = (rel, content) => {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      };
      write(
        "scripts/build/kvDbSchemaFingerprint.ts",
        'export const KV_DB_SCHEMA_FINGERPRINT_FILES = ["apps/desktop/src/main/services/state/kvDb.ts"] as const;\n',
      );
      write(
        "apps/desktop/src/main/services/state/kvDbSchemaFingerprint.ts",
        'export const KV_DB_SCHEMA_FINGERPRINT_ENTRIES = [{ repoPath: "apps/desktop/src/main/services/state/kvDb.ts", relativePath: "./kvDb.ts" }] as const;\n',
      );
      write(
        "apps/desktop/src/main/services/state/kvDb.ts",
        'import { ensureExtra } from "./extraSchema";\nexport function migrate() { ensureExtra(); }\n',
      );
      write(
        "apps/desktop/src/main/services/state/extraSchema.ts",
        'export function ensureExtra(db: any) { db.run("create table if not exists extra_tbl (id text primary key)"); }\n',
      );
      write("apps/desktop/tsup.config.ts", "export default { esbuildPlugins: [kvDbSchemaFingerprintPlugin(root)] };\n");
      write("apps/ade-cli/tsup.config.ts", "export default { esbuildPlugins: [] };\n");

      const errors = checkKvDbSchemaFingerprintCoverage(dir);
      assert.equal(errors.length, 2);
      assert.match(errors.join("\n"), /apps\/ade-cli\/tsup\.config\.ts/);
      assert.match(errors.join("\n"), /extraSchema\.ts/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces renderer Web Worker error handling through attachWorkerErrorHandlers", () => {
    const dir = makeTempDir();
    try {
      const write = (rel, content) => {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      };
      write(
        "apps/desktop/src/renderer/lib/workerErrors.ts",
        'export function attachWorkerErrorHandlers(w: Worker) { w.addEventListener("error", (e) => { e.preventDefault(); }); w.addEventListener("messageerror", () => {}); return w; }\n',
      );
      write(
        "apps/desktop/src/renderer/good.ts",
        'import MyWorker from "./foo.worker?worker";\nimport { attachWorkerErrorHandlers } from "./lib/workerErrors";\nattachWorkerErrorHandlers(new MyWorker());\n',
      );
      write(
        "apps/desktop/src/renderer/missing-helper.ts",
        'const w = new Worker(new URL("./bar.ts", import.meta.url));\nw.onerror = () => {};\ndocument.addEventListener("keydown", (e) => e.preventDefault());\n',
      );
      write(
        "apps/desktop/src/renderer/window-worker.ts",
        'const w = new window.Worker(new URL("./baz.ts", import.meta.url));\nvoid w;\n',
      );

      const errors = checkRendererWorkerErrorHandlers(dir);
      assert.equal(errors.length, 2);
      assert.match(errors.join("\n"), /missing-helper\.ts.*attachWorkerErrorHandlers/);
      assert.match(errors.join("\n"), /window-worker\.ts.*attachWorkerErrorHandlers/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags a new D1 migration without its own four-digit number, and never one that main already has", () => {
    const dir = makeTempDir();
    try {
      const add = (app, file) => {
        fs.mkdirSync(path.join(dir, "apps", app, "migrations"), { recursive: true });
        fs.writeFileSync(path.join(dir, "apps", app, "migrations", file), "SELECT 1;\n");
      };
      for (const file of ["0070_a.sql", "0070_b.sql", "0154_a.sql"]) add("account-directory", file);
      add("push-relay", "0070_a.sql");
      const onMain = new Set(["account-directory/migrations/0070_a.sql", "account-directory/migrations/0070_b.sql", "push-relay/migrations/0070_a.sql"].map((file) => `apps/${file}`));
      assert.deepEqual(checkD1MigrationNumbers(dir, onMain), []);
      add("account-directory", "0070_c.sql");
      add("account-directory", "0154_b.sql");
      add("push-relay", "0070_b.sql");
      add("webhook-relay", "154_a.sql");
      add("webhook-relay", "add_index.sql");
      onMain.add("apps/account-directory/migrations/0154_a.sql");
      const errors = checkD1MigrationNumbers(dir, onMain);
      assert.equal(errors.length, 5);
      assert.match(errors[1], /0154_b\.sql: 0154_a\.sql has the same number/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags a web surface whose deploy filter or trigger misses a file that it bundles", () => {
    const dir = makeTempDir();
    try {
      const write = (rel, content) => {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      };
      const workflow = (triggers, webclient) => write(".github/workflows/deploy-web.yml", [
        "on:", "  push:", "    paths:", ...triggers.map((glob) => `      - "${glob}"`),
        "          filters: |",
        "            website:", '              - "apps/web/**"',
        "            webclient:", ...webclient.map((glob) => `              - "${glob}"`), "",
        "            relay:", '              - "apps/relay/**"', "  website:", "",
      ].join("\r\n"));
      const triggers = ["apps/web/**", "apps/relay/**", "apps/desktop/src/renderer/**", "apps/desktop/gate.config.cjs", "apps/shared/*.ts"];
      const webclient = ["apps/desktop/src/renderer/**", "apps/desktop/gate.config.cjs", "apps/shared/*.ts"];
      write("apps/web/src/main.tsx", "export {};\n");
      write("apps/web/src/entry-server.tsx", "export {};\n");
      write("apps/web/vite.config.ts", "export {};\n");
      write("apps/relay/wrangler.jsonc", '{\n  "main": "src/index.ts"\n}\n');
      write("apps/relay/src/index.ts", 'import type { A } from "../../shared/types";\nimport { type B } from "../../shared/types";\nexport const text = `\nimport "../../gone";\n`;\n');
      write("apps/desktop/src/renderer/webclient/linkStatus/main.ts", "export {};\n");
      write("apps/desktop/src/renderer/webclient/main.tsx", 'import "./gate.css";\nconst plans = import("../../../../shared/plans");\n');
      write("apps/desktop/src/renderer/webclient/gate.css", '@config "../../../gate.config.cjs";\n');
      write("apps/desktop/gate.config.cjs", "module.exports = {};\n");
      write("apps/shared/plans.ts", "export {};\n");
      write("apps/shared/types.ts", "export type A = 1;\nexport type B = 2;\n");
      workflow(triggers, webclient);
      assert.deepEqual(checkDeployWebPaths(dir), []);

      // A helper imported only by Vite can change the published site too.
      write("apps/web/vite.config.ts", 'import "../shared/plans";\n');
      assert.match(checkDeployWebPaths(dir).join("\n"), /website .*apps\/shared\/plans\.ts/);
      write("apps/web/vite.config.ts", "export {};\n");

      for (const missing of ["apps/desktop/gate.config.cjs", "apps/shared/*.ts"]) {
        workflow(triggers, webclient.filter((glob) => glob !== missing));
        assert.equal(checkDeployWebPaths(dir).length, 1, `filter without ${missing}`);
        workflow(triggers.filter((glob) => glob !== missing), webclient);
        assert.equal(checkDeployWebPaths(dir).length, 1, `trigger without ${missing}`);
      }
      // One folder level is less than the whole folder.
      workflow(["apps/relay/*", ...triggers.filter((glob) => glob !== "apps/relay/**")], webclient);
      assert.equal(checkDeployWebPaths(dir).length, 1);

      // An import that the check cannot follow is an error, not silence.
      workflow(triggers, webclient);
      write("apps/relay/src/index.ts", 'import "./gone";\n');
      assert.equal(checkDeployWebPaths(dir).length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags a bare app.getVersion() and accepts reads that name the version they mean", () => {
    const dir = makeTempDir();
    try {
      const write = (rel, content) => {
        const full = path.join(dir, "apps", "desktop", "src", rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      };
      write("main/bootShimEntry.ts", "const shellVersion = app.getVersion();\n");
      write("main/bare.test.ts", "expect(app.getVersion()).toBe('1');\n");
      write(
        "main/wrapped.ts",
        [
          "// app.getVersion() in a comment",
          'const note = "app.getVersion() in a string";',
          "const hint = `app.getVersion() in a template's text`;",
          'const code = "${app.getVersion()}";',
          "const a = effectiveAppVersion(app.getVersion());",
          "const b = shellAppVersion (\n  app.getVersion(),\n);",
          'const c = effectiveAppVersion(app.getVersion?.() ?? "0.0.0");',
          'const d = shellAppVersion(typeof app?.getVersion === "function" ? app.getVersion() : "0.0.0");',
        ].join("\n"),
      );
      assert.deepEqual(checkAppVersionReads(dir), []);

      const bare = [
        "const a = { appVersion: app.getVersion() };",
        "const b = app.getVersion?.() ?? null;",
        "const c = `Couldn't read ${app.getVersion()}, it isn't there`;",
        "const d = other(effectiveAppVersion(x), app.getVersion());",
        "const e = `a ${`b` + app.getVersion() + `c`} d`;",
        "const f = `\n'${app.getVersion()}'\n`;",
        "const g = `it's` + app.getVersion() + 'b';",
        "const h = x.replace(/`/g, '');\nconst i = app.getVersion();",
        "const j = /[\"/]/; other(app.getVersion(), \"x\");",
      ];
      bare.forEach((line, index) => write(`preload/bare${index}.ts`, `${line}\n`));
      // A second root: the check reads each folder once per run.
      const second = path.join(dir, "second");
      fs.mkdirSync(second);
      fs.renameSync(path.join(dir, "apps"), path.join(second, "apps"));
      const errors = checkAppVersionReads(second);
      assert.equal(errors.length, bare.length);
      bare.forEach((_, index) => assert.ok(errors.some((e) => e.includes(`src/preload/bare${index}.ts`))));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags unauthorized account server env reads including comment-separated tokens", () => {
    const dir = makeTempDir();
    try {
      const write = (rel, content) => {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      };
      write(
        "apps/ade-cli/src/services/account/sharedAccountAuthService.ts",
        "export const base = process.env.ADE_ACCOUNT_DIRECTORY_URL;\nexport const bad = projectRoot;\n",
      );
      write(
        "apps/ade-cli/src/services/account/accountAuthService.ts",
        "export const ok = process.env.CLERK_ISSUER;\n",
      );
      write(
        "apps/ade-cli/src/commented.ts",
        "// process.env.ADE_ACCOUNT_DIRECTORY_URL\n/* env?.CLERK_JWKS_URL */\nexport const clean = 1;\n",
      );
      write(
        "apps/ade-cli/src/rogue1.ts",
        "export const u = process.env/* comment */.ADE_ACCOUNT_DIRECTORY_URL;\n",
      );
      write(
        "apps/desktop/src/main/rogue2.ts",
        "export const id = env?.CLERK_OAUTH_CLIENT_ID;\n",
      );
      write(
        "apps/desktop/src/main/rogue3.ts",
        "export const split1 = process.env.ADE_ACCOUNT/*split*/_DIRECTORY_URL;\n",
      );
      write(
        "apps/ade-cli/src/rogue4.ts",
        "export const split2 = env.CL/*split*/ERK_ISSUER;\n",
      );
      const errors = checkAccountAddressSource(dir);
      assert.equal(errors.length, 5);
      assert.ok(errors.some((e) => e.includes("sharedAccountAuthService.ts") && e.includes("projectRoot")));
      assert.ok(errors.some((e) => e.includes("rogue1.ts")));
      assert.ok(errors.some((e) => e.includes("rogue2.ts")));
      assert.ok(errors.some((e) => e.includes("rogue3.ts")));
      assert.ok(errors.some((e) => e.includes("rogue4.ts")));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("asks for Copilot's MCP sign-ins to stay in memory, a comment aside", () => {
    const dir = makeTempDir();
    try {
      const file = path.join(dir, "apps/desktop/src/main/services/chat/copilotSdkWorker.ts");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'mcp: { oauthTokenStorage: "in-memory" }\n');
      assert.deepEqual(checkCopilotMcpSignInsInMemory(dir), []);
      fs.writeFileSync(file, 'mcp: { // oauthTokenStorage: "in-memory"\n}\n');
      assert.equal(checkCopilotMcpSignInsInMemory(dir).length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bypasses renderer worker prefilter when block comments split tokens", () => {
    const dir = makeTempDir();
    try {
      const write = (rel, content) => {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      };
      write(
        "apps/desktop/src/renderer/lib/workerErrors.ts",
        'export function attachWorkerErrorHandlers(w: Worker) { w.addEventListener("error", (e) => { e.preventDefault(); }); w.addEventListener("messageerror", () => {}); return w; }\n',
      );
      write(
        "apps/desktop/src/renderer/commented.ts",
        "/* new Worker(new URL('./a.ts', import.meta.url)) */\nexport const ok = 1;\n",
      );
      write(
        "apps/desktop/src/renderer/split-worker.ts",
        'const w = new Wo/*split*/rker(new URL("./b.ts", import.meta.url));\nvoid w;\n',
      );
      const errors = checkRendererWorkerErrorHandlers(dir);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /split-worker\.ts/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags project-folder settings reads while ignoring unrelated config references", () => {
    const dir = makeTempDir();
    try {
      const write = (rel, content) => {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      };
      write("apps/desktop/src/main/clean.ts", 'export const p = path.join(homeDir, "other.yaml");\n');
      write("apps/desktop/src/main/bad1.ts", 'export const a = path.join(adeDir, "local.yaml");\n');
      write("apps/ade-cli/src/bad2.ts", 'export const b = `${root}/.daex/lane-template-secrets.json`;\n');
      const errors = checkNoSettingsFromProjectFolder(dir);
      assert.equal(errors.length, 2);
      assert.ok(errors.some((e) => e.includes("bad1.ts:1:")));
      assert.ok(errors.some((e) => e.includes("bad2.ts:1:")));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates settings map pages, scopes, and rendered card anchors via shared renderer cache", async () => {
    const dir = makeTempDir();
    try {
      const write = (rel, content) => {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      };
      const entries = Array.from({ length: 100 }, (_, i) => [
        "  {",
        `    id: "general.setting-${i}",`,
        '    tab: "general",',
        `    anchor: "${i === 99 ? "missing-anchor" : i === 98 ? "other-component-anchor" : `card-${i}`}",`,
        '    scope: "app",',
        '    group: "General",',
        "  },",
      ].join("\n"));
      write(
        "apps/desktop/src/shared/settingsManifest.ts",
        `export const SETTINGS_TAB_IDS = [\n  "general",\n] as const;\nexport const SETTINGS_ENTRIES = [\n${entries.join("\n")}\n];\n`,
      );
      write(
        "docs/features/onboarding-and-settings/settings-map.md",
        "| `general` | General | `app` |\n",
      );
      write(
        "apps/desktop/src/renderer/components/settings/GeneralPage.tsx",
        Array.from({ length: 98 }, (_, i) => `const c${i} = "card-${i}";`).join("\n"),
      );
      // Anchor outside settings/ must still be discovered; browserMock must still be ignored.
      write(
        "apps/desktop/src/renderer/components/other/Widget.tsx",
        'export const id = "other-component-anchor";\n',
      );
      write(
        "apps/desktop/src/renderer/browserMock.ts",
        'export const ignored = "missing-anchor";\n',
      );
      const { cache } = await prewarmFileCachesAsync(dir);
      const errors = checkSettingsMap(dir, { cache });
      assert.equal(errors.length, 1);
      assert.match(errors[0], /setting-99.*#missing-anchor/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks iOS confirmationDialog, @AppStorage, and SVG arc flags via shared iOS cache", async () => {
    const dir = makeTempDir();
    try {
      const write = (rel, content) => {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      };
      write("apps/ios/ADE/Clean.swift", "// @AppStorage(\"k\")\n// .confirmationDialog(\"x\")\nstruct Clean {}\n");
      write("apps/ios/ADE/BadDialog.swift", "struct Bad { var body: some View { Text(\"x\").confirmationDialog(\"t\", isPresented: $a) {} } }\n");
      write("apps/ios/ADEWidgets/BadStorage.swift", "struct W { @AppStorage(\"foo.bar\") var x = 1 }\n");
      write("apps/ios/ADE/Icons/bad.svg", '<svg><path d="M0 0a1 1 0 012-3 1 1 0 012-3 1 1 0 012-3"/></svg>\n');
      write("apps/ios/ADE/Icons/good.svg", '<svg><path d="M0 0a1 1 0 0 1 2-3 1 1 0 0 1 2-3 1 1 0 0 1 2-3"/></svg>\n');

      const { cache } = await prewarmFileCachesAsync(dir);

      const dialogErrors = checkIosNoConfirmationDialogs(dir, { cache });
      assert.equal(dialogErrors.length, 1);
      assert.match(dialogErrors[0], /BadDialog\.swift/);

      const storageErrors = checkIosNoAppStorage(dir, { cache });
      assert.equal(storageErrors.length, 1);
      assert.match(storageErrors[0], /BadStorage\.swift/);

      const svgErrors = checkIosSvgArcFlags(dir, { cache });
      assert.equal(svgErrors.length, 1);
      assert.match(svgErrors[0], /bad\.svg/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads fresh filesystem state across repeated standalone exported check calls on a mutated temp dir", () => {
    const dir = makeTempDir();
    try {
      const write = (rel, content) => {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      };

      // iOS checks must observe mutations in place across consecutive standalone calls.
      write("apps/ios/ADE/View.swift", "struct ViewA {}\n");
      write("apps/ios/ADE/icon.svg", '<svg><path d="M0 0a1 1 0 0 1 2-3 1 1 0 0 1 2-3 1 1 0 0 1 2-3"/></svg>\n');
      assert.deepEqual(checkIosNoAppStorage(dir), []);
      assert.deepEqual(checkIosNoConfirmationDialogs(dir), []);
      assert.deepEqual(checkIosSvgArcFlags(dir), []);

      write("apps/ios/ADE/View.swift", 'struct ViewA { @AppStorage("k") var x = 1; func f() { confirmationDialog("t") } }\n');
      write("apps/ios/ADE/icon.svg", '<svg><path d="M0 0a1 1 0 012-3 1 1 0 012-3 1 1 0 012-3"/></svg>\n');
      assert.equal(checkIosNoAppStorage(dir).length, 1);
      assert.equal(checkIosNoConfirmationDialogs(dir).length, 1);
      assert.equal(checkIosSvgArcFlags(dir).length, 1);

      // Account address & brain electron checks must observe mutations in place.
      write("apps/ade-cli/src/headlessLinearServices.ts", 'import { h } from "./helper";\nexport const x = h;\n');
      write("apps/ade-cli/src/helper.ts", "export const h = 1;\n");
      assert.deepEqual(checkAccountAddressSource(dir), []);
      assert.deepEqual(checkBrainServicesWithoutElectron(dir), []);

      write("apps/ade-cli/src/helper.ts", 'import { safeStorage } from "electron";\nexport const h = process.env.CLERK_ISSUER ?? safeStorage;\n');
      assert.equal(checkAccountAddressSource(dir).length, 1);
      assert.equal(checkBrainServicesWithoutElectron(dir).length, 1);

      // checkSettingsMap must also preserve exact recursive enumeration (e.g. non-.test. files under __tests__/) and observe mutations.
      const entries = Array.from({ length: 100 }, (_, i) => [
        "  {",
        `    id: "general.setting-${i}",`,
        '    tab: "general",',
        `    anchor: "card-${i}",`,
        '    scope: "app",',
        '    group: "General",',
        "  },",
      ].join("\n"));
      write(
        "apps/desktop/src/shared/settingsManifest.ts",
        `export const SETTINGS_TAB_IDS = [\n  "general",\n] as const;\nexport const SETTINGS_ENTRIES = [\n${entries.join("\n")}\n];\n`,
      );
      write("docs/features/onboarding-and-settings/settings-map.md", "| `general` | General | `app` |\n");
      write(
        "apps/desktop/src/renderer/components/settings/General.tsx",
        Array.from({ length: 99 }, (_, i) => `const c${i} = "card-${i}";`).join("\n"),
      );
      assert.equal(checkSettingsMap(dir).length, 1);
      write("apps/desktop/src/renderer/__tests__/fixtureHelper.ts", 'export const anchor = "card-99";\n');
      assert.deepEqual(checkSettingsMap(dir), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches synchronous walkers in prewarmFileCachesAsync including file symlinks when supported", async () => {
    const dir = makeTempDir();
    try {
      const write = (rel, content) => {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
        return full;
      };
      const externalSwift = write("external/Linked.swift", 'struct Linked { @AppStorage("k") var x = 1 }\n');
      const externalSvg = write("external/linked.svg", '<svg><path d="M0 0a1 1 0 012-3 1 1 0 012-3 1 1 0 012-3"/></svg>\n');
      const externalSkill = write("external/linked.md", "Costs 2 cr/min.\n");
      write("apps/ios/ADE/Base.swift", "struct Base {}\n");
      write("apps/desktop/resources/agent-skills/daex-test/SKILL.md", "# Clean skill\n");

      let symlinksCreated = false;
      try {
        fs.symlinkSync(externalSwift, path.join(dir, "apps/ios/ADE/Linked.swift"));
        fs.symlinkSync(externalSvg, path.join(dir, "apps/ios/ADE/linked.svg"));
        fs.symlinkSync(externalSkill, path.join(dir, "apps/desktop/resources/agent-skills/daex-test/linked.md"));
        symlinksCreated = true;
      } catch (err) {
        if (err?.code !== "EPERM" && err?.code !== "ENOTSUP") throw err;
      }

      const { cache, skillFiles } = await prewarmFileCachesAsync(dir);
      assert.deepEqual(checkIosNoAppStorage(dir, { cache }), checkIosNoAppStorage(dir));
      assert.deepEqual(checkIosSvgArcFlags(dir, { cache }), checkIosSvgArcFlags(dir));
      assert.deepEqual(checkAgentSkillFreshness(dir, { skillFiles }), checkAgentSkillFreshness(dir));

      if (symlinksCreated) {
        assert.equal(checkIosNoAppStorage(dir, { cache }).length, 1);
        assert.equal(checkIosSvgArcFlags(dir, { cache }).length, 1);
        // Skill walker uses entry.isFile(), so symlinked .md files are skipped in both sync and async paths.
        assert.deepEqual(checkAgentSkillFreshness(dir, { skillFiles }), []);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
