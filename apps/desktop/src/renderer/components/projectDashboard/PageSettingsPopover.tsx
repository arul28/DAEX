import type { ReactNode, RefObject } from "react";
import { ArrowCounterClockwise, Check, CopySimple } from "@phosphor-icons/react";
import { AnchoredMenu } from "../ui/AnchoredMenu";
import { Z_LAYERS } from "../ui/zLayers";
import { BUNDLED_SCENES } from "../../scene/sceneLibrary";
import {
  PROJECT_ACCENT_SWATCHES,
  useProjectDashboardStore,
  type PromptPlacement,
  type SwitchPlacement,
} from "./projectDashboardLayout";

/** Calm scenes only: cards and text stay readable over every one. */
const CURATED_SCENE_IDS = ["ade:night-lake", "ade:mountain-vista", "ade:alpine-chalet", "ade:bay-city"] as const;

/**
 * A tiny drawing of the page: where the prompt box, the Chat | CLI | CTO
 * switch and the widgets go. 56×38.
 */
function PagePicture({
  prompt,
  widgets,
  switchAt,
}: {
  prompt: "middle" | "top" | "bottom";
  widgets: boolean;
  switchAt: "prompt" | "page" | "none";
}) {
  const promptY = prompt === "top" ? 9 : prompt === "bottom" ? 29 : 17;
  const switchY = switchAt === "page" ? 3 : promptY - 4;
  return (
    <svg className="pd-picture" width="56" height="38" viewBox="0 0 56 38" aria-hidden>
      <rect className="pd-picture-page" x="0.5" y="0.5" width="55" height="37" rx="5" />
      {widgets ? (
        prompt === "bottom" ? (
          <>
            <rect className="pd-picture-card" x="5" y={switchAt === "page" ? 8 : 5} width="22" height={switchAt === "page" ? 15 : 18} rx="2" />
            <rect className="pd-picture-card" x="29" y={switchAt === "page" ? 8 : 5} width="22" height={switchAt === "page" ? 15 : 18} rx="2" />
          </>
        ) : (
          <>
            <rect className="pd-picture-card" x="5" y="17" width="22" height="16" rx="2" />
            <rect className="pd-picture-card" x="29" y="17" width="22" height="16" rx="2" />
          </>
        )
      ) : null}
      {switchAt !== "none" ? <rect className="pd-picture-switch" x="22" y={switchY} width="12" height="3" rx="1.5" /> : null}
      <rect className="pd-picture-prompt" x={widgets ? 5 : 12} y={promptY} width={widgets ? 46 : 32} height="5" rx="2" />
    </svg>
  );
}

function PictureChoice({ checked, label, onSelect, children }: { checked: boolean; label: string; onSelect: () => void; children: ReactNode }) {
  return (
    <button type="button" role="radio" aria-checked={checked} className="pd-choice" onClick={onSelect}>
      {children}
      <span>{label}</span>
    </button>
  );
}

/**
 * Page settings for this project's new-chat page: the layout, where the
 * prompt box and the Chat | CLI | CTO switch go, the title, the accent and
 * the wallpaper. Every choice is a picture of the result.
 */
