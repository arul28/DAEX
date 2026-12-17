import path from "node:path";

type JsonObject = Record<string, unknown>;

/**
 * Dedicated CLI parser and formatter for physical iPhone fast-path commands
 * (`daex apple devices --physical`, `daex apple run --on my-iphone`), Expo Go
 * physical-device SDK compatibility (`daex apple expo-compat`), and ephemeral
 * Metro preview tunnels (`daex apple expo-tunnel-start|stop`).
 *
 * Kept out of `cli.ts` so parallel Mobile v2 lanes stay conflict-free.
 */

export type AppleDeviceHelperHelpers = {
  readFlag: (args: string[], names: string[]) => boolean;
  readValue: (args: string[], names: string[]) => string | null;
  readNumberOption: (args: string[], names: string[]) => number | null | undefined;
  firstPositional: (args: string[]) => string | null;
  rootArgs: () => JsonObject;
  laneId: string | null;
};

export type AppleDeviceHelperPlan = {
  label: string;
  method: string;
  payload: JsonObject;
  formatter?: "apple-physical-devices" | "apple-physical-run";
  minTimeoutMs?: number | null;
  exitCodeFromResult?: (result: unknown) => number;
};

function unwrapActionResult(value: unknown): Record<string, unknown> | null {
  const rec = asRecord(value);
  if (!rec) return null;
  if (
    Object.prototype.hasOwnProperty.call(rec, "result")
    && (typeof rec.domain === "string" || typeof rec.action === "string" || Object.prototype.hasOwnProperty.call(rec, "statusHint"))
  ) {
    return asRecord(rec.result);
  }
  return rec;
}

