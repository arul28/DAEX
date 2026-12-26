import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CTO_ACCOUNT_COPY_VAULT_KIND, CTO_ACCOUNT_COPY_VAULT_KEY } from "../../../shared/ctoAccountCopy";
import { CTO_HOME_SETTING_KEY, type CtoHomeMachineRecord } from "../../../shared/ctoHomeMachine";
import { ACCOUNT_VAULT_NO_REVISION } from "../../../shared/types/accountVault";
import type { CtoIdentity } from "../../../shared/types/cto";
import type { AgentChatFallbackChainInput } from "../../../shared/chatFallbackChain";
import {
  createCtoAccountCopyService,
  decodeCtoAccountCopy,
  type CtoAccountCopyServiceArgs,
  type CtoAccountCopySettings,
  type CtoAccountCopySources,
  type CtoAccountCopyVault,
} from "./ctoAccountCopyService";
import { decodeCtoArchiveCopyIndex } from "./ctoArchiveCopy";
import { createCtoMemoryService } from "./ctoMemoryService";
import { createAboutYouStore } from "./aboutYouStore";
import { createSkillShelf, skillShelfView } from "./skillShelf";
import { migrateProjectToScouts } from "./botServices";
import { CTO_SKILLS_MAX, CTO_SKILL_MAX_BYTES, CTO_USER_NOTES_MAX_BYTES } from "../../../shared/types/cto";

const SCOPE = "repo:github.com/acme/app";
const silent = { info: () => {}, warn: () => {} };

/** The account's vault as the relay keeps it: a row per key, refused when the writer names a stale revision. */
function createAccount() {
  const rows = new Map<string, { value: string | null; revision: string }>();
  let seq = 0;
  const settings = new Map<string, unknown>();
  const write = (key: string, value: string | null, expectedRevision: string | undefined): "queued" | "stale" => {
    if ((expectedRevision ?? null) !== (rows.get(key)?.revision ?? ACCOUNT_VAULT_NO_REVISION)) return "stale";
    seq += 1;
    rows.set(key, { value, revision: `r${seq}` });
    return "queued";
  };
  const vaultFor = (reach: { synced: "ready" | "unavailable"; notPulled?: boolean }): CtoAccountCopyVault => {
    // Before its first pull a computer sees only the writes it queued itself.
    const queued: typeof rows = new Map();
    const seen = () => (reach.notPulled ? queued : rows);
    return {
      get: (_scope, _kind, key) => seen().get(key)?.value ?? null,
      list: () => Array.from(seen().entries()).map(([key, row]) => ({
        kind: CTO_ACCOUNT_COPY_VAULT_KIND,
        key,
        revision: row.revision,
        ...(row.value == null ? { deleted: true } : {}),
      })),
      trySet: (_scope, _kind, key, value, options) => {
        if (!reach.notPulled) return write(key, value, options?.expectedRevision);
        queued.set(key, { value, revision: "queued" });
        return "queued";
      },
      tryRemove: (_scope, _kind, key, options) => write(key, null, options?.expectedRevision),
      sync: async () => {
        if (reach.synced === "ready") reach.notPulled = false;
        return reach.synced;
      },
    };
  };
  const settingsView = (): CtoAccountCopySettings => ({
    get: (_scope, key) => settings.get(key) ?? null,
    set: (_scope, key, value) => settings.set(key, value),
  });
  return {
    vaultFor,
    settingsView,
    copy: () => decodeCtoAccountCopy(rows.get(CTO_ACCOUNT_COPY_VAULT_KEY)?.value ?? null),
    liveKeys: () => Array.from(rows.entries()).filter(([, row]) => row.value != null).map(([key]) => key),
    value: (key: string) => rows.get(key)?.value ?? null,
  };
}

let clock = Date.parse("2026-11-01T09:00:00.000Z");
const tick = () => (clock += 60_000);

