import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ChatLaunchEvent } from "../../../shared/types";
import { createCloudLaneLaunchService, type CloudLaneLaunchDeps } from "./cloudLaneLaunchService";
import { CANCEL_PIPELINE_WAIT_MS } from "./cloudLaneLaunchSteps";
import HANDED_OFF_RECORD from "./__fixtures__/handedOffCloudLaunch.json";

const LAUNCH_ID = HANDED_OFF_RECORD.snapshot.launchId;
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };

describe("a cloud lane launch before the server has a record", () => {
  it.each(["initial authentication", "retry delay", "token refresh"])("does not send a start after Cancel during %s", async (wait) => {
    const waiting = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const requests: string[] = [];
    let tokenReads = 0;
    const recordsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-lane-launch-"));
    const service = createCloudLaneLaunchService({
      recordsDir,
      logger: quiet,
      emit: (event: ChatLaunchEvent) => {
        if (event.type === "launch-updated" && event.launch.phase === "cancelled") cancelled.resolve();
      },
      creator: {
        client: async () => ({ listInstances: async () => [] }),
        directoryBaseUrl: () => "https://account.test",
        getAccountToken: async (options?: { forceRefresh?: boolean }) => {
          // Sign-in, then the first POST. Leave the separate DELETE free to authenticate.
          tokenReads++;
          if (options?.forceRefresh || (wait === "initial authentication" && tokenReads === 2)) {
            waiting.resolve();
            await cancelled.promise;
          }
          return "token";
        },
        fetch: async (_url: string, init: { method: string }) => {
          requests.push(init.method);
          if (init.method === "DELETE") return new Response(null, { status: 404 });
          return wait === "token refresh"
            ? Response.json({ code: "account_token_stale" }, { status: 401 })
            : new Response(null, { status: 503 });
        },
      },
      sleep: (ms: number) => {
        // Let Cancel wait for the pipeline and leave background cleanup parked.
        if (ms === CANCEL_PIPELINE_WAIT_MS) return new Promise<void>(() => {});
        waiting.resolve();
        return cancelled.promise;
      },
    } as unknown as CloudLaneLaunchDeps);
    try {
      await service.start({
        originUrl: "https://github.com/arul28/ADE.git",
        args: { launchId: LAUNCH_ID, kind: "lane", mode: "background", prompt: "", cloud: { sizeId: "small" } },
      });
      await waiting.promise;
      expect((await service.cancel({ launchId: LAUNCH_ID }))?.phase).toBe("cancelled");
      expect(requests).toEqual(wait === "initial authentication" ? ["DELETE"] : ["POST", "DELETE"]);
    } finally {
      service.dispose();
      fs.rmSync(recordsDir, { recursive: true, force: true });
    }
  });
});
