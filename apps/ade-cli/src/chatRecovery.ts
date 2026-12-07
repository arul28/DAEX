import {
  isUnsupportedAgentChatRecoveryActionError,
  type AgentChatRecoverCodexTurnArgs,
  type AgentChatRecoverTurnArgs,
} from "../../desktop/src/shared/types/chat";

export {
  isUnsupportedAgentChatRecoveryActionError as isUnsupportedRecoveryActionError,
};

/** `resume_turn` has no legacy twin, so it is never sent the legacy way. */
export const LEGACY_RECOVERY_ACTION_BY_NEUTRAL: Readonly<Record<
  Exclude<AgentChatRecoverTurnArgs["action"], "resume_turn">,
  AgentChatRecoverCodexTurnArgs["action"]
>> = {
  wait: "wait",
  nudge: "steer",
  retry_same_runtime: "interrupt_retry_same_thread",
  restart_resume: "restart_resume_thread",
};
