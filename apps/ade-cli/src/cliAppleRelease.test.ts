import { describe, expect, it } from "vitest";
import { buildCliPlan, parseCliArgs } from "./cli";
import { DAEX_CLOUD_WHERE_KEY } from "../../desktop/src/shared/whereScope";
import { assertAppleReleasePlatform, cloudReleaseDryRunResult, cloudReleaseTeamRefusal, parseAppleReleaseFlags, parseCloudAppleReleaseFlags } from "./cliAppleRelease";
import { cloudMachineAppleCommand } from "./cliCloudIphone";
import { extractMachineTargeting } from "./cliMachineTargeting";

describe("cliAppleRelease routing and platform contracts", () => {
  it("routes --machine cloud to cloud iphone release and preserves peer Mac targeting", () => {
    expect(cloudMachineAppleCommand(["apple", "release", "--machine", "cloud", "--scheme", "Demo"])).toEqual([
      "release",
      "--scheme",
      "Demo",
    ]);

    const parsed = parseCliArgs(["apple", "release", "--machine", "Mac Studio", "--export-only"]);
    const peer = extractMachineTargeting(parsed);
    expect(peer.options.machine).toBe("Mac Studio");
    expect(peer.command).toEqual(["apple", "release", "--export-only"]);
  });

  it("refuses local release on Windows/Linux without --machine, but allows --machine <Mac> from Windows", () => {
    const err = (msg: string) => new Error(msg);
    expect(() => assertAppleReleasePlatform({ platform: "win32", targetMachine: null, createUsageError: err })).toThrow(
      /--machine "<Mac>".*--machine cloud/,
    );
    expect(() => assertAppleReleasePlatform({ platform: "linux", targetMachine: null, createUsageError: err })).toThrow(
      /requires macOS/,
    );
    expect(() => assertAppleReleasePlatform({ platform: "win32", targetMachine: "Mac Studio", createUsageError: err })).not.toThrow();
    expect(() => assertAppleReleasePlatform({ platform: "darwin", targetMachine: null, createUsageError: err })).not.toThrow();
  });

  it("exercises production CLI planner with trailing --project-root and rejects malformed flags or Windows absolute paths on peer Mac", () => {
    const parsed = parseCliArgs([
      "apple",
      "release",
      "--project-root",
      "/repo",
      "--path",
      "apps/mobile",
      "--scheme",
      "Mobile",
      "--export-only",
      "--dry-run",
    ]);
    // A folder of this computer cannot reach a peer Mac's release (it signed that Mac's own copy instead): refused.
    expect(() => buildCliPlan([...parsed.command], { ...parsed.options, machine: "Mac Studio" })).toThrow(/names a folder on this computer/);
    const peer = parseCliArgs(["apple", "release", "--path", "apps/mobile", "--scheme", "Mobile", "--export-only", "--dry-run"]);
    const plan = buildCliPlan(peer.command, { ...peer.options, machine: "Mac Studio" });
    expect(plan.kind).toBe("execute");
    if (plan.kind === "execute") {
      expect(plan.steps[0]?.params).toMatchObject({
        name: "run_ade_action",
        arguments: {
          domain: "ios_simulator",
          action: "release",
          args: expect.objectContaining({
            path: "apps/mobile",
            scheme: "Mobile",
            exportOnly: true,
            dryRun: true,
          }),
        },
      });
    }

    const err = (msg: string) => new Error(msg);
    for (const targetMachine of [null, "Mac Studio"]) {
      expect(() => parseAppleReleaseFlags([], { targetMachine, createUsageError: err })).toThrow(/TestFlight.*--upload.*lease release/);
      expect(parseAppleReleaseFlags(["--upload"], { targetMachine, createUsageError: err })).toEqual({ testflight: true });
    }
    // Malformed boolean flags & typos must NEVER silently turn into a real upload
    expect(() => parseAppleReleaseFlags(["--dry-run=true"], { createUsageError: err })).toThrow(/does not take a value/);
    expect(() => parseAppleReleaseFlags(["--dryrun"], { createUsageError: err })).toThrow(/unknown flag/);
    expect(() => parseAppleReleaseFlags(["--out", "--dry-run"], { createUsageError: err })).toThrow(/requires a value/);
    expect(() => parseAppleReleaseFlags(["--workspace", "A.xcworkspace", "--project", "A.xcodeproj"], { createUsageError: err })).toThrow(/not both/);
    expect(() => parseAppleReleaseFlags(["--export-only", "--testflight"], { createUsageError: err })).toThrow(/not both/);
    // Caller absolute paths (Windows or POSIX) must be rejected when forwarding to a peer Mac
    expect(() =>
      parseAppleReleaseFlags(["--path", "C:\\Users\\dev\\mobile"], { targetMachine: "Mac Studio", createUsageError: err }),
    ).toThrow(/absolute path/);
    expect(() =>
      parseAppleReleaseFlags(["--path", "/Users/dev/mobile"], { targetMachine: "Mac Studio", createUsageError: err }),
    ).toThrow(/absolute path/);
  });
});

