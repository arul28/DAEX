import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installedMarketplaceSkillRoots, marketplaceInstallRoot } from "../marketplace/marketplaceInstall";

import { parseYaml } from "../../../../desktop/src/main/services/shared/lazyPackages";
import { isPathEscapeError, readFileWithinRootSecure } from "../../../../desktop/src/main/services/shared/utils";
import {
  createLayerStore,
  resolveLayersRootDir,
  brainBootLayerRuntime,
  resolveLayerRuntime,
  type VerifiedLayerReader,
} from "../../../../desktop/src/main/services/shared/layers";
import { ADE_DIR_NAME_PATTERN } from "../../../../desktop/src/shared/adeDirNames";
import { resolveMachineAdeDir } from "../projects/machineLayout";

import {
  adeAccessWithheldAgentSkills,
  adeWithheldAgentSkills,
  canonicalBundledAgentSkillName,
  getAgentSkillRootsWithSource,
  type AgentSkillRootSource,
} from "../../../../desktop/src/shared/agentSkillRoots";

export type AgentSkillEntry = {
  name: string;
  description: string;
  path: string;
  source: AgentSkillRootSource;
};

type ParsedSkillFile = {
  name: string | null;
  description: string;
  body: string;
};

type CatalogSkill = {
  entry: AgentSkillEntry;
  /** SKILL.md without its frontmatter. */
  body: string;
  /** The whole SKILL.md, frontmatter included. */
  content: string;
};

type MemoizedCatalog = {
  expiresAt: number;
  skills: CatalogSkill[];
};

const CATALOG_MEMO_TTL_MS = 5_000;
const CATALOG_MEMO_MAX_ENTRIES = 32;
const catalogMemo = new Map<string, MemoizedCatalog>();

