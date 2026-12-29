import { describe, expect, it, vi } from "vitest";
import { createBotRegistryStore, type BotRegistrySettings } from "./botRegistryStore";
import { projectCtoBotId, writeProjectCtoRows } from "./botMigration";
import { botSettingKey, ctoBotIdFor, parseBotRows } from "../../../../desktop/src/shared/botRegistry";
import { CTO_HOME_SETTING_KEY } from "../../../../desktop/src/shared/ctoHomeMachine";
import type { RepositoryKeys } from "../../../../desktop/src/shared/repositoryAliases";
import { saveCtoHomeChoice, settleCtoHome } from "../../../../desktop/src/main/services/cto/ctoHomeAcrossAddresses";

/** The account's settings rows, as the machine's cache holds them (the process boundary). */
function accountRows(seed: Array<{ key: string; value: unknown }> = []) {
  const rows = new Map<string, { scope: string; key: string; value: unknown; updatedAt: string }>();
  let revision = 0;
  let clock = Date.parse("2026-12-03T00:00:00.000Z");
  const put = (scope: string, key: string, value: unknown) => {
    clock += 1000;
    rows.set(`${scope}\u0000${key}`, { scope, key, value, updatedAt: new Date(clock).toISOString() });
    revision += 1;
    return true;
  };
  for (const row of seed) put("all", row.key, row.value);
  const settings = {
    list: (scope?: string) => [...rows.values()].filter((row) => !scope || row.scope === scope),
    get: (scope: string, key: string) => rows.get(`${scope}\u0000${key}`)?.value,
    set: vi.fn(put),
    revision: () => revision,
    sync: async (): Promise<string> => "ready",
  };
  return { settings, registry: createBotRegistryStore({ settings: () => settings as unknown as BotRegistrySettings }) };
}

const project = { projectId: "project-app", displayName: "app", origin: "git@github.com:acme/app.git", deviceId: "device-a" };
const ID = projectCtoBotId(project)!;
const identity = () => ({ name: "Atlas", avatar: null, personality: null });

