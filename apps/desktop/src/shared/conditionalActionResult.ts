/**
 * Conditional reads for `run_ade_action` over a remote connection.
 *
 * A caller that sends `conditional: true` gets an `etag` on every large result.
 * Sending that etag back as `ifNoneMatch` on the same call makes the host
 * answer `notModified: true` without the result when it would have sent the
 * same bytes again; the caller reuses the copy it kept. The host still runs the
 * action, so only the transfer is saved. Older hosts ignore both fields and
 * always send the result; older callers never ask, so the host never hashes for
 * them.
 */
export const CONDITIONAL_ACTION_PARAM = "conditional";
export const CONDITIONAL_ACTION_IF_NONE_MATCH_PARAM = "ifNoneMatch";
/** Results shorter than this (as JSON) are sent as they are: not worth a hash or a kept copy. */
export const CONDITIONAL_ACTION_RESULT_MIN_CHARS = 1024;

/**
 * Domains whose reads are predominantly one-shot bulk/content fetches (diffs,
 * search results, artifact reads) that rarely repeat verbatim and would evict
 * re-polled list/status/summary entries from the 96-entry conditional cache.
 * Every domain here is validated against `ADE_ACTION_ACCESS` in `actionPolicy.test.ts`.
 */
export const NON_CONDITIONAL_DOMAINS: ReadonlySet<string> = new Set<string>([
  "diff",
  "search",
  "computer_use_artifacts",
]);

/**
 * Specific one-shot actions on otherwise re-polled domains that should not
 * request conditional ETags or occupy the conditional result cache.
 * Every entry here is validated against `ADE_ACTION_ACCESS` in `actionPolicy.test.ts`.
 */
export const NON_CONDITIONAL_ACTIONS: ReadonlySet<string> = new Set<string>([
  "file.readFile",
  "file.readFileRange",
  "file.searchText",
  "file.quickOpen",
  "file.blame",
  "file.listTreeChildren",
  "chat.getChatEventHistory",
  "chat.getChatEventHistoryPage",
  "chat.getMainTranscript",
  "chat.getSubagentTranscript",
  "chat.readTranscript",
  "chat.readTranscriptPage",
  "chat.readToolOutput",
  "chat.getImageDataUrl",
  "chat.getTurnFileDiff",
  "chat.openBundle",
  "chat.fileSearch",
  "chat.codexFuzzyFileSearch",
  "chat.listMentionSuggestions",
  "chat.getClaudeSessionMessages",
  "chat.getDeletedChatDetail",
  "git.getCommit",
  "git.getCommitMessage",
  "git.getFileHistory",
  "git.listCommitFiles",
  "git.listRecentCommits",
  "pr.getCheckLog",
  "pr.getDetail",
  "pr.getDetailBundle",
  "pr.getDetailByGithub",
  "pr.getFiles",
  "pr.getFilesByGithub",
  "pr.searchGithubPrs",
  "pr.searchMentionables",
  "terminal.read",
  "session.readTranscriptTail",
  "tests.getLogTail",
  "external-sessions.getDetail",
]);

/**
 * Whether a replay-safe read action benefits from conditional ETag caching
 * (re-polled lists, statuses, summaries, live frames). Excludes one-shot bulk
 * content/history/search/diff reads so they neither waste host SHA-1 hashing
 * nor evict hot re-polled reads from the 96-entry cache.
 */
export function isConditionalCacheableAction(domain: string, action: string): boolean {
  if (NON_CONDITIONAL_DOMAINS.has(domain)) return false;
  return !NON_CONDITIONAL_ACTIONS.has(`${domain}.${action}`);
}
