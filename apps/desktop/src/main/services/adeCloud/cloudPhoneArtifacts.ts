/**
 * Apps that the account server puts on a phone by their identity
 * (`CloudPhoneArtifact`): a finished build of the account, or Expo Go. A build
 * from the build runner runs on any cloud iPhone this way, whichever provider
 * runs it.
 *
 * Only the identity leaves this machine, and only the state of the install
 * comes back. The download link stays between the server and the phone's
 * provider: this file never asks for one and never sees one.
 */

import type { CloudPhoneAppInstall, CloudPhoneArtifact, CloudPhoneBuildLookup, CloudPhoneExpoGo } from "../../../../../account-directory/src/cloud/contract";
import { withoutPhoneProviderNames } from "../../../../../account-directory/src/cloud/contract";
import { CloudPhoneError, CloudPhoneGoneError, sleep, type CloudPhoneDriverContext, type CloudPhoneHeld, type CloudPhoneRunInput } from "./cloudPhoneDriver";
import { SLOW_CALL_MS, createAccountCalls, parseJson, refusalOf, simulatorBuildArgs, type Raw } from "./cloudPhoneRevylBuilds";

const INSTALL_WAIT_MS = 5 * 60_000;
const INSTALL_BUSY_WAIT_MS = 2_000;
const INSTALL_POLL_STEPS_MS = [500, 1_000, 2_000] as const;
/** Status reads that may fail one after the other (a phone that is busy, a short network loss). */
const INSTALL_READ_TRIES = 10;
const LOOKUP_TIMEOUT_MS = 30_000;
/** `volatile-…`, a source that changed while it was read, names nothing. */
const CONTENT_HASH = /^[0-9a-f]{32,128}$/;

export const sameArtifact = (a: CloudPhoneArtifact, b: CloudPhoneArtifact): boolean =>
  a.kind === "simulator"
    ? b.kind === "simulator" && a.versionId === b.versionId
    : b.kind === "expo_go" && a.sdkMajor === b.sdkMajor && a.clientVersion === b.clientVersion;

/** An install as the server answered it, or null for any other answer. */
function installOf(raw: Raw): CloudPhoneAppInstall | null {
  const body = raw.status < 300 ? parseJson(raw) : null;
  if (!body || typeof body.install_id !== "string" || (body.status !== "pending" && body.status !== "installed" && body.status !== "failed")) return null;
  return {
    status: body.status,
    install_id: body.install_id,
    bundle_id: typeof body.bundle_id === "string" ? body.bundle_id : null,
    ...(typeof body.error === "string" ? { error: body.error } : {}),
    ...(body.needs_new_link === true ? { needs_new_link: true as const } : {}),
  };
}

