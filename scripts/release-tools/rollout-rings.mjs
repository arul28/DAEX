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
//   node scripts/release-tools/rollout-rings.mjs promote-ring beta founder friends --include-layers --auto
//   node scripts/release-tools/rollout-rings.mjs promote-ring beta friends default
//   node scripts/release-tools/rollout-rings.mjs revoke 1.2.143-beta.1 --reason "boot crash"
//   node scripts/release-tools/rollout-rings.mjs halt --track beta --ring default --reason "investigating"
//   node scripts/release-tools/rollout-rings.mjs resume --track beta --ring default
//   node scripts/release-tools/rollout-rings.mjs pinned-tags --json
//   node scripts/release-tools/rollout-rings.mjs set-layer-offer beta founder 1.2.145-beta.1 --platform darwin --auto
//   node scripts/release-tools/rollout-rings.mjs set-layer-offer beta founder 1.2.145-beta.1 --platform win32 --auto
//   node scripts/release-tools/rollout-rings.mjs clear-layer-offer beta founder --platform darwin --no-auto
//   node scripts/release-tools/rollout-rings.mjs sync-auto-ring beta founder 1.2.145-beta.2
//   node scripts/release-tools/rollout-rings.mjs set-layer-offer beta default 1.2.145-beta.2 --auto
//   node scripts/release-tools/rollout-rings.mjs sync-auto-ring beta default 1.2.145-beta.3
//   node scripts/release-tools/rollout-rings.mjs clear-layer-offer beta default --no-auto   # Beta fast-layer kill switch
//   node scripts/release-tools/rollout-rings.mjs health --track beta
//   node scripts/release-tools/rollout-rings.mjs policy --track beta --auto-brake on --auto-promote off
//   node scripts/release-tools/rollout-rings.mjs evaluate --track beta          (dry run)
//   node scripts/release-tools/rollout-rings.mjs evaluate --track beta --apply

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { publicKeyForKeyId, readBakedSigningKeys, verifySignature } from "./layers/layer-lib.mjs";

const DEFAULT_ORIGIN = "https://account.ade-app.dev";
const DEFAULT_APP_ID = "daex";
const DEFAULT_REPO = "arul28/DAEX";
// Mirrors Traffic Cop's rule (apps/account-directory/src/updates/types.ts):
// beta's default ring takes fast layers; stable's waits until Stable graduates.
const STABLE_DEFAULT_LAYER_OFFER_REFUSAL =
  "Fast layers (layer offers and automatic ring sync) are not enabled for the stable default ring yet; only beta's default ring and named rings take them.";
const ringTakesLayerOffers = (track, ringName) => {
  const ring = String(ringName).trim().toLowerCase();
  return ring !== "default" || String(track).trim().toLowerCase() === "beta";
};
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const GITHUB_FEED_FILES = [
  { platform: "darwin", filename: "latest-mac.yml" },
  { platform: "win32", filename: "latest.yml" },
  { platform: "linux-x64", filename: "latest-linux.yml" },
  { platform: "linux-arm64", filename: "latest-linux-arm64.yml" },
];

