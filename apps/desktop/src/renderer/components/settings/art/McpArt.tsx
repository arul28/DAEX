import { Check, ExclamationMark, PlugsConnected, X } from "@phosphor-icons/react";
import type { RemoteMcpKnownApp } from "../../../../shared/types/remoteMcp";
import { adeWordmarkSrc } from "../../ui/AdeWordmark";
import { McpAppLogo } from "../adeMcp/adeMcpApps";
import type { OverallState } from "../adeMcp/adeMcpState";
import { SkyTile } from "./SettingsSky";
import "../adeMcp/adeMcp.css";

/** An app that is connected; `app` is null when DAEX does not know it. */
export type McpArtApp = { app: RemoteMcpKnownApp | null; label: string; live: boolean };

/**
 * DAEX with the AI apps that are connected to it, in the page's sky window.
 * The badge says how the account's server is doing; a green dot marks an app
 * that made a call in the last few minutes.
 */
export function McpArt({ on, tone, apps }: { on: boolean; tone: OverallState["tone"]; apps: readonly McpArtApp[] }) {
  const badge = on && (tone === "ok" || tone === "warn" || tone === "crit") ? tone : null;
  return (
    <span className="ade-amcp-art" aria-hidden>
      <span className="ade-daex-art" data-off={on ? undefined : "true"}>
        <img src={adeWordmarkSrc("dark")} alt="" draggable={false} />
        {badge ? (
          <span className="ade-art-badge" data-state={badge}>
            {badge === "ok" ? <Check size={18} weight="bold" /> : badge === "warn" ? <ExclamationMark size={18} weight="bold" /> : <X size={17} weight="bold" />}
          </span>
        ) : null}
      </span>
      {apps.length > 0 ? (
        <span className="ade-amcp-art-apps">
          {apps.map(({ app, label, live }) => (
            <SkyTile key={app ?? "other"} size={28} title={label} live={on && live} dim={!on} bare={app != null}>
              {app ? <McpAppLogo app={app} size={28} /> : <PlugsConnected size={16} weight="fill" />}
            </SkyTile>
          ))}
        </span>
      ) : null}
    </span>
  );
}
