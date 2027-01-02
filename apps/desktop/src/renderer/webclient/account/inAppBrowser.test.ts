import { describe, expect, it, vi } from "vitest";
import { androidChromeIntentUrl, isAndroidUserAgent, isEmbeddedInAppBrowser } from "./inAppBrowser";

describe("inAppBrowser Google OAuth guard", () => {
  it.each([
    ["iOS X/Twitter", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Twitter for iPhone"],
    ["iOS X/ token", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 X/10.74"],
    ["Facebook FBAN", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/480.0.0.0]"],
    ["Facebook FBAV", "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 [FBAV/480.0]"],
    ["Instagram", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 350.0.0"],
    ["LinkedIn", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [LinkedInApp]/9.30"],
    ["Android WebView wv", "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36"],
    ["any other iOS app's web view", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148"],
  ])("detects embedded webview: %s", (_label, ua) => {
    expect(isEmbeddedInAppBrowser(ua)).toBe(true);
  });

  it.each([
    ["macOS Chrome", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"],
    ["iOS Safari", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"],
    ["iOS Chrome", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1"],
    ["Android Chrome", "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"],
    ["Firefox", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:132.0) Gecko/20100101 Firefox/132.0"],
    ["Electron desktop", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ADE/1.2.200 Chrome/134.0.0.0 Electron/35.0.0 Safari/537.36"],
  ])("does not flag standard browser: %s", (_label, ua) => {
    expect(isEmbeddedInAppBrowser(ua)).toBe(false);
  });

  it("leaves Google on in a web app on the iPhone's Home Screen", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { standalone: true });
    expect(isEmbeddedInAppBrowser("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148")).toBe(false);
    vi.unstubAllGlobals();
  });

  it("builds a safe Android Chrome intent URL only for http/https URLs", () => {
    expect(isAndroidUserAgent("Mozilla/5.0 (Linux; Android 14; Pixel 8; wv)")).toBe(true);
    expect(isAndroidUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)")).toBe(false);

    expect(androidChromeIntentUrl("https://app.daex.dev/sign-in?foo=1#frag")).toBe(
      "intent://app.daex.dev/sign-in?foo=1#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=https%3A%2F%2Fapp.daex.dev%2Fsign-in%3Ffoo%3D1%23frag;end",
    );
    expect(androidChromeIntentUrl("javascript:alert(1)")).toBeNull();
    expect(androidChromeIntentUrl("not-a-url")).toBeNull();
  });
});
