import { parseLoopbackUrl } from "./remoteLoopbackUrl";

/**
 * Where a provider's browser sign-in can be finished from.
 *
 * Pure: no Electron, no Node. The renderer asks it which sign-in methods to
 * offer. The desktop app's callback bridge
 * (`main/services/remoteRuntime/signInCallbackBridge.ts`) asks it about a
 * started sign-in's link.
 */

/** How the browser gets back to the program that started the sign-in. */
export type SignInReturn =
  /** It does not: a page shows a code, or the provider's server is asked. */
  | "any-browser"
  /** To a localhost address that the sign-in link names, on the provider's computer. */
  | "localhost"
  /** Only in a browser on the provider's computer: its program opens one itself and tells no link, or its page is there. */
  | "own-browser";

/** Whether a person at this screen can finish the sign-in. */
export function signInFinishesHere(returns: SignInReturn, from: { isWeb: boolean; remote: boolean }): boolean {
  if (returns === "any-browser") return true;
  // A web page cannot listen on a port.
  if (from.isWeb) return false;
  // For another computer the desktop app listens on the localhost address here and passes the callback on.
  return returns === "localhost" || !from.remote;
}

/** The localhost address a sign-in link sends the browser back to. */
export type SignInCallback = {
  /** As the link names it. A browser may resolve `localhost` to either loopback. */
  host: "localhost" | "127.0.0.1" | "::1";
  port: number;
  path: string;
  /** The link's `state`: the callback must bring the same one. */
  state: string;
  /**
   * The provider answers in the address's `#` part, which a browser never
   * sends. The page at the callback address reads it and posts it back
   * (DigitalOcean's `response_type=token`).
   */
  inFragment: boolean;
};

const CALLBACK_HOSTS: ReadonlyMap<string, SignInCallback["host"]> = new Map([
  ["localhost", "localhost"],
  ["127.0.0.1", "127.0.0.1"],
  ["[::1]", "::1"],
]);

/**
 * The callback of a sign-in link, or null when it does not come back to a
 * localhost address, or cannot be passed on: its page must not be on a
 * localhost itself, and it must name one plain `http` address with its own
 * port, and one `state`.
 */
export function signInCallbackOf(link: string): SignInCallback | null {
  let page: URL;
  let callback: URL;
  if (parseLoopbackUrl(link)) return null;
  try {
    page = new URL(link);
    const addresses = page.searchParams.getAll("redirect_uri");
    if (addresses.length !== 1) return null;
    callback = new URL(addresses[0]!);
  } catch {
    return null;
  }
  const host = CALLBACK_HOSTS.get(callback.hostname);
  const port = Number(callback.port);
  const states = page.searchParams.getAll("state");
  if (callback.protocol !== "http:" || !host || !port || callback.username || callback.password) return null;
  if (states.length !== 1 || !states[0]) return null;
  return {
    host,
    port,
    path: callback.pathname,
    state: states[0],
    inFragment: (page.searchParams.get("response_type") ?? "").split(" ").includes("token"),
  };
}

/** How the browser of a started sign-in gets back, from its link. */
export function signInReturnOf(link: string): SignInReturn {
  if (signInCallbackOf(link)) return "localhost";
  if (parseLoopbackUrl(link)) return "own-browser";
  try {
    return parseLoopbackUrl(new URL(link).searchParams.get("redirect_uri")) ? "own-browser" : "any-browser";
  } catch {
    return "any-browser";
  }
}
