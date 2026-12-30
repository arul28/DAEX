import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { MemoryCredentialStore } from "./apiKeyStore.testHarness";

it.each([
  ["retry-after", new Response(null, { status: 403, headers: { "retry-after": "60" } }), "quota"],
  ["exhausted limit", new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } }), "quota"],
  ["secondary limit", Response.json({ message: "You have exceeded a secondary rate limit." }, { status: 403 }), "quota"],
  ["access denied", Response.json({ message: "Forbidden" }, { status: 403 }), "invalid"],
] as const)("persists only a genuine Copilot 403 rejection (%s)", async (_, response, kind) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-copilot-probe-"));
  vi.stubEnv("ADE_HOME", root);
  const send = vi.spyOn(globalThis, "fetch");
  try {
    const store = await import("./apiKeyStore");
    const { testProviderApiKey } = await import("./testProviderApiKey");
    store.initApiKeyStore(root, { credentialStore: new MemoryCredentialStore() });
    const provider = "copilot";
    store.storeApiCredential({ provider, credentialId: "default", key: "github_pat_test", label: "Test", deviceOnly: true });
    send.mockResolvedValueOnce(response);
    expect(await testProviderApiKey({ provider })).toMatchObject({ kind });
    const saved = store.getApiCredentialSummary(provider);
    if (kind === "quota") expect(saved?.rejectedAt).toBeNull();
    else expect(saved?.rejectedAt).toBeTruthy();
  } finally {
    send.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
