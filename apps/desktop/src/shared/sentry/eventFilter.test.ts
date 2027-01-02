import { afterEach, describe, expect, it, vi } from "vitest";
import * as Renderer from "@sentry/electron/renderer";
import { BrowserClient, defaultStackParser, Scope } from "@sentry/react";
import { notePinnedConnectionFailure } from "../../renderer/webclient/pinnedConnectionOperation";
import { createWebClientSentryHooks } from "../../renderer/webclient/sentry";
import { initRendererSentry } from "../../renderer/sentry/initRenderer";
import { exceptionPayloadFromSentryEvent } from "../../main/services/analytics/exceptionProductAnalytics";
import { IPC } from "../ipc";
import { captureError, captureProblem, connectSentry, wasReportedToSentry, type SentryApi } from "./capture";
import { ISOLATED_FAILURES } from "./isolatedFailures";
import {
  enableSentryDiagnostics, recordLogTailLine, registerSentryDiagnosticAttachment,
  registerSentryDiagnosticContext, type DiagnosticHint,
} from "./diagnostics";
import {
  createSentryEventHooks,
  setSentryEventMirror,
  setSentryMachineIdResolver,
  setSentryUpdateGateResolver,
  setSentryUserResolver,
  type SentryUpdateGateReading,
} from "./eventFilter";
import { verifyAgentElementTarget } from "../agentObservation";
import { runtimeActionFingerprint } from "./grouping";
import { codedError } from "../codedError";
import { AdeExpectedError, markExpected } from "../expectedError";
import { sitePromptHash } from "../sitePrompt";
import { runtimeActionReplyError } from "../runtimeActionReplyError";
import { isExpectedOutcome } from "./expectedFailure";
import { scrubFreeTextThenCut, scrubOutputTail, scrubRecord, scrubRelayPath, scrubString, scrubValue } from "./scrub";

type TestEvent = Record<string, any>;

function errorEvent(value: string, extra: Partial<TestEvent> = {}): TestEvent {
  return { exception: { values: [{ type: "Error", value }] }, ...extra };
}

afterEach(() => {
  setSentryEventMirror(null);
  setSentryMachineIdResolver(null);
  setSentryUserResolver(null);
  setSentryUpdateGateResolver(null);
});

