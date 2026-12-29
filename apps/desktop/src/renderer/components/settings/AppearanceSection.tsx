import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ArrowCounterClockwise,
  Check,
  Desktop,
  ImageSquare,
  Moon,
  PaintBrush,
  Plus,
  Shuffle,
  Sun,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import {
  selectEffectiveThemeId,
  useAppStore,
  type InterfaceMonoFont,
  type InterfaceSansFont,
} from "../../state/appStore";
import { DEFAULT_SCENE_PREFERENCES, defaultScenePreferences, isWebDefaultScene, maxSceneDim, type SceneShuffleEvery, type SceneTexture } from "../../scene/scenePreferences";
import { webDefaultDim } from "../../scene/webDefaultScene";
import { usePageKeydown } from "../app/usePageKeydown";
import {
  ADE_THEME_FAMILIES,
  resolveTheme,
  resolveThemeById,
  type ResolvedAdeThemePalette,
} from "../../../shared/theme";
import { modifierChordLabel } from "../../lib/platform";
import { setAppZoom, useAppZoom } from "../../lib/appZoom";
import {
  ModernRow,
  ModernRows,
  ModernSection,
  SettingsMore,
  SettingsMoreRow,
  SettingsSectionAction,
  SettingsSegmented,
  SettingsSelect,
  SettingsSlider,
  SettingsToggle,
  roveButtons,
  type SegmentedOption,
} from "./primitives";
import { confirmDialog } from "../ui/dialog";
import { Banner } from "../ui/notice";
import { TerminalSettings } from "./AppearanceTerminal";
import { TERMINAL_FONT_FAMILY_OPTIONS } from "./terminalOptions";
import { ThemeGallery, useThemeMode, type ThemeMode } from "./ThemeGallery";
import { clearThemeHoverPreview, useHoveredThemeId } from "./themeHoverPreview";
import { ThemeCustomizer } from "./ThemeCustomizer";
import { ThemeFilesHelp, ThemeImportExport } from "./ThemeImportExport";
import { BUNDLED_SCENES, sceneFitsScreen, type ScreenPixels } from "../../scene/sceneLibrary";
import {
  inShuffle,
  reshuffleScene,
  toggledShufflePool,
  useActiveScene,
  useScreenPixels,
  useSetScene,
  useUserScenes,
  type ActiveScene,
  type ShufflePrefs,
} from "../../scene/useScene";
import { addUserScene, removeUserScene, userSceneUrl } from "../../scene/userScenes";
import { backdropThemeFromScene } from "../../scene/scenePalette";
import { MiniChrome, SANS_FONT_LABELS, UserSceneThumb, gradientSceneBackground } from "./appearanceArt";
import { AppearanceScheduleSettings, useAppearanceScheduleSummary } from "./AppearanceScheduleSettings";
import { SharedSettingsButton } from "./where/SharedSettingsButton";
import { setStreamerMode, useStreamerMode, useStreamerModeWindowOnly } from "../../lib/streamerMode";
import "./AppearanceSection.css";
import { AdeWordmark } from "../ui/AdeWordmark";
import { BRAND } from "../../../shared/brand";

/**
 * Appearance settings.
 *
 * Everything here is per computer and applies the moment it is picked. The
 * page is two columns: the choices on the left, each a short heading and a
 * row of visual options (mode cards, theme swatches, background pictures,
 * type specimens), and on the right a live preview that stays in view — a
 * small ADE window painted with the real theme tokens and the active scene.
 * On a narrow window the preview moves above the choices.
 */

