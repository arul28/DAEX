import { useEffect, useState } from "react";
import { Check } from "@phosphor-icons/react";
import { NOTCH_COPY, NOTCH_PEEK_SECONDS, type NotchEventKind, type NotchSettingsPatch, type NotchStatus } from "../../../../shared/notch";
import { plainErrorText } from "../../../lib/plainError";
import { ModernRow, ModernRows, SettingsMoreRow, SettingsSelect, SettingsToggle } from "../primitives";

const EVENTS: readonly { kind: NotchEventKind; label: string }[] = [
  { kind: "needs_you", label: "Needs you" },
  { kind: "done", label: "Done" },
  { kind: "failed", label: "Failed" },
  { kind: "settled", label: "Merged" },
];

/** This Mac's own screen, kept by main. On a computer without a notch it says why. */
export function NotchLine() {
  const bridge = window.ade?.notch;
  const [status, setStatus] = useState<NotchStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!bridge) return undefined;
    let alive = true;
    const failed = (cause: unknown) => { if (alive) setError(plainErrorText(cause, "Couldn't read the notch settings.")); };
    void bridge.getStatus().then((next) => { if (alive) setStatus(next); }, failed);
    const off = bridge.onStatus((next) => { if (alive) setStatus(next); });
    return () => {
      alive = false;
      off();
    };
  }, [bridge]);

  const save = (patch: NotchSettingsPatch) => {
    setError(null);
    bridge?.setSettings(patch).then(setStatus, (cause: unknown) => setError(plainErrorText(cause, "That didn't save. Try again.")));
  };

  const reason = !bridge ? NOTCH_COPY.web : status && !status.support.supported ? status.support.reason : null;
  const settings = status?.settings;
  const peeks = settings?.peeks === true;
  const seconds = settings?.seconds ?? 5;
  const stays = [...new Set([...NOTCH_PEEK_SECONDS, seconds])].sort((a, b) => a - b);
  return (
    <SettingsMoreRow
      title="Notch"
      value={reason ? "Not on this computer" : !settings ? null : peeks ? `Shows chats for ${seconds} seconds` : "Off"}
      entryIds={["notifications.notch"]}
      anchor="notch"
    >
      <ModernRows>
        {reason || error ? <ModernRow title={reason ?? error ?? ""} /> : null}
        {reason || !settings ? null : (
          <>
            <ModernRow
              title="Show chats in the notch"
              hint="While you are in another app, in place of macOS notifications on this Mac. Click one to open its chat."
              control={<SettingsToggle label="Show chats in the notch" checked={peeks} onChange={(next) => save({ peeks: next })} />}
            />
            <ModernRow
              title="Which ones"
              control={(
                <div className="ade-nt-notch-events" role="group" aria-label="Which chats show in the notch">
                  {EVENTS.map(({ kind, label }) => {
                    const on = settings.events[kind];
                    return (
                      <button key={kind} type="button" role="checkbox" aria-checked={on} data-kind={kind} disabled={!peeks} onClick={() => save({ events: { [kind]: !on } })}>
                        <span aria-hidden>{on ? <Check size={9} weight="bold" /> : null}</span>
                        {label}
                      </button>
                    );
                  })}
                </div>
              )}
            />
            <ModernRow
              title="Stays for"
              hint="Point at it to keep it open."
              control={(
                <SettingsSelect
                  ariaLabel="How long a chat stays in the notch"
                  value={String(seconds)}
                  disabled={!peeks}
                  options={stays.map((value) => ({ value: String(value), label: `${value} seconds` }))}
                  onChange={(value) => save({ seconds: Number(value) })}
                />
              )}
            />
            <ModernRow
              title="Play a sound"
              control={<SettingsToggle label="Play a sound with the notch" checked={settings.sound} disabled={!peeks} onChange={(next) => save({ sound: next })} />}
            />
            <ModernRow
              title="Quick prompt drops from the notch"
              hint="Off, it opens in the middle of the screen."
              control={<SettingsToggle label="Quick prompt drops from the notch" checked={settings.quickPrompt} onChange={(next) => save({ quickPrompt: next })} />}
            />
          </>
        )}
      </ModernRows>
    </SettingsMoreRow>
  );
}
