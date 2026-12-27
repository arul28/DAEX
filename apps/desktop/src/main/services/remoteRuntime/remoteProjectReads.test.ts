import { afterEach, describe, expect, it, vi } from "vitest";
import { expectedErrorKind } from "../../../shared/expectedError";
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
const reads = [{ domain: "lane", action: "list" }, { domain: "session", action: "list" }, { domain: "pr", action: "listAll" }];
const pools: RemoteConnectionPool[] = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.dispose()));
  vi.restoreAllMocks();
});

// Only the dial and the peer are simulated. Exercise the real error envelope,
// connection lifetime, cache and policy through the service's public reads.
async function peer(warm = true) {
  let saved: RemoteRuntimeTarget = {
    id: "test", name: "test", hostname: "host.example.test", sshUser: "test", port: 22, sshKeyPath: null,
    lastSeenArch: null, runtimeBinaryVersion: null, lastConnectedAt: 1, accountOwnerUserId: "owner",
  };
  const registry = { get: () => saved, list: () => [saved] } as unknown as RemoteTargetRegistry;
  const sent: string[] = [];
  const list = vi.fn((): object => ({ result: [fresh] }));
  if (warm) list.mockReturnValueOnce({ result: [old] });
  const action = vi.fn((id: string): object => id === old.projectId
    ? { error: refusal } : { result: { ok: true, result: id } });
  let receive!: (chunk: Buffer) => void;
  const client = new RuntimeRpcClient({
    onData(callback) { receive = callback; },
    close() {},
    write(line) {
      const { id, method, params } = JSON.parse(line);
      const reply = method === "projects.list" ? list() : action(params.projectId);
      sent.push(method === "projects.list" ? method : params.projectId);
      void Promise.resolve(reply).then((value) => receive(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, ...value }) + "\n")));
    },
  });
  vi.spyOn(bootstrap, "bootstrapRemoteRuntime").mockResolvedValue({
    client, ssh: { once() {}, end() {} } as never,
    result: { target: saved, arch: "linux-x64", version: "1.0.0", projects: [] },
  });
  const pool = new RemoteConnectionPool(registry, "1.0.0", {} as never);
  pools.push(pool);
  const service = new RemoteConnectionService(registry, pool, {}, {} as never);
  if (warm) await service.projects(saved.id);
  const read = (request = reads[0]!, projectRootPath: string | null = old.rootPath) =>
    service.callAction(saved.id, old.projectId, request, { projectRootPath });
  return { read, sent, list, action, change: (patch: Partial<RemoteRuntimeTarget>) => { saved = { ...saved, ...patch }; } };
}

describe("remote project list reads", () => {
  it("shares one discovery across stale reads and keeps the verified id for later polls", async () => {
    const { read, sent } = await peer();
    const results = await Promise.all(reads.map((request) => read(request)));
    expect(results.map((value) => value.result)).toEqual(reads.map(() => fresh.projectId));
    await read();
    expect(sent).toEqual(["projects.list", ...reads.map(() => old.projectId), "projects.list",
      ...reads.map(() => fresh.projectId), fresh.projectId]);
  });

  it("keeps cold folder routing and a successful cached read at one action each", async () => {
    const { read, sent } = await peer(false);
    await read();
    await read();
    expect(sent).toEqual(["projects.list", fresh.projectId, fresh.projectId]);
  });

  it("uses the repaired cache for a late refusal without another discovery", async () => {
    const { read, sent, action } = await peer();
    let fail!: () => void;
    action.mockImplementationOnce(() => new Promise((resolve) => { fail = () => resolve({ error: refusal }); }));
    const late = read();
    await read(reads[1]);
    fail();
    await expect(late).resolves.toMatchObject({ result: fresh.projectId });
    expect(sent).toEqual(["projects.list", old.projectId, old.projectId, "projects.list", fresh.projectId, fresh.projectId]);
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
