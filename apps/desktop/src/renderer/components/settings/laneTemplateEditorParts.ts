import type React from "react";
import { COLORS, MONO_FONT, SANS_FONT } from "../lanes/laneDesignTokens";

/** The lane template editor's shared inline styles and form helpers. */

export function generateId(): string {
  return `tpl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

const inputStyle: React.CSSProperties = {
  height: 36,
  width: "100%",
  background: COLORS.recessedBg,
  border: `1px solid ${COLORS.outlineBorder}`,
  padding: "0 12px",
  fontSize: 12,
  color: COLORS.textPrimary,
  fontFamily: SANS_FONT,
  borderRadius: 8,
  outline: "none",
  transition: "border-color 150ms ease",
};

/** Paths and commands stay monospaced — everything else is sans. */
const monoInputStyle: React.CSSProperties = { ...inputStyle, fontFamily: MONO_FONT, fontSize: 11 };

export const textareaStyle: React.CSSProperties = {
  ...monoInputStyle,
  height: "auto",
  minHeight: 64,
  padding: "8px 12px",
  resize: "vertical" as const,
  lineHeight: 1.5,
};

export const fieldLabelStyle: React.CSSProperties = {
  fontSize: 12,
  fontWeight: 600,
  fontFamily: SANS_FONT,
  color: COLORS.textPrimary,
};

export const hintStyle: React.CSSProperties = {
  fontSize: 11,
  fontFamily: SANS_FONT,
  color: COLORS.textDim,
  lineHeight: 1.5,
  marginTop: 2,
};

export const subLabelStyle: React.CSSProperties = {
  fontSize: 11,
  fontWeight: 500,
  fontFamily: SANS_FONT,
  color: COLORS.textMuted,
  marginBottom: 6,
};

export const removeBtn: React.CSSProperties = {
  background: "none",
  border: "none",
  color: COLORS.textDim,
  cursor: "pointer",
  fontSize: 16,
  padding: "0 4px",
  lineHeight: 1,
  transition: "color 150ms ease",
};

export const codeStyle: React.CSSProperties = {
  fontFamily: MONO_FONT,
  fontSize: 10.5,
  color: COLORS.textPrimary,
  background: "color-mix(in srgb, var(--color-fg) 7%, transparent)",
  padding: "1px 4px",
  borderRadius: 3,
};

/** A command list as editor lines. An old template can hold one command as plain text. */
export function commandLines(commands: readonly string[] | string | undefined): string {
  return [commands ?? []].flat().join("\n");
}

export function parseLines(text: string): string[] {
  return text.split("\n").map((s) => s.trim()).filter(Boolean);
}

/**
 * Drops members that are `undefined` so a saved template carries no empty keys.
 * The `as T` cast holds because every caller passes an object literal whose
 * `undefined`-valued members are optional in the target type, so dropping them
 * still produces a valid `T`.
 */
export function compact<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

export function updateAt<T>(items: T[], index: number, patch: Partial<T>): T[] {
  return items.map((item, i) => (i === index ? { ...item, ...patch } : item));
}

export function removeAt<T>(items: T[], index: number): T[] {
  return items.filter((_, i) => i !== index);
}
