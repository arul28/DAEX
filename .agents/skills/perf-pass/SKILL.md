---
name: perf-pass
description: Run a disciplined, measurement-first performance pass on any DAEX surface (storage, SQLite, transcripts, IPC, sync, providers, renderer, build/CI). Build a heavy realistic isolated sandbox, measure baselines before proposing fixes, kill zero-win hypotheses early, implement only proven high-ROI changes with strict edge-case and Windows-parity verification, and separate review findings strictly by severity.
---

# /perf-pass — Measurement-First Performance Pass

Use this skill when investigating slowness, memory/disk bloat, main-thread stalls, IPC/wire overhead, or responsiveness regressions on any DAEX surface.

**Core rule:** Never optimize from intuition alone, and never benchmark on toy fixtures. Measure real or heavy-simulated workloads first; let numbers kill bad ideas before you write a line of product code.

---

## 1. Scope a user-felt symptom (not "find a 10x win somewhere")

- Name the concrete symptom and surface: e.g., slow cold chat open on huge transcripts, main-thread freeze during SQLite maintenance, mobile sync payload bloat, diff viewer freeze on large rewritten files, high idle RAM across parallel provider sessions.
- Vague "find perf wins anywhere" sweeps tend to produce dozens of narrow micro-PRs nobody feels. Anchor the pass to 1–5 concrete hypotheses tied to real user pain.
- Check `AGENTS.md`, `node scripts/lane-context.mjs`, and `.agents/skills/quality/references/windows-quirks.md` before changing code.

## 2. Build a heavy, isolated sandbox first

- **Isolation (non-negotiable):** Never touch root `.ade/` or `~/.ade`. Always use an isolated temp `ADE_HOME` and throwaway project directory, and clean it up after measuring.
- **Scale until the pain is obvious:** Tiny 10-row unit fixtures hide O(N^2) blowups, WAL contention, and GC spikes. Seed realistic heavy scale for the surface you are testing:
  - **Transcripts / wire:** 50–150+ MB `.jsonl` (and `.jsonl.gz`) with realistic `Write`/`Edit` tool calls, large tool outputs, multi-MB single turns, and pre-tail pending cards.
  - **SQLite (`ade.db`, caches):** 200+ MB DB with `cr-sqlite` loaded, 40–60% scattered freelist fragmentation, thousands of session rows, and a **second connection holding an active read transaction** (to expose pinned-WAL stalls and `busy_timeout` freezes).
  - **Renderer / diffs / lists:** Multi-thousand-line rewritten/reordered files (up to DAEX's real byte caps) and hundreds of rows/sessions.
  - **Providers / MCP:** Multiple concurrent chats with realistic MCP servers and network/idle transitions.

## 3. Measure baselines before designing fixes

Record exact baseline numbers for every candidate hypothesis before editing product code:
- **Latency & stalls:** wall time, p50/p99, and **max synchronous main-thread freeze** (remember `node:sqlite` `DatabaseSync` and renderer diffing run synchronously!).
- **Memory & I/O:** heap/RSS delta, `-wal` bytes written, pages moved, disk footprint, wire/mobile payload breakdown by event type.
- **Kill zero-win hypotheses immediately:** If a suspected bottleneck measures ~1.0x (for example, code that already short-circuits cleanly), **drop it and report why** instead of adding complexity for zero gain.

## 4. Question "keep everything" and complex lossless workarounds

Before designing compression, custom caches, or elaborate packing schemes:
1. **Can we drop or bound unused data at ingest or retention time?** Check what callers and UI actually read (and watch out for stale docs or overly cautious assumptions that rationalize unbounded bloat).
2. **Is a faster path already shipped in our dependencies or codebase?** (For example, switching an existing library to its built-in WASM/native path, or reusing an existing tail/index reader.)
3. **Preserve contracts and shapes:** When bounding payloads (e.g., `tool_call.args`), keep object structure and critical metadata fields intact (`file_path`, `path`, `url`, `command` keys, etc.), enforce **strict idempotency** on repeated passes, and keep storage and wire rules aligned.

## 5. Implement one targeted change at a time and re-measure

- Keep changes small, surgical, and reversible.
- Re-run the **exact same heavy sandbox** after each change and record the before → after table.
- Probe the nasty edge cases that optimizations commonly break:
  - **Concurrency / races:** pinned SQLite readers (`busy_timeout` vs `PASSIVE` checkpoint, WAL growth caps), concurrent appends during transcript paging, crash/interruption mid-cleanup.
  - **UI & scroll invariants:** cold detached open followed immediately by rapid scroll-up, unresolved pre-tail approval cards, `totalEntries`/pagination contracts.
  - **Platform parity:** verify Windows quirks (`.agents/skills/quality/references/windows-quirks.md` — open file handles, `crsql_finalize()`, case-insensitive paths, `windowsHide`, no `mmap_size`, no `temp_store = MEMORY`).

## 6. Review with strict severity separation

When reviewing or summarizing findings (especially with multiple models/subagents), strictly separate:
- **Blockers** (data loss, corruption, races, freezes, broken contracts)
- **Minor nits** (copy, docs, style)

Never bundle them in one flat list where dismissing a minor nit accidentally clears a real blocker.

## 7. Validate and leave the repo clean

- Delete any throwaway benchmark harnesses before finishing (keep only high-impact contract tests per `AGENTS.md`).
- Run touched unit tests (`--single-thread` for desktop Vitest), `typecheck`, `lint:ci`, and repo gates (`validate-docs.mjs`, `check-repo-invariants.mjs`, `check-test-hygiene.mjs`).
- When a pass uncovers a durable surface-specific pattern, append it to the matching `ade-perf-*` skill catalog (e.g. `ade-perf-boot`, `ade-perf-lanes`, `ade-perf-prs`, `ade-perf-work`) if one exists.
- Report a crisp **Before → After** table, what hypotheses were **killed** by measurement, and any remaining caveats or unverified platforms.
