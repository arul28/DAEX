---
name: colab
description: >-
  Offload heavy compute, GPU/TPU workloads, builds, scripts, or throwaway Linux jobs
  to Google Colab via google-colab-cli (`colab`). Opt-in only: activate when the user
  asks to use Colab or offload work to Colab, or offer it once when a task clearly needs
  a GPU or is bottlenecked locally. Always verify `colab` is installed and authenticated
  on this machine first.
metadata:
  author: DAEX
  version: 0.1.0
---

# colab — Offload Work to Google Colab

Provision ephemeral Linux CPU/GPU/TPU VMs via `google-colab-cli` (`colab`), sync code or run scripts, pull results back, and tear runtimes down cleanly.

## Activation & Opt-In Policy

- **Use** when the user asks to run, test, train, build, or offload work on Google Colab.
- **Offer (do not auto-start)** when a task clearly needs a GPU/TPU or is choking local CPU/RAM: run the read-only preflight check below first, and ask once before allocating a billable VM.
- **Never** silently spin up VMs unprompted, and **never** use Colab when the task requires Docker, `systemd`, macOS/Xcode, or persistent disk across idle timeouts.

## 1. Preflight Check (Mandatory, ~2s, Zero Cost)

Always verify that `colab` is both installed and authenticated on this host **before** promising or starting Colab work. Redirect stdin from `/dev/null` and bound the command with a timeout so an unauthenticated CLI fails immediately instead of hanging at the OAuth code prompt.

**macOS / Linux:**

```bash
export PATH="$HOME/.local/bin:$PATH"
command -v colab && perl -e 'alarm 10; exec @ARGV' -- colab whoami </dev/null
```

**Windows (via WSL2):**
`google-colab-cli` supports Linux and macOS only. On Windows, run it through WSL2's login shell (which loads `~/.local/bin` via `~/.profile` — avoid passing double quotes or unquoted `$PATH` from PowerShell into `wsl`, as Windows `PATH` contains `Program Files (x86)`):

```powershell
wsl -- bash -lc 'command -v colab && timeout 10 colab whoami </dev/null'
```

If `colab` is missing or `colab whoami` fails / prompts:
- Stop cleanly and report that Google Colab CLI is not installed or signed in on this machine.
- Offer the 2-step setup if the user wants to enable it:
  1. `uv tool install google-colab-cli` (on headless Linux/WSL without an OS keyring, add `--with keyrings.alt` and configure `PlaintextKeyring`, or use `gcloud auth application-default login` with `--auth=adc`).
  2. Run `colab usage` once interactively to complete Google OAuth sign-in.
- If the host authenticates with ADC instead of OAuth2, pass the global `--auth=adc` flag **before** every subcommand (`colab --auth=adc whoami`, `colab --auth=adc new ...`, `colab --auth=adc stop ...`).

## 2. Picking the Right Runtime

Check active sessions and balance first so you don't collide with other agents on the same account:

```bash
colab sessions
colab usage
```

| Workload | Flags | Typical Specs | Notes |
| --- | --- | --- | --- |
| Heavy builds, tests, parallel scripts, large RAM | `--high-mem` (CPU) | 8 vCPU, ~50 GB RAM, ~226 GB disk, 25 GB `/dev/shm` | ~5s boot, very cheap (~0.26 CU/hr). Default choice for non-GPU offload. |
| GPU inference, Whisper, embeddings, PyTorch | `--gpu T4` (add `--high-mem` if RAM needed) | Tesla T4 (15 GB VRAM), CUDA PyTorch pre-installed | ~3s boot, ~5× higher burn (~1.32 CU/hr). Standard T4 has only **2 vCPU / 12 GB RAM** — don't use for CPU/build jobs. |
| Heavy GPU / TPU | `--gpu L4\|A100\|H100\|G4` or `--tpu v5e1\|v6e1` | Larger accelerators | Availability varies by tier & capacity; see timeout rule below. |

