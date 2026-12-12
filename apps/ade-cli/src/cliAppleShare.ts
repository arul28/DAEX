import path from "node:path";

type JsonObject = Record<string, unknown>;

/**
 * Dedicated CLI parser and formatter for `daex apple share` and
 * `daex apple share crashes` (native AppDrop share provider + unsigned ARM64
 * `.ipa` builder across macOS, Windows, and Linux).
 *
 * Kept out of `cli.ts` so parallel Mobile v2 lanes stay conflict-free.
 */

export type AppleShareHelperHelpers = {
  readFlag: (args: string[], names: string[]) => boolean;
  readValue: (args: string[], names: string[]) => string | null;
  firstPositional: (args: string[]) => string | null;
  rootArgs: () => JsonObject;
  laneId: string | null;
};

export type AppleShareHelperPlan = {
  label: string;
  method: "plan" | "shareApp" | "shareCrashes" | "shareCrashesDownload";
  payload: JsonObject;
  formatter: "apple-share" | "apple-share-crashes";
  minTimeoutMs?: number | null;
};

export function tryBuildAppleSharePlan(
  sub: string,
  args: string[],
  helpers: AppleShareHelperHelpers,
  timeouts: { shareAppMs?: number | null } = {},
): AppleShareHelperPlan | null {
  if (sub !== "share") return null;

  // The generic value reader accepts another flag as a value. Do this before
  // consuming anything, so "--label --dry-run" can never publish.
  const switches = new Set(["--dry-run", "--cloud", "--clean", "--new", "--new-link", "--force", "-f"]);
  for (const [index, token] of args.entries()) {
    if (token === "--") throw new Error("apple share does not accept --.");
    if (!token.startsWith("-") || switches.has(token)) continue;
    const eq = token.indexOf("=");
    const value = eq < 0 ? args[index + 1] : token.slice(eq + 1);
    if (!value?.trim() || (eq < 0 && value.startsWith("-"))) {
      throw new Error(`Unknown apple share flag or missing value: ${token.split("=")[0]}.`);
    }
  }
  const rejectLeftovers = () => {
    if (!args.length) return;
    const flag = args.find((arg) => arg.startsWith("-"));
    throw new Error(flag ? `Unknown or repeated apple share flag: ${flag.split("=")[0]}.` : "Unexpected apple share argument.");
  };

  // `daex apple share crashes [link-or-id] [--out <dir>] [--key <manageKey>]`
  if (args[0]?.toLowerCase() === "crashes") {
    args.shift();
    // Consume ALL recognized options (including root options) BEFORE reading positionals.
    const root = helpers.rootArgs();
    const outDir = helpers.readValue(args, ["--out", "--dir"]);
    const manageKey = helpers.readValue(args, ["--key", "--manage-key"]);
    const explicitLink = helpers.readValue(args, ["--link", "--drop", "--id"]);
    const link = explicitLink ?? helpers.firstPositional(args);
    rejectLeftovers();
    return {
      label: outDir ? "AppDrop crash reports download" : "AppDrop crash reports",
      method: outDir ? "shareCrashesDownload" : "shareCrashes",
      formatter: "apple-share-crashes",
      payload: {
        ...root,
        ...(helpers.laneId ? { laneId: helpers.laneId } : {}),
        ...(link ? { link } : {}),
        ...(manageKey ? { manageKey } : {}),
        ...(outDir ? { outDir } : {}),
      },
    };
  }

  // `daex apple share [App.ipa] [--path <dir>] [--scheme <name>] [--cloud] [--label <branch>] [--new] [--update <link>]`
  // Consume ALL recognized options & flags BEFORE reading positionals so option
  // values like `--scheme Demo` or `--label dev --cloud` are never mistaken for paths.
  const root = helpers.rootArgs();
  const explicitIpa = helpers.readValue(args, ["--ipa"]);
  const appPath = helpers.readValue(args, ["--path", "--app-dir"]);
  const scheme = helpers.readValue(args, ["--scheme"]);
  const configuration = helpers.readValue(args, ["--configuration", "--config"]);
  const xcode = helpers.readValue(args, ["--xcode"]);
  const label = helpers.readValue(args, ["--label"]);
  const updateLink = helpers.readValue(args, ["--update"]);
  const manageKey = helpers.readValue(args, ["--key", "--manage-key"]);
  const dryRun = helpers.readFlag(args, ["--dry-run"]);
  const preferCloud = helpers.readFlag(args, ["--cloud"]);
  const clean = helpers.readFlag(args, ["--clean"]);
  const forceNewLink = helpers.readFlag(args, ["--new", "--new-link"]);
  const force = helpers.readFlag(args, ["--force", "-f"]);
  const positional = helpers.firstPositional(args);
  rejectLeftovers();
  if (positional?.toLowerCase() === "crashes") throw new Error("Put crashes immediately after share.");
  if (positional != null && (!positional.trim() || (/\.ipa$/i.test(positional) ? explicitIpa : appPath))) {
    throw new Error("Pass one app path or .ipa.");
  }
  if (forceNewLink && updateLink) throw new Error("Choose --new or --update.");
  const ipaPath = explicitIpa ?? (positional && /\.ipa$/i.test(positional) ? positional : null);
  const resolvedSubPath = appPath ?? (positional && !/\.ipa$/i.test(positional) ? positional : null);

  // A runtime predating previews ignores unknown payload fields. Never send
  // shareApp for a dry run, and never forward management credentials to plan.
  if (dryRun) {
    return {
      label: "AppDrop preview",
      method: "plan",
      formatter: "apple-share",
      payload: {
        ...root,
        ...(helpers.laneId ? { laneId: helpers.laneId } : {}),
        intent: "share",
        dryRun: true,
        path: resolvedSubPath,
        ipaPath,
        scheme,
        configuration,
        preferCloud,
        forceNewLink,
        updateLink: updateLink?.split("#")[0] ?? null,
      },
    };
  }

  return {
    label: "AppDrop iPhone share",
    method: "shareApp",
    formatter: "apple-share",
    minTimeoutMs: timeouts.shareAppMs ?? null,
    payload: {
      ...root,
      ...(helpers.laneId ? { laneId: helpers.laneId } : {}),
      ...(ipaPath ? { ipaPath } : {}),
      ...(resolvedSubPath ? { path: resolvedSubPath.split(path.sep).join("/") } : {}),
      ...(scheme ? { scheme } : {}),
      ...(configuration ? { configuration } : {}),
      ...(xcode ? { xcode } : {}),
      ...(label ? { label } : {}),
      ...(updateLink ? { updateLink } : {}),
      ...(manageKey ? { manageKey } : {}),
      ...(preferCloud ? { preferCloud: true } : {}),
      ...(clean ? { clean: true } : {}),
      ...(forceNewLink ? { forceNewLink: true } : {}),
      ...(force ? { force: true } : {}),
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function formatAppleShareText(value: unknown): string {
  const rec = asRecord(value);
  if (!rec) return String(value ?? "");
  if (rec.dryRun === true) {
    return [
      `Dry run · AppDrop · ${rec.route} · ${rec.target}`,
      `${rec.machine} · ${rec.ipaPath ?? rec.appRoot}`,
      ...(rec.scheme ? [`Scheme: ${rec.scheme}`] : []),
      "Nothing built or published.",
    ].join("\n");
  }
  if (rec.intent === "share") return "Preview unavailable on this runtime. Nothing published.";
  const lines: string[] = [];
  const shareUrl = typeof rec.shareUrl === "string" ? rec.shareUrl : "";
  const appName = typeof rec.appName === "string" ? rec.appName : "App";
  const bundleId = typeof rec.bundleId === "string" ? rec.bundleId : "";
  const updatedExisting = rec.updatedExisting === true;
  const revision = typeof rec.revision === "number" ? rec.revision : 1;

  lines.push(`${updatedExisting ? "Updated" : "Created"} AppDrop share link for ${appName}${bundleId ? ` (${bundleId})` : ""} (rev ${revision}):`);
  if (shareUrl) lines.push(`  ${shareUrl}`);
  if (typeof rec.builtOn === "string" && rec.builtOn !== "prebuilt") {
    const source = rec.builtOn === "local-mac" ? "local Mac (0 cloud credits)" : "DAEX Cloud unsigned .ipa runner (0 cloud iPhone minutes)";
    lines.push(`Built on: ${source}`);
  }
  if (typeof rec.transparentNotice === "string" && rec.transparentNotice) {
    lines.push("", rec.transparentNotice);
  }
  if (typeof rec.vaultSaveWarning === "string" && rec.vaultSaveWarning) {
    lines.push("", `Warning: ${rec.vaultSaveWarning}`);
  }
  if (typeof rec.recoveryManageUrl === "string" && rec.recoveryManageUrl) {
    lines.push(`Recovery link (save this): ${rec.recoveryManageUrl}`);
  }
  const warnings = Array.isArray(rec.entitlementWarnings)
    ? rec.entitlementWarnings.map(asRecord).filter((w): w is Record<string, unknown> => Boolean(w))
    : [];
  if (warnings.length > 0) {
    lines.push("", "Free Apple ID capability warnings:");
    for (const w of warnings) {
      lines.push(`  ! ${String(w.title ?? w.kind)}: ${String(w.detail ?? "")}`);
    }
  }
  const steps = Array.isArray(rec.iphoneSetupSteps)
    ? rec.iphoneSetupSteps.filter((s): s is string => typeof s === "string")
    : [];
  if (steps.length > 0) {
    lines.push("", "First-time iPhone install steps:");
    steps.forEach((step, idx) => lines.push(`  ${idx + 1}. ${step}`));
  }
  return lines.join("\n");
}

export function formatAppleShareCrashesText(value: unknown): string {
  const rec = asRecord(value);
  if (!rec) return String(value ?? "");
  const crashes = Array.isArray(rec.crashes) ? rec.crashes.map(asRecord).filter((c): c is Record<string, unknown> => Boolean(c)) : [];
  if (crashes.length === 0) {
    const hint = typeof rec.syncHint === "string" ? ` ${rec.syncHint}` : "";
    return `No crash reports yet for ${String(rec.shareUrl ?? rec.dropId ?? "this AppDrop link")}.${hint}`;
  }
  const lines = [`Crash reports (${crashes.length}) for ${String(rec.shareUrl ?? rec.dropId)}:`];
  for (const c of crashes) {
    const meta = [c.appVersion ? `v${String(c.appVersion)}` : null, c.deviceModel ? String(c.deviceModel) : null, c.osVersion ? `iOS ${String(c.osVersion)}` : null]
      .filter(Boolean)
      .join(", ");
    lines.push(`  • ${String(c.date ?? "")}  ${String(c.tester ?? "tester")}  ${String(c.name ?? "")}${meta ? ` (${meta})` : ""}`);
    if (typeof c.savedPath === "string" && c.savedPath) {
      lines.push(`    saved: ${c.savedPath}`);
    }
  }
  return lines.join("\n");
}
