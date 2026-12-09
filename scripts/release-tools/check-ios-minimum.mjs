#!/usr/bin/env node
// Guardrail for the iPhone minimum compatibility rule (docs/plans/beta-track.md
// and .agents/skills/release/SKILL.md):
//
//   MIN_SUPPORTED_MOBILE_APP_VERSION / MIN_SUPPORTED_MOBILE_APP_BUILD in
//   apps/desktop/src/shared/syncMobileCompatibility.ts MUST NEVER exceed the
//   highest valid, unexpired build of the normal App Store DAEX app
//   (App Store Connect app 6762759870). Raising it above the normal app locks
//   out App Store iPhone users as soon as Beta machines pick up the build.
//
// Usage:
//   node scripts/release-tools/check-ios-minimum.mjs [--sha <commit>] [--root <dir>] [--require-asc] [--git-tags-only]
//
// When APPLE_API_KEY_P8, APPLE_API_KEY_ID and APPLE_API_ISSUER are set (and
// --git-tags-only is not passed), queries the App Store Connect API directly
// for app 6762759870's valid, unexpired iOS builds. Otherwise (unless
// --require-asc is set) falls back to the newest `ios-v<mv>-build<n>` git tag.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const STABLE_IOS_APP_ID = "6762759870";
export const COMPAT_RELATIVE_PATH = "apps/desktop/src/shared/syncMobileCompatibility.ts";
export const ASC_API_BASE = "https://api.appstoreconnect.apple.com/v1";
const NORMAL_IOS_TAG = /^ios-v(\d+(?:\.\d+)*)-build(\d+)$/;

