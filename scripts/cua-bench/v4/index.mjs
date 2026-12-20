#!/usr/bin/env node
// Chaos Engine v4 Barrel Entrypoint & Local Self-Test Suite Runner.
// Note: Intentionally does NOT import motor-protocol-chaos.mjs (owned by Track 2).
//
// Usage:
//   node scripts/cua-bench/v4/index.mjs --self-test
//   node scripts/cua-bench/v4/index.mjs --list

import path from "node:path";
import { fileURLToPath } from "node:url";

export * from "./canary-app/build-canary-app.mjs";
export {
  DEFAULT_CANARY_URL,
  DEFAULT_WEB_SERVER_URL,
  createSessionMarkers,
  createCanaryClient,
  queryChaosWebServerState,
  evaluateReceiverJournal,
  verifyReceiversLive,
} from "./receiver-oracle.mjs";
export {
  SUPPORTED_BARRIERS,
  SUPPORTED_FAULTS,
  createBarrierBus,
  createChaosMonkey,
} from "./os-chaos-monkey.mjs";
export {
  mulberry32,
  HUMAN_CHAOS_CATEGORIES,
  HUMAN_CHAOS_POOLS,
  CURATED_HUMAN_SUITES,
  classifyHumanUtterance,
  generateHumanChaosScript,
} from "./human-chaos-sim.mjs";
export {
  V4_CATEGORIES,
  NATIVE_APP_CATALOG,
  LIVE_WEB_TARGETS,
  CHAOS_V4_SESSIONS,
  detectInstalledApps,
  buildNoMacSetupPlan,
  generateProceduralSession,
} from "./chaos-v4-sessions.mjs";
export {
  HARD_INVARIANT_NAMES,
  evaluateSessionInvariants,
} from "./session-invariants.mjs";
export {
  collectProvenanceManifest,
  percentile,
  buildReleaseScorecard,
  formatScorecardMarkdown,
  writeScorecardArtifacts,
} from "./release-scorecard.mjs";

import { runSelfTest as testOracle } from "./receiver-oracle.mjs";
import { runSelfTest as testMonkey } from "./os-chaos-monkey.mjs";
import { runSelfTest as testHuman } from "./human-chaos-sim.mjs";
import { runSelfTest as testSessions, CHAOS_V4_SESSIONS } from "./chaos-v4-sessions.mjs";
import { runSelfTest as testInvariants } from "./session-invariants.mjs";
import { runSelfTest as testScorecard } from "./release-scorecard.mjs";

export async function runAllV4SelfTests() {
  const suites = {
    receiverOracle: await testOracle(),
    osChaosMonkey: await testMonkey(),
    humanChaosSim: testHuman(),
    chaosV4Sessions: testSessions(),
    sessionInvariants: testInvariants(),
    releaseScorecard: testScorecard(),
  };
  const allOk = Object.values(suites).every((s) => s.ok);
  const totalPassed = Object.values(suites).reduce((acc, s) => acc + s.passed, 0);
  const totalCases = Object.values(suites).reduce((acc, s) => acc + s.total, 0);
  return { ok: allOk, passed: totalPassed, total: totalCases, suites };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--list")) {
    for (const s of CHAOS_V4_SESSIONS) {
      console.log(`${s.id.padEnd(40)} [${s.category}] ${s.title}`);
    }
    process.exit(0);
  }
  if (process.argv.includes("--self-test")) {
    const out = await runAllV4SelfTests();
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.ok ? 0 : 1);
  }
}
