import { decodeMentionConnection } from "../../shared/mentionConnection";
import { getModelById } from "../../shared/modelRegistry";
import { modelLabel } from "./connectionModelLabel";

/** A transcript can outlive its machine or key. Only describe what the
 * original selection tells us, without looking up another account's labels. */
export function connectionMentionDisplay(id: string) {
  const pick = decodeMentionConnection(id);
  if (!pick) return null;
  const account = pick.id.startsWith("account:");
  const route = account ? "Sign-in"
    : pick.source === "opencode-go" ? "Go"
    : pick.source === "opencode" ? "Zen pay-as-you-go"
    : pick.source === "openrouter" ? "OpenRouter"
    : "API key";
  const name = pick.id.startsWith("api:") ? modelLabel(pick.modelId)
    : getModelById(pick.modelId)?.displayName ?? modelLabel(pick.modelId);
  return { name, route, provider: pick.harness };
}
