import { describe, expect, it } from "vitest";
import { classifyRemoteUpdateTransportFailure } from "./fetchTransportFailure";

describe("classifyRemoteUpdateTransportFailure", () => {
  it("classifies remote network resets and timeouts as transient_network", () => {
    const reset = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    expect(classifyRemoteUpdateTransportFailure(reset, "https://api.daex.dev/updates/policy")).toBe("transient_network");

    const undiciSocket = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
    });
    expect(classifyRemoteUpdateTransportFailure(undiciSocket, "https://api.daex.dev/updates/policy")).toBe("transient_network");

    const chromium = new Error("net::ERR_NETWORK_CHANGED");
    expect(classifyRemoteUpdateTransportFailure(chromium, "https://github.com/releases/latest")).toBe("transient_network");
  });

  it("classifies client-side TLS cert verification failures as tls_verification", () => {
    const altname = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("Hostname/IP does not match certificate's altnames"), {
        code: "ERR_TLS_CERT_ALTNAME_INVALID",
      }),
    });
    expect(classifyRemoteUpdateTransportFailure(altname, "https://api.daex.dev/updates/policy")).toBe("tls_verification");

    const selfSigned = Object.assign(new Error("self-signed certificate"), {
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
    expect(classifyRemoteUpdateTransportFailure(selfSigned, "https://api.daex.dev/updates/policy")).toBe("tls_verification");
  });

  it("returns null for loopback URLs, HTTP 5xx, and non-transport bugs", () => {
    const reset = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    expect(classifyRemoteUpdateTransportFailure(reset, "http://127.0.0.1:4321/updates/policy")).toBeNull();
    expect(classifyRemoteUpdateTransportFailure(reset, "http://127.0.0.2:4321/updates/policy")).toBeNull();
    expect(classifyRemoteUpdateTransportFailure(reset, "http://localhost:4321/updates/policy")).toBeNull();
    expect(classifyRemoteUpdateTransportFailure(reset, "http://localhost.:4321/updates/policy")).toBeNull();
    expect(classifyRemoteUpdateTransportFailure(reset, "http://[::1]:4321/updates/policy")).toBeNull();

    const http500 = new Error("HTTP 502 Bad Gateway");
    expect(classifyRemoteUpdateTransportFailure(http500, "https://api.daex.dev/updates/policy")).toBeNull();

    const jsonError = new SyntaxError('Unexpected token "ECONNRESET" is not valid JSON');
    expect(classifyRemoteUpdateTransportFailure(jsonError, "https://api.daex.dev/updates/policy")).toBeNull();
  });
});
