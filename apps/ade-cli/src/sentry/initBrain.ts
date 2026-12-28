/**
 * Sentry in the brain (`ade serve`), whether the desktop app started it or it
 * runs as a background service or on a remote machine.
 *
 * The brain outlives the desktop window and hosts every chat, terminal and
 * sync connection, so it reports on its own (project `ade-brain`) rather than
 * through the app. Uncaught exceptions and unhandled rejections are captured
 * by the SDK; ADE's logger mirrors its warnings and errors through
 * `logBridge`; the action endpoint and the provider paths add their own
 * reports. Off in source checkouts and tests (see `shared/sentry/config.ts`).
 */
import * as Sentry from "@sentry/node";
import { resolveReleaseChannel } from "../../../desktop/src/shared/packageChannel";
import { connectSentry, setSentryMachineIdResolver } from "../../../desktop/src/shared/sentry/capture";
import { loadMachineTelemetryId, peekMachineTelemetryId } from "../../../desktop/src/main/services/analytics/machineTelemetryId";
import { resolveMachineAdeDir } from "../services/projects/machineLayout";
import {
  resolveSentryDsn,
  resolveSentryEnvironment,
  SENTRY_DATA_COLLECTION,
  sentryDist,
  sentryReleaseName,
  shouldEnableSentry,
} from "../../../desktop/src/shared/sentry/config";
import { createSentryEventHooks } from "../../../desktop/src/shared/sentry/eventFilter";
import { brainReportsAsRelease } from "./brainBuild";
import {
  sentryMachineContext,
  sentryProcessTags,
  startNodeSentryDiagnostics,
} from "../../../desktop/src/main/sentry/machineContext";
import { hasPriorTelemetryOptOut } from "../../../desktop/src/main/sentry/priorOptOut";
import { registerBrainServiceSentryDiagnostics } from "./brainServiceDiagnostics";

declare const __ADE_VERSION__: string | undefined;

function currentModulePath(): string {
  return typeof __filename === "string" ? __filename : process.argv[1] ?? "";
}

let started = false;

/**
 * Local variables can hold anything; MCP tool traffic is auto-instrumented by
 * `@sentry/node` 11.25+ on Node >=24.13 via runtime hooks and must never be captured.
 */
const EXCLUDED_INTEGRATIONS = /^(?:LocalVariables|McpServer)/;

const BRAIN_SENTRY_DATA_COLLECTION = {
  ...SENTRY_DATA_COLLECTION,
  mcp: { inputs: false, outputs: false },
} as const;

export function buildBrainSentryInitOptions(args: {
  env: NodeJS.ProcessEnv;
  packaged: boolean;
  version: string | null;
}): Sentry.NodeOptions {
  const hooks = createSentryEventHooks();
  return {
    dsn: resolveSentryDsn("brain", args.env),
    release: sentryReleaseName(args.version),
    environment: resolveSentryEnvironment({ env: args.env, packaged: args.packaged, version: args.version }),
    dist: sentryDist(process.platform, process.arch),
    // The shared rate, and no trace while the update gate blocks this build.
    tracesSampler: hooks.tracesSampler,
    // Never add trace headers to provider, GitHub or other third-party requests.
    tracePropagationTargets: [],
    sendClientReports: true,
    // The machine's name ("Ana's MacBook Pro") is personal; the user is the
    // pseudonymous id and nothing else.
    includeServerName: false,
    dataCollection: BRAIN_SENTRY_DATA_COLLECTION,
    integrations: (defaults) => defaults.filter((integration) => !EXCLUDED_INTEGRATIONS.test(integration.name)),
    beforeSend: hooks.beforeSend,
    beforeBreadcrumb: hooks.beforeBreadcrumb,
    beforeSendSpan: hooks.beforeSendSpan,
    beforeSendLog: hooks.beforeSendLog,
  };
}

export function initBrainSentry(args: { mode: "serve" | "service" }): boolean {
  if (started) return true;
  // A dev brain, a source checkout and a bundle no release workflow built are
  // all development (`brainBuild.ts`), whatever ADE_RUNTIME_PACKAGED says.
  const packaged = brainReportsAsRelease(process.env, currentModulePath());
  if (!shouldEnableSentry({ env: process.env, packaged, priorOptOut: hasPriorTelemetryOptOut() })) return false;
  started = true;
  const version = typeof __ADE_VERSION__ === "string" ? __ADE_VERSION__ : null;
  const releaseChannel = resolveReleaseChannel({ env: process.env, packaged, version });
  Sentry.init(buildBrainSentryInitOptions({ env: process.env, packaged, version }));
  connectSentry(Sentry, { packaged });
  // `machine_id` (`machineTelemetryId.ts`), once the start-up probe answers.
  const adeDir = resolveMachineAdeDir(process.env);
  setSentryMachineIdResolver(() => peekMachineTelemetryId(adeDir));
  void loadMachineTelemetryId(adeDir);
  // `__ADE_VERSION__` is the effective version (a Brain layer's own build);
  // the permanent stub knows the shell it runs in.
  const brainBoot = (globalThis as { __daexBrainBoot?: { shellVersion?: string; layerId?: string | null } }).__daexBrainBoot;
  Sentry.setTags({
    ...sentryProcessTags({ processName: "brain", surface: "brain", releaseChannel }),
    shell_version: brainBoot?.shellVersion ?? version ?? "unknown",
    layer_applied: String(Boolean(brainBoot?.layerId)),
    "brain.mode": args.mode,
    "brain.host": process.env.ELECTRON_RUN_AS_NODE === "1" ? "electron" : "node",
  });
  Sentry.setContext("machine", { ...sentryMachineContext(), nodeVersion: process.version });
  startNodeSentryDiagnostics();
  registerBrainServiceSentryDiagnostics();
  return true;
}
