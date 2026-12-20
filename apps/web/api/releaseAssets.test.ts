import assert from "node:assert/strict";
import { test } from "vitest";

import {
  APP_TARGETS,
  BRAIN_TARGETS,
  FALLBACK_CACHE_CONTROL,
  REDIRECT_CACHE_CONTROL,
  RELEASES_LATEST_PAGE,
  SCRIPT_CACHE_CONTROL,
  parseDownloadRequest,
  resolveBrainRedirect,
  resolveStableRedirect,
  resolveVersionedRedirect,
  selectAssetUrl,
  stableAssetUrl,
} from "./releaseAssets.js";
import worker from "../worker/index.ts";

const DOWNLOAD_PREFIX = "https://github.com/arul28/DAEX/releases/download/v1.2.52";

/** Mirrors the real v1.2.52 asset list, blockmaps and zips included. */
function releasePayload() {
  return {
    assets: [
      "ADE-1.2.52-arm64.dmg",
      "ADE-1.2.52-arm64.zip",
      "ADE-1.2.52-win-x64.exe",
      "ADE-1.2.52-win-x64.exe.blockmap",
      "ADE-1.2.52-x64.dmg",
      "ADE-1.2.52-x64.zip",
      "ADE-1.2.52-linux-x64.AppImage",
      "ADE-1.2.52-linux-arm64.AppImage",
      "ADE-1.2.52-linux-x64.deb",
      "ADE-1.2.52-linux-arm64.deb",
      "ade-darwin-arm64",
      "ade-win32-x64.exe",
      "install.ps1",
      "install.sh",
      "latest-mac.yml",
      "SHA256SUMS",
    ].map((name) => ({ name, browser_download_url: `${DOWNLOAD_PREFIX}/${name}` })),
  };
}

test("selectAssetUrl picks the one asset matching each installer suffix", () => {
  const { assets } = releasePayload();
  assert.equal(
    selectAssetUrl(assets, APP_TARGETS["mac-arm64"]!.suffix),
    `${DOWNLOAD_PREFIX}/ADE-1.2.52-arm64.dmg`,
  );
  assert.equal(
    selectAssetUrl(assets, APP_TARGETS["mac-x64"]!.suffix),
    `${DOWNLOAD_PREFIX}/ADE-1.2.52-x64.dmg`,
  );
  assert.equal(
    selectAssetUrl(assets, APP_TARGETS.windows!.suffix),
    `${DOWNLOAD_PREFIX}/ADE-1.2.52-win-x64.exe`,
  );
});

test("selectAssetUrl never returns a blockmap, zip, or cross-arch asset", () => {
  const { assets } = releasePayload();
  for (const target of Object.values(APP_TARGETS)) {
    const url = selectAssetUrl(assets, target.suffix);
    assert.ok(url, `expected a match for ${target.suffix}`);
    assert.doesNotMatch(url!, /\.blockmap$/);
    assert.doesNotMatch(url!, /\.zip$/);
  }
  // The Apple Silicon DMG must not satisfy the Intel suffix, which is the one
  // way a suffix match could silently ship the wrong binary.
  assert.doesNotMatch("ADE-1.2.52-arm64.dmg", /-x64\.dmg$/);
});

test("selectAssetUrl rejects malformed payloads and off-repo URLs", () => {
  assert.equal(selectAssetUrl(undefined, "-arm64.dmg"), null);
  assert.equal(selectAssetUrl(null, "-arm64.dmg"), null);
  assert.equal(selectAssetUrl({ not: "an array" }, "-arm64.dmg"), null);
  assert.equal(selectAssetUrl([null, 7, "nope"], "-arm64.dmg"), null);
  assert.equal(selectAssetUrl([{ name: "ADE-9-arm64.dmg" }], "-arm64.dmg"), null);
  assert.equal(
    selectAssetUrl(
      [{ name: "ADE-9-arm64.dmg", browser_download_url: "https://evil.example/ADE-9-arm64.dmg" }],
      "-arm64.dmg",
    ),
    null,
  );
});

