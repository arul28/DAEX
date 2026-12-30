/**
 * The shell commands ADE runs on an ADE Cloud computer for a move and around
 * it: hand its home folder over, take one in, pause and unpause its ADE, stop
 * its running turns, and read whether its agent works. One copy, imported by
 * the server's move (`moves.ts`) and by the ADE apps' own steps (the
 * desktop's `cloudMachineCopy.ts`, `cloudLaneLife.ts` and `cloudSleep.ts`).
 *
 * Plain functions with no imports, so the Worker, Node and the browser can
 * all load it. Nothing here is a secret but a signed URL handed to
 * `receiveHomeCommand` and a copy's join code handed to
 * `handCopyJoinCommand`, which never reach a log.
 */

/** The port the old computer serves its home folder on, once, behind a short-lived signed URL. */
export const MOVE_SERVE_PORT = 7338;
/** Moving a home folder: a 730 MB lane copied in 33 s; this bounds a very large one. */
export const MOVE_TRANSFER_TIMEOUT_MS = 40 * 60_000;
/** A move's hold on sleep (`cloudHoldCommand`); it expires by itself if the move stops mid-way. */
export const MOVE_HOLD_MS = 45 * 60_000;
/**
 * The most agent history a move carries from ADE's own provider homes. Past
 * it, the oldest conversations stay behind, and those chats go on from ADE's
 * transcript (as every chat did before).
 */
export const MOVE_AGENT_HISTORY_MAX_BYTES = 1024 * 1024 * 1024;

/** The account metadata key a computer carries once it joined: its ADE machine key. */
export const CLOUD_MACHINE_KEY_METADATA = "ade_machine_key";
/**
 * The machine keys of the computers a move replaced, oldest first, joined by
 * commas. A lane's delete takes their saved chats too. A copy does not carry
 * it: a copy's lane has its own chats.
 */
export const CLOUD_FORMER_MACHINE_KEYS_METADATA = "ade_former_machine_keys";
/** A move keeps at most this many former keys, so the value stays short. */
const FORMER_MACHINE_KEYS_KEPT = 16;

/** The former machine keys a computer's metadata lists (`CLOUD_FORMER_MACHINE_KEYS_METADATA`). */
export function formerMachineKeysOf(metadata: Record<string, string> | null | undefined): string[] {
  return (metadata?.[CLOUD_FORMER_MACHINE_KEYS_METADATA] ?? "").split(",").map((key) => key.trim()).filter(Boolean);
}

/** The value a move writes on the new computer: the old one's former keys, then its own key. */
export function formerMachineKeysAfterMove(source: Record<string, string>, sourceKey: string | null): string {
  const keys = formerMachineKeysOf(source);
  if (sourceKey) keys.push(sourceKey);
  return keys.slice(-FORMER_MACHINE_KEYS_KEPT).join(",");
}

/** UTF-8 text as base64, the same in the Worker, Node and a browser. */
function base64Of(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

/* ---- Sleep holds ---- */

/** Shell: keeps the computer awake for `reason` (`holdCloudBusy` in cloudKeepAwake.ts); expires by itself. */
export function cloudHoldCommand(reason: "move" | "copy", ttlMs: number): string {
  return `d="$ADE_HOME/cloud/holds"; mkdir -p "$d"; printf '{"reason":"${reason}","until":%s}' "$(( $(date +%s%3N) + ${Math.round(ttlMs)} ))" > "$d/${reason}.json"`;
}

export function cloudReleaseHoldCommand(reason: "move" | "copy"): string {
  return `rm -f "$ADE_HOME/cloud/holds/${reason}.json"`;
}

/* ---- Its DAEX sign-in ---- */

/** Whether its brain is signed in. Only a running brain answers. */
export const SIGN_IN_STATUS_COMMAND = 'export PATH="$ADE_HOME/bin:$PATH"; cd "$HOME" && ade auth status --json 2>/dev/null';

/** Signs out the account that is signed in, when one is. Never fails the command it is part of. */
const SIGN_OUT_OTHER_ACCOUNT_COMMAND = `if (${SIGN_IN_STATUS_COMMAND}) | grep -Eq '"signedIn": *true'; then (export PATH="$ADE_HOME/bin:$PATH"; cd "$HOME" && ade logout >/dev/null 2>&1) || true; fi`;

/**
 * `SIGN_IN_STATUS_COMMAND`'s output read; the sign-in of another account than `ownerId`, the computer's, is not its
 * own. Null when no brain answered, one that didn't say whose sign-in it has, or one that can't read its saved sign-in
 * (`unreadable`). That can pass by itself with the sign-in still good, so it never asks for a new one. When it
 * stays, DAEX there sets the file aside as it saves any other key, and reads as signed out from then on.
 */
export function readSignInAnswer(stdout: string, ownerId: string): "signed_in" | "signed_out" | null {
  try {
    const status = JSON.parse(stdout.trim()) as { signedIn?: unknown; userId?: unknown; sessionState?: unknown } | null;
    if (typeof status?.signedIn !== "boolean") return null;
    if (status.signedIn) return typeof status.userId !== "string" ? null : status.userId === ownerId ? "signed_in" : "signed_out";
    return status.sessionState === "unreadable" ? null : "signed_out";
  } catch {
    return null;
  }
}

/* ---- The agent's work and the chats' saved copy ---- */

/** The computer's own note of what keeps it busy (`cloudKeepAwake.ts`). */
export const KEEP_AWAKE_STATE_COMMAND = 'cat "$ADE_HOME/cloud/keep-awake.json" 2>/dev/null';
/** Busy reasons that are not the agent's work: a person watching a tool, a timer due soon, a live cloud iPhone (a person's taps reach the phone, not the brain). */
const NOT_AGENT_WORK = new Set(["in_use", "schedule", "cloud_phone"]);

/** `KEEP_AWAKE_STATE_COMMAND`'s output read: idle, busy, or unknown when it can't be read. */
export function agentWorkOf(stdout: string): "idle" | "busy" | "unknown" {
  try {
    const state = JSON.parse(stdout.trim()) as { busy?: unknown; reasons?: unknown };
    const reasons = Array.isArray(state.reasons) ? state.reasons.filter((reason): reason is string => typeof reason === "string") : [];
    return state.busy !== true || reasons.every((reason) => NOT_AGENT_WORK.has(reason)) ? "idle" : "busy";
  } catch {
    return "unknown";
  }
}

/**
 * Whether only a chat's timer keeps the computer awake: no agent, command,
 * setup or person, and no question open to its person (older versions of DAEX
 * don't write that one).
 */
export function onlyTimerKeepsAwake(stdout: string): boolean {
  try {
    const state = JSON.parse(stdout.trim()) as { busy?: unknown; reasons?: unknown; waitingOnPerson?: unknown };
    return state.busy === true && Array.isArray(state.reasons) && state.reasons.length > 0
      && state.reasons.every((reason) => reason === "schedule") && state.waitingOnPerson !== true;
  } catch {
    return false;
  }
}

/** A job id as a shell word: ids are ADE's own UUIDs; anything else is dropped to letters, digits, `-` and `_`. */
export const shellJobId = (jobId: string): string => jobId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80) || "job";

/**
 * Interrupts running turns and agent CLIs and writes the saved chat copy
 * (`ade cloud prepare-stop`). A disk-only grow keeps the turns instead: the
 * computer notes the restart as a disk grow, so they continue after it. An
 * ADE there that predates `--disk-grow` stops them, as before.
 */
export const prepareStopCommand = (diskGrow: { gb: number; jobId: string } | null): string => [
  'export PATH="$ADE_HOME/bin:$PATH"',
  diskGrow
    ? `ade cloud prepare-stop --timeout 40 --disk-grow ${Math.ceil(diskGrow.gb)} --grow-id ${shellJobId(diskGrow.jobId)} || ade cloud prepare-stop --timeout 40`
    : "ade cloud prepare-stop --timeout 40",
].join("\n");

/* ---- A move: the old computer's side ---- */

const moveSaveFile = (jobId: string, kind: "started" | "exit" | "log") => `/tmp/ade-move-save-${shellJobId(jobId)}.${kind}`;

/** The old computer's mark while a move holds it, under `$ADE_HOME/cloud` (the CLI's `cloudMovingOut` reads it). */
export const CLOUD_MOVING_MARK_FILE = "moving.json";
/**
 * The new computer's mark from the moment a move's Scouts are unpacked there
 * until their homes name it (the CLI's `cloudScoutsArriving` reads it, and its
 * handoff takes it away): their texting state is not an old stay's.
 */
