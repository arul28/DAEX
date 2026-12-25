import React, { useMemo, useState } from "react";
import { MagnifyingGlass, Moon, Sun } from "@phosphor-icons/react";
import { selectEffectiveThemeId, useAppStore, type ThemeId } from "../../state/appStore";
import {
  ADE_THEME_FAMILIES,
  THEME_COLLECTIONS,
  resolveTheme,
  themeFamilyForId,
  type AdeTheme,
  type AdeThemeFamily,
} from "../../../shared/theme";
import { COLORS, SANS_FONT } from "../lanes/laneDesignTokens";
import { clearThemeHoverPreview, themeHoverPreviewProps } from "./themeHoverPreview";
import { roveButtons } from "./primitives";

/**
 * The theme picker, as two independent choices.
 *
 * The mode (Auto, Light, Dark) picks which variant of a family is painted; the
 * family picks the colours. Every shipped family has both variants, so one
 * choice never undoes the other. A custom theme has one mode; choosing a mode
 * while one is active moves back to the ADE family.
 *
 * `ThemeGallery` is the grid of families, each a swatch split on the diagonal
 * into its light and dark variants.
 */

type Mode = "system" | ThemeId;

const ADE_FAMILY = ADE_THEME_FAMILIES[0]!;

function useThemeSelection() {
  const themeId = useAppStore((s) => s.themeId);
  const effectiveId = useAppStore(selectEffectiveThemeId);
  const followsSystem = useAppStore((s) => s.themeFollowsSystem);
  const mode = useAppStore((s) => s.theme);
  const customThemes = useAppStore((s) => s.customThemes);
  const setTheme = useAppStore((s) => s.setTheme);
  const setThemeFollowsSystem = useAppStore((s) => s.setThemeFollowsSystem);
  const family = themeFamilyForId(themeId);
  return { themeId, effectiveId, followsSystem, mode, customThemes, setTheme, setThemeFollowsSystem, family };
}

export type ThemeMode = Mode;

/**
 * The mode switch on its own: which of Auto / Light / Dark is active (null for
 * a single-mode custom theme) and how to pick one. A custom theme falls back to
 * the ADE family.
 */
export function useThemeMode(): { activeMode: Mode | null; choose: (next: Mode) => void; family: AdeThemeFamily | null } {
  const { followsSystem, mode, family, setTheme, setThemeFollowsSystem } = useThemeSelection();
  const activeMode: Mode | null = !family ? null : followsSystem ? "system" : mode;
  const choose = (next: Mode) => {
    if (next === "system") {
      if (!family) setTheme(ADE_FAMILY.dark.id);
      setThemeFollowsSystem(true);
      return;
    }
    setThemeFollowsSystem(false);
    setTheme((family ?? ADE_FAMILY)[next].id);
  };
  return { activeMode, choose, family: family ?? null };
}

/** One half of a swatch, drawn from its variant's own palette. */
function SwatchHalf({
  theme,
  side,
  active,
  onPick,
}: {
  theme: AdeTheme;
  side: "light" | "dark";
  active: boolean;
  onPick: () => void;
}) {
  const p = useMemo(() => resolveTheme(theme).palette, [theme]);
  const isLight = side === "light";
  const hint = flairHint(theme, p.accent, p.fg);
  return (
    <button
      type="button"
      aria-label={`Use ${theme.name}`}
      aria-pressed={active}
      className="ade-swatch-half"
      data-side={side}
      onClick={onPick}
      {...themeHoverPreviewProps(theme.id)}
      style={{ background: `linear-gradient(${isLight ? "160deg" : "340deg"}, ${p.surface}, ${p.bg})` }}
    >
      {/* A hint of the UI: an accent control and a line of text. */}
      <span
        className="ade-swatch-hint"
        style={isLight ? { top: 11, left: 11 } : { bottom: 11, right: 11, flexDirection: "row-reverse" }}
      >
        <span style={{ width: 9, height: 9, borderRadius: hint.radius, background: p.accent, boxShadow: hint.shadow, flexShrink: 0 }} />
        <span style={{ width: 26, height: 4, borderRadius: hint.radius, background: p.fg, opacity: 0.35 }} />
      </span>
      {active ? (
        <span
          aria-hidden
          className="ade-swatch-mark"
          style={isLight ? { bottom: 8, left: 8, color: p.fg } : { top: 8, right: 8, color: p.fg }}
        >
          {isLight ? <Sun size={10} weight="bold" /> : <Moon size={10} weight="bold" />}
        </span>
      ) : null}
    </button>
  );
}

/**
 * How a theme's shape shows in its swatch: the accent dot takes the theme's
 * corner and its depth, so a square, hard-shadowed theme looks it before it is
 * picked.
 */
function flairHint(theme: AdeTheme, accent: string, fg: string): { radius: number; shadow: string } {
  const flair = theme.flair;
  const radius = flair?.radius === "sharp" ? 1 : flair?.radius === "round" ? 999 : flair?.radius === "soft" ? 4 : 999;
  const shadow =
    flair?.shadow === "hard"
      ? `2px 2px 0 0 ${flair.shadowColor ?? fg}`
      : flair?.shadow === "glow"
        ? `0 0 7px 1px ${accent}`
        : "none";
  return { radius, shadow };
}

