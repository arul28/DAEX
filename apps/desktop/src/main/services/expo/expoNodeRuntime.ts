import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolvePinnedTool } from "../../../../../ade-cli/src/services/tools/pinnedTool";
import { pinnedToolDownload } from "../../../../../ade-cli/src/services/tools/onDemand";
import { BRAND } from "../../../shared/brand";
import { getPathEnvValue } from "../ai/cliExecutableResolver";

/**
 * The Node.js that runs a project's Expo CLI. Expo SDK 58 needs Node
 * `^22.13.0 || >=24.3.0`; many Macs still have Node 18 first on PATH, where
 * the CLI dies at load (`ReferenceError: File is not defined`). So DAEX's own
 * pinned Node 24 comes first, then a Node on PATH new enough, then a download
 * of the pinned Node. Its folder also holds the matching `npm` / `npx`.
 */
export type ExpoNodeRuntime = {
  nodePath: string;
  version: string;
  /** The folder holding `node` (and `npm`/`npx` beside it); put first on the child's PATH. */
  binDir: string;
  source: "daex-managed" | "path";
};

export const EXPO_NODE_REQUIREMENT = "^22.13.0 || >=24.3.0";
const VERSION_PROBE_TIMEOUT_MS = 5_000;

/** Whether a Node version (`v24.22.3` or `24.22.3`) satisfies {@link EXPO_NODE_REQUIREMENT}. */
export function isExpoCompatibleNodeVersion(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  if (major === 22) return minor >= 13;
  if (major === 24) return minor >= 3;
  return major > 24;
}

function nodeVersion(nodePath: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(nodePath, ["--version"], { timeout: VERSION_PROBE_TIMEOUT_MS, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
      resolve(error ? null : stdout.trim() || null);
    });
  });
}

function managedRuntime(): ExpoNodeRuntime | null {
  const pinned = resolvePinnedTool("node");
  if (!pinned || !isExpoCompatibleNodeVersion(pinned.version) || !fs.existsSync(pinned.entryPath)) return null;
  return { nodePath: pinned.entryPath, version: `v${pinned.version.replace(/^v/, "")}`, binDir: path.dirname(pinned.entryPath), source: "daex-managed" };
}

async function pathRuntime(env: NodeJS.ProcessEnv, seen: string[]): Promise<ExpoNodeRuntime | null> {
  const binary = process.platform === "win32" ? "node.exe" : "node";
  // Absolute, so the Node checked here is the one Metro runs from the project folder.
  const dirs = (getPathEnvValue(env) ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.resolve(dir));
  const tried = new Set<string>();
  for (const dir of dirs) {
    const candidate = path.join(dir, binary);
    if (tried.has(candidate) || !fs.existsSync(candidate)) continue;
    tried.add(candidate);
    const version = await nodeVersion(candidate);
    if (!version) continue;
    if (isExpoCompatibleNodeVersion(version)) return { nodePath: candidate, version, binDir: dir, source: "path" };
    seen.push(`${version} at ${candidate}`);
  }
  return null;
}

export class ExpoNodeUnavailableError extends Error {
  readonly code = "node_unavailable";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ExpoNodeUnavailableError";
  }
}

/**
 * A Node that runs Expo SDK 58. `allowDownload` (default true) fetches
 * DAEX's pinned Node when neither it nor a new enough PATH Node is present.
 */
export async function resolveExpoNodeRuntime(options: { env?: NodeJS.ProcessEnv; allowDownload?: boolean } = {}): Promise<ExpoNodeRuntime> {
  const managed = managedRuntime();
  if (managed) return managed;
  const seen: string[] = [];
  const onPath = await pathRuntime(options.env ?? process.env, seen);
  if (onPath) return onPath;
  if (options.allowDownload !== false) {
    const pending = pinnedToolDownload("node");
    const failure = pending ? await pending : null;
    const fetched = managedRuntime();
    if (fetched) return fetched;
    if (failure) {
      throw new ExpoNodeUnavailableError(`Expo needs Node ${EXPO_NODE_REQUIREMENT}, and ${BRAND.NAME} could not download its own (${failure.message}).`, { cause: failure });
    }
  }
  throw new ExpoNodeUnavailableError(
    `Expo needs Node ${EXPO_NODE_REQUIREMENT}${seen.length ? `; this machine has ${seen.join(", ")}` : " and none was found"}.`,
  );
}