const USAGE = `Usage: node scripts/release-tools/rollout-rings.mjs <command> [args] [flags]

Commands:
  status [--app daex] [--json]
      Show active ring pins, account assignments, halts, revocations, rollout policy
      (observe vs active), auto-brake revocations, and pinned tags.

  health [version] [--track beta|stable] [--json]
      Unique-machine update health check-ins (healthy / rolled back / failed) per ring and
      platform, top failure reasons, auto-brake status, and promotion readiness. Without a
      version: every version pinned on the track.

  policy [--track beta|stable] [--auto-brake on|off] [--auto-promote on|off]
         [--min-failures N] [--failure-rate 0.1] [--founder-single-failure on|off]
         [--founder-min-healthy N] [--founder-soak-hours H]
         [--friends-min-healthy N] [--friends-soak-hours H]
      Show (no setting flags) or change the auto-brake / auto-promotion policy of a track.
      Both start off (observe-only): nothing is revoked or promoted until turned on.

  evaluate [--track beta|stable] [--apply]
      One auto-brake + auto-promotion pass now. A dry run unless --apply; even with --apply,
      each part acts only when its policy switch is on.

  pinned-tags [--app daex|*] [--json]
      Print every version/tag currently pinned in update_rings (for CI prune exemptions).

  assign-account <email|user_id> <ring> [--note "..."] [--app daex]
      Assign an account to a rollout ring (e.g. founder, friends).

  remove-account <email|user_id> [--app daex]
      Remove an account's ring assignment (returns it to default).

  pin-release <stable|beta> <ring> <version> [options]
      Pin a release version + manifest bodies to a ring:
        --from-github                 Fetch & absolutize latest-*.yml & release-manifest.json from GitHub tag v<version>
        --repo <owner/name>           GitHub repo for --from-github (default ${DEFAULT_REPO})
        --platform <plat>             Single platform: darwin|win32|linux-x64|linux-arm64|* (default *)
        --yml-file <path>             Path to electron-updater YAML file
        --json-file <path>            Path to release-manifest.json / beta.json
        --app <appId>                 App ID (default ${DEFAULT_APP_ID})

  unpin-release <stable|beta> <ring> [--platform <plat>] [--app daex]
      Remove a ring pin (one platform, or all platforms if --platform is omitted).

  promote-ring <stable|beta> <fromRing> <toRing> [--platforms p1,p2] [--include-layers [--auto]] [--app daex]
      Atomically copy all pinned platform manifests from <fromRing> to <toRing>. A <toRing> pin marked
      auto (set-layer-offer --auto) also takes <fromRing>'s signed layer offer; --include-layers carries
      it onto every promoted pin, and --auto then marks them so later promotions (manual or automatic)
      carry it too. Set up friends for fast layers in one step (works before friends has a pin):
      promote-ring beta founder friends --include-layers --auto. Stable's 'default' never gets an offer.

  revoke <version> [--platform *|darwin|win32|linux-x64|linux-arm64] [--reason "..."] [--app daex]
      Instantly revoke a release version (blocks serving & pushes to clients on next poll).

  unrevoke <version> [--platform *|darwin|win32|linux-x64|linux-arm64] [--app daex]
      Lift a release revocation.

  set-layer-offer <stable|beta> <ring> <version> [--platform darwin|win32] [--auto] [--only-if-auto] [--repo owner/name] [--app daex]
      Offer the signed JS layers of GitHub tag v<version> to a ring's pin (beta 'default' too; never
      stable 'default'). Downloads layer-release.json and checks its Ed25519 signature against the
      baked keys first. --auto marks the pin so the release pipeline (sync-auto-ring) moves it to each
      new release; --only-if-auto changes only pins already marked.

  sync-auto-ring <stable|beta> <ring> <version> [--repo owner/name] [--app daex]
      What the release pipeline runs. If the ring (beta 'default' too; never stable 'default') has a
      pin marked --auto, moves it to GitHub tag v<version> in one step: its full-update pins (*, Linux, and darwin/win32 pins marked auto)
      and its automatic layer offer. Never moves a pin to an older version. Against a server without this
      route it falls back to set-layer-offer --only-if-auto.

  clear-layer-offer <stable|beta> <ring> [--platform darwin|win32] [--no-auto] [--app daex]
      Remove a ring pin's layer offer (--no-auto also clears the auto mark).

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

export function validateGithubRepo(repo) {
  const trimmed = String(repo ?? "").trim();
  const [owner, name] = trimmed.split("/");
  if (!REPO_PATTERN.test(trimmed) || !owner || !name || owner === "." || owner === ".." || name === "." || name === "..") {
    throw new Error(`Invalid GitHub repo "${repo}": expected owner/name.`);
  }
  return trimmed;
}

/**
 * Rewrites relative `url:` / `path:` asset references inside electron-builder
 * YAML manifests to absolute GitHub release download URLs so `electron-updater`
 * downloads binaries from GitHub rather than `/updates/feed/<track>/`.
 */
export function absolutizeYmlUrls(yml, releaseBaseUrl) {
  const base = releaseBaseUrl.endsWith("/") ? releaseBaseUrl : `${releaseBaseUrl}/`;
  const linePattern = /^(\s*(?:-\s*)?(?:url|path)\s*:\s*)(?:'([^'\r\n]*)'|"([^"\r\n]*)"|([^\r\n#]*?))(\s*(?:#.*)?)$/;
  return yml
    .split(/\r?\n/)
    .map((line) => {
      const match = linePattern.exec(line);
      if (!match) return line;
      const prefix = match[1] ?? "";
      const quote = match[2] !== undefined ? "'" : match[3] !== undefined ? '"' : "";
      const value = (match[2] ?? match[3] ?? match[4] ?? "").trim();
      const suffix = match[5] ?? "";
      if (!value || /^https?:\/\//i.test(value)) return line;
      if (value.includes("/") || value.includes("\\") || value === "." || value === "..") {
        throw new Error(`Refusing non-bare relative asset path in YAML: ${value}`);
      }
      return `${prefix}${quote}${base}${encodeURIComponent(value)}${quote}${suffix}`;
    })
    .join("\n");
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
  "auto-brake",
  "auto-promote",
  "min-failures",
  "failure-rate",
  "founder-single-failure",
  "founder-min-healthy",
  "founder-soak-hours",
  "friends-min-healthy",
  "friends-soak-hours",
]);

const BOOLEAN_FLAGS = new Set(["json", "from-github", "help", "auto", "only-if-auto", "no-auto", "apply", "include-layers"]);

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
  return trimmed.includes("@") ? { email: trimmed.toLowerCase() } : { userId: trimmed };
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
    const error = new Error(`${method} ${routePath} failed (${response.status}): ${detail}`);
    error.status = response.status;
    throw error;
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

async function buildGithubPlatforms(rawRepo, version) {
  const repo = validateGithubRepo(rawRepo);
  const cleanVersion = version.trim().replace(/^v/i, "");
  const tag = `v${cleanVersion}`;
  const releaseBaseUrl = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/`;
  const manifestJsonText = await fetchGithubAssetText(repo, tag, "release-manifest.json");
  const manifestJson = manifestJsonText ? JSON.parse(manifestJsonText) : null;
  const platforms = [];
  if (manifestJson) {
    platforms.push({ platform: "*", manifestYml: null, manifestJson });
  }
  for (const spec of GITHUB_FEED_FILES) {
    const yml = await fetchGithubAssetText(repo, tag, spec.filename);
    if (yml) {
      platforms.push({
        platform: spec.platform,
        manifestYml: absolutizeYmlUrls(yml, releaseBaseUrl),
        manifestJson,
      });
    }
  }
  if (platforms.length === 0) {
    throw new Error(`No release assets (release-manifest.json or latest-*.yml) found on GitHub tag ${tag} in ${repo}.`);
  }
  return platforms;
}

