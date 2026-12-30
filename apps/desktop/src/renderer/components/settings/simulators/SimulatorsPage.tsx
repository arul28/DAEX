import { useEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { CaretRight } from "@phosphor-icons/react";
import {
  APPLE_RECORDINGS_WARN_GIB_MAX,
  APPLE_RECORDINGS_WARN_GIB_MIN,
  GIB,
  warnBytesFromGib,
  warnGibFromBytes,
} from "../../../../shared/appleDeviceSettings";
import {
  ANDROID_RECORDINGS_WARN_GIB_MAX,
  ANDROID_RECORDINGS_WARN_GIB_MIN,
  DEFAULT_ANDROID_MACHINE_PREFERENCES,
} from "../../../../shared/types/androidEmulator";
import { BRAND } from "../../../../shared/brand";
import { THIS_MACHINE_ID } from "../../../../shared/machineIdentity";
import { formatBytes } from "../../../lib/format";
import { isWebClientMode } from "../../../lib/webClientMode";
import { publicAssetUrl } from "../../../lib/publicAssetUrl";
import { useAppStore } from "../../../state/appStore";
import { useAndroidMachinePreferences } from "../../android/useAndroidMachinePreferences";
import { Banner } from "../../ui/notice";
import { readAppleRecordingsTotalBytes } from "../appleRecordingsFootprint";
import { useSettingsMachines } from "../machines/settingsMachinesContext";
import { ModernRow, SettingsMore, SettingsNumber, SettingsSelect, SettingsToggle } from "../primitives";
import { useSettingsProjectPin } from "../ProjectCopyScope";
import { useSettingsMachineScope } from "../SettingsMachineScope";
import { isSettingAvailable, SETTINGS_ENTRIES } from "../settingsManifest";
import { SharedSettingsButton } from "../where/SharedSettingsButton";
import "./simulators.css";

/**
 * Settings › Simulators: one table with a column for each phone, and over each
 * column the phone itself, which shows what the switches do and takes a click.
 *
 * The two kinds keep their values in different places. The iPhone ones are
 * this computer's (`appleDevice` in the app store). The Android ones belong to
 * the computer that runs the emulator (`useAndroidMachinePreferences`), except
 * how the phone is drawn, which is this window's.
 */

type DeviceValues = {
  body: boolean;
  taps: boolean;
  typed: boolean;
  record: boolean;
  bitrateKbps: number;
};

const QUALITY = [
  { kbps: 800, label: "Light" },
  { kbps: 2500, label: "Balanced" },
  { kbps: 8000, label: "Sharp" },
  { kbps: 12000, label: "Max" },
] as const;

/** Android's warning size as the whole GiB its field takes. */
const androidWarnGib = (bytes: number) =>
  Math.max(ANDROID_RECORDINGS_WARN_GIB_MIN, Math.min(ANDROID_RECORDINGS_WARN_GIB_MAX, Math.round(bytes / GIB)));

function useAppleRecordingsBytes(): number | null {
  const storeProjectRoot = useAppStore((s) => s.project?.rootPath ?? null);
  const pin = useSettingsProjectPin();
  const projectRoot = pin?.rootPath?.trim() || storeProjectRoot;
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  const [bytes, setBytes] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    setBytes(null);
    if (!projectRoot || !pinKey) return;
    void readAppleRecordingsTotalBytes(projectRoot, pinRef.current)
      .then((total) => { if (!cancelled) setBytes(total); }, () => undefined);
    return () => { cancelled = true; };
  }, [projectRoot, pinKey]);
  return bytes;
}

