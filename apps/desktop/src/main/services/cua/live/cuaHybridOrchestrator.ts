// ---------------------------------------------------------------------------
// Unified 3-Tier CUA Orchestrator:
//   Tier 0: `gemini-4-live` Direct CUA Loop (with Set-of-Marks + native hover/batch)
//           handles ~75-85%+ of desktop actions directly at ~1-2s/turn.
//   Tier 1: Zero-Proxy Warm Official Motor Cortex (`claude-haiku-5-5`,
//           `antigravity/gemini-4-hydrogen-low`, `codex/gpt-6.1-terra`,
//           `opencode-go/claude-haiku-5-5`, or explicit Gemini fallback)
//           takes over seamlessly with full `currentLook` + `historyLines`
//           whenever Tier 0 stalls/misses or the goal matches a proven
//           Tier-1-only class (tiny unlabeled icons, NSSavePanel, spreadsheets,
//           dense pro-app workflows, multi-turn Goal Auditor).
//   Tier 2: `send_to_chat` callback when the resolved policy has no warm
//           vision sidecar (e.g. ScreenControl Free / Cursor) or the goal mixes
//           code/repo/terminal work with screen actions.
// ---------------------------------------------------------------------------

import type { ScreenControlLook } from "../../../../shared/types/cuaScreenControl";
import {
  runFastCuaGoal,
  verifyGoalCompletion,
  type FastCuaScreenControlAdapter,
  type FastCuaRunResult,
  type FastCuaTraceEvent,
  type GoalVerificationResult,
} from "./fastCuaLoop";
import { runSoloLiveCuaGoal, type SoloLiveCuaResult } from "./soloLiveCuaLoop";
import type { CuaMotorClient } from "./cuaMotorClients";
import type { AuthorizedCuaMotorMode } from "./cuaMotorPolicy";
import type { ImageEncodeOptions } from "./setOfMarks";

export type HybridCuaExecutionMode = "hybrid" | "tier0-only" | "motor-only";

export type CuaEffectState = "dispatched" | "confirmed" | "rejected" | "uncertain" | "cancelled";

export type CuaEffectRecord = {
  id: string;
  op: string;
  targetWid?: number;
  targetApp?: string;
  state: CuaEffectState;
  detail?: string;
  ts: number;
};

export type HybridCuaRunOptions = {
  goal: string;
  /** Optional Gemini key strictly for Tier 0 (`gemini-4-live` Voice) or explicit Gemini REST fallback. */
  geminiApiKey?: string;
  /** Optional Gemini Decision 2 ("System 1") API key for 130ms element pick & 350ms fast visual verify (never used as Tier-1 motor!). */
  decisionApiKey?: string;
  /** Resolved zero-proxy warm official motor client (null when route === "send_to_chat" or Gemini REST). */
  motorClient?: CuaMotorClient | null;
  /** Optional heavier escalation motor client used ONLY if the primary fast motor stalls (0ms overhead on normal turns). */
  fallbackMotorClient?: CuaMotorClient | null;
  /**
   * Explicit Tier-1 motor authorization:
   * - `"client"`: use `motorClient` only (never silently fall back to Gemini Flash)
   * - `"gemini-flash"`: explicitly authorize Gemini Flash REST as Tier-1 motor
   * - `"none"`: no Tier-1 motor authorized (escalate to `sendToChatFallback` if present)
   */
  authorizedMotorMode?: AuthorizedCuaMotorMode;
  /**
   * Explicit opt-in for Gemini Flash Tier-1 fallback when no `motorClient` is provided.
   * Defaults to `false` whenever `motorClient === null` was explicitly supplied (e.g. `send_to_chat`).
   * Backward-compatible ONLY when `motorClient === undefined` and `allowGeminiMotorFallback !== false`.
   */
  allowGeminiMotorFallback?: boolean;
  /** Execution strategy: `"hybrid"` (default: Tier 0 -> Tier 1 escalation), `"tier0-only"`, or `"motor-only"`. */
  strategy?: HybridCuaExecutionMode;
  /** Thinking level for Tier 0 (`"MINIMAL"` default; `"LOW"` for deeper Tier 0 reasoning). */
  tier0ThinkingLevel?: "MINIMAL" | "LOW";
  /** Optional Tier-2 fallback when no motor client is available (e.g. ScreenControl Free / Cursor). */
  sendToChatFallback?: (goal: string, context: string) => Promise<{ ok: boolean; summary: string }>;
  maxTurns?: number;
  initialLook?: ScreenControlLook | null;
  recentContext?: string;
  drawOnly?: boolean;
  /** Pause before irreversible external sends via `ask_confirm` when true. */
  confirmExternalSends?: boolean;
  drainSteerNotes?: () => string[];
  signal?: AbortSignal;
  copilot: FastCuaScreenControlAdapter;
  encodeImage?: (filePath: string, maxWidth?: number, options?: ImageEncodeOptions) => Promise<{ mimeType: string; base64: string }>;
  imagesDiffer?: (beforePath: string, afterPath: string, beforeBytes?: Buffer) => Promise<boolean>;
  onProgress?: (detail: string) => void;
  onTrace?: (ev: FastCuaTraceEvent) => void;
  /** Optional deterministic barrier hook for synchronizing chaos fault injection at stage boundaries. */
  onBarrier?: (event: string, data?: Record<string, unknown>) => Promise<void> | void;
  /** Optional runner overrides (primarily for deterministic local testing without network calls). */
  runTier0?: typeof runSoloLiveCuaGoal;
  runTier1?: typeof runFastCuaGoal;
  verifyGoal?: typeof verifyGoalCompletion;
};

