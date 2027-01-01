/**
 * The Revyl cloud iPhone's builds (`cloudPhoneRevylDriver.ts` drives the
 * phone): a build belongs to the account, not to a phone, so these calls name
 * none. A project goes up and builds on Revyl's Xcode runner; a Simulator
 * `.app` built elsewhere is registered by its contents, or handed back
 * through a runner where it can't be. Also the server's answer shapes both
 * modules read (`Raw`, `refusalOf`).
 */

import fs from "node:fs";
import { CLOUD_PHONE_PROVIDERS, CLOUD_PHONE_RUNNER_BUILD_MAX_SECONDS, withoutPhoneProviderNames, type CloudPhoneBuildNeed } from "../../../../../account-directory/src/cloud/contract";
import {
  CloudPhoneError,
  resolvePackedProject,
  sleep,
  textAnswer,
  type CloudPhoneApp,
  type CloudPhoneBuildLog,
  type CloudPhoneBuilt,
  type CloudPhoneDriverContext,
  type CloudPhoneHeld,
  type CloudPhonePacked,
  type CloudPhoneReleased,
  type CloudPhoneReleaseInput,
  type CloudPhoneRunInput,
  type CloudPhoneRunnerRun,
  type CloudPhoneToolAnswer,
  type CloudPhoneUnsignedIpaBuilt,
} from "./cloudPhoneDriver";
import { BRAND } from "../../../shared/brand";

export type Raw = { status: number; type: string | null; body: Buffer };

/** A call that installs, launches or hands back a large file waits this long. */
export const SLOW_CALL_MS = 150_000;
/** The device can still be connecting for a few seconds after the phone reads ready. */
export const CONNECT_WAIT_MS = 20_000;
/** Calls that only read, so a gateway error may be tried again. */
export const SAFE_TO_REPEAT = new Set([
  "proxy.hierarchy",
  "proxy.screenshot",
  "proxy.health",
  "proxy.device_logs",
  "proxy.performance_metrics",
  "proxy.network_requests",
  "proxy.accessibility_audit",
  "proxy.accessibility_settings",
  "proxy.device_state/list",
  "build.status",
  "build.logs",
  "build.app_version",
  "build.lookup",
  "expo_go.resolve",
]);
/** The server's refusal of a new app past the account's daily uploads (`build.app_upload`). */
const APP_UPLOAD_LIMIT = "app_upload_limit";
/** While a build runs with a phone up, the phone is touched this often so its idle stop doesn't come first. */
const BUILD_KEEP_AWAKE_MS = 60_000;
/** A build is followed this long: the server's limit for it plus a wait for a runner. Polled with ramp (500ms once build step succeeded). */
const BUILD_WAIT_MS = CLOUD_PHONE_RUNNER_BUILD_MAX_SECONDS * 1000 + 15 * 60_000;
const BUILD_POLL_RAMP_MS = [300, 750, 1_500] as const;
const BUILD_POLL_PACKING_MS = 500;
/** While a build runs with someone watching its progress, its newest log line is read this often. */
const BUILD_LINE_READ_MS = 5_000;
/** Lines read for it: enough to step over the runner's own. */
const BUILD_LINE_READ_LINES = 20;

function jitteredRetryMs(attempt: number, baseMs = 250, maxMs = 1_000): number {
  const raw = Math.min(maxMs, baseMs * Math.pow(2, attempt));
  return Math.max(50, Math.round(raw * (0.8 + Math.random() * 0.4)));
}
/**
 * A build's log is read in pages this big (Revyl's largest), back from its
 * tail. A failed build's answer reads at most `BUILD_LOG_PAGES` (its first
 * compiler errors sit near the tail: about 900 lines from the end in a 24,000
 * line build); `buildLog` reads the whole of it, up to `BUILD_LOG_ALL_PAGES`.
 */
const BUILD_LOG_PAGE = 1000;
/** An app's `.zip` past this size goes up in parts (the server's `APP_MULTIPART_BYTES` says which): this many at once, as Revyl's CLI sends them. */
const PART_CONCURRENCY = 4;
/** Each part is tried this many times; a part or the completion waits this long. */
const PART_TRIES = 3;
const PART_TIMEOUT_MS = 10 * 60_000;
/** An S3 answer that trying again won't change: a 4xx, but a timeout or a throttle. */
const finalRefusal = (status: number): boolean => status >= 400 && status < 500 && status !== 408 && status !== 429;
const BUILD_LOG_PAGES = 8;
const BUILD_LOG_ALL_PAGES = 80;