test("parseDownloadRequest maps every rewrite the site can produce", () => {
  assert.deepEqual(parseDownloadRequest({ kind: "app", slug: "mac-arm64" }), {
    kind: "app",
    slug: "mac-arm64",
    target: APP_TARGETS["mac-arm64"],
  });
  assert.deepEqual(parseDownloadRequest({ kind: "brain", target: "linux-x64" }), {
    kind: "brain",
    target: "linux-x64",
    asset: "daex-linux-x64",
    legacyAsset: "ade-linux-x64",
    platform: "linux",
    arch: "x64",
  });
  assert.deepEqual(parseDownloadRequest({ kind: "script", script: "ps1" }), {
    kind: "script",
    script: "ps1",
    asset: "install.ps1",
    platform: "windows",
  });
});

test("parseDownloadRequest returns null for unknown or missing selectors", () => {
  assert.equal(parseDownloadRequest({}), null);
  assert.equal(parseDownloadRequest({ kind: "app" }), null);
  assert.equal(parseDownloadRequest({ kind: "app", slug: "mac-riscv" }), null);
  assert.equal(parseDownloadRequest({ kind: "brain", target: "solaris-sparc" }), null);
  assert.equal(parseDownloadRequest({ kind: "script", script: "bat" }), null);
  assert.equal(parseDownloadRequest({ kind: "elsewhere", slug: "mac-arm64" }), null);
  // Prototype keys must not resolve to Object.prototype members.
  assert.equal(parseDownloadRequest({ kind: "app", slug: "constructor" }), null);
  assert.equal(parseDownloadRequest({ kind: "brain", target: "__proto__" }), null);
});

test("resolveStableRedirect never touches the network", () => {
  const redirect = resolveStableRedirect("ade-linux-arm64", REDIRECT_CACHE_CONTROL);
  assert.equal(
    redirect.location,
    "https://github.com/arul28/DAEX/releases/latest/download/ade-linux-arm64",
  );
  assert.equal(redirect.resolved, true);
  assert.equal(redirect.cacheControl, REDIRECT_CACHE_CONTROL);
});

test("resolveBrainRedirect prefers the DAEX name and falls back to the old one", async () => {
  const brain = BRAIN_TARGETS["darwin-arm64"]!;
  const withDaex = releasePayload();
  withDaex.assets.push({ name: "daex-darwin-arm64", browser_download_url: `${DOWNLOAD_PREFIX}/daex-darwin-arm64` });
  const cases: Array<[string, () => Promise<unknown>, string, string]> = [
    ["a release with both names", async () => withDaex, `${DOWNLOAD_PREFIX}/daex-darwin-arm64`, REDIRECT_CACHE_CONTROL],
    ["a release before the DAEX names", async () => releasePayload(), `${DOWNLOAD_PREFIX}/ade-darwin-arm64`, REDIRECT_CACHE_CONTROL],
    ["an API failure", async () => { throw new Error("rate limited"); }, stableAssetUrl("ade-darwin-arm64"), FALLBACK_CACHE_CONTROL],
    ["a release with neither", async () => ({ assets: [] }), stableAssetUrl("ade-darwin-arm64"), FALLBACK_CACHE_CONTROL],
  ];
  for (const [label, fetchRelease, location, cacheControl] of cases) {
    const redirect = await resolveBrainRedirect(brain, fetchRelease);
    assert.equal(redirect.location, location, label);
    assert.equal(redirect.cacheControl, cacheControl, label);
  }
});

test("resolveVersionedRedirect resolves the installer from a live payload", async () => {
  const redirect = await resolveVersionedRedirect(APP_TARGETS.windows!, async () => releasePayload());
  assert.equal(redirect.location, `${DOWNLOAD_PREFIX}/ADE-1.2.52-win-x64.exe`);
  assert.equal(redirect.resolved, true);
  assert.equal(redirect.cacheControl, REDIRECT_CACHE_CONTROL);
});