const LAYER_PLATFORM_ALIASES = {
  darwin: "darwin",
  mac: "darwin",
  macos: "darwin",
  osx: "darwin",
  "darwin-arm64": "darwin",
  "darwin-x64": "darwin",
  win32: "win32",
  win: "win32",
  windows: "win32",
  "win32-x64": "win32",
};

/**
 * The Traffic Cop layer offer for GitHub tag v<version>: downloads
 * layer-release.json + .sig and refuses one whose signature does not check
 * against the baked public keys (clients would refuse it anyway).
 */
export async function buildLayerOffer(
  rawRepo,
  version,
  fetchText = fetchGithubAssetText,
  keys = readBakedSigningKeys(),
  targetPlatform = null,
) {
  const repo = validateGithubRepo(rawRepo);
  const tag = `v${String(version).trim().replace(/^v/i, "")}`;
  const releaseText = await fetchText(repo, tag, "layer-release.json");
  const signature = await fetchText(repo, tag, "layer-release.json.sig");
  if (!releaseText || !signature) throw new Error(`GitHub tag ${tag} in ${repo} has no signed layer-release.json.`);
  const release = JSON.parse(releaseText);
  const publicKey = publicKeyForKeyId(keys, release.keyId);
  if (!publicKey || !verifySignature(Buffer.from(releaseText, "utf8"), signature, publicKey)) {
    throw new Error(`layer-release.json of ${tag} does not verify against the baked signing keys.`);
  }
  if (release.tag !== tag) throw new Error(`layer-release.json of ${tag} describes ${release.tag}.`);
  const supportedPlatforms = Array.isArray(release.platforms) && release.platforms.length > 0
    ? release.platforms
    : (typeof release.platform === "string" && release.platform ? [release.platform] : []);
  const rawTarget = typeof targetPlatform === "string" ? targetPlatform.trim().toLowerCase() : null;
  const normalizedTarget = rawTarget ? (LAYER_PLATFORM_ALIASES[rawTarget] ?? rawTarget) : null;
  if (normalizedTarget && normalizedTarget !== "*" && normalizedTarget !== "all" && !supportedPlatforms.includes(normalizedTarget)) {
    throw new Error(`layer-release.json of ${tag} supports [${supportedPlatforms.join(", ")}], not ${normalizedTarget}.`);
  }
  const base = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/`;
  const carried = Object.values(release.components ?? {});
  return {
    releaseUrl: `${base}layer-release.json`,
    signatureUrl: `${base}layer-release.json.sig`,
    version: release.version,
    tag: release.tag,
    seq: release.seq,
    shellCompat: release.shellCompat,
    kind: release.kind,
    ...(release.desktop?.id ? { layerId: release.desktop.id } : {}),
    // UI hint only: the full archives this kind downloads, plus media.
    downloadBytes: carried.reduce((sum, component) => sum + (component.full?.size ?? 0), 0) + (release.media?.size ?? 0),
  };
}

function onOff(raw, flag) {
  const value = String(raw).trim().toLowerCase();
  if (["on", "true", "1", "yes"].includes(value)) return true;
  if (["off", "false", "0", "no"].includes(value)) return false;
  throw new Error(`--${flag} must be on or off.`);
}

function toMs(raw, flag) {
  const hours = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
  // The server checks milliseconds; say what is wrong in the hours the flag takes.
  if (!Number.isFinite(hours) || hours < 0) throw new Error(`--${flag} must be a number of hours.`);
  return Math.round(hours * 60 * 60 * 1000);
}

/**
 * The `POST /updates/admin/policy` patch for the `policy` command's flags
 * (empty: only show). Converts types only; the server checks the ranges and
 * its 400 message says what is wrong.
 */
export function buildPolicyPatch(flags) {
  const patch = {};
  if (flags["auto-brake"] !== undefined) patch.autoBrakeEnabled = onOff(flags["auto-brake"], "auto-brake");
  if (flags["auto-promote"] !== undefined) patch.autoPromoteEnabled = onOff(flags["auto-promote"], "auto-promote");
  if (flags["founder-single-failure"] !== undefined) {
    patch.brakeFounderSingleFailure = onOff(flags["founder-single-failure"], "founder-single-failure");
  }
  if (flags["min-failures"] !== undefined) patch.brakeMinFailures = Number(flags["min-failures"]);
  if (flags["failure-rate"] !== undefined) patch.brakeFailureRate = Number(flags["failure-rate"]);
  if (flags["founder-min-healthy"] !== undefined) patch.founderMinHealthy = Number(flags["founder-min-healthy"]);
  if (flags["founder-soak-hours"] !== undefined) patch.founderMinSoakMs = toMs(flags["founder-soak-hours"], "founder-soak-hours");
  if (flags["friends-min-healthy"] !== undefined) patch.friendsMinHealthy = Number(flags["friends-min-healthy"]);
  if (flags["friends-soak-hours"] !== undefined) patch.friendsMinSoakMs = toMs(flags["friends-soak-hours"], "friends-soak-hours");
  return patch;
}

const hours = (ms) => `${Math.round((ms / 3_600_000) * 10) / 10}h`;

function policyLine(policy) {
  const brake = policy.autoBrakeEnabled ? "ACTIVE" : "observe";
  const promote = policy.autoPromoteEnabled ? "ACTIVE" : "observe";
  return `[${policy.track}] auto-brake ${brake} (>= ${policy.brakeMinFailures} failing & >= ${Math.round(policy.brakeFailureRate * 100)}%`
    + `${policy.brakeFounderSingleFailure ? ", any founder failure" : ""}), auto-promote ${promote}`
    + ` (founder ${policy.founderMinHealthy} healthy/${hours(policy.founderMinSoakMs)}, friends ${policy.friendsMinHealthy} healthy/${hours(policy.friendsMinSoakMs)})`;
}

function stageLine(stage) {
  const versions = `${stage.sourceVersion ?? "-"} -> ${stage.targetVersion ?? "-"}`;
  const detail = stage.blockers.length ? ` [${stage.blockers.join(", ")}]` : "";
  return `${stage.fromRing} -> ${stage.toRing}: ${stage.status} (${versions}; ${stage.healthy}/${stage.minHealthy} healthy, ${stage.failing} failing)${detail}`;
}

function countsLine(counts) {
  return `${counts.healthy} healthy, ${counts.rolledBack} rolled back, ${counts.failed} failed (${counts.machines} machines)`;
}

function printHealth(data) {
  console.log(`Update Health (app: ${data.appId}, track: ${data.track})`);
  console.log(`  ${policyLine(data.policy)}`);
  if (!data.versions?.length) console.log("  (no versions pinned on this track)");
  for (const version of data.versions ?? []) {
    console.log("");
    console.log(`${version.version}: ${countsLine(version.total)}`);
    for (const [ring, counts] of Object.entries(version.byRing ?? {})) console.log(`  ring ${ring.padEnd(10)} ${countsLine(counts)}`);
    for (const [platform, counts] of Object.entries(version.byPlatform ?? {})) console.log(`  ${platform.padEnd(15)} ${countsLine(counts)}`);
    if (version.topFailureReasons?.length) {
      console.log(`  top failures: ${version.topFailureReasons.map((r) => `${r.reason} (${r.machines})`).join(", ")}`);
    }
    for (const brake of version.brakes ?? []) {
      if (brake.status !== "ok") console.log(`  brake ${brake.platform}: ${brake.status}${brake.reason ? ` — ${brake.reason}` : ""}`);
    }
  }
  console.log("");
  console.log("Promotion readiness:");
  for (const stage of data.promotions ?? []) console.log(`  ${stageLine(stage)}`);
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
      const layer = ring.hasLayerOffer ? ` + layers ${ring.layerOfferVersion ?? "?"}` : "";
      const auto = ring.autoLayerOffer ? " [auto layers]" : "";
      console.log(`  [${ring.track}] ${ring.ringName.padEnd(10)} ${ring.platform.padEnd(12)} -> ${ring.targetVersion} (${assets})${layer}${auto}`);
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
  console.log("Rollout Policy:");
  for (const policy of data.rolloutPolicies ?? []) console.log(`  ${policyLine(policy)}`);
  if (!data.rolloutPolicies?.length) console.log("  (server has no rollout policy yet)");
  const brakes = data.autoBrakes ?? [];
  if (brakes.length) {
    console.log("");
    console.log("Auto-Brake Alerts:");
    for (const brake of brakes) {
      console.log(`  [${brake.track}] ${brake.version} (${brake.platform}) — ${brake.reason}${brake.stillRevoked ? "" : " (unrevoked by owner)"}`);
    }
  }
  console.log("");
  console.log(`Pinned Tags (${data.pinnedTags?.length ?? 0}): ${(data.pinnedTags ?? []).join(", ") || "(none)"}`);
}

const COMMANDS = {
  status: async ({ call, appId }) => {
    const data = await call("GET", `/updates/admin/status?appId=${encodeURIComponent(appId)}`);
    return { data, print: () => printStatus(data) };
  },
  health: async ({ call, appId, args, flags }) => {
    const [version] = args;
    const track = flags.track ?? "beta";
    const query = `appId=${encodeURIComponent(appId)}&track=${encodeURIComponent(track)}${version ? `&version=${encodeURIComponent(version)}` : ""}`;
    const data = await call("GET", `/updates/admin/health?${query}`);
    return { data, print: () => printHealth(data) };
  },
  policy: async ({ call, appId, flags }) => {
    const track = flags.track ?? "beta";
    const patch = buildPolicyPatch(flags);
    const data = Object.keys(patch).length
      ? await call("POST", "/updates/admin/policy", { appId, track, ...patch })
      : await call("GET", `/updates/admin/policy?appId=${encodeURIComponent(appId)}&track=${encodeURIComponent(track)}`);
    return {
      data,
      print: () => console.log(`${Object.keys(patch).length ? "Updated" : "Current"} rollout policy (${appId}): ${policyLine(data.policy)}`),
    };
  },
  evaluate: async ({ call, appId, flags }) => {
    const track = flags.track ?? "beta";
    const data = await call("POST", "/updates/admin/evaluate-rollouts", { appId, track, dryRun: !flags.apply });
    return {
      data,
      print: () => {
        console.log(`${data.dryRun ? "Dry run" : "Evaluated"} (${appId}): ${policyLine(data.policy)}`);
        const brakes = (data.brakes ?? []).filter((brake) => brake.status !== "ok");
        if (!brakes.length) console.log("  auto-brake: nothing over the thresholds");
        for (const brake of brakes) console.log(`  brake ${brake.version} (${brake.platform}): ${brake.status}${brake.reason ? ` — ${brake.reason}` : ""}`);
        for (const stage of data.promotions ?? []) console.log(`  ${stageLine(stage)}`);
      },
    };
  },
  "pinned-tags": async ({ call, appId }) => {
    const data = await call("GET", `/updates/admin/pinned-tags?appId=${encodeURIComponent(appId)}`);
    return { data, print: () => { for (const tag of data.tags ?? []) console.log(tag); } };
  },
  "assign-account": async ({ call, appId, args, flags }) => {
    const [account, ringName] = args;
    if (!account || !ringName) throw new Error("Usage: assign-account <email|user_id> <ring> [--note \"...\"]");
    const data = await call("POST", "/updates/admin/assign-account", {
      appId,
      ...accountPayload(account),
      ringName,
      ...(flags.note ? { note: flags.note } : {}),
    });
    return { data, print: () => console.log(`Assigned ${data.assigned.map((a) => a.userId).join(", ")} -> ring '${ringName}' (${appId}).`) };
  },
  "remove-account": async ({ call, appId, args }) => {
    const [account] = args;
    if (!account) throw new Error("Usage: remove-account <email|user_id>");
    const data = await call("POST", "/updates/admin/remove-account", { appId, ...accountPayload(account) });
    return { data, print: () => console.log(`Removed ${data.userIds.join(", ")} from custom ring (${data.removed} row(s) removed).`) };
  },
  "pin-release": async ({ call, appId, args, flags }) => {
    const [track, ringName, version] = args;
    if (!track || !ringName || !version) {
      throw new Error("Usage: pin-release <stable|beta> <ring> <version> [--from-github | --platform <p> --yml-file <f> --json-file <f>]");
    }
    const repo = validateGithubRepo(flags.repo ?? DEFAULT_REPO);
    const cleanVersion = version.trim().replace(/^v/i, "");
    const releaseBaseUrl = `https://github.com/${repo}/releases/download/${encodeURIComponent(`v${cleanVersion}`)}/`;
    const payload = flags["from-github"]
      ? { appId, track, ringName, targetVersion: version, platforms: await buildGithubPlatforms(repo, version) }
      : {
          appId,
          track,
          ringName,
          targetVersion: version,
          platform: flags.platform ?? "*",
          manifestYml: flags["yml-file"]
            ? absolutizeYmlUrls(fs.readFileSync(flags["yml-file"], "utf8"), releaseBaseUrl)
            : null,
          manifestJson: flags["json-file"] ? JSON.parse(fs.readFileSync(flags["json-file"], "utf8")) : null,
        };
    const data = await call("POST", "/updates/admin/pin-release", payload);
    return { data, print: () => console.log(`Pinned ${version} on [${track}] ring '${ringName}' (${data.pinned.map((p) => p.platform).join(", ")}).`) };
  },
  "unpin-release": async ({ call, appId, args, flags }) => {
    const [track, ringName] = args;
    if (!track || !ringName) throw new Error("Usage: unpin-release <stable|beta> <ring> [--platform <p>]");
    const data = await call("POST", "/updates/admin/unpin-release", {
      appId,
      track,
      ringName,
      ...(flags.platform ? { platform: flags.platform } : {}),
    });
    return { data, print: () => console.log(`Unpinned [${track}] ring '${ringName}' (${data.removed} row(s) removed).`) };
  },
  "promote-ring": async ({ call, appId, args, flags }) => {
    const [track, fromRing, toRing] = args;
    if (!track || !fromRing || !toRing) throw new Error("Usage: promote-ring <stable|beta> <fromRing> <toRing> [--include-layers [--auto]]");
    if (flags.auto && !flags["include-layers"]) throw new Error("--auto needs --include-layers.");
    if (flags["include-layers"] && !ringTakesLayerOffers(track, toRing)) throw new Error(STABLE_DEFAULT_LAYER_OFFER_REFUSAL);
    let platforms;
    if (flags.platforms !== undefined) {
      platforms = String(flags.platforms).split(",").map((p) => p.trim()).filter(Boolean);
      if (platforms.length === 0) {
        throw new Error("--platforms must list at least one platform name (or omit --platforms to promote all).");
      }
    }
    const data = await call("POST", "/updates/admin/promote-ring", {
      appId,
      track,
      fromRing,
      toRing,
      ...(platforms ? { platforms } : {}),
      ...(flags["include-layers"] ? { includeLayerOffers: true } : {}),
      ...(flags.auto ? { autoLayerOffer: true } : {}),
    });
    const layered = data.promoted.filter((p) => p.hasLayerOffer).map((p) => `${p.platform}${p.autoLayerOffer ? " (auto)" : ""}`);
    return {
      data,
      print: () => console.log(
        `Promoted [${track}] ${fromRing} -> ${toRing}: ${data.targetVersion} (${data.promoted.map((p) => p.platform).join(", ")}).`
          + (layered.length ? ` Fast layers: ${layered.join(", ")}.` : ""),
      ),
    };
  },
  "set-layer-offer": async ({ call, appId, args, flags }) => {
    const [track, ringName, version] = args;
    if (!track || !ringName || !version) {
      throw new Error("Usage: set-layer-offer <stable|beta> <ring> <version> [--platform <p>] [--auto] [--only-if-auto]");
    }
    if (!ringTakesLayerOffers(track, ringName)) throw new Error(STABLE_DEFAULT_LAYER_OFFER_REFUSAL);
    const layerOffer = await buildLayerOffer(flags.repo ?? DEFAULT_REPO, version, undefined, undefined, flags.platform ?? null);
    const data = await call("POST", "/updates/admin/set-layer-offer", {
      appId,
      track,
      ringName,
      ...(flags.platform ? { platform: flags.platform } : {}),
      layerOffer,
      ...(flags.auto ? { auto: true } : {}),
      ...(flags["only-if-auto"] ? { onlyIfAuto: true } : {}),
    });
    return {
      data,
      print: () => console.log(
        data.changed.length
          ? `Offered layers ${layerOffer.version} (seq ${layerOffer.seq}, ${layerOffer.kind}) on [${track}] ring '${ringName}' (${data.changed.map((c) => c.platform).join(", ")}).`
          : `No pin of [${track}] ring '${ringName}' is marked for automatic layer offers; nothing changed.`,
      ),
    };
  },
  "sync-auto-ring": async ({ call, appId, args, flags }) => {
    const [track, ringName, version] = args;
    if (!track || !ringName || !version) throw new Error("Usage: sync-auto-ring <stable|beta> <ring> <version> [--repo owner/name]");
    if (!ringTakesLayerOffers(track, ringName)) throw new Error(STABLE_DEFAULT_LAYER_OFFER_REFUSAL);
    const repo = flags.repo ?? DEFAULT_REPO;
    const layerOffer = await buildLayerOffer(repo, version);
    const platforms = await buildGithubPlatforms(repo, version);
    let data;
    let fellBack = false;
    try {
      data = await call("POST", "/updates/admin/sync-auto-ring", { appId, track, ringName, targetVersion: version, platforms, layerOffer });
    } catch (error) {
      // A server deployed before this route: keep at least the offer moving.
      if (error?.status !== 404) throw error;
      fellBack = true;
      const offered = await call("POST", "/updates/admin/set-layer-offer", { appId, track, ringName, layerOffer, onlyIfAuto: true });
      data = { ok: true, pinned: [], changed: offered.changed ?? [] };
    }
    return {
      data: { ...data, fellBack },
      print: () => {
        if (fellBack) console.log("Server has no sync-auto-ring route yet; moved only the layer offer.");
        if (!data.pinned.length && !data.changed.length) {
          console.log(`[${track}] ring '${ringName}' has no pin marked for automatic layer offers, or is already at ${version} or newer; nothing changed.`);
          return;
        }
        if (data.pinned.length) console.log(`Pinned ${version} on [${track}] ring '${ringName}' (${data.pinned.map((p) => `${p.platform} from ${p.fromVersion}`).join(", ")}).`);
        if (data.changed.length) console.log(`Offered layers ${layerOffer.version} (seq ${layerOffer.seq}, ${layerOffer.kind}) on [${track}] ring '${ringName}' (${data.changed.map((c) => c.platform).join(", ")}).`);
      },
    };
  },
  "clear-layer-offer": async ({ call, appId, args, flags }) => {
    const [track, ringName] = args;
    if (!track || !ringName) throw new Error("Usage: clear-layer-offer <stable|beta> <ring> [--platform <p>] [--no-auto]");
    const data = await call("POST", "/updates/admin/clear-layer-offer", {
      appId,
      track,
      ringName,
      ...(flags.platform ? { platform: flags.platform } : {}),
      ...(flags["no-auto"] ? { auto: false } : {}),
    });
    return { data, print: () => console.log(`Cleared layer offers on [${track}] ring '${ringName}' (${data.changed.map((c) => c.platform).join(", ") || "none"}).`) };
  },
  revoke: async ({ call, appId, args, flags }) => {
    const [version] = args;
    if (!version) throw new Error("Usage: revoke <version> [--platform *] [--reason \"...\"]");
    const data = await call("POST", "/updates/admin/revoke", {
      appId,
      version,
      platform: flags.platform ?? "*",
      ...(flags.reason ? { reason: flags.reason } : {}),
    });
    return { data, print: () => console.log(`REVOKED ${data.revoked.version} (${data.revoked.platform})${data.revoked.reason ? ` — ${data.revoked.reason}` : ""}.`) };
  },
  unrevoke: async ({ call, appId, args, flags }) => {
    const [version] = args;
    if (!version) throw new Error("Usage: unrevoke <version> [--platform *]");
    const data = await call("POST", "/updates/admin/unrevoke", {
      appId,
      version,
      platform: flags.platform ?? "*",
    });
    return { data, print: () => console.log(`Unrevoked ${version} (${flags.platform ?? "*"}): ${data.removed} row(s) removed.`) };
  },
  halt: async ({ call, appId, flags }) => {
    const data = await call("POST", "/updates/admin/halt", {
      appId,
      track: flags.track ?? "*",
      ringName: flags.ring ?? "*",
      ...(flags.reason ? { reason: flags.reason } : {}),
    });
    return { data, print: () => console.log(`HALTED rollouts for app=${data.halt.appId} track=${data.halt.track} ring=${data.halt.ringName}${data.halt.reason ? ` — ${data.halt.reason}` : ""}.`) };
  },
  resume: async ({ call, appId, flags }) => {
    const data = await call("POST", "/updates/admin/resume", {
      appId,
      track: flags.track ?? "*",
      ringName: flags.ring ?? "*",
    });
    return {
      data,
      print: () => console.log(
        `CLEARED halt scope for app=${data.halt.appId} track=${data.halt.track} ring=${data.halt.ringName} (broader '*' halts, if any, remain active; check 'status').`,
      ),
    };
  },
};

