/**
 * Approves a one-time sign-in link (`/device/approve`, or a server launch's
 * join) on a machine with nobody at it: the computer of a server launch
 * joining its account (`cloudBootLaunch.ts`), and a cloud machine approving
 * the sign-in of a machine it made itself (cloudBrainMaker.ts decides when).
 * One implementation for both; it lives in the CLI so a brain with no desktop
 * code path still has it.
 *
 * The link is a Clerk sign-in ticket on Clerk's hosted page
 * (`accounts.…/sign-in?__clerk_ticket=…&redirect_url=<oauth authorize>`).
 * From a datacenter address that page is behind a Cloudflare bot check
 * ("Just a moment…", Turnstile) that a headless browser often can't pass in
 * time, and the join then fell back to a person. So the link is first
 * completed without a browser (`approveSignInLinkDirectly`): the same ticket
 * sign-in through Clerk's Frontend API, which answers these computers, then
 * the authorize step with that session, then the account service's
 * `/device/callback`. A headless Chromium is the fallback, only while the
 * ticket is unused. Either path only takes a link on the hosts this machine
 * already signs in with: its Clerk issuer's accounts and Frontend API hosts
 * and the account directory it talks to.
 *
 * It never types or clicks. A page that stops on something a person has to
 * confirm ends it as `closed`, and the caller falls back to the sign-in link
 * for the person.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { killWindowsProcessTree, killWindowsProcessTreeAsync } from "../../../../desktop/src/main/services/shared/processExecution";
import { signalProcessGroup } from "../../../../desktop/src/main/services/shared/childProcessTree";
import type { CloudApprovalWindowResult } from "../../../../desktop/src/shared/adeCloud";

/** How the approval ended; the same values as the desktop's window (`CloudApprovalWindowResult`). */
export type HeadlessApprovalResult = CloudApprovalWindowResult;

type Logger = {
  info?(event: string, meta?: Record<string, unknown>): void;
  warn?(event: string, meta?: Record<string, unknown>): void;
};

const POLL_MS = 1_000;
/** A whole approval takes a few seconds; this bounds a page that never ends. */
const HEADLESS_APPROVAL_TIMEOUT_MS = 2 * 60_000;
/** No page change for this long, and not done: the page waits on a person. */
const STALLED_PAGE_MS = 25_000;
const DEVTOOLS_WAIT_MS = 20_000;
const POLL_READ_TIMEOUT_MS = 5_000;

function chromiumCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const configured = env.ADE_HEADLESS_CHROMIUM?.trim();
  if (configured) return [configured];
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
  }
  if (platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter((root): root is string => Boolean(root));
    return roots.flatMap((root) => [
      path.join(root, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(root, "Chromium", "Application", "chrome.exe"),
    ]);
  }
  return ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"];
}

/** The Chromium (or Chrome) this machine can run headless, or null. */
export function findHeadlessChromium(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const candidate of chromiumCandidates(platform, env)) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Not installed there.
    }
  }
  return null;
}

/**
 * The user agent a visible Chrome of the same version sends. Headless
 * Chromium names itself "HeadlessChrome", and the sign-in pages answer that
 * name with a bot challenge that only a person can pass.
 */
function visibleChromeUserAgent(platform: NodeJS.Platform, version: string): string {
  const system = platform === "darwin"
    ? "Macintosh; Intel Mac OS X 10_15_7"
    : platform === "win32"
      ? "Windows NT 10.0; Win64; x64"
      : "X11; Linux x86_64";
  return `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`;
}

const FALLBACK_CHROME_VERSION = "140.0.0.0";

async function readChromiumVersion(binary: string): Promise<string> {
  return await new Promise((resolve) => {
    const child = spawn(binary, ["--version"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let out = "";
    // A binary that never answers must not hold the approval.
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      resolve(FALLBACK_CHROME_VERSION);
    }, DEVTOOLS_WAIT_MS);
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
    child.on("error", () => { clearTimeout(timer); resolve(FALLBACK_CHROME_VERSION); });
    child.on("close", () => { clearTimeout(timer); resolve(/(\d+\.\d+\.\d+\.\d+)/.exec(out)?.[1] ?? FALLBACK_CHROME_VERSION); });
  });
}

