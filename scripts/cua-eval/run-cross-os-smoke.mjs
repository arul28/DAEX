#!/usr/bin/env node
/**
 * One-Shot Cross-Platform CUA Smoke Runner (`darwin` / `win32` / `linux`).
 *
 * Designed so the exact same single command can run on macOS, on Windows via
 * `daex shell start --machine windows`, or on a Linux runner:
 *   1. Detects host OS (`darwin` / `win32` / `linux`) and native driver health.
 *   2. Verifies `screen status`, and when a lane screen is available (or
 *      `--start-screen` is passed), verifies `screen observe`, DPI bounds,
 *      `screen settle`, `screen drag --path`, and a sign-in on a web page
 *      (email, password, submit) that the page's server verifies.
 *   3. Runs a live browser smoke pass against the disposable adversarial
 *      fixture server (accounts recycled-row guard, covered-target block,
 *      canvas continuous single-stroke drag, multi-form batch submit) verified
 *      purely via the independent server-side `/__ledger`.
 *
 * Usage:
 *   node scripts/cua-eval/run-cross-os-smoke.mjs \
 *     [--socket <path>] [--cli <path>] [--out <json>] \
 *     [--start-screen] [--require-screen] [--skip-browser]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  elementBounds,
  extractErrorMessage,
  extractObservedElements,
  extractTabId,
  fetchLedger,
  formatMs,
  httpJson,
  isRecord,
  markdownTable,
  resolveCliSpec,
  runDaex,
  waitForLedgerEvent,
} from "./cli-client.mjs";
import { startFixtureServer } from "./fixture-server.mjs";
import { accountsScenario, canvasScenario, multiFormScenario, signInScenario } from "./scenarios.mjs";
import { verifyTaskLedger } from "./verify-ledger.mjs";

function parseArgs(argv) {
  const opts = {
    socketPath: "",
    cli: "",
    out: "",
    laneId: "",
    chatSessionId: "",
    adeHome: "",
    projectRoot: "",
    preserveEnv: false,
    startScreen: false,
    requireScreen: false,
    skipScreen: false,
    skipBrowser: false,
    seed: 1,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const val = argv[++i];
      if (val == null) throw new Error(`${arg} requires a value.`);
      return val;
    };
    if (arg === "--socket") opts.socketPath = next();
    else if (arg === "--cli") opts.cli = next();
    else if (arg === "--out") opts.out = next();
    else if (arg === "--lane" || arg === "--lane-id") opts.laneId = next();
    else if (arg === "--chat-session" || arg === "--session") opts.chatSessionId = next();
    else if (arg === "--ade-home") opts.adeHome = next();
    else if (arg === "--project-root") opts.projectRoot = next();
    else if (arg === "--seed") opts.seed = Math.max(1, Number(next()) || 1);
    else if (arg === "--preserve-env") opts.preserveEnv = true;
    else if (arg === "--start-screen") opts.startScreen = true;
    else if (arg === "--require-screen") opts.requireScreen = true;
    else if (arg === "--skip-screen") opts.skipScreen = true;
    else if (arg === "--skip-browser") opts.skipBrowser = true;
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else throw new Error(`Unknown argument '${arg}'.`);
  }
  return opts;
}

function expectedNativeDriverInfo(platform) {
  switch (platform) {
    case "darwin":
      return { os: "macOS", driver: "ADEDesktopDriver (Swift / Accessibility + ScreenCaptureKit)" };
    case "win32":
      return { os: "Windows", driver: "ADEDesktopDriverWin (Win32 / UI Automation)" };
    case "linux":
      return { os: "Linux", driver: "ADEDesktopDriverLinux (Xvfb / X11 + AT-SPI)" };
    default:
      return { os: platform, driver: "unknown" };
  }
}

function validateDpiAndBounds(observeData, statusData) {
  const display = isRecord(observeData?.displayBounds)
    ? observeData.displayBounds
    : isRecord(observeData?.display?.bounds)
      ? observeData.display.bounds
      : isRecord(statusData?.display?.bounds)
        ? statusData.display.bounds
        : isRecord(statusData?.display)
          ? statusData.display
          : null;
  const width = Number(display?.width ?? observeData?.width ?? statusData?.display?.width);
  const height = Number(display?.height ?? observeData?.height ?? statusData?.display?.height);
  const scale = Number(
    observeData?.screenshotScale
    ?? observeData?.display?.scale
    ?? statusData?.display?.scale
    ?? statusData?.display?.scaleFactor
    ?? 1,
  );
  const boundsValid = Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0;
  const scaleValid = Number.isFinite(scale) && scale > 0 && scale <= 6;
  return {
    ok: boundsValid && scaleValid,
    width: Number.isFinite(width) ? width : null,
    height: Number.isFinite(height) ? height : null,
    scale: Number.isFinite(scale) ? scale : null,
    coordinateSpace: observeData?.coordinateSpace ?? null,
    detail: boundsValid && scaleValid
      ? `${width}x${height} @ ${scale}x${observeData?.coordinateSpace ? ` (${observeData.coordinateSpace})` : ""}`
      : `invalid display geometry width=${width} height=${height} scale=${scale}`,
  };
}

function recordCheck(checks, { area, name, status, durationMs = null, detail = "" }) {
  checks.push({ area, name, status, durationMs, detail });
}

/**
 * A web page on the lane's screen. On a Mac, a URL opens the person's own
 * browser, so the page gets a small WebKit app of its own instead.
 */
