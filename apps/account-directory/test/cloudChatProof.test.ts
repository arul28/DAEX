import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCloudApiClient, setCloudApiMachineIdentity } from "../../desktop/src/shared/cloudApiClient";
import { CLOUD_CHAT_MAX_ACCOUNT_BYTES, CLOUD_CHAT_PROOF_MAX_BYTES, CLOUD_CHAT_PROOF_MAX_PER_CHAT } from "../src/cloud/contract";
import { handleCloudRequest } from "../src/cloud/routes";
import { buildCloudHarness, INSTANCE, NOW, OTHER, OWNER, SECOND, seedAccount, seedComputer, type Harness } from "./cloudAccountHarness";
import { mintToken } from "./jwks";
import { memoryBucket } from "./memoryBucket";

let harness: Harness;
let tokens: Record<string, string>;
const originalFetch = globalThis.fetch;

beforeEach(async () => {
  tokens = { [OWNER]: await mintToken({ sub: OWNER }), [OTHER]: await mintToken({ sub: OTHER }) };
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  harness = buildCloudHarness({ getToken: (caller) => tokens[caller], getClock: () => NOW });
  harness.env.CLOUD_CHAT_MASTER_KEY = Buffer.alloc(32, 9).toString("base64");
  harness.env.CLOUD_CHATS = memoryBucket();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  globalThis.fetch = originalFetch;
});

const savePart = (instanceId: string, key: string) => harness.send(OWNER, "PUT", "/cloud/chats/" + key + "/c1/parts/1", {
  instanceId, text: "{}\n", row: { lastSeq: 1, laneId: "5d1e8a3c-2b4f-4e6a-9c7d-1f0b3a5e8c21", projectKey: "github.com/acme/widgets", provider: "claude", model: "claude-sonnet" },
});

const rawPut = (path: string, body: Uint8Array, headers: Record<string, string>, caller: string) =>
  handleCloudRequest(new Request("https://directory.test" + path, {
    method: "PUT",
    headers: { authorization: "Bearer " + tokens[caller], "content-type": "application/octet-stream", "content-length": String(body.byteLength), ...headers },
    body: body as BodyInit,
  }), harness.env);

