import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scaffoldProjectTemplate } from "./scaffoldProjectTemplate";

describe("scaffoldProjectTemplate", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("never overwrites a file the folder already has, and writes the rest", async () => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-scaffold-"));
    dirs.push(targetDir);
    fs.writeFileSync(path.join(targetDir, "README.md"), "my notes\n");
    fs.writeFileSync(path.join(targetDir, "package.json"), '{"name":"mine"}\n');

    const result = await scaffoldProjectTemplate({ targetDir, projectName: "My 1st App!", template: "expo" });

    expect(fs.readFileSync(path.join(targetDir, "README.md"), "utf8")).toBe("my notes\n");
    expect(fs.readFileSync(path.join(targetDir, "package.json"), "utf8")).toBe('{"name":"mine"}\n');
    // The starter's test needs its own package.json's test tools, so it is left out too.
    expect(result.skipped.sort()).toEqual(["App.test.tsx", "README.md", "package.json"]);
    expect(result.written).toContain("App.tsx");
    const appJson = JSON.parse(fs.readFileSync(path.join(targetDir, "app.json"), "utf8"));
    expect(appJson.expo).toMatchObject({ name: "My 1st App!", slug: "my-1st-app", ios: { bundleIdentifier: "com.example.my1stapp" } });
  });
});