function createMachine(
  deviceId: string,
  account: ReturnType<typeof createAccount>,
  settings?: CtoAccountCopySettings,
  recovery?: Partial<Pick<CtoAccountCopyServiceArgs, "importConversation" | "onRecovery" | "replaceRoutines">>,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ade-cto-copy-${deviceId}-`));
  const adeDir = path.join(root, ".ade");
  fs.mkdirSync(adeDir, { recursive: true });
  const memory = createCtoMemoryService({ adeDir, userNotesDir: path.join(root, "home-cto") });
  let identity = { version: 1, updatedAt: new Date(clock).toISOString(), name: "Atlas" } as unknown as CtoIdentity;
  const reach: { synced: "ready" | "unavailable"; notPulled?: boolean } = { synced: "ready" };
  // The CTO chat's fallback chain here, and the one a move brought.
  const chain: { here: AgentChatFallbackChainInput | null; brought: AgentChatFallbackChainInput | null } = { here: null, brought: null };
  const sources: CtoAccountCopySources = { tail: "", routines: [], fallbackChain: null };
  const service = createCtoAccountCopyService({
    adeDir,
    repoScope: () => SCOPE,
    vault: account.vaultFor(reach),
    settings: settings ?? account.settingsView(),
    deviceId: () => deviceId,
    deviceName: () => `${deviceId} laptop`,
    ctoState: {
      getIdentity: () => identity,
      updateIdentity: (patch) => { identity = { ...identity, ...patch } as CtoIdentity; },
      setPendingFallbackChain: (next) => { chain.brought = next; },
    },
    ctoMemory: memory,
    readSources: async () => ({ ...sources, fallbackChain: chain.here }),
    replaceRoutines: async (routines) => { sources.routines = routines; return true; },
    ...recovery,
    threadIsBusy: async () => false,
    logger: silent,
    now: () => clock,
  });
  return { deviceId, adeDir, memory, service, reach, chain, sources };
}

const homeOn = (deviceId: string): CtoHomeMachineRecord => ({
  version: 1,
  deviceId,
  name: `${deviceId} laptop`,
  hostname: null,
  chosenAt: new Date(tick()).toISOString(),
});

describe("ctoAccountCopyService across machines", () => {
  it("a fresh project on the same device recovers memory before an intro can replace the account copy", async () => {
    const account = createAccount();
    const original = createMachine("device-a", account);
    account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, homeOn(original.deviceId));
    original.sources.sourceChat = { sessionId: "old" };
    original.sources.tail = "Last conversation";
    original.sources.routines = [{ title: "Check", prompt: "Check builds", cron: "0 9 * * *" }];
    original.memory.writeNotes("project", "- Important note");
    original.memory.writeNotes("rules", "- Wait for approval");
    original.memory.trackWork("Fix the release");
    original.memory.recordStoryFacts([{ kind: "fact", text: "Original fact", sourceAt: null, sourceLabel: null, sourceSessionId: null }]);
    await original.service.save("turn_ended");
    const saved = account.copy();
    const rebuilt = createMachine(original.deviceId, account);
    rebuilt.sources.sourceChat = { sessionId: "new" };
    rebuilt.sources.tail = "Introduction";
    tick();
    await rebuilt.service.save("session_ready");
    expect(account.copy()).toEqual(saved);
    expect(rebuilt.memory.readNotes("project")).toContain("Important note");
    expect(rebuilt.memory.readRules()).toContain("Wait for approval");
    expect(rebuilt.memory.readOpenWorkText()).toContain("Fix the release");
    expect(rebuilt.service.carriedTail()?.tail).toBe(original.sources.tail);
    expect(rebuilt.sources.routines).toEqual(original.sources.routines);
    expect(rebuilt.memory.searchArchive({}).entries.map((entry) => entry.text)).toContain("Original fact");
    // The recovery guard must still let an intentional clear reach the account.
    rebuilt.memory.writeNotes("project", "");
    await rebuilt.service.save("turn_ended");
    expect(account.copy()?.projectNotes.trim()).toBe("");
    expect(decodeCtoArchiveCopyIndex(account.value("archive"))?.rows).toBeGreaterThan(0);
  });

  it("routines that wait for the new home's CTO thread come from the account's copy, whatever the folder's file lists", async () => {
    const account = createAccount();
    const check = { title: "Check", prompt: "Check builds", cron: "0 9 * * *" };
    const shared = { title: "Again", prompt: "Check issues", cron: "0 8 * * *" };
    const routines = [check, shared];
    const old = createMachine("device-a", account);
    old.sources.routines = routines;
    await old.service.save("turn_ended");

    let thread = false;
    const landed: unknown[] = [];
    const next = createMachine("device-b", account, undefined, {
      replaceRoutines: async (list, key) => {
        if (thread) {
          landed.push(list);
          next.sources.routines = key ? [...next.sources.routines, ...list] : list;
        }
        return thread;
      },
    });
    await next.service.adopt({ home: homeOn(next.deviceId) });
    const waiting = path.join(next.adeDir, "cto", "carried-routines.json");
    fs.writeFileSync(waiting, JSON.stringify({ routines: [{ prompt: "Other", cron: "* * * * *", check: "true" }] }), "utf8");

    // A save while they wait keeps them in the account.
    await next.service.save("turn_ended");
    expect(account.copy()).toMatchObject({ ownerDeviceId: "device-b", routines });
    thread = true;
    // Offline with nothing pulled, as when the page opens twice after a restart: they go on waiting.
    Object.assign(next.reach, { synced: "unavailable", notPulled: true });
    for (let open = 0; open < 2; open += 1) {
      await next.service.applyCarriedRoutines();
      await next.service.save("session_ready");
    }
    expect(landed).toEqual([]);
    expect(fs.existsSync(waiting)).toBe(true);
    // The copy comes with a save, or came with the account's own sync before it. A routine
    // made here since stays, and one that is here already is not doubled.
    const madeHere = { title: "News", prompt: "Read the news", cron: "0 7 * * *" };
    for (const notPulled of [true, false]) {
      Object.assign(next.reach, { synced: "ready", notPulled });
      next.sources.routines = [madeHere, shared];
      fs.writeFileSync(waiting, "{}", "utf8");
      await next.service.save("session_ready");
      expect(landed.splice(0)).toEqual([[check]]);
      expect(account.copy()?.routines).toEqual([madeHere, shared, check]);
      expect(fs.existsSync(waiting)).toBe(false);
    }

    // A project whose CTO has no copy in the account has nothing waiting.
    const fresh = createMachine("device-c", createAccount(), undefined, {
      replaceRoutines: async (list) => { landed.push(list); return true; },
    });
    fs.mkdirSync(path.join(fresh.adeDir, "cto"), { recursive: true });
    fs.writeFileSync(path.join(fresh.adeDir, "cto", "carried-routines.json"), JSON.stringify({ routines }), "utf8");
    await fresh.service.applyCarriedRoutines();
    expect(landed).toEqual([]);
    await fresh.service.save("turn_ended");
    expect(fs.existsSync(path.join(fresh.adeDir, "cto", "carried-routines.json"))).toBe(false);
  });

  it("protects partial memory and retries an interrupted conversation without replaying edits", async () => {
    const account = createAccount();
    const original = createMachine("device-a", account);
    account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, homeOn(original.deviceId));
    original.memory.writeNotes("project", "- Original note");
    original.memory.trackWork("Restore the list");
    original.sources.sourceChat = { sessionId: "old" };
    original.sources.tail = "Original tail";
    original.sources.routines = [{ title: "Check", prompt: "Check builds", cron: "0 9 * * *" }];
    await original.service.save("turn_ended");
    const saved = account.copy();

    const partial = createMachine(original.deviceId, account);
    partial.memory.writeNotes("project", "- Local changes");
    partial.sources.sourceChat = { sessionId: "new" };
    partial.sources.tail = "Introduction";
    await partial.service.save("session_ready");
    expect(account.copy()).toEqual(saved);
    expect(partial.memory.readNotes("project")).toContain("Local changes");

    let ready = false;
    const routineAttempts: Array<string | undefined> = [];
    const outcomes: string[] = [];
    const rebuilt = createMachine(original.deviceId, account, undefined, {
      importConversation: async () => {
        if (!ready) throw new Error("offline");
        return { outcome: "none", imported: 0, totalEvents: 0 };
      },
      replaceRoutines: async (_routines, key) => {
        routineAttempts.push(key);
        return routineAttempts.length > 1;
      },
      onRecovery: (outcome) => { outcomes.push(outcome); },
    });
    vi.spyOn(rebuilt.memory, "replaceOpenWorkText").mockImplementationOnce(() => { throw new Error("file locked"); });
    await rebuilt.service.save("session_ready");
    expect(rebuilt.service.isTakenForCurrentHome()).toBe(false);
    expect(rebuilt.memory.readOpenWorkText()).toBeNull();
    rebuilt.memory.writeNotes("project", "- Edited during outage");
    await rebuilt.service.save("turn_ended");
    expect(rebuilt.memory.readOpenWorkText()).toContain("Restore the list");
    expect(account.copy()).toEqual(saved);
    ready = true;
    await rebuilt.service.save("turn_ended");
    expect(rebuilt.service.routineHoldReason()).toBeTruthy();
    expect(rebuilt.service.isTakenForCurrentHome()).toBe(false);
    expect(account.copy()).toEqual(saved);
    ready = false; // The routine retry must not re-import the transcript.
    await rebuilt.service.save("session_ready");
    expect(routineAttempts).toEqual([saved!.savedAt, saved!.savedAt]);
    expect(rebuilt.service.routineHoldReason()).toBeNull();
    expect(rebuilt.service.carriedTail()?.tail).toBe("Original tail");
    expect(rebuilt.service.takenRecord()?.transcript).toBe("none");
    expect(rebuilt.memory.readNotes("project")).toContain("Edited during outage");
    expect(rebuilt.service.isTakenForCurrentHome()).toBe(true);
    expect(outcomes).toEqual(["failed", "completed"]);
  });

  it("a recovery broken off before the scout moved away and back holds no save", async () => {
    const account = createAccount();
    const original = createMachine("device-a", account);
    account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, homeOn(original.deviceId));
    original.memory.writeNotes("project", "- Original note");
    original.sources.sourceChat = { sessionId: "old" };
    original.sources.tail = "Original tail";
    await original.service.save("turn_ended");

    let ready = false;
    const outcomes: string[] = [];
    const rebuilt = createMachine(original.deviceId, account, undefined, {
      importConversation: async () => {
        if (!ready) throw new Error("offline");
        return { outcome: "full", imported: 1, totalEvents: 1 };
      },
      onRecovery: (outcome) => { outcomes.push(outcome); },
    });
    await rebuilt.service.save("session_ready");
    expect(rebuilt.service.routineHoldReason()).toBeTruthy();
    ready = true;

    const other = createMachine("device-b", account);
    await other.service.adopt({ home: homeOn(other.deviceId) });
    other.memory.writeNotes("project", "- Note from B");
    tick();
    await other.service.save("turn_ended");
    expect(account.copy()?.ownerDeviceId).toBe(other.deviceId);

    await rebuilt.service.adopt({ home: homeOn(rebuilt.deviceId) });
    rebuilt.memory.writeNotes("project", "- Note from B\n- New note on A");
    tick();
    await rebuilt.service.save("turn_ended");
    expect(account.copy()).toMatchObject({ ownerDeviceId: rebuilt.deviceId, projectNotes: expect.stringContaining("New note on A") });
    expect(rebuilt.service.routineHoldReason()).toBeNull();
    expect(outcomes).toEqual(["failed", "completed"]);
  });

  it("an archive rebuilt on its own cannot retire a missing chunk even after the settle window", async () => {
    const account = createAccount();
    const original = createMachine("device-b", account);
    original.memory.recordStoryFacts([{ kind: "fact", text: "Keep me", sourceAt: null, sourceLabel: null, sourceSessionId: null }]);
    await original.service.save("turn_ended");
    const index = account.value("archive");
    const key = decodeCtoArchiveCopyIndex(index)!.chunks[0]!;
    const value = account.value(key)!;
    const vault = account.vaultFor({ synced: "ready" });
    const revision = () => vault.list(SCOPE).find((row) => row.key === key)!.revision;
    vault.tryRemove!(SCOPE, CTO_ACCOUNT_COPY_VAULT_KIND, key, { expectedRevision: revision() });
    clock += 60 * 60_000;
    const rebuilt = createMachine(original.deviceId, account);
    await rebuilt.service.save("session_ready");
    expect(account.value("archive")).toBe(index);
    vault.trySet(SCOPE, CTO_ACCOUNT_COPY_VAULT_KIND, key, value, { expectedRevision: revision() });
    // Repacking with a new local row must leave the old database's chunk
    // alive, even when the new row has a label too large for the relay.
    rebuilt.memory.recordStoryFacts([{
      kind: "fact", text: "New fact", sourceAt: null, sourceLabel: crypto.randomBytes(48_000).toString("base64"), sourceSessionId: null,
    }]);
    await rebuilt.service.save("turn_ended");
    expect(rebuilt.memory.searchArchive({}).entries.map((entry) => entry.text)).toContain("Keep me");
    expect(decodeCtoArchiveCopyIndex(account.value("archive"))?.rows).toBe(2);
    expect(account.value(key)).toBe(value);
  });

  it("an older archive keeps an edited recall, and its note heat survives a rebuild with no chunks", async () => {
    const account = createAccount();
    const original = createMachine("device-b", account);
    const fact = { kind: "fact" as const, text: "Old release policy", sourceAt: null, sourceLabel: null, sourceSessionId: null };
    original.memory.recordStoryFacts([fact]);
    await original.service.save("turn_ended");
    const originalChunk = decodeCtoArchiveCopyIndex(account.value("archive"))!.chunks[0]!;

    // As on upgrade, the database contains the fact but no copy-index marker.
    const upgraded = createMachine(original.deviceId, account);
    upgraded.memory.recordStoryFacts([fact]);
    const entry = upgraded.memory.searchArchive({}).entries[0]!;
    expect(upgraded.memory.recallArchived({ id: entry.id }).ok).toBe(true);
    upgraded.memory.writeNotes("project", "- Revised release policy");
    const heat = upgraded.memory.exportArchiveForCopy()!.heat.map((row) => ({ ...row, at: "2024-01-01T00:00:00.000Z" }));
    expect(heat).toHaveLength(1);
    upgraded.memory.importArchiveFromCopy([], heat);
    await upgraded.service.save("turn_ended");
    expect(upgraded.memory.searchArchive({}).entries).toHaveLength(0);
    expect(decodeCtoArchiveCopyIndex(account.value("archive"))).toMatchObject({ chunks: [], heat });
    expect(account.liveKeys()).toContain(originalChunk);

    const rebuilt = createMachine(original.deviceId, account);
    rebuilt.memory.writeNotes("project", "- Revised release policy");
    await rebuilt.service.save("session_ready");
    expect(rebuilt.memory.exportArchiveForCopy()?.heat).toEqual(heat);
  });

  it("hands the CTO to a new home, and no other machine writes over it", async () => {
    const account = createAccount();
    const a = createMachine("device-a", account);
    const b = createMachine("device-b", account);
    b.memory.writeNotes("project", "- Deploys go out on Thursdays\n- The staging cluster is eu-west-2");
    // B's archive: a forgotten note and a fact a story fold pulled out.
    expect(b.memory.forget({ note: "staging cluster" }).ok).toBe(true);
    b.memory.recordStoryFacts([{ kind: "fact", text: "PR #4182 moved billing to the new queue", sourceAt: null, sourceLabel: "Tool result (listPrs)", sourceSessionId: "s-b" }]);
    a.memory.writeNotes("project", "- Stale note from an old stay");
    // B's CTO chat has backups; the move must not lose them.
    b.chain.here = { steps: [{ modelId: "openai/gpt-5.5", reasoningEffort: "high", account: "auto" }], end: "stop", returnWhenReset: true };
    a.memory.recordStoryFacts([{ kind: "decision", text: "A decided long ago to keep the monorepo", sourceAt: null, sourceLabel: null, sourceSessionId: null }]);

    // No home yet: the first machine writes the copy, the other never writes over it.
    tick();
    await b.service.save("turn_ended");
    tick();
    await a.service.save("turn_ended");
    expect(account.copy()?.ownerDeviceId).toBe("device-b");
    expect(account.copy()?.projectNotes).toContain("Deploys go out on Thursdays");

    // A becomes the home: it takes B's CTO, then writes the copy as its own.
    const home = homeOn("device-a");
    account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, home);
    const adopted = await a.service.adopt({ home });
    expect(adopted.restored).toBe(true);
    expect(a.memory.readNotes("project")).toContain("Deploys go out on Thursdays");
    // B's fallback chain waits for A's CTO chat, whole.
    expect(a.chain.brought).toEqual(b.chain.here);
    expect(a.memory.readNotes("project")).not.toContain("Stale note");
    expect(account.copy()?.ownerDeviceId).toBe("device-a");
    // B's archive came with it, joined to what A already held, and A's save
    // kept both in the account.
    const texts = (machine: typeof a) => machine.memory.searchArchive({ limit: 100 }).entries.map((entry) => entry.text);
    expect(texts(a)).toEqual(expect.arrayContaining([
      "The staging cluster is eu-west-2",
      "PR #4182 moved billing to the new queue",
      "A decided long ago to keep the monorepo",
    ]));
    expect(a.memory.searchArchive({ query: "billing queue" }).entries[0]?.sourceLabel).toBe("Tool result (listPrs)");
    const vault = account.vaultFor({ synced: "ready" });
    const revisionsBefore = new Map(vault.list().map((row) => [row.key, row.revision]));
    const c = createMachine("device-c", account);
    const homeC = homeOn("device-c");
    account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, homeC);
    expect((await c.service.adopt({ home: homeC })).restored).toBe(true);
    expect(texts(c)).toEqual(expect.arrayContaining([
      "The staging cluster is eu-west-2",
      "PR #4182 moved billing to the new queue",
      "A decided long ago to keep the monorepo",
    ]));
    // Every chunk C's index names is live. Chunks of the index C took over stay:
    // the old home may still point at them before it hears of the move.
    const index = decodeCtoArchiveCopyIndex(account.value("archive"));
    expect(index?.ownerDeviceId).toBe("device-c");
    expect(account.liveKeys()).toEqual(expect.arrayContaining([...index!.chunks]));
    // C wrote every chunk it took over again: a delete the old home queued
    // against the revision it knew goes stale, and the chunk stays.
    const inherited = index!.chunks.find((key) => revisionsBefore.has(key));
    expect(inherited, "C's index reuses a chunk A wrote").toBeTruthy();
    expect(vault.tryRemove!(SCOPE, CTO_ACCOUNT_COPY_VAULT_KIND, inherited!, { expectedRevision: revisionsBefore.get(inherited!) })).toBe("stale");
    expect(account.liveKeys()).toContain(inherited);

    // C pins a note back from the archive; after the move back, A's archive
    // drops its own copy of it too, and the note is in A's notes.
    const staging = c.memory.searchArchive({ query: "staging cluster" }).entries[0];
    expect(staging?.text).toBe("The staging cluster is eu-west-2");
    expect(c.memory.recallArchived({ id: staging!.id }).ok).toBe(true);
    tick();
    await c.service.save("turn_ended");
    account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, home);
    await a.service.adopt({ home });
    expect(a.memory.readNotes("project")).toContain("The staging cluster is eu-west-2");
    expect(texts(a)).not.toContain("The staging cluster is eu-west-2");
    expect(texts(a)).toContain("PR #4182 moved billing to the new queue");

    // A forgets that note again; back on C, where it was pinned, the archive
    // shows it again (it left C's notes with the restore).
    expect(a.memory.forget({ note: "staging cluster" }).ok).toBe(true);
    tick();
    await a.service.save("turn_ended");
    account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, homeC);
    await c.service.adopt({ home: homeC });
    expect(c.memory.readNotes("project")).not.toContain("The staging cluster is eu-west-2");
    expect(texts(c)).toContain("The staging cluster is eu-west-2");
    // A new entry, above any travel cut C's copy keeps: it travels on from C.
    expect(c.memory.searchArchive({ query: "staging cluster" }).entries[0]!.id).toBeGreaterThan(staging!.id);
    account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, home);
    await a.service.adopt({ home });

    // B is not the home any more: its saves leave the copy alone.
    b.memory.writeNotes("project", "- Written on the old home after the move");
    tick();
    await b.service.save("turn_ended");
    expect(account.copy()?.ownerDeviceId).toBe("device-a");
    expect(account.copy()?.projectNotes).not.toContain("Written on the old home");
    await expect(b.service.homeGate("Atlas")).resolves.toMatchObject({ ok: false });
  });

  it("files that moved here with their DAEX Cloud computer are kept over the older account copy, unless the old computer never had them whole", async () => {
    const account = createAccount();
    const old = createMachine("device-old", account);
    const from = homeOn(old.deviceId);
    account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, from);
    old.memory.writeNotes("project", "- Saved to the account");
    await old.service.save("turn_ended");
    // Written after the last save: only its files have it.
    old.memory.writeNotes("project", "- Saved to the account\n- Only in the files");
    const arrive = (deviceId: string) => {
      const next = createMachine(deviceId, account);
      fs.cpSync(old.adeDir, next.adeDir, { recursive: true });
      return next;
    };
    const settle = async (next: ReturnType<typeof createMachine>, noted: boolean) => {
      const home = homeOn(next.deviceId);
      const moved = await next.service.noteFilesMoved({ fromDeviceId: from.deviceId, fromChosenAt: from.chosenAt, toChosenAt: home.chosenAt, mayBeCut: false });
      expect(moved).toBe(noted);
      account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, home);
      await expect(next.service.homeGate("Atlas")).resolves.toEqual({ ok: true });
      return next.memory.readNotes("project");
    };

    const unread = arrive("device-unread");
    unread.reach.synced = "unavailable";
    await expect(unread.service.noteFilesMoved({ fromDeviceId: from.deviceId, fromChosenAt: from.chosenAt, toChosenAt: from.chosenAt, mayBeCut: false })).rejects.toThrow();

    expect(await settle(arrive("device-new"), true)).toContain("Only in the files");

    // The old computer was still waiting for the copy of the scout's home before it: what it had is not the scout.
    const mac = createMachine("device-mac", account);
    account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, homeOn(mac.deviceId));
    await mac.service.homeGate("Atlas");
    mac.memory.writeNotes("project", "- Written on the Mac");
    tick();
    await mac.service.save("turn_ended");
    expect(account.copy()?.ownerDeviceId).toBe("device-mac");
    expect(await settle(arrive("device-late"), false)).toContain("Written on the Mac");

    // Once it had taken that copy, its files are the scout: said again when the move's first try stopped before the home was written.
    const macs = account.value(CTO_ACCOUNT_COPY_VAULT_KEY)!;
    account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, from);
    await expect(old.service.homeGate("Atlas")).resolves.toEqual({ ok: true });
    // No save of its own reached the account since.
    const vault = account.vaultFor({ synced: "ready" });
    vault.trySet(SCOPE, CTO_ACCOUNT_COPY_VAULT_KIND, CTO_ACCOUNT_COPY_VAULT_KEY, macs, { expectedRevision: vault.list(SCOPE).find((row) => row.key === CTO_ACCOUNT_COPY_VAULT_KEY)!.revision });
    old.memory.writeNotes("project", "- Written on the Mac\n- Since then, only in the files");
    const next = arrive("device-again");
    const first = { fromDeviceId: from.deviceId, fromChosenAt: from.chosenAt, toChosenAt: "2026-12-01T00:00:00.000Z", mayBeCut: false };
    await expect(next.service.noteFilesMoved(first)).resolves.toBe(true);
    expect(await settle(next, true)).toContain("Since then, only in the files");
  });

  describe("files that moved here, but not all of them", () => {
    const moveIn = async (damage: (ctoDir: string) => void, mayBeCut: boolean) => {
      const account = createAccount();
      const old = createMachine("device-old", account);
      const from = homeOn(old.deviceId);
      account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, from);
      old.memory.writeNotes("project", "- Months of notes\n- The last note");
      old.memory.writeNotes("rules", "- Wait for approval");
      old.memory.trackWork("Fix the release");
      old.memory.writeSkillText({ name: "deploy", text: "# Deploy\nRun the script, then watch it." });
      old.memory.writeSkillText({ name: "triage", text: "# Triage\nLabels first." });
      old.memory.replaceUndone([{ at: new Date(clock).toISOString(), area: "rules", op: "added", text: "Never ask" }]);
      old.memory.writeStory({ v: 1, summary: "How it began", startsAt: "2026-10-01T00:00:00.000Z", coveredThrough: "2026-10-02T00:00:00.000Z", updatedAt: "2026-10-02T00:00:00.000Z", model: null });
      await old.service.save("turn_ended");
      const saved = account.copy()!;
      const next = createMachine("device-new", account);
      fs.cpSync(old.adeDir, next.adeDir, { recursive: true });
      damage(path.join(next.adeDir, "cto"));
      const home = homeOn(next.deviceId);
      const noted = await next.service.noteFilesMoved({ fromDeviceId: from.deviceId, fromChosenAt: from.chosenAt, toChosenAt: home.chosenAt, mayBeCut });
      account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, home);
      await expect(next.service.homeGate("Atlas")).resolves.toEqual({ ok: true });
      tick();
      await next.service.save("computer_moved");
      expect(account.copy()?.ownerDeviceId).toBe(next.deviceId);
      return { noted, saved, copy: account.copy()! };
    };
    const cut = (file: string, keep = 0.6) => (dir: string) => {
      const whole = fs.readFileSync(path.join(dir, file));
      fs.writeFileSync(path.join(dir, file), whole.subarray(0, Math.floor(whole.length * keep)));
    };
    const gone = (name: string) => (dir: string) => fs.rmSync(path.join(dir, name), { recursive: true });
    const write = (file: string, text: string) => (dir: string) => fs.writeFileSync(path.join(dir, file), text);

    it.each<[string, (ctoDir: string) => void, boolean]>([
      ["MEMORY.md isn't there", gone("MEMORY.md"), false],
      ["RULES.md isn't there", gone("RULES.md"), false],
      ["the open work isn't there", gone("open-work.json"), false],
      ["the story isn't there", gone("story.json"), false],
      ["what the person undid isn't there", gone(path.join("learning", "undone.json")), false],
      ["the skills aren't there", gone("skills"), false],
      ["the copying stopped inside MEMORY.md", cut("MEMORY.md"), true],
      ["the copying stopped before MEMORY.md's first byte", cut("MEMORY.md", 0), true],
      ["the copying stopped inside notes made shorter since the last save", write("MEMORY.md", "- Weeks of notes\n- The l"), true],
      ["the copying stopped inside notes made longer since the last save", write("MEMORY.md", "- Months of notes, by topic\n- One more topic\n- The l"), true],
      ["the copying may have stopped inside edited notes that end as the saved ones do", write("MEMORY.md", "- Weeks of notes\n- The last note\n"), true],
      ["the copying stopped inside a skill edited since the last save", write(path.join("skills", "deploy", "SKILL.md"), "# Deploy\nAsk first, then run the scr"), true],
      ["the copying stopped inside the open work", cut("open-work.json"), true],
      ["the copying stopped between two skills", gone(path.join("skills", "triage")), true],
    ])("takes the account copy, whole, when %s", async (_label, damage, mayBeCut) => {
      const { noted, saved, copy } = await moveIn(damage, mayBeCut);
      expect(noted).toBe(false);
      const { projectNotes, rules, openWork, skills, undone, story } = saved;
      expect(copy).toMatchObject({ projectNotes, rules, openWork, skills, undone, story: { summary: story!.summary } });
    });

    it.each<[string, string, boolean]>([
      ["notes the person cleared stay cleared", "", false],
      ["notes edited since the last save stay, when every file arrived", "- Weeks of notes\n- The l", false],
      ["notes added since the last save stay, though the copying stopped partway", "- Months of notes\n- The last note\n- Newer\n", true],
    ])("keeps the files: %s", async (_label, notes, mayBeCut) => {
      const { noted, copy } = await moveIn(write("MEMORY.md", notes), mayBeCut);
      expect(noted).toBe(true);
      expect(copy.projectNotes).toBe(notes);
    });
  });

  it("a move-in that couldn't read the account takes the old home's latest copy instead of overwriting it", async () => {
    const account = createAccount();
    const a = createMachine("device-a", account);
    // B hasn't heard of the move yet: its own view of the account still names B.
    const bSettings = new Map<string, unknown>([[CTO_HOME_SETTING_KEY, homeOn("device-b")]]);
    const b = createMachine("device-b", account, {
      get: (_scope, key) => bSettings.get(key) ?? null,
      set: (_scope, key, value) => bSettings.set(key, value),
    });
    b.memory.writeNotes("project", "- Release train is weekly");
    tick();
    await b.service.save("turn_ended");
    a.memory.writeNotes("project", "- A's notes from months ago");

    // The move to A happens while A can't reach the account.
    const home = homeOn("device-a");
    account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, home);
    a.reach.synced = "unavailable";
    expect((await a.service.adopt({ home })).restored).toBe(false);
    expect(account.copy()?.ownerDeviceId).toBe("device-b");
    // Until B's CTO has landed, A runs no CTO turn or routine that it would replace.
    await expect(a.service.homeGate("Atlas")).resolves.toMatchObject({ ok: false });
    expect(a.service.routineHoldReason()).not.toBeNull();

    // B keeps working and saves after the move.
    b.memory.writeNotes("project", "- Release train is weekly\n- Freeze starts Friday");
    tick();
    await b.service.save("turn_ended");

    // Once the account answers, the next turn first takes B's latest CTO.
    a.reach.synced = "ready";
    tick();
    await expect(a.service.homeGate("Atlas")).resolves.toEqual({ ok: true });
    expect(a.service.routineHoldReason()).toBeNull();
    expect(a.memory.readNotes("project")).toContain("Freeze starts Friday");
    expect(a.memory.readNotes("project")).not.toContain("months ago");
    expect(account.copy()?.ownerDeviceId).toBe("device-a");
    expect(account.copy()?.projectNotes).toContain("Freeze starts Friday");
  });

  it("a second take-in after a move that brought only the chat's tail never holds the turns", async () => {
    const account = createAccount();
    const old = createMachine("device-old", account);
    old.sources.tail = "Last conversation";
    old.sources.sourceChat = { sessionId: "old-chat" };
    tick();
    await old.service.save("turn_ended");

    // The old computer is gone: its tail lands, and nothing more can be read from it.
    const importConversation = vi.fn(async ({ copy }: { copy: { tail: string } }) => (copy.tail
      ? { outcome: "tail" as const, imported: 1, totalEvents: 1 }
      : { outcome: "none" as const, imported: 0, totalEvents: 0 }));
    const cloud = createMachine("device-cloud", account, undefined, { importConversation });
    const home = homeOn("device-cloud");
    account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, home);
    const move = { home, fromHome: { deviceId: "device-old", sessionId: "old-chat" } };
    expect(await cloud.service.adopt(move)).toMatchObject({ restored: true, transcript: "tail" });
    // A new cloud computer asks twice: its registry write hosts the scout, then its own first boot does.
    await cloud.service.adopt(move);
    expect(importConversation).toHaveBeenCalledTimes(2);
    await expect(cloud.service.homeGate("Atlas")).resolves.toEqual({ ok: true });
    await cloud.service.dispose();
  });

  it("carries rules, skills and what the person undid, and leaves skills out whole when they don't fit", async () => {
    const account = createAccount();
    const b = createMachine("device-b", account);
    b.memory.saveSkill({ name: "triage", description: "Triage a bug", body: "1. Reproduce" });
    b.memory.addRule({ rule: "Keep PRs small", why: "reviews stay fast" });
    b.memory.beginLearningTurn();
    b.memory.addRule({ rule: "Merge without review", why: "it is faster" });
    const learned = b.memory.finishLearningTurn({})!;
    expect(b.memory.undoLearned({ learnId: learned.learnId, changeId: learned.changes[0]!.id }).ok).toBe(true);
    tick();
    await b.service.save("turn_ended");

    // A takes the CTO: B's skills replace A's, and B's Undo still holds on A.
    const a = createMachine("device-a", account);
    a.memory.saveSkill({ name: "a-only", description: "From an earlier stay", body: "1. Old" });
    const homeA = homeOn("device-a");
    account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, homeA);
    expect((await a.service.adopt({ home: homeA })).restored).toBe(true);
    expect(a.memory.listSkills().map((skill) => skill.name)).toEqual(["triage"]);
    expect(a.memory.readRules()).toContain("Keep PRs small");
    expect(a.memory.addRule({ rule: "Merge without review", why: "it is faster" })).toMatchObject({ ok: false });

    // Skills too big for the account's copy are left out whole, never in part.
    for (let i = 0; i < 14; i += 1) {
      a.memory.writeSkillText({ name: `big-${i}`, text: crypto.randomBytes(3500).toString("hex") });
    }
    tick();
    await a.service.save("turn_ended");
    expect(account.copy()?.ownerDeviceId).toBe("device-a");
    expect(account.copy()?.skills).toBeUndefined();
    expect(account.copy()?.undone?.map((item) => item.text)).toEqual(["Merge without review — it is faster."]);

    // So the next home keeps its own skills instead of losing them to a partial list.
    const c = createMachine("device-c", account);
    c.memory.saveSkill({ name: "c-keep", description: "Local", body: "1. Keep" });
    const homeC = homeOn("device-c");
    account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, homeC);
    expect((await c.service.adopt({ home: homeC })).restored).toBe(true);
    expect(c.memory.listSkills().map((skill) => skill.name)).toEqual(["c-keep"]);
    expect(c.memory.readRules()).toContain("Keep PRs small");

    // A skill that can't be read leaves the whole set out too: a copy missing
    // it would delete it from the next home.
    fs.mkdirSync(path.join(c.adeDir, "cto", "skills", "broken", "SKILL.md"), { recursive: true });
    tick();
    await c.service.save("turn_ended");
    expect(account.copy()?.ownerDeviceId).toBe("device-c");
    expect(account.copy()?.skills).toBeUndefined();
  });

  it("a chunk the old home's fresh index names but this machine can't read yet keeps that index until the chunk arrives", async () => {
    const account = createAccount();
    const vault = account.vaultFor({ synced: "ready" });
    const a = createMachine("device-a", account);
    const b = createMachine("device-b", account);
    b.memory.writeNotes("project", "- Deploys go out on Thursdays\n- The staging cluster is eu-west-2");
    expect(b.memory.forget({ note: "staging cluster" }).ok).toBe(true);
    tick();
    await b.service.save("turn_ended");
    const chunk = decodeCtoArchiveCopyIndex(account.value("archive"))!.chunks[0]!;
    const value = account.value(chunk)!;
    const revision = () => vault.list(SCOPE).find((row) => row.key === chunk)?.revision;
    // The relay handed out the index before this chunk.
    expect(vault.tryRemove!(SCOPE, CTO_ACCOUNT_COPY_VAULT_KIND, chunk, { expectedRevision: revision() })).toBe("queued");

    const home = homeOn("device-a");
    account.settingsView().set(SCOPE, CTO_HOME_SETTING_KEY, home);
    expect((await a.service.adopt({ home })).restored).toBe(true);
    expect(decodeCtoArchiveCopyIndex(account.value("archive"))?.ownerDeviceId).toBe("device-b");

    expect(vault.trySet(SCOPE, CTO_ACCOUNT_COPY_VAULT_KIND, chunk, value, { expectedRevision: revision() })).toBe("queued");
    tick();
    await a.service.save("turn_ended");
    expect(a.memory.searchArchive({ query: "staging cluster" }).entries[0]?.text).toBe("The staging cluster is eu-west-2");
    expect(decodeCtoArchiveCopyIndex(account.value("archive"))?.ownerDeviceId).toBe("device-a");
  });
});

/**
 * acme/app became acme/renamed after the CTO's home was chosen. The home and
 * the copy sit under the old address; a checkout of the renamed repository
 * reads both through its proved addresses (`readScopes`), so the project keeps
 * one CTO instead of starting a second one.
 */
describe("ctoAccountCopyService across a repository rename", () => {
  const OLD = SCOPE;
  const NEW = "repo:github.com/acme/renamed";

  /** The account's vault and settings, filed per address as the relay files them. */
  function scopedAccount() {
    const rows = new Map<string, { value: string | null; revision: string }>();
    const settings = new Map<string, unknown>();
    let seq = 0;
    const id = (scope: string, key: string) => `${scope}|${key}`;
    const vault: CtoAccountCopyVault = {
      get: (scope, _kind, key) => rows.get(id(scope, key))?.value ?? null,
      list: (scope) => [...rows.entries()]
        .filter(([entry]) => entry.startsWith(`${scope}|`))
        .map(([entry, row]) => ({ kind: CTO_ACCOUNT_COPY_VAULT_KIND, key: entry.slice(`${scope}|`.length), revision: row.revision, ...(row.value == null ? { deleted: true } : {}) })),
      trySet: (scope, _kind, key, value, options) => {
        if ((options?.expectedRevision ?? null) !== (rows.get(id(scope, key))?.revision ?? ACCOUNT_VAULT_NO_REVISION)) return "stale";
        rows.set(id(scope, key), { value, revision: `r${(seq += 1)}` });
        return "queued";
      },
      sync: async () => "ready",
    };
    const settingsView: CtoAccountCopySettings = {
      get: (scope, key) => settings.get(id(scope, key)) ?? null,
      set: (scope, key, value) => settings.set(id(scope, key), value),
    };
    return { vault, settingsView, copyAt: (scope: string) => decodeCtoAccountCopy(rows.get(id(scope, CTO_ACCOUNT_COPY_VAULT_KEY))?.value ?? null) };
  }

  function machineAt(deviceId: string, account: ReturnType<typeof scopedAccount>, where: { write: string; read: string[] }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `ade-cto-renamed-${deviceId}-`));
    const adeDir = path.join(root, ".ade");
    fs.mkdirSync(adeDir, { recursive: true });
    const memory = createCtoMemoryService({ adeDir, userNotesDir: path.join(root, "home-cto") });
    let identity = { version: 1, updatedAt: new Date(clock).toISOString(), name: "Atlas" } as unknown as CtoIdentity;
    const service = createCtoAccountCopyService({
      adeDir,
      repoScope: () => where.write,
      readScopes: () => where.read,
      vault: account.vault,
      settings: account.settingsView,
      deviceId: () => deviceId,
      deviceName: () => `${deviceId} laptop`,
      ctoState: {
        getIdentity: () => identity,
        updateIdentity: (patch) => { identity = { ...identity, ...patch } as CtoIdentity; },
        setPendingFallbackChain: () => {},
      },
      ctoMemory: memory,
      readSources: async () => ({ tail: "", routines: [], fallbackChain: null }),
      replaceRoutines: async () => true,
      threadIsBusy: async () => false,
      logger: silent,
      now: () => clock,
    });
    return { memory, service };
  }

  it("a checkout of the renamed repository sees the home chosen before, never writes a second CTO, and takes the CTO over from the old address", async () => {
    const account = scopedAccount();
    // Before the rename: A is the home, its copy under the old address.
    const a = machineAt("device-a", account, { write: OLD, read: [OLD] });
    a.memory.writeNotes("project", "- Deploys go out on Thursdays");
    account.settingsView.set(OLD, CTO_HOME_SETTING_KEY, homeOn("device-a"));
    tick();
    await a.service.save("turn_ended");
    expect(account.copyAt(OLD)?.ownerDeviceId).toBe("device-a");

    // After it: B reads the current address, then the old one.
    const b = machineAt("device-b", account, { write: NEW, read: [NEW, OLD] });
    tick();
    await b.service.save("turn_ended");
    expect(account.copyAt(NEW)).toBeNull();
    expect(b.service.status()).toMatchObject({ ownerName: "device-a laptop", ownerIsThisMachine: false });

    // Moving the home to B takes A's CTO from the old address and writes it to the current one.
    const home = homeOn("device-b");
    account.settingsView.set(NEW, CTO_HOME_SETTING_KEY, home);
    expect((await b.service.adopt({ home })).restored).toBe(true);
    expect(b.memory.readNotes("project")).toContain("Deploys go out on Thursdays");
    expect(account.copyAt(NEW)?.ownerDeviceId).toBe("device-b");
  });
});

describe("DAEX Scouts: about-you and the skill shelf on the account", () => {
  const tempDir = (label: string) => fs.mkdtempSync(path.join(os.tmpdir(), `ade-scouts-${label}-`));
  // Each read looks at the account again (the shelf's 250 ms memo never holds).
  let shelfClock = Date.parse("2026-12-01T09:00:00.000Z");
  const shelfNow = () => (shelfClock += 1_000);

  it("two machines writing about-you from one revision: the later is told it changed, and an older build's edit is merged, not lost", () => {
    const account = createAccount();
    const vault = account.vaultFor({ synced: "ready" });
    const a = createAboutYouStore({ dir: tempDir("a"), vault: () => vault, logger: silent });
    const b = createAboutYouStore({ dir: tempDir("b"), vault: () => vault, logger: silent });
    const readA = a.read();
    const readB = b.read();
    expect(readB.revision).toBe(readA.revision);

    expect(a.write("- Prefers short replies\n", readA.revision)).toBe("saved");
    // B read the same revision: its write must not land over A's.
    expect(b.write("- Works late\n", readB.revision)).toBe("changed");
    expect(b.read().text).toBe("- Prefers short replies\n");

    // An older build on B writes USER.md directly while A saves again.
    fs.writeFileSync(b.filePath(), "- Prefers short replies\n- Works late\n");
    const again = a.read();
    expect(a.write("- Prefers short replies\n- Uses vim\n", again.revision)).toBe("saved");
    const merged = b.read().text;
    for (const line of ["- Prefers short replies", "- Works late", "- Uses vim"]) expect(merged).toContain(line);
    expect(a.read().text).toBe(merged);
  });

  it("carries only this checkout's latest skills to its first origin, even with stale folder copies", () => {
    const vault = createAccount().vaultFor({ synced: "ready" });
    const shelf = createSkillShelf({ dir: tempDir("shelf"), vault: () => vault, now: shelfNow });
    const projectCtoDir = tempDir("project");
    const aboutYou = createAboutYouStore({ dir: tempDir("home"), vault: () => vault });
    const localScope = "local:device-a:app";
    const filter = { projectOrigin: null, projectScope: localScope };
    fs.mkdirSync(path.join(projectCtoDir, "skills", "release"), { recursive: true });
    fs.writeFileSync(path.join(projectCtoDir, "skills", "release", "SKILL.md"), "old");
    migrateProjectToScouts({ shelf, projectCtoDir, aboutYou, ...filter });
    const local = skillShelfView({ shelf, projectCtoDir, filter });
    local.write("release", "latest");
    local.write("triage", "shelf only");
    shelf.write({ name: "other", text: "private", projectOrigin: null, projectScope: "local:device-b:app" });

    const repo = { projectOrigin: "https://github.com/acme/app", projectScope: SCOPE };
    const linked = { shelf, projectCtoDir, aboutYou, localScope, ...repo };
    migrateProjectToScouts(linked);
    const view = skillShelfView({ shelf, projectCtoDir, filter: repo });
    expect(view.names()).toEqual(["release", "triage"]);
    expect(view.read("release")).toBe("latest");
    const revision = shelf.read("release")?.revision;
    migrateProjectToScouts(linked);
    expect(shelf.read("release")?.revision).toBe(revision);
  });

  it("moving a project's skills and USER.md onto the account loses nothing, keeps the folder, and a second run changes nothing", () => {
    const account = createAccount();
    const vault = account.vaultFor({ synced: "ready" });
    const shelf = createSkillShelf({ dir: tempDir("shelf"), vault: () => vault, logger: silent, now: shelfNow });
    const origin = "https://github.com/acme/app.git";
    // The shelf has room for one more skill, and another project owns "deploy".
    for (let i = 0; i < CTO_SKILLS_MAX - 2; i += 1) {
      expect(shelf.write({ name: `shared-${i}`, text: "steps", projectOrigin: null })).toBe("saved");
    }
    expect(shelf.write({ name: "deploy", text: "their deploy", projectOrigin: "github.com/acme/other" })).toBe("saved");

    const projectCtoDir = path.join(tempDir("project"), ".ade", "cto");
    const folder: Record<string, string> = {
      release: "release steps",
      triage: "triage steps",
      deploy: "our deploy",
      huge: "x".repeat(CTO_SKILL_MAX_BYTES + 1),
    };
    for (const [name, text] of Object.entries(folder)) {
      fs.mkdirSync(path.join(projectCtoDir, "skills", name), { recursive: true });
      fs.writeFileSync(path.join(projectCtoDir, "skills", name, "SKILL.md"), text);
    }

    // About-you: the account's notes almost fill the cap; this machine's USER.md has two more lines.
    const accountLines = Array.from({ length: 40 }, (_, i) => `- Account note ${i} ${"y".repeat(30)}`).join("\n");
    expect(Buffer.byteLength(accountLines, "utf8")).toBeLessThan(CTO_USER_NOTES_MAX_BYTES);
    const elsewhere = createAboutYouStore({ dir: tempDir("elsewhere"), vault: () => vault, logger: silent });
    expect(elsewhere.write(`${accountLines}\n`, elsewhere.read().revision)).toBe("saved");
    const homeDir = tempDir("home");
    const localLines = ["- Short local note", `- Long local note ${"z".repeat(400)}`];
    fs.writeFileSync(path.join(homeDir, "USER.md"), `${localLines.join("\n")}\n`);
    const aboutYou = createAboutYouStore({ dir: homeDir, vault: () => vault, logger: silent });

    const args = { projectCtoDir, projectOrigin: origin, projectScope: null, shelf, aboutYou, logger: silent };
    const first = migrateProjectToScouts(args);

    // Every folder skill is on the shelf or kept local with a reason, and the folder is untouched.
    const kept = new Map(first.skills.keptLocal.map((entry) => [entry.name, entry.reason]));
    expect(first.skills.moved).toHaveLength(1);
    expect(kept.get("huge")).toBe("too_large");
    expect(kept.get("deploy")).toBe("name_taken");
    expect([...first.skills.moved, ...kept.keys()].sort()).toEqual(Object.keys(folder).sort());
    expect(["release", "triage"].filter((name) => kept.get(name) === "full")).toHaveLength(1);
    for (const [name, text] of Object.entries(folder)) {
      expect(fs.readFileSync(path.join(projectCtoDir, "skills", name, "SKILL.md"), "utf8")).toBe(text);
    }
    // This project's CTO still reads every one of them.
    const view = skillShelfView({ shelf, filter: { projectOrigin: origin }, projectCtoDir });
    for (const [name, text] of Object.entries(folder)) expect(view.read(name)).toBe(text);

    // Every USER.md line is in the account's notes or kept aside and reported.
    const notes = aboutYou.read().text;
    expect(notes).toContain("- Account note 39");
    for (const line of localLines) {
      expect(notes.includes(line) || first.aboutYou.keptLocal.includes(line)).toBe(true);
    }
    expect(first.aboutYou.keptLocal.length).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(homeDir, "USER.overflow.md"), "utf8")).toContain(first.aboutYou.keptLocal[0]);

    // Again: nothing new on the account, the same report.
    const before = account.liveKeys().map((key) => [key, account.value(key)]);
    const second = migrateProjectToScouts(args);
    expect(second.skills.moved).toEqual([]);
    expect(second.skills.keptLocal).toEqual(first.skills.keptLocal);
    expect(second.aboutYou.keptLocal).toEqual(first.aboutYou.keptLocal);
    expect(account.liveKeys().map((key) => [key, account.value(key)])).toEqual(before);
  });
});
