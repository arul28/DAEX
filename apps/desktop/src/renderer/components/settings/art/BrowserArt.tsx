import { GlobeHemisphereWest } from "@phosphor-icons/react";
import { adeWordmarkSrc } from "../../ui/AdeWordmark";
import { SkyWindow } from "./SettingsSky";

/** Where a clicked link opens: a browser window with DAEX's mark on it, or a globe for the person's own browser. */
export function BrowserArt({ inApp }: { inApp: boolean }) {
  return (
    <SkyWindow at="62% 46%">
      <span className="ade-brart" aria-hidden>
        <svg width="126" height="92" viewBox="0 0 126 92">
          <rect width="126" height="92" rx="10" fill="#fbf8f1" />
          <path d="M0 10A10 10 0 0 1 10 0H116a10 10 0 0 1 10 10V19H0Z" fill="#e4dfd3" />
          <g fill="#b9b2a3"><circle cx="10" cy="9.5" r="2.6" /><circle cx="18" cy="9.5" r="2.6" /><circle cx="26" cy="9.5" r="2.6" /></g>
          <rect x="36" y="5" width="80" height="9" rx="4.5" fill="#fbf8f1" />
          <rect x="12" y="74" width="60" height="5" rx="2.5" fill="#ddd7ca" />
          <rect x="78" y="74" width="24" height="5" rx="2.5" fill="#ddd7ca" />
        </svg>
        <span className="ade-brart-tile" data-in-app={inApp}>
          {inApp ? <img src={adeWordmarkSrc("dark")} alt="" draggable={false} /> : <GlobeHemisphereWest size={26} weight="fill" />}
        </span>
        <svg className="ade-brart-pointer" width="20" height="27" viewBox="-1 -1 18 25">
          <path d="M0 0 0 19 5 14.6 8.6 22.6 12.3 21 8.8 13.2 15.4 13.2Z" fill="#ffb93e" stroke="#fff" strokeWidth="1.6" strokeLinejoin="round" />
        </svg>
      </span>
    </SkyWindow>
  );
}