const SANS_SPECIMENS: { value: InterfaceSansFont; label: string; stack: string }[] = [
  { value: "geist", label: SANS_FONT_LABELS.geist, stack: '"Geist", system-ui, sans-serif' },
  { value: "system", label: SANS_FONT_LABELS.system, stack: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif' },
  { value: "geist-mono", label: SANS_FONT_LABELS["geist-mono"], stack: '"Geist Mono", ui-monospace, monospace' },
];

const MONO_SPECIMENS: { value: InterfaceMonoFont; label: string; stack: string }[] = [
  { value: "jetbrains", label: "JetBrains Mono", stack: '"JetBrains Mono", ui-monospace, monospace' },
  { value: "geist-mono", label: "Geist Mono", stack: '"Geist Mono", ui-monospace, monospace' },
  { value: "system", label: "System mono", stack: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" },
];

/** Keys typed into a field, or inside a dialog or menu, belong there, not to the page shortcuts. */
function isShortcutBlocked(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return true;
  return target.closest("[role='dialog'], [role='alertdialog'], [role='menu'], [role='listbox']") != null;
}

const ZOOM_CHOICES = [80, 90, 100, 110, 120, 130, 150];

function ZoomRow() {
  const zoom = useAppZoom();
  const choices = ZOOM_CHOICES.includes(zoom) ? ZOOM_CHOICES : [...ZOOM_CHOICES, zoom].sort((left, right) => left - right);
  return (
    <ModernRow
      anchor="zoom"
      title="Zoom"
      hint={`${modifierChordLabel("+")} and ${modifierChordLabel("-")} change it from any page.`}
      control={(
        <SettingsSelect
          ariaLabel="Zoom"
          value={String(zoom)}
          onChange={(next) => setAppZoom(Number(next))}
          options={choices.map((value) => ({ value: String(value), label: `${value}%` }))}
        />
      )}
    />
  );
}

export function AppearanceSection() {
  const streamerMode = useStreamerMode();
  const windowOnly = useStreamerModeWindowOnly();
  const resetThemeAndChatFontDefaults = useAppStore((s) => s.resetThemeAndChatFontDefaults);
  const [customizerOpen, setCustomizerOpen] = useState(false);
  const interfacePreferences = useAppStore((s) => s.interfacePreferences);
  const terminalPreferences = useAppStore((s) => s.terminalPreferences);
  const setInterfacePreferences = useAppStore((s) => s.setInterfacePreferences);
  const setTheme = useAppStore((s) => s.setTheme);
  const mode = useAppStore((s) => s.theme);
  const setScene = useSetScene();
  const { activeMode, choose } = useThemeMode();
  const scheduleSummary = useAppearanceScheduleSummary();

  // A few single-key shortcuts while this page is open, as on a playground:
  // r = a random theme, b = shuffle the background, m = cycle the mode.
  usePageKeydown((event) => {
    if (customizerOpen) return;
    if (event.metaKey || event.ctrlKey || event.altKey || isShortcutBlocked(event.target)) return;
    const key = event.key.toLowerCase();
    if (key === "r") {
      const family = ADE_THEME_FAMILIES[Math.floor(Math.random() * ADE_THEME_FAMILIES.length)];
      if (family) setTheme(family[mode].id);
    } else if (key === "b") {
      const scene = useAppStore.getState().interfacePreferences.scene ?? DEFAULT_SCENE_PREFERENCES;
      if (scene.mode !== "shuffle") setScene({ mode: "shuffle" });
      reshuffleScene();
    } else if (key === "m") {
      const order: ThemeMode[] = ["system", "light", "dark"];
      choose(order[(order.indexOf(activeMode ?? "dark") + 1) % order.length]!);
    } else {
      return;
    }
    event.preventDefault();
  }, { enabled: !customizerOpen });

  const resetAll = () => {
    resetThemeAndChatFontDefaults();
    // Resetting is a choice, so it is kept as is on reload rather than read as the untouched default.
    // The web client's default is the untouched one, with its own loader and light-theme veil.
    const scene = defaultScenePreferences();
    setInterfacePreferences({
      sansFont: "geist",
      monoFont: "jetbrains",
      scene: { ...scene, choiceMade: !isWebDefaultScene(scene) },
    });
  };

  const handleReset = async () => {
    const ok = await confirmDialog({
      title: "Reset appearance?",
      message: `This restores the ${BRAND.NAME} dark theme, interface and code fonts, default background, and chat font defaults. Zoom, motion, and terminal text do not change.`,
      confirmLabel: "Reset appearance",
    });
    if (ok) resetAll();
  };

  const codeFontLabel = MONO_SPECIMENS.find((option) => option.value === interfacePreferences.monoFont)?.label ?? "JetBrains Mono";
  const terminalFontLabel =
    TERMINAL_FONT_FAMILY_OPTIONS.find((option) => option.value === terminalPreferences.fontFamily)?.label
    ?? (terminalPreferences.fontFamily.split(",")[0]?.replace(/["']/g, "").trim() || "Custom");
  const terminalSummary = `${terminalFontLabel}, ${terminalPreferences.fontSize.toFixed(1).replace(/\.0$/, "")}px`;

  return (
    <>
      <div className="ade-appearance">
        <div className="ade-ap-layout">
          <div className="ade-ap-main ade-settings-stack">
            <SharedSettingsButton group="look" setting="This look">
              {(button) => (
                <ModernRows>
                  <ModernRow
                    title="Use this look on"
                    hint="Theme, background, schedule, fonts and motion. Zoom and terminal text stay on each computer."
                    control={button}
                  />
                </ModernRows>
              )}
            </SharedSettingsButton>

            <ModernSection
              group="Theme"
              anchor="theme"
              title="Theme"
              hint="Light, dark, or auto, plus colors, corners and type for the app, editor and terminal."
              actions={(
                <>
                  <SettingsSectionAction
                    icon={<PaintBrush size={13} />}
                    label="Customize"
                    title="Change colors and save the result as your own theme"
                    onClick={() => setCustomizerOpen(true)}
                  />
                  <ThemeImportExport />
                </>
              )}
            >
              <div className="ade-ap-theme-stack">
                <ModeCards />
                <ThemeGallery compact />
              </div>
            </ModernSection>

            <ModernSection
              group="Background"
              anchor="background"
              title="Background"
              hint="What fills the window behind the top bar, the home screen and new chats."
            >
              <BackgroundPicker />
            </ModernSection>

            <ModernSection group="Interface" title="Interface">
              <ModernRows>
                <ZoomRow />
                <ModernRow
                  anchor="reduce-motion"
                  title="Reduce motion"
                  hint="Turn off animations and transitions everywhere, including the background."
                  control={(
                    <SettingsToggle
                      label="Reduce motion"
                      checked={interfacePreferences.reduceMotion}
                      onChange={(reduceMotion) => setInterfacePreferences({ reduceMotion })}
                    />
                  )}
                />
                <ModernRow
                  anchor="streamer-mode"
                  title="Streamer mode"
                  hint={(
                    <>
                      <span>
                        Hide account details, email addresses, home folders and pairing codes on this device.
                        Check chats, code, terminals and other apps before sharing.
                      </span>
                      <span className="ade-ap-streamer-example">
                        Example · demo@example.com · /Users/demo/project · <span data-streamer-private="">123 456</span>
                      </span>
                    </>
                  )}
                  control={<SettingsToggle label="Streamer mode" checked={streamerMode} onChange={setStreamerMode} />}
                >
                  {windowOnly ? (
                    <div role="status" className="ade-modern-note" data-tone="warn">
                      <WarningCircle size={14} weight="fill" />
                      <div className="ade-modern-note-body">
                        Can't save this setting. It applies only in this window until you reload.
                      </div>
                    </div>
                  ) : null}
                </ModernRow>
              </ModernRows>
            </ModernSection>

            <SettingsMore>
              <SettingsMoreRow
                title="Schedule"
                value={scheduleSummary}
                entryIds={["appearance.schedule"]}
              >
                <div id="schedule" data-settings-anchor="schedule" className="ade-ap-more-pane">
                  <p className="ade-modern-muted">Change the whole look by time of day: theme, mode, background and fonts.</p>
                  <AppearanceScheduleSettings />
                </div>
              </SettingsMoreRow>

              <SettingsMoreRow
                title="Interface font"
                value={SANS_FONT_LABELS[interfacePreferences.sansFont]}
                entryIds={["appearance.interface-font"]}
              >
                <div id="interface-font" data-settings-anchor="interface-font" className="ade-ap-more-pane">
                  <p className="ade-modern-muted">Everything outside code and the terminal.</p>
                  <SpecimenGrid
                    options={SANS_SPECIMENS}
                    value={interfacePreferences.sansFont}
                    onChange={(sansFont) => setInterfacePreferences({ sansFont })}
                    sample="Ship the lane"
                    ariaLabel="Interface font"
                  />
                </div>
              </SettingsMoreRow>

              <SettingsMoreRow
                title="Code font"
                value={codeFontLabel}
                entryIds={["appearance.code-font"]}
              >
                <div id="code-font" data-settings-anchor="code-font" className="ade-ap-more-pane">
                  <p className="ade-modern-muted">Code blocks, diffs and file previews.</p>
                  <SpecimenGrid
                    options={MONO_SPECIMENS}
                    value={interfacePreferences.monoFont}
                    onChange={(monoFont) => setInterfacePreferences({ monoFont })}
                    sample="fn main() {}"
                    ariaLabel="Code font"
                  />
                </div>
              </SettingsMoreRow>

              <SettingsMoreRow
                title="Terminal text"
                value={terminalSummary}
                entryIds={["appearance.terminal"]}
              >
                <div id="terminal-text" data-settings-anchor="terminal-text" className="ade-ap-more-pane">
                  <p className="ade-modern-muted">Work terminals, lane shells and the chat drawer.</p>
                  <TerminalSettings />
                </div>
              </SettingsMoreRow>

              <SettingsMoreRow
                title="Theme files"
                value="Import from VS Code and others"
              >
                <ThemeFilesHelp />
              </SettingsMoreRow>
            </SettingsMore>
          </div>

          <aside className="ade-ap-aside">
            <div className="ade-ap-aside-head">
              <span className="ade-more-title">Preview</span>
              <button
                type="button"
                className="ade-modern-btn"
                data-variant="ghost"
                data-size="sm"
                onClick={() => void handleReset()}
              >
                <ArrowCounterClockwise size={12} weight="bold" /> Reset
              </button>
            </div>
            <AppearancePreview />
            <div className="ade-ap-keys" aria-label="Shortcuts on this page">
              <span><kbd>r</kbd> random theme</span>
              <span><kbd>b</kbd> shuffle background</span>
              <span><kbd>m</kbd> mode</span>
            </div>
          </aside>
        </div>
      </div>

      <ThemeCustomizer open={customizerOpen} onOpenChange={setCustomizerOpen} />
    </>
  );
}

/* ── Mode ───────────────────────────────────────────────────────────── */

function usePalettes(): { light: ResolvedAdeThemePalette; dark: ResolvedAdeThemePalette; active: ResolvedAdeThemePalette } {
  const { family } = useThemeMode();
  const themeId = useAppStore(selectEffectiveThemeId);
  const customThemes = useAppStore((s) => s.customThemes);
  return useMemo(() => {
    const base = family ?? ADE_THEME_FAMILIES[0]!;
    return {
      light: resolveTheme(base.light).palette,
      dark: resolveTheme(base.dark).palette,
      active: resolveTheme(resolveThemeById(themeId, customThemes)).palette,
    };
  }, [family, themeId, customThemes]);
}

function ModeCards() {
  const { activeMode, choose } = useThemeMode();
  const themeId = useAppStore(selectEffectiveThemeId);
  const customThemes = useAppStore((s) => s.customThemes);
  const painted = useMemo(() => resolveThemeById(themeId, customThemes), [themeId, customThemes]);
  const { light, dark } = usePalettes();
  const cards: { mode: ThemeMode; label: string; Icon: typeof Sun }[] = [
    { mode: "light", label: "Light", Icon: Sun },
    { mode: "dark", label: "Dark", Icon: Moon },
    { mode: "system", label: "Auto", Icon: Desktop },
  ];
  return (
    <div>
      <div
        className="ade-ap-grid3"
        role="radiogroup"
        aria-label="Mode"
        onKeyDown={(event) => roveButtons(event, "radio")}
      >
        {cards.map(({ mode, label, Icon }) => {
          const active = activeMode === mode;
          return (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={active}
              tabIndex={active || (activeMode === null && mode === "light") ? 0 : -1}
              className="ade-ap-choice"
              data-active={active}
              onClick={() => choose(mode)}
            >
              <div className="ade-ap-mode-art">
                {mode === "system" ? (
                  <>
                    <div className="ade-ap-split" style={{ clipPath: "polygon(0 0, 100% 0, 0 100%)" }}>
                      <MiniChrome palette={light} />
                    </div>
                    <div className="ade-ap-split" style={{ clipPath: "polygon(100% 0, 100% 100%, 0 100%)" }}>
                      <MiniChrome palette={dark} />
                    </div>
                  </>
                ) : (
                  <MiniChrome palette={mode === "light" ? light : dark} />
                )}
              </div>
              <div className="ade-ap-choice-foot">
                <Icon size={13} />
                <span>{label}</span>
                {active ? <Check size={12} weight="bold" className="ade-ap-check" /> : null}
              </div>
            </button>
          );
        })}
      </div>
      {activeMode === null ? (
        <p className="ade-ap-mode-note">This theme has only a {painted.baseMode} mode.</p>
      ) : null}
    </div>
  );
}

/* ── Background ─────────────────────────────────────────────────────── */

function BackgroundPicker() {
  const scenePrefs = useAppStore((s) => s.interfacePreferences.scene ?? DEFAULT_SCENE_PREFERENCES);
  const setScene = useSetScene();
  const userScenes = useUserScenes();
  const active = useActiveScene();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const { active: palette } = usePalettes();

  const importFiles = async (files: FileList | File[] | null) => {
    const list = files ? Array.from(files).filter((file) => file.type.startsWith("image/")) : [];
    if (list.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      let last: string | null = null;
      for (const file of list) last = (await addUserScene(file)).id;
      if (last) setScene({ mode: "image", imageId: last });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add that picture");
    } finally {
      setBusy(false);
    }
  };

  const hiDpi = useSyncExternalStore(subscribeHiDpi, readHiDpi);
  const screen = useScreenPixels();
  const pickedId = scenePrefs.mode === "image" ? scenePrefs.imageId : null;
  // The web client's default has a stronger veil in a light theme, also while its picture is not on show.
  const theme = useAppStore((s) => s.theme);
  const dim = isWebDefaultScene(scenePrefs) ? webDefaultDim(theme) : scenePrefs.dim;
  const usingPicture = scenePrefs.mode === "image" || scenePrefs.mode === "shuffle";
  const hasMatchedScene =
    scenePrefs.mode === "plain"
    || scenePrefs.mode === "gradient"
    || scenePrefs.mode === "shuffle"
    || BUNDLED_SCENES.some((scene) => scene.id === pickedId)
    || userScenes.some((scene) => scene.id === pickedId);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div className="ade-ap-scenes">
        <div
          role="radiogroup"
          aria-label="Background"
          style={{ display: "contents" }}
          onKeyDown={(event) => roveButtons(event, "radio")}
        >
        <button
          type="button"
          role="radio"
          aria-checked={scenePrefs.mode === "plain"}
          tabIndex={scenePrefs.mode === "plain" || !hasMatchedScene ? 0 : -1}
          className="ade-ap-scene"
          data-active={scenePrefs.mode === "plain"}
          onClick={() => setScene({ mode: "plain" })}
        >
          <div className="ade-ap-scene-art" style={{ background: palette.bg }} />
          <SceneLabel name="Plain" sub="Theme colors, still" active={scenePrefs.mode === "plain"} />
        </button>

        <button
          type="button"
          role="radio"
          aria-checked={scenePrefs.mode === "gradient"}
          tabIndex={scenePrefs.mode === "gradient" ? 0 : -1}
          className="ade-ap-scene"
          data-active={scenePrefs.mode === "gradient"}
          onClick={() => setScene({ mode: "gradient" })}
        >
          <div
            className="ade-ap-scene-art"
            style={{ background: gradientSceneBackground(palette) }}
          />
          <SceneLabel name="Gradient" sub="Animated, from the theme" active={scenePrefs.mode === "gradient"} />
        </button>

        <button
          type="button"
          role="radio"
          aria-checked={scenePrefs.mode === "shuffle"}
          tabIndex={scenePrefs.mode === "shuffle" ? 0 : -1}
          className="ade-ap-scene"
          data-active={scenePrefs.mode === "shuffle"}
          onClick={() => {
            if (scenePrefs.mode === "shuffle") reshuffleScene();
            else setScene({ mode: "shuffle" });
          }}
          title={scenePrefs.mode === "shuffle" ? "Pick another picture now" : "A new picture on a schedule"}
        >
          <div className="ade-ap-scene-art ade-ap-scene-mosaic">
            {[...new Set([...BUNDLED_SCENES.filter((scene) => sceneFitsScreen(scene, screen)), ...BUNDLED_SCENES])].slice(0, 4).map((scene) => (
              <img key={scene.id} src={scene.thumb} alt="" draggable={false} style={{ objectPosition: scene.position }} />
            ))}
            <span className="ade-ap-scene-badge"><Shuffle size={13} weight="bold" /></span>
          </div>
          <SceneLabel
            name="Shuffle"
            sub={scenePrefs.mode === "shuffle" && active.kind === "image" ? `Now: ${active.name}` : "New picture each launch"}
            active={scenePrefs.mode === "shuffle"}
          />
        </button>

        {BUNDLED_SCENES.map((scene) => (
          <button
            key={scene.id}
            type="button"
            role="radio"
            aria-checked={pickedId === scene.id}
            tabIndex={pickedId === scene.id ? 0 : -1}
            className="ade-ap-scene"
            data-active={pickedId === scene.id}
            onClick={() => setScene({ mode: "image", imageId: scene.id })}
          >
            <div className="ade-ap-scene-art">
              <img src={scene.thumb} alt="" draggable={false} style={{ objectPosition: scene.position }} />
            </div>
            <SceneLabel
              name={scene.name}
              sub={sceneFitsScreen(scene, screen) ? "Fits this screen" : "Made for other screens"}
              active={pickedId === scene.id}
            />
          </button>
        ))}

        {userScenes.map((scene) => (
          <UserSceneTile
            key={scene.id}
            id={scene.id}
            name={scene.name}
            active={pickedId === scene.id}
            onPick={() => setScene({ mode: "image", imageId: scene.id })}
            onRemove={async () => {
              const ok = await confirmDialog({
                title: `Remove “${scene.name}”?`,
                message: "This removes the picture from this computer.",
                confirmLabel: "Remove",
                destructive: true,
              });
              if (!ok) return;
              if (pickedId === scene.id) setScene({ mode: "gradient", imageId: null });
              removeUserScene(scene.id).catch((err: unknown) => {
                setError(err instanceof Error ? err.message : "Could not remove that picture");
              });
            }}
          />
        ))}
        </div>

        <button
          type="button"
          className="ade-ap-scene ade-ap-scene-add"
          data-drag={dragOver || undefined}
          onClick={() => fileRef.current?.click()}
          onDragOver={(event) => {
            event.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragOver(false);
            void importFiles(event.dataTransfer.files);
          }}
          disabled={busy}
        >
          <div className="ade-ap-scene-art">
            <span className="ade-ap-add-icon">{busy ? <ImageSquare size={18} /> : <Plus size={18} />}</span>
          </div>
          <SceneLabel name={busy ? "Adding…" : "Your picture"} sub="Click or drop a file" active={false} />
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(event) => {
            void importFiles(event.target.files);
            event.target.value = "";
          }}
        />
      </div>

      {error ? (
        <Banner
          layout="inline"
          model={{
            id: "appearance-scene-add-error",
            tone: "error",
            title: error,
            report: { surface: "appearance_scene_add" },
            dismiss: { onDismiss: () => setError(null) },
          }}
        />
      ) : null}

      {scenePrefs.mode === "shuffle" ? (
        <ShuffleOptions
          every={scenePrefs.shuffleEvery}
          exclude={scenePrefs.shuffleExclude}
          include={scenePrefs.shuffleInclude}
          screen={screen}
          userScenes={userScenes}
          activeId={active.kind === "image" ? active.id : null}
          onEvery={(shuffleEvery) => setScene({ shuffleEvery })}
          onPool={(shuffleExclude, shuffleInclude) => setScene({ shuffleExclude, shuffleInclude })}
        />
      ) : null}

      {usingPicture ? (
        <ModernRows>
          <ModernRow
            title="App colors"
            control={(
              <SettingsSegmented
                ariaLabel="Whether the picture sets the app's colors"
                value={scenePrefs.matchTheme ? "picture" : "theme"}
                options={SCENE_COLOR_OPTIONS}
                onChange={(next) => setScene({ matchTheme: next === "picture" })}
              />
            )}
          />
          <ModernRow
            title="Show"
            hint={!scenePrefs.showImage ? "The animated gradient takes its colors from the picture." : undefined}
            control={(
              <SettingsSegmented
                ariaLabel="How the picture shows"
                value={scenePrefs.showImage ? "picture" : "colors"}
                options={SCENE_SHOW_OPTIONS}
                onChange={(next) => setScene({ showImage: next === "picture" })}
              />
            )}
          />
          {scenePrefs.showImage ? (
            <>
              <ModernRow
                title="Texture"
                hint={scenePrefs.texture === "dots" && !hiDpi ? "Halftone only shows on high-resolution (2x) screens." : undefined}
                control={(
                  <SettingsSegmented
                    ariaLabel="Texture"
                    value={scenePrefs.texture}
                    options={SCENE_TEXTURE_OPTIONS}
                    onChange={(texture) => setScene({ texture })}
                  />
                )}
              />
              <ModernRow
                title="Veil"
                hint="How much the theme softens the picture."
                control={(
                  <SettingsSlider
                    ariaLabel="How much the theme veils the picture"
                    min={0}
                    max={maxSceneDim()}
                    step={2}
                    value={dim}
                    valueLabel={`${dim}%`}
                    onChange={(dim) => setScene({ dim })}
                  />
                )}
              />
            </>
          ) : null}
        </ModernRows>
      ) : null}
    </div>
  );
}

const SCENE_COLOR_OPTIONS: readonly SegmentedOption<"picture" | "theme">[] = [
  { value: "picture", label: "From picture" },
  { value: "theme", label: "From theme" },
];

const SCENE_SHOW_OPTIONS: readonly SegmentedOption<"picture" | "colors">[] = [
  { value: "picture", label: "Picture" },
  { value: "colors", label: "Colors only" },
];

const SCENE_TEXTURE_OPTIONS: readonly SegmentedOption<SceneTexture>[] = [
  { value: "none", label: "None" },
  { value: "dots", label: "Halftone" },
  { value: "grain", label: "Grain" },
];

const SHUFFLE_EVERY_OPTIONS: readonly SegmentedOption<SceneShuffleEvery>[] = [
  { value: "wake", label: "On wake" },
  { value: "launch", label: "Each launch" },
  { value: "hour", label: "Hourly" },
  { value: "day", label: "Daily" },
];

/**
 * Shuffle's own settings: when it changes, and which pictures are in the
 * rotation. By default that is every picture sized for this screen plus the
 * user's own (`inShuffle`); any picture can be put in or left out, and a new
 * picture that fits joins on its own.
 */
function ShuffleOptions({
  every,
  exclude,
  include,
  screen,
  userScenes,
  activeId,
  onEvery,
  onPool,
}: {
  every: SceneShuffleEvery;
  exclude: string[];
  include: string[];
  screen: ScreenPixels;
  userScenes: { id: string; name: string }[];
  activeId: string | null;
  onEvery: (next: SceneShuffleEvery) => void;
  onPool: (exclude: string[], include: string[]) => void;
}) {
  const pictures: { id: string; name: string; src: string | null; position: string }[] = [
    ...BUNDLED_SCENES.map((scene) => ({ id: scene.id, name: scene.name, src: scene.thumb, position: scene.position })),
    ...userScenes.map((scene) => ({ id: scene.id, name: scene.name, src: null, position: "50% 50%" })),
  ];
  const pool: ShufflePrefs = { shuffleExclude: exclude, shuffleInclude: include };
  const included = pictures.filter((picture) => inShuffle(picture.id, pool, screen)).length;
  const toggle = (id: string) => {
    // Null would leave nothing to shuffle; keep at least one.
    const next = toggledShufflePool(id, pool, screen, pictures.map((picture) => picture.id));
    if (next) onPool(next.shuffleExclude, next.shuffleInclude);
  };
  return (
    <ModernRows>
      <ModernRow
        title="Change picture"
        control={(
          <SettingsSegmented
            ariaLabel="When shuffle changes the picture"
            value={every}
            options={SHUFFLE_EVERY_OPTIONS}
            onChange={onEvery}
          />
        )}
      />
      <ModernRow
        title="In the shuffle"
        hint={`${included} of ${pictures.length} pictures`}
        control={(
          <div className="ade-ap-shuffle-actions">
            {included < pictures.length ? (
              <button
                type="button"
                className="ade-modern-btn"
                data-size="sm"
                data-variant="ghost"
                onClick={() => onPool([], pictures.map((picture) => picture.id))}
              >
                Include all
              </button>
            ) : null}
            {exclude.length > 0 || include.length > 0 ? (
              <button
                type="button"
                className="ade-modern-btn"
                data-size="sm"
                data-variant="ghost"
                onClick={() => onPool([], [])}
                title="Every picture sized for this screen, plus your own"
              >
                Best for this screen
              </button>
            ) : null}
            <button type="button" className="ade-modern-btn" data-size="sm" onClick={() => reshuffleScene()}>
              <Shuffle size={12} weight="bold" /> Shuffle now
            </button>
          </div>
        )}
      >
        <div className="ade-ap-shuffle-grid" role="group" aria-label="Pictures in the shuffle">
          {pictures.map((picture) => {
            const on = inShuffle(picture.id, pool, screen);
            return (
              <button
                key={picture.id}
                type="button"
                role="checkbox"
                aria-checked={on}
                className="ade-ap-shuffle-item"
                data-on={on || undefined}
                data-current={picture.id === activeId || undefined}
                onClick={() => toggle(picture.id)}
                title={on ? `${picture.name}: in the shuffle` : `${picture.name}: left out`}
              >
                <span className="ade-ap-shuffle-thumb">
                  {picture.src ? <img src={picture.src} alt="" draggable={false} style={{ objectPosition: picture.position }} /> : <UserSceneThumb id={picture.id} />}
                  <span className="ade-ap-shuffle-check" aria-hidden>{on ? <Check size={10} weight="bold" /> : null}</span>
                </span>
                <span className="ade-ap-shuffle-name">{picture.name}</span>
              </button>
            );
          })}
        </div>
      </ModernRow>
    </ModernRows>
  );
}

function SceneLabel({ name, sub, active }: { name: string; sub: string; active: boolean }) {
  return (
    <div className="ade-ap-scene-label">
      <span className="ade-ap-scene-name">{name}</span>
      {active ? <Check size={11} weight="bold" className="ade-ap-check" /> : null}
      <span className="ade-ap-scene-sub">{sub}</span>
    </div>
  );
}

function UserSceneTile({
  id,
  name,
  active,
  onPick,
  onRemove,
}: {
  id: string;
  name: string;
  active: boolean;
  onPick: () => void;
  onRemove: () => void | Promise<void>;
}) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void userSceneUrl(id).then((next) => {
      if (!cancelled) setUrl(next);
    });
    return () => {
      cancelled = true;
    };
  }, [id]);
  return (
    <div className="ade-ap-scene-wrap">
      <button
        type="button"
        role="radio"
        aria-checked={active}
        tabIndex={active ? 0 : -1}
        className="ade-ap-scene"
        data-active={active}
        onClick={onPick}
      >
        <div className="ade-ap-scene-art">{url ? <img src={url} alt="" draggable={false} /> : null}</div>
        <SceneLabel name={name} sub="Yours" active={active} />
      </button>
      <button
        type="button"
        className="ade-ap-scene-remove"
        aria-label={`Remove ${name}`}
        title="Remove"
        onClick={() => void onRemove()}
      >
        <X size={10} weight="bold" />
      </button>
    </div>
  );
}

