import type { CSSProperties, ReactNode } from "react";
import { publicAssetUrl } from "../../../lib/publicAssetUrl";
import { SceneImageLayer } from "../../../scene/SceneImageLayer";
import { useActiveScene } from "../../../scene/useScene";
import { SETTINGS_TONES, type SettingsTone } from "../primitives/SettingsRows";
import "./settingsSky.css";

/**
 * The sky behind the top of every settings page: the person's own background
 * picture (the same slice the top bar continues), or the theme's sky colours
 * without one, with the page's hue over it. It fades out near the top and
 * scrolls away with the page so lower rows sit on the clean page background.
 */
export function SettingsSky({ tone }: { tone: SettingsTone }) {
  const scene = useActiveScene();
  const picture = scene.kind === "image" && scene.showImage ? scene : null;
  return (
    <div aria-hidden className="ade-settings-sky" data-picture={picture ? "true" : undefined} style={{ "--page-tone": SETTINGS_TONES[tone] } as CSSProperties}>
      {picture ? <SceneImageLayer scene={picture} /> : null}
    </div>
  );
}

/**
 * A window onto the DAEX sky with the thing a card is about: the same one the
 * chat's cards have (`PromptCard`). `at` picks the part of the sky.
 */
export function SkyWindow({ at = "30% 40%", className, children }: { at?: string; className?: string; children: ReactNode }) {
  return (
    <span
      className={className ? `ade-sky-window ${className}` : "ade-sky-window"}
      style={{ backgroundImage: `url("${publicAssetUrl("scenes/thumbs/twilight-sky.webp")}")`, backgroundPosition: at }}
    >
      {children}
    </span>
  );
}

/**
 * One thing on the sky (a computer, a provider, an app) on dark glass. `bare`
 * for a logo that is already an app icon. `need`: it waits for the person.
 * `live`: currently online/active.
 */
export function SkyTile({ size, title, need, live, dim, bare, children }: {
  size: number;
  title?: string;
  need?: boolean;
  live?: boolean;
  /** Off, or not set up. */
  dim?: boolean;
  bare?: boolean;
  children?: ReactNode;
}) {
  return (
    <span
      className="ade-sky-tile"
      data-need={need ? "true" : undefined}
      data-live={!need && live ? "true" : undefined}
      data-dim={dim ? "true" : undefined}
      data-bare={bare ? "true" : undefined}
      title={title}
      style={{ width: size, height: size, borderRadius: size * 0.26 }}
    >
      {children}
    </span>
  );
}
