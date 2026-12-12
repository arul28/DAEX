import { describe, expect, it } from "vitest";
import { buildCliPlan, parseCliArgs } from "./cli";
import { assertAppleReleasePlatform, parseAppleReleaseFlags } from "./cliAppleRelease";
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
    const plan = buildCliPlan(parsed.command, { ...parsed.options, machine: "Mac Studio" });
    expect(plan.kind).toBe("execute");
    if (plan.kind === "execute") {
      expect(plan.steps[0]?.params).toMatchObject({
        name: "run_ade_action",
        arguments: {
          domain: "ios_simulator",
          action: "release",
          args: expect.objectContaining({
            projectRoot: "/repo",
            path: "apps/mobile",
            scheme: "Mobile",
            exportOnly: true,
            dryRun: true,
          }),
        },
      });
    }

    const err = (msg: string) => new Error(msg);
    // Malformed boolean flags & typos must NEVER silently turn into a real upload
    expect(() => parseAppleReleaseFlags(["--dry-run=true"], { createUsageError: err })).toThrow(/boolean flag/);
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
