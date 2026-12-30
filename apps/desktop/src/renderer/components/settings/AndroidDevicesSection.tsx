import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowCircleUp, ArrowClockwise, Check, Minus, X } from "@phosphor-icons/react";
import type { OpenProjectBinding } from "../../../shared/types";
import type {
  AndroidEmulatorStatus,
  AndroidSdkSetupPart,
  AndroidSdkStatus,
} from "../../../shared/types/androidEmulator";
import { formatAndroidBytes } from "../../../shared/androidFormat";
import { BRAND } from "../../../shared/brand";
import {
  ACCEL_HELP_URL,
  AVD_HOME_LOW_BYTES,
  accelerationRow,
  partSize,
  partValue,
  pickAndroidSdkFolder,
  statusRows,
  type ChecklistRow,
} from "../android/AndroidSetupCard";
import { AndroidLicenseDialog } from "../android/AndroidLicenseDialog";
import { androidSdkTool, describeAndroidError, type AndroidErrorDescription } from "../android/androidDeviceState";
import { androidInstallLine } from "../android/androidSdkFormat";
import { useAndroidSdkSetup } from "../android/useAndroidSdkSetup";
import { isWebClientMode } from "../../lib/webClientMode";
import { Spinner } from "../ui/Spinner";
import { Banner } from "../ui/notice";
import { useSettingsMachineScope } from "./SettingsMachineScope";
import {
  ModernRow,
  ModernRows,
  ModernSection,
  SettingsLead,
  SettingsMore,
  SettingsMoreRow,
  SettingsToggle,
} from "./primitives";
import { SkyWindow } from "./art/SettingsSky";
import { AndroidDevState, type AndroidDevArtState } from "./art/DevToolsArt";
import { AndroidDefaultsSection } from "./devices/DefaultComputerRow";
import { AndroidEmulatorsSection } from "./devices/AndroidEmulatorsSection";

/**
 * Settings › Simulators › Android emulators, for the computer in the title.
 *
 * Top (`SettingsLead` with `AndroidDevState`), Middle (SDK checklist when
 * setting up + Emulators), and More (`SDK components and folders` when the SDK
 * is already ready). Every call carries the picked machine's pin.
 */
export function AndroidDevicesSection() {
  // The web app has no Android tools yet; the default computer needs none.
  return isWebClientMode() ? <div className="ade-settings-stack"><AndroidDefaultsSection /></div> : <AndroidDeviceTools />;
}

function AndroidDeviceTools() {
  const scope = useSettingsMachineScope();
  const pinRef = useRef(scope.pin);
  pinRef.current = scope.pin;
  const pinKey = scope.pin?.key ?? null;
  const api = window.ade?.androidEmulator ?? null;
  const [status, setStatus] = useState<AndroidEmulatorStatus | null>(null);
  const [error, setError] = useState<AndroidErrorDescription | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const readSeq = useRef(0);

  const read = useCallback(async () => {
    if (!api) return;
    const seq = ++readSeq.current;
    setRefreshing(true);
    try {
      const next = await api.getStatus({}, pinRef.current);
      if (seq !== readSeq.current) return;
      setStatus(next);
      setError(null);
    } catch (caught) {
      if (seq === readSeq.current) setError(describeAndroidError(caught));
    } finally {
      if (seq === readSeq.current) setRefreshing(false);
    }
  }, [api]);

  useEffect(() => {
    setStatus(null);
    setError(null);
    void read();
    return () => { readSeq.current += 1; };
  }, [read, pinKey]);

  useEffect(() => {
    if (!api) return;
    return api.onEvent((event) => {
      if (event.type === "android.sdk.changed") void read();
    }, pinRef.current);
  }, [api, pinKey, read]);

  const machineLabel = scope.isThisMachine ? "this computer" : scope.machineName;
  const machineName = scope.isThisMachine ? null : scope.machineName;
  const handleRefresh = useCallback(() => {
    void read();
  }, [read]);

  // Always render AndroidSdkPageBody so `<AndroidEmulatorsSection />` stays mounted
  // across loading → loaded transitions (preserving `#android-emulators` scroll & flash).
  return (
    <AndroidSdkPageBody
      apiAvailable={Boolean(api)}
      status={status}
      statusError={error}
      pin={scope.pin}
      machineLabel={machineLabel}
      machineName={machineName}
      remoteMachine={!scope.isThisMachine}
      refreshing={refreshing}
      onRefresh={handleRefresh}
    />
  );
}

