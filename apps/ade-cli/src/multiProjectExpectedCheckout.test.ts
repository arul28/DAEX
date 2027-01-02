import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkoutDigest } from "../../desktop/src/shared/expectedCheckout";
import { JsonRpcErrorCode } from "./jsonrpc";
import { createMultiProjectRpcRequestHandler } from "./multiProjectRpcServer";
import { ProjectRegistry } from "./services/projects/projectRegistry";
import { ProjectScopeRegistry } from "./services/projects/projectScope";

const origin = "ssh://git@gitlab.com:2222/team/Repo.git";
const invalid = { code: JsonRpcErrorCode.invalidParams };
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-checkout-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  vi.stubEnv("ADE_HOME", path.join(root, "home"));
  vi.stubEnv("ADE_DISABLE_GH_AUTH_FALLBACK", "1");
  const registry = new ProjectRegistry();
  const projectRoot = path.join(root, "project");
  const config = path.join(projectRoot, ".git", "config");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  const setOrigin = (url: string) => fs.writeFileSync(config, url ? `[remote "origin"]\n  url = ${url}\n` : "");
  setOrigin(origin);
  const { projectId, rootPath } = registry.add(projectRoot);
  const scopeRegistry = new ProjectScopeRegistry(registry);
  // Stop at the actual project-open boundary. Refused retries must never reach it.
  const open = vi.spyOn(scopeRegistry, "get").mockRejectedValue(new Error("reached project open"));
  const handler = createMultiProjectRpcRequestHandler({ serverVersion: "test", projectRegistry: registry, scopeRegistry });
  cleanups.push(() => handler.dispose());
  const init = await handler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: {} });
  const expectedCheckout = checkoutDigest(projectId, rootPath, origin);
  const read = (overrides: Record<string, unknown> = {}) => handler({
    jsonrpc: "2.0", id: 2, method: "ade/actions/call",
    params: { projectId, expectedCheckout, name: "run_ade_action", arguments: { domain: "lane", action: "list" }, ...overrides },
  });
  return { init, read, setOrigin, open, projectId, rootPath };
}

describe("repaired remote list reads", () => {
  it("requires a valid digest for the exact project and folder before opening it", async () => {
    const { init, read, open, projectId, rootPath } = await setup();
    expect(init).toMatchObject({ capabilities: { expectedRepositoryCheck: true, expectedCheckoutCheck: true } });
    await expect(read({ expectedCheckout: "bad" })).rejects.toMatchObject(invalid);
    await expect(read({ expectedCheckout: checkoutDigest(projectId, rootPath + "-other", origin) })).rejects.toMatchObject(invalid);
    expect(open).not.toHaveBeenCalled();
    await expect(read()).rejects.toThrow("reached project open");
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("checks the live origin when the saved project id and folder stay the same", async () => {
    const { read, setOrigin, open } = await setup();
    for (const changed of [origin.replace("2222", "2223"), origin.replace("Repo", "repo"), ""]) {
      setOrigin(changed);
      await expect(read()).rejects.toMatchObject(invalid);
    }
    expect(open).not.toHaveBeenCalled();
  });

  it("rejects writes and background jobs on the checkout retry path", async () => {
    const { read, open } = await setup();
    await expect(read({ arguments: { domain: "lane", action: "archive" } })).rejects.toMatchObject(invalid);
    await expect(read({ backgroundJob: { id: "retry" } })).rejects.toMatchObject(invalid);
    expect(open).not.toHaveBeenCalled();
  });
});
