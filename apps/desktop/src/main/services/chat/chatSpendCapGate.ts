/**
 * Before a chat turn starts, enforce unattended sign-in rules even when no
 * spend cap is set. The spend cap check (ADE-233) runs next for the chat
 * service. A send (or a rerun) on an idle chat asks the cap; a steer into a
 * running turn never does, because a turn already running always finishes.
 *
 * - **Billing.** Dollar caps count only pay-per-use turns and percent caps
 *   only plan turns, so the check needs to know how the next turn bills. It
 *   is how the chat's last turn billed on the same route (provider, preset,
 *   key, login and model); after a switch, or before the first turn, it is
 *   what the chat's setup says, or unknown (which dollar caps count).
 * - **Answer.** Block: the message is refused in the chat with a "Spend cap
 *   reached" error and the turn ends failed. Warn: one notice per cap and
 *   period, and the turn runs. A cap that can't be read never stops work.
 */

import { randomUUID } from "node:crypto";
import { isNewWritingOfPerson } from "../../../shared/chatMessageAuthorship";
import { providerInstanceLaunchEnv } from "../../../shared/cliLaunch";
import type { AgentChatEvent, AgentChatSendArgs, AgentChatSession, AgentChatUsageAccount } from "../../../shared/types";
import type { ChatErrorPresentation } from "../../../shared/chatErrorPresentation";
import { billingOfAccount, type SpendCapBilling } from "../../../shared/spendCap";
import type { ProviderInstance } from "../../../shared/types/providerInstances";
import { providerInstanceHasAccount } from "../../../shared/types/providerInstances";
import { getModelDescriptorForPermissionMode } from "../../../shared/modelRegistry";
import { unattendedSubscriptionTurnRefusal } from "../bots/unattendedClaude";
import type { SpendCapDecision } from "../usage/budgetCapService";

type GateSession = Pick<AgentChatSession, "id" | "agentLaunched" | "provider" | "model" | "modelId" | "instanceId" | "presetId" | "credentialId" | "surface" | "identityKey" | "automationRunId" | "automationId" | "inheritedUnattended" | "orchestrationParentSessionId" | "launchedBySessionId" | "sideChatParentSessionId">;

type Lineage = Partial<GateSession>;

/** Older chats can predate the inherited flag. A parent alone does not imply unattended work. */
export function isUnattendedSession(
  session: Lineage,
  lookup?: (id: string) => Lineage | null | undefined,
  localScoutChats = false,
): boolean {
  const seen = new Set<string>();
  const pending = [session];
  while (pending.length) {
    const current = pending.pop()!;
    if (current.inheritedUnattended || current.identityKey === "cto" || current.surface === "automation"
      || current.automationId || current.automationRunId) return true;
    if (!lookup) continue;
    const launcher = current.launchedBySessionId?.trim();
    const sideParent = current.sideChatParentSessionId?.trim();
    for (const id of [current.orchestrationParentSessionId?.trim(), launcher, sideParent]) {
      if (!id || seen.has(id)) continue;
      const parent = lookup(id);
      // Orphan recovery can redirect reports to the project Scout long after
      // launch. Only ignore that reporting edge, never a launch, side chat or
      // inherited restriction. Another path may still reach this same Scout.
      // Saved chats before surfaces have a provider. A bare launch request
      // with just a parent id has no existing reporting relationship.
      const workChat = current.surface === "work" || (current.surface == null && !!current.provider);
      if (parent && workChat && id !== launcher && id !== sideParent
        && isLocalScoutChat(parent, localScoutChats)) continue;
      seen.add(id);
      if (parent) pending.push(parent);
    }
  }
  return false;
}

/** The chat service's spend cap hook (`budgetCapService.checkSpendCap`). */
export type ChatSpendCapCheck = (args: {
  surface: "chat" | "automation";
  provider: string;
  modelId?: string | null;
  billing: SpendCapBilling;
}) => Promise<SpendCapDecision>;

/** A Scout chat on an owned computer uses the normal chat sign-in. A
 * standalone automation (including work inherited from one) never does. */
export function isLocalScoutChat(session: Lineage, local: boolean): boolean {
  return local && session.identityKey === "cto" && session.surface !== "automation"
    && !session.automationRunId && !session.automationId && !session.inheritedUnattended
    && !session.orchestrationParentSessionId && !session.launchedBySessionId && !session.agentLaunched;
}

// The RPC host stamps the caller or the message origin. The automation
// service stamps its own runs. A display-only sentBy label is not provenance.
export function isAgentOrAutomationSend(sent: RefusedSend | null): boolean {
  const metadata = sent?.metadata;
  return Boolean(sent?.runtimeActor?.kind === "agent" || sent?.runtimeActor?.remoteMcp || metadata?.agentRelay
    || metadata?.remoteMcp || metadata?.spawnDispatch || metadata?.automationRun);
}

