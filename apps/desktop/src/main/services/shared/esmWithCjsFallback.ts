import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

function errorCode(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code;
}

function isModuleNotFoundError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
}

/**
 * Runs `load` with the `require` that can see this build's external packages.
 *
 * The bundle's own `require` first. Inside a verified JS layer it is the boot
 * shim's locked require, which resolves only inside the shell's
 * `app.asar/node_modules` and `app.asar.unpacked/node_modules`. A
 * `createRequire(__filename)` there would anchor at the layer's own folder,
 * miss the shell's packages ("Cannot find module '@modelcontextprotocol/sdk/
 * client/index.js'") and walk up to `~/node_modules` instead, so a miss from
 * the bundle's require is the answer, never a reason to look elsewhere.
 *
 * A Node SEA main script's `require` loads only built-ins
 * (`ERR_UNKNOWN_BUILTIN_MODULE`); there, and where no CJS `require` exists
 * (ESM), a require anchored at this file, which honors `NODE_PATH`.
 */
function withCjsRequire<M>(load: (req: NodeJS.Require) => M): M {
  if (typeof require === "function") {
    try {
      return load(require);
    } catch (error) {
      if (errorCode(error) !== "ERR_UNKNOWN_BUILTIN_MODULE") throw error;
    }
  }
  return load(createRequire(typeof __filename === "string" ? __filename : fileURLToPath(import.meta.url)));
}

/**
 * A loader for external packages (the MCP SDK) that runs once and is kept.
 * Packaged Electron (`app.asar.unpacked/node_modules`) and a standalone Node
 * SEA resolve external packages through `NODE_PATH` and CJS `require`, which
 * ESM `import()` ignores, so a module-not-found falls back to `require`
 * (`withCjsRequire`). `project` turns the loaded modules into what callers
 * use. A failed load is forgotten, so the next call tries again.
 */
export function esmWithCjsFallback<M, T>(
  esm: () => Promise<M>,
  cjs: (req: NodeJS.Require) => M,
  project: (modules: M) => T,
): () => Promise<T> {
  let cached: Promise<T> | null = null;
  return () => {
    cached ??= esm()
      .catch((error: unknown) => {
        if (!isModuleNotFoundError(error)) throw error;
        return withCjsRequire(cjs);
      })
      .then(project)
      .catch((error: unknown) => {
        cached = null;
        throw error;
      });
    return cached;
  };
}
