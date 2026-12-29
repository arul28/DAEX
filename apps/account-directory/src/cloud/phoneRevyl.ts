/**
 * The ADE Cloud iPhone on Revyl (`phones.ts` picks the provider per account):
 * its phones, their device calls, and what Revyl charges each account.
 *
 * Each account's calls run in its own Revyl workspace
 * (`phoneRevylWorkspace.ts`, which holds ADE's partner key); builds are the
 * account's, not a phone's (`phoneRevylBuild.ts`).
 *
 * Revyl has no token for one phone, so a brain never holds a Revyl
 * credential: it calls `POST /cloud/phone/call` with its own account token,
 * and this file sends the call to the account's live phone, from an allowlist
 * (`PROXY_ACTIONS`), and passes Revyl's answer back as it is.
 *
 * Revyl's phone has no time limit or spend cap of its own: the phone's
 * `stop_at` (`phones.ts`) is its limit, and the minute tick stops it. Its view
 * link opens ADE's own viewer page (`phoneViewerPage.ts`).
 */

import { CLOUD_PHONE_IDLE_SECONDS, CLOUD_PHONE_PROVIDER_IDLE_SECONDS } from "../../../desktop/src/shared/cloudPhone";
import {
  CLOUD_PATHS,
  withoutPhoneProviderNames,
  type CloudPhoneDevice,
  type CloudPhoneRevylTunnelAccess,
  type CloudPhoneTunnelControlResponse,
} from "./contract";
import { fail, json } from "./http";
import { buildBundleId, buildDownloadLink } from "./phoneArtifacts";
import { LIVE_STATES, TOKEN_MINUTES, VIEW_MINUTES, saysLinkFailed, stopRefused, type PhoneProviderServer, type ProviderInstall, type PhoneRead, type PhoneStarted, type PhoneWhere } from "./phoneProvider";
import { REVYL_MICROS_PER_SECOND } from "./phoneBuildMeter";
import { reportRevylFailure, revylDefaultImage, revylToolchainOf } from "./phoneRevylBuild";
import {
  SLOW_REQUEST_TIMEOUT_MS,
  UUID,
  callParts,
  forgetSessionKey,
  knownWorkspace,
  partner,
  resolveRevylGatewayStatus,
  revylConfigured,
  revylErrorOf,
  stringArg,
  workspaceApp,
  workspaceCall,
  workspaceJson,
  workspaceOf,
  type WorkspaceRow,
} from "./phoneRevylWorkspace";
import { accountRules, spendStatements, logCloud, reportCloudFailure, type CloudEnv } from "./store";

/** Revyl's idle stop takes 300 to 900 seconds. */
const MIN_IDLE_SECONDS = CLOUD_PHONE_PROVIDER_IDLE_SECONDS.revyl;

/** ADE's phone names as Revyl's models (`GET /execution/device-targets`). */
const REVYL_DEVICES: Record<CloudPhoneDevice, { model: string; os: string }> = {
  iphone: { model: "iPhone 18 Pro", os: "iOS 27.0" },
  "iphone-pro-max": { model: "iPhone 18 Pro Max", os: "iOS 27.0" },
  // Revyl's foldable (docs.revyl.com, devices/iphone-duo): folded or unfolded through `set_fold_state`.
  "iphone-duo": { model: "iPhone Duo", os: "iOS 27.1" },
  ipad: { model: "iPad Pro 13-inch (M4)", os: "iOS 27.0" },
};

/** A Revyl phone in the shape `phones.ts` keeps (NoMac's session shape). */
type RevylPhoneSession = {
  id: string;
  state: string;
  device?: string;
  ready_at?: string | null;
  created_at?: string;
  ended?: { reason?: string | null; at?: string | null } | null;
  cost?: { billed_seconds?: number; accrued_microunits?: string };
  /** Revyl's workflow run: its device calls name the phone by it. */
  ref: string | null;
};

/**
 * Revyl may start new phones: its key is set AND the owner's switch
 * `CLOUD_PHONE_REVYL` is `on`. Off (the default), every new phone is NoMac's,
 * whatever a beta row or `CLOUD_PHONE_PROVIDER` says; a Revyl phone already
 * running is still read, billed and stopped with the key.
 */
const revylEnabled = (env: Pick<CloudEnv, "REVYL_PARTNER_API_KEY" | "CLOUD_PHONE_REVYL">): boolean =>
  revylConfigured(env) && env.CLOUD_PHONE_REVYL?.trim().toLowerCase() === "on";


/* ---- Phones ---- */

const LIVE = new Set(["queued", "pending", "setup", "starting", "provisioning", "initializing", "running"]);
const isoOf = (value: unknown): string | null => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null);

/** Revyl's end words as ADE's (`idle`, `time_limit`, `stopped`, `failed`). */
function endReasonOf(status: string, error: unknown): string {
  if (status === "failed") return typeof error === "string" && /idle/i.test(error) ? "idle" : "failed";
  if (status === "timeout") return "idle";
  return "stopped";
}

/** Maps a Revyl device model string back to its ADE `CloudPhoneDevice`, or null when unrecognized. */
export function revylDeviceOf(raw: Record<string, unknown> | null): CloudPhoneDevice | null {
  const model = typeof raw?.device_model === "string"
    ? raw.device_model.trim().toLowerCase()
    : typeof raw?.device === "string"
      ? raw.device.trim().toLowerCase()
      : "";
  if (!model) return null;
  for (const [key, target] of Object.entries(REVYL_DEVICES) as Array<[CloudPhoneDevice, { model: string; os: string }]>) {
    if (key === model || target.model.toLowerCase() === model) return key;
  }
  return null;
}

function hasRawRevylDeviceField(raw: Record<string, unknown> | null): boolean {
  const model = typeof raw?.device_model === "string"
    ? raw.device_model.trim()
    : typeof raw?.device === "string"
      ? raw.device.trim()
      : "";
  return model.length > 0;
}

const KNOWN_ENDED = new Set(["stopped", "completed", "ended", "cancelled", "canceled", "failed", "terminated", "timeout", "timed_out"]);

/** A Revyl device session as `phones.ts` keeps a phone. Unknown statuses fail closed (`null`). */
function revylSessionOf(
  raw: Record<string, unknown> | null,
  device: string | null,
): { session: RevylPhoneSession; rawDevice: CloudPhoneDevice | null; hasRawDeviceField: boolean } | null {
  if (!raw || typeof raw.id !== "string" || typeof raw.status !== "string") return null;
  const status = raw.status.toLowerCase();
  if (!LIVE.has(status) && status !== "stopping" && !KNOWN_ENDED.has(status)) return null;
  const startedAt = isoOf(raw.started_at);
  const state = status === "running" && startedAt ? "ready"
    : LIVE.has(status) ? "provisioning"
      : status === "stopping" ? "stopping"
        : status === "failed" ? "failed" : "stopped";
  const ended = !LIVE.has(status) && status !== "stopping";
  // Revyl fills `duration_seconds` once a session ends; until then it has run since `started_at`.
  const endedAt = isoOf(raw.ended_at);
  const ran = startedAt ? ((endedAt ? Date.parse(endedAt) : Date.now()) - Date.parse(startedAt)) / 1_000 : 0;
  const seconds = Math.max(0, Math.ceil(Number(raw.duration_seconds) || ran) || 0);
  const rawDevice = revylDeviceOf(raw);
  const hasRawDeviceField = hasRawRevylDeviceField(raw);
  const resolvedDevice = rawDevice ?? device;
  return {
    rawDevice,
    hasRawDeviceField,
    session: {
      id: raw.id,
      state,
      ...(resolvedDevice ? { device: resolvedDevice } : {}),
      ready_at: startedAt,
      created_at: isoOf(raw.created_at) ?? undefined,
      ended: ended ? { reason: endReasonOf(status, raw.error_message), at: endedAt } : null,
      cost: { billed_seconds: seconds, accrued_microunits: String(seconds * REVYL_MICROS_PER_SECOND) },
      ref: typeof raw.workflow_run_id === "string" ? raw.workflow_run_id : null,
    },
  };
}

export type ReadRevylOutcome =
  | { kind: "ok"; session: RevylPhoneSession; rawDevice: CloudPhoneDevice | null; hasRawDeviceField: boolean }
  | { kind: "gone" }
  | { kind: "error"; status: number };

/** Reads one Revyl phone, distinguishing 404/410 (confirmed gone) from transient/5xx read errors. */
export async function readRevylPhoneDetailed(
  env: CloudEnv,
  userId: string,
  phoneId: string,
  device: string | null,
  existingWorkspace?: WorkspaceRow,
): Promise<ReadRevylOutcome> {
  const workspace = existingWorkspace ?? await knownWorkspace(env, userId);
  if (!workspace) return { kind: "gone" };
  const answer = await workspaceJson(env, workspace, "GET", `/execution/device-sessions/${encodeURIComponent(phoneId)}`);
  if (answer.status === 404 || answer.status === 410) return { kind: "gone" };
  if (answer.status !== 200) return { kind: "error", status: answer.status };
  const parsed = revylSessionOf(answer.body, device);
  // Fail closed if the detail response returns a mismatched session ID (#14).
  if (!parsed || parsed.session.id !== phoneId) return { kind: "error", status: 502 };
  return { kind: "ok", session: parsed.session, rawDevice: parsed.rawDevice, hasRawDeviceField: parsed.hasRawDeviceField };
}

