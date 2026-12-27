---
name: ade-web
description: >-
  Launch the DAEX desktop app's renderer as a standalone web app (Vite-only preview)
  seeded with real data from the DAEX database. Works from any lane worktree without
  interfering with running DAEX sockets or runtimes. Use when asked to start, run, or
  preview the DAEX desktop web renderer, open the DAEX web app, or view DAEX UI in a browser.
metadata:
  author: DAEX
  version: 0.2.0
---

# ade-web — Launch the DAEX Desktop Web Renderer

Starts the DAEX desktop renderer as a browser web app on a free local port,
seeded with a snapshot of the real DAEX database. It is mock-only: `browserMock.ts`
stubs `window.ade`, so it does **not** touch sockets or start runtimes. It is
safe beside DAEX Beta, any other DAEX runtime, and other lanes' Vite servers.

## When to use

- User asks to run, start, preview, or open the DAEX web app / desktop web renderer
- User wants to visually inspect or iterate on DAEX desktop UI changes in a browser
- User asks to launch DAEX web from a specific lane or worktree

## Procedure

### 1. Resolve the workspace root

The web renderer must run from the **current lane's worktree**, not the main project checkout.

```bash
WORKTREE_ROOT="$(pwd)"
```

Set `WORKTREE_ROOT` again at the start of each new shell; the commands below use it.
If `pwd` is not inside `.ade/worktrees/<lane>/`, there is no lane context: ask the
user which lane. Confirm that `$WORKTREE_ROOT/apps/desktop/package.json` exists.

### 2. Pick a free port

Other lanes run their own Vite servers, often on `5173`. Never kill a process
that you did not start. Let the OS pick a free port, and write it to a file
(shell variables do not survive between agent tool calls):

```bash
mkdir -p "$WORKTREE_ROOT/.ade/cache"
node -e 'const s=require("net").createServer();s.listen(0,()=>{console.log(s.address().port);s.close()})' > "$WORKTREE_ROOT/.ade/cache/ade-web-vite.port"
```

### 3. Seed the database snapshot

Export real data from the project database (`.ade/ade.db`) into the browser mock:

```bash
cd "$WORKTREE_ROOT/apps/desktop" && node ./scripts/export-browser-mock-ade-snapshot.mjs
```

This reads `.ade/ade.db` from the primary project root (auto-detected even from worktrees)
and writes the git-ignored `src/renderer/browser-mock-ade-snapshot.generated.json`.

If this fails with "No database", the user has not opened the project in DAEX desktop yet.
The renderer still works with built-in demo data.

For a screenshot that people outside the team see, use made-up data instead:
run `node ./scripts/demo/build-demo-snapshot.mjs` here, and skip this export.

### 4. Start Vite and keep its PID

Start Vite itself (not `npm run dev:vite`: that script fixes port 5173, and its
pre-hook replaces a demo snapshot with real data):

```bash
cd "$WORKTREE_ROOT/apps/desktop"
PORT="$(cat "$WORKTREE_ROOT/.ade/cache/ade-web-vite.port")"
node node_modules/vite/bin/vite.js --port "$PORT" --strictPort > "$WORKTREE_ROOT/.ade/cache/ade-web-vite.log" 2>&1 &
echo $! > "$WORKTREE_ROOT/.ade/cache/ade-web-vite.pid"
```

Wait for `ready` in the log, then open `http://localhost:<port>/work` (the port
is in `.ade/cache/ade-web-vite.port`). Mock
switches go in the URL (for example `?mockCloud=free`; see `browserMockCloud.ts`,
`browserMockProjectFlows.ts` for project copies, Publish to GitHub and
account projects, `browserMockOpenCodeSignIn.ts` and
`browserMockAntigravitySignIn.ts` for sign-ins, and `browserMockConnectCard.ts`
for the connect card). `mockCard=<kind>` raises a chat card
(`browserMockCards.ts`). `mockTheme` and `mockScene` (a bundled picture, or
`plain`) apply from the second load.

To open straight on one chat, add its id: `/work?sessionId=<id>`. Take the id from
the snapshot of step 3 (its `sessions`). Without a snapshot, the built-in fallback
data has `mock-session-claude-1` and `mock-session-codex-1`. An id the data does
not have opens the plain Work tab.

