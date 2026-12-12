import assert from "node:assert/strict";
import test from "node:test";
import { verifySkillsRepoTree } from "./pin-skills-repo.mjs";

const ENTRY = {
  licensePath: "LICENSE",
  skillsPath: "plugins/expo-app-design/skills",
  skills: ["expo-router", "expo-ui"],
};

test("verifySkillsRepoTree accepts regular files and discovers new regular skills", () => {
  const result = verifySkillsRepoTree(ENTRY, [
    { path: "LICENSE", mode: "100644", type: "blob" },
    { path: "plugins/expo-app-design/skills/expo-router/SKILL.md", mode: "100644", type: "blob" },
    { path: "plugins/expo-app-design/skills/expo-ui/SKILL.md", mode: "100755", type: "blob" },
    { path: "plugins/expo-app-design/skills/new-skill/SKILL.md", mode: "100644", type: "blob" },
  ]);
  assert.deepEqual(result.newlyAdded, ["new-skill"]);
});

test("verifySkillsRepoTree rejects symlink-mode license and SKILL.md blobs (mode 120000)", () => {
  assert.throws(
    () =>
      verifySkillsRepoTree(ENTRY, [
        { path: "LICENSE", mode: "120000", type: "blob" },
        { path: "plugins/expo-app-design/skills/expo-router/SKILL.md", mode: "100644", type: "blob" },
        { path: "plugins/expo-app-design/skills/expo-ui/SKILL.md", mode: "100644", type: "blob" },
      ]),
    /Disallowed symlink/,
  );

  assert.throws(
    () =>
      verifySkillsRepoTree(ENTRY, [
        { path: "LICENSE", mode: "100644", type: "blob" },
        { path: "plugins/expo-app-design/skills/expo-router/SKILL.md", mode: "120000", type: "blob" },
        { path: "plugins/expo-app-design/skills/expo-ui/SKILL.md", mode: "100644", type: "blob" },
      ]),
    /Disallowed symlink/,
  );

  // Symlink anywhere inside an allowlisted skill tree (e.g. planted LICENSE symlink) must also be rejected.
  assert.throws(
    () =>
      verifySkillsRepoTree(ENTRY, [
        { path: "LICENSE", mode: "100644", type: "blob" },
        { path: "plugins/expo-app-design/skills/expo-router/SKILL.md", mode: "100644", type: "blob" },
        { path: "plugins/expo-app-design/skills/expo-router/LICENSE", mode: "120000", type: "blob" },
        { path: "plugins/expo-app-design/skills/expo-ui/SKILL.md", mode: "100644", type: "blob" },
      ]),
    /Disallowed symlink/,
  );
});
