import React from "react";
import { BRAND } from "../../../../shared/brand";
import type { DeviceDefaultsPanel } from "../../../../shared/deviceDefaults";
import { CLOUD_PLACE_LABEL, DEVICE_PICK_NOUN, placeMachineKey, sameDevicePlace, type DevicePick, type DevicePickKind } from "../../../../shared/devicePicks";
import { distinctMachineNames } from "../../../../shared/machineIdentity";
import type { OpenProjectBinding } from "../../../../shared/types";
import { plainErrorText } from "../../../lib/plainError";
import { showToast } from "../../app/toast/toastStore";
import { ModernRow, ModernRows, ModernSection, SettingsSegmented, SettingsSelect } from "../primitives";
import { onlineCopyPin, settingsCopyScope, useProjectCopyPage } from "../ProjectCopyScope";
import { isStandaloneSettings } from "../settingsManifest";

/**
 * "Default computer": where one kind of device work runs when no chat or lane
 * has its own pick. Kept for this project or everywhere.
 *
 * It is the project's and the account's, not the computer's in the page title,
 * so it reads any online copy of the project (the tab's own first) and shows
 * the same on a Windows PC as on a Mac. It is a preference only: picking a
 * cloud place here is never a yes to spend credits.
 */

const INHERIT = "";
const AUTOMATIC = "automatic";
const ASK = "ask";
type Scope = "project" | "everywhere";

const SCOPES = [
  { value: "project", label: "This project" },
  { value: "everywhere", label: "Everywhere" },
] as const satisfies readonly { value: Scope; label: string }[];

const SELECT_STYLE = { width: 210 } as const;
const COPY_SCOPE = settingsCopyScope("device-defaults");

type RowProps = { kind: DevicePickKind; anchor: string; title: string };

function optionFor(panel: DeviceDefaultsPanel, place: string) {
  return panel.options.find((option) => sameDevicePlace(option.place, place)) ?? null;
}

function pickLabel(panel: DeviceDefaultsPanel, pick: DevicePick | null): string {
  // Nothing saved anywhere is Automatic too.
  if (!pick || pick.place === AUTOMATIC) return "Automatic";
  if (pick.place === ASK) return "Ask me";
  return optionFor(panel, pick.place)?.label ?? pick.label;
}

function choicesFor(panel: DeviceDefaultsPanel, scope: Scope): { value: string; label: string; disabled?: boolean }[] {
  const saved = panel[scope];
  const special = saved?.place === AUTOMATIC || saved?.place === ASK;
  return [
    ...(scope === "project" ? [{ value: INHERIT, label: "Same as Everywhere" }] : []),
    { value: AUTOMATIC, label: "Automatic" },
    { value: ASK, label: "Ask me" },
    ...panel.options.map((option) => ({
      value: option.place,
      label: option.unavailable ? `${option.label} (${option.unavailable})` : option.label,
      // The brain refuses one that can't be used now; the saved one keeps showing.
      disabled: Boolean(option.unavailable),
    })),
    // The saved computer left the list: it still shows as it was saved.
    ...(saved && !special && !optionFor(panel, saved.place) ? [{ value: saved.place, label: `${saved.label} (not found)` }] : []),
  ];
}

/** What the choice means now. The menu never says what Everywhere is, so this does. */
function hintFor(kind: DevicePickKind, panel: DeviceDefaultsPanel, scope: Scope): string {
  const pick = scope === "project" ? panel.project ?? panel.everywhere : panel.everywhere;
  const noun = DEVICE_PICK_NOUN[kind];
  const label = pickLabel(panel, pick);
  const option = pick ? optionFor(panel, pick.place) : null;
  let line: string;
  if (!pick || pick.place === AUTOMATIC) line = `${BRAND.NAME} chooses where ${noun} runs.`;
  else if (pick.place === ASK) line = `${BRAND.NAME} asks you where ${noun} runs.`;
  else if (pick.place in CLOUD_PLACE_LABEL) {
    line = `${option?.price ? `${option.price}. ` : ""}This doesn't approve spending: ${BRAND.NAME} still asks before it uses credits.`;
  } else if (!option) line = `${label} is not one of the computers ${BRAND.NAME} can find now.`;
  else line = `${noun} runs on ${label} when a chat or lane has no pick of its own.`;
  if (option?.unavailable) line = `${label} can't be used now: ${option.unavailable}. ${line}`;
  return scope === "everywhere" && panel.project ? `${line} This project uses its own choice: ${pickLabel(panel, panel.project)}.` : line;
}

/** An app or computer without this feature can answer with something else. */
function readPanel(value: DeviceDefaultsPanel | null | undefined, kind: DevicePickKind): DeviceDefaultsPanel {
  if (value?.kind !== kind || !Array.isArray(value.options)) throw new Error(`Update ${BRAND.NAME} on this project's computer to choose a default computer.`);
  // Two computers with one name are told apart by the end of their id, as in the other lists.
  const names = distinctMachineNames(value.options.flatMap(({ place, label }) => (placeMachineKey(place) ? [{ id: place, name: label }] : [])));
  return { ...value, options: value.options.map((option) => ({ ...option, label: names.get(option.place) ?? option.label })) };
}