async function main() {
  const { command, args, flags } = parseCliArgs(process.argv.slice(2));
  if (command === "help" || flags.help) {
    console.log(USAGE);
    return;
  }
  const handler = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : null;
  if (!handler) throw new Error(`Unknown command: ${command}\n\n${USAGE}`);

  const origin = resolveOrigin(process.env.ADE_ACCOUNT_ORIGIN);
  const token = process.env.CLOUD_OWNER_TOKEN?.trim();
  if (!token) {
    throw new Error("CLOUD_OWNER_TOKEN is required. Run under: ade secrets exec --env CLOUD_OWNER_TOKEN -- node scripts/release-tools/rollout-rings.mjs ...");
  }
  const call = (method, routePath, body) => apiCall(origin, token, method, routePath, body);
  const { data, print } = await handler({ call, appId: flags.app ?? DEFAULT_APP_ID, args, flags });
  if (flags.json) console.log(JSON.stringify(data, null, 2));
  else print();
}

function isMainModule() {
  if (!process.argv[1]) return false;
  let entry = path.resolve(process.argv[1]);
  let self = fileURLToPath(import.meta.url);
  try {
    entry = fs.realpathSync(entry);
    self = fs.realpathSync(self);
  } catch {
    // Fall back to resolved paths if realpath fails.
  }
  return process.platform === "win32" ? entry.toLowerCase() === self.toLowerCase() : entry === self;
}

if (isMainModule()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
