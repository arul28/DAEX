import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ASC_ALLOWLISTED_SKILLS,
  ASC_SKILLS_COMMIT,
  prependDaexAscPreamble,
  syncAscProjectSkills,
} from "./ascProjectSkills";

describe("syncAscProjectSkills", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("excludes conflicting upstream auth/signing setup skills from the allowlist and injects the 3-line DAEX preamble", () => {
    const allowlist = new Set<string>(ASC_ALLOWLISTED_SKILLS);
    expect(allowlist.has("asc-release-flow")).toBe(true);
    expect(allowlist.has("asc-testflight-orchestration")).toBe(true);
    expect(allowlist.has("asc-cli-usage")).toBe(false);
    expect(allowlist.has("asc-signing-setup")).toBe(false);
    expect(allowlist.has("asc-app-create-ui")).toBe(false);

    const withFrontmatter = "---\nname: asc-release-flow\n---\n\n# Release flow\n";
    const transformed = prependDaexAscPreamble(withFrontmatter);
    expect(transformed.startsWith("---\nname: asc-release-flow\n---\n\n> DAEX routing and credentials win;")).toBe(true);
    // Idempotent if called twice.
    expect(prependDaexAscPreamble(transformed)).toBe(transformed);
  });

  it("never overwrites a project's own skill or deletes paths outside the project named by a committed manifest", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "daex-asc-skills-"));
    dirs.push(base);
    const cacheDir = path.join(base, "cache");
    const cached = path.join(cacheDir, ASC_SKILLS_COMMIT);
    for (const name of ["asc-release-flow", "asc-build-lifecycle"]) {
      fs.mkdirSync(path.join(cached, name), { recursive: true });
      fs.writeFileSync(path.join(cached, name, "SKILL.md"), prependDaexAscPreamble(`---\nname: ${name}\n---\n\n# ${name}\n`));
    }
    fs.writeFileSync(path.join(cached, ".complete"), "");

    const project = path.join(base, "project");
    const own = path.join(project, ".daex", "skills", "asc-release-flow");
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, "SKILL.md"), "custom project release notes\n");

    const outside = path.join(base, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "keep.txt"), "do not delete\n");
    fs.writeFileSync(
      path.join(project, ".daex", "skills", ".daex-asc-skills.json"),
      JSON.stringify({ commit: "older", skills: ["../../../outside"], source: "x" }),
    );

    const first = await syncAscProjectSkills(project, { cacheDir });
    const second = await syncAscProjectSkills(project, { cacheDir });

    expect(fs.readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("do not delete\n");
    expect(first.skipped).toContain("asc-release-flow");
    expect(first.installed).toEqual(["asc-build-lifecycle"]);
    expect(second.alreadyCurrent).toBe(true);
    expect(fs.readFileSync(path.join(own, "SKILL.md"), "utf8")).toBe("custom project release notes\n");
    expect(fs.readFileSync(path.join(project, ".daex", "skills", "asc-build-lifecycle", "SKILL.md"), "utf8")).toContain(
      "DAEX routing and credentials win",
    );
  });
});