/* ── Type ───────────────────────────────────────────────────────────── */

function SpecimenGrid<T extends string>({
  options,
  value,
  onChange,
  sample,
  ariaLabel,
}: {
  options: { value: T; label: string; stack: string }[];
  value: T;
  onChange: (next: T) => void;
  sample: string;
  ariaLabel: string;
}) {
  return (
    <div
      className="ade-ap-grid3"
      role="radiogroup"
      aria-label={ariaLabel}
      onKeyDown={(event) => roveButtons(event, "radio")}
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={active ? 0 : -1}
            className="ade-ap-choice ade-ap-specimen"
            data-active={active}
            onClick={() => onChange(option.value)}
          >
            <span className="ade-ap-specimen-big" style={{ fontFamily: option.stack }}>Aa 0123</span>
            <span className="ade-ap-specimen-sample" style={{ fontFamily: option.stack }}>{sample}</span>
            <span className="ade-ap-specimen-name">
              {option.label}
              {active ? <Check size={11} weight="bold" className="ade-ap-check" /> : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/* ── Preview ────────────────────────────────────────────────────────── */

/**
 * The live preview: a small ADE window. It is painted with the app's own CSS
 * variables, so it is always exactly the active theme; the backdrop is the
 * active scene's picture (veiled and textured the same way) or the theme mesh.
 *
 * While a theme swatch is pointed at or focused, the window shows that theme
 * instead: its variables are set on the preview alone (with `data-theme` for
 * its base tokens), so the app keeps the active theme until a click.
 */
function AppearancePreview() {
  const scene = useActiveScene();
  const themeId = useAppStore(selectEffectiveThemeId);
  const customThemes = useAppStore((s) => s.customThemes);
  const sansFont = useAppStore((s) => s.interfacePreferences.sansFont);
  const hoveredId = useHoveredThemeId();
  const previewing = hoveredId != null && hoveredId !== themeId;
  const painted = useMemo(
    () => resolveThemeById(previewing ? hoveredId : themeId, customThemes),
    [customThemes, hoveredId, previewing, themeId],
  );
  const resolved = useMemo(() => resolveTheme(painted), [painted]);
  const palette = resolved.palette;
  const sceneLabel = sceneStatus(scene);
  // Leaving Appearance mid-hover must not leave a preview behind.
  useEffect(() => clearThemeHoverPreview, []);

  return (
    <div className="ade-ap-preview" data-active-theme={painted.id} data-previewing={previewing || undefined}>
      <div
        className="ade-ap-preview-stage"
        data-theme={previewing ? painted.baseMode : undefined}
        data-kit-theme-scope={previewing ? (scene.kind === "image" && scene.showImage ? "image" : "flat") : undefined}
        style={previewing ? (resolved.cssVars as React.CSSProperties) : undefined}
      >
        <PreviewBackdrop scene={scene} palette={palette} baseMode={painted.baseMode} />
        <div className="ade-ap-preview-top">
          <span className="ade-ap-dots"><i /><i /><i /></span>
          <span className="ade-ap-preview-tab">{BRAND.NAME}</span>
          <span className="ade-ap-preview-tab" data-dim="true">New tab</span>
        </div>
        <div className="ade-ap-preview-hero">
          {scene.kind === "image" && scene.showImage ? null : <AdeWordmark alt="" className="ade-ap-preview-logo" draggable={false} />}
          <div className="ade-ap-preview-transcript" aria-hidden>
            <div className="ade-ap-preview-user">Make the flaky e2e test pass</div>
            <div className="ade-ap-preview-worklog"><span className="kit-dot" data-state="ok" />Ran <code>npm test</code> · 2 files changed</div>
            <div className="ade-ap-preview-reply">Fixed the race in <code>waitForIdle</code>. All 48 tests pass.</div>
          </div>
          <div className="ade-ap-preview-composer">
            <span className="ade-ap-preview-placeholder">Describe a task…</span>
            <div className="ade-ap-preview-composer-row">
              <span className="ade-ap-preview-pill"><i style={{ background: "#D97757" }} />Opus</span>
              <span className="ade-ap-preview-pill">Auto</span>
              <span className="ade-ap-preview-send" />
            </div>
          </div>
        </div>
        <div className="ade-ap-preview-cards">
          <div className="kit-card">
            <div className="kit-card-head" style={{ height: 30, fontSize: 11 }}>Usage</div>
            <div className="kit-card-body" style={{ display: "flex", flexDirection: "column", gap: 7 }}>
              {[
                ["Claude", 56],
                ["Codex", 31],
                ["Cursor", 88],
              ].map(([name, pct]) => (
                <div key={name} className="ade-ap-preview-meter">
                  <span>{name}</span>
                  <div className="kit-meter" data-level={Number(pct) >= 80 ? "warn" : undefined}>
                    <span style={{ width: `${pct}%` }} />
                  </div>
                  <b className="kit-num">{pct}%</b>
                </div>
              ))}
            </div>
          </div>
          <div className="kit-card">
            <div className="kit-card-head" style={{ height: 30, fontSize: 11 }}>Running</div>
            <div className="kit-card-body" style={{ display: "flex", gap: 10 }}>
              <div className="ade-ap-preview-run"><span className="kit-dot" data-state="ok" />Tune judge</div>
              <div className="ade-ap-preview-run"><span className="kit-dot" data-state="warn" />Fix flaky e2e</div>
            </div>
          </div>
        </div>
      </div>
      <div className="ade-ap-preview-foot">
        <span className="ade-ap-preview-meta">
          {previewing
            ? `Preview · ${painted.name}`
            : painted.name.toLowerCase().includes(painted.baseMode)
              ? painted.name
              : `${painted.name} · ${painted.baseMode}`}
        </span>
        <span className="ade-ap-preview-meta">{sceneLabel} · {SANS_FONT_LABELS[sansFont]}</span>
      </div>
    </div>
  );
}

function sceneStatus(scene: ActiveScene): string {
  if (scene.kind === "plain") return "Plain";
  if (scene.kind === "gradient") return "Gradient";
  return scene.showImage ? scene.name : `${scene.name} colors`;
}

function PreviewBackdrop({ scene, palette, baseMode }: {
  scene: ActiveScene;
  palette: ResolvedAdeThemePalette;
  /** The mode of the theme in the preview, which may not be the active one. */
  baseMode: "dark" | "light";
}) {
  const mode = useAppStore((s) => s.theme);
  // Plain is the theme's flat background: no mesh, so no radial gradients.
  if (scene.kind === "plain") return <div className="ade-ap-preview-bg" style={{ background: palette.bg }} />;
  if (scene.kind === "image" && scene.showImage && scene.url) {
    const dim = scene.webDefault ? webDefaultDim(baseMode) : scene.dim;
    return (
      <div className="ade-ap-preview-bg">
        <img src={scene.url} alt="" draggable={false} style={{ objectPosition: scene.position }} />
        <div style={{ position: "absolute", inset: 0, background: `color-mix(in srgb, var(--color-bg) ${dim}%, transparent)` }} />
        {scene.texture === "dots" ? <div className="ade-ap-preview-dots" /> : null}
      </div>
    );
  }
  // The same ramp the window mesh paints, light or dark.
  const ramp =
    scene.kind === "image" && scene.palette
      ? backdropThemeFromScene(scene.palette, mode).colors.map(
          ([r, g, b]) => `rgb(${Math.round(r * 255)} ${Math.round(g * 255)} ${Math.round(b * 255)})`,
        )
      : null;
  const deep = ramp?.[1] ?? palette.accentDeep;
  const bright = ramp?.[3] ?? palette.accent;
  const glow = ramp?.[4] ?? palette.accentBright;
  const base = ramp?.[0] ?? palette.bg;
  return (
    <div
      className="ade-ap-preview-bg"
      style={{
        background: `radial-gradient(110% 80% at 15% 10%, color-mix(in srgb, ${deep} 80%, transparent), transparent 60%), radial-gradient(90% 80% at 90% 30%, color-mix(in srgb, ${glow} 40%, transparent), transparent 55%), radial-gradient(120% 90% at 60% 100%, color-mix(in srgb, ${bright} 55%, transparent), transparent 60%), ${base}`,
      }}
    />
  );
}

// The halftone texture draws only at 2x and above (see `styles/scene.css`).
// Live, so dragging the window to another display updates the hint.
const HI_DPI_QUERY = "(min-resolution: 2dppx)";

function subscribeHiDpi(onChange: () => void): () => void {
  const media = window.matchMedia?.(HI_DPI_QUERY);
  media?.addEventListener?.("change", onChange);
  return () => media?.removeEventListener?.("change", onChange);
}

function readHiDpi(): boolean {
  return window.matchMedia?.(HI_DPI_QUERY).matches ?? true;
}