export function DefaultComputerRow(props: RowProps) {
  const pin = onlineCopyPin(useProjectCopyPage(COPY_SCOPE));
  if (!pin) {
    return (
      <ModernRow
        anchor={props.anchor}
        title={props.title}
        hint="None of this project's computers is online. Turn one on to change this."
        control={<PlaceholderSelect title={props.title} label="Unavailable" />}
      />
    );
  }
  // Keyed by the copy: nothing one copy loaded shows for, or is saved to, another.
  return <DefaultComputerPicker key={`${props.kind}|${pin.key}`} {...props} pin={pin} />;
}

function PlaceholderSelect({ title, label }: { title: string; label: string }) {
  return <SettingsSelect ariaLabel={title} value="" options={[{ value: "", label }]} disabled onChange={() => undefined} style={SELECT_STYLE} />;
}

function DefaultComputerPicker({ kind, anchor, title, pin }: RowProps & { pin: OpenProjectBinding }) {
  const [panel, setPanel] = React.useState<DeviceDefaultsPanel | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [scope, setScope] = React.useState<Scope>("project");
  /** The value being saved; the menu shows it at once. */
  const [saving, setSaving] = React.useState<string | null>(null);
  const savingRef = React.useRef(false);
  // Only the newest call may change the row. A save makes an earlier read stale.
  const callSeq = React.useRef(0);
  const pinRef = React.useRef(pin);
  pinRef.current = pin;

  const load = React.useCallback(async () => {
    const seq = ++callSeq.current;
    try {
      const next = readPanel(await window.ade.agentChat.getDeviceDefaults?.({ kind }, pinRef.current), kind);
      if (seq !== callSeq.current) return;
      setPanel(next);
      setError(null);
    } catch (caught) {
      if (seq === callSeq.current) setError(plainErrorText(caught, `${BRAND.NAME} couldn't read the default computer.`));
    }
  }, [kind]);

  React.useEffect(() => {
    void load();
    // Another window, a chat card or another computer may have changed it.
    const onFocus = () => { if (!savingRef.current) void load(); };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      callSeq.current += 1;
    };
  }, [load]);

  const choose = async (value: string) => {
    if (savingRef.current) return;
    savingRef.current = true;
    const seq = ++callSeq.current;
    setSaving(value);
    try {
      const next = readPanel(await window.ade.agentChat.setDeviceDefault?.({ kind, scope, place: value === INHERIT ? null : value }, pinRef.current), kind);
      if (seq === callSeq.current) {
        setPanel(next);
        setError(null);
      }
    } catch (caught) {
      showToast({
        id: `settings-default-computer-${kind}`,
        tone: "error",
        title: "Couldn't save the default computer",
        message: plainErrorText(caught, "Try again."),
      });
      // It may have been saved with only the answer lost: show what is true now.
      if (seq === callSeq.current) void load();
    } finally {
      savingRef.current = false;
      setSaving(null);
    }
  };

  const retry = (
    <button type="button" className="ade-modern-btn" data-size="sm" onClick={() => { setError(null); void load(); }}>Try again</button>
  );
  if (!panel) {
    return (
      <ModernRow
        anchor={anchor}
        title={title}
        hint={error ? <span role="alert">{error}</span> : `Where ${DEVICE_PICK_NOUN[kind]} runs when a chat or lane has no pick of its own.`}
        control={error
          ? retry
          : <PlaceholderSelect title={title} label="Checking…" />}
      />
    );
  }

  const saved = panel[scope];
  const value = saving ?? (saved ? optionFor(panel, saved.place)?.place ?? saved.place : scope === "project" ? INHERIT : AUTOMATIC);
  return (
    <ModernRow
      anchor={anchor}
      title={title}
      // After a failed refresh the choice below may be old, so the line doesn't claim where work runs.
      hint={error ? <span role="alert">{error} This may be out of date.</span> : hintFor(kind, panel, scope)}
      control={(
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
          {error ? retry : null}
          <SettingsSegmented<Scope> ariaLabel={`${title}: where it applies`} value={scope} options={SCOPES} disabled={saving != null} onChange={setScope} />
          <SettingsSelect ariaLabel={title} value={value} options={choicesFor(panel, scope)} disabled={saving != null} onChange={(next) => void choose(next)} style={SELECT_STYLE} />
        </div>
      )}
    />
  );
}

/** The defaults on the iPhone page, on every kind of computer. A Mac adds its Default simulator row. */
export function AppleDefaultsSection({ simulatorRow }: { simulatorRow?: React.ReactNode }) {
  if (isStandaloneSettings()) return null;
  return (
    <ModernSection group="Apple Development" title="Defaults">
      <ModernRows>
        <DefaultComputerRow kind="ios" anchor="apple-default-computer" title="Default computer" />
        {simulatorRow}
        <DefaultComputerRow kind="mac" anchor="mac-default-computer" title="Default computer for Mac apps" />
      </ModernRows>
    </ModernSection>
  );
}

export function AndroidDefaultsSection() {
  if (isStandaloneSettings()) return null;
  return (
    <ModernSection group="Android devices" title="Defaults">
      <ModernRows>
        <DefaultComputerRow kind="android" anchor="android-default-computer" title="Default computer" />
      </ModernRows>
    </ModernSection>
  );
}