export type HybridCuaRunResult = FastCuaRunResult & {
  executedLayer: "tier0" | "tier1-motor" | "tier0->tier1-motor" | "tier2-chat";
  motorLabel?: string;
  /** Lightweight execution journal of observed effects and stage transitions. */
  effects?: CuaEffectRecord[];
};

function resolveEffectiveMotorMode(opts: HybridCuaRunOptions): AuthorizedCuaMotorMode {
  const hasGeminiKey = Boolean(opts.geminiApiKey?.trim());
  if (opts.authorizedMotorMode) {
    if (opts.authorizedMotorMode === "client") {
      return opts.motorClient ? "client" : "none";
    }
    if (opts.authorizedMotorMode === "gemini-flash") {
      return hasGeminiKey ? "gemini-flash" : "none";
    }
    return "none";
  }

  if (opts.motorClient) {
    return "client";
  }
  if (opts.allowGeminiMotorFallback === true) {
    return hasGeminiKey ? "gemini-flash" : "none";
  }
  if (opts.allowGeminiMotorFallback === false) {
    return "none";
  }
  // `motorClient: null` was explicitly chosen (e.g. `send_to_chat` route): do NOT auto-authorize Gemini Flash.
  if (opts.motorClient === null) {
    return "none";
  }
  // Legacy backward-compatible path ONLY when `motorClient` is omitted (`undefined`) and fallback wasn't disabled.
  return hasGeminiKey ? "gemini-flash" : "none";
}

function formatJournalLines(effects: ReadonlyArray<CuaEffectRecord>, observedNotes: ReadonlyArray<string>): string[] {
  const lines: string[] = [];
  if (effects.length > 0) {
    lines.push("EXECUTION JOURNAL (inspect current screen before repeating any action):");
    for (const e of effects.slice(-16)) {
      const target = [e.targetApp, e.targetWid != null ? `wid=${e.targetWid}` : ""].filter(Boolean).join(" ");
      lines.push(`- [${e.state}] ${e.op}${target ? ` (${target})` : ""}${e.detail ? `: ${e.detail}` : ""}`);
    }
  }
  for (const note of observedNotes) {
    lines.push(note);
  }
  return lines;
}

