import { isDeepStrictEqual } from "node:util";
import type {
  LaneTemplate,
  LaneEnvInitConfig,
} from "../../../shared/types";

import type { Logger } from "../logging/logger";
import { LANE_SETUP_PLATFORM_FIELDS } from "../../../shared/laneSetupPlatform";
import { restoreHiddenLaneTemplateSecrets } from "./laneTemplateSecrets";
import type { NewLaneSettingsStore } from "./newLaneSettingsStore";

const isText = (value: unknown): boolean => typeof value === "string";
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const listOf = (item: (value: unknown) => boolean) => (value: unknown): boolean => Array.isArray(value) && value.every(item);
/** An object whose named fields, when set, each pass their check. */
const objectWith = (fields: Record<string, (value: unknown) => boolean>, required: readonly string[] = []) => (value: unknown): boolean =>
  isObject(value) && Object.entries(fields).every(([field, ok]) => (value[field] == null ? !required.includes(field) : ok(value[field])));
const commandLists = Object.fromEntries(LANE_SETUP_PLATFORM_FIELDS.map((field) => [field.commandsKey, listOf(isText)]));
const scriptPaths = Object.fromEntries(LANE_SETUP_PLATFORM_FIELDS.map((field) => [field.scriptKey, isText]));
const stepFields = { ...commandLists, id: isText, label: isText, group: isText, phase: (value: unknown) => value === "blocking" || value === "background", timeoutMs: Number.isFinite };
const fromTo = listOf(objectWith({ source: isText, dest: isText }, ["source", "dest"]));

/** The right form of each field: one written another way would be saved, and then run nothing or break the lane's setup. */
const TEMPLATE_FORMS: Record<string, { ok: (value: unknown) => boolean; form: string }> = {
  name: { ok: isText, form: '"Web"' },
  envFiles: { ok: fromTo, form: '[{ "source": ".env.example", "dest": ".env" }]' },
  docker: { ok: objectWith({ composePath: isText, services: listOf(isText), projectPrefix: isText }), form: '{ "composePath": "docker-compose.yml", "services": ["db"] }' },
  dependencies: { ok: listOf(objectWith({ command: listOf(isText), cwd: isText }, ["command"])), form: '[{ "command": ["npm", "install"], "cwd": "apps/web" }]' },
  mountPoints: { ok: fromTo, form: '[{ "source": "agent-profiles/default.json", "dest": "profile.json" }]' },
  copyPaths: { ok: listOf(objectWith({ source: isText, dest: isText }, ["source"])), form: '[{ "source": ".vscode/settings.json" }]' },
  portRange: { ok: objectWith({ start: Number.isFinite, end: Number.isFinite }, ["start", "end"]), form: '{ "start": 3000, "end": 3099 }' },
  envVars: { ok: (value) => isObject(value) && Object.values(value).every(isText), form: '{ "NODE_ENV": "development" }' },
  setupScript: { ok: objectWith({ ...commandLists, ...scriptPaths, steps: listOf(objectWith(stepFields)) }), form: '{ "commands": ["npm install"] }' },
};

/** `before`: the saved template. A field that is as it was saved is not refused, so an old template can still be edited. */
function assertTemplateForm(template: LaneTemplate, before: LaneTemplate | null): void {
  if (!isObject(template) || !isText(template.id) || !template.id.trim()) throw new Error('A lane template needs an "id", such as "web".');
  for (const [field, { ok, form }] of Object.entries(TEMPLATE_FORMS)) {
    const value = (template as Record<string, unknown>)[field];
    if (value != null && !ok(value) && !isDeepStrictEqual(value, (before as Record<string, unknown> | null)?.[field])) throw new Error(`The lane template wasn't saved: "${field}" has the wrong form. Write it like this: ${form}`);
  }
}

