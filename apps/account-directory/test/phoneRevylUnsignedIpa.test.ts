import { afterEach, describe, expect, it, vi } from "vitest";
import {
  revylUnsignedIpaRecipe,
  routeRevylBuildDownloadUrl,
  routeRevylUnsignedIpa,
  unsignedIpaCommand,
} from "../src/cloud/phoneRevylUnsignedIpa";
import type { CloudEnv } from "../src/cloud/store";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

const APP_ID = "11111111-1111-4111-8111-111111111111";
const VERSION_ID = "22222222-2222-4222-8222-222222222222";
const JOB_ID = "33333333-3333-4333-8333-333333333333";

function makeFakeDb() {
  const builds = new Map<string, { id: string; user_id: string; job: string; ended_at: number | null }>();
  const db = {
    prepare(sql: string) {
      let binds: unknown[] = [];
      return {
        bind(...args: unknown[]) {
          binds = args;
          return this;
        },
        async first<T>() {
          if (sql.includes("from cloud_phone_revyl")) {
            return {
              user_id: "user-1",
              external_id: "ade-user-1",
              app_id: APP_ID,
            } as T;
          }
          if (sql.includes("from cloud_phone_builds")) {
            const active = [...builds.values()].find((b) => b.ended_at === null);
            return (active ?? null) as T;
          }
          return null as T;
        },
        async all<T>() {
          return { results: [] as T[] };
        },
        async run() {
          if (sql.startsWith("insert into cloud_phone_builds")) {
            const hasActive = [...builds.values()].some((b) => b.ended_at === null);
            if (hasActive) return { meta: { changes: 0 } };
            const id = String(binds[0]);
            builds.set(id, { id, user_id: String(binds[1]), job: "unknown", ended_at: null });
            return { meta: { changes: 1 } };
          }
          if (sql.startsWith("delete from cloud_phone_builds")) {
            const id = String(binds[0]);
            const deleted = builds.delete(id);
            return { meta: { changes: deleted ? 1 : 0 } };
          }
          if (sql.includes("update cloud_phone_builds set job = ?")) {
            const job = String(binds[0]);
            const id = String(binds[1]);
            const row = builds.get(id);
            if (row) row.job = job;
            return { meta: { changes: row ? 1 : 0 } };
          }
          return { meta: { changes: 0 } };
        },
      };
    },
  };
  return { db, builds };
}

function makeEnv(db: unknown): CloudEnv {
  return {
    DB: db,
    REVYL_PARTNER_API_KEY: "partner-secret",
  } as unknown as CloudEnv;
}

function mockRevylFetch(handler: (url: string) => Response): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/session-credentials")) {
      return new Response(
        JSON.stringify({ credential: { secret: "ws-session-secret", expires_at: new Date(Date.now() + 3600_000).toISOString() } }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    return handler(url);
  });
}