export const CLOUD_SCOUTS_ARRIVING_FILE = "scouts-arriving";
/** Shell: leaves that mark. On the old computer when an undo has to bring its Scouts back, so what it kept of them outlasts the wait. */
export const SCOUTS_ARRIVING_COMMAND = `mkdir -p "$ADE_HOME/cloud" && touch "$ADE_HOME/cloud/${CLOUD_SCOUTS_ARRIVING_FILE}"`;

/**
 * What the new computer still has to take over (`ScoutAdoption`, as JSON), in
 * `$ADE_HOME/cloud`, once the old one is gone: nothing can be undone then, and
 * the server stops asking after an hour. DAEX there goes on by itself until it
 * is done, and removes the file (`cloudScoutHandoff.ts`).
 */
export const CLOUD_SCOUTS_TO_TAKE_FILE = "scouts-to-take.json";
/** The computer's copy of the account's settings, in `$ADE_HOME`, with what it still has to send (the CLI's `accountSettingsStore.ts`). */
const ACCOUNT_SETTINGS_CACHE_FILE = "account-settings.json";

/**
 * Shell: marks the old computer as moving, from the making of the new one:
 * its ADE refuses a chat send from another device (`computer_moving`), which
 * then goes to the account's queue the move holds. Written with the move's
 * hold, and expires by itself as the hold does. `$ADE_HOME` stays out of the
 * home folder's copy, so the new computer never has it.
 */
export function moveOutMarkCommand(ttlMs: number): string {
  return `d="$ADE_HOME/cloud"; mkdir -p "$d"; printf '{"until":%s}' "$(( $(date +%s%3N) + ${Math.round(ttlMs)} ))" > "$d/${CLOUD_MOVING_MARK_FILE}"`;
}

/** Shell: the old computer takes chat sends again (a move that stopped, or one that kept it). */
export const MOVE_OUT_CLEAR_COMMAND = `rm -f "$ADE_HOME/cloud/${CLOUD_MOVING_MARK_FILE}"`;

/**
 * A move's save (`prepareStopCommand`), in the background: the move starts it
 * while it makes the new computer, so the two run at once instead of one
 * after the other, and reads its end with `moveSaveStateCommand`. Once per
 * move (the marker is named for it): a second run, a step tried again after
 * its answer was lost, finds the marker and starts nothing. Prints `started`
 * either way.
 */
export function startMoveSaveCommand(jobId: string): string {
  const started = moveSaveFile(jobId, "started");
  const exit = moveSaveFile(jobId, "exit");
  return [
    `if [ -e ${started} ]; then echo started; else touch ${started}`,
    `rm -f ${exit}`,
    `nohup sh -c 'export PATH="$ADE_HOME/bin:$PATH"; ade cloud prepare-stop --timeout 40; echo $? > ${exit}' > ${moveSaveFile(jobId, "log")} 2>&1 < /dev/null &`,
    "echo started",
    "fi",
  ].join("\n");
}

/**
 * The move's save for a poll, in `moveCopyStateOf`'s words: its exit code once
 * it ended, nothing while it runs, `not_started` when none was started here
 * (the computer restarted since, which empties /tmp).
 */
export function moveSaveStateCommand(jobId: string): string {
  return `cat ${moveSaveFile(jobId, "exit")} 2>/dev/null || { [ -e ${moveSaveFile(jobId, "started")} ] || echo not_started; }`;
}

/** The projects ADE knows on the computer, as JSON (`readProjectRoots`). Needs its ADE running. */
export const PROJECTS_LIST_COMMAND = 'cd "$HOME" && ade projects list --json 2>/dev/null';

/** The project folders in `PROJECTS_LIST_COMMAND`'s output, under the home folder only. */
export function readProjectRoots(stdout: string): string[] {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    const list = Array.isArray(parsed) ? parsed : (parsed as { projects?: unknown })?.projects;
    if (!Array.isArray(list)) return [];
    return list
      .map((entry) => (entry && typeof entry === "object" ? (entry as { rootPath?: unknown }).rootPath : null))
      .filter((root): root is string => typeof root === "string" && root.startsWith("/home/node/"));
  } catch {
    return [];
  }
}

/**
 * What of the home folder a move leaves behind whole: ADE's own data, Docker's
 * (images, containers, volumes), Playwright's browsers and the disk's own
 * `lost+found`, which only root reads.
 */
const MOVE_LEFT_BEHIND = [".ade", ".daex", ".docker-data", ".cache/ms-playwright", "lost+found"] as const;

/** What the serve writes once it sent everything (`MOVE_SERVED_COMMAND`), on the old computer. */
const MOVE_SERVED_FILE = "/tmp/ade-move-served.json";
/** How many files and folders the new computer unpacked, once its pull ended. */
const MOVE_RECEIVED_FILE = "/tmp/ade-move.entries";

/** The agent conversations a move takes along (Python, for a script with `glob`, `os` and `HOME`): what the serve packs, and what the fit check counts. */
const MOVE_HISTORY_PY = `
HISTORY_MAX_BYTES = ${MOVE_AGENT_HISTORY_MAX_BYTES}

def real_dir(path):
    return os.path.isdir(path) and not os.path.islink(path)

def real_file(path):
    return os.path.isfile(path) and not os.path.islink(path)

def tree(root):
    """Every folder and file under root (root too), with the bytes of the files."""
    entries, size = [root], 0
    for dirpath, dirs, files in os.walk(root):
        dirs[:] = [name for name in dirs if real_dir(os.path.join(dirpath, name))]
        entries.extend(os.path.join(dirpath, name) for name in dirs)
        for name in files:
            path = os.path.join(dirpath, name)
            if real_file(path):
                entries.append(path)
                size += os.path.getsize(path)
    return entries, size

def conversations():
    """Each agent conversation in ADE's provider homes (and managed OpenCode store): (time, bytes, home, paths)."""
    found = []
    for ade_dir in (".ade", ".daex"):
        root = os.path.join(HOME, ade_dir, "provider-homes")
        homes = glob.glob(os.path.join(root, "*", "*")) + glob.glob(os.path.join(root, "credential", "*", "*"))
        for home in homes:
            if not real_dir(home):
                continue
            # Codex has no Claude projects or agent session-state trees.
            codex = os.path.basename(os.path.dirname(home)) == "codex"
            if not codex:
                for transcript in glob.glob(os.path.join(home, "projects", "*", "*.jsonl")):
                    if not real_file(transcript):
                        continue
                    paths, size = [transcript], os.path.getsize(transcript)
                    beside = transcript[:-len(".jsonl")]
                    if real_dir(beside):
                        more, more_size = tree(beside)
                        paths += more
                        size += more_size
                    found.append((os.path.getmtime(transcript), size, home, paths))
                for transcript in glob.glob(os.path.join(home, "projects", "*", "chats", "*.jsonl")):
                    if real_file(transcript):
                        found.append((os.path.getmtime(transcript), os.path.getsize(transcript), home, [transcript]))
            folders = ("sessions", "archived_sessions")
            if not codex:
                folders += (os.path.join(".factory", "sessions"),)
            for folder in folders:
                folder_root = os.path.join(home, folder)
                if not real_dir(folder_root):
                    continue
                for dirpath, dirs, files in os.walk(folder_root):
                    dirs[:] = [name for name in dirs if real_dir(os.path.join(dirpath, name))]
                    for name in files:
                        path = os.path.join(dirpath, name)
                        if (name.endswith(".jsonl") or name.endswith(".jsonl.zst") or name == "state.json") and real_file(path):
                            found.append((os.path.getmtime(path), os.path.getsize(path), home, [path]))
            for index_name in ("session_index.jsonl", "workspaces.json"):
                index_path = os.path.join(home, index_name)
                if real_file(index_path):
                    found.append((os.path.getmtime(index_path), os.path.getsize(index_path), home, [index_path]))
            if codex:
                continue
            for state_entry in glob.glob(os.path.join(home, "session-state", "*")):
                if real_dir(state_entry):
                    paths, size = tree(state_entry)
                    found.append((os.path.getmtime(state_entry), size, home, paths))
                elif state_entry.endswith(".jsonl") and real_file(state_entry):
                    found.append((os.path.getmtime(state_entry), os.path.getsize(state_entry), home, [state_entry]))
        opencode_root = os.path.join(HOME, ade_dir, "opencode-runtime", "xdg-v1", "data", "opencode")
        opencode_db = os.path.join(opencode_root, "opencode.db")
        if real_file(opencode_db):
            paths, size = [opencode_db], os.path.getsize(opencode_db)
            mtime = os.path.getmtime(opencode_db)
            wal_path = opencode_db + "-wal"
            if real_file(wal_path):
                paths.append(wal_path)
                size += os.path.getsize(wal_path)
                mtime = max(mtime, os.path.getmtime(wal_path))
            found.append((mtime, size, opencode_root, paths))
    return found

def newest_conversations():
    """The newest conversations that fit HISTORY_MAX_BYTES together, newest first: (home, paths)."""
    kept, total = [], 0
    for _time, size, home, paths in sorted(conversations(), key=lambda item: item[0], reverse=True):
        if total + size <= HISTORY_MAX_BYTES:
            total += size
            kept.append((home, paths))
    return kept
`;