export function PageSettingsPopover({ anchorRef, onClose }: { anchorRef: RefObject<HTMLButtonElement | null>; onClose: () => void }) {
  const config = useProjectDashboardStore((s) => s.config);
  const scopeKey = useProjectDashboardStore((s) => s.scopeKey);
  const savedProjects = useProjectDashboardStore((s) => s.savedProjects);
  const setStyle = useProjectDashboardStore((s) => s.setStyle);
  const setPromptPlacement = useProjectDashboardStore((s) => s.setPromptPlacement);
  const setSwitchPlacement = useProjectDashboardStore((s) => s.setSwitchPlacement);
  const setShowTitle = useProjectDashboardStore((s) => s.setShowTitle);
  const setLook = useProjectDashboardStore((s) => s.setLook);
  const copyLayoutFromScope = useProjectDashboardStore((s) => s.copyLayoutFromScope);
  const reset = useProjectDashboardStore((s) => s.reset);

  const widgets = config.style === "widgets";
  const prompt = widgets ? config.promptPlacement : "middle";
  const switchAt = config.switchPlacement === "page" ? "page" : config.switchPlacement === "hidden" ? "none" : "prompt";
  const scenes = CURATED_SCENE_IDS
    .map((id) => BUNDLED_SCENES.find((s) => s.id === id))
    .filter((s): s is NonNullable<typeof s> => Boolean(s));
  const others = savedProjects.filter((entry) => entry.scopeKey !== scopeKey && entry.widgetCount > 0);

  return (
    <AnchoredMenu open anchorRef={anchorRef} onClose={onClose} placement="bottom-end" offset={8} zIndex={Z_LAYERS.popover} className="pd-pop pd-settings" role="dialog" aria-label="Page settings">
      <section className="pd-set">
        <span className="pd-set-label">Layout and prompt box</span>
        <div className="pd-choices" role="radiogroup" aria-label="Layout">
          <PictureChoice checked={!widgets} label="Focus" onSelect={() => setStyle("focus")}>
            <PagePicture prompt="middle" widgets={false} switchAt={switchAt} />
          </PictureChoice>
          <PictureChoice checked={widgets && config.promptPlacement === "top"} label="Top" onSelect={() => { setStyle("widgets"); setPromptPlacement("top"); }}>
            <PagePicture prompt="top" widgets switchAt={switchAt} />
          </PictureChoice>
          <PictureChoice checked={widgets && config.promptPlacement === "bottom"} label="Bottom" onSelect={() => { setStyle("widgets"); setPromptPlacement("bottom" satisfies PromptPlacement); }}>
            <PagePicture prompt="bottom" widgets switchAt={switchAt} />
          </PictureChoice>
        </div>
      </section>

      <section className="pd-set">
        <span className="pd-set-label">Chat, CLI and CTO switch</span>
        <div className="pd-choices" role="radiogroup" aria-label="Chat, CLI and CTO switch">
          {([
            ["prompt", "With prompt", "prompt"],
            ["page", "Top of page", "page"],
            ["hidden", "Hidden", "none"],
          ] as const).map(([value, label, picture]) => (
            <PictureChoice key={value} checked={config.switchPlacement === value} label={label} onSelect={() => setSwitchPlacement(value satisfies SwitchPlacement)}>
              <PagePicture prompt={prompt} widgets={widgets} switchAt={picture} />
            </PictureChoice>
          ))}
        </div>
      </section>

      <label className="pd-set pd-set-row">
        <span>Show the project name</span>
        <input type="checkbox" className="pd-toggle" checked={config.showTitle} onChange={(e) => setShowTitle(e.target.checked)} />
      </label>

      <section className="pd-set pd-set-row">
        <span>Accent</span>
        <div className="pd-swatches" role="radiogroup" aria-label="Accent color">
          <button
            type="button"
            role="radio"
            aria-checked={config.look.accentColor == null}
            aria-label="Theme accent"
            title="Theme accent"
            className="pd-swatch"
            data-theme-swatch=""
            onClick={() => setLook({ accentColor: null })}
          >
            {config.look.accentColor == null ? <Check size={10} weight="bold" aria-hidden /> : null}
          </button>
          {PROJECT_ACCENT_SWATCHES.map((swatch) => {
            const active = config.look.accentColor?.toLowerCase() === swatch.hex.toLowerCase();
            return (
              <button
                key={swatch.id}
                type="button"
                role="radio"
                aria-checked={active}
                aria-label={swatch.label}
                title={swatch.label}
                className="pd-swatch"
                style={{ backgroundColor: swatch.hex }}
                onClick={() => setLook({ accentColor: swatch.hex })}
              >
                {active ? <Check size={10} weight="bold" aria-hidden /> : null}
              </button>
            );
          })}
        </div>
      </section>

      <section className="pd-set">
        <span className="pd-set-label">Wallpaper</span>
        <div className="pd-walls" role="radiogroup" aria-label="Wallpaper">
          <button type="button" role="radio" aria-checked={config.look.wallpaperId == null} className="pd-wall" title="Same as the app" onClick={() => setLook({ wallpaperId: null })}>
            <span className="pd-wall-thumb" data-kind="app" aria-hidden />
            <span>Same as app</span>
          </button>
          {scenes.map((scene) => (
            <button key={scene.id} type="button" role="radio" aria-checked={config.look.wallpaperId === scene.id} className="pd-wall" title={scene.name} onClick={() => setLook({ wallpaperId: scene.id })}>
              <img className="pd-wall-thumb" src={scene.thumb} alt="" loading="lazy" />
              <span>{scene.name}</span>
            </button>
          ))}
        </div>
        {config.look.wallpaperId ? (
          <label className="pd-set-row">
            <span>Dim</span>
            <input type="range" min={0} max={80} step={1} value={config.look.wallpaperDim} onChange={(e) => setLook({ wallpaperDim: Number(e.target.value) })} />
            <output className="kit-num">{config.look.wallpaperDim}%</output>
          </label>
        ) : null}
      </section>

      <footer className="pd-set-foot">
        {others.length > 0 ? (
          <div className="pd-copy">
            <span className="pd-set-label">
              <CopySimple size={12} aria-hidden /> Copy the layout of
            </span>
            {others.slice(0, 5).map((entry) => (
              <button key={entry.scopeKey} type="button" className="pd-menu-item" onClick={() => copyLayoutFromScope(entry.scopeKey)}>
                <span>{entry.projectName}</span>
                <span className="kit-num">{entry.widgetCount} widgets</span>
              </button>
            ))}
          </div>
        ) : null}
        <button
          type="button"
          className="kit-btn kit-btn-ghost"
          data-size="sm"
          onClick={() => {
            reset();
            onClose();
          }}
        >
          <ArrowCounterClockwise size={12} aria-hidden /> Reset this page
        </button>
      </footer>
    </AnchoredMenu>
  );
}
