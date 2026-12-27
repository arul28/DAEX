import { afterEach, describe, expect, it, vi } from "vitest";
import { BOTS_SCOPE_PROJECT_ID } from "../../../shared/botScreen";
import { checkoutDigest } from "../../../shared/expectedCheckout";
import { expectedErrorKind } from "../../../shared/expectedError";
import { MACHINE_SCOPE_PROJECT_ID } from "../../../shared/machineScope";
import type { RemoteRuntimeTarget } from "../../../shared/types/remoteRuntime";
import * as bootstrap from "./remoteBootstrap";
import { RemoteConnectionPool } from "./remoteConnectionPool";
import { RemoteConnectionService } from "./remoteConnectionService";
import type { RemoteTargetRegistry } from "./remoteTargetRegistry";
import { RuntimeRpcClient } from "./runtimeRpcClient";

vi.mock("electron", () => ({ app: { getAppPath: () => "/test" } }));

const old = { projectId: "project_" + "a".repeat(24), rootPath: "C:\\code\\repo", gitOriginUrl: "https://example.test/team/repo.git" };
const fresh = { ...old, projectId: "project_" + "b".repeat(24) };
const other = { ...old, projectId: "project_" + "c".repeat(24) };
const refusal = { code: -32603, message: `Unknown projectId: ${old.projectId}` };
const refusedB = { code: -32603, message: `Unknown projectId: ${fresh.projectId}` };
const reads = [{ domain: "lane", action: "list" }, { domain: "session", action: "list" }, { domain: "pr", action: "listAll" }];
const pools: RemoteConnectionPool[] = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.dispose()));
  vi.restoreAllMocks();
});

// Only the dial and the peer are simulated. Exercise the real error envelope,
// connection lifetime, cache and policy through the service's public reads.
async function peer(initial = [old], expectedCheckoutCheck = true) {
  let saved: RemoteRuntimeTarget = {
    id: "test", name: "test", hostname: "host.example.test", sshUser: "test", port: 22, sshKeyPath: null,
    lastSeenArch: null, runtimeBinaryVersion: null, lastConnectedAt: 1, accountOwnerUserId: "owner",
  };
  const registry = { get: () => saved, list: () => [saved] } as unknown as RemoteTargetRegistry;
  const sent: string[] = [];
  const expectedCheckouts: (string | undefined)[] = [];
  const list = vi.fn((): object => ({ result: [fresh] }));
  if (initial.length) list.mockReturnValueOnce({ result: initial });
  const action = vi.fn((id: string): object => id === old.projectId
    ? { error: refusal } : { result: { ok: true, result: id } });
  let receive!: (chunk: Buffer) => void;
  const client = new RuntimeRpcClient({
    onData(callback) { receive = callback; },
    close() {},
    write(line) {
      const { id, method, params } = JSON.parse(line);
      if (method === "ade/actions/call") expectedCheckouts.push(params.expectedCheckout);
      const reply = method === "projects.list" ? list() : action(params.projectId);
      sent.push(method === "projects.list" ? method : params.projectId);
      void Promise.resolve(reply).then((value) => receive(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, ...value }) + "\n")));
    },
  });
  const capabilities = { projects: true, machineProjects: {}, machineScope: true, expectedRepositoryCheck: true, expectedCheckoutCheck };
  vi.spyOn(bootstrap, "bootstrapRemoteRuntime").mockResolvedValue({
    client, ssh: { once() {}, end() {} } as never,
    result: { target: saved, arch: "linux-x64", version: "1.0.0", projects: [], capabilities },
  });
  const pool = new RemoteConnectionPool(registry, "1.0.0", {} as never);
  pools.push(pool);
  const service = new RemoteConnectionService(registry, pool, {}, {} as never);
  if (initial.length) await service.projects(saved.id);
  const read = (request = reads[0]!, projectRootPath: string | null = old.rootPath, pinId = old.projectId) =>
    service.callAction(saved.id, pinId, request, { projectRootPath });
  const moveTo = (checkout: typeof old) => {
    list.mockReturnValue({ result: [checkout] });
    action.mockImplementation((id) => id === checkout.projectId
      ? { result: { ok: true, result: id } } : { error: { code: -32603, message: `Unknown projectId: ${id}` } });
  };
  return { read, sent, list, action, expectedCheckouts, moveTo, change: (patch: Partial<RemoteRuntimeTarget>) => { saved = { ...saved, ...patch }; } };
}