type DevtoolsTarget = { type?: string; url?: string; title?: string; webSocketDebuggerUrl?: string };

/**
 * Sends the tab to `url` over the DevTools protocol. Not `/json/new?<url>`:
 * that endpoint re-reads the query, which breaks the nested, encoded
 * `redirect_url` the one-time link carries, and the sign-in then ends on the
 * site's home page instead of the account service's callback.
 */
async function navigateTab(webSocketUrl: string, url: string): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = new WebSocket(webSocketUrl);
    const timer = setTimeout(() => { socket.terminate(); resolve(false); }, DEVTOOLS_WAIT_MS);
    const done = (ok: boolean) => {
      clearTimeout(timer);
      socket.close();
      resolve(ok);
    };
    socket.on("open", () => socket.send(JSON.stringify({ id: 1, method: "Page.navigate", params: { url } })));
    socket.on("message", (data) => {
      try {
        const reply = JSON.parse(String(data)) as { id?: number; error?: unknown; result?: { errorText?: string } };
        if (reply.id === 1) done(!reply.error && !reply.result?.errorText);
      } catch {
        // Not the reply.
      }
    });
    socket.on("error", () => done(false));
  });
}

/**
 * Opens `url` in a throwaway headless Chromium profile and waits for the
 * account service's `/device/callback` page. `signed_in` when it says so;
 * `closed` when the page stopped on something only a person can do, failed,
 * or Chromium could not run; `timed_out` past the bound; `cancelled` on
 * `signal`.
 */
