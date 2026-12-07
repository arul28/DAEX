import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

function isModuleNotFoundError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
}

/**
 * A loader for external packages (the MCP SDK) that runs once and is kept.
 * Packaged Electron (`app.asar.unpacked/node_modules`) and a standalone Node
 * SEA resolve external packages through `NODE_PATH` and CJS `require`, which
 * ESM `import()` ignores, so a module-not-found falls back to `require`.
 * `project` turns the loaded modules into what callers use. A failed load is
 * forgotten, so the next call tries again.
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
        return cjs(createRequire(typeof __filename === "string" ? __filename : fileURLToPath(import.meta.url)));
      })
      .then(project)
      .catch((error: unknown) => {
        cached = null;
        throw error;
      });
    return cached;
  };
}