/** Only the host's MCP launch stamp and a new owner message can change this
 * root's billing context. A relay, automation or new MCP request never can
 * borrow the owner's turn. Null keeps the existing context for a retry. */
export function mcpWorkTurn(
  managed: { session: GateSession; mcpStartedWork?: true },
  sent: RefusedSend | null,
  local: boolean,
): "owner" | "unattended" | null {
  if (!managed.mcpStartedWork || !sent) return null;
  const { session } = managed;
  if (!local || sent.runtimeActor || isAgentOrAutomationSend(sent)) return "unattended";
  if (sent.sentByUser !== true || !isNewWritingOfPerson(sent.metadata) || session.surface !== "work"
    || session.orchestrationParentSessionId || session.launchedBySessionId || session.sideChatParentSessionId
    || session.identityKey || session.automationId || session.automationRunId) return null;
  return "owner";
}

export type ChatSpendCapGateDeps<M extends { session: GateSession }> = {
  localScoutChats?: boolean;
  lookupParent?: (id: string) => Lineage | null | undefined;
  check: ChatSpendCapCheck | null | undefined;
  logger: { info: (event: string, meta?: Record<string, unknown>) => void; warn: (event: string, meta?: Record<string, unknown>) => void };
  /** The chat's harness preset launch plan, or null with none. */
  resolveLaunchPlan: (managed: M) => { instanceId?: string | null; env?: NodeJS.ProcessEnv; codexConfigToml?: string } | null;
  /** The provider login a Claude or Codex chat runs on. */
  lookupInstance: (provider: "claude" | "codex", instanceId: string | null) => ProviderInstance | null | undefined;
  emitEvent: (managed: M, event: AgentChatEvent) => void;
  emitRefusedUserMessage: (managed: M, sent: RefusedSend, turnId: string) => void;
  persist: (managed: M) => void;
  env?: NodeJS.ProcessEnv;
};

export type RefusedSend = Pick<AgentChatSendArgs, "runtimeActor" | "sentByUser" | "text" | "displayText" | "attachments" | "contextAttachments" | "metadata">;

const MAX_REMEMBERED_SESSIONS = 2_000;
const MAX_SHOWN_WARNINGS = 256;

/** The route a chat's turn takes: a turn's billing holds for the next one only on the same route. */
function routeOf(session: GateSession): string {
  return [session.provider, session.presetId ?? "", session.credentialId ?? "", session.instanceId ?? "", session.modelId ?? session.model ?? ""].join("\u0000");
}

