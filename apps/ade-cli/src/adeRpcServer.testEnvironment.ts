import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "vitest";

// The RPC transport reads caller identity from the process environment.
// Keep the test caller and its tool directory isolated from the running host.
const originalPlatform = process.platform;
const ADE_ENV_KEYS = [
  "ADE_DEFAULT_ROLE",
  "ADE_CHAT_SESSION_ID",
  "ADE_RUN_ID",
  "ADE_STEP_ID",
  "ADE_ATTEMPT_ID",
  "ADE_OWNER_ID",
  "ADE_TOOLS_ROOT",
] as const;
const originalAdeEnv = new Map<string, string | undefined>(
  ADE_ENV_KEYS.map((key) => [key, process.env[key]]),
);

export function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", {
    value,
    configurable: true,
  });
}

beforeEach(() => {
  for (const key of ADE_ENV_KEYS) {
    delete process.env[key];
  }
  process.env.ADE_TOOLS_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ade-rpc-tools-"));
});

afterEach(() => {
  const toolsRoot = process.env.ADE_TOOLS_ROOT;
  setPlatform(originalPlatform);
  for (const key of ADE_ENV_KEYS) {
    const value = originalAdeEnv.get(key);
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
  if (toolsRoot) fs.rmSync(toolsRoot, { recursive: true, force: true });
});
