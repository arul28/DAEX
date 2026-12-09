#!/usr/bin/env node
// Owner CLI for DAEX (and app-agnostic) staged rollout rings and instant kill switch.
// Talks to `/updates/admin/*` on apps/account-directory using CLOUD_OWNER_TOKEN.
//
// Run under DAEX secrets so the owner token is never printed:
//   ade secrets exec --env CLOUD_OWNER_TOKEN -- node scripts/release-tools/rollout-rings.mjs status
//
// Examples:
//   node scripts/release-tools/rollout-rings.mjs assign-account arul@example.com founder --note "Arul"
//   node scripts/release-tools/rollout-rings.mjs pin-release beta founder 1.2.143-beta.1 --from-github
//   node scripts/release-tools/rollout-rings.mjs promote-ring beta founder friends
//   node scripts/release-tools/rollout-rings.mjs promote-ring beta friends default
//   node scripts/release-tools/rollout-rings.mjs revoke 1.2.143-beta.1 --reason "boot crash"
//   node scripts/release-tools/rollout-rings.mjs halt --track beta --ring default --reason "investigating"
//   node scripts/release-tools/rollout-rings.mjs resume --track beta --ring default
//   node scripts/release-tools/rollout-rings.mjs pinned-tags --json

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ORIGIN = "https://account.ade-app.dev";
const DEFAULT_APP_ID = "daex";
const DEFAULT_REPO = "arul28/DAEX";

const GITHUB_FEED_FILES = [
  { platform: "darwin", filename: "latest-mac.yml", format: "yml" },
  { platform: "win32", filename: "latest.yml", format: "yml" },
  { platform: "linux-x64", filename: "latest-linux.yml", format: "yml" },
  { platform: "linux-arm64", filename: "latest-linux-arm64.yml", format: "yml" },
];

const USAGE = `Usage: node scripts/release-tools/rollout-rings.mjs <command> [args] [flags]

Commands:
  status [--app daex] [--json]
      Show active ring pins, account assignments, halts, revocations, and pinned tags.

  pinned-tags [--app daex|*] [--json]
      Print every version/tag currently pinned in update_rings (for CI prune exemptions).

  assign-account <email|user_id> <ring> [--note "..."] [--app daex]
      Assign an account to a rollout ring (e.g. founder, friends).

  remove-account <email|user_id> [--app daex]
      Remove an account's ring assignment (returns it to default).

  pin-release <stable|beta> <ring> <version> [options]
      Pin a release version + manifest bodies to a ring:
        --from-github                 Fetch latest-*.yml & release-manifest.json from GitHub tag v<version>
        --repo <owner/name>           GitHub repo for --from-github (default ${DEFAULT_REPO})
        --platform <plat>             Single platform: darwin|win32|linux-x64|linux-arm64|* (default *)
        --yml-file <path>             Path to electron-updater YAML file
        --json-file <path>            Path to release-manifest.json / beta.json
        --app <appId>                 App ID (default ${DEFAULT_APP_ID})

  unpin-release <stable|beta> <ring> [--platform <plat>] [--app daex]
      Remove a ring pin (one platform, or all platforms if --platform is omitted).

  promote-ring <stable|beta> <fromRing> <toRing> [--platforms p1,p2] [--app daex]
      Atomically copy all pinned platform manifests from <fromRing> to <toRing>.

  revoke <version> [--platform *|darwin|win32|linux-x64|linux-arm64] [--reason "..."] [--app daex]
      Instantly revoke a release version (blocks serving & pushes to clients on next poll).

  unrevoke <version> [--platform *|darwin|win32|linux-x64|linux-arm64] [--app daex]
      Lift a release revocation.

  halt [--track stable|beta|*] [--ring *|founder|friends|default] [--reason "..."] [--app daex]
      Instantly halt updates for the specified track/ring scope (defaults to * / *).

  resume [--track stable|beta|*] [--ring *|founder|friends|default] [--app daex]
      Resume updates for the specified track/ring scope.

Environment:
  CLOUD_OWNER_TOKEN    Required owner bearer token.
  ADE_ACCOUNT_ORIGIN   Worker origin (default ${DEFAULT_ORIGIN}; HTTPS or localhost HTTP only).`;