describe("createSentryEventHooks", () => {
  it("keeps what makes a report actionable and removes secrets, user content and personal data", () => {
    setSentryUserResolver(() => "install-123");
    const hooks = createSentryEventHooks();
    const event = errorEvent("push failed for ghp_abcdefghijklmnopqrstuvwxyz0123 in src/host/tunnel.ts", {
      exception: {
        values: [{
          type: "Error",
          value: "push failed for ghp_abcdefghijklmnopqrstuvwxyz0123 in src/host/tunnel.ts",
          stacktrace: { frames: [{ filename: "app.js", vars: { apiKey: "secret-value" } }] },
        }],
      },
      extra: { prompt: "write me a poem", inputTokens: 42, accessToken: "abc", laneId: "lane-1" },
      request: {
        url: "https://relay.ade-app.dev/host/MACHINEKEY123/ws?token=t0k&lane=1",
        cookies: { session: "s" },
        data: "body",
        query_string: "token=t0k",
      },
      user: { id: "ignored", email: "a@b.c", ip_address: "1.2.3.4" },
      breadcrumbs: [{ message: "GET https://hooks.ade-app.dev/hooks/abc/def-token", data: { authorization: "Bearer x" } }],
    });

    const sent = hooks.beforeSend(event) as TestEvent;

    const value = sent.exception.values[0];
    expect(value.value).toBe("push failed for [redacted] in src/host/tunnel.ts");
    expect(value.stacktrace.frames[0]).toEqual({ filename: "app.js" });
    expect(sent.extra).toEqual({ prompt: "[content: 15 chars]", inputTokens: 42, accessToken: "[redacted]", laneId: "lane-1" });
    expect(sent.request).toEqual({ url: "https://relay.ade-app.dev/host/[key]/ws?token=[redacted]&lane=1" });
    expect(sent.user).toEqual({ id: "install-123" });
    expect(sent.breadcrumbs[0]).toEqual({
      message: "GET https://hooks.ade-app.dev/hooks/[id]/[token]",
      data: { authorization: "[redacted]" },
    });
  });

  it("keeps covered-click reports without sending page details to Sentry or its mirror", () => {
    const hooks = createSentryEventHooks();
    const mirrored: string[] = [];
    setSentryEventMirror((event) => mirrored.push(JSON.stringify(event)));
    const element = {
      index: 1, tagName: "button", role: null, label: null, text: null, value: null,
      placeholder: null, selector: null, testId: null, href: null, disabled: false,
      frame: { x: 0, y: 0, width: 10, height: 10 }, center: { x: 5, y: 5 },
    };
    const blocker = 'private-role "private-label is not defined"\n(#private-selector:nth-child(2))';
    for (const observed of [null, { element }]) {
      let message = "";
      try {
        verifyAgentElementTarget(observed, element, { pointer: true, reachable: false, blocker });
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain(blocker);
      const wrapped = new Error(`RPC: ${message}`);
      const event = errorEvent(wrapped.message, {
        fingerprint: runtimeActionFingerprint(wrapped, "browser.click"),
        tags: { "runtime.action": "browser.click" },
        breadcrumbs: [{ message: message.slice(0, message.indexOf("selector")) }, { message: "covered by policy" }],
      });
      event.exception.values[0].stacktrace = { frames: [{ filename: "app.js" }] };
      const sent = hooks.beforeSend(event) as TestEvent;
      expect(sent.exception.values[0].value).toMatch(/^RPC: .* is covered by \[redacted\]$/);
      expect(sent.exception.values[0].stacktrace.frames[0].filename).toBe("app.js");
      const otherPage = new Error(wrapped.message.replace(blocker, "dialog (#other)"));
      expect(sent.fingerprint).toEqual(runtimeActionFingerprint(otherPage, "appControl.click"));
      expect(sent.fingerprint[2]).toContain("is covered by [redacted]");
      expect(sent.tags["runtime.action"]).toBe("browser.click");
      expect(sent.breadcrumbs[1].message).toBe("covered by policy");
      expect(JSON.stringify(sent)).not.toContain("private-");
    }
    expect(mirrored).toHaveLength(2);
    expect(mirrored.join("")).not.toContain("private-");

    // Truncated covered-control messages that contain a page-supplied suffix
    // must still fail closed and never leak text after the spoofed suffix.
    const spoofed = `The observed control is covered by dialog. Observe again before clicking. private-leak ${"x".repeat(4_100)}. Observe again before clicking.`;
    expect(scrubString(spoofed)).toBe("The observed control is covered by [redacted]");
    expect(scrubString(spoofed.slice(0, 120))).toBe("The observed control is covered by [redacted]");

    // Multi-line stderr tails keep later fatal lines after a covered-control
    // warning while failing closed on covered-control lines (including truncated ones).
    const singleLineBlocker = 'private-role "private-label" (#private-selector)';
    const tail = scrubOutputTail(
      [
        `[warn] The observed control is covered by ${singleLineBlocker}. Observe again before clicking.`,
        "[error] FATAL: driver crashed with signal 11",
      ].join("\n"),
      { maxLines: 5, lineChars: 200 },
    );
    expect(tail).toEqual([
      "[warn] The observed control is covered by [redacted]",
      "[error] FATAL: driver crashed with signal 11",
    ]);
    const truncatedTail = scrubOutputTail(
      [
        `[warn] The observed control is covered by ${singleLineBlocker}. Observe again before clicking.`,
        `[warn] The observed control is covered by div. Observe again before clicking. private-leak`,
      ].join("\n"),
      { maxLines: 5, lineChars: 200 },
    );
    expect(truncatedTail.join("\n")).not.toContain("private-");
    // Credentials wrapped across newlines are still redacted before splitting stderr tails.
    const wrappedCredTail = scrubOutputTail(
      ["Authorization: Bearer\nsuper_secret_token_123456", "api_key:\nmy_secret_key_7890", "[error] FATAL: crash"].join("\n"),
      { maxLines: 5, lineChars: 200 },
    );
    expect(wrappedCredTail.join("\n")).not.toContain("super_secret_token_123456");
    expect(wrappedCredTail.join("\n")).not.toContain("my_secret_key_7890");
    expect(wrappedCredTail.at(-1)).toBe("[error] FATAL: crash");
    // Error stacks preserve frames for both complete and truncated covered-control messages.
    const completeErr = new Error(`The observed control is covered by ${blocker}. Observe again before clicking.`);
    completeErr.stack = `Error: ${completeErr.message}\n    at clickTarget (app.ts:42:5)`;
    const scrubbedCompleteErr = scrubValue(completeErr) as { message: string; stack?: string };
    expect(scrubbedCompleteErr.stack).toContain("at clickTarget (app.ts:42:5)");
    expect(scrubbedCompleteErr.stack).not.toContain("private-");
    const truncatedErr = new Error(`The observed control is covered by ${blocker}`);
    truncatedErr.stack = `Error: ${truncatedErr.message}\n    at clickTarget (app.ts:43:5)`;
    const scrubbedTruncatedErr = scrubValue(truncatedErr) as { message: string; stack?: string };
    expect(scrubbedTruncatedErr.stack).toContain("at clickTarget (app.ts:43:5)");
    expect(scrubbedTruncatedErr.stack).not.toContain("private-");
  });

  it("redacts the media server's path token in URLs and span paths", () => {
    const token = "A".repeat(43);
    expect(scrubString(`http://127.0.0.1:5555/${token}/project/x`)).toBe(
      "http://127.0.0.1:5555/[token]/project/x",
    );
    expect(scrubRelayPath(`/${token}/project/x`)).toBe("/[token]/project/x");
    // A 40-character commit SHA and a short ordinary segment are not tokens.
    expect(scrubRelayPath(`/${"a".repeat(40)}/x`)).toBe(`/${"a".repeat(40)}/x`);
    // File paths are not URLs and stay whole.
    expect(scrubString("src/host/tunnel.ts")).toBe("src/host/tunnel.ts");
    // Auth callback ticket query parameters are redacted.
    expect(scrubString("http://127.0.0.1:63287/auth/callback?status=success&ticket=tF7kluHGptk1acMv.SecretPayload")).toBe(
      "http://127.0.0.1:63287/auth/callback?status=success&ticket=[redacted]",
    );
  });

  it("never sends a prompt typed on daex.dev, wherever its link lands", () => {
    const hooks = createSentryEventHooks();
    const words = "Build my secret startup";
    const hash = sitePromptHash({ id: "prompt-0001", prompt: words, model: null, computer: "linux", signIn: null });
    const url = `https://app.ade-app.dev/#${hash}`;
    const sent = JSON.stringify([
      hooks.beforeSend(errorEvent(`replaceState failed for ${url}`, {
        tags: { route: `#${hash}` },
        request: { url },
        transaction: url,
        extra: { encoded: encodeURIComponent(url), nested: encodeURIComponent(encodeURIComponent(url)) },
        debug_meta: { images: [{ type: "sourcemap", code_file: url, debug_id: "1" }] },
        exception: { values: [{ type: "Error", value: `replaceState failed for ${url}`, stacktrace: { frames: [{ filename: url, abs_path: url }] } }] },
        breadcrumbs: [{ category: "navigation", data: { from: `/#${hash}`, to: "/" } }],
      })),
      hooks.beforeBreadcrumb({ category: "navigation", data: { from: "/", to: `/#${hash}` } }),
      hooks.beforeSendSpan({ name: `navigate ${url}`, attributes: { "url.full": url } }),
      hooks.beforeSendLog({ level: "warn", message: `opened ${url}`, attributes: { url } }),
    ]);
    expect(sent).toContain("daex_build=[redacted]");
    expect(sent).not.toContain(hash.slice("daex_build=".length, "daex_build=".length + 12));
  });

  it("scrubs spans and breadcrumbs, which never pass beforeSend", () => {
    const hooks = createSentryEventHooks();
    const span = hooks.beforeSendSpan({
      name: "GET https://relay.ade-app.dev/machines/MACHINEKEY123/status",
      attributes: {
        "url.path": "/connect/MACHINEKEY123",
        "http.route": { value: "/hooks/hook-id/hook-token" },
        "code.filepath": "src/host/tunnel.ts",
        "http.response.status_code": 200,
      },
    });
    expect(span).toEqual({
      name: "GET https://relay.ade-app.dev/machines/[key]/status",
      attributes: {
        "url.path": "/connect/[key]",
        "http.route": { value: "/hooks/[id]/[token]" },
        "code.filepath": "src/host/tunnel.ts",
        "http.response.status_code": 200,
      },
    });

    expect(hooks.beforeBreadcrumb({ category: "console", message: "anything a library printed" })).toBeNull();
    expect(hooks.beforeBreadcrumb({ category: "fetch", data: { url: "https://x.dev/a?api_key=k123" } }))
      .toEqual({ category: "fetch", data: { url: "https://x.dev/a?api_key=[redacted]" } });
  });

  it("sends the first copies of a problem, not the thousandth, and gives crashes their own budget", () => {
    const hooks = createSentryEventHooks();
    const send = (fingerprint: string, level?: string) =>
      hooks.beforeSend(errorEvent("boom", { fingerprint: [fingerprint], ...(level ? { level } : {}) })) !== null;

    expect(Array.from({ length: 7 }, () => send("repeat"))).toEqual([true, true, true, true, true, false, false]);
    // Fill the hourly total with distinct problems; a new one is then dropped.
    const distinct = Array.from({ length: 60 }, (_, index) => send(`distinct-${index}`));
    expect(distinct.filter(Boolean)).toHaveLength(55);
    expect(send("brand-new")).toBe(false);
    // Crashes still go through, up to their own per-problem limit.
    const crashes = Array.from({ length: 12 }, () => send("crash", "fatal"));
    expect(crashes.filter(Boolean)).toHaveLength(10);
  });

  it.each([
    ["the renderer's copy of a failed IPC call", "Error invoking remote method 'ade.lanes.list': Error: boom", true],
    ["an IPC call that has no handler in main", "Error invoking remote method 'ade.x': Error: No handler registered for 'ade.x'", false],
    ["a ResizeObserver loop", "ResizeObserver loop completed with undelivered notifications.", true],
    ["an aborted navigation", "ERR_ABORTED (-3) loading 'https://example.com/'", true],
    ["sync being off", "Sync service is not available", true],
    ["too many open files", "EMFILE: too many open files, watch", false],
    ["an ordinary error", "Cannot read properties of undefined (reading 'id')", false],
    ["a lane deleted while a view held its id", "Lane not found: 6f2c0b1e", true],
    ["a paired machine that is asleep", "Can't reach MacBook Pro. It may be asleep, or ADE may be stopped there.", true],
    ["a paired machine that is asleep, as an older build words it", "Can't reach MacBook Pro — it may be asleep or ADE may be stopped there.", true],
    ["a dirty worktree, wherever it is quoted", "Error: DIRTY_WORKTREE: Uncommitted changes detected in a.ts.", true],
    ["a GitHub outage", "GitHub API request failed (HTTP 502)", true],
    ["a GitHub client error, which is ADE's", "GitHub API request failed (HTTP 422)", false],
    ["a screenshot cleaned up while a chat still shows it", "Path does not exist: C:\p\.ade\cache\obs-1.png", true],
    ["any other missing file", "Path does not exist: /app/config.json", false],
    ["a path the renderer may not read", "Path is outside allowed directories.", false],
    ["an agent's bad selector", "Invalid element selector: [aria-label=6 more companies:]", true],
    ["an agent driving a lane with no screen", "MAC_DESKTOP_NO_DISPLAY: Lane l1 has no Mac Desktop screen. Start one first.", true],
    ["a lane screen whose display went away", "MAC_DESKTOP_DISPLAY_UNAVAILABLE: No ScreenCaptureKit content for display 22.", true],
    ["a desktop driver that crashed", "MAC_DESKTOP_DRIVER_CRASHED: helper exited", false],
    ["a remote machine that is slow to answer", "Remote ADE service timed out waiting for method ade/actions/call pr.refresh (30000ms).", true],
    ["a Mac-only surface asked for before the runtime connected", "Mac Desktop is not available on this machine.", true],
    ["the brain restarting for an update", "ADE is applying an update. The background service is restarting.", true],
    ["a project set to follow another machine", "This project is set to follow another ADE machine at 192.168.1.89:8788, so this machine cannot open it for sync. Open it on that machine, or stop following it on this computer: in Connections, under This computer, choose Stop following.", true],
    ["a sync-host activation overrunning its budget, which is ADE's", "Sync host activation for project_474a1c2f timed out after 10000ms.", false],
    ["a paired machine slow to answer an action", "IPC handler for 'ade.remoteRuntime.callAction' timed out after 75000ms (callId=12593)", true],
    ["a local call that hangs, which is ADE's", "IPC handler for 'ade.accountSettings.sync' timed out after 30000ms (callId=40553)", false],
    ["GitHub auth missing, desktop wording", "GitHub auth missing. Run `gh auth login -h github.com -s repo -s workflow` or add a personal access token in Settings.", true],
    ["GitHub auth missing, CLI wording", "GitHub auth missing. Set ADE_GITHUB_TOKEN/GITHUB_TOKEN, run `gh auth login -h github.com -s repo -s workflow`, or add a PAT in Settings.", true],
    ["a Windows private screen another session holds", "WINDOWS_DESKTOP_HELD: Another lane holds the private screen.", true],
    ["a Windows sign-in that failed", "WINDOWS_DESKTOP_SIGN_IN_FAILED: LogonUser returned 1326", false],
    ["an agent pointing App Control at a closed port", "APP_CONTROL_DEBUG_PORT_CLOSED: Nothing is listening at http://127.0.0.1:9222/json/list.", true],
    ["a local service refusing a connection", "connect ECONNREFUSED 127.0.0.1:64540", false],
    ["a remote machine the user disconnected", "Remote machine was manually disconnected. Connect again to use this remote project.", true],
    ["a Mac without Xcode", 'Command failed: xcrun simctl list devices available --json\nxcrun: error: unable to find utility "simctl", not a developer tool or in PATH', true],
    ["GitHub unreachable offline", "Can't reach GitHub (ENOTFOUND). Check this machine's network connection, then try again.", true],
    ["the account service behind a cut TLS handshake", "ADE can't reach its account service (TLS handshake cut off).", true],
    ["the account service not answering in time", "ADE's account service did not answer in time.", true],
    ["GitHub resetting a connection, which stays an issue", "Can't reach GitHub (ECONNRESET). Check this machine's network connection, then try again.", false],
    ["any other xcrun failure", "Command failed: xcrun simctl boot X\nAn error was encountered processing the command (domain=NSPOSIXErrorDomain, code=60)", false],
  ])("drops expected outcomes: %s", (_label, value, dropped) => {
    const hooks = createSentryEventHooks();
    expect(hooks.beforeSend(errorEvent(value)) === null).toBe(dropped);
  });

  it("keeps a crash whose cause is an expected outcome", () => {
    const hooks = createSentryEventHooks();
    const crash = {
      level: "fatal",
      exception: { values: [
        { type: "Error", value: "Lane not found: 6f2c0b1e" },
        { type: "TypeError", value: "Cannot read properties of undefined (reading 'worktreePath')" },
      ] },
    };
    expect(hooks.beforeSend(crash)).not.toBeNull();
    expect(hooks.beforeSend({ level: "fatal", message: "Lane not found: 6f2c0b1e" })).toBeNull();
  });

  // undici reports every network failure as "fetch failed" and names the
  // reason only in its causes. Offline, or a network blocking ADE's relays, is
  // a state; a loopback target is a local ADE service that stopped answering.
  const relayTimeout = "Connect Timeout Error (attempted addresses: 108.160.167.158:443, timeout: 10000ms)";
  it.each([
    ["a relay connect timeout", [["ConnectTimeoutError", relayTimeout]], true],
    ["every relay address unreachable", [["Error", "connect ENETUNREACH 104.21.35.163:443"], ["Error", "connect EHOSTUNREACH 2606:4700:3037::ac43:b1a3:443"], ["AggregateError", ""]], true],
    ["a local service refusing the connection", [["Error", "connect ECONNREFUSED 127.0.0.1:64540"]], false],
    ["a local service on IPv6 loopback", [["Error", "connect ECONNREFUSED ::1:4096"]], false],
    ["a TLS handshake to a relay cut off", [["Error", "Client network socket disconnected before secure TLS connection was established"]], true],
    ["a reset that names no address", [["Error", "read ECONNRESET"]], false],
    ["no cause at all", [], false],
  ])("fetch failed: %s", (_label, causes, dropped) => {
    const hooks = createSentryEventHooks();
    const values = [...causes.map(([type, value]) => ({ type, value })), { type: "TypeError", value: "fetch failed" }];
    expect(hooks.beforeSend({ exception: { values } }) === null).toBe(dropped);
  });

  it.each([
    ["a relay connect timeout", () => Object.assign(new Error(relayTimeout), { name: "ConnectTimeoutError", code: "UND_ERR_CONNECT_TIMEOUT" }), true],
    ["every relay address unreachable", () => new AggregateError([Object.assign(new Error("connect ENETUNREACH 104.21.35.163:443"), { code: "ENETUNREACH" })]), true],
    ["a loopback socket closed mid-request", () => Object.assign(new Error("other side closed"), { name: "SocketError", code: "UND_ERR_SOCKET", socket: { remoteAddress: "127.0.0.1" } }), false],
    ["a local service refusing the connection", () => Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:64540"), { code: "ECONNREFUSED" }), false],
    ["more causes than are read", () => new AggregateError(Array.from({ length: 40 }, () => new Error("connect ENETUNREACH 1.2.3.4:443"))), false],
  ])("a thrown fetch failed is an expected outcome only when offline: %s", (_label, cause, expected) => {
    const error = new TypeError("fetch failed", { cause: cause() });
    expect(isExpectedOutcome(error)).toBe(expected);
    // The same causes under any other message are never expected.
    expect(isExpectedOutcome(new TypeError("Cannot read properties of undefined", { cause: cause() }))).toBe(false);
  });

  // The typed mark (`shared/expectedError.ts`) silences an answer someone
  // caught and reported. It never silences an error nobody caught, or a crash.
  it("drops an error its throw site marked expected only when it was handled", () => {
    const hooks = createSentryEventHooks();
    // A message no pattern knows, so only the mark can drop it.
    const message = "Branch 'feature/x' not found locally or on any remote";
    const marked = new AdeExpectedError(message, "user");
    const handled = { exception: { values: [{ type: "Error", value: message, mechanism: { type: "generic", handled: true } }] } };
    const unhandled = { exception: { values: [{ type: "Error", value: message, mechanism: { type: "onunhandledrejection", handled: false } }] } };

    expect(hooks.beforeSend(handled, { originalException: marked })).toBeNull();
    expect(hooks.beforeSend(unhandled, { originalException: marked })).not.toBeNull();
    expect(hooks.beforeSend({ ...handled, level: "fatal" }, { originalException: marked })).not.toBeNull();
    expect(hooks.beforeSend(handled, { originalException: new Error(message) })).not.toBeNull();
  });

  it("reports only a fixed operation on the matching unhandled web rejection", async () => {
    const sent: TestEvent[] = [];
    const client = new BrowserClient({
      dsn: "https://public@example.invalid/1", integrations: [], stackParser: defaultStackParser,
      ...createWebClientSentryHooks(),
      transport: () => ({
        send: async (envelope) => { sent.push(envelope[1][0]![1] as TestEvent); return { statusCode: 200 }; },
        flush: async () => true,
      }),
    });
    const message = "The machine is not connected.";
    const known = markExpected(new Error(message), "network");
    const unknown = markExpected(new Error(message), "network");
    notePinnedConnectionFailure(known, ["terminal", "list"]);
    notePinnedConnectionFailure(unknown, ["terminal", "list", "private-member"]);
    try {
      // The browser SDK supplies the rejected object separately from the event.
      for (const originalException of [unknown, new Error(message), known]) {
        client.captureEvent({
          exception: { values: [{ type: "Error", value: message }] },
          extra: { attempts: 1 }, fingerprint: ["existing"],
        }, { originalException, mechanism: { handled: false, type: "auto.browser.global_handlers.onunhandledrejection" } });
      }
      await client.flush();
      expect(sent.map((event) => event.extra)).toEqual([
        { attempts: 1, pinnedOperation: "other" }, { attempts: 1 }, { attempts: 1, pinnedOperation: "terminal_list" },
      ]);
      expect(sent.every((event) => event.fingerprint?.[0] === "existing")).toBe(true);
      expect(JSON.stringify(sent)).not.toContain("private-member");
    } finally {
      await client.close();
    }
  });

  // No server filter on our Sentry plan: a build the update gate blocks drops
  // its own reports. An unread gate, an exempt build or a broken resolver never does.
  const blocked = { required: true } as const;
  const gateCases: Array<[string, () => SentryUpdateGateReading | null, boolean]> = [
    ["blocked, released build", () => ({ requirement: blocked, version: "1.2.130" }), true],
    ["blocked, beta build", () => ({ requirement: blocked, version: "1.2.131-beta.1" }), true],
    ["not blocked", () => ({ requirement: { required: false }, version: "1.2.130" }), false],
    ["gate not read yet", () => ({ requirement: null, version: "1.2.130" }), false],
    ["no resolver answer", () => null, false],
    ["dev build", () => ({ requirement: blocked, version: "0.0.0" }), false],
    ["Alpha build", () => ({ requirement: blocked, version: "1.0.40-alpha.3" }), false],
    ["unknown version", () => ({ requirement: blocked, version: null }), false],
    ["resolver throws", () => { throw new Error("gate not ready"); }, false],
  ];
  it.each(gateCases)("a blocked build drops its errors, logs and traces: %s", (label, resolver, dropped) => {
    setSentryUpdateGateResolver(resolver);
    const hooks = createSentryEventHooks();
    expect(hooks.beforeSend(errorEvent(`lane list failed (${label})`)) === null).toBe(dropped);
    expect(hooks.beforeSendLog({ message: "sync.retry", attributes: {} }) === null).toBe(dropped);
    expect(hooks.tracesSampler({}) === 0).toBe(dropped);
    // The one line that says the gate fired always goes.
    expect(hooks.beforeSendLog({ message: "client_update.required", attributes: {} })).not.toBeNull();
  });

  it("reads an expected state from an error's code as well as its text", () => {
    expect(isExpectedOutcome(codedError("The project folder is gone.", "project_data_missing"))).toBe(true);
    // The same code after crossing the wire as a message prefix.
    expect(isExpectedOutcome(new Error("project_moving: This project is being moved."))).toBe(true);
    expect(isExpectedOutcome(codedError("The project folder is gone.", "project_corrupt"))).toBe(false);
  });

  it("scrubs process output whole before cutting it, so a secret across the default 4,000-char bound goes and a tail keeps its newest line", () => {
    // The URL's password runs from char 3,988 to 4,000 and its `@` is past 4,000.
    const line = `${"x".repeat(3_975)} https://ade:hunter2secret@host.example/status`;
    const reported = scrubFreeTextThenCut(line, 4_100);
    expect(reported).not.toContain("hunter2");
    expect(reported).toContain("host.example/status");
    // Past the 64,000-char scrub bound the input is cut before it is scrubbed;
    // wherever that cut lands in the credential, none of it is kept.
    for (const prefix of [63_975, 63_980, 63_988, 63_995, 63_999]) {
      const long = `${"x".repeat(prefix)} https://ade:hunter2secret@host.example/status`;
      expect(scrubFreeTextThenCut(long, 64_000)).not.toMatch(/hunter|ade:/);
    }
    // Text scrubString already cut inside an address: what is left of it goes too.
    const words = "x ".repeat(1_995);
    expect(scrubFreeTextThenCut(scrubString(`${words}alice@example.com failed`), 4_100)).toBe(`${words.trimEnd()}…`);
    // A short path grows into `[path]`; the newest line of a tail still comes whole.
    expect(scrubOutputTail("/a/b\nfatal: final error", { maxLines: 5, lineChars: 200 }))
      .toEqual(["[path]", "fatal: final error"]);
  });

  it("keeps scrubbed content placeholders and truncated strings idempotent across re-scrubs and preserves cross-process reported dedup", () => {
    const hooks = createSentryEventHooks();
    const listenLine = "server listening on http://127.0.0.1:49198";
    const firstPass = scrubRecord({
      output: listenLine,
      prompts: ["a", "b", "c"],
      payload: { a: 1, b: 2 },
      detail: `${"x".repeat(5_000)}`,
    });
    expect(firstPass).toEqual({
      output: `[content: ${listenLine.length} chars]`,
      prompts: "[content: 3 items]",
      payload: "[content: 2 keys]",
      detail: `${"x".repeat(4_000)}… [truncated 1000 chars]`,
    });

    const sentLog = hooks.beforeSendLog({ message: "opencode.server_start_timeout", attributes: { ...firstPass } });
    expect(sentLog?.attributes).toEqual(firstPass);
    const sentEvent = hooks.beforeSend(errorEvent("boom", { extra: { ...firstPass } })) as TestEvent;
    expect(sentEvent.extra).toEqual(firstPass);
    // An adversarial overlong string ending with a truncation marker is still capped.
    const adversarial = `${"a".repeat(5_000)}… [truncated 5 chars]`;
    expect(scrubString(adversarial)).toBe(`${"a".repeat(4_000)}… [truncated ${adversarial.length - 4_000} chars]`);

    const reported = runtimeActionReplyError({ message: "OpenCode: launch-timeout: timed out", reported: true }, "fallback");
    const unreported = runtimeActionReplyError({ message: "plain error" }, "fallback");
    expect(wasReportedToSentry(reported)).toBe(true);
    expect(wasReportedToSentry(unreported)).toBe(false);
  });

  it("keeps renderer error details on the event and out of main's persistent scope", async () => {
    const scopes: TestEvent[] = [];
    const events: unknown[] = [];
    const bridge = {
      sendRendererStart() {},
      sendScope(json: string) { scopes.push(JSON.parse(json)); },
    };
    // Isolate the SDK's scope listeners and use the preload bridge in memory.
    vi.stubGlobal("__SENTRY__", {});
    vi.stubGlobal("window", { __SENTRY_IPC__: { "sentry-ipc": bridge } });
    try {
      const hooks = createSentryEventHooks();
      Renderer.init({
        defaultIntegrations: [Renderer.breadcrumbsIntegration({ dom: false, xhr: false, fetch: false, history: false })],
        beforeSend: hooks.beforeSend,
        beforeBreadcrumb: hooks.beforeBreadcrumb,
        transport: () => ({
          send: async (envelope) => { events.push(envelope[1][0]![1]); return { statusCode: 200 }; },
          flush: async () => true,
        }),
      });
      // Electron reuses the client initialized by the preload.
      initRendererSentry();
      Renderer.setTag("ambient", "desktop");
      const id = captureError(new Error("worker stalled"), {
        tags: { area: "logo_reveal" }, extra: { attempts: 2 }, level: "warning", fingerprint: ["logo_reveal", "stuck"],
      });
      await Renderer.getClient()!.flush();
      expect(id).toBeTruthy();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        event_id: id, tags: { ambient: "desktop", area: "logo_reveal" }, extra: { attempts: 2 },
        level: "warning", fingerprint: ["logo_reveal", "stuck"],
        exception: { values: [{ mechanism: { type: "ade", handled: true } }] },
      });
      expect(scopes).toContainEqual(expect.objectContaining({
        tags: { ambient: "desktop" },
        breadcrumbs: expect.arrayContaining([expect.objectContaining({ category: "sentry.event", event_id: id })]),
      }));
      for (const scope of scopes) {
        expect(scope.tags).not.toHaveProperty("area");
        expect(scope.extra).not.toHaveProperty("attempts");
      }
    } finally {
      connectSentry(null as unknown as SentryApi);
      await Renderer.getClient()?.close();
      vi.unstubAllGlobals();
    }
  });

  it("isolates IPC failure diagnostics without changing grouping or product analytics", async () => {
    let invoke: (event: unknown, label: string, error: Error) => Promise<unknown> = () => {
      throw new Error("IPC handler was not registered");
    };
    const ipcMain = { handle(_channel: string, handler: typeof invoke) { invoke = handler; } };
    vi.doMock("electron", () => ({ ipcMain, app: { isReady: () => false }, BrowserWindow: {}, powerMonitor: {} }));
    const events: TestEvent[] = [];
    const warnings: TestEvent[] = [];
    const crumbs: TestEvent[] = [];
    let scope: Scope;
    connectSentry({
      withScope: (fn) => { scope = new Scope(); fn(scope); },
      captureException: (error) => {
        const { tags, extra, fingerprint } = scope.getScopeData();
        const event = errorEvent((error as Error).message, { tags, extra, fingerprint });
        events.push(createSentryEventHooks().beforeSend(event) as TestEvent);
      },
      addBreadcrumb(crumb) { crumbs.push(crumb); },
      logger: { warn(name, data) { warnings.push({ name, data }); }, error() {} },
    });
    try {
      const { installIpcErrorCapture } = await import("../../main/sentry/ipcCapture");
      installIpcErrorCapture((_channel, args) => String(args[0]));
      const action = "usage.getAdeUsageStats";
      const timeout = { code: -32011, message: "Usage statistics read timed out.", frames: ["read:12"] };
      const report = async (record: object, label = action, channel: string = IPC.localRuntimeCallAction) => {
        const error = runtimeActionReplyError(record, timeout.message);
        ipcMain.handle(channel, async (_event, _label, failure) => { throw failure; });
        await expect(invoke({}, label, error)).rejects.toBe(error);
        return events.pop()!;
      };
      const legacy = await report(timeout);
      expect(legacy.extra).toEqual({ durationMs: expect.any(Number), brainFrames: timeout.frames });
      for (const usageStatsPhase of ["init", "read", "close"]) {
        const event = await report({ ...timeout, usageStatsPhase });
        expect(event.extra).toEqual({ ...legacy.extra, durationMs: expect.any(Number), usageStatsPhase });
        expect(event.tags).toEqual(legacy.tags);
        expect(event.fingerprint).toEqual(legacy.fingerprint);
        expect(exceptionPayloadFromSentryEvent(event)).toEqual(exceptionPayloadFromSentryEvent(legacy));
      }
      const read = { ...timeout, usageStatsPhase: "read" };
      expect((await report(read, action, IPC.remoteRuntimeCallAction)).extra.usageStatsPhase).toBe("read");
      for (const changed of [{ usageStatsPhase: "private" }, { usageStatsPhase: ["read"] }, { code: -1 },
        { message: "different failure" }, { message: undefined }]) {
        expect((await report({ ...read, ...changed })).extra).not.toHaveProperty("usageStatsPhase");
      }
      expect((await report(read, "usage.getUsageSnapshot")).extra).not.toHaveProperty("usageStatsPhase");
      expect((await report(read, action, IPC.usageGetAdeStats)).extra).not.toHaveProperty("usageStatsPhase");
      expect(await report({ ...read, expected: "network" })).toBeUndefined();
      expect(await report({ ...read, reported: true })).toBeUndefined();

      // Overlap two callers of the same channel. Only the IPC deadline gets a
      // phase, and a nested operation must not overwrite the caller's step.
      const { markSyncReadPhase } = await import("../../main/sentry/ipcCallScope");
      const { IpcHandlerTimeoutError } = await import("../../main/sentry/ipcHandlerTimeout");
      const channel = IPC.syncListDevices;
      const deadline = new IpcHandlerTimeoutError(channel, 30_000, 1, { timerLateMs: 0, cpuMs: 1 });
      const failure = new Error("Device read failed");
      ipcMain.handle(channel, async (_event, _label, error) => {
        markSyncReadPhase("sync.listDevices", error === deadline ? "register" : "request");
        await Promise.resolve();
        markSyncReadPhase("sync.checkReachability", "connect");
        throw error;
      });
      await Promise.all([deadline, failure].map((error) => expect(invoke({}, channel, error)).rejects.toBe(error)));
      expect(events).toHaveLength(2);
      const timedOut = events.find((event) => event.extra.limitMs === 30_000)!;
      expect(timedOut.extra.syncReadPhase).toBe("register");
      expect(timedOut.tags).not.toHaveProperty("ipc.phase");
      expect(timedOut.fingerprint).toEqual(["ipc", channel, "Error"]);
      expect(exceptionPayloadFromSentryEvent(timedOut)).toEqual(exceptionPayloadFromSentryEvent({ ...timedOut, extra: {} }));
      expect(events.find((event) => event !== timedOut)!.extra).not.toHaveProperty("syncReadPhase");

      events.length = 0;
      const { markVaultSyncFailure } = await import("../../main/sentry/vaultSyncOutcome");
      const list = IPC.apiCredentialsListAccount;
      const keyError = () => markExpected(codedError("Account keys could not sync.", "host_unavailable"), "environment");
      const bridge = keyError();
      const unknown = keyError();
      markVaultSyncFailure(bridge, { ok: false, unavailable: true, message: "private reply" });
      markVaultSyncFailure(unknown, { ok: true, value: "private status" });
      const fail = async (_event: unknown, _label: unknown, error: Error) => { throw error; };
      ipcMain.handle(list, fail);
      warnings.length = crumbs.length = 0;
      // Two callers can share a single refresh. Its warning still fires only once.
      await Promise.all([bridge, bridge].map((error) => expect(invoke({}, list, error)).rejects.toBe(error)));
      expect(warnings).toMatchObject([{ name: `ipc.expected.${list}`, data: { vaultSyncOutcome: "bridge_failure" } }]);
      // Separate labels isolate repeat suppression for other failures with the same message.
      await expect(invoke({}, "unknown", unknown)).rejects.toBe(unknown);
      expect(warnings[1].data.vaultSyncOutcome).toBe("unknown");
      const unmarkedDeadline = keyError();
      await expect(invoke({}, "deadline", unmarkedDeadline)).rejects.toBe(unmarkedDeadline);
      expect(warnings[2].data).not.toHaveProperty("vaultSyncOutcome");
      ipcMain.handle(IPC.apiCredentialsSaveAccount, fail);
      await expect(invoke({}, IPC.apiCredentialsSaveAccount, bridge)).rejects.toBe(bridge);
      expect(warnings[3].data).not.toHaveProperty("vaultSyncOutcome");
      expect(crumbs).toHaveLength(4);
      expect(JSON.stringify(crumbs)).not.toContain("vaultSyncOutcome");
      expect(JSON.stringify([warnings, crumbs])).not.toMatch(/private (reply|status)/);
      expect(events).toHaveLength(0);
    } finally {
      connectSentry(null as unknown as SentryApi);
      vi.doUnmock("electron");
    }
  });

  // Keep diagnostics tests last: they turn diagnostics on for the rest of this process.
  it("isolates only the handled critical memory warning before gathering any diagnostics", async () => {
    enableSentryDiagnostics();
    recordLogTailLine("ambient-log");
    let lookups = 0;
    let contexts = 0;
    let mirrors = 0;
    setSentryUserResolver(() => { lookups++; return "ambient-user"; });
    setSentryMachineIdResolver(() => { lookups++; return "0123456789abcdef"; });
    setSentryEventMirror(() => { mirrors++; });
    const unregister = registerSentryDiagnosticContext("machine", () => {
      contexts++;
      return { name: "ambient-diagnostics" };
    });
    const sent: string[] = [];
    const client = new BrowserClient({
      dsn: "https://public@example.invalid/1", integrations: [], stackParser: defaultStackParser,
      release: "ade@1.2.155", dist: "linux-x64", environment: "production",
      beforeSend: createSentryEventHooks({ perFingerprintPerHour: 16, totalPerHour: 60 }).beforeSend,
      transport: () => ({
        send: async (envelope) => { sent.push(JSON.stringify(envelope)); return { statusCode: 200 }; },
        flush: async () => true,
      }),
    });
    let scope = new Scope();
    connectSentry({
      withScope: (fn) => {
        scope = new Scope();
        scope.setClient(client);
        scope.setUser({ id: "ambient-id" });
        scope.setTags({ machine_id: "ambient-machine", "pressure.other": "ambient-tag" });
        scope.setContext("host", { name: "ambient-host" });
        scope.setExtra("path", "/ambient-folder/file");
        scope.addBreadcrumb({ message: "ambient-crumb" });
        scope.addAttachment({ filename: "ambient.txt", data: "ambient-attachment" });
        fn(scope);
      },
      captureException: (error, hint) => scope.captureException(error, hint),
      addBreadcrumb: () => {}, logger: { warn: () => {}, error: () => {} },
    });
    const title = "Repeated critical memory pressure";
    const fp = (os: string) => ["machine", "resource_pressure", os];
    try {
      const expected = [];
      for (const os of ["darwin", "linux", "win32"]) {
        for (const signal of ["os", "available", "swap"]) {
          for (const ram of ["le_8", "9_16", "17_32", "33_64", "gt_64"]) {
            const tags = { "pressure.signal": signal, "pressure.ram_gb": ram };
            captureProblem(title, { level: "warning", fingerprint: fp(os), tags });
            expected.push({ fingerprint: fp(os), tags });
          }
        }
      }
      await client.flush();
      expect([lookups, contexts, mirrors]).toEqual([0, 0, 0]);
      expect(sent).toHaveLength(expected.length);
      for (const [i, raw] of sent.entries()) {
        expect(raw).not.toMatch(/ambient|attachment|breadcrumbs|contexts|stacktrace|debug_meta|user"|machine_id|0123456789abcdef/);
        const [header, items] = JSON.parse(raw);
        expect(items).toHaveLength(1);
        expect(items[0][1]).toMatchObject({
          event_id: header.event_id, level: "warning", release: "ade@1.2.155", dist: "linux-x64", environment: "production",
          fingerprint: expected[i]!.fingerprint,
          exception: { values: [{ type: "AdeProblem", value: title, mechanism: { type: "ade", handled: true } }] },
        });
        expect(items[0][1].tags).toEqual(expected[i]!.tags);
      }

      const tags = { "pressure.signal": "os", "pressure.ram_gb": "33_64" };
      captureProblem(title, { level: "warning", fingerprint: fp("linux"), tags, handled: false });
      captureProblem(title, { level: "warning", fingerprint: fp("darwin"), tags: { ...tags, "pressure.signal": "other" } });
      captureProblem(title, { level: "warning", fingerprint: fp("win32"), tags: { ...tags, "pressure.ram_gb": "other" } });
      captureProblem(title, { level: "warning", fingerprint: [...fp("linux"), "other"], tags });
      await client.flush();
      expect(sent).toHaveLength(expected.length + 4);
      expect([lookups, contexts, mirrors]).toEqual([8, 4, 4]);
      for (const raw of sent.slice(expected.length)) {
        expect(raw).toContain("ambient-user");
        expect(raw).toContain("0123456789abcdef");
        expect(raw).toContain("ambient-diagnostics");
        expect(raw).toContain("ambient.txt");
        expect(raw).toContain("ade-log-tail");
      }
    } finally {
      unregister();
      connectSentry(null as unknown as SentryApi);
      await client.close();
    }
  });

  it.each(["http_502", "http_503", "http_504"])("keeps only the closed project publish reason %s", (reason) => {
    const hooks = createSentryEventHooks();
    const publish = (value: string) => hooks.beforeSend({
      fingerprint: ["desktop", "project_publish", "outcome_unknown"],
      exception: { values: [{ type: "AdeProblem", value: "DAEX operation failed", mechanism: { type: "ade", handled: true } }] },
      tags: { daex_isolated: "desktop_failure", area: "desktop", stage: "project_publish", failure_kind: "outcome_unknown", reason: value },
    });
    expect(publish(reason)?.tags.reason).toBe(reason);
    const other = publish(reason + " private details");
    expect(other?.tags).toBeDefined();
    expect(other?.tags).not.toHaveProperty("reason");
  });

  it("keeps startup diagnostics only for isolated fatal serve module failures", () => {
    const mirrored: unknown[] = [];
    setSentryEventMirror((event) => mirrored.push(event));
    const hooks = createSentryEventHooks();
    const closed = { startup_step: "binding", module_target: "node-pty" };
    const send = (stage: string, kind: string, level = "fatal", tags: Record<string, string> = {}) =>
      hooks.beforeSend({
        level, fingerprint: ["brain", stage, kind], extra: { detail: "private-extra" },
        exception: { values: [{ type: "AdeProblem", value: "DAEX operation failed", mechanism: { type: "ade", handled: true } }] },
        tags: { daex_isolated: "brain_failure", area: "brain", stage, failure_kind: kind,
          detail_code: "MODULE_NOT_FOUND", ...closed, ...tags },
      });
    expect(send("serve", "module")?.tags).toMatchObject(closed);
    for (const event of [
      send("serve", "module", "fatal", { startup_step: "private-step", module_target: "ws/private-path" }),
      send("serve", "module", "fatal", { detail_code: "EIO" }),
      send("serve", "module", "error"),
      send("serve", "resource"),
      send("sync_initialize", "module"),
    ]) {
      expect(event?.tags.daex_isolated).toBe("brain_failure");
      expect(event?.tags).not.toHaveProperty("startup_step");
      expect(event?.tags).not.toHaveProperty("module_target");
      expect(JSON.stringify(event)).not.toContain("private-");
    }
    expect(mirrored).toEqual([]);
  });

  it("keeps only fixed snapshot categories on isolated account publisher stalls", () => {
    const send = (stage: string, kind: string, category: string) => createSentryEventHooks().beforeSend({
      fingerprint: ["brain", stage, kind], extra: { detail: "private-extra" },
      exception: { values: [{ type: "AdeProblem", value: "DAEX operation failed", mechanism: { type: "ade", handled: true } }] },
      tags: { daex_isolated: "brain_failure", area: "brain", stage, failure_kind: kind, snapshot_failure: category },
    });
    for (const category of ["sqlite_busy", "sqlite_other", "permission", "io", "other"]) {
      expect(send("account_publish", "snapshot_stalled", category)?.tags.snapshot_failure).toBe(category);
    }
    for (const event of [
      send("account_publish", "snapshot_stalled", "io private-path"),
      send("account_publish", "machine_key_stalled", "permission"),
      send("serve", "sqlite", "sqlite_busy"),
    ]) {
      expect(event?.tags.daex_isolated).toBe("brain_failure");
      expect(event?.tags).not.toHaveProperty("snapshot_failure");
      expect(JSON.stringify(event)).not.toContain("private-");
    }
  });

  it("keeps only the closed account failure diagnostics, and only on the account stages", () => {
    const send = (stage: string, kind: string, tags: Record<string, string>) => createSentryEventHooks().beforeSend({
      fingerprint: ["desktop", stage, kind],
      exception: { values: [{ type: "AdeProblem", value: "DAEX operation failed", mechanism: { type: "ade", handled: true } }] },
      tags: { daex_isolated: "desktop_failure", area: "desktop", stage, failure_kind: kind, ...tags },
    });
    const closed = { runtime_mode: "app_fallback", cause: "domain_unavailable" };
    expect(send("account_settings", "list", closed)?.tags).toMatchObject(closed);
    expect(send("account_vault", "get", { runtime_mode: "isolated", cause: "project_registration" })?.tags)
      .toMatchObject({ runtime_mode: "isolated", cause: "project_registration" });
    const other = send("account_settings", "get", { runtime_mode: "private mode", cause: "Unknown projectId: project_0a1b2c" });
    expect(other?.fingerprint).toEqual(["desktop", "account_settings", "get"]);
    expect(other?.tags).not.toHaveProperty("runtime_mode");
    expect(other?.tags).not.toHaveProperty("cause");
    for (const cause of ["vault_scope_refused", "policy_denied", "runtime_fault"]) {
      expect(send("account_vault", "get", { route: "machine", cause })?.tags).toMatchObject({ cause });
      for (const event of [
        send("account_vault", "get", { route: "project", cause }),
        send("account_vault", "get", { cause }),
        send("account_vault", "get", { route: "machine", cause: cause + " private-data" }),
        send("account_vault", "list", { route: "machine", cause }),
        send("account_settings", "get", { route: "machine", cause }),
      ]) {
        expect(event?.tags.daex_isolated).toBe("desktop_failure");
        expect(event?.tags).not.toHaveProperty("cause");
        expect(JSON.stringify(event)).not.toContain("private-data");
      }
    }
    const elsewhere = send("project_publish", "outcome_unknown", closed);
    expect(elsewhere?.tags).toBeDefined();
    expect(elsewhere?.tags).not.toHaveProperty("runtime_mode");
    expect(elsewhere?.tags).not.toHaveProperty("cause");
  });

  it("keeps only closed auto_save stage diagnostics, and only on auto_save stage failures", () => {
    const send = (stage: string, kind: string, tags: Record<string, string>) => createSentryEventHooks().beforeSend({
      fingerprint: ["desktop", stage, kind],
      exception: { values: [{ type: "AdeProblem", value: "DAEX operation failed", mechanism: { type: "ade", handled: true } }] },
      tags: { daex_isolated: "desktop_failure", area: "desktop", stage, failure_kind: kind, ...tags },
    });
    for (const op of ["remove", "add", "exclude", "restore"]) {
      for (const cause of [
        "timeout", "worktree_missing", "index_lock", "disk_full", "permission",
        "missing_path", "filter_failed", "line_ending", "invalid_path", "unindexable_file", "other",
      ]) {
        expect(send("auto_save", "stage", { stage_op: op, stage_cause: cause })?.tags)
          .toMatchObject({ stage_op: op, stage_cause: cause });
      }
    }
    for (const event of [
      send("auto_save", "stage", { stage_op: "add private-op", stage_cause: "permission private-path" }),
      send("auto_save", "status", { stage_op: "add", stage_cause: "timeout" }),
      send("auto_save", "write_tree", { stage_op: "add", stage_cause: "disk_full" }),
      send("auto_save_sync", "push", { stage_op: "add", stage_cause: "timeout" }),
      send("project_publish", "unexpected", { stage_op: "add", stage_cause: "other" }),
    ]) {
      expect(event?.tags.daex_isolated).toBe("desktop_failure");
      expect(event?.tags).not.toHaveProperty("stage_op");
      expect(event?.tags).not.toHaveProperty("stage_cause");
      expect(JSON.stringify(event)).not.toContain("private-");
    }
  });

  it("delivers each admitted fixed problem without ambient SDK scope or attachments, preserving ordinary diagnostics", async () => {
    enableSentryDiagnostics();
    recordLogTailLine("ambient-log");
    setSentryUserResolver(() => "ambient-user");
    setSentryMachineIdResolver(() => "0123456789abcdef");
    const mirrored: unknown[] = [];
    setSentryEventMirror((event) => mirrored.push(event));
    const sent: string[] = [];
    const hooks = createSentryEventHooks({ perFingerprintPerHour: 1, totalPerHour: 500 });
    const client = new BrowserClient({
      dsn: "https://public@example.invalid/1",
      release: "ade@1.2.154", dist: "win-x64", environment: "production",
      // The SDK otherwise emits a separate aggregate client report for the
      // deliberately over-budget duplicates when we flush.
      integrations: [], stackParser: defaultStackParser, sendClientReports: false,
      beforeSend: hooks.beforeSend,
      transport: () => ({
        send: async (envelope) => { sent.push(JSON.stringify(envelope)); return { statusCode: 200 }; },
        flush: async () => true,
      }),
    });
    const scope = new Scope();
    scope.setClient(client);
    scope.setUser({ id: "ambient-id" });
    scope.setContext("machine", { name: "ambient-host" });
    scope.setExtra("path", "/ambient-folder/file");
    scope.setTags({ shell_version: "1.2.154", layer_applied: "true", custom: "ambient-tag", retry: "ambient-value" });
    scope.addBreadcrumb({ message: "ambient-crumb" });
    scope.addAttachment({ filename: "ambient.txt", data: "ambient-attachment" });
    const capture = (title: string) => scope.captureException(Object.assign(new Error(title), { name: "AdeProblem" }),
      { mechanism: { type: "ade", handled: true } });
    const expected = new Map<string, { fingerprint: string[]; level: string }>();
    for (const [marker, stages] of Object.entries(ISOLATED_FAILURES)) {
      const child = marker === "child_failure";
      const area = child ? "brain" : marker.split("_")[0]!;
      for (const [stage, kinds] of Object.entries(stages)) {
        for (const kind of kinds) {
          const fingerprint = [area, stage, kind];
          scope.setTags({ daex_isolated: marker, area, stage, failure_kind: kind });
          scope.setFingerprint(fingerprint);
          const title = child ? "DAEX child process exited unexpectedly" : "DAEX operation failed";
          const level = child ? "warning" : "error";
          scope.setLevel(level);
          expected.set(capture(title), { fingerprint, level });
          capture(title); // Still subject to the same budget.
          if (stage === "serve" || stage === "web_file_save") {
            scope.setLevel("fatal");
            expected.set(capture(title), { fingerprint, level: "fatal" });
          }
        }
      }
    }
    await client.flush();
    expect(sent).toHaveLength(expected.size);
    expect(mirrored).toHaveLength(0);
    const main = createSentryEventHooks({ perFingerprintPerHour: 1, totalPerHour: 0 });
    let forwardedFatal = false;
    for (const envelope of sent) {
      expect(envelope).not.toMatch(/ambient|attachment|breadcrumbs|contexts|stacktrace|debug_meta|transaction|user"|machine_id|0123456789abcdef/);
      const [header, items] = JSON.parse(envelope);
      expect(items).toHaveLength(1);
      expect(items[0][1]).toMatchObject({
        event_id: header.event_id, ...expected.get(header.event_id), release: "ade@1.2.154",
        dist: "win-x64", environment: "production", tags: { shell_version: "1.2.154", layer_applied: "true" },
      });
      const event = items[0][1];
      if (event.tags.stage === "web_file_save" && event.level === "fatal") {
        // Electron hands the serialized renderer event to main's SDK, which merges scope again.
        const hint = { attachments: [{ filename: "ambient.txt", data: "ambient" }] };
        const forwarded = main.beforeSend({
          ...event, tags: { ...event.tags, "event.process": "renderer", machine_id: "ambient" },
          user: { id: "ambient" }, breadcrumbs: [{ message: "ambient" }], contexts: { machine: { name: "ambient" } },
        }, hint);
        expect(forwarded).toMatchObject({ level: "fatal", fingerprint: event.fingerprint });
        expect(JSON.stringify(forwarded)).not.toMatch(/ambient|machine_id|breadcrumbs|contexts|user"/);
        expect(hint.attachments).toEqual([]);
        expect(createSentryEventHooks().beforeSend({ ...event, level: "invalid" })?.level).toBe("error");
        forwardedFatal = true;
      }
      expect(expected.delete(header.event_id)).toBe(true);
    }
    expect(forwardedFatal).toBe(true);
    // A near match is an ordinary event even when its title and marker match.
    scope.setLevel("error");
    scope.setFingerprint(["renderer", "saved_chats_sync", "apply_failed", "other"]);
    capture("DAEX operation failed");
    await client.close();
    expect(mirrored).toHaveLength(1);
    expect(sent.at(-1)).toContain("0123456789abcdef");
    expect(sent.at(-1)).toContain("ambient-user");
    expect(sent.at(-1)).toContain("ambient-crumb");
    expect(sent.at(-1)).toContain("ambient.txt");
    expect(sent.at(-1)).toContain("ade-log-tail");
  });

  it("attaches the log tail without its secrets, once per issue", () => {
    enableSentryDiagnostics();
    const pushToken = "pt_9f8e7d6c5b4a39281706f5e4"; // gitleaks:allow (a fake token the scrub must remove)
    const machineKey = "mk_live_0a1b2c3d4e5f60718293"; // gitleaks:allow (a fake key the scrub must remove)
    // A line past the cut: only a JSON line is scrubbed by key, and a cut one is no longer JSON.
    recordLogTailLine(JSON.stringify({ ts: "t1", level: "info", event: "sync.paired", meta: { pushToken, machineKey, devices: "d".repeat(4_000) } }));
    recordLogTailLine(JSON.stringify({ ts: "t2", level: "warn", event: "runtime.slow", meta: { action: "lane.list", accessToken: "short-secret-123" } }));
    // A torn line: a write cut short after a secret key. It no longer parses, so its key-matched value must still go.
    recordLogTailLine('{"ts":"t3","level":"info","event":"sync.torn","meta":{"machineKey":"torn-key-7731","note":"cut sho');
    const hooks = createSentryEventHooks();
    const firstHint: { attachments?: Array<{ filename: string; data: string | Uint8Array }> } = {};
    const repeatHint: typeof firstHint = {};
    const otherIssueHint: typeof firstHint = {};

    hooks.beforeSend(errorEvent("lane list failed"), firstHint);
    hooks.beforeSend(errorEvent("lane list failed"), repeatHint);
    hooks.beforeSend(errorEvent("chat send failed"), otherIssueHint);

    const tail = firstHint.attachments?.find((file) => file.filename.startsWith("ade-log-tail"));
    const text = String(tail?.data ?? "");
    expect(text).toContain('"event":"sync.paired"');
    expect(text).toContain('"action":"lane.list"');
    for (const secret of [pushToken, machineKey, "short-secret-123", "torn-key-7731"]) expect(text).not.toContain(secret);
    expect(repeatHint.attachments).toBeUndefined();
    expect(otherIssueHint.attachments?.some((file) => file.filename.startsWith("ade-log-tail"))).toBe(true);
  });

  it("admits quiet update causes separately but reads and sends diagnostic files only once across them", () => {
    enableSentryDiagnostics();
    recordLogTailLine(JSON.stringify({ event: "update", accessToken: "private-log-value" }));
    let reads = 0;
    const unregister = registerSentryDiagnosticAttachment("service", () => {
      reads++;
      return { filename: "service.txt", data: JSON.stringify({ accessToken: "private-file-value" }) };
    });
    try {
      const hooks = createSentryEventHooks();
      const send = (fingerprint: string[]) => {
        const hint: DiagnosticHint = {};
        const tags = { area: "auto_update", step: "brain_quiet_auto_update" };
        const event = hooks.beforeSend(errorEvent("update failed", { fingerprint, level: "warning", tags }), hint);
        expect(event).toMatchObject({ fingerprint, level: "warning", tags });
        return hint.attachments;
      };
      const family = ["auto_update", "brain_quiet_auto_update_threw"];
      const causes = ["tar_ownership", "download", "unknown"];
      const burst = Array.from({ length: 8 }, (_, i) => send([...family, causes[i % causes.length]!]));
      expect(reads).toBe(1);
      expect(burst[0]?.map(file => file.filename)).toEqual(["ade-log-tail.jsonl", "service.txt"]);
      expect(JSON.stringify(burst)).not.toMatch(/private-(log|file)-value/);
      expect(burst.slice(1).every(files => files === undefined)).toBe(true);
      expect(send(family)).toBeUndefined();
      expect(send([...family, "other"])).toHaveLength(2);
      expect(send([...family, "download", "extra"])).toHaveLength(2);
      expect(send(["auto_update", "brain_quiet_auto_update_failed"])).toHaveLength(2);
    } finally {
      unregister();
    }
  });
});
