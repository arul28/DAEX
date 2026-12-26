import path from "node:path";
import { copilotConfigHome } from "../shared/providerConfigHomes";
import {
  asEpochMs,
  asRecord,
  asString,
  cleanSessionTitle,
  createBatchYielder,
  cwdIsInScope,
  normalizeExternalSessionLimit,
  normalizeProviderCwd,
  parseJsonlTextRecords,
  readFilePrefix,
  resolveHomeDir,
  safeReadDir,
  sessionFileCandidate,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
} from "./discoveryUtils";
import {
  collectNewestSessions,
  compact,
  createSessionReader,
  neutralRecord,
  safeLookupId,
  type NeutralSessionRecord,
  type SessionHistoryFile,
} from "./discoverAcpShared";
import { ADE_AGENT_PROMPT_OPENING, LEGACY_ADE_AGENT_PROMPT_OPENING } from "../ai/tools/systemPrompt";

/**
 * GitHub Copilot CLI (verified against 1.0.88) keeps each session in
 * `$COPILOT_HOME/session-state/<uuid>/` (`COPILOT_HOME` defaults to
 * `~/.copilot`):
 *
 * - `workspace.yaml` — flat `key: value` lines: `id, cwd, git_root, branch,
 *   client_name, name, summary, created_at, updated_at`. `name` is sometimes a
 *   `|-` block scalar.
 * - `events.jsonl` — `{ type, data, id, timestamp }`: `session.start`
 *   (`data.context.cwd`), `user.message` (`data.content`, `data.source`),
 *   `assistant.message` (`data.content`, `data.toolRequests`),
 *   `tool.execution_start|complete`, `session.model_change` (`data.newModel`).
 *
 * Sessions created by ADE itself (`client_name` `ade`, `ade-probe`,
 * `ade-telemetry-probe`, …) and folders without a single prompt are left out.
 * Sub-agents run inside their parent session, so there are no child folders.
 */
function copilotSessionStateDir(args: ExternalSessionDiscoveryArgs): string {
  return path.join(
    copilotConfigHome({ env: args.env ?? process.env, homeDir: resolveHomeDir(args) }),
    "session-state",
  );
}

function unquoteYamlScalar(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith("\"") && value.endsWith("\"")) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/gu, "'");
  }
  return value;
}

/**
 * Top-level scalars of a flat YAML document. Handles plain, quoted, and block
 * (`|`, `|-`, `>`, `>-`) values; nested maps and lists are skipped. Enough for
 * Copilot's `workspace.yaml` without taking a YAML dependency.
 */
export function parseFlatYaml(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = text.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const match = /^([A-Za-z_][A-Za-z0-9_.-]*):(?:\s+(.*))?$/u.exec(line);
    if (!match) continue;
    const key = match[1]!;
    const written = (match[2] ?? "").trim();
    // In quotes, "#" is text: a name such as "Fix issue #12". A comment starts after them.
    const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s+#.*)?$/u.exec(written);
    const rawValue = quoted?.[1] ?? written.replace(/\s+#.*$/u, "").trim();
    const block = /^([|>])([+-]?)$/u.exec(rawValue);
    if (block) {
      const body: string[] = [];
      while (index + 1 < lines.length) {
        const next = lines[index + 1] ?? "";
        if (next.trim() && !/^\s/u.test(next)) break;
        body.push(next);
        index += 1;
      }
      const indent = Math.min(...body.filter((entry) => entry.trim()).map((entry) => /^\s*/u.exec(entry)![0].length));
      const stripped = body.map((entry) => entry.slice(Number.isFinite(indent) ? indent : 0));
      const joined = block[1] === ">"
        ? stripped.join(" ").replace(/\s+/gu, " ")
        : stripped.join("\n");
      result[key] = block[2] === "+" ? joined : joined.replace(/\s+$/u, "");
      continue;
    }
    if (!rawValue) continue;
    result[key] = unquoteYamlScalar(rawValue);
  }
  return result;
}

/**
 * ADE's SDK chats from before they named themselves recorded the SDK default
 * `client_name: sdk`. Their first system message opens with the coding-agent
 * prompt ADE appends (`ADE_AGENT_PROMPT_OPENING`, or the pre-rename
 * `LEGACY_ADE_AGENT_PROMPT_OPENING` that older and side-by-side installs wrote).
 */
function isUnnamedAdeSdkSession({ workspace, filePath }: CopilotCandidate): boolean {
  if (workspace.client_name !== "sdk") return false;
  // Copilot writes this message after the first prompt, so the head window can end before it.
  const system = parseJsonlTextRecords(readFilePrefix(filePath) ?? "").find((record) => record.type === "system.message");
  const content = asString(asRecord(system?.data)?.content);
  if (!content) return false;
  return content.includes(ADE_AGENT_PROMPT_OPENING) || content.includes(LEGACY_ADE_AGENT_PROMPT_OPENING);
}