export const parseJson = (raw: Raw): Record<string, unknown> | null => {
  try {
    const parsed = JSON.parse(raw.body.toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
};

/** The server's or Revyl's words for a refusal, without Revyl's name. */
export function refusalOf(raw: Raw): { code: string; message: string } {
  const body = parseJson(raw);
  const error = body?.error as { code?: unknown; message?: unknown } | undefined;
  const detail = body?.detail;
  const code = typeof error?.code === "string" ? error.code : typeof body?.code === "string" ? body.code : `http_${raw.status}`;
  const message = typeof error?.message === "string" ? error.message
    : typeof detail === "string" ? detail
      : Array.isArray(detail) ? detail.map((item) => (item as { msg?: unknown })?.msg).filter((msg): msg is string => typeof msg === "string").join("; ")
        : typeof body?.error === "string" ? body.error : "";
  // Older servers still send the retired plan and verification prompts for device builds.
  if (code === "phone_needs_verification" || (code === "phone_needs_paid" && message.startsWith("Signed App Store builds"))) {
    return { code, message: "Cloud builds aren’t available here right now. Try again later or build on a Mac." };
  }
  return { code, message: withoutPhoneProviderNames(message) };
}

/** A refusal from the server or Revyl, as the error a command answers with. */
export function refusedError(raw: Raw): CloudPhoneError {
  const { code, message } = refusalOf(raw);
  return new CloudPhoneError(message || `The cloud iPhone answered ${raw.status}.`, code);
}

export type AccountCallOptions = { query?: Record<string, string>; timeoutMs?: number; builds?: readonly CloudPhoneBuildNeed[]; slot?: string; phoneId?: string; run?: CloudPhoneRunnerRun; check?: () => void };

/** Calls to `POST /cloud/phone/call` for one account (`cloudPhoneArtifacts.ts` makes its own through these). */
export function createAccountCalls(ctx: Pick<CloudPhoneDriverContext, "client">) {
  /**
   * One build call for the account, with or without a phone up: a build
   * belongs to the account, so it names no phone. Checked against the account
   * the command began under before every dispatch; a read is tried again on a
   * gateway error.
   */
  async function accountCall(
    account: string | null,
    action: string,
    body: Record<string, unknown>,
    options: AccountCallOptions = {},
  ): Promise<Raw> {
    const by = Date.now() + CONNECT_WAIT_MS;
    let retryAttempt = 0;
    for (;;) {
      options.check?.();
      const client = await ctx.client();
      if (!client.phoneCall) throw new CloudPhoneError(`Update ${BRAND.NAME} to drive this cloud iPhone.`, "no_account");
      if ((client.account ?? null) !== account) throw new CloudPhoneError(`The ${BRAND.NAME} account changed while the cloud iPhone was in use. Try again.`, "no_account");
      options.check?.();
      const raw = await client.phoneCall({
        action,
        body,
        ...(options.phoneId ? { phoneId: options.phoneId } : {}),
        ...(options.slot && options.slot !== "default" ? { slot: options.slot } : {}),
        ...(options.query ? { query: options.query } : {}),
        ...(options.builds?.length ? { builds: [...options.builds] } : {}),
        // Only a build that asked its person first may start: the server refuses one that doesn't say so.
        ...(action === "build.start" ? {
          buildCredits: true as const,
          ...(options.run?.chatId ? { chatId: options.run.chatId } : {}),
          ...(options.run?.dailyCapMinutes != null ? { dailyCapMinutes: options.run.dailyCapMinutes } : {}),
        } : {}),
        providers: CLOUD_PHONE_PROVIDERS,
      }, { timeoutMs: options.timeoutMs, beforeSend: options.check });
      if (SAFE_TO_REPEAT.has(action) && (raw.status === 502 || raw.status === 503) && Date.now() < by) {
        const delayMs = Math.min(jitteredRetryMs(retryAttempt++), Math.max(0, by - Date.now()));
        if (delayMs > 0) {
          await sleep(delayMs);
          continue;
        }
      }
      return raw;
    }
  }

  async function accountJson(account: string | null, action: string, body: Record<string, unknown>, options: AccountCallOptions = {}): Promise<Record<string, unknown>> {
    const raw = await accountCall(account, action, body, options);
    if (raw.status >= 400) throw refusedError(raw);
    return parseJson(raw) ?? {};
  }

  return { accountCall, accountJson };
}

/** A build's choices, as `build.start`, `build.release` and `build.lookup` take them (`parseBuildChoices` on the server). */
const buildChoiceArgs = (input: CloudPhoneRunInput): Record<string, unknown> => ({
  ...(input.expo ? { expo: true } : {}),
  ...(input.sub ? { path: input.sub.replace(/\\/g, "/") } : {}),
  ...(input.scheme ? { scheme: input.scheme } : {}),
  ...(input.configuration ? { configuration: input.configuration } : {}),
  ...(input.clean ? { clean: true } : {}),
  ...(input.cacheKey ? { cache_key: input.cacheKey } : {}),
  ...(input.lockfiles?.length ? { lockfiles: input.lockfiles } : {}),
  ...(input.xcode ? { xcode: input.xcode } : {}),
});

/** A simulator build's choices, with what the account finds the finished build by. */
export const simulatorBuildArgs = (input: CloudPhoneRunInput, nativeFingerprint: string | null): Record<string, unknown> => ({
  ...buildChoiceArgs(input),
  ...(input.devClient ? { dev_client: true } : {}),
  ...(input.fingerprint ? { source_fingerprint: input.fingerprint } : {}),
  ...(nativeFingerprint ? { native_fingerprint: nativeFingerprint } : {}),
});

/**
 * The account's builds. `touch`: one cheap call to a phone that is up, made
 * every minute while a build runs beside it.
 */
export function createRevylBuilds(ctx: CloudPhoneDriverContext, touch: (phone: CloudPhoneHeld) => Promise<unknown>) {
  /**
   * Work that runs with a phone up but makes no call to it (a build): the
   * phone is touched every minute meanwhile, so its idle stop doesn't come
   * first and the build isn't installed on a fresh phone by building again.
   */
  async function whileAwake<T>(phone: CloudPhoneHeld, work: () => Promise<T>): Promise<T> {
    const awake = setInterval(() => {
      void touch(phone).catch((error: unknown) => {
        ctx.logger?.warn?.("cloud_phone.build_keep_awake_failed", { error: error instanceof Error ? error.message : String(error) });
      });
    }, BUILD_KEEP_AWAKE_MS);
    try {
      return await work();
    } finally {
      clearInterval(awake);
    }
  }

  const { accountCall, accountJson } = createAccountCalls(ctx);

  /** This account's builds run on the phone itself (NoMac's): the server's answer to a build with no phone. */
  const buildsOnPhone = (raw: Raw): boolean => raw.status === 409 && refusalOf(raw).code === "phone_builds_on_phone";

  /** Uploads the packed project as a build's source: the key Revyl stored it under, or `phone_builds`. `extra`: more of the call's body (`release: true`, a release's source, held to a release's checks). */
  async function uploadSource(
    account: string | null,
    packed: { file: string; size: number },
    builds: readonly CloudPhoneBuildNeed[] | undefined,
    extra: Record<string, unknown> = {},
    target: { slot?: string; phoneId?: string } = {},
  ): Promise<string | "phone_builds"> {
    const raw = await accountCall(account, "build.upload_url", { file_size: packed.size, ...extra }, { builds, ...target });
    if (buildsOnPhone(raw)) return "phone_builds";
    if (raw.status >= 400) throw refusedError(raw);
    const link = parseJson(raw) ?? {};
    const url = link.upload_url;
    const fields = link.upload_fields as Record<string, unknown> | undefined;
    if (typeof url !== "string" || !url.startsWith("https://") || !fields || typeof fields.key !== "string") {
      throw new CloudPhoneError("The cloud iPhone gave no place to upload the project.", "upload_failed");
    }
    // A presigned POST: its fields, then the file last. The file is read from disk as it goes.
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) if (typeof value === "string") form.append(name, value);
    form.append("file", await fs.openAsBlob(packed.file, { type: "application/gzip" }), "source.tar.gz");
    const posted = await ctx.fetcher(url, { method: "POST", body: form, signal: AbortSignal.timeout(30 * 60_000) });
    if (!posted.ok) throw new CloudPhoneError(`Uploading the project failed (${posted.status}).`, "upload_failed");
    return fields.key;
  }

  /** An uploaded source and its build's choices. */
  const sourceBuildArgs = (key: string, input: CloudPhoneRunInput): Record<string, unknown> => ({ source_key: key, ...buildChoiceArgs(input) });

  /** The build's own step (ADE's, `type: run` — the last `run` step when `setup_steps` precede it). */
  const runStepOf = (status: Record<string, unknown>): Record<string, unknown> | null => {
    const steps = Array.isArray(status.steps) ? (status.steps as Array<Record<string, unknown>>) : [];
    const runs = steps.filter((step) => step?.type === "run");
    return runs.at(-1) ?? null;
  };

  /** True when the remote runner matched a native fingerprint and skipped `xcodebuild`. */
  const fingerprintMatchedOf = (status: Record<string, unknown>): boolean => {
    const steps = Array.isArray(status.steps) ? (status.steps as Array<Record<string, unknown>>) : [];
    return steps.some((step) => step?.type === "fingerprint" && String(step.fingerprint ?? "").toLowerCase() === "match")
      || String(runStepOf(status)?.status ?? "").toLowerCase() === "skipped";
  };

  /** The newest line of a running build's log that is the project's own, or null. Never fails: it only shows progress. */
  async function newestLine(account: string | null, job: string): Promise<string | null> {
    try {
      const logs = await accountJson(account, "build.logs", { job }, { query: { limit: String(BUILD_LINE_READ_LINES) } });
      const lines = (Array.isArray(logs.events) ? (logs.events as Array<Record<string, unknown>>) : [])
        .map((event) => (typeof event.message === "string" ? event.message.trim() : ""))
        .filter((line) => line && !line.includes("ade_xcodebuild"));
      const line = lines.at(-1);
      return line ? withoutPhoneProviderNames(line).slice(0, 200) : null;
    } catch {
      return null;
    }
  }

  /** Stops a build whose command was stopped, so it uses no more credits. A server from before says it can't: the build then runs to its end. */
  async function cancelBuild(account: string | null, job: string): Promise<void> {
    const raw = await accountCall(account, "build.cancel", { job }).catch(() => null);
    ctx.logger?.info?.("cloud_phone.build_cancelled", { job, status: raw?.status ?? null });
  }

  /** Follows a build to its end: Revyl's last status and the seconds it took, or the failure's answer with its errors. `nearlyDone`: once, when the build step passed or was skipped via fingerprint match. `onLine`: its newest log line, as it runs. `check`: throws when the command was stopped, which cancels the build. */
  async function waitForJob(account: string | null, job: string, doing: string, nearlyDone?: () => void, watch: { check?: () => void; onLine?: (line: string) => void } = {}): Promise<{ ok: true; status: Record<string, unknown>; seconds: number; reusedFingerprint: boolean } | { ok: false; answer: CloudPhoneToolAnswer }> {
    const started = Date.now();
    let told = !nearlyDone;
    let pollIndex = 0;
    let lineReadAt = started;
    let done = false;
    const readLine = (): void => {
      if (!watch.onLine || Date.now() - lineReadAt < BUILD_LINE_READ_MS) return;
      lineReadAt = Date.now();
      void newestLine(account, job).then((line) => { if (line && !done) watch.onLine?.(line); });
    };
    try {
    for (;;) {
      try {
        watch.check?.();
      } catch (error) {
        await cancelBuild(account, job);
        throw error;
      }
      const status = await accountJson(account, "build.status", { job });
      const state = String(status.status ?? "").toLowerCase();
      if (state === "success" || state === "succeeded" || state === "completed") {
        return { ok: true, status, seconds: Math.round((Date.now() - started) / 1000), reusedFingerprint: fingerprintMatchedOf(status) };
      }
      if (state === "failed" || state === "error" || state === "cancelled" || state === "canceled" || state === "timeout") {
        return { ok: false, answer: textAnswer(await buildErrors(account, job, status), true) };
      }
      const runStatus = String(runStepOf(status)?.status ?? "").toLowerCase();
      if (!told && (runStatus === "success" || runStatus === "skipped")) {
        told = true;
        nearlyDone?.();
      }
      if (Date.now() - started > BUILD_WAIT_MS) throw new CloudPhoneError(`${doing} is still running after ${Math.round(BUILD_WAIT_MS / 60_000)} minutes.`, "tool_timeout");
      const pollMs = runStatus === "success" || runStatus === "skipped"
        ? BUILD_POLL_PACKING_MS
        : BUILD_POLL_RAMP_MS[Math.min(pollIndex++, BUILD_POLL_RAMP_MS.length - 1)]!;
      readLine();
      await sleep(pollMs);
    }
    } finally {
      done = true;
    }
  }

  /** Follows a build to its end: the app it left (its version), or its errors. `nearlyDone`: once, when the build step passed and only packing the app is left. */
  async function followBuild(account: string | null, started: Record<string, unknown> | null, doing: string, tool: "app_run" | "app_install", nearlyDone?: () => void, run?: CloudPhoneRunnerRun): Promise<CloudPhoneBuilt> {
    const job = started?.build_job_id;
    if (typeof job !== "string") throw new CloudPhoneError("The cloud iPhone didn't start the build.", "build_failed");
    const id = typeof started?.ade_build_id === "string" ? { id: started.ade_build_id } : {};
    run?.progress?.({ tool, line: tool === "app_run" ? "Building on the cloud Mac" : null, ...id });
    const ended = await waitForJob(account, job, doing, nearlyDone, { check: run?.check, onLine: (line) => run?.progress?.({ tool, line, ...id }) });
    if (!ended.ok) return { ok: false, job, answer: ended.answer };
    const version = typeof ended.status.version_id === "string" ? ended.status.version_id : null;
    if (!version) return { ok: false, job, answer: textAnswer(`${doing}: the build finished but left no app.`, true) };
    return { ok: true, version, seconds: ended.seconds, job, ...(ended.reusedFingerprint ? { reusedFingerprint: true } : {}) };
  }

  /**
   * A build's log lines, oldest first, read back from the tail a page at a
   * time (`before_id`, Revyl's cursor for older lines) for at most `pages`
   * pages; `step`, only that step's. `complete` when it reached the start.
   */
  async function logLines(account: string | null, job: string, pages: number, step: number | null): Promise<{ lines: string[]; complete: boolean }> {
    const lines: string[] = [];
    let before: string | null = null;
    for (let page = 0; page < pages; page += 1) {
      const query: Record<string, string> = { limit: String(BUILD_LOG_PAGE), ...(step != null ? { step_index: String(step) } : {}), ...(before ? { before_id: before } : {}) };
      const logs: Record<string, unknown> | null = await accountJson(account, "build.logs", { job }, { query }).catch((error: unknown) => {
        ctx.logger?.warn?.("cloud_phone.build_logs_failed", { error: error instanceof Error ? error.message : String(error) });
        return null;
      });
      if (!logs) return { lines, complete: false };
      const events = Array.isArray(logs.events) ? (logs.events as Array<Record<string, unknown>>) : [];
      lines.unshift(...events.map((event) => (typeof event.message === "string" ? event.message : "")).filter(Boolean));
      const previous: string | null = logs.has_more_before === true && typeof logs.previous_cursor === "string" ? logs.previous_cursor : null;
      // A cursor that didn't move would read the same page again: stop rather than repeat it.
      if (!events.length || !previous || previous === before) return { lines, complete: !previous };
      before = previous;
    }
    return { lines, complete: false };
  }

  /** A failed build's own error lines, as Xcode wrote them. */
  async function buildErrors(account: string | null, job: string, status: Record<string, unknown>): Promise<string> {
    // The build step's lines only; the compiler's errors sit before its "BUILD FAILED" tail.
    const step = Number(runStepOf(status)?.index);
    const read = await logLines(account, job, BUILD_LOG_PAGES, Number.isInteger(step) ? step : null);
    // Revyl logs the step's own command (ADE's script) as a line when it runs and when it fails: never an error of the app's.
    const lines = read.lines.filter((line) => !line.includes("ade_xcodebuild"));
    const compiler = [...new Set(lines.filter((line) => /:\d+(:\d+)?: (fatal )?error:/.test(line)))];
    // Xcode's own summary of what failed (a script phase, a copy): its heading up to "(N failures)".
    const summaryAt = lines.findIndex((line) => /^The following build commands failed:/.test(line.trim()));
    const summaryEnd = summaryAt < 0 ? -1 : lines.findIndex((line, index) => index > summaryAt && /^\(\d+ failures?\)$/.test(line.trim()));
    const summary = summaryAt < 0 ? [] : lines.slice(summaryAt, summaryEnd < 0 ? summaryAt + 12 : summaryEnd + 1).map((line) => line.trimEnd());
    // The first compiler errors are the cause; without any, the lines that say error, then what stopped the build.
    const errors = [...new Set(lines.filter((line) => /error:|\berror\b|No (Xcode|scheme)/i.test(line) && !/^\s*builtin-/.test(line)))];
    const shown = compiler.length
      ? compiler.slice(0, 40)
      : [...errors.slice(0, 20), ...(summary.length ? ["", ...summary] : []), ...(errors.length || summary.length ? [] : lines.slice(-40))];
    // Revyl's `error` repeats a failed step's whole command before "failed with exit code 65": only that part.
    const why = [status.error, status.suggested_fix]
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .map((value) => {
        const exit = /failed with exit code (\d+)\s*$/.exec(value.trim());
        return exit ? `Its build step failed with exit code ${exit[1]}.` : withoutPhoneProviderNames(value.trim().split("\n").pop()!.trim().slice(0, 300));
      });
    // Always named, so the whole log (warnings, the lines around an error) stays one command away.
    const more = ["", `The whole log: ${BRAND.CLI} apple build-log ${job} --out <file>.`];
    const said = String(status.status ?? "").toLowerCase() === "timeout"
      ? "The build was stopped: it reached its time limit: 30 minutes, or less when little was left of your credits, of today's cap or of this month's build allowance."
      : "The build failed.";
    return [said, ...why, ...(shown.length ? ["", ...shown] : []), ...more].join("\n");
  }

  /** Builds for the account on Revyl's runner, with no phone: the build's version, its errors, or `phone_builds`. */
  async function buildOnRunner(
    account: string | null,
    input: CloudPhoneRunInput & { prebuilt?: boolean },
    nearlyDone?: () => void,
    awake?: CloudPhoneHeld,
    slot?: string,
    runner?: CloudPhoneRunnerRun,
  ): Promise<CloudPhoneBuilt | "phone_builds"> {
    const target = { slot: awake?.slot ?? slot, phoneId: awake?.phoneId };
    const run = async (): Promise<CloudPhoneBuilt | "phone_builds"> => {
      await runner?.approve?.();
      runner?.check?.();
      runner?.progress?.({ tool: "app_run", line: "Uploading the project" });
      // After the approval: it runs the project's own `@expo/fingerprint` on this computer. Before the pack: with the same
      // source hash before and after it, it is the native code that goes up.
      const native = await input.nativeFingerprint?.().catch(() => null) ?? null;
      runner?.check?.();
      const packed = await resolvePackedProject(input.project);
      // A stop during the approval or the pack uploads nothing.
      runner?.check?.();
      const planned = input.fingerprint;
      if (packed.fingerprint) input.fingerprint = packed.fingerprint;
      const key = await uploadSource(account, packed, input.builds, {}, target);
      if (key === "phone_builds") return key;
      runner?.check?.();
      const raw = await accountCall(
        account,
        "build.start",
        { source_key: key, ...simulatorBuildArgs(input, planned === input.fingerprint ? native : null), ...(input.prebuilt ? { prebuilt: true } : {}) },
        { timeoutMs: SLOW_CALL_MS, builds: input.builds, run: runner, ...target },
      );
      // Moved between the upload and the start (the route changed): the phone builds.
      if (buildsOnPhone(raw)) return "phone_builds";
      if (raw.status >= 400) throw refusedError(raw);
      return followBuild(account, parseJson(raw), input.prebuilt ? "Installing the app" : "Building the app", input.prebuilt ? "app_install" : "app_run", nearlyDone, runner);
    };
    return awake ? whileAwake(awake, run) : run();
  }

  /**
   * A Simulator `.app` built elsewhere, as a build of the account's with no
   * runner (`build.app_*` on the server): a runner only handed it back, which
   * took minutes for a large app (Expo Go: 170 s). Found by its contents, the
   * same app installs with no upload at all; a new one goes up once (Revyl's
   * staging upload, a presigned PUT) and is registered. Null wherever this
   * can't be done (no digest, a server or Revyl without it, a failed upload):
   * `buildApp` hands the app back through a runner instead.
   */
  async function registerApp(
    account: string | null,
    app: CloudPhoneApp,
    nearlyDone?: () => void,
    target: { slot?: string; phoneId?: string } = {},
  ): Promise<CloudPhoneBuilt | "phone_builds" | null> {
    const digest = await app.digest();
    if (!digest) return null;
    const started = Date.now();
    const done = (version: string): Extract<CloudPhoneBuilt, { ok: true }> => ({ ok: true, version, seconds: Math.round((Date.now() - started) / 1000), job: version });
    // A shortcut missed costs a runner's minutes: logged as a warning, with what the server or Revyl said.
    const skipped = (step: string, raw?: Raw): null => {
      const refusal = raw ? refusalOf(raw) : null;
      ctx.logger?.warn?.("cloud_phone.app_register_skipped", { step, status: raw?.status ?? null, code: refusal?.code ?? null, detail: refusal?.message.slice(0, 300) || null });
      return null;
    };
    const found = await accountCall(account, "build.app_version", { digest }, target);
    if (buildsOnPhone(found)) return "phone_builds";
    if (found.status >= 400) return skipped("version", found);
    const known = parseJson(found)?.version_id;
    if (typeof known === "string") {
      ctx.logger?.info?.("cloud_phone.app_reused", { version: known });
      nearlyDone?.();
      return { ...done(known), seconds: 0 };
    }
    const packed = await app.packZip();
    // Rebuilt since its lookup: the archive isn't the app the digest names, so it goes through a runner instead.
    if ((await app.packedDigest()) !== digest) return skipped("changed");
    app.stillWanted?.();
    const session = await accountCall(account, "build.app_upload", { digest, file_size: packed.size, archive: "zip" }, target);
    if (buildsOnPhone(session)) return "phone_builds";
    // The account's new apps for today are used up: said as it is, never sent through a runner instead.
    if (session.status === 429 && refusalOf(session).code === APP_UPLOAD_LIMIT) throw refusedError(session);
    if (session.status >= 400) return skipped("upload_url", session);
    const answer = parseJson(session) ?? {};
    const upload = answer.upload_id;
    if (typeof upload !== "string") return skipped("upload_url", session);
    if (Array.isArray(answer.parts)) {
      // Past the server's size, in parts: each PUT, then the whole assembled.
      const failed = await putParts(packed, answer);
      if (failed) return skipped(failed);
    } else {
      const { upload_url: url, content_type: type } = answer;
      if (typeof url !== "string" || !url.startsWith("https://")) return skipped("upload_url", session);
      const put = await ctx.fetcher(url, {
        method: "PUT",
        headers: { "content-type": typeof type === "string" && type ? type : "application/zip" },
        body: await fs.openAsBlob(packed.file),
        signal: AbortSignal.timeout(30 * 60_000),
      }).catch((error: unknown) => {
        ctx.logger?.warn?.("cloud_phone.app_upload_failed", { error: error instanceof Error ? error.message : String(error) });
        return null;
      });
      if (!put?.ok) return skipped(`put_${put?.status ?? "error"}`);
    }
    // The app is up: the phone starts while it is registered.
    nearlyDone?.();
    const made = await accountCall(account, "build.app_register", { digest, upload_id: upload }, { timeoutMs: SLOW_CALL_MS, ...target });
    const version = parseJson(made)?.version_id;
    if (made.status < 300 && typeof version === "string") {
      ctx.logger?.info?.("cloud_phone.app_registered", { version, seconds: done(version).seconds });
      return done(version);
    }
    // Another machine registered the same app meanwhile: its version is this one.
    const again = await accountCall(account, "build.app_version", { digest }, target);
    const raced = again.status < 300 ? parseJson(again)?.version_id : null;
    return typeof raced === "string" ? done(raced) : skipped("register", made);
  }

  /**
   * The app's `.zip` in parts, as Revyl's CLI sends one
   * (`uploadBuildMultipart` in RevylAI/revyl-cli `internal/api/client.go`):
   * each part (`parts`: its number and presigned URL; `part_size` bytes,
   * the last one shorter) PUT straight from the file, `PART_CONCURRENCY` at
   * once, each tried `PART_TRIES` times, its ETag kept; then S3's
   * CompleteMultipartUpload at `complete_url`. Null when it was assembled,
   * else the step that failed (its parts are aborted at `abort_url`).
   */
  async function putParts(packed: CloudPhonePacked, session: Record<string, unknown>): Promise<string | null> {
    const partSize = Number(session.part_size);
    const complete = session.complete_url;
    const abort = typeof session.abort_url === "string" && session.abort_url.startsWith("https://") ? session.abort_url : null;
    const parts = (Array.isArray(session.parts) ? (session.parts as Array<Record<string, unknown>>) : [])
      .map((part) => ({ number: Number(part?.part_number), url: part?.upload_url }))
      .filter((part): part is { number: number; url: string } => Number.isInteger(part.number) && part.number > 0 && typeof part.url === "string" && part.url.startsWith("https://"))
      .sort((a, b) => a.number - b.number);
    const aborted = async (step: string): Promise<string> => {
      if (abort) await ctx.fetcher(abort, { method: "DELETE", signal: AbortSignal.timeout(15_000) }).catch(() => null);
      return step;
    };
    // Every part from 1 up, each once, covering the whole file: a gap would assemble an archive with bytes missing.
    const needed = Math.ceil(packed.size / partSize);
    const whole = parts.length >= needed && parts.slice(0, needed).every((part, index) => part.number === index + 1);
    if (!Number.isInteger(partSize) || partSize <= 0 || !whole || typeof complete !== "string" || !complete.startsWith("https://")) {
      return aborted("parts_plan");
    }
    const file = await fs.openAsBlob(packed.file);
    const tags = new Map<number, string>();
    const putPart = async (part: { number: number; url: string }): Promise<boolean> => {
      const start = (part.number - 1) * partSize;
      if (start >= packed.size) return true;
      for (let attempt = 1; attempt <= PART_TRIES; attempt += 1) {
        const put = await ctx.fetcher(part.url, { method: "PUT", body: file.slice(start, Math.min(packed.size, start + partSize)), signal: AbortSignal.timeout(PART_TIMEOUT_MS) }).catch(() => null);
        const tag = put?.ok ? put.headers.get("etag") : null;
        if (tag) {
          tags.set(part.number, tag);
          return true;
        }
        // A refusal S3 won't change its mind on (an expired or bad URL) ends the upload; a dropped connection or a 5xx is tried again.
        if (put && finalRefusal(put.status)) break;
        await sleep(attempt * 1_000);
      }
      return false;
    };
    const queue = parts.slice(0, needed);
    let failed = false;
    await Promise.all(Array.from({ length: Math.min(PART_CONCURRENCY, queue.length) }, async () => {
      for (let part = queue.shift(); part && !failed; part = queue.shift()) {
        if (!(await putPart(part))) failed = true;
      }
    }));
    if (failed) return aborted("parts_put");
    const xml = `<CompleteMultipartUpload>${[...tags.entries()].sort(([a], [b]) => a - b)
      .map(([number, tag]) => `<Part><PartNumber>${number}</PartNumber><ETag>${tag.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
    for (let attempt = 1; attempt <= PART_TRIES; attempt += 1) {
      const done = await ctx.fetcher(complete, { method: "POST", headers: { "content-type": "application/xml" }, body: xml, signal: AbortSignal.timeout(PART_TIMEOUT_MS) }).catch(() => null);
      // S3 can answer 200 with an error in its body: only its result element says the parts were assembled.
      const text = done ? await done.text().catch(() => "") : "";
      if (done && done.status < 400 && text.includes("<CompleteMultipartUploadResult")) return null;
      if (text.includes("NoSuchUpload")) return attempt > 1 ? null : aborted("parts_gone");
      // A 4xx is final (but a timeout or a throttle, as for a part); a 5xx, a dropped connection or a 200 that carries
      // S3's error is tried again.
      if (done && finalRefusal(done.status)) break;
      await sleep(attempt * 1_000);
    }
    return aborted("parts_complete");
  }

  /**
   * A Simulator `.app` as a build of the account's: registered by its
   * contents where it can be (`registerApp`), else handed back through a
   * runner as the build's app. `nearlyDone` is called once either way.
   */
  async function buildApp(
    account: string | null,
    app: CloudPhoneApp,
    nearlyDone?: () => void,
    awake?: CloudPhoneHeld,
    slot?: string,
    runner?: CloudPhoneRunnerRun,
  ): Promise<CloudPhoneBuilt | "phone_builds"> {
    const target = { slot: awake?.slot ?? slot, phoneId: awake?.phoneId };
    const run = async (): Promise<CloudPhoneBuilt | "phone_builds"> => {
      let told = false;
      const once = nearlyDone && ((): void => {
        if (told) return;
        told = true;
        nearlyDone();
      });
      // A registration that fails on the way (a dropped connection, a timeout) is a shortcut missed: the runner takes
      // the app. A switched account, the day's new apps used up, or the command stopped is not: nothing more goes up.
      const registered = await registerApp(account, app, once, target).catch((error: unknown) => {
        if (error instanceof CloudPhoneError && (error.code === "no_account" || error.code === APP_UPLOAD_LIMIT || error.code === "phone_stopped")) throw error;
        ctx.logger?.warn?.("cloud_phone.app_register_failed", { error: error instanceof Error ? error.message : String(error) });
        return null;
      });
      if (registered) return registered;
      await runner?.approve?.();
      const key = await uploadSource(account, await app.pack(), undefined, {}, target);
      if (key === "phone_builds") return key;
      runner?.check?.();
      const raw = await accountCall(account, "build.start", { source_key: key, prebuilt: true }, { timeoutMs: SLOW_CALL_MS, run: runner, ...target });
      if (buildsOnPhone(raw)) return "phone_builds";
      if (raw.status >= 400) throw refusedError(raw);
      return followBuild(account, parseJson(raw), "Installing the app", "app_install", once, runner);
    };
    return awake ? whileAwake(awake, run) : run();
  }

  async function buildLog(account: string | null, job: string): Promise<CloudPhoneBuildLog> {
    const status = await accountJson(account, "build.status", { job });
    const { lines, complete } = await logLines(account, job, BUILD_LOG_ALL_PAGES, null);
    const steps = (Array.isArray(status.steps) ? (status.steps as Array<Record<string, unknown>>) : []).map((step) => ({
      name: typeof step.name === "string" ? step.name : `step ${String(step.index ?? "?")}`,
      status: typeof step.status === "string" ? step.status : null,
      seconds: Number.isFinite(Number(step.duration_ms)) && step.duration_ms != null ? Math.round(Number(step.duration_ms) / 100) / 10 : null,
    }));
    return { status: String(status.status ?? "unknown"), steps, lines, complete };
  }

  /**
   * A signed release with no phone (`build.release` on the server): the
   * packed project goes up as a release's source, then the server's runner
   * archives it, signs it with the account's App Store Connect key (read and
   * held by the server alone) and sends it to App Store Connect. Followed to
   * its end like a build: the build number it carries, or its errors.
   */
  async function releaseOnRunner(account: string | null, input: CloudPhoneReleaseInput): Promise<CloudPhoneReleased> {
    const key = await uploadSource(account, await resolvePackedProject(input.project), undefined, { release: true });
    if (key === "phone_builds") throw new CloudPhoneError("The cloud release couldn't start. Try again.", "build_failed");
    const raw = await accountCall(account, "build.release", {
      ...sourceBuildArgs(key, input),
      ...(input.buildNumber ? { build_number: input.buildNumber } : {}),
      ...(input.team ? { team: input.team } : {}),
      ...(input.bundleId ? { bundle_id: input.bundleId } : {}),
    }, { timeoutMs: SLOW_CALL_MS });
    if (raw.status >= 400) throw refusedError(raw);
    const started = parseJson(raw) ?? {};
    const job = started.build_job_id;
    if (typeof job !== "string") throw new CloudPhoneError("The cloud release didn't start.", "build_failed");
    const buildNumber = typeof started.build_number === "string" ? started.build_number : input.buildNumber ?? "";
    ctx.logger?.info?.("cloud_phone.release_started", { job, buildNumber });
    const ended = await waitForJob(account, job, "The release");
    if (!ended.ok) return { ok: false, job, answer: ended.answer };
    return { ok: true, job, buildNumber, seconds: ended.seconds };
  }

  /**
   * An unsigned ARM64 device `.ipa` built on Revyl's remote macOS runner with
   * ZERO Apple Developer account and ZERO credits spent. Returns
   * the signed artifact download URL from `build.download_url`.
   */
  async function unsignedIpaOnRunner(account: string | null, input: CloudPhoneRunInput): Promise<CloudPhoneUnsignedIpaBuilt> {
    const key = await uploadSource(account, await resolvePackedProject(input.project), undefined, { unsigned_ipa: true });
    if (key === "phone_builds") throw new CloudPhoneError("The cloud unsigned .ipa build couldn't start. Try again.", "build_failed");
    const raw = await accountCall(account, "build.unsigned_ipa", {
      ...sourceBuildArgs(key, input),
    }, { timeoutMs: SLOW_CALL_MS });
    if (raw.status >= 400) throw refusedError(raw);
    const started = parseJson(raw) ?? {};
    const job = started.build_job_id;
    if (typeof job !== "string") throw new CloudPhoneError("The cloud unsigned .ipa build didn't start.", "build_failed");
    ctx.logger?.info?.("cloud_phone.unsigned_ipa_started", { job });
    const ended = await waitForJob(account, job, "Building unsigned .ipa");
    if (!ended.ok) return { ok: false, job, answer: ended.answer };
    const version = typeof ended.status.version_id === "string" ? ended.status.version_id : null;
    if (!version) return { ok: false, job, answer: textAnswer("The unsigned .ipa build finished but produced no downloadable artifact.", true) };
    const dlRaw = await accountCall(account, "build.download_url", { version_id: version }, { timeoutMs: SLOW_CALL_MS });
    if (dlRaw.status >= 400) throw refusedError(dlRaw);
    const dlBody = parseJson(dlRaw) ?? {};
    const downloadUrl = typeof dlBody.download_url === "string" && dlBody.download_url.startsWith("https://") ? dlBody.download_url : null;
    if (!downloadUrl) return { ok: false, job, answer: textAnswer("The unsigned .ipa build finished but returned no download URL.", true) };
    const bundleId = typeof dlBody.bundle_id === "string" ? dlBody.bundle_id : null;
    return { ok: true, job, version, downloadUrl, bundleId, seconds: ended.seconds };
  }

  return { buildOnRunner, buildApp, buildLog, releaseOnRunner, unsignedIpaOnRunner };
}