/** `scouts`: the move takes along the DAEX Scouts that live on the computer (`MOVE_SCOUTS_PY`). An app's own move never asks for it. */
export type MoveCommandOptions = { scouts?: boolean; runner?: boolean };

/**
 * Managed folder contents live outside ~/Projects. Bring the copy records and
 * pending apply journals too. The caller retains the acknowledged base. Omit
 * account data, incoming uploads, relay staging and the rebuildable index.
 */
const MOVE_RUNNER_PY = `
def runner_parts():
    for home in (".ade", ".daex"):
        root = os.path.join(HOME, home, "remote-work")
        if not real_dir(os.path.join(HOME, home)) or not real_dir(root):
            continue
        for family, key_length in (("folders", 24), ("targets", 64)):
            parent = os.path.join(root, family)
            if not real_dir(parent):
                continue
            for key in os.listdir(parent):
                item = os.path.join(parent, key)
                if len(key) != key_length or not re.fullmatch("[0-9a-f]+", key) or not real_dir(item):
                    continue
                parts = ["folder.json", "files"] if family == "folders" else ["workspace.json", "setup"]
                if real_dir(os.path.join(item, "state")):
                    parts.append("state/workspace-apply")
                for part in parts:
                    name = os.path.join(item, part)
                    if real_dir(name) or real_file(name):
                        yield "./" + os.path.relpath(name, HOME)
`;

/**
 * The Scouts' part of DAEX's own data, for a move of a computer that is home
 * to one (Python, for a script with `os`, `re`, `HOME` and `real_dir`): what
 * the serve packs, and what the fit check counts, with the same excludes.
 *
 * - `bots/`, whole: the Scouts' database (chats, transcripts, routines),
 *   their memory, notes and skills, their workspaces, and what waits (texts,
 *   asks, `texting.json`). Not the old computer's claim of its Scout
 *   (`cloud-home-*.json`), its sync identity, and DAEX's own sockets and locks.
 * - each Scout's browser and screen profile (`linux-desktop/lanes/<scout>`):
 *   its sign-ins, without what a browser makes again (caches) and the marks of
 *   the browser that ran here.
 *
 * Everything else of DAEX's own data stays behind, as in every move: the
 * computer's identity and sign-ins (`secrets/`), the move's mark and the holds
 * (`cloud/`), `brain.paused`.
 */
const MOVE_SCOUTS_PY = `
SCOUT_ID = re.compile(r"(?:cto_[a-z2-7]{20}|bot_[a-z2-7]{26})")
# Every pattern below is a whole path from the home folder, and its "*" is one name: tar's own rules match anywhere and
# across "/", which would leave behind a file of the Scout's that is only named like one of these.
WHOLE_PATH = ["--anchored", "--no-wildcards-match-slash"]
# In a browser's folder (Firefox keeps its one profile there), and in each profile of a Chromium.
BROWSER_LEFT = ("GPUPersistentCache", "GrShaderCache", "GraphiteDawnCache", "ShaderCache", "cache2", "startupCache", "SingletonLock", "SingletonSocket", "SingletonCookie")
PROFILE_LEFT = ("Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache", "Service Worker/CacheStorage")

def scout_archives():
    """(excludes, paths) of each archive, from the home folder down."""
    archives = []
    for data in ("./.ade", "./.daex"):
        bots = data + "/bots"
        if real_dir(os.path.join(HOME, bots)):
            state = bots + "/state/"
            own = [state + name + "/" for name in (".ade", ".daex")]
            left = [bots + "/cloud-home-*.json"]
            for root in own:
                left += [root + "secrets/sync-*", root + "sock", root + "*.sock", root + "*.lock"]
            archives.append((left, [bots]))
        lanes = data + "/linux-desktop/lanes"
        if real_dir(os.path.join(HOME, lanes)):
            for name in sorted(os.listdir(os.path.join(HOME, lanes))):
                if SCOUT_ID.fullmatch(name) and real_dir(os.path.join(HOME, lanes, name)):
                    browser = lanes + "/" + name + "/profiles/*/"
                    archives.append(([browser + left for left in BROWSER_LEFT] + [browser + "*/" + left for left in PROFILE_LEFT], [lanes + "/" + name]))
    return archives
`;

/**
 * Serves the home folder once, gzipped, to whoever has the signed URL; then
 * exits.
 *
 * Once everything is sent it writes what it packed (`MOVE_SERVED_FILE`): the
 * entries, each tar's worst exit code and its first errors. A tar that dies
 * between two files, or can't read some, still ends in an archive the
 * receiver unpacks with exit 0, so the mover compares both ends before the
 * old computer goes (`moveCopyProblem`).
 *
 * `~/.ade` stays behind: it holds ADE's identity and every sign-in. But a chat
 * on one of ADE's own accounts (a retired Claude account, an added account, a preset or
 * route) keeps its agent's conversation in that account's home under
 * `~/.ade/provider-homes`, and without it the agent can't resume its own
 * session on the new machine. So a second archive follows the first inside
 * the same gzip stream, with only those conversation/session files (Claude
 * `projects/<cwd slug>/<session id>.jsonl` + sibling folder, Codex
 * `rollout-*.jsonl` under `sessions`/`archived_sessions`, plus Pi/Droid/
 * Factory/Grok/Kimi/Copilot/Qwen/OpenCode session-state files). Nothing else
 * in those homes (logins, auth tokens, settings) goes.
 * The home path is the same on both machines, so the cwd in each file and in
 * Claude's folder name stays correct. The second archive is made in full
 * before the stream starts, so a failure there leaves only the first.
 * Between the two goes `~/.ade/project-data`: the settings of each project
 * that fit one computer only (`projectHome.ts`). The records of the databases
 * beside them (`project_*.json`) name files of the old computer and stay.
 * With `scouts`, the Scouts' part goes too (`MOVE_SCOUTS_PY`).
 */
