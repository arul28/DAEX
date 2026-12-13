import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EXPO_FRAMEWORK_SKILLS, EXPO_SKILLS_COMMIT, copySkillTreeNoSymlinks, syncExpoProjectSkills } from "./expoProjectSkills";

describe("syncExpoProjectSkills", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("never overwrites or removes a folder DAEX did not write: the project's own skill, or a path a committed manifest names", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "daex-expo-skills-"));
    dirs.push(base);
    // A valid complete cached copy of the pinned commit (all allowlisted skills + LICENSE), so the sync needs no network.
    const cacheDir = path.join(base, "cache");
    const cached = path.join(cacheDir, EXPO_SKILLS_COMMIT);
    for (const name of EXPO_FRAMEWORK_SKILLS) {
      fs.mkdirSync(path.join(cached, name), { recursive: true });
      fs.writeFileSync(path.join(cached, name, "SKILL.md"), `expo's ${name}\n`);
      fs.writeFileSync(path.join(cached, name, "LICENSE"), "MIT\n");
    }
    fs.writeFileSync(path.join(cached, ".complete"), "");
    const project = path.join(base, "project");
    const own = path.join(project, ".daex", "skills", "expo-router");
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, "SKILL.md"), "the team's own router notes\n");
    // A manifest a repository committed, naming a folder outside the project.
    const outside = path.join(base, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "keep.txt"), "not DAEX's\n");
    fs.writeFileSync(
      path.join(project, ".daex", "skills", ".daex-expo-skills.json"),
      JSON.stringify({ commit: "older", skills: ["../../../outside"], source: "x" }),
    );

    const first = await syncExpoProjectSkills(project, { cacheDir });
    const second = await syncExpoProjectSkills(project, { cacheDir });

    expect(fs.readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("not DAEX's\n");
    expect(first.skipped).toContain("expo-router");
    expect(first.installed).toContain("expo-ui");
    expect(first.installed).not.toContain("expo-router");
    expect(second.alreadyCurrent).toBe(true);
    expect(fs.readFileSync(path.join(own, "SKILL.md"), "utf8")).toBe("the team's own router notes\n");
    expect(fs.readFileSync(path.join(project, ".daex", "skills", "expo-ui", "SKILL.md"), "utf8")).toBe("expo's expo-ui\n");
  });

  it("rejects symlinks inside skill trees instead of preserving or following them", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "daex-expo-skills-symlink-"));
    dirs.push(base);
    const src = path.join(base, "src");
    const dest = path.join(base, "dest");
    const outside = path.join(base, "secret.txt");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(outside, "do-not-overwrite\n");
    fs.writeFileSync(path.join(src, "SKILL.md"), "# skill\n");
    if (process.platform !== "win32") {
      fs.symlinkSync(outside, path.join(src, "LICENSE"));
      await expect(copySkillTreeNoSymlinks(src, dest)).rejects.toThrow(/symlink/i);
      expect(fs.readFileSync(outside, "utf8")).toBe("do-not-overwrite\n");
    }
  });
});
