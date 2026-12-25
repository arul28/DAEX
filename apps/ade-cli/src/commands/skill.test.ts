import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  AgentSkillFileError,
  isRemoteMcpInvocation,
  listAgentSkills,
  readAgentSkill,
  readAgentSkillFile,
} from "../services/skills/agentSkillCatalogService";
import { CliSkillUsageError, runSkillCommand, runSkillList, runSkillShow } from "./skill";
import { symlinksSupported } from "../test/symlinks";

describe("ade skill (bundled agent skills)", () => {
  it("list --json returns entries for known bundled skills", () => {
    const result = runSkillList(["--json"]);
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.output) as Array<{
      name: string;
      description: string;
      path: string;
    }>;
    const names = parsed.map((entry) => entry.name);
    expect(names).toContain("daex-browser");
    expect(names).toContain("daex-cli-control-plane");
    // Sorted + each entry carries a path to a SKILL.md.
    expect([...names]).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    for (const entry of parsed) {
      expect(entry.path).toMatch(/SKILL\.md$/);
    }
  });

  it("list --text emits one name [source] — description line per skill", () => {
    const result = runSkillList(["--text"]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toMatch(/daex-browser \[(?:bundled|project)\] —/);
  });

  it("an ADE MCP call never lists or shows a personal skill, even through a project folder linking to it", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-skill-privacy-"));
    const home = path.join(root, "home");
    const project = path.join(root, "project");
    const writeSkill = (dir: string, name: string) => {
      fs.mkdirSync(path.join(dir, name), { recursive: true });
      fs.writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill\n---\nBody of ${name}.\n`);
    };
    try {
      writeSkill(path.join(home, ".claude", "skills"), "secret-notes");
      writeSkill(path.join(project, ".claude", "skills"), "project-guide");
      fs.mkdirSync(path.join(project, ".agents"), { recursive: true });
      fs.symlinkSync(path.join(home, ".claude", "skills"), path.join(project, ".agents", "skills"), "junction");
      const env = { ...process.env, HOME: home, USERPROFILE: home };
      const local = listAgentSkills({ cwd: project, includeUser: true, env });
      const remoteEnv = { ...env, ADE_REMOTE_MCP_CONNECTION_ID: "conn-1" };
      const remote = listAgentSkills({ cwd: project, includeUser: !isRemoteMcpInvocation(remoteEnv), env: remoteEnv });

      // On the computer itself the person sees every skill, theirs included.
      expect(local.map((entry) => entry.name)).toContain("secret-notes");
      expect(remote.find((entry) => entry.name === "project-guide")?.source).toBe("project");
      expect(remote.map((entry) => entry.name)).not.toContain("secret-notes");
      expect(readAgentSkill("secret-notes", { cwd: project, includeUser: false, env: remoteEnv })).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // `skill show <name> <file>` is read-only over ADE MCP, so a skill folder a
  // repo controls must not become a way to read, or probe for, other files.
  const skillFileFixture = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-skill-file-"));
    const project = path.join(root, "project");
    const skillDir = path.join(project, ".claude", "skills", "guide");
    fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: guide\ndescription: guide skill\n---\nBody.\n");
    fs.writeFileSync(path.join(skillDir, "references", "detail.md"), "# Detail\n");
    fs.writeFileSync(path.join(root, "outside.md"), "secret\n");
    const skill = readAgentSkill("guide", { cwd: project, includeUser: false, env: process.env });
    expect(skill, "setup precondition: the project skill is found").not.toBeNull();
    const refusal = (file: string): string => {
      try {
        readAgentSkillFile(skill!.entry, file);
      } catch (error) {
        expect(error).toBeInstanceOf(AgentSkillFileError);
        return (error as Error).message;
      }
      throw new Error(`${file} was read`);
    };
    return { root, skillDir, entry: skill!.entry, refusal };
  };

  it("reads a skill's own Markdown files and refuses paths outside its folder", () => {
    const { root, entry, refusal } = skillFileFixture();
    try {
      expect(readAgentSkillFile(entry, "references/detail.md").content).toBe("# Detail\n");
      // An escaping path reads the same whether or not the file exists.
      const outside = "is not a Markdown file inside the guide skill";
      for (const file of ["../../../../outside.md", "../../../../missing.md", path.join(root, "outside.md"), "SKILL"]) {
        expect(refusal(file), file).toContain(outside);
      }
      expect(refusal("references/missing.md")).toContain("has no file");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Windows refuses a file symlink without Developer Mode or an elevated token.
  it.skipIf(!symlinksSupported)("refuses a link in a skill folder that points outside it", () => {
    const { root, skillDir, refusal } = skillFileFixture();
    try {
      fs.symlinkSync(path.join(root, "outside.md"), path.join(skillDir, "references", "leak.md"));
      expect(refusal("references/leak.md")).toContain("is not a Markdown file inside the guide skill");
      // Nor can `SKILL.md` itself be a link to a secret, or to a note in DAEX's data. That data has a folder for skills.
      const targets = { json: "secret.json", note: ".ade/cto/note.md", shared: ".ade/skills/shared/SKILL.md" };
      for (const [name, target] of Object.entries(targets)) {
        const file = path.join(root, "project", target);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "TOKEN");
        fs.mkdirSync(path.join(path.dirname(skillDir), `linked-${name}`));
        fs.symlinkSync(file, path.join(path.dirname(skillDir), `linked-${name}`, "SKILL.md"));
        fs.symlinkSync(file, path.join(root, "project", `${name}.md`));
      }
      // The folder of a skill can be a link to the whole project, which holds DAEX's data.
      fs.writeFileSync(path.join(root, "project", "SKILL.md"), "Top.");
      fs.symlinkSync(path.join(root, "project"), path.join(path.dirname(skillDir), "top"));
      // The catalog of `project` is in the memo from before the links.
      const found = listAgentSkills({ cwd: skillDir, includeUser: false, env: process.env }).map((entry) => entry.name);
      expect(found.filter((name) => name.startsWith("linked-"))).toEqual(["linked-shared"]);
      const top = readAgentSkill("top", { cwd: skillDir, includeUser: false, env: process.env })!;
      for (const file of ["json.md", "note.md"]) expect(() => readAgentSkillFile(top.entry, file), file).toThrow("is not a Markdown file inside the top skill");
      expect(readAgentSkillFile(top.entry, "shared.md").content).toBe("TOKEN");
      // From a lane, the main checkout can give the bundled skills, and the data folder is a folder above. A remote computer keeps the bundled skills in its data.
      const lane = path.join(root, "project", ".ade", "worktrees", "lane");
      const kits = [path.join(root, "project", "resources", "agent-skills"), path.join(root, "home", ".ade", "agent-skills")];
      for (const folder of [lane, path.join(kits[0]!, "linked-kit"), path.join(kits[1]!, "linked-own"), path.join(root, "project", ".ade", ".claude", "skills", "linked-deep")]) {
        fs.mkdirSync(folder, { recursive: true });
        if (folder.endsWith("own")) fs.writeFileSync(path.join(folder, "SKILL.md"), "Own.");
        else if (folder !== lane) fs.symlinkSync(path.join(root, "project", targets.note), path.join(folder, "SKILL.md"));
      }
      // The folder above the skills can be a link into the data.
      fs.mkdirSync(path.join(root, "project", ".ade", "cto", "skills", "linked-cto"), { recursive: true });
      fs.writeFileSync(path.join(root, "project", ".ade", "cto", "skills", "linked-cto", "SKILL.md"), "TOKEN");
      fs.symlinkSync(path.join("..", "..", "cto"), path.join(lane, ".claude"));
      const seen = listAgentSkills({ cwd: lane, includeUser: false, env: { ...process.env, ADE_AGENT_SKILLS_DIRS: kits.join(path.delimiter) } });
      expect(seen.map((entry) => entry.name).filter((name) => name.startsWith("linked-"))).toEqual(["linked-own", "linked-shared"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("show <name> --json returns full content including frontmatter name", () => {
    const result = runSkillShow(["ade-browser", "--json"]);
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.output) as {
      name: string;
      description: string;
      content: string;
      path: string;
    };
    // The old name still opens the renamed skill.
    expect(parsed.name).toBe("daex-browser");
    expect(parsed.content).toContain("name: daex-browser");
    expect(parsed.content).toContain("---");
  });

  it("show <name> --text prints the markdown body without frontmatter delimiters at the top", () => {
    const result = runSkillShow(["ade-browser", "--text"]);
    expect(result.exitCode).toBe(0);
    expect(result.output.trimStart().startsWith("---")).toBe(false);
    expect(result.output.length).toBeGreaterThan(0);
  });

  it("show errors clearly for an unknown skill and lists available names", () => {
    expect(() => runSkillShow(["does-not-exist"])).toThrowError(/Unknown skill/);
    try {
      runSkillShow(["does-not-exist"]);
    } catch (error) {
      expect((error as Error).message).toContain("daex-browser");
    }
  });

  it("top-level dispatch prints help with no args", () => {
    const result = runSkillCommand([]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("daex skill list");
  });

  it("top-level dispatch rejects an unknown subcommand with a usage error", () => {
    expect(() => runSkillCommand(["frobnicate"])).toThrowError(CliSkillUsageError);
    expect(() => runSkillCommand(["frobnicate"])).toThrowError(/Unknown skill subcommand/);
  });
});
