import { createRequire } from "node:module";
import type * as KoffiModule from "koffi";

// The CLI fast path and worker bundles need file replacement without pulling
// the YAML parser into their startup dependency graph. CommonJS bundles use
// their own require. Unbundled ES modules resolve from this file.
export const loadPackage: NodeRequire = (() => {
  if (typeof require === "function") return require;
  try {
    return createRequire(import.meta.url);
  } catch {
    // No module URL to anchor to: the caller's own resolution is the last word.
    return createRequire(`${process.cwd()}/`);
  }
})();

/** The file service needs the OS exchange API only on a disconnected save. */
export function loadKoffi(): typeof KoffiModule {
  return loadPackage("koffi");
}