describe("a project's CTO becomes a scout once, and never again after a delete", () => {
  it.each([false, true])("keeps the local CTO, home and main selection after linking GitHub (duplicate already exists: %s)", async (duplicate) => {
    const { settings, registry } = accountRows();
    const local = { ...project, origin: null };
    const localId = projectCtoBotId(local)!;
    const thisMachine = { deviceId: project.deviceId, name: () => "Studio" };
    await writeProjectCtoRows({ registry, project: local, identity, thisMachine, now: () => new Date("2026-12-01") });
    const note = registry.get(localId)!.project!;
    await registry.write([{ part: "project", botId: localId, value: { ...note, mainAt: "2026-12-01T00:00:00.000Z" } }]);
    if (duplicate) {
      await writeProjectCtoRows({
        registry, project: { ...project, deviceId: "device-b" }, identity: () => null,
        thisMachine: { deviceId: "device-b", name: () => "Laptop" }, now: () => new Date("2026-12-02"),
      });
      expect(registry.list()).toHaveLength(2);
      // The duplicate's open claimed its home in the repository's scope.
      expect(settings.get("repo:github.com/acme/app", CTO_HOME_SETTING_KEY)).toMatchObject({ deviceId: "device-b" });
    }

    for (const checkout of [project, { ...project, deviceId: "device-b", projectId: "clone" }]) {
      await writeProjectCtoRows({ registry, project: checkout, identity: () => null });
      expect(registry.list().map((bot) => bot.id)).toEqual([localId]);
      expect(registry.get(ID)).toMatchObject({
        id: localId, name: "Atlas", home: { deviceId: project.deviceId },
        project: { origin: project.origin, mainAt: "2026-12-01T00:00:00.000Z" },
      });
    }

    // The person moving the CTO after the link still reaches the scout the
    // folder's own id names, so routing follows the new machine.
    const keys: RepositoryKeys = { own: "repo:github.com/acme/app", write: "repo:github.com/acme/app", read: ["repo:github.com/acme/app"], unproven: [], aliasesKnown: true };
    const laptop = { version: 1 as const, deviceId: "device-b", name: "Laptop", hostname: null, chosenAt: "2026-12-05T00:00:00.000Z" };
    // The link rewrote the repository's old home record to the CTO that stayed.
    expect(settings.get(keys.write, CTO_HOME_SETTING_KEY)).toMatchObject({ deviceId: project.deviceId });
    settings.set(keys.write, CTO_HOME_SETTING_KEY, laptop);
    settleCtoHome(settings, keys);
    expect(registry.get(localId)?.home).toMatchObject({ kind: "machine", deviceId: "device-b", name: "Laptop" });
  });

  it("keeps both home records and the previous model if a Cloud move fails its key check", async () => {
    const { settings, registry } = accountRows();
    await writeProjectCtoRows({ registry, project, identity, thisMachine: { deviceId: project.deviceId, name: () => "Studio" } });
    const oldHome = registry.get(ID)!.home;
    const scope = "repo:github.com/acme/app";
    const keys: RepositoryKeys = { own: scope, write: scope, read: [scope], unproven: [], aliasesKnown: true };
    const move = { version: 1 as const, deviceId: "cloud-device", name: "Cloud", hostname: null, chosenAt: "2026-12-08T00:00:00.000Z", cloudInstanceId: "inst" };
    const modelId = "openai/gpt-5.4";
    await registry.write([{ part: "brain", botId: ID, value: { modelId, reasoningEffort: null } }]);
    const before = settings.list();
    const store = settings as unknown as BotRegistrySettings;
    await expect(saveCtoHomeChoice(store, keys, move)).rejects.toMatchObject({ adeExpected: "user" });

    let rejected = true;
    let changeHome = false;
    const cloud = createBotRegistryStore({
      settings: () => store,
      localCloud: () => ({ deviceId: move.deviceId, machineKey: "machine-key", instanceId: move.cloudInstanceId }),
      readCloudKeys: async () => {
        if (changeHome) settings.set("all", botSettingKey("home", ID), { ...oldHome, deviceId: "other" });
        return { unknown: false, signIns: [{ id: "codex", method: "key", saved: true, eligibleForExplicitUse: true, rejectedAt: rejected ? move.chosenAt : null }] };
      },
    });
    // As on a Cloud terminal with --home this, the caller supplies an ordinary device id.
    const home = { part: "home", botId: ID, value: { kind: "machine", deviceId: move.deviceId, name: move.name, chosenAt: move.chosenAt } } as const;
    const brain = { part: "brain", botId: ID, value: { modelId, reasoningEffort: null, useApiKey: true } } as const;
    await expect(cloud.write([home])).rejects.toMatchObject({ adeExpected: "user" });
    await expect(cloud.write([home, brain])).rejects.toMatchObject({ adeExpected: "user" });
    expect(settings.list()).toEqual(before);

    rejected = false;
    changeHome = true;
    await expect(cloud.write([home, brain])).rejects.toMatchObject({ adeExpected: "user" });
    expect(cloud.get(ID)?.home?.deviceId).toBe("other");
    expect(cloud.get(ID)?.brain?.useApiKey).toBeUndefined();
    expect(settings.get(scope, CTO_HOME_SETTING_KEY)).toMatchObject({ deviceId: project.deviceId });

    changeHome = false;
    await cloud.write([home, brain]);
    expect(cloud.get(ID)).toMatchObject({ home: { kind: "cloud", instanceId: "inst" }, brain: { modelId, useApiKey: true } });
    expect(settings.get(scope, CTO_HOME_SETTING_KEY)).toMatchObject({ cloudInstanceId: "inst" });
  });

  it("writes its rows on the first open, homed on the computer that made it, and nothing on a later open anywhere", async () => {
    const { settings, registry } = accountRows();
    const thisMachine = { deviceId: "device-a", name: async () => "Studio" };
    await expect(writeProjectCtoRows({ registry, project, identity, thisMachine })).resolves.toMatchObject({ outcome: "written", botId: ID, rows: ["bot", "project", "home"] });
    const record = registry.get(ID)!;
    expect(record).toMatchObject({ kind: "cto", name: "Atlas", project: { origin: project.origin }, home: { kind: "machine", deviceId: "device-a", name: "Studio" } });

    await registry.write([{ part: "bot", botId: ID, value: { v: 1, id: ID, kind: "cto", name: "Release lead", look: record.look, createdAt: record.createdAt, createdBy: record.createdBy } }]);
    const writesBefore = settings.set.mock.calls.length;
    // Another machine with the same repository computes the same id, finds it
    // there, and never claims its home.
    await expect(writeProjectCtoRows({
      registry,
      project: { ...project, deviceId: "device-b", projectId: "project-other" },
      identity,
      thisMachine: { deviceId: "device-b", name: () => "Laptop" },
    })).resolves.toEqual({ outcome: "present", botId: ID });
    expect(settings.set.mock.calls.length).toBe(writesBefore);
    expect(registry.read().bots.filter((bot) => bot.id === ID).map((bot) => [bot.name, bot.home?.kind === "machine" ? bot.home.deviceId : null])).toEqual([["Release lead", "device-a"]]);
  });

  it.each([
    ["deleted on another machine before this one ever saw it (the tombstone alone)", false],
    ["deleted after its rows were written", true],
  ])("leaves a CTO %s deleted", async (_label, migratedFirst) => {
    const { settings, registry } = accountRows(migratedFirst ? [] : [{ key: botSettingKey("deleted", ID), value: { v: 1, deletedAt: "2026-12-01T00:00:00.000Z" } }]);
    if (migratedFirst) {
      await writeProjectCtoRows({ registry, project, identity });
      await registry.write([{ part: "deleted", botId: ID, value: { v: 1, deletedAt: "2026-12-02T00:00:00.000Z" } }]);
    }
    const writesBefore = settings.set.mock.calls.length;
    await expect(writeProjectCtoRows({ registry, project, identity })).resolves.toEqual({ outcome: "deleted", botId: ID });
    expect(settings.set.mock.calls.length).toBe(writesBefore);
    expect(registry.get(ID)).toBeNull();
    expect(registry.isDeleted(ID)).toBe(true);
  });

  it("leaves a CTO deleted when the delete came before the folder's first remote", async () => {
    const { settings, registry } = accountRows();
    const local = { ...project, origin: null };
    const localId = projectCtoBotId(local)!;
    await writeProjectCtoRows({ registry, project: local, identity });
    await registry.write([{ part: "deleted", botId: localId, value: { v: 1, deletedAt: "2026-12-02T00:00:00.000Z" } }]);
    // The repository address is a new way to name the same CTO, not a new CTO.
    await expect(writeProjectCtoRows({ registry, project, identity })).resolves.toEqual({ outcome: "deleted", botId: ID });
    expect(registry.isDeleted(localId)).toBe(true);
    expect(registry.get(ID)).toBeNull();
    // The delete is carried to the repository's own address, so every client sees it.
    expect(registry.isDeleted(ID)).toBe(true);
    expect(settings.get("all", botSettingKey("bot", ID))).toBeUndefined();
  });

  it.each([
    ["an older build's duplicate falls to the delete", 2, "deleted"],
    ["a CTO the person made after the delete stays", 4, "present"],
  ])("a delete before the first remote: %s", async (_label, duplicateDay, expected) => {
    const { registry } = accountRows();
    const local = { ...project, origin: null };
    const localId = projectCtoBotId(local)!;
    await writeProjectCtoRows({ registry, project: local, identity, now: () => new Date("2026-12-01") });
    await registry.write([{ part: "deleted", botId: localId, value: { v: 1, deletedAt: "2026-12-03T00:00:00.000Z" } }]);
    await writeProjectCtoRows({
      registry, project: { ...project, deviceId: "device-b" }, identity: () => null, now: () => new Date(`2026-12-0${duplicateDay}`),
    });
    await expect(writeProjectCtoRows({ registry, project, identity })).resolves.toMatchObject({ outcome: expected, botId: ID });
    expect(registry.get(ID) === null).toBe(expected === "deleted");
  });

  it("does not carry a delete made for a different repository", async () => {
    const { settings, registry } = accountRows();
    // This repository's CTO was made earlier, from its own checkout.
    await writeProjectCtoRows({ registry, project, identity, now: () => new Date("2026-12-01") });
    // This folder's CTO was later linked to another repository, then deleted.
    const local = { ...project, origin: null };
    const localId = projectCtoBotId(local)!;
    await writeProjectCtoRows({ registry, project: local, identity, now: () => new Date("2026-12-02") });
    settings.set("all", botSettingKey("project", localId), {
      origin: "https://github.com/acme/old", name: "app", addresses: ["repo:github.com/acme/old"],
    });
    await registry.write([{ part: "deleted", botId: localId, value: { v: 1, deletedAt: "2026-12-03T00:00:00.000Z" } }]);
    await expect(writeProjectCtoRows({ registry, project, identity })).resolves.toMatchObject({ outcome: "present", botId: ID });
    expect(registry.get(ID)?.id).toBe(ID);
    expect(registry.isDeleted(ID)).toBe(false);
  });

  it("is never written by a computer that hasn't read the account, where it looks missing", async () => {
    const { settings, registry } = accountRows();
    settings.sync = async () => "unavailable";
    await expect(writeProjectCtoRows({ registry, project, identity })).resolves.toMatchObject({ outcome: "unavailable", reason: "account_unread" });
    expect(settings.set).not.toHaveBeenCalled();
    // The account's answer brings the CTO the person has: it stays as it is.
    settings.sync = async () => {
      settings.set("all", botSettingKey("bot", ID), { v: 1, id: ID, kind: "cto", name: "Release lead", look: {}, createdAt: "2026-11-01T00:00:00.000Z", createdBy: { kind: "person" } });
      return "ready";
    };
    await writeProjectCtoRows({ registry, project, identity });
    expect(registry.get(ID)?.name).toBe("Release lead");
  });
});

