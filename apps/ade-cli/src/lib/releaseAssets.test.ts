import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { downloadReleaseAsset } from "./releaseAssets";

const cleanups: Array<() => Promise<unknown> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Answer = (response: http.ServerResponse) => void;

const send = (status: number, body = "", headers: http.OutgoingHttpHeaders = {}): Answer => (response) => {
  response.writeHead(status, headers).end(body);
};

/** Serves `answers` in order, one per request, and downloads `/asset` from it. */
async function download(answers: Answer[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-release-assets-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const requested: string[] = [];
  const server = http.createServer((request, response) => {
    requested.push(request.url ?? "");
    const answer = answers.shift();
    if (answer) answer(response);
    else response.writeHead(418).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));

  const waits: number[] = [];
  const filesWhileWaiting: string[][] = [];
  // The wait between two tries is this file's only timer: note it, and end it at once.
  const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms: number) => {
    waits.push(ms);
    filesWhileWaiting.push(fs.readdirSync(dir));
    setImmediate(run);
  }) as unknown as typeof setTimeout);
  const outPath = path.join(dir, "asset.bin");
  const error = await downloadReleaseAsset(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}/asset`,
    outPath,
  ).then(() => null, (caught: Error) => caught).finally(() => timers.mockRestore());
  return {
    error,
    requested,
    waits,
    filesWhileWaiting,
    files: fs.readdirSync(dir),
    content: fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8") : null,
  };
}

describe("downloadReleaseAsset", () => {
  it("tries a failing server three times, backing off or waiting as long as it asks, and starts each try from the original URL", async () => {
    const redirect = send(302, "", { location: "/signed" });
    const recovered = await download([
      redirect, send(500),
      redirect, send(503, "", { "retry-after": "7" }),
      redirect, send(200, "runtime"),
    ]);
    expect(recovered).toMatchObject({ error: null, content: "runtime", files: ["asset.bin"] });
    expect(recovered.requested).toEqual(["/asset", "/signed", "/asset", "/signed", "/asset", "/signed"]);
    expect(recovered.waits[0]).toBeGreaterThanOrEqual(1_000);
    expect(recovered.waits[0]).toBeLessThan(2_000);
    expect(recovered.waits[1]).toBe(7_000);

    const down = await download([send(502), send(504), send(429)]);
    expect(down.error).toMatchObject({ name: "ReleaseAssetDownloadError", statusCode: 429 });
    expect(down.requested).toHaveLength(3);
    expect(down.files).toEqual([]);
  });

  it("removes the partial file of a dropped download before it starts again", async () => {
    const result = await download([
      (response) => {
        response.writeHead(200, { "content-length": "1000" });
        response.write("half", () => response.destroy());
      },
      send(200, "whole"),
    ]);
    expect(result).toMatchObject({ error: null, content: "whole", files: ["asset.bin"], filesWhileWaiting: [[]] });
  });

  it("fails at once when another try can't help", async () => {
    for (const answer of [send(404), send(403), send(503, "", { "retry-after": "3600" })]) {
      const refused = await download([answer]);
      expect(refused.error).toMatchObject({ name: "ReleaseAssetDownloadError" });
      expect(refused.requested).toHaveLength(1);
      expect(refused.waits).toEqual([]);
    }
  });
});
