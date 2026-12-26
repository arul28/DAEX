import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pathKeyAcrossDataFolderMove } from "../../../shared/adeDirNames";
import type { LaneTemplate, ProjectConfigSnapshot } from "../../../shared/types";
import { pathKey } from "../shared/pathCompare";
import type { NewLaneAccountStore } from "./newLaneSettingsStore";
import { createProjectNewLaneSettings } from "./projectNewLaneSettings";

const auth = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("../../../../../ade-cli/src/services/account/sharedAccountAuthService", () => ({
  getSharedAccountAuthService: () => ({ getStatus: () => ({ signedIn: auth.userId !== null, userId: auth.userId }) }),
}));

/** The other proved addresses of a repository, by computer: empty until a test says one was renamed. */
const proved = vi.hoisted(() => ({ keys: new Map<string, string[]>() }));
vi.mock("../../../../../ade-cli/src/services/projects/accountProjectAliases", async (original) => ({
  ...await original<typeof import("../../../../../ade-cli/src/services/projects/accountProjectAliases")>(),
  repositoryKeysOnThisComputer: (own: string) => {
    const read = proved.keys.get(own) ?? [own];
    return { own, write: read[0], read, unproven: [], aliasesKnown: true };
  },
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
  proved.keys.clear();
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** As the account store: signed out, it has no rows and refuses a save. */
const account: NewLaneAccountStore = {
  get: (scope, key) => (auth.userId ? rows.get(`${scope}|${key}`) : undefined),
  set: (scope, key, value) => (auth.userId ? Boolean(rows.set(`${scope}|${key}`, structuredClone(value))) : false),
  list: (scope) => [...rows].flatMap(([row, value]) => (auth.userId && row.startsWith(`${scope}|`) ? [{ key: row.slice(scope.length + 1), value }] : [])),
  remove: (scope, key) => (auth.userId ? (rows.delete(`${scope}|${key}`), true) : false),
};

const computer = (name: string, origin: string | null = "https://github.com/acme/app.git", accountStore: NewLaneAccountStore | null = account) => {
  const settings: ReturnType<typeof createProjectNewLaneSettings> = createProjectNewLaneSettings({
    projectRoot: path.join(dir, name),
    settingsDir: path.join(dir, `${name}-home`),
    accountStore,
    // As the config service: each read of the settings asks for the notices too.
    projectConfigService: { get: () => ({ effective: {}, local: {}, accountNotices: settings.notices() }) as unknown as ProjectConfigSnapshot },
    logger: { info: () => {}, warn: () => {} },
    readOriginUrl: () => origin,
  });
  return settings;
};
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

  it("after a rename, a choice made under the old address reaches every computer, and one made under the new address reaches a computer that can't confirm it yet", () => {
    let clock = 0;
    const times = new Map<string, string>();
    const timed: NewLaneAccountStore = {
      ...account,
      set: (scope, key, value) => {
        times.set(`${scope}|${key}`, new Date((clock += 1000)).toISOString());
        return account.set(scope, key, value);
      },
      list: (scope) => account.list!(scope).map((row) => ({ ...row, updatedAt: times.get(`${scope}|${row.key}`) })),
      lastOnAccount: (scope, key) => account.get(scope, key),
    };
    const [before, now] = ["repo:github.com/acme/app", "repo:github.com/acme/new-app"];
    proved.keys.set(now, [now, before]);
    const desk = computer("desk", "https://github.com/acme/new-app.git", timed);
    // Offline for days: its proof of the old address is stale, so it knows only that one.
    const laptop = computer("laptop", "https://github.com/acme/app.git", timed);

    desk.setTemplates([template("a", "Web"), template("b", "Api")]);
    desk.setDefaults({ ...desk.getDefaults(), templateId: "a" });
    expect(names(laptop)).toEqual(["Api", "Web"]);
    expect(laptop.getDefaults().templateId).toBe("a");

    laptop.setTemplates([...laptop.getTemplates(), template("c", "Laptop")]);
    laptop.setDefaults({ ...laptop.getDefaults(), templateId: "c" });
    desk.adoptLegacySettings();
    expect(names(desk)).toEqual(["Api", "Laptop", "Web"]);
    expect(desk.getDefaults().templateId).toBe("c");

    desk.setTemplates(desk.getTemplates().filter((entry) => entry.id !== "b"));
    desk.adoptLegacySettings();
    expect(names(desk)).toEqual(["Laptop", "Web"]);
    expect(names(laptop)).toEqual(["Laptop", "Web"]);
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
    // It belongs to its repository: with another remote it is not shown.
    expect(computer("laptop", "https://github.com/acme/other.git").notices()).toEqual([]);
    const mine = rows;
    rows = new Map();
    auth.userId = "another";
    expect(laptop.resolveNotice(notice!.key, "use_local")).toBe(false);
    expect([...rows]).toEqual([]);
    rows = mine;
    auth.userId = "me";
    expect(laptop.resolveNotice(notice!.key, "use_local")).toBe(true);
    expect(desk.getDefaults()).toMatchObject({ templateId: "b", branchPattern: "mine/{slug}" });
    expect(laptop.notices()).toEqual([]);
  });

  it("changed while signed out wait for the account they were made under", () => {
    const laptop = computer("laptop");
    laptop.setTemplates([template("a", "Mine")]);
    auth.userId = null;
    laptop.setTemplates([template("a", "Mine, changed", { API_TOKEN: "secret" })]);
    laptop.setDefaults({ ...laptop.getDefaults(), templateId: "a" });

    const mine = new Map(rows);
    rows.clear();
    auth.userId = "another";
    // Also while the file cannot be written: then nothing goes to the account.
    fs.chmodSync(path.join(dir, "laptop-home"), 0o500);
    laptop.adoptLegacySettings();
    expect([...rows]).toEqual([]);
    fs.chmodSync(path.join(dir, "laptop-home"), 0o700);
    laptop.adoptLegacySettings();
    expect([names(laptop), laptop.getDefaults().templateId, [...rows]]).toEqual([[], null, []]);
    laptop.setTemplates([template("b", "Theirs")]);

    rows = mine;
    auth.userId = "me";
    laptop.adoptLegacySettings();
    expect([names(computer("desk")), computer("desk").getDefaults().templateId]).toEqual([["Mine, changed"], "a"]);
    expect(laptop.getTemplates()[0]?.envVars).toEqual({ API_TOKEN: "secret" });
  });

  it("keep a template that the account has no room for on this computer, with a notice, and nothing leaves the account for it", () => {
    const laptop = computer("laptop");
    const desk = computer("desk");
    const big = (id: string, name: string) => ({ ...template(id, name), description: "x".repeat(9_000) }) as LaneTemplate;
    laptop.setTemplates([template("a", "A"), big("b", "Big")]);
    laptop.setTemplates([template("a", "A, now big"), big("b", "Big"), big("c", "Second")].map((entry) => (entry.id === "a" ? big("a", entry.name) : entry)));
    expect(names(laptop)).toEqual(["A, now big", "Big", "Second"]);
    expect(names(desk)).toEqual(["A", "Big"]);
    expect(laptop.notices().map((notice) => [notice.kind, notice.label])).toEqual([
      ["kept_here", 'Lane template "A, now big"'], ["kept_here", 'Lane template "Second"'],
    ]);
    expect(desk.notices()).toEqual([]);

    // Signed out, and with another account in between, they go on working here.
    auth.userId = null;
    expect(names(laptop)).toEqual(["A, now big", "Big", "Second"]);
    const mine = rows;
    rows = new Map();
    auth.userId = "another";
    expect([names(laptop), laptop.notices()]).toEqual([[], []]);
    rows = mine;
    auth.userId = "me";
    expect(names(laptop)).toEqual(["A, now big", "Big", "Second"]);

    // Deleted on the other computer, one is gone and leaves room for the next.
    desk.setTemplates(desk.getTemplates().filter((entry) => entry.id !== "b"));
    laptop.adoptLegacySettings();
    expect(names(laptop)).toEqual(["A, now big", "Second"]);
    expect(names(desk)).toEqual(["A, now big"]);
    expect(laptop.notices().map((notice) => notice.label)).toEqual(['Lane template "Second"']);
    laptop.setTemplates([]);
    expect([names(laptop), names(desk), laptop.notices()]).toEqual([[], [], []]);

    // A save the account refuses changes nothing.
    laptop.setTemplates([template("a", "A")]);
    const refusing = computer("laptop", undefined, { ...account, set: () => false });
    expect(() => refusing.setTemplates([big("b", "Big"), big("c", "Second")])).toThrow();
    expect([names(laptop), laptop.notices()]).toEqual([["A"], []]);
  });

  it("an older version saved in a file reach the account beside what it has, and a different default asks", () => {
    const desk = computer("desk");
    desk.setTemplates([template("a", "Account")]);
    desk.setDefaults({ ...desk.getDefaults(), templateId: "a" });
    const file = path.join(dir, "laptop-home", "new-lane-settings.json");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify({
      "repo:github.com/acme/app|lanes.templates": [template("a", "File")],
      "repo:github.com/acme/app|lanes.newLaneDefaults": { start: { on: "remote" }, templateId: "a" },
    }));
    const laptop = computer("laptop");
    expect(names(laptop)).toEqual(["Account"]);
    desk.setDefaults({ ...desk.getDefaults(), templateId: null, start: { from: "default", on: "local" } });
    laptop.adoptLegacySettings();
    laptop.adoptLegacySettings();
    expect(names(desk)).toEqual(["Account", "File (this computer)"]);
    // The default goes with the template it was picked for, and the other start asks.
    expect(desk.getTemplates().find((entry) => entry.id === desk.getDefaults().templateId)?.name).toBe("File (this computer)");
    expect([desk.getDefaults().start.on, laptop.notices().length]).toEqual(["local", 1]);
    laptop.setDefaults({ ...laptop.getDefaults(), start: { from: "default", on: "remote" } }, {});
    expect(laptop.notices()).toEqual([]);
  });

  it("of a project with no remote that an older version kept in the account come over at the sign-in, beside what was changed before it", () => {
    const place = createHash("sha256").update(pathKeyAcrossDataFolderMove(pathKey(path.join(dir, "solo")))).digest("hex").slice(0, 16);
    rows.set(`all|lanes.templates.local.${place}`, [template("a", "Old")]);
    rows.set(`all|lanes.newLaneDefaults.local.${place}`, { start: { on: "remote" }, templateId: null });
    // Kept in a file, under a path the folder had before a rename.
    const renamed = path.join(dir, "renamed-home", "new-lane-settings.json");
    fs.mkdirSync(path.dirname(renamed));
    fs.writeFileSync(renamed, JSON.stringify({ [`all|lanes.templates.local.${place}`]: [template("b", "Filed")] }));
    auth.userId = null;
    expect(names(computer("renamed", null))).toEqual(["Filed"]);
    const solo = computer("solo", null);
    expect(names(solo)).toEqual([]);
    solo.setDefaults({ ...solo.getDefaults(), templateId: "a" });
    auth.userId = "me";
    expect(names(solo)).toEqual(["Old"]);
    expect(solo.getDefaults().templateId).toBe("a");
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
