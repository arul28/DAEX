import path from "node:path";
import { BRAND } from "../../desktop/src/shared/brand";
import { parseStrictFlags, type StrictFlagResult, type StrictFlagSpec } from "./cliStrictFlags";
import { formatBytes } from "./commands/setupRender";

type JsonObject = Record<string, unknown>;

/**
 * Dedicated CLI parser and formatter for `daex apple share` and
 * `daex apple share crashes` (native AppDrop share provider + unsigned ARM64
 * `.ipa` builder across macOS, Windows, and Linux).
 *
 * Kept out of `cli.ts` so parallel Mobile v2 lanes stay conflict-free.
 */

export type AppleShareHelperHelpers = {
  rootArgs: () => JsonObject;
  laneId: string | null;
  createUsageError: (message: string) => Error;
  /** Refuses a plain word that names no folder here (`share --dry-run friend`): exit 2, before any OS check. */
  checkFolderWord?: (command: string, word: string, projectRoot?: string | null) => void;
};

export type AppleShareHelperPlan = {
  label: string;
  method: "shareApp" | "shareDryRun" | "shareCrashes" | "shareCrashesDownload" | "shareRevoke";
  payload: JsonObject;
  formatter: "apple-share" | "apple-share-crashes" | "apple-share-dry-run" | "apple-share-revoke";
  minTimeoutMs?: number | null;
};

/** Words that pick a `share` subcommand. Anywhere but first they are a mistake, never a path. A Map: no prototype keys. */
export const SHARE_SUBCOMMANDS: ReadonlyMap<string, "crashes" | "revoke"> = new Map([
  ["crashes", "crashes"],
  ["crash", "crashes"],
  ["revoke", "revoke"],
  ["unlink", "revoke"],
]);

const SHARE_FLAGS: StrictFlagSpec = {
  values: {
    "--ipa": "ipaPath",
    "--path": "path",
    "--app-dir": "path",
    "--scheme": "scheme",
    "--configuration": "configuration",
    "--config": "configuration",
    "--xcode": "xcode",
    "--label": "label",
    "--update": "updateLink",
    "--key": "manageKey",
    "--manage-key": "manageKey",
  },
  booleans: {
    "--cloud": "preferCloud",
    "--clean": "clean",
    "--new": "forceNewLink",
    "--new-link": "forceNewLink",
    "--force": "force",
    "-f": "force",
    "--dry-run": "dryRun",
  },
};

const CRASHES_FLAGS: StrictFlagSpec = {
  values: {
    "--out": "outDir",
    "--dir": "outDir",
    "--key": "manageKey",
    "--manage-key": "manageKey",
    "--link": "link",
    "--drop": "link",
    "--id": "link",
  },
  booleans: {},
};

const REVOKE_FLAGS: StrictFlagSpec = {
  values: {
    "--link": "link",
    "--drop": "link",
    "--id": "link",
  },
  booleans: {
    "--all": "all",
    "--forget": "forget",
    "--dry-run": "dryRun",
  },
};

/** One `share` form, strictly; a subcommand word anywhere but first is refused, never read as a path. */
function parseStrict(
  command: string,
  args: string[],
  spec: StrictFlagSpec,
  createUsageError: (message: string) => Error,
): StrictFlagResult {
  return parseStrictFlags(command, args, spec, {
    createUsageError,
    onPositional: (token) => {
      const sub = SHARE_SUBCOMMANDS.get(token.toLowerCase());
      if (sub) throw createUsageError(`${command}: "${token}" is a share subcommand; put it right after share (${BRAND.CLI} apple share ${sub} …).`);
    },
  });
}

