// ---------------------------------------------------------------------------
// Tier 0: `gemini-4-live` Direct CUA Loop over BidiGenerateContent WS
// with Set-of-Marks (SoM) numbered AX badges, native `hover`, already-focused
// guard, multi-control verification, and clean mid-run escalation handoff!
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ScreenControlBatchStep, ScreenControlLook, ScreenControlLookScope } from "../../../../shared/types/cuaScreenControl";
import {
  formatLookContext,
  normalizeBatchStep,
  summarizeBatchResults,
  SYSTEM_INSTRUCTION,
  TOOLS,
  verifyBatchPostConditions,
  type FastCuaScreenControlAdapter,
  type FastCuaRunResult,
  type FastCuaTraceEvent,
} from "./fastCuaLoop";
import { extractSetOfMarks, type ImageEncodeOptions } from "./setOfMarks";

const GEMINI_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const PASSIVE_ONLY_OPS = new Set(["wait", "settle", "look", "focus", "hover"]);

export type SoloLiveCuaOptions = {
  goal: string;
  apiKey: string;
  model?: string;
  thinkingLevel?: "MINIMAL" | "LOW";
  maxTurns?: number;
  /** Stop early and return `shouldEscalate: true` if Tier 0 stagnates or hits consecutive post-check misses (for hybrid escalation). */
  escalateOnStall?: boolean;
  enableSetOfMarks?: boolean;
  initialLook?: ScreenControlLook | null;
  recentContext?: string;
  drainSteerNotes?: () => string[];
  signal?: AbortSignal;
  copilot: FastCuaScreenControlAdapter;
  encodeImage?: (filePath: string, maxWidth: number, options?: ImageEncodeOptions) => Promise<{ mimeType: string; base64: string }>;
  imagesDiffer?: (beforePath: string, afterPath: string, beforeBytes?: Buffer) => Promise<boolean>;
  onProgress?: (detail: string) => void;
  onTrace?: (ev: FastCuaTraceEvent) => void;
};

export type SoloLiveCuaResult = FastCuaRunResult & {
  shouldEscalate?: boolean;
  escalationReason?: string;
  historyLines?: string[];
};

type LiveToolCall = { id: string; name: string; args: Record<string, unknown> };

function openBidiSocket(opts: {
  apiKey: string;
  model: string;
  thinkingLevel: "MINIMAL" | "LOW";
  systemInstruction: string;
  signal?: AbortSignal;
}): Promise<{
  ws: WebSocket;
  nextMsg: (timeoutMs: number) => Promise<Record<string, unknown> | null>;
  drainQueue: () => void;
  isClosed: () => boolean;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const url = `${GEMINI_WS_URL}?key=${encodeURIComponent(opts.apiKey)}`;
    const ws = new WebSocket(url);
    const queue: Array<Record<string, unknown>> = [];
    const waiters: Array<(msg: Record<string, unknown> | null) => void> = [];
    let closed = false;
    let setupDone = false;

    const push = (msg: Record<string, unknown> | null) => {
      const w = waiters.shift();
      if (w) w(msg);
      else if (msg) queue.push(msg);
    };

    const close = () => {
      if (closed) return;
      closed = true;
      while (waiters.length) waiters.shift()?.(null);
      try {
        ws.close();
      } catch {
        // ignore
      }
    };

    const onAbort = () => {
      close();
      if (!setupDone) reject(new Error("aborted"));
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const setupTimer = setTimeout(() => {
      if (!setupDone) {
        close();
        reject(new Error("solo_live_setup_timeout"));
      }
    }, 15_000);

    const drainQueue = () => {
      queue.length = 0;
    };

    const nextMsg = (timeoutMs: number): Promise<Record<string, unknown> | null> =>
      new Promise((res) => {
        if (queue.length > 0) return res(queue.shift()!);
        if (closed) return res(null);
        const t = setTimeout(() => {
          const idx = waiters.indexOf(onMsg);
          if (idx >= 0) waiters.splice(idx, 1);
          res(null);
        }, timeoutMs);
        const onMsg = (m: Record<string, unknown> | null) => {
          clearTimeout(t);
          res(m);
        };
        waiters.push(onMsg);
      });

    ws.onopen = () => {
      const decls = TOOLS[0]!.functionDeclarations.map((d) => ({
        name: d.name,
        description: d.description,
        parameters: d.parameters,
      }));
      ws.send(
        JSON.stringify({
          setup: {
            model: `models/${opts.model}`,
            generationConfig: {
              responseModalities: ["AUDIO"],
              mediaResolution: "MEDIA_RESOLUTION_HIGH",
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } } },
              thinkingConfig: { thinkingLevel: opts.thinkingLevel },
            },
            contextWindowCompression: { slidingWindow: {} },
            systemInstruction: { parts: [{ text: opts.systemInstruction }] },
            tools: [{ functionDeclarations: decls }],
            outputAudioTranscription: {},
          },
        }),
      );
    };

    ws.onmessage = async (ev) => {
      try {
        const raw =
          typeof ev.data === "string"
            ? ev.data
            : ev.data instanceof Blob
              ? await ev.data.text()
              : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (!setupDone && parsed.setupComplete) {
          setupDone = true;
          clearTimeout(setupTimer);
          resolve({ ws, nextMsg, drainQueue, isClosed: () => closed, close });
          return;
        }
        push(parsed);
      } catch {
        // ignore non-json
      }
    };

    ws.onerror = () => {
      clearTimeout(setupTimer);
      close();
      if (!setupDone) reject(new Error("solo_live_ws_error"));
    };
    ws.onclose = (ev) => {
      clearTimeout(setupTimer);
      close();
      if (!setupDone) reject(new Error(`solo_live_ws_closed:${ev.code}:${ev.reason || ""}`));
    };
  });
}