/** One phone as Revyl answers it now, or null when it can't be read. */
async function readRevylPhone(env: CloudEnv, userId: string, phoneId: string, device: string | null, existingWorkspace?: WorkspaceRow): Promise<RevylPhoneSession | null> {
  const outcome = await readRevylPhoneDetailed(env, userId, phoneId, device, existingWorkspace);
  return outcome.kind === "ok" ? outcome.session : null;
}

/**
 * Finds an untracked active Revyl iOS session for recovery/reconciliation.
 * Fails closed (`kind: "error"`) on malformed listing entries, conflicting provider device models,
 * unrecognized models when a specific device was reserved, or ambiguous concurrent reservations.
 */
export async function findUntrackedRevylSession(
  env: CloudEnv,
  userId: string,
  slot: string,
  options: { expectedDevice?: CloudPhoneDevice | null; workspace?: WorkspaceRow } = {},
): Promise<
  | { kind: "found"; session: RevylPhoneSession }
  | { kind: "mismatched"; session: RevylPhoneSession }
  | { kind: "none" }
  | { kind: "error"; status: number }
> {
  const workspace = options.workspace ?? await knownWorkspace(env, userId);
  if (!workspace) return { kind: "none" };
  const active = await workspaceJson(env, workspace, "GET", "/execution/device-sessions/active");
  if (active.status !== 200 || !Array.isArray(active.body?.sessions)) {
    return { kind: "error", status: active.status >= 500 ? active.status : 502 };
  }
  const iosSessions: Array<Record<string, unknown>> = [];
  for (const rawEntry of active.body.sessions as unknown[]) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      return { kind: "error", status: 502 };
    }
    const entry = rawEntry as Record<string, unknown>;
    const platform = typeof entry.platform === "string" ? entry.platform.trim().toLowerCase() : "";
    // Fail closed if an iOS OR unspecified-platform entry lacks a valid session ID OR omits platform (#5).
    if (platform === "ios" || platform === "") {
      if (typeof entry.id !== "string" || !entry.id.trim() || platform !== "ios") {
        return { kind: "error", status: 502 };
      }
      iosSessions.push(entry);
    }
  }
  if (!iosSessions.length) return { kind: "none" };

  // Check other slots' active reservations so we never steal or ambiguously correlate another slot's pending device.
  const otherReservations = (await env.DB.prepare(
    "select slot, device from cloud_phone_start_reservations where user_id = ? and provider = 'revyl' and deleted_tombstone = 0 and slot != ?",
  ).bind(userId, slot).all<{ slot: string; device: string | null }>()).results ?? [];
  const otherReservedDevices = new Set(otherReservations.map((r) => r.device).filter((d): d is string => Boolean(d)));
  const hasWildcardOtherReservation = otherReservations.some((r) => !r.device);

  const matchedCandidates: RevylPhoneSession[] = [];
  let mismatchedCandidate: RevylPhoneSession | null = null;
  for (const candidate of iosSessions) {
    const candidateId = candidate.id as string;
    const row = await env.DB.prepare("select state, slot from cloud_phones where phone_id = ?").bind(candidateId).first<{ state: string; slot: string }>();
    // Never steal a session already ended or already owned by another slot.
    if (row && (row.state === "ended" || row.slot !== slot)) continue;
    const candidateDevice = revylDeviceOf(candidate);
    const detailed = await readRevylPhoneDetailed(env, userId, candidateId, null, workspace);
    if (detailed.kind === "error") {
      return { kind: "error", status: detailed.status };
    }
    if (detailed.kind === "gone") continue;
    const read = detailed.session;
    if (read.state !== "ready" && read.state !== "provisioning") continue;
    // If the detailed record reports an unrecognized device model, fail closed so a listing model cannot mask it (#14).
    if (detailed.hasRawDeviceField && !detailed.rawDevice) {
      return { kind: "error", status: 502 };
    }
    // Detailed session read is authoritative over the listing; fail closed when they contradict each other.
    if (candidateDevice && detailed.rawDevice && candidateDevice !== detailed.rawDevice) {
      return { kind: "error", status: 502 };
    }
    const actualDevice = detailed.rawDevice ?? candidateDevice ?? null;
    if (!actualDevice && options.expectedDevice) {
      // Never invent or substitute expectedDevice when the provider did not report a recognized model.
      return { kind: "error", status: 502 };
    }
    if (hasWildcardOtherReservation || (actualDevice && otherReservedDevices.has(actualDevice))) {
      // Another slot has a pending Revyl reservation that could own this exact session: fail closed rather than stealing.
      if (!options.expectedDevice || actualDevice === options.expectedDevice) {
        return { kind: "error", status: 502 };
      }
      continue;
    }
    const labeledSession: RevylPhoneSession = {
      ...read,
      ...(actualDevice ? { device: actualDevice } : {}),
    };
    if (options.expectedDevice && actualDevice) {
      if (actualDevice === options.expectedDevice) {
        matchedCandidates.push(labeledSession);
        continue;
      }
      // Never adopt a mismatched-device orphan onto the requested slot (#14); surface mismatch cleanly.
      mismatchedCandidate ??= labeledSession;
      continue;
    }
    matchedCandidates.push(labeledSession);
  }
  // Require exactly ONE unambiguous matching orphan; multiple matches fail closed (#5).
  if (matchedCandidates.length > 1) return { kind: "error", status: 502 };
  if (matchedCandidates.length === 1) return { kind: "found", session: matchedCandidates[0]! };
  return mismatchedCandidate ? { kind: "mismatched", session: mismatchedCandidate } : { kind: "none" };
}

/**
 * Starts a phone in the account's workspace for `slot`, or answers an untracked
 * orphan already running there (a start whose answer was lost). Sessions owned
 * by other slots in `cloud_phones` are never stolen, and incomplete discovery
 * fails closed instead of spawning a second billable session.
 */