describe("phoneRevylUnsignedIpa contract", () => {
  it("builds an unsigned arm64 iphoneos recipe that preserves hand-edited ios/ and strips __MACOSX/._*", () => {
    const cmd = unsignedIpaCommand({
      sub: "apps/mobile",
      scheme: "DemoApp",
      configuration: "Release",
      clean: false,
      expo: true,
    });

    // Preserves hand-edited ios/ by only running expo prebuild when no .xcodeproj exists.
    expect(cmd).toContain("find ios -maxdepth 1 -name '*.xcodeproj'");
    expect(cmd).toContain("prebuild --platform ios --no-install");
    expect(cmd).toContain("pod install");
    // Compiles unsigned ARM64 device build (no Apple Developer account / signing).
    expect(cmd).toContain("-sdk iphoneos");
    expect(cmd).toContain('xcodebuild "$@" -scheme "$SCHEME"');
    expect(cmd).not.toContain("PROJECT_ARGS");
    expect(cmd).toContain("-destination 'generic/platform=iOS'");
    expect(cmd).toContain("ARCHS=arm64");
    expect(cmd).toContain('CODE_SIGN_IDENTITY=""');
    expect(cmd).toContain("CODE_SIGNING_REQUIRED=NO");
    expect(cmd).toContain("CODE_SIGNING_ALLOWED=NO");
    // Packages Payload/*.app into build/App.ipa without __MACOSX or ._*.
    expect(cmd).toContain("COPYFILE_DISABLE=1 zip -r -y -q \"$ROOT/build/App.ipa\" Payload");
    expect(cmd).toContain("'__MACOSX/*'");
    expect(cmd).toContain("'._*'");

    const recipe = revylUnsignedIpaRecipe(APP_ID, {
      sub: ".",
      scheme: null,
      configuration: "Release",
      clean: false,
      expo: false,
      image: "ios-macos-26-xcode-27.2",
      cacheKey: "proj1",
      lockfiles: [],
    });
    expect(recipe.profile).toBe("ade-unsigned-ipa");
    expect(recipe.artifacts).toEqual([{ name: "ipa", path: "build/App.ipa", type: "ipa" }]);
    expect(recipe).not.toHaveProperty("secret_refs");
  });

  it("starts unsigned .ipa build without Apple Developer secrets and unclaims on 4xx refusal", async () => {
    const { db, builds } = makeFakeDb();
    const env = makeEnv(db);

    // Rejects prebuilt flag.
    const prebuiltRes = await routeRevylUnsignedIpa(
      env,
      "user-1",
      {
        action: "build.unsigned_ipa",
        body: { source_key: `org/build-sources/${APP_ID}/src.tar.gz`, prebuilt: true },
      },
      1_700_000_000_000,
      { refusal: async () => null, onEnded: async () => undefined },
    );
    expect(prebuiltRes.status).toBe(400);

    // 4xx refusal from Revyl unclaims the build slot cleanly.
    globalThis.fetch = mockRevylFetch(() => new Response(JSON.stringify({ detail: "bad recipe" }), { status: 422 }));
    const refusedRes = await routeRevylUnsignedIpa(
      env,
      "user-1",
      {
        action: "build.unsigned_ipa",
        body: { source_key: `org/build-sources/${APP_ID}/src.tar.gz`, expo: true },
      },
      1_700_000_000_000,
      { refusal: async () => null, onEnded: async () => undefined },
    );
    expect(refusedRes.status).toBe(422);
    expect(builds.size).toBe(0);

    // Successful start claims, records build_job_id, and enforces remaining runner maxSeconds cap.
    let capturedTimeoutSeconds: unknown = null;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/session-credentials")) {
        return new Response(
          JSON.stringify({ credential: { secret: "ws-session-secret", expires_at: new Date(Date.now() + 3600_000).toISOString() } }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (init?.body) {
        const parsed = JSON.parse(String(init.body)) as { timeout_seconds?: unknown };
        capturedTimeoutSeconds = parsed.timeout_seconds;
      }
      return new Response(JSON.stringify({ build_job_id: JOB_ID }), { status: 200 });
    });
    const okRes = await routeRevylUnsignedIpa(
      env,
      "user-1",
      {
        action: "build.unsigned_ipa",
        body: { source_key: `org/build-sources/${APP_ID}/src.tar.gz`, expo: false },
      },
      1_700_000_000_000,
      { allowance: async () => ({ refusal: null, maxSeconds: 180 }), onEnded: async () => undefined },
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ build_job_id: JOB_ID });
    expect(capturedTimeoutSeconds).toBe(180);
    expect([...builds.values()][0]?.job).toBe(JOB_ID);
  });

  it("enforces app_id tenant isolation on build.download_url", async () => {
    const { db } = makeFakeDb();
    const env = makeEnv(db);

    // Another app's version must be rejected with 404.
    globalThis.fetch = mockRevylFetch(() => new Response(JSON.stringify({
      app_id: "99999999-9999-4999-8999-999999999999",
      download_url: "https://s3.test/other.ipa",
    }), { status: 200 }));
    const foreign = await routeRevylBuildDownloadUrl(
      env,
      "user-1",
      { action: "build.download_url", body: { version_id: VERSION_ID } },
      1_700_000_000_000,
    );
    expect(foreign.status).toBe(404);

    // Own app's version returns signed download_url + bundle_id.
    globalThis.fetch = mockRevylFetch((url) => {
      expect(url).toContain(`/apps/builds/${VERSION_ID}?include_download_url=true`);
      return new Response(JSON.stringify({
        app_id: APP_ID,
        download_url: "https://s3.test/signed/App.ipa",
        metadata: { bundle_id: "dev.daex.demo" },
      }), { status: 200 });
    });
    const owned = await routeRevylBuildDownloadUrl(
      env,
      "user-1",
      { action: "build.download_url", body: { version_id: VERSION_ID } },
      1_700_000_000_000,
    );
    expect(owned.status).toBe(200);
    expect(await owned.json()).toEqual({
      version_id: VERSION_ID,
      download_url: "https://s3.test/signed/App.ipa",
      bundle_id: "dev.daex.demo",
    });

    // Missing `download_url` must fail with 502 instead of picking an unrelated HTTPS metadata field.
    globalThis.fetch = mockRevylFetch(() => new Response(JSON.stringify({
      app_id: APP_ID,
      docs_url: "https://docs.example.com/unrelated",
    }), { status: 200 }));
    const missingArtifact = await routeRevylBuildDownloadUrl(
      env,
      "user-1",
      { action: "build.download_url", body: { version_id: VERSION_ID } },
      1_700_000_000_000,
    );
    expect(missingArtifact.status).toBe(502);
  });
});
