import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { validateAreaMap } from "./docs-areas.mjs";

const execFileAsync = promisify(execFile);

const repoRoot = process.cwd();
const ignoredTopLevel = new Set([
  ".git",
  ".github",
  ".ade",
  "apps",
  "node_modules",
  "plans",
  "dist",
]);

/**
 * Doc identifiers (the values in `docFiles`, every `routeSet` entry, and every
 * link target) live in a URL-ish namespace that is always forward-slash
 * separated, on every host OS. Filesystem access keeps native paths.
 *
 * `toRouteId` is the single boundary where a native path becomes an identifier;
 * call it there and nowhere else, so the rest of the script can compare route
 * ids against link targets without caring about `path.sep`. On POSIX this is
 * the identity function, because a backslash is a legal filename character
 * there and must not be rewritten.
 *
 * `sep` is injectable so the Windows behaviour stays testable on a POSIX CI box.
 */
export function toRouteId(nativeRelativePath, sep = path.sep) {
  if (sep === "/") return nativeRelativePath;
  return nativeRelativePath.split(sep).join("/");
}

/** `routeId` is a repo-relative, forward-slash id produced by `toRouteId`. */
export function isDocFile(routeId) {
  return (
    routeId === "README.md" ||
    routeId === "AGENTS.md" ||
    routeId.endsWith(".mdx") ||
    (routeId.startsWith("docs/") && routeId.endsWith(".md"))
  );
}

/** Maps an `.mdx` route id onto the absolute docs route it publishes. */
export function docRouteForFile(routeId) {
  const withoutExtension = routeId.replace(/\.mdx$/, "");
  if (withoutExtension === "index") return "/";
  if (withoutExtension.endsWith("/index")) {
    return `/${withoutExtension.slice(0, -"/index".length)}`;
  }
  return `/${withoutExtension}`;
}

async function walkDocs(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const nested = await Promise.all(
    entries.map(async (entry) => {
      if (entry.name.startsWith(".")) {
        if (entry.name !== ".well-known") return [];
      }

      const fullPath = path.join(dir, entry.name);
      const routeId = toRouteId(path.relative(repoRoot, fullPath));

      if (entry.isDirectory()) {
        if (dir === repoRoot && ignoredTopLevel.has(entry.name)) return [];
        return walkDocs(fullPath);
      }

      return isDocFile(routeId) ? [routeId] : [];
    }),
  );
  return nested.flat();
}

const docsStaticPrefixPattern = /^\/docs\/(?:media|assets|logo)\//;

export function normalizeTarget(rawTarget, fromFile) {
  const stripped = rawTarget.split("#")[0]?.split("?")[0] ?? "";
  if (stripped === "…" || stripped === "...") return null;
  // A target with a URL scheme is not a repo route: http(s), mailto, tel, and
  // ADE's own `ade-proof:` citation scheme all point somewhere this validator
  // cannot check. Only scheme-less targets are resolved as relative paths.
  if (!stripped || /^[a-z][a-z0-9+.-]*:/i.test(stripped)) {
    return null;
  }

  if (stripped.startsWith("/")) {
    // The docs are served under daex.dev/docs, so a static file in the
    // repo's media/, assets/ or logo/ folder is also reachable as
    // /docs/<folder>/... (the form component image props need).
    const absolute = docsStaticPrefixPattern.test(stripped) ? stripped.slice("/docs".length) : stripped;
    return { absolute, source: rawTarget, fromFile };
  }

  // `fromFile` is already a forward-slash route id, so posix path maths applies
  // unchanged on every OS.
  const fromDir = path.posix.dirname(fromFile);
  const resolved = path.posix.normalize(path.posix.join(fromDir === "." ? "" : fromDir, stripped));
  return { absolute: `/${resolved}`, source: rawTarget, fromFile };
}