export function createChatSpendCapGate<M extends { session: GateSession; laneWorktreePath?: string }>(deps: ChatSpendCapGateDeps<M>) {
  const env = deps.env ?? process.env;
  const lastBilling = new Map<string, { route: string; billing: SpendCapBilling | "free" }>();
  const shownWarnings = new Set<string>();

  /**
   * How a chat with no turn on its current route will bill, when its setup
   * already says: a local model is free; a harness preset on a key (no login) pays per use; a Claude
   * or Codex chat on a signed-in login with no redirected endpoint runs on
   * the plan. Anything else is unknown.
   */
  const billingFromSetup = (managed: M): SpendCapBilling | "free" => {
    try {
      const modelRef = managed.session.modelId ?? managed.session.model ?? "";
      const auth = modelRef ? getModelDescriptorForPermissionMode(modelRef)?.authTypes : undefined;
      if (auth?.length && auth.every((type) => type === "local")) return "free";
      const plan = deps.resolveLaunchPlan(managed);
      if (plan && !plan.instanceId) return "pay_per_use";
      const sessionProvider = managed.session.provider;
      const provider = sessionProvider === "claude" ? "claude" : sessionProvider === "codex" ? "codex" : null;
      if (!provider) return "unknown";
      if (provider === "claude" && (env.ANTHROPIC_BASE_URL?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim() || env.ANTHROPIC_API_KEY?.trim())) return "unknown";
      if (provider === "codex" && env.OPENAI_API_KEY?.trim()) return "unknown";
      const instance = deps.lookupInstance(provider, plan?.instanceId ?? managed.session.instanceId ?? null);
      return instance && providerInstanceHasAccount(instance) ? "plan" : "unknown";
    } catch (error) {
      deps.logger.warn("agent_chat.spend_cap_billing_unknown", { sessionId: managed.session.id, error: error instanceof Error ? error.message : String(error) });
      return "unknown";
    }
  };

  const billingFor = (managed: M): SpendCapBilling | "free" => {
    const held = lastBilling.get(managed.session.id);
    return held && held.route === routeOf(managed.session) ? held.billing : billingFromSetup(managed);
  };

  function refuseTurn(managed: M, sent: RefusedSend | null, message: string, cap?: SpendCapDecision): string {
    const turnId = randomUUID();
    if (sent) deps.emitRefusedUserMessage(managed, sent, turnId);
    deps.logger.info(cap ? "agent_chat.spend_cap_refused_turn" : "agent_chat.unattended_claude_refused", { sessionId: managed.session.id, turnId, capSource: cap?.capSource });
    const presentation: ChatErrorPresentation = cap ? {
      title: "Spend cap reached",
      body: message,
      nextAction: "Change the spend cap in Settings › Usage, then send again.",
    } : { title: "Choose another sign-in for unattended work", body: message };
    deps.emitEvent(managed, {
      type: "error",
      message,
      errorInfo: {
        category: cap ? "budget" : "auth",
        provider: managed.session.provider,
        model: managed.session.model,
        presentation,
      },
      turnId,
    });
    deps.emitEvent(managed, { type: "status", turnStatus: "failed", message, turnId });
    deps.emitEvent(managed, {
      type: "done",
      turnId,
      status: "failed",
      model: managed.session.model,
      ...(managed.session.modelId ? { modelId: managed.session.modelId } : {}),
    });
    deps.persist(managed);
    return message;
  }

  // Background sends and steers also need this decision. They must not emit
  // a second failed turn or end the person's running turn on a refusal.
  async function unattendedRefusal(managed: M, sent: RefusedSend | null): Promise<string | null> {
    // This pre-turn check sees the final route, including resumed Scouts
    // and fallbacks. A wake or rule bound to a normal chat is still that
    // chat, so scheduledWake and message metadata alone never trigger it.
    const session = managed.session;
    const unattendedProvider = session.provider === "claude"
      ? "claude"
      : session.provider === "codex"
        ? "codex"
        : null;
    // The Scout exemption covers the person's own sends to their local Scout.
    // An automation or agent send is not theirs, so it gets no exemption and
    // falls through to the lineage check below (a Scout is unattended by identity).
    const localScoutChats = deps.localScoutChats === true && !isAgentOrAutomationSend(sent);
    const mcpTurn = mcpWorkTurn(managed, sent, deps.localScoutChats === true);
    if (unattendedProvider && mcpTurn !== "owner" && !isLocalScoutChat(session, localScoutChats)
      && (mcpTurn === "unattended" || isUnattendedSession(session, deps.lookupParent, localScoutChats))) {
      const plan = deps.resolveLaunchPlan(managed);
      const instance = deps.lookupInstance(unattendedProvider, plan?.instanceId ?? session.instanceId ?? null);
      return unattendedSubscriptionTurnRefusal(unattendedProvider, {
        ...env,
        ...providerInstanceLaunchEnv(unattendedProvider, instance),
        ...plan?.env,
      }, managed.laneWorktreePath, { codexConfigToml: plan?.codexConfigToml });
    }
    return null;
  }

  return {
    unattendedRefusal,
    /** A turn settled: how it billed holds for the chat's next turn on the same route. */
    noteSettledTurn(managed: M, account: AgentChatUsageAccount | null | undefined): void {
      const id = managed.session.id;
      lastBilling.delete(id);
      lastBilling.set(id, { route: routeOf(managed.session), billing: billingOfAccount(account) });
      while (lastBilling.size > MAX_REMEMBERED_SESSIONS) {
        const oldest = lastBilling.keys().next().value;
        if (oldest === undefined) break;
        lastBilling.delete(oldest);
      }
    },

    /**
     * Asks the cap before a turn starts. Returns the refusal message when the
     * cap blocks (the chat already shows it), else null. Never throws.
     */
    async refuse(managed: M, sent: RefusedSend | null): Promise<string | null> {
      const refusal = await unattendedRefusal(managed, sent);
      if (refusal) return refuseTurn(managed, sent, refusal);
      if (!deps.check) return null;
      const billing = billingFor(managed);
      // A local model is free and never capped.
      if (billing === "free") return null;
      let decision: SpendCapDecision;
      try {
        decision = await deps.check({
          surface: managed.session.surface === "automation" || managed.session.surface === "verify" ? "automation" : "chat",
          provider: managed.session.provider ?? "any",
          modelId: managed.session.modelId ?? managed.session.model ?? null,
          billing,
        });
      } catch (error) {
        deps.logger.warn("agent_chat.spend_cap_check_failed", { sessionId: managed.session.id, error: error instanceof Error ? error.message : String(error) });
        return null;
      }
      if (decision.action === "warn" && decision.message && decision.noticeKey && !shownWarnings.has(decision.noticeKey)) {
        shownWarnings.add(decision.noticeKey);
        if (shownWarnings.size > MAX_SHOWN_WARNINGS) {
          const oldest = shownWarnings.values().next().value;
          if (oldest !== undefined) shownWarnings.delete(oldest);
        }
        deps.emitEvent(managed, { type: "system_notice", noticeKind: "warning", severity: "warning", message: decision.message });
      }
      if (decision.action !== "block" || !decision.message) return null;
      return refuseTurn(managed, sent, decision.message, decision);
    },
  };
}
