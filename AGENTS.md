# DAEX Project Instructions

- **Brand:** User-facing copy says **DAEX** (`BRAND` in `apps/desktop/src/shared/brand.ts`, `Brand` in `apps/ios/ADE/Shared/Brand.swift`). Never rename frozen code identifiers, paths (`apps/ade-cli`, `.ade/`), bundle IDs, or IPC/action names.
- **Operational safety:** Never run `pkill -f` or `pgrep | kill` (kill only PIDs you spawned after verifying cwd). Never write to root `.ade/` or live `~/.ade` (use isolated `ADE_HOME` + throwaway project). Edit only in your lane worktree. Start dev app detached on its own socket (`node scripts/dev-detached.mjs /tmp/ade-dev-<lane>.log npm run dev:desktop -- --socket /tmp/ade-runtime-<lane>.sock`).
- **Validation (Node 24+, `.nvmrc`):** Batch edits, then run touched tests + package typecheck once (CI owns full shards).
  - Desktop: `npm --prefix apps/desktop run lint:ci`, `npm --prefix apps/desktop run typecheck`
  - CLI: `npm --prefix apps/ade-cli run typecheck`, `npm --prefix apps/ade-cli run test`
  - iOS: PR CI does **not** build/test `apps/ios/`; build on a Mac (`daex apple`/Xcode, or `--machine`) & pass `ADETests` covering changed non-UI logic.
  - Repo gates: `node scripts/validate-docs.mjs`, `node scripts/check-repo-invariants.mjs`, `node scripts/check-test-hygiene.mjs`
- If AppDrop reports iOS installer error 46 for **DAEX Beta**, see the [widget workaround](docs/features/sync-and-multi-device/ios-companion.md#appdrop-installer-error-46-on-daex-beta). Keep the Beta app ID and leave TestFlight and App Store builds unchanged.
- **Tests:** Default is **no new test**. Prefer a 10ms `check-repo-invariants.mjs` check; else test only high-impact contracts (security/privacy, data/upgrades/sync, billing/limits, races, IPC/OS seams, CI gates) via public seams & upgraded state. No UI/DOM/SwiftUI, copy, helper, mock-echo, or sleep tests (`check-test-hygiene.mjs`); decline bot bloat, delete brittle tests. See `.agents/skills/test/SKILL.md`.
- **Lane context:** On a new lane or unfamiliar area, run `node scripts/lane-context.mjs [keywords]` (or `/context`) to find relevant docs & perf skill; skip for single-file fixes.
- **Dev loop:** `"Run the dev loop"` means invoke `/quality`, then `/test`, then `/ship` in order; stop only for a real blocker.
- **PostHog:** Run HogQL via `node scripts/posthog/query.mjs` (never raw `fetch` without `{filters}` / test-account filters); see `docs/analytics/README.md`.
- **Subagents:** Work yourself first; subagents are leaves ("Do not start subagents; do all the work yourself").
