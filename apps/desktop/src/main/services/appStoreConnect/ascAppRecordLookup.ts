import { X509Certificate } from "node:crypto";
import type { AppStoreConnectVaultCredential } from "../../../shared/appStoreConnect";
import { BRAND } from "../../../shared/brand";
import { mintAppStoreConnectJwt } from "./ascProcess";

/**
 * A release dry run's read-only question to App Store Connect: is this bundle
 * ID registered for the team, and is there an app record for it? Two GETs
 * with a short-lived token; nothing is created or changed. A dry run never
 * claims a check passed without this answer (`unchecked` says why).
 */
export type AscAppRecordLookup =
  | ({ state: "found"; bundleIdRegistered: boolean; appName: string; appId: string } & AscSigningAnswer)
  | ({ state: "no_app"; bundleIdRegistered: boolean } & AscSigningAnswer)
  | { state: "unchecked"; reason: string; keyRefused: boolean };

/** What the same key says about signing, when the caller asked (`AscSigningQuestion`). */
export type AscSigningAnswer = {
  /**
   * The Developer Team ID Xcode signs with. A signing certificate names it
   * outright. With no certificate yet, the bundle ID's App ID prefix stands
   * in: the same value for a current account, but an older one can hold
   * bundle IDs with another prefix, so the source is kept.
   */
  developerTeam?: { id: string; source: "certificate" | "app-id-prefix" } | null;
  /** Of `appGroupBundleIds`: registered with Apple, with App Groups not turned on. */
  appGroupsOff?: string[];
};

export type AscSigningQuestion = {
  /** Read the Developer Team ID: the project on disk doesn't name one. */
  developerTeam?: boolean;
  /** Bundle IDs of the targets whose entitlements use App Groups. */
  appGroupBundleIds?: readonly string[];
};

const ASC_API = "https://api.appstoreconnect.apple.com/v1";
const LOOKUP_TIMEOUT_MS = 12_000;

/** What the person reads when the app record is missing: the next step, with consent. */
export const CREATE_APP_FIRST = "Create the app in App Store Connect first (your agent can do it with your OK).";

type Fetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export async function lookupAscAppRecord(
  credential: Pick<AppStoreConnectVaultCredential, "keyId" | "issuerId" | "privateKeyPem">,
  bundleId: string,
  options: { fetchImpl?: Fetch; signal?: AbortSignal; timeoutMs?: number } & AscSigningQuestion = {},
): Promise<AscAppRecordLookup> {
  const doFetch: Fetch = options.fetchImpl ?? ((url, init) => fetch(url, init));
  let token: string;
  try {
    token = mintAppStoreConnectJwt(credential);
  } catch {
    return { state: "unchecked", reason: "the saved App Store Connect key could not sign a request", keyRefused: true };
  }
  const timeout = AbortSignal.timeout(options.timeoutMs ?? LOOKUP_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  const id = encodeURIComponent(bundleId);
  // Every page Apple returns (a filter can match more than the exact ID), up to a bound.
  const read = async (first: string, included?: Row[]): Promise<Row[]> => {
    const rows: Row[] = [];
    let url: string | null = first;
    for (let page = 0; url && page < 10; page += 1) {
      const response = await doFetch(url, { headers, signal });
      if (response.status === 401 || response.status === 403) throw new KeyRefused();
      if (!response.ok) throw new Error(`App Store Connect answered ${response.status}`);
      const body = await response.json() as { data?: unknown; included?: unknown; links?: { next?: unknown } };
      if (Array.isArray(body?.data)) rows.push(...body.data as Row[]);
      if (included && Array.isArray(body?.included)) included.push(...body.included as Row[]);
      const next = body?.links?.next;
      url = typeof next === "string" && next.startsWith(`${ASC_API}/`) ? next : null;
    }
    return rows;
  };
  // Extra questions never decide the record: a key whose role can't read
  // certificates still checks the app, and the answer is only left out.
  const certificateTeam = async (): Promise<string | null> => {
    const rows = await read(`${ASC_API}/certificates?fields[certificates]=certificateContent&limit=20`).catch(() => []);
    for (const row of rows) {
      const team = certificateTeamId(row.attributes?.certificateContent);
      if (team) return team;
    }
    return null;
  };
  const appGroupsOff = async (): Promise<string[]> => {
    const wanted = [...new Set(options.appGroupBundleIds ?? [])].slice(0, 20);
    if (!wanted.length) return [];
    const included: Row[] = [];
    const rows = await read(
      `${ASC_API}/bundleIds?filter[identifier]=${wanted.map(encodeURIComponent).join(",")}&fields[bundleIds]=identifier,bundleIdCapabilities`
        + "&include=bundleIdCapabilities&fields[bundleIdCapabilities]=capabilityType&limit[bundleIdCapabilities]=50&limit=200",
      included,
    ).catch(() => []);
    const groups = new Set(included.filter((item) => item.attributes?.capabilityType === "APP_GROUPS").map((item) => item.id));
    return wanted.filter((identifier) => {
      const row = rows.find((candidate) => candidate.attributes?.identifier === identifier);
      const linked = row?.relationships?.bundleIdCapabilities?.data;
      // Not registered yet, or no capability list in the answer: nothing to warn about.
      return Array.isArray(linked) && !linked.some((item) => groups.has(item?.id));
    });
  };
  try {
    // Apple's filters can match more than the exact ID: compare it exactly here.
    const [apps, bundleIds, teamOnCertificate, groupsOff] = await Promise.all([
      read(`${ASC_API}/apps?filter[bundleId]=${id}&fields[apps]=name,bundleId&limit=200`),
      read(`${ASC_API}/bundleIds?filter[identifier]=${id}&fields[bundleIds]=identifier,seedId&limit=200`),
      options.developerTeam ? certificateTeam() : Promise.resolve(null),
      appGroupsOff(),
    ]);
    const registration = bundleIds.find((row) => row.attributes?.identifier === bundleId);
    const registered = Boolean(registration);
    const prefix = registration?.attributes?.seedId;
    const signing: AscSigningAnswer = {
      ...(options.developerTeam ? {
        developerTeam: teamOnCertificate ? { id: teamOnCertificate, source: "certificate" as const }
          : typeof prefix === "string" && TEAM_ID.test(prefix) ? { id: prefix, source: "app-id-prefix" as const } : null,
      } : {}),
      ...(groupsOff.length ? { appGroupsOff: groupsOff } : {}),
    };
    const app = apps.find((row) => row.attributes?.bundleId === bundleId);
    if (app) {
      const name = typeof app.attributes?.name === "string" && app.attributes.name.trim() ? app.attributes.name.trim() : bundleId;
      return { state: "found", bundleIdRegistered: true, appName: name, appId: String(app.id ?? ""), ...signing };
    }
    return { state: "no_app", bundleIdRegistered: registered, ...signing };
  } catch (error) {
    if (error instanceof KeyRefused) {
      return { state: "unchecked", reason: "Apple refused the App Store Connect key", keyRefused: true };
    }
    const timedOut = timeout.aborted;
    return {
      state: "unchecked",
      reason: timedOut ? "App Store Connect didn't answer in time" : `couldn't reach App Store Connect (${error instanceof Error ? error.message : String(error)})`,
      keyRefused: false,
    };
  }
}

class KeyRefused extends Error {}

type Row = {
  id?: unknown;
  attributes?: Record<string, unknown>;
  relationships?: { bundleIdCapabilities?: { data?: Array<{ id?: unknown } | null> } };
};

const TEAM_ID = /^[A-Z0-9]{10}$/;

/** Every certificate Apple issues to a team carries its Team ID as the subject's organizational unit. */
function certificateTeamId(content: unknown): string | null {
  if (typeof content !== "string") return null;
  try {
    const unit = /^OU=(.+)$/m.exec(new X509Certificate(Buffer.from(content, "base64")).subject)?.[1]?.trim() ?? "";
    return TEAM_ID.test(unit) ? unit : null;
  } catch {
    return null;
  }
}

/** `com.example.myapp` and friends: the id a template ships with. */
export function isPlaceholderBundleId(bundleId: string): boolean {
  return /^(?:com|org|net)\.example(?:\.|$)/i.test(bundleId.trim());
}

type Check = { status: "pass" | "warn" | "fail" | "skip"; detail: string };

/**
 * The three dry-run lines this answer decides, in the person's words: the
 * key, the bundle ID and the app record. `teamLabel` names the team the key
 * belongs to. Shared by the Mac, peer Mac and cloud dry runs so they agree.
 */
export function appRecordChecks(lookup: AscAppRecordLookup, bundleId: string, teamLabel: string): {
  appStoreConnect: Check;
  bundleId: Check;
  appRecord: Check;
} {
  // A starter's placeholder is never the app the person means to ship, whatever Apple says.
  if (isPlaceholderBundleId(bundleId)) {
    const decided = appRecordChecks(lookup, "your.app.id", teamLabel);
    return {
      ...decided,
      bundleId: { status: "fail", detail: `${bundleId} is a starter placeholder. Pick your own, like com.yourname.${bundleId.split(".").pop() || "app"}, before releasing.` },
      appRecord: lookup.state === "found" ? decided.appRecord : { status: "skip", detail: "Needs your own bundle ID first." },
    };
  }
  if (lookup.state === "unchecked") {
    const why = `${lookup.reason}, so this wasn't checked`;
    return {
      appStoreConnect: lookup.keyRefused
        ? { status: "fail", detail: `${lookup.reason} for ${teamLabel}. Reconnect it (${BRAND.CLI} integrations connect appstore).` }
        : { status: "warn", detail: `${teamLabel}; ${why}.` },
      bundleId: { status: "warn", detail: `${bundleId} (${why})` },
      // Unconfirmed is not ready: the dry run fails and recommends no upload until Apple answers.
      appRecord: { status: "fail", detail: `Not checked: ${lookup.reason}. Run the dry run again before releasing.` },
    };
  }
  const appStoreConnect: Check = { status: "pass", detail: `signs with ${teamLabel} (checked with Apple just now)` };
  if (lookup.state === "found") {
    return {
      appStoreConnect,
      bundleId: { status: "pass", detail: `${bundleId} (registered with Apple)` },
      appRecord: { status: "pass", detail: `${lookup.appName}` },
    };
  }
  return {
    appStoreConnect,
    bundleId: lookup.bundleIdRegistered
      ? { status: "pass", detail: `${bundleId} (registered with Apple)` }
      : { status: "fail", detail: `${bundleId} isn't registered with Apple for ${teamLabel}.` },
    appRecord: { status: "fail", detail: `No app with bundle ID ${bundleId} in App Store Connect. ${CREATE_APP_FIRST}` },
  };
}
