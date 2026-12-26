import os from "node:os";
import type { AgentChatSessionSummary, AgentChatTranscriptEntry } from "../../../shared/types";
import { BRAND } from "../../../shared/brand";
import { userMessageTextWithReview } from "../../../shared/threadComments";
import { redactSecrets } from "../shared/utils";

export const MAX_PR_TRANSCRIPT_GIST_SESSIONS = 20;
export const MAX_PR_TRANSCRIPT_GIST_CHARS = 240_000;

export type PrTranscriptGistContext = {
  repoOwner: string;
  repoName: string;
  prNumber: number;
  githubUrl: string;
  laneId: string;
  laneName: string;
  projectRoot?: string | null;
  worktreePath?: string | null;
  exportedAt: string;
  session: AgentChatSessionSummary;
  entries: AgentChatTranscriptEntry[];
};

function sanitizeLocalPaths(text: string, roots: readonly string[]): string {
  let out = text;
  // Sort longest first so a worktree path under projectRoot/homedir is replaced
  // before its shorter prefix.
  const uniqueRoots = [...new Set(roots.map((r) => r.trim().replace(/[\\/]+$/, "")).filter((r) => r.length > 1))]
    .sort((a, b) => b.length - a.length);
  for (const root of uniqueRoots) {
    const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const replacement = root === os.homedir().replace(/[\\/]+$/, "") ? "~" : "<workspace>";
    out = out.replace(new RegExp(escaped, "g"), replacement);
    if (root.includes("\\")) {
      const forward = root.replace(/\\/g, "/");
      const forwardEscaped = forward.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(forwardEscaped, "g"), replacement);
    }
  }
  return out;
}

function sanitizeForGist(text: string, localRoots: readonly string[]): string {
  return redactSecrets(sanitizeLocalPaths(text, localRoots));
}

function localRootsForContext(context: {
  worktreePath?: string | null;
  projectRoot?: string | null;
}): string[] {
  const localRoots: string[] = [];
  if (context.worktreePath) localRoots.push(context.worktreePath);
  if (context.projectRoot) localRoots.push(context.projectRoot);
  const home = os.homedir();
  if (home) localRoots.push(home);
  return localRoots;
}

export function formatPrTranscriptGistMarkdown(context: PrTranscriptGistContext): string {
  const localRoots = localRootsForContext(context);

  const sessionTitle = sanitizeForGist(inlineText(context.session.title) || defaultSessionTitle(context.session), localRoots);
  const laneLabel = sanitizeForGist(inlineText(context.laneName) || context.laneId, localRoots);
  const lines: string[] = [
    `# ${escapeHeading(sessionTitle)}`,
    "",
    `- Repository: \`${context.repoOwner}/${context.repoName}\``,
    `- Pull request: [#${context.prNumber}](${context.githubUrl})`,
    `- Lane: ${laneLabel} (\`${context.laneId}\`)`,
    `- Session: \`${context.session.sessionId}\``,
    `- Provider: ${inlineText(context.session.provider) || "unknown"}`,
    `- Model: ${inlineText(context.session.model || context.session.modelId) || "unknown"}`,
    `- Exported: ${context.exportedAt}`,
    "- Visibility: secret gist (link-accessible)",
    "",
    "## Transcript",
    "",
  ];

  if (!context.entries.length) {
    lines.push("_No user or assistant transcript entries were captured for this session._");
  } else {
    context.entries.forEach((entry, index) => {
      const role = entry.role === "user" ? "User" : "Assistant";
      const timestamp = inlineText(entry.timestamp);
      lines.push(`### ${role}${timestamp ? ` - ${timestamp}` : ""}`);
      lines.push("");
      const rawText = (entry.role === "user" ? userMessageTextWithReview(entry) : entry.text).trim();
      const text = rawText ? sanitizeForGist(rawText, localRoots) : "";
      lines.push(text || "_Empty message._");
      if (index < context.entries.length - 1) lines.push("");
    });
  }

  return truncateMarkdown(lines.join("\n").trimEnd() + "\n");
}

export function transcriptGistDescription(context: {
  repoOwner: string;
  repoName: string;
  prNumber: number;
  projectRoot?: string | null;
  worktreePath?: string | null;
  session: Pick<AgentChatSessionSummary, "title" | "sessionId">;
}): string {
  const title = sanitizeForGist(
    inlineText(context.session.title) || context.session.sessionId,
    localRootsForContext(context),
  );
  return `${BRAND.NAME} chat transcript for ${context.repoOwner}/${context.repoName}#${context.prNumber}: ${title}`;
}

export function transcriptGistLinkTitle(
  session: Pick<AgentChatSessionSummary, "title" | "provider" | "sessionId">,
  context: { projectRoot?: string | null; worktreePath?: string | null } = {},
): string {
  const title = sanitizeForGist(
    inlineText(session.title) || defaultSessionTitle(session),
    localRootsForContext(context),
  );
  const provider = inlineText(session.provider);
  return provider ? `${title} (${provider})` : title;
}

function defaultSessionTitle(session: Pick<AgentChatSessionSummary, "provider" | "sessionId">): string {
  const provider = inlineText(session.provider);
  return provider ? `${provider} chat ${session.sessionId.slice(0, 8)}` : `${BRAND.NAME} chat ${session.sessionId.slice(0, 8)}`;
}

function inlineText(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function escapeHeading(value: string): string {
  return value.replace(/^#+\s*/g, "").trim() || `${BRAND.NAME} chat transcript`;
}

function truncateMarkdown(value: string): string {
  if (value.length <= MAX_PR_TRANSCRIPT_GIST_CHARS) return value;
  return `${value.slice(0, MAX_PR_TRANSCRIPT_GIST_CHARS - 96).trimEnd()}\n\n_Transcript truncated by ${BRAND.NAME} before gist publication._\n`;
}
