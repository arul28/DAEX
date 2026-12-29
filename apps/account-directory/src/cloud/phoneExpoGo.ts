/**
 * Expo Go's Simulator app from DAEX's own R2 bucket (`EXPO_GO`), so a cloud
 * iPhone downloads it and no person uploads it.
 *
 * `scripts/publish-expo-go.mjs` puts Expo's official client there, as one
 * `<Name>.app` in a `.zip`, under a name that holds its SHA-256. An object
 * never changes. One manifest per SDK names the versions.
 *
 * The bucket holds only Expo Go: no account's data is in it, and an account's
 * deletion never touches it. With no bucket, no manifest or no object, the
 * answer is `available: false` and the client uses its own copy.
 *
 * An R2 binding can't sign links, so the phone downloads through this Worker
 * (`handleExpoGoFile`) with a link that is signed and short-lived. The link
 * stays on the server and at the phone's provider: no answer and no log has it.
 */

import { constantTimeEqual, toHex } from "../../../worker-common/src/crypto";
import { CLOUD_PATHS, type CloudPhoneExpoGo } from "./contract";
import { fail } from "./http";
import { cachedHmacSha256Key } from "./seal";
import { reportCloudFailure, type CloudEnv } from "./store";

export const EXPO_GO_BUNDLE_ID = "host.exp.Exponent";
/** A link lives this long: a phone in line for its Mac downloads the app only when it comes up. */
const LINK_SECONDS = 30 * 60;
const CLIENT_VERSION = /^\d{1,4}(?:\.\d{1,6}){1,3}$/;
const DIGEST = /^[0-9a-f]{64}$/;

type ExpoGoEnv = Pick<CloudEnv, "EXPO_GO" | "CLOUD_CHAT_MASTER_KEY">;
type ExpoGoFile = { sdkMajor: number; clientVersion: string; digest: string; size: number; key: string };

export const isExpoSdkMajor = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 40 && value <= 999;
export const isExpoGoVersion = (value: unknown): value is string => typeof value === "string" && CLIENT_VERSION.test(value);

const manifestKey = (sdkMajor: number): string => `expo-go/ios/${sdkMajor}/manifest.json`;
const fileKey = (sdkMajor: number, clientVersion: string, digest: string): string => `expo-go/ios/${sdkMajor}/${clientVersion}/${digest}.app.zip`;

/**
 * The Expo Go the server has for an SDK (`clientVersion`: that version, else
 * the manifest's newest), or null. The object's name is always made here from
 * checked parts, never taken from the manifest.
 */
export async function expoGoFile(env: ExpoGoEnv, sdkMajor: number, clientVersion?: string): Promise<ExpoGoFile | null> {
  const bucket = env.EXPO_GO;
  // Without the key no link can be signed, so there is nothing to offer.
  if (!bucket || !env.CLOUD_CHAT_MASTER_KEY?.trim()) return null;
  try {
    const stored = await bucket.get(manifestKey(sdkMajor));
    if (!stored) return null;
    const manifest = JSON.parse(new TextDecoder().decode(await stored.arrayBuffer())) as { latest?: unknown; versions?: Record<string, { sha256?: unknown; size?: unknown }> } | null;
    const version = clientVersion ?? manifest?.latest;
    if (!isExpoGoVersion(version) || !manifest?.versions || !Object.hasOwn(manifest.versions, version)) return null;
    const { sha256, size } = manifest.versions[version] ?? {};
    if (typeof sha256 !== "string" || !DIGEST.test(sha256) || typeof size !== "number" || !Number.isInteger(size) || size <= 0) return null;
    const key = fileKey(sdkMajor, version, sha256);
    const head = await bucket.head(key);
    // A manifest whose object is missing or cut short offers nothing.
    if (!head || head.size !== size) return null;
    return { sdkMajor, clientVersion: version, digest: sha256, size, key };
  } catch (error) {
    reportCloudFailure("cloud.phone_expo_go_unreadable", { sdkMajor, message: error instanceof Error ? error.name : "unknown" }, "cloud-phone");
    return null;
  }
}