### 5. Open in the DAEX browser and capture proof

Pass `--keep-rendering` when you open the tab in the background: an idle hidden tab
stops drawing after a few seconds, and the app can stay stuck on the
`"Starting DAEX..."` splash. Then switch to the tab and show the panel BEFORE
verifying content or capturing proof:

```bash
daex browser open "http://localhost:<port>/work?sessionId=<id>" --new-tab --background --no-panel --keep-rendering --text   # prints the tab id
daex browser wait --tab <tab-id> --load-state network-idle --text
daex browser switch --tab <tab-id> --text
daex browser panel --text
daex browser wait --tab <tab-id> --text-match "Work" --text                                                 # confirm hydrated UI, not "Starting DAEX"
```

Verify the rendered UI with `daex browser text --tab <tab-id> --text` (or
`snapshot`). To file a screenshot for the user, use **`daex browser proof`**
(not `browser screenshot`, which is scratch-only, and never `daex browser eval`
or raw Playwright/Puppeteer):

```bash
daex browser proof --tab <tab-id> --caption "Work UI rendered" --text   # prints cite: line to paste in reply
```

On Windows PowerShell 5.1, start Vite detached from the worktree root with hidden window + redirected logs and write a BOM-free PID file:

```powershell
$WORKTREE_ROOT = (Get-Location).Path
$port = (Get-Content "$WORKTREE_ROOT/.ade/cache/ade-web-vite.port").Trim()
$p = Start-Process node -WorkingDirectory "$WORKTREE_ROOT/apps/desktop" -ArgumentList 'node_modules/vite/bin/vite.js','--port',$port,'--strictPort' -WindowStyle Hidden -RedirectStandardOutput "$WORKTREE_ROOT/.ade/cache/ade-web-vite.log" -RedirectStandardError "$WORKTREE_ROOT/.ade/cache/ade-web-vite.err.log" -PassThru
[IO.File]::WriteAllText("$WORKTREE_ROOT/.ade/cache/ade-web-vite.pid", "$($p.Id)")
# Stop later: Stop-Process -Id ([int](Get-Content "$WORKTREE_ROOT/.ade/cache/ade-web-vite.pid"))
```

## Important constraints

- **Mock-only.** Never run `dev:vite:live`, `dev:browser-bridge`, or `ensureRuntime`.
  They can detect a version mismatch and restart the user's DAEX Beta or dev runtime.
- **Never start or manage the DAEX socket directly** (`/tmp/ade-runtime-dev.sock`,
  `~/.ade-beta/sock/ade.sock`, etc.).
- **Never kill by port.** `lsof -ti :<port> | xargs kill` kills other lanes' servers.
  Kill only the PID in `.ade/cache/ade-web-vite.pid`, the process that this session started.
- **Always run from the worktree.** All `cd` commands, file reads, and file edits must
  target paths under `$WORKTREE_ROOT`, never the main project checkout. When `grep` or
  `find` returns absolute paths rooted at the main checkout, translate them to the
  worktree before editing.

## Cleanup

When done, stop only the server that you started:

```bash
kill "$(cat "$WORKTREE_ROOT/.ade/cache/ade-web-vite.pid")"
rm -f "$WORKTREE_ROOT"/.ade/cache/ade-web-vite.{pid,port,log}
```

If you used the demo snapshot, delete `src/renderer/browser-mock-ade-snapshot.generated.json`.

## Troubleshooting

| Problem | Fix |
|---------|-----|
| `Port <n> is already in use` | Another process took the port. Pick a new free port (step 2) and start again. Do not kill the other process. |
| `No database at ...` | Run `export-browser-mock-ade-snapshot.mjs` with `ADE_PROJECT_ROOT=/path/to/ADE` pointing at the main checkout |
| `ERR_CONNECTION_REFUSED` in DAEX browser | Vite stopped. Read the log, then start it again (step 4) |
| Mock data instead of real data | Re-run the export script, then restart Vite or hard-refresh the browser |
| `proxy error: /health ECONNREFUSED 127.0.0.1:18765` | Expected. That is the browser bridge port, which the mock-only preview does not use. Ignore it. |
