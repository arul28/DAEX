import fs from "node:fs";
import path from "node:path";

import { buildPackagedRuntimeNodeModulePaths } from "../../desktop/src/main/services/runtime/packagedNodePath";
import { resolveMachineAdeDir } from "./services/projects/machineLayout";
// Direct submodule imports, never the layers barrel: every source file this
// entry bundles is part of the shell's `shellNativeHash`
// (scripts/release-tools/layers/shell-compat.mjs).
import { runEntry, type RunEntryResult } from "../../desktop/src/main/services/shared/layers/execStub";
import { resolveLayerRuntime } from "../../desktop/src/main/services/shared/layers/layerRuntimeConfig";
import { resolveLayersRootDir } from "../../desktop/src/main/services/shared/layers/layerStore";
import type { LayerComponent } from "../../desktop/src/main/services/shared/layers/types";

declare const __ADE_VERSION__: string | undefined;

/**
 * Packaged verified entry runner (`Resources/ade-cli/layer-exec.cjs`) for
 * forked workers (`ptyHostWorker`, SDK workers) and CLI helpers.
 *
 * Enforces the same verified-buffer `_compile` + locked shell `m.paths`
 * isolation as `bootShim.ts` and `brainStubEntry.ts`.
 */

const VALID_COMPONENTS = new Set<LayerComponent>(["desktop", "brain", "skills"]);

function isPackagedResourcesDir(cliDir: string): boolean {
  // Never allow an env var to downgrade packaged detection (would expose
  // unpackaged-only `ADE_LAYER_TEST_PUBLIC_KEY` inside a signed app bundle).
  if (path.basename(cliDir).toLowerCase() !== "ade-cli") return false;
  const resourcesDir = path.dirname(cliDir);
  return (
    fs.existsSync(path.join(resourcesDir, "app.asar"))
    || fs.existsSync(path.join(resourcesDir, "app-arm64.asar"))
    || fs.existsSync(path.join(resourcesDir, "app-x64.asar"))
  );
}

export function runPackagedEntry(args: {
  component: LayerComponent;
  entryName: string;
  builtinPath: string;
  cliDir?: string;
  layersRootDir?: string | null;
  expectedLayerId?: string | null;
}): RunEntryResult {
  const cliDir = args.cliDir ?? __dirname;
  const resourcesDir = path.dirname(cliDir);
  const packaged = isPackagedResourcesDir(cliDir);
  const shellVersion = typeof __ADE_VERSION__ === "string" && __ADE_VERSION__.trim()
    ? __ADE_VERSION__.trim()
    : "0.0.0";
  const adeHome = resolveMachineAdeDir(process.env);
  const resolvedLayersRootDir = args.layersRootDir?.trim()
    ? path.resolve(args.layersRootDir.trim())
    : resolveLayersRootDir(adeHome);
  const layerRuntime = resolveLayerRuntime({
    isPackaged: packaged,
    env: process.env,
    shellVersion,
    resourcesDir: packaged ? resourcesDir : null,
  });
  const allowedNodeModulesPaths = packaged
    ? buildPackagedRuntimeNodeModulePaths({ resourcesPath: resourcesDir })
    : [path.join(resourcesDir, "node_modules")].filter((p) => fs.existsSync(p));

  return runEntry(args.component, args.entryName, {
    layersRootDir: resolvedLayersRootDir,
    keySet: layerRuntime.keySet,
    runtimeEnv: layerRuntime.runtimeEnv,
    allowedNodeModulesPaths,
    builtinPath: args.builtinPath,
    expectedLayerId: args.expectedLayerId ?? null,
    // Auxiliary worker entries must propagate errors without recording Brain
    // daemon startup strikes against the whole layer.
    recordStartupStrike: false,
  });
}

// Direct fork/CLI mode:
// `node layer-exec.cjs [--layer-id=<id>] [--layers-root=<dir>] <component> <entryName> <builtinPath> [workerArgs...]`
if (typeof require !== "undefined" && require.main === module) {
  const rawArgs = process.argv.slice(2);
  let layersRootDir: string | null = null;
  let expectedLayerId: string | null = null;
  let cursor = 0;
  while (cursor < rawArgs.length) {
    const token = rawArgs[cursor]!;
    if (token.startsWith("--layers-root=")) {
      layersRootDir = token.slice("--layers-root=".length);
      cursor += 1;
      continue;
    }
    if (token.startsWith("--layer-id=")) {
      expectedLayerId = token.slice("--layer-id=".length);
      cursor += 1;
      continue;
    }
    break;
  }
  const [componentArg, entryName, builtinPath, ...restArgs] = rawArgs.slice(cursor);
  if (!componentArg || !VALID_COMPONENTS.has(componentArg as LayerComponent) || !entryName || !builtinPath) {
    process.stderr.write("Usage: layer-exec.cjs [--layer-id=<id>] [--layers-root=<dir>] <desktop|brain|skills> <entryName> <builtinPath> [args...]\n");
    process.exit(1);
  }
  const resolvedBuiltin = path.isAbsolute(builtinPath) ? builtinPath : path.resolve(__dirname, builtinPath);
  process.argv = [process.argv[0]!, resolvedBuiltin, ...restArgs];
  runPackagedEntry({
    component: componentArg as LayerComponent,
    entryName,
    builtinPath: resolvedBuiltin,
    layersRootDir,
    expectedLayerId,
  });
}
