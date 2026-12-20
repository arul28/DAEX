import type { UserConfig } from "vite";

/**
 * Build options for every `?worker` bundle, shared by the desktop and web
 * client configs (`check-repo-invariants.mjs` keeps both on it).
 *
 * Worker bundles are classic (iife) scripts. Rolldown's default `strict:
 * "auto"` emits no "use strict" for ES module sources, yet its minifier
 * renames on strict-mode scoping, so minified code that relies on it (block
 * functions, as in papaparse) breaks under sloppy-mode rules and throws inside
 * the worker. Always strict, like the page's own ES modules. papaparse's
 * `worker: true` builds its blob worker from minified source with no error
 * callback, so the renderer parses CSV through `csvParse.ts` instead.
 */
export const workerOptions: NonNullable<UserConfig["worker"]> = {
  rolldownOptions: { output: { strict: true } },
};
