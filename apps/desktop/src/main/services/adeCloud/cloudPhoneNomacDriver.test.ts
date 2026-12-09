import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CloudPhoneHeld } from "./cloudPhoneDriver";
import { createNomacDriver } from "./cloudPhoneNomacDriver";

/**
 * Two chats share the account's phone, so two builds can reach it at the same
 * moment. A build left running untracked held the phone and the account's
 * build folder, and nothing could cancel it. At most one build runs per phone,
 * and every running build stays cancellable by a newer build or a stop.
 * NoMac is faked at its network boundary; each call answers when the test says.
 */
describe("ADE Cloud iPhone on NoMac: one build at a time per phone", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a second build waits for the first's job, cancels it, and only then runs; a stop cancels the second", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-nomac-driver-test-"));
    dirs.push(dir);
    const file = path.join(dir, "project.tar.gz");
    fs.writeFileSync(file, "packed");

    const events: string[] = [];
    // A build request that went out while an earlier build's job still ran.
    let overlaps = 0;
    const runAnswers: Array<(job: string) => void> = [];
    const cancelledJobs = new Set<string>();
    const statusWaiters = new Map<string, () => void>();
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    const toolText = (text: string) => json({ result: { content: [{ type: "text", text }] } });

    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "PUT") return new Response(null, { status: 200 });
      const route = url.split("/sessions/phone-1")[1] ?? "";
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      if (route === "/sync/upload") return json({ upload_url: "https://upload.example/put" });
      if (route === "/sync/fetch") return json({ state: "done", root: "/work/demo" });
      if (route === "/tools/app_run") {
        if (runAnswers.length > cancelledJobs.size) overlaps += 1;
        events.push("app_run");
        const job = await new Promise<string>((resolve) => runAnswers.push(resolve));
        return toolText(`Building.\nNext: job_status {job_id: "${job}"}`);
      }
      if (route === "/tools/job_status") {
        const job = String(body.job_id);
        // A running job's status waits (NoMac holds it up to 40 s) until the job is cancelled.
        if (!cancelledJobs.has(job)) await new Promise<void>((resolve) => statusWaiters.set(job, resolve));
        return toolText(`Job ${job} cancelled.`);
      }
      if (route === "/tools/job_cancel") {
        const job = String(body.job_id);
        events.push(`cancel ${job}`);
        cancelledJobs.add(job);
        statusWaiters.get(job)?.();
        return toolText("Cancelled.");
      }
      throw new Error(`unexpected call ${init?.method ?? "GET"} ${route}`);
    }) as typeof fetch;

    const driver = createNomacDriver({ fetcher, touched: () => undefined, client: async () => { throw new Error("unused"); } });
    const phone: CloudPhoneHeld = {
      phoneId: "phone-1",
      provider: "nomac",
      token: "token",
      apiBase: "https://nomac.example/api/v1/simulator",
      renewBy: Date.now() + 3_600_000,
      device: "iphone",
      minutes: { included: 100, used: 0, left: 100 },
      checkedAt: Date.now(),
      account: "account-1",
      points: null,
    };
    const input = { project: { file, size: 6, sha256: "a".repeat(64) }, name: "demo" };
    const until = async (done: () => boolean) => {
      for (let turn = 0; turn < 1_000 && !done(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
      expect(done()).toBe(true);
    };

    const settle = async () => {
      for (let turn = 0; turn < 200; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    };

    // The first build's request is out (no job id yet) when a second build starts: the second waits.
    const first = driver.run(phone, input);
    const firstSettled = first.then(() => "answered", (error: { code?: string }) => error.code ?? "failed");
    await until(() => runAnswers.length === 1);
    const second = driver.run(phone, input);
    await settle();
    expect(events).toEqual(["app_run"]);

    // The first names its job: the second cancels it before its own request goes out.
    runAnswers[0]!("job-1");
    await until(() => runAnswers.length === 2);
    expect(events).toEqual(["app_run", "cancel job-1", "app_run"]);
    expect(await firstSettled).toBe("job_cancelled");

    // The second, the one build now running, is what a stop cancels.
    runAnswers[1]!("job-2");
    await until(() => statusWaiters.has("job-2"));
    expect(await driver.cancelRunningJob!(phone)).toBe(true);
    await expect(second).rejects.toMatchObject({ code: "job_cancelled" });
    expect(events).toEqual(["app_run", "cancel job-1", "app_run", "cancel job-2"]);
    expect(overlaps).toBe(0);
  });
});