export async function approveInHeadlessChromium(args: {
  url: string;
  binary: string;
  signal: AbortSignal;
  logger?: Logger;
  platform?: NodeJS.Platform;
}): Promise<HeadlessApprovalResult> {
  const platform = args.platform ?? process.platform;
  const logger = args.logger ?? {};
  if (args.signal.aborted) return "cancelled";
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "ade-sign-in-"));
  const version = await readChromiumVersion(args.binary);
  const child = spawn(args.binary, [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-blink-features=AutomationControlled",
    // A container (the provider sandbox) has no user namespaces for Chromium's
    // own sandbox. The page is the account's sign-in, in a profile that is
    // deleted when this ends.
    ...(platform === "linux" ? ["--no-sandbox"] : []),
    `--user-data-dir=${profile}`,
    `--user-agent=${visibleChromeUserAgent(platform, version)}`,
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    // Only DevTools on 127.0.0.1 from this machine talks to it.
    "--remote-allow-origins=http://127.0.0.1",
  ], {
    stdio: ["ignore", "ignore", "pipe"],
    detached: platform !== "win32",
    windowsHide: true,
  });

  const killTreeSync = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (platform === "win32") {
      if (typeof child.pid === "number") killWindowsProcessTree(child.pid);
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      return;
    }
    if (typeof child.pid === "number") {
      try {
        signalProcessGroup(child.pid, "SIGKILL");
        return;
      } catch { /* fall through */ }
    }
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  };

  let cleaned = false;
  const cleanupOnExit = () => {
    if (cleaned) return;
    cleaned = true;
    killTreeSync();
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch { /* best effort on exit */ }
  };
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    process.removeListener("exit", cleanupOnExit);
    // Non-blocking kill during normal completion/cancel so Windows `taskkill`
    // never blocks the event loop; `cleanupOnExit` keeps the sync path for exit.
    if (child.exitCode === null && child.signalCode === null) {
      if (platform === "win32" && typeof child.pid === "number") {
        void killWindowsProcessTreeAsync(child.pid).finally(() => {
          try { child.kill("SIGKILL"); } catch { /* already gone */ }
        });
      } else {
        killTreeSync();
      }
    }
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // Retry shortly in case Chromium is still releasing a file handle on Windows.
      setTimeout(() => fs.rm(profile, { recursive: true, force: true }, () => undefined), 2_000).unref?.();
    }
  };
  process.once("exit", cleanupOnExit);

  try {
    const port = await new Promise<number | null>((resolve) => {
      let stderr = "";
      let done = false;
      let timer: NodeJS.Timeout | null = null;
      const finish = (value: number | null) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        args.signal.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const onAbort = () => finish(null);
      if (args.signal.aborted) {
        finish(null);
        return;
      }
      args.signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => finish(null), DEVTOOLS_WAIT_MS);
      const onStderr = (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
        const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr);
        if (match) {
          // Only the port was wanted: stop keeping Chromium's output.
          child.stderr.off("data", onStderr);
          child.stderr.resume();
          finish(Number(match[1]));
        }
      };
      child.stderr.on("data", onStderr);
      child.on("error", () => finish(null));
      child.on("exit", () => finish(null));
    });
    if (args.signal.aborted) return "cancelled";
    if (!port) {
      logger.warn?.("cloud.headless_approval_no_browser", { binary: path.basename(args.binary) });
      return "closed";
    }
    const devtools = `http://127.0.0.1:${port}`;
    // Bounded like every other DevTools read: a server that never answers ends as `closed`.
    const tab = await fetch(`${devtools}/json/new?about:blank`, { method: "PUT", signal: AbortSignal.any([args.signal, AbortSignal.timeout(DEVTOOLS_WAIT_MS)]) })
      .then((response) => (response.ok ? response.json() as Promise<DevtoolsTarget> : null))
      .catch(() => null);
    // Never the URL itself in a log: it carries a one-time sign-in ticket.
    if (!tab?.webSocketDebuggerUrl || !(await navigateTab(tab.webSocketDebuggerUrl, args.url))) {
      logger.warn?.("cloud.headless_approval_open_failed", { tab: Boolean(tab) });
      return "closed";
    }
    const startedAt = Date.now();
    let lastPage = "";
    let lastChangeAt = Date.now();
    for (;;) {
      if (args.signal.aborted) return "cancelled";
      if (Date.now() - startedAt > HEADLESS_APPROVAL_TIMEOUT_MS) return "timed_out";
      // Each read is bounded, so a DevTools server that stops answering can't hold the loop past its timeout.
      const targets = await fetch(`${devtools}/json/list`, { signal: AbortSignal.any([args.signal, AbortSignal.timeout(POLL_READ_TIMEOUT_MS)]) })
        .then((response) => response.json() as Promise<DevtoolsTarget[]>)
        .catch(() => [] as DevtoolsTarget[]);
      const page = targets.find((target) => target.type === "page" && target.url && target.url !== "about:blank");
      if (page?.url) {
        let host = "";
        let pathname = "";
        try {
          const parsed = new URL(page.url);
          host = parsed.host;
          pathname = parsed.pathname;
        } catch {
          // Not a URL yet.
        }
        const at = `${host}${pathname}`;
        if (at !== lastPage) {
          lastPage = at;
          lastChangeAt = Date.now();
          logger.info?.("cloud.headless_approval_page", { host, path: pathname });
        }
        if (pathname === "/device/callback" && page.title) {
          if (/signed in/i.test(page.title)) return "signed_in";
          logger.warn?.("cloud.headless_approval_callback_failed", { title: page.title.slice(0, 80) });
          return "closed";
        }
        if (Date.now() - lastChangeAt > STALLED_PAGE_MS) {
          logger.warn?.("cloud.headless_approval_stalled", { host, path: pathname });
          return "closed";
        }
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  } finally {
    cleanup();
  }
}

/** Each request of the direct approval; the whole thing takes about a second. */
const DIRECT_STEP_TIMEOUT_MS = 20_000;
/** Redirects followed from the authorize step to the account service's callback. */
const DIRECT_MAX_REDIRECTS = 8;
/** Transient edge/origin blips (e.g. Cloudflare 522, 502/503/504, 429, network timeout) retried per step. */
const DIRECT_STEP_ATTEMPTS = 3;
const DIRECT_RETRY_BASE_MS = 1_000;

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * The direct approval's answer.
 * - `unused`: stopped deterministically before the ticket was spent (untrusted
 *   link or non-transient refusal), so a browser may still open the same link.
 * - `transient`: Step 1 or Step 2 failed transiently (5xx/429/408/network or
 *   mid-body stream drop) after retries; caller should retry automatic join
 *   with a fresh device sign-in instead of asking a person.
 */
export type DirectApprovalResult = "signed_in" | "closed" | "cancelled" | "unused" | "transient";

/**
 * Where this machine's sign-in links may lead, from the config it already
 * signs in with: its Clerk issuer (`CLERK_ISSUER`, ADE production by default)
 * and the account directory it talks to.
 */