**Allocation gotchas:**
- **Wrap high-tier GPU allocations (`L4`/`A100`/`H100`) in a ~45s timeout.** When capacity is tight, `colab new` can retry `HTTP 503` for 3+ minutes. If it times out or returns 503/400, fall back to `--gpu T4` or `--high-mem` CPU:
  ```bash
  perl -e 'alarm 45; exec @ARGV' -- colab new -s "$SESS" --gpu A100 || colab new -s "$SESS" --gpu T4
  ```
- **Unrecognized `--gpu` values silently fall back to `A100`** — only pass `T4`, `L4`, `G4`, `A100`, or `H100`.
- **Account concurrency limits:** Accounts typically cap concurrent High-RAM CPU runtimes (e.g. 2 at once), though a GPU runtime can often run alongside them. Check `colab sessions` before creating another.

## 3. Environment & Hard Limits

- **User & cwd:** `root` (`uid=0`) in `/content` (`apt-get -y` works without `sudo`). High limits (`ulimit -n` ~1M, inotify ~400k).
- **Pre-installed (on both `colab ssh` and `colab exec` PATH):** `node`, `npm`, `python3`, `uv`, `pip`, `git`, `gh`, `rg`, `tmux`, `rsync`, `tar`, `curl`, `wget`, `gcc`, `g++`, `make`, `cmake`, `java`, `ffmpeg`, `gcloud`, `torch` (CUDA on GPU).
- **Not pre-installed (installable on demand):** `pnpm`, `yarn`, `bun`, `cargo`/`rustc`, `go`, `chromium`/`playwright`.
- **Hard container limits:**
  - **No `docker`, `podman`, or `systemd`.**
  - **`unshare -Ur` is blocked (`Operation not permitted`)** — no rootless containers/bubblewrap, and headless Chromium/Playwright requires `--no-sandbox`.
  - **Ephemeral disk:** Everything in `/content` disappears on `colab stop` or idle timeout. Always pull outputs back or push a git branch before stopping.

## 4. Workflows & Recipes

### A. One-Shot Python Job (`colab run`)

Best for self-contained Python scripts — provisions a fresh VM, forwards `sys.argv`, propagates exact exit codes, separates `[colab]` status to stderr from script output on stdout, and tears down automatically even on failure:

```bash
colab run --high-mem script.py arg1 arg2 > output.txt
colab run --gpu T4 infer.py --input data.json
```

### B. Managed Session Lifecycle (Always Name & Auto-Clean)

Always pass a unique `-s <name>` and register cleanup so an error never leaks a billable VM:

```bash
SESS="job-$(date +%H%M%S)-$(python3 -c 'import secrets; print(secrets.token_hex(3))')"
trap 'colab stop -s "$SESS" || echo "WARN: failed to stop Colab session $SESS — verify with: colab sessions" >&2' EXIT
colab new -s "$SESS" --high-mem
```

### C. Running Commands & Bypassing the 1-SSH Limit (`HTTP 429`)

For single sequential commands:

```bash
colab ssh -s "$SESS" -- 'cd /content && node -v'
```

**Quirk — Only ONE concurrent SSH WebSocket is allowed per Colab runtime.** A second simultaneous `colab ssh` fails immediately with `HTTP 429`.

When you need parallel commands, `rsync`, or port forwarding alongside shell work, open **one OpenSSH `ControlMaster` socket** over `colab ssh --proxy-mode` and multiplex everything through it:

```bash
CTL="/tmp/colab-${SESS}.sock"
SSH_OPTS=(-i ~/.ssh/id_ed25519 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR)

ssh "${SSH_OPTS[@]}" -o "ProxyCommand=colab ssh --proxy-mode -s $SESS" -M -S "$CTL" -f -N root@colab

# Run multiple commands, rsync, or port-forwards concurrently over the single socket:
ssh -S "$CTL" root@colab 'echo task-1' &
ssh -S "$CTL" root@colab 'echo task-2' &
wait

# Keep the ControlMaster open across the file-sync (Section D) and tmux/port-forward
# (Section E) commands below. Close it only after all dependent steps finish
# (re-run the `ssh ... -M -S "$CTL" -f -N root@colab` command above if it closed early):
ssh -S "$CTL" -O exit root@colab 2>/dev/null || true
```

