import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteCloudAccount } from "../src/cloud/accountDeletion";
import { handleExpoGoFile } from "../src/cloud/phoneExpoGo";
import { buildCloudHarness, DAY, MINUTE, NOW, OTHER, OWNER, seedAccount, type Harness, type Row } from "./cloudAccountHarness";
import { mintToken } from "./jwks";
import { memoryBucket } from "./memoryBucket";

vi.mock("@sentry/cloudflare", async (o) => ({ ...(await o<typeof import("@sentry/cloudflare")>()), captureMessage: vi.fn() }));

const APP = "11111111-1111-4111-8111-111111111111";
const OTHER_APP = "99999999-9999-4999-8999-999999999999";
const MINE = "22222222-2222-4222-8222-222222222222";
const FOREIGN = "33333333-3333-4333-8333-333333333333";
const IPA = "44444444-4444-4444-8444-444444444444";
const SECRET_LINK = "https://builds.example.com/app.zip?X-Amz-Signature=top-secret";
const DIGEST = "d".repeat(64);
const HEX = (letter: string) => letter.repeat(40);
const NOMAC = "https://nomac.app/api/v1/simulator/sessions";

type Build = { app_id: string; metadata?: Row; download_url?: string; package_id?: string };

let clock = NOW;
let tokens: Record<string, string>;
let harness: Harness;
/** The builds Revyl has, the recipe of each start, the runner's status, and how each NoMac install goes. */
let revyl: { builds: Record<string, Build>; recipes: Array<{ build_steps: Array<{ name: string; command: string }>; setup_steps?: Array<{ command: string }>; caches?: Array<{ key: string }> }>; status: Row; down: boolean; oldInstall: Row | null };
let nomac: { starts: Row[]; installs: Array<Row & { key: string | null }>; app: Row | null; refuse: string | null; failWith: string | null };
let logged: string[];

const call = (action: string, body: Row, extra: Row = {}, user = OWNER) =>
  harness.send(user, "POST", "/cloud/phone/call", { action, body, providers: ["nomac", "revyl"], builds: ["expo"], buildCredits: true, ...extra });
const json = async (answer: Response) => ({ status: answer.status, body: await answer.json() as Row & { error?: { code: string; message: string } } });
const choices = { cache_key: "proj-1", expo: true, path: "apps/mobile" };
const source = { ...choices, source_key: `org/x/build-sources/${APP}/a.tar.gz` };
const debug = { configuration: "Debug", dev_client: true };
const lookup = async (args: Row, user = OWNER) => (await json(await call("build.lookup", { ...choices, ...args }, {}, user))).body;
const recorded = () => harness.rows("select configuration, source_fingerprint, native_fingerprint, version_id from cloud_phone_build_cache order by rowid");

/** Runs one build to its end, as DAEX follows it (`read`) or with no DAEX open (the minute tick). */
async function runBuild(args: Row, version: string, { read = true, status = "success" }: { read?: boolean; status?: string } = {}): Promise<void> {
  const started = await json(await call("build.start", { ...source, ...args }));
  expect(started.status).toBe(200);
  revyl.builds[version] ??= { app_id: APP, metadata: { bundle_id: "com.example.app" }, download_url: SECRET_LINK };
  revyl.status = { status, version_id: version, duration_ms: 60_000 };
  clock += MINUTE;
  if (read) await call("build.status", { job: started.body.build_job_id });
  else await harness.tick();
  revyl.status = { status: "queued" };
}

const livePhone = (provider: "nomac" | "revyl", user = OWNER) => harness.insert("cloud_phones", {
  phone_id: `ses_${user}`, user_id: user, device: "iphone", state: "live", created_at: clock, ready_at: clock, updated_at: clock, provider, provider_ref: "run_1", slot: "default",
});

