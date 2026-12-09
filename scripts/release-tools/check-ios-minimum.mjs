#!/usr/bin/env node
// Guardrail for the iPhone minimum compatibility rule (docs/plans/beta-track.md
// and .agents/skills/release/SKILL.md):
//
//   MIN_SUPPORTED_MOBILE_APP_VERSION / MIN_SUPPORTED_MOBILE_APP_BUILD in
//   apps/desktop/src/shared/syncMobileCompatibility.ts MUST NEVER exceed the
//   highest valid normal App Store DAEX iOS build (App Store Connect app
//   6762759870 — either an unexpired TestFlight build or the live READY_FOR_SALE
//   App Store release build). Raising it above the normal app locks out App
//   Store iPhone users as soon as Beta machines pick up the build.
//
// Usage:
//   node scripts/release-tools/check-ios-minimum.mjs [--sha <commit>] [--root <dir>] [--require-asc] [--git-tags-only]
//
// When APPLE_API_KEY_P8, APPLE_API_KEY_ID and APPLE_API_ISSUER are set (and
// --git-tags-only is not passed), queries the App Store Connect API directly
// for app 6762759870. Otherwise (unless --require-asc is set) falls back to
// the newest `ios-v<mv>-build<n>` git tag.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDirectExecution } from "../beta/beta-lib.mjs";
import { readIntegerConstant } from "./release-manifest.mjs";

export const STABLE_IOS_APP_ID = "6762759870";
export const COMPAT_RELATIVE_PATH = "apps/desktop/src/shared/syncMobileCompatibility.ts";
export const ASC_API_BASE = "https://api.appstoreconnect.apple.com/v1";
const NORMAL_IOS_TAG = /^ios-v(\d+(?:\.\d+)*)-build(\d+)$/;
const ASC_FETCH_TIMEOUT_MS = 15_000;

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
  const build = readIntegerConstant(source, "MIN_SUPPORTED_MOBILE_APP_BUILD", fileLabel);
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
 * Extracts the highest live App Store (`READY_FOR_SALE`) iOS `(version, build)`
 * pair from `/v1/apps/{id}/appStoreVersions?include=build` pages.
 * TestFlight marks builds `expired: true` after 90 days even while a release is
 * still live on the App Store; checking live App Store versions prevents a
 * 90-day quiet period on `apps/ios/` from falsely blocking desktop betas.
 */
