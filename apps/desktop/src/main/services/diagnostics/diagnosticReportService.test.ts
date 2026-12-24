import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  basicMachineHardware,
  recordedMachineHealth,
} from "../../../../../ade-cli/src/services/diagnostics/machineHealth";
import {
  collectDiagnosticReport,
  diagnosticReportRoots,
  resolveRevealableDiagnosticReport,
} from "./diagnosticReportService";
import { collectRemoteDiagnostics } from "./remoteDiagnosticsCollector";
import { MAX_DIAGNOSTIC_UPLOAD_BYTES } from "../../../shared/diagnosticsUpload";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-diag-report-"));
const emptyHome = path.join(tempRoot, "empty-home");
fs.mkdirSync(emptyHome, { recursive: true });

beforeEach(() => {
  // Isolate from the host machine's LaunchAgents / systemd user units so the
  // collector never spawns real `launchctl` / `log show` / `journalctl` commands.
  vi.spyOn(os, "homedir").mockReturnValue(emptyHome);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

// Never this machine's ADE home, logs, sync key or live process list: a
// report built from them carries whatever this machine holds.
function deps() {
  return {
    appVersion: "1.2.3",
    packageChannel: null,
    isPackaged: false,
    userDataPath: path.join(tempRoot, "userData"),
    reportsDir: path.join(tempRoot, "reports"),
    installId: "install-abc",
    env: {
      ADE_HOME: path.join(tempRoot, "adeHome-default"),
      HOME: emptyHome,
      XDG_CONFIG_HOME: path.join(emptyHome, ".config"),
    },
    readMachineHealth: async (runtimeDir: string) => recordedMachineHealth(runtimeDir),
    readMachineHardware: async () => basicMachineHardware(),
    runDiagnosticCommand: () => null,
    readOsProductVersion: async () => null,
  };
}

describe("collectDiagnosticReport", () => {
  it("includes a privacy-safe remote machine summary without raw target details", async () => {
    const { report } = await collectDiagnosticReport(
      {
        ...deps(),
        getRemoteRuntimeSnapshot: () => ({
          connections: [{
            state: "error",
            route: { kind: "tailnet", endpoint: "ws://192.168.1.240:8787" },
            target: {
              id: "studio-secret-id",
              name: "Mac Studio",
              hostname: "studio.tailnet.example",
            },
            projects: [{ projectId: "project-secret", rootPath: "/Users/arul/Projects/ADE" }],
            lastError: "connection timed out for studio-secret-id",
            lastErrorInfo: { kind: "generic", message: "connection timed out" },
          }],
        }),
      },
      { surface: "project_recovery", projectRoot: null },
    );

    expect(report).toContain("## Remote machines");
    expect(report).toContain("state=error; route=tailnet; projects=1; error=generic");
    expect(report).not.toMatch(/studio-secret-id|Mac Studio|studio\.tailnet|192\.168|project-secret|connection timed out/i);
  });

  // Regression: when the renderer named a project root main did not recognise,
  // the handler silently substituted the currently open project, so a report
  // about a failed open carried a different project's logs and diagnosis. It
  // now degrades to machine-level state — and has to SAY so, or the reader
  // draws conclusions from an absence they were never told about.
  it("renders caller notes about a degraded report alongside the machine ones", async () => {
    const { report } = await collectDiagnosticReport(deps(), {
      surface: "project_recovery",
      projectRoot: null,
      extraNotes: ["requested project root was not recognised; machine-level state only"],
    });

    expect(report).toContain("## Notes");
    expect(report).toContain("- requested project root was not recognised; machine-level state only");
  });

  // The other half of the same regression: refusing the renderer's root has to
  // mean the report is genuinely machine-scoped. If the collector still ran a
  // project diagnosis, the note would say "machine-level state only" over a
  // body that quietly carried the open project's recovery verdict.
  it("runs no project diagnosis at all for a machine-level report", async () => {
    const diagnoseProject = vi.fn(async () => ({ state: "healthy" }));

    const machineLevel = await collectDiagnosticReport(
      { ...deps(), diagnoseProject },
      { surface: "project_recovery", projectRoot: null },
    );

    expect(diagnoseProject).not.toHaveBeenCalled();
    expect(machineLevel.report).not.toContain("healthy");

    // ...and the project-scoped path is still wired, so the assertion above is
    // about the null root rather than a diagnosis that never runs.
    const projectRoot = path.join(tempRoot, "photon");
    fs.mkdirSync(projectRoot, { recursive: true });
    const scoped = await collectDiagnosticReport(
      { ...deps(), diagnoseProject },
      { surface: "project_recovery", projectRoot },
    );

    expect(diagnoseProject).toHaveBeenCalledTimes(1);
    expect(diagnoseProject).toHaveBeenCalledWith(projectRoot);
    expect(scoped.report).toContain("healthy");
  });

  it("still returns when the runtime never answers", async () => {
    // Both optional steps talk to the subsystem the user is reporting as
    // broken. A step that never settles used to hold the whole report, leaving
    // the "Report issue" button spinning forever.
    const projectRoot = fs.mkdtempSync(path.join(tempRoot, "project-"));
    const { report } = await collectDiagnosticReport(
      {
        ...deps(),
        stepTimeoutMs: 20,
        getLocalRuntimeStatus: () => new Promise<never>(() => {}),
        diagnoseProject: () => new Promise<never>(() => {}),
      },
      { surface: "project_recovery", projectRoot },
    );

    expect(report).toContain("## Notes");
  });

  // The step deadline is a race, and losing a race does not cancel a timer.
  // Every report used to leave one pending 8s timer per optional step behind
  // it -- unref'd, so it held nothing open, but still a handle the process is
  // carrying and enough to hang a fake-timer test that runs after it.
  it("cancels the step deadline once the step has answered", async () => {
    const projectRoot = fs.mkdtempSync(path.join(tempRoot, "project-"));
    vi.useFakeTimers();
    try {
      await collectDiagnosticReport(
        {
          ...deps(),
          stepTimeoutMs: 60_000,
          getLocalRuntimeStatus: async () => ({ state: "running" }),
          diagnoseProject: async () => ({ state: "healthy" }),
        },
        { surface: "project_recovery", projectRoot },
      );

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still returns when a collection step throws synchronously", async () => {
    const projectRoot = fs.mkdtempSync(path.join(tempRoot, "project-"));
    const { report } = await collectDiagnosticReport(
      {
        ...deps(),
        getLocalRuntimeStatus: () => {
          throw new Error("runtime module is not loaded");
        },
        diagnoseProject: () => {
          throw new Error("recovery service is gone");
        },
      },
      { surface: "project_recovery", projectRoot },
    );

    expect(report).toContain("## Notes");
  });

  it("omits the notes line when there is nothing to say", async () => {
    const { report } = await collectDiagnosticReport(deps(), {
      surface: "project_recovery",
      projectRoot: null,
    });

    expect(report).not.toContain("requested project root was not recognised");
  });

  // A machine-scoped report is the one a user reaches when nothing will open,
  // and it used to be the one missing `main.jsonl` — the desktop appended it
  // only when a project happened to be open. The evidence was on disk the
  // whole time.
  it("carries the last project's main.jsonl when no project is open", async () => {
    const adeHome = fs.mkdtempSync(path.join(tempRoot, "adeHome-"));
    const projectRoot = fs.mkdtempSync(path.join(tempRoot, "photon-"));
    const logsDir = path.join(projectRoot, ".ade", "transcripts", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, "main.jsonl"), '{"event":"deeplink.scheme_claimed"}\n', "utf8");
    fs.writeFileSync(path.join(logsDir, "ade-cli.jsonl"), '{"event":"cli.started"}\n', "utf8");
    fs.writeFileSync(
      path.join(adeHome, "projects.json"),
      JSON.stringify({
        version: 2,
        projects: [{ rootPath: projectRoot, lastOpenedAt: 7, catalogVisibility: "recent" }],
      }),
      "utf8",
    );

    const { report } = await collectDiagnosticReport(
      { ...deps(), env: { ADE_HOME: adeHome } },
      { surface: "project_recovery", projectRoot: null },
    );

    expect(report).toContain("### Desktop main (project)");
    expect(report).toContain("deeplink.scheme_claimed");
    expect(report).toContain("### DAEX CLI");
    expect(report).toContain("no project was open");
    // The project's absolute path must not ride along with its logs.
    expect(report).not.toContain(projectRoot);
  });

  // The fallback above still needs a project to have been opened once, and to
  // guess the right one. On a machine where none ever was, the main process's
  // own machine log is the only main-process evidence there is — and a report
  // from that machine used to contain none at all.
  it("carries the desktop's machine log with no project on the machine", async () => {
    const adeHome = fs.mkdtempSync(path.join(tempRoot, "adeHome-"));
    fs.mkdirSync(path.join(adeHome, "runtime"), { recursive: true });
    fs.writeFileSync(
      path.join(adeHome, "runtime", "desktop-main.jsonl"),
      '{"event":"desktop.main_started"}\n{"event":"deeplink.single_instance.lock_lost"}\n',
      "utf8",
    );

    const { report } = await collectDiagnosticReport(
      { ...deps(), env: { ADE_HOME: adeHome } },
      { surface: "project_recovery", projectRoot: null },
    );

    expect(report).toContain("### Desktop main (machine)");
    expect(report).toContain("desktop.main_started");
    expect(report).toContain("deeplink.single_instance.lock_lost");
    expect(report).toContain("no project is registered");
  });

  // The desktop and `ade report-issue` are meant to produce the same document;
  // the section that says what the background service was told to be is part
  // of it, present-or-noted, on every platform.
  it("always carries a background service definition section", async () => {
    const adeHome = fs.mkdtempSync(path.join(tempRoot, "adeHome-"));

    const { report } = await collectDiagnosticReport(
      { ...deps(), env: { ADE_HOME: adeHome } },
      { surface: "project_recovery", projectRoot: null },
    );

    expect(report).toContain("## Background service definition");
  });

  it("embeds awake remote brain logs without leaking private target names, and keeps sleeping cloud boxes asleep while capturing metadata", async () => {
    const cloudInstance = {
      id: "a37cloudbox1",
      name: "Secret Versic Cloud Box",
      status: "running",
      template: "ade@42",
      type: "vm",
      region: "us-east",
      resources: { cpu: 4, memory: 16, disk: 8 },
      url: "https://secret-cloud.example",
      pastDue: false,
      created: 1_700_000_000,
      statusReason: null,
      metadata: { ade_machine_key: "mk-secret-cloud-1" },
      autoSleep: true,
      idleTimeoutSeconds: 300,
      publicPorts: [],
      channel: "beta" as const,
      templateVersion: "ade@42",
      targetTemplate: "ade@42",
      updateState: null,
      updatedAt: 1_700_001_000_000,
    };
    const callConnectedMachine = vi.fn(async () => ({
      connected: true as const,
      value: {
        report: "# DAEX diagnostic report\n\n## Brain\nremote.disk_pressure_exhausted",
        truncated: false,
        machineId: "0123456789abcdef",
        appVersion: "1.2.151-beta.3",
        platform: "linux",
        arch: "x64",
        generatedAt: "2026-12-21T23:00:00.000Z",
      },
    }));

    const awake = await collectDiagnosticReport(
      {
        ...deps(),
        collectRemoteMachineDiagnostics: (hint) => collectRemoteDiagnostics(
          {
            getSnapshot: () => ({
              connectedCount: 1,
              updatedAt: Date.now(),
              connections: [{
                state: "connected",
                arch: "x64",
                version: "1.2.151-beta.3",
                route: { kind: "relay", endpoint: "wss://relay.example" },
                target: {
                  id: "target-cloud-secret",
                  name: "Secret Versic Cloud Box",
                  hostname: "a37cloudbox1",
                  transport: "paired",
                  pairedMachine: { hostIdentity: "host-1", machineKey: "mk-secret-cloud-1" },
                  sshUser: null,
                  port: null,
                  sshKeyPath: null,
                  lastSeenArch: "x64",
                  runtimeBinaryVersion: "1.2.151-beta.3",
                  lastConnectedAt: 1_700_002_000_000,
                },
                projects: [],
                lastError: null,
                lastAttemptedAt: null,
                connectedAt: 1_700_002_000_000,
              }],
            }),
            getCachedCloudInstances: () => [{ ...cloudInstance, status: "sleeping" }],
            callConnectedMachine,
          },
          hint,
        ),
      },
      { surface: "settings_manual", projectRoot: null },
    );

    expect(callConnectedMachine).toHaveBeenCalledTimes(1);
    expect(awake.report).toContain("## Remote machine context");
    expect(awake.report).toContain("Live remote logs: collected");
    expect(awake.report).toContain("cloudStatus=sleeping; cloudType=vm; region=us-east; resources=4cpu/16GB/8GB-disk");
    expect(awake.report).toContain("## Remote machine report (machine#");
    expect(awake.report).toContain("remote.disk_pressure_exhausted");
    expect(awake.report).not.toMatch(/Secret Versic Cloud Box|target-cloud-secret|mk-secret-cloud-1|a37cloudbox1|secret-cloud\.example/);

    // Sleeping cloud box: never calls RPC (never wakes), still records full cloud metadata.
    const sleepingRpc = vi.fn();
    const sleeping = await collectDiagnosticReport(
      {
        ...deps(),
        collectRemoteMachineDiagnostics: (hint) => collectRemoteDiagnostics(
          {
            getSnapshot: () => ({
              connectedCount: 0,
              updatedAt: Date.now(),
              connections: [{
                state: "idle",
                cloudResting: true,
                arch: "x64",
                version: "1.2.151-beta.3",
                target: {
                  id: "target-sleeping-1",
                  name: "Sleeping Box",
                  hostname: "a37cloudbox1",
                  transport: "paired",
                  pairedMachine: { hostIdentity: "host-1", machineKey: "mk-secret-cloud-1" },
                  sshUser: null,
                  port: null,
                  sshKeyPath: null,
                  lastSeenArch: "x64",
                  runtimeBinaryVersion: "1.2.151-beta.3",
                  lastConnectedAt: 1_700_002_000_000,
                },
                projects: [],
                lastError: null,
                lastAttemptedAt: null,
                connectedAt: null,
              }],
            }),
            getCachedCloudInstances: () => [{ ...cloudInstance, status: "sleeping" }],
            callConnectedMachine: sleepingRpc,
          },
          hint,
        ),
      },
      { surface: "settings_manual", projectRoot: null },
    );

    expect(sleepingRpc).not.toHaveBeenCalled();
    expect(sleeping.report).toContain("Live remote logs: asleep");
    expect(sleeping.report).toContain("cloudStatus=sleeping");
    expect(sleeping.report).toContain("resources=4cpu/16GB/8GB-disk");
    expect(sleeping.report).not.toContain("## Remote machine report");
  });

  it("trims JSONL-heavy embedded remote reports by JSON-encoded byte size and never sends non-cloud hostnames to cloud lookup", async () => {
    const jsonlLine = "{\"ts\":\"2026-12-21T23:00:00.000Z\",\"event\":\"brain.log\",\"path\":\"C:\\\\Users\\\\dev\\\\repo\",\"msg\":\"\\u001b[31merror\\\"quote\\\"\"}\n";
    const hugeRemote = jsonlLine.repeat(5_000);
    const readCloudInstance = vi.fn(async () => null);
    const { report } = await collectDiagnosticReport(
      {
        ...deps(),
        collectRemoteMachineDiagnostics: (hint) => collectRemoteDiagnostics(
          {
            getSnapshot: () => ({
              connectedCount: 1,
              updatedAt: Date.now(),
              connections: [{
                state: "connected",
                arch: "arm64",
                version: "1.2.151",
                target: {
                  id: "target-local-macmini",
                  name: "Mac Mini",
                  hostname: "macmini",
                  transport: "paired",
                  pairedMachine: { hostIdentity: "h-1", machineKey: "mk-local-1" },
                  sshUser: null,
                  port: null,
                  sshKeyPath: null,
                  lastSeenArch: "arm64",
                  runtimeBinaryVersion: "1.2.151",
                  lastConnectedAt: 1_700_002_000_000,
                },
                projects: [],
                lastError: null,
                lastAttemptedAt: null,
                connectedAt: 1_700_002_000_000,
              }],
            }),
            readCloudInstance,
            callConnectedMachine: async () => ({
              connected: true,
              value: { report: hugeRemote },
            }),
          },
          hint,
        ),
      },
      { surface: "settings_manual", projectRoot: null },
    );

    expect(readCloudInstance).not.toHaveBeenCalled();
    expect(report).toContain("kind=paired");
    expect(report).not.toContain("kind=cloud_linux");
    const payloadBytes = Buffer.byteLength(JSON.stringify({ report }), "utf8");
    expect(payloadBytes).toBeLessThanOrEqual(MAX_DIAGNOSTIC_UPLOAD_BYTES);
    expect(report).toContain("remote report truncated to fit upload budget");

    // A missing explicit remoteTargetId must never substitute another connected machine's logs.
    const unexpectedRpc = vi.fn();
    const missingExplicit = await collectDiagnosticReport(
      {
        ...deps(),
        collectRemoteMachineDiagnostics: (hint) => collectRemoteDiagnostics(
          {
            getSnapshot: () => ({
              connectedCount: 1,
              updatedAt: Date.now(),
              connections: [{
                state: "connected",
                arch: "arm64",
                version: "1.2.151",
                target: {
                  id: "other-connected-target",
                  name: "Other Machine",
                  hostname: "other-box",
                  transport: "paired",
                  pairedMachine: { hostIdentity: "h-2", machineKey: "mk-other" },
                  sshUser: null,
                  port: null,
                  sshKeyPath: null,
                  lastSeenArch: "arm64",
                  runtimeBinaryVersion: "1.2.151",
                  lastConnectedAt: 1_700_002_000_000,
                },
                projects: [],
                lastError: null,
                lastAttemptedAt: null,
                connectedAt: 1_700_002_000_000,
              }],
            }),
            callConnectedMachine: unexpectedRpc,
          },
          hint,
        ),
      },
      { surface: "notice", projectRoot: null, remoteTargetId: "removed-target-id" },
    );
    expect(unexpectedRpc).not.toHaveBeenCalled();
    expect(missingExplicit.report).toContain("Live remote logs: not_connected");
    expect(missingExplicit.report).not.toContain("## Remote machine report");
  });
});

describe("resolveRevealableDiagnosticReport", () => {
  // Regression: the reveal handler carried only the desktop's reports
  // directory, so "View" on every toast for a BRAIN send — the sends nobody
  // was present for, and therefore the ones most worth opening — threw.
  function roots() {
    const userDataDir = fs.mkdtempSync(path.join(tempRoot, "userData-"));
    const adeDir = fs.mkdtempSync(path.join(tempRoot, "adeHome-"));
    for (const dir of diagnosticReportRoots({ userDataDir, adeDir })) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return { userDataDir, adeDir, list: diagnosticReportRoots({ userDataDir, adeDir }) };
  }

  it("reveals a report written by either sender", () => {
    const { userDataDir, adeDir, list } = roots();
    const desktopReport = path.join(userDataDir, "diagnostic-reports", "ade-desktop.md");
    const brainReport = path.join(adeDir, "diagnostic-reports", "ade-brain.md");
    fs.writeFileSync(desktopReport, "# desktop", "utf8");
    fs.writeFileSync(brainReport, "# brain", "utf8");

    expect(resolveRevealableDiagnosticReport(list, desktopReport)).toBe(desktopReport);
    expect(resolveRevealableDiagnosticReport(list, brainReport)).toBe(brainReport);
  });

  it("refuses anything outside both reports directories", () => {
    const { adeDir, list } = roots();
    // A neighbour of a reports directory, a walk out of one, and an absolute
    // path the renderer simply invented.
    const neighbour = path.join(adeDir, "secrets", "credentials.json");
    fs.mkdirSync(path.dirname(neighbour), { recursive: true });
    fs.writeFileSync(neighbour, "{}", "utf8");

    expect(resolveRevealableDiagnosticReport(list, neighbour)).toBeNull();
    expect(
      resolveRevealableDiagnosticReport(
        list,
        path.join(adeDir, "diagnostic-reports", "..", "secrets", "credentials.json"),
      ),
    ).toBeNull();
    expect(resolveRevealableDiagnosticReport(list, path.join(os.homedir(), ".ssh", "id_rsa")))
      .toBeNull();
  });
});