- If a crashed SSH client leaves the single slot stuck (`HTTP 429`), reclaim it with `colab ssh --force -s "$SESS" -- true`.
- `colab exec -s "$SESS"` uses the separate Jupyter WebSocket (works concurrently with SSH, and persists Python variables/imports across calls until `colab restart-kernel` or `colab stop`).

### D. Syncing Files & Directories (macOS-Safe, Secret-Safe)

`colab upload` and `colab download` handle **single files only** (prefer absolute `/content/...` remote paths). For directories/repos, **never upload `.env*`, `*.key`, `*.pem`, `*.p8`, or `.ade/` / `.daex/` local state** (matched case-insensitively for macOS APFS).

When a `ControlMaster` socket (`$CTL`) is already open, route transfers through `-S "$CTL"` instead of opening a second `ProxyCommand` (which hits `HTTP 429`). For incremental non-git syncs with `rsync`, use `-rlz` (not `-az`, which stamps macOS `501:staff` ownership) with `-e "ssh -S $CTL"` and explicit secret excludes (avoid `--from0`, which stock macOS `openrsync` lacks).

```bash
# 1. Sync current working tree (includes uncommitted edits, honors .gitignore AND !exceptions
#    such as tracked lockfiles, rejects submodule/nested-repo dirs, filters out .env*/keys/.p8/
#    .ade/.daex case-insensitively before archiving, and works on stock macOS bsdtar + GNU tar):
(
  set -o pipefail
  git ls-files -z --cached --others --exclude-standard \
    | python3 -c '
import os, sys
BLOCKED_DIRS = {".git", ".ade", ".daex"}
BLOCKED_EXTS = (".key", ".pem", ".p8")
def blocked(p):
    parts = [part.lower() for part in p.split("/")]
    base = parts[-1]
    return any(part in BLOCKED_DIRS for part in parts) or base.startswith(".env") or base.endswith(BLOCKED_EXTS)
for raw in sys.stdin.buffer.read().split(b"\0"):
    if not raw:
        continue
    p = raw.decode("utf-8", "surrogateescape")
    if os.path.lexists(p) and (os.path.islink(p) or not os.path.isdir(p)) and not blocked(p):
        sys.stdout.buffer.write(raw + b"\0")
' \
    | COPYFILE_DISABLE=1 tar --no-recursion --null -T - -cf - \
    | ssh -S "$CTL" root@colab 'd=$(mktemp -d /content/work.XXXXXX); if tar -C "$d" -xf -; then rm -rf /content/work && mv "$d" /content/work; else rm -rf "$d"; exit 1; fi'
)

# 2. Committed snapshot only (`HEAD` — does NOT include uncommitted local edits;
#    excludes .env*, *.key, *.pem, *.p8, .ade, and .daex case-insensitively at any depth):
(
  set -o pipefail
  git archive --format=tar HEAD -- . \
      ':(glob,icase,exclude)**/.env*' ':(glob,icase,exclude)**/*.key' \
      ':(glob,icase,exclude)**/*.pem' ':(glob,icase,exclude)**/*.p8' \
      ':(glob,icase,exclude)**/.ade' ':(glob,icase,exclude)**/.ade/**' \
      ':(glob,icase,exclude)**/.daex' ':(glob,icase,exclude)**/.daex/**' \
    | ssh -S "$CTL" root@colab 'd=$(mktemp -d /content/work.XXXXXX); if tar -C "$d" -xf -; then rm -rf /content/work && mv "$d" /content/work; else rm -rf "$d"; exit 1; fi'
)

# 3. Non-git directory upload from macOS/Linux (case-insensitive secret filter + COPYFILE_DISABLE=1;
#    use `ssh -S "$CTL" root@colab` if a ControlMaster is active, or `colab ssh` if idle):
(
  set -o pipefail
  python3 -c '
import os, sys
root = sys.argv[1]
if not os.path.isdir(root):
    sys.exit(f"missing directory: {root}")
BLOCKED_DIRS = {".git", "node_modules", ".ade", ".daex"}
BLOCKED_EXTS = (".key", ".pem", ".p8")
def blocked_name(name):
    low = name.lower()
    return low in BLOCKED_DIRS or low.startswith(".env") or low.endswith(BLOCKED_EXTS)
for cur, dirs, files in os.walk(root):
    keep = []
    for d in dirs:
        if blocked_name(d):
            continue
        full = os.path.join(cur, d)
        if os.path.islink(full):
            sys.stdout.buffer.write(os.fsencode(os.path.relpath(full, root)) + b"\0")
        else:
            keep.append(d)
    dirs[:] = keep
    for name in files:
        if blocked_name(name):
            continue
        rel = os.path.relpath(os.path.join(cur, name), root)
        sys.stdout.buffer.write(os.fsencode(rel) + b"\0")
' ./my-dir \
    | COPYFILE_DISABLE=1 tar --no-recursion --null -C ./my-dir -T - -cf - \
    | ssh -S "$CTL" root@colab 'd=$(mktemp -d /content/work.XXXXXX); if tar -C "$d" -xf -; then rm -rf /content/work && mv "$d" /content/work; else rm -rf "$d"; exit 1; fi'
)

# 4. Pull artifacts back (always create the local directory first so extraction never fails):
mkdir -p ./local-out
(
  set -o pipefail
  ssh -S "$CTL" root@colab 'tar -C /content/out -cf - .' | tar -C ./local-out -xf -
)
```