function FamilyTile({
  family,
  active,
  effectiveId,
  onSelect,
  onPickVariant,
  previewThemeId,
}: {
  family: AdeThemeFamily;
  active: boolean;
  effectiveId: string;
  onSelect: () => void;
  onPickVariant: (theme: AdeTheme) => void;
  /** The variant a click on the name would apply, previewed while pointed at. */
  previewThemeId: string;
}) {
  const lightAccent = useMemo(() => resolveTheme(family.light).palette.accent, [family]);
  const darkAccent = useMemo(() => resolveTheme(family.dark).palette.accent, [family]);
  return (
    <div className="ade-swatch-tile" data-active={active} data-theme-family={family.id}>
      <div className="ade-swatch">
        <SwatchHalf theme={family.light} side="light" active={active && effectiveId === family.light.id} onPick={() => onPickVariant(family.light)} />
        <SwatchHalf theme={family.dark} side="dark" active={active && effectiveId === family.dark.id} onPick={() => onPickVariant(family.dark)} />
      </div>
      <button
        type="button"
        aria-pressed={active}
        aria-label={`Use the ${family.name} theme`}
        className="ade-swatch-name"
        onClick={onSelect}
        {...themeHoverPreviewProps(previewThemeId)}
      >
        <span>{family.name}</span>
        <span aria-hidden style={{ display: "inline-flex", gap: 3, marginLeft: "auto" }}>
          <span className="ade-swatch-dot" style={{ background: lightAccent }} />
          <span className="ade-swatch-dot" style={{ background: darkAccent }} />
        </span>
      </button>
    </div>
  );
}

function CustomTile({
  theme,
  active,
  onSelect,
  asRadio = false,
  tabIndex,
}: {
  theme: AdeTheme;
  active: boolean;
  onSelect: () => void;
  asRadio?: boolean;
  tabIndex?: number;
}) {
  const hoverPreview = themeHoverPreviewProps(theme.id);
  const p = useMemo(() => resolveTheme(theme).palette, [theme]);
  const badge = theme.source === "vscode" ? "VS Code" : theme.source === "imported" ? "Imported" : "Custom";
  return (
    <div className="ade-swatch-tile" data-active={active} {...hoverPreview}>
      <div className="ade-swatch">
        <button
          type="button"
          role={asRadio ? "radio" : undefined}
          aria-checked={asRadio ? active : undefined}
          aria-pressed={asRadio ? undefined : active}
          tabIndex={asRadio ? tabIndex : undefined}
          aria-label={`Use ${theme.name}`}
          className="ade-swatch-single"
          onClick={onSelect}
          style={{ background: `linear-gradient(160deg, ${p.surface}, ${p.bg})` }}
        >
          <span className="ade-swatch-hint" style={{ top: 11, left: 11 }}>
            <span style={{ width: 9, height: 9, borderRadius: 999, background: p.accent, flexShrink: 0 }} />
            <span style={{ width: 26, height: 4, borderRadius: 999, background: p.fg, opacity: 0.35 }} />
          </span>
        </button>
      </div>
      <button
        type="button"
        aria-pressed={active}
        tabIndex={asRadio ? -1 : undefined}
        className="ade-swatch-name"
        onClick={onSelect}
      >
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{theme.name}</span>
        <span style={{ marginLeft: "auto", fontSize: 10.5, color: COLORS.textDim, flexShrink: 0 }}>{badge}</span>
      </button>
    </div>
  );
}

/** Everything the search matches on, as one lower-case string per family. */
function familySearchText(entry: AdeThemeFamily): string {
  const collection = THEME_COLLECTIONS.find((item) => item.id === entry.collection)?.label ?? "";
  return [
    entry.name,
    entry.dark.name,
    entry.light.name,
    entry.dark.description,
    entry.light.description,
    collection,
    ...entry.tags,
  ].join(" ").toLowerCase();
}

/** Every word in the query must appear in the entry, so "warm serif" narrows. */
function matchesSearch(text: string, needle: string): boolean {
  return !needle || needle.split(/\s+/).every((word) => text.includes(word));
}

/**
 * A family as one small circle, split on the diagonal into its light and dark
 * variants, with the accent as a dot — the compact picker. Clicking the circle
 * keeps the current mode; the active family wears a ring.
 */
function FamilySwatchDot({
  family,
  active,
  tabIndex,
  onSelect,
  previewThemeId,
}: {
  family: AdeThemeFamily;
  active: boolean;
  tabIndex: number;
  onSelect: () => void;
  /** The variant a click would apply, previewed while pointed at or focused. */
  previewThemeId: string;
}) {
  const light = useMemo(() => resolveTheme(family.light).palette, [family]);
  const dark = useMemo(() => resolveTheme(family.dark).palette, [family]);
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      tabIndex={tabIndex}
      className="ade-swatch-dot-tile"
      data-active={active}
      data-theme-family={family.id}
      aria-label={`Use the ${family.name} theme`}
      title={family.name}
      onClick={onSelect}
      {...themeHoverPreviewProps(previewThemeId)}
    >
      <span
        className="ade-swatch-dot-circle"
        style={{ background: `linear-gradient(135deg, ${light.bg} 0 50%, ${dark.bg} 50% 100%)` }}
      >
        <span className="ade-swatch-dot-accent" style={{ background: light.accent, left: "24%", top: "24%" }} />
        <span className="ade-swatch-dot-accent" style={{ background: dark.accent, right: "24%", bottom: "24%" }} />
      </span>
      <span className="ade-swatch-dot-name">{family.name}</span>
    </button>
  );
}

