# DAEX Project Instructions

- **Brand:** User-facing copy says **DAEX** (`BRAND` in `apps/desktop/src/shared/brand.ts`, `Brand` in `apps/ios/ADE/Shared/Brand.swift`). Never rename frozen identifiers, paths (`apps/ade-cli`, `.ade/`), bundle IDs, or IPC/action names.
- **Safety:** Never `pkill -f`/`pgrep | kill` (kill only PIDs you spawned). Never touch root `.ade/` or `~/.ade` (use isolated `ADE_HOME` + throwaway project). Edit only in your lane worktree. Dev app: `node scripts/dev-detached.mjs /tmp/ade-dev-<lane>.log npm run dev:desktop -- --socket /tmp/ade-runtime-<lane>.sock`.
- **Validation (Node 24+, `.nvmrc`):** Batch edits, then run touched tests + typecheck once (CI owns shards).
  - Desktop: `npm --prefix apps/desktop run lint:ci`, `typecheck`; 1 test: `npm --prefix apps/desktop run test -- <file> --single-thread` (pinned `vitest 0.34.6`: never `--maxWorkers`/`--maxThreads`/`--pool`/`--fileParallelism` or root `npx vitest`).
  - CLI: `npm --prefix apps/ade-cli run typecheck`, `test`.
  - iOS: CI skips iOS; build on Mac (`daex apple`/Xcode/`--machine`) & pass `ADETests` for non-UI logic.
  - Repo gates: `node scripts/validate-docs.mjs`, `check-repo-invariants.mjs`, `check-test-hygiene.mjs`.
- **Windows PS 5.1:** No `&&`/`rg` or quote-heavy inline scripts; write BOM-free UTF-8 via Node or `[IO.File]::WriteAllText`.
- **Tests:** Default **no new test**. Prefer `check-repo-invariants.mjs`; else test high-impact contracts (security/privacy, data/sync, billing, races, IPC/OS seams, CI) via public seams. No UI/DOM/SwiftUI, copy, helper, mock-echo, or sleep tests (`.agents/skills/test/SKILL.md`).
- AppDrop error 46? See `docs/features/sync-and-multi-device/ios-companion.md`.
- **Settings:** Read `docs/features/onboarding-and-settings/settings-map.md` first.
- **Lane context:** Run `node scripts/lane-context.mjs [keywords]` (or `/context`) on a new area; skip for single-file fixes.
- **Dev loop:** `"Run the dev loop"` = `/quality` → `/test` → `/ship`; stop only if blocked.
- **PostHog:** HogQL via `node scripts/posthog/query.mjs` (`docs/analytics/README.md`).
- **Subagents:** Work yourself first; subagents are leaves ("Do not start subagents; do all the work yourself").