async function startRevylPhone(
  env: CloudEnv,
  userId: string,
  slot: string,
  device: CloudPhoneDevice | undefined,
  idleSeconds: number,
  now: number,
  options: { idempotencyKey?: string; reservationDevice?: CloudPhoneDevice | null; recovering?: boolean; appPackage?: string; buildVersion?: string; initialLocale?: string } = {},
): Promise<PhoneStarted | Response> {
  const workspace = await workspaceOf(env, userId, now);
  if (workspace instanceof Response) return workspace;
  // Reservation device is authoritative when recovering an existing reservation.
  const named = options.reservationDevice ?? device ?? "iphone";
  // A previous start may have reached Revyl even when D1 has no recovery marker.
  const discovered = await findUntrackedRevylSession(env, userId, slot, { expectedDevice: named, workspace });
  if (discovered.kind === "error") {
    reportCloudFailure("cloud.phone_start_failed.revyl_discovery", { userId, status: discovered.status, recovering: !!options.recovering }, "cloud-phone");
    return fail("phone_unavailable", "The DAEX Cloud iPhone isn't answering right now. Try again in a moment.", 502);
  }
  if (discovered.kind === "mismatched") {
    return fail(
      "phone_running",
      `Your DAEX Cloud iPhone is already running as ${discovered.session.device ?? "another device"}. Stop it first (daex apple stop) to start an ${named}.`,
      409,
    );
  }
  if (discovered.kind === "found") return { session: discovered.session, reused: true };
  const target = REVYL_DEVICES[named];
  // When starting for a known build or app bundle ID (e.g. Expo Go, compiled launch, prebuilt install),
  // forward app_package (and verified build_id/app_id with skip_app_install) so Revyl initializes the
  // `device_state` sampler at session boot while DAEX keeps full control of install/launch.
  // Bound each build metadata lookup tightly (3s, retried once on transient timeout/5xx) so desktop
  // start timeouts are never exceeded. Keep running it during recovery retries as well so retried
  // starts under the same idempotency key send an identical `start_device` body.
  let verifiedBuild: { appId: string; buildId: string; bundleId: string | null } | null = null;
  let buildRejected = false;
  let buildRateLimited = false;
  if (options.buildVersion && UUID.test(options.buildVersion)) {
    if (workspace.app_id) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const build = await workspaceJson(env, workspace, "GET", `/apps/builds/${encodeURIComponent(options.buildVersion)}`, {
          timeoutMs: 3_000,
        }).catch(() => null);
        if (build && build.status === 200) {
          if (build.body?.app_id === workspace.app_id) {
            const rawBundle = typeof (build.body.metadata as { bundle_id?: unknown } | undefined)?.bundle_id === "string"
              ? (build.body.metadata as { bundle_id: string }).bundle_id.trim()
              : typeof build.body.package_name === "string"
                ? build.body.package_name.trim()
                : "";
            const bundleId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(rawBundle) ? rawBundle : null;
            verifiedBuild = { appId: workspace.app_id, buildId: options.buildVersion, bundleId };
          } else {
            buildRejected = true;
          }
          break;
        }
        if (build && build.status === 429) {
          buildRateLimited = true;
          continue;
        }
        if (build && build.status >= 400 && build.status < 500 && build.status !== 408) {
          buildRejected = true;
          break;
        }
        buildRateLimited = false;
      }
    }
    // Never boot a billable phone without app context when `buildVersion` was the sole source of it.
    if (!verifiedBuild && !options.appPackage) {
      if (buildRejected) {
        return fail("bad_request", "That app build is not available on this cloud iPhone account.", 400);
      }
      if (buildRateLimited) {
        return fail("phone_busy", "Too many requests to verify the app build. Wait a moment, then try again.", 429);
      }
      return fail("phone_unavailable", "Could not verify the app build before starting the cloud iPhone. Try again in a moment.", 502);
    }
  }
  // Prefer authoritative bundle metadata from the verified compiled build over any local heuristic guess.
  const resolvedAppPackage = verifiedBuild?.bundleId ?? options.appPackage ?? null;
  const hasAppContext = Boolean(resolvedAppPackage || verifiedBuild);
  const executionMode = {
    ...(hasAppContext ? { skip_app_install: true } : {}),
    ...(options.initialLocale ? { initial_locale: options.initialLocale } : {}),
  };
  const hasExecutionMode = Object.keys(executionMode).length > 0;
  const started = await workspaceJson(env, workspace, "POST", "/execution/start_device", {
    body: {
      platform: "ios",
      is_simulation: true,
      idle_timeout_seconds: Math.max(MIN_IDLE_SECONDS, idleSeconds),
      device_model: target.model,
      os_version: target.os,
      ...(verifiedBuild ? { app_id: verifiedBuild.appId, build_id: verifiedBuild.buildId } : {}),
      ...(resolvedAppPackage ? { app_package: resolvedAppPackage } : {}),
      // Request standard diagnostics capture so live network, perf, and `device_state` samplers are enabled.
      run_config: {
        diagnostics_mode: "standard",
        ...(hasExecutionMode ? { execution_mode: executionMode } : {}),
      },
    },
    idempotencyKey: options.idempotencyKey,
    timeoutMs: SLOW_REQUEST_TIMEOUT_MS,
  });
  const sessionId = started.body?.session_id;
  if (started.status >= 300 || typeof sessionId !== "string" || !sessionId.trim()) {
    const { code } = revylErrorOf(started);
    reportCloudFailure(`cloud.phone_start_failed.revyl_${code.replace(/[^A-Za-z0-9_]/g, "").slice(0, 40)}`, { userId, status: started.status, code }, "cloud-phone");
    if (started.status === 429) return fail("phone_busy", "Too many phones started in a row. Wait a minute, then try again.", 429);
    // A 5xx, a timeout, or a success with no session id may have made a phone: unknown (502), never a refusal.
    const unknown = started.status >= 500 || started.status < 300;
    return fail("phone_unavailable", unknown ? "The DAEX Cloud iPhone isn't answering right now. Try again in a moment." : `The DAEX Cloud iPhone refused that: ${withoutPhoneProviderNames(revylErrorOf(started).message)}`, unknown ? 502 : 400);
  }
  // Persist provider_phone_id immediately on the reservation so even if a later D1 commit fails and
  // the session idles out before the active-list scan runs, cron still reads & bills it by ID (#6).
  if (options.idempotencyKey) {
    await env.DB.prepare(
      "update cloud_phone_start_reservations set provider_phone_id = ? where user_id = ? and slot = ? and idempotency_key = ?",
    ).bind(sessionId, userId, slot, options.idempotencyKey).run().catch(() => undefined);
  }
  const raw = started.body!;
  const ref = typeof raw.workflow_run_id === "string" && raw.workflow_run_id.trim() ? raw.workflow_run_id : null;
  const initial = revylSessionOf({ ...raw, id: sessionId }, null);
  const startedDevice = revylDeviceOf(raw);
  const needsRead = !ref || typeof raw.device_model !== "string" || !raw.device_model.trim() || !raw.status;
  const detail = needsRead
    ? await readRevylPhoneDetailed(env, userId, sessionId, null, workspace).catch(() => null)
    : null;
  const checked = needsRead ? (detail?.kind === "ok" ? detail : null) : initial;
  // A detailed read may fill gaps, but cannot override an explicit rejection in the start response.
  const invalidStart = raw.status != null && raw.status !== "" && (!initial || !LIVE_STATES.has(initial.session.state));
  const actual = checked?.rawDevice ?? startedDevice;
  const invalidDevice = (hasRawRevylDeviceField(raw) && !startedDevice)
    || (checked?.hasRawDeviceField && !checked.rawDevice) || !actual;
  const mismatch = startedDevice && startedDevice !== named ? startedDevice : actual;
  const invalidState = invalidStart || !checked || !LIVE_STATES.has(checked.session.state);
  if (invalidState || invalidDevice || mismatch !== named) {
    const rejection = invalidState || invalidDevice
      ? fail("phone_unavailable", "The DAEX Cloud iPhone could not confirm the requested session. Try again in a moment.", 502)
      : fail("phone_running", `Your DAEX Cloud iPhone started as ${mismatch} instead of ${named}. Try again in a moment.`, 409);
    const stopped = await REVYL_PHONE.stop(env, userId, sessionId, { provider: "revyl", ref, device: actual })
      .catch(() => null);
    // Commit even an unreadable stop with the reservation. A refused stop stays due for the minute tick.
    const session = stopped?.ok && stopped.after ? stopped.after.session : {
      ...(checked ?? initial)?.session,
      id: sessionId,
      device: actual ?? undefined,
      ref,
      state: stopped?.ok ? "stopped" : "provisioning",
      ended: stopped?.ok ? { reason: "stopped", at: null } : null,
    };
    return { session, reused: false, rejection };
  }
  return {
    session: { ...checked.session, device: named, ref: checked.session.ref ?? ref },
    reused: false,
  };
}

/** Stops one phone. Answers Revyl's status (404: already gone). */
async function stopRevylPhone(env: CloudEnv, userId: string, phoneId: string, existingWorkspace?: WorkspaceRow | null): Promise<number> {
  const workspace = existingWorkspace === undefined ? await knownWorkspace(env, userId) : existingWorkspace;
  if (!workspace) return 404;
  const answer = await workspaceJson(env, workspace, "POST", `/execution/device/sessions/${encodeURIComponent(phoneId)}/stop`);
  return answer.status;
}

/**
 * The view link: ADE's viewer page (`CLOUD_PATHS.phoneViewer`) with the
 * phone's WebRTC stream and its input link after `#`, so neither reaches a
 * server log. The input link carries Revyl's token for this phone's worker.
 */
async function revylViewUrl(env: CloudEnv, userId: string, ref: string, origin: string, control: boolean): Promise<{ url: string; points: { width: number; height: number } | null } | Response> {
  const workspace = await knownWorkspace(env, userId);
  if (!workspace) return fail("phone_not_running", "Your DAEX Cloud iPhone isn't running. Start it first.", 409);
  const answer = await workspaceJson(env, workspace, "GET", `/execution/streaming/worker-connection/${encodeURIComponent(ref)}`);
  const whep = answer.body?.whep_url;
  const socket = answer.body?.worker_ws_url;
  if (answer.status !== 200 || typeof whep !== "string" || !whep.startsWith("https://")) {
    if (answer.status === 200 && answer.body?.status === "not_ready") return fail("phone_starting", "Your DAEX Cloud iPhone is still starting. Try again in a moment.", 409);
    reportCloudFailure("cloud.phone_view_failed.revyl", { userId, status: answer.status, code: revylErrorOf(answer).code }, "cloud-phone");
    return fail("phone_unavailable", "The DAEX Cloud iPhone isn't answering right now. Try again in a moment.", 502);
  }
  const width = Number(answer.body?.device_width);
  const height = Number(answer.body?.device_height);
  const points = width > 0 && height > 0 ? { width, height } : null;
  const fragment = new URLSearchParams({
    whep,
    ...(control && typeof socket === "string" && socket.startsWith("wss://") ? { ws: socket } : {}),
    ...(points ? { w: String(points.width), h: String(points.height) } : {}),
    ...(Array.isArray(answer.body?.ice_servers) ? { ice: JSON.stringify(answer.body.ice_servers) } : {}),
  });
  return { url: `${origin}${CLOUD_PATHS.phoneViewer}#${fragment.toString()}`, points };
}

/** Revyl's phone time: `cloud_phones.cost_micros` already counts it, so a day's other costs leave it out. */
const PHONE_METER = "ios_simulator_seconds";

type CostWorkspace = WorkspaceRow & { plan: string | null; stripe_status: string | null; comp_plan: string | null };
type RevylCostEnv = Pick<CloudEnv, "DB" | "REVYL_PARTNER_API_KEY">;