export async function runHybridCuaGoal(opts: HybridCuaRunOptions): Promise<HybridCuaRunResult> {
  const strategy: HybridCuaExecutionMode = opts.strategy ?? "hybrid";
  const effectiveMotorMode = resolveEffectiveMotorMode(opts);
  const hasTier0 = Boolean(opts.geminiApiKey?.trim()) && strategy !== "motor-only" && !opts.drawOnly;
  const hasMotor = effectiveMotorMode !== "none";
  const hasEscalationTarget = hasMotor || Boolean(opts.sendToChatFallback);

  const tier0Fn = opts.runTier0 ?? runSoloLiveCuaGoal;
  const tier1Fn = opts.runTier1 ?? runFastCuaGoal;
  const verifierFn = opts.verifyGoal ?? verifyGoalCompletion;

  const effects: CuaEffectRecord[] = [];
  let effectSeq = 0;
  const recordEffect = (entry: Omit<CuaEffectRecord, "id" | "ts">): CuaEffectRecord => {
    const rec: CuaEffectRecord = {
      id: `eff-${++effectSeq}`,
      ts: Date.now(),
      ...entry,
    };
    effects.push(rec);
    return rec;
  };

  const emitBarrier = async (event: string, data?: Record<string, unknown>): Promise<void> => {
    if (opts.onBarrier) {
      await opts.onBarrier(event, data);
    }
  };

  const tier0ObservedNotes: string[] = [];
  const tracedOnTrace = (ev: FastCuaTraceEvent): void => {
    if (ev.kind === "batch" || ev.kind === "step") {
      const data = ev.data ?? {};
      const ops = Array.isArray(data.ops)
        ? (data.ops as unknown[]).map(String).join(",")
        : typeof data.op === "string"
          ? data.op
          : ev.kind;
      const targetWid = typeof data.windowId === "number" ? data.windowId : undefined;
      const targetApp = typeof data.app === "string" ? data.app : undefined;
      const failed = data.ok === false || (Array.isArray(data.failures) && data.failures.length > 0);
      const detail =
        typeof data.summary === "string"
          ? data.summary
          : typeof data.error === "string"
            ? data.error
            : undefined;
      recordEffect({
        op: ops,
        ...(targetWid != null ? { targetWid } : {}),
        ...(targetApp ? { targetApp } : {}),
        state: failed ? "uncertain" : "confirmed",
        ...(detail ? { detail } : {}),
      });
      tier0ObservedNotes.push(`Observed Tier-0 ${ev.kind}: ${ops}${detail ? ` (${detail})` : ""}`);
    }
    opts.onTrace?.(ev);
  };

  const runTier1 = async (
    initialLook: ScreenControlLook | null | undefined,
    priorHistory: string[],
    priorLayer: "tier0->tier1-motor" | "tier1-motor",
  ): Promise<HybridCuaRunResult> => {
    await emitBarrier("tier1.start", {
      layer: priorLayer,
      motorMode: effectiveMotorMode,
      hasInitialLook: Boolean(initialLook),
    });

    if (effectiveMotorMode === "none") {
      if (opts.sendToChatFallback) {
        try {
          const chatRes = await opts.sendToChatFallback(
            opts.goal,
            priorHistory.length ? `Steps already attempted:\n${priorHistory.join("\n")}` : "",
          );
          recordEffect({
            op: "tier2_send_to_chat",
            state: chatRes.ok ? "confirmed" : "rejected",
            detail: chatRes.summary,
          });
          await emitBarrier("tier1.done", { layer: "tier2-chat", ok: chatRes.ok });
          return {
            ok: chatRes.ok,
            verified: chatRes.ok,
            summary: chatRes.summary,
            turns: 1,
            totalMs: 0,
            finalLook: initialLook ?? null,
            executedLayer: "tier2-chat",
            effects: [...effects],
          };
        } catch (err) {
          await emitBarrier("tier1.done", {
            layer: "tier2-chat",
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }
      }
      recordEffect({
        op: "tier1_unavailable",
        state: "rejected",
        detail: "No Tier-1 motor client or backing chat fallback configured.",
      });
      await emitBarrier("tier1.done", { layer: priorLayer, ok: false });
      return {
        ok: false,
        verified: false,
        summary: "No Tier-1 motor client or backing chat fallback configured.",
        turns: 0,
        totalMs: 0,
        finalLook: initialLook ?? null,
        executedLayer: priorLayer,
        effects: [...effects],
      };
    }

    const recentContext = [
      opts.recentContext || "",
      priorHistory.length
        ? `TIER-0 ALREADY EXECUTED (continue from current screen state — do NOT repeat completed steps):\n${priorHistory.join("\n")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const tier1Client = effectiveMotorMode === "client" ? (opts.motorClient ?? null) : null;
    const tier1ApiKey = effectiveMotorMode === "gemini-flash" ? (opts.geminiApiKey ?? "") : "";

    try {
      const r = await tier1Fn({
        goal: opts.goal,
        apiKey: tier1ApiKey,
        decisionApiKey: opts.decisionApiKey,
        motorClient: tier1Client,
        fallbackMotorClient: opts.fallbackMotorClient ?? null,
        verifierClient: tier1Client,
        enableSetOfMarks: true,
        maxTurns: opts.maxTurns ?? 20,
        initialLook: initialLook ?? undefined,
        recentContext: recentContext || undefined,
        drawOnly: opts.drawOnly,
        confirmExternalSends: opts.confirmExternalSends,
        drainSteerNotes: opts.drainSteerNotes,
        signal: opts.signal,
        copilot: opts.copilot,
        encodeImage: opts.encodeImage,
        imagesDiffer: opts.imagesDiffer,
        onProgress: opts.onProgress,
        onTrace: opts.onTrace,
      });
      recordEffect({
        op: "tier1_run",
        state: r.aborted ? "cancelled" : r.ok ? "confirmed" : "rejected",
        detail: r.summary,
      });
      await emitBarrier("tier1.done", { layer: priorLayer, ok: r.ok, verified: r.verified });
      return {
        ...r,
        executedLayer: priorLayer,
        motorLabel: tier1Client ? tier1Client.label : "Gemini Motor",
        effects: [...effects],
      };
    } catch (err) {
      recordEffect({
        op: "tier1_run",
        state: opts.signal?.aborted ? "cancelled" : "rejected",
        detail: err instanceof Error ? err.message : String(err),
      });
      await emitBarrier("tier1.done", {
        layer: priorLayer,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  };

  // Explicit motor-only / draw-only / no-Gemini-key path goes straight to Tier 1.
  // In `"hybrid"` mode, ZERO hardcoded keyword routing: Tier 0 (`gemini-4-live` + SoM + hover)
  // ALWAYS attempts first and escalates dynamically to Tier 1 only on actual stall/miss!
  if (!hasTier0) {
    return await runTier1(opts.initialLook, [], "tier1-motor");
  }

  // Tier 0 first (`gemini-4-live` + SoM + native hover/batch)
  const tier0Turns = strategy === "tier0-only" ? (opts.maxTurns ?? 20) : Math.min(opts.maxTurns ?? 14, 10);
  await emitBarrier("tier0.start", { maxTurns: tier0Turns, strategy });
  let t0Res: SoloLiveCuaResult;
  try {
    t0Res = await tier0Fn({
      goal: opts.goal,
      apiKey: opts.geminiApiKey!,
      model: "gemini-4-live",
      thinkingLevel: opts.tier0ThinkingLevel ?? "MINIMAL",
      maxTurns: tier0Turns,
      escalateOnStall: strategy === "hybrid" && hasEscalationTarget,
      enableSetOfMarks: true,
      initialLook: opts.initialLook ?? undefined,
      recentContext: opts.recentContext,
      drainSteerNotes: opts.drainSteerNotes,
      signal: opts.signal,
      copilot: opts.copilot,
      encodeImage: opts.encodeImage,
      imagesDiffer: opts.imagesDiffer,
      onProgress: opts.onProgress,
      onTrace: tracedOnTrace,
    });
    recordEffect({
      op: "tier0_run",
      state: t0Res.aborted ? "cancelled" : t0Res.ok ? "dispatched" : "uncertain",
      detail: t0Res.summary,
    });
    await emitBarrier("tier0.done", {
      ok: t0Res.ok,
      turns: t0Res.turns,
      shouldEscalate: t0Res.shouldEscalate,
      aborted: t0Res.aborted,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    recordEffect({
      op: "tier0_run",
      state: opts.signal?.aborted ? "cancelled" : "uncertain",
      detail: msg,
    });
    await emitBarrier("tier0.done", { error: msg });

    if (opts.signal?.aborted || strategy === "tier0-only" || !hasEscalationTarget) throw err;
    opts.onTrace?.({
      ts: new Date().toISOString(),
      runId: "hybrid_fallback",
      kind: "error",
      ms: 0,
      data: { tier: "SOLO-LIVE", fallbackToMotor: true, error: msg },
    });
    opts.onProgress?.(`Tier-0 Live unavailable — switching to ${opts.motorClient?.label ?? "Tier-1 Motor"}…`);

    // Capture a FRESH look before escalating so Tier-1 never acts on stale `opts.initialLook`
    // after Tier-0 may have already mutated screen state!
    let freshLook: ScreenControlLook | null = null;
    try {
      freshLook = await opts.copilot.look({ scope: "auto" });
    } catch {
      freshLook = null;
    }

    const journalHistory = [
      `Tier-0 Live failed mid-run (${msg.slice(0, 120)}); switched to Tier-1 Motor with a fresh screen capture.`,
      ...formatJournalLines(effects, tier0ObservedNotes),
    ];
    return await runTier1(freshLook, journalHistory, "tier0->tier1-motor");
  }

  if (t0Res.aborted || strategy === "tier0-only") {
    return {
      ...t0Res,
      executedLayer: "tier0",
      motorLabel: `Tier-0 gemini-4-live (${opts.tier0ThinkingLevel ?? "MINIMAL"})`,
      effects: [...effects],
    };
  }

  // Anti-Lie Hybrid Audit: fast 1-turn actions return immediately at Tier-0 speed (~1.5-3s).
  // For multi-turn Tier-0 completions (`turns >= 2`), run ONE fast Tier-1 Goal Audit on the
  // final screenshot so silent misses (missed tag/toggle/submit/cell) escalate seamlessly to Tier 1!
  let auditFailedError: string | null = null;
  if (t0Res.ok && hasMotor && t0Res.turns >= 2 && t0Res.finalLook && !opts.signal?.aborted) {
    opts.onProgress?.(`Auditing Tier-0 result (${opts.motorClient?.label ?? "Goal Auditor"})…`);
    await emitBarrier("verifier.start", { turns: t0Res.turns, motorMode: effectiveMotorMode });

    let verdict: GoalVerificationResult | null = null;
    try {
      verdict = await verifierFn({
        goal: opts.goal,
        apiKey: effectiveMotorMode === "gemini-flash" ? (opts.geminiApiKey ?? "") : "",
        verifierModel: "gemini-3.8-flash",
        verifierClient: effectiveMotorMode === "client" ? (opts.motorClient ?? null) : null,
        multiPart: t0Res.finalLook.scope === "display",
        historyLines: t0Res.historyLines ?? [],
        activeLook: t0Res.finalLook,
        copilot: opts.copilot,
        encodeImage: opts.encodeImage,
        signal: opts.signal,
      });
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      auditFailedError = err instanceof Error ? err.message : String(err);
      recordEffect({
        op: "verify_goal",
        state: "uncertain",
        detail: auditFailedError,
      });
      opts.onTrace?.({
        ts: new Date().toISOString(),
        runId: "hybrid_audit",
        kind: "error",
        ms: 0,
        data: { tier: "HYBRID-AUDIT", error: auditFailedError },
      });
      await emitBarrier("verifier.done", { error: auditFailedError });
    }

    if (verdict) {
      opts.onTrace?.({
        ts: new Date().toISOString(),
        runId: "hybrid_audit",
        kind: "verify",
        ms: verdict.ms,
        data: {
          tier: "HYBRID-AUDIT",
          model: verdict.model,
          complete: verdict.complete,
          impossible: verdict.impossible,
          missing: verdict.missing,
          summary: verdict.summary,
        },
      });
      await emitBarrier("verifier.done", {
        complete: verdict.complete,
        impossible: verdict.impossible,
        missing: verdict.missing,
      });

      if (verdict.impossible) {
        recordEffect({
          op: "verify_goal",
          state: "rejected",
          detail: `Impossible: ${verdict.summary}`,
        });
        return {
          ...t0Res,
          ok: false,
          verified: false,
          summary: verdict.summary || t0Res.summary,
          finalLook: verdict.verifyLook,
          executedLayer: "tier0",
          motorLabel: `Tier-0 gemini-4-live (audited impossible by ${verdict.model})`,
          effects: [...effects],
        };
      }

      if (verdict.complete) {
        recordEffect({
          op: "verify_goal",
          state: "confirmed",
          detail: verdict.summary,
        });
        return {
          ...t0Res,
          verified: true,
          finalLook: verdict.verifyLook,
          executedLayer: "tier0",
          motorLabel: `Tier-0 gemini-4-live (audited by ${verdict.model})`,
          effects: [...effects],
        };
      }

      // Auditor REJECTED Tier-0 (`verdict.complete === false` and `!verdict.impossible`).
      // Escalate to Tier-1 OUTSIDE the verifyGoalCompletion try/catch so a Tier-1 error
      // can NEVER fail open and return the rejected Tier-0 result as `ok: true`!
      const missingSummary =
        verdict.missing.length > 0 ? verdict.missing.join("; ") : verdict.summary || "Goal not yet complete.";
      recordEffect({
        op: "verify_goal",
        state: "rejected",
        detail: missingSummary,
      });
      opts.onProgress?.(`Audit found gap — escalating to ${opts.motorClient?.label ?? "Tier-1 Motor"}…`);
      const auditHistory = [
        ...(t0Res.historyLines ?? []),
        `GOAL AUDITOR REJECTED TIER-0 COMPLETION — STILL MISSING: ${missingSummary}`,
      ];
      try {
        return await runTier1(verdict.verifyLook, auditHistory, "tier0->tier1-motor");
      } catch (tier1Err) {
        if (opts.signal?.aborted) throw tier1Err;
        const errMsg = tier1Err instanceof Error ? tier1Err.message : String(tier1Err);
        recordEffect({
          op: "tier1_escalation",
          state: "rejected",
          detail: errMsg,
        });
        opts.onTrace?.({
          ts: new Date().toISOString(),
          runId: "hybrid_audit_escalation",
          kind: "error",
          ms: 0,
          data: { tier: "TIER1-ESCALATION", error: errMsg },
        });
        return {
          ...t0Res,
          ok: false,
          verified: false,
          error: errMsg,
          summary: `Audit rejected Tier-0 (${missingSummary}); Tier-1 escalation failed: ${errMsg}`,
          finalLook: verdict.verifyLook,
          executedLayer: "tier0->tier1-motor",
          motorLabel: effectiveMotorMode === "client" && opts.motorClient ? opts.motorClient.label : "Gemini Motor",
          effects: [...effects],
        };
      }
    }
  }

  if (t0Res.ok || !t0Res.shouldEscalate) {
    return {
      ...t0Res,
      verified: auditFailedError ? false : t0Res.verified,
      executedLayer: "tier0",
      motorLabel: `Tier-0 gemini-4-live (${opts.tier0ThinkingLevel ?? "MINIMAL"})`,
      effects: [...effects],
    };
  }

  // Seamless mid-run escalation to Tier 1 zero-proxy warm Motor Cortex!
  opts.onProgress?.(`Escalating to ${opts.motorClient?.label ?? "Tier-1 Motor"}…`);
  return await runTier1(t0Res.finalLook, t0Res.historyLines ?? [], "tier0->tier1-motor");
}