function resolveOrigin(raw) {
  const origin = (raw || DEFAULT_ORIGIN).replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Error(`ADE_ACCOUNT_ORIGIN is not a valid URL: ${origin}`);
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new Error("ADE_ACCOUNT_ORIGIN must use https:// (or http:// to localhost) so CLOUD_OWNER_TOKEN is never sent in the clear.");
  }
  return origin;
}

const VALUE_FLAGS = new Set([
  "app",
  "note",
  "platform",
  "platforms",
  "yml-file",
  "json-file",
  "repo",
  "reason",
  "track",
  "ring",
]);

const BOOLEAN_FLAGS = new Set(["json", "from-github", "help"]);

export function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h") {
      flags.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) {
      throw new Error(`Unknown flag: --${name}`);
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`--${name} requires a value`);
    }
    flags[name] = value;
    i += 1;
  }
  return { command: positionals[0] ?? "help", args: positionals.slice(1), flags };
}

function accountPayload(account) {
  const trimmed = String(account ?? "").trim();
  if (!trimmed) throw new Error("Account email or Clerk userId is required.");
  if (trimmed.includes("@")) return { email: trimmed.toLowerCase() };
  return { userId: trimmed };
}

async function apiCall(origin, token, method, routePath, body) {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/json",
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${origin}${routePath}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const detail = parsed?.error?.message ?? parsed?.error ?? text ?? `HTTP ${response.status}`;
    throw new Error(`${method} ${routePath} failed (${response.status}): ${detail}`);
  }
  return parsed;
}

async function fetchGithubAssetText(repo, tag, filename) {
  const url = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(filename)}`;
  const response = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub download ${url} answered HTTP ${response.status}`);
  return await response.text();
}

async function buildGithubPlatforms(repo, version) {
  const cleanVersion = version.trim().replace(/^v/i, "");
  const tag = `v${cleanVersion}`;
  const manifestJsonText = await fetchGithubAssetText(repo, tag, "release-manifest.json");
  let manifestJson = null;
  if (manifestJsonText) {
    manifestJson = JSON.parse(manifestJsonText);
  }
  const platforms = [];
  if (manifestJson) {
    platforms.push({ platform: "*", manifestYml: null, manifestJson });
  }
  for (const spec of GITHUB_FEED_FILES) {
    const yml = await fetchGithubAssetText(repo, tag, spec.filename);
    if (yml) {
      platforms.push({ platform: spec.platform, manifestYml: yml, manifestJson });
    }
  }
  if (platforms.length === 0) {
    throw new Error(`No release assets (release-manifest.json or latest-*.yml) found on GitHub tag ${tag} in ${repo}.`);
  }
  return platforms;
}

function printStatus(data) {
  console.log(`Rollout Rings Status (app: ${data.appId})`);
  console.log("");
  console.log("Pinned Rings:");
  if (!data.rings?.length) {
    console.log("  (none — serving GitHub fallback)");
  } else {
    for (const ring of data.rings) {
      const assets = [ring.hasManifestYml ? "yml" : null, ring.hasManifestJson ? "json" : null].filter(Boolean).join("+") || "none";
      console.log(`  [${ring.track}] ${ring.ringName.padEnd(10)} ${ring.platform.padEnd(12)} -> ${ring.targetVersion} (${assets})`);
    }
  }
  console.log("");
  console.log("Account Assignments:");
  if (!data.assignments?.length) {
    console.log("  (none)");
  } else {
    for (const row of data.assignments) {
      console.log(`  ${row.ringName.padEnd(10)} ${row.userId}${row.note ? `  (${row.note})` : ""}`);
    }
  }
  console.log("");
  const activeHalts = (data.halts ?? []).filter((h) => h.halted);
  console.log("Active Halts:");
  if (!activeHalts.length) {
    console.log("  (none)");
  } else {
    for (const halt of activeHalts) {
      console.log(`  track=${halt.track} ring=${halt.ringName}${halt.reason ? ` — ${halt.reason}` : ""}`);
    }
  }
  console.log("");
  console.log("Revoked Releases:");
  if (!data.revokedReleases?.length) {
    console.log("  (none)");
  } else {
    for (const rev of data.revokedReleases) {
      console.log(`  ${rev.version} (${rev.platform})${rev.reason ? ` — ${rev.reason}` : ""}`);
    }
  }
  console.log("");
  console.log(`Pinned Tags (${data.pinnedTags?.length ?? 0}): ${(data.pinnedTags ?? []).join(", ") || "(none)"}`);
}

