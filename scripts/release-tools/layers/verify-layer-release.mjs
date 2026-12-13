#!/usr/bin/env node
// Checks the JS layer assets of a release. Exits non-zero and names every
// problem.
//
//   assets   --dir <layer assets dir> [--allow-unsigned]
//            layer-release.json is signed by a baked key; each archive matches
//            its sha256 and size and unpacks to its tarSha256; each layer.json
//            is signed, matches manifestSha256, and declares exactly the files
//            of its tar (desktop: code tar + media tar); every patch file present
//            matches its sha256.
//   packaged --dir <layer assets dir> --resources <app Resources dir>
//            The packaged app holds the exact layer bytes: each desktop file in
//            app.asar (or app.asar.unpacked) at dist/..., each brain file at its
//            Resources/ path, and app.asar's dist/shell-compat.json equals the
//            release's shell-compat.json.
import fs from "node:fs";
import path from "node:path";
import { isDirectExecution } from "../../beta/beta-lib.mjs";
import {
  brainPackagedPath,
  LAYER_PLATFORM,
  LAYER_PLATFORMS,
  LAYER_RELEASE_FILE,
  LAYER_RELEASE_SIGNATURE_FILE,
} from "./build-signed-layers.mjs";
import { SHELL_COMPAT_MATCH_FIELDS } from "./shell-compat.mjs";
import {
  openAsar,
  publicKeyForKeyId,
  readBakedSigningKeys,
  repoRoot,
  sha256Hex,
  unpackTar,
  verifySignature,
  zstdUnarchive,
} from "./layer-lib.mjs";

function assetName(url) {
  return decodeURIComponent(String(url).split("/").pop() ?? "");
}

/**
 * The applier's view (`appId`, `platform`, `components`, media `url/sha256/
 * size/tarSize`) must describe the same bytes as the contract records, and
 * carry exactly the components its `kind` names.
 */
function appliedViewProblems(release) {
  const problems = [];
  if (!release.appId) problems.push("layer-release.json has no appId");
  if (release.platform !== LAYER_PLATFORM) problems.push(`layer-release.json platform is ${release.platform}, not ${LAYER_PLATFORM}`);
  const expectedPlatforms = [...LAYER_PLATFORMS].sort().join(",");
  const actualPlatforms = Array.isArray(release.platforms)
    ? [...new Set(release.platforms.filter((entry) => typeof entry === "string"))].sort().join(",")
    : "";
  if (!Array.isArray(release.platforms) || release.platforms.length !== LAYER_PLATFORMS.length || actualPlatforms !== expectedPlatforms) {
    problems.push(`layer-release.json platforms is ${JSON.stringify(release.platforms)}, expected ${JSON.stringify(LAYER_PLATFORMS)}`);
  }
  if (release.kind === "brain_only") problems.push("layer-release.json kind brain_only is never valid with a media record");
  const expected = release.kind === "renderer_only" ? ["desktop"] : ["desktop", "brain"];
  const carried = Object.keys(release.components ?? {}).sort();
  if (carried.join(",") !== [...expected].sort().join(",")) problems.push(`components carry ${carried.join(", ") || "nothing"}, kind ${release.kind} needs ${expected.join(", ")}`);
  for (const component of carried) {
    const view = release.components[component];
    const info = release[component];
    if (!info || view.layerId !== info.id || view.tarSha256 !== info.tarSha256 || view.tarSize !== info.tarBytes
      || view.full?.url !== info.archiveUrl || view.full?.sha256 !== info.archiveSha256 || view.full?.size !== info.archiveBytes
      || (view.patches ?? []).length !== (info.patches ?? []).length) {
      problems.push(`components.${component} does not match the ${component} record`);
    }
  }
  const media = release.media;
  if (media && (media.url !== media.archiveUrl || media.sha256 !== media.archiveSha256 || media.size !== media.archiveBytes || !Number.isSafeInteger(media.tarSize))) {
    problems.push("media url/sha256/size/tarSize do not match its archive record");
  }
  return problems;
}

