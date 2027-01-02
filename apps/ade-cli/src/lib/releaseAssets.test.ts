import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { classifyRemoteUpdateTransportFailure } from "../../../desktop/src/shared/fetchTransportFailure";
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

// Only the redirected HTTPS hop fails. The original URL and any subsequent
// successful download still go through the local server.
async function downloadWithProxyErrors(errors: Error[], ...recovery: Answer[]) {
  const redirect = send(302, "", { location: "https://assets.invalid/signed" });
  const get = vi.spyOn(https, "get").mockImplementation(() => {
    const request = new EventEmitter();
    const error = errors.shift();
    queueMicrotask(() => request.emit("error", error));
    return request as http.ClientRequest;
  });
  try {
    return await download([...errors.map(() => redirect), ...recovery]);
  } finally {
    get.mockRestore();
  }
}

describe("downloadReleaseAsset", () => {
  it("restarts at the original URL after a proxy tunnel timeout and preserves the last error on exhaustion", async () => {
    const timeout = () => Object.assign(new Error("Connection to establish proxy tunnel timed out after 30000ms"), {
      code: "ERR_PROXY_TUNNEL", proxyTunnelTimeout: 30_000,
    });
    expect(classifyRemoteUpdateTransportFailure(timeout())).toBeNull();
    const recovered = await downloadWithProxyErrors([timeout()], send(302, "", { location: "/fresh" }), send(200, "runtime"));
    expect(recovered.requested).toEqual(["/asset", "/asset", "/fresh"]);
    expect(recovered).toMatchObject({ error: null, content: "runtime", files: ["asset.bin"], filesWhileWaiting: [[]] });
    expect(recovered.waits[0]).toBeGreaterThanOrEqual(1_000);
    expect(recovered.waits[0]).toBeLessThanOrEqual(1_250);

    const last = timeout();
    const failed = await downloadWithProxyErrors([timeout(), timeout(), last]);
    expect(failed.error).toBe(last);
    expect(failed.requested).toHaveLength(3);
    expect(failed.waits).toHaveLength(2);
    expect(failed.files).toEqual([]);
  });

  it("does not retry proxy refusals, malformed timeouts or certificate failures", async () => {
    for (const details of [
      { statusCode: 407, proxyTunnelTimeout: 30_000 }, { statusCode: 403 }, { statusCode: 502 },
      { status: 407, proxyTunnelTimeout: 30_000 },
      ...[undefined, 0, -1, NaN, Infinity, "30000"].map((proxyTunnelTimeout) => ({ proxyTunnelTimeout })),
      { code: "ERR_TLS_CERT_ALTNAME_INVALID", proxyTunnelTimeout: 30_000 },
    ]) {
      const error = Object.assign(new Error("connection failed"), { code: "ERR_PROXY_TUNNEL" }, details);
      const result = await downloadWithProxyErrors([error]);
      expect(result.error).toBe(error);
      expect(result.waits).toEqual([]);
      expect(result.requested).toEqual(["/asset"]);
    }
  });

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