export function tryBuildApplePhysicalDevicePlan(
  sub: string,
  args: string[],
  helpers: AppleDeviceHelperHelpers,
  timeouts: { runOnPhysicalDeviceMs?: number | null } = {},
): AppleDeviceHelperPlan | null {
  if ((sub === "devices" || sub === "list" || sub === "ls") && helpers.readFlag(args, ["--physical", "--iphone", "--attached"])) {
    return {
      label: "Physical Apple devices",
      method: "listPhysicalDevices",
      payload: {},
      formatter: "apple-physical-devices",
      exitCodeFromResult: (result) => (unwrapActionResult(result)?.supported === false ? 1 : 0),
    };
  }

  if (sub === "run") {
    const root = helpers.rootArgs();
    const target = helpers.readValue(args, ["--on", "--device", "--udid"]) ?? "my-iphone";
    const subpath = helpers.readValue(args, ["--path", "--app-dir"]);
    const appPath = helpers.readValue(args, ["--app", "--app-bundle", "--ipa"]);
    const bundleId = helpers.readValue(args, ["--bundle-id", "--bundle"]);
    const projectPath = helpers.readValue(args, ["--project", "--xcodeproj", "--workspace"]);
    const scheme = helpers.readValue(args, ["--scheme"]);
    const configuration = helpers.readValue(args, ["--configuration", "--config"]);
    const teamId = helpers.readValue(args, ["--team", "--team-id"]);
    const installOnly = helpers.readFlag(args, ["--install-only", "--no-launch"]);
    return {
      label: "Physical iPhone run",
      method: "runOnPhysicalDevice",
      formatter: "apple-physical-run",
      minTimeoutMs: timeouts.runOnPhysicalDeviceMs ?? null,
      exitCodeFromResult: (result) => (unwrapActionResult(result)?.ok === false ? 1 : 0),
      payload: {
        ...root,
        ...(helpers.laneId ? { laneId: helpers.laneId } : {}),
        target,
        ...(subpath ? { path: subpath.split(path.sep).join("/") } : {}),
        ...(appPath ? { appPath } : {}),
        ...(bundleId ? { bundleId } : {}),
        ...(projectPath ? { projectPath } : {}),
        ...(scheme ? { scheme } : {}),
        ...(configuration ? { configuration } : {}),
        ...(teamId ? { teamId } : {}),
        ...(helpers.readFlag(args, ["--no-save"]) ? { rememberDevice: false } : {}),
        ...(installOnly ? { installOnly: true } : {}),
      },
    };
  }

  if (sub === "expo-compat") {
    const root = helpers.rootArgs();
    const explicitPath = helpers.readValue(args, ["--path", "--app-dir"]);
    const rawPath = explicitPath ?? helpers.firstPositional(args);
    return {
      label: "Expo Go iPhone compatibility",
      method: "expoCheckPhysicalCompat",
      payload: {
        ...root,
        ...(helpers.laneId ? { laneId: helpers.laneId } : {}),
        ...(rawPath ? { path: rawPath.split(path.sep).join("/") } : {}),
      },
    };
  }

  if (sub === "expo-tunnel-start") {
    const root = helpers.rootArgs();
    const port = helpers.readNumberOption(args, ["--port"]);
    const explicitPath = helpers.readValue(args, ["--path", "--app-dir"]);
    const rawPath = explicitPath ?? helpers.firstPositional(args);
    return {
      label: "Expo Metro preview tunnel start",
      method: "expoTunnelStart",
      minTimeoutMs: 180_000,
      payload: {
        ...root,
        ...(helpers.laneId ? { laneId: helpers.laneId } : {}),
        ...(port != null ? { port } : {}),
        ...(rawPath ? { path: rawPath.split(path.sep).join("/") } : {}),
      },
    };
  }

  if (sub === "expo-tunnel-stop") {
    return {
      label: "Expo Metro preview tunnel stop",
      method: "expoTunnelStop",
      payload: {
        ...(helpers.laneId ? { laneId: helpers.laneId } : {}),
      },
    };
  }

  if (sub === "settle") {
    const device = helpers.readValue(args, ["--device", "--udid"]);
    const quietMs = helpers.readNumberOption(args, ["--quiet-ms", "--settle-ms"]);
    const timeoutMs = helpers.readNumberOption(args, ["--timeout-ms", "--timeout"]);
    const waitForChange = helpers.readFlag(args, ["--wait-for-change", "--after-change"]);
    return {
      label: "iOS simulator settle",
      method: "settle",
      minTimeoutMs: timeoutMs != null && Number.isFinite(timeoutMs) ? Math.max(10_000, Math.round(timeoutMs) + 5_000) : null,
      exitCodeFromResult: (result) => (unwrapActionResult(result)?.settled === false ? 1 : 0),
      payload: {
        ...(helpers.laneId ? { laneId: helpers.laneId } : {}),
        ...(device ? { deviceUdid: device } : {}),
        ...(quietMs != null ? { quietMs } : {}),
        ...(timeoutMs != null ? { timeoutMs } : {}),
        ...(waitForChange ? { waitForChange: true } : {}),
      },
    };
  }

  if (sub === "watch" || sub === "watch-frame") {
    const device = helpers.readValue(args, ["--device", "--udid"]);
    const timeoutMs = helpers.readNumberOption(args, ["--timeout-ms", "--timeout"]);
    const settleMs = helpers.readNumberOption(args, ["--settle-ms", "--quiet-ms"]);
    const sinceHash = helpers.readValue(args, ["--since-hash", "--hash"]);
    const sinceSeq = helpers.readNumberOption(args, ["--since-seq", "--seq"]);
    return {
      label: "iOS simulator watch frame",
      method: "watchFrame",
      minTimeoutMs: timeoutMs != null && Number.isFinite(timeoutMs) ? Math.max(10_000, Math.round(timeoutMs) + 5_000) : null,
      exitCodeFromResult: (result) => (unwrapActionResult(result)?.changed === false ? 1 : 0),
      payload: {
        ...(helpers.laneId ? { laneId: helpers.laneId } : {}),
        ...(device ? { deviceUdid: device } : {}),
        ...(timeoutMs != null ? { timeoutMs } : {}),
        ...(settleMs != null ? { settleMs } : {}),
        ...(sinceHash ? { sinceHash } : {}),
        ...(sinceSeq != null ? { sinceSeq } : {}),
      },
    };
  }

  // AX-only fast path: `daex apple snapshot --no-screenshot` explicitly skips
  // screenshot capture even on older helpers where geometry fallback would otherwise run.
  if (
    (sub === "snapshot" || sub === "look" || sub === "screen" || sub === "elements")
    && args.includes("--no-screenshot")
  ) {
    helpers.readFlag(args, ["--no-screenshot"]);
    const diff = helpers.readFlag(args, ["--diff"]);
    const device = helpers.readValue(args, ["--device", "--udid"]);
    return {
      label: "iOS simulator screen snapshot",
      method: "getScreenSnapshot",
      payload: {
        ...(helpers.laneId ? { laneId: helpers.laneId } : {}),
        ...helpers.rootArgs(),
        deviceUdid: device ?? null,
        includeScreenshot: false,
        ...(diff ? { diff: true } : {}),
      },
    };
  }

  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function formatApplePhysicalDevicesText(value: unknown): string {
  const rec = asRecord(value);
  if (!rec) return String(value ?? "");
  if (rec.supported === false) {
    return typeof rec.reason === "string" && rec.reason
      ? rec.reason
      : "Physical iPhone discovery requires macOS.";
  }
  const devices = Array.isArray(rec.devices) ? rec.devices.map(asRecord).filter((d): d is Record<string, unknown> => Boolean(d)) : [];
  const preferredUdid = typeof rec.preferredUdid === "string" ? rec.preferredUdid : null;
  if (devices.length === 0) {
    return typeof rec.reason === "string" && rec.reason
      ? rec.reason
      : "No paired physical iPhones found. Connect an iPhone via USB (or pair over Wi-Fi in Xcode), unlock it, and tap 'Trust This Computer'.";
  }
  const lines = [`Physical Apple devices (${devices.length}):`];
  for (const d of devices) lines.push(physicalDeviceLine(d, preferredUdid));
  return lines.join("\n");
}

/**
 * One phone, as `apple devices --physical` and `apple run` both list it: its
 * link and whether it can take a build now. `apple run` printed "(USB)" for a
 * phone that list called not reachable.
 */
function physicalDeviceLine(d: Record<string, unknown>, preferredUdid: string | null): string {
  const udid = String(d.udid ?? "");
  const star = preferredUdid && udid.toLowerCase() === preferredUdid.toLowerCase() ? " (default)" : "";
  // A phone with no link says so in words, never "unknown"; its model tells two "iPhone"s apart.
  const conn = d.connectionType === "localNetwork" ? "Wi-Fi" : d.connectionType === "wired" ? "USB" : "not connected";
  const osText = [
    typeof d.model === "string" && d.model ? d.model : null,
    d.osVersion ? `${String(d.platform ?? "iOS")} ${String(d.osVersion)}` : String(d.platform ?? "iOS"),
  ].filter(Boolean).join(", ");
  const status = typeof d.readinessMessage === "string" && d.readinessMessage
    ? ` — ${d.readinessMessage}`
    : ` — ${String(d.readiness ?? "ready")}`;
  return `  • ${String(d.name ?? udid)}${star} [${udid}] (${osText}, ${conn})${status}`;
}

export function formatApplePhysicalRunText(value: unknown): string {
  const rec = asRecord(value);
  if (!rec) return String(value ?? "");
  const lines: string[] = [];
  if (typeof rec.message === "string" && rec.message) lines.push(rec.message);
  if (typeof rec.suggestion === "string" && rec.suggestion) lines.push(`Next step: ${rec.suggestion}`);
  const warnings = Array.isArray(rec.warnings) ? rec.warnings.filter((w): w is string => typeof w === "string") : [];
  for (const warning of warnings) lines.push(`Note: ${warning}`);
  const candidates = Array.isArray(rec.candidates) ? rec.candidates.map(asRecord).filter((c): c is Record<string, unknown> => Boolean(c)) : [];
  if (candidates.length > 0) {
    lines.push("Attached / paired iPhones:");
    for (const c of candidates) lines.push(physicalDeviceLine(c, null));
  }
  return lines.join("\n") || JSON.stringify(value, null, 2);
}
