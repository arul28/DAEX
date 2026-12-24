import { CloudComputerArt } from "../../chat/promptCardArt";
import "../../chat/promptCard.css";
import "./settingsSky.css";

/** DAEX Cloud, drawn the way the chat's cards draw it: Tux (or a Mac) on its cloud. */
export function CloudArt({ width, on, os = "linux" }: { width: number; on: boolean; os?: "linux" | "mac" }) {
  const scale = width / 120;
  return (
    <span className="ade-cloud-art" data-on={on} style={{ width, height: (os === "mac" ? 112 : 104) * scale }}>
      <span style={{ display: "block", transform: `scale(${scale})` }}><CloudComputerArt os={os} price={null} /></span>
    </span>
  );
}
