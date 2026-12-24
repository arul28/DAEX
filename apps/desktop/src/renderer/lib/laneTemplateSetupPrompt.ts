import type { LaneDependencyFolderStatus } from "../../shared/types";
import { BRAND } from "../../shared/brand";

const MAX_LISTED_LOCKFILES = 12;

/**
 * The prompt the "Set up a lane template" banner and the Settings button put in
 * a new chat in the primary lane. It is written into the composer and never
 * sent: the user picks a model and presses Send.
 */
export function buildLaneTemplateSetupPrompt(args: {
  projectName: string | null;
  /** The machine the chat runs on (its main checkout is where templates are saved). */
  machineName: string;
  folders: Array<Pick<LaneDependencyFolderStatus, "lockfile" | "manager">>;
  templateNames: string[];
  /** The template that already runs for new lanes there, if any. */
  defaultTemplateName?: string | null;
}): string {
  const project = args.projectName?.trim() || "this project";
  const listed = args.folders.slice(0, MAX_LISTED_LOCKFILES).map((folder) => `- ${folder.lockfile} (${folder.manager})`);
  if (args.folders.length > MAX_LISTED_LOCKFILES) {
    listed.push(`- and ${args.folders.length - MAX_LISTED_LOCKFILES} more (run \`${BRAND.CLI} lanes deps --text\`)`);
  }
  const existing = !args.templateNames.length
    ? "This project has no lane templates yet."
    : args.defaultTemplateName
      ? `This project has these templates: ${args.templateNames.join(", ")}. "${args.defaultTemplateName}" runs for new lanes; read it before you write a new one.`
      : `This project already has these templates, but none runs for new lanes: ${args.templateNames.join(", ")}.`;

  return [
    `Set up a lane template for ${project}, so every new lane is ready to work in and uses little disk.`,
    "",
    "## What you need to know",
    `- A lane is a git worktree of this repo in its own folder. New lanes are plain worktrees: ${BRAND.NAME} does not copy, link or install any packages into them.`,
    "- A lane template says what happens when a lane is created. It can copy env files, install packages, copy paths from the main checkout, and run a setup script. With `injectPrimaryPath: true`, the setup script gets `$PRIMARY_WORKTREE_PATH` (the main checkout). The main checkout is often on another branch, or pulled without a fresh install, so its `node_modules` can be stale: never copy or clone packages from it without checking they match the lane's lockfile.",
    "- Setup runs step by step, never in parallel unless you say so. `setupScript.steps` splits it into steps: `{ id, label, commands (or unixCommands / macosCommands / linuxCommands / windowsCommands), phase, group, timeoutMs }`. When `steps` is set it replaces the flat command lists.",
    "- `phase: \"blocking\"` (the default) steps run before the agent starts. `phase: \"background\"` steps run after them while the agent already reads and edits code, so put slow work the agent does not need at once there (a second package install, a build cache warm-up, a codegen). Agents check or wait with `" + BRAND.CLI + " lanes setup status` / `" + BRAND.CLI + " lanes setup wait` before builds or tests.",
    "- Steps next to each other with the same `group` run at the same time (a few at once). Parallel package installs in separate folders are faster. Parallel big folder clones are not: on macOS APFS `clonefile` (`cp -c`) holds the volume's lock, so many clones at once measured slower than one after another.",
    "- The default template runs for every new lane of this project. Templates and the default follow my account: every machine where I use this repository gets the same ones. They stay on one machine only when I am signed out or the project has no Git remote.",
    `- This chat runs in the main checkout on ${args.machineName}. A template you save here also runs on my other machines, so it must work there too.`,
    `- Read \`${BRAND.CLI} help lanes\` and the daex-lanes-git skill for the template commands (\`${BRAND.CLI} lanes templates …\`, \`${BRAND.CLI} lanes deps\`).`,
    "",
    `## What ${BRAND.NAME} found in the main checkout`,
    ...(listed.length ? listed : ["- No lockfiles. Read the repo to see how it gets its packages."]),
    existing,
    "",
    "## Before you write the template",
    `1. Ask me which machines I use for this project. List my machines with \`${BRAND.CLI} machines list\`. Where they differ, use the per-OS command lists of a step (\`macosCommands\`, \`linuxCommands\`, \`windowsCommands\`) in one template. Make a second template only for a machine that needs other steps.`,
    "2. Suggest, but do not do: research current package managers and build tools online. If a different one, or a different setting, would make installs, builds or CI clearly faster or smaller for this repo, tell me what it is, what it would save, and what it would cost to switch. Do not switch it yourself.",
    "",
    "## The template",
    "- Read the repo's layout first: every lockfile and package folder, workspaces or monorepos, native modules, build output, and any docs that say how to install.",
    "- Workspaces: read the root `package.json` `workspaces` (npm, Yarn) or `pnpm-workspace.yaml`. One install at the root covers every workspace package. Never run `npm ci` inside a workspace child folder that has no lockfile of its own: npm then treats the root as the project, wipes the root `node_modules` each time and drops hoisted packages. Only folders with their own lockfile get their own install step.",
    "- To skip work that is already done (a cache or a copied folder), key it on the lockfile's content hash (for example `shasum -a 256 package-lock.json` saved next to the cache), never on file times (`-nt`) against the main checkout, which can be stale.",
    "- Pick the method that saves the most disk and time and is still safe on each machine. Keep what the project's package manager already does well; for example, pnpm already shares files from its store, so a plain `pnpm install` is often the best step.",
    "- Do not change the project's package manager, its settings, or its lockfiles.",
    "- Never make a lane share a writable package folder with the main checkout without telling me the risk: an install in the lane then changes the main checkout too.",
    "- Each install or setup command may run up to 20 minutes.",
    "- Setup commands run on the lane's own machine in a plain shell (`/bin/sh -c` on macOS and Linux, `cmd.exe` on Windows) with that machine's login-shell PATH. Aliases, shell functions and anything set only in an interactive shell are not there. Each machine can have its own Node, Python or package manager in its own place, so check what each machine resolves (`command -v npm`, `node -v`) before you rely on a tool or a version.",
    "",
    "## Check it before you call it done",
    "1. Save the template and set it as the default.",
    `2. On every machine I named, create a test lane with it (\`${BRAND.CLI} lanes create --name template-test --template <id>\`, plus \`--machine "<name>"\` for another machine), and wait for setup to finish, background steps too (\`${BRAND.CLI} lanes setup wait --lane <lane>\`). A template that works on this machine can fail on another one: a different OS, shell, or tool location. Do the checks below on each machine.`,
    "3. Check that each package folder in the test lane is the lane's own folder, not a link, unless I asked for links.",
    "4. Run one quick check in the test lane (a typecheck, one test, or a build step).",
    "5. Check that the main checkout's package folders did not change.",
    "6. Measure the real disk the test lane uses with the free space before and after (`df`). `du` and Finder count space-saving clones at full size.",
    `7. Delete each test lane (\`${BRAND.CLI} lanes delete <lane> --force\`, with \`--machine\` for another machine) and tell me what the template does, and for each machine how long setup took and how much disk a lane uses.`,
  ].join("\n");
}