export function serveHomeCommand(port: number, options: MoveCommandOptions = {}): string {
  const script = `
import glob, gzip, http.server, json, os, re, subprocess, tempfile, threading, zlib
HOME = "/home/node"
# DAEX-TRACKED-ADE: both data folder names, for good. Cloud homes are still .ade, and a project whose .ade files are committed keeps .ade.
EXCLUDE = ${JSON.stringify(MOVE_LEFT_BEHIND.map((entry) => `./${entry}`))} + ["*/.ade/secrets/sync-site-id", "*/.ade/sock", "*/.daex/secrets/sync-site-id", "*/.daex/sock"]
SERVED = "${MOVE_SERVED_FILE}"
if os.path.exists(SERVED):
    os.unlink(SERVED)

${MOVE_HISTORY_PY}${options.scouts ? MOVE_SCOUTS_PY : ""}${options.runner ? MOVE_RUNNER_PY : ""}
def pack_history():
    """A gzipped archive of the newest conversations that fit and its entries, or (None, 0)."""
    archive = None
    try:
        kept = []
        for home, paths in newest_conversations():
            # Each folder from the home down, so a new folder gets the mode it had here.
            for path in paths:
                parent = os.path.dirname(path)
                chain = []
                while len(parent) >= len(home):
                    chain.append(parent)
                    parent = os.path.dirname(parent)
                kept.extend(reversed(chain))
                kept.append(path)
        if not kept:
            return None, 0
        seen, ordered = set(), []
        for path in kept:
            if path not in seen:
                seen.add(path)
                ordered.append("./" + os.path.relpath(path, HOME))
        fd, archive = tempfile.mkstemp(prefix="ade-move-history-", suffix=".tar.gz")
        os.close(fd)
        listing = ("\\0".join(ordered) + "\\0").encode("utf-8", "surrogateescape")
        done = subprocess.run(["tar", "-C", HOME, "--no-recursion", "-czvf", archive, "--null", "-T", "-"], input=listing, stdout=subprocess.PIPE)
        # 1 is "a file changed while it was read": the archive is still whole.
        if done.returncode in (0, 1):
            return archive, done.stdout.count(b"\\n")
    except Exception:
        pass
    if archive:
        try:
            os.unlink(archive)
        except OSError:
            pass
    return None, 0

class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.split("?")[0] != "/home.tar.gz":
            self.send_response(404); self.end_headers(); return
        history, entries = pack_history()
        served = {"entries": entries, "code": 0, "errors": []}
        self.send_response(200)
        self.send_header("content-type", "application/gzip")
        self.end_headers()
        # One gzip stream around all archives, one after the other: the
        # receiver's tar reads past the end of each into the next.
        # Level 1: this single thread is the move's bottleneck. On node_modules
        # level 6 packed 23 MB/s, level 1 77 MB/s, for 29% of the size instead
        # of 25% (2026-11-25), so a 7.9 GB home copies in about a third of the time.
        packer = zlib.compressobj(1, zlib.DEFLATED, 31)
        def send(chunk):
            out = packer.compress(chunk)
            if out:
                self.wfile.write(out)
        def send_tar(exclude, paths, matching=()):
            proc = subprocess.Popen(["tar", "-C", HOME, "-cvf", "-", *matching] + ["--exclude=" + e for e in exclude] + paths, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            # tar names each entry it packed on stderr ("./..."), one a line, beside its errors ("tar: ...").
            def read_names():
                for line in proc.stderr:
                    if line.startswith(b"./"):
                        served["entries"] += 1
                    elif len(served["errors"]) < 5 and not line.rstrip().endswith((b"socket ignored", b"file changed as we read it", b"File removed before we read it")):
                        served["errors"].append(line.decode("utf-8", "replace").strip()[:200])
            names = threading.Thread(target=read_names, daemon=True)
            names.start()
            for chunk in iter(lambda: proc.stdout.read(1 << 20), b""):
                send(chunk)
            names.join()
            code = proc.wait()
            served["code"] = max(served["code"], code if code >= 0 else 128 - code)
        # Claude, Codex and Antigravity sign in per computer. Limit these globs
        # to their config roots so projects/-repo-credentials and .codex/sessions/
        # (and archived_sessions/) keep their history. The root .claude.json can
        # advertise an oauthAccount without credentials. Managed provider homes
        # go only through pack_history's explicit list.
        send_tar(EXCLUDE, ["."], [
            "--anchored", "--no-wildcards-match-slash",
            "--exclude=./.claude.json", "--exclude=./.claude/.credentials.json", "--exclude=./.claude/*credentials*", "--exclude=./.claude/*oauth*",
            "--exclude=./.gemini/antigravity-cli/antigravity-oauth-token*",
            "--exclude=./.codex/auth.json", "--exclude=./.codex/*auth*", "--exclude=./.codex/*credentials*",
            "--no-anchored", "--wildcards-match-slash",
        ])
        for data in ("./.ade/project-data", "./.daex/project-data"):
            if real_dir(os.path.join(HOME, data)):
                send_tar([data + "/project_*", data + "/.lock*"], [data])
${options.runner ? `        parts = list(runner_parts())
        if parts:
            send_tar([], parts)
` : ""}${options.scouts ? `        for left, paths in scout_archives():
            send_tar(left, paths, WHOLE_PATH)
` : ""}        if history:
            try:
                with gzip.open(history, "rb") as handle:
                    for chunk in iter(lambda: handle.read(1 << 20), b""):
                        send(chunk)
            finally:
                os.unlink(history)
        self.wfile.write(packer.flush())
        with open(SERVED + ".tmp", "w") as handle:
            json.dump(served, handle)
        os.replace(SERVED + ".tmp", SERVED)
        threading.Thread(target=self.server.shutdown, daemon=True).start()
    def log_message(self, *args):
        pass
http.server.ThreadingHTTPServer(("0.0.0.0", ${port}), Handler).serve_forever()
`;
  // Only the server goes to the background, every stream redirected: a
  // backgrounded list that still held the exec call's output kept the call
  // open for as long as the server ran.
  return [
    `printf %s '${base64Of(script)}' | base64 -d > /tmp/ade-move-serve.py`,
    "nohup timeout 3600 python3 /tmp/ade-move-serve.py > /tmp/ade-move-serve.log 2>&1 < /dev/null &",
    "sleep 1",
    "echo started",
  ].join("\n");
}

/** How long a paused computer's brain gets to close its databases before it is stopped the hard way. */
const BRAIN_STOP_WAIT_S = 10;

/**
 * Shell: holds this computer's brain down (the entrypoint starts none while
 * `brain.paused` exists, and clears a pause two hours old by itself), and
 * waits until it is gone, so its databases are closed: at most
 * `BRAIN_STOP_WAIT_S`, then it is killed (SQLite recovers that; a copy of a
 * database still being written may not). Prints `brain_running` when even
 * that left one. The brackets keep pkill and pgrep from matching this
 * command's own shell.
 */
const PAUSE_BRAIN_COMMAND = [
  'touch "$ADE_HOME/brain.paused"',
  'b="[s]erve --socket $ADE_HOME/sock/ade.sock"',
  'pkill -f "$b" || true',
  `i=0; while pgrep -f "$b" >/dev/null 2>&1 && [ "$i" -lt ${BRAIN_STOP_WAIT_S * 5} ]; do sleep 0.2; i=$((i+1)); done`,
  'if pgrep -f "$b" >/dev/null 2>&1; then pkill -9 -f "$b" || true; sleep 1; fi',
  'if pgrep -f "$b" >/dev/null 2>&1; then echo brain_running; fi',
].join("\n");

/**
 * Quiets the old computer's ADE so its databases are copied whole
 * (`PAUSE_BRAIN_COMMAND`), then serves its home folder. Prints `started`.
 */
export function pauseAndServeHomeCommand(port: number = MOVE_SERVE_PORT, options: MoveCommandOptions = {}): string {
  return [PAUSE_BRAIN_COMMAND, serveHomeCommand(port, options)].join("\n");
}

const moveFitFile = (jobId: string, part: string) => `/tmp/ade-move-fit-${jobId}.${part}`;

/**
 * Measures what a move copies (`serveHomeCommand`), in the background with
 * low priority: a home of a million files takes longer than one exec call.
 * Counted as the new computer will hold it: tar writes a sparse file out in
 * full, and a hard-linked one once. Of the provider homes only the
 * conversations it takes count (`MOVE_HISTORY_PY`). Its ADE still runs and
 * nothing is stopped. Once per move, as the save (`startMoveSaveCommand`). Prints
 * `started`; `moveFitReadCommand` reads the bytes. The Scouts' part is what tar
 * itself lists with the serve's own excludes (into /dev/null, so it reads no
 * file): the two can't disagree.
 */