describe("cloud release and peer Mac source contracts", () => {
  const err = (msg: string) => new Error(msg);

  it("parses apple release --machine cloud strictly", () => {
    expect(() => parseCloudAppleReleaseFlags([], { createUsageError: err })).toThrow(/TestFlight.*--upload/);
    expect(() => parseCloudAppleReleaseFlags(["--clean"], { createUsageError: err })).toThrow(/--upload/);
    expect(parseCloudAppleReleaseFlags(["--testflight"], { createUsageError: err })).toEqual({});
    expect(() => parseCloudAppleReleaseFlags(["--dryrun"], { createUsageError: err })).toThrow(/unknown flag/);
    expect(() => parseCloudAppleReleaseFlags(["--no-upload"], { createUsageError: err })).toThrow(/unknown flag/);
    expect(() => parseCloudAppleReleaseFlags(["--team"], { createUsageError: err })).toThrow(/requires a value/);
    // A cloud dry run only reads (App Store Connect, team, bundle ID); the Mac-only flags stay refused.
    expect(parseCloudAppleReleaseFlags(["--dry-run"], { createUsageError: err })).toEqual({ dryRun: true });
    expect(() => parseCloudAppleReleaseFlags(["--export-only"], { createUsageError: err })).toThrow(/only supported on a local or paired Mac/);
    expect(() => parseCloudAppleReleaseFlags(["apps/mobile"], { createUsageError: err })).toThrow(/unexpected argument/);
    expect(() => parseCloudAppleReleaseFlags(["--team", "Acme Mobile"], { createUsageError: err })).toThrow(/not an Apple Developer team ID/);
    expect(() => parseCloudAppleReleaseFlags(["--lane", "other"], { createUsageError: err, ownLaneId: "mine" })).toThrow(/not this shell's lane/);
    expect(() => parseCloudAppleReleaseFlags(["--team-id", "AAAAAAAAAA", "--team", "BBBBBBBBBB"], { createUsageError: err })).toThrow(/different teams|conflicts/);
    expect(parseCloudAppleReleaseFlags(["--upload", "--team-id", "ABCDE12345", "--config", "Release", "--path", "apps/mobile", "--lane", "mine"], { createUsageError: err, ownLaneId: "mine" }))
      .toEqual({ team: "ABCDE12345", configuration: "Release", path: "apps/mobile" });
  });

  it("refuses a cloud release when the project is bound to a non-default App Store Connect team", () => {
    const status = {
      connected: true,
      teams: [{ id: "issuer-a", teamName: "Acme", isDefault: true }, { id: "issuer-b", teamName: "Client Co" }],
      projectTeams: { "repo:github.com/client/app": "issuer-b" },
    };
    expect(cloudReleaseTeamRefusal(status, ["repo:github.com/client/app"])).toMatch(/bound to the App Store Connect team "Client Co"/);
    expect(cloudReleaseTeamRefusal(status, ["repo:github.com/acme/other"])).toBeNull();
    expect(cloudReleaseTeamRefusal({ ...status, projectTeams: { "repo:github.com/client/app": "issuer-a" } }, ["repo:github.com/client/app"])).toBeNull();
    expect(cloudReleaseTeamRefusal(null, [])).toMatch(/Nothing was uploaded|nothing was uploaded/);
    // Unconfirmed status is refused, never assumed to be the default team.
    expect(cloudReleaseTeamRefusal({ connected: false }, ["repo:github.com/client/app"])).toMatch(/nothing was uploaded/);
    expect(cloudReleaseTeamRefusal({ offHere: true }, ["repo:github.com/client/app"])).toMatch(/nothing was uploaded/);
  });

  it("checks cloud access to the signing key before a dry run or upload, even with one team", () => {
    const status = { connected: true, storage: "account", teams: [{ id: "issuer-a", isDefault: true }] };
    const where = { mode: "only", machines: ["laptop"] };
    const result = cloudReleaseDryRunResult({
      ascStatus: { ...status, where }, projectKeys: [],
      app: { root: "/app", stack: "swiftui-xcode", bundleIdentifier: "com.acme.mobile" },
      bundleIdFlag: null, teamIdFlag: null,
    });
    expect(result.ok).toBe(false);
    expect(result.checks).toContainEqual(expect.objectContaining({ status: "fail", detail: expect.stringContaining("DAEX Cloud") }));
    expect(cloudReleaseTeamRefusal({ ...status, storage: "device" }, [])).toBeTruthy();
    expect(cloudReleaseTeamRefusal({ ...status, where: { mode: "except", machines: [DAEX_CLOUD_WHERE_KEY] } }, [])).toBeTruthy();
    expect(cloudReleaseTeamRefusal({ ...status, where: { mode: "only", machines: [DAEX_CLOUD_WHERE_KEY] } }, [])).toBeNull();
  });

  it("treats --lane <this chat's lane> on a peer Mac build as the source and syncs the work copy", () => {
    const saved = process.env.ADE_LANE_ID;
    process.env.ADE_LANE_ID = "lane-src";
    try {
      const own = extractMachineTargeting(parseCliArgs(["apple", "release", "--machine", "Mac Studio", "--lane", "lane-src", "--path", "apps/mobile"]));
      expect(own.options.machineWorkCopy).toEqual({ sync: null, argv: null });
      expect(own.command).toEqual(["apple", "release", "--path", "apps/mobile"]);
      const other = extractMachineTargeting(parseCliArgs(["apple", "release", "--machine", "Mac Studio", "--lane", "lane-there"]));
      expect(other.options.machineWorkCopy).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.ADE_LANE_ID;
      else process.env.ADE_LANE_ID = saved;
    }
  });
});
