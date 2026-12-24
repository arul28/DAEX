import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { LaneTemplate } from "../../../shared/types";
import { macosOnlyToolOnLinux } from "../../../shared/laneSetupPlatform";
import { createLaneTemplateSecrets } from "./laneTemplateSecrets";
import { setupScriptFormFrom, setupScriptToSave } from "../../../renderer/components/settings/LaneTemplatesSection";
import { readableLaneTemplate, runnableLaneTemplate, UNREADABLE_MARK } from "../../../shared/readableLaneTemplate";
import { createLaneTemplateService } from "./laneTemplateService";
import { createNewLaneSettingsStore, type NewLaneAccountStore } from "./newLaneSettingsStore";
import { resolveSetupScriptConfig } from "./setupScriptConfig";

// Cross-machine contract: the account store is shared with older brains,
// which rewrite `lanes.newLaneDefaults` in their own shape.
function memoryStore(): NewLaneAccountStore & { rows: Map<string, unknown> } {
  const rows = new Map<string, unknown>();
  return {
    rows,
    get: (scope, key) => rows.get(`${scope}|${key}`),
    set: (scope, key, value) => rows.set(`${scope}|${key}`, value),
  };
}

function settings(store: NewLaneAccountStore) {
  return createNewLaneSettingsStore({
    store,
    readOriginUrl: null,
    legacy: () => ({}),
  });
}