function targetExists(target, routeSet, existsCache = null) {
  const clean = target.absolute;

  if (routeSet.has(clean)) {
    return Promise.resolve(true);
  }

  if (existsCache?.has(clean)) {
    return existsCache.get(clean);
  }

  // Cross back out of the route namespace: split on "/" and rejoin natively
  // rather than handing a forward-slash string to the filesystem.
  const repoPath = path.join(repoRoot, ...clean.slice(1).split("/").filter(Boolean));
  const pending = fs.access(repoPath).then(() => true).catch(() => false);
  existsCache?.set(clean, pending);
  return pending;
}

function collectConfigTargets(config) {
  const targets = [];

  for (const tab of config.navigation?.tabs ?? []) {
    for (const group of tab.groups ?? []) {
      for (const page of group.pages ?? []) {
        targets.push({ absolute: `/${page}`, source: page, fromFile: "docs.json" });
      }
    }
  }

  const hrefContainers = [
    ...(config.navigation?.global?.anchors ?? []),
    ...(config.footer?.links ?? []).flatMap((section) => section.items ?? []),
    config.navbar?.primary ?? {},
    ...(config.navbar?.links ?? []),
  ];

  for (const item of hrefContainers) {
    if (typeof item?.href === "string" && !item.href.startsWith("http")) {
      targets.push({ absolute: item.href.startsWith("/") ? item.href : `/${item.href}`, source: item.href, fromFile: "docs.json" });
    }
  }

  for (const logoPath of [config.favicon, config.logo?.light, config.logo?.dark]) {
    if (typeof logoPath === "string" && logoPath.startsWith("/")) {
      targets.push({ absolute: logoPath, source: logoPath, fromFile: "docs.json" });
    }
  }

  return targets;
}

const inlineHrefPattern = /\b(?:href|src)=["']([^"']+)["']/g;
const markdownLinkPattern = /!?\[[^\]]*\]\(([^)]+)\)/g;
// Mintlify rewrites `<img src>` and markdown images to its CDN, but passes a
// component's image prop (`<Card img="...">`) to the browser untouched. A
// root path there resolves against daex.dev, not the /docs mount, and 404s.
const componentImagePattern = /<[A-Z][A-Za-z]*\b[^>]*?\b(?:img|image)=["']([^"']+)["']/g;
const leakedAgentMarkupPattern = /<\/(?:invoke|content)>|<parameter\b|antml:/g;

function lineNumberForIndex(content, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

async function readDocContents(docFiles, concurrency = 32) {
  const contents = new Map();
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, docFiles.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < docFiles.length) {
        const file = docFiles[nextIndex];
        nextIndex += 1;
        const text = await fs.readFile(path.join(repoRoot, ...file.split("/")), "utf8");
        contents.set(file, text);
      }
    }),
  );
  return contents;
}

async function validateLinks({ docFiles, docContents, routeSet, docsConfig, existsCache, errors }) {
  const configTargets = collectConfigTargets(docsConfig);
  const configResults = await Promise.all(
    configTargets.map((target) => targetExists(target, routeSet, existsCache)),
  );
  for (let i = 0; i < configTargets.length; i += 1) {
    if (!configResults[i]) {
      errors.push(`${configTargets[i].fromFile}: missing target ${configTargets[i].source}`);
    }
  }

  for (const file of docFiles) {
    const content = docContents.get(file);
    const seenTargets = new Set();

    if (file.endsWith(".mdx")) {
      leakedAgentMarkupPattern.lastIndex = 0;
      let artifactMatch;
      while ((artifactMatch = leakedAgentMarkupPattern.exec(content)) !== null) {
        errors.push(`${file}:${lineNumberForIndex(content, artifactMatch.index)}: remove leaked agent tool-call markup ${artifactMatch[0]}`);
      }
    }

    if (file.endsWith(".mdx")) {
      componentImagePattern.lastIndex = 0;
      let imageMatch;
      while ((imageMatch = componentImagePattern.exec(content)) !== null) {
        const rawTarget = imageMatch[1]?.trim() ?? "";
        if (!rawTarget.startsWith("/") || docsStaticPrefixPattern.test(rawTarget)) continue;
        errors.push(`${file}:${lineNumberForIndex(content, imageMatch.index)}: component image ${rawTarget} 404s under the /docs mount; write /docs${rawTarget}`);
      }
    }

    const targetsToCheck = [];
    for (const pattern of [inlineHrefPattern, markdownLinkPattern, componentImagePattern]) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(content)) !== null) {
        const rawTarget = match[1]?.trim();
        const normalized = normalizeTarget(rawTarget, file);
        if (!normalized) continue;
        const dedupeKey = `${file}:${normalized.absolute}`;
        if (seenTargets.has(dedupeKey)) continue;
        seenTargets.add(dedupeKey);
        targetsToCheck.push({ rawTarget, normalized });
      }
    }
    const targetResults = await Promise.all(
      targetsToCheck.map(({ normalized }) => targetExists(normalized, routeSet, existsCache)),
    );
    for (let i = 0; i < targetsToCheck.length; i += 1) {
      if (!targetResults[i]) {
        errors.push(`${file}: missing target ${targetsToCheck[i].rawTarget}`);
      }
    }
  }
}

