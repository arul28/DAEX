import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { createAccountSettingsStore } from "../../../../../ade-cli/src/services/account/accountSettingsStore";
import { createProjectConfigService } from "../config/projectConfigService";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { applyStepsToDraft, draftToSteps } from "../../../renderer/components/automations/builder/draftBridge";
import { automationCloudHomeProblem } from "../../../shared/automationCloud";
import { createAutomationRuleAccountStore } from "./automationRuleAccountStore";
import { scopeAutomationAdeActionArgs } from "./automationService";

/**
 * Rules that follow the account, across two computers that share one account.
 * Everything is real (config service, rule store, account settings store with
 * its cache and queue) except the relay, the network boundary, which keeps
 * the later write per key as the Worker does.
 */

const roots: string[] = [];
/** Each computer's open database: closed first, since Windows can't remove an open file. */
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;
const SCOPE = "repo:github.com/acme/widgets";

function createRelay() {
  let clock = Date.parse("2026-11-09T10:00:00Z");
  const rows = new Map<string, Record<string, unknown>>();
  const stamp = () => new Date((clock += 1000)).toISOString();
  return {
    baseUrl: "test-relay",
    async getAccountSettings(options?: { since?: string | null }) {
      const since = options?.since ?? "";
      const settings = [...rows.values()]
        .filter((row) => String(row.updatedAt) > since)
        .sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
      return { settings: settings as never, cursor: (settings.at(-1)?.updatedAt as string | undefined) ?? since, truncated: false };
    },
    async putAccountSettings(settings: Array<{ scope: string; key: string; value: unknown; changedAt: string }>, deviceId: string | null) {
      let updatedAt: string | null = null;
      for (const setting of settings) {
        updatedAt = stamp();
        rows.set(`${setting.scope}|${setting.key}`, { ...setting, updatedAt, writerDeviceId: deviceId });
      }
      return { updatedAt };
    },
    async deleteAccountSetting(scope: string, key: string) {
      rows.set(`${scope}|${key}`, { scope, key, value: null, updatedAt: stamp(), changedAt: null, writerDeviceId: null, deleted: true });
      return true;
    },
  };
}

const rule = (id: string, prompt: string) => ({
  id,
  name: id,
  enabled: true,
  mode: "review",
  triggers: [{ type: "schedule", cron: "0 9 * * *" }],
  execution: { kind: "agent-session", session: {} },
  prompt,
});