describe("keys in lane templates", () => {
  it("another computer keeps a key an older version shared when this one saves the templates, and a new key stays here", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-template-secrets-"));
    const store = memoryStore();
    const computer = (name: string) => createNewLaneSettingsStore({
      store,
      readOriginUrl: null,
      legacy: () => ({}),
      templateSecrets: createLaneTemplateSecrets(path.join(dir, `${name}.json`)),
    });
    const template = (name: string, envVars: Record<string, string>): LaneTemplate => ({ id: "t1", name, envVars });
    const keys = (lanes: ReturnType<typeof computer>) => lanes.getTemplates()[0]?.envVars;
    const laptop = computer("laptop");
    store.set("here", "lanes.templates", [template("Web", { API_TOKEN: "old" })]);

    laptop.setTemplates([{ ...laptop.getTemplates()[0]!, name: "Web app" }]);
    expect(keys(computer("desktop"))).toEqual({ API_TOKEN: "old" });

    laptop.setTemplates([template("Web app", { API_TOKEN: "new" })]);
    expect([keys(laptop), keys(computer("desktop"))]).toEqual([{ API_TOKEN: "new" }, { API_TOKEN: "old" }]);
    expect(JSON.stringify([...store.rows.values()])).not.toContain("new");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// Agents write templates by hand: one with a wrong form was saved, and the lane's setup then said "completed" with nothing run.
it("a template with a wrong form is refused by the name of its field, and one saved before can still be deleted", () => {
  const store = memoryStore();
  const newLaneSettings = settings(store);
  const templates = createLaneTemplateService({ logger: { info: () => {}, warn: () => {} } as never, newLaneSettings });
  const save = (fields: Record<string, unknown>) => () => templates.saveTemplate({ id: "web", name: "Web", ...fields } as LaneTemplate);
  expect(save({ setupScript: "npm install" })).toThrow(/"setupScript"/);
  expect(save({ setupScript: { commands: "npm install" } })).toThrow(/"setupScript"/);
  expect(save({ copyPaths: [".vscode"] })).toThrow(/"copyPaths"/);
  expect(save({ setupScript: { steps: [{ id: 123, commands: ["npm install"] }] } })).toThrow(/"setupScript"/);
  expect(templates.listTemplates()).toEqual([]);
  save({ copyPaths: [{ source: ".vscode" }], setupScript: { commands: ["npm install"], linuxCommands: [] }, portRange: { start: 3000, end: 3099 } })();
  expect(templates.listTemplates()).toHaveLength(1);

  store.set("here", "lanes.templates", [{ id: "old", name: "Old", setupScript: "npm install" }]);
  // Its other fields can be edited while the wrong one stays as it was.
  save({ id: "old", name: "Older", setupScript: "npm install" })();
  expect(templates.listTemplates()).toEqual([{ id: "old", name: "Older", setupScript: "npm install" }]);
  expect(save({ id: "old", setupScript: "npm ci" })).toThrow(/"setupScript"/);
  // Settings writes the whole template again: a setup that was not changed there goes back as it was.
  for (const saved of [
    { commands: "npm install" },
    { commands: ["npm install"], windowsCommands: "npm ci", injectPrimaryPath: false },
    { steps: [{ id: 123, commands: "npm install", windowsCommands: "npm ci", timeoutMs: "5" }] },
  ] as never[]) {
    store.set("here", "lanes.templates", [{ id: "old", name: "Old", setupScript: saved }]);
    save({ id: "old", name: "Older", setupScript: setupScriptToSave(setupScriptFormFrom(saved), saved) })();
    expect(templates.listTemplates()).toEqual([{ id: "old", name: "Older", setupScript: saved }]);
    expect(setupScriptToSave({ ...setupScriptFormFrom(saved), scriptPath: "setup.sh" }, saved)).toMatchObject({ scriptPath: "setup.sh" });
  }
  // Settings and a new lane read the same command out of a plain text one, whatever else is wrong around it.
  const old = { id: "old", name: null, dependencies: ["npm ci", { command: "npm ci" }, null], setupScript: { commands: "npm ci", steps: [null, { linuxCommands: "npm ci" }] }, copyPaths: [null, {}, ".vscode"], docker: 5, envVars: "A" } as unknown as LaneTemplate;
  expect(readableLaneTemplate(old)).toMatchObject({ name: "", dependencies: [{ command: ["npm", "ci"] }, { command: ["npm", "ci"] }, { command: [`can't be read${UNREADABLE_MARK}`] }], setupScript: { commands: ["npm ci"] }, copyPaths: [{ source: `can't be read${UNREADABLE_MARK}` }, { source: "" }, { source: ".vscode" }] });
  expect(templates.resolveTemplateAsEnvInit(old)).toMatchObject({ dependencies: [{ command: ["npm", "ci"] }, { command: ["npm", "ci"] }], copyPaths: [{ source: ".vscode" }] });
  // What this computer can read runs. The rest is named only where the setup used to break: a part it passed over must not stop a lane now.
  for (const [setupScript, runs, unreadable] of [
    [["npm ci"], [["npm ci"]], []],
    [{ steps: "npm ci" }, [["npm ci"]], []],
    [{ steps: [null, ["npm ci"], { commands: ["npm test"], windowsCommands: 42 }], macosCommands: 42 }, [["npm ci"], ["npm test"]], []],
    [{ commands: "npm ci", steps: [{ commands: [42] }] }, [["npm ci"]], ["setupScript.steps"]],
    [{ commands: "npm ci", steps: "" }, [["npm ci"]], []],
    [{ commands: "npm ci", unixCommands: 42 }, [["npm ci"]], ["setupScript.unixCommands"]],
    [{ commands: "npm test", unixCommands: "npm ci", linuxCommands: 42 }, [["npm ci"]], ["setupScript.linuxCommands"]],
    [{ steps: [{ commands: ["npm ci", {}] }, { commands: ["npm test"] }] }, [["npm ci"], ["npm test"]], ["setupScript.commands"]],
  ] as Array<[unknown, string[][], string[]]>) {
    const run = resolveSetupScriptConfig(templates.resolveTemplateAsEnvInit({ id: "old", setupScript } as never).setupScript, "linux");
    expect([run?.steps.map((step) => step.commands), run?.unreadable]).toEqual([runs, unreadable]);
  }
  expect(runnableLaneTemplate({ id: "old", setupScript: { steps: 5 } } as never).unreadable).toEqual(["setupScript.steps"]);
  // A path set to nothing is none: an empty source is the whole project.
  expect(templates.resolveTemplateAsEnvInit({ id: "old", copyPaths: "" } as never).copyPaths).toBeUndefined();
  // Without a name it was missing in the list, and the next save of the list lost it.
  store.set("here", "lanes.templates", [{ id: "old", copyPaths: ".env" }]);
  save({})();
  expect(templates.listTemplates()).toEqual([{ id: "old", name: "old", copyPaths: ".env" }, { id: "web", name: "Web" }]);
  // Settings asks this of the setup while it draws.
  for (const raw of [42, [42], {}]) expect(macosOnlyToolOnLinux({ unixCommands: raw, steps: [{ commands: ["npm ci"], unixCommands: raw }, { commands: ["ditto a b"] }] } as never)).toBe("ditto");
  templates.deleteTemplate("old");
  expect(templates.listTemplates()).toEqual([{ id: "web", name: "Web" }]);
});

const VARS = { version: { source: "agent" as const, agentInstruction: "The release", needsTools: true } };

describe("new-lane branch variables", () => {
  it("keeps variables and fallback when an older brain rewrites the combined defaults", () => {
    const store = memoryStore();
    const lanes = settings(store);
    lanes.setDefaults(
      { ...lanes.getDefaults(), branchPattern: "feature/{version}_{slug}" },
      { patternPicked: true, branchVars: VARS, branchFallback: { mode: "fallback-pattern", fallbackPattern: "wip/{slug}" } },
    );
    // An older brain saves only `{ start, templateId }` under the combined key.
    for (const key of store.rows.keys()) {
      if (key.includes("lanes.newLaneDefaults")) store.rows.set(key, { start: { from: "default", on: "local" }, templateId: null });
    }
    expect(lanes.getDefaults()).toMatchObject({
      branchPattern: "feature/{version}_{slug}",
      branchVars: VARS,
      branchFallback: { mode: "fallback-pattern", fallbackPattern: "wip/{slug}" },
    });
  });

  it("reads rows saved before variables existed without them, and a save of the start leaves them alone", () => {
    const store = memoryStore();
    const lanes = settings(store);
    const before = lanes.getDefaults();
    expect(before).not.toHaveProperty("branchVars");
    expect(before).not.toHaveProperty("branchFallback");

    lanes.setDefaults(before, { branchVars: VARS });
    // A save that carries no variable options (the start, a template) keeps them.
    lanes.setDefaults({ ...lanes.getDefaults(), branchVars: {}, templateId: "t1" });
    expect(lanes.getDefaults().branchVars).toEqual(VARS);

    lanes.setDefaults(lanes.getDefaults(), { branchVars: null, branchFallback: null });
    expect(lanes.getDefaults()).not.toHaveProperty("branchVars");
    expect(lanes.getDefaults()).not.toHaveProperty("branchFallback");
  });

  it("drops invalid saved entries instead of failing the read", () => {
    const store = memoryStore();
    const lanes = settings(store);
    lanes.setDefaults(lanes.getDefaults(), { branchVars: VARS });
    for (const key of store.rows.keys()) {
      if (key.includes("lanes.newLaneBranchVars")) {
        store.rows.set(key, { ...VARS, Bad: { source: "agent" }, cmd: { source: "shell", command: "rm -rf /" } });
      }
    }
    expect(lanes.getDefaults().branchVars).toEqual(VARS);
  });
});
