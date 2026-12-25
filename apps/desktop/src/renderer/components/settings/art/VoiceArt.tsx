import { Waveform } from "@phosphor-icons/react";
import { SkyTile, SkyWindow } from "./SettingsSky";

/** Voice calls: a waveform that is dim while off, marked while it needs the person, and green when a call can start. */
export function VoiceArt({ state }: { state: "off" | "checking" | "setup" | "ready" }) {
  return (
    <SkyWindow at="38% 58%">
      <SkyTile size={76} dim={state === "off"} need={state === "setup"} live={state === "ready"}>
        <Waveform size={40} weight="bold" aria-hidden />
      </SkyTile>
    </SkyWindow>
  );
}
