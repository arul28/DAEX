import { LANE_SETUP_PLATFORM_FIELDS } from "./laneSetupPlatform";
import type { LaneTemplate } from "./types";

/** An invisible mark behind the words, so no text a person wrote counts as unreadable. */
export const UNREADABLE_MARK = "\u2060";
export const CANT_READ = `can't be read${UNREADABLE_MARK}`;
/** Whether an entry anywhere in it is `CANT_READ`; the quotes keep out a text that only contains it. */
export const hasUnreadable = (value: unknown): boolean => (JSON.stringify(value) ?? "").includes(JSON.stringify(CANT_READ));

type Loose = Record<string, unknown>;
const isObject = (value: unknown): value is Loose => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a step (already read) has commands for some system. Steps replace the flat commands only when one of them does. */
export const hasSetupCommands = (step: unknown): boolean => isObject(step) && LANE_SETUP_PLATFORM_FIELDS.some(({ commandsKey }) => {
  const lines = step[commandsKey];
  return Array.isArray(lines) && (!lines.length || lines.some((line) => typeof line === "string" && line !== CANT_READ && Boolean(line.trim())));
});

/**
 * A saved template as Settings shows it. An old one can hold any form: a plain
 * text counts as a list with one entry, and what can't be read says so.
 * `forRun`: a lane reads it, which also uses a step's lists for one system.
 */
export function readableLaneTemplate(saved: LaneTemplate, forRun = false): LaneTemplate {
  const text = (value: unknown): string => (value == null ? "" : typeof value === "object" ? CANT_READ : String(value));
  const textOnly = (value: unknown): string => (typeof value === "string" ? value : CANT_READ);
  const list = <T,>(value: unknown, entry: (value: unknown) => T): T[] => [value ?? []].flat().map(entry);
  const optional = <T,>(value: unknown, read: (value: unknown) => T): T | undefined => (value == null ? undefined : read(value));
  // Set to nothing (`""`, `0`) is not set: made into a path, it would copy the whole project.
  const entries = <T,>(value: unknown, entry: (value: unknown) => T): T[] | undefined => (value ? list(value, entry) : undefined);
  const path = (value: unknown) => (isObject(value)
    ? { ...value, source: value.source == null && !forRun ? "" : textOnly(value.source), dest: optional(value.dest, text) }
    : { source: forRun && typeof value === "string" && !value.trim() ? CANT_READ : textOnly(value), dest: undefined });
  const install = (value: unknown) => {
    const command = isObject(value) ? value.command : typeof value === "string" || Array.isArray(value) ? value : [CANT_READ];
    return { ...(isObject(value) ? { cwd: optional(value.cwd, text) } : {}), command: typeof command === "string" ? command.split(/\s+/).filter(Boolean) : list(command, text) };
  };
  const commands = (value: Loose): Loose => ({
    ...value,
    ...Object.fromEntries(LANE_SETUP_PLATFORM_FIELDS.map(({ commandsKey }) => [commandsKey, optional(value[commandsKey], (lines) => list(lines, textOnly))])),
  });
  // The editor doesn't show a step's lists for one system, so one that can't be read stays as it was saved.
  const stepCommands = (value: Loose): Loose => ({
    ...value,
    ...Object.fromEntries(LANE_SETUP_PLATFORM_FIELDS.flatMap(({ commandsKey }) => (typeof value[commandsKey] === "string" ? [[commandsKey, [value[commandsKey]]]] : []))),
    commands: optional(value.commands, (lines) => list(lines, textOnly)),
  });
  // A lane always passed over such an entry, so it doesn't count as unreadable there.
  const bare = (value: unknown): Loose => {
    const lines = list(value ?? CANT_READ, textOnly).filter((line) => !forRun || line !== CANT_READ);
    return lines.length ? { commands: lines } : {};
  };
  const step = (value: unknown) => (isObject(value) ? {
    ...(forRun ? { ...commands(value), id: optional(value.id, text) } : stepCommands(value)),
    label: optional(value.label, text),
    group: optional(value.group, text),
  } : bare(value));
  const script = (value: unknown) => (isObject(value) ? {
    ...commands(value),
    ...Object.fromEntries(LANE_SETUP_PLATFORM_FIELDS.map(({ scriptKey }) => [scriptKey, optional(value[scriptKey], textOnly)])),
    steps: value.steps ? list(value.steps, step) : undefined,
  } : bare(value));
  const { docker, envVars } = saved as Loose;
  return {
    ...saved,
    name: text(saved.name),
    description: optional(saved.description, text),
    copyPaths: entries(saved.copyPaths, path),
    envFiles: entries(saved.envFiles, path),
    mountPoints: entries(saved.mountPoints, path),
    dependencies: entries(saved.dependencies, install),
    docker: optional(docker, (value) => (isObject(value)
      ? { ...value, ...(value.composePath == null ? {} : { composePath: textOnly(value.composePath) }), services: optional(value.services, (services) => list(services, text)) }
      : { composePath: textOnly(value) })),
    envVars: optional(envVars, (value) => (isObject(value)
      ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, text(entry)]))
      : { [CANT_READ]: "" })),
    setupScript: optional(saved.setupScript, script),
  } as LaneTemplate;
}

/**
 * The template as a lane runs it: what Settings shows, without the entries that can't be read or used. The setup names those
 * (`unreadable`). Docker or variables that aren't an object never stopped a lane, so they stay out as before.
 * In `setupScript` they stay marked: only the parts for this system count (`setupScriptConfig.ts`).
 */
export function runnableLaneTemplate(saved: LaneTemplate): { template: LaneTemplate; unreadable: string[] } {
  const shown = readableLaneTemplate(saved, true);
  const unreadable: string[] = [];
  const keep = <T,>(field: string, entries: T[] | undefined, usable: (entry: T) => boolean = () => true): T[] | undefined => {
    const kept = entries?.filter((entry) => !hasUnreadable(entry) && usable(entry));
    if (kept && kept.length < entries!.length) unreadable.push(field);
    return kept;
  };
  // Steps that aren't a list, and hold nothing to run, always broke a lane's setup.
  const savedSteps = isObject(saved.setupScript) ? saved.setupScript.steps : undefined;
  if (savedSteps && !Array.isArray(savedSteps) && !shown.setupScript?.steps?.some(hasSetupCommands)) unreadable.push("setupScript.steps");
  const template = {
    ...shown,
    envFiles: keep("envFiles", shown.envFiles),
    docker: isObject(saved.docker) ? keep("docker", [shown.docker])?.[0] : undefined,
    dependencies: keep("dependencies", shown.dependencies, ({ command }) => Boolean(command[0]?.trim())),
    mountPoints: keep("mountPoints", shown.mountPoints),
    copyPaths: keep("copyPaths", shown.copyPaths),
    envVars: isObject(saved.envVars) ? Object.fromEntries(keep("envVars", Object.entries(shown.envVars ?? {})) ?? []) : undefined,
  };
  return { template, unreadable };
}