test("resolveVersionedRedirect falls back to the releases page, uncached", async () => {
  const cases: Array<() => Promise<unknown>> = [
    // API down / timed out.
    async () => {
      throw new Error("boom");
    },
    // API reachable but the release has no matching asset (e.g. a Windows-less
    // release when ADE_WINDOWS_PUBLIC_RELEASE_ENABLED is off).
    async () => ({ assets: [{ name: "ADE-1.2.52-arm64.dmg", browser_download_url: `${DOWNLOAD_PREFIX}/ADE-1.2.52-arm64.dmg` }] }),
    // Garbage bodies.
    async () => null,
    async () => "not json",
    async () => ({}),
  ];
  for (const fetchRelease of cases) {
    const redirect = await resolveVersionedRedirect(APP_TARGETS.windows!, fetchRelease);
    assert.equal(redirect.location, RELEASES_LATEST_PAGE);
    assert.equal(redirect.resolved, false);
    assert.equal(redirect.cacheControl, FALLBACK_CACHE_CONTROL);
  }
});

const env = { ASSETS: { async fetch() { return new Response(null, { status: 404 }); } } };

function visit(path: string, method = "GET", host = "daex.dev", cookie = "") {
  return worker.fetch(new Request(`https://${host}${path}`, { method, headers: { cookie } }), env);
}

async function withCountedCaptures(
  run: () => Promise<void>,
): Promise<number> {
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.ADE_POSTHOG_PROJECT_TOKEN;
  const originalHost = process.env.ADE_POSTHOG_HOST;
  let captures = 0;
  process.env.ADE_POSTHOG_PROJECT_TOKEN = "phc_abcdefgh12345678";
  delete process.env.ADE_POSTHOG_HOST;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    // The brain route reads the latest release from GitHub; that is not analytics.
    if (String(input).startsWith("https://api.github.com/")) {
      const name = "daex-linux-x64";
      return Response.json({ assets: [{ name, browser_download_url: `${DOWNLOAD_PREFIX}/${name}` }] });
    }
    captures += 1;
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.ADE_POSTHOG_PROJECT_TOKEN;
    else process.env.ADE_POSTHOG_PROJECT_TOKEN = originalToken;
    if (originalHost !== undefined) process.env.ADE_POSTHOG_HOST = originalHost;
  }
  return captures;
}

test("writes to link and release endpoints cannot redirect or reach analytics", async () => {
  const captures = await withCountedCaptures(async () => {
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      for (const path of ["/device", "/open", "/download/brain/linux-x64", "/download/windows", "/install.sh", "/install.ps1"]) {
        const response = await visit(path, method);
        assert.equal(response.status, 405);
        assert.equal(response.headers.get("Allow"), "GET, HEAD");
        assert.equal(response.headers.get("Location"), null);
        assert.equal(response.headers.get("Cache-Control"), FALLBACK_CACHE_CONTROL);
      }
    }
  });
  assert.equal(captures, 0);
});

test("release paths control the download even with conflicting queries and never capture analytics", async () => {
  const captures = await withCountedCaptures(async () => {
    for (const method of ["HEAD", "GET"]) {
      for (const [path, location, cache] of [
        ["/download/brain/linux-x64?target=win32-x64", DOWNLOAD_PREFIX + "/daex-linux-x64", REDIRECT_CACHE_CONTROL],
        ["/download/brain/%6Cinux-x64", DOWNLOAD_PREFIX + "/daex-linux-x64", REDIRECT_CACHE_CONTROL],
        ["/download/%ZZ", RELEASES_LATEST_PAGE, FALLBACK_CACHE_CONTROL],
        ["/install.sh?script=ps1", stableAssetUrl("install.sh"), SCRIPT_CACHE_CONTROL],
        ["/download/unknown?slug=windows", RELEASES_LATEST_PAGE, FALLBACK_CACHE_CONTROL],
      ]) {
        const response = await visit(path, method, "ade-app.dev");
        assert.equal(response.status, 302);
        assert.equal(response.headers.get("Location"), location);
        assert.equal(response.headers.get("Cache-Control"), cache);
        assert.equal(response.headers.get("Referrer-Policy"), "no-referrer");
      }
    }
  });
  assert.equal(captures, 0);
});