export type SignInLinkTrust = { clerkIssuer: string; directoryBaseUrl: string | null };

type TrustedSignInLink = {
  ticket: string;
  /** The hosted sign-in page's origin, sent as the ticket POST's `origin`. */
  accountsOrigin: string;
  authorize: URL;
  clerkOrigin: string;
  callback: URL;
};

/**
 * Clerk's hosted pages for a Frontend API host: `clerk.<domain>` serves
 * `accounts.<domain>`, and a development instance's
 * `<slug>.clerk.accounts.dev` serves `<slug>.accounts.dev`.
 */
function accountsHostForClerkHost(host: string): string | null {
  const devSuffix = ".clerk.accounts.dev";
  if (host.endsWith(devSuffix) && host.length > devSuffix.length) return `${host.slice(0, -devSuffix.length)}.accounts.dev`;
  if (host.startsWith("clerk.") && host.length > "clerk.".length) return `accounts.${host.slice("clerk.".length)}`;
  return null;
}

/**
 * The link's parts, or null unless every host in it is one this machine
 * trusts: the sign-in page on the account's Clerk accounts host, the
 * authorize step on its Clerk Frontend API host, and the callback on the
 * account directory this machine talks to. Nothing is sent for a null.
 */
function trustedSignInLink(url: string, trust: SignInLinkTrust): TrustedSignInLink | null {
  try {
    const clerk = new URL(trust.clerkIssuer);
    const directory = new URL(trust.directoryBaseUrl ?? "");
    const accountsHost = accountsHostForClerkHost(clerk.hostname.toLowerCase());
    if (!accountsHost) return null;
    const accountsOrigin = `${clerk.protocol}//${accountsHost}${clerk.port ? `:${clerk.port}` : ""}`;
    const link = new URL(url);
    const ticket = link.searchParams.get("__clerk_ticket");
    const authorize = new URL(link.searchParams.get("redirect_url") ?? "");
    const callback = new URL(authorize.searchParams.get("redirect_uri") ?? "");
    const trusted = Boolean(ticket)
      && link.origin === accountsOrigin && link.pathname.replace(/\/$/, "") === "/sign-in"
      && authorize.origin === clerk.origin && authorize.pathname === "/oauth/authorize"
      && callback.origin === directory.origin && callback.pathname === "/device/callback";
    return trusted ? { ticket: ticket!, accountsOrigin, authorize, clerkOrigin: clerk.origin, callback } : null;
  } catch {
    return null;
  }
}

function resolveTrustedSignInLink(url: string, trust: () => SignInLinkTrust, logger: Logger): TrustedSignInLink | null {
  let resolved: TrustedSignInLink | null = null;
  try {
    resolved = trustedSignInLink(url, trust());
  } catch {
    resolved = null;
  }
  if (!resolved) {
    let host: string | null = null;
    try {
      host = new URL(url).host;
    } catch {
      // Not a URL at all.
    }
    logger.warn?.("cloud.sign_in_link_untrusted", { host });
  }
  return resolved;
}

/**
 * Completes a sign-in link without a browser: the ticket sign-in through
 * Clerk's Frontend API, the OAuth authorize step with the session it made,
 * and the account service's `/device/callback`, which approves the device
 * sign-in exactly as the page does. Only a link whose hosts are all trusted
 * (`trustedSignInLink`) is followed, and only through Clerk's own host to
 * that callback; Clerk's cookies only ever go back to Clerk's host. Never the
 * link, ticket or code in a log.
 */
