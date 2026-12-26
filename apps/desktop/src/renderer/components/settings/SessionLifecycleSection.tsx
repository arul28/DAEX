import { useEffect, useRef, useState } from "react";
import type { SessionLifecycleSettings } from "../../../shared/types";
import { ModernRow, SettingsToggle } from "./primitives";
import { Banner } from "../ui/notice";
import { useSettingsMachineScope } from "./SettingsMachineScope";
import { requirePin } from "../../state/repositoryScope";
import { BRAND } from "../../../shared/brand";

/**
 * What happens to a lane's chats when its work is done: settle them when the
 * PR merges, and release what settled chats were using. Stored in each
 * machine's runtime; read and written on the machine shown
 * (`useSettingsMachineScope().pin`). Read once here, drawn by the two rows.
 */
export function useSessionLifecycle() {
  const { pin } = useSettingsMachineScope();
  // The effect is keyed on the machine, not on a pin rebuilt with the same key.
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  const [settings, setSettings] = useState<SessionLifecycleSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setSettings(null);
    setLoadFailed(false);
    setError(null);
    const readPin = pinRef.current;
    if (!readPin) return;
    void window.ade.sessions.getLifecycleSettings(readPin)
      .then((next) => {
        if (!cancelled) setSettings(next);
      })
      .catch(() => {
        if (cancelled) return;
        setLoadFailed(true);
        setError("Couldn't read this chat setting right now.");
      });
    return () => {
      cancelled = true;
    };
  }, [pinKey, attempt]);

  const update = async (patch: Partial<SessionLifecycleSettings>) => {
    if (saving || !settings) return;
    setSaving(true);
    setError(null);
    try {
      setSettings(await window.ade.sessions.updateLifecycleSettings({
        ...settings,
        ...patch,
      }, requirePin(pinRef.current)));
    } catch {
      setError(`${BRAND.NAME} couldn't save this chat setting.`);
    } finally {
      setSaving(false);
    }
  };

  return { settings, saving, error, loadFailed, update, retry: () => setAttempt((value) => value + 1), dismissError: () => setError(null) };
}

export type SessionLifecycle = ReturnType<typeof useSessionLifecycle>;

/** Until the machine answers no switch is drawn: one shown "on" would claim a setting nobody read. */
function LifecycleControl({ lifecycle, label, checked, onChange }: {
  lifecycle: SessionLifecycle;
  label: string;
  checked: (settings: SessionLifecycleSettings) => boolean;
  onChange: (on: boolean) => void;
}) {
  if (lifecycle.settings) {
    return <SettingsToggle label={label} checked={checked(lifecycle.settings)} disabled={lifecycle.saving} onChange={onChange} />;
  }
  if (lifecycle.loadFailed) {
    return <button type="button" className="ade-modern-btn" data-size="sm" onClick={lifecycle.retry}>Try again</button>;
  }
  return <span className="ade-modern-muted" aria-live="polite">Loading…</span>;
}

export function SettleOnMergeRow({ lifecycle }: { lifecycle: SessionLifecycle }) {
  const label = "Settle chats when a pull request merges";
  return (
    <ModernRow
      anchor="session-lifecycle"
      title={label}
      hint="The lane's chats move to Settled when their last turn ends."
      control={(
        <LifecycleControl
          lifecycle={lifecycle}
          label={label}
          checked={(settings) => settings.autoSettleLaneSessionsOnPrMerge}
          onChange={(on) => void lifecycle.update({ autoSettleLaneSessionsOnPrMerge: on })}
        />
      )}
    >
      {lifecycle.error ? (
        <Banner
          layout="inline"
          model={{
            id: "session-lifecycle-error",
            tone: "error",
            title: lifecycle.error,
            report: { surface: "session_lifecycle_settings" },
            dismiss: { onDismiss: lifecycle.dismissError },
          }}
        />
      ) : null}
    </ModernRow>
  );
}

export function ReleaseOnSettleRow({ lifecycle }: { lifecycle: SessionLifecycle }) {
  const { isThisMachine, machineName } = useSettingsMachineScope();
  const label = "Turn off what settled chats used";
  return (
    <ModernRow
      anchor="release-settled-chats"
      title={label}
      hint={`Five minutes after a lane's last chat settles: the simulators, dev servers and screen its chats started. What you started, pinned or are viewing stays on. For every project on ${isThisMachine ? "this computer" : machineName}.`}
      control={(
        <LifecycleControl
          lifecycle={lifecycle}
          label={label}
          checked={(settings) => settings.releaseLaneResourcesOnSettle === true}
          onChange={(on) => void lifecycle.update({ releaseLaneResourcesOnSettle: on })}
        />
      )}
    />
  );
}
