import fs from "node:fs";
import path from "node:path";
import type { ExternalSessionProvider } from "../../../shared/types/externalSessions";
import {
  claudeProjectHomes,
  claudeScanRecords,
  isClaudeSdkOriginTranscript,
  latestClaudeModel,
} from "./discoverClaude";
import { EXTERNAL_SESSION_DISCOVERERS } from "./discoverers";
import {
  asEpochMs,
  asRecord,
  asString,
  claudeProjectSlugForCwd,
  cleanSessionTitle,
  countExternalSessionUserMessages,
  cwdIsInScope,
  firstUserTextFromRecords,
  normalizeExternalSessionLimit,
  normalizeProviderCwd,
  readFileWindow,
  recentExternalSessionMessagesFromRecords,
  recordWithFile,
  safeParseJson,
  safeReadDir,
  sessionFileCandidate,
  slugMatchesScopeRoots,
  sortDiscoveryRecords,
  sortFileCandidatesByMtime,
  type ExternalSessionConfigHome,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
  type ExternalSessionFileCandidate,
} from "./discoveryUtils";
import { claudeChildSessionId, isWellFormedExternalSessionId, parseClaudeChildSessionId } from "./sessionIds";

const CLAUDE_CHILD_FILE = /^agent-([A-Za-z0-9_-]{1,240})\.jsonl$/u;
const CLAUDE_WORKFLOW_RUN_DIR = /^wf_[a-z0-9-]{6,}$/iu;
/**
 * Claude Code's own helper forks (compaction, prompt suggestions, side
 * questions). Each repeats its parent's conversation, so it is not a child.
 */
const CLAUDE_HELPER_AGENT_ID = /^a(?:compact|prompt_suggestion|side_question)-/u;
const CLAUDE_CHILD_META_MAX_BYTES = 64 * 1024;

type ClaudeChildCandidate = ExternalSessionFileCandidate<{ agentId: string; configHome: ExternalSessionConfigHome }>;