/** acme/app became acme/new: some checkouts still use the old address (GitHub forwards it). */
describe("a renamed repository's CTO", () => {
  const OLD = "repo:github.com/acme/app";
  const NEW = "repo:github.com/acme/new";
  const keysAt = (own: string): RepositoryKeys => ({ own, write: NEW, read: [NEW, OLD], unproven: [], aliasesKnown: true });
  const studio = { version: 1, deviceId: "device-a", name: "Studio", hostname: null, chosenAt: "2026-09-29T18:00:00.000Z" };
  const at = (origin: string, deviceId: string) => ({ ...project, origin, deviceId });
  const laptop = { deviceId: "device-b", name: () => "Laptop" };

  it("is one scout at every address, keeps the home the person chose, and is deleted at all of them", async () => {
    const { settings, registry } = accountRows();
    settings.set(OLD, CTO_HOME_SETTING_KEY, studio);
    // A build that didn't know the rename: the laptop made a second CTO and claimed its home.
    const alone = { own: NEW, write: NEW, read: [NEW], unproven: [], aliasesKnown: true };
    await writeProjectCtoRows({ registry, project: at("https://github.com/acme/app", "device-a"), identity, now: () => new Date("2026-12-03T10:00:00.000Z") });
    await writeProjectCtoRows({ registry, keys: alone, project: at("https://github.com/acme/new", "device-b"), identity, thisMachine: laptop, now: () => new Date("2026-12-03T11:00:00.000Z") });
    expect(registry.list()).toHaveLength(2);
    expect(settings.get(NEW, CTO_HOME_SETTING_KEY)).toMatchObject({ deviceId: "device-b" });

    for (const [origin, own] of [["https://github.com/acme/new", NEW], ["https://github.com/acme/app", OLD]] as const) {
      await writeProjectCtoRows({ registry, keys: keysAt(own), project: at(origin, "device-b"), identity, thisMachine: laptop });
      settleCtoHome(settings, keysAt(own));
    }
    expect(registry.list().map((bot) => [bot.id, bot.home])).toEqual([[ctoBotIdFor(OLD), expect.objectContaining({ deviceId: "device-a", chosenAt: studio.chosenAt })]]);
    expect(registry.get(ctoBotIdFor(NEW))?.id).toBe(ctoBotIdFor(OLD));
    expect([OLD, NEW].map((scope) => settings.get(scope, CTO_HOME_SETTING_KEY))).toEqual([studio, studio]);

    // A client that still holds the other address's id deletes the one CTO.
    await registry.write([{ part: "deleted", botId: ctoBotIdFor(NEW), value: { v: 1, deletedAt: "2026-12-04T00:00:00.000Z" } }]);
    expect(registry.list()).toEqual([]);
    await expect(writeProjectCtoRows({ registry, keys: keysAt(NEW), project: at("https://github.com/acme/new", "device-b"), identity })).resolves.toMatchObject({ outcome: "deleted" });
  });

  it("is one scout when two computers each proved only some addresses, and its pin follows", () => {
    const [a, b, c] = ["repo:github.com/acme/a", "repo:github.com/acme/b", "repo:github.com/acme/c"];
    const cto = (scope: string, day: number, addresses: string[]) => {
      const id = ctoBotIdFor(scope);
      return [
        { scope: "all", key: botSettingKey("bot", id), value: { v: 1, id, kind: "cto", name: scope, look: {}, createdAt: `2026-11-0${day}T00:00:00.000Z`, createdBy: { kind: "person" } } },
        { scope: "all", key: botSettingKey("project", id), value: { origin: null, name: "app", addresses } },
      ];
    };
    const parsed = parseBotRows([
      ...cto(a, 1, [a, c]), ...cto(b, 2, [b, c]),
      { scope: "all", key: "bots.pins", value: { v: 1, ids: [ctoBotIdFor(b), ctoBotIdFor(a)] } },
    ]);
    expect(parsed.bots.map((bot) => bot.id)).toEqual([ctoBotIdFor(a)]);
    expect(parsed.pins).toEqual([ctoBotIdFor(a)]);
  });

  it("goes back to a computer the person picks while its DAEX Cloud computer isn't made yet", async () => {
    const { settings, registry } = accountRows();
    await writeProjectCtoRows({ registry, keys: keysAt(NEW), project: at("https://github.com/acme/new", "device-a"), identity });
    const id = ctoBotIdFor(NEW);
    await registry.write([{ part: "home", botId: id, value: { kind: "cloud", instanceId: null, deviceId: null, machineKey: null, chosenAt: "2026-12-05T00:00:00.000Z" } }]);
    settings.set(NEW, CTO_HOME_SETTING_KEY, studio);
    settleCtoHome(settings, keysAt(NEW));
    expect(registry.get(id)?.home).toMatchObject({ kind: "cloud" });
    settings.set(NEW, CTO_HOME_SETTING_KEY, { ...studio, chosenAt: "2026-12-06T00:00:00.000Z" });
    settleCtoHome(settings, keysAt(NEW));
    expect(registry.get(id)?.home).toMatchObject({ kind: "machine", deviceId: "device-a" });
  });

  it("waits for a new computer to learn the addresses before it makes one", async () => {
    const { settings, registry } = accountRows();
    const unknown: RepositoryKeys = { own: NEW, write: NEW, read: [NEW], unproven: [], aliasesKnown: false };
    const args = { registry, keys: unknown, project: at("https://github.com/acme/new", "device-b"), identity, thisMachine: laptop };
    await expect(writeProjectCtoRows({ ...args, waitForAddresses: true })).resolves.toMatchObject({ reason: "addresses_unknown" });
    expect(settings.set).not.toHaveBeenCalled();
    // GitHub never answered (no access): the project still gets its CTO.
    await expect(writeProjectCtoRows({ ...args, waitForAddresses: false })).resolves.toMatchObject({ outcome: "written" });
  });

  it("stays uncreated for unused projects when hasExistingCto is false, but still carries over legacy cto.homeMachine", async () => {
    const { settings, registry } = accountRows();
    const freshProject = { ...project, origin: "git@github.com:acme/fresh.git" };
    await expect(writeProjectCtoRows({
      registry,
      project: freshProject,
      identity,
      hasExistingCto: () => false,
    })).resolves.toMatchObject({ outcome: "uncreated" });
    expect(settings.set).not.toHaveBeenCalled();
    expect(registry.list()).toEqual([]);

    // Legacy `cto.homeMachine` on the account still carries over even when this checkout has no local CTO files.
    settings.set("repo:github.com/acme/fresh", CTO_HOME_SETTING_KEY, studio);
    await expect(writeProjectCtoRows({
      registry,
      project: freshProject,
      identity,
      hasExistingCto: () => false,
    })).resolves.toMatchObject({ outcome: "written" });
    expect(registry.list()).toHaveLength(1);
  });
});