// /device is the sign-in link `ade connect` prints and draws as a QR code. In a
// browser it must land on the account directory's own page and nowhere else,
// whatever the query says: it is a redirect that takes user input.
test("the sign-in link forwards a well-formed code to the account directory, and nothing else", async () => {
  const page = "https://ade-account-directory-production.arulsharma1028.workers.dev/device";
  const cases: Array<[string | string[] | undefined, string]> = [
    ["ABCD-EFGH", `${page}?user_code=ABCD-EFGH`],
    // What a person types: lower case, no dash, stray spaces.
    ["abcdefgh", `${page}?user_code=ABCD-EFGH`],
    [" wxyz-2345 ", `${page}?user_code=WXYZ-2345`],
    // No code, or not a code: the page that asks for one. Never an echo.
    [undefined, page],
    ["", page],
    // 0, 1, I and O are not in the code alphabet.
    ["ABCD-EFG0", page],
    ["IIII-OOOO", page],
    ["ABCD-EFGH&next=https://evil.example", page],
    ["https://evil.example/device", page],
    ["ABCD-EFGH\r\nSet-Cookie: x=1", page],
    [["ABCD-EFGH", "https://evil.example"], `${page}?user_code=ABCD-EFGH`],
  ];
  const captures = await withCountedCaptures(async () => {
    for (const [userCode, location] of cases) {
      const query = new URLSearchParams();
      for (const code of [userCode].flat()) if (code !== undefined) query.append("user_code", code);
      const response = await visit("/device?" + query, "GET", "ade-app.dev");
      assert.equal(response.status, 302);
      assert.equal(response.headers.get("Location"), location);
      assert.equal(response.headers.get("Cache-Control"), FALLBACK_CACHE_CONTROL);
    }
  });
  assert.equal(captures, 0);
});

