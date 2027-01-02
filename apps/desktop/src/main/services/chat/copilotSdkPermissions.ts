import type { PermissionRequestResult } from "@microsoft/copilot-sdk";
import { asRecord as record, toOptionalString as text } from "../shared/utils";
import { shellCommandIsReadOnly, shellCommandIsReadOnlyOnPlatform, type ReadOnlyShellOptions } from "./readOnlyShellCommand";
import { QUESTION_DECLINED_MODEL_MESSAGE, QUESTION_UNANSWERED_MODEL_MESSAGE } from "../../../shared/pendingInputAnswers";
import { nativeAnswerText, nativeQuestionAnswers } from "./nativeQuestionAnswers";
import {
  evaluateMcpToolApprovalPolicy,
  evaluatePermissionPolicy,
  type PermissionPolicyDecision,
  type PermissionPolicyPlatform,
} from "../../../shared/permissionPolicy";
import type { AgentChatPermissionPolicy } from "../../../shared/types/chat";

/**
 * Copilot's reply to its `ask_user` tool from one card answer. Copilot's
 * user-input answer has no refusal field: whatever `answer` holds reaches the
 * model as what the user said. So a decline is said in words, as DAEX tells
 * every other provider, and never looks like an answer the user left empty.
 * A card closed without a decision (a Stop, a timeout) says it went unanswered.
 */
export function copilotUserInputReply(
  response: {
    decision: string;
    answers: Record<string, string[]>;
    rawAnswers?: Record<string, string | string[]>;
    responseText: string | null;
    timedOut?: boolean;
  },
  questionId: string,
  choices: readonly string[],
): { answer: string; wasFreeform: boolean; answeredByPerson: boolean } {
  if (response.decision === "decline") {
    return { answer: QUESTION_DECLINED_MODEL_MESSAGE, wasFreeform: true, answeredByPerson: false };
  }
  if (response.decision === "cancel" || response.timedOut === true) {
    return { answer: QUESTION_UNANSWERED_MODEL_MESSAGE, wasFreeform: true, answeredByPerson: false };
  }
  const part = nativeQuestionAnswers([{ id: questionId, choices, maxSelections: 1 }], response)[0]!;
  return { answer: nativeAnswerText(part), wasFreeform: !part.picks.length || !!part.notes.length, answeredByPerson: true };
}

type SessionApproval = Extract<PermissionRequestResult, { kind: "approve-for-session" }>;

/**
 * The "Allow for this session" answer Copilot can remember for one permission
 * prompt (`permission.requested`'s `promptRequest`), or null when Copilot says
 * it cannot offer one. The rule names what is remembered: the command
 * identifiers, the MCP tool, the URL's domain. A bare answer without it leaves
 * Copilot nothing to match the next request against.
 *
 * With no prompt at all (an older runtime) there is nothing to scope the rule
 * to, so no session option is offered.
 */
export function copilotSessionApproval(promptRequest: unknown): SessionApproval | null {
  const prompt = record(promptRequest);
  if (!prompt) return null;
  switch (prompt.kind) {
    case "commands": {
      const ids = Array.isArray(prompt.commandIdentifiers)
        ? prompt.commandIdentifiers.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [];
      return prompt.canOfferSessionApproval === true && ids.length
        ? { kind: "approve-for-session", approval: { kind: "commands", commandIdentifiers: ids } }
        : null;
    }
    case "write":
      return prompt.canOfferSessionApproval === true ? { kind: "approve-for-session", approval: { kind: "write" } } : null;
    case "read":
      return { kind: "approve-for-session", approval: { kind: "read" } };
    case "memory":
      return { kind: "approve-for-session", approval: { kind: "memory" } };
    case "mcp": {
      // A null toolName approves the whole server, which this per-tool prompt never offers.
      const serverName = text(prompt.serverName);
      const toolName = text(prompt.toolName);
      return serverName && toolName ? { kind: "approve-for-session", approval: { kind: "mcp", serverName, toolName } } : null;
    }
    case "custom-tool": {
      const toolName = text(prompt.toolName);
      return toolName ? { kind: "approve-for-session", approval: { kind: "custom-tool", toolName } } : null;
    }
    case "url": {
      try {
        const domain = new URL(String(prompt.url)).hostname;
        return domain ? { kind: "approve-for-session", domain } : null;
      } catch {
        return null;
      }
    }
    case "extension-management": {
      const operation = text(prompt.operation);
      return { kind: "approve-for-session", approval: { kind: "extension-management", ...(operation ? { operation } : {}) } };
    }
    // An extension asking to start (SDK 2 folds the old capability consent into it).
    case "extension-launch": {
      const extensionName = text(prompt.extensionName);
      return extensionName ? { kind: "approve-for-session", approval: { kind: "extension-launch", extensionName } } : null;
    }
    case "workflow": {
      const approvalKey = text(prompt.approvalKey);
      return prompt.canPersistApproval === true && approvalKey
        ? { kind: "approve-for-session", approval: { kind: "workflow", approvalKey } }
        : null;
    }
    // Path grants, hook prompts and extension env access get no session rule here.
    default:
      return null;
  }
}