export function moveFitStartCommand(jobId: string, options: MoveCommandOptions = {}): string {
  const script = `
import glob, os, re, stat, subprocess
HOME = "/home/node"
${MOVE_HISTORY_PY}${options.scouts ? MOVE_SCOUTS_PY : ""}${options.runner ? MOVE_RUNNER_PY : ""}
SKIP = {os.path.join(HOME, name) for name in ${JSON.stringify(MOVE_LEFT_BEHIND)}}

def measure(root):
    # Each root is its own archive, and tar links only within one.
    total, folders, seen = 0, [root], set()
    while folders:
        try:
            entries = os.scandir(folders.pop())
        except OSError:
            continue
        with entries:
            for entry in entries:
                try:
                    facts = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if stat.S_ISDIR(facts.st_mode):
                    if entry.path not in SKIP:
                        total += 4096
                        folders.append(entry.path)
                elif stat.S_ISREG(facts.st_mode):
                    if facts.st_nlink > 1:
                        if (facts.st_dev, facts.st_ino) in seen:
                            continue
                        seen.add((facts.st_dev, facts.st_ino))
                    total += -(-facts.st_size // 4096) * 4096
    return total

${options.scouts ? `def measure_listed(exclude, paths):
    listed = subprocess.run(["tar", "-C", HOME, "--quoting-style=literal", "-cvf", "/dev/null", *WHOLE_PATH] + ["--exclude=" + e for e in exclude] + paths, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    total, seen = 0, set()
    for name in listed.stdout.splitlines():
        try:
            facts = os.lstat(os.path.join(os.fsencode(HOME), name))
        except OSError:
            continue
        if stat.S_ISREG(facts.st_mode):
            if facts.st_nlink > 1:
                if (facts.st_dev, facts.st_ino) in seen:
                    continue
                seen.add((facts.st_dev, facts.st_ino))
            total += -(-facts.st_size // 4096) * 4096
        elif stat.S_ISDIR(facts.st_mode):
            total += 4096
    return total

` : ""}total = measure(HOME)
for data in (".ade", ".daex"):
    total += measure(os.path.join(HOME, data, "project-data"))
${options.runner ? `for part in runner_parts():
    item = os.path.join(HOME, part)
    total += measure(item) + 4096 if real_dir(item) else -(-os.path.getsize(item) // 4096) * 4096
` : ""}${options.scouts ? `for left, paths in scout_archives():
    total += measure_listed(left, paths)
` : ""}try:
    for path in {path for _home, paths in newest_conversations() for path in paths}:
        total += -(-os.lstat(path).st_size // 4096) * 4096
except Exception:
    pass
print(total)
`;
  const started = moveFitFile(jobId, "started");
  const bytes = moveFitFile(jobId, "bytes");
  return [
    `if [ -e ${started} ]; then echo started; else touch ${started}`,
    `printf %s '${base64Of(script)}' | base64 -d > ${moveFitFile(jobId, "py")}`,
    `nohup sh -c 'nice -n 10 timeout 600 python3 ${moveFitFile(jobId, "py")} > ${bytes}.tmp || echo failed > ${bytes}.tmp; mv -f ${bytes}.tmp ${bytes}' > /dev/null 2>&1 < /dev/null &`,
    "echo started",
    "fi",
  ].join("\n");
}

/** The measure for a poll: the bytes once it ended (`failed` when it couldn't), nothing while it runs, `not_started` when none was started here. */
export function moveFitReadCommand(jobId: string): string {
  return `cat ${moveFitFile(jobId, "bytes")} 2>/dev/null || { [ -e ${moveFitFile(jobId, "started")} ] || echo not_started; }`;
}

/** On the new computer: the bytes its home disk has free. */
export const MOVE_ROOM_COMMAND = "df -Pk /home/node | awk 'NR==2 {printf \"%.0f\\n\", $4 * 1024}'";

/** Lets the old computer's ADE start again after a move that stopped. The brackets keep pkill from matching this command's own shell. */
export const MOVE_UNPAUSE_COMMAND = 'pkill -f "python3 /tmp/ade-move-serve[.]py"; rm -f "$ADE_HOME/brain.paused"';

/** The address the new computer pulls from: the signed link to the serve port, at the archive's path. */
export function moveArchiveUrl(signedUrl: string): string {
  const [base = "", query = ""] = signedUrl.split("?");
  return `${base.replace(/\/$/, "")}/home.tar.gz?${query}`;
}

/* ---- A move: the new computer's side ---- */

/** How long the pull waits for the next byte. The old computer sends while it reads, so a gap is a connection that died without a word. */
const PULL_STALL_S = 300;

/**
 * Pulls the old machine's home folder into this one, in the background (a big
 * home outlasts one exec call); the exit code lands in a file. The signed URL
 * goes through a file so no shell ever re-quotes it. `--ignore-zeros` reads
 * on past the end of the first archive into the settings and the agent
 * history after it (`serveHomeCommand`). It counts what it unpacked, written
 * before the exit code, so whoever reads the code finds the count. It ends by
 * itself when nothing comes any more. It tries again only at its start, when
 * the old computer's server may not listen yet: later, tar has half of it.
 */
export function receiveHomeCommand(url: string): string {
  return [
    `rm -f /tmp/ade-move.exit /tmp/ade-move.log ${MOVE_RECEIVED_FILE}`,
    `printf %s '${base64Of(url)}' | base64 -d > /tmp/ade-move.url`,
    `nohup sh -c 'curl -fsS --retry 3 --retry-connrefused --retry-max-time 60 --connect-timeout 30 --speed-limit 1 --speed-time ${PULL_STALL_S} "$(cat /tmp/ade-move.url)" | { tar --ignore-zeros -xzvf - -C /home/node; echo $? > /tmp/ade-move.code; } | wc -l > ${MOVE_RECEIVED_FILE}; mv -f /tmp/ade-move.code /tmp/ade-move.exit; rm -f /tmp/ade-move.url' > /tmp/ade-move.log 2>&1 < /dev/null &`,
    "echo started",
  ].join("\n");
}

/**
 * `receiveHomeCommand` once per move: a second run (a step tried again after
 * its answer was lost) finds the marker and starts nothing, so two pulls never
 * write the same folders. Prints `started` either way.
 *
 * With `scouts`, the new computer's brain is held down first, so nothing
 * unpacks over a database it has open, and its own empty `bots/` goes: a
 * journal left beside an unpacked database would be played into it. Its brain
 * starts again with `landScoutsCommand`. Prints `brain_running`, and starts
 * nothing, when the brain didn't stop.
 */
export function receiveHomeOnceCommand(url: string, options: MoveCommandOptions = {}): string {
  const pull = options.scouts
    ? `${PAUSE_BRAIN_COMMAND}\nif ! pgrep -f "$b" >/dev/null 2>&1; then touch /tmp/ade-move.started; rm -rf "$ADE_HOME/bots"\n${receiveHomeCommand(url)}\nfi`
    : `touch /tmp/ade-move.started\n${receiveHomeCommand(url)}`;
  return `if [ -e /tmp/ade-move.started ]; then echo started; else ${pull}\nfi`;
}

/** The pull's exit code once it ended; empty while it runs. */
export const MOVE_EXIT_COMMAND = "cat /tmp/ade-move.exit 2>/dev/null";
/** Whether a pull was started on this computer (`receiveHomeOnceCommand`). */
export const MOVE_STARTED_COMMAND = "[ -e /tmp/ade-move.started ] && echo started";
/**
 * Both in one call, for a poll: the exit code once the pull ended, nothing
 * while it runs, `not_started` when no pull was ever started here.
 */
export const MOVE_COPY_STATE_COMMAND = `${MOVE_EXIT_COMMAND} || { ${MOVE_STARTED_COMMAND} >/dev/null || echo not_started; }`;

export type MoveCopyState = { kind: "running" } | { kind: "not_started" } | { kind: "exited"; code: number };

/** `MOVE_COPY_STATE_COMMAND`'s output read. Anything unreadable reads as still running (the copy's time limit ends it). */
export function moveCopyStateOf(stdout: string): MoveCopyState {
  const text = stdout.trim();
  if (text === "not_started") return { kind: "not_started" };
  const code = /^\d+$/.test(text) ? Number(text) : null;
  return code == null ? { kind: "running" } : { kind: "exited", code };
}

/** On the old computer: what the serve sent, once it sent all of it. */
export const MOVE_SERVED_COMMAND = `cat ${MOVE_SERVED_FILE} 2>/dev/null`;
/**
 * On the old computer, before its delete: what it sent (`MOVE_SERVED_FILE`),
 * but only while its DAEX is still held from before the copy and has not run
 * since, so nothing it did is missing on the new one. Else nothing. A second
 * copy that is still being sent has removed the file, and a restart of the
 * computer has emptied /tmp.
 */
export const MOVE_STILL_HELD_COMMAND = [
  'held="$ADE_HOME/brain.paused"',
  `if [ -f "$held" ] && [ -f ${MOVE_SERVED_FILE} ] && [ ! ${MOVE_SERVED_FILE} -ot "$held" ] && ! pgrep -f "[s]erve --socket $ADE_HOME/sock/ade.sock" >/dev/null 2>&1; then cat ${MOVE_SERVED_FILE}; fi`,
].join("\n");
/** Whether `MOVE_STILL_HELD_COMMAND` says that the old computer is still held, and that it could send every file. */
export function moveStillHeld(stdout: string): boolean {
  try {
    const served = JSON.parse(stdout) as { entries?: unknown; code?: unknown } | null;
    // tar's 1 is "a file changed while it was read"; 2 and more left files out (`moveCopyProblem`).
    return typeof served?.entries === "number" && typeof served.code === "number" && served.code <= 1;
  } catch {
    return false;
  }
}
/** On the new computer: how many entries it unpacked. */
export const MOVE_RECEIVED_COMMAND = `cat ${MOVE_RECEIVED_FILE} 2>/dev/null`;

/**
 * Whether the copy landed whole, from both ends' own counts: null when it
 * did, `unread` when an end hasn't said yet, `cut` when it stopped partway
 * or fewer files arrived than were sent, else the files the old computer
 * couldn't read. tar's 1 is "a file changed while it was read", which leaves
 * the archive whole; 2 and more left files out.
 */
export function moveCopyProblem(servedStdout: string, receivedStdout: string): null | "unread" | "cut" | { unreadable: string[] } {
  let served: { entries?: unknown; code?: unknown; errors?: unknown };
  try {
    served = JSON.parse(servedStdout) as typeof served;
  } catch {
    return "unread";
  }
  const received = /^\s*(\d+)\s*$/.exec(receivedStdout)?.[1];
  if (!served || typeof served.entries !== "number" || typeof served.code !== "number" || received == null) return "unread";
  if (served.code > 1) {
    const errors = Array.isArray(served.errors) ? served.errors.filter((line): line is string => typeof line === "string") : [];
    const unreadable = errors.map((line) => line.replace(/^tar: /, "")).filter((line) => line.startsWith("./"));
    return unreadable.length ? { unreadable } : "cut";
  }
  return served.entries === Number(received) ? null : "cut";
}

/** The pull's last words, for a failure's sentence. */
export const MOVE_LOG_TAIL_COMMAND = "tail -n 3 /tmp/ade-move.log";

/** The projects a move brought to this computer, one path a line, in `$ADE_HOME/project-data` (`projectHome.ts` reads it). */
export const MOVED_PROJECTS_FILE = "moved-projects.txt";

/**
 * Registers each moved project with the new computer's ADE. Each project's
 * database still names the old machine as its sync host; the marker hands
 * that role to this machine on first open (the same one the copied-home guard
 * leaves; deviceRegistryService.ts). The list in DAEX's home says that the
 * projects were known on the old computer: one that slept through the update
 * still had their settings in the project folder (`projectHome.ts`). Prints
 * `failed <root>` for each that didn't register.
 */
export function registerProjectsCommand(raws: readonly string[]): string {
  const roots = raws.map((raw) => raw.replace(/'/g, ""));
  const list = `d="$ADE_HOME/project-data"; mkdir -p "$d"; printf '%s\\n' ${roots.map((root) => `'${root}'`).join(" ")} > "$d/${MOVED_PROJECTS_FILE}"`;
  return [list, ...roots.map((root) => {
    return `mkdir -p '${root}/.ade/secrets' && printf moved > '${root}/.ade/secrets/sync-host-copied'; ade projects add '${root}' >/dev/null 2>&1 || echo "failed ${root}"`;
  })].join("; ");
}

/** How long a pull that was ended gets to unpack what it has. With the wait for DAEX it stays under one exec call's time. */
const END_PULL_WAIT_S = 15;

/**
 * On the new computer once the files are in, before the Scouts are taken
 * over: marks their database as moved, as `registerProjectsCommand` does for a
 * project's, and lets the brain start again (`receiveHomeOnceCommand` held it
 * down). Prints `ready` once DAEX answers, `copying` while a pull still
 * writes (nothing is started then), else `waiting`: safe to run again.
 *
 * `endPull`: nobody asks again after this, so a pull that still hangs is ended
 * (by its address: the command of the pull's own shell doesn't have it) and
 * tar unpacks what it got. The brackets keep pkill from this command's shell.
 */
export function landScoutsCommand({ waitS = 40, endPull = false }: { waitS?: number; endPull?: boolean } = {}): string {
  return [
    'export PATH="$ADE_HOME/bin:$PATH"',
    ...(endPull ? [
      `if [ -e /tmp/ade-move.started ] && [ ! -e /tmp/ade-move.exit ]; then pkill -f "curl .*/home[.]tar[.]gz" || true; i=0; while [ ! -e /tmp/ade-move.exit ] && [ "$i" -lt ${END_PULL_WAIT_S} ]; do sleep 1; i=$((i+1)); done; fi`,
    ] : []),
    "if [ -e /tmp/ade-move.started ] && [ ! -e /tmp/ade-move.exit ]; then echo copying; else",
    'for d in .ade .daex; do if [ -d "$ADE_HOME/bots/state/$d" ] && [ -e "$ADE_HOME/brain.paused" ]; then mkdir -p "$ADE_HOME/bots/state/$d/secrets" && printf moved > "$ADE_HOME/bots/state/$d/secrets/sync-host-copied"; fi; done',
    SCOUTS_ARRIVING_COMMAND,
    'rm -f "$ADE_HOME/brain.paused"',
    `t=$(( $(date +%s) + ${waitS} )); s=waiting; while [ "$(date +%s)" -lt "$t" ]; do if ade projects list --json >/dev/null 2>&1; then s=ready; break; fi; sleep 1; done; echo $s`,
    "fi",
  ].join("\n");
}

/** What a computer is asked to take over (`adoptScoutsCommand`). */
export type ScoutAdoption = {
  /** The move, which names the run's marker: one run at a time, read again until it ends. */
  jobId: string;
  /** The computer whose Scouts this one takes over: every live Scout whose home names it. */
  fromInstanceId: string;
  fromMachineKey: string | null;
  /** The device the old computer signed in as: a home may name only that (`daex scouts create --home this`). */
  fromDeviceId?: string | null;
  /** The Scout this computer was launched for, whose claim it keeps from now on; none for a computer that only hosts some. */
  ownScoutId: string | null;
  /** This computer's size (`sizeKeyOf`), for the homes that name it from now on. A DAEX from before sizes without a tier reads only the four. */
  sizeId?: string | null;
  /** The old computer is gone with what didn't arrive: a Scout whose files aren't whole here comes from its account copy instead of failing. */
  sourceGone?: boolean;
  /** The old computer takes back what a move that failed had handed over. */
  back?: boolean;
};

const ADOPT_WAIT_S = 40;
/** One shell word: ids and keys only, whatever a row holds. */
const plainWord = (value: string): string => value.replace(/[^A-Za-z0-9._:=+/-]/g, "");
/** The files of one run of `adoptScoutsCommand`, by their common start. */
const adoptRunFile = (jobId: string, back = false): string => `/tmp/ade-scouts-${shellJobId(jobId)}${back ? "-back" : ""}`;

/**
 * `ade cloud adopt-scouts` (server only) on the computer that takes the Scouts
 * over: it checks what arrived, registers their wakes and writes their homes.
 * In the background, since it may outlast one exec call: this starts it when
 * none runs, waits up to 40 s for its end and prints `running` until then,
 * else its answer's line and `exit <code>` (`scoutAdoptionOf`). The next call
 * starts a new run, which finds done what an earlier one did.
 */
export function adoptScoutsCommand(ask: ScoutAdoption): string {
  const file = adoptRunFile(ask.jobId, ask.back);
  const run = [
    `ade cloud adopt-scouts --from ${plainWord(ask.fromInstanceId)}`,
    ...(ask.fromMachineKey ? [`--from-key ${plainWord(ask.fromMachineKey)}`] : []),
    ...(ask.fromDeviceId ? [`--from-device ${plainWord(ask.fromDeviceId)}`] : []),
    ...(ask.sizeId ? [`--size ${plainWord(ask.sizeId)}`] : []),
    ...(ask.ownScoutId ? [`--own-scout ${plainWord(ask.ownScoutId)}`] : []),
    ...(ask.sourceGone ? ["--source-gone"] : []),
    "--json",
  ].join(" ");
  return [
    'export PATH="$ADE_HOME/bin:$PATH"',
    // DAEX there takes nothing over without the mark, and each run that ends takes it away.
    `if [ ! -e ${file}.started ]; then rm -f ${file}.exit ${file}.out; touch ${file}.started; ${SCOUTS_ARRIVING_COMMAND}`,
    `nohup sh -c 't=$(( $(date +%s) + 90 )); until ade projects list --json >/dev/null 2>&1 || [ "$(date +%s)" -ge "$t" ]; do sleep 1; done; ${run} > ${file}.out 2> ${file}.log; echo $? > ${file}.exit' > /dev/null 2>&1 < /dev/null &`,
    "fi",
    `i=0; while [ ! -e ${file}.exit ] && [ "$i" -lt ${ADOPT_WAIT_S} ]; do sleep 1; i=$((i+1)); done`,
    `if [ ! -e ${file}.exit ]; then echo running; else tail -n 1 ${file}.out; code=$(cat ${file}.exit); echo "exit $code"; rm -f ${file}.started; fi`,
  ].join("\n");
}

export type ScoutAdoptionAnswer =
  | { kind: "running" }
  | { kind: "done"; scouts: string[]; warnings: string[] }
  /** `retry`: something passing (a server that didn't answer), so ask again; else what arrived isn't whole. */
  | { kind: "failed"; retry: boolean; error: string | null };

/** Shell: leaves the ask on the new computer (`CLOUD_SCOUTS_TO_TAKE_FILE`), read as the RPC's params are (`readCloudScoutHandoffAsk`). */
export function leaveScoutsToTakeCommand(ask: ScoutAdoption): string {
  const left = { from: ask.fromInstanceId, fromKey: ask.fromMachineKey, fromDevice: ask.fromDeviceId, size: ask.sizeId, ownScout: ask.ownScoutId, sourceGone: true };
  // Renamed into place: a write cut off halfway leaves no ask, never one DAEX there can't read.
  return `f="$ADE_HOME/cloud/${CLOUD_SCOUTS_TO_TAKE_FILE}"; mkdir -p "$ADE_HOME/cloud"; printf %s '${base64Of(JSON.stringify(left))}' | base64 -d > "$f.tmp" && mv -f "$f.tmp" "$f"`;
}

/**
 * Before a move is undone, on its new computer: ends a run of
 * `adoptScoutsCommand` that is still going and holds the brain down, so no
 * Scout's home is written after the account was read. A later ask starts a
 * run of its own. An ask left on its disk (`leaveScoutsToTakeCommand`) goes
 * too, with the mark without which DAEX there takes none, and so does a home
 * it wrote that hasn't reached the account (DAEX reads the settings again when
 * it starts): when it runs again, the old computer is there after all. Prints
 * `brain_running` when the brain didn't stop, and keeps the settings then.
 */
export function stopTakingScoutsCommand(jobId: string): string {
  return [
    `pkill -f "cloud adopt[-]scouts --from" || true`,
    PAUSE_BRAIN_COMMAND,
    `rm -f ${adoptRunFile(jobId)}.* "$ADE_HOME/cloud/${CLOUD_SCOUTS_TO_TAKE_FILE}" "$ADE_HOME/cloud/${CLOUD_SCOUTS_ARRIVING_FILE}"`,
    `pgrep -f "$b" >/dev/null 2>&1 || rm -f "$ADE_HOME/${ACCOUNT_SETTINGS_CACHE_FILE}"`,
  ].join("\n");
}

/** `adoptScoutsCommand`'s output read. Anything unreadable is still running (the step's time limit ends it). */
export function scoutAdoptionOf(stdout: string): ScoutAdoptionAnswer {
  const lines = stdout.trim().split("\n");
  const code = /^exit (\d+)$/.exec(lines.at(-1)?.trim() ?? "")?.[1];
  if (code == null) return { kind: "running" };
  let answer: { ok?: unknown; scouts?: unknown; warnings?: unknown; retry?: unknown; error?: unknown } = {};
  try {
    answer = (JSON.parse(lines.at(-2) ?? "") ?? {}) as typeof answer;
  } catch {
    // It never got to answer (its DAEX was still starting): asked again.
  }
  const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
  if (code === "0" && answer.ok === true) return { kind: "done", scouts: texts(answer.scouts), warnings: texts(answer.warnings) };
  return { kind: "failed", retry: answer.retry !== false, error: typeof answer.error === "string" && answer.error.trim() ? answer.error.trim().slice(0, 300) : null };
}

/**
 * Detached, on the new computer once its home arrived: `ade tools ensure`,
 * the brain's own startup fetch of the agents this machine runs. Its brain
 * started before the home did, so that startup fetch saw no record of use,
 * and the lane's first message after the move waited on its agent's download
 * ("Getting Claude Code ready"). The copied `~/.ade/tools/.last-used.json`
 * names them now. Run for every move, projects or not.
 */
export const FETCH_USED_AGENT_TOOLS_COMMAND = "(setsid ade tools ensure >/dev/null 2>&1 < /dev/null &)";

/**
 * Asks the computer's ADE to send the chat messages the account holds for it
 * (`ade cloud messages drain`), detached, so the step that asks never waits
 * on the sends. It waits up to a minute for ADE to answer first: an ADE a
 * move paused is starting again. A move runs it on the new computer once the
 * lane is there, and on the old one when the move stops before that.
 */
export const DRAIN_MESSAGES_DETACHED_COMMAND = `(setsid sh -c 'export PATH="$ADE_HOME/bin:$PATH"; i=0; until ade projects list --json >/dev/null 2>&1 || [ "$i" -ge 60 ]; do sleep 1; i=$((i+1)); done; ade cloud messages drain --json' >/dev/null 2>&1 < /dev/null &)`;

/** Busy reasons that are a lane still being set up (`cloudKeepAwake.ts`), not an agent at work. */
const SETUP_WORK = new Set(["setup", "lane_setup", "first_clone", "lane_launch"]);

/**
 * `KEEP_AWAKE_STATE_COMMAND`'s output read for freeing a computer: `setup`
 * when only a lane's setup keeps it busy (a launch still cloning, or waiting
 * for a provider sign-in), `busy` for an agent's work, `unknown` when it
 * can't be read.
 */
export function keepAwakeOf(stdout: string): "idle" | "busy" | "setup" | "unknown" {
  try {
    const state = JSON.parse(stdout.trim()) as { busy?: unknown; reasons?: unknown };
    const reasons = (Array.isArray(state.reasons) ? state.reasons.filter((reason): reason is string => typeof reason === "string") : [])
      .filter((reason) => !NOT_AGENT_WORK.has(reason));
    if (state.busy !== true || reasons.length === 0) return "idle";
    return reasons.every((reason) => SETUP_WORK.has(reason)) ? "setup" : "busy";
  } catch {
    return "unknown";
  }
}

/** When the computer last wrote `KEEP_AWAKE_STATE_COMMAND`'s file (its `updatedAt`), 0 when it can't be read. */
export function keepAwakeWrittenAt(stdout: string): number {
  try {
    const updatedAt = (JSON.parse(stdout.trim()) as { updatedAt?: unknown }).updatedAt;
    return typeof updatedAt === "number" && Number.isFinite(updatedAt) ? updatedAt : 0;
  } catch {
    return 0;
  }
}

/* ---- A computer's lanes, pushed to GitHub ---- */

/**
 * A wake drops the computer's file cache, and the first `git status` of a
 * large repository then takes longer than the 8 s an older ADE on the
 * computer gives each read, so its push or check reports the lane unreadable
 * and the free fails. One `git status` per worktree first loads the index and
 * the tree into the cache (30 s each, a minute in all, and it can never fail
 * the command); the reads after it take well under a second.
 */
const WARM_GIT_COMMAND = [
  "timeout 60 sh -c 'ade projects list --json 2>/dev/null | sed -n \"s/^ *\\\"rootPath\\\": *\\\"\\(.*\\)\\\",\\{0,1\\}$/\\1/p\" | while IFS= read -r root; do",
  "  git -C \"$root\" worktree list --porcelain 2>/dev/null | sed -n \"s/^worktree //p\" | while IFS= read -r tree; do timeout 30 git -C \"$tree\" status --porcelain >/dev/null 2>&1; done",
  "done' || true",
].join("\n");

/**
 * Commits and pushes every project's lanes on the computer (`ade cloud
 * push-work`), or with `check` only reads what isn't pushed (`ade cloud
 * work-state`; never `push-work --check`: an older ADE ignores the flag and
 * pushes). ADE on the computer answers a few seconds after a start.
 */
export function pushWorkCommand(check: boolean, options: { afterPush?: boolean } = {}): string {
  return [
    'export PATH="$ADE_HOME/bin:$PATH"',
    'i=0; until ade projects list --json >/dev/null 2>&1 || [ "$i" -ge 25 ]; do sleep 1; i=$((i+1)); done',
    // A check right after a push (the free's recheck) finds the cache warm and has a shorter budget.
    ...(options.afterPush ? [] : [WARM_GIT_COMMAND]),
    check ? "ade cloud work-state --json" : "ade cloud push-work --json",
  ].join("\n");
}


/** One lane as `ade cloud push-work` left it (`CloudPushWorkLane` in the CLI). */
export type PushWorkLane = {
  /** What the line is, the project of several it is in, and its count of changed files. An older DAEX leaves them out. */
  kind?: string;
  projectName?: string;
  files?: number;
  laneId: string;
  laneName: string;
  branchRef: string;
  primary: boolean;
  state: "pushed" | "clean" | "unpushed" | "failed" | "skipped" | string;
  /** Uncommitted files / commits GitHub doesn't have, as read; null when the ADE didn't say. */
  dirty: boolean | null;
  ahead: number | null;
  /**
   * Why a lane failed: GitHub stopped it (`github_refused`, `github_unreachable`),
   * or ADE found what looks like a secret in what it would push (`secret_found`,
   * with `secretFiles`). Null when neither, or the ADE didn't say.
   */
  reason: string | null;
  secretFiles: string[] | null;
};

/** `push-work`'s or `work-state`'s answer; `lanes` is null from an ADE too old to list them. Null when unreadable. */
export function readPushWorkTally(stdout: string): { pushed: number; failed: number; skipped: number; lanes: PushWorkLane[] | null } | null {
  try {
    const parsed = JSON.parse(stdout.trim()) as { result?: Record<string, unknown> } & Record<string, unknown>;
    const tally = (parsed.result ?? parsed) as Record<string, unknown>;
    const lanes = Array.isArray(tally.lanes)
      ? tally.lanes.flatMap((entry): PushWorkLane[] => {
        if (!entry || typeof entry !== "object") return [];
        const lane = entry as Record<string, unknown>;
        if (typeof lane.laneId !== "string") return [];
        return [{
          ...(typeof lane.kind === "string" ? { kind: lane.kind } : {}),
          ...(typeof lane.projectName === "string" ? { projectName: lane.projectName } : {}),
          ...(typeof lane.files === "number" ? { files: lane.files } : {}),
          laneId: lane.laneId,
          laneName: typeof lane.laneName === "string" ? lane.laneName : "",
          branchRef: typeof lane.branchRef === "string" ? lane.branchRef : "",
          primary: lane.primary === true,
          state: typeof lane.state === "string" ? lane.state : "unpushed",
          dirty: typeof lane.dirty === "boolean" ? lane.dirty : null,
          ahead: typeof lane.ahead === "number" ? lane.ahead : null,
          reason: typeof lane.reason === "string" ? lane.reason : null,
          secretFiles: Array.isArray(lane.secretFiles)
            ? lane.secretFiles.filter((file): file is string => typeof file === "string").slice(0, 6).map((file) => file.slice(0, 200))
            : null,
        }];
      })
      : null;
    return { pushed: Number(tally.pushed) || 0, failed: Number(tally.failed) || 0, skipped: Number(tally.skipped) || 0, lanes };
  } catch {
    return null;
  }
}

/**
 * Whether GitHub stopped push-work's fetch or push of a lane at risk
 * (`reason` in its tally): `refused` (the repository is gone, or the
 * computer's GitHub access can't reach it) wins over `unreachable`. Null when
 * GitHub didn't, or the computer's ADE is too old to say.
 */
export function pushWorkGithubProblem(lanes: ReadonlyArray<{ state: string; reason?: string | null }> | null): "refused" | "unreachable" | null {
  const atRisk = (lanes ?? []).filter((lane) => lane.state === "failed" || lane.state === "unpushed");
  if (atRisk.some((lane) => lane.reason === "github_refused")) return "refused";
  if (atRisk.some((lane) => lane.reason === "github_unreachable")) return "unreachable";
  return null;
}

/**
 * The sentence for a GitHub problem, the same on every client. `kept`: a free
 * or a delete that stopped, so the computer stays. `unknown`: a check before a
 * delete, which can't say what isn't on GitHub.
 */
export function pushWorkGithubMessage(problem: "refused" | "unreachable", outcome: "kept" | "unknown"): string {
  if (problem === "refused") {
    return outcome === "kept"
      ? "GitHub refused this computer access to the lane's repository, so nothing was deleted. The repository may have moved, or your GitHub connection (Settings › Integrations › GitHub) can't reach it. Fix that, then try again."
      : "GitHub refused this computer access to the lane's repository, so DAEX can't tell what isn't on GitHub.";
  }
  return outcome === "kept"
    ? "This computer couldn't reach GitHub to check the lane's work, so nothing was deleted. Try again in a minute."
    : "This computer couldn't reach GitHub, so DAEX can't tell what isn't on GitHub.";
}

/**
 * A free whose push-work lists the computer's lanes without this one: a
 * launch that failed before it made the lane (a provider refused its key)
 * leaves the computer with only its main checkout. A delete is the way out.
 */
export const LANE_NOT_ON_COMPUTER_MESSAGE = "This lane isn't on the computer (its setup didn't finish, or it was removed there), so there is no lane to keep. Delete the computer instead.";

/* ---- A copy: a new computer with the original's disk ---- */

/**
 * Metadata a copy must not carry: it is a new computer, not the original's
 * row. Its account key and former keys, who made the original, the request
 * and launch that made it, a move it came from (a copy of a moved computer
 * replaces nothing), and the old ready machines' keys (removed in Cloud 5; an
 * older ADE elsewhere would still take a copy that carried them as a
 * project's ready machine).
 */
const COPY_DROPPED_METADATA: ReadonlySet<string> = new Set([
  CLOUD_MACHINE_KEY_METADATA,
  CLOUD_FORMER_MACHINE_KEYS_METADATA,
  "ade_kept_lane_machine_key",
  "ade_made_by_chat",
  "ade_made_by_agent",
  "ade_request_id",
  "ade_launch_id",
  "ade_moved_from",
  "ade_move_id",
  "ade_ready_for", "ade_ready", "ade_ready_name", "ade_ready_path", "ade_ready_lane",
  "ade_ready_claimed_at", "ade_ready_claim", "ade_ready_by", "ade_ready_ade",
]);

/** A copy's metadata: the original's (its lane facts and the rest) without what names the original, then `extra`. */
export function copiedComputerMetadata(source: Record<string, string>, extra: Record<string, string>): Record<string, string> {
  const metadata: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (!COPY_DROPPED_METADATA.has(key)) metadata[key] = value;
  }
  return { ...metadata, created_by: "ade", ...extra };
}

/**
 * Hands a server copy's fork its sign-in (`copies.ts`). The fork can't be
 * given env, so its launch id and join code go into `CLOUD_LAUNCH_JOIN_FILE`
 * (mode 600, through base64 so no shell re-quotes the code), the original's
 * copied sign-in files and the copy's own hold come off, and its brain
 * restarts (the entrypoint loop starts it again), so the new brain reads the
 * file, deletes it, and signs in. pkill's pattern is expanded and the
 * command's own shell holds it unexpanded, so pkill never matches itself.
 * A lock a killed brain left on the sign-in file goes too: a DAEX from before
 * 1.2.153 waits for the process number in it for ever, and saves no sign-in.
 * A save takes no minute, so a younger lock is one in use and stays.
 * Prints `handed`. The command holds the code: never logged, never kept.
 * `signInOf`: the account of a computer that only signs in again
 * (`computerSignIn.ts`), so it goes on with its own launch after that. A
 * sign-in it has by then is another account's, and ends first: a computer on
 * an older DAEX takes any sign-in for its own and would never ask for one.
 */
export function handCopyJoinCommand(launchId: string, joinCode: string, signInOf?: string): string {
  const file = JSON.stringify({ launchId, join: joinCode, signInOf });
  return [
    "umask 077",
    'd="$ADE_HOME/cloud"; mkdir -p "$d"',
    `printf %s '${base64Of(file)}' | base64 -d > "$d/launch-join.json.tmp" && chmod 600 "$d/launch-join.json.tmp" && mv -f "$d/launch-join.json.tmp" "$d/launch-join.json" || exit 1`,
    'rm -f "$ADE_HOME/logs/cloud-sign-in.log" "$ADE_HOME/logs/cloud-sign-in.pid" "$ADE_HOME/brain.paused"',
    cloudReleaseHoldCommand("copy"),
    ...(signInOf ? [SIGN_OUT_OTHER_ACCOUNT_COMMAND] : []),
    'pkill -f "serve --socket $ADE_HOME/sock/ade.sock" || true',
    'find "$ADE_HOME/secrets" -maxdepth 1 -name credentials.json.enc.lock -mmin +1 -delete 2>/dev/null || true',
    "echo handed",
  ].join("\n");
}

/** `$ADE_HOME/bin` holds the newer ADE; ADE on the computer answers a few seconds after a start. Shared by every server-run command on a computer. */
export const commandWith = (...lines: string[]) => [
  'export PATH="$ADE_HOME/bin:$PATH"',
  'i=0; until ade projects list --json >/dev/null 2>&1 || [ "$i" -ge 25 ]; do sleep 1; i=$((i+1)); done',
  ...lines,
].join("\n");

/** The JSON a `--json` command printed: its `result`, or the object itself. Null when unreadable. */
export function readResult(stdout: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(stdout.trim()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    return (record.result && typeof record.result === "object" && !Array.isArray(record.result) ? record.result : record) as Record<string, unknown>;
  } catch {
    return null;
  }
}
