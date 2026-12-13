import fs from "node:fs";
import path from "node:path";
import { markExpected } from "../../../../shared/expectedError";
import type { AppleScaffoldStarterArgs, AppleScaffoldStarterResult } from "../../../../shared/types/iosSimulator";
import { expoTemplateFiles } from "./expoTemplate";
import { markdownHeading, projectTemplateNames } from "./projectTemplateNames";
import { swiftuiTemplateFiles } from "./swiftuiTemplate";
import {
  isProjectTemplateId,
  type ProjectTemplateFile,
  type ProjectTemplateId,
  type ProjectTemplateNames,
  type ScaffoldProjectTemplateInput,
  type ScaffoldProjectTemplateResult,
} from "./types";

const BLANK_GITIGNORE = ["node_modules/", "dist/", "build/", ".DS_Store", ".env", ".env.*", "*.log", ""].join("\n");

function blankTemplateFiles(names: ProjectTemplateNames): ProjectTemplateFile[] {
  return [
    { path: "README.md", contents: `# ${markdownHeading(names.displayName)}\n` },
    { path: ".gitignore", contents: BLANK_GITIGNORE },
  ];
}

/** The files a starter writes, relative POSIX paths. Pure; no disk access. */
export function projectTemplateFiles(template: ProjectTemplateId, names: ProjectTemplateNames): ProjectTemplateFile[] {
  switch (template) {
    case "expo":
      return expoTemplateFiles(names);
    case "swiftui":
      return swiftuiTemplateFiles(names);
    case "blank":
      return blankTemplateFiles(names);
  }
}

function assertRelativeTemplatePath(relativePath: string): void {
  const parts = relativePath.split("/");
  if (!relativePath || path.posix.isAbsolute(relativePath) || parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error(`Starter file path ${JSON.stringify(relativePath)} is not a plain relative path.`);
  }
}

/**
 * Writes a bundled starter into `targetDir`. Offline and fast (no network, no
 * child process). Never overwrites: each file is created exclusively, and a
 * path that already exists (a file the person made, a README a clone brought)
 * is left as it was and reported in `skipped`.
 */
export async function scaffoldProjectTemplate(input: ScaffoldProjectTemplateInput): Promise<ScaffoldProjectTemplateResult> {
  if (!isProjectTemplateId(input.template)) {
    throw new Error(`Unknown project starter ${JSON.stringify(input.template)}.`);
  }
  if (!input.targetDir?.trim()) throw new Error("A project folder is required.");
  const targetDir = path.resolve(input.targetDir);
  const names = projectTemplateNames(input.projectName ?? "", input.bundleIdPrefix);
  const files = projectTemplateFiles(input.template, names);

  await fs.promises.mkdir(targetDir, { recursive: true });
  const written: string[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    assertRelativeTemplatePath(file.path);
    // An existing project keeps its own setup: a file that needs one we didn't write is left out.
    if (file.onlyWith && !written.includes(file.onlyWith)) {
      skipped.push(file.path);
      continue;
    }
    const destination = path.join(targetDir, ...file.path.split("/"));
    await fs.promises.mkdir(path.dirname(destination), { recursive: true });
    try {
      await fs.promises.writeFile(destination, file.contents, typeof file.contents === "string" ? { encoding: "utf8", flag: "wx" } : { flag: "wx" });
      written.push(file.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      skipped.push(file.path);
    }
  }
  return { template: input.template, targetDir, names, written, skipped };
}

/** The starters an agent can ask for by name; `blank` is New Project's own and needs no command. */
const AGENT_STARTERS = ["expo", "swiftui"] as const;

/**
 * `daex expo init` / `daex apple scaffold`: a starter written for an agent.
 * A relative folder is under the lane's project (`resolveRoot`), an
 * absolute one is used as it is. New Project in the app stays blank.
 */
export async function scaffoldStarterForAgent(
  args: AppleScaffoldStarterArgs,
  resolveRoot: (scope: { projectRoot?: string | null; laneId?: string | null }) => Promise<string>,
): Promise<AppleScaffoldStarterResult> {
  // A wire value: check its type before reading it.
  const requestedTemplate = typeof args?.template === "string" ? args.template.trim().toLowerCase() : null;
  const template = AGENT_STARTERS.find((name) => name === requestedTemplate);
  if (!template) {
    throw markExpected(new Error(`Unknown starter ${JSON.stringify(args?.template ?? null)}. Use expo or swiftui.`), "user");
  }
  const requested = typeof args.targetDir === "string" ? args.targetDir.trim() : "";
  for (const [field, value] of [["name", args.name], ["bundleIdPrefix", args.bundleIdPrefix]] as const) {
    if (value != null && typeof value !== "string") throw markExpected(new Error(`${field} must be text.`), "user");
  }
  if (!requested) throw markExpected(new Error("A folder to write the starter into is required."), "user");
  const targetDir = path.isAbsolute(requested)
    ? path.resolve(requested)
    : path.resolve(await resolveRoot({ projectRoot: args.projectRoot, laneId: args.laneId }), requested);
  const startedAt = performance.now();
  const result = await scaffoldProjectTemplate({
    targetDir,
    template,
    projectName: args.name?.trim() || path.basename(targetDir),
    ...(args.bundleIdPrefix?.trim() ? { bundleIdPrefix: args.bundleIdPrefix.trim() } : {}),
  });
  return {
    template: result.template,
    targetDir: result.targetDir,
    displayName: result.names.displayName,
    bundleIdentifier: result.names.bundleIdentifier,
    written: result.written,
    skipped: result.skipped,
    elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
  };
}
