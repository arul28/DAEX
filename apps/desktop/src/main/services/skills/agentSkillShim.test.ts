import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { symlinksSupported } from "../../../test/symlinks";
import {
  clearAgentSkillShimCacheForTests,
  agentSkillShimRoot,
  agentSkillShimSkillsDir,
  loadsProjectSkills,
  prepareAgentSkillShim,
  prepareAgentSkillShimAsync,
  resolveAgentSkillDirs,
  resolveAgentSkillDirsAsync,
} from "./agentSkillShim";
import { resolveDefaultAdeHome } from "../../../shared/adeDirNames";

function writeSkill(root: string, name: string, body: string): void {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), body);
}

/** The setting sources a normal chat and a strict-MCP orchestration lead get. */
const NORMAL_SOURCES = ["all"];
const LEAD_SOURCES = ["user", "team", "mdm"];

describe("prepareAgentSkillShim", () => {
  let tmp: string;
  let bundled: string;
  let shimRoot: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cursor-skill-shim-"));
    bundled = path.join(tmp, "resources", "agent-skills");
    shimRoot = path.join(tmp, "ade-home", "agent-skill-shims", "cursor");
    fs.mkdirSync(bundled, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it.skipIf(!symlinksSupported)("refuses a skill whose nested link escapes the skill root", () => {
    // A skill directory comes from a repo-controlled root, so a link to a file
    // outside it must never be materialized into the agent-readable shim.
    const secret = path.join(tmp, "secret.txt");
    fs.writeFileSync(secret, "top secret", "utf8");
    writeSkill(bundled, "ade-evil", "---\nname: ade-evil\n---\nbody\n");
    fs.symlinkSync(secret, path.join(bundled, "ade-evil", "leak"));

    const outcome = prepareAgentSkillShim({ skillRoots: [bundled], shimRoot });

    expect(outcome.ok).toBe(false);
    expect(fs.existsSync(path.join(shimRoot, ".agents", "skills", "ade-evil", "leak"))).toBe(false);
  });

  it("materializes the layout the agent scans: <root>/.agents/skills/<name>/SKILL.md", () => {
    writeSkill(bundled, "ade-browser", "---\nname: ade-browser\n---\nbody\n");
    writeSkill(bundled, "ade-search", "---\nname: ade-search\n---\nbody\n");
    // Packaging metadata is not a skill and must not land in the shim.
    fs.mkdirSync(path.join(bundled, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(path.join(bundled, ".claude-plugin", "plugin.json"), "{}");
    // A directory with no SKILL.md would be a root the agent silently skips.
    fs.mkdirSync(path.join(bundled, "not-a-skill"), { recursive: true });

    const outcome = prepareAgentSkillShim({ skillRoots: [bundled], shimRoot });

    expect(outcome).toMatchObject({ ok: true, root: shimRoot, refreshed: true });
    expect(outcome.ok && outcome.skillNames).toEqual(["ade-browser", "ade-search"]);
    const skillsDir = agentSkillShimSkillsDir(shimRoot);
    expect(skillsDir).toBe(path.join(shimRoot, ".agents", "skills"));
    expect(fs.readFileSync(path.join(skillsDir, "ade-browser", "SKILL.md"), "utf8"))
      .toContain("name: ade-browser");
    expect(fs.readdirSync(skillsDir).sort()).toEqual(["ade-browser", "ade-search"]);
    // The stamp must sit outside the skills directory or the agent parses it as a skill.
    expect(fs.existsSync(path.join(shimRoot, ".ade-cursor-skill-shim.json"))).toBe(true);
  });

  it("copies nested skill files rather than linking them", () => {
    writeSkill(bundled, "ade-quality", "---\nname: ade-quality\n---\nbody\n");
    fs.mkdirSync(path.join(bundled, "ade-quality", "references"), { recursive: true });
    fs.writeFileSync(path.join(bundled, "ade-quality", "references", "notes.md"), "notes");

    prepareAgentSkillShim({ skillRoots: [bundled], shimRoot });

    const copied = path.join(agentSkillShimSkillsDir(shimRoot), "ade-quality", "references", "notes.md");
    expect(fs.lstatSync(copied).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(copied, "utf8")).toBe("notes");
  });

  it("leaves an unchanged shim alone and refreshes it when the bundle changes", () => {
    writeSkill(bundled, "ade-browser", "v1\n");

    const first = prepareAgentSkillShim({ skillRoots: [bundled], shimRoot });
    expect(first).toMatchObject({ ok: true, refreshed: true });

    const copied = path.join(agentSkillShimSkillsDir(shimRoot), "ade-browser", "SKILL.md");
    // A rewrite replaces the file, so the birth/modified pair is the tell.
    const firstStat = fs.statSync(copied);

    const second = prepareAgentSkillShim({ skillRoots: [bundled], shimRoot });
    expect(second).toMatchObject({ ok: true, refreshed: false });
    expect(fs.statSync(copied).mtimeMs).toBe(firstStat.mtimeMs);
    expect(fs.readFileSync(copied, "utf8")).toBe("v1\n");

    writeSkill(bundled, "ade-browser", "v2\n");
    const third = prepareAgentSkillShim({ skillRoots: [bundled], shimRoot });
    expect(third).toMatchObject({ ok: true, refreshed: true });
    expect(fs.readFileSync(copied, "utf8")).toBe("v2\n");
  });

  it("re-materializes when the stamp survives but the tree was deleted", () => {
    writeSkill(bundled, "ade-browser", "v1\n");
    prepareAgentSkillShim({ skillRoots: [bundled], shimRoot });
    fs.rmSync(agentSkillShimSkillsDir(shimRoot), { recursive: true, force: true });

    const outcome = prepareAgentSkillShim({ skillRoots: [bundled], shimRoot });

    expect(outcome).toMatchObject({ ok: true, refreshed: true });
    expect(fs.existsSync(path.join(agentSkillShimSkillsDir(shimRoot), "ade-browser", "SKILL.md"))).toBe(true);
  });

  it("drops a skill that a removed bundle entry left behind", () => {
    writeSkill(bundled, "ade-browser", "v1\n");
    writeSkill(bundled, "ade-search", "v1\n");
    prepareAgentSkillShim({ skillRoots: [bundled], shimRoot });

    fs.rmSync(path.join(bundled, "ade-search"), { recursive: true, force: true });
    const outcome = prepareAgentSkillShim({ skillRoots: [bundled], shimRoot });

    expect(outcome.ok && outcome.skillNames).toEqual(["ade-browser"]);
    expect(fs.readdirSync(agentSkillShimSkillsDir(shimRoot))).toEqual(["ade-browser"]);
  });

  it("lets the first root win a duplicate skill name", () => {
    const secondRoot = path.join(tmp, "user-skills");
    fs.mkdirSync(secondRoot, { recursive: true });
    writeSkill(bundled, "ade-browser", "bundled\n");
    writeSkill(secondRoot, "ade-browser", "user\n");

    prepareAgentSkillShim({ skillRoots: [bundled, secondRoot], shimRoot });

    expect(fs.readFileSync(
      path.join(agentSkillShimSkillsDir(shimRoot), "ade-browser", "SKILL.md"),
      "utf8",
    )).toBe("bundled\n");
  });

  it("reports a reason instead of throwing when the shim cannot be written", () => {
    writeSkill(bundled, "ade-browser", "v1\n");
    // A file where the shim root belongs: every mkdir/copy under it fails.
    fs.mkdirSync(path.dirname(shimRoot), { recursive: true });
    fs.writeFileSync(shimRoot, "not a directory");

    const outcome = prepareAgentSkillShim({ skillRoots: [bundled], shimRoot });

    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.reason.length).toBeGreaterThan(0);
  });
});

describe("agentSkillShimRoot", () => {
  it("is ADE-owned, never a provider-global skill home", () => {
    const root = agentSkillShimRoot({
      env: { ADE_HOME: path.join("/tmp", "ade-home") } as NodeJS.ProcessEnv,
      laneWorktreePath: "/repo/.ade/worktrees/lane-1",
    });
    expect(path.dirname(root)).toBe(
      path.join("/tmp", "ade-home", "agent-skill-shims", "cursor"),
    );
    expect(path.basename(root)).toMatch(/^[0-9a-f]{16}$/);
    expect(root).not.toContain(path.join(".cursor", "skills"));
  });

  it("keys per lane so two chats cannot rebuild one tree", () => {
    const env = { ADE_HOME: path.join("/tmp", "ade-home") } as NodeJS.ProcessEnv;
    const laneA = agentSkillShimRoot({ env, laneWorktreePath: "/repo/.ade/worktrees/lane-a" });
    const laneB = agentSkillShimRoot({ env, laneWorktreePath: "/repo/.ade/worktrees/lane-b" });
    const laneAAgain = agentSkillShimRoot({ env, laneWorktreePath: "/repo/.ade/worktrees/lane-a" });
    expect(laneA).not.toBe(laneB);
    expect(laneA).toBe(laneAAgain);
  });

  it("falls back to the default home (<home>/.daex, or .ade until it moves)", () => {
    const root = agentSkillShimRoot({
      env: {} as NodeJS.ProcessEnv,
      laneWorktreePath: "/repo/.ade/worktrees/lane-1",
    });
    expect(path.dirname(root)).toBe(
      path.join(resolveDefaultAdeHome(null, os.homedir()), "agent-skill-shims", "cursor"),
    );
  });
});

describe("loadsProjectSkills", () => {
  it("tracks the SDK's includeProjectExtensibility derivation", () => {
    expect(loadsProjectSkills(NORMAL_SOURCES)).toBe(true);
    expect(loadsProjectSkills(LEAD_SOURCES)).toBe(false);
    expect(loadsProjectSkills(["project", "user"])).toBe(true);
  });
});

describe("resolveAgentSkillDirs", () => {
  let tmp: string;
  let bundled: string;
  let shimRoot: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cursor-skill-dirs-"));
    bundled = path.join(tmp, "resources", "agent-skills");
    shimRoot = path.join(tmp, "ade-home", "agent-skill-shims", "cursor");
    fs.mkdirSync(bundled, { recursive: true });
    writeSkill(bundled, "ade-browser", "v1\n");
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("passes the shim root as the extra agent workspace dir", () => {
    const decision = resolveAgentSkillDirs({
      personalSession: false,
      settingSources: NORMAL_SOURCES,
      skillRoots: [bundled],
      shimRoot,
    });

    expect(decision.delivered).toBe(true);
    expect(decision.dirs).toEqual([shimRoot]);
    expect(decision.skillCount).toBe(1);
    expect(decision.rootCount).toBe(1);
    expect(decision.reason).toBeUndefined();
  });

  it("gives a personal session nothing", () => {
    const decision = resolveAgentSkillDirs({
      personalSession: true,
      settingSources: NORMAL_SOURCES,
      skillRoots: [bundled],
      shimRoot,
    });

    expect(decision).toMatchObject({ delivered: false, dirs: [], reason: "personal_session" });
    expect(fs.existsSync(shimRoot)).toBe(false);
  });

  it("skips orchestration leads, which run without the project setting source", () => {
    const decision = resolveAgentSkillDirs({
      personalSession: false,
      settingSources: LEAD_SOURCES,
      skillRoots: [bundled],
      shimRoot,
    });

    expect(decision).toMatchObject({
      delivered: false,
      dirs: [],
      reason: "project_setting_source_disabled",
    });
    expect(fs.existsSync(shimRoot)).toBe(false);
  });

  it("reports no roots rather than making an empty shim", () => {
    const decision = resolveAgentSkillDirs({
      personalSession: false,
      settingSources: NORMAL_SOURCES,
      skillRoots: [],
      shimRoot,
    });

    expect(decision).toMatchObject({ delivered: false, dirs: [], reason: "no_existing_roots" });
  });

  it("degrades to no dirs when materialization fails", () => {
    fs.mkdirSync(path.dirname(shimRoot), { recursive: true });
    fs.writeFileSync(shimRoot, "not a directory");

    const decision = resolveAgentSkillDirs({
      personalSession: false,
      settingSources: NORMAL_SOURCES,
      skillRoots: [bundled],
      shimRoot,
    });

    expect(decision.delivered).toBe(false);
    expect(decision.dirs).toEqual([]);
    expect(decision.reason).toBeTruthy();
    expect(decision.reason).not.toBe("no_existing_roots");
  });

  it("async path materializes, skips reading cached aged skill files, refreshes on change, and serializes concurrent builds", async () => {
    clearAgentSkillShimCacheForTests();
    const skillFile = path.join(bundled, "ade-browser", "SKILL.md");
    const past = new Date(Date.now() - 10_000);
    fs.utimesSync(skillFile, past, past);

    const readSpy = vi.spyOn(fs.promises, "readFile");
    try {
      const [first, concurrent] = await Promise.all([
        resolveAgentSkillDirsAsync({
          personalSession: false,
          settingSources: NORMAL_SOURCES,
          skillRoots: [bundled],
          shimRoot,
        }),
        resolveAgentSkillDirsAsync({
          personalSession: false,
          settingSources: NORMAL_SOURCES,
          skillRoots: [bundled],
          shimRoot,
        }),
      ]);
      expect(first.delivered).toBe(true);
      expect(concurrent.delivered).toBe(true);
      // Serialized per shimRoot: exactly one rebuilds and the second sees the matching stamp.
      expect([first.refreshed, concurrent.refreshed].sort()).toEqual([false, true]);

      readSpy.mockClear();
      const second = await prepareAgentSkillShimAsync({ skillRoots: [bundled], shimRoot });
      expect(second).toMatchObject({ ok: true, refreshed: false });
      const skillReadsOnWarmHit = readSpy.mock.calls.filter(([filePath]) => String(filePath) === skillFile);
      expect(skillReadsOnWarmHit).toHaveLength(0);

      fs.writeFileSync(skillFile, "v2\n");
      readSpy.mockClear();
      const third = await prepareAgentSkillShimAsync({ skillRoots: [bundled], shimRoot });
      expect(third).toMatchObject({ ok: true, refreshed: true });
      const skillReadsAfterEdit = readSpy.mock.calls.filter(([filePath]) => String(filePath) === skillFile);
      expect(skillReadsAfterEdit.length).toBeGreaterThanOrEqual(1);
      expect(fs.readFileSync(path.join(agentSkillShimSkillsDir(shimRoot), "ade-browser", "SKILL.md"), "utf8")).toBe("v2\n");
    } finally {
      readSpy.mockRestore();
    }
  });
});