/** Revyl's price for each meter (`GET /partner/usage`), or null when it can't be read (reported). */
async function revylPrices(env: RevylCostEnv): Promise<Map<string, number> | null> {
  const priced = await partner(env, "GET", "/partner/usage");
  const meters = Array.isArray(priced.body?.meters) ? priced.body.meters as Array<Record<string, unknown>> : null;
  if (priced.status !== 200 || !meters) {
    reportCloudFailure("cloud.revyl_day_prices_failed", { status: priced.status, code: revylErrorOf(priced).code });
    return null;
  }
  return new Map(meters.flatMap((meter) => typeof meter.meter === "string" && Number.isFinite(Number(meter.unit_price_usd))
    ? [[meter.meter, Number(meter.unit_price_usd)] as const] : []));
}

/**
 * Each workspace's charges on each of `days` (UTC) beyond its phones' time,
 * written to `cloud_revyl_days` (a day read again gets the new amount and
 * keeps its first `free`, so a later plan change never moves past use). `free`
 * is the plan the account's Revyl phones and builds that day started on, or its
 * plan at the first read on a day with neither on record. Answers how many
 * workspace-days could not be read.
 */
async function writeWorkspaceDays(env: RevylCostEnv, prices: Map<string, number>, workspaces: CostWorkspace[], days: string[], now: number): Promise<number> {
  const statements: D1PreparedStatement[] = [];
  let unread = 0;
  for (const day of days) {
    const from = Date.parse(`${day}T00:00:00Z`);
    const phoneFree = new Map(((await env.DB.prepare(`
      select user_id, max(free) as free from (
        select user_id, free from cloud_phones where provider = 'revyl' and created_at >= ?1 and created_at < ?2
        union all select user_id, free from cloud_phone_builds where kind is not null and free is not null and started_at >= ?1 and started_at < ?2
      ) group by user_id
    `).bind(from, from + 86_400_000).all<{ user_id: string; free: number }>()).results ?? []).map((row) => [row.user_id, row.free]));
    const range = new URLSearchParams({ from: `${day}T00:00:00Z`, to: new Date(from + 86_400_000).toISOString().replace(".000Z", "Z") });
    for (const workspace of workspaces) {
      const answer = await partner(env, "GET", `/partner/connections/${encodeURIComponent(workspace.external_id)}/usage?${range.toString()}`);
      const rows = Array.isArray(answer.body?.usage) ? answer.body.usage as Array<Record<string, unknown>> : null;
      if (answer.status !== 200 || !rows) {
        unread += 1;
        continue;
      }
      let usd = 0;
      for (const row of rows) {
        const feature = typeof row.feature === "string" ? row.feature : "";
        const price = feature !== PHONE_METER ? prices.get(feature) : undefined;
        if (price == null) continue;
        // A meter counts seconds or, for AI use, millicents; Revyl's price is per that unit.
        const amount = Number(feature.endsWith("_millicents") ? row.millicents : row.seconds);
        if (!Number.isFinite(amount) || amount < 0 || price < 0) {
          usd = NaN;
          break;
        }
        usd += amount * price;
      }
      const micros = Math.round(usd * 1_000_000);
      if (!Number.isSafeInteger(micros) || micros < 0) {
        unread += 1;
        continue;
      }
      const free = phoneFree.get(workspace.user_id)
        ?? (accountRules({ plan: workspace.plan === "paid" ? "paid" : "free", stripe_status: workspace.stripe_status, comp_plan: workspace.comp_plan }) === "free" ? 1 : 0);
      if (free) statements.push(...spendStatements(env, workspace.user_id, "revyl", micros, now, "workspace:" + day));
      statements.push(env.DB.prepare(`
        insert into cloud_revyl_days (user_id, day, cost_micros, free, read_at) values (?, ?, ?, ?, ?)
        on conflict (user_id, day) do update set cost_micros = excluded.cost_micros, read_at = excluded.read_at
      `).bind(workspace.user_id, day, micros, free, now));
    }
  }
  if (statements.length) await env.DB.batch(statements);
  return unread;
}

const COST_WORKSPACES_SQL = `
  select r.user_id, r.external_id, r.app_id, a.plan, a.stripe_status, a.comp_plan
  from cloud_phone_revyl r left join cloud_accounts a on a.user_id = r.user_id`;

/**
 * What Revyl charged each account's workspace on `days` (UTC) beyond its
 * phones' own time, app builds mostly, at Revyl's own prices, kept in
 * `cloud_revyl_days` for the free-use cap and the owner's report. The daily
 * job passes the last few days, so a day that failed to read (or that Revyl
 * filled in late) is read again the next run; a workspace that can't be read
 * is reported.
 */
export async function recordRevylDayCosts(env: CloudEnv, days: string[], now: number): Promise<void> {
  if (!revylConfigured(env)) return;
  const workspaces = (await env.DB.prepare(COST_WORKSPACES_SQL).all<CostWorkspace>()).results ?? [];
  if (workspaces.length === 0) return;
  const prices = await revylPrices(env);
  if (!prices) return;
  const unread = await writeWorkspaceDays(env, prices, workspaces, days, now);
  if (unread) reportCloudFailure("cloud.revyl_day_usage_failed", { days: days.length, unread });
  logCloud("cloud.revyl_day_costs", { days: days.length, workspaces: workspaces.length, unread });
}

/** The days a deleted account's workspace is read for before it is disconnected: the daily job's window and today. */
export const REVYL_COST_DAYS_BACK = 3;

