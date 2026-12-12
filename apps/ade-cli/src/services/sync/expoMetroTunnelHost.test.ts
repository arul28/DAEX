import { describe, expect, it } from "vitest";
import { createExpoMetroTunnelHost, rewriteExpoManifestLoopback } from "./expoMetroTunnelHost";
import { tryBuildAppleSharePlan } from "../../cliAppleShare";
import { tryBuildApplePhysicalDevicePlan } from "../../cliAppleDevice";
import { firstPositional, readFlag, readNumberOption, readValue } from "../../cli";

describe("expoMetroTunnelHost & CLI apple helpers contract", () => {
  it("rewrites Metro loopback URLs in manifests to the public ephemeral tunnel URL and keeps status secret-free", () => {
    const publicBase = "https://relay.ade-app.dev/e/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const manifest = JSON.stringify({
      hostUri: "127.0.0.1:8081",
      bundleUrl: "http://127.0.0.1:8081/index.bundle?platform=ios",
      wsUrl: "ws://127.0.0.1:8081/hot",
      expUrl: "exp://localhost:8081",
    });
    const rewritten = rewriteExpoManifestLoopback(manifest, 8081, publicBase);
    expect(rewritten).not.toContain("127.0.0.1:8081");
    expect(rewritten).not.toContain("localhost:8081");
    expect(rewritten).toContain(`${publicBase}/index.bundle?platform=ios`);
    expect(rewritten).toContain(`wss://relay.ade-app.dev/e/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/hot`);
    expect(rewritten).toContain(`exps://relay.ade-app.dev/e/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb`);

    const host = createExpoMetroTunnelHost({
      getRelayEndpoint: () => ({ relayHttpUrl: "https://relay.ade-app.dev", machineKey: "a".repeat(32) }),
    });
    const opened = host.openTunnel({ laneId: "lane-1", port: 8081, metroPid: 4242, sdkMajor: 54, projectName: "Demo" });
    expect(opened).not.toBeNull();

    // Printable status must carry NO tokens or secret URLs.
    const status = host.getLanePreviewStatus("lane-1");
    expect(status).toEqual({
      active: true,
      sdkMajor: 54,
      projectName: "Demo",
      compatibleWithAppStoreExpoGo: null,
      mismatchReason: null,
    });
    expect(JSON.stringify(status)).not.toContain(opened!.token);

    // Controller-only link fetch returns the actual expUrl.
    const links = host.getLanePreviewLinks("lane-1");
    expect(links.expUrl).toBe(opened!.expUrl);

    // PID-scoped close ignores a stale PID and closes the matching PID.
    expect(host.closeLaneIfPid("lane-1", 9999)).toBe(false);
    expect(host.getLanePreviewStatus("lane-1")?.active).toBe(true);
    expect(host.closeLaneIfPid("lane-1", 4242)).toBe(true);
    expect(host.getLanePreviewStatus("lane-1")).toBeNull();
  });

  it("parses apple share and physical device flags before positionals and maps exit codes on failure", () => {
    const makeHelpers = () => ({
      readFlag,
      readValue,
      readNumberOption,
      firstPositional,
      rootArgs: () => ({}),
      laneId: "lane-1",
      createUsageError: (message: string) => new Error(message),
    });

    const schemePlan = tryBuildAppleSharePlan("share", ["--scheme", "Demo"], makeHelpers());
    expect(schemePlan?.method).toBe("shareApp");
    expect(schemePlan?.payload.scheme).toBe("Demo");
    expect(schemePlan?.payload.path).toBeUndefined();

    const cloudPlan = tryBuildAppleSharePlan("share", ["--label", "dev", "--cloud"], makeHelpers());
    expect(cloudPlan?.payload.label).toBe("dev");
    expect(cloudPlan?.payload.preferCloud).toBe(true);
    expect(cloudPlan?.payload.path).toBeUndefined();

    // Crashes read vs write split.
    const listCrashes = tryBuildAppleSharePlan("share", ["crashes"], makeHelpers());
    expect(listCrashes?.method).toBe("shareCrashes");
    const dlCrashes = tryBuildAppleSharePlan("share", ["crashes", "--out", "./crashes"], makeHelpers());
    expect(dlCrashes?.method).toBe("shareCrashesDownload");
    expect(dlCrashes?.payload.outDir).toBe("./crashes");

    // Physical run/devices exit codes must return 1 on failure/unsupported.
    const runPlan = tryBuildApplePhysicalDevicePlan("run", ["--on", "my-iphone"], makeHelpers());
    expect(runPlan?.exitCodeFromResult?.({ ok: false })).toBe(1);
    expect(runPlan?.exitCodeFromResult?.({ ok: true })).toBe(0);
    const devPlan = tryBuildApplePhysicalDevicePlan("devices", ["--physical"], makeHelpers());
    expect(devPlan?.exitCodeFromResult?.({ supported: false })).toBe(1);
    expect(devPlan?.exitCodeFromResult?.({ supported: true })).toBe(0);
  });
});