function parseSemverTag(tag) {
  const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag.trim());
  if (!match) return null;
  return {
    raw: tag.trim(),
    version: `${match[1]}.${match[2]}.${match[3]}`,
    parts: match.slice(1).map(Number),
  };
}

function compareSemver(a, b) {
  for (let index = 0; index < 3; index += 1) {
    const diff = a.parts[index] - b.parts[index];
    if (diff !== 0) return diff;
  }
  return 0;
}

async function semverGitTags() {
  let output;
  try {
    ({ stdout: output } = await execFileAsync("git", ["tag", "--list", "v[0-9]*.[0-9]*.[0-9]*"], {
      cwd: repoRoot,
      encoding: "utf8",
      windowsHide: true,
    }));
  } catch {
    return null;
  }
  return output
    .split(/\r?\n/)
    .map(parseSemverTag)
    .filter(Boolean)
    .sort(compareSemver);
}

async function validateReleaseDocs({ routeSet, docContents, existsCache, gitTags, errors }) {
  if (gitTags === null) {
    errors.push("CHANGELOG.md: failed to read git tags; ensure git is installed and this is a git checkout");
    return;
  }

  const latestTag = gitTags.at(-1) ?? null;
  if (!latestTag) {
    const message = "CHANGELOG.md: no vX.Y.Z git tags found; fetch tags before validating release docs";
    if (isCiEnv(process.env)) {
      errors.push(message);
    } else {
      console.warn(`Documentation validation warning: ${message}`);
    }
    return;
  }

  const changelog = await fs.readFile(path.join(repoRoot, "CHANGELOG.md"), "utf8");
  const topVersion = changelog.match(/^## \[(\d+\.\d+\.\d+)\]/m)?.[1];
  let docsLatestTag = latestTag;
  if (!topVersion) {
    errors.push("CHANGELOG.md: missing a released ## [x.y.z] heading after Unreleased");
  } else if (topVersion !== latestTag.version) {
    const topTag = parseSemverTag(`v${topVersion}`);
    if (!topTag || compareSemver(topTag, latestTag) <= 0) {
      errors.push(`CHANGELOG.md: top release ${topVersion} does not match latest git tag ${latestTag.raw}`);
    } else {
      docsLatestTag = topTag;
    }
  }

  const linkRefs = new Set([...changelog.matchAll(/^\[([^\]]+)\]:\s+\S+/gm)].map((match) => match[1]));
  const releaseHeadings = new Set();
  for (const match of changelog.matchAll(/^## \[([^\]]+)\]/gm)) {
    const heading = match[1];
    releaseHeadings.add(heading);
    if (!linkRefs.has(heading)) {
      errors.push(`CHANGELOG.md: missing link reference for [${heading}]`);
    }
  }
  for (const tag of gitTags) {
    if (!releaseHeadings.has(tag.version)) {
      errors.push(`CHANGELOG.md: missing release heading for git tag ${tag.raw}`);
    }
  }

  if (!(await targetExists({ absolute: `/changelog/${docsLatestTag.raw}`, source: docsLatestTag.raw, fromFile: "CHANGELOG.md" }, routeSet, existsCache))) {
    errors.push(`changelog/${docsLatestTag.raw}.mdx: missing docs page for latest release ${docsLatestTag.raw}`);
  }

  let changelogIndex = docContents.get("changelog/index.mdx");
  if (changelogIndex === undefined) {
    try {
      changelogIndex = await fs.readFile(path.join(repoRoot, "changelog", "index.mdx"), "utf8");
    } catch {
      errors.push("changelog/index.mdx: file is missing; create it with a latest-release Card");
      return;
    }
  }
  if (!changelogIndex.includes(`/changelog/${docsLatestTag.raw}`)) {
    errors.push(`changelog/index.mdx: latest release card must link to /changelog/${docsLatestTag.raw}`);
  }
  if (!changelogIndex.includes(docsLatestTag.raw)) {
    errors.push(`changelog/index.mdx: latest release copy must mention ${docsLatestTag.raw}`);
  }

  let readme = docContents.get("README.md");
  if (readme === undefined) {
    try {
      readme = await fs.readFile(path.join(repoRoot, "README.md"), "utf8");
    } catch {
      errors.push("README.md: file is missing; add it before validating release docs");
      return;
    }
  }

  const stableChangelogUrl = "https://daex.dev/docs/changelog";
  const stableChangelogUrlPattern = /https:\/\/(?:www\.)?daex\.dev\/docs\/changelog\/?(?=$|[\s)"'#?])/;
  if (!stableChangelogUrlPattern.test(readme)) {
    errors.push(`README.md: missing stable changelog link ${stableChangelogUrl}`);
  }
  if (/https:\/\/(?:www\.)?(?:daex|ade-app)\.dev\/docs\/changelog\/v\d+\.\d+\.\d+(?=$|[/?#)"'\s])/.test(readme)) {
    errors.push("README.md: changelog links must use /docs/changelog, not a version-pinned release page");
  }
}

async function validateChangelogArchives({ docFiles, docContents, errors }) {
  const versionPages = docFiles
    .filter((file) => /^changelog\/v\d+\.\d+\.\d+\.mdx$/.test(file))
    .map((file) => file.replace(/\.mdx$/, ""));
  const monthPages = docFiles.filter((file) => /^changelog\/\d{4}-\d{2}\.mdx$/.test(file));
  const seen = new Map();

  for (const monthPage of monthPages) {
    const content = docContents.get(monthPage) ?? (await fs.readFile(path.join(repoRoot, monthPage), "utf8"));
    for (const match of content.matchAll(/\]\(\/(changelog\/v\d+\.\d+\.\d+)\)/g)) {
      const version = match[1];
      if (seen.has(version)) {
        errors.push(`${monthPage}: ${version} is also listed in ${seen.get(version)}`);
      } else {
        seen.set(version, monthPage);
      }
    }
  }

  for (const versionPage of versionPages) {
    if (!seen.has(versionPage)) {
      errors.push(`${versionPage}: not listed in any changelog/<YYYY-MM>.mdx archive page`);
    }
  }
  for (const version of seen.keys()) {
    if (!versionPages.includes(version)) {
      errors.push(`${seen.get(version)}: links a missing release page ${version}`);
    }
  }
}

/**
 * Paths whose changes can affect `scripts/generate-sdk-reference.mjs --check`.
 * Includes `sdk/` (where `sdk/api.mdx` and `sdk/types.mdx` live), `docs/sdk/`,
 * the generator/validator scripts, and `apps/desktop/package*.json` (where
 * TypeScript is installed and pinned, since a TS bump can change printed types).
 */
export const SDK_REFERENCE_INPUT_PATHS = [
  "packages/sdk",
  "sdk",
  "docs/sdk",
  "scripts/generate-sdk-reference.mjs",
  "scripts/validate-docs.mjs",
  "apps/desktop/package.json",
  "apps/desktop/package-lock.json",
];

function isCiEnv(env = process.env) {
  const raw = env?.CI;
  if (raw == null) return false;
  const normalized = String(raw).trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false";
}

/**
 * Decides whether `validate-docs.mjs` must spawn `generate-sdk-reference.mjs --check`.
 * In CI, `.github/workflows/ci.yml`'s `lint-desktop` job enforces
 * `generate-sdk-reference.mjs --check` unconditionally (with TypeScript
 * installed), while the `docs` job intentionally runs without `node_modules`
 * and skips when TypeScript is absent. Locally, this always runs when `CI` is
 * truthy (excluding `"0"`, `"false"`, and empty), when `--full` is passed, if
 * a generated output page is missing, if git status/diff fails, or if any
 * watched input path changed relative to `origin/main` (committed or
 * uncommitted).
 */
export async function shouldRunSdkReferenceCheck({
  root = repoRoot,
  env = process.env,
  argv = process.argv,
  baseRef = "origin/main",
} = {}) {
  if (isCiEnv(env)) return { run: true, reason: "ci" };
  if (argv.includes("--full")) return { run: true, reason: "full" };

  try {
    await Promise.all([
      fs.access(path.join(root, "sdk/api.mdx")),
      fs.access(path.join(root, "sdk/types.mdx")),
    ]);
  } catch {
    return { run: true, reason: "missing-output" };
  }

  try {
    const [committed, workingTree] = await Promise.all([
      execFileAsync(
        "git",
        ["diff", "--name-only", "-z", `${baseRef}...HEAD`, "--", ...SDK_REFERENCE_INPUT_PATHS],
        { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      ),
      execFileAsync(
        "git",
        ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...SDK_REFERENCE_INPUT_PATHS],
        { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      ),
    ]);
    if (committed.stdout.length > 0 || workingTree.stdout.length > 0) {
      return { run: true, reason: "changed" };
    }
    return { run: false, reason: "unchanged" };
  } catch {
    return { run: true, reason: "git-error" };
  }
}

async function validateSdkGenerated({ errors, sdkCheckDecision }) {
  try {
    await fs.access(path.join(repoRoot, "apps/desktop/node_modules/typescript/package.json"));
  } catch {
    console.warn("Documentation validation warning: TypeScript is not installed; skipped the generated SDK reference check.");
    return;
  }
  const decision = sdkCheckDecision ?? (await shouldRunSdkReferenceCheck());
  if (!decision.run) {
    console.log("SDK reference check skipped locally (unchanged); pass --full to force.");
    return;
  }
  try {
    execFileSync(process.execPath, ["scripts/generate-sdk-reference.mjs", "--check"], {
      cwd: repoRoot,
      stdio: "pipe",
    });
  } catch (error) {
    const detail = error.stdout?.toString().trim() || error.stderr?.toString().trim() || "generated pages are stale";
    errors.push(`scripts/generate-sdk-reference.mjs: ${detail}`);
  }
}

async function main() {
  const [docFiles, docsConfigRaw, gitTags, sdkCheckDecision] = await Promise.all([
    walkDocs(repoRoot),
    fs.readFile(path.join(repoRoot, "docs.json"), "utf8"),
    semverGitTags(),
    shouldRunSdkReferenceCheck(),
  ]);

  const routeSet = new Set(docFiles.filter((file) => file.endsWith(".mdx")).map(docRouteForFile));
  const docsConfig = JSON.parse(docsConfigRaw);
  const docContents = await readDocContents(docFiles);
  const existsCache = new Map();
  const errors = [];

  await validateLinks({ docFiles, docContents, routeSet, docsConfig, existsCache, errors });
  await validateReleaseDocs({ routeSet, docContents, existsCache, gitTags, errors });
  await validateChangelogArchives({ docFiles, docContents, errors });
  await validateSdkGenerated({ errors, sdkCheckDecision });
  errors.push(
    ...validateAreaMap({
      root: repoRoot,
      routeIds: docFiles.filter((file) => file.endsWith(".mdx")).map((file) => file.replace(/\.mdx$/, ""))
    })
  );

  if (errors.length > 0) {
    console.error("Documentation validation failed:");
    for (const error of errors) {
      console.error(`- ${error}`);
    }
    process.exit(1);
  }

  console.log(`Documentation validation passed for ${docFiles.length} files.`);
}

const isDirectRun = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirectRun) {
  await main();
}