/** A workspace's charges for the daily job's days and today, read before its account's deletion disconnects it. */
async function finalRevylCosts(env: RevylCostEnv, userId: string, now: number): Promise<void> {
  const workspace = await env.DB.prepare(`${COST_WORKSPACES_SQL} where r.user_id = ?`).bind(userId).first<CostWorkspace>();
  if (!workspace) return;
  const prices = await revylPrices(env);
  if (!prices) return;
  const today = Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`);
  const days = Array.from({ length: REVYL_COST_DAYS_BACK + 1 }, (_, index) => new Date(today - (REVYL_COST_DAYS_BACK - index) * 86_400_000).toISOString().slice(0, 10));
  const unread = await writeWorkspaceDays(env, prices, [workspace], days, now);
  if (unread) reportCloudFailure("cloud.revyl_final_costs_unread", { unread });
}

/**
 * An account's deletion: its workspace is disconnected (Revyl stops its live
 * phones and revokes its credentials) and its row goes. Throws while Revyl
 * can't finish, so the deletion is retried.
 */
export async function forgetRevylAccount(env: Pick<CloudEnv, "DB" | "REVYL_PARTNER_API_KEY">, userId: string): Promise<void> {
  const workspace = await knownWorkspace(env, userId);
  if (!workspace) return;
  if (!revylConfigured(env)) throw new Error("phone_cleanup_no_revyl_key");
  // Its last charges first: once disconnected they can't be read, and the daily job reads only connected workspaces.
  // Best effort: a failed read never keeps the account from being deleted.
  await finalRevylCosts(env, userId, Date.now()).catch((error: unknown) => {
    reportCloudFailure("cloud.revyl_final_costs_failed", { message: error instanceof Error ? error.message : "unknown" });
  });
  const answer = await partner(env, "DELETE", `/partner/connections/${encodeURIComponent(workspace.external_id)}`);
  if (answer.status >= 400 && answer.status !== 404) throw new Error(`phone_revyl_disconnect_${revylErrorOf(answer).code}`);
  forgetSessionKey(workspace.external_id);
  await env.DB.prepare("delete from cloud_phone_revyl where user_id = ?").bind(userId).run();
}

/* ---- Revyl hot-reload / destination tunnel relays (`/hotreload/relays`) ---- */

const RELAY_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Provisions a Revyl relay for a live Revyl phone's destination tunnel (`POST /api/v1/hotreload/relays`). */
export async function revylCreateRelay(env: CloudEnv, userId: string): Promise<CloudPhoneRevylTunnelAccess | Response> {
  const workspace = await knownWorkspace(env, userId);
  if (!workspace) return fail("phone_not_running", "Your DAEX Cloud iPhone isn't running. Start it first.", 409);
  const answer = await workspaceJson(env, workspace, "POST", "/hotreload/relays", {
    body: { provider: "tunnel" },
  });
  const relayId = typeof answer.body?.relay_id === "string" ? answer.body.relay_id.trim() : "";
  const publicUrl = typeof answer.body?.public_url === "string" ? answer.body.public_url.trim() : "";
  const connectUrl = typeof answer.body?.connect_url === "string" ? answer.body.connect_url.trim() : "";
  const connectToken = typeof answer.body?.connect_token === "string" ? answer.body.connect_token.trim() : "";
  const expiresAt = typeof answer.body?.expires_at === "string" ? answer.body.expires_at : null;
  const parsedPublic = publicUrl ? URL.parse(publicUrl) : null;
  const parsedConnect = connectUrl ? URL.parse(connectUrl) : null;
  const partnerKey = env.REVYL_PARTNER_API_KEY?.trim() ?? "";
  if (
    answer.status < 200 || answer.status >= 300
    || !RELAY_ID_PATTERN.test(relayId)
    || !parsedPublic || parsedPublic.protocol !== "https:" || parsedPublic.username || parsedPublic.password
    || !parsedConnect || parsedConnect.protocol !== "wss:" || parsedConnect.username || parsedConnect.password
    || !connectToken
    || (partnerKey && [relayId, publicUrl, connectUrl, connectToken].some((value) => value.includes(partnerKey)))
  ) {
    reportCloudFailure("cloud.phone_tunnel_unavailable.revyl", { userId, status: answer.status, code: revylErrorOf(answer).code }, "cloud-phone");
    return fail("phone_tunnel_unavailable", "The cloud iPhone tunnel isn't answering right now. Try again.", 502);
  }
  return {
    provider: "revyl",
    relayId,
    publicUrl: parsedPublic.href,
    connectUrl: parsedConnect.href,
    connectToken,
    expiresAt,
  };
}

/** Keeps an active Revyl tunnel relay alive (`POST /api/v1/hotreload/relays/{id}/heartbeat`). */
export async function revylHeartbeatRelay(env: CloudEnv, userId: string, relayId: string): Promise<CloudPhoneTunnelControlResponse | Response> {
  if (!RELAY_ID_PATTERN.test(relayId)) return fail("bad_request", "relayId isn't valid.", 400);
  const workspace = await knownWorkspace(env, userId);
  if (!workspace) return fail("phone_not_running", "Your DAEX Cloud iPhone isn't running. Start it first.", 409);
  const answer = await workspaceJson(env, workspace, "POST", `/hotreload/relays/${encodeURIComponent(relayId)}/heartbeat`);
  if (answer.status === 404 || answer.status === 410) return fail("relay_not_found", "The cloud iPhone tunnel relay expired.", 404);
  if (answer.status < 200 || answer.status >= 300) {
    return fail("phone_tunnel_unavailable", "The cloud iPhone tunnel isn't answering right now. Try again.", answer.status >= 500 ? 502 : answer.status);
  }
  if (typeof answer.body?.active !== "boolean") {
    return fail("phone_tunnel_unavailable", "The cloud iPhone tunnel returned an invalid heartbeat response.", 502);
  }
  return {
    ok: true,
    relayId,
    active: answer.body.active,
    expiresAt: typeof answer.body?.expires_at === "string" ? answer.body.expires_at : null,
  };
}

/** Revokes a Revyl tunnel relay (`DELETE /api/v1/hotreload/relays/{id}`). Idempotent on 404. */
export async function revylRevokeRelay(env: CloudEnv, userId: string, relayId: string): Promise<CloudPhoneTunnelControlResponse | Response> {
  if (!RELAY_ID_PATTERN.test(relayId)) return fail("bad_request", "relayId isn't valid.", 400);
  const workspace = await knownWorkspace(env, userId);
  if (!workspace) return { ok: true, relayId };
  const answer = await workspaceJson(env, workspace, "DELETE", `/hotreload/relays/${encodeURIComponent(relayId)}`);
  if (answer.status >= 400 && answer.status !== 404 && answer.status !== 410) {
    return fail("phone_tunnel_unavailable", "The cloud iPhone tunnel couldn't be closed right now.", 502);
  }
  return { ok: true, relayId };
}

/* ---- `POST /cloud/phone/call` ---- */

/**
 * The calls a brain may make on its live Revyl phone. `proxy` actions go to
 * Revyl's device proxy for that phone (`/execution/device-proxy/<run>/<name>`);
 * `build.install` puts a build's app on it; `storekit.*` configures StoreKit
 * testing files on the workspace's app. Anything else is refused: no call
 * reaches another phone, another workspace, or Revyl's AI-billed steps.
 * Revyl's own `install` and `install_async` are not here: they take a link,
 * and only the server makes one (`phoneArtifacts.ts`).
 */
const PROXY_ACTIONS: Record<string, "GET" | "POST"> = {
  health: "GET",
  hierarchy: "GET",
  screenshot: "GET",
  device_logs: "GET",
  performance_metrics: "GET",
  appearance: "GET",
  network_requests: "GET",
  accessibility_audit: "GET",
  accessibility_settings: "GET",
  device_state: "GET",
  "device_state/list": "GET",
  tap: "POST",
  double_tap: "POST",
  longpress: "POST",
  swipe: "POST",
  drag: "POST",
  input: "POST",
  clear_text: "POST",
  key: "POST",
  go_home: "POST",
  open_url: "POST",
  launch: "POST",
  kill_app: "POST",
  set_location: "POST",
  push_notification: "POST",
  set_permissions: "POST",
  set_appearance: "POST",
  set_font_size: "POST",
  set_orientation: "POST",
  set_accessibility_settings: "POST",
  reset_accessibility_settings: "POST",
  // A Duo's fold (`{ fold_state: "folded" | "unfolded" }`): answers once the device confirmed it, up to 30 s.
  set_fold_state: "POST",
  // `{ x, y, scale, duration_ms }`, and `{ bundle_id }` (routes as Revyl's own CLI names them).
  pinch: "POST",
  uninstall_app: "POST",
  shake: "POST",
  start_screen_recording: "POST",
  stop_screen_recording: "POST",
  // Destination reverse tunnels on the live device session.
  tunnel_start: "POST",
  tunnel_stop: "POST",
  tunnel_activity: "POST",
  // On-device state inspector (UserDefaults & read-only SQLite).
  "device_state/snapshot": "POST",
  "device_state/diff": "POST",
  "device_state/userdefaults": "POST",
  "device_state/sqlite/query": "POST",
};

const INSTALL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
/** Max bounded wait for legacy callers that invoke `build.install` without `async: true`. */
const LEGACY_ASYNC_INSTALL_WAIT_MS = 75_000;
const STOREKIT_MAX_BYTES = 10 * 1024 * 1024;
const STOREKIT_FILENAME = /^[A-Za-z0-9._ -]{1,120}\.storekit$/i;

/** The passthrough: Revyl's status (with substituted 502/504 restored), type and body as they are. */
function passthrough(response: Response): Response {
  const headers = new Headers({ "cache-control": "no-store" });
  const type = response.headers.get("content-type");
  if (type) headers.set("content-type", type);
  return new Response(response.body, { status: resolveRevylGatewayStatus(response), headers });
}

/** Resolves a `proxy.*` action name to its HTTP method and device-proxy path segment, or null if disallowed. */
function resolveProxyAction(name: string): { method: "GET" | "POST"; path: string; base: string } | null {
  if (Object.hasOwn(PROXY_ACTIONS, name)) {
    return { method: PROXY_ACTIONS[name]!, path: name, base: name };
  }
  if (name.startsWith("install_status/")) {
    const installId = name.slice("install_status/".length);
    if (INSTALL_ID_PATTERN.test(installId)) {
      return { method: "GET", path: `install_status/${encodeURIComponent(installId)}`, base: "install_status" };
    }
  }
  return null;
}

/** StoreKit configuration actions (`PUT/GET/DELETE /api/v1/variables/ios_storekit/refs` + org file upload). */
const STOREKIT_LOCK_TTL_MS = 120_000;
const STOREKIT_MUTATIONS = new Set(["storekit.set", "storekit.delete", "storekit.upload_url", "storekit.complete_upload"]);

const FAILED_INSTALL_STATES = new Set(["failed", "error", "cancelled", "canceled", "timed_out", "timeout"]);
const SUCCEEDED_INSTALL_STATES = new Set(["completed", "succeeded", "success", "installed", "ok", "done"]);
const PENDING_INSTALL_STATES = new Set(["accepted", "queued", "pending", "running", "in_progress", "installing", "started"]);

/**
 * Single strict install-response validator shared across sync, async-start, and poll responses.
 * Explicit failure (at top-level or nested `result`) ALWAYS takes precedence over `bundle_id` or `status`.
 * A bare `bundle_id` without explicit completion never proves installation.
 */
function classifyRevylInstallPayload(body: Record<string, unknown> | null): "succeeded" | "failed" | "pending" | "invalid" {
  if (!body) return "invalid";
  const containers: Array<Record<string, unknown>> = [body];
  for (const key of ["result", "data"] as const) {
    const candidate = body[key];
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      containers.push(candidate as Record<string, unknown>);
    }
  }
  const states: string[] = [];
  for (const obj of containers) {
    if (obj.success === false || obj.ok === false || obj.installed === false || obj.error === true) return "failed";
    if ((typeof obj.error === "string" && obj.error.trim().length > 0) || (obj.error != null && typeof obj.error === "object")) {
      return "failed";
    }
    for (const field of ["status", "state"] as const) {
      if (typeof obj[field] === "string" && obj[field].trim()) {
        const normalized = obj[field].trim().toLowerCase();
        if (FAILED_INSTALL_STATES.has(normalized)) return "failed";
        states.push(normalized);
      }
    }
  }
  if (states.some((s) => PENDING_INSTALL_STATES.has(s))) return "pending";
  for (const obj of containers) {
    if (obj.success === true || obj.installed === true) return "succeeded";
  }
  if (states.some((s) => SUCCEEDED_INSTALL_STATES.has(s))) return "succeeded";
  return "invalid";
}

type InstallStart =
  | { kind: "accepted"; installId: string }
  | { kind: "installed"; body: Record<string, unknown> }
  | { kind: "failed"; body: Record<string, unknown> }
  /** An older worker with no `install_async`. */
  | { kind: "unsupported" }
  | { kind: "refused" }
  | { kind: "invalid" };

/** Asks the phone to download and install an app (`install_async`), and says what the answer means. `status` and `body` are Revyl's own. */
async function startRevylInstall(
  env: CloudEnv,
  workspace: WorkspaceRow,
  run: string,
  payload: { app_url: string; build_id?: string; bundle_id?: string },
  limits: { timeoutMs: number; deadlineMs?: number },
): Promise<InstallStart & { status: number; raw: Record<string, unknown> | null }> {
  const answer = await workspaceJson(env, workspace, "POST", `/execution/device-proxy/${encodeURIComponent(run)}/install_async`, {
    body: payload,
    substituteGatewayStatus: true,
    ...limits,
  });
  const said = { status: answer.status, raw: answer.body };
  if (answer.status === 404 || answer.status === 405 || answer.status === 501) return { ...said, kind: "unsupported" };
  if (answer.status >= 300) return { ...said, kind: "refused" };
  const verdict = classifyRevylInstallPayload(answer.body);
  if (verdict === "failed") return { ...said, kind: "failed", body: answer.body ?? {} };
  const installId = typeof answer.body?.install_id === "string" ? answer.body.install_id.trim() : "";
  if (verdict === "pending" && answer.body?.status === "accepted" && INSTALL_ID_PATTERN.test(installId)) return { ...said, kind: "accepted", installId };
  if (answer.status === 200 && verdict === "succeeded" && answer.body) return { ...said, kind: "installed", body: answer.body };
  return { ...said, kind: "invalid" };
}

/** Revyl's own words for an install that failed, from whichever part of its answer has them. */
function installErrorOf(body: Record<string, unknown> | null): string {
  for (const part of [body, body?.result, body?.data] as Array<Record<string, unknown> | null | undefined>) {
    if (!part || typeof part !== "object") continue;
    for (const field of ["error", "message", "detail"] as const) {
      const value = part[field];
      if (typeof value === "string" && value.trim()) return value.trim();
      const message = (value as { message?: unknown } | null | undefined)?.message;
      if (typeof message === "string" && message.trim()) return message.trim();
    }
  }
  return "";
}

/** The bundle id an install's answer names, or null. */
function installedBundleOf(body: Record<string, unknown> | null): string | null {
  const result = body?.result as Record<string, unknown> | null | undefined;
  return typeof body?.bundle_id === "string" ? body.bundle_id : typeof result?.bundle_id === "string" ? result.bundle_id : null;
}

async function routeRevylStoreKit(
  env: CloudEnv,
  workspace: WorkspaceRow,
  phoneId: string,
  action: string,
  args: Record<string, unknown>,
  now: number,
): Promise<Response> {
  const isMutation = STOREKIT_MUTATIONS.has(action);
  let lockToken: string | null = null;
  if (isMutation) {
    const token = crypto.randomUUID();
    const locked = await env.DB.prepare(`
      insert into cloud_phone_storekit_locks (user_id, lock_token, locked_until)
      values (?, ?, ?)
      on conflict(user_id) do update set
        lock_token = excluded.lock_token,
        locked_until = excluded.locked_until
      where cloud_phone_storekit_locks.locked_until <= ?
    `).bind(workspace.user_id, token, now + STOREKIT_LOCK_TTL_MS, now).run();
    if ((locked.meta?.changes ?? 0) !== 1) {
      return fail(
        "phone_storekit_conflict",
        "Another StoreKit configuration update is already in progress. Try again in a moment.",
        409,
      );
    }
    lockToken = token;
  }
  try {
    if (isMutation) {
      const ownPhone = await env.DB.prepare("select slot from cloud_phones where phone_id = ? and user_id = ? and state = 'live'")
        .bind(phoneId, workspace.user_id).first<{ slot: string | null }>();
      if (!ownPhone) {
        return fail("phone_not_running", "Your DAEX Cloud iPhone isn't running. Start it first.", 409);
      }
      const ownSlot = ownPhone.slot ?? "default";
      // StoreKit refs are scoped to the account-level workspace `app_id`, so disallow mutations when another
      // Revyl slot is either live OR has an active pending start reservation.
      const [otherLive, otherReserved] = await env.DB.batch([
        env.DB.prepare("select count(*) as cnt from cloud_phones where user_id = ? and provider = 'revyl' and state = 'live' and phone_id != ?")
          .bind(workspace.user_id, phoneId),
        env.DB.prepare("select count(*) as cnt from cloud_phone_start_reservations where user_id = ? and provider = 'revyl' and deleted_tombstone = 0 and slot != ?")
          .bind(workspace.user_id, ownSlot),
      ]);
      const liveCnt = Number((otherLive?.results?.[0] as { cnt?: number } | undefined)?.cnt ?? 0);
      const reservedCnt = Number((otherReserved?.results?.[0] as { cnt?: number } | undefined)?.cnt ?? 0);
      if (liveCnt > 0 || reservedCnt > 0) {
        return fail(
          "phone_storekit_conflict",
          "StoreKit configuration is shared across your cloud iPhone workspace and cannot be changed while multiple cloud iPhones are running or starting. Stop the other cloud iPhones first.",
          409,
        );
      }
    }
    const app = await workspaceApp(env, workspace, now);
    if (app instanceof Response) return app;
    if (action === "storekit.upload_url") {
      const filename = stringArg(args.filename);
      const size = Number(args.file_size);
      if (!filename || !STOREKIT_FILENAME.test(filename)) return fail("bad_request", "StoreKit config must be a .storekit file.", 400);
      if (!Number.isInteger(size) || size <= 0 || size > STOREKIT_MAX_BYTES) return fail("bad_request", "StoreKit config file must be under 10 MB.", 400);
      const answer = await workspaceJson(env, workspace, "POST", "/files/upload-url", {
        body: { filename, file_size: size, display_name: filename, content_type: "application/json" },
      });
      reportRevylFailure("upload", "storekit_upload", answer.status);
      return json(answer.body ?? {}, answer.status);
    }
    if (action === "storekit.complete_upload") {
      const fileId = stringArg(args.file_id);
      if (!fileId || !UUID.test(fileId)) return fail("bad_request", "file_id is required.", 400);
      const answer = await workspaceJson(env, workspace, "POST", `/files/${encodeURIComponent(fileId)}/complete-upload`, { body: {} });
      reportRevylFailure("upload", "storekit_complete", answer.status);
      return json(answer.body ?? {}, answer.status);
    }
    if (action === "storekit.set") {
      const mode = args.mode === "disabled" ? "disabled" : args.mode === "file" ? "file" : null;
      if (!mode) return fail("bad_request", "mode must be file or disabled.", 400);
      const fileId = mode === "file" ? stringArg(args.file_id) : null;
      if (mode === "file" && (!fileId || !UUID.test(fileId))) return fail("bad_request", "file_id is required when mode is file.", 400);
      const answer = await workspaceJson(env, workspace, "PUT", "/variables/ios_storekit/refs", {
        body: { scope_type: "app", scope_id: app, mode, file_id: fileId },
      });
      return json(answer.body ?? {}, answer.status);
    }
    if (action === "storekit.get") {
      const answer = await workspaceJson(env, workspace, "GET", "/variables/ios_storekit/refs", {
        query: { scope_type: "app", scope_id: app },
      });
      return json(answer.body ?? {}, answer.status);
    }
    if (action === "storekit.delete") {
      const answer = await workspaceJson(env, workspace, "DELETE", "/variables/ios_storekit/refs", {
        query: { scope_type: "app", scope_id: app },
      });
      return answer.status === 204 ? json({ ok: true }, 200) : json(answer.body ?? {}, answer.status);
    }
    return fail("bad_request", `${action} isn't a cloud iPhone StoreKit action.`, 400);
  } finally {
    if (lockToken) {
      await env.DB.prepare("delete from cloud_phone_storekit_locks where user_id = ? and lock_token = ?")
        .bind(workspace.user_id, lockToken).run();
    }
  }
}