/**
 * The broader "Allow for this session" a URL prompt can offer: Copilot's
 * `parentDomainPattern` (runtime 1.0.112+), a wildcard over the site's
 * registrable domain and its subdomains such as `https://*.example.com`,
 * returned as the approval's domain. Copilot leaves it out where it is not
 * safe (IP addresses, private names, public suffixes, sandbox bypass), and
 * then so does ADE. Session-only: Copilot never saves it.
 */
export function copilotParentDomainApproval(promptRequest: unknown): SessionApproval | null {
  const prompt = record(promptRequest);
  if (!prompt || prompt.kind !== "url") return null;
  const pattern = text(prompt.parentDomainPattern);
  return pattern ? { kind: "approve-for-session", domain: pattern } : null;
}

/**
 * The option label for a session approval, naming what it covers: Copilot's
 * `read`, `write` and `memory` rules cover every request of that kind for the
 * rest of the session, not only the one on the card. A Copilot session is the
 * chat, so the label says "for this chat", as every card's chat-wide answer does.
 */
export function copilotSessionApprovalLabel(approval: SessionApproval): string {
  // A parent-domain pattern reads without its default `https://`.
  if (approval.domain) return `Allow ${approval.domain.replace(/^https:\/\//, "")} for this chat`;
  const rule = approval.approval;
  switch (rule?.kind) {
    case "commands":
      return "Allow these commands for this chat";
    case "write":
      return "Allow all file edits for this chat";
    case "read":
      return "Allow all file reads for this chat";
    case "memory":
      return "Allow memory updates for this chat";
    case "mcp":
    case "custom-tool":
      return rule.toolName ? `Allow ${rule.toolName} for this chat` : "Allow for this chat";
    default:
      return "Allow for this chat";
  }
}

/**
 * Whether a Copilot shell request only reads, so a manual mode runs it without
 * a card. Runtime 1.0.119+ marks the requests it would have run unasked
 * `readOnly` (1.0.117 never did). Its PowerShell parser marks none (runtime
 * 1.0.120 on Windows: `git status`, `ls`, `Get-Content` all `readOnly:
 * false`), so a PowerShell request is judged by DAEX's own PowerShell reader,
 * which refuses provider paths such as `env:`. A write redirection never
 * counts. Only shell requests: an MCP request's `readOnly` is the tool's own claim.
 *
 * The runtime's mark covers only what still needs approval, so a command whose
 * writing part was allowed for the session can carry it. Plan mode must not
 * write at all, and asks before every command, so there only DAEX's reader decides.
 * A side chat's own status (`daex chat note`) is no read (`refuseOwnStatus`).
 */
