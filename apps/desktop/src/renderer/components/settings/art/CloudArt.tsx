import { CloudComputerArt } from "../../chat/promptCardArt";
import "../../chat/promptCard.css";
import "./settingsSky.css";

const CLOUD_ART_HEIGHT = { linux: 104, mac: 112, iphone: 118 } as const;

/** DAEX Cloud, drawn the way the chat's cards draw it: Tux, a Mac mini or an iPhone on its cloud. */
export function CloudArt({
  width,
  on,
  standby = false,
  live = false,
  os = "linux",
  title,
}: {
  width: number;
  on: boolean;
  /** Available to launch, not currently running. */
  standby?: boolean;
  /** Currently awake/running. */
  live?: boolean;
  os?: "linux" | "mac" | "iphone";
  title?: string;
}) {
  const scale = width / 120;
  return (
    <span
      className="ade-cloud-art"
      data-on={on}
      data-standby={standby ? "true" : undefined}
      data-live={live ? "true" : undefined}
      title={title}
      style={{ width, height: CLOUD_ART_HEIGHT[os] * scale }}
    >
      <span style={{ display: "block", transform: `scale(${scale})` }}><CloudComputerArt os={os} price={null} /></span>
    </span>
  );
}