export async function approveSignInLinkDirectly(args: {
  url: string;
  signal: AbortSignal;
  trust: () => SignInLinkTrust;
  logger?: Logger;
  sleep?: (ms: number) => Promise<void>;
}): Promise<DirectApprovalResult> {
  const logger = args.logger ?? {};
  if (args.signal.aborted) return "cancelled";
  const trusted = resolveTrustedSignInLink(args.url, args.trust, logger);
  if (!trusted) return "unused";
  const { ticket, authorize, callback } = trusted;
  const clerk = trusted.clerkOrigin;
  const step = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(DIRECT_STEP_TIMEOUT_MS)]);
  const wait = (ms: number) => (args.sleep ? args.sleep(ms) : sleepAbortable(ms, args.signal));
  const cookies = new Map<string, string>();
  const keepCookies = (response: Response) => {
    for (const line of response.headers.getSetCookie?.() ?? []) {
      const pair = line.split(";")[0] ?? "";
      const at = pair.indexOf("=");
      if (at > 0) cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1));
    }
  };
  const cookieHeader = () => [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");

  type FetchStepResult =
    | { kind: "ok"; response: Response; sawTransient: boolean }
    | { kind: "cancelled" }
    | { kind: "network" }
    | { kind: "http"; status: number };

  const fetchStepWithRetry = async (
    targetUrl: string,
    init: Omit<RequestInit, "redirect" | "signal">,
    onRetry: (attempt: number, detail: { status: number } | { reason: "network" }) => void,
  ): Promise<FetchStepResult> => {
    let sawTransient = false;
    for (let attempt = 1; attempt <= DIRECT_STEP_ATTEMPTS; attempt += 1) {
      if (args.signal.aborted) return { kind: "cancelled" };
      let res: Response;
      try {
        res = await fetch(targetUrl, { ...init, redirect: "manual", signal: step(args.signal) });
      } catch {
        if (args.signal.aborted) return { kind: "cancelled" };
        sawTransient = true;
        if (attempt < DIRECT_STEP_ATTEMPTS) {
          onRetry(attempt, { reason: "network" });
          await wait(DIRECT_RETRY_BASE_MS * attempt);
          continue;
        }
        return { kind: "network" };
      }
      if (isTransientHttpStatus(res.status)) {
        await res.body?.cancel().catch(() => undefined);
        sawTransient = true;
        if (attempt < DIRECT_STEP_ATTEMPTS) {
          onRetry(attempt, { status: res.status });
          await wait(DIRECT_RETRY_BASE_MS * attempt);
          continue;
        }
        return { kind: "http", status: res.status };
      }
      return { kind: "ok", response: res, sawTransient };
    }
    return { kind: "network" };
  };

  // 1. The ticket sign-in, as Clerk's hosted page sends it. Retry transient
  // edge/origin errors (e.g. Cloudflare 522, 5xx, 429, network blip) before giving up.
  const signInStep = await fetchStepWithRetry(
    `${clerk}/v1/client/sign_ins`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", origin: trusted.accountsOrigin },
      body: new URLSearchParams({ strategy: "ticket", ticket }).toString(),
    },
    (attempt, detail) => logger.warn?.("cloud.direct_approval_sign_in_retry", { host: authorize.host, attempt, ...detail }),
  );
  if (signInStep.kind === "cancelled") return "cancelled";
  if (signInStep.kind === "network") {
    logger.warn?.("cloud.direct_approval_unreachable", { host: authorize.host });
    return "transient";
  }
  if (signInStep.kind === "http") {
    logger.warn?.("cloud.direct_approval_sign_in_refused", { status: signInStep.status, signIn: null });
    return "transient";
  }
  const signIn = signInStep.response;
  keepCookies(signIn);
  let signInBodyFailed = false;
  const signedIn = await signIn.json().catch(() => {
    signInBodyFailed = true;
    return null;
  }) as { response?: { status?: unknown }; status?: unknown } | null;
  if (args.signal.aborted) return "cancelled";
  const signInStatus = signedIn?.response?.status ?? signedIn?.status;
  if (!signIn.ok || signInStatus !== "complete" || cookies.size === 0) {
    // If an earlier attempt hit a transient error (or a 200 body dropped mid-stream), the one-time
    // ticket may already be spent — surface as transient so the caller mints a fresh join cleanly.
    logger.warn?.("cloud.direct_approval_sign_in_refused", { status: signIn.status, signIn: typeof signInStatus === "string" ? signInStatus : null });
    return signInStep.sawTransient || (signInBodyFailed && signIn.ok) ? "transient" : "unused";
  }

  // 2. The authorize step with that session, to the account service's callback.
  let next = authorize;
  for (let hop = 0; hop < DIRECT_MAX_REDIRECTS; hop += 1) {
    if (args.signal.aborted) return "cancelled";
    const isCallback = next.origin === callback.origin && next.pathname === callback.pathname;
    const hopStep = await fetchStepWithRetry(
      next.toString(),
      { headers: next.origin === clerk ? { cookie: cookieHeader() } : {} },
      (attempt, detail) => logger.warn?.("cloud.direct_approval_step_retry", { host: next.host, path: next.pathname, attempt, ...detail }),
    );
    if (hopStep.kind === "cancelled") return "cancelled";
    if (hopStep.kind === "network") {
      logger.warn?.("cloud.direct_approval_step_failed", { host: next.host, path: next.pathname });
      return "transient";
    }
    if (hopStep.kind === "http") {
      if (isCallback) {
        logger.warn?.("cloud.direct_approval_callback_failed", { status: hopStep.status, title: "" });
      } else {
        logger.warn?.("cloud.direct_approval_stopped", { host: next.host, path: next.pathname, status: hopStep.status });
      }
      return "transient";
    }
    const response = hopStep.response;
    if (next.origin === clerk) keepCookies(response);
    if (isCallback) {
      let callbackBodyFailed = false;
      const html = await response.text().catch(() => {
        callbackBodyFailed = true;
        return "";
      });
      if (args.signal.aborted) return "cancelled";
      const title = /<title>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() ?? "";
      if (response.status === 200 && /signed in/i.test(title)) return "signed_in";
      logger.warn?.("cloud.direct_approval_callback_failed", { status: response.status, title: title.slice(0, 80) });
      // A prior transient error or mid-stream drop on the callback may have consumed oauth_state_hash:
      // surface as transient so the caller polls for the completed session and otherwise rejoins cleanly.
      return hopStep.sawTransient || (callbackBodyFailed && response.status === 200) ? "transient" : "closed";
    }
    const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    if (!location) {
      await response.body?.cancel().catch(() => undefined);
      // Clerk answered with a page (a consent or a challenge): only a person goes on from here,
      // unless a prior transient error left Clerk's one-time handshake returning 4xx.
      logger.warn?.("cloud.direct_approval_stopped", { host: next.host, path: next.pathname, status: response.status });
      return hopStep.sawTransient && response.status >= 400 ? "transient" : "closed";
    }
    try {
      next = new URL(location, next);
    } catch {
      return "closed";
    }
    // Only Clerk's own host, or the trusted callback: never a redirect anywhere else.
    if (next.origin !== clerk && !(next.origin === callback.origin && next.pathname === callback.pathname)) {
      logger.warn?.("cloud.direct_approval_untrusted_redirect", { host: next.host });
      return "closed";
    }
  }
  logger.warn?.("cloud.direct_approval_too_many_redirects", {});
  return "closed";
}