export function copilotShellRequestReadsOnly(request: Record<string, unknown>, planMode: boolean, chatFolder: string, refuseOwnStatus: ReadOnlyShellOptions["refuseOwnStatus"] = false): boolean {
  if (request.kind !== "shell" || request.hasWriteFileRedirection === true) return false;
  if (!planMode && (request.readOnly === true || record(request.promptRequest)?.readOnly === true)) return true;
  const folder = { ...copilotShellFolder(request, chatFolder), refuseOwnStatus };
  if (request.shellType === "powershell") return shellCommandIsReadOnly(request.fullCommandText, "powershell", folder);
  return planMode && shellCommandIsReadOnlyOnPlatform(request.fullCommandText, process.platform, folder);
}

/**
 * The folder a Copilot command runs in. "Each command runs in a fresh process
 * that starts in the session working directory", so a `cd` moves no later one
 * (the text of the runtime in SDK 2.0.12, and measured). It declares
 * `resolvedWorkingDirectory` for the folder but did not send it there.
 */
function copilotShellFolder(request: Record<string, unknown>, chatFolder: string): ReadOnlyShellOptions {
  return { cwd: text(request.resolvedWorkingDirectory) ?? chatFolder, root: chatFolder };
}

/**
 * A shell request's command as the approval card reads it (`agentCard.ts`):
 * the full command, Copilot's own `commandSummary` of a long one (SDK 2.0.16),
 * and else the `intention` the agent wrote for it. The summary is for the
 * person only: Copilot says it may be incomplete and is no safety verdict, so
 * nothing here decides on it.
 */
export function copilotCommandCardMetadata(request: Record<string, unknown>): Record<string, unknown> {
  // The command exactly as it runs: `text` would trim it.
  const command = request.fullCommandText;
  if (request.kind !== "shell" || typeof command !== "string" || !command.trim()) return {};
  const commandSummary = text(request.commandSummary);
  const intention = text(request.intention);
  return {
    input: { command, ...(intention ? { description: intention } : {}) },
    ...(commandSummary ? { commandSummary } : {}),
  };
}

function isAbsoluteAnyPlatform(candidate: string): boolean {
  return candidate.startsWith("/") || candidate.startsWith("\\\\") || /^[A-Za-z]:[\\/]/.test(candidate);
}

function copilotRequestPaths(request: Record<string, unknown>, prompt: Record<string, unknown> | null): string[] {
  const paths: string[] = [];
  const push = (value: unknown): void => {
    const candidate = text(value);
    if (candidate && !paths.includes(candidate)) paths.push(candidate);
  };
  const resolved = text(request.resolvedPath) ?? text(prompt?.resolvedPath);
  if (resolved) push(resolved);
  // Keep absolute fileName/path alongside resolvedPath so a symlink inside
  // sandboxRoot pointing outside fails containment; drop a relative fileName
  // when resolvedPath already gives its canonical location (no cwd is passed).
  for (const raw of [request.fileName, request.path, prompt?.fileName, prompt?.path]) {
    const candidate = text(raw);
    if (!candidate) continue;
    if (!resolved || isAbsoluteAnyPlatform(candidate)) push(candidate);
  }
  for (const list of [request.paths, prompt?.paths]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) push(entry);
  }
  for (const edits of [request.fileEdits, prompt?.fileEdits]) {
    if (!Array.isArray(edits)) continue;
    for (const entry of edits) {
      const edit = record(entry);
      push(record(edit?.before)?.path);
      push(record(edit?.after)?.path);
    }
  }
  return paths;
}

/**
 * Evaluates a host `permissionPolicy` (pre-approved tools, auto-approved MCP
 * servers, denied tools, and `sandboxRoot` file containment) for a Copilot
 * permission request.
 *
 * Mirrors Claude's `canUseTool` rules:
 * - Never passes `cwd` to `sandboxRoot`, so a shell command inside the lane
 *   worktree is not silently allowed unless explicitly named in `allowedTools`.
 * - Includes `resolvedPath` and `fileEdits` targets so symlink and rename
 *   escapes cannot bypass `sandboxRoot`, and never auto-approves an explicit
 *   `requestSandboxBypass` escalation.
 * - For MCP requests without a tool name, delegates to
 *   `evaluateMcpToolApprovalPolicy` so partial denies stay on the refusing side
 *   and single-tool rules never over-allow the whole server.
 * - For non-MCP requests carrying a `toolName` distinct from `kind`, evaluates
 *   both names with deny-takes-precedence so `deniedTools: ["shell"]` cannot
 *   be shadowed by a tool name like `"bash"`.
 * - In `plan` mode, never turns a mutating request into `"allow"` (only reads
 *   and DAEX-verified read-only shell commands may auto-approve).
 */
