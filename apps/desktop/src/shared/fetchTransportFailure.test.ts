import { describe, expect, it } from "vitest";
import { classifyRemoteUpdateTransportFailure, isTransientNetworkError } from "./fetchTransportFailure";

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

    expect(classifyRemoteUpdateTransportFailure(new Error("net::ERR_CONNECTION_TIMED_OUT"), "https://github.com/releases/latest")).toBe("transient_network");
    expect(classifyRemoteUpdateTransportFailure(new Error("net::ERR_NETWORK_IO_SUSPENDED"), "https://github.com/releases/latest")).toBe("transient_network");
    expect(classifyRemoteUpdateTransportFailure(new Error("net::ERR_SSL_PROTOCOL_ERROR"), "https://github.com/releases/latest")).toBe("transient_network");
    expect(classifyRemoteUpdateTransportFailure(
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("write EPROTO ... SSL routines:ssl3_get_record:wrong version number"), {
          code: "ERR_SSL_WRONG_VERSION_NUMBER",
        }),
      }),
      "https://api.daex.dev/updates/policy",
    )).toBe("transient_network");
    expect(classifyRemoteUpdateTransportFailure(new Error("Request timed out"), "https://github.com/releases/latest")).toBe("transient_network");
    expect(classifyRemoteUpdateTransportFailure(
      new Error("Timed out downloading https://github.com/releases/latest/download/daex.zip"),
      "https://github.com/releases/latest",
    )).toBe("transient_network");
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

    const loopbackTlsCause = Object.assign(new Error("self-signed certificate"), {
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
      cause: new Error("connect 127.0.0.1:8443"),
    });
    expect(classifyRemoteUpdateTransportFailure(loopbackTlsCause)).toBeNull();
    expect(classifyRemoteUpdateTransportFailure(new Error("connect ECONNREFUSED (127.0.0.1:8787)"))).toBeNull();
    expect(classifyRemoteUpdateTransportFailure(new Error("connect ECONNREFUSED 0.0.0.0:8787."))).toBeNull();
    expect(classifyRemoteUpdateTransportFailure(new Error("connect ECONNREFUSED app.localhost:8787"))).toBeNull();

    const http500 = new Error("HTTP 502 Bad Gateway");
    expect(classifyRemoteUpdateTransportFailure(http500, "https://api.daex.dev/updates/policy")).toBeNull();

    const http504Timeout = Object.assign(new Error("HTTP 504: Request timed out"), { statusCode: 504 });
    expect(classifyRemoteUpdateTransportFailure(http504Timeout, "https://api.daex.dev/updates/policy")).toBeNull();

    const httpErrorTimeout = Object.assign(new Error("Request timed out"), { name: "HttpError", statusCode: 504 });
    expect(classifyRemoteUpdateTransportFailure(httpErrorTimeout, "https://api.daex.dev/updates/policy")).toBeNull();

    const jsonError = new SyntaxError('Unexpected token "ECONNRESET" is not valid JSON');
    expect(classifyRemoteUpdateTransportFailure(jsonError, "https://api.daex.dev/updates/policy")).toBeNull();

    const malformedFeed = Object.assign(
      new Error("Cannot parse update info from latest.yml: Request timed out"),
      { code: "ERR_UPDATER_INVALID_UPDATE_INFO" },
    );
    expect(classifyRemoteUpdateTransportFailure(malformedFeed, "https://github.com/releases/latest")).toBeNull();
  });
});