describe("remote project list reads", () => {
  it("shares discovery and confirmation across stale reads and keeps the verified id for later polls", async () => {
    const { read, sent } = await peer();
    const results = await Promise.all(reads.map((request) => read(request)));
    expect(results.map((value) => value.result)).toEqual(reads.map(() => fresh.projectId));
    await read();
    expect(sent).toEqual(["projects.list", ...reads.map(() => old.projectId), "projects.list",
      ...reads.map(() => fresh.projectId), "projects.list", fresh.projectId]);
  });

  it("never retries a repository on a different SSH port at the same path", async () => {
    const { read, sent, list } = await peer([{ ...old, gitOriginUrl: "ssh://git@example.test:2222/team/repo.git" }]);
    list.mockReturnValue({ result: [{ ...fresh, gitOriginUrl: "ssh://git@example.test:2223/team/repo.git" }] });
    await expect(read()).rejects.toThrow(refusal.message);
    expect(sent).toEqual(["projects.list", old.projectId, "projects.list"]);
  });

  it("requires the peer to verify the repository on the retry and preserves the refusal on older peers", async () => {
    const older = await peer([old], false);
    await expect(older.read()).rejects.toThrow(refusal.message);
    expect(older.sent).toEqual(["projects.list", old.projectId]);
    const current = await peer();
    await current.read();
    expect(current.expectedCheckouts).toEqual([undefined, checkoutDigest(fresh.projectId, fresh.rootPath, fresh.gitOriginUrl)]);
  });

  it("discards the result and leaves the old route intact if the checkout changes during the retry", async () => {
    const { read, sent, list } = await peer();
    list.mockReturnValueOnce({ result: [fresh] })
      .mockReturnValue({ result: [{ ...fresh, gitOriginUrl: "https://example.test/team/other.git" }] });
    await expect(read()).rejects.toThrow(refusal.message);
    await expect(read()).rejects.toThrow(refusal.message);
    expect(sent).toEqual(["projects.list", old.projectId, "projects.list", fresh.projectId, "projects.list", old.projectId]);
  });

  it("keeps cold folder routing and a successful cached read at one action each", async () => {
    const { read, sent } = await peer([]);
    await read();
    await read();
    expect(sent).toEqual(["projects.list", fresh.projectId, fresh.projectId]);
  });

  it("repairs a folder-routed pin A from cached B to C and back to A at the same folder", async () => {
    const { read, moveTo, sent } = await peer([fresh]);
    moveTo(other);
    await expect(read()).resolves.toMatchObject({ result: other.projectId });
    moveTo(old);
    await expect(read()).resolves.toMatchObject({ result: old.projectId });
    expect(sent).toEqual(["projects.list", fresh.projectId, "projects.list", other.projectId,
      "projects.list", other.projectId, "projects.list", old.projectId, "projects.list"]);
  });

  it("shares a second repair across all three reads while the original pin stays open", async () => {
    const { read, moveTo, sent } = await peer();
    await read();
    moveTo(other);
    const results = await Promise.all(reads.map((request) => read(request)));
    expect(results.map((value) => value.result)).toEqual(reads.map(() => other.projectId));
    expect(sent).toEqual(["projects.list", old.projectId, "projects.list", fresh.projectId,
      "projects.list", ...reads.map(() => fresh.projectId), "projects.list", ...reads.map(() => other.projectId), "projects.list"]);
  });

  it("skips discovery for a refusal naming the pin instead of the sent id, and for non-project scopes", async () => {
    const { read, action, sent } = await peer([fresh]);
    action.mockReturnValueOnce({ error: refusal }).mockReturnValue({ error: refusedB });
    await expect(read()).rejects.toThrow(refusal.message);
    for (const scope of ["", MACHINE_SCOPE_PROJECT_ID, BOTS_SCOPE_PROJECT_ID]) {
      await expect(read(reads[0], old.rootPath, scope)).rejects.toThrow(refusedB.message);
    }
    expect(sent).toEqual(["projects.list", fresh.projectId, fresh.projectId, fresh.projectId, fresh.projectId]);
  });

  it.each([old, fresh])("rejects a refreshed list that places the pinned or sent id elsewhere (#%#)", async (row) => {
    const { read, action, list, sent } = await peer([fresh]);
    action.mockReturnValue({ error: refusedB });
    list.mockReturnValue({ result: [other, { ...row, rootPath: "/different" }] });
    await expect(read()).rejects.toThrow(refusedB.message);
    expect(sent).toEqual(["projects.list", fresh.projectId, "projects.list"]);
  });

  it("keeps a cached id and pinned folder mismatch from triggering discovery", async () => {
    const { read, sent } = await peer([fresh, { ...old, rootPath: "/different" }]);
    await expect(read()).rejects.toThrow(refusal.message);
    expect(sent).toEqual(["projects.list", old.projectId]);
  });

  it("uses the repaired cache for a late refusal without another discovery", async () => {
    const { read, sent, action } = await peer();
    let fail!: () => void;
    action.mockImplementationOnce(() => new Promise((resolve) => { fail = () => resolve({ error: refusal }); }));
    const late = read();
    await read(reads[1]);
    fail();
    await expect(late).resolves.toMatchObject({ result: fresh.projectId });
    expect(sent).toEqual(["projects.list", old.projectId, old.projectId, "projects.list", fresh.projectId, "projects.list", fresh.projectId]);
  });

  it.each([
    [], [old], [fresh, other], [fresh, { ...fresh, rootPath: "/different" }],
    [{ ...fresh, rootPath: "/different" }], [{ ...fresh, exists: false }], [{ ...fresh, folderState: "driveMissing" }],
    [{ ...fresh, gitOriginUrl: null }], [{ ...fresh, gitOriginUrl: "https://example.test/team/other" }],
    [fresh, { ...old, rootPath: "/different" }],
  ].map((rows) => ({ rows })))("never substitutes a missing, conflicting or ambiguous checkout (#%#)", async ({ rows }) => {
    const { read, list, sent } = await peer();
    list.mockReturnValue({ result: rows });
    await expect(read()).rejects.toThrow(refusal.message);
    await expect(read()).rejects.toThrow(refusal.message);
    expect(sent).toEqual(["projects.list", old.projectId, "projects.list", old.projectId]);
  });

  it("preserves the original refusal on failed discovery and the retry error on a second refusal", async () => {
    const first = await peer();
    first.list.mockReturnValue({ error: { code: -32603, message: "list failed" } });
    const error = await first.read().catch((reason: unknown) => reason);
    expect(error).toMatchObject({ message: expect.stringContaining(refusal.message) });
    expect(expectedErrorKind(error)).toBeNull();
    const second = await peer();
    second.action.mockImplementation((id) => ({ error: { code: -32603, message: `Unknown projectId: ${id}` } }));
    await expect(second.read()).rejects.toThrow(fresh.projectId);
    expect(second.sent).toEqual(["projects.list", old.projectId, "projects.list", fresh.projectId]);
  });

  it("leaves other failures, unpinned calls and writes alone", async () => {
    const { read, action, list } = await peer();
    action.mockReturnValueOnce({ result: { ok: false, error: refusal } })
      .mockReturnValueOnce({ error: { ...refusal, message: refusal.message + "0" } })
      .mockReturnValueOnce({ error: { ...refusal, expected: "user" } });
    for (const request of [...reads, { domain: "lane", action: "archive" }, { domain: "session", action: "get" }]) {
      await expect(read(request)).rejects.toThrow(refusal.message);
    }
    await expect(read(reads[0], null)).rejects.toThrow(refusal.message);
    await expect(read(reads[0], "/different")).rejects.toThrow(refusal.message);
    expect(list).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledTimes(7);
  });

  it.each([{ accountOwnerUserId: "other" }, { hostname: "other.example.test" }])(
    "stops when the saved owner or machine changes during discovery (#%#)", async (patch) => {
      const { read, list, sent, change } = await peer();
      list.mockImplementation(() => { change(patch); return { result: [fresh] }; });
      await expect(read()).rejects.toThrow(refusal.message);
      expect(sent).toEqual(["projects.list", old.projectId, "projects.list"]);
    },
  );
});