/**
 * `POST /cloud/phone/call` for an account whose live phone is Revyl's: its
 * device calls, `storekit.*`, and `build.install`. `phone` names that phone
 * (`phones.ts` read it live just now).
 */
async function routeRevylCall(
  env: CloudEnv,
  userId: string,
  phone: { id: string; ref: string | null; workspace?: WorkspaceRow | null; recordingRef?: string | null },
  body: Record<string, unknown>,
  now: number,
): Promise<Response> {
  const { action, args, query } = callParts(body);
  // Establish end-to-end deadline BEFORE workspace lookup so token/app refresh and retries share one budget (#21).
  const requestStartMs = Date.now();
  const workspace = phone.workspace !== undefined ? phone.workspace : await knownWorkspace(env, userId);
  if (!workspace) return fail("phone_not_running", "Your DAEX Cloud iPhone isn't running. Start it first.", 409);

  if (action.startsWith("storekit.")) {
    return routeRevylStoreKit(env, workspace, phone.id, action, args, now);
  }

  if (action.startsWith("proxy.")) {
    const name = action.slice("proxy.".length);
    const resolved = resolveProxyAction(name);
    if (!resolved) return fail("bad_request", `${action} isn't a cloud iPhone action.`, 400);
    if (!phone.ref) return fail("phone_starting", "Your DAEX Cloud iPhone is still starting. Try again in a moment.", 409);
    // Revyl names a recording only when it starts: the phone's row keeps it, so any brain of the account stops it.
    const stopping = resolved.base === "stop_screen_recording";
    if (stopping && typeof args.recording_id !== "string") {
      const recordingRef = phone.recordingRef !== undefined
        ? phone.recordingRef
        : (await env.DB.prepare("select recording_ref from cloud_phones where phone_id = ? and user_id = ?").bind(phone.id, userId).first<{ recording_ref: string | null }>())?.recording_ref ?? null;
      if (!recordingRef) return fail("not_recording", "No recording is running on this cloud iPhone.", 404);
      args.recording_id = recordingRef;
    }
    // A launch restarts the app, its launch values included: slow on a large app.
    const slow = resolved.base === "launch" || resolved.base === "set_fold_state" || resolved.base === "uninstall_app" || resolved.base === "accessibility_audit" || stopping;
    const proxyBudgetMs = slow ? SLOW_REQUEST_TIMEOUT_MS : 30_000;
    const proxyDeadlineMs = requestStartMs + proxyBudgetMs;
    const response = await workspaceCall(env, workspace, resolved.method, `/execution/device-proxy/${encodeURIComponent(phone.ref)}/${resolved.path}`, {
      ...(resolved.method === "POST" ? { body: args } : {}),
      query,
      substituteGatewayStatus: true,
      timeoutMs: Math.max(1_000, proxyDeadlineMs - Date.now()),
      deadlineMs: proxyDeadlineMs,
    }).catch((error: unknown) => {
      logCloud("cloud.phone_revyl_unreachable", { method: resolved.method, path: `proxy.${resolved.base}`, message: error instanceof Error ? error.message : "unknown" });
      return new Response(null, { status: 504 });
    });
    if (resolved.base === "start_screen_recording" && response.ok) {
      const started = await response.clone().json().catch(() => null) as { recording_id?: unknown } | null;
      if (typeof started?.recording_id === "string") {
        await env.DB.prepare("update cloud_phones set recording_ref = ? where phone_id = ? and user_id = ?").bind(started.recording_id, phone.id, userId).run();
      }
    } else if (stopping && response.status < 500) {
      await env.DB.prepare("update cloud_phones set recording_ref = null where phone_id = ? and user_id = ?").bind(phone.id, userId).run();
    }
    const result = passthrough(response);
    reportRevylFailure("proxy", resolved.base === "install_status" ? "install_status" : "device_proxy", result.status);
    return result;
  }
  if (action !== "build.install") return fail("bad_request", `${action || "That"} isn't a cloud iPhone action.`, 400);
  // build.install: the build's app, into the live phone via install_async + install_status (avoiding Cloudflare proxy timeouts).
  const version = stringArg(args.version_id);
  if (!version || !UUID.test(version)) return fail("bad_request", "version_id is the build's version.", 400);
  if (!phone.ref) return fail("phone_starting", "Your DAEX Cloud iPhone is still starting. Try again in a moment.", 409);
  const asyncClient = args.async === true;
  const timedOut = (step: "build_lookup" | "install_async" | "install_sync_fallback" | "install_poll", upstream?: 504) => {
    reportRevylFailure("install", step, upstream ?? "timeout");
    return fail("install_timeout", "Installing the app is taking longer than expected. Try again.", 504);
  };
  // Single end-to-end deadline started before workspace lookup and covering app resolution, auth/retries, build lookup, submission, and polling (#21).
  const deadline = requestStartMs + (asyncClient ? SLOW_REQUEST_TIMEOUT_MS : LEGACY_ASYNC_INSTALL_WAIT_MS);
  const budgetMs = (capMs: number): number => Math.min(capMs, Math.max(0, deadline - Date.now()));
  const app = await workspaceApp(env, workspace, now, { deadlineMs: deadline });
  if (app instanceof Response) {
    if (app.status === 504) reportRevylFailure("install", "workspace", "timeout");
    return app;
  }
  const lookupTimeout = budgetMs(30_000);
  if (lookupTimeout <= 0) return timedOut("build_lookup");
  const build = await workspaceJson(env, workspace, "GET", `/apps/builds/${encodeURIComponent(version)}`, {
    query: { include_download_url: "true" },
    timeoutMs: lookupTimeout,
    deadlineMs: deadline,
  });
  if (build.status === 504 || Date.now() >= deadline) {
    return timedOut("build_lookup", build.status === 504 ? 504 : undefined);
  }
  if (build.status >= 500 || build.status === 429) {
    reportRevylFailure("install", "build_lookup", build.status);
    return fail("phone_unavailable", "The cloud iPhone couldn't read the build right now. Try again in a moment.", build.status === 429 ? 429 : 502);
  }
  if (build.status !== 200 || build.body?.app_id !== app) return fail("bad_request", "That build isn't one of this account's.", 400);
  const download = buildDownloadLink(build.body)
    ?? Object.values(build.body ?? {}).find((value): value is string => typeof value === "string" && value.startsWith("https://"));
  if (!download) {
    reportRevylFailure("install", "build_lookup", "missing_download");
    return fail("phone_unavailable", "The build has no app to install.", 502);
  }
  const bundleId = buildBundleId(build.body);
  const installPayload = { app_url: download, build_id: version, ...(bundleId ? { bundle_id: bundleId } : {}) };
  const startTimeout = budgetMs(30_000);
  if (startTimeout <= 0) return timedOut("install_async");
  const asyncStarted = await startRevylInstall(env, workspace, phone.ref, installPayload, { timeoutMs: startTimeout, deadlineMs: deadline });
  // Older workers without install_async answer 404/405/501: fall back seamlessly to synchronous install.
  if (asyncStarted.kind === "unsupported") {
    const syncTimeout = budgetMs(SLOW_REQUEST_TIMEOUT_MS);
    if (syncTimeout <= 0) return timedOut("install_sync_fallback");
    const installed = await workspaceJson(env, workspace, "POST", `/execution/device-proxy/${encodeURIComponent(phone.ref)}/install`, {
      body: installPayload,
      substituteGatewayStatus: true,
      timeoutMs: syncTimeout,
      deadlineMs: deadline,
    });
    if (installed.status >= 200 && installed.status < 300) {
      const verdict = classifyRevylInstallPayload(installed.body);
      if (verdict === "failed") {
        return json({ ...(installed.body ?? {}), success: false }, 500);
      }
      if (verdict !== "succeeded") {
        reportRevylFailure("install", "install_sync_fallback", "invalid_response");
        return fail("install_invalid_response", "The cloud iPhone returned an invalid install response. Try again.", 502);
      }
    }
    reportRevylFailure("install", "install_sync_fallback", installed.status);
    return json({ ...(installed.body ?? {}), ...(bundleId && !installed.body?.bundle_id ? { bundle_id: bundleId } : {}) }, installed.status);
  }
  if (asyncStarted.kind === "refused") {
    reportRevylFailure("install", "install_async", asyncStarted.status);
    return json({ ...(asyncStarted.raw ?? {}), ...(bundleId && !asyncStarted.raw?.bundle_id ? { bundle_id: bundleId } : {}) }, asyncStarted.status);
  }
  if (asyncStarted.kind === "failed") return json({ ...asyncStarted.body, success: false }, 500);
  if (asyncStarted.kind === "installed") {
    return json({ ...asyncStarted.body, ...(bundleId && !asyncStarted.body.bundle_id ? { bundle_id: bundleId } : {}) }, 200);
  }
  if (asyncStarted.kind === "invalid") {
    reportRevylFailure("install", "install_async", "invalid_response");
    return fail("install_invalid_response", "The cloud iPhone returned an invalid install response. Try again.", 502);
  }
  const { installId } = asyncStarted;
  // Modern brains poll `proxy.install_status/<install_id>` themselves, eliminating Cloudflare 100s timeout risk on large .apps.
  if (asyncClient) {
    return json({ status: "accepted", install_id: installId, ...(bundleId ? { bundle_id: bundleId } : {}) }, 202);
  }
  // Backwards-compatible bounded poll inside the Worker for older clients that did not opt into client-side polling.
  let delayMs = 500;
  let consecutiveErrors = 0;
  for (;;) {
    const pollTimeout = budgetMs(30_000);
    if (pollTimeout <= 0) return timedOut("install_poll");
    const polled = await workspaceJson(env, workspace, "GET", `/execution/device-proxy/${encodeURIComponent(phone.ref)}/install_status/${encodeURIComponent(installId)}`, {
      substituteGatewayStatus: true,
      timeoutMs: pollTimeout,
      deadlineMs: deadline,
    });
    if (polled.status >= 500 || polled.status === 429) {
      consecutiveErrors += 1;
      if (consecutiveErrors >= 3 || budgetMs(delayMs) <= 0) {
        if (polled.status >= 500) reportRevylFailure("install", "install_poll", consecutiveErrors >= 3 ? "poll_exhausted" : "timeout");
        return json(polled.body ?? {}, polled.status);
      }
    } else if (polled.status >= 400) {
      return json(polled.body ?? {}, polled.status);
    } else {
      consecutiveErrors = 0;
      const verdict = classifyRevylInstallPayload(polled.body);
      if (verdict === "failed") {
        const result = polled.body?.result && typeof polled.body.result === "object" && !Array.isArray(polled.body.result)
          ? polled.body.result as Record<string, unknown>
          : polled.body ?? {};
        return json({ ...result, success: false }, 500);
      }
      if (verdict === "succeeded") {
        const result = polled.body?.result && typeof polled.body.result === "object" && !Array.isArray(polled.body.result)
          ? polled.body.result as Record<string, unknown>
          : polled.body ?? {};
        return json({ ...result, ...(bundleId && !result.bundle_id ? { bundle_id: bundleId } : {}) }, 200);
      }
      if (verdict === "invalid") {
        reportRevylFailure("install", "install_poll", "invalid_response");
        return fail("install_invalid_response", "The cloud iPhone returned an invalid install status response. Try again.", 502);
      }
    }
    const sleepMs = budgetMs(delayMs);
    if (sleepMs <= 0) return timedOut("install_poll");
    await new Promise((resolve) => setTimeout(resolve, sleepMs));
    delayMs = Math.min(2_000, delayMs * 2);
  }
}