/** `expo_go.resolve`. */
export async function resolveExpoGo(env: ExpoGoEnv, args: Record<string, unknown>): Promise<CloudPhoneExpoGo | Response> {
  const sdkMajor = args.sdk_major;
  if (!isExpoSdkMajor(sdkMajor)) return fail("bad_request", "sdk_major is the Expo SDK's number, such as 58.", 400);
  if (args.client_version !== undefined && !isExpoGoVersion(args.client_version)) return fail("bad_request", "client_version is an Expo Go version, such as 58.0.3.", 400);
  const file = await expoGoFile(env, sdkMajor, args.client_version as string | undefined);
  if (!file) return { available: false, sdk_major: sdkMajor };
  return { available: true, sdk_major: sdkMajor, client_version: file.clientVersion, bundle_id: EXPO_GO_BUNDLE_ID, digest: file.digest, size: file.size };
}

/* ---- The signed link ---- */

const encoder = new TextEncoder();

async function linkSignature(env: ExpoGoEnv, key: string, expires: number): Promise<string | null> {
  const secret = env.CLOUD_CHAT_MASTER_KEY?.trim();
  if (!secret) return null;
  // A label of its own keeps this key apart from every other use of the master key.
  const signer = await cachedHmacSha256Key(`ade.cloud.expo-go-link.v1\0${secret}`);
  return toHex(await crypto.subtle.sign("HMAC", signer, encoder.encode(`${key}\0${expires}`)));
}

/** A link a phone's provider downloads the file with, on this Worker's `origin`. */
export async function expoGoLink(env: ExpoGoEnv, file: ExpoGoFile, origin: string, now: number): Promise<string | null> {
  const expires = Math.floor(now / 1000) + LINK_SECONDS;
  const signature = await linkSignature(env, file.key, expires);
  if (!signature || !origin.startsWith("https://")) return null;
  return `${origin}${CLOUD_PATHS.phoneExpoGoFile}${file.sdkMajor}/${file.clientVersion}/${file.digest}.app.zip?exp=${expires}&sig=${signature}`;
}

export const isExpoGoFileRequest = (path: string, method: string): boolean => path.startsWith(CLOUD_PATHS.phoneExpoGoFile) && (method === "GET" || method === "HEAD");

/** A phone's download. Every refusal reads the same, so the answer never says what the bucket has. */
export async function handleExpoGoFile(request: Request, env: ExpoGoEnv, now: number): Promise<Response> {
  const url = new URL(request.url);
  const refused = (): Response => fail("not_found", "This link doesn't work any more.", 404);
  const parts = /^(\d{2,3})\/([0-9.]{3,30})\/([0-9a-f]{64})\.app\.zip$/.exec(url.pathname.slice(CLOUD_PATHS.phoneExpoGoFile.length));
  const expires = Number(url.searchParams.get("exp"));
  const given = url.searchParams.get("sig") ?? "";
  if (!parts || !env.EXPO_GO || !isExpoSdkMajor(Number(parts[1])) || !isExpoGoVersion(parts[2]) || !Number.isInteger(expires) || expires * 1000 <= now || !DIGEST.test(given)) return refused();
  const key = fileKey(Number(parts[1]), parts[2], parts[3]!);
  const expected = await linkSignature(env, key, expires);
  if (!expected || !constantTimeEqual(expected, given)) return refused();
  const headers = new Headers({ "content-type": "application/zip", "cache-control": "private, no-store", "accept-ranges": "bytes" });
  if (request.method === "HEAD") {
    const head = await env.EXPO_GO.head(key);
    if (!head) return refused();
    headers.set("content-length", String(head.size));
    return new Response(null, { headers });
  }
  // `bytes=<from>-<to?>` only: what a download that goes on after a cut asks for.
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get("range")?.trim() ?? "");
  if (range) {
    const head = await env.EXPO_GO.head(key);
    if (!head) return refused();
    const from = Number(range[1]);
    const to = Math.min(range[2] ? Number(range[2]) : head.size - 1, head.size - 1);
    if (from > to) return new Response(null, { status: 416, headers: { "content-range": `bytes */${head.size}` } });
    const part = await env.EXPO_GO.get(key, { range: { offset: from, length: to - from + 1 } });
    if (!part) return refused();
    headers.set("content-range", `bytes ${from}-${to}/${head.size}`);
    headers.set("content-length", String(to - from + 1));
    return new Response(part.body, { status: 206, headers });
  }
  const file = await env.EXPO_GO.get(key);
  if (!file) return refused();
  headers.set("content-length", String(file.size));
  return new Response(file.body, { headers });
}