async function createComputer(args: {
  name: string;
  relay: ReturnType<typeof createRelay>;
  rules?: unknown[];
  user?: { id: string | null };
  clock?: { now: number };
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ade-rules-${args.name}-`));
  roots.push(root);
  const projectRoot = path.join(root, "repo");
  const adeDir = path.join(projectRoot, ".ade");
  fs.mkdirSync(adeDir, { recursive: true });
  fs.writeFileSync(
    path.join(adeDir, "local.yaml"),
    YAML.stringify({ version: 1, testSuites: [], laneOverlayPolicies: [], automations: args.rules ?? [] }),
  );
  const user = args.user ?? { id: "user-1" };
  const account = createAccountSettingsStore({
    adeDir: path.join(root, "machine"),
    relay: args.relay as never,
    getAccountUserId: () => user.id,
    getDeviceId: () => args.name,
  });
  const db = await openFreshKvDb(path.join(adeDir, "ade.db"), silent);
  closers.push(() => db.close());
  const config = createProjectConfigService({ projectRoot, settingsDir: adeDir, projectId: args.name, db, logger: silent });
  const store = createAutomationRuleAccountStore({
    backend: account,
    readOriginUrl: () => "git@github.com:acme/widgets.git",
    thisComputer: () => ({ deviceId: args.name, name: args.name }),
    projectRoot,
    accountUserId: () => user.id,
    statePath: path.join(adeDir, "automation-rules.state.json"),
    logger: silent,
    ...(args.clock ? { now: () => args.clock!.now } : {}),
  });
  config.setAutomationRuleStore(store);
  /** What the brain does after each sync: move, then claim and confirm. */
  const settle = async () => {
    const confirmed = await store.syncedEverything();
    const moved = config.migrateAutomationRulesToAccount();
    config.reconcileAutomationRules({ confirmed: confirmed && moved.moved === 0 });
  };
  const rules = () => Object.fromEntries(config.get().effective.automations.map((entry) => [entry.id, entry]));
  const fileRuleIds = () =>
    ((YAML.parse(fs.readFileSync(path.join(adeDir, "local.yaml"), "utf8"))?.automations ?? []) as Array<{ id: string }>).map((entry) => entry.id);
  const stored = (id: string) => config.get().local.automations?.find((entry) => entry.id === id);
  return { config, account, settle, rules, fileRuleIds, stored, user };
}

async function settleAll(...computers: Array<{ settle: () => Promise<void> }>) {
  for (let round = 0; round < 3; round += 1) {
    for (const computer of computers) await computer.settle();
  }
}

describe("automation rules that follow the account", () => {
  it("keeps both rules when two computers move different rules with one id before seeing each other", async () => {
    const relay = createRelay();
    const a = await createComputer({ name: "mac-a", relay, rules: [rule("nightly", "A's review")] });
    const b = await createComputer({ name: "mac-b", relay, rules: [rule("nightly", "B's review")] });

    // Nothing moves before a first sync: an unsynced copy could not see a
    // rule another computer already filed under the same id.
    expect(a.config.migrateAutomationRulesToAccount().moved).toBe(0);
    expect(a.fileRuleIds()).toEqual(["nightly"]);
    // Both have synced once and move their local rule before either has
    // pulled the other's.
    await a.account.sync();
    await b.account.sync();
    a.config.migrateAutomationRulesToAccount();
    b.config.migrateAutomationRulesToAccount();
    await a.account.sync();
    await b.account.sync(); // B's write lands last and the account keeps it under "nightly".
    await settleAll(a, b);

    const onA = a.rules();
    const ids = Object.keys(onA).sort();
    expect(ids).toHaveLength(2);
    const readded = ids.find((id) => id !== "nightly")!;
    expect(onA.nightly.prompt).toBe("B's review");
    expect(onA[readded].prompt).toBe("A's review");
    // Each runs only on the computer that made it, and both left local.yaml.
    expect(onA.nightly.runsHere).toBe(false);
    expect(onA[readded].runsHere).toBe(true);
    expect(b.rules().nightly.runsHere).toBe(true);
    expect(a.fileRuleIds()).toEqual([]);

    // A new rule saved on a computer that has not synced yet waits in its
    // file; when the sync shows another rule under that id, it is renamed.
    const c = await createComputer({ name: "mac-c", relay });
    c.config.saveAutomationRule(rule("nightly", "C's review") as never);
    expect(c.fileRuleIds()).toEqual(["nightly"]);
    await settleAll(c, a, b);
    const onC = c.rules();
    expect(onC.nightly.prompt).toBe("B's review");
    expect(Object.values(onC).some((entry) => entry.prompt === "C's review" && entry.id !== "nightly")).toBe(true);
  });

  it("keeps an edit on one computer and a change of home on another made at the same time", async () => {
    const relay = createRelay();
    const a = await createComputer({ name: "mac-a", relay });
    const b = await createComputer({ name: "mac-b", relay });
    await settleAll(a, b);
    b.config.saveAutomationRule(rule("triage", "first") as never);
    b.config.recordAutomationRunCount("triage", 2);
    await settleAll(b, a);
    expect(a.rules().triage.runsHere).toBe(false);

    // B's edit reaches the account; then A, which has not pulled it, takes the
    // rule over from its older view. A's later write must not undo B's edit.
    b.config.saveAutomationRule({ ...b.stored("triage")!, prompt: "edited on B" });
    await b.account.sync();
    a.config.saveAutomationRule(a.stored("triage")!, { home: "this-computer" });
    await settleAll(a, b);

    const onA = a.rules().triage;
    expect(onA.prompt).toBe("edited on B");
    expect(onA.home?.deviceId).toBe("mac-a");
    expect(onA.runsHere).toBe(true);
    expect(b.rules().triage.runsHere).toBe(false);
    // The new home waits past the old home's lease before triggered runs,
    // and the runs B counted still count against the rule's limit on A.
    expect(Date.parse(onA.homeStartsAt!)).toBeGreaterThan(Date.now() + 5 * 60_000);
    expect(onA.accountRunCount).toBe(2);
  });

  it("does not let a stale config save delete, undo or bring back a rule", async () => {
    const relay = createRelay();
    const a = await createComputer({ name: "mac-a", relay });
    const b = await createComputer({ name: "mac-b", relay });
    a.config.saveAutomationRule(rule("doomed", "x") as never);
    a.config.saveAutomationRule(rule("kept", "old") as never);
    await settleAll(a, b);
    const stale = b.config.get();

    a.config.deleteAutomationRule("doomed");
    a.config.saveAutomationRule({ ...a.stored("kept")!, prompt: "new" });
    a.config.saveAutomationRule(rule("added", "y") as never);
    await settleAll(a, b);
    // An unrelated settings save on B carries B's stale copy of every rule.
    b.config.save({ shared: stale.shared, local: { ...stale.local, ai: {} } });
    await settleAll(b, a);

    for (const computer of [a, b]) {
      const rules = computer.rules();
      expect(rules.doomed).toBeUndefined();
      expect(rules.kept.prompt).toBe("new");
      expect(rules.added).toBeDefined();
    }
    expect(b.fileRuleIds()).toEqual([]);
  });

  it("never runs a rule homed on ADE Cloud on a computer, and never keeps one in a file where it would", async () => {
    const relay = createRelay();
    const a = await createComputer({ name: "mac-a", relay });
    const b = await createComputer({ name: "mac-b", relay });
    const cloudRule = { ...rule("nightly", "x"), execution: { kind: "agent-session", laneMode: "create", session: {} } };
    // Before a first sync it can't be filed in the account: refused, not left in local.yaml with no home.
    expect(() => a.config.saveAutomationRule(cloudRule as never, { home: "ade-cloud" })).toThrow(/DAEX Cloud/);
    expect(a.fileRuleIds()).toEqual([]);
    await settleAll(a, b);

    a.config.saveAutomationRule(cloudRule as never, { home: "ade-cloud" });
    await settleAll(a, b);
    for (const computer of [a, b]) {
      const nightly = computer.rules().nightly;
      expect(nightly.runsHere).toBe(false);
      expect(nightly.home?.kind).toBe("cloud");
      // Every brain compiles the same schedule: its zone travels with the rule.
      expect(nightly.triggers[0]?.timezone).toBeTruthy();
    }
    // An older ADE reads the home row without `kind`: it still names a whole
    // home (device, name, time) that is no computer, so it runs nowhere there.
    const home = a.account.get(SCOPE, "automations.home.nightly") as Record<string, unknown>;
    expect(home).toEqual(expect.objectContaining({ deviceId: "ade-cloud", name: expect.any(String), chosenAt: expect.any(String) }));
    expect(["mac-a", "mac-b"]).not.toContain(home.deviceId);

    // A rule the server can't run is refused the cloud home.
    const watcher = { ...cloudRule, id: "watcher", triggers: [{ type: "file.change", paths: ["src/**"] }] };
    expect(() => a.config.saveAutomationRule(watcher as never, { home: "ade-cloud" })).toThrow(/File-change/);
  });

  it("shows a rule a newer ADE wrote but never runs or rewrites it here", async () => {
    const relay = createRelay();
    const a = await createComputer({ name: "mac-a", relay });
    const future = { ...rule("future", "x"), triggers: [{ type: "made.up.trigger" }], newField: { kept: true } };
    a.account.set(SCOPE, "automations.rule.future", future);
    a.account.set(SCOPE, "automations.home.future", { deviceId: "mac-a", name: "mac-a", chosenAt: new Date().toISOString() });
    await settleAll(a);

    const snapshot = a.config.get();
    const shown = snapshot.effective.automations.find((entry) => entry.id === "future");
    expect(snapshot.validation.ok).toBe(true);
    expect(shown?.needsNewerAde).toBe(true);
    expect(shown?.runsHere).toBe(false);
    expect(() => a.config.saveAutomationRule({ ...a.stored("future")!, prompt: "y" })).toThrow(/newer DAEX/);
    expect(a.account.get(SCOPE, "automations.rule.future")).toEqual(future);
  });

  it("treats a step calling an ADE action this build lacks as a newer ADE's rule, and a known one as runnable", async () => {
    const relay = createRelay();
    const a = await createComputer({ name: "mac-a", relay });
    const withAction = (id: string, domain: string, action: string) => ({
      id,
      name: id,
      enabled: true,
      mode: "review",
      triggers: [{ type: "manual" }],
      execution: { kind: "built-in", builtIn: { actions: [{ type: "ade-action", adeAction: { domain, action, args: {} } }] } },
    });
    for (const [id, domain, action] of [["unknown", "attention", "madeUpAction"], ["known", "attention", "sendNotification"]] as const) {
      a.account.set(SCOPE, `automations.rule.${id}`, withAction(id, domain, action));
      a.account.set(SCOPE, `automations.home.${id}`, { deviceId: "mac-a", name: "mac-a", chosenAt: new Date().toISOString() });
    }
    await settleAll(a);

    const shown = a.rules();
    expect(shown.unknown?.needsNewerAde).toBe(true);
    expect(shown.unknown?.runsHere).toBe(false);
    expect(shown.known?.needsNewerAde).toBeFalsy();
    expect(shown.known?.runsHere).toBe(true);
  });

  it("stops starting rules once out of touch, and moves a signed-out edit only into its own account", async () => {
    const relay = createRelay();
    const user = { id: "user-1" as string | null };
    const clock = { now: Date.now() };
    const a = await createComputer({ name: "mac-a", relay, user, clock });
    await settleAll(a);
    a.config.saveAutomationRule(rule("nightly", "first") as never);
    await settleAll(a);
    a.rules(); // A signed-in read leaves this computer's copy.

    // Signed out, it keeps its rules within the lease, then stops starting
    // them: another computer may have taken them over meanwhile.
    user.id = null;
    expect(a.rules().nightly.runsHere).toBe(true);
    expect(a.rules().nightly.homeOutOfTouch).toBeUndefined();
    // A run within the lease is counted, and the count reaches the account on sign-in.
    a.config.recordAutomationRunCount("nightly", 1);
    clock.now += 11 * 60_000;
    expect(a.rules().nightly.homeOutOfTouch).toBe(true);
    a.config.saveAutomationRule({ ...a.stored("nightly")!, prompt: "offline edit" });
    expect(a.rules().nightly.localReason).toBe("signed-out");
    expect(() => a.config.deleteAutomationRule("nightly")).toThrow(/Sign in/);

    user.id = "user-2";
    await settleAll(a);
    expect(a.fileRuleIds()).toEqual(["nightly"]);
    expect(a.rules().nightly.localReason).toBe("other-account");

    user.id = "user-1";
    await settleAll(a);
    expect(a.fileRuleIds()).toEqual([]);
    expect(a.rules().nightly.prompt).toBe("offline edit");
    expect(a.rules().nightly.accountRunCount).toBe(1);
  });

  it("reads, writes, and deletes account automation rules across proved repository rename aliases", async () => {
    const OLD_SCOPE = "repo:github.com/acme/widgets";
    const NEW_SCOPE = "repo:github.com/acme/gadgets";
    const relay = createRelay();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-rule-alias-"));
    roots.push(root);
    const account = createAccountSettingsStore({
      adeDir: path.join(root, "machine"),
      relay: relay as never,
      getAccountUserId: () => "user-1",
      getDeviceId: () => "mac-gadgets",
    });
    let proofActive = true;
    const store = createAutomationRuleAccountStore({
      backend: account,
      readOriginUrl: () => "https://github.com/acme/gadgets.git",
      thisComputer: () => ({ deviceId: "mac-gadgets", name: "Mac Gadgets" }),
      projectRoot: root,
      accountUserId: () => "user-1",
      statePath: path.join(root, "rules.state.json"),
      repositoryKeys: () => ({
        own: NEW_SCOPE,
        write: NEW_SCOPE,
        read: proofActive ? [NEW_SCOPE, OLD_SCOPE] : [NEW_SCOPE],
        unproven: proofActive ? [] : [OLD_SCOPE],
        aliasesKnown: proofActive,
      }),
    });

    // Rule saved on an older checkout under the pre-rename address is visible here
    // and copied onto the canonical write scope so it survives once old-address proof expires.
    account.set(OLD_SCOPE, "automations.rule.nightly", rule("nightly", "from-old"));
    account.set(OLD_SCOPE, "automations.home.nightly", { deviceId: "mac-old", name: "Mac Old", chosenAt: "2026-11-09T10:00:00Z" });
    await account.sync();
    expect(store.read()?.rows.map((row) => (row.value as { prompt?: string }).prompt)).toEqual(["from-old"]);
    expect(account.get(NEW_SCOPE, "automations.rule.nightly")).toBeTruthy();

    // After the 24h old-address proof expires, the copied rule still lives under NEW_SCOPE.
    proofActive = false;
    expect(store.read()?.rows.map((row) => (row.value as { prompt?: string }).prompt)).toEqual(["from-old"]);
    proofActive = true;

    // Updating writes to the canonical address and takes precedence over the old one.
    expect(store.writeRule(rule("nightly", "from-new"))).toBe(true);
    expect(store.read()?.rows.map((row) => (row.value as { prompt?: string }).prompt)).toEqual(["from-new"]);

    // Deleting clears both proved alias scopes so the old row does not reappear.
    expect(store.remove("nightly")).toBe(true);
    expect(store.read()?.rows).toEqual([]);
    expect(account.get(OLD_SCOPE, "automations.rule.nightly")).toBeUndefined();
    expect(account.get(NEW_SCOPE, "automations.rule.nightly")).toBeUndefined();

    // A later home-only update on an old scope must not resurrect a rule deleted on the canonical scope.
    account.set(OLD_SCOPE, "automations.rule.ghost", rule("ghost", "stale"));
    await account.sync();
    expect(account.remove(NEW_SCOPE, "automations.rule.ghost")).toBe(true);
    await account.sync();
    account.set(OLD_SCOPE, "automations.home.ghost", { deviceId: "mac-old", name: "Mac Old Renamed", chosenAt: "2026-11-09T12:00:00Z" });
    await account.sync();
    expect(store.read()?.rows).toEqual([]);
    expect(account.get(NEW_SCOPE, "automations.rule.ghost")).toBeUndefined();
  });

  it("preserves migrated rules through proof expiry on a checkout still using the old remote without copying back", async () => {
    const OLD_SCOPE = "repo:github.com/acme/widgets";
    const NEW_SCOPE = "repo:github.com/acme/gadgets";
    const relay = createRelay();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-rule-old-remote-"));
    roots.push(root);
    const account = createAccountSettingsStore({
      adeDir: path.join(root, "machine"),
      relay: relay as never,
      getAccountUserId: () => "user-1",
      getDeviceId: () => "mac-old",
    });
    let proofActive = true;
    const store = createAutomationRuleAccountStore({
      backend: account,
      readOriginUrl: () => "https://github.com/acme/widgets.git",
      thisComputer: () => ({ deviceId: "mac-old", name: "Mac Old" }),
      projectRoot: root,
      accountUserId: () => "user-1",
      statePath: path.join(root, "rules.state.json"),
      repositoryKeys: () => ({
        own: OLD_SCOPE,
        write: proofActive ? NEW_SCOPE : OLD_SCOPE,
        read: proofActive ? [NEW_SCOPE, OLD_SCOPE] : [OLD_SCOPE],
        unproven: proofActive ? [] : [NEW_SCOPE],
        aliasesKnown: proofActive,
      }),
    });

    account.set(OLD_SCOPE, "automations.rule.nightly", rule("nightly", "from-old"));
    account.set(OLD_SCOPE, "automations.home.nightly", { deviceId: "mac-old", name: "Mac Old", chosenAt: "2026-11-09T10:00:00Z" });
    await account.sync();
    expect(store.read()?.rows.map((row) => (row.value as { prompt?: string }).prompt)).toEqual(["from-old"]);

    // Edit under the canonical scope and add a new rule there.
    expect(store.writeRule(rule("nightly", "edited-on-new"))).toBe(true);
    expect(store.writeHome("nightly", { deviceId: "mac-new", name: "Mac New", chosenAt: "2026-11-09T11:00:00Z" })).toBe(true);
    expect(store.writeRule(rule("fresh", "only-on-new"))).toBe(true);
    await account.sync();
    expect(store.read()?.rows.map((row) => (row.value as { prompt?: string }).prompt).sort()).toEqual(["edited-on-new", "only-on-new"]);

    // Proof expires while this checkout still points at OLD_SCOPE: preserve the
    // migrated snapshot, never revert to the stale OLD_SCOPE row, and never
    // copy NEW_SCOPE rules back to the unproved OLD_SCOPE address.
    proofActive = false;
    const expiredRead = store.read();
    expect(expiredRead?.rows.map((row) => (row.value as { prompt?: string }).prompt).sort()).toEqual(["edited-on-new", "only-on-new"]);
    const nightlyExpired = expiredRead?.rows.find((row) => (row.value as { id?: string }).id === "nightly");
    expect((nightlyExpired?.home as { deviceId?: string } | undefined)?.deviceId).toBe("mac-new");
    expect(account.get(OLD_SCOPE, "automations.rule.fresh")).toBeUndefined();
    expect(store.leaseFresh()).toBe(false);
    expect(store.writeRule(rule("blocked", "unproved"))).toBe(false);
    expect(account.get(OLD_SCOPE, "automations.rule.blocked")).toBeUndefined();

    // Once proof refreshes, live reads and writes resume on NEW_SCOPE.
    proofActive = true;
    expect(store.leaseFresh()).toBe(true);
    expect(store.writeRule(rule("nightly", "after-refresh"))).toBe(true);
    expect(store.read()?.rows.map((row) => (row.value as { prompt?: string }).prompt).sort()).toEqual(["after-refresh", "only-on-new"]);
  });

  it("uses a saved copy only when it names the signed-in account", async () => {
    const OTHER_SCOPE = "repo:github.com/acme/gadgets";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-rule-copy-owner-"));
    roots.push(root);
    const statePath = path.join(root, "rules.state.json");
    const account = createAccountSettingsStore({
      adeDir: path.join(root, "machine"),
      relay: createRelay() as never,
      getAccountUserId: () => "user-1",
      getDeviceId: () => "mac-1",
    });
    account.set(OTHER_SCOPE, "automations.rule.other", rule("other", "of-another-repository"));
    await account.sync();
    const readWith = (copy: { ownScope: string; accountUserId: string | null }) => {
      fs.writeFileSync(statePath, JSON.stringify({ copy: { ...copy, scope: OTHER_SCOPE, fingerprint: "saved", rows: [{ value: rule("saved", "from-the-copy") }] } }));
      const store = createAutomationRuleAccountStore({
        backend: account,
        readOriginUrl: () => "https://github.com/acme/widgets.git",
        thisComputer: () => ({ deviceId: "mac-1", name: "Mac" }),
        projectRoot: root,
        accountUserId: () => "user-1",
        statePath,
      });
      return store.read()?.rows.map((row) => (row.value as { id: string }).id);
    };

    // No name: the account is the only source, for both ways the copy is used.
    expect(readWith({ ownScope: SCOPE, accountUserId: null })).toEqual([]);
    expect(readWith({ ownScope: "repo:github.com/acme/old-name", accountUserId: null })).toEqual([]);
    expect(account.get(SCOPE, "automations.rule.other")).toBeUndefined();
    // The person's own copy still works.
    expect(readWith({ ownScope: SCOPE, accountUserId: "user-1" })).toEqual(["saved"]);
  });

  // Unmarked, a rule's words count as the person's: they lift a Scout's wake
  // limit and a paused schedule.
  it.each([
    ["messageSession", "metadata", { automationRun: { automationId: "rule-1" } }],
    ["armWait", "sendMetadata", { automationRun: { automationId: "rule-1" } }],
    ["startSideChat", "automationRun", { automationId: "rule-1" }],
  ])("marks what a rule writes with %s as the rule's", (action, field, mark) => {
    const args: Record<string, unknown> = { sessionId: "chat-1", text: "Go", sendMetadata: { forged: true }, automationRun: { automationId: "forged" } };
    scopeAutomationAdeActionArgs("chat", args, "rule-1", action);
    expect(args[field]).toEqual(mark);
  });

  it("bills a saved key only for the step it was chosen for when a rule grows", () => {
    const key = { modelId: "anthropic/claude-opus-5-6", credentialId: "default" };
    const solo = { execution: { kind: "agent-session" }, prompt: "First", modelConfig: key } as never;
    const grown = applyStepsToDraft(solo, [...draftToSteps(solo), { kind: "agent-session", prompt: "Second" }]);
    expect(grown.modelConfig).toBeUndefined();
    expect(draftToSteps(grown).map((step) => step.modelConfig?.credentialId)).toEqual(["default", undefined]);

    // A rule saved with a key of its own runs unnamed steps on it, so the editor shows it there.
    const inherited = { execution: { kind: "built-in", builtIn: { actions: [{ type: "agent-session", prompt: "Only" }] } }, modelConfig: key } as never;
    expect(draftToSteps(inherited)[0]!.modelConfig).toEqual(key);
  });

  it("refuses agent-saved rules on DAEX Cloud (including staysOnCloud edits) while keeping legacy and person cloud rules", async () => {
    const relay = createRelay();
    const a = await createComputer({ name: "mac-a", relay });
    await settleAll(a);

    const legacyCloudRule = {
      ...rule("legacy-cloud", "Legacy prompt"),
      execution: { kind: "agent-session", laneMode: "create", session: {} },
    };
    const personCloudRule = {
      ...rule("person-cloud", "Person prompt"),
      savedBy: "person" as const,
      execution: { kind: "agent-session", laneMode: "create", session: {} },
    };
    a.config.saveAutomationRule(legacyCloudRule as never, { home: "ade-cloud" });
    a.config.saveAutomationRule(personCloudRule as never, { home: "ade-cloud" });
    await settleAll(a);

    // Agent cannot create a cloud-homed rule via string, object, or whitespace-padded deviceId.
    const agentRule = {
      ...rule("agent-cloud", "Agent prompt"),
      savedBy: "agent" as const,
      execution: { kind: "agent-session", laneMode: "create", session: {} },
    };
    for (const home of [
      "ade-cloud",
      { deviceId: "ade-cloud", name: "DAEX Cloud", chosenAt: "2026-12-01T00:00:00.000Z" },
      { deviceId: " ade-cloud ", name: "DAEX Cloud", chosenAt: "2026-12-01T00:00:00.000Z" },
      { kind: "cloud", deviceId: "other", name: "DAEX Cloud", chosenAt: "2026-12-01T00:00:00.000Z" },
    ]) {
      expect(() => a.config.saveAutomationRule(agentRule as never, { home: home as never })).toThrow(/Only you can set an automation to run on/);
    }

    // Agent cannot edit an existing person-saved cloud rule while omitting home (staysOnCloud); rule remains unmutated.
    expect(() =>
      a.config.saveAutomationRule({ ...personCloudRule, prompt: "Hijacked", savedBy: "agent" } as never),
    ).toThrow(/Only you can set an automation to run on/);
    expect(a.rules()["person-cloud"]?.prompt).toBe("Person prompt");

    // Legacy (savedBy undefined) and person-saved cloud rules remain in cloudHomes().onCloud,
    // while any pre-existing rogue savedBy: "agent" row in the account is excluded from onCloud and marked released.
    const storedPersonRule = a.account.get(SCOPE, "automations.rule.person-cloud") as Record<string, unknown>;
    a.account.set(SCOPE, "automations.rule.rogue-agent", { ...storedPersonRule, id: "rogue-agent", savedBy: "agent" });
    a.account.set(SCOPE, "automations.home.rogue-agent", { kind: "cloud", deviceId: "ade-cloud", name: "DAEX Cloud", chosenAt: "2026-12-01T00:00:00.000Z" });
    await settleAll(a);

    const view = a.config.cloudHomedAutomationRules();
    expect(view?.onCloud.map((entry) => entry.rule.id).sort()).toEqual(["legacy-cloud", "person-cloud"]);
    expect(view?.released.has("rogue-agent")).toBe(true);

    // Cloud-home compiler problem check refuses savedBy: "agent", allows legacy (undefined) and person-saved.
    expect(automationCloudHomeProblem(agentRule as never)).toMatch(/Only you can set an automation to run on/);
    expect(automationCloudHomeProblem(legacyCloudRule as never)).toBeNull();
    expect(automationCloudHomeProblem(personCloudRule as never)).toBeNull();

    // Offline agent edit on a signed-out computer must neither overwrite a rule
    // that another computer moved to DAEX Cloud nor remain in local.yaml to shadow
    // and run alongside the cloud rule once signed back in.
    const b = await createComputer({ name: "mac-b", relay });
    await settleAll(a, b);
    const shared = {
      ...rule("moved-to-cloud", "Original prompt"),
      savedBy: "person" as const,
      execution: { kind: "agent-session", laneMode: "create", session: {} },
    };
    a.config.saveAutomationRule(shared as never);
    await settleAll(a, b);
    a.user.id = null;
    a.config.saveAutomationRule({ ...shared, prompt: "Offline agent edit", savedBy: "agent" } as never);
    expect(a.fileRuleIds()).toContain("moved-to-cloud");
    b.config.saveAutomationRule(shared as never, { home: "ade-cloud" });
    await settleAll(b);
    a.user.id = "user-1";
    await settleAll(a, b);
    expect(a.rules()["moved-to-cloud"]?.prompt).toBe("Original prompt");
    expect(a.rules()["moved-to-cloud"]?.home?.deviceId).toBe("ade-cloud");
    expect(a.rules()["moved-to-cloud"]?.runsHere).toBe(false);
    expect(a.fileRuleIds()).not.toContain("moved-to-cloud");

    // Unattended ade-action steps cannot forge savedBy: "person" on any automation-writing action.
    for (const [domain, action] of [
      ["automations", "saveRule"],
      ["automations", "setRunOn"],
      ["automations", "webhookCreateAutomation"],
      ["automation_planner", "saveDraft"],
    ] as const) {
      const actionArgs: Record<string, unknown> = {
        savedBy: "person",
        callerChatSessionId: "chat-other",
        draft: { name: "x", savedBy: "person" },
      };
      scopeAutomationAdeActionArgs(domain, actionArgs, "rule-1", action);
      expect(actionArgs.savedBy, `${domain}.${action}`).toBe("agent");
      expect((actionArgs.draft as Record<string, unknown>).savedBy, `${domain}.${action}`).toBeUndefined();
      if (action === "webhookCreateAutomation") {
        expect(actionArgs.callerChatSessionId).toBeUndefined();
      }
    }

    // Nor does such a step make a Lead, in any shape that starts a chat.
    for (const [domain, action, stepArgs] of [
      ["chat", "createSession", { lead: {}, title: "x" }],
      ["chat", "createSession", [{ lead: {}, title: "x" }]],
      ["chat", "createSessionAndSend", { create: { lead: {}, title: "x" } }],
      ["chat", "startLaunch", { chat: { create: { lead: {}, title: "x" } } }],
      ["cloud", "lane_launch", { chat: { create: { lead: {}, title: "x" } } }],
    ] as const) {
      scopeAutomationAdeActionArgs(domain, stepArgs, "rule-1", action, null, false);
      expect(JSON.stringify(stepArgs), `${domain}.${action}`).not.toContain("lead");
      expect(JSON.stringify(stepArgs), `${domain}.${action}`).toContain("title");
    }
  });
});