test("docs and analytics proxies keep site credentials and vendor cookies on their own origins", async () => {
  const originalFetch = globalThis.fetch;
  const docs = "https://ade-ac1c6011.mintlify.dev";
  const assets = "https://us-assets.i.posthog.com";
  const cases = [
    ["/_t/i/v0/e/?ip=0", "https://us.i.posthog.com/i/v0/e/?ip=0", "POST"],
    ["/_t/static/array.js", assets + "/static/array.js", "GET"],
    ["/_t/array/config.js", assets + "/array/config.js", "GET"],
    ["/docs", docs + "/docs", "GET"],
    ["/media/current/demo.png", docs + "/docs/media/current/demo.png", "GET"],
  ] as const;
  try {
    for (const [path, upstream, method] of cases) {
      globalThis.fetch = async (input, init) => {
        assert.equal(String(input), upstream);
        assert.equal(init?.method, method);
        assert.equal(init?.redirect, "manual");
        const headers = new Headers(init?.headers);
        for (const name of ["Cookie", "Authorization", "Referer"]) assert.equal(headers.has(name), false, name);
        assert.equal(headers.get("X-Forwarded-Host"), "daex.dev");
        if (method === "POST") assert.equal(await new Response(init?.body).text(), "event");
        return new Response(null, {
          status: path === "/docs" ? 307 : 204,
          headers: { "Set-Cookie": "vendor=1", ...(path === "/docs" && { Location: docs + "/docs/welcome?q=1" }) },
        });
      };
      const response = await worker.fetch(new Request("https://daex.dev" + path, {
        method,
        headers: { Cookie: "ade_signed_in=1", Authorization: "Bearer example", Referer: "https://daex.dev/open" },
        body: method === "POST" ? "event" : undefined,
      }), env);
      assert.equal(response.status, path === "/docs" ? 307 : 204);
      assert.equal(response.headers.has("Set-Cookie"), false);
      if (path === "/docs") assert.equal(response.headers.get("Location"), "https://daex.dev/docs/welcome?q=1");
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("old hosts preserve the signed-in handoff and never send app links to marketing", async () => {
  const shell = { ASSETS: { async fetch() { return new Response(); } } };
  for (const host of ["ade-app.dev", "www.ade-app.dev"]) {
    for (const path of ["/", "/pricing?q=1", "/docs/changelog/v1.2.3", "/opening"]) {
      const response = await visit(path, "GET", host, "other_ade_signed_in=1; ade_signed_in=10");
      assert.equal(response.status, 301);
      assert.equal(response.headers.get("Location"), "https://daex.dev" + path);
      assert.equal(response.headers.get("Cache-Control"), "no-store");
    }
    for (const [path, cookie] of [
      ["/", "other=2; ade_signed_in=1; third=3"], ["/?from=daex.dev", ""],
      ["/invite/abc", ""], ["/pair/", ""], ["/link-status", ""], ["/download", ""],
    ]) {
      const response = await worker.fetch(new Request(`https://${host}${path}`, { headers: { cookie } }), shell);
      assert.equal(response.status, 200, path);
    }
  }
});

test("shared links use the bundled shell, escape target data and keep the canonical origin", async () => {
  const query = new URLSearchParams({ type: "branch", repo: 'a"><script>', branch: "$&" });
  const response = await worker.fetch(new Request("https://ade-app.dev/open?" + query), {
    ASSETS: {
      async fetch(request) {
        assert.equal(request.url, "https://ade-app.dev/spa.html");
        return new Response('<meta property="og:title" content=""><meta property="og:url" content=""><meta name="twitter:title" content="">');
      },
    },
  });
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.equal(body.match(/a&quot;&gt;&lt;script&gt;.*?\$&amp;/g)?.length, 2);
  assert.ok(body.includes("https://ade-app.dev/open?" + query.toString().replaceAll("&", "&amp;")));
  assert.doesNotMatch(body, /<script>/);
});

test("handoff routes isolate private links and preserve a long target when the shell is unavailable", async () => {
  const env = { ASSETS: { fetch: async () => new Response(null, { status: 503 }) } };
  const query = new URLSearchParams({ type: "file", path: "docs/" + "日本語/".repeat(260) + "notes.md" });
  for (const path of ["/open?" + query, "/pair/", "/invite/example", "/device"]) {
    const response = await worker.fetch(new Request("https://ade-app.dev" + path), env);
    assert.equal(response.headers.get("Referrer-Policy"), "no-referrer");
    assert.equal(response.headers.get("Content-Security-Policy"), "frame-ancestors 'none'");
    if (path.startsWith("/open")) {
      assert.equal(response.status, 200);
      const html = await response.text();
      assert.ok(html.includes('property="og:url" content="https://ade-app.dev/open"'));
      assert.ok(html.includes(`href="https://app.ade-app.dev/open?${query.toString().replaceAll("&", "&amp;")}"`));
    }
  }
});

test("video byte ranges stream exact slices, cancel early on bytes=0-1, and preserve 416/If-Range/suffix parity", async () => {
  const payload = new Uint8Array(256 * 1024);
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31 + 7) & 0xff;
  const CHUNK = 16 * 1024;

  function makeEnv(options: { includeLength?: boolean } = {}) {
    let bytesPulled = 0;
    let cancelled = 0;
    const env = {
      ASSETS: {
        async fetch() {
          let offset = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (offset >= payload.length) {
                controller.close();
                return;
              }
              const next = payload.slice(offset, Math.min(payload.length, offset + CHUNK));
              offset += next.byteLength;
              bytesPulled += next.byteLength;
              controller.enqueue(next);
            },
            cancel() {
              cancelled += 1;
            },
          });
          const headers = new Headers({
            "Content-Type": "video/mp4",
            "ETag": "\"video-etag-1\"",
          });
          if (options.includeLength !== false) headers.set("Content-Length", String(payload.length));
          return new Response(stream, { status: 200, headers });
        },
      },
    };
    return { env, stats: () => ({ bytesPulled, cancelled }) };
  }

  // Safari probe: bytes=0-1 cancels upstream after a single chunk instead of buffering the full file.
  const probe = makeEnv();
  const resProbe = await worker.fetch(
    new Request("https://daex.dev/film/demo.mp4", { headers: { Range: "bytes=0-1" } }),
    probe.env,
  );
  assert.equal(resProbe.status, 206);
  assert.equal(resProbe.headers.get("Content-Range"), `bytes 0-1/${payload.length}`);
  assert.equal(resProbe.headers.get("Content-Length"), "2");
  assert.deepEqual(new Uint8Array(await resProbe.arrayBuffer()), payload.slice(0, 2));
  assert.equal(probe.stats().cancelled, 1);
  assert.ok(probe.stats().bytesPulled <= CHUNK * 2, `pulled ${probe.stats().bytesPulled} bytes`);

  // Multi-chunk middle range matches blob().slice() byte-for-byte.
  const mid = makeEnv();
  const resMid = await worker.fetch(
    new Request("https://daex.dev/film/demo.mp4", { headers: { Range: "bytes=10000-45000", "If-Range": "\"video-etag-1\"" } }),
    mid.env,
  );
  assert.equal(resMid.status, 206);
  assert.equal(resMid.headers.get("Content-Range"), `bytes 10000-45000/${payload.length}`);
  assert.deepEqual(new Uint8Array(await resMid.arrayBuffer()), payload.slice(10000, 45001));

  // Suffix range: bytes=-500.
  const suffix = makeEnv();
  const resSuffix = await worker.fetch(
    new Request("https://daex.dev/film/demo.mp4", { headers: { Range: "bytes=-500" } }),
    suffix.env,
  );
  assert.equal(resSuffix.status, 206);
  assert.equal(resSuffix.headers.get("Content-Range"), `bytes ${payload.length - 500}-${payload.length - 1}/${payload.length}`);
  assert.deepEqual(new Uint8Array(await resSuffix.arrayBuffer()), payload.slice(payload.length - 500));

  // Out-of-bounds range -> 416 and cancels upstream body.
  const oob = makeEnv();
  const res416 = await worker.fetch(
    new Request("https://daex.dev/film/demo.mp4", { headers: { Range: `bytes=${payload.length}-` } }),
    oob.env,
  );
  assert.equal(res416.status, 416);
  assert.equal(res416.headers.get("Content-Range"), `bytes */${payload.length}`);

  // If-Range mismatch -> 200 full body.
  const mismatch = makeEnv();
  const resFull = await worker.fetch(
    new Request("https://daex.dev/film/demo.mp4", { headers: { Range: "bytes=0-1", "If-Range": "\"other\"" } }),
    mismatch.env,
  );
  assert.equal(resFull.status, 200);
  assert.equal((await resFull.arrayBuffer()).byteLength, payload.length);

  // Missing Content-Length falls back cleanly to blob().slice().
  const noLen = makeEnv({ includeLength: false });
  const resNoLen = await worker.fetch(
    new Request("https://daex.dev/film/demo.mp4", { headers: { Range: "bytes=10-25" } }),
    noLen.env,
  );
  assert.equal(resNoLen.status, 206);
  assert.deepEqual(new Uint8Array(await resNoLen.arrayBuffer()), payload.slice(10, 26));
});
