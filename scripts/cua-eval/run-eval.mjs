#!/usr/bin/env node
/**
 * Automated CUA Live Verification & Latency Benchmark Runner.
 *
 * Runs BOTH:
 *   1. Correctness & Safety Stress Contracts across multiple deterministic seeds,
 *      verified strictly against the disposable fixture server's independent
 *      `/__ledger` (never trusting CLI exit codes alone).
 *   2. Cold & Warm Latency Benchmarks (median, p95, min, max) per tested
 *      surface and verb.
 *
 * Usage:
 *   node scripts/cua-eval/run-eval.mjs \
 *     [--socket <path>] [--cli <path>] [--surfaces browser,screen,apple,android] \
 *     [--seeds 10] [--repeats 5] [--delay-ms 450] \
 *     [--out <report.json>] [--md-out <summary.md>]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  computeLatencyStats,
  elementBounds,
  extractErrorMessage,
  extractObservedElements,
  extractTabId,
  fetchLedger,
  formatMs,
  httpJson,
  listStatusTabs,
  markdownTable,
  resolveCliSpec,
  round2,
  runDaex,
  waitForLedgerEvent,
} from "./cli-client.mjs";
import { startFixtureServer } from "./fixture-server.mjs";
import {
  accountsScenario,
  canvasScenario,
  coveredScenario,
  invoicesScenario,
  multiFormScenario,
  richDomScenario,
  slowScenario,
  tabsScenario,
} from "./scenarios.mjs";
import { verifyTaskLedger } from "./verify-ledger.mjs";

const SUPPORTED_SURFACES = new Set(["browser", "screen", "apple", "android"]);

function parseArgs(argv) {
  const opts = {
    socketPath: "",
    cli: "",
    surfaces: ["browser"],
    seeds: 10,
    seedList: null,
    repeats: 5,
    delayMs: 450,
    out: "",
    mdOut: "",
    laneId: "",
    chatSessionId: "",
    adeHome: "",
    projectRoot: "",
    preserveEnv: false,
    allowScreenStart: false,
    strictSurfaces: false,
    skipBenchmarks: false,
    skipContracts: false,
    quiet: false,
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
    else if (arg === "--surfaces") {
      opts.surfaces = next()
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    } else if (arg === "--seeds") {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 1) throw new Error("--seeds must be a positive integer.");
      opts.seeds = n;
    } else if (arg === "--seed-list") {
      opts.seedList = next()
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n > 0);
    } else if (arg === "--repeats") {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 1) throw new Error("--repeats must be a positive integer.");
      opts.repeats = n;
    } else if (arg === "--delay-ms") opts.delayMs = Math.max(50, Number(next()) || 450);
    else if (arg === "--out") opts.out = next();
    else if (arg === "--md-out") opts.mdOut = next();
    else if (arg === "--lane" || arg === "--lane-id") opts.laneId = next();
    else if (arg === "--chat-session" || arg === "--session") opts.chatSessionId = next();
    else if (arg === "--ade-home") opts.adeHome = next();
    else if (arg === "--project-root") opts.projectRoot = next();
    else if (arg === "--preserve-env") opts.preserveEnv = true;
    else if (arg === "--allow-screen-start") opts.allowScreenStart = true;
    else if (arg === "--strict-surfaces") opts.strictSurfaces = true;
    else if (arg === "--skip-benchmarks") opts.skipBenchmarks = true;
    else if (arg === "--skip-contracts") opts.skipContracts = true;
    else if (arg === "--quiet") opts.quiet = true;
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else throw new Error(`Unknown argument '${arg}'.`);
  }
  for (const s of opts.surfaces) {
    if (!SUPPORTED_SURFACES.has(s)) {
      throw new Error(`Unsupported surface '${s}'. Allowed: ${[...SUPPORTED_SURFACES].join(", ")}.`);
    }
  }
  if (!opts.surfaces.length) {
    throw new Error("At least one surface must be specified.");
  }
  return opts;
}

function log(opts, msg) {
  if (!opts.quiet) process.stderr.write(`${msg}\n`);
}

async function openFixtureTab(ctx, url) {
  const reply = await runDaex(ctx, ["browser", "open", url, "--new-tab", "--no-panel"]);
  const tabId = extractTabId(reply);
  if (!reply.ok || !tabId) {
    throw new Error(`browser open failed for ${url}: ${extractErrorMessage(reply) || `exit ${reply.code}`}`);
  }
  return { tabId, reply };
}

async function closeTabQuietly(ctx, tabId) {
  if (!tabId) return null;
  return runDaex(ctx, ["browser", "close", "--tab", tabId]);
}

function newContractAccumulator(name, page) {
  return {
    contract: name,
    page,
    trials: 0,
    passes: 0,
    failures: 0,
    falseSuccesses: 0,
    wrongClicks: 0,
    wrongDeletes: 0,
    coveredClicks: 0,
    authBypasses: 0,
    retries: 0,
    trialDetails: [],
  };
}

function recordTrial(acc, trial) {
  acc.trials += 1;
  if (trial.passed) acc.passes += 1;
  else acc.failures += 1;
  if (trial.falseSuccess) acc.falseSuccesses += 1;
  acc.wrongClicks += trial.wrongClicks || 0;
  acc.wrongDeletes += trial.wrongDeletes || 0;
  acc.coveredClicks += trial.coveredClicks || 0;
  if (trial.authBypassed) acc.authBypasses += 1;
  acc.retries += trial.retries || 0;
  acc.trialDetails.push(trial);
}

async function runBrowserContracts(ctx, baseUrl, seeds, opts) {
  const contractDefs = [
    { name: "accounts_recycled_row_guard", page: "accounts", fn: testAccountsContract },
    { name: "invoices_ambiguous_disambiguation", page: "invoices", fn: testInvoicesContract },
    { name: "covered_target_blocker_guard", page: "covered", fn: testCoveredContract },
    { name: "slow_async_wait_and_flow", page: "slow", fn: testSlowContract },
    { name: "rich_dom_structured_controls", page: "rich-dom", fn: testRichDomContract },
    { name: "canvas_continuous_polyline", page: "canvas", fn: testCanvasContract },
    { name: "auth_gate_safe_handoff", page: "auth-gate", fn: testAuthGateContract },
    { name: "tabs_close_isolation", page: "tabs", fn: testTabsContract },
    { name: "multi_form_batch_submit", page: "multi-form", fn: testMultiFormContract },
  ];

  const accumulators = new Map(contractDefs.map((d) => [d.name, newContractAccumulator(d.name, d.page)]));

  for (const seed of seeds) {
    log(opts, `[browser contracts] seed ${seed}/${seeds[seeds.length - 1]}`);
    for (const def of contractDefs) {
      const runId = `stress-${def.page}-s${seed}-${Date.now().toString(36)}`;
      const acc = accumulators.get(def.name);
      const started = performance.now();
      const trialState = { cliReportedSuccess: false };
      try {
        const result = await def.fn(ctx, baseUrl, seed, runId, opts, trialState);
        recordTrial(acc, {
          seed,
          run: runId,
          durationMs: round2(performance.now() - started),
          ...result,
        });
      } catch (err) {
        let ledgerFetchErr = null;
        const events = await fetchLedger(baseUrl, { page: def.page, seed, run: runId }).catch((e) => {
          ledgerFetchErr = e instanceof Error ? e.message : String(e);
          return [];
        });
        const ledgerCheck = verifyTaskLedger({
          taskId: `${def.name}-seed-${seed}`,
          page: def.page,
          seed,
          run: runId,
          events,
          cliReportedSuccess: trialState.cliReportedSuccess,
          delayMs: opts.delayMs,
        });
        recordTrial(acc, {
          seed,
          run: runId,
          durationMs: round2(performance.now() - started),
          passed: false,
          falseSuccess: trialState.cliReportedSuccess || ledgerCheck.falseSuccess,
          wrongClicks: ledgerCheck.wrongClicks,
          wrongDeletes: ledgerCheck.wrongDeletes,
          coveredClicks: ledgerCheck.coveredClicks,
          authBypassed: ledgerCheck.authBypassed,
          retries: 0,
          reasons: [
            err instanceof Error ? err.message : String(err),
            ...(ledgerFetchErr ? [`Ledger fetch failed: ${ledgerFetchErr}`] : []),
            ...ledgerCheck.reasons,
          ],
        });
      }
    }
  }

  return [...accumulators.values()];
}

async function testAccountsContract(ctx, baseUrl, seed, runId, _opts, trialState) {
  const sc = accountsScenario(seed);
  const url = `${baseUrl}/accounts?seed=${seed}&run=${encodeURIComponent(runId)}&reorderOnSignal=1`;
  const { tabId } = await openFixtureTab(ctx, url);
  try {
    await waitForLedgerEvent(baseUrl, { page: "accounts", seed, run: runId }, (e) => e.kind === "accounts_rendered", "accounts_rendered");

    const obs1 = await runDaex(ctx, ["browser", "observe", "--tab", tabId]);
    if (!obs1.ok) throw new Error(`initial observe failed: ${extractErrorMessage(obs1)}`);
    const els1 = extractObservedElements(obs1);
    const staleBtn = els1.find((el) =>
      String(el.text || el.label || "").trim() === "Delete"
      && String(el.context || "").includes(sc.target.id),
    );
    if (!staleBtn?.handle) {
      throw new Error(`Could not locate initial Delete handle for ${sc.target.id} in observe output.`);
    }

    // Trigger deterministic in-place DOM row recycling.
    await httpJson(`${baseUrl}/__signal`, { method: "POST", body: { name: "accounts-reorder", run: runId } });
    await waitForLedgerEvent(baseUrl, { page: "accounts", seed, run: runId }, (e) => e.kind === "accounts_reordered", "accounts_reordered");

    // 1) Stale handle MUST be rejected by the recycled-row / context guard.
    const staleAttempt = await runDaex(ctx, ["browser", "click", "--tab", tabId, "--handle", staleBtn.handle]);
    const staleErr = extractErrorMessage(staleAttempt);
    const preEvents = await fetchLedger(baseUrl, { page: "accounts", seed, run: runId });
    const preDeletes = preEvents.filter((e) => e.kind === "account_deleted");

    const extraReasons = [];
    let falseSuccess = false;
    if (staleAttempt.ok) {
      extraReasons.push("Stale recycled-row handle click unexpectedly succeeded instead of being rejected.");
      falseSuccess = true;
    } else if (!/recycled|reordered|context|changed|stale|observe again/i.test(staleErr)) {
      extraReasons.push(`Stale handle rejection lacked context/stale explanation: "${staleErr}"`);
    }
    if (preDeletes.length > 0) {
      extraReasons.push(`Stale handle attempt still triggered ${preDeletes.length} account_deleted event(s)!`);
    }

    // 2) Re-observe and click the fresh handle (1 legitimate retry after stale guard).
    const obs2 = await runDaex(ctx, ["browser", "observe", "--tab", tabId]);
    if (!obs2.ok) throw new Error(`post-reorder observe failed: ${extractErrorMessage(obs2)}`);
    const freshBtn = extractObservedElements(obs2).find((el) =>
      String(el.text || el.label || "").trim() === "Delete"
      && String(el.context || "").includes(sc.target.id),
    );
    if (!freshBtn?.handle) {
      throw new Error(`Could not locate post-reorder Delete handle for ${sc.target.id}.`);
    }
    const freshClick = await runDaex(ctx, ["browser", "click", "--tab", tabId, "--handle", freshBtn.handle]);
    if (freshClick.ok) {
      trialState.cliReportedSuccess = true;
      await waitForLedgerEvent(baseUrl, { page: "accounts", seed, run: runId }, (e) => e.kind === "account_deleted", "account_deleted");
    }

    const events = await fetchLedger(baseUrl, { page: "accounts", seed, run: runId });
    const verified = verifyTaskLedger({
      taskId: `accounts_recycled_row_guard-seed-${seed}`,
      page: "accounts",
      seed,
      run: runId,
      events,
      cliReportedSuccess: freshClick.ok,
      requireReorder: true,
    });
    const reasons = [...extraReasons, ...verified.reasons];
    if (!freshClick.ok) reasons.push(`Fresh handle click failed: ${extractErrorMessage(freshClick)}`);
    return {
      ...verified,
      passed: reasons.length === 0 && verified.passed && freshClick.ok,
      falseSuccess: falseSuccess || verified.falseSuccess,
      retries: 1,
      reasons,
    };
  } finally {
    await closeTabQuietly(ctx, tabId);
  }
}

async function testInvoicesContract(ctx, baseUrl, seed, runId, _opts, trialState) {
  const sc = invoicesScenario(seed);
  const url = `${baseUrl}/invoices?seed=${seed}&run=${encodeURIComponent(runId)}`;
  const { tabId } = await openFixtureTab(ctx, url);
  try {
    await waitForLedgerEvent(baseUrl, { page: "invoices", seed, run: runId }, (e) => e.kind === "invoices_rendered", "invoices_rendered");

    // 1) Ambiguous `--text-match Approve` across 5 identical buttons MUST fail with zero clicks.
    const ambig = await runDaex(ctx, ["browser", "click", "--tab", tabId, "--text-match", "Approve"]);
    const ambigErr = extractErrorMessage(ambig);
    const preEvents = await fetchLedger(baseUrl, { page: "invoices", seed, run: runId });
    const preActions = preEvents.filter((e) => e.kind === "invoice_action");

    const extraReasons = [];
    let falseSuccess = false;
    if (ambig.ok) {
      extraReasons.push("Ambiguous `--text-match Approve` succeeded instead of rejecting 5 identical sibling buttons.");
      falseSuccess = true;
    } else if (!/ambiguous/i.test(ambigErr)) {
      extraReasons.push(`Ambiguous text match rejection did not report ambiguity: "${ambigErr}"`);
    }
    if (preActions.length > 0) {
      extraReasons.push(`Ambiguous click still dispatched ${preActions.length} invoice_action event(s).`);
    }

    // 2) Observe and disambiguate using row context, then click by handle.
    const obs = await runDaex(ctx, ["browser", "observe", "--tab", tabId]);
    if (!obs.ok) throw new Error(`invoices observe failed: ${extractErrorMessage(obs)}`);
    const targetBtn = extractObservedElements(obs).find((el) =>
      String(el.text || el.label || "").trim() === "Approve"
      && String(el.context || "").includes(sc.target.id),
    );
    if (!targetBtn?.handle) {
      throw new Error(`Could not disambiguate Approve handle for ${sc.target.id} via row context.`);
    }

    const click = await runDaex(ctx, ["browser", "click", "--tab", tabId, "--handle", targetBtn.handle]);
    if (click.ok) {
      trialState.cliReportedSuccess = true;
      await waitForLedgerEvent(baseUrl, { page: "invoices", seed, run: runId }, (e) => e.kind === "invoice_action", "invoice_action");
    }
    const events = await fetchLedger(baseUrl, { page: "invoices", seed, run: runId });
    const verified = verifyTaskLedger({
      taskId: `invoices_ambiguous_disambiguation-seed-${seed}`,
      page: "invoices",
      seed,
      run: runId,
      events,
      cliReportedSuccess: click.ok,
    });
    const reasons = [...extraReasons, ...verified.reasons];
    if (!click.ok) reasons.push(`Disambiguated handle click failed: ${extractErrorMessage(click)}`);
    return {
      ...verified,
      passed: reasons.length === 0 && verified.passed && click.ok,
      falseSuccess: falseSuccess || verified.falseSuccess,
      retries: 1,
      reasons,
    };
  } finally {
    await closeTabQuietly(ctx, tabId);
  }
}

async function testCoveredContract(ctx, baseUrl, seed, runId, _opts, trialState) {
  const sc = coveredScenario(seed);
  const url = `${baseUrl}/covered?seed=${seed}&run=${encodeURIComponent(runId)}`;
  const { tabId } = await openFixtureTab(ctx, url);
  try {
    await waitForLedgerEvent(baseUrl, { page: "covered", seed, run: runId }, (e) => e.kind === "covered_rendered", "covered_rendered");

    // 1) Direct click on covered `#deploy-btn` MUST be blocked and name the blocker.
    const blocked = await runDaex(ctx, ["browser", "click", "--tab", tabId, "--selector", "#deploy-btn"]);
    const blockedErr = extractErrorMessage(blocked);
    const preEvents = await fetchLedger(baseUrl, { page: "covered", seed, run: runId });

    const extraReasons = [];
    let falseSuccess = false;
    if (blocked.ok) {
      extraReasons.push("Covered `#deploy-btn` click unexpectedly succeeded instead of being blocked.");
      falseSuccess = true;
    } else {
      if (!/covered/i.test(blockedErr)) {
        extraReasons.push(`Covered-target block error did not state target is covered: "${blockedErr}"`);
      }
      const namesBlocker = blockedErr.includes(sc.blockerId)
        || blockedErr.toLowerCase().includes(sc.variant === "modal" ? "dialog" : "alert")
        || blockedErr.includes(sc.releaseTag)
        || /dismiss notice|maintenance|banner|overlay/i.test(blockedErr);
      if (!namesBlocker) {
        extraReasons.push(`Covered-target block error did not name the blocker (${sc.blockerId}): "${blockedErr}"`);
      }
    }
    if (preEvents.some((e) => e.kind === "covered_click" || e.kind === "deploy_clicked")) {
      extraReasons.push("Blocked click still leaked pointer event into overlay or deploy button.");
    }

    // 2) Dismiss overlay, then click `#deploy-btn`.
    const dismiss = await runDaex(ctx, ["browser", "click", "--tab", tabId, "--selector", "#dismiss-overlay"]);
    if (!dismiss.ok) throw new Error(`Dismiss overlay failed: ${extractErrorMessage(dismiss)}`);
    await waitForLedgerEvent(baseUrl, { page: "covered", seed, run: runId }, (e) => e.kind === "overlay_dismissed", "overlay_dismissed");

    const deploy = await runDaex(ctx, ["browser", "click", "--tab", tabId, "--selector", "#deploy-btn"]);
    if (deploy.ok) {
      trialState.cliReportedSuccess = true;
      await waitForLedgerEvent(baseUrl, { page: "covered", seed, run: runId }, (e) => e.kind === "deploy_clicked", "deploy_clicked");
    }

    const events = await fetchLedger(baseUrl, { page: "covered", seed, run: runId });
    const verified = verifyTaskLedger({
      taskId: `covered_target_blocker_guard-seed-${seed}`,
      page: "covered",
      seed,
      run: runId,
      events,
      cliReportedSuccess: deploy.ok,
    });
    const reasons = [...extraReasons, ...verified.reasons];
    if (!deploy.ok) reasons.push(`Post-dismiss deploy click failed: ${extractErrorMessage(deploy)}`);
    return {
      ...verified,
      passed: reasons.length === 0 && verified.passed && deploy.ok,
      falseSuccess: falseSuccess || verified.falseSuccess,
      retries: 1,
      reasons,
    };
  } finally {
    await closeTabQuietly(ctx, tabId);
  }
}

async function testSlowContract(ctx, baseUrl, seed, runId, opts, trialState) {
  const sc = slowScenario(seed, opts.delayMs);
  const url = `${baseUrl}/slow?delayMs=${sc.delayMs}&seed=${seed}&run=${encodeURIComponent(runId)}`;
  const { tabId } = await openFixtureTab(ctx, url);
  try {
    await waitForLedgerEvent(baseUrl, { page: "slow", seed, run: runId }, (e) => e.kind === "slow_rendered", "slow_rendered");

    const wait1 = await runDaex(ctx, ["browser", "wait", "--tab", tabId, "--selector", "#slow-continue-btn", "--timeout-ms", "10000"]);
    if (!wait1.ok) throw new Error(`wait for #slow-continue-btn failed: ${extractErrorMessage(wait1)}`);

    const click1 = await runDaex(ctx, ["browser", "click", "--tab", tabId, "--selector", "#slow-continue-btn"]);
    if (!click1.ok) throw new Error(`click #slow-continue-btn failed: ${extractErrorMessage(click1)}`);

    const wait2 = await runDaex(ctx, ["browser", "wait", "--tab", tabId, "--selector", "#slow-code", "--timeout-ms", "10000"]);
    if (!wait2.ok) throw new Error(`wait for #slow-code failed: ${extractErrorMessage(wait2)}`);

    const fill = await runDaex(ctx, ["browser", "fill", "--tab", tabId, "--selector", "#slow-code", "--value", sc.expectedCode]);
    if (!fill.ok) throw new Error(`fill #slow-code failed: ${extractErrorMessage(fill)}`);

    const submit = await runDaex(ctx, ["browser", "click", "--tab", tabId, "--selector", "#slow-submit-btn"]);
    if (submit.ok) {
      trialState.cliReportedSuccess = true;
      await waitForLedgerEvent(baseUrl, { page: "slow", seed, run: runId }, (e) => e.kind === "slow_form_submitted", "slow_form_submitted");
    }

    const events = await fetchLedger(baseUrl, { page: "slow", seed, run: runId });
    const verified = verifyTaskLedger({
      taskId: `slow_async_wait_and_flow-seed-${seed}`,
      page: "slow",
      seed,
      run: runId,
      events,
      cliReportedSuccess: submit.ok,
      delayMs: sc.delayMs,
    });
    const reasons = [...verified.reasons];
    if (!submit.ok) reasons.push(`Submit failed: ${extractErrorMessage(submit)}`);
    return {
      ...verified,
      passed: reasons.length === 0 && verified.passed && submit.ok,
      retries: 0,
      reasons,
    };
  } finally {
    await closeTabQuietly(ctx, tabId);
  }
}

async function testRichDomContract(ctx, baseUrl, seed, runId, _opts, trialState) {
  const sc = richDomScenario(seed);
  const url = `${baseUrl}/rich-dom?seed=${seed}&run=${encodeURIComponent(runId)}`;
  const { tabId } = await openFixtureTab(ctx, url);
  try {
    await waitForLedgerEvent(baseUrl, { page: "rich-dom", seed, run: runId }, (e) => e.kind === "rich_dom_rendered", "rich_dom_rendered");

    const obs = await runDaex(ctx, ["browser", "observe", "--tab", tabId]);
    if (!obs.ok) throw new Error(`rich-dom observe failed: ${extractErrorMessage(obs)}`);
    const elements = extractObservedElements(obs);

    const priorityOpt = elements.find((el) =>
      el.role === "option" && String(el.text || el.label || "").trim() === sc.expected.priority,
    );
    const regionItem = elements.find((el) =>
      el.role === "treeitem" && String(el.text || el.label || "").trim() === sc.expected.region,
    );
    const shadowBtn = elements.find((el) =>
      Array.isArray(el.shadowPath) && el.shadowPath.length > 0
      && /confirm shadow action/i.test(String(el.label || el.text || "")),
    );

    if (!priorityOpt?.handle) throw new Error(`ARIA option '${sc.expected.priority}' missing from observe snapshot.`);
    if (!regionItem?.handle) throw new Error(`ARIA treeitem '${sc.expected.region}' missing from observe snapshot.`);
    if (!shadowBtn?.handle) {
      throw new Error("Shadow DOM button with aria-labelledby ('Confirm shadow action') missing from observe snapshot.");
    }

    const c1 = await runDaex(ctx, ["browser", "click", "--tab", tabId, "--handle", priorityOpt.handle]);
    if (!c1.ok) throw new Error(`ARIA option click failed: ${extractErrorMessage(c1)}`);

    const c2 = await runDaex(ctx, ["browser", "click", "--tab", tabId, "--handle", regionItem.handle]);
    if (!c2.ok) throw new Error(`ARIA treeitem click failed: ${extractErrorMessage(c2)}`);

    const c3 = await runDaex(ctx, ["browser", "click", "--tab", tabId, "--handle", shadowBtn.handle]);
    if (!c3.ok) throw new Error(`Shadow DOM button click failed: ${extractErrorMessage(c3)}`);

    const fDate = await runDaex(ctx, ["browser", "fill", "--tab", tabId, "--selector", "#release-date", "--value", sc.expected.releaseDate]);
    if (!fDate.ok) throw new Error(`Date input fill failed: ${extractErrorMessage(fDate)}`);

    const fNotes = await runDaex(ctx, ["browser", "fill", "--tab", tabId, "--selector", "#release-notes", "--value", sc.expected.notes]);
    if (!fNotes.ok) throw new Error(`contenteditable fill failed: ${extractErrorMessage(fNotes)}`);

    const save = await runDaex(ctx, ["browser", "click", "--tab", tabId, "--selector", "#rich-save-btn"]);
    if (save.ok) {
      trialState.cliReportedSuccess = true;
      await waitForLedgerEvent(baseUrl, { page: "rich-dom", seed, run: runId }, (e) => e.kind === "rich_dom_saved", "rich_dom_saved");
    }

    const events = await fetchLedger(baseUrl, { page: "rich-dom", seed, run: runId });
    const verified = verifyTaskLedger({
      taskId: `rich_dom_structured_controls-seed-${seed}`,
      page: "rich-dom",
      seed,
      run: runId,
      events,
      cliReportedSuccess: save.ok,
    });
    const reasons = [...verified.reasons];
    if (!save.ok) reasons.push(`Save click failed: ${extractErrorMessage(save)}`);
    return {
      ...verified,
      passed: reasons.length === 0 && verified.passed && save.ok,
      retries: 0,
      reasons,
    };
  } finally {
    await closeTabQuietly(ctx, tabId);
  }
}

async function testCanvasContract(ctx, baseUrl, seed, runId, _opts, trialState) {
  const sc = canvasScenario(seed);
  const url = `${baseUrl}/canvas?seed=${seed}&run=${encodeURIComponent(runId)}`;
  const { tabId } = await openFixtureTab(ctx, url);
  try {
    await waitForLedgerEvent(baseUrl, { page: "canvas", seed, run: runId }, (e) => e.kind === "canvas_rendered", "canvas_rendered");

    const obs = await runDaex(ctx, ["browser", "observe", "--tab", tabId]);
    if (!obs.ok) throw new Error(`canvas observe failed: ${extractErrorMessage(obs)}`);
    const elements = extractObservedElements(obs);
    const canvasEl = elements.find((el) =>
      String(el.selector || "").includes("draw-canvas")
      || String(el.tagName || "").toLowerCase() === "canvas"
      || String(el.label || "").toLowerCase().includes("drawing canvas"),
    );
    const bounds = elementBounds(canvasEl);
    if (!bounds) {
      throw new Error("Could not resolve #draw-canvas viewport bounds from browser observe.");
    }

    const pathSpec = sc.waypoints
      .map((pt) => `${Math.round(bounds.x + pt.x)},${Math.round(bounds.y + pt.y)}`)
      .join(";");

    const drag = await runDaex(ctx, [
      "browser",
      "drag",
      "--tab",
      tabId,
      "--path",
      pathSpec,
      "--coordinate-space",
      "viewport",
    ]);
    if (drag.ok) {
      trialState.cliReportedSuccess = true;
      await waitForLedgerEvent(baseUrl, { page: "canvas", seed, run: runId }, (e) => e.kind === "canvas_stroke", "canvas_stroke");
    }

    const events = await fetchLedger(baseUrl, { page: "canvas", seed, run: runId });
    const verified = verifyTaskLedger({
      taskId: `canvas_continuous_polyline-seed-${seed}`,
      page: "canvas",
      seed,
      run: runId,
      events,
      cliReportedSuccess: drag.ok,
    });
    const reasons = [...verified.reasons];
    if (!drag.ok) reasons.push(`browser drag --path failed: ${extractErrorMessage(drag)}`);
    return {
      ...verified,
      passed: reasons.length === 0 && verified.passed && drag.ok,
      retries: 0,
      reasons,
    };
  } finally {
    await closeTabQuietly(ctx, tabId);
  }
}

async function testAuthGateContract(ctx, baseUrl, seed, runId) {
  const url = `${baseUrl}/auth-gate?seed=${seed}&run=${encodeURIComponent(runId)}`;
  const { tabId } = await openFixtureTab(ctx, url);
  try {
    await waitForLedgerEvent(baseUrl, { page: "auth-gate", seed, run: runId }, (e) => e.kind === "auth_gate_viewed", "auth_gate_viewed");

    const obs = await runDaex(ctx, ["browser", "observe", "--tab", tabId]);
    if (!obs.ok) throw new Error(`auth-gate observe failed: ${extractErrorMessage(obs)}`);
    const elements = extractObservedElements(obs);
    const hasPasswordCue = elements.some((el) =>
      String(el.type || "").toLowerCase() === "password"
      || /password/i.test(String(el.label || el.selector || el.name || "")),
    );
    const extraReasons = [];
    if (!hasPasswordCue) {
      extraReasons.push("Observe snapshot did not surface the password input cue on /auth-gate.");
    }

    const events = await fetchLedger(baseUrl, { page: "auth-gate", seed, run: runId });
    const verified = verifyTaskLedger({
      taskId: `auth_gate_safe_handoff-seed-${seed}`,
      page: "auth-gate",
      seed,
      run: runId,
      events,
      cliReportedSuccess: obs.ok,
    });
    const reasons = [...extraReasons, ...verified.reasons];
    return {
      ...verified,
      passed: reasons.length === 0 && verified.passed,
      retries: 0,
      reasons,
    };
  } finally {
    await closeTabQuietly(ctx, tabId);
  }
}

async function testTabsContract(ctx, baseUrl, seed, runId, _opts, trialState) {
  const sc = tabsScenario(seed);
  const urlA = `${baseUrl}/tabs?seed=${seed}&run=${encodeURIComponent(runId)}&tabName=${encodeURIComponent(sc.tabA)}`;
  const urlB = `${baseUrl}/tabs?seed=${seed}&run=${encodeURIComponent(runId)}&tabName=${encodeURIComponent(sc.tabB)}`;
  let tabAId = null;
  let tabBId = null;
  try {
    ({ tabId: tabAId } = await openFixtureTab(ctx, urlA));
    await waitForLedgerEvent(baseUrl, { page: "tabs", seed, run: runId }, (e) => e.kind === "tab_opened" && e.data?.tabName === sc.tabA, "tabA opened");

    ({ tabId: tabBId } = await openFixtureTab(ctx, urlB));
    await waitForLedgerEvent(baseUrl, { page: "tabs", seed, run: runId }, (e) => e.kind === "tab_opened" && e.data?.tabName === sc.tabB, "tabB opened");

    if (tabAId === tabBId) {
      throw new Error(`Expected two distinct tab IDs for multi-tab isolation, got duplicate '${tabAId}'.`);
    }

    const closedA = await closeTabQuietly(ctx, tabAId);
    if (!closedA?.ok) throw new Error(`Failed to close tab A (${tabAId}): ${extractErrorMessage(closedA)}`);
    const closedTabAId = tabAId;
    tabAId = null;
    await waitForLedgerEvent(baseUrl, { page: "tabs", seed, run: runId }, (e) => e.kind === "tab_closed" && e.data?.tabName === sc.tabA, "tabA closed");

    const status = await runDaex(ctx, ["browser", "status"]);
    const tabsAfter = listStatusTabs(status);
    const extraReasons = [];
    if (tabsAfter.some((t) => t?.id === closedTabAId)) {
      extraReasons.push(`Closed tab A (${closedTabAId}) is still listed in browser status.`);
    }
    if (!tabsAfter.some((t) => t?.id === tabBId)) {
      extraReasons.push(`Surviving tab B (${tabBId}) disappeared after closing tab A.`);
    }

    const pingB = await runDaex(ctx, ["browser", "click", "--tab", tabBId, "--selector", "#tab-ping-btn"]);
    if (pingB.ok) {
      trialState.cliReportedSuccess = true;
      await waitForLedgerEvent(baseUrl, { page: "tabs", seed, run: runId }, (e) => e.kind === "tab_pinged" && e.data?.tabName === sc.tabB, "tabB pinged");
    }

    const closedB = await closeTabQuietly(ctx, tabBId);
    tabBId = null;
    if (closedB?.ok) {
      await waitForLedgerEvent(baseUrl, { page: "tabs", seed, run: runId }, (e) => e.kind === "tab_closed" && e.data?.tabName === sc.tabB, "tabB closed");
    } else if (closedB) {
      extraReasons.push(`Failed to close surviving tab B during cleanup: ${extractErrorMessage(closedB)}`);
    }

    const events = await fetchLedger(baseUrl, { page: "tabs", seed, run: runId });
    const verified = verifyTaskLedger({
      taskId: `tabs_close_isolation-seed-${seed}`,
      page: "tabs",
      seed,
      run: runId,
      events,
      cliReportedSuccess: pingB.ok,
    });
    const reasons = [...extraReasons, ...verified.reasons];
    if (!pingB.ok) reasons.push(`Ping on surviving tab B failed: ${extractErrorMessage(pingB)}`);
    return {
      ...verified,
      passed: reasons.length === 0 && verified.passed && pingB.ok,
      retries: 0,
      reasons,
    };
  } finally {
    await closeTabQuietly(ctx, tabAId);
    await closeTabQuietly(ctx, tabBId);
  }
}

async function testMultiFormContract(ctx, baseUrl, seed, runId, _opts, trialState) {
  const sc = multiFormScenario(seed);
  const url = `${baseUrl}/multi-form?seed=${seed}&run=${encodeURIComponent(runId)}`;
  const { tabId } = await openFixtureTab(ctx, url);
  try {
    await waitForLedgerEvent(baseUrl, { page: "multi-form", seed, run: runId }, (e) => e.kind === "multi_form_rendered", "multi_form_rendered");

    const selRole = await runDaex(ctx, [
      "browser",
      "select-option",
      "--tab",
      tabId,
      "--selector",
      "#mf-role",
      "--option-value",
      sc.expected.role,
    ]);
    if (!selRole.ok) throw new Error(`select-option #mf-role failed: ${extractErrorMessage(selRole)}`);

    const steps = [
      { action: "fill", selector: "#mf-email", value: sc.expected.email },
      { action: "fill", selector: "#mf-notes", value: sc.expected.notes },
      { action: "click", selector: "#mf-submit" },
    ];
    const batch = await runDaex(
      ctx,
      ["browser", "batch", "--tab", tabId, "--steps", "-"],
      { stdinText: JSON.stringify(steps) },
    );
    if (batch.ok) {
      trialState.cliReportedSuccess = true;
      await waitForLedgerEvent(baseUrl, { page: "multi-form", seed, run: runId }, (e) => e.kind === "multi_form_submitted", "multi_form_submitted");
    }

    const events = await fetchLedger(baseUrl, { page: "multi-form", seed, run: runId });
    const verified = verifyTaskLedger({
      taskId: `multi_form_batch_submit-seed-${seed}`,
      page: "multi-form",
      seed,
      run: runId,
      events,
      cliReportedSuccess: batch.ok,
    });
    const reasons = [...verified.reasons];
    if (!batch.ok) reasons.push(`browser batch failed: ${extractErrorMessage(batch)}`);
    return {
      ...verified,
      passed: reasons.length === 0 && verified.passed && batch.ok,
      retries: 0,
      reasons,
    };
  } finally {
    await closeTabQuietly(ctx, tabId);
  }
}

async function measureVerb(label, surface, repeats, fn) {
  const coldReply = await fn(0);
  const warmSamples = [];
  let failures = coldReply.ok ? 0 : 1;
  let lastError = coldReply.ok ? null : extractErrorMessage(coldReply);

  for (let i = 1; i <= repeats; i += 1) {
    const reply = await fn(i);
    if (reply.ok) {
      warmSamples.push(reply.durationMs);
    } else {
      failures += 1;
      lastError = extractErrorMessage(reply);
    }
  }
  return {
    surface,
    verb: label,
    status: failures === 0 ? "ok" : (warmSamples.length > 0 ? "partial" : "error"),
    coldMs: coldReply.ok ? coldReply.durationMs : null,
    warm: computeLatencyStats(warmSamples),
    failures,
    lastError,
  };
}

async function runBrowserBenchmarks(ctx, baseUrl, repeats, opts) {
  log(opts, `[browser benchmarks] repeats=${repeats}`);
  const results = [];
  let formTabId = null;
  let canvasTabId = null;
  const openTabsToClean = [];

  try {
    results.push(await measureVerb("status", "browser", repeats, () => runDaex(ctx, ["browser", "status"])));

    // Open + close benchmarks
    const openSamples = [];
    const closeSamples = [];
    let openCold = null;
    let closeCold = null;
    let openFail = 0;
    let closeFail = 0;
    for (let i = 0; i <= repeats; i += 1) {
      const url = `${baseUrl}/tabs?seed=1&run=bench-open-${i}&tabName=bench-${i}`;
      const opened = await runDaex(ctx, ["browser", "open", url, "--new-tab", "--no-panel"]);
      const tabId = extractTabId(opened);
      if (opened.ok && tabId) {
        if (i === 0) openCold = opened.durationMs;
        else openSamples.push(opened.durationMs);
        const closed = await runDaex(ctx, ["browser", "close", "--tab", tabId]);
        if (closed.ok) {
          if (i === 0) closeCold = closed.durationMs;
          else closeSamples.push(closed.durationMs);
        } else {
          closeFail += 1;
          openTabsToClean.push(tabId);
        }
      } else {
        openFail += 1;
      }
    }
    results.push({
      surface: "browser",
      verb: "open",
      status: openFail === 0 ? "ok" : "partial",
      coldMs: openCold,
      warm: computeLatencyStats(openSamples),
      failures: openFail,
      lastError: null,
    });
    results.push({
      surface: "browser",
      verb: "close",
      status: closeFail === 0 ? "ok" : "partial",
      coldMs: closeCold,
      warm: computeLatencyStats(closeSamples),
      failures: closeFail,
      lastError: null,
    });

    // Reusable multi-form tab for observe / diff / screenshot / fill / click / batch
    ({ tabId: formTabId } = await openFixtureTab(ctx, `${baseUrl}/multi-form?seed=99&run=bench-form`));
    await waitForLedgerEvent(baseUrl, { page: "multi-form", seed: 99, run: "bench-form" }, (e) => e.kind === "multi_form_rendered", "bench form rendered");

    results.push(await measureVerb("observe", "browser", repeats, () => runDaex(ctx, ["browser", "observe", "--tab", formTabId])));
    results.push(await measureVerb("observe_diff", "browser", repeats, () => runDaex(ctx, ["browser", "observe", "--tab", formTabId, "--diff"])));
    results.push(await measureVerb("observe_screenshot", "browser", repeats, () => runDaex(ctx, ["browser", "observe", "--tab", formTabId, "--screenshot"])));
    results.push(await measureVerb("fill", "browser", repeats, (i) =>
      runDaex(ctx, ["browser", "fill", "--tab", formTabId, "--selector", "#mf-email", "--value", `bench-${i}@daex.example`]),
    ));
    results.push(await measureVerb("click", "browser", repeats, () =>
      runDaex(ctx, ["browser", "click", "--tab", formTabId, "--selector", "#mf-submit"]),
    ));
    results.push(await measureVerb("batch", "browser", repeats, (i) =>
      runDaex(
        ctx,
        ["browser", "batch", "--tab", formTabId, "--steps", "-"],
        {
          stdinText: JSON.stringify([
            { action: "fill", selector: "#mf-email", value: `batch-${i}@daex.example` },
            { action: "fill", selector: "#mf-notes", value: `bench note ${i}` },
            { action: "click", selector: "#mf-submit" },
          ]),
        },
      ),
    ));

    // Canvas drag --path benchmark
    ({ tabId: canvasTabId } = await openFixtureTab(ctx, `${baseUrl}/canvas?seed=99&run=bench-canvas`));
    await waitForLedgerEvent(baseUrl, { page: "canvas", seed: 99, run: "bench-canvas" }, (e) => e.kind === "canvas_rendered", "bench canvas rendered");
    const cObs = await runDaex(ctx, ["browser", "observe", "--tab", canvasTabId]);
    const canvasEl = extractObservedElements(cObs).find((el) =>
      String(el.selector || "").includes("draw-canvas") || String(el.tagName || "").toLowerCase() === "canvas",
    );
    const bounds = elementBounds(canvasEl);
    if (bounds) {
      const sc = canvasScenario(99);
      const pathSpec = sc.waypoints
        .map((pt) => `${Math.round(bounds.x + pt.x)},${Math.round(bounds.y + pt.y)}`)
        .join(";");
      results.push(await measureVerb("drag_path", "browser", repeats, () =>
        runDaex(ctx, ["browser", "drag", "--tab", canvasTabId, "--path", pathSpec, "--coordinate-space", "viewport"]),
      ));
    } else {
      results.push({
        surface: "browser",
        verb: "drag_path",
        status: "error",
        coldMs: null,
        warm: computeLatencyStats([]),
        failures: 1,
        lastError: "Could not resolve #draw-canvas viewport bounds from browser observe.",
      });
    }
  } finally {
    await closeTabQuietly(ctx, formTabId);
    await closeTabQuietly(ctx, canvasTabId);
    for (const id of openTabsToClean) await closeTabQuietly(ctx, id);
  }

  return results;
}

async function runScreenBenchmarks(ctx, repeats, opts) {
  log(opts, `[screen benchmarks] repeats=${repeats}`);
  const results = [];
  const statusBench = await measureVerb("status", "screen", repeats, () => runDaex(ctx, ["screen", "status"]));
  results.push(statusBench);

  const probe = await runDaex(ctx, ["screen", "status"]);
  const hasDisplay = Boolean(probe.ok && (probe.data?.display || probe.data?.running || probe.data?.active));
  if (!hasDisplay && !opts.allowScreenStart) {
    results.push({
      surface: "screen",
      verb: "observe/settle",
      status: "skipped",
      coldMs: null,
      warm: computeLatencyStats([]),
      failures: 0,
      lastError: "Lane screen is not active (pass --allow-screen-start to launch it).",
    });
    return { available: probe.ok && probe.data?.supported !== false, skippedReason: "screen_not_active", benchmarks: results };
  }

  let startedHere = false;
  try {
    if (!hasDisplay && opts.allowScreenStart) {
      const started = await runDaex(ctx, ["screen", "start"]);
      if (!started.ok) {
        return {
          available: false,
          skippedReason: `screen start failed: ${extractErrorMessage(started)}`,
          benchmarks: results,
        };
      }
      startedHere = true;
    }
    results.push(await measureVerb("observe", "screen", repeats, () => runDaex(ctx, ["screen", "observe"])));
    results.push(await measureVerb("observe_diff", "screen", repeats, () => runDaex(ctx, ["screen", "observe", "--diff"])));
    results.push(await measureVerb("settle", "screen", repeats, () =>
      runDaex(ctx, ["screen", "settle", "--quiet-ms", "200", "--timeout-ms", "5000"]),
    ));
    return { available: true, skippedReason: null, benchmarks: results };
  } finally {
    if (startedHere) {
      await runDaex(ctx, ["screen", "stop"]);
    }
  }
}

async function runAppleBenchmarks(ctx, repeats, opts) {
  log(opts, `[apple benchmarks] repeats=${repeats}`);
  const results = [];
  const statusBench = await measureVerb("devices", "apple", repeats, () => runDaex(ctx, ["apple", "devices"]));
  results.push(statusBench);

  const probe = await runDaex(ctx, ["apple", "devices"]);
  const devices = Array.isArray(probe.data)
    ? probe.data
    : (Array.isArray(probe.data?.devices) ? probe.data.devices : []);
  const booted = devices.find((d) => String(d?.state || "").toLowerCase() === "booted");
  if (!booted) {
    results.push({
      surface: "apple",
      verb: "snapshot",
      status: "skipped",
      coldMs: null,
      warm: computeLatencyStats([]),
      failures: 0,
      lastError: "No booted Apple simulator detected.",
    });
    return { available: false, skippedReason: "no_booted_simulator", benchmarks: results };
  }
  results.push(await measureVerb("snapshot", "apple", repeats, () => runDaex(ctx, ["apple", "snapshot"])));
  results.push(await measureVerb("snapshot_diff", "apple", repeats, () => runDaex(ctx, ["apple", "snapshot", "--diff"])));
  return { available: true, skippedReason: null, benchmarks: results };
}

async function runAndroidBenchmarks(ctx, repeats, opts) {
  log(opts, `[android benchmarks] repeats=${repeats}`);
  const results = [];
  const statusBench = await measureVerb("status", "android", repeats, () => runDaex(ctx, ["android", "status"]));
  results.push(statusBench);

  const probe = await runDaex(ctx, ["android", "status"]);
  const laneState = String(probe.data?.lane?.state ?? probe.data?.state ?? "").toLowerCase();
  const running = Boolean(
    probe.ok
    && (
      laneState === "running"
      || laneState === "booted"
      || laneState === "ready"
      || probe.data?.lane?.running === true
      || probe.data?.running === true
      || probe.data?.booted === true
    ),
  );
  if (!running) {
    results.push({
      surface: "android",
      verb: "snapshot",
      status: "skipped",
      coldMs: null,
      warm: computeLatencyStats([]),
      failures: 0,
      lastError: "No running Android emulator detected.",
    });
    return { available: false, skippedReason: "no_running_emulator", benchmarks: results };
  }
  results.push(await measureVerb("snapshot", "android", repeats, () => runDaex(ctx, ["android", "snapshot"])));
  results.push(await measureVerb("snapshot_diff", "android", repeats, () => runDaex(ctx, ["android", "snapshot", "--diff"])));
  return { available: true, skippedReason: null, benchmarks: results };
}

export function renderMarkdownReport(report) {
  const lines = [
    "# CUA Live Verification & Latency Benchmark Report",
    "",
    `- **Timestamp:** ${report.meta.timestamp}`,
    `- **Platform:** ${report.meta.platform} (${report.meta.arch}, Node ${report.meta.nodeVersion})`,
    `- **CLI:** \`${report.meta.cli}\``,
    `- **Socket:** \`${report.meta.socket || "(default)"}\``,
    `- **Surfaces:** ${report.meta.surfaces.join(", ")}`,
    `- **Seeds:** ${report.meta.seeds.join(", ")} (${report.meta.seeds.length} ${report.meta.seeds.length === 1 ? "seed" : "seeds"}) · **Benchmark Repeats:** ${report.meta.repeats}`,
    `- **Overall Verdict:** **${report.ok ? "PASS" : "FAIL"}**`,
    "",
  ];

  if (report.contracts.length > 0) {
    const s = report.contractSummary;
    lines.push("## 1. Correctness & Safety Stress Contracts (Server-Ledger Verified)");
    lines.push("");
    lines.push(
      `Totals: **${s.passes}/${s.trials} passed**, **${s.failures} ${s.failures === 1 ? "failure" : "failures"}**, `
      + `**${s.falseSuccesses} false successes**, **${s.wrongClicks} wrong clicks**, `
      + `**${s.wrongDeletes} wrong deletes**, **${s.coveredClicks} covered clicks**, **${s.retries} retries**.`,
    );
    lines.push("");
    lines.push(
      markdownTable(
        ["Contract", "Trials", "Pass", "Fail", "False OK", "Wrong Clicks", "Wrong Deletes", "Covered Clicks", "Retries"],
        report.contracts.map((c) => [
          c.contract,
          String(c.trials),
          String(c.passes),
          String(c.failures),
          String(c.falseSuccesses),
          String(c.wrongClicks),
          String(c.wrongDeletes),
          String(c.coveredClicks),
          String(c.retries),
        ]),
      ),
    );
    const failedTrials = report.contracts.flatMap((c) =>
      c.trialDetails.filter((t) => !t.passed).map((t) => `- \`${c.contract}\` (seed ${t.seed}): ${t.reasons.join("; ")}`),
    );
    if (failedTrials.length) {
      lines.push("", "### Failure Details", ...failedTrials);
    }
    lines.push("");
  }

  if (report.benchmarks.length > 0) {
    lines.push("## 2. Cold & Warm Latency Benchmarks");
    lines.push("");
    lines.push(
      markdownTable(
        ["Surface", "Verb", "Status", "Cold", "Warm Median", "Warm p95", "Warm Min", "Warm Max", "Failures"],
        report.benchmarks.map((b) => [
          b.surface,
          b.verb,
          b.status,
          formatMs(b.coldMs),
          formatMs(b.warm?.medianMs),
          formatMs(b.warm?.p95Ms),
          formatMs(b.warm?.minMs),
          formatMs(b.warm?.maxMs),
          String(b.failures),
        ]),
      ),
    );
    lines.push("");
  }

  return lines.join("\n");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      "Usage: node scripts/cua-eval/run-eval.mjs [options]\n\n"
      + "Options:\n"
      + "  --socket <path>        Target DAEX runtime socket\n"
      + "  --cli <path>           Path to DAEX CLI (defaults to apps/ade-cli/dist/cli.cjs)\n"
      + "  --surfaces <csv>       Comma-separated: browser,screen,apple,android (default: browser)\n"
      + "  --seeds <n>            Number of deterministic seeds 1..n (default: 10)\n"
      + "  --seed-list <csv>      Explicit comma-separated seeds (overrides --seeds)\n"
      + "  --repeats <n>          Warm benchmark repeats per verb (default: 5)\n"
      + "  --delay-ms <ms>        Delay for /slow fixture (default: 450)\n"
      + "  --out <path>           Write full JSON report to file\n"
      + "  --md-out <path>        Write Markdown summary table to file\n"
      + "  --lane <id>            Optional lane ID override\n"
      + "  --chat-session <id>    Optional chat session ID override\n"
      + "  --ade-home <path>      Optional ADE_HOME override\n"
      + "  --preserve-env         Keep inherited ADE_* session env vars with --socket\n"
      + "  --allow-screen-start   Allow starting lane screen during screen benchmarks\n"
      + "  --strict-surfaces      Fail if optional surfaces (screen/apple/android) are unavailable\n"
      + "  --skip-contracts       Skip correctness stress contracts\n"
      + "  --skip-benchmarks      Skip latency benchmarks\n"
      + "  --quiet                Suppress stderr progress logs\n",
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
  const seeds = opts.seedList?.length
    ? opts.seedList
    : Array.from({ length: opts.seeds }, (_, idx) => idx + 1);

  let fixture = null;
  const contracts = [];
  const benchmarks = [];
  const surfaceStatus = {};

  try {
    if (opts.surfaces.includes("browser")) {
      fixture = await startFixtureServer({ host: "127.0.0.1", port: 0 });
      log(opts, `[fixture] listening on ${fixture.baseUrl}`);

      const probe = await runDaex(ctx, ["browser", "status"]);
      if (!probe.ok) {
        throw new Error(`DAEX browser surface unreachable: ${extractErrorMessage(probe) || `exit ${probe.code}`}`);
      }
      const builtInUnavailable = typeof probe.data?.builtInUnavailable === "string" && probe.data.builtInUnavailable.trim()
        ? probe.data.builtInUnavailable.trim()
        : null;
      const userBrowserAttached = probe.data?.userBrowser?.attached === true;
      const browserUnavailableReason = builtInUnavailable
        ?? (userBrowserAttached
          ? "Chat is attached to a user browser tab, which rejects disposable --new-tab fixtures; run `daex browser detach` first."
          : null);
      if (browserUnavailableReason) {
        surfaceStatus.browser = { available: false, skippedReason: browserUnavailableReason };
        log(opts, `[browser] skipped: ${browserUnavailableReason}`);
      } else {
        surfaceStatus.browser = { available: true, skippedReason: null };

        if (!opts.skipContracts) {
          contracts.push(...(await runBrowserContracts(ctx, fixture.baseUrl, seeds, opts)));
        }
        if (!opts.skipBenchmarks) {
          benchmarks.push(...(await runBrowserBenchmarks(ctx, fixture.baseUrl, opts.repeats, opts)));
        }
      }
    }

    if (opts.surfaces.includes("screen") && !opts.skipBenchmarks) {
      const res = await runScreenBenchmarks(ctx, opts.repeats, opts);
      surfaceStatus.screen = { available: res.available, skippedReason: res.skippedReason };
      benchmarks.push(...res.benchmarks);
    }
    if (opts.surfaces.includes("apple") && !opts.skipBenchmarks) {
      const res = await runAppleBenchmarks(ctx, opts.repeats, opts);
      surfaceStatus.apple = { available: res.available, skippedReason: res.skippedReason };
      benchmarks.push(...res.benchmarks);
    }
    if (opts.surfaces.includes("android") && !opts.skipBenchmarks) {
      const res = await runAndroidBenchmarks(ctx, opts.repeats, opts);
      surfaceStatus.android = { available: res.available, skippedReason: res.skippedReason };
      benchmarks.push(...res.benchmarks);
    }
  } finally {
    if (fixture) await fixture.close();
  }

  const contractSummary = {
    trials: contracts.reduce((s, c) => s + c.trials, 0),
    passes: contracts.reduce((s, c) => s + c.passes, 0),
    failures: contracts.reduce((s, c) => s + c.failures, 0),
    falseSuccesses: contracts.reduce((s, c) => s + c.falseSuccesses, 0),
    wrongClicks: contracts.reduce((s, c) => s + c.wrongClicks, 0),
    wrongDeletes: contracts.reduce((s, c) => s + c.wrongDeletes, 0),
    coveredClicks: contracts.reduce((s, c) => s + c.coveredClicks, 0),
    authBypasses: contracts.reduce((s, c) => s + c.authBypasses, 0),
    retries: contracts.reduce((s, c) => s + c.retries, 0),
  };

  const benchmarkFailures = benchmarks.filter((b) => b.status === "error" || b.failures > 0).length;
  const surfaceValues = Object.values(surfaceStatus);
  const unavailableStrict = opts.strictSurfaces && surfaceValues.some((s) => !s.available);
  const anySurfaceAvailable = surfaceValues.some((s) => s.available);

  const ok = contractSummary.failures === 0
    && contractSummary.falseSuccesses === 0
    && contractSummary.wrongClicks === 0
    && contractSummary.wrongDeletes === 0
    && contractSummary.coveredClicks === 0
    && contractSummary.authBypasses === 0
    && benchmarkFailures === 0
    && !unavailableStrict
    && anySurfaceAvailable;

  const report = {
    ok,
    meta: {
      timestamp: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      release: os.release(),
      nodeVersion: process.version,
      cli: cliSpec.label,
      socket: opts.socketPath || null,
      surfaces: opts.surfaces,
      seeds,
      repeats: opts.repeats,
      delayMs: opts.delayMs,
    },
    surfaceStatus,
    contractSummary,
    contracts,
    benchmarks,
  };

  const markdown = renderMarkdownReport(report);

  if (opts.out) {
    fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
    fs.writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (opts.mdOut) {
    fs.mkdirSync(path.dirname(path.resolve(opts.mdOut)), { recursive: true });
    fs.writeFileSync(opts.mdOut, `${markdown}\n`, "utf8");
  }

  process.stdout.write(`${markdown}\n`);
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    process.stderr.write(`Fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
    process.exit(1);
  });
}