/** A folder of its own, never a link that could lead out of Claude's store. */
function isRealDirectory(dirPath: string): boolean {
  try {
    return fs.lstatSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/** `<projects>/<slug>/<parent>/subagents`, and each workflow run's folder inside it. */
function claudeChildDirs(projectDir: string, parentSessionId: string): string[] {
  const subagents = path.join(projectDir, parentSessionId, "subagents");
  if (!isRealDirectory(path.dirname(subagents)) || !isRealDirectory(subagents)) return [];
  const workflows = path.join(subagents, "workflows");
  const runs = isRealDirectory(workflows)
    ? safeReadDir(workflows).filter((entry) => entry.isDirectory() && CLAUDE_WORKFLOW_RUN_DIR.test(entry.name))
    : [];
  return [subagents, ...runs.map((entry) => path.join(workflows, entry.name))];
}

/** The name Claude Code (or the lead agent) gave a subagent, from the small file beside its transcript. */
function claudeChildTitle(transcriptPath: string): string | null {
  const metaPath = transcriptPath.replace(/\.jsonl$/u, ".meta.json");
  const meta = asRecord(safeParseJson(readFileWindow(metaPath, 0, CLAUDE_CHILD_META_MAX_BYTES) ?? ""));
  return cleanSessionTitle(asString(meta?.name)) ?? cleanSessionTitle(asString(meta?.description));
}

/**
 * The subagent transcripts of one Claude session. Only the named parent's own
 * folder is read, inside this project's Claude folders. The folder says whose
 * child a file is, and the file's records must say the same: each one carries
 * the parent's `sessionId`.
 */
function discoverClaudeChildren(
  args: ExternalSessionDiscoveryArgs,
  parentSessionId: string,
  agentId: string | null,
): ExternalSessionDiscoveryRecord[] {
  if (!isWellFormedExternalSessionId("claude", parentSessionId)) return [];
  const limit = normalizeExternalSessionLimit(args.limit);
  const candidates: ClaudeChildCandidate[] = [];
  for (const configHome of claudeProjectHomes(args)) {
    const projectsDir = path.join(configHome.dir, "projects");
    for (const project of safeReadDir(projectsDir)) {
      if (!project.isDirectory() || !slugMatchesScopeRoots(project.name, args.scopeRoots, claudeProjectSlugForCwd)) continue;
      for (const dir of claudeChildDirs(path.join(projectsDir, project.name), parentSessionId)) {
        for (const entry of safeReadDir(dir)) {
          const id = entry.isFile() ? CLAUDE_CHILD_FILE.exec(entry.name)?.[1] : undefined;
          if (!id || CLAUDE_HELPER_AGENT_ID.test(id) || (agentId && id !== agentId)) continue;
          const candidate = sessionFileCandidate(path.join(dir, entry.name), { agentId: id, configHome });
          if (candidate) candidates.push(candidate);
        }
      }
    }
  }

  // An account move copies a session's folder too: the newest copy of a child is the one to read.
  const records = new Map<string, ExternalSessionDiscoveryRecord>();
  for (const candidate of sortFileCandidatesByMtime(candidates, candidates.length)) {
    if (records.size >= limit) break;
    if (records.has(candidate.agentId)) continue;
    const scan = claudeScanRecords(candidate.filePath, candidate.size);
    const rows = scan.combined.map(asRecord).filter((row) => row != null);
    const sessionIds = new Set(rows.map((row) => asString(row.sessionId)).filter(Boolean));
    if (sessionIds.size !== 1 || !sessionIds.has(parentSessionId)) continue;
    // Where the child started: a later `cd` does not change the lane it worked for.
    const cwd = rows.map((row) => normalizeProviderCwd(asString(row.cwd))).find(Boolean) ?? null;
    if (!cwdIsInScope(cwd, args.scopeRoots)) continue;
    const model = latestClaudeModel(scan.suffix) ?? latestClaudeModel(scan.prefix);
    const record = recordWithFile({
      provider: "claude",
      id: claudeChildSessionId(parentSessionId, candidate.agentId),
      cwd,
      title: claudeChildTitle(candidate.filePath),
      preview: firstUserTextFromRecords(scan.prefix),
      messages: recentExternalSessionMessagesFromRecords(scan.suffix),
      createdAt: rows.map((row) => asEpochMs(row.timestamp)).find((at) => at != null) ?? null,
      messageCount: scan.all ? countExternalSessionUserMessages(scan.all, "claude") : null,
      launch: model ? { model } : null,
      filePath: candidate.filePath,
      sourceMtimeMs: candidate.mtimeMs,
    });
    record.sizeBytes = candidate.size;
    record.configHome = candidate.configHome;
    record.recoveryOrigin = {
      startedBy: isClaudeSdkOriginTranscript(scan.prefix) ? "sdk" : "unknown",
      parentSessionId,
    };
    records.set(candidate.agentId, record);
  }
  return sortDiscoveryRecords([...records.values()], limit);
}

/**
 * The sessions DAEX ran, from the provider's own store: the top-level ones,
 * the children of one parent, or one by its exact id.
 */
export async function discoverRecoverableSessions(
  provider: ExternalSessionProvider,
  args: ExternalSessionDiscoveryArgs & { recovery: NonNullable<ExternalSessionDiscoveryArgs["recovery"]> },
): Promise<ExternalSessionDiscoveryRecord[]> {
  if (provider === "claude") {
    const child = parseClaudeChildSessionId(args.sessionId);
    if (child) return discoverClaudeChildren(args, child.parentSessionId, child.agentId);
    if (!args.sessionId && args.recovery.parentSessionId) {
      return discoverClaudeChildren(args, args.recovery.parentSessionId, null);
    }
  }
  return EXTERNAL_SESSION_DISCOVERERS[provider](args);
}