/** Parses MIN_SUPPORTED_MOBILE_APP_VERSION and MIN_SUPPORTED_MOBILE_APP_BUILD. */
export function parseMobileMinimum(source, fileLabel = COMPAT_RELATIVE_PATH) {
  const versionMatches = [
    ...source.matchAll(/^export const MIN_SUPPORTED_MOBILE_APP_VERSION(?:\s*:\s*string)?\s*=\s*["'](\d+(?:\.\d+)*)["']\s*;/gm),
  ];
  if (versionMatches.length !== 1) {
    throw new Error(
      `${fileLabel}: expected exactly one export const MIN_SUPPORTED_MOBILE_APP_VERSION = "<version>";, found ${versionMatches.length}.`,
    );
  }
  const buildMatches = [
    ...source.matchAll(/^export const MIN_SUPPORTED_MOBILE_APP_BUILD(?:\s*:\s*number)?\s*=\s*(\d+)\s*;/gm),
  ];
  if (buildMatches.length !== 1) {
    throw new Error(
      `${fileLabel}: expected exactly one export const MIN_SUPPORTED_MOBILE_APP_BUILD = <integer>;, found ${buildMatches.length}.`,
    );
  }
  const build = Number(buildMatches[0][1]);
  if (!Number.isSafeInteger(build) || build < 1) {
    throw new Error(`${fileLabel}: MIN_SUPPORTED_MOBILE_APP_BUILD must be a positive integer.`);
  }
  return { version: versionMatches[0][1], build };
}

export function compareMarketingVersions(left, right) {
  const a = String(left).split(".").map((part) => Number.parseInt(part, 10) || 0);
  const b = String(right).split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Compares two `(version, build)` pairs using the exact pair rule from
 * `syncMobileCompatibility.ts`: marketing version first, then build number.
 */
export function compareMobileVersionBuild(left, right) {
  const versionOrder = compareMarketingVersions(left.version, right.version);
  if (versionOrder !== 0) return versionOrder;
  return left.build - right.build;
}

/**
 * Extracts the highest valid, unexpired iOS `(version, build)` pair from one or
 * more App Store Connect `/v1/builds?include=preReleaseVersion` JSON pages.
 */
export function highestValidIosBuildFromAscPages(pages) {
  const preReleaseById = new Map();
  for (const page of pages) {
    for (const item of page?.included ?? []) {
      if (item?.type !== "preReleaseVersions" || !item?.id) continue;
      const version = item.attributes?.version;
      const platform = item.attributes?.platform;
      if (typeof version === "string" && /^\d+(?:\.\d+)*$/.test(version)) {
        preReleaseById.set(item.id, { version, platform });
      }
    }
  }
  let best = null;
  for (const page of pages) {
    for (const build of page?.data ?? []) {
      const attrs = build?.attributes;
      if (!attrs || attrs.processingState !== "VALID" || attrs.expired === true) continue;
      const buildText = String(attrs.version ?? "").trim();
      if (!/^\d+$/.test(buildText)) continue;
      const preId = build?.relationships?.preReleaseVersion?.data?.id;
      const pre = preId ? preReleaseById.get(preId) : null;
      if (!pre || (pre.platform && pre.platform !== "IOS")) continue;
      const candidate = { version: pre.version, build: Number.parseInt(buildText, 10) };
      if (!best || compareMobileVersionBuild(candidate, best) > 0) best = candidate;
    }
  }
  return best;
}

/**
 * Finds the highest `(version, build)` across normal App Store iOS release tags
 * (`ios-v<mv>-build<n>`). Beta tags (`ios-beta-v*`) are ignored.
 */
export function highestIosBuildFromGitTags(tags) {
  let best = null;
  for (const tag of tags) {
    const match = NORMAL_IOS_TAG.exec(String(tag ?? "").trim());
    if (!match) continue;
    const candidate = { version: match[1], build: Number.parseInt(match[2], 10) };
    if (!best || compareMobileVersionBuild(candidate, best) > 0) best = candidate;
  }
  return best;
}

function base64Url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/** Signs an App Store Connect API ES256 JWT using built-in node:crypto. */
export function createAscJwt({ keyId, issuerId, privateKeyPem, nowSec = Math.floor(Date.now() / 1000) }) {
  const header = base64Url(JSON.stringify({ alg: "ES256", kid: keyId, typ: "JWT" }));
  const payload = base64Url(JSON.stringify({
    iss: issuerId,
    iat: nowSec,
    exp: nowSec + 600,
    aud: "appstoreconnect-v1",
  }));
  const signingInput = `${header}.${payload}`;
  const signature = crypto.sign("sha256", Buffer.from(signingInput), {
    key: privateKeyPem,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${base64Url(signature)}`;
}

export async function fetchHighestValidIosBuildFromAsc({
  appId = STABLE_IOS_APP_ID,
  keyId,
  issuerId,
  privateKeyPem,
  apiBase = ASC_API_BASE,
  fetchImpl = fetch,
  maxPages = 10,
  retries = 3,
  retryDelayMs = 2_000,
}) {
  const token = createAscJwt({ keyId, issuerId, privateKeyPem });
  const initialUrl = new URL(`${apiBase}/builds`);
  initialUrl.searchParams.set("filter[app]", appId);
  initialUrl.searchParams.set("filter[processingState]", "VALID");
  initialUrl.searchParams.set("filter[expired]", "false");
  initialUrl.searchParams.set("include", "preReleaseVersion");
  initialUrl.searchParams.set("fields[builds]", "version,processingState,expired,preReleaseVersion");
  initialUrl.searchParams.set("fields[preReleaseVersions]", "version,platform");
  initialUrl.searchParams.set("limit", "200");

  const pages = [];
  let nextUrl = initialUrl.toString();
  for (let pageIndex = 0; pageIndex < maxPages && nextUrl; pageIndex += 1) {
    let lastError = null;
    let body = null;
    for (let attempt = 1; attempt <= retries; attempt += 1) {
      try {
        const response = await fetchImpl(nextUrl, {
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/json",
          },
        });
        if (response.ok) {
          body = await response.json();
          lastError = null;
          break;
        }
        const retryable = response.status >= 500 || response.status === 429;
        lastError = new Error(`App Store Connect API answered HTTP ${response.status}`);
        if (!retryable || attempt === retries) throw lastError;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt === retries) throw lastError;
      }
      if (retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
      }
    }
    if (lastError) throw lastError;
    pages.push(body);
    nextUrl = typeof body?.links?.next === "string" ? body.links.next : "";
  }
  return highestValidIosBuildFromAscPages(pages);
}

export function evaluateIosMinimum({ minimum, highestPublished, sourceLabel }) {
  if (!highestPublished) {
    return {
      ok: false,
      reason: `no valid unexpired normal App Store DAEX iOS build found from ${sourceLabel}`,
    };
  }
  if (compareMobileVersionBuild(minimum, highestPublished) > 0) {
    return {
      ok: false,
      reason:
        `MIN_SUPPORTED_MOBILE_APP_VERSION/BUILD (${minimum.version} build ${minimum.build}) exceeds the newest valid unexpired normal App Store DAEX iOS build ` +
        `(${highestPublished.version} build ${highestPublished.build} from ${sourceLabel}). ` +
        `Publishing this beta would lock out App Store iPhone users until a newer normal iOS build is released.`,
    };
  }
  return {
    ok: true,
    reason:
      `iOS minimum ${minimum.version} (${minimum.build}) <= normal App Store DAEX iOS ${highestPublished.version} (${highestPublished.build}) [${sourceLabel}]`,
  };
}

function parseArgs(argv) {
  const options = {
    sha: "",
    root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."),
    requireAsc: false,
    gitTagsOnly: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--sha") options.sha = argv[++index] ?? "";
    else if (arg === "--root") options.root = path.resolve(argv[++index] ?? ".");
    else if (arg === "--require-asc") options.requireAsc = true;
    else if (arg === "--git-tags-only") options.gitTagsOnly = true;
    else throw new Error(`Unknown argument ${arg}`);
  }
  return options;
}

function readCompatSource({ root, sha }) {
  if (sha) {
    return execFileSync("git", ["show", `${sha}:${COMPAT_RELATIVE_PATH}`], {
      cwd: root,
      encoding: "utf8",
    });
  }
  return fs.readFileSync(path.join(root, COMPAT_RELATIVE_PATH), "utf8");
}

function listGitTags(root) {
  return execFileSync("git", ["tag", "--list", "ios-v*-build*"], {
    cwd: root,
    encoding: "utf8",
  })
    .split(/\r?\n/)
    .filter(Boolean);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2));
  const minimum = parseMobileMinimum(readCompatSource(options));

  const keyId = process.env.APPLE_API_KEY_ID?.trim() ?? "";
  const issuerId = process.env.APPLE_API_ISSUER?.trim() ?? "";
  const privateKeyPem = process.env.APPLE_API_KEY_P8?.trim() ?? "";
  const hasAscCreds = Boolean(keyId && issuerId && privateKeyPem);

  let highestPublished = null;
  let sourceLabel = "";
  if (!options.gitTagsOnly && hasAscCreds) {
    highestPublished = await fetchHighestValidIosBuildFromAsc({
      keyId,
      issuerId,
      privateKeyPem,
    });
    sourceLabel = `App Store Connect app ${STABLE_IOS_APP_ID}`;
  } else if (options.requireAsc) {
    const message = "APPLE_API_KEY_P8, APPLE_API_KEY_ID, and APPLE_API_ISSUER are required for --require-asc.";
    if (process.env.GITHUB_ACTIONS === "true") console.error(`::error::${message}`);
    else console.error(message);
    process.exit(1);
  } else {
    highestPublished = highestIosBuildFromGitTags(listGitTags(options.root));
    sourceLabel = "git ios-v* tags";
  }

  const verdict = evaluateIosMinimum({ minimum, highestPublished, sourceLabel });
  if (!verdict.ok) {
    if (process.env.GITHUB_ACTIONS === "true") console.error(`::error::${verdict.reason}`);
    else console.error(`FAIL: ${verdict.reason}`);
    process.exit(1);
  }
  console.log(`OK: ${verdict.reason}`);
}
