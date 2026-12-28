import fs from "node:fs";
import path from "node:path";
import { qwenNativeSystemDefaultsPath } from "../chat/acpHost/acpDialects/qwenSkillDefaults";
import { qwenConfigHome } from "../shared/providerConfigHomes";
import {
  asEpochMs,
  asRecord,
  asString,
  cleanSessionTitle,
  normalizeExternalSessionLimit,
  readSmallJson,
  resolveHomeDir,
  safeReadDir,
  sessionFileCandidate,
  slugMatchesScopeRoots,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
} from "./discoveryUtils";
import {
  collectNewestSessions,
  compact,
  createSessionReader,
  expandHomePath,
  isAdeChatOpeningPrompt,
  neutralRecord,
  safeLookupId,
  type NeutralSessionRecord,
  type SessionHistoryFile,
} from "./discoverAcpShared";

/**
 * Qwen Code (verified against 0.22.3) keeps one JSONL per session at
 * `<runtime>/projects/<sanitizeCwd(projectRoot)>/chats/<sessionId>.jsonl`, with
 * a `<sessionId>.runtime.json` sidecar (`work_dir`) while the CLI runs.
 *
 * Discovery uses the environment root. On resume we also know the launch
 * cwd and can check Qwen's settings for an advanced.runtimeOutputDir.
 *
 * Records share one envelope — `{ uuid, parentUuid, sessionId, timestamp,
 * type: user|assistant|tool_result|system, cwd, provenance, message }`. Text
 * lives in `message.parts[].text` (Gemini-style parts; assistant role is
 * `"model"`, reasoning parts carry `thought: true`).
 */
export function qwenSessionRoot(args: Pick<ExternalSessionDiscoveryArgs, "homeDir" | "env">): string {
  const env = args.env ?? process.env;
  const homeDir = resolveHomeDir(args);
  const runtimeDir = env.QWEN_RUNTIME_DIR?.trim();
  if (runtimeDir) return expandHomePath(runtimeDir, homeDir);
  const qwenHome = env.QWEN_HOME?.trim();
  if (qwenHome) return expandHomePath(qwenHome, homeDir);
  return qwenConfigHome({ env: {}, homeDir });
}

/** Qwen's `sanitizeCwd`: lowercased on Windows, every non-alphanumeric to `-`. */
export function qwenProjectSlugForCwd(cwd: string): string {
  const normalized = process.platform === "win32" ? cwd.toLowerCase() : cwd;
  return normalized.replace(/[^a-zA-Z0-9]/gu, "-");
}

/** Only a missing entry proves absence. Other errors reach the PTY's resume fallback. */
function qwenEntry(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Check every settings layer, regardless of current precedence or workspace trust. */
export function qwenConversationNeverWritten(id: string, cwd: string, launchEnv?: NodeJS.ProcessEnv): boolean {
  const env = { ...process.env, ...launchEnv };
  const home = resolveHomeDir({ env });
  const resolveDir = (dir: string) => dir === "~" || /^~[/\\]/u.test(dir)
    ? path.join(home, ...dir.slice(2).split(/[/\\]+/u))
    : path.resolve(cwd, dir);
  const userDir = env.QWEN_HOME ? resolveDir(env.QWEN_HOME) : path.join(home, ".qwen");
  const roots = new Set([qwenSessionRoot({}), qwenSessionRoot({ env }), userDir]);
  if (env.QWEN_RUNTIME_DIR) roots.add(resolveDir(env.QWEN_RUNTIME_DIR));

  // Qwen 0.32.0 defaults system-defaults.json to the system settings file's directory.
  const system = path.resolve(cwd, env.QWEN_CODE_SYSTEM_SETTINGS_PATH || (
    process.platform === "darwin" ? "/Library/Application Support/QwenCode/settings.json"
      : process.platform === "win32" ? "C:\\ProgramData\\qwen-code\\settings.json"
      : "/etc/qwen-code/settings.json"
  ));
  const files = new Set([
    path.join(userDir, "settings.json"),
    path.join(cwd, ".qwen", "settings.json"),
    system,
    path.resolve(cwd, env.QWEN_CODE_SYSTEM_DEFAULTS_PATH || path.join(path.dirname(system), "system-defaults.json")),
    // DAEX also layers skills over native defaults, trimming overrides and
    // reading relative files from the host process's cwd before spawning Qwen.
    path.resolve(qwenNativeSystemDefaultsPath(env)),
  ]);
  const programData = env.ProgramData?.trim() || env.PROGRAMDATA?.trim();
  if (process.platform === "win32" && programData && !env.QWEN_CODE_SYSTEM_SETTINGS_PATH) {
    files.add(path.join(programData, "qwen-code", "settings.json"));
  }

  for (const file of files) {
    const entry = qwenEntry(file);
    if (!entry) continue;
    const stat = entry.isSymbolicLink() ? fs.statSync(file) : entry;
    if (!stat.isFile() || stat.size > 1024 * 1024) return false;
    // Like Qwen, allow a BOM and comments outside strings, but reject trailing commas.
    const text = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file));
    const json = text.replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu, (part) => part.startsWith("/") ? " " : part);
    const settings = asRecord(JSON.parse(json));
    if (!settings) return false;
    if (settings.advanced === undefined) continue;
    const advanced = asRecord(settings.advanced);
    if (!advanced) return false;
    const dir = advanced.runtimeOutputDir;
    if (dir === undefined || dir === "") continue;
    // Qwen can interpolate variables from sources outside the launch environment.
    if (typeof dir !== "string" || /\$(?:\w|\{)/u.test(dir)) return false;
    roots.add(resolveDir(dir));
  }
  const slug = qwenProjectSlugForCwd(cwd);
  return [...roots].every((root) => !qwenEntry(path.join(root, "projects", slug, "chats", `${id}.jsonl`)));
}