/** One of the two phones. Click it to see a tap and typed text as a recording shows them. */
function TryPhone({ kind, values }: { kind: "iphone" | "android"; values: DeviceValues }) {
  const [tap, setTap] = useState({ x: 50, y: 43, n: 0 });
  const onClick = (event: MouseEvent<HTMLButtonElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    // A key press has no position: the tap stays on the button.
    if (event.clientX === 0 && event.clientY === 0) setTap((last) => ({ ...last, n: last.n + 1 }));
    else setTap((last) => ({
      x: Math.min(88, Math.max(12, ((event.clientX - box.left) / box.width) * 100)),
      y: Math.min(94, Math.max(6, ((event.clientY - box.top) / box.height) * 100)),
      n: last.n + 1,
    }));
  };
  const name = kind === "iphone" ? "iPhone" : "Android phone";
  return (
    <button
      type="button"
      className="ade-sim-phone"
      data-kind={kind}
      data-body={values.body}
      aria-label={`Try a tap on the ${name}`}
      title="Click to try a tap"
      onClick={onClick}
    >
      <span
        className="ade-sim-screen"
        style={{ "--soft": values.bitrateKbps < 2000 ? "1px" : values.bitrateKbps < 6000 ? "0.45px" : "0px" } as CSSProperties}
      >
        <span className="ade-sim-camera" />
        <span className="ade-sim-app">
          <i style={{ width: "58%" }} />
          <span className="ade-sim-field">oat milk</span>
          <span className="ade-sim-cta">Add to cart</span>
          <i style={{ width: "76%" }} />
          <i style={{ width: "48%" }} />
          <span className="ade-sim-tile" />
        </span>
        {values.typed ? <span key={`k${tap.n}`} className="ade-sim-typed">oat milk</span> : null}
        {values.taps ? <span key={`t${tap.n}`} className="ade-sim-tap" style={{ left: `${tap.x}%`, top: `${tap.y}%` }} /> : null}
        {values.record ? <span className="ade-sim-rec" title="Records when an agent drives" /> : null}
      </span>
    </button>
  );
}

function QualitySelect({ label, value, disabled, onChange }: { label: string; value: number; disabled?: boolean; onChange: (kbps: number) => void }) {
  const known = QUALITY.some((entry) => entry.kbps === value);
  const options = [
    ...QUALITY.map((entry) => ({ value: String(entry.kbps), label: entry.label })),
    // Set by an agent or an older version, to a number that is not one of the four.
    ...(known ? [] : [{ value: String(value), label: `${value.toLocaleString()} kbit/s` }]),
  ];
  return (
    <SettingsSelect
      ariaLabel={label}
      value={String(value)}
      disabled={disabled}
      options={options}
      onChange={(next) => onChange(Number(next))}
      style={{ minWidth: 0, width: 112 }}
    />
  );
}

/** One line of the table: what it does, then the iPhone control and the Android control. */
function Line({ title, hint, iphone, android }: { title: string; hint?: ReactNode; iphone: Cell; android: Cell }) {
  return (
    <div className="ade-sim-line" role="row">
      <div className="ade-sim-words" role="rowheader">
        <div className="ade-ap-rowtitle">{title}</div>
        {hint ? <div className="ade-ap-rowhint">{hint}</div> : null}
      </div>
      {[iphone, android].map((cell) => (
        <div key={cell.anchor} role="cell" className="ade-sim-cell" id={cell.anchor} data-settings-anchor={cell.anchor}>
          {cell.control}
          {cell.note ? <span className="ade-sim-note">{cell.note}</span> : null}
        </div>
      ))}
    </div>
  );
}

type Cell = { anchor: string; control: ReactNode; note?: ReactNode };