/* ── SDK setup & details ─────────────────────────────────────────────── */

type SetupChecklistRow = ChecklistRow & { outdated?: boolean };

function SdkStatusGlyph({ ok, outdated }: { ok: ChecklistRow["ok"]; outdated?: boolean }) {
  if (ok === "working") {
    return (
      <span className="ade-dev-sdk-icon" data-state="working" aria-label="Installing">
        <Spinner />
      </span>
    );
  }
  if (ok) {
    return (
      <span className="ade-dev-sdk-icon" data-state="ok" aria-label="Found">
        <Check size={13} weight="bold" />
      </span>
    );
  }
  if (ok === null) {
    return (
      <span className="ade-dev-sdk-icon" data-state="unknown" aria-label="Not checked yet">
        <Minus size={13} weight="bold" />
      </span>
    );
  }
  if (outdated) {
    return (
      <span
        className="ade-dev-sdk-icon"
        data-state="outdated"
        aria-label="Update available"
        style={{ color: "var(--kit-warn)" }}
      >
        <ArrowCircleUp size={13} weight="bold" />
      </span>
    );
  }
  return (
    <span className="ade-dev-sdk-icon" data-state="missing" aria-label="Missing">
      <X size={13} weight="bold" />
    </span>
  );
}

function AndroidSdkPageBody({
  apiAvailable,
  status,
  statusError,
  pin,
  machineLabel,
  machineName,
  remoteMachine,
  refreshing,
  onRefresh,
}: {
  apiAvailable: boolean;
  status: AndroidEmulatorStatus | null;
  statusError: AndroidErrorDescription | null;
  pin: OpenProjectBinding | null;
  machineLabel: string;
  machineName: string | null;
  remoteMachine: boolean;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const sdk: AndroidSdkStatus = status?.sdk ?? {
    found: false,
    root: null,
    source: null,
    hostAbi: "arm64-v8a",
    avdHome: null,
    checkedAt: "",
    tools: [],
    acceleration: { usable: true, kind: null, detail: null },
  };
  const setup = useAndroidSdkSetup(pin, "settings");
  const { plan, install } = setup;
  const pinKey = pin?.key ?? null;
  const [reviewing, setReviewing] = useState(false);
  useEffect(() => {
    setReviewing(false);
  }, [pinKey]);
  const running = install.state === "running";

  // Refresh the page status once when a running install finishes, including after a remount.
  const runningJob = useRef<string | null>(null);
  useEffect(() => {
    if (install.state === "running") {
      runningJob.current = install.jobId;
    } else if (install.state === "done" && runningJob.current === install.jobId) {
      runningJob.current = null;
      onRefresh();
    }
  }, [install, onRefresh]);

  const parts = plan?.parts ?? [];
  const required = parts.filter((part) => !part.optional);
  const cli = parts.find((part) => part.id === "android-cli") ?? null;
  const missing = parts.filter((part) => part.missing);
  const requiredMissing = plan ? required.some((part) => part.missing) : !sdk.found;
  const somethingMissing = plan ? missing.length > 0 : true;
  const hostUnsupported = plan !== null && !plan.hostSupported;
  const noSpace = plan !== null && plan.diskBytesFree !== null && plan.diskBytesFree < plan.diskBytesNeeded;
  const avdLow = plan !== null && plan.avdHomeFreeBytes !== null && plan.avdHomeFreeBytes < AVD_HOME_LOW_BYTES;
  const accel = plan?.acceleration ?? sdk.acceleration;
  const accelCheckable = androidSdkTool(sdk, "emulator")?.available === true;
  const accelUsable = !accelCheckable || accel.usable;
  const canInstall = Boolean(plan && plan.hostSupported && !plan.repositoryError && plan.writable && !noSpace && missing.length > 0 && !running);

  // Ready to fold components into More once the required SDK parts and hypervisor are healthy.
  const sdkReady = Boolean(
    sdk.found
    && plan
    && !requiredMissing
    && !hostUnsupported
    && accelUsable
    && !running
    && !setup.error
    && !plan.repositoryError
    && plan.writable
    && !noSpace
    && install.state !== "failed",
  );
  // Keep a found SDK folded under More while its setup plan is still loading so ready machines never flash and jump.
  const checkingReadySdk = Boolean(
    sdk.found
    && !plan
    && setup.loading
    && !setup.error
    && accelUsable
    && !running
    && install.state !== "failed",
  );
  const foldSdkIntoMore = sdkReady || checkingReadySdk;

  const queue = running ? parts.filter((part) => part.missing) : [];
  const partOk = (part: AndroidSdkSetupPart): ChecklistRow["ok"] => {
    if (install.state !== "running" || !part.missing) return !part.missing;
    const at = queue.findIndex((entry) => entry.id === part.id);
    return at < install.partIndex ? true : at === install.partIndex ? "working" : false;
  };

  const rows: SetupChecklistRow[] = [
    accelerationRow(sdk, plan),
    {
      id: "sdk",
      label: "Android SDK",
      ok: sdk.found,
      value: sdk.found ? sdk.root ?? "found" : "not found",
      detail: null,
    },
    ...(plan && !plan.repositoryError
      ? required.map((part) => {
          const ok = partOk(part);
          return {
            id: part.id,
            label: part.label,
            ok,
            outdated: ok === false && Boolean(part.installedVersion),
            value: partValue(part),
            size: ok === true ? null : partSize(part),
            detail: null,
          };
        })
      : statusRows(sdk)),
  ];

  const changeInstallFolder = async () => {
    const folder = await pickAndroidSdkFolder({
      purpose: "install",
      current: plan?.sdkRoot ?? "",
      remoteMachine,
      machineName,
    });
    if (folder) setup.setChosenRoot(folder);
  };

  const pickOwnSdk = async () => {
    const folder = await pickAndroidSdkFolder({
      purpose: "existing",
      current: sdk.root ?? "",
      remoteMachine,
      machineName,
    });
    if (!folder) return;
    if (await setup.useExistingSdk(folder)) onRefresh();
  };

  const artState: AndroidDevArtState = hostUnsupported || install.state === "failed" || Boolean(setup.actionError)
    ? "crit"
    : running || !sdk.found || requiredMissing || !accelUsable || Boolean(setup.error) || Boolean(plan?.repositoryError) || (plan !== null && !plan.writable) || noSpace || avdLow
      ? "warn"
      : !plan && setup.loading
        ? "loading"
        : "ready";

  const leadFact = running
    ? "Installing Android SDK…"
    : hostUnsupported
      ? "Android emulator isn't supported here"
      : sdk.found && plan && !requiredMissing
        ? !accelUsable
          ? "Emulator acceleration is off"
          : "Android SDK is ready"
        : !plan && setup.loading
          ? "Checking Android SDK…"
          : (setup.error || plan?.repositoryError)
            ? "Couldn't check Android SDK"
            : "Android SDK needs setup";

  const installLine = running ? androidInstallLine(install) : null;
  const freeBytes = plan?.avdHomeFreeBytes ?? plan?.diskBytesFree ?? null;
  const sdkFolder = sdk.root ?? plan?.sdkRoot ?? null;

  const leadSub = running && installLine
    ? installLine.text
    : hostUnsupported && plan
      ? plan.unsupportedReason
      : sdk.found && plan && !requiredMissing
        ? [
            sdkFolder,
            freeBytes !== null ? `${formatAndroidBytes(freeBytes)} free` : null,
            !accelUsable ? (accel.kind ? `${accel.kind} off` : "Acceleration off") : null,
          ].filter(Boolean).join(" · ")
        : plan && !plan.repositoryError
          ? [
              `Needs ${formatAndroidBytes(plan.diskBytesNeeded)}`,
              plan.diskBytesFree !== null ? `${formatAndroidBytes(plan.diskBytesFree)} free` : null,
              plan.sdkRoot,
            ].filter(Boolean).join(" · ")
          : `On ${machineLabel} · ${BRAND.NAME} installs from Google's SDK repository.`;

  const showLeadInstall = plan?.hostSupported !== false && (requiredMissing || (somethingMissing && setup.includeAndroidCli));

  const checklistContent = (
    <div className="ade-dev-more-stack">
      <ModernRows>
        {rows.map((row) => (
          <div
            key={row.id}
            data-android-setup-row={row.id}
            data-android-setup-ok={row.ok === null ? "unknown" : row.ok === "working" ? "working" : row.ok ? "true" : "false"}
            className="ade-ap-rowcard"
            style={{ alignItems: "flex-start", gap: 10 }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", height: 20, flex: "none" }}>
              <SdkStatusGlyph ok={row.ok} outdated={row.outdated} />
            </span>
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "baseline",
                justifyContent: "space-between",
                gap: "4px 16px",
                flex: "1 1 0%",
                minWidth: 0,
              }}
            >
              <div style={{ minWidth: 0, flex: "0 1 auto" }}>
                <div className="ade-ap-rowtitle" style={{ lineHeight: "20px" }}>{row.label}</div>
                {row.detail ? <div className="ade-ap-rowhint">{row.detail}</div> : null}
              </div>
              <div className="ade-ap-rowcontrol" style={{ minWidth: 0, maxWidth: "100%", flex: "0 1 auto" }}>
                <span className="ade-dev-sdk-meta" style={{ justifyContent: "flex-start", lineHeight: "20px" }}>
                  <span className="ade-dev-sdk-value" data-emphasis={row.ok === false || row.ok === "working" ? "true" : undefined} title={row.value}>
                    {row.value}
                  </span>
                  {row.size ? <span className="ade-dev-sdk-size">{row.size}</span> : null}
                  {row.id === "acceleration" && row.ok === false ? (
                    <a href={ACCEL_HELP_URL} target="_blank" rel="noreferrer" className="ade-dev-sdk-link">
                      How to fix
                    </a>
                  ) : null}
                  {row.id === "sdk" && !running ? (
                    <button
                      type="button"
                      className="ade-modern-btn"
                      data-size="sm"
                      onClick={() => void pickOwnSdk()}
                      data-android-setup-use-mine=""
                    >
                      {sdk.found && plan && !requiredMissing ? "Use another…" : "Use mine…"}
                    </button>
                  ) : null}
                </span>
              </div>
            </div>
          </div>
        ))}
        {cli ? (
          <div data-android-setup-row="android-cli" className="ade-ap-rowcard" style={{ alignItems: "flex-start", gap: 10 }}>
            <span style={{ display: "inline-flex", alignItems: "center", height: 20, flex: "none" }}>
              {cli.installedVersion ? (
                <SdkStatusGlyph ok={true} />
              ) : (
                <SdkStatusGlyph ok={null} />
              )}
            </span>
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "6px 16px",
                flex: "1 1 0%",
                minWidth: 0,
              }}
            >
              <div style={{ minWidth: 0, flex: "1 1 180px" }}>
                <div className="ade-ap-rowtitle" style={{ lineHeight: "20px" }}>Android CLI</div>
                {!cli.installedVersion && cli.detail ? (
                  <div className="ade-ap-rowhint">
                    {cli.detail}
                    {cli.downloadBytes > 0 ? ` · ${formatAndroidBytes(cli.downloadBytes)}` : ""}
                  </div>
                ) : null}
              </div>
              <div className="ade-ap-rowcontrol" style={{ display: "flex", alignItems: "center", gap: 8, flex: "none" }}>
                {cli.installedVersion ? (
                  <span className="ade-dev-sdk-meta" style={{ justifyContent: "flex-start", lineHeight: "20px" }}>
                    <span className="ade-dev-sdk-value">{cli.installedVersion}</span>
                  </span>
                ) : (
                  <>
                    {sdkReady && setup.includeAndroidCli && canInstall ? (
                      <button
                        type="button"
                        className="ade-modern-btn"
                        data-size="sm"
                        data-tone="primary"
                        disabled={setup.starting}
                        onClick={() => setReviewing(true)}
                      >
                        Install CLI
                      </button>
                    ) : null}
                    <SettingsToggle
                      label="Also install the Android CLI"
                      checked={setup.includeAndroidCli}
                      disabled={running || cli.downloadBytes === 0}
                      onChange={setup.setIncludeAndroidCli}
                    />
                  </>
                )}
              </div>
            </div>
          </div>
        ) : null}
      </ModernRows>

      {plan && plan.hostSupported ? (
        <ModernRows>
          <ModernRow
            title="Install folder"
            hint={(
              <span className="ade-dev-sdk-folder-hint">
                <span className="ade-dev-sdk-folder-path">{plan.sdkRoot}</span>
                {!plan.repositoryError && somethingMissing ? (
                  <span className="ade-dev-sdk-folder-space" data-warn={noSpace ? "true" : undefined}>
                    Needs {formatAndroidBytes(plan.diskBytesNeeded)}
                    {plan.diskBytesFree !== null ? ` · ${formatAndroidBytes(plan.diskBytesFree)} free` : ""}
                  </span>
                ) : plan.diskBytesFree !== null ? (
                  <span className="ade-dev-sdk-folder-space">{formatAndroidBytes(plan.diskBytesFree)} free</span>
                ) : null}
              </span>
            )}
            control={somethingMissing ? (
              <button
                type="button"
                className="ade-modern-btn"
                data-size="sm"
                disabled={running}
                onClick={() => void changeInstallFolder()}
                data-android-setup-folder=""
              >
                Change…
              </button>
            ) : undefined}
          />
          {plan.avdHome ? (
            <ModernRow
              title="Emulator folder"
              hint={(
                <span className="ade-dev-sdk-folder-hint">
                  <span className="ade-dev-sdk-folder-path">{plan.avdHome}</span>
                  <span className="ade-dev-sdk-folder-space" data-warn={avdLow ? "true" : undefined}>
                    {plan.avdHomeFreeBytes !== null ? `${formatAndroidBytes(plan.avdHomeFreeBytes)} free` : "Free space unknown"}
                    {avdLow ? " · each device needs about 8 GB" : ""}
                  </span>
                </span>
              )}
            />
          ) : null}
        </ModernRows>
      ) : null}
    </div>
  );

  const moreSummary = [
    sdkFolder,
    freeBytes !== null ? `${formatAndroidBytes(freeBytes)} free` : null,
  ].filter(Boolean).join(" · ");

  const checkAgainButton = (
    <button
      type="button"
      className="ade-modern-btn"
      data-variant="ghost"
      disabled={refreshing || setup.loading}
      onClick={() => {
        onRefresh();
        setup.refresh();
      }}
      data-android-setup-refresh=""
    >
      <ArrowClockwise size={13} className={refreshing || setup.loading ? "animate-spin" : undefined} />
      Check again
    </button>
  );

  return (
    <div className="ade-settings-stack" data-android-setup-card="">
      {!apiAvailable ? (
        <div id="android-sdk" data-settings-anchor="android-sdk" className="ade-dev-lead-wrap">
          <SettingsLead
            tone="green"
            window={<SkyWindow at="72% 48%"><AndroidDevState state="crit" /></SkyWindow>}
            fact="Android SDK isn't available here"
            sub="Android devices are not available in this window."
          />
        </div>
      ) : statusError && !status ? (
        <div id="android-sdk" data-settings-anchor="android-sdk" className="ade-dev-lead-wrap">
          <SettingsLead
            tone="green"
            window={<SkyWindow at="72% 48%"><AndroidDevState state="crit" /></SkyWindow>}
            fact="Could not read the Android SDK"
            sub={statusError.sentence}
            action={(
              <>
                <button type="button" className="ade-modern-btn" onClick={onRefresh}>
                  Retry
                </button>
                <button
                  type="button"
                  className="ade-modern-btn"
                  data-variant="ghost"
                  onClick={() => void pickOwnSdk()}
                  data-android-setup-use-mine=""
                >
                  Use mine…
                </button>
              </>
            )}
          />
        </div>
      ) : !status ? (
        <div id="android-sdk" data-settings-anchor="android-sdk" className="ade-dev-lead-wrap">
          <SettingsLead
            tone="green"
            window={<SkyWindow at="72% 48%"><AndroidDevState state="loading" /></SkyWindow>}
            fact="Checking Android SDK…"
            sub={`Reading SDK tools on ${machineLabel}…`}
          />
        </div>
      ) : (
      <div id="android-sdk" data-settings-anchor="android-sdk" className="ade-dev-lead-wrap">
        <SettingsLead
          tone="green"
          window={<SkyWindow at="72% 48%"><AndroidDevState state={artState} /></SkyWindow>}
          fact={leadFact}
          sub={leadSub}
          action={running ? (
            <button
              type="button"
              className="ade-modern-btn"
              data-variant="ghost"
              disabled={install.cancelling}
              onClick={setup.cancelInstall}
              data-android-setup-cancel=""
            >
              {install.cancelling ? "Stopping…" : "Stop"}
            </button>
          ) : showLeadInstall ? (
            <button
              type="button"
              className="ade-modern-btn"
              data-tone="primary"
              disabled={!canInstall || setup.starting}
              onClick={() => setReviewing(true)}
              data-android-setup-install=""
            >
              Review licences & install
            </button>
          ) : checkAgainButton}
        >
          {running && installLine ? (
            <div className="ade-dev-sdk-progress" data-android-setup-progress="" aria-live="polite">
              <div
                className="kit-meter"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(installLine.fraction * 100)}
                aria-label="Install progress"
              >
                <span style={{ width: `${Math.max(2, installLine.fraction * 100)}%` }} />
              </div>
              <span className="ade-dev-sdk-progress-meta">
                {formatAndroidBytes(install.overallDone)} of {formatAndroidBytes(install.overallTotal)}
              </span>
            </div>
          ) : null}
          {avdLow && plan?.avdHomeFreeBytes != null ? (
            <div className="ade-dev-sdk-warn">
              Low space for devices ({formatAndroidBytes(plan.avdHomeFreeBytes)} free) — each device needs about 8 GB.
            </div>
          ) : null}
        </SettingsLead>

        {statusError ? (
          <Banner
            layout="inline"
            model={{
              id: "android-sdk-status-error",
              tone: "warning",
              title: "Could not refresh the Android SDK",
              detail: statusError.sentence,
              error: statusError.detail ?? undefined,
              actions: [{ label: "Retry", onClick: onRefresh }],
            }}
          />
        ) : null}
        {setup.error ? (
          <Banner
            layout="inline"
            model={{
              id: "android-setup-plan-error",
              tone: "warning",
              title: "Could not read what to install",
              detail: setup.error.sentence,
              error: setup.error.detail ?? undefined,
              actions: [{ label: "Retry", onClick: setup.refresh }],
            }}
          />
        ) : null}
        {plan?.repositoryError ? (
          <Banner
            layout="inline"
            model={{
              id: "android-setup-repository",
              tone: "warning",
              title: "Google's SDK repository is not reachable",
              detail: "Check the internet connection, then retry. You can also use an SDK you already have.",
              error: plan.repositoryError,
              actions: [{ label: "Retry", onClick: setup.refresh }],
            }}
          />
        ) : null}
        {plan && !plan.writable ? (
          <Banner
            layout="inline"
            model={{
              id: "android-setup-not-writable",
              tone: "warning",
              title: `${BRAND.NAME} cannot write to that folder`,
              detail: plan.writableDetail ?? "Pick another install folder.",
              report: false,
              actions: [{ label: "Change folder", onClick: () => void changeInstallFolder() }],
            }}
          />
        ) : null}
        {noSpace && plan ? (
          <Banner
            layout="inline"
            model={{
              id: "android-setup-no-space",
              tone: "warning",
              title: "Not enough free space",
              detail: `The install needs about ${formatAndroidBytes(plan.diskBytesNeeded)}. Free some space or pick a folder on another drive.`,
              report: false,
              actions: [{ label: "Change folder", onClick: () => void changeInstallFolder() }],
            }}
          />
        ) : null}
        {setup.actionError ? (
          <Banner
            layout="inline"
            model={{
              id: "android-setup-action",
              tone: "error",
              title: setup.actionError.sentence,
              error: setup.actionError.detail ?? undefined,
              report: setup.actionError.code === "ANDROID_SDK_PATH_INVALID" ? false : undefined,
              dismiss: { onDismiss: setup.clearActionError },
            }}
          />
        ) : null}
        {install.state === "failed" ? (
          <Banner
            layout="inline"
            model={{
              id: `android-setup-failed-${install.jobId}`,
              tone: "error",
              title: "The install stopped with an error",
              detail: install.error.message,
              report: { surface: "android-sdk-install", code: install.error.code, technicalDetail: install.error.message },
              actions: canInstall ? [{ label: "Try again", onClick: () => setReviewing(true) }] : [],
            }}
          />
        ) : null}
        {install.state === "cancelled" ? (
          <div className="ade-modern-note">
            <div className="ade-modern-note-body">
              Install stopped. The finished parts stay, and the next install continues the download.
            </div>
          </div>
        ) : null}
      </div>
      )}

      {status && !foldSdkIntoMore ? (
        <ModernSection group="Android devices" title="What the emulator needs" actions={showLeadInstall && !running ? checkAgainButton : undefined}>
          {checklistContent}
        </ModernSection>
      ) : null}

      <AndroidDefaultsSection />
      <AndroidEmulatorsSection />

      {status && foldSdkIntoMore ? (
        <SettingsMore>
          <SettingsMoreRow
            title="SDK components and folders"
            value={checkingReadySdk ? "Checking…" : moreSummary || undefined}
          >
            {checkingReadySdk ? (
              <ModernRows>
                <ModernRow
                  title="Android SDK"
                  hint={`Checking SDK components on ${machineLabel}…`}
                  control={!running ? (
                    <button
                      type="button"
                      className="ade-modern-btn"
                      data-size="sm"
                      onClick={() => void pickOwnSdk()}
                      data-android-setup-use-mine=""
                    >
                      {sdk.found ? "Use another…" : "Use mine…"}
                    </button>
                  ) : undefined}
                />
              </ModernRows>
            ) : checklistContent}
            {showLeadInstall && !running ? (
              <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 10 }}>
                {checkAgainButton}
              </div>
            ) : null}
          </SettingsMoreRow>
        </SettingsMore>
      ) : null}

      {status && reviewing && plan ? (
        <AndroidLicenseDialog
          licenses={plan.licenses}
          parts={plan.parts}
          downloadBytes={plan.downloadBytes}
          sdkRoot={plan.sdkRoot}
          machineName={machineName}
          starting={setup.starting}
          onCancel={() => setReviewing(false)}
          onAccept={(ids) => {
            // Close either way: a refusal shows on the card, not under the dialog.
            void setup.startInstall(ids).then(() => setReviewing(false));
          }}
        />
      ) : null}
    </div>
  );
}