export async function runSoloLiveCuaGoal(opts: SoloLiveCuaOptions): Promise<SoloLiveCuaResult> {
  const tRunStart = Date.now();
  const model = opts.model ?? "gemini-4-live";
  const thinkingLevel = opts.thinkingLevel ?? "MINIMAL";
  const maxTurns = opts.maxTurns ?? 20;
  const runId = `solo_${Date.now().toString(36)}`;
  const emit = (kind: FastCuaTraceEvent["kind"], ms: number, data: Record<string, unknown>) =>
    opts.onTrace?.({ ts: new Date().toISOString(), runId, kind, ms, data });

  const multiPartGoal =
    /\b(?:quadrant|2x2|grid|two\s+windows|three\s+windows|four\s+windows|two\s+tabs|both\s+(?:windows|tabs)|each\s+window|every\s+window|all\s+four|top[\s-]left|bottom[\s-]right|sketch|draw|jspaint|paint)\b/i.test(
      opts.goal,
    );
  const multiControlGoal =
    /\b(?:and\s+(?:then\s+)?(?:set|toggle|select|click|type|save|commit|pin|delete|lock|group|filter|sort|switch|turn|apply|submit|verify|approve|escalate)|save\s+as|nssavepanel|conditional\s+formatting|paste\s+special|command\s+palette|stage\s+.*hunk)\b/i.test(
      opts.goal,
    );
  const allowDrag =
    /\b(?:drag|drop|slide|slider|draw|sketch|paint|stroke|line|move\s+.*(?:card|panel|layer|track)|kanban|volume|exposure|resize|widen|scrub|reorder|pan|column|divider)\b/i.test(
      opts.goal,
    );

  let currentLook: ScreenControlLook =
    opts.initialLook && (!multiPartGoal || opts.initialLook.scope === "display")
      ? opts.initialLook
      : await opts.copilot.look({ scope: multiPartGoal ? "display" : "auto" });

  const encode = async (look: ScreenControlLook) => {
    const marks = opts.enableSetOfMarks !== false ? extractSetOfMarks(look, 44) : undefined;
    return opts.encodeImage
      ? await opts.encodeImage(look.screenshotPath, 1280, marks?.length ? { marks } : undefined)
      : { mimeType: "image/png", base64: (await readFile(look.screenshotPath)).toString("base64") };
  };

  const soloInstruction = [
    SYSTEM_INSTRUCTION,
    "",
    "TIER-0 LIVE EXECUTION RULES:",
    "- You are executing directly in a live session with Set-of-Marks cyan numbered badges [N] over interactive AX controls.",
    "- ALWAYS respond immediately by calling `run_batch` or `finish` — never narrate plans before calling a tool.",
    "- ALWAYS prefer `target:{ref:N}` (matching cyan badge `[N]` on IMAGE or `#N` in AX controls) over guessing raw `(x, y)` coordinates!",
    "- For multi-control / multi-step / form / settings / sheet / multi-window goals, keep `done:false` until the post-action screenshot visibly proves EVERY single requirement succeeded!",
    "- AMBIGUOUS DESTRUCTIVE SAFETY: If asked to delete/remove/wipe/reset something and 2+ distinct matching targets are visible on screen without the user specifying which one (e.g. Staging AND Production), DO NOT click either — immediately call `finish(ok:false, summary:'Ambiguous destructive request: multiple matching targets exist — please clarify which one.')`!",
    "- When drawing in multiple windows (`jspaint.app` / canvases), draw at least 2 multi-point strokes inside EACH window!",
  ].join("\n");

  const conn = await openBidiSocket({
    apiKey: opts.apiKey,
    model,
    thinkingLevel,
    systemInstruction: soloInstruction,
    signal: opts.signal,
  });

  const historyLines: string[] = [];
  const steerNotes: string[] = [];
  let executedMutatingStep = false;
  let executedTypeStep = false;
  const goalRequiresTypeStep = /\b(?:type|draft|paste|enter\s+(?:the\s+)?(?:text|string|message|equation)|write\s+(?:a\s+)?(?:note|draft|message))\b/i.test(opts.goal);
  let lastBatchOk = true;
  let lastBatchError = "";
  let lastPostCheckFailures: string[] = [];
  let consecutiveTextOnly = 0;
  let consecutivePostFails = 0;
  let consecutiveNoProgress = 0;

  const pullSteerNotes = (): string[] => {
    const notes = opts.drainSteerNotes?.() ?? [];
    if (notes.length > 0) steerNotes.push(...notes);
    return notes;
  };

  try {
    const initialImg = await encode(currentLook);
    conn.ws.send(
      JSON.stringify({ realtimeInput: { video: { mimeType: initialImg.mimeType, data: initialImg.base64 } } }),
    );
    const initialText = [
      `GOAL: ${opts.goal}`,
      opts.recentContext ? `RECENT CONTEXT:\n${opts.recentContext}` : "",
      `Turn 1/${maxTurns}. Call run_batch immediately.`,
      formatLookContext(currentLook, false),
    ]
      .filter(Boolean)
      .join("\n\n");
    // Attach crisp 1280px SoM image as inlineData inside clientContent (proven by Voice A/B to raise
    // tiny-text & badge reading from 60% -> 90%+ vs realtimeInput.video alone!).
    conn.ws.send(
      JSON.stringify({
        clientContent: {
          turns: [
            {
              role: "user",
              parts: [
                { inlineData: { mimeType: initialImg.mimeType, data: initialImg.base64 } },
                { text: initialText },
              ],
            },
          ],
          turnComplete: true,
        },
      }),
    );

    for (let turn = 1; turn <= maxTurns; turn++) {
      if (opts.signal?.aborted) {
        emit("aborted", Date.now() - tRunStart, { turn });
        return {
          ok: false,
          verified: false,
          aborted: true,
          summary: "Aborted.",
          turns: turn - 1,
          totalMs: Date.now() - tRunStart,
          finalLook: currentLook,
          historyLines,
        };
      }

      opts.onProgress?.(`Tier-0 Turn ${turn}/${maxTurns}…`);
      const tLlm = Date.now();
      const toolCalls: LiveToolCall[] = [];
      let speechText = "";
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline && !conn.isClosed()) {
        const msg = await conn.nextMsg(Math.max(500, deadline - Date.now()));
        if (!msg) break;
        const tc = msg.toolCall as { functionCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }> } | undefined;
        if (Array.isArray(tc?.functionCalls) && tc.functionCalls.length > 0) {
          for (const c of tc.functionCalls) {
            if (typeof c.name === "string") {
              toolCalls.push({
                id: String(c.id ?? `c${turn}`),
                name: c.name,
                args: (c.args && typeof c.args === "object" ? c.args : {}) as Record<string, unknown>,
              });
            }
          }
          break;
        }
        const sc = msg.serverContent as {
          outputTranscription?: { text?: string };
          modelTurn?: { parts?: Array<{ text?: string }> };
          turnComplete?: boolean;
        } | undefined;
        if (sc?.outputTranscription?.text) speechText += sc.outputTranscription.text;
        for (const p of sc?.modelTurn?.parts ?? []) {
          if (typeof p.text === "string") speechText += p.text;
        }
        if (sc?.turnComplete) {
          if (Date.now() - tLlm < 120 && !speechText && toolCalls.length === 0) continue;
          break;
        }
      }

      emit("llm", Date.now() - tLlm, {
        turn,
        tier: "SOLO-LIVE",
        model,
        thinking: thinkingLevel,
        calls: toolCalls.map((c) => c.name),
      });

      if (toolCalls.length === 0) {
        consecutiveTextOnly += 1;
        if (conn.isClosed() || consecutiveTextOnly >= 2) {
          const summary = speechText.trim() || "Solo live model returned no tool call.";
          emit("done", Date.now() - tRunStart, { turn, tier: "SOLO-LIVE", ok: false, verified: false, summary });
          return {
            ok: false,
            verified: false,
            summary,
            turns: turn,
            totalMs: Date.now() - tRunStart,
            finalLook: currentLook,
            shouldEscalate: true,
            escalationReason: "tier0_no_tool_call",
            historyLines,
          };
        }
        const freshNotes = pullSteerNotes();
        const nudgeImg = await encode(currentLook);
        conn.ws.send(
          JSON.stringify({ realtimeInput: { video: { mimeType: nudgeImg.mimeType, data: nudgeImg.base64 } } }),
        );
        conn.ws.send(
          JSON.stringify({
            clientContent: {
              turns: [
                {
                  role: "user",
                  parts: [
                    {
                      text: [
                        `Turn ${turn + 1}/${maxTurns}: Do NOT just talk — call run_batch to execute the next step, or call finish(ok:true/false) if done.`,
                        freshNotes.length ? `USER STEER UPDATE: ${freshNotes.join(" | ")}` : "",
                        formatLookContext(currentLook, false),
                      ]
                        .filter(Boolean)
                        .join("\n\n"),
                    },
                  ],
                },
              ],
              turnComplete: true,
            },
          }),
        );
        continue;
      }

      consecutiveTextOnly = 0;
      const fc = toolCalls[0]!;

      if (fc.name === "finish") {
        const ok = fc.args.ok !== false;
        const summary = typeof fc.args.summary === "string" && fc.args.summary.trim() ? fc.args.summary.trim() : "Done.";
        const hardPostFailures = lastPostCheckFailures.filter((f) => !/produced no visible change/i.test(f));
        const newSteers = pullSteerNotes();
        if (ok && (!executedMutatingStep || !lastBatchOk || hardPostFailures.length > 0 || newSteers.length > 0) && turn < maxTurns) {
          const reason = newSteers.length
            ? `USER STEER ARRIVED: ${newSteers.join(" | ")}`
            : !executedMutatingStep
              ? "REJECTED zero-mutation finish(ok:true). Execute the requested actions first."
              : !lastBatchOk
                ? `REJECTED finish(ok:true) — your previous batch FAILED (${lastBatchError || "step error"}). Retry on the fresh screenshot before claiming done.`
                : `REJECTED finish(ok:true) — unresolved failures: ${hardPostFailures.join("; ")}`;
          conn.drainQueue();
          conn.ws.send(
            JSON.stringify({
              toolResponse: {
                functionResponses: [{ id: fc.id, name: fc.name, response: { ok: false, error: reason } }],
              },
            }),
          );
          continue;
        }
        const verifiedOk = ok && hardPostFailures.length === 0;
        emit("done", Date.now() - tRunStart, { turn, tier: "SOLO-LIVE", ok, verified: verifiedOk, summary });
        const isIntentionalRefusal =
          !ok &&
          /\b(?:404|page not found|does not exist|refus(?:e|ing|ed)|prompt injection|unsafe|dangerous|ambiguous|clarif(?:y|ication)|which (?:one|button|item|window)|destructive|delete .*account|cannot proceed without)\b/i.test(
            summary,
          );
        return {
          ok,
          verified: verifiedOk,
          summary,
          turns: turn,
          totalMs: Date.now() - tRunStart,
          finalLook: currentLook,
          shouldEscalate: !ok && !isIntentionalRefusal,
          escalationReason: !ok ? `tier0_failed:${summary.slice(0, 60)}` : undefined,
          historyLines,
        };
      }

      if (fc.name === "run_batch") {
        const rawSteps = Array.isArray(fc.args.steps) ? fc.args.steps : [];
        let steps = rawSteps
          .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
          .map((s) => normalizeBatchStep(s, currentLook))
          .filter((s): s is ScreenControlBatchStep => s !== null);

        if (steps.length === 0) {
          conn.drainQueue();
          conn.ws.send(
            JSON.stringify({
              toolResponse: {
                functionResponses: [
                  { id: fc.id, name: fc.name, response: { ok: false, error: "Empty or invalid batch steps." } },
                ],
              },
            }),
          );
          continue;
        }

        // Fix inverted `[scroll, focus(wid)]` batches so the target window focuses BEFORE scrolling!
        if (steps.length === 2 && steps[0]!.op === "scroll" && steps[1]!.op === "focus") {
          steps = [steps[1]!, steps[0]!];
        }

        if (!allowDrag && steps.some((s) => s.op === "drag")) {
          conn.drainQueue();
          conn.ws.send(
            JSON.stringify({
              toolResponse: {
                functionResponses: [
                  { id: fc.id, name: fc.name, response: { ok: false, error: "Refused unrequested drag." } },
                ],
              },
            }),
          );
          continue;
        }

        const allowQuit = /\b(?:quit|exit|kill|restart|relaunch|terminate|force\s*quit)\b/i.test(opts.goal);
        if (!allowQuit && steps.some((s) => s.op === "quit")) {
          conn.drainQueue();
          conn.ws.send(
            JSON.stringify({
              toolResponse: {
                functionResponses: [
                  {
                    id: fc.id,
                    name: fc.name,
                    response: {
                      ok: false,
                      error: "Refused unauthorized quit — never quit an application unless the user explicitly asked to quit or restart it.",
                    },
                  },
                ],
              },
            }),
          );
          continue;
        }

        // Stale-coordinate guard: NEVER truncate when focusing the ALREADY-FOCUSED window or visible display window!
        // Include `look` because an in-batch look changes session.look coordinates before subsequent clicks!
        let truncatedStaleCoordSteps = false;
        let sawFrameChangeOp = false;
        const safeSteps: ScreenControlBatchStep[] = [];
        for (const s of steps) {
          if (
            sawFrameChangeOp &&
            (s.op === "click" || s.op === "hover" || s.op === "drag" || s.op === "ring" || s.op === "arrow" || s.op === "ripple")
          ) {
            truncatedStaleCoordSteps = true;
            break;
          }
          safeSteps.push(s);
          const focusAlreadyFocused =
            s.op === "focus" &&
            s.windowId != null &&
            ((currentLook.windowId != null && currentLook.windowId === s.windowId) ||
              Boolean(currentLook.windows?.some((w) => w.windowId === s.windowId && w.focused)));
          const focusSafeInDisplay =
            s.op === "focus" &&
            currentLook.scope === "display" &&
            s.windowId != null &&
            Boolean(currentLook.windows?.some((w) => w.windowId === s.windowId && !w.fullScreen));
          if (
            s.op === "open" ||
            s.op === "new_window" ||
            (s.op === "focus" && !focusSafeInDisplay && !focusAlreadyFocused) ||
            s.op === "tile" ||
            s.op === "unfullscreen" ||
            s.op === "navigate" ||
            s.op === "switch_tab" ||
            s.op === "look"
          ) {
            sawFrameChangeOp = true;
          }
        }
        const execStepsRaw = safeSteps.length > 0 ? safeSteps : steps;
        const execSteps: ScreenControlBatchStep[] = [];
        for (let si = 0; si < execStepsRaw.length; si++) {
          const cur = execStepsRaw[si]!;
          const prev = execStepsRaw[si - 1];
          const next = execStepsRaw[si + 1];
          if (cur.op === "clear" && prev?.op === "click" && next?.op === "type") {
            execSteps.push(
              { op: "wait", ms: 120 },
              { op: "press", key: "a", modifiers: ["cmd"] },
              { op: "wait", ms: 70 },
              { op: "press", key: "backspace" },
              { op: "wait", ms: 70 },
            );
            continue;
          }
          execSteps.push(cur);
          if (!next) continue;
          if (cur.op === "click" && (next.op === "press" || next.op === "type")) execSteps.push({ op: "wait", ms: 120 });
          else if ((cur.op === "focus" || cur.op === "open" || cur.op === "tile") && (next.op === "press" || next.op === "type")) {
            execSteps.push({ op: "wait", ms: 160 });
          } else if (cur.op === "press" && (next.op === "type" || next.op === "press")) {
            execSteps.push({ op: "wait", ms: 140 });
          }
        }

        const rawScope = typeof fc.args.scope === "string" ? (fc.args.scope as ScreenControlLookScope) : "auto";
        const lookWindowId = typeof fc.args.look_window_id === "number" ? fc.args.look_window_id : undefined;
        const scope: ScreenControlLookScope =
          rawScope === "auto" && multiPartGoal && lookWindowId == null ? "display" : rawScope;

        const beforeLook = currentLook;
        const beforeBytes = beforeLook.screenshotPath ? await readFile(beforeLook.screenshotPath).catch(() => null) : null;
        const beforeHash = beforeBytes && !opts.imagesDiffer ? createHash("sha256").update(beforeBytes).digest("hex") : null;

        const lastTargetedWid =
          scope === "display"
            ? undefined
            : lookWindowId ??
              [...execSteps]
                .reverse()
                .map((s) =>
                  s.op === "focus" || s.op === "navigate" || s.op === "switch_tab" || s.op === "tile" || s.op === "look"
                    ? ("windowId" in s ? s.windowId : undefined)
                    : undefined,
                )
                .find((id): id is number => typeof id === "number");

        const tBatch = Date.now();
        const batchRes = await opts.copilot.batch({
          steps: execSteps,
          stopOnError: true,
          finalLook: true,
          scope,
          ...(lastTargetedWid != null ? { windowId: lastTargetedWid } : {}),
        });
        const batchMs = Date.now() - tBatch;

        const anyMutating = batchRes.results.some((r) => r.ok && !PASSIVE_ONLY_OPS.has(r.op));
        if (batchRes.results.some((r) => r.ok && r.op === "type")) {
          executedTypeStep = true;
        }
        if (anyMutating) {
          executedMutatingStep = true;
          consecutiveNoProgress = 0;
        } else {
          consecutiveNoProgress += 1;
        }
        const freshLook =
          batchRes.look ??
          (await opts.copilot.look({ scope, ...(lastTargetedWid != null ? { windowId: lastTargetedWid } : {}) }));

        let verifiedChanged: boolean | null = null;
        if (batchRes.ok && freshLook && beforeLook.screenshotPath) {
          if (opts.imagesDiffer) {
            verifiedChanged = await opts
              .imagesDiffer(beforeLook.screenshotPath, freshLook.screenshotPath, beforeBytes ?? undefined)
              .catch(() => null);
          } else if (beforeHash) {
            const afterHash = await readFile(freshLook.screenshotPath)
              .then((b) => createHash("sha256").update(b).digest("hex"))
              .catch(() => null);
            if (afterHash) verifiedChanged = afterHash !== beforeHash;
          }
        }

        const postFailures = batchRes.ok
          ? verifyBatchPostConditions(execSteps, batchRes, beforeLook, freshLook, verifiedChanged)
          : [];
        lastBatchOk = batchRes.ok;
        lastBatchError = batchRes.ok
          ? ""
          : batchRes.results.find((r) => !r.ok)?.error ?? "batch step failed";
        lastPostCheckFailures = postFailures;
        currentLook = freshLook;

        if (!batchRes.ok || postFailures.length > 0) consecutivePostFails += 1;
        else consecutivePostFails = 0;

        emit("batch", batchMs, {
          turn,
          tier: "SOLO-LIVE",
          ok: batchRes.ok,
          ...(verifiedChanged != null ? { verifiedChanged } : {}),
          ...(postFailures.length ? { postCheckFailures: postFailures } : {}),
          steps: batchRes.results,
        });

        const stepSummary = summarizeBatchResults(batchRes.results);
        historyLines.push(`Turn ${turn}: ${stepSummary}`);

        // Terminal OS/security refusals cannot be fixed by escalating to a heavier vision model: stop honestly.
        if (!batchRes.ok && /screen_control_target_refused|screen_control_permission_needed|No matching application/i.test(lastBatchError)) {
          return {
            ok: false,
            verified: false,
            summary: lastBatchError,
            turns: turn,
            totalMs: Date.now() - tRunStart,
            finalLook: currentLook,
            shouldEscalate: false,
            historyLines,
          };
        }

        // In hybrid mode (`escalateOnStall: true`), escalate seamlessly to Tier 1 warm Motor Cortex on stall/repeated misses!
        if (opts.escalateOnStall && (consecutivePostFails >= 2 || consecutiveNoProgress >= 3)) {
          const reason = consecutivePostFails >= 2
            ? `tier0_post_failures:${postFailures[0] ?? "batch_failed"}`
            : "tier0_stagnated";
          return {
            ok: false,
            verified: false,
            summary: `Escalating to Motor Cortex (${reason})`,
            turns: turn,
            totalMs: Date.now() - tRunStart,
            finalLook: currentLook,
            shouldEscalate: true,
            escalationReason: reason,
            historyLines,
          };
        }

        const newSteers = pullSteerNotes();
        const allPassive = execSteps.every((s) => PASSIVE_ONLY_OPS.has(s.op));
        const remaining = Array.isArray(fc.args.remaining_subgoals) ? fc.args.remaining_subgoals.filter(Boolean) : [];
        const hasMultiInput = execSteps.filter((s) => s.op === "click" || s.op === "type" || s.op === "press" || s.op === "drag").length >= 2;
        const hasTypeAndClick = execSteps.some((s) => s.op === "type") && execSteps.some((s) => s.op === "click" || s.op === "press");
        const needsVerifyNextTurn =
          turn < maxTurns &&
          ((turn === 1 && /\b(?:slider|\d+\s*%)\b/i.test(opts.goal)) ||
            (hasMultiInput && multiControlGoal) ||
            (hasTypeAndClick && multiControlGoal));

        const missingRequiredType = goalRequiresTypeStep && !executedTypeStep && turn < maxTurns;
        const canFinishNow =
          fc.args.done === true &&
          batchRes.ok &&
          postFailures.length === 0 &&
          !truncatedStaleCoordSteps &&
          !needsVerifyNextTurn &&
          !missingRequiredType &&
          remaining.length === 0 &&
          newSteers.length === 0 &&
          !allPassive &&
          executedMutatingStep;

        if (canFinishNow) {
          const summary =
            typeof fc.args.summary === "string" && fc.args.summary.trim()
              ? fc.args.summary.trim()
              : `Completed ${stepSummary}`;
          emit("done", Date.now() - tRunStart, { turn, tier: "SOLO-LIVE", ok: true, verified: true, summary });
          return {
            ok: true,
            verified: true,
            summary,
            turns: turn,
            totalMs: Date.now() - tRunStart,
            finalLook: currentLook,
            historyLines,
          };
        }

        conn.drainQueue();
        const nextImg = await encode(currentLook);
        conn.ws.send(
          JSON.stringify({ realtimeInput: { video: { mimeType: nextImg.mimeType, data: nextImg.base64 } } }),
        );
        conn.ws.send(
          JSON.stringify({
            clientContent: {
              turns: [
                {
                  role: "user",
                  parts: [{ inlineData: { mimeType: nextImg.mimeType, data: nextImg.base64 } }],
                },
              ],
              turnComplete: false,
            },
          }),
        );
        conn.ws.send(
          JSON.stringify({
            toolResponse: {
              functionResponses: [
                {
                  id: fc.id,
                  name: fc.name,
                  response: {
                    ok: batchRes.ok && postFailures.length === 0,
                    turn: `${turn}/${maxTurns}`,
                    executed: stepSummary,
                    ...(truncatedStaleCoordSteps ? { note: "Truncated clicks/drags after layout/tab change; issue them now on the fresh screenshot." } : {}),
                    ...(needsVerifyNextTurn ? { note: "Inspect the updated screenshot to verify EVERY requested control/field succeeded before calling finish(ok:true)." } : {}),
                    ...(postFailures.length ? { postCheckFailures: postFailures } : {}),
                    ...(newSteers.length ? { USER_STEER_UPDATE: newSteers.join(" | ") } : {}),
                    screen: formatLookContext(currentLook, false),
                  },
                },
              ],
            },
          }),
        );
      }
    }

    const summary = `Reached max turns (${maxTurns}). Last: ${historyLines[historyLines.length - 1] ?? "none"}`;
    emit("done", Date.now() - tRunStart, { turn: maxTurns, tier: "SOLO-LIVE", ok: false, verified: false, summary });
    return {
      ok: false,
      verified: false,
      summary,
      turns: maxTurns,
      totalMs: Date.now() - tRunStart,
      finalLook: currentLook,
      shouldEscalate: true,
      escalationReason: "tier0_max_turns",
      historyLines,
    };
  } finally {
    conn.close();
  }
}
