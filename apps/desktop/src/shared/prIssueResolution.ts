import type { PrComment } from "./types";

const NOISY_ISSUE_COMMENT_AUTHORS = new Set(["vercel", "vercel[bot]", "mintlify", "mintlify[bot]"]);

const NOISY_ISSUE_COMMENT_PATTERNS = [
  /\[vc\]:/i,
  /mintlify-preview/i,
  /this is an auto-generated comment/i,
  /<!--\s*capy:auto-review-spend-limit\s*-->/i,
  /\bcapy auto-review is paused\b/i,
  /pre-merge checks/i,
  /thanks for using \[coderabbit\]/i,
  /<!-- internal state/i,
  /walkthrough/i,
  /@codex review/i,
  /^@(copilot|coderabbitai|greptile|codex)\s+review\b/i,
  /\bship-lane handoff\b/i,
  /\bclear-to-merge\b/i,
  /\bci green\b/i,
];

export function isActionablePrIssueComment(comment: PrComment): boolean {
  if (comment.source !== "issue") return false;
  const author = comment.author.trim().toLowerCase();
  const body = (comment.body ?? "").trim();
  if (!body) return false;
  if (NOISY_ISSUE_COMMENT_AUTHORS.has(author)) return false;
  return !NOISY_ISSUE_COMMENT_PATTERNS.some((pattern) => pattern.test(body));
}