export function SimulatorsPage() {
  const scope = useSettingsMachineScope();
  const { openMachine, openTab } = useSettingsMachines();
  const here = scope.isThisMachine;
  const web = isWebClientMode();

  const apple = useAppStore((s) => s.appleDevice);
  const setApple = useAppStore((s) => s.setAppleDevicePreferences);
  const appleBytes = useAppleRecordingsBytes();

  const androidLook = useAppStore((s) => s.androidDevice);
  const setAndroidLook = useAppStore((s) => s.setAndroidDevicePreferences);
  const machine = useAndroidMachinePreferences(scope.pin, { machineName: here ? null : scope.machineName });
  const android = machine.preferences ?? DEFAULT_ANDROID_MACHINE_PREFERENCES;
  // Nothing to write to until the computer answered with its own values.
  const androidOff = machine.preferences == null;

  const openPage = (tab: "apple" | "android") => () => (here ? openTab(tab) : openMachine(scope.machineId, tab));
  const showsAndroidTools = SETTINGS_ENTRIES.some((entry) => entry.tab === "android" && isSettingAvailable(entry));
  const used = (bytes: number | null) => (bytes == null ? null : `${formatBytes(bytes)} used`);

  return (
    <div className="ade-settings-stack">
      {machine.unsupported ? (
        <Banner
          layout="inline"
          model={{
            id: "android-machine-preferences-unsupported",
            tone: "info",
            title: "The Android column is not available in this window",
            detail: `Open Settings in the ${BRAND.NAME} desktop app to change it.`,
          }}
        />
      ) : machine.error && !machine.preferences ? (
        <Banner
          layout="inline"
          model={{
            id: "android-machine-preferences-error",
            tone: "warning",
            title: `Could not read the Android settings of ${here ? "this computer" : scope.machineName}`,
            detail: machine.error.sentence,
            error: machine.error.detail ?? undefined,
            actions: [{ label: "Retry", onClick: machine.refresh }],
          }}
        />
      ) : null}

      <div className="ade-sim-table" role="table" aria-label="Simulator settings">
        {/* In the table's own columns, so each phone stands over its switches. */}
        <div className="ade-sim-line ade-sim-show" role="presentation" style={{ backgroundImage: `url("${publicAssetUrl("scenes/1920/twilight-sky.webp")}")` }}>
          <div className="ade-sim-words">
            <div className="ade-sim-fact">What a recording shows</div>
            <div className="ade-sim-try">Click a phone to try it. The live view stays clean: rings and typed text are only in saved recordings.</div>
          </div>
          <div className="ade-sim-cell">
            <TryPhone
              kind="iphone"
              values={{ body: apple.realisticBody, taps: apple.recordingTapRings, typed: apple.recordingKeyBadges, record: apple.autoRecordAgentInput, bitrateKbps: apple.remoteBitrateKbpsCap }}
            />
          </div>
          <div className="ade-sim-cell">
            <TryPhone
              kind="android"
              values={{ body: androidLook.realisticBody, taps: android.tapRings, typed: android.keyBadges, record: android.autoRecordAgentInput, bitrateKbps: android.remoteBitrateKbpsCap }}
            />
          </div>
        </div>
        <div className="ade-sim-line ade-sim-head" role="row">
          <span className="ade-sim-words" role="columnheader">Recordings</span>
          <span className="ade-sim-cell" role="columnheader">iPhone</span>
          <span className="ade-sim-cell" role="columnheader">Android</span>
        </div>

        <Line
          title="Show taps"
          hint="A ring where each tap goes."
          iphone={{ anchor: "apple-tap-rings", control: <SettingsToggle label="Show taps, iPhone" checked={apple.recordingTapRings} disabled={!here} onChange={(recordingTapRings) => setApple({ recordingTapRings })} /> }}
          android={{ anchor: "android-tap-rings", control: <SettingsToggle label="Show taps, Android" checked={android.tapRings} disabled={androidOff} onChange={(tapRings) => machine.update({ tapRings })} /> }}
        />
        <Line
          title="Show typed text"
          hint="Never for password fields."
          iphone={{ anchor: "apple-typed-badges", control: <SettingsToggle label="Show typed text, iPhone" checked={apple.recordingKeyBadges} disabled={!here} onChange={(recordingKeyBadges) => setApple({ recordingKeyBadges })} /> }}
          android={{ anchor: "android-typed-badges", control: <SettingsToggle label="Show typed text, Android" checked={android.keyBadges} disabled={androidOff} onChange={(keyBadges) => machine.update({ keyBadges })} /> }}
        />
        <Line
          title="Record when an agent drives"
          hint="The recording becomes proof when it stops. Your own taps never start one."
          iphone={{ anchor: "apple-auto-record", control: <SettingsToggle label="Record when an agent drives, iPhone" checked={apple.autoRecordAgentInput} disabled={!here} onChange={(autoRecordAgentInput) => setApple({ autoRecordAgentInput })} /> }}
          android={{ anchor: "android-auto-record", control: <SettingsToggle label="Record when an agent drives, Android" checked={android.autoRecordAgentInput} disabled={androidOff} onChange={(autoRecordAgentInput) => machine.update({ autoRecordAgentInput })} /> }}
        />
        <Line
          title="Draw the phone around the screen"
          hint={here ? "In this window." : `In this window, also for ${scope.machineName}.`}
          iphone={{ anchor: "apple-realistic-body", control: <SettingsToggle label="Draw the phone, iPhone" checked={apple.realisticBody} onChange={(realisticBody) => setApple({ realisticBody })} /> }}
          android={{ anchor: "android-realistic-body", control: <SettingsToggle label="Draw the phone, Android" checked={androidLook.realisticBody} onChange={(realisticBody) => setAndroidLook({ realisticBody })} /> }}
        />
        <Line
          title="Picture quality from another device"
          hint="For the web, your phone and other computers. Light uses the least data."
          iphone={{ anchor: "apple-remote-bitrate", control: <QualitySelect label="Picture quality, iPhone" value={apple.remoteBitrateKbpsCap} disabled={!here} onChange={(remoteBitrateKbpsCap) => setApple({ remoteBitrateKbpsCap })} /> }}
          android={{ anchor: "android-remote-bitrate", control: <QualitySelect label="Picture quality, Android" value={android.remoteBitrateKbpsCap} disabled={androidOff} onChange={(remoteBitrateKbpsCap) => machine.update({ remoteBitrateKbpsCap })} /> }}
        />
        <Line
          title="Warn when recordings pass"
          hint={`For this project. ${BRAND.NAME} never deletes a recording.`}
          iphone={{
            anchor: "apple-recordings-warn",
            note: used(appleBytes),
            control: (
              <SettingsNumber
                ariaLabel="Warn when iPhone recordings pass"
                value={warnGibFromBytes(apple.recordingsWarnBytes)}
                min={APPLE_RECORDINGS_WARN_GIB_MIN}
                max={APPLE_RECORDINGS_WARN_GIB_MAX}
                suffix="GB"
                commitOnBlur
                disabled={!here}
                onChange={(gib) => setApple({ recordingsWarnBytes: warnBytesFromGib(gib) })}
              />
            ),
          }}
          android={{
            anchor: "android-recordings-warn",
            note: used(machine.recordingsBytes),
            control: (
              <SettingsNumber
                ariaLabel="Warn when Android recordings pass"
                value={androidWarnGib(android.recordingsWarnBytes)}
                min={ANDROID_RECORDINGS_WARN_GIB_MIN}
                max={ANDROID_RECORDINGS_WARN_GIB_MAX}
                suffix="GB"
                commitOnBlur
                disabled={androidOff}
                onChange={(gib) => machine.update({ recordingsWarnBytes: gib * GIB })}
              />
            ),
          }}
        />
      </div>

      <SettingsMore title={here ? "Installed on this computer" : `Installed on ${scope.machineName}`}>
        <ModernRow
          title="Xcode and iPhone simulators"
          hint="The default computer and simulator, the Xcode it uses, your simulators, iOS versions, build data, and how much space they take."
          control={<OpenButton label="Open Xcode and iPhone simulators" onClick={openPage("apple")} />}
        />
        {showsAndroidTools ? (
          <ModernRow
            title={web ? "Android emulators" : "Android SDK and emulators"}
            hint={web ? "The default computer for Android work." : "The default computer, the Android SDK, what an emulator still needs, and your Android phones."}
            control={<OpenButton label={web ? "Open Android emulators" : "Open Android SDK and emulators"} onClick={openPage("android")} />}
          />
        ) : null}
      </SettingsMore>

      <SettingsMore>
        {here ? (
          <SharedSettingsButton group="apple" setting="iPhone choices" only="mac">
            {(button) => <ModernRow title="Use these iPhone choices on" hint="A change here then reaches those Macs too." control={button} />}
          </SharedSettingsButton>
        ) : (
          <ModernRow
            title="The iPhone column is set on each computer"
            hint={`It shows this computer's values, not those of ${scope.machineName}.`}
            control={<button type="button" className="ade-modern-btn" data-size="sm" onClick={() => openMachine(THIS_MACHINE_ID, "simulators")}>Open this computer</button>}
          />
        )}
      </SettingsMore>
    </div>
  );
}

function OpenButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="ade-modern-btn" data-size="sm" aria-label={label} onClick={onClick}>
      Open <CaretRight size={11} weight="bold" aria-hidden />
    </button>
  );
}
