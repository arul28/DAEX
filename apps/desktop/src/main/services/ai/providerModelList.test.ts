import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { loadProviderModelList } from "./providerModelList";

const KEY = "sk-saved-not-a-real-key";
const servers: http.Server[] = [];

/** A provider's server that notes each request's path and key. */
async function startServer(answer: (res: http.ServerResponse, authorization: string) => void) {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.url} ${req.headers.authorization ?? "no key"}`);
    answer(res, req.headers.authorization ?? "");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { requests, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

const listModels = (res: http.ServerResponse) => { res.end(JSON.stringify({ data: [{ id: "gw/large" }, { id: "gw/small" }] })); };

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  })));
});

describe("loadProviderModelList keeps the key at the address it belongs to", () => {
  it("uses the saved key at the address it was saved with", async () => {
    const own = await startServer(listModels);
    const result = await loadProviderModelList({ baseUrl: own.baseUrl, provider: "gw" }, {
      getSavedKey: () => KEY,
      savedEndpoints: () => [own.baseUrl],
    });
    expect(result).toEqual({ ok: true, models: ["gw/large", "gw/small"] });
    expect(own.requests).toEqual([`/v1/models Bearer ${KEY}`]);
  });

  it("asks nothing of another host or path with the saved key", async () => {
    const other = await startServer(listModels);
    const result = await loadProviderModelList({ baseUrl: other.baseUrl, provider: "gw" }, {
      getSavedKey: () => KEY,
      savedEndpoints: () => ["https://gateway.example.com/v1", other.baseUrl.replace("/v1", "/tenant-b/v1"), undefined],
    });
    expect(result.ok).toBe(false);
    expect(other.requests).toEqual([]);
  });

  it("follows no redirect and repeats nothing the server said", async () => {
    const other = await startServer(listModels);
    const redirecting = await startServer((res) => { res.writeHead(307, { location: `${other.baseUrl}/models` }).end(); });
    const echoing = await startServer((res, authorization) => { res.writeHead(401).end(`bad key ${authorization}`); });
    for (const { baseUrl } of [redirecting, echoing]) {
      const result = await loadProviderModelList({ baseUrl, apiKey: KEY }, { getSavedKey: () => null, savedEndpoints: () => [] });
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(KEY);
    }
    expect(other.requests).toEqual([]);
  });
});