describe("isTransientNetworkError", () => {
  it("recognizes browser/WebKit fetch drops and aborts while rejecting errnos, HTTP errors, loopback, and bugs", () => {
    expect(isTransientNetworkError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isTransientNetworkError(new TypeError("Failed to fetch (api.ade-app.dev)"))).toBe(true);
    expect(isTransientNetworkError(new TypeError("Load failed"))).toBe(true);
    expect(isTransientNetworkError(new TypeError("Load failed (api.ade-app.dev)"))).toBe(true);
    expect(isTransientNetworkError(new TypeError("NetworkError when attempting to fetch resource. (api.ade-app.dev)"))).toBe(true);
    expect(isTransientNetworkError(new Error("The network connection was lost."))).toBe(true);
    expect(isTransientNetworkError(new Error("Could not connect to the server."))).toBe(true);
    expect(isTransientNetworkError(new Error("A server with the specified hostname could not be found."))).toBe(true);
    expect(isTransientNetworkError(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }))).toBe(true);
    expect(isTransientNetworkError(new Error("wrapped", { cause: new TypeError("Failed to fetch") }))).toBe(true);

    // Non-network errnos, TLS verification errors, loopback, unanchored text, HTTP errors, and JS bugs must stay reportable.
    expect(isTransientNetworkError(Object.assign(new Error("missing file"), { code: "ENOENT" }))).toBe(false);
    expect(isTransientNetworkError(Object.assign(new Error("invalid arg"), { code: "ERR_INVALID_ARG_TYPE" }))).toBe(false);
    expect(isTransientNetworkError(Object.assign(new Error("bad cert"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }))).toBe(false);
    expect(isTransientNetworkError(new Error("connect ECONNREFUSED 127.0.0.1:8787"))).toBe(false);
    expect(isTransientNetworkError(new TypeError("Failed to fetch (127.0.0.1)"))).toBe(false);
    expect(isTransientNetworkError(new Error("Texture load failed: bad format"))).toBe(false);
    expect(isTransientNetworkError(new Error("Failed to fetch", { cause: { status: 500 } }))).toBe(false);
    expect(isTransientNetworkError(Object.assign(new Error("HTTP 500 Internal Server Error"), { status: 500 }))).toBe(false);
    expect(isTransientNetworkError(new Error("DAEX Cloud answered 502."))).toBe(false);
    expect(isTransientNetworkError(new Error("Error invoking remote method 'composio:catalog': ComposioAccountError: Upstream failure"))).toBe(false);
    expect(isTransientNetworkError(new Error("Error invoking remote method 'cloud:overview': CloudApiError: Invalid project"))).toBe(false);
    expect(isTransientNetworkError(new Error("Error invoking remote method 'cloud:overview': CloudApiError: DAEX Cloud did not answer in time. Try again."))).toBe(true);
    expect(isTransientNetworkError(new Error("Error invoking remote method 'composio:catalog': TypeError: fetch failed"))).toBe(true);
    expect(isTransientNetworkError(new Error("unavailable: The account directory could not be reached.", { cause: new TypeError("Failed to fetch") }))).toBe(true);
    expect(isTransientNetworkError(new TypeError("Cannot read properties of undefined (reading 'id')"))).toBe(false);
    expect(isTransientNetworkError(new TypeError("Cannot read properties of undefined", { cause: new TypeError("Failed to fetch") }))).toBe(false);
    expect(isTransientNetworkError(Object.assign(new Error("Cannot read properties of undefined"), { name: "TypeError", cause: new TypeError("Failed to fetch") }))).toBe(false);
    expect(isTransientNetworkError(new SyntaxError('Unexpected token "ECONNRESET" in JSON'))).toBe(false);

    // Even when the browser reports offline, HTTP 5xx, IPC/coded non-network errors, non-network errnos, and programming TypeErrors must not be suppressed.
    const originalNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { onLine: false } });
    try {
      expect(isTransientNetworkError(Object.assign(new Error("HTTP 500"), { status: 500 }))).toBe(false);
      expect(isTransientNetworkError(new Error("Account server answered 503."))).toBe(false);
      expect(isTransientNetworkError(new Error("Error invoking remote method 'composio:catalog': ComposioAccountError: Bad gateway"))).toBe(false);
      expect(isTransientNetworkError(new Error("Error invoking remote method 'db:query': SQLITE_CORRUPT"))).toBe(false);
      expect(isTransientNetworkError(new Error("signed_out: Sign in again."))).toBe(false);
      expect(isTransientNetworkError(Object.assign(new Error("Sign in again."), { code: "signed_out" }))).toBe(false);
      expect(isTransientNetworkError(Object.assign(new Error("missing file"), { code: "ENOENT" }))).toBe(false);
      expect(isTransientNetworkError(new TypeError("Cannot read properties of undefined"))).toBe(false);
      expect(isTransientNetworkError(new TypeError("Failed to fetch (api.ade-app.dev)"))).toBe(true);
      expect(isTransientNetworkError(new Error("generic network request failed while offline"))).toBe(true);
    } finally {
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: originalNavigator });
    }
  });
});