function copilotEventText(record: Record<string, unknown>): string | null {
  const content = asRecord(record.data)?.content;
  return typeof content === "string" ? content : null;
}

/**
 * A prompt the person typed. Autopilot writes its own "keep going" turns as
 * `user.message` with `source: "autopilot"`; those are not prompts.
 */
export function isCopilotPrompt(record: Record<string, unknown>): boolean {
  if (record.type !== "user.message") return false;
  const source = asString(asRecord(record.data)?.source);
  return source == null || source === "user";
}

export function neutralCopilotRecord(record: Record<string, unknown>): NeutralSessionRecord | null {
  if (isCopilotPrompt(record)) return neutralRecord("user", copilotEventText(record), asString(record.timestamp));
  if (record.type === "assistant.message") {
    return neutralRecord("assistant", copilotEventText(record), asString(record.timestamp));
  }
  return null;
}

type CopilotCandidate = SessionHistoryFile & {
  workspace: Record<string, string>;
  workspacePath: string;
};

async function listCopilotCandidates(
  args: ExternalSessionDiscoveryArgs,
  lookupId: string | null,
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<CopilotCandidate[]> {
  const stateDir = copilotSessionStateDir(args);
  const ids = lookupId
    ? [lookupId]
    : safeReadDir(stateDir).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const candidates: CopilotCandidate[] = [];
  for (const id of ids) {
    const y = yielder.maybeYield();
    if (y) await y;
    const sessionDir = path.join(stateDir, id);
    const workspacePath = path.join(sessionDir, "workspace.yaml");
    const events = sessionFileCandidate(path.join(sessionDir, "events.jsonl"), { id });
    if (!events?.size) continue;
    const workspace = parseFlatYaml(readFilePrefix(workspacePath, 64 * 1024) ?? "");
    const clientName = workspace.client_name?.toLowerCase();
    const ownChatLookup = Boolean(lookupId) && args.includeAdeOwned === true && clientName === "ade";
    if (clientName?.startsWith("ade") && !ownChatLookup) continue;
    const yamlCwd = normalizeProviderCwd(workspace.cwd);
    if (yamlCwd && !cwdIsInScope(yamlCwd, args.scopeRoots)) continue;
    candidates.push({ ...events, workspace, workspacePath });
  }
  return candidates;
}

const readCopilotSession = createSessionReader<CopilotCandidate>({
  provider: "copilot",
  turns: (records) => compact(records.map(neutralCopilotRecord)),
  sidecars: (file) => [file.workspacePath],
  describe: (file, { head, records }) => {
    const { workspace } = file;
    const start = asRecord(head.find((record) => record.type === "session.start")?.data);
    const lastOf = (read: (record: Record<string, unknown>) => string | null) => compact(records.map(read)).at(-1) ?? null;
    const model = lastOf((record) => {
      const data = asRecord(record.data);
      if (record.type === "session.start" || record.type === "session.resume") return asString(data?.selectedModel);
      return record.type === "session.model_change" ? asString(data?.newModel) : null;
    }) ?? lastOf((record) => (
      record.type === "session.shutdown" ? asString(asRecord(record.data)?.currentModel) : null
    ));
    return {
      id: workspace.id?.trim() || asString(start?.sessionId),
      cwd: workspace.cwd ?? asString(asRecord(start?.context)?.cwd),
      title: cleanSessionTitle(workspace.name) ?? cleanSessionTitle(workspace.summary),
      createdAt: asEpochMs(workspace.created_at) ?? asEpochMs(start?.startTime),
      updatedAt: asEpochMs(workspace.updated_at),
      launch: model && model !== "auto" ? { model } : null,
      ownChat: isUnnamedAdeSdkSession(file),
    };
  },
});

/** Lists Copilot sessions from the provider's own on-disk store. */
export async function discoverCopilotSessions(
  args: ExternalSessionDiscoveryArgs = {},
): Promise<ExternalSessionDiscoveryRecord[]> {
  const lookupId = safeLookupId(args.sessionId);
  if (lookupId === false) return [];
  const yielder = createBatchYielder(args.scanStats);
  const candidates = await listCopilotCandidates(args, lookupId, yielder);
  yielder.finish();
  return collectNewestSessions({
    candidates,
    limit: normalizeExternalSessionLimit(args.limit),
    lookupId,
    scanStats: args.scanStats,
    read: (candidate) => readCopilotSession(candidate, args),
  });
}