/** `{ problems, release, layers }`; `layers[c]` is `{ manifest, files: Map(path -> bytes) }`. */
export function verifyLayerAssets(dir, { allowUnsigned = false, root = repoRoot } = {}) {
  const problems = [];
  const keys = readBakedSigningKeys(root);
  const releasePath = path.join(dir, LAYER_RELEASE_FILE);
  if (!fs.existsSync(releasePath)) return { problems: [`${LAYER_RELEASE_FILE} is missing`], release: null, layers: {} };
  const releaseBytes = fs.readFileSync(releasePath);
  const release = JSON.parse(releaseBytes.toString("utf8"));
  const signed = fs.existsSync(path.join(dir, LAYER_RELEASE_SIGNATURE_FILE));
  if (signed) {
    const key = publicKeyForKeyId(keys, release.keyId);
    if (!key) problems.push(`${LAYER_RELEASE_FILE} names unknown keyId ${release.keyId}`);
    else if (!verifySignature(releaseBytes, fs.readFileSync(path.join(dir, LAYER_RELEASE_SIGNATURE_FILE), "utf8"), key)) {
      problems.push(`${LAYER_RELEASE_FILE}.sig does not verify against the baked ${release.keyId} key`);
    }
  } else if (!allowUnsigned) {
    problems.push(`${LAYER_RELEASE_SIGNATURE_FILE} is missing`);
  }
  if (!Number.isSafeInteger(release.seq) || release.seq < 1) problems.push("layer-release.json seq is not a positive integer");
  if (!["renderer_only", "brain_only", "desktop_and_brain"].includes(release.kind)) problems.push(`unknown kind ${release.kind}`);

  const readArchive = (label, info) => {
    const name = assetName(info?.archiveUrl);
    const file = path.join(dir, name);
    if (!name || !fs.existsSync(file)) {
      problems.push(`${label} archive ${name || "(no url)"} is missing`);
      return null;
    }
    const archive = fs.readFileSync(file);
    if (sha256Hex(archive) !== info.archiveSha256) {
      problems.push(`${name} does not match archiveSha256`);
      return null;
    }
    if (info.archiveBytes !== undefined && archive.length !== info.archiveBytes) problems.push(`${name} is not archiveBytes long`);
    let tar;
    let entries;
    try {
      tar = zstdUnarchive(archive);
      entries = unpackTar(tar);
    } catch (error) {
      problems.push(`${name} does not unpack: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    if (sha256Hex(tar) !== info.tarSha256) problems.push(`${name} does not unpack to tarSha256`);
    if (info.tarBytes !== undefined && tar.length !== info.tarBytes) problems.push(`${name} does not unpack to tarBytes`);
    if (info.tarSize !== undefined && tar.length !== info.tarSize) problems.push(`${name} does not unpack to tarSize`);
    return new Map(entries.map((entry) => [entry.path, entry.bytes]));
  };

  // Every release carries all three; a missing record is never skipped.
  for (const component of ["desktop", "brain", "media"]) {
    if (!release[component]) problems.push(`layer-release.json has no ${component} record`);
  }
  problems.push(...appliedViewProblems(release));
  const media = release.media ? readArchive("media", release.media) : null;
  const layers = {};
  for (const component of ["desktop", "brain"]) {
    const info = release[component];
    const files = info ? readArchive(component, info) : null;
    if (!files) continue;
    const layerJson = files.get("layer.json");
    if (!layerJson) {
      problems.push(`${component} tar has no layer.json`);
      continue;
    }
    if (sha256Hex(layerJson) !== info.manifestSha256) problems.push(`${component} layer.json does not match manifestSha256`);
    const manifest = JSON.parse(layerJson.toString("utf8"));
    const signature = files.get("layer.json.sig");
    if (signature) {
      const key = publicKeyForKeyId(keys, manifest.keyId);
      if (!key || !verifySignature(layerJson, signature.toString("utf8"), key)) problems.push(`${component} layer.json.sig does not verify`);
    } else if (!allowUnsigned) {
      problems.push(`${component} tar has no layer.json.sig`);
    }
    if (manifest.component !== component || manifest.id !== info.id || manifest.seq !== release.seq || manifest.version !== release.version) {
      problems.push(`${component} layer.json does not describe ${info.id} at seq ${release.seq}`);
    }
    for (const field of ["minShellVersion", "shellNativeHash", "abiHash"]) {
      if (manifest.shellCompat?.[field] !== release.shellCompat?.[field]) problems.push(`${component} layer.json shellCompat.${field} differs from layer-release.json`);
    }
    if (manifest.entry && !manifest.files.some((file) => file.path === manifest.entry)) problems.push(`${component} entry ${manifest.entry} is not listed`);
    const content = new Map(files);
    content.delete("layer.json");
    content.delete("layer.json.sig");
    if (component === "desktop" && media) {
      for (const [mediaPath, bytes] of media) {
        if (content.has(mediaPath)) problems.push(`media file ${mediaPath} is also in the desktop code tar`);
        content.set(mediaPath, bytes);
      }
    }
    const declared = new Set();
    for (const file of manifest.files) {
      declared.add(file.path);
      const bytes = content.get(file.path);
      if (!bytes) problems.push(`${component} file ${file.path} is listed but not in the archives`);
      else if (sha256Hex(bytes) !== file.sha256 || (file.size !== undefined && bytes.length !== file.size)) {
        problems.push(`${component} file ${file.path} does not match layer.json`);
      }
    }
    for (const relPath of content.keys()) if (!declared.has(relPath)) problems.push(`${component} archive holds undeclared ${relPath}`);
    for (const patch of info.patches ?? []) {
      const file = path.join(dir, assetName(patch.url));
      if (!fs.existsSync(file)) problems.push(`${component} patch ${assetName(patch.url)} is missing`);
      else if (sha256Hex(fs.readFileSync(file)) !== patch.sha256) problems.push(`${assetName(patch.url)} does not match its sha256`);
    }
    layers[component] = { manifest, files: content };
  }
  return { problems, release, layers };
}

/** Problems with the packaged app at `resourcesDir` against the verified layers. */
export function verifyPackagedLayers(dir, resourcesDir, { root = repoRoot } = {}) {
  const { problems, layers, release } = verifyLayerAssets(dir, { allowUnsigned: true, root });
  const asarPath = path.join(resourcesDir, "app.asar");
  if (!fs.existsSync(asarPath)) return [...problems, `${asarPath} is missing`];
  const asar = openAsar(asarPath);
  let checked = 0;
  for (const [relPath, bytes] of layers.desktop?.files ?? []) {
    const packaged = asar.readFile(relPath);
    if (!packaged) problems.push(`app.asar has no ${relPath}`);
    else if (!packaged.equals(bytes)) problems.push(`app.asar ${relPath} differs from the desktop layer`);
    checked += 1;
  }
  for (const [relPath, bytes] of layers.brain?.files ?? []) {
    const packagedPath = path.join(resourcesDir, ...brainPackagedPath(relPath).split("/"));
    if (!fs.existsSync(packagedPath)) problems.push(`Resources/${brainPackagedPath(relPath)} is missing`);
    else if (!fs.readFileSync(packagedPath).equals(bytes)) problems.push(`Resources/${brainPackagedPath(relPath)} differs from the brain layer`);
    checked += 1;
  }
  // A brain under plain Node cannot read inside app.asar; it reads the
  // unpacked copy (layerRuntimeConfig.ts candidates).
  if (!fs.existsSync(path.join(resourcesDir, "app.asar.unpacked", "dist", "shell-compat.json"))) {
    problems.push("app.asar.unpacked/dist/shell-compat.json is missing (asarUnpack)");
  }
  // The shell's own stamp must describe the shell the signed release names.
  const stamped = asar.readFile("dist/shell-compat.json");
  if (!stamped) {
    problems.push("app.asar has no dist/shell-compat.json");
  } else {
    const shell = JSON.parse(stamped.toString("utf8"));
    if (release && shell.shellVersion !== release.version) {
      problems.push(`app.asar dist/shell-compat.json is for ${shell.shellVersion}, the layers for ${release.version}`);
    }
    for (const field of SHELL_COMPAT_MATCH_FIELDS) {
      if (release && JSON.stringify(shell[field]) !== JSON.stringify(release.shellCompat?.[field])) {
        problems.push(`app.asar dist/shell-compat.json ${field} differs from layer-release.json`);
      }
    }
  }
  if (checked === 0) problems.push("no layer file was compared");
  return problems;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { command, flags: new Set() };
  for (let index = 0; index < rest.length; index += 1) {
    const name = rest[index].replace(/^--/, "");
    if (name === "allow-unsigned") options.flags.add(name);
    else options[name] = rest[++index];
  }
  return options;
}

if (isDirectExecution(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2));
  if (!options.dir) throw new Error("Usage: verify-layer-release.mjs <assets|packaged> --dir <dir> [--resources <dir>] [--allow-unsigned]");
  let problems;
  if (options.command === "assets") {
    const result = verifyLayerAssets(path.resolve(options.dir), { allowUnsigned: options.flags.has("allow-unsigned") });
    problems = result.problems;
    if (result.release) console.log(`[layers] ${result.release.tag} seq=${result.release.seq} kind=${result.release.kind}`);
  } else if (options.command === "packaged") {
    if (!options.resources) throw new Error("packaged needs --resources <app Resources dir>.");
    problems = verifyPackagedLayers(path.resolve(options.dir), path.resolve(options.resources));
  } else {
    throw new Error(`Unknown command ${options.command}.`);
  }
  for (const problem of problems) console.log(`FAIL: ${problem}`);
  if (problems.length > 0) process.exit(1);
  console.log(`LAYERS OK (${options.command})`);
}