export function highestLiveAppStoreIosBuildFromPages(pages) {
  const buildById = new Map();
  for (const page of pages) {
    for (const item of page?.included ?? []) {
      if (item?.type !== "builds" || !item?.id) continue;
      const attrs = item.attributes;
      if (!attrs || attrs.processingState !== "VALID") continue;
      const buildText = String(attrs.version ?? "").trim();
      if (/^\d+$/.test(buildText)) {
        buildById.set(item.id, Number.parseInt(buildText, 10));
      }
    }
  }
  let best = null;
  for (const page of pages) {
    for (const ver of page?.data ?? []) {
      const attrs = ver?.attributes;
      if (!attrs || attrs.appStoreState !== "READY_FOR_SALE") continue;
      if (attrs.platform && attrs.platform !== "IOS") continue;
      const version = String(attrs.versionString ?? "").trim();
      if (!/^\d+(?:\.\d+)*$/.test(version)) continue;
      const buildId = ver?.relationships?.build?.data?.id;
      const build = buildId ? buildById.get(buildId) : undefined;
      if (build === undefined) continue;
      const candidate = { version, build };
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

async function fetchAscPages({
  initialUrl,
  token,
  fetchImpl,
  maxPages,
  retries,
  retryDelayMs,
  timeoutMs,
}) {
  const pages = [];
  let nextUrl = initialUrl;
  for (let pageIndex = 0; pageIndex < maxPages && nextUrl; pageIndex += 1) {
    let body = null;
    for (let attempt = 1; attempt <= retries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response;
      try {
        response = await fetchImpl(nextUrl, {
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/json",
          },
          signal: controller.signal,
        });
      } catch (error) {
        clearTimeout(timer);
        if (attempt === retries) throw error instanceof Error ? error : new Error(String(error));
        if (retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
        continue;
      }

      if (response.ok) {
        try {
          body = await response.json();
        } finally {
          clearTimeout(timer);
        }
        break;
      }

      clearTimeout(timer);
      const retryable = response.status >= 500 || response.status === 429;
      const httpError = new Error(`App Store Connect API answered HTTP ${response.status}`);
      if (!retryable || attempt === retries) throw httpError;
      if (retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
    }
    pages.push(body);
    nextUrl = typeof body?.links?.next === "string" ? body.links.next : "";
  }
  if (nextUrl) {
    throw new Error(`App Store Connect pagination exceeded ${maxPages}-page cap; refusing to trust partial build list.`);
  }
  return pages;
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
  timeoutMs = ASC_FETCH_TIMEOUT_MS,
}) {
  const token = createAscJwt({ keyId, issuerId, privateKeyPem });

  const buildsUrl = new URL(`${apiBase}/builds`);
  buildsUrl.searchParams.set("filter[app]", appId);
  buildsUrl.searchParams.set("filter[processingState]", "VALID");
  buildsUrl.searchParams.set("filter[expired]", "false");
  buildsUrl.searchParams.set("sort", "-uploadedDate");
  buildsUrl.searchParams.set("include", "preReleaseVersion");
  buildsUrl.searchParams.set("fields[builds]", "version,processingState,expired,preReleaseVersion");
  buildsUrl.searchParams.set("fields[preReleaseVersions]", "version,platform");
  buildsUrl.searchParams.set("limit", "200");

  const buildsPages = await fetchAscPages({
    initialUrl: buildsUrl.toString(),
    token,
    fetchImpl,
    maxPages,
    retries,
    retryDelayMs,
    timeoutMs,
  });
  let best = highestValidIosBuildFromAscPages(buildsPages);

  // Also check the live READY_FOR_SALE App Store version so a normal release
  // older than TestFlight's 90-day build expiry window still counts as published.
  const storeUrl = new URL(`${apiBase}/apps/${appId}/appStoreVersions`);
  storeUrl.searchParams.set("filter[platform]", "IOS");
  storeUrl.searchParams.set("filter[appStoreState]", "READY_FOR_SALE");
  storeUrl.searchParams.set("include", "build");
  storeUrl.searchParams.set("fields[appStoreVersions]", "versionString,appStoreState,platform,build");
  storeUrl.searchParams.set("fields[builds]", "version,processingState");
  storeUrl.searchParams.set("limit", "50");

  const storePages = await fetchAscPages({
    initialUrl: storeUrl.toString(),
    token,
    fetchImpl,
    maxPages: 3,
    retries,
    retryDelayMs,
    timeoutMs,
  });
  const liveStoreBest = highestLiveAppStoreIosBuildFromPages(storePages);
  if (liveStoreBest && (!best || compareMobileVersionBuild(liveStoreBest, best) > 0)) {
    best = liveStoreBest;
  }
  return best;
}

export function evaluateIosMinimum({ minimum, highestPublished, sourceLabel }) {
  if (!highestPublished) {
    return {
      ok: false,
      reason: `no valid normal App Store DAEX iOS build found from ${sourceLabel}`,
    };
  }
  if (compareMobileVersionBuild(minimum, highestPublished) > 0) {
    return {
      ok: false,
      reason:
        `MIN_SUPPORTED_MOBILE_APP_VERSION/BUILD (${minimum.version} build ${minimum.build}) exceeds the newest valid normal App Store DAEX iOS build ` +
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
      windowsHide: true,
    });
  }
  return fs.readFileSync(path.join(root, COMPAT_RELATIVE_PATH), "utf8");
}

function listGitTags(root) {
  return execFileSync("git", ["tag", "--list", "ios-v*-build*"], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  })
    .split(/\r?\n/)
    .filter(Boolean);
}

if (isDirectExecution(import.meta.url)) {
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