function qwenPartsText(message: Record<string, unknown> | null): string | null {
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  const text = parts
    .map(asRecord)
    .filter((part): part is Record<string, unknown> => part != null && part.thought !== true)
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .filter((value) => value.trim().length > 0)
    .join("\n");
  return text || null;
}

/** A user record the person typed, as opposed to one Qwen injected. */
export function isQwenPromptRecord(record: Record<string, unknown>): boolean {
  if (record.type !== "user") return false;
  const provenance = asString(record.provenance);
  return provenance == null || provenance === "real_user";
}

export function neutralQwenRecord(record: Record<string, unknown>): NeutralSessionRecord | null {
  const message = asRecord(record.message);
  if (isQwenPromptRecord(record)) return neutralRecord("user", qwenPartsText(message), asString(record.timestamp));
  if (record.type === "assistant") return neutralRecord("assistant", qwenPartsText(message), asString(record.timestamp));
  return null;
}

function systemSubtype(record: Record<string, unknown>): string | null {
  return record.type === "system" ? asString(record.subtype) : null;
}

function listQwenCandidates(
  projectsDir: string,
  scopeRoots: readonly string[] | null | undefined,
  lookupId: string | null,
): SessionHistoryFile[] {
  const candidates: SessionHistoryFile[] = [];
  for (const projectEntry of safeReadDir(projectsDir)) {
    if (!projectEntry.isDirectory()) continue;
    // The folder is Qwen's lossy slug of the project root. It cannot be turned
    // back into a path, but a slug that does not start with a scope root's slug
    // cannot hold a session inside it, so those folders are skipped unopened.
    if (!slugMatchesScopeRoots(projectEntry.name, scopeRoots, qwenProjectSlugForCwd)) continue;
    const chatsDir = path.join(projectsDir, projectEntry.name, "chats");
    const fileNames = lookupId
      ? [`${lookupId}.jsonl`]
      : safeReadDir(chatsDir)
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .map((entry) => entry.name);
    for (const fileName of fileNames) {
      const id = path.basename(fileName, ".jsonl");
      if (!id) continue;
      const candidate = sessionFileCandidate(path.join(chatsDir, fileName), { id });
      if (candidate) candidates.push(candidate);
    }
  }
  return candidates;
}

function runtimeSidecar(sessionFile: string): string {
  return sessionFile.replace(/\.jsonl$/u, ".runtime.json");
}

const readQwenSession = createSessionReader({
  provider: "qwen",
  turns: (records) => compact(records.map(neutralQwenRecord)),
  sidecars: (file) => [runtimeSidecar(file.filePath)],
  describe: (file, { head, tail, records, openingPrompt }) => {
    const lastOf = (read: (record: Record<string, unknown>) => string | null) => compact(records.map(read)).at(-1) ?? null;
    const recordCwd = (record: Record<string, unknown>) => asString(record.cwd);
    const model = lastOf((record) => (
      systemSubtype(record) === "session_model"
        ? asString(asRecord(record.systemPayload)?.modelId)
        : record.type === "assistant" ? asString(record.model) : null
    ));
    return {
      id: asString(head[0]?.sessionId),
      cwd: compact(tail.map(recordCwd)).at(-1)
        ?? compact(head.map(recordCwd))[0]
        ?? asString(readSmallJson(runtimeSidecar(file.filePath))?.work_dir),
      title: cleanSessionTitle(lastOf((record) => (
        systemSubtype(record) === "custom_title" ? asString(asRecord(record.systemPayload)?.customTitle) : null
      ))),
      createdAt: compact(head.map((record) => asEpochMs(record.timestamp)))[0],
      updatedAt: compact(tail.map((record) => asEpochMs(record.timestamp))).at(-1),
      launch: model ? { model } : null,
      // Attribution (an `attribution_snapshot` row in 0.29.10, a sidecar file in
      // 0.32.0) says nothing here: chats write it too. A DAEX terminal's first
      // prompt is the person's own; its guidance goes in `--append-system-prompt`.
      ownChat: isAdeChatOpeningPrompt(openingPrompt),
    };
  },
});

/** Lists Qwen sessions from the provider's own on-disk store. */
export async function discoverQwenSessions(
  args: ExternalSessionDiscoveryArgs = {},
): Promise<ExternalSessionDiscoveryRecord[]> {
  const lookupId = safeLookupId(args.sessionId);
  if (lookupId === false) return [];
  const projectsDir = path.join(qwenSessionRoot(args), "projects");
  return collectNewestSessions({
    candidates: listQwenCandidates(projectsDir, args.scopeRoots, lookupId),
    limit: normalizeExternalSessionLimit(args.limit),
    lookupId,
    scanStats: args.scanStats,
    read: (candidate) => readQwenSession(candidate, args),
  });
}