/* ---- The provider record (`phones.ts`) ---- */

/** One phone as Revyl answers it now, in the shape `phones.ts` keeps, or null when it can't be read. */
async function readKept(env: CloudEnv, userId: string, phoneId: string, where: PhoneWhere, existingWorkspace?: WorkspaceRow): Promise<PhoneRead | null> {
  const session = await readRevylPhone(env, userId, phoneId, where.device, existingWorkspace).catch((error: unknown) => {
    logCloud("cloud.phone_revyl_read_failed", { userId, phoneId, message: error instanceof Error ? error.message : "unknown" });
    return null;
  });
  return session ? { session: { ...session, provider: "revyl", ref: session.ref ?? where.ref }, stopNotice: null } : null;
}

export const REVYL_PHONE: PhoneProviderServer = {
  canStart: revylEnabled,
  hasKey: revylConfigured,
  ownsTimeLimit: false,
  stopFailedEvent: "cloud.phone_stop_failed.revyl_",
  // Builds run on Revyl's build runners, before a phone starts (`routeRevylBuild`).
  toolchain: (env) => ({ ...revylToolchainOf(revylDefaultImage(env)), buildsBeforePhone: true }),

  async start(env, { userId, slot, device, now, idempotencyKey, reservationDevice, recovering, appPackage, buildVersion, initialLocale }) {
    const started = await startRevylPhone(env, userId, slot, device, CLOUD_PHONE_IDLE_SECONDS, now, { idempotencyKey, reservationDevice, recovering, appPackage, buildVersion, initialLocale });
    return started instanceof Response ? started : { ...started, session: { ...started.session, provider: "revyl" } };
  },

  // An app from its link: a build of the account, or Expo Go, which has no build at Revyl.
  async installApp(env, { phone, app }) {
    if (!phone.workspace) return fail("phone_not_running", "Your DAEX Cloud iPhone isn't running. Start it first.", 409);
    if (!phone.ref) return fail("phone_starting", "Your DAEX Cloud iPhone is still starting. Try again in a moment.", 409);
    const payload = {
      app_url: app.url,
      ...(app.buildId ? { build_id: app.buildId } : {}),
      ...(app.bundleId ? { bundle_id: app.bundleId } : {}),
    };
    const started = await startRevylInstall(env, phone.workspace, phone.ref, payload, { timeoutMs: 45_000 });
    const failed = (error: string): ProviderInstall => ({ id: "refused", status: "failed", bundleId: null, error, linkFailed: saysLinkFailed(error) });
    if (started.kind === "accepted") return { id: started.installId, status: "pending", bundleId: null };
    if (started.kind === "installed") return { id: "installed", status: "installed", bundleId: installedBundleOf(started.body) };
    if (started.kind === "failed") return failed(installErrorOf(started.body));
    if (started.kind === "unsupported") {
      // An older worker installs while the call waits, as `build.install` does it.
      const done = await workspaceJson(env, phone.workspace, "POST", `/execution/device-proxy/${encodeURIComponent(phone.ref)}/install`, {
        body: payload, substituteGatewayStatus: true, timeoutMs: SLOW_REQUEST_TIMEOUT_MS - 45_000,
      });
      const verdict = done.status < 300 ? classifyRevylInstallPayload(done.body) : "invalid";
      if (verdict === "succeeded") return { id: "installed", status: "installed", bundleId: installedBundleOf(done.body) };
      if (verdict === "failed" || [400, 422].includes(done.status)) return failed(installErrorOf(done.body));
      if (done.status === 404 || done.status === 410) return fail("phone_not_running", "The cloud iPhone this command was using has stopped.", 409);
      reportRevylFailure("install", "install_sync_fallback", done.status < 300 ? "invalid_response" : done.status);
      return fail("phone_unavailable", "The cloud iPhone couldn't take the app right now. Try again in a moment.", done.status === 429 ? 429 : 502);
    }
    if (started.kind === "refused" && started.status < 500 && started.status !== 408 && started.status !== 409 && started.status !== 429) {
      return failed(installErrorOf(started.raw));
    }
    reportRevylFailure("install", "install_async", started.kind === "invalid" ? "invalid_response" : started.status);
    if (started.status === 409) return fail("phone_starting", "Your DAEX Cloud iPhone is still starting. Try again in a moment.", 409);
    return fail("phone_unavailable", "The cloud iPhone couldn't take the app right now. Try again in a moment.", started.status === 429 ? 429 : 502);
  },

  async installStatus(env, { phone, installId }) {
    if (!phone.workspace || !phone.ref) return fail("phone_not_running", "Your DAEX Cloud iPhone isn't running. Start it first.", 409);
    // An install Revyl answered as done at once has no id to ask about.
    if (installId === "installed") return { id: installId, status: "installed", bundleId: null };
    const answer = await workspaceJson(env, phone.workspace, "GET", `/execution/device-proxy/${encodeURIComponent(phone.ref)}/install_status/${encodeURIComponent(installId)}`, {
      substituteGatewayStatus: true,
      timeoutMs: 30_000,
    });
    if (answer.status === 404 || answer.status === 410) return { id: installId, status: "failed", bundleId: null, error: "The phone lost this install. Try again." };
    const verdict = answer.status < 300 ? classifyRevylInstallPayload(answer.body) : "invalid";
    if (verdict === "invalid") {
      reportRevylFailure("install", "install_status", answer.status < 300 ? "invalid_response" : answer.status);
      return fail("phone_unavailable", "The cloud iPhone isn't answering right now. Try again in a moment.", answer.status === 429 ? 429 : 502);
    }
    if (verdict === "failed") {
      const error = installErrorOf(answer.body);
      return { id: installId, status: "failed", bundleId: null, error, linkFailed: saysLinkFailed(error) };
    }
    return { id: installId, status: verdict === "succeeded" ? "installed" : "pending", bundleId: installedBundleOf(answer.body) };
  },

  read: (env, userId, phoneId, where) => readKept(env, userId, phoneId, where),

  async gone(env, userId, phoneId) {
    const workspace = await knownWorkspace(env, userId);
    // No workspace kept for the account: none of its phones can still run there.
    if (!workspace) return true;
    const answer = await workspaceJson(env, workspace, "GET", `/execution/device-sessions/${encodeURIComponent(phoneId)}`).catch(() => ({ status: 504 }));
    return answer.status === 404 || answer.status === 410;
  },

  async stop(env, userId, phoneId, where) {
    let workspace: Awaited<ReturnType<typeof knownWorkspace>>;
    try {
      workspace = await knownWorkspace(env, userId);
    } catch {
      return { ok: false, status: 504, code: "http_504" };
    }
    if (!workspace) return { ok: true, status: 404, after: null };
    const status = await stopRevylPhone(env, userId, phoneId, workspace).catch(() => 504);
    if (stopRefused(status)) return { ok: false, status, code: `http_${status}` };
    const after = await readKept(env, userId, phoneId, where, workspace);
    // Revyl reads a phone it just took a stop for as running a few seconds more: it is stopping (ended here).
    if (after && status < 300 && LIVE_STATES.has(after.session.state)) {
      after.session.state = "stopping";
      after.session.ended = { reason: "stopped", at: null };
    }
    return { ok: true, status, after };
  },

  // No per-phone token at Revyl: the brain calls the phone through `/cloud/phone/call`, as itself.
  startAnswer: async (_env, _session, _userId, now) => ({ token: { token: "", expiresAt: now + TOKEN_MINUTES * 60_000 }, apiBase: "" }),

  async view(env, { userId, phone, control, origin, now }) {
    if (!phone.ref) return fail("phone_starting", "Your DAEX Cloud iPhone is still starting. Try again in a moment.", 409);
    const view = await revylViewUrl(env, userId, phone.ref, origin, control);
    if (view instanceof Response) return view;
    // The stream link lasts the phone's life; the pane asks again before this.
    return { url: view.url, expiresAt: now + VIEW_MINUTES * 60_000, control, provider: "revyl" };
  },

  call: routeRevylCall,
};