function parseSkillFile(content: string, fallbackName: string): ParsedSkillFile {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (!match) {
    return { name: fallbackName, description: "", body: content };
  }
  const [, frontmatter, body] = match;
  let name: string | null = null;
  let description = "";
  try {
    const data = parseYaml(frontmatter) as Record<string, unknown> | null;
    if (data && typeof data === "object") {
      if (typeof data.name === "string") name = data.name.trim();
      if (typeof data.description === "string") description = data.description.trim();
    }
  } catch {
    // Fall through to a minimal line-based parse below.
  }
  if (name == null && !description) {
    for (const line of frontmatter.split(/\r?\n/)) {
      const kv = /^(\w[\w-]*):\s*(.*)$/.exec(line);
      if (!kv) continue;
      const key = kv[1].toLowerCase();
      const value = kv[2].trim().replace(/^["']|["']$/g, "");
      if (key === "name" && !name) name = value;
      if (key === "description" && !description) description = value;
    }
  }
  return { name: name ?? fallbackName, description, body: body.replace(/^\r?\n/, "") };
}

function normalizedSkillName(value: string): string {
  return value.trim().replace(/^\/+/, "").trim().toLowerCase();
}

function canonicalRootKey(root: string): string {
  const canonical = fs.realpathSync.native(root);
  return process.platform === "win32"
    ? path.normalize(canonical).toLowerCase()
    : path.normalize(canonical);
}

function skillDirectoryExists(root: string, dirent: fs.Dirent): boolean {
  if (dirent.isDirectory()) return true;
  if (!dirent.isSymbolicLink()) return false;
  try {
    return fs.statSync(path.join(root, dirent.name)).isDirectory();
  } catch {
    return false;
  }
}

/** Called for a skill folder or file that exists but could not be read. */
export type SkillCatalogErrorHandler = (filePath: string, error: unknown) => void;

/** A path that is simply not there; anything else is worth reporting. */
function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function realpathOrNull(target: string): string | null {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return null;
  }
}

declare const __ADE_VERSION__: string | undefined;

function isInside(root: string, target: string): boolean {
  const normRoot = process.platform === "win32" || process.platform === "darwin" ? root.toLowerCase() : root;
  const normTarget = process.platform === "win32" || process.platform === "darwin" ? target.toLowerCase() : target;
  const relative = path.relative(normRoot, normTarget);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** DAEX's data folder, except its skills and the checkouts of lanes. */
const ADE_DATA = new RegExp(String.raw`(^|[\\/])${ADE_DIR_NAME_PATTERN}(-[a-z]+)?[\\/](?!(layers[\\/])?skills[\\/]|worktrees[\\/][^\\/]+[\\/])`, "i");

/**
 * The checkout whose written path holds this folder, or null. A link of a repo can
 * lead into another checkout, so the search goes down from the top and stops there.
 */
function checkoutHolding(folder: string): string | null {
  const home = realpathOrNull(os.homedir()) ?? os.homedir();
  const folders: string[] = [];
  for (let at = folder; at !== path.dirname(at); at = path.dirname(at)) folders.unshift(at);
  let checkout: string | null = null;
  for (const at of folders) {
    const real = realpathOrNull(at);
    if (!real || (checkout && !isInside(checkout, real))) break;
    // A checkout of the whole home folder holds the person's files.
    if (!isInside(real, home) && fs.existsSync(path.join(at, ".git"))) checkout = real;
  }
  return checkout;
}

/**
 * The real folder that every file of these skills must be in, or null for the
 * person's own folders, whose links can go anywhere. A project's skills can link
 * to other folders of its checkout (`.claude/skills/x -> ../../.agents/skills/x`,
 * also from a package of a monorepo). A checkout of the whole home folder does not
 * count, because it holds the person's files. DAEX's own skills stay in their folder,
 * which can be one of a checkout (`ADE_AGENT_SKILLS_DIRS`): then no link leads out of that.
 * The search for the checkout starts at `cwd` or above it: below it, a link of the
 * repo (`apps -> ../other/apps`) would name another checkout.
 */
function skillBoundary(skillsRoot: string, source: AgentSkillRootSource, cwd: string): string | null {
  if (source === "user") return null;
  if (source === "bundled") {
    const real = realpathOrNull(skillsRoot) ?? path.resolve(skillsRoot);
    const checkout = checkoutHolding(path.dirname(path.resolve(skillsRoot)));
    return checkout && !isInside(checkout, real) ? checkout : real;
  }
  const start = path.resolve(cwd);
  const lexical = isInside(start, path.resolve(skillsRoot)) ? start : path.dirname(path.dirname(path.resolve(skillsRoot)));
  const holder = realpathOrNull(lexical) ?? lexical;
  const home = realpathOrNull(os.homedir()) ?? os.homedir();
  for (let folder = holder; folder !== path.dirname(folder) && !isInside(folder, home); folder = path.dirname(folder)) {
    if (fs.existsSync(path.join(folder, ".git"))) return folder;
  }
  return holder;
}

/**
 * Whether a repo can use this file of a skill to show a file that is no skill: a
 * link of the repo leads out of the checkout, to a file that is no Markdown, or
 * into DAEX's data. A file in the checkout is judged by its path from there.
 * `boundary` is null for the person's own folders, which are never judged. The
 * `bundled` ones are, because they can be in a checkout too.
 */
function isPlantedLink(skillFile: string, skillsRoot: string, source: AgentSkillRootSource, boundary: string | null): boolean {
  const real = boundary === null ? null : realpathOrNull(skillFile);
  if (!real || !boundary) return false;
  if (!/\.md$/i.test(real) || !isInside(boundary, real)) return true;
  // DAEX keeps bundled skills in its data too (`~/.daex/agent-skills`): no link leads out of that folder.
  const above = source === "bundled" ? realpathOrNull(path.dirname(skillsRoot)) : null;
  if (above && isInside(path.join(above, path.basename(skillsRoot)), real)) return false;
  // With its own name, because `.daex/.claude/skills` makes the data folder the "checkout".
  const checkout = source === "project" ? boundary : realpathOrNull(path.dirname(path.dirname(skillsRoot)));
  return ADE_DATA.test(checkout && isInside(checkout, real) ? path.join(path.basename(checkout), path.relative(checkout, real)) : real);
}

function isPackagedSkillsCatalogRuntime(): boolean {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath === "string" && resourcesPath.trim()) {
    return (
      fs.existsSync(path.join(resourcesPath, "app.asar"))
      || fs.existsSync(path.join(resourcesPath, "app-arm64.asar"))
      || fs.existsSync(path.join(resourcesPath, "app-x64.asar"))
    );
  }
  if (typeof __dirname === "string" && path.basename(__dirname).toLowerCase() === "ade-cli") {
    const parent = path.dirname(__dirname);
    return (
      fs.existsSync(path.join(parent, "app.asar"))
      || fs.existsSync(path.join(parent, "app-arm64.asar"))
      || fs.existsSync(path.join(parent, "app-x64.asar"))
    );
  }
  return false;
}

function resolveSkillsLayersDir(env?: NodeJS.ProcessEnv): string | null {
  try {
    const adeHome = resolveMachineAdeDir(env ?? process.env);
    const dir = path.join(resolveLayersRootDir(adeHome), "skills");
    return realpathOrNull(dir) ?? path.resolve(dir);
  } catch {
    return null;
  }
}

function verifySkillsLayerIfManaged(
  candidateRoot: string,
  env?: NodeJS.ProcessEnv,
): { managed: false } | { managed: true; reader: VerifiedLayerReader | null } {
  const effectiveEnv = env ?? process.env;
  const adeHome = resolveMachineAdeDir(effectiveEnv);
  const lexicalSkillsLayersDir = path.resolve(path.join(resolveLayersRootDir(adeHome), "skills"));
  const lexicalCandidate = path.resolve(candidateRoot);
  const skillsLayersDir = resolveSkillsLayersDir(effectiveEnv);
  const realRoot = realpathOrNull(candidateRoot);

  // Classify lexical managed locations BEFORE resolving symlinks so a symlink
  // planted at `<adeHome>/layers/skills/<id>` pointing outside cannot escape
  // into the unmanaged filesystem reader.
  const isLexicallyManaged = isInside(lexicalSkillsLayersDir, lexicalCandidate)
    && canonicalRootKey(lexicalCandidate) !== canonicalRootKey(lexicalSkillsLayersDir);
  const isCanonicallyManaged = Boolean(
    skillsLayersDir
    && realRoot
    && isInside(skillsLayersDir, realRoot)
    && canonicalRootKey(realRoot) !== canonicalRootKey(skillsLayersDir),
  );
  if (!isLexicallyManaged && !isCanonicallyManaged) {
    return { managed: false };
  }
  if (!skillsLayersDir || !realRoot || !isCanonicallyManaged) {
    return { managed: true, reader: null };
  }
  const shellVersion = typeof __ADE_VERSION__ === "string" && __ADE_VERSION__.trim()
    ? __ADE_VERSION__.trim()
    : (effectiveEnv.ADE_APP_VERSION?.trim() || "0.0.0");
  const packagedRuntime = isPackagedSkillsCatalogRuntime();
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const layerRuntime = brainBootLayerRuntime() ?? resolveLayerRuntime({
    isPackaged: packagedRuntime,
    env: effectiveEnv,
    shellVersion,
    resourcesDir: !packagedRuntime
      ? null
      : typeof resourcesPath === "string" && resourcesPath.trim()
        ? resourcesPath
        : path.dirname(__dirname),
  });
  const store = createLayerStore({
    layersRootDir: resolveLayersRootDir(adeHome),
    component: "skills",
  });
  const resolved = store.resolveActive({
    keySet: layerRuntime.keySet,
    runtimeEnv: layerRuntime.runtimeEnv,
    verifyAllFiles: true,
    rejectUndeclaredFiles: true,
  });
  if (resolved.kind !== "layer" || canonicalRootKey(resolved.dir) !== canonicalRootKey(realRoot)) {
    return { managed: true, reader: null };
  }
  return { managed: true, reader: resolved.reader };
}

function buildCatalog(
  cwd: string,
  includeUser: boolean,
  env?: NodeJS.ProcessEnv,
  onError?: SkillCatalogErrorHandler,
): CatalogSkill[] {
  const allRoots = getAgentSkillRootsWithSource({
    cwd,
    env,
    includeDeepSourceFallbacks: true,
  });
  const marketplaceRoot = marketplaceInstallRoot(env);
  if (includeUser) {
    try {
      const installed = installedMarketplaceSkillRoots(marketplaceRoot, cwd);
      const bundledIndex = allRoots.findIndex((candidate) => candidate.source === "bundled");
      allRoots.splice(bundledIndex < 0 ? allRoots.length : bundledIndex, 0,
        ...installed.map((root) => ({ root, source: "user" as const })));
    } catch (error) {
      onError?.(marketplaceRoot, error);
    }
  }
  // Personal skills stay hidden even when a project folder links to them
  // (`.agents/skills -> ~/.agents/skills`): compare real paths, not names.
  const personalRoots = includeUser
    ? []
    : [marketplaceRoot, ...allRoots.filter((candidate) => candidate.source === "user").map((candidate) => candidate.root)]
      .map(realpathOrNull)
      .filter((root): root is string => root !== null);
  const isPersonal = (target: string): boolean => {
    if (personalRoots.length === 0) return false;
    const real = realpathOrNull(target);
    return real !== null && personalRoots.some((root) => isInside(root, real));
  };
  const roots = allRoots.filter((candidate) => includeUser || candidate.source !== "user");
  const seenRoots = new Set<string>();
  const byName = new Map<string, CatalogSkill>();
  const report = (filePath: string, error: unknown): void => {
    if (!isMissingPathError(error)) onError?.(filePath, error);
  };

  for (const candidate of roots) {
    let rootKey: string;
    let dirents: fs.Dirent[];
    const boundary = skillBoundary(candidate.root, candidate.source, cwd);
    try {
      if (!fs.statSync(candidate.root).isDirectory()) continue;
      if (isPersonal(candidate.root)) continue;
      // Not marked as seen: the person's own root can be the folder that this link leads to.
      if (boundary !== null && !isInside(boundary, fs.realpathSync.native(candidate.root))) continue;
      rootKey = canonicalRootKey(candidate.root);
      if (seenRoots.has(rootKey)) continue;
      seenRoots.add(rootKey);
      dirents = fs.readdirSync(candidate.root, { withFileTypes: true });
    } catch (error) {
      report(candidate.root, error);
      continue;
    }

    // If this root lives under `<adeHome>/layers/skills/`, enforce signed
    // manifest verification (rejecting undeclared/unsigned files and reading
    // every SKILL.md strictly through `VerifiedLayerReader` on every read).
    const managedLayer = verifySkillsLayerIfManaged(candidate.root, env);
    if (managedLayer.managed) {
      if (!managedLayer.reader) continue;
      for (const relPath of managedLayer.reader.listFiles()) {
        const parts = relPath.split("/");
        if (parts.length !== 2 || parts[1] !== "SKILL.md") continue;
        const folderName = parts[0]!;
        const skillPath = path.join(managedLayer.reader.dir, folderName, "SKILL.md");
        if (isPersonal(path.join(managedLayer.reader.dir, folderName))) continue;
        let content: string;
        try {
          content = managedLayer.reader.readFile(relPath).toString("utf8");
        } catch (error) {
          report(skillPath, error);
          continue;
        }
        const parsed = parseSkillFile(content, folderName);
        const name = parsed.name ?? folderName;
        const nameKey = normalizedSkillName(name);
        if (!nameKey || byName.has(nameKey)) continue;
        byName.set(nameKey, {
          entry: {
            name,
            description: parsed.description,
            path: skillPath,
            source: candidate.source,
          },
          body: parsed.body,
          content,
        });
      }
      continue;
    }

    for (const dirent of dirents) {
      if (!skillDirectoryExists(candidate.root, dirent)) continue;
      if (isPersonal(path.join(candidate.root, dirent.name))) continue;
      const skillPath = path.join(candidate.root, dirent.name, "SKILL.md");
      if (isPlantedLink(skillPath, candidate.root, candidate.source, boundary)) continue;
      let content: string;
      try {
        // The link can change after the look at it, so the read stays in the boundary too.
        content = boundary === null ? fs.readFileSync(skillPath, "utf8") : readFileWithinRootSecure(boundary, skillPath).toString("utf8");
      } catch (error) {
        if (!isPathEscapeError(error)) report(skillPath, error);
        continue;
      }
      const parsed = parseSkillFile(content, dirent.name);
      const name = parsed.name ?? dirent.name;
      const nameKey = normalizedSkillName(name);
      if (!nameKey || byName.has(nameKey)) continue;
      byName.set(nameKey, {
        entry: {
          name,
          description: parsed.description,
          path: skillPath,
          source: candidate.source,
        },
        body: parsed.body,
        content,
      });
    }
  }

  return [...byName.values()].sort((left, right) => left.entry.name.localeCompare(right.entry.name));
}

type CatalogOptions = {
  cwd: string;
  includeUser: boolean;
  env?: NodeJS.ProcessEnv;
  /** Told about skill folders or files that exist but could not be read. */
  onError?: SkillCatalogErrorHandler;
};

function catalogFor({ cwd, includeUser, env, onError }: CatalogOptions): CatalogSkill[] {
  const resolvedCwd = path.resolve(cwd);
  const cacheKey = `${resolvedCwd}\0${includeUser ? "user" : "no-user"}\0${marketplaceInstallRoot(env)}`;
  const now = Date.now();
  const cached = catalogMemo.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.skills;
  if (cached) catalogMemo.delete(cacheKey);

  for (const [key, value] of catalogMemo) {
    if (value.expiresAt <= now) catalogMemo.delete(key);
  }
  while (catalogMemo.size >= CATALOG_MEMO_MAX_ENTRIES) {
    const oldestKey = catalogMemo.keys().next().value;
    if (oldestKey === undefined) break;
    catalogMemo.delete(oldestKey);
  }

  const skills = buildCatalog(resolvedCwd, includeUser, env, onError);
  catalogMemo.set(cacheKey, { expiresAt: Date.now() + CATALOG_MEMO_TTL_MS, skills });
  return skills;
}

/** The catalog minus skills this account may not see (`adeWithheldAgentSkills`), however they got here. */
function visibleCatalogFor(options: CatalogOptions, withheldNames: readonly string[] = adeWithheldAgentSkills()): CatalogSkill[] {
  const withheld = new Set(withheldNames);
  return catalogFor(options).filter((skill) => !withheld.has(skill.entry.name));
}

export function listAgentSkills(options: CatalogOptions): AgentSkillEntry[] {
  return visibleCatalogFor(options).map(({ entry }) => ({ ...entry }));
}

export function readAgentSkill(
  name: string,
  options: CatalogOptions,
): { entry: AgentSkillEntry; body: string; content: string } | null {
  const nameKey = normalizedSkillName(name);
  if (!nameKey) return null;
  // Asked for by name: only the access rules hold a skill back, not this host's platform.
  const visible = visibleCatalogFor(options, adeAccessWithheldAgentSkills());
  // The exact name first, so a project skill that carries an old name still
  // wins; then the bundled skill an old or plugin-scoped name means
  // (`ade-browser`, `ade:ade-browser`, `daex:daex-browser` -> `daex-browser`).
  const aliasKey = canonicalBundledAgentSkillName(name);
  const skill = visible.find((candidate) => normalizedSkillName(candidate.entry.name) === nameKey)
    ?? (aliasKey !== nameKey
      ? visible.find((candidate) => normalizedSkillName(candidate.entry.name) === aliasKey)
      : undefined);
  if (!skill) return null;
  return { entry: { ...skill.entry }, body: skill.body, content: skill.content };
}

/**
 * One more Markdown file from a skill's own folder (its `references/` detail).
 * The path must stay inside the folder after symlinks are resolved, so a link
 * a repo plants in a skill cannot read files outside it.
 */
export function readAgentSkillFile(
  entry: AgentSkillEntry,
  file: string,
  cwd = process.cwd(),
): { relative: string; path: string; content: string } {
  const skillDir = path.dirname(entry.path);
  const lexical = path.relative(skillDir, path.resolve(skillDir, file));
  // Lexical first, so a `..` path is refused before anything touches the disk
  // (otherwise "missing" vs "outside" would reveal whether a file exists).
  const escapes = lexical === ".." || lexical.startsWith(`..${path.sep}`) || path.isAbsolute(lexical);
  if (!lexical || escapes || !lexical.toLowerCase().endsWith(".md")) {
    throw new AgentSkillFileError(`${file} is not a Markdown file inside the ${entry.name} skill.`);
  }
  try {
    const layerRootCandidate = path.dirname(skillDir);
    const managedLayer = verifySkillsLayerIfManaged(layerRootCandidate);
    if (managedLayer.managed) {
      if (!managedLayer.reader) {
        throw new AgentSkillFileError(`The ${entry.name} skill layer failed signature verification.`);
      }
      const relInLayer = `${path.basename(skillDir)}/${lexical.split(path.sep).join("/")}`;
      const content = managedLayer.reader.readFile(relInLayer).toString("utf8");
      return { relative: lexical, path: path.join(skillDir, lexical), content };
    }
    // The folder of a skill can be a link to the whole checkout.
    if (isPlantedLink(path.join(skillDir, lexical), layerRootCandidate, entry.source, skillBoundary(layerRootCandidate, entry.source, cwd))) {
      throw new AgentSkillFileError(`${file} is not a Markdown file inside the ${entry.name} skill.`);
    }
    const content = readFileWithinRootSecure(skillDir, lexical).toString("utf8");
    return { relative: lexical, path: path.join(skillDir, lexical), content };
  } catch (error) {
    if (error instanceof AgentSkillFileError) throw error;
    if (isPathEscapeError(error)) {
      throw new AgentSkillFileError(`${file} is not a Markdown file inside the ${entry.name} skill.`);
    }
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      throw new AgentSkillFileError(`The ${entry.name} skill has no file ${lexical}.`);
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new AgentSkillFileError(`Could not read ${lexical} in the ${entry.name} skill: ${reason}`);
  }
}

export class AgentSkillFileError extends Error {}

export function isRemoteMcpInvocation(env: NodeJS.ProcessEnv = process.env): boolean {
  return typeof env.ADE_REMOTE_MCP_CONNECTION_ID === "string"
    && env.ADE_REMOTE_MCP_CONNECTION_ID.trim().length > 0;
}