/**
 * The one way a machine with nobody at it approves a sign-in link: without a
 * browser first, then a headless Chromium (`binary`, when this machine has
 * one) while the ticket is still unused. Only a link whose hosts this machine
 * trusts (`trustedSignInLink`); any other ends `closed` with nothing sent.
 */
export async function approveSignInLink(args: {
  url: string;
  signal: AbortSignal;
  binary: string | null;
  /** A link it doesn't trust goes to neither path, and the person gets it. */
  trust: () => SignInLinkTrust;
  logger?: Logger;
  platform?: NodeJS.Platform;
  sleep?: (ms: number) => Promise<void>;
}): Promise<HeadlessApprovalResult> {
  if (args.signal.aborted) return "cancelled";
  // An untrusted link is `unused` to the direct path, but the browser mustn't open it either.
  if (!resolveTrustedSignInLink(args.url, args.trust, args.logger ?? {})) return "closed";
  const direct = await approveSignInLinkDirectly(args);
  args.logger?.info?.("cloud.direct_approval", { result: direct });
  if (direct === "signed_in" || direct === "closed" || direct === "cancelled") return direct;
  // Transient 5xx/429/network failures (Step 1 or Step 2) return `timed_out` immediately rather
  // than spending ~25 s in headless Chromium on Linux hitting Turnstile against the same outage,
  // so `cloudBootLaunch` retries automatic join with backoff instead.
  if (direct === "transient") return "timed_out";
  if (!args.binary) return "closed";
  return await approveInHeadlessChromium({ url: args.url, signal: args.signal, binary: args.binary, logger: args.logger, platform: args.platform });
}
