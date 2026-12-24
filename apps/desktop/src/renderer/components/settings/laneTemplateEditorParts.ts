import type React from "react";
import { LANE_SETUP_PLATFORM_FIELDS } from "../../../shared/laneSetupPlatform";
import type { LaneTemplate } from "../../../shared/types";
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

/** An invisible mark behind the words, so no text a person wrote counts as unreadable. */
export const UNREADABLE_MARK = "\u2060";
const CANT_READ = `can't be read${UNREADABLE_MARK}`;

/**
 * A saved template as Settings shows it. An old one can hold any form: a plain
 * text counts as a list with one entry, and what can't be read says so.
 */
export function readableLaneTemplate(saved: LaneTemplate): LaneTemplate {
  type Loose = Record<string, unknown>;
  const isObject = (value: unknown): value is Loose => typeof value === "object" && value !== null && !Array.isArray(value);
  const text = (value: unknown): string => (value == null ? "" : typeof value === "object" ? CANT_READ : String(value));
  const list = <T,>(value: unknown, entry: (value: unknown) => T): T[] => [value ?? []].flat().map(entry);
  const optional = <T,>(value: unknown, read: (value: unknown) => T): T | undefined => (value == null ? undefined : read(value));
  const path = (value: unknown) => (isObject(value)
    ? { ...value, source: text(value.source), dest: optional(value.dest, text) }
    : { source: value == null ? CANT_READ : text(value), dest: undefined });
  const install = (value: unknown) => {
    const command = isObject(value) ? value.command : typeof value === "string" || Array.isArray(value) ? value : [CANT_READ];
    return { ...(isObject(value) ? { cwd: optional(value.cwd, text) } : {}), command: typeof command === "string" ? command.split(/\s+/).filter(Boolean) : list(command, text) };
  };
  const commands = (value: Loose): Loose => ({
    ...value,
    ...Object.fromEntries(LANE_SETUP_PLATFORM_FIELDS.map(({ commandsKey }) => [commandsKey, optional(value[commandsKey], (lines) => list(lines, text))])),
  });
  // The editor doesn't show a step's lists for one system, so one that can't be read stays as it was saved.
  const stepCommands = (value: Loose): Loose => ({
    ...value,
    ...Object.fromEntries(LANE_SETUP_PLATFORM_FIELDS.flatMap(({ commandsKey }) => (typeof value[commandsKey] === "string" ? [[commandsKey, [value[commandsKey]]]] : []))),
    commands: optional(value.commands, (lines) => list(lines, text)),
  });
  const step = (value: unknown) => (isObject(value) ? { ...stepCommands(value), label: optional(value.label, text), group: optional(value.group, text) } : { commands: list(value ?? CANT_READ, text) });
  const script = (value: unknown) => (isObject(value) ? {
    ...commands(value),
    ...Object.fromEntries(LANE_SETUP_PLATFORM_FIELDS.map(({ scriptKey }) => [scriptKey, optional(value[scriptKey], text)])),
    steps: optional(value.steps, (steps) => list(steps, step)),
  } : { commands: list(value, text) });
  const { docker, envVars } = saved as Loose;
  return {
    ...saved,
    name: text(saved.name),
    description: optional(saved.description, text),
    copyPaths: optional(saved.copyPaths, (value) => list(value, path)),
    envFiles: optional(saved.envFiles, (value) => list(value, path)),
    mountPoints: optional(saved.mountPoints, (value) => list(value, path)),
    dependencies: optional(saved.dependencies, (value) => list(value, install)),
    docker: optional(docker, (value) => (isObject(value)
      ? { composePath: text(value.composePath), services: optional(value.services, (services) => list(services, text)) }
      : { composePath: text(value) })),
    envVars: optional(envVars, (value) => (isObject(value)
      ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, text(entry)]))
      : { [CANT_READ]: "" })),
    setupScript: optional(saved.setupScript, script),
  } as LaneTemplate;
}
