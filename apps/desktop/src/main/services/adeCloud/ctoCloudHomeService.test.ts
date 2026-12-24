import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CTO_CLOUD_HOME_METADATA } from "../../../shared/ctoCloudHome";
import { CLOUD_PROJECT_ORIGIN_METADATA } from "../../../shared/cloudLaneLaunch";
import { createCtoCloudHomeService } from "./ctoCloudHomeService";
import type { CloudInstance, CloudProvider } from "./cloudProvider";

const ORIGIN = "https://github.com/acme/app.git";
const EARLIER_REQUEST = "3f2b8c1e-6a4d-4e2f-9b1a-7c5d3e9f0a12";
const earlierHome = {
  id: "home-1",
  name: "CTO · acme/app",
  status: "stopped",
  metadata: { [CTO_CLOUD_HOME_METADATA]: "1", [CLOUD_PROJECT_ORIGIN_METADATA]: "github.com/acme/app", ade_request_id: EARLIER_REQUEST },
} as unknown as CloudInstance;
const listFailed = new Error("DAEX Cloud didn't answer.");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** The service with an account server whose list reads answer `reads`, one per call. */
function serviceWith(reads: Array<CloudInstance[] | Error>, creator: { client?: Partial<CloudProvider>; [key: string]: unknown } = {}) {
  const recordsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cto-home-"));
  dirs.push(recordsDir);
  const made: unknown[] = [];
  const client = {
    getAccount: async () => ({ plan: "paid", planId: "plus" }),
    listInstances: async () => {
      const next = reads.shift() ?? [];
      if (next instanceof Error) throw next;
      return next;
    },
    createInstance: async (input: unknown) => {
      made.push(input);
      throw new Error("not in this test");
    },
    ...creator.client,
  } as unknown as CloudProvider;
  const noop = async () => { throw new Error("not in this test"); };
  const service = createCtoCloudHomeService({
    creator: { getAccountToken: async () => null, directoryBaseUrl: () => null, listAccountMachines: noop, renameMachine: noop, ...creator, client: async () => client } as never,
    removeAccountMachine: noop,
    pairMachine: noop,
    connect: noop,
    listProjects: noop,
    defaultParentDir: noop,
    cloneProject: noop,
    resolveBinding: noop,
    recordsDir,
    logger: { info: () => {}, warn: () => {}, error: () => {} } as never,
    emit: () => {},
    sleep: async () => {},
  });
  return { service, made, recordsDir };
}

describe("a CTO home start makes a new computer only when good reads agree none exists", () => {
  it.each([
    { title: "every list read fails: refused, nothing made", reads: [listFailed, listFailed, listFailed], reused: null },
    { title: "a failed read, then the home: the earlier one", reads: [listFailed, [earlierHome]], reused: EARLIER_REQUEST },
    { title: "a list that lacks it, then the home: the earlier one", reads: [[], [earlierHome]], reused: EARLIER_REQUEST },
    { title: "a list that lacks it, then a failed one: refused, nothing made", reads: [[], listFailed, listFailed, listFailed], reused: null },
    { title: "two good lists without it: a new one", reads: [[], []], reused: "new" },
  ])("$title", async ({ reads, reused }) => {
    const { service, made, recordsDir } = serviceWith([...reads]);
    const started = service.start({ originUrl: ORIGIN });
    if (reused === null) {
      await expect(started).rejects.toThrow(/Nothing was made/);
      expect(fs.readdirSync(recordsDir)).toEqual([]);
    } else {
      const snapshot = await started;
      expect(snapshot.reused).toBe(reused !== "new");
      if (reused !== "new") expect(snapshot).toMatchObject({ jobId: reused, instanceId: "home-1" });
    }
    expect(made).toEqual([]);
    service.dispose();
  });
});

it.each([
  { title: "is signed out and nobody approves it", auth: { signedIn: false } },
  { title: "never answers", auth: null },
])("an earlier CTO computer that $title stays: it holds the CTO's work", async ({ auth }) => {
  const deleted: string[] = [];
  const { service } = serviceWith([[earlierHome]], {
    directoryBaseUrl: () => "https://directory.test",
    sleep: async () => { vi.setSystemTime(Date.now() + 60_000); },
    client: {
      getInstance: async () => earlierHome,
      exec: async () => {
        if (!auth) throw new Error("not awake");
        return { stdout: JSON.stringify(auth), stderr: "", exitCode: 0 };
      },
      deleteInstance: async (id: string) => { deleted.push(id); },
    } as never,
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await service.start({ originUrl: ORIGIN });
    await vi.waitFor(() => expect(service.get({ originUrl: ORIGIN })?.phase).toBe("failed"));
    expect(service.get({ originUrl: ORIGIN })?.instanceId).toBe("home-1");
  } finally {
    vi.useRealTimers();
    service.dispose();
  }
  expect(deleted).toEqual([]);
});