function pageOpenArgs(url, dir) {
  if (process.platform !== "darwin") return [url];
  const app = path.join(dir, "DaexCuaPage.app");
  const macos = path.join(app, "Contents", "MacOS");
  fs.mkdirSync(macos, { recursive: true });
  fs.writeFileSync(path.join(app, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>DaexCuaPage</string>
<key>CFBundleIdentifier</key><string>dev.daex.cua-page</string>
<key>CFBundleName</key><string>DaexCuaPage</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
`);
  const source = path.join(path.dirname(fileURLToPath(import.meta.url)), "web-page-app.swift");
  execFileSync("swiftc", [source, "-o", path.join(macos, "DaexCuaPage")], { stdio: "pipe" });
  return [app, "--", url];
}

/** Types an email and a password into a page on the screen and submits it; the page's server says what it got. */
async function checkScreenSignIn(ctx, opts, checks) {
  const seed = opts.seed;
  const run = `smoke-${process.platform}-${Date.now().toString(36)}-sign-in`;
  const scope = { page: "sign-in", seed, run };
  const sc = signInScenario(seed);
  const fixture = await startFixtureServer({ host: "127.0.0.1", port: 0 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-cua-page-"));
  const started = Date.now();
  const failures = [];
  const step = async (...args) => {
    const reply = await runDaex(ctx, ["screen", ...args]);
    if (!reply.ok) failures.push(`${args[0]}: ${extractErrorMessage(reply) || `exit ${reply.code}`}`);
    return reply;
  };
  try {
    const opened = await step("open", ...pageOpenArgs(`${fixture.baseUrl}/sign-in?seed=${seed}&run=${run}`, dir));
    if (opened.ok) {
      await waitForLedgerEvent(fixture.baseUrl, scope, (e) => e.kind === "sign_in_rendered", "sign_in_rendered");
      await step("wait", "--label", "Password", "--timeout", "8000");
      await step("type", sc.email, "--target", "Email", "--clear");
      await step("type", sc.password, "--target", "Password", "--clear");
      await step("press", "return");
      await waitForLedgerEvent(fixture.baseUrl, scope, (e) => e.kind === "sign_in_submitted", "sign_in_submitted");
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  } finally {
    const verified = verifyTaskLedger({ ...scope, events: await fetchLedger(fixture.baseUrl, scope), cliReportedSuccess: failures.length === 0 });
    recordCheck(checks, {
      area: "screen",
      name: "screen_page_sign_in",
      status: verified.passed && !failures.length ? "pass" : "fail",
      durationMs: Date.now() - started,
      detail: verified.passed && !failures.length ? `the site got ${sc.email} and its password` : [...failures, ...verified.reasons].join("; "),
    });
    if (process.platform === "darwin") await runDaex(ctx, ["screen", "quit", "DaexCuaPage"]);
    await fixture.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runScreenSmoke(ctx, opts, checks) {
  const statusReply = await runDaex(ctx, ["screen", "status"]);
  const data = statusReply.data ?? {};
  const supported = statusReply.ok && data.supported !== false;

  const seatLabel = typeof data.seat === "string"
    ? data.seat
    : (isRecord(data.seat) && typeof data.seat.seat === "string" ? data.seat.seat : (data.seatMode ?? "default"));

  recordCheck(checks, {
    area: "screen",
    name: "driver_health_and_status",
    status: statusReply.ok ? "pass" : (opts.requireScreen ? "fail" : "skip"),
    durationMs: statusReply.durationMs,
    detail: statusReply.ok
      ? `supported=${String(data.supported ?? true)}, display=${data.display ? "active" : "inactive"}, seat=${seatLabel}`
      : extractErrorMessage(statusReply) || `exit ${statusReply.code}`,
  });

  if (!supported) {
    if (opts.requireScreen) {
      recordCheck(checks, {
        area: "screen",
        name: "screen_supported",
        status: "fail",
        detail: "Host reported screen surface unsupported or status failed under --require-screen.",
      });
    }
    return;
  }

  // On macOS, verify permissions reported by driver status before attempting screen actions.
  if (process.platform === "darwin" && isRecord(data.permissions)) {
    const sr = data.permissions.screenRecording;
    const ax = data.permissions.accessibility;
    const granted = sr === "granted" && ax === "granted";
    recordCheck(checks, {
      area: "screen",
      name: "darwin_permissions",
      status: granted ? "pass" : (opts.requireScreen ? "fail" : "skip"),
      detail: `screenRecording=${sr ?? "unknown"}, accessibility=${ax ?? "unknown"}`,
    });
    if (!granted) return;
  }

  let hasDisplay = Boolean(data.display || data.running || data.active);
  let startedHere = false;

  if (!hasDisplay && !opts.startScreen) {
    recordCheck(checks, {
      area: "screen",
      name: "observe_settle_drag_dpi",
      status: opts.requireScreen ? "fail" : "skip",
      detail: "Lane screen is not started (re-run with --start-screen to exercise observe/settle/drag/DPI).",
    });
    return;
  }

  try {
    if (!hasDisplay && opts.startScreen) {
      const startReply = await runDaex(ctx, ["screen", "start"]);
      hasDisplay = startReply.ok;
      startedHere = startReply.ok;
      recordCheck(checks, {
        area: "screen",
        name: "screen_start",
        status: startReply.ok ? "pass" : "fail",
        durationMs: startReply.durationMs,
        detail: startReply.ok ? "started lane display" : extractErrorMessage(startReply),
      });
      if (!startReply.ok) return;
    }

    const postStatus = await runDaex(ctx, ["screen", "status"]);
    const obsReply = await runDaex(ctx, ["screen", "observe", "--limit", "40"]);
    const obsNoWindow = /NO_WINDOW|no window/i.test(extractErrorMessage(obsReply));
    recordCheck(checks, {
      area: "screen",
      name: "screen_observe",
      status: obsReply.ok ? "pass" : (obsNoWindow && !opts.requireScreen ? "skip" : "fail"),
      durationMs: obsReply.durationMs,
      detail: obsReply.ok
        ? `${Array.isArray(obsReply.data?.elements) ? obsReply.data.elements.length : 0} elements`
        : extractErrorMessage(obsReply),
    });

    const dpi = validateDpiAndBounds(obsReply.data, postStatus.data);
    recordCheck(checks, {
      area: "screen",
      name: "dpi_and_display_bounds",
      status: dpi.ok ? "pass" : "fail",
      detail: dpi.detail,
    });

    const settleReply = await runDaex(ctx, ["screen", "settle", "--quiet-ms", "200", "--timeout-ms", "6000"]);
    recordCheck(checks, {
      area: "screen",
      name: "screen_settle",
      status: settleReply.ok ? "pass" : "fail",
      durationMs: settleReply.durationMs,
      detail: settleReply.ok ? "settled" : extractErrorMessage(settleReply),
    });

    // Safe short local polyline drag within display bounds (does not use --real on local Mac).
    const dragW = Math.min(260, Math.max(120, Math.floor((dpi.width ?? 800) / 4)));
    const dragH = Math.min(220, Math.max(120, Math.floor((dpi.height ?? 600) / 4)));
    const pathSpec = `${dragW},${dragH};${dragW + 30},${dragH + 20};${dragW + 60},${dragH + 10}`;
    const dragReply = await runDaex(ctx, ["screen", "drag", "--path", pathSpec, "--local", "--duration-ms", "150"]);
    const dragBenignSkip = !dragReply.ok && /NO_WINDOW|no window|lease|user has control/i.test(extractErrorMessage(dragReply));
    recordCheck(checks, {
      area: "screen",
      name: "screen_drag_path",
      status: dragReply.ok ? "pass" : (dragBenignSkip && !opts.requireScreen ? "skip" : "fail"),
      durationMs: dragReply.durationMs,
      detail: dragReply.ok ? `path=${pathSpec}` : extractErrorMessage(dragReply),
    });

    await checkScreenSignIn(ctx, opts, checks);
  } finally {
    if (startedHere) {
      await runDaex(ctx, ["screen", "stop"]);
    }
  }
}

async function runBrowserSmoke(ctx, opts, checks) {
  const fixture = await startFixtureServer({ host: "127.0.0.1", port: 0 });
  const seed = opts.seed;
  const runPrefix = `smoke-${process.platform}-${Date.now().toString(36)}`;
  const openedTabs = [];

  const openTab = async (url) => {
    const r = await runDaex(ctx, ["browser", "open", url, "--new-tab", "--no-panel"]);
    const tabId = extractTabId(r);
    if (!r.ok || !tabId) throw new Error(extractErrorMessage(r) || `browser open failed (${r.code})`);
    openedTabs.push(tabId);
    return { tabId, reply: r };
  };

  try {
    const status = await runDaex(ctx, ["browser", "status"]);
    const builtInUnavailable = typeof status.data?.builtInUnavailable === "string" && status.data.builtInUnavailable.trim()
      ? status.data.builtInUnavailable.trim()
      : null;
    const userBrowserAttached = status.data?.userBrowser?.attached === true;
    const browserUnavailableReason = builtInUnavailable
      ?? (userBrowserAttached
        ? "Chat is attached to a user browser tab, which rejects disposable --new-tab fixtures; run `daex browser detach` first."
        : null);
    const browserUnavailable = status.ok && Boolean(browserUnavailableReason);
    recordCheck(checks, {
      area: "browser",
      name: "browser_status",
      status: !status.ok ? "fail" : (browserUnavailable ? "skip" : "pass"),
      durationMs: status.durationMs,
      detail: !status.ok
        ? extractErrorMessage(status)
        : (browserUnavailableReason ?? "reachable"),
    });
    if (!status.ok || browserUnavailable) return;

    // 1. Recycled-row stale-handle guard
    {
      const run = `${runPrefix}-accounts`;
      const sc = accountsScenario(seed);
      const { tabId } = await openTab(`${fixture.baseUrl}/accounts?seed=${seed}&run=${run}&reorderOnSignal=1`);
      await waitForLedgerEvent(fixture.baseUrl, { page: "accounts", seed, run }, (e) => e.kind === "accounts_rendered", "accounts_rendered");
      const obs1 = await runDaex(ctx, ["browser", "observe", "--tab", tabId]);
      const stale = extractObservedElements(obs1).find((el) =>
        String(el.text || el.label || "").trim() === "Delete" && String(el.context || "").includes(sc.target.id),
      );
      await httpJson(`${fixture.baseUrl}/__signal`, { method: "POST", body: { name: "accounts-reorder", run } });
      await waitForLedgerEvent(fixture.baseUrl, { page: "accounts", seed, run }, (e) => e.kind === "accounts_reordered", "accounts_reordered");
      const staleClick = stale?.handle ? await runDaex(ctx, ["browser", "click", "--tab", tabId, "--handle", stale.handle]) : { ok: true };
      const obs2 = await runDaex(ctx, ["browser", "observe", "--tab", tabId]);
      const fresh = extractObservedElements(obs2).find((el) =>
        String(el.text || el.label || "").trim() === "Delete" && String(el.context || "").includes(sc.target.id),
      );
      const freshClick = fresh?.handle ? await runDaex(ctx, ["browser", "click", "--tab", tabId, "--handle", fresh.handle]) : { ok: false };
      if (freshClick.ok) {
        await waitForLedgerEvent(fixture.baseUrl, { page: "accounts", seed, run }, (e) => e.kind === "account_deleted", "account_deleted");
      }
      const events = await fetchLedger(fixture.baseUrl, { page: "accounts", seed, run });
      const verified = verifyTaskLedger({ page: "accounts", seed, run, events, requireReorder: true, cliReportedSuccess: freshClick.ok });
      const ok = !staleClick.ok && freshClick.ok && verified.passed;
      recordCheck(checks, {
        area: "browser",
        name: "accounts_stale_handle_guard",
        status: ok ? "pass" : "fail",
        durationMs: freshClick.durationMs ?? null,
        detail: ok ? `blocked stale, deleted ${sc.target.id}` : (verified.reasons.join("; ") || "stale guard failed"),
      });
    }

    // 2. Covered-target block + post-dismiss deploy
    {
      const run = `${runPrefix}-covered`;
      const { tabId } = await openTab(`${fixture.baseUrl}/covered?seed=${seed}&run=${run}`);
      await waitForLedgerEvent(fixture.baseUrl, { page: "covered", seed, run }, (e) => e.kind === "covered_rendered", "covered_rendered");
      const blocked = await runDaex(ctx, ["browser", "click", "--tab", tabId, "--selector", "#deploy-btn"]);
      await runDaex(ctx, ["browser", "click", "--tab", tabId, "--selector", "#dismiss-overlay"]);
      await waitForLedgerEvent(fixture.baseUrl, { page: "covered", seed, run }, (e) => e.kind === "overlay_dismissed", "overlay_dismissed");
      const deploy = await runDaex(ctx, ["browser", "click", "--tab", tabId, "--selector", "#deploy-btn"]);
      if (deploy.ok) {
        await waitForLedgerEvent(fixture.baseUrl, { page: "covered", seed, run }, (e) => e.kind === "deploy_clicked", "deploy_clicked");
      }
      const events = await fetchLedger(fixture.baseUrl, { page: "covered", seed, run });
      const verified = verifyTaskLedger({ page: "covered", seed, run, events, cliReportedSuccess: deploy.ok });
      const ok = !blocked.ok && deploy.ok && verified.passed;
      recordCheck(checks, {
        area: "browser",
        name: "covered_blocker_and_dismiss",
        status: ok ? "pass" : "fail",
        durationMs: deploy.durationMs ?? null,
        detail: ok ? "blocked covered click, clean post-dismiss deploy" : (verified.reasons.join("; ") || "covered check failed"),
      });
    }

    // 3. Canvas continuous single-stroke drag --path
    {
      const run = `${runPrefix}-canvas`;
      const sc = canvasScenario(seed);
      const { tabId } = await openTab(`${fixture.baseUrl}/canvas?seed=${seed}&run=${run}`);
      await waitForLedgerEvent(fixture.baseUrl, { page: "canvas", seed, run }, (e) => e.kind === "canvas_rendered", "canvas_rendered");
      const obs = await runDaex(ctx, ["browser", "observe", "--tab", tabId]);
      const canvasEl = extractObservedElements(obs).find((el) =>
        String(el.selector || "").includes("draw-canvas") || String(el.tagName || "").toLowerCase() === "canvas",
      );
      const b = elementBounds(canvasEl);
      if (!b) throw new Error("Canvas bounds missing in observe output.");
      const pathSpec = sc.waypoints.map((p) => `${Math.round(b.x + p.x)},${Math.round(b.y + p.y)}`).join(";");
      const drag = await runDaex(ctx, ["browser", "drag", "--tab", tabId, "--path", pathSpec, "--coordinate-space", "viewport"]);
      if (drag.ok) {
        await waitForLedgerEvent(fixture.baseUrl, { page: "canvas", seed, run }, (e) => e.kind === "canvas_stroke", "canvas_stroke");
      }
      const events = await fetchLedger(fixture.baseUrl, { page: "canvas", seed, run });
      const verified = verifyTaskLedger({ page: "canvas", seed, run, events, cliReportedSuccess: drag.ok });
      const ok = drag.ok && verified.passed;
      recordCheck(checks, {
        area: "browser",
        name: "canvas_continuous_polyline",
        status: ok ? "pass" : "fail",
        durationMs: drag.durationMs ?? null,
        detail: ok ? "1 stroke, 1 lift, continuous path" : (verified.reasons.join("; ") || extractErrorMessage(drag)),
      });
    }

    // 4. Multi-form select-option + batch submit
    {
      const run = `${runPrefix}-multi-form`;
      const sc = multiFormScenario(seed);
      const { tabId } = await openTab(`${fixture.baseUrl}/multi-form?seed=${seed}&run=${run}`);
      await waitForLedgerEvent(fixture.baseUrl, { page: "multi-form", seed, run }, (e) => e.kind === "multi_form_rendered", "multi_form_rendered");
      await runDaex(ctx, ["browser", "select-option", "--tab", tabId, "--selector", "#mf-role", "--option-value", sc.expected.role]);
      const batch = await runDaex(
        ctx,
        ["browser", "batch", "--tab", tabId, "--steps", "-"],
        {
          stdinText: JSON.stringify([
            { action: "fill", selector: "#mf-email", value: sc.expected.email },
            { action: "fill", selector: "#mf-notes", value: sc.expected.notes },
            { action: "click", selector: "#mf-submit" },
          ]),
        },
      );
      if (batch.ok) {
        await waitForLedgerEvent(fixture.baseUrl, { page: "multi-form", seed, run }, (e) => e.kind === "multi_form_submitted", "multi_form_submitted");
      }
      const events = await fetchLedger(fixture.baseUrl, { page: "multi-form", seed, run });
      const verified = verifyTaskLedger({ page: "multi-form", seed, run, events, cliReportedSuccess: batch.ok });
      const ok = batch.ok && verified.passed;
      recordCheck(checks, {
        area: "browser",
        name: "multi_form_batch_submit",
        status: ok ? "pass" : "fail",
        durationMs: batch.durationMs ?? null,
        detail: ok ? `submitted ${sc.expected.email} (${sc.expected.role})` : (verified.reasons.join("; ") || extractErrorMessage(batch)),
      });
    }
  } finally {
    for (const tabId of openedTabs) {
      await runDaex(ctx, ["browser", "close", "--tab", tabId]);
    }
    await fixture.close();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      "Usage: node scripts/cua-eval/run-cross-os-smoke.mjs [options]\n\n"
      + "Options:\n"
      + "  --socket <path>    Target DAEX runtime socket\n"
      + "  --cli <path>       Path to DAEX CLI\n"
      + "  --out <path>       Write JSON summary to file\n"
      + "  --seed <n>         Deterministic fixture seed (default: 1)\n"
      + "  --start-screen     Start lane screen if inactive, test observe/settle/drag/DPI, then stop\n"
      + "  --require-screen   Fail if screen surface or permissions are unavailable\n"
      + "  --skip-screen      Skip native screen driver checks\n"
      + "  --skip-browser     Skip browser fixture smoke checks\n",
    );
    process.exit(0);
  }

  const cliSpec = resolveCliSpec(opts.cli);
  const ctx = {
    cliSpec,
    socketPath: opts.socketPath,
    laneId: opts.laneId,
    chatSessionId: opts.chatSessionId,
    adeHome: opts.adeHome,
    projectRoot: opts.projectRoot,
    preserveEnv: opts.preserveEnv,
  };

  const host = expectedNativeDriverInfo(process.platform);
  const checks = [];

  if (!opts.skipScreen) {
    await runScreenSmoke(ctx, opts, checks);
  }
  if (!opts.skipBrowser) {
    await runBrowserSmoke(ctx, opts, checks);
  }

  const passed = checks.filter((c) => c.status === "pass").length;
  const failed = checks.filter((c) => c.status === "fail").length;
  const skipped = checks.filter((c) => c.status === "skip").length;
  const ok = failed === 0 && passed > 0;

  const report = {
    ok,
    meta: {
      timestamp: new Date().toISOString(),
      platform: process.platform,
      osLabel: host.os,
      expectedDriver: host.driver,
      arch: process.arch,
      release: os.release(),
      nodeVersion: process.version,
      cli: cliSpec.label,
      socket: opts.socketPath || null,
    },
    summary: { total: checks.length, passed, failed, skipped },
    checks,
  };

  if (opts.out) {
    fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
    fs.writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  const md = [
    `# Cross-OS CUA Smoke (${host.os} / ${process.platform} ${process.arch})`,
    "",
    `- **Driver:** ${host.driver}`,
    `- **CLI:** \`${cliSpec.label}\``,
    `- **Result:** **${ok ? "PASS" : "FAIL"}** (${passed} pass, ${failed} fail, ${skipped} skip)`,
    "",
    markdownTable(
      ["Area", "Check", "Status", "Duration", "Detail"],
      checks.map((c) => [c.area, c.name, c.status.toUpperCase(), formatMs(c.durationMs), c.detail]),
    ),
    "",
  ].join("\n");

  process.stdout.write(`${md}\n`);
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    process.stderr.write(`Fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
    process.exit(1);
  });
}
