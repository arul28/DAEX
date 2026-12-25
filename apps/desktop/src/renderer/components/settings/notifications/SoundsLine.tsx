import { Play } from "@phosphor-icons/react";
import { BRAND } from "../../../../shared/brand";
import { playAgentTurnCompletionSound } from "../../../lib/agentTurnCompletionSound";
import { AGENT_TURN_COMPLETION_SOUND_IDS, useAppStore, type AgentTurnCompletionSound } from "../../../state/appStore";
import type { ActivitySettingsModel } from "../ActivitySettingsControls";
import { ModernRow, ModernRows, SettingsMoreRow, SettingsSegmented, SettingsSlider, SettingsToggle } from "../primitives";

const SOUNDS = AGENT_TURN_COMPLETION_SOUND_IDS.map((value) => ({
  value,
  label: value.charAt(0).toUpperCase() + value.slice(1),
}));

/** Every sound DAEX makes about running work: the chime at the end of a turn, and the cue for what needs you. */
export function SoundsLine({ model }: { model: ActivitySettingsModel }) {
  const sound = useAppStore((s) => s.agentTurnCompletionSound);
  const setSound = useAppStore((s) => s.setAgentTurnCompletionSound);
  const volume = useAppStore((s) => s.agentTurnCompletionSoundVolume);
  const setVolume = useAppStore((s) => s.setAgentTurnCompletionSoundVolume);
  const quietInFront = useAppStore((s) => s.agentTurnCompletionSoundQuietWhenFocused);
  const setQuietInFront = useAppStore((s) => s.setAgentTurnCompletionSoundQuietWhenFocused);
  const { account, accountBusy, updateAccount } = model;
  const percent = Math.round(volume * 100);
  const off = sound === "off";
  const play = (id: AgentTurnCompletionSound) => {
    if (id !== "off") playAgentTurnCompletionSound(id, { volume, skipWhenFocused: false });
  };
  const chime = off ? "No chime" : `${SOUNDS.find((entry) => entry.value === sound)?.label ?? "Chime"} at ${percent}%`;
  return (
    <SettingsMoreRow title="Sounds" value={chime} entryIds={["notifications.completion-sound", "activity.sounds"]}>
      <ModernRows>
        <ModernRow
          anchor="agent-completion-sound"
          title="When an agent finishes"
          hint="Agents that finish together make one sound."
          control={(
            <>
              <button type="button" className="ade-modern-btn" data-icon="true" data-variant="ghost" aria-label="Play it" title="Play it" disabled={off} onClick={() => play(sound)}>
                <Play size={12} weight="fill" />
              </button>
              <SettingsSegmented ariaLabel="Sound when an agent finishes" value={sound} options={SOUNDS} onChange={(next) => { setSound(next); play(next); }} />
            </>
          )}
        />
        <ModernRow
          title="Volume"
          control={(
            <SettingsSlider
              min={0}
              max={100}
              step={5}
              value={percent}
              disabled={off}
              onChange={(next) => setVolume(next / 100)}
              ariaLabel={`Volume, ${percent}%`}
              valueLabel={`${percent}%`}
            />
          )}
        />
        <ModernRow
          title={`Silent while you look at ${BRAND.NAME}`}
          control={<SettingsToggle label={`Silent while you look at ${BRAND.NAME}`} checked={quietInFront} disabled={off} onChange={setQuietInFront} />}
        />
        <ModernRow
          anchor="activity-sounds"
          title="A cue when something needs you"
          hint="On every computer. Separate from the sound above."
          control={<SettingsToggle label="A cue when something needs you" checked={account.soundsEnabled} disabled={accountBusy} onChange={(soundsEnabled) => updateAccount({ soundsEnabled })} />}
        />
      </ModernRows>
    </SettingsMoreRow>
  );
}
