import { useState, useEffect, useCallback, useRef } from "react";
import { CaretDown, ChatCircleText, Plus } from "@phosphor-icons/react";
import { COLORS } from "../lanes/laneDesignTokens";
import {
  ModernRow,
  SettingsDisclosure,
  SettingsSelect,
  SettingsTextField,
  SettingsToggle,
} from "./primitives";
import "./machineSettings.css";
import { laneSetupScriptHasWork, laneSetupScriptIsConfigured } from "../../../shared/types";
import {
  LANE_SETUP_PLATFORM_FIELDS,
  macosOnlyToolOnLinux,
  type LaneSetupCommandsKey,
  type LaneSetupPlatformKey,
  type LaneSetupScriptPathKey,
} from "../../../shared/laneSetupPlatform";
import { confirmDialog } from "../ui/dialog/confirm";
import { showToast } from "../app/toast/toastStore";
import type {
  LaneTemplate,
  LaneCopyPathConfig,
  LaneEnvFileConfig,
  LaneDependencyInstallConfig,
  LaneMountPointConfig,
  LaneSetupScriptConfig,
  LaneSetupStep,
} from "../../../shared/types";
import { useSettingsMachineScope } from "./SettingsMachineScope";
import { AccountSettingNotices } from "./AccountSettingNotices";
import { useLaneTemplateSetupChat } from "../lanes/useLaneTemplateSetupChat";
import { getNewLaneDefaultsCached } from "../../lib/newLaneDefaultsCache";
import { selectActiveProjectRoot, useAppStore } from "../../state/appStore";
import { requirePin } from "../../state/repositoryScope";
import { plainErrorText } from "../../lib/plainError";
import { BRAND } from "../../../shared/brand";
import { isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { NEEDS_ONLINE_COMPUTER } from "./ProjectComputersNotice";
import { readableLaneTemplate, UNREADABLE_MARK } from "../../../shared/readableLaneTemplate";
import {
  codeStyle,
  compact,
  fieldLabelStyle,
  generateId,
  hintStyle,
  commandLines,
  parseLines,
  removeAt,
  removeBtn,
  subLabelStyle,
  textareaStyle,
  updateAt,
} from "./laneTemplateEditorParts";
import { SetupStepsFields, setupStepFormFrom, setupStepFromForm, type SetupStepForm } from "./LaneTemplateStepsFields";

function emptyTemplate(): LaneTemplate {
  return { id: generateId(), name: "" };
}

function pluralize(count: number, noun: string): string {
  return `${count} ${noun}${count > 1 ? "s" : ""}`;
}

/**
 * The setup-script half of the editor, as one form-state object. Kept flat and
 * string-shaped (not `LaneSetupScriptConfig`) because these are raw textarea
 * and input values — parsing into commands only happens on save.
 */
type SetupScriptForm = Record<LaneSetupCommandsKey | LaneSetupScriptPathKey, string> & {
  injectPrimaryPath: boolean;
  /**
   * Per-OS lists the person set to "Run no commands": saved as an explicit
   * `[]`, so the shared commands do not run on that OS. Off, an empty field
   * inherits them.
   */
  noCommands: Partial<Record<LaneSetupCommandsKey, boolean>>;
  /** Structured steps; when any exist they replace the flat command lists. */
  steps: SetupStepForm[];
};

export function setupScriptFormFrom(script: LaneSetupScriptConfig | undefined): SetupScriptForm {
  const form = {
    injectPrimaryPath: script?.injectPrimaryPath ?? false,
    noCommands: {},
    steps: [script?.steps ?? []].flat().map(setupStepFormFrom),
  } as SetupScriptForm;
  for (const field of LANE_SETUP_PLATFORM_FIELDS) {
    form[field.commandsKey] = commandLines(script?.[field.commandsKey]);
    form[field.scriptKey] = script?.[field.scriptKey] ?? "";
    if (field.key !== "shared" && script?.[field.commandsKey]?.length === 0) form.noCommands[field.commandsKey] = true;
  }
  return form;
}

/**
 * Turns the editor's raw text back into a config, or `undefined` when it holds
 * nothing to keep: the same predicate config parsing uses
 * (`laneSetupScriptIsConfigured`), so a saved template loads back as saved.
 */
function setupScriptFromForm(form: SetupScriptForm): LaneSetupScriptConfig | undefined {
  // Every commands list first, then every script path: the stored key order.
  const script: LaneSetupScriptConfig = {};
  for (const field of LANE_SETUP_PLATFORM_FIELDS) {
    if (form.noCommands[field.commandsKey]) {
      script[field.commandsKey] = [];
      continue;
    }
    const commands = parseLines(form[field.commandsKey]);
    if (commands.length > 0) script[field.commandsKey] = commands;
  }
  for (const field of LANE_SETUP_PLATFORM_FIELDS) {
    const scriptPath = form[field.scriptKey].trim();
    if (scriptPath) script[field.scriptKey] = scriptPath;
  }
  if (form.injectPrimaryPath) script.injectPrimaryPath = true;
  const steps = form.steps.map(setupStepFromForm).filter((step): step is LaneSetupStep => step != null);
  if (steps.length > 0) script.steps = steps;
  return laneSetupScriptIsConfigured(script) ? script : undefined;
}

/** What Save writes. A setup that was not changed here stays exactly as it was saved, also what the form doesn't show. */
export function setupScriptToSave(form: SetupScriptForm, saved: LaneSetupScriptConfig | undefined): LaneSetupScriptConfig | undefined {
  const script = setupScriptFromForm(form);
  return JSON.stringify(script) === JSON.stringify(setupScriptFromForm(setupScriptFormFrom(saved))) ? saved : script;
}

/**
 * The advanced half of the editor, as one form-state object — same shape as
 * `SetupScriptForm` so both editor blocks take `{ value, onChange(patch) }`
 * instead of one growing a fistful of value/setter pairs.
 */
type AdvancedForm = {
  dockerCompose: string;
  dockerServices: string;
  mountPoints: LaneMountPointConfig[];
  envVars: Array<{ key: string; value: string }>;
};

function advancedFormFrom(template: LaneTemplate): AdvancedForm {
  return {
    dockerCompose: template.docker?.composePath ?? "",
    dockerServices: [template.docker?.services ?? []].flat().join(", "),
    mountPoints: template.mountPoints ?? [],
    envVars: Object.entries(template.envVars ?? {}).map(([key, value]) => ({ key, value: String(value ?? "") })),
  };
}

// ---------------------------------------------------------------------------
// Main section
// ---------------------------------------------------------------------------

/** The repository recipes that follow the account (`projectConfigAccountKeys.ts`). */
const RECIPE_ACCOUNT_KEYS = ["lanes.envInit", "lanes.overlayPolicies", "lanes.newLaneDefaults", "lanes.templates.", "tests.suite."] as const;

/** The project's lane templates and the one new lanes use, read once for the page. */
export function useLaneTemplates() {
  // A project's templates follow the account (per repository); they are read
  // and written through the machine the Settings page shows, which also adds
  // any templates committed in the repository's shared config.
  const { pin, machineName } = useSettingsMachineScope();
  const { start: startTemplateChat, busy: templateChatBusy } = useLaneTemplateSetupChat({ pin, machineName, origin: "settings" });
  const [templates, setTemplates] = useState<LaneTemplate[]>([]);
  const [defaultId, setDefaultId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const projectRoot = useAppStore(selectActiveProjectRoot);
  // Read at call time: a pin rebuilt with the same key must not refetch.
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  // The default template is part of the new-lane defaults every surface
  // shares; re-read them after a change here so none keeps a stale copy.
  const refreshNewLaneDefaults = useCallback(() => {
    void getNewLaneDefaultsCached({ projectRoot, pin: pinRef.current, force: true });
  }, [projectRoot]);

  const refresh = useCallback(async () => {
    try {
      const [tpls, defId] = await Promise.all([
        window.ade.lanes.listTemplates(requirePin(pinRef.current)),
        window.ade.lanes.getDefaultTemplate(requirePin(pinRef.current)),
      ]);
      setTemplates(tpls);
      setDefaultId(defId);
      setFailed(false);
    } catch {
      setTemplates([]);
      setDefaultId(null);
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  // Again for another machine (another pin key).
  useEffect(() => { refresh(); }, [refresh, pinKey]);

  const handleSetDefault = useCallback(async (templateId: string) => {
    const newId = templateId || null;
    try {
      await window.ade.lanes.setDefaultTemplate({ templateId: newId }, requirePin(pinRef.current));
      setDefaultId(newId);
    } catch (err: unknown) {
      showToast({ title: "Couldn't save the template choice", message: plainErrorText(err, `${BRAND.NAME} couldn't save the template choice.`), tone: "error" });
      await refresh();
    }
    refreshNewLaneDefaults();
  }, [refresh, refreshNewLaneDefaults]);

  /** True once saved; the editor stays open with what was typed otherwise. */
  const handleSave = useCallback(async (template: LaneTemplate): Promise<boolean> => {
    try {
      await window.ade.lanes.saveTemplate({ template }, requirePin(pinRef.current));
      await refresh();
      refreshNewLaneDefaults();
      return true;
    } catch (err: unknown) {
      showToast({ title: "Couldn't save the template", message: plainErrorText(err, `${BRAND.NAME} couldn't save the template.`), tone: "error" });
      return false;
    }
  }, [refresh, refreshNewLaneDefaults]);

  const handleDelete = useCallback(async (templateId: string) => {
    try {
      await window.ade.lanes.deleteTemplate({ templateId }, requirePin(pinRef.current));
      await refresh();
      refreshNewLaneDefaults();
    } catch (err: unknown) {
      showToast({ title: "Couldn't delete the template", message: plainErrorText(err, `${BRAND.NAME} couldn't delete the template.`), tone: "error" });
    }
  }, [refresh, refreshNewLaneDefaults]);

  return {
    pin,
    machineName,
    /** Read from the account, with no computer on: a template can be picked, not made or edited. */
    accountOnly: isAdeCloudBinding(pin),
    templates,
    defaultId,
    loading,
    /** They couldn't be read: "no templates" would be a guess. */
    failed,
    retry: refresh,
    /** After an account answer changed what a new lane uses. */
    accountAnswered: () => {
      void refresh();
      refreshNewLaneDefaults();
    },
    setDefault: handleSetDefault,
    save: handleSave,
    remove: handleDelete,
    startTemplateChat,
    templateChatBusy,
  };
}

export type LaneTemplates = ReturnType<typeof useLaneTemplates>;

/**
 * The project's lane setup, lane rules, new-lane defaults and test suites
 * follow the account; one that needs the person, or stays on this computer,
 * says so here. On the page itself, never inside a closed line.
 */
export function LaneAccountNotices({ templates }: { templates: LaneTemplates }) {
  return (
    <AccountSettingNotices
      key={templates.templates.map((template) => template.id).join("|")}
      // Only a computer can have a notice about its own old value.
      pin={templates.accountOnly ? null : templates.pin}
      keys={RECIPE_ACCOUNT_KEYS}
      onResolved={templates.accountAnswered}
    />
  );
}

/** Which template sets up a new lane. With none, the one step most people want: an agent writes it. */
export function LaneTemplateRow({ templates }: { templates: LaneTemplates }) {
  const { loading, defaultId } = templates;
  // The project's own files can hold a template too, and only a computer reads those.
  const inProjectFiles = templates.accountOnly && defaultId && !templates.templates.some((template) => template.id === defaultId)
    ? defaultId
    : null;
  const none = !templates.templates.length && !inProjectFiles;
  let hint = "Copies files in, installs packages, runs a script.";
  if (templates.failed) hint = `${BRAND.NAME} couldn't read the lane templates.`;
  else if (!loading && none && templates.accountOnly) hint = `No template is saved for this project yet. Making one needs a computer with it online.`;
  return (
    <ModernRow
      title="Set up new lanes with"
      hint={hint}
      control={loading ? (
        <span className="ade-st-shimmer ade-nl-wait" />
      ) : templates.failed ? (
        <button type="button" className="ade-modern-btn" data-size="sm" onClick={() => void templates.retry()}>Try again</button>
      ) : none ? (
        <AgentSetupButton templates={templates} />
      ) : (
        <SettingsSelect
          value={defaultId ?? ""}
          onChange={templates.setDefault}
          ariaLabel="Set up new lanes with"
          options={[
            { value: "", label: "Nothing" },
            ...templates.templates.map((template) => ({ value: template.id, label: readableLaneTemplate(template).name || "Untitled" })),
            ...(inProjectFiles ? [{ value: inProjectFiles, label: "A template in the project's files" }] : []),
          ]}
          style={{ minWidth: 200 }}
        />
      )}
    />
  );
}

/**
 * A new chat in this machine's main checkout, with a prompt that asks an
 * agent to read the repo and write the template. Nothing is sent.
 */
function AgentSetupButton({ templates }: { templates: LaneTemplates }) {
  return (
    <button
      type="button"
      className="ade-modern-btn"
      disabled={templates.templateChatBusy || templates.accountOnly}
      title={templates.accountOnly ? NEEDS_ONLINE_COMPUTER : `Opens a new chat in the main checkout on ${templates.machineName} with a setup prompt. You pick the model and press Send.`}
      onClick={() => void templates.startTemplateChat()}
    >
      <ChatCircleText size={12} weight="bold" />
      {templates.templateChatBusy ? "Opening chat…" : "Let an agent write one"}
    </button>
  );
}

/** Every template: add, edit, delete. */
export function LaneTemplatesManager({ templates }: { templates: LaneTemplates }) {
  const [editing, setEditing] = useState<LaneTemplate | null>(null);
  if (editing) {
    return (
      <div className="ade-lt-editor">
        <TemplateEditor
          template={editing}
          onSave={async (template) => {
            if (await templates.save(template)) setEditing(null);
          }}
          onCancel={() => setEditing(null)}
        />
      </div>
    );
  }
  return (
    <div className="ade-lt-manager">
      {templates.templates.length > 0 ? (
        <div className="ade-modern-rows" role="table" aria-label="Lane templates">
          {templates.templates.map((template) => (
            <TemplateRow
              key={template.id}
              template={template}
              isDefault={template.id === templates.defaultId}
              onEdit={() => setEditing({ ...template })}
              onDelete={() => void templates.remove(template.id)}
            />
          ))}
        </div>
      ) : (
        <p className="ade-modern-muted">A template says what happens when a lane is made: which files are copied in, what is installed, and which script runs. An agent can read this project and write one for you.</p>
      )}
      <div className="ade-lt-actions">
        <button type="button" className="ade-modern-btn" onClick={() => setEditing(emptyTemplate())}>
          <Plus size={12} weight="bold" />
          New template
        </button>
        <AgentSetupButton templates={templates} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Template row
// ---------------------------------------------------------------------------

/**
 * One template in the manager table, plus its expanded configuration preview.
 *
 * The preview is a sibling of the row rather than a child because the row is a
 * grid of the table's columns — a full-width detail block inside it would be
 * squeezed into the first column.
 */
function TemplateRow({
  template: saved,
  isDefault,
  onEdit,
  onDelete,
}: {
  template: LaneTemplate;
  isDefault: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const template = readableLaneTemplate(saved);

  const features: string[] = [];
  if (template.copyPaths?.length) features.push(pluralize(template.copyPaths.length, "file"));
  if (template.envFiles?.length) features.push(pluralize(template.envFiles.length, "env file"));
  if (template.dependencies?.length) features.push(pluralize(template.dependencies.length, "install"));
  if (laneSetupScriptHasWork(template.setupScript)) features.push("Setup script");
  if (template.mountPoints?.length) features.push(pluralize(template.mountPoints.length, "mount"));
  if (template.docker?.composePath) features.push("Docker");
  if (template.envVars && Object.keys(template.envVars).length > 0) features.push("Env vars");

  const name = template.name || "Untitled";

  return (
    <div className="ade-lt-item">
      <div role="row" className="ade-lt-row">
        <div style={{ minWidth: 0, flex: "1 1 200px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <span className="ade-ap-rowtitle" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</span>
            {isDefault ? <span className="kit-tag">Default</span> : null}
          </div>
          {template.description ? (
            <div className="ade-ap-rowhint" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {template.description}
            </div>
          ) : null}
        </div>
        <div className="ade-lt-features">
          {features.length > 0 ? (
            features.map((f) => <span key={f} className="kit-tag">{f}</span>)
          ) : (
            <span className="ade-modern-muted">Nothing yet</span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 4, flex: "none" }}>
          <button type="button" className="ade-modern-btn" data-size="sm" onClick={onEdit}>
            Edit
          </button>
          <button
            type="button"
            className="ade-modern-btn"
            data-size="sm"
            data-variant="ghost"
            onClick={() => {
              void confirmDialog({ title: `Delete template "${template.name}"?`, confirmLabel: "Delete", destructive: true })
                .then((ok) => { if (ok) onDelete(); });
            }}
          >
            Delete
          </button>
          <button
            type="button"
            className="ade-modern-btn"
            data-size="sm"
            data-variant="ghost"
            aria-expanded={expanded}
            aria-label={expanded ? `Hide ${name} details` : `Show ${name} details`}
            onClick={() => setExpanded(!expanded)}
            style={{ width: 24, padding: 0 }}
          >
            <CaretDown size={12} style={{ transition: "transform 150ms ease", transform: expanded ? "rotate(180deg)" : "rotate(0)" }} />
          </button>
        </div>
      </div>
      {expanded && (
        <dl className="ade-lt-details ade-modern-facts">
          {template.copyPaths && template.copyPaths.length > 0 && (
            <ConfigRow label="Files to copy" items={template.copyPaths.map(fromTo)} />
          )}
          {template.envFiles && template.envFiles.length > 0 && (
            <ConfigRow label="Env files" items={template.envFiles.map(fromTo)} />
          )}
          {template.dependencies && template.dependencies.length > 0 && (
            <ConfigRow label="Install" items={template.dependencies.map((d) => d.command.join(" "))} />
          )}
          {laneSetupScriptHasWork(template.setupScript) && template.setupScript && (
            <SetupScriptPreview script={template.setupScript} />
          )}
          {template.mountPoints && template.mountPoints.length > 0 && (
            <ConfigRow label="Mounts" items={template.mountPoints.map(fromTo)} />
          )}
          {template.docker?.composePath && (
            <ConfigRow label="Docker" items={[template.docker.composePath + (template.docker.services?.length ? ` (${template.docker.services.join(", ")})` : "")]} />
          )}
          {template.envVars && Object.keys(template.envVars).length > 0 && (
            <ConfigRow label="Env vars" items={Object.entries(template.envVars).map(([k, v]) => `${k}=${v}`)} />
          )}
        </dl>
      )}
    </div>
  );
}

const fromTo = ({ source, dest }: LaneCopyPathConfig): string => (dest ? `${source} → ${dest}` : source);

function ConfigRow({ label, items }: { label: string; items: string[] }) {
  return (
    <>
      <dt>{label}</dt>
      <dd className="ade-modern-path">{items.join(", ")}</dd>
    </>
  );
}

function SetupScriptPreview({ script }: { script: LaneSetupScriptConfig }) {
  return (
    <>
      <dt>Setup script</dt>
      <dd className="ade-modern-path">{(script.steps?.length ? setupStepsPreviewLines(script) : setupScriptPreviewLines(script)).join(" | ")}</dd>
    </>
  );
}

function setupScriptPreviewLines(script: LaneSetupScriptConfig): string[] {
  const labelled = (label: string | null, text: string) => (label ? `${label}: ${text}` : text);
  const lines: string[] = [];
  for (const field of LANE_SETUP_PLATFORM_FIELDS) {
    const commands = script[field.commandsKey];
    if (commands?.length) lines.push(labelled(field.label, commands.join("; ")));
    else if (commands && field.key !== "shared") lines.push(labelled(field.label, "no commands"));
  }
  for (const field of LANE_SETUP_PLATFORM_FIELDS) {
    const scriptPath = script[field.scriptKey];
    if (scriptPath) lines.push(labelled(field.label, scriptPath));
  }
  return lines;
}

/** Steps replace the flat lists, so they are what the preview names. */
function setupStepsPreviewLines(script: LaneSetupScriptConfig): string[] {
  return (script.steps ?? []).map((step) => {
    const name = step.label || LANE_SETUP_PLATFORM_FIELDS.map((field) => step[field.commandsKey]?.[0]).find((command) => command && typeof command === "string") || "step";
    const tags = [step.phase === "background" ? "background" : null, step.group ? `group ${step.group}` : null].filter(Boolean);
    return tags.length ? `${name} (${tags.join(", ")})` : name;
  });
}

// ---------------------------------------------------------------------------
// Template editor
// ---------------------------------------------------------------------------

function TemplateEditor({
  template: saved,
  onSave,
  onCancel,
}: {
  template: LaneTemplate;
  onSave: (t: LaneTemplate) => void;
  onCancel: () => void;
}) {
  const [initial] = useState(() => readableLaneTemplate(saved));
  const [name, setName] = useState(initial.name);
  const [description, setDescription] = useState(initial.description ?? "");
  const [copyPaths, setCopyPaths] = useState<LaneCopyPathConfig[]>(initial.copyPaths ?? []);
  const [envFiles, setEnvFiles] = useState<LaneEnvFileConfig[]>(initial.envFiles ?? []);
  const [dependencies, setDependencies] = useState<LaneDependencyInstallConfig[]>(initial.dependencies ?? []);
  /**
   * A lane's ports come from its own allocation, never from the template: a
   * port lease is taken at lane create, before `applyTemplate` runs, and
   * `applyLeaseToOverrides` fills `overrides.portRange` first — so
   * `template.portRange` was only ever used by a lane with no lease at all.
   * The field is gone from the editor rather than showing a control that does
   * nothing, but any stored value round-trips untouched through save.
   */
  const preservedPortRange = saved.portRange;

  const [advancedForm, setAdvancedForm] = useState<AdvancedForm>(() => advancedFormFrom(initial));
  const patchAdvanced = useCallback((patch: Partial<AdvancedForm>) => {
    setAdvancedForm((prev) => ({ ...prev, ...patch }));
  }, []);

  // Setup script state — one set of commands by default, per-platform variants on demand
  const [setupScriptForm, setSetupScriptForm] = useState<SetupScriptForm>(() =>
    setupScriptFormFrom(initial.setupScript)
  );
  const patchSetupScript = useCallback((patch: Partial<SetupScriptForm>) => {
    setSetupScriptForm((prev) => ({ ...prev, ...patch }));
  }, []);

  // Per-platform variants and the advanced block start open only when they
  // already hold something, so an existing template never hides its own config.
  const hasPlatformVariants = LANE_SETUP_PLATFORM_FIELDS.some((field) => (
    field.key !== "shared"
    && (Array.isArray(initial.setupScript?.[field.commandsKey]) || !!initial.setupScript?.[field.scriptKey])
  ));

  const hasAdvanced =
    !!initial.docker?.composePath ||
    (initial.mountPoints ?? []).length > 0 ||
    Object.keys(initial.envVars ?? {}).length > 0;

  const isNew = !initial.name;

  function handleSubmit() {
    if (!name.trim()) return;

    const setupScript = setupScriptToSave(setupScriptForm, initial.setupScript);
    const opened = advancedFormFrom(initial);
    // A part that was not changed here stays exactly as it was saved.
    const keep = <T,>(now: unknown, before: unknown, asSaved: T, written: T): T =>
      (JSON.stringify(now) === JSON.stringify(before) ? asSaved : written);

    const { dockerCompose, dockerServices, mountPoints, envVars } = advancedForm;
    const filteredEnvVars = envVars.filter((v) => v.key.trim());
    const dockerServicesList = dockerServices.split(",").map((s) => s.trim()).filter(Boolean);

    const t: LaneTemplate = compact({
      id: initial.id,
      name: name.trim(),
      description: keep(description, initial.description ?? "", saved.description, description.trim() || undefined),
      copyPaths: keep(copyPaths, initial.copyPaths ?? [], saved.copyPaths, copyPaths.length > 0 ? copyPaths : undefined),
      envFiles: keep(envFiles, initial.envFiles ?? [], saved.envFiles, envFiles.length > 0 ? envFiles : undefined),
      docker: keep([dockerCompose, dockerServices], [opened.dockerCompose, opened.dockerServices], saved.docker, dockerCompose.trim()
        ? compact({
            composePath: dockerCompose.trim(),
            services: dockerServicesList.length > 0 ? dockerServicesList : undefined,
          })
        : undefined),
      dependencies: keep(dependencies, initial.dependencies ?? [], saved.dependencies, dependencies.length > 0 ? dependencies : undefined),
      mountPoints: keep(mountPoints, opened.mountPoints, saved.mountPoints, mountPoints.length > 0 ? mountPoints : undefined),
      portRange: preservedPortRange,
      envVars: keep(envVars, opened.envVars, saved.envVars, filteredEnvVars.length > 0
        ? Object.fromEntries(filteredEnvVars.map((v) => [v.key.trim(), v.value]))
        : undefined),
      setupScript: setupScript === initial.setupScript ? saved.setupScript : setupScript,
    });
    if (JSON.stringify(t).includes(UNREADABLE_MARK)) {
      showToast({ title: "The template wasn't saved", message: "Write or remove the entry that says \"can't be read\", then save.", tone: "error" });
      return;
    }
    onSave(t);
  }

  return (
    <div>
      {/* Header with save/cancel */}
      <div className="ade-lt-editor-head">
        <div style={{ minWidth: 0 }}>
          <div className="kit-eyebrow">{isNew ? "New template" : "Edit template"}</div>
          <div className="ade-ap-rowhint" style={{ marginTop: 4 }}>
            {isNew ? "Everything here runs when a lane is created with this template." : `Editing "${initial.name}"`}
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className="ade-modern-btn" data-variant="ghost" onClick={onCancel}>Cancel</button>
          <button
            type="button"
            className="ade-modern-btn"
            data-tone="primary"
            disabled={!name.trim()}
            onClick={handleSubmit}
          >
            {isNew ? "Create template" : "Save changes"}
          </button>
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
        {/* Name & description */}
        <div style={{ display: "flex", gap: 12 }}>
          <div style={{ flex: 1 }}>
            <div style={subLabelStyle}>Name</div>
            <SettingsTextField
              value={name}
              onChange={(next) => setName(next)}
              placeholder="e.g. Web app"
              autoFocus
            />
          </div>
          <div style={{ flex: 2 }}>
            <div style={subLabelStyle}>Description (optional)</div>
            <SettingsTextField
              value={description}
              onChange={(next) => setDescription(next)}
              placeholder="What this template sets up..."
            />
          </div>
        </div>

        {/* Files to copy */}
        <Field
          label="Files to copy into new lanes"
          hint="Copied from your project folder into the new lane when it's created, exactly as they are."
        >
          {copyPaths.map((cp, i) => (
            <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}>
              <SettingsTextField
                value={cp.source}
                onChange={(next) => setCopyPaths(updateAt(copyPaths, i, { source: next }))}
                placeholder=".claude"
                mono
                style={{ flex: 1 }}
              />
              <span style={{ color: COLORS.textDim, fontSize: 11 }}>{"→"}</span>
              <SettingsTextField
                value={cp.dest ?? ""}
                onChange={(next) => setCopyPaths(updateAt(copyPaths, i, { dest: next || undefined }))}
                placeholder="same path if left empty"
                mono
                style={{ flex: 1 }}
              />
              <button style={removeBtn} onClick={() => setCopyPaths(removeAt(copyPaths, i))}>{"×"}</button>
            </div>
          ))}
          <button
            type="button" className="ade-modern-btn" data-size="sm"
            onClick={() => setCopyPaths([...copyPaths, { source: "" }])}
          >
            + Add file or folder
          </button>
        </Field>

        {/* Env files */}
        <Field
          label="Env files to fill in"
          hint={
            <>
              Copied the same way, but placeholders like <code style={codeStyle}>{"{{LANE_NAME}}"}</code> and{" "}
              <code style={codeStyle}>{"{{PORT}}"}</code> are replaced with this lane's values.
            </>
          }
        >
          {envFiles.map((ef, i) => (
            <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}>
              <SettingsTextField
                value={ef.source}
                onChange={(next) => setEnvFiles(updateAt(envFiles, i, { source: next }))}
                placeholder=".env.template"
                mono
                style={{ flex: 1 }}
              />
              <span style={{ color: COLORS.textDim, fontSize: 11 }}>{"→"}</span>
              <SettingsTextField
                value={ef.dest}
                onChange={(next) => setEnvFiles(updateAt(envFiles, i, { dest: next }))}
                placeholder=".env"
                mono
                style={{ flex: 1 }}
              />
              <button style={removeBtn} onClick={() => setEnvFiles(removeAt(envFiles, i))}>{"×"}</button>
            </div>
          ))}
          <button
            type="button" className="ade-modern-btn" data-size="sm"
            onClick={() => setEnvFiles([...envFiles, { source: "", dest: "" }])}
          >
            + Add env file
          </button>
        </Field>

        {/* Install */}
        <Field
          label="Install command"
          hint="Runs in the new lane while it's being set up. Package managers only — npm, pnpm, yarn, pip, bundle, cargo, go, bun and friends. One plain command each; pipes and && won't work."
        >
          {dependencies.map((dep, i) => (
            <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}>
              <SettingsTextField
                value={dep.command.join(" ")}
                onChange={(next) => setDependencies(updateAt(dependencies, i, { command: next.split(/\s+/).filter(Boolean) }))}
                placeholder="npm install"
                mono
                style={{ flex: 2 }}
              />
              <SettingsTextField
                value={dep.cwd ?? ""}
                onChange={(next) => setDependencies(updateAt(dependencies, i, { cwd: next || undefined }))}
                placeholder="folder (optional)"
                mono
                style={{ flex: 1 }}
              />
              <button style={removeBtn} onClick={() => setDependencies(removeAt(dependencies, i))}>{"×"}</button>
            </div>
          ))}
          <button
            type="button" className="ade-modern-btn" data-size="sm"
            onClick={() => setDependencies([...dependencies, { command: [] }])}
          >
            + Add command
          </button>
        </Field>

        <SetupScriptFields
          value={setupScriptForm}
          onChange={patchSetupScript}
          defaultOpen={hasPlatformVariants}
        />

        <AdvancedFields
          value={advancedForm}
          onChange={patchAdvanced}
          defaultOpen={hasAdvanced}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Editor blocks
// ---------------------------------------------------------------------------

/** The per-OS editor column's heading and examples, in the order the table lists them. */
const PLATFORM_EDITOR_COPY: Record<
  Exclude<LaneSetupPlatformKey, "shared">,
  { label: string; commandsPlaceholder: string; scriptPlaceholder: string }
> = {
  unix: {
    label: "macOS and Linux",
    commandsPlaceholder: "chmod +x scripts/setup.sh\n./scripts/setup.sh",
    scriptPlaceholder: "scripts/setup-lane.sh",
  },
  macos: {
    label: "macOS only",
    commandsPlaceholder: "cp -cR $PRIMARY_WORKTREE_PATH/node_modules node_modules",
    scriptPlaceholder: "scripts/setup-lane-mac.sh",
  },
  linux: {
    label: `Linux only (${BRAND.CLOUD_NAME})`,
    commandsPlaceholder: "npm ci --prefer-offline",
    scriptPlaceholder: "scripts/setup-lane-linux.sh",
  },
  windows: {
    label: "Windows",
    commandsPlaceholder: "powershell -File scripts\\setup.ps1",
    scriptPlaceholder: "scripts\\setup-lane.ps1",
  },
};

/**
 * The setup-script half of the editor: commands, script file, platform variants.
 * `defaultOpen` controls the per-platform disclosure only.
 */
function SetupScriptFields({
  value,
  onChange,
  defaultOpen,
}: {
  value: SetupScriptForm;
  onChange: (patch: Partial<SetupScriptForm>) => void;
  defaultOpen: boolean;
}) {
  const { commands, scriptPath, injectPrimaryPath } = value;
  // Shared commands that call a macOS-only tool also run on Linux (ADE Cloud) unless Linux has its own.
  const macosTool = macosOnlyToolOnLinux(setupScriptFromForm(value) ?? {});
  return (
    <Field
      label="Setup script"
      hint="Runs last, in the new lane's folder, once everything above is done. If a command fails, setup stops there."
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div>
          <textarea
            style={textareaStyle}
            value={commands}
            onChange={(e) => onChange({ commands: e.target.value })}
            placeholder={"npm run bootstrap\ncp $PRIMARY_WORKTREE_PATH/.env .env"}
            rows={3}
          />
          <div style={hintStyle}>
            One command per line, run in order. (On Windows they run in cmd, where a variable
            is written <code style={codeStyle}>%PRIMARY_WORKTREE_PATH%</code>.)
          </div>
        </div>

        <div>
          <div style={subLabelStyle}>Or run a script file</div>
          <SettingsTextField
            value={scriptPath}
            onChange={(next) => onChange({ scriptPath: next })}
            placeholder="scripts/setup-lane.sh"
            mono
          />
          <div style={hintStyle}>
            Runs after the commands above. Path is relative to your project folder. The file has to
            exist, and on macOS and Linux it has to be executable (<code style={codeStyle}>chmod +x</code>),
            or setup fails.
          </div>
        </div>

        <div style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 16,
          padding: "10px 12px",
          background: COLORS.recessedBg,
          border: `1px solid ${COLORS.borderMuted}`,
          borderRadius: 8,
        }}>
          <div>
            <div style={{ fontSize: 12, fontWeight: 500, color: COLORS.textPrimary }}>Pass the main folder path</div>
            <div style={hintStyle}>
              Sets <code style={codeStyle}>$PRIMARY_WORKTREE_PATH</code> so the script can copy files out of your main checkout.
            </div>
          </div>
          <SettingsToggle
            checked={injectPrimaryPath}
            onChange={(next) => onChange({ injectPrimaryPath: next })}
            label="Pass the main folder path"
          />
        </div>

        <SetupStepsFields steps={value.steps} onChange={(steps) => onChange({ steps })} />

        {macosTool ? (
          <div style={{ ...hintStyle, marginTop: 0, color: COLORS.warning }}>
            <code style={codeStyle}>{macosTool}</code> only exists on macOS, and these commands also run on Linux,
            including {BRAND.CLOUD_NAME}. Add Linux commands below so cloud lanes don&apos;t take the slow path.
          </div>
        ) : null}

        {/* Per-platform variants — the script that runs depends on the OS */}
        <SettingsDisclosure summary="Different commands per OS" defaultOpen={defaultOpen || macosTool != null}>
          <div style={{ ...hintStyle, marginTop: 0 }}>
            When set, these run instead of the commands above on that OS. macOS-only and Linux-only commands
            win over the shared macOS and Linux ones.
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            {LANE_SETUP_PLATFORM_FIELDS.map((field) => {
              if (field.key === "shared") return null;
              const copy = PLATFORM_EDITOR_COPY[field.key];
              const noCommands = value.noCommands[field.commandsKey] === true;
              return (
                <div key={field.key}>
                  <div style={subLabelStyle}>{copy.label}</div>
                  <textarea
                    style={{ ...textareaStyle, minHeight: 48, opacity: noCommands ? 0.5 : 1 }}
                    value={noCommands ? "" : value[field.commandsKey]}
                    onChange={(e) => onChange({ [field.commandsKey]: e.target.value } as Partial<SetupScriptForm>)}
                    placeholder={noCommands ? "No commands run here" : copy.commandsPlaceholder}
                    disabled={noCommands}
                    rows={2}
                  />
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 6 }}>
                    <span style={{ ...hintStyle, marginTop: 0 }}>Run no commands here, not even the shared ones</span>
                    <SettingsToggle
                      checked={noCommands}
                      onChange={(next) => onChange({ noCommands: { ...value.noCommands, [field.commandsKey]: next } })}
                      label={`Run no commands on ${copy.label}`}
                    />
                  </div>
                  <div style={{ marginTop: 8 }}>
                    <div style={subLabelStyle}>Script file</div>
                    <SettingsTextField
                      value={value[field.scriptKey]}
                      onChange={(next) => onChange({ [field.scriptKey]: next } as Partial<SetupScriptForm>)}
                      placeholder={copy.scriptPlaceholder}
                      mono
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </SettingsDisclosure>
      </div>
    </Field>
  );
}

/** Rarely-needed editor fields: docker, data folder files, extra variables. */
function AdvancedFields({
  value,
  onChange,
  defaultOpen,
}: {
  value: AdvancedForm;
  onChange: (patch: Partial<AdvancedForm>) => void;
  defaultOpen: boolean;
}) {
  const { dockerCompose, dockerServices, mountPoints, envVars } = value;
  return (
    <SettingsDisclosure summary="Advanced" defaultOpen={defaultOpen}>
      <Field
        label="Docker services"
        hint="Started with Docker Compose when the lane is created, under a name of their own, and stopped when the lane is deleted."
      >
        <div style={{ display: "flex", gap: 12 }}>
          <div style={{ flex: 2 }}>
            <div style={subLabelStyle}>Compose file</div>
            <SettingsTextField
              value={dockerCompose}
              onChange={(next) => onChange({ dockerCompose: next })}
              placeholder="docker-compose.yml"
              mono
            />
          </div>
          <div style={{ flex: 1 }}>
            <div style={subLabelStyle}>Services</div>
            <SettingsTextField
              value={dockerServices}
              onChange={(next) => onChange({ dockerServices: next })}
              placeholder="all services if empty"
              mono
            />
          </div>
        </div>
      </Field>

      <Field
        label="Files from the data folder"
        hint="Copied out of this project's data folder (.daex, or .ade in a project that keeps it) into the new lane when it's created. Mostly for agent profiles."
      >
        {mountPoints.map((mp, i) => (
          <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}>
            <SettingsTextField
              value={mp.source}
              onChange={(next) => onChange({ mountPoints: updateAt(mountPoints, i, { source: next }) })}
              placeholder="agent-profiles/default.json"
              mono
              style={{ flex: 1 }}
            />
            <span style={{ color: COLORS.textDim, fontSize: 11 }}>{"→"}</span>
            <SettingsTextField
              value={mp.dest}
              onChange={(next) => onChange({ mountPoints: updateAt(mountPoints, i, { dest: next }) })}
              placeholder=".ade/profile.json"
              mono
              style={{ flex: 1 }}
            />
            <button style={removeBtn} onClick={() => onChange({ mountPoints: removeAt(mountPoints, i) })}>{"×"}</button>
          </div>
        ))}
        <button
          type="button" className="ade-modern-btn" data-size="sm"
          onClick={() => onChange({ mountPoints: [...mountPoints, { source: "", dest: "" }] })}
        >
          + Add file
        </button>
      </Field>

      <Field
        label="Extra variables"
        hint={
          <>
            More <code style={codeStyle}>{"{{VALUES}}"}</code> for the env files above, and environment variables for the setup
            script. They aren't set in lane terminals. Keys and passwords stay on this computer.
          </>
        }
      >
        {envVars.map((v, i) => (
          <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}>
            <SettingsTextField
              value={v.key}
              onChange={(next) => onChange({ envVars: updateAt(envVars, i, { key: next }) })}
              placeholder="KEY"
              mono
              style={{ flex: 1 }}
            />
            <span style={{ color: COLORS.textDim, fontSize: 11 }}>=</span>
            <SettingsTextField
              value={v.value}
              onChange={(next) => onChange({ envVars: updateAt(envVars, i, { value: next }) })}
              placeholder="value"
              mono
              style={{ flex: 2 }}
            />
            <button style={removeBtn} onClick={() => onChange({ envVars: removeAt(envVars, i) })}>{"×"}</button>
          </div>
        ))}
        <button
          type="button" className="ade-modern-btn" data-size="sm"
          onClick={() => onChange({ envVars: [...envVars, { key: "", value: "" }] })}
        >
          + Add variable
        </button>
      </Field>
    </SettingsDisclosure>
  );
}

// ---------------------------------------------------------------------------
// Field
// ---------------------------------------------------------------------------

/** One setting: plain label, one line of help, then the controls. */
function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div>
      <div style={fieldLabelStyle}>{label}</div>
      {hint ? <div style={hintStyle}>{hint}</div> : null}
      <div style={{ marginTop: 10 }}>{children}</div>
    </div>
  );
}
