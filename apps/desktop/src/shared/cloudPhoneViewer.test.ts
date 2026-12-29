import { describe, expect, it } from "vitest";
import { DEFAULT_ADE_ACCOUNT_DIRECTORY_URL } from "./accountDirectory";
import { CLOUD_PHONE_CONNECT_SOURCES, isCloudPhonePage, readCloudPhoneDirectLink, readCloudPhoneViewUrl } from "./cloudPhoneViewer";

const VIEWER = `${new URL(DEFAULT_ADE_ACCOUNT_DIRECTORY_URL).origin}/cloud/phone/viewer`;
const WHEP = "https://customer-1.cloudflarestream.com/abc/webRTC/play";
const REVYL_BRIDGE_WHEP = "https://revyl-realtime-bridge.revyl.workers.dev/session-1/whep";
const WS = "wss://worker-7.revyl.ai/control?token=t";

function viewer(fields: Record<string, string>, page = VIEWER): string {
  return `${page}#${new URLSearchParams(fields).toString()}`;
}
const direct = (raw: string, allowLoopback = false) => readCloudPhoneDirectLink(raw, { allowLoopback });

describe("a phone link the desktop plays itself", () => {
  it("reads the stream, the input socket, the screen and the ICE servers", () => {
    const ice = [
      { urls: "stun:stun.example:3478" },
      { urls: ["turn:turn.example:3478", "https://not-ice.example"], username: "u", credential: "c" },
      // `RTCPeerConnection` throws on a TURN server with no sign-in.
      { urls: "turns:turn.example:443" },
      "junk",
    ];
    expect(direct(viewer({ whep: WHEP, ws: WS, w: "402", h: "874", ice: JSON.stringify(ice) }))).toEqual({
      whep: WHEP,
      control: WS,
      points: { width: 402, height: 874 },
      iceServers: [
        { urls: ["stun:stun.example:3478"] },
        { urls: ["turn:turn.example:3478"], username: "u", credential: "c" },
      ],
    });
  });

  it("only watches with no input socket, and takes a link with no size or broken ICE", () => {
    expect(direct(viewer({ whep: WHEP, w: "9", h: "abc", ice: "{" }))).toEqual({
      whep: WHEP, control: null, points: null, iceServers: [],
    });
  });

  it.each([
    ["a stream on another host", { whep: "https://evil.example/play", ws: WS }],
    ["a lookalike host", { whep: "https://cloudflarestream.com.evil.example/play", ws: WS }],
    ["a host that only ends alike", { whep: "https://notrevyl.ai/play", ws: WS }],
    ["an unrelated workers.dev host", { whep: "https://evil.workers.dev/play", ws: WS }],
    ["a subdomain of the exact bridge host", { whep: "https://sub.revyl-realtime-bridge.revyl.workers.dev/play", ws: WS }],
    ["a sign-in in the address", { whep: "https://a:b@x.revyl.ai/play", ws: WS }],
    ["another port", { whep: "https://x.revyl.ai:8443/play", ws: WS }],
    ["plain http", { whep: "http://x.revyl.ai/play", ws: WS }],
    ["an input socket on another host", { whep: WHEP, ws: "wss://evil.example/control" }],
    ["a plain socket", { whep: WHEP, ws: "ws://worker-7.revyl.ai/control" }],
    ["no stream", { ws: WS }],
  ])("leaves %s to the isolated page", (_name, fields) => {
    expect(direct(viewer(fields as Record<string, string>))).toBeNull();
  });

  it("accepts Revyl's exact Cloudflare Workers WHEP bridge and never connects anywhere the page policy does not name", () => {
    const allowed = (raw: string) => CLOUD_PHONE_CONNECT_SOURCES.some((source) => {
      const url = new URL(raw);
      if (source.includes("//*")) {
        const [scheme, host] = source.split("//*");
        return url.protocol === scheme && url.hostname.endsWith(host!);
      }
      const exact = new URL(source);
      return url.protocol === exact.protocol && url.hostname === exact.hostname && !url.port;
    });
    const link = direct(viewer({ whep: WHEP, ws: WS }))!;
    expect(allowed(link.whep)).toBe(true);
    expect(allowed(link.control!)).toBe(true);
    const bridge = direct(viewer({ whep: REVYL_BRIDGE_WHEP, ws: WS }))!;
    expect(bridge.whep).toBe(REVYL_BRIDGE_WHEP);
    expect(allowed(bridge.whep)).toBe(true);
    expect(allowed("https://evil.workers.dev/play")).toBe(false);
  });

  it("takes a link from DAEX's viewer page only, and a local one only in a development build", () => {
    expect(direct(viewer({ whep: WHEP }, "https://evil.example/cloud/phone/viewer"))).toBeNull();
    expect(direct(viewer({ whep: WHEP }, "https://nomac.app/simulator-use/view/1"))).toBeNull();
    const local = viewer({ whep: "http://127.0.0.1:9/whep", ws: "ws://127.0.0.1:9/ws" }, "http://127.0.0.1:9/cloud/phone/viewer");
    expect(direct(local)).toBeNull();
    expect(direct(local, true)?.whep).toBe("http://127.0.0.1:9/whep");
  });
});

describe("the pages a phone's view may open", () => {
  const rules = { allowLoopback: false };
  it("takes NoMac's control page and DAEX's viewer page, and nothing alike", () => {
    expect(readCloudPhoneViewUrl("https://nomac.app/simulator-use/view/1#visitor=v", rules)).toBe("https://nomac.app/simulator-use/view/1#visitor=v");
    expect(readCloudPhoneViewUrl(viewer({ whep: WHEP }), rules)).not.toBeNull();
    for (const raw of [
      "https://nomac.app/account", "http://nomac.app/simulator-use/view/1", "https://nomac.app:8443/simulator-use/view/1",
      "https://u:p@nomac.app/simulator-use/view/1", "https://nomac.app.evil.example/simulator-use/view/1",
      "file:///etc/passwd", "javascript:alert(1)", "", null,
    ]) expect([raw, readCloudPhoneViewUrl(raw, rules)]).toEqual([raw, null]);
  });

  it("keeps a page from navigating off them", () => {
    expect(isCloudPhonePage("https://nomac.app/simulator-use/other", rules)).toBe(true);
    expect(isCloudPhonePage("https://evil.example/", rules)).toBe(false);
    expect(isCloudPhonePage("http://127.0.0.1:9/cloud/phone/viewer", rules)).toBe(false);
  });
});
