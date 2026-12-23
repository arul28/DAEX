import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LaneTemplate, ProjectConfigSnapshot } from "../../../shared/types";
import type { NewLaneAccountStore } from "./newLaneSettingsStore";
import { createProjectNewLaneSettings } from "./projectNewLaneSettings";

const auth = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("../../../../../ade-cli/src/services/account/sharedAccountAuthService", () => ({
  getSharedAccountAuthService: () => ({ getStatus: () => ({ signedIn: auth.userId !== null, userId: auth.userId }) }),
}));

// Data contract: lane templates and new-lane defaults survive a sign-out, and
// what a person changes meanwhile reaches the account without replacing
// another computer's change.

let dir: string;
let rows: Map<string, unknown>;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-new-lanes-"));
  rows = new Map();
  auth.userId = "me";
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** As the account store: signed out, it has no rows and refuses a save. */
const account: NewLaneAccountStore = {
  get: (scope, key) => (auth.userId ? rows.get(`${scope}|${key}`) : undefined),
  set: (scope, key, value) => (auth.userId ? Boolean(rows.set(`${scope}|${key}`, structuredClone(value))) : false),
  list: (scope) => [...rows].flatMap(([row, value]) => (auth.userId && row.startsWith(`${scope}|`) ? [{ key: row.slice(scope.length + 1), value }] : [])),
  remove: (scope, key) => (auth.userId ? (rows.delete(`${scope}|${key}`), true) : false),
};

const computer = (name: string, origin: string | null = "https://github.com/acme/app.git", accountStore: NewLaneAccountStore | null = account) =>
  createProjectNewLaneSettings({
    projectRoot: path.join(dir, name),
    settingsDir: path.join(dir, `${name}-home`),
    accountStore,
    projectConfigService: { get: () => ({ effective: {}, local: {} }) as unknown as ProjectConfigSnapshot },
    logger: { info: () => {}, warn: () => {} },
    readOriginUrl: () => origin,
  });
const template = (id: string, name: string, envVars?: Record<string, string>): LaneTemplate => ({ id, name, ...(envVars ? { envVars } : {}) });
const names = (settings: ReturnType<typeof computer>) => settings.getTemplates().map((entry) => entry.name).sort();

describe("new-lane settings of a project", () => {
  it("stay in use after a sign-out, and changes made then reach the account beside another computer's", () => {
    const laptop = computer("laptop");
    const desk = computer("desk");
    laptop.setTemplates([template("a", "Web", { API_TOKEN: "secret" }), template("b", "Old"), template("c", "Api")]);
    laptop.setDefaults({ ...laptop.getDefaults(), templateId: "a" });

    auth.userId = null;
    expect(names(laptop)).toEqual(["Api", "Old", "Web"]);
    expect(laptop.getTemplates().find((entry) => entry.id === "a")?.envVars).toEqual({ API_TOKEN: "secret" });
    laptop.setTemplates([template("a", "Web", { API_TOKEN: "secret" }), template("c", "Api here"), template("d", "New")]);
    laptop.setDefaults({ ...laptop.getDefaults(), templateId: "d" });
    expect(laptop.getDefaults().templateId).toBe("d");

    auth.userId = "me";
    desk.setTemplates([...desk.getTemplates().map((entry) => (entry.id === "c" ? { ...entry, name: "Api there" } : entry)), template("e", "Desk")]);
    // Until the account has answered, this computer keeps showing its own.
    expect(names(laptop)).toEqual(["Api here", "New", "Web"]);
    laptop.adoptLegacySettings();
    laptop.adoptLegacySettings();

    expect(names(desk)).toEqual(["Api here (this computer)", "Api there", "Desk", "New", "Web"]);
    expect(names(laptop)).toEqual(names(desk));
    expect(desk.getDefaults().templateId).toBe("d");
    expect(laptop.notices()).toEqual([]);
    expect(JSON.stringify([...rows])).not.toContain("secret");
  });

  it("keep a default that another computer also changed, until the person answers", () => {
    const laptop = computer("laptop");
    const desk = computer("desk");
    laptop.setTemplates([template("a", "A"), template("b", "B")]);
    laptop.setDefaults({ ...laptop.getDefaults(), templateId: "a" });
    auth.userId = null;
    laptop.setDefaults({ ...laptop.getDefaults(), templateId: "b", branchPattern: "mine/{slug}" }, { patternPicked: true });
    auth.userId = "me";
    desk.setDefaults({ ...desk.getDefaults(), templateId: null });
    laptop.adoptLegacySettings();

    expect(laptop.getDefaults()).toMatchObject({ templateId: null, branchPattern: "mine/{slug}" });
    const [notice] = laptop.notices();
    expect(laptop.resolveNotice(notice!.key, "use_local")).toBe(true);
    expect(desk.getDefaults()).toMatchObject({ templateId: "b", branchPattern: "mine/{slug}" });
    expect(laptop.notices()).toEqual([]);
  });

  it("of a project with no remote stay on this computer, and reach the account once it has one", () => {
    const local = computer("solo", null);
    local.setTemplates([template("a", "Solo")]);
    expect(rows.size).toBe(0);
    const published = computer("solo");
    expect(names(published)).toEqual(["Solo"]);
    published.adoptLegacySettings();
    expect(names(computer("desk"))).toEqual(["Solo"]);
  });
});