describe("a saved chat's proof", () => {
  const bytesOf = (...parts: Array<number[] | string>) => new Uint8Array(parts.flatMap((part) => (typeof part === "string" ? [...new TextEncoder().encode(part)] : part)));
  const PNG = bytesOf([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "secret-pixels");
  const WEBP = bytesOf("RIFF", [0x10, 0, 0, 0], "WEBPVP8 still-frame");
  const proofPath = (chat = "c1", artifact = "shot-1") => `/cloud/chats/key-a/${chat}/proof/${artifact}`;
  const putProof = (body: Uint8Array, options: { headers?: Record<string, string>; path?: string; caller?: string } = {}) =>
    rawPut(options.path ?? proofPath(), body, { "x-ade-instance": INSTANCE, ...options.headers }, options.caller ?? OWNER);
  const prefix = () => (harness.row("select r2_key from cloud_chat_copies where chat_id = 'c1'") as { r2_key: string }).r2_key;
  const copyBytes = () => (harness.row("select bytes from cloud_chat_copies where chat_id = 'c1'") as { bytes: number }).bytes;
  const proofObjects = async () => (await harness.env.CLOUD_CHATS!.list({ prefix: `${prefix()}proof/` })).objects;
  const codeOf = async (response: Response) => ((await response.json().catch(() => ({}))) as { error?: { code?: string } }).error?.code ?? null;

  beforeEach(async () => {
    seedAccount(harness, OWNER);
    seedComputer(harness, { machine_key: "key-a" });
    expect((await savePart(INSTANCE, "key-a")).status).toBe(200);
  });

  it("lets a registered helper fill only missing pictures on the same saved copy", async () => {
    const list = () => harness.send(OWNER, "GET", "/cloud/chats/key-a/c1/proof");
    const { copy, artifactIds } = await (await list()).json() as { copy: string; artifactIds: string[] };
    expect(artifactIds).toEqual([]);
    const headers = { "x-ade-machine-key": "studio", "x-ade-proof-copy": copy };
    expect((await rawPut(proofPath(), PNG, headers, OWNER)).status).toBe(404);
    harness.insert("machines", { user_id: OWNER, machine_key: "studio", last_seen_at: NOW });
    const client = createCloudApiClient({
      baseUrl: "https://directory.test",
      accessToken: () => tokens[OWNER],
      fetch: (url, init) => handleCloudRequest(new Request(url, init), harness.env),
    });
    setCloudApiMachineIdentity({ machineKey: () => "studio" });
    try {
      const target = await client.savedChatProofList("key-a", "c1");
      expect(target).toEqual({ machineKey: "key-a", copy, artifactIds: [] });
      if (!target?.copy) throw new Error("Expected a saved copy");
      await client.putHelperProof(target.machineKey, "c1", "shot-1", target.copy, PNG, "image/png");
      expect(await client.savedChatProofList("key-a", "still-running")).toEqual({ machineKey: "key-a", copy: null, artifactIds: [] });
      expect(await client.savedChatProofList("studio", "personal")).toBeNull();
    } finally {
      setCloudApiMachineIdentity(null);
    }
    const picture = await client.savedChatProof("key-a", "c1", "shot-1");
    expect(picture?.source).toBe("image");
    expect(new Uint8Array(picture!.bytes)).toEqual(PNG);
    expect(await (await list()).json()).toEqual({ machineKey: "key-a", copy, artifactIds: ["shot-1"] });
    const after = copyBytes();
    expect((await rawPut(proofPath(), WEBP, headers, OWNER)).status).toBe(200);
    expect(copyBytes()).toBe(after);
    expect(new Uint8Array(await (await harness.send(OWNER, "GET", proofPath())).arrayBuffer())).toEqual(PNG);
    expect((await harness.send(OWNER, "DELETE", "/cloud/chats/key-a/c1")).status).toBe(200);
    expect((await savePart(INSTANCE, "key-a")).status).toBe(200);
    expect((await rawPut(proofPath(), PNG, headers, OWNER)).status).toBe(404);
    expect(await proofObjects()).toEqual([]);
  });

  it("is sealed, counted against the account, read back with a fixed picture type, written once, and goes with the chat", async () => {
    const before = copyBytes();
    expect((await putProof(PNG)).status).toBe(200);
    const [stored] = await proofObjects();
    // Sealed: the stored object holds none of the picture, and its size counts on the chat's copy.
    const sealed = await harness.env.CLOUD_CHATS!.get(stored!.key);
    expect(Buffer.from(await sealed!.arrayBuffer()).includes(Buffer.from("secret-pixels"))).toBe(false);
    expect(copyBytes()).toBe(before + stored!.size);
    // The same picture again writes nothing.
    expect((await putProof(PNG)).status).toBe(200);
    expect(copyBytes()).toBe(before + stored!.size);
    const read = await harness.send(OWNER, "GET", proofPath());
    expect([read.status, read.headers.get("content-type"), read.headers.get("x-content-type-options"), read.headers.get("content-disposition"), read.headers.get("x-ade-proof-source")])
      .toEqual([200, "image/png", "nosniff", "inline", "image"]);
    // A decrypted picture never sits in a shared cache.
    expect(read.headers.get("cache-control")).toMatch(/\bprivate\b/);
    expect(new Uint8Array(await read.arrayBuffer())).toEqual(PNG);
    // A video's still, as WebP: the type follows the bytes, never the request's own content type.
    expect((await putProof(WEBP, { headers: { "x-ade-proof-source": "video", "content-type": "text/html" }, path: proofPath("c1", "rec-1") })).status).toBe(200);
    const still = await harness.send(OWNER, "GET", proofPath("c1", "rec-1"));
    expect([still.headers.get("content-type"), still.headers.get("x-ade-proof-source")]).toEqual(["image/webp", "video"]);
    // Another chat that quotes the picture reads it too; its own copy never holds it.
    seedComputer(harness, { instance_id: SECOND, machine_key: "key-b" });
    expect((await savePart(SECOND, "key-b")).status).toBe(200);
    const quoted = await harness.send(OWNER, "GET", "/cloud/chats/key-b/c1/proof/shot-1");
    expect(quoted.status).toBe(200);
    expect(new Uint8Array(await quoted.arrayBuffer())).toEqual(PNG);
    // The chat's delete takes its proof with it.
    expect(await (await harness.send(OWNER, "DELETE", "/cloud/chats/key-a/c1")).json()).toEqual({ deleted: true });
    expect((await harness.send(OWNER, "GET", proofPath())).status).toBe(404);
    expect((await harness.env.CLOUD_CHATS!.list({ prefix: "chats/" })).objects.filter((object) => object.key.includes("/proof/"))).toEqual([]);
  });

  const fillChat = async () => {
    for (let index = 0; index < CLOUD_CHAT_PROOF_MAX_PER_CHAT; index += 1) await harness.env.CLOUD_CHATS!.put(`${prefix()}proof/old-${index}`, "x");
  };
  it("reserves the last picture while a helper write is still in flight", async () => {
    await fillChat();
    const bucket = harness.env.CLOUD_CHATS!;
    await bucket.delete(`${prefix()}proof/old-0`);
    const { copy } = await (await harness.send(OWNER, "GET", "/cloud/chats/key-a/c1/proof")).json() as { copy: string };
    harness.insert("machines", { user_id: OWNER, machine_key: "studio", last_seen_at: NOW });
    const headers = { "x-ade-machine-key": "studio", "x-ade-proof-copy": copy };
    const put = bucket.put.bind(bucket);
    let racing: string | null = null;
    bucket.put = (async (...args: Parameters<R2Bucket["put"]>) => {
      bucket.put = put;
      racing = await codeOf(await rawPut(proofPath("c1", "other"), PNG, headers, OWNER));
      return put(...args);
    }) as R2Bucket["put"];
    expect((await rawPut(proofPath(), PNG, headers, OWNER)).status).toBe(200);
    expect(racing).toBe("proof_limit");
    expect(await proofObjects()).toHaveLength(CLOUD_CHAT_PROOF_MAX_PER_CHAT);
    expect((await putProof(WEBP)).status).toBe(200);
  });

  it("refunds a lost create on a copy moved during the write", async () => {
    const before = copyBytes();
    const bucket = harness.env.CLOUD_CHATS!;
    seedComputer(harness, { instance_id: SECOND, machine_key: "key-b" });
    bucket.put = (async (): Promise<R2Object | null> => {
      expect((await harness.send(OWNER, "POST", "/cloud/chats/key-a/c1/move", { instanceId: SECOND, toMachineKey: "key-b" })).status).toBe(200);
      return null;
    }) as R2Bucket["put"];
    expect(await codeOf(await putProof(PNG))).toBe("sequence_conflict");
    expect(harness.rows("select machine_key, bytes, proof_count from cloud_chat_copies"))
      .toEqual([{ machine_key: "key-b", bytes: before, proof_count: 0 }]);
  });

  const fillAccount = async () => {
    harness.exec("update cloud_chat_copies set bytes = ? where chat_id = 'c1'", CLOUD_CHAT_MAX_ACCOUNT_BYTES);
  };
  it.each<[string, (() => Promise<void>) | null, () => Promise<Response>, number, string]>([
    ["from another account's caller", null, () => putProof(PNG, { caller: OTHER }), 404, "not_found"],
    ["from no computer of the account", null, () => putProof(PNG, { headers: { "x-ade-instance": "notmybox99" } }), 404, "not_found"],
    ["for a chat with no saved copy", null, () => putProof(PNG, { path: proofPath("c-none") }), 404, "copy_not_found"],
    ["an SVG", null, () => putProof(bytesOf('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), 415, "proof_unsupported"],
    ["HTML named as a picture", null, () => putProof(bytesOf("<html><body>hi</body></html>"), { headers: { "content-type": "image/png" } }), 415, "proof_unsupported"],
    ["an empty body", null, () => putProof(new Uint8Array(0)), 400, "bad_request"],
    ["past the size cap", null, () => putProof(bytesOf([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "x".repeat(CLOUD_CHAT_PROOF_MAX_BYTES))), 413, "proof_too_large"],
    ["past the chat's most pictures", fillChat, () => putProof(PNG), 409, "proof_limit"],
    ["past the account's saved bytes", fillAccount, () => putProof(PNG), 413, "account_full"],
    ["a read by another account", async () => { expect((await putProof(PNG)).status).toBe(200); }, () => harness.send(OTHER, "GET", proofPath()), 404, "not_found"],
  ])("%s is refused and stores nothing", async (_label, setup, request, status, code) => {
    await setup?.();
    const objectsBefore = (await proofObjects()).length;
    const bytesBefore = copyBytes();
    const response = await request();
    expect([response.status, await codeOf(response)]).toEqual([status, code]);
    expect((await proofObjects()).length).toBe(objectsBefore);
    expect(copyBytes()).toBe(bytesBefore);
  });
});