beforeEach(async () => {
  clock = NOW;
  tokens = { [OWNER]: await mintToken({ sub: OWNER }), [OTHER]: await mintToken({ sub: OTHER }) };
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  logged = [];
  for (const method of ["log", "warn", "error", "info"] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
  harness = buildCloudHarness({ getToken: () => tokens[OWNER]!, getClock: () => clock });
  Object.assign(harness.env, { NOMAC_API_KEY: "nmk_test", REVYL_PARTNER_API_KEY: "rvl_test", CLOUD_PHONE_ACCESS: "all", CLOUD_PHONE_REVYL: "on", PRICING_V3: "all", CLOUD_CHAT_MASTER_KEY: btoa("k".repeat(32)) });
  harness.insert("cloud_settings", { key: "free_github_gate", value: "open", updated_at: NOW - DAY });
  harness.insert("cloud_settings", { key: "pricing_v3", value: "all", updated_at: NOW - DAY });
  for (const [user, app] of [[OWNER, APP], [OTHER, OTHER_APP]] as const) {
    seedAccount(harness, user, { plan: "paid", paid_plan: "pro", stripe_status: "active", stripe_customer_id: `cus_${user}`, stripe_subscription_id: `sub_${user}`, extra_enabled: 0 });
    harness.insert("cloud_phone_revyl", { user_id: user, external_id: `ade-${user}`, app_id: app, created_at: clock, updated_at: clock });
  }
  revyl = {
    builds: {
      [MINE]: { app_id: APP, metadata: { bundle_id: "com.example.app" }, download_url: SECRET_LINK },
      [FOREIGN]: { app_id: OTHER_APP, metadata: { bundle_id: "com.other.app" }, download_url: SECRET_LINK },
      [IPA]: { app_id: APP, download_url: "https://builds.example.com/App.ipa?sig=1" },
    },
    recipes: [], status: { status: "queued" }, down: false, oldInstall: null,
  };
  nomac = { starts: [], installs: [], app: null, refuse: null, failWith: null };
  const network = harness.net.fetchStub;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Row : {};
    const session = () => ({ id: `ses_${OWNER}`, state: "ready", device: "iphone", created_at: new Date(clock).toISOString(), ready_at: new Date(clock).toISOString(), app: nomac.app });
    if (url.startsWith("https://nomac.app/")) {
      const key = new Headers(init?.headers).get("idempotency-key");
      if (url === NOMAC && method === "POST") {
        nomac.starts.push(body);
        if (body.app && nomac.refuse) return Response.json({ error: { code: nomac.refuse, message: `Could not read ${(body.app as Row).url}` } }, { status: 400 });
        nomac.app = body.app ? { state: "pending", asked_at: new Date(clock).toISOString() } : null;
        return Response.json({ session: session(), reused: false }, { status: 201 });
      }
      if (url.endsWith("/token")) return Response.json({ token: "nmp_1", expires_at: new Date(clock + 60 * MINUTE).toISOString() });
      if (url.endsWith("/app")) {
        nomac.installs.push({ ...body, key });
        clock += 1000;
        nomac.app = { state: "pending", asked_at: new Date(clock).toISOString() };
        return Response.json({ session: session() }, { status: 202 });
      }
      if (nomac.app && nomac.failWith) nomac.app = { ...nomac.app, state: "failed", error: { code: "app_download_failed", message: nomac.failWith } };
      return Response.json({ session: session() });
    }
    if (!url.startsWith("https://backend.revyl.ai/")) return network(input, init);
    const path = new URL(url).pathname.replace("/api/v1", "");
    if (path.endsWith("/session-credentials")) return Response.json({ credential: { secret: "rvs_test" } }, { status: 201 });
    if (path === "/partner/usage") return Response.json({ meters: [] });
    if (path.endsWith("/usage")) return Response.json({ usage: [] });
    if (path === "/apps/remote") {
      revyl.recipes.push(body.recipe as (typeof revyl.recipes)[number]);
      return Response.json({ build_job_id: crypto.randomUUID() });
    }
    if (path.startsWith("/apps/remote/")) return Response.json(revyl.status);
    // A worker from before `install_async`: that call answers 404 below.
    if (path.endsWith("/install")) return Response.json(revyl.oldInstall, { status: revyl.oldInstall ? 200 : 404 });
    const build = /^\/apps\/builds\/([^/]+)$/.exec(path)?.[1];
    if (build) {
      if (revyl.down) return Response.json({ detail: "busy" }, { status: 503 });
      return revyl.builds[build] ? Response.json(revyl.builds[build]) : Response.json({ detail: "Not Found" }, { status: 404 });
    }
    return Response.json({ detail: "Not Found" }, { status: 404 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Apps go on a phone by their identity", () => {
  it.each([
    { name: "another account's build", artifact: { kind: "simulator", versionId: FOREIGN }, code: "build_not_found" },
    { name: "an install link's .ipa", artifact: { kind: "simulator", versionId: IPA }, code: "build_not_found" },
    { name: "a link beside the identity", artifact: { kind: "simulator", versionId: MINE, url: "https://evil.example/a.zip" }, code: "bad_request" },
    { name: "a link as the identity", artifact: { kind: "simulator", versionId: "https://evil.example/a.zip" }, code: "bad_request" },
    { name: "an Expo Go version that climbs out of the bucket", artifact: { kind: "expo_go", sdkMajor: 58, clientVersion: "../../x" }, code: "bad_request" },
  ])("refuses $name, on a live phone and before a phone starts", async ({ artifact, code }) => {
    const cold = await json(await harness.send(OWNER, "POST", "/cloud/phone", { artifact, providers: ["nomac", "revyl"] }));
    expect(cold.body.error?.code).toBe(code);
    livePhone("nomac");
    const live = await json(await call("app.install_artifact", { artifact }));
    expect(live.body.error?.code).toBe(code);
    expect(nomac).toMatchObject({ starts: [], installs: [] });
  });

  it("refuses a link sent to the phone's own install calls", async () => {
    livePhone("revyl");
    for (const action of ["proxy.install", "proxy.install_async"]) {
      expect((await json(await call(action, { app_url: "https://evil.example/a.zip" }))).body.error?.code).toBe("bad_request");
    }
    const beside = await json(await call("app.install_artifact", { artifact: { kind: "simulator", versionId: MINE }, app_url: "https://evil.example/a.zip" }));
    expect(beside.body.error?.code).toBe("bad_request");
  });

  it("installs on a phone whose worker has no install_async, and says when that phone is gone", async () => {
    livePhone("revyl");
    const artifact = { kind: "simulator", versionId: MINE };
    revyl.oldInstall = { success: true, bundle_id: "com.example.app" };
    expect((await json(await call("app.install_artifact", { artifact }))).body).toMatchObject({ status: "installed", bundle_id: "com.example.app" });
    revyl.oldInstall = null;
    expect((await json(await call("app.install_artifact", { artifact }))).body.error?.code).toBe("phone_not_running");
  });

  it("starts a phone with the app on it, and never shows the link", async () => {
    const answer = await harness.send(OWNER, "POST", "/cloud/phone", { artifact: { kind: "simulator", versionId: MINE }, builds: ["expo"], providers: ["nomac", "revyl"] });
    const text = await answer.text();
    expect(answer.status).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ provider: "nomac", artifact: { status: "pending", bundle_id: "com.example.app" } });
    // The app goes along without `reuse`, which NoMac refuses beside it.
    expect(nomac.starts).toEqual([expect.objectContaining({ app: { url: SECRET_LINK, launch: false } })]);
    expect(nomac.starts[0]).not.toHaveProperty("reuse");
    expect(text).not.toContain("top-secret");
    expect(logged.join("\n")).not.toContain("top-secret");
    expect(JSON.stringify(harness.rows("select * from cloud_phones"))).not.toContain("top-secret");
  });

  it("starts the phone without the app when the link is refused", async () => {
    nomac.refuse = "app_url_refused";
    const answer = await json(await harness.send(OWNER, "POST", "/cloud/phone", { artifact: { kind: "simulator", versionId: MINE }, providers: ["nomac", "revyl"] }));
    expect(answer.status).toBe(200);
    expect(answer.body).not.toHaveProperty("artifact");
    expect(nomac.starts.map((start) => [Boolean(start.app), start.reuse === true])).toEqual([[true, false], [false, true]]);
  });

  it("makes a link that ran out again once, and never twice", async () => {
    livePhone("nomac");
    const artifact = { kind: "simulator", versionId: MINE };
    nomac.failWith = `The download of ${SECRET_LINK} answered 403`;
    const first = await json(await call("app.install_artifact", { artifact }));
    expect(first.body).toMatchObject({ status: "pending" });
    // A status only reads: asked twice, it starts nothing.
    for (let read = 0; read < 2; read += 1) {
      expect((await json(await call("app.install_status", { install_id: first.body.install_id, artifact }))).body).toMatchObject({ status: "failed", needs_new_link: true });
    }
    expect(nomac.installs).toHaveLength(1);
    const second = await json(await call("app.install_artifact", { artifact, install_id: first.body.install_id }));
    expect(second.body.status).toBe("pending");
    expect(second.body.install_id).not.toBe(first.body.install_id);
    const third = await json(await call("app.install_status", { install_id: second.body.install_id, artifact }));
    expect(third.body.status).toBe("failed");
    expect(third.body).not.toHaveProperty("needs_new_link");
    expect((await call("app.install_artifact", { artifact, install_id: second.body.install_id })).status).toBe(400);
    expect(nomac.installs).toHaveLength(2);
    expect(new Set(nomac.installs.map((install) => install.key)).size).toBe(2);
    expect(JSON.stringify([first.body, second.body, third.body, logged])).not.toContain("top-secret");
  });
});

describe("Finished builds are used again", () => {
  it("finds the exact source with no runner and no credits, and only for its own account and choices", async () => {
    await runBuild({ configuration: "Release", source_fingerprint: HEX("a"), native_fingerprint: HEX("b") }, MINE);
    const used = harness.row("select used_milli from cloud_accounts where user_id = ?", OWNER)!.used_milli;
    expect(await lookup({ configuration: "Release", source_fingerprint: HEX("a") })).toMatchObject({ match: "source", version_id: MINE, bundle_id: "com.example.app" });
    for (const other of [{ configuration: "Debug" }, { scheme: "Other" }, { path: "apps/other" }, { xcode: "26.6" }, { cache_key: "proj-2" }, { clean: true }]) {
      expect(await lookup({ configuration: "Release", source_fingerprint: HEX("a"), ...other })).toEqual({ match: null });
    }
    expect(JSON.stringify(harness.rows("select * from cloud_phone_build_cache"))).not.toContain("top-secret");
    expect(revyl.recipes).toHaveLength(1);
    expect(harness.row("select used_milli from cloud_accounts where user_id = ?", OWNER)!.used_milli).toBe(used);
    tokens[OWNER] = tokens[OTHER]!;
    expect(await lookup({ configuration: "Release", source_fingerprint: HEX("a") }, OTHER)).toEqual({ match: null });
  });

  it("keeps a Debug build for new JavaScript, and never gives it to a Release build", async () => {
    await runBuild({ ...debug, source_fingerprint: HEX("a"), native_fingerprint: HEX("b") }, MINE);
    expect(await lookup({ ...debug, source_fingerprint: HEX("c"), native_fingerprint: HEX("b") })).toMatchObject({ match: "native", version_id: MINE });
    expect(await lookup({ ...debug, source_fingerprint: HEX("c"), native_fingerprint: HEX("d") })).toEqual({ match: null });
    expect(await lookup({ configuration: "Debug", source_fingerprint: HEX("a"), native_fingerprint: HEX("b") })).toEqual({ match: null });
    expect(await lookup({ configuration: "Release", source_fingerprint: HEX("a"), native_fingerprint: HEX("b") })).toEqual({ match: null });
  });

  it("puts new JavaScript in a Release app with the same native code, and compiles whole otherwise", async () => {
    const release = { configuration: "Release", native_fingerprint: HEX("b") };
    await runBuild({ ...release, source_fingerprint: HEX("a") }, MINE);
    // New JavaScript needs a build: the old app is never answered as the new one.
    expect(await lookup({ ...release, source_fingerprint: HEX("c") })).toEqual({ match: "shell" });
    const next = "55555555-5555-4555-8555-555555555555";
    await runBuild({ ...release, source_fingerprint: HEX("c") }, next);
    await runBuild({ ...release, source_fingerprint: HEX("e"), native_fingerprint: HEX("f") }, "66666666-6666-4666-8666-666666666666");
    await runBuild({ ...release, source_fingerprint: HEX("c"), clean: true }, next);
    const steps = revyl.recipes.map((recipe) => recipe.build_steps.map((step) => step.name));
    expect(steps).toEqual([["Build the app"], ["Install packages", "Bundle the JavaScript", "Build the app"], ["Build the app"], ["Build the app"]]);
    const shells = revyl.recipes.map((recipe) => recipe.caches?.find((cache) => cache.key.startsWith("shell-"))?.key);
    expect(shells[0]).toBe(shells[1]);
    expect(shells[2]).not.toBe(shells[0]);
    // A clean build uses nothing that was kept.
    expect(revyl.recipes[3]).not.toHaveProperty("caches");
    expect(await lookup({ ...release, source_fingerprint: HEX("c") })).toMatchObject({ match: "source", version_id: next });
    // A clean build of the one source on record for this native code leaves its shell findable.
    await runBuild({ ...release, source_fingerprint: HEX("e"), native_fingerprint: HEX("f"), clean: true }, "66666666-6666-4666-8666-666666666666");
    expect(await lookup({ ...release, source_fingerprint: HEX("d"), native_fingerprint: HEX("f") })).toEqual({ match: "shell" });
    // The runner refuses a longer step.
    for (const step of revyl.recipes.flatMap((recipe) => recipe.build_steps)) expect(new TextEncoder().encode(step.command).length).toBeLessThan(8192);
  });

  it("records a build that nobody followed, and only one that worked and can run on a simulator", async () => {
    await runBuild({ configuration: "Release", source_fingerprint: HEX("a") }, MINE, { read: false });
    expect(recorded()).toEqual([{ configuration: "Release", source_fingerprint: HEX("a"), native_fingerprint: null, version_id: MINE }]);
    await runBuild({ configuration: "Release", source_fingerprint: HEX("b") }, MINE, { status: "failed" });
    await runBuild({ configuration: "Release", source_fingerprint: HEX("c") }, FOREIGN);
    await runBuild({ configuration: "Release", source_fingerprint: HEX("d") }, IPA);
    await runBuild({ configuration: "Release", source_fingerprint: `volatile-${crypto.randomUUID()}` }, MINE);
    expect(recorded()).toHaveLength(1);
    expect(harness.rows("select 1 from cloud_phone_builds where cache_key is not null")).toEqual([]);
  });

  it("forgets a build that is gone or old, but not one that can't be read now", async () => {
    await runBuild({ configuration: "Release", source_fingerprint: HEX("a") }, MINE);
    revyl.down = true;
    expect((await json(await call("build.lookup", { ...choices, configuration: "Release", source_fingerprint: HEX("a") }))).status).toBe(502);
    expect(recorded()).toHaveLength(1);
    revyl.down = false;
    const build = revyl.builds[MINE]!;
    delete revyl.builds[MINE];
    expect(await lookup({ configuration: "Release", source_fingerprint: HEX("a") })).toEqual({ match: null });
    expect(recorded()).toEqual([]);
    revyl.builds[MINE] = build;
    await runBuild({ configuration: "Release", source_fingerprint: HEX("a") }, MINE);
    clock += 29 * DAY;
    expect(await lookup({ configuration: "Release", source_fingerprint: HEX("a") })).toEqual({ match: null });
  });

  it("builds a dev client in the runner's copy only", async () => {
    await runBuild({ ...debug, source_fingerprint: HEX("a") }, MINE);
    const recipe = revyl.recipes[0]!;
    expect(recipe.setup_steps?.[0]?.command).toContain("expo-dev-client@$DC");
    expect(recipe.build_steps[0]?.command).toContain("daex-proj-1");
    // Its packages never reach a Release build's.
    expect(recipe.caches?.map((cache) => cache.key)).toEqual(expect.arrayContaining(["node-proj-1-dev", "pods-proj-1-dev"]));
    expect((await json(await call("build.start", { ...source, configuration: "Release", dev_client: true }))).body.error?.code).toBe("bad_request");
  });

  it("goes with its account", async () => {
    await runBuild({ configuration: "Release", source_fingerprint: HEX("a") }, MINE);
    expect(recorded()).toHaveLength(1);
    await deleteCloudAccount({ ...harness.env, PUSH_RELAY_URL: "https://relay.test", DIRECTORY_AUTH_SECRET: "directory-secret", ACTIVITY_RELAY: { fetch: async () => Response.json({ ok: true }) } } as never, OWNER);
    expect(recorded()).toEqual([]);
  });
});

describe("Expo Go from DAEX's own bucket", () => {
  const publish = async (versions: Row) => {
    const bucket = memoryBucket();
    await bucket.put(`expo-go/ios/58/58.0.9/${DIGEST}.app.zip`, "the app");
    await bucket.put("expo-go/ios/58/manifest.json", JSON.stringify({ sdkMajor: 58, latest: "58.0.9", versions }));
    harness.env.EXPO_GO = bucket;
  };

  it("offers none before the bucket is filled, and none whose file is missing", async () => {
    expect((await json(await call("expo_go.resolve", { sdk_major: 58 }))).body).toEqual({ available: false, sdk_major: 58 });
    await publish({ "58.0.9": { sha256: "e".repeat(64), size: 7 } });
    expect((await json(await call("expo_go.resolve", { sdk_major: 58 }))).body).toEqual({ available: false, sdk_major: 58 });
    expect((await json(await call("expo_go.resolve", { sdk_major: 57 }))).body).toEqual({ available: false, sdk_major: 57 });
    const start = await json(await harness.send(OWNER, "POST", "/cloud/phone", { artifact: { kind: "expo_go", sdkMajor: 58, clientVersion: "58.0.9" }, providers: ["nomac"] }));
    expect(start.body.error?.code).toBe("artifact_not_found");
    expect(nomac.starts).toEqual([]);
  });

  it("gives the phone a link that opens that one file for a short time", async () => {
    await publish({ "58.0.9": { sha256: DIGEST, size: 7 } });
    expect((await json(await call("expo_go.resolve", { sdk_major: 58 }))).body).toEqual({ available: true, sdk_major: 58, client_version: "58.0.9", bundle_id: "host.exp.Exponent", digest: DIGEST, size: 7 });
    livePhone("nomac");
    const answer = await json(await call("app.install_artifact", { artifact: { kind: "expo_go", sdkMajor: 58, clientVersion: "58.0.9" } }));
    expect(answer.body).toMatchObject({ status: "pending", bundle_id: "host.exp.Exponent" });
    const link = new URL(String(nomac.installs[0]!.url));
    expect(link.protocol).toBe("https:");
    expect(JSON.stringify([answer.body, logged])).not.toContain(link.searchParams.get("sig"));
    const get = async (url: URL | string, at = clock) => (await handleExpoGoFile(new Request(url, { method: "HEAD" }), harness.env, at)).status;
    expect(await get(link)).toBe(200);
    expect(await get(link, clock + 31 * MINUTE)).toBe(404);
    const later = new URL(link);
    later.searchParams.set("exp", String(Number(link.searchParams.get("exp")) + 3600));
    expect(await get(later)).toBe(404);
    expect(await get(String(link).replace("/58.0.9/", "/58.0.8/"))).toBe(404);
  });
});