export function createPhoneArtifacts(ctx: Pick<CloudPhoneDriverContext, "client" | "logger" | "touched">) {
  const { accountCall } = createAccountCalls(ctx);

  /** A finished build that stands in for the one `input` asks for. Null when there is none, or when the server can't say now: the build then runs. */
  async function lookupBuild(account: string | null, input: CloudPhoneRunInput): Promise<{ version: string; job: string; bundleId: string | null; match: "source" | "native" } | null> {
    if (input.clean || !input.fingerprint || !CONTENT_HASH.test(input.fingerprint)) return null;
    // A Release build needs the exact source, so its native code is not read for this.
    const native = input.devClient ? await input.nativeFingerprint?.() ?? null : null;
    try {
      const raw = await accountCall(account, "build.lookup", simulatorBuildArgs(input, native), { timeoutMs: LOOKUP_TIMEOUT_MS });
      const found = raw.status < 300 ? parseJson(raw) as CloudPhoneBuildLookup | null : null;
      if ((found?.match !== "source" && found?.match !== "native") || typeof found.version_id !== "string" || typeof found.job !== "string") {
        if (raw.status >= 400) ctx.logger?.warn?.("cloud_phone.build_lookup_failed", { status: raw.status, code: refusalOf(raw).code });
        return null;
      }
      return { version: found.version_id, job: found.job, bundleId: found.bundle_id ?? null, match: found.match };
    } catch (error) {
      if (error instanceof CloudPhoneError) throw error;
      ctx.logger?.warn?.("cloud_phone.build_lookup_failed", { error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  /** The server's own Expo Go for this SDK, or null: this machine's copy goes up then. */
  async function resolveExpoGo(account: string | null, sdkMajor: number): Promise<Extract<CloudPhoneExpoGo, { available: true }> | null> {
    try {
      const raw = await accountCall(account, "expo_go.resolve", { sdk_major: sdkMajor }, { timeoutMs: LOOKUP_TIMEOUT_MS });
      const found = raw.status < 300 ? parseJson(raw) as CloudPhoneExpoGo | null : null;
      return found?.available === true && typeof found.client_version === "string" && typeof found.bundle_id === "string" ? found : null;
    } catch (error) {
      if (error instanceof CloudPhoneError) throw error;
      ctx.logger?.warn?.("cloud_phone.expo_go_resolve_failed", { error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  /**
   * Puts the app on the live phone and waits until it is there. The start of
   * this phone may have asked for the same app (`startedInstall`): that
   * install is followed then. `check` throws when the command was stopped.
   */
  async function install(phone: CloudPhoneHeld, artifact: CloudPhoneArtifact, check: () => void): Promise<{ bundleId: string | null }> {
    const by = Date.now() + INSTALL_WAIT_MS;
    /** No call goes on past the install's own time. */
    const target = () => ({ phoneId: phone.phoneId, slot: phone.slot, check, timeoutMs: Math.max(1_000, Math.min(SLOW_CALL_MS, by - Date.now())) });
    const failed = (install: CloudPhoneAppInstall): CloudPhoneError =>
      new CloudPhoneError(withoutPhoneProviderNames(install.error ?? "") || "The cloud iPhone could not install the app.", "app_install_failed");
    const refused = (raw: Raw): CloudPhoneError => {
      const { code, message } = refusalOf(raw);
      return new CloudPhoneError(message || `The cloud iPhone answered ${raw.status}.`, code);
    };
    /** Asks for the install. `again`: the one whose link ran out, which the server makes a new link for once. */
    const ask = async (again?: CloudPhoneAppInstall): Promise<CloudPhoneAppInstall> => {
      for (;;) {
        check();
        const raw = await accountCall(phone.account, "app.install_artifact", { artifact, ...(again ? { install_id: again.install_id } : {}) }, target());
        const made = installOf(raw);
        if (made) return { ...made, bundle_id: made.bundle_id ?? again?.bundle_id ?? null };
        const { code } = refusalOf(raw);
        // An install that began with the phone's start, whose answer was lost, still runs: this one waits for it.
        if (raw.status === 409 && code === "app_install_running" && Date.now() < by) {
          await sleep(INSTALL_BUSY_WAIT_MS);
          continue;
        }
        // It ended before the first call: the service starts a fresh one and asks once more. Later, a phone that ended
        // (a person's Stop too) starts no new paid one.
        throw !again && code === "phone_not_running" ? new CloudPhoneGoneError() : refused(raw);
      }
    };
    const started = phone.startedInstall;
    delete phone.startedInstall;
    let now = started && sameArtifact(started.artifact, artifact) ? started.install : null;
    // One that failed with the phone's start is asked for once more.
    if (!now || now.status === "failed") now = await ask();
    let misses = 0;
    let renewed = false;
    for (let poll = 0; ; poll += 1) {
      if (now.status === "failed" && now.needs_new_link && !renewed) {
        renewed = true;
        now = await ask(now);
      }
      if (now.status !== "pending") break;
      await sleep(INSTALL_POLL_STEPS_MS[Math.min(poll, INSTALL_POLL_STEPS_MS.length - 1)]!);
      check();
      if (Date.now() >= by) throw new CloudPhoneError("The cloud iPhone did not install the app in time. Run the command again.", "tool_timeout");
      const raw: Raw | null = await accountCall(phone.account, "app.install_status", { install_id: now.install_id, artifact }, target()).catch((error: unknown) => {
        if (error instanceof CloudPhoneError) throw error;
        return null;
      });
      const next: CloudPhoneAppInstall | null = raw ? installOf(raw) : null;
      if (next) {
        // A status may not repeat the bundle id that the install's own answer had.
        now = { ...next, bundle_id: next.bundle_id ?? now.bundle_id };
        misses = 0;
        continue;
      }
      misses += 1;
      const code = raw ? refusalOf(raw).code : null;
      // Not `CloudPhoneGoneError`: the install was taken, so a phone that ended now starts no new paid one.
      if (raw && (code === "phone_not_running" || code === "build_not_found" || misses >= INSTALL_READ_TRIES)) throw refused(raw);
      if (misses >= INSTALL_READ_TRIES) throw new CloudPhoneError("The cloud iPhone did not say whether it installed the app. Run the command again.", "network");
    }
    if (now.status === "failed") throw failed(now);
    ctx.touched(phone);
    return { bundleId: now.bundle_id };
  }

  return { lookupBuild, resolveExpoGo, install };
}

export type PhoneArtifacts = ReturnType<typeof createPhoneArtifacts>;