### E. Long Background Jobs & Local Port Forwarding

- **Survive SSH disconnects with `tmux`** (reuse `-S "$CTL"` when a `ControlMaster` is active, or use `colab ssh -s "$SESS" --` when idle):
  ```bash
  ssh -S "$CTL" root@colab 'tmux new-session -d -s run "bash /content/work/run.sh > /content/run.log 2>&1"'
  ssh -S "$CTL" root@colab 'tmux ls; tail -n 40 /content/run.log'
  ```
- **Forward a remote port to localhost (over the existing `ControlMaster` socket):**
  ```bash
  ssh -S "$CTL" -O forward -L 18000:127.0.0.1:8000 root@colab
  # Cancel just the forward later (or close the whole master with -O exit):
  ssh -S "$CTL" -O cancel -L 18000:127.0.0.1:8000 root@colab
  ```
  (If no `ControlMaster` is running, a standalone `ssh "${SSH_OPTS[@]}" -o "ProxyCommand=colab ssh --proxy-mode -s $SESS" -f -N -L 18000:127.0.0.1:8000 root@colab` occupies the runtime's single SSH slot until killed.)

## 5. Strict Rules (Never Do These)

- **Never pass `--public-api`** — fails with `403 Forbidden` under standard OAuth2; use the default tunnel API.
- **Never run `colab stop --all`** — other agents or chats on the same Google account may own active sessions. Only stop your own `-s <name>`.
- **Never run interactive TTY commands from an agent:** bare `colab ssh` (without `-- CMD`), `colab repl` (without piped stdin), `colab auth`, or `colab drivemount` will hang.
- **Never confuse `colab auth` with CLI auth** — `colab auth` injects VM-side GCP credentials into a running kernel; it does not sign in the local CLI.
- **Never leave secrets in a shared session or forget teardown** — always stop your session when finished and verify with `colab sessions`.
- **Parallel agent isolation:** Always use unique `-s <name>` values; if two agents need isolated local session metadata, pass global `--config <scratch-path.json>`.