export function evaluateCopilotPermissionPolicy(
  policy: AgentChatPermissionPolicy,
  request: Record<string, unknown>,
  prompt: Record<string, unknown> | null,
  options: {
    planMode?: boolean;
    platform?: PermissionPolicyPlatform;
    /** The chat's folder. Without it, no shell command counts as a read. */
    chatFolder?: string;
    /** A side chat: its own status commands do not count as reads either. */
    refuseOwnStatus?: ReadOnlyShellOptions["refuseOwnStatus"];
    /** Real-filesystem path resolver (symlink-aware). Returns canonical path inside `sandboxRoot` or null on escape. */
    resolvePath?: (sandboxRoot: string, candidate: string) => string | null;
  } = {},
): PermissionPolicyDecision {
  const kind = text(request.kind) ?? text(prompt?.kind) ?? "tool";
  const rawToolName = text(request.toolName) ?? text(prompt?.toolName) ?? null;
  const rawPaths = copilotRequestPaths(request, prompt);
  let effectivePolicy = policy;
  let paths = rawPaths;
  if (policy.sandboxRoot && options.resolvePath && rawPaths.length > 0) {
    const resolved: string[] = [];
    let escaped = false;
    for (const candidate of rawPaths) {
      const real = options.resolvePath(policy.sandboxRoot, candidate);
      if (!real) {
        escaped = true;
        break;
      }
      resolved.push(real);
    }
    if (escaped) {
      // Symlink or unresolvable target escapes sandboxRoot: drop sandboxRoot
      // containment so only explicit allowedTools/deniedTools/fallback decide.
      effectivePolicy = { ...policy, sandboxRoot: undefined };
      paths = [];
    } else {
      paths = resolved;
    }
  }
  const evalOne = (toolName: string, activePolicy: AgentChatPermissionPolicy = effectivePolicy): PermissionPolicyDecision =>
    evaluatePermissionPolicy(activePolicy, {
      toolName,
      provider: "copilot",
      paths,
      ...(options.platform ? { platform: options.platform } : {}),
    });

  let decision: PermissionPolicyDecision;
  if (kind === "mcp") {
    const serverName = text(request.serverName) ?? text(prompt?.serverName);
    decision = serverName
      ? (rawToolName ? evalOne(`mcp:${serverName}:${rawToolName}`) : evaluateMcpToolApprovalPolicy(effectivePolicy, serverName, null))
      : evalOne(rawToolName ?? "mcp");
  } else if (rawToolName && rawToolName.toLowerCase() !== kind.toLowerCase()) {
    // Evaluate explicit deny/allow rules across both `toolName` and `kind`
    // without letting `fallback: "deny"` on the secondary alias reject a tool
    // explicitly allowed under the primary name; apply `fallback` only when
    // neither name matched an explicit rule.
    const explicitPolicy: AgentChatPermissionPolicy = { ...effectivePolicy, fallback: "ask" };
    const verdicts = [rawToolName, kind].map((name) => evalOne(name, explicitPolicy));
    if (verdicts.includes("deny")) decision = "deny";
    else if (verdicts.includes("allow")) decision = "allow";
    else decision = effectivePolicy.fallback === "deny" ? "deny" : "ask";
  } else {
    decision = evalOne(rawToolName ?? kind);
  }

  if (decision === "allow" && (request.requestSandboxBypass === true || prompt?.requestSandboxBypass === true)) {
    return "ask";
  }
  if (decision === "allow" && options.planMode) {
    const readOnly = kind === "read" || copilotShellRequestReadsOnly(request, true, options.chatFolder ?? "", options.refuseOwnStatus);
    if (!readOnly) return "ask";
  }

  return decision;
}