async function main() {
  const { command, args, flags } = parseCliArgs(process.argv.slice(2));
  if (command === "help" || flags.help) {
    console.log(USAGE);
    return;
  }

  const origin = resolveOrigin(process.env.ADE_ACCOUNT_ORIGIN);
  const token = process.env.CLOUD_OWNER_TOKEN?.trim();
  if (!token) {
    throw new Error("CLOUD_OWNER_TOKEN is required. Run under: ade secrets exec --env CLOUD_OWNER_TOKEN -- node scripts/release-tools/rollout-rings.mjs ...");
  }
  const appId = flags.app ?? DEFAULT_APP_ID;
  const printJson = Boolean(flags.json);

  if (command === "status") {
    const data = await apiCall(origin, token, "GET", `/updates/admin/status?appId=${encodeURIComponent(appId)}`);
    if (printJson) console.log(JSON.stringify(data, null, 2));
    else printStatus(data);
    return;
  }

  if (command === "pinned-tags") {
    const data = await apiCall(origin, token, "GET", `/updates/admin/pinned-tags?appId=${encodeURIComponent(appId)}`);
    if (printJson) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      for (const tag of data.tags ?? []) console.log(tag);
    }
    return;
  }

  if (command === "assign-account") {
    const [account, ringName] = args;
    if (!account || !ringName) throw new Error("Usage: assign-account <email|user_id> <ring> [--note \"...\"]");
    const data = await apiCall(origin, token, "POST", "/updates/admin/assign-account", {
      appId,
      ...accountPayload(account),
      ringName,
      ...(flags.note ? { note: flags.note } : {}),
    });
    if (printJson) console.log(JSON.stringify(data, null, 2));
    else console.log(`Assigned ${data.assigned.map((a) => a.userId).join(", ")} -> ring '${ringName}' (${appId}).`);
    return;
  }

  if (command === "remove-account") {
    const [account] = args;
    if (!account) throw new Error("Usage: remove-account <email|user_id>");
    const data = await apiCall(origin, token, "POST", "/updates/admin/remove-account", {
      appId,
      ...accountPayload(account),
    });
    if (printJson) console.log(JSON.stringify(data, null, 2));
    else console.log(`Removed ${data.userIds.join(", ")} from custom ring (${data.removed} row(s) removed).`);
    return;
  }

  if (command === "pin-release") {
    const [track, ringName, version] = args;
    if (!track || !ringName || !version) {
      throw new Error("Usage: pin-release <stable|beta> <ring> <version> [--from-github | --platform <p> --yml-file <f> --json-file <f>]");
    }
    let payload;
    if (flags["from-github"]) {
      const repo = flags.repo ?? DEFAULT_REPO;
      const platforms = await buildGithubPlatforms(repo, version);
      payload = { appId, track, ringName, targetVersion: version, platforms };
    } else {
      const manifestYml = flags["yml-file"] ? fs.readFileSync(flags["yml-file"], "utf8") : null;
      const manifestJson = flags["json-file"] ? JSON.parse(fs.readFileSync(flags["json-file"], "utf8")) : null;
      payload = {
        appId,
        track,
        ringName,
        targetVersion: version,
        platform: flags.platform ?? "*",
        manifestYml,
        manifestJson,
      };
    }
    const data = await apiCall(origin, token, "POST", "/updates/admin/pin-release", payload);
    if (printJson) console.log(JSON.stringify(data, null, 2));
    else console.log(`Pinned ${version} on [${track}] ring '${ringName}' (${data.pinned.map((p) => p.platform).join(", ")}).`);
    return;
  }

  if (command === "unpin-release") {
    const [track, ringName] = args;
    if (!track || !ringName) throw new Error("Usage: unpin-release <stable|beta> <ring> [--platform <p>]");
    const data = await apiCall(origin, token, "POST", "/updates/admin/unpin-release", {
      appId,
      track,
      ringName,
      ...(flags.platform ? { platform: flags.platform } : {}),
    });
    if (printJson) console.log(JSON.stringify(data, null, 2));
    else console.log(`Unpinned [${track}] ring '${ringName}' (${data.removed} row(s) removed).`);
    return;
  }

  if (command === "promote-ring") {
    const [track, fromRing, toRing] = args;
    if (!track || !fromRing || !toRing) throw new Error("Usage: promote-ring <stable|beta> <fromRing> <toRing>");
    const platforms = flags.platforms
      ? flags.platforms.split(",").map((p) => p.trim()).filter(Boolean)
      : undefined;
    const data = await apiCall(origin, token, "POST", "/updates/admin/promote-ring", {
      appId,
      track,
      fromRing,
      toRing,
      ...(platforms?.length ? { platforms } : {}),
    });
    if (printJson) console.log(JSON.stringify(data, null, 2));
    else console.log(`Promoted [${track}] ${fromRing} -> ${toRing}: ${data.targetVersion} (${data.promoted.map((p) => p.platform).join(", ")}).`);
    return;
  }

  if (command === "revoke") {
    const [version] = args;
    if (!version) throw new Error("Usage: revoke <version> [--platform *] [--reason \"...\"]");
    const data = await apiCall(origin, token, "POST", "/updates/admin/revoke", {
      appId,
      version,
      platform: flags.platform ?? "*",
      ...(flags.reason ? { reason: flags.reason } : {}),
    });
    if (printJson) console.log(JSON.stringify(data, null, 2));
    else console.log(`REVOKED ${data.revoked.version} (${data.revoked.platform})${data.revoked.reason ? ` — ${data.revoked.reason}` : ""}.`);
    return;
  }

  if (command === "unrevoke") {
    const [version] = args;
    if (!version) throw new Error("Usage: unrevoke <version> [--platform *]");
    const data = await apiCall(origin, token, "POST", "/updates/admin/unrevoke", {
      appId,
      version,
      platform: flags.platform ?? "*",
    });
    if (printJson) console.log(JSON.stringify(data, null, 2));
    else console.log(`Unrevoked ${version} (${flags.platform ?? "*"}): ${data.removed} row(s) removed.`);
    return;
  }

  if (command === "halt" || command === "resume") {
    const track = flags.track ?? "*";
    const ringName = flags.ring ?? "*";
    const data = await apiCall(origin, token, "POST", `/updates/admin/${command}`, {
      appId,
      track,
      ringName,
      ...(command === "halt" && flags.reason ? { reason: flags.reason } : {}),
    });
    if (printJson) console.log(JSON.stringify(data, null, 2));
    else {
      const verb = command === "halt" ? "HALTED" : "RESUMED";
      console.log(`${verb} rollouts for app=${data.halt.appId} track=${data.halt.track} ring=${data.halt.ringName}${data.halt.reason ? ` — ${data.halt.reason}` : ""}.`);
    }
    return;
  }

  throw new Error(`Unknown command: ${command}\n\n${USAGE}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