export function ThemeGallery({ compact = false }: { compact?: boolean } = {}) {
  const { themeId, effectiveId, mode, customThemes, family, setTheme, setThemeFollowsSystem } = useThemeSelection();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();

  const searchable = useMemo(() => ADE_THEME_FAMILIES.map((entry) => ({ entry, text: familySearchText(entry) })), []);
  const visible = useMemo(
    () => searchable.filter(({ text }) => matchesSearch(text, needle)),
    [searchable, needle],
  );
  const visibleCustom = customThemes.filter((theme) => matchesSearch(theme.name.toLowerCase(), needle));
  const nothing = visible.length === 0 && visibleCustom.length === 0;
  const anyVisibleActive =
    visible.some(({ entry }) => family?.id === entry.id)
    || visibleCustom.some((theme) => themeId === theme.id);
  const firstVisibleFamilyId = visible[0]?.entry.id ?? null;
  const firstVisibleCustomId = firstVisibleFamilyId == null ? (visibleCustom[0]?.id ?? null) : null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <label className="ade-theme-search">
        <MagnifyingGlass size={13} aria-hidden />
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={`Search ${ADE_THEME_FAMILIES.length} themes: neon, serif, light, nord…`}
          aria-label="Search themes"
          spellCheck={false}
        />
      </label>

      {!nothing ? (
        <div
          style={{ display: "flex", flexDirection: "column", gap: 20 }}
          role={compact ? "radiogroup" : undefined}
          aria-label={compact ? "Themes" : undefined}
          onKeyDown={compact ? (event) => roveButtons(event, "radio") : undefined}
        >
          {THEME_COLLECTIONS.map((collection) => {
            const entries = visible.filter(({ entry }) => entry.collection === collection.id);
            if (entries.length === 0) return null;
            return (
              <section key={collection.id} aria-label={collection.label}>
                <h3 className="ade-theme-shelf-head">
                  <span>{collection.label}</span>
                  <span>{collection.blurb}</span>
                </h3>
                <div role="group" aria-label={`${collection.label} themes`} className={compact ? "ade-swatch-dots" : "ade-swatch-grid"}>
                  {entries.map(({ entry }) => {
                    const active = family?.id === entry.id;
                    return compact ? (
                      <FamilySwatchDot
                        key={entry.id}
                        family={entry}
                        active={active}
                        tabIndex={active || (!anyVisibleActive && entry.id === firstVisibleFamilyId) ? 0 : -1}
                        previewThemeId={entry[mode].id}
                        onSelect={() => {
                          clearThemeHoverPreview();
                          setTheme(entry[mode].id);
                        }}
                      />
                    ) : (
                      <FamilyTile
                        key={entry.id}
                        family={entry}
                        active={active}
                        effectiveId={effectiveId}
                        previewThemeId={entry[mode].id}
                        // The name keeps the mode; a swatch half picks its variant and pins it.
                        onSelect={() => {
                          clearThemeHoverPreview();
                          setTheme(entry[mode].id);
                        }}
                        onPickVariant={(variant) => {
                          clearThemeHoverPreview();
                          setThemeFollowsSystem(false);
                          setTheme(variant.id);
                        }}
                      />
                    );
                  })}
                </div>
              </section>
            );
          })}

          {visibleCustom.length > 0 ? (
            <section aria-label="Your themes">
              <h3 className="ade-theme-shelf-head">
                <span>Yours</span>
                <span>Imported and customized, on this computer.</span>
              </h3>
              <div role="group" aria-label="Your themes" className="ade-swatch-grid">
                {visibleCustom.map((theme) => {
                  const active = themeId === theme.id;
                  return (
                    <CustomTile
                      key={theme.id}
                      theme={theme}
                      active={active}
                      asRadio={compact}
                      tabIndex={active || (!anyVisibleActive && theme.id === firstVisibleCustomId) ? 0 : -1}
                      // A custom theme has one mode, so "follow the system" does not apply.
                      onSelect={() => {
                        clearThemeHoverPreview();
                        setThemeFollowsSystem(false);
                        setTheme(theme.id);
                      }}
                    />
                  );
                })}
              </div>
            </section>
          ) : null}
        </div>
      ) : null}

      {nothing ? (
        <p style={{ margin: 0, fontFamily: SANS_FONT, fontSize: 12.5, color: COLORS.textMuted }}>
          No theme matches “{query.trim()}”. Try a mood (neon, warm, calm), a feature (serif, monospace, glow) or a name.
        </p>
      ) : null}
    </div>
  );
}