export function tryBuildAppleSharePlan(
  sub: string,
  args: string[],
  helpers: AppleShareHelperHelpers,
  timeouts: { shareAppMs?: number | null; shareRevokeMs?: number | null } = {},
): AppleShareHelperPlan | null {
  if (sub !== "share") return null;
  const { createUsageError } = helpers;
  // `--project-root`/`--root` first: they are shared root options, not share flags.
  const root = helpers.rootArgs();
  const lane = helpers.laneId ? { laneId: helpers.laneId } : {};
  const subcommand = args[0] && !args[0].startsWith("-") ? SHARE_SUBCOMMANDS.get(args[0].toLowerCase()) ?? null : null;
  if (subcommand) args.shift();

  // `daex apple share crashes [link-or-id] [--out <dir>] [--key <manageKey>]`
  if (subcommand === "crashes") {
    const parsed = parseStrict("apple share crashes", args, CRASHES_FLAGS, createUsageError);
    if (parsed.values.link && parsed.positional) {
      throw createUsageError("apple share crashes: pass the link as an argument or with --link, not both.");
    }
    const link = parsed.values.link ?? parsed.positional;
    const outDir = parsed.values.outDir ?? null;
    return {
      label: outDir ? "AppDrop crash reports download" : "AppDrop crash reports",
      method: outDir ? "shareCrashesDownload" : "shareCrashes",
      formatter: "apple-share-crashes",
      payload: {
        ...root,
        ...lane,
        ...(link ? { link } : {}),
        ...(parsed.values.manageKey ? { manageKey: parsed.values.manageKey } : {}),
        ...(outDir ? { outDir } : {}),
      },
    };
  }

  // `daex apple share revoke [link-or-id] [--all] [--forget] [--dry-run]`
  if (subcommand === "revoke") {
    const parsed = parseStrict("apple share revoke", args, REVOKE_FLAGS, createUsageError);
    if (parsed.values.link && parsed.positional) {
      throw createUsageError("apple share revoke: pass the link as an argument or with --link, not both.");
    }
    const link = parsed.values.link ?? parsed.positional;
    if (link && parsed.flags.all) throw createUsageError("apple share revoke: pass a link or --all, not both.");
    return {
      label: parsed.flags.dryRun ? "AppDrop revoke (dry run)" : "AppDrop revoke",
      method: "shareRevoke",
      formatter: "apple-share-revoke",
      minTimeoutMs: timeouts.shareRevokeMs ?? null,
      payload: {
        // The app folder whose link it is (the person's own folder keeps its own).
        ...root,
        ...lane,
        ...(link ? { link } : {}),
        ...(parsed.flags.all ? { all: true } : {}),
        ...(parsed.flags.forget ? { forget: true } : {}),
        ...(parsed.flags.dryRun ? { dryRun: true } : {}),
      },
    };
  }

  // `daex apple share [App.ipa | <dir>] [--path <dir>] [--scheme <name>] [--cloud] [--label <branch>] [--new] [--update <link>] [--dry-run]`
  const parsed = parseStrict("apple share", args, SHARE_FLAGS, createUsageError);
  const { values, flags, positional } = parsed;
  const positionalIsIpa = positional !== null && /\.ipa$/i.test(positional);
  if (positional && positionalIsIpa && values.ipaPath) throw createUsageError("apple share: pass the .ipa as an argument or with --ipa, not both.");
  if (positional && !positionalIsIpa && values.path) throw createUsageError("apple share: pass the folder as an argument or with --path, not both.");
  if (flags.forceNewLink && values.updateLink) throw createUsageError("apple share: --new makes a new link and --update reuses one; pass only one.");
  if (positional && !positionalIsIpa) {
    helpers.checkFolderWord?.("apple share", positional, typeof root.projectRoot === "string" ? root.projectRoot : null);
  }
  const ipaPath = values.ipaPath ?? (positionalIsIpa ? positional : null);
  const subPath = values.path ?? (positional && !positionalIsIpa ? positional : null);
  if (ipaPath && (flags.preferCloud || flags.clean || values.scheme || values.configuration || values.xcode)) {
    throw createUsageError("apple share: --cloud, --clean, --scheme, --configuration and --xcode are build options; a prebuilt .ipa is shared as it is.");
  }
  const dryRun = flags.dryRun === true;
  return {
    label: dryRun ? "AppDrop iPhone share (dry run)" : "AppDrop iPhone share",
    // Its own read-only action: an older runtime that does not know it refuses
    // it, where `shareApp` with an extra `dryRun` it ignores would publish.
    method: dryRun ? "shareDryRun" : "shareApp",
    formatter: dryRun ? "apple-share-dry-run" : "apple-share",
    ...(dryRun ? {} : { minTimeoutMs: timeouts.shareAppMs ?? null }),
    payload: {
      ...root,
      ...lane,
      ...(ipaPath ? { ipaPath } : {}),
      ...(subPath ? { path: subPath.split(path.sep).join("/") } : {}),
      ...(values.scheme ? { scheme: values.scheme } : {}),
      ...(values.configuration ? { configuration: values.configuration } : {}),
      ...(values.xcode ? { xcode: values.xcode } : {}),
      ...(values.label ? { label: values.label } : {}),
      ...(values.updateLink ? { updateLink: values.updateLink } : {}),
      ...(values.manageKey ? { manageKey: values.manageKey } : {}),
      ...(flags.preferCloud ? { preferCloud: true } : {}),
      ...(flags.clean ? { clean: true } : {}),
      ...(flags.forceNewLink ? { forceNewLink: true } : {}),
      ...(flags.force ? { force: true } : {}),
      ...(dryRun ? { dryRun: true } : {}),
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function formatAppleShareText(value: unknown): string {
  const rec = asRecord(value);
  if (!rec) return String(value ?? "");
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
  if (rec.manageKeySavedIn === "this-computer") {
    lines.push("Management key: saved on this computer only (encrypted).");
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

/** `--text` for `daex apple share --dry-run`: what a real share would do, and anything that would stop it. */
export function formatAppleShareDryRunText(value: unknown): string {
  const rec = asRecord(value);
  if (!rec) return String(value ?? "");
  const lines: string[] = [rec.ready === false ? "Dry run: a real share would stop (nothing was built or uploaded)." : "Dry run: nothing was built or uploaded."];
  const ipa = asRecord(rec.ipa);
  if (ipa) {
    lines.push(`  App:        ${String(ipa.appName ?? "App")} (${String(ipa.bundleId ?? "")}) ${ipa.shortVersion ? `v${String(ipa.shortVersion)} ` : ""}(${String(ipa.version ?? "")})`);
    if (typeof ipa.sizeBytes === "number") lines.push(`  Size:       ${formatBytes(ipa.sizeBytes)} (AppDrop limit 500 MB)`);
  }
  const build = asRecord(rec.build);
  if (build) {
    lines.push(`  Project:    ${String(build.projectKind ?? "unknown")} in ${String(build.appDir ?? ".")}${build.containerPath ? ` (${String(build.containerPath)})` : ""}`);
  }
  const link = rec.linkAction === "update"
    ? `update ${String(rec.existingShareUrl ?? "the saved link")}`
    : rec.linkAction === "unknown"
      ? `decided by the built app's bundle id (update ${String(rec.existingShareUrl ?? "the saved link")} if it matches, else a new public link)`
      : "create a new public link";
  lines.push(`  Link:       ${link}`);
  const wouldDo = Array.isArray(rec.wouldDo) ? rec.wouldDo.filter((step): step is string => typeof step === "string") : [];
  if (wouldDo.length) {
    lines.push("", "A real share would:");
    wouldDo.forEach((step, index) => lines.push(`  ${index + 1}. ${step}`));
  }
  const blockers = Array.isArray(rec.blockers) ? rec.blockers.filter((item): item is string => typeof item === "string") : [];
  if (blockers.length) {
    lines.push("", "Would stop on:");
    for (const blocker of blockers) lines.push(`  ✗ ${blocker}`);
  }
  const warnings = Array.isArray(rec.entitlementWarnings)
    ? rec.entitlementWarnings.map(asRecord).filter((w): w is Record<string, unknown> => Boolean(w))
    : [];
  if (warnings.length) {
    lines.push("", "Free Apple ID capability warnings:");
    for (const w of warnings) lines.push(`  ! ${String(w.title ?? w.kind)}: ${String(w.detail ?? "")}`);
  }
  if (typeof rec.transparentNotice === "string" && rec.transparentNotice) lines.push("", rec.transparentNotice);
  const steps = Array.isArray(rec.iphoneSetupSteps) ? rec.iphoneSetupSteps.filter((s): s is string => typeof s === "string") : [];
  if (steps.length) {
    lines.push("", "First-time iPhone install steps:");
    steps.forEach((step, index) => lines.push(`  ${index + 1}. ${step}`));
  }
  return lines.join("\n");
}

/** `--text` for `daex apple share revoke`. */
export function formatAppleShareRevokeText(value: unknown): string {
  const rec = asRecord(value);
  if (!rec) return String(value ?? "");
  const items = Array.isArray(rec.revoked) ? rec.revoked.map(asRecord).filter((r): r is Record<string, unknown> => Boolean(r)) : [];
  const said: Record<string, string> = {
    deleted: "deleted on AppDrop",
    "already-gone": "already gone on AppDrop",
    kept: "AppDrop did not delete it (still live)",
    "would-delete": "would be deleted",
    // Without the key nothing was asked of AppDrop, so whether the link still works is unknown.
    "no-key": "no key on this computer to delete it, so it wasn't checked (open the link to see if it still works)",
  };
  const lines = items.map((item) => `  • ${String(item.shareUrl ?? item.dropId)}${item.appName ? ` (${String(item.appName)})` : ""}: ${said[String(item.remote)] ?? String(item.remote)}${item.forgotten ? "; DAEX key removed" : ""}`);
  return [...lines, ...(lines.length ? [""] : []), String(rec.note ?? "")].join("\n").trim();
}