/** An old template can hold an install command as plain text. A lane runs it as Settings shows it: the words of one command. */
function installSteps(saved: unknown): LaneEnvInitConfig["dependencies"] {
  const words = (command: unknown) => (typeof command === "string" ? command.split(/\s+/).filter(Boolean) : command);
  return saved == null ? undefined : [saved].flat().map((step) => (isObject(step) ? { ...step, command: words(step.command) } : { command: words(step) })) as LaneEnvInitConfig["dependencies"];
}

/** The same for its setup commands: a plain text is a list with one command, also inside a step. */
function setupCommands(saved: unknown): LaneEnvInitConfig["setupScript"] {
  if (typeof saved === "string") return { commands: [saved] };
  if (!isObject(saved)) return saved as LaneEnvInitConfig["setupScript"];
  const lists = Object.fromEntries(LANE_SETUP_PLATFORM_FIELDS.flatMap(({ commandsKey }) =>
    (typeof saved[commandsKey] === "string" ? [[commandsKey, [saved[commandsKey]]]] : [])));
  return { ...saved, ...lists, ...(Array.isArray(saved.steps) ? { steps: saved.steps.map(setupCommands) } : {}) } as LaneEnvInitConfig["setupScript"];
}

/**
 * Lane templates and the default one.
 *
 * A project's own templates and its default template live in the project's
 * new-lane settings (account settings for the repository when the host has
 * them), so they follow the user to every computer.
 */
export function createLaneTemplateService({
  logger,
  newLaneSettings,
}: {
  logger: Logger;
  newLaneSettings: NewLaneSettingsStore;
}) {

  const listTemplates = (): LaneTemplate[] => newLaneSettings.getTemplates();

  function getTemplate(templateId: string): LaneTemplate | null {
    const templates = listTemplates();
    return templates.find((t) => t.id === templateId) ?? null;
  }

  function getDefaultTemplateId(): string | null {
    const templateId = newLaneSettings.getDefaults().templateId;
    return templateId && listTemplates().some((template) => template.id === templateId) ? templateId : null;
  }

  function setDefaultTemplateId(templateId: string | null): void {
    if (templateId && !listTemplates().some((template) => template.id === templateId)) {
      throw new Error(`Unknown lane template: ${templateId}`);
    }
    newLaneSettings.setDefaults({ ...newLaneSettings.getDefaults(), templateId: templateId ?? null });
    logger.info("lane_template.default_set", { templateId });
  }

  function resolveTemplateAsEnvInit(template: LaneTemplate): LaneEnvInitConfig {
    return {
      envFiles: template.envFiles,
      docker: template.docker,
      dependencies: installSteps(template.dependencies),
      mountPoints: template.mountPoints,
      copyPaths: template.copyPaths,
      // Carried into env init so the configured setup script actually runs;
      // `laneEnvironmentService` executes it as the final step.
      setupScript: setupCommands(template.setupScript),
    };
  }

  function saveTemplate(template: LaneTemplate): void {
    const before = getTemplate(template.id);
    const restored = restoreHiddenLaneTemplateSecrets(template, before);
    assertTemplateForm(restored, before);
    const own = newLaneSettings.getTemplates().filter((entry) => entry.id !== template.id);
    newLaneSettings.setTemplates([...own, restored]);
    logger.info("lane_template.saved", { templateId: template.id });
  }

  function deleteTemplate(templateId: string): void {
    const own = newLaneSettings.getTemplates();
    const filtered = own.filter((entry) => entry.id !== templateId);
    if (filtered.length === own.length) throw new Error(`Template not found: ${templateId}`);
    newLaneSettings.setTemplates(filtered);
    const defaults = newLaneSettings.getDefaults();
    if (defaults.templateId === templateId) newLaneSettings.setDefaults({ ...defaults, templateId: null });
    logger.info("lane_template.deleted", { templateId });
  }

  return {
    listTemplates,
    getTemplate,
    getDefaultTemplateId,
    setDefaultTemplateId,
    resolveTemplateAsEnvInit,
    saveTemplate,
    deleteTemplate,
  };
}
