import type {
  AgentChatContextAttachment,
  AgentChatFileRef,
  AppControlContextItem,
  BuiltInBrowserContextItem,
  IosElementContextItem,
} from "../../../shared/types";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";

/** A Work or Personal draft a Home send displaced: its words, files and every context item. */
export type StashedPreHandoffDraft = {
  id: string;
  modelId?: string;
  payer?: import("./workDraftConnections").WorkDraftPayer;
  text: string;
  attachments: AgentChatFileRef[];
  contextAttachments: AgentChatContextAttachment[];
  iosElementContextItems: IosElementContextItem[];
  appControlContextItems: AppControlContextItem[];
  builtInBrowserContextItems: BuiltInBrowserContextItem[];
};

// Per scope, a stack: a later blocked send never overwrites an earlier
// recoverable draft. Memory only, for drafts Saved Drafts could not keep whole.
const stashedByKey = new Map<string, StashedPreHandoffDraft[]>();
let stashSeq = 0;

// Another account's drafts never restore into this one's next chat.
registerAccountOwnedCache("homeHandoffDraftStash", () => stashedByKey.clear());

export function nextStashedPreHandoffDraftId(): string {
  stashSeq += 1;
  return `stash-${stashSeq}`;
}

export function pushStashedPreHandoffDraft(key: string, snapshot: StashedPreHandoffDraft): void {
  const stack = stashedByKey.get(key);
  if (stack) stack.push(snapshot);
  else stashedByKey.set(key, [snapshot]);
}

export function removeStashedPreHandoffDraft(key: string, snapshotId: string): StashedPreHandoffDraft | null {
  const stack = stashedByKey.get(key);
  if (!stack) return null;
  const index = stack.findIndex((entry) => entry.id === snapshotId);
  if (index < 0) return null;
  const [removed] = stack.splice(index, 1);
  if (stack.length === 0) stashedByKey.delete(key);
  return removed ?? null;
}

export function popStashedPreHandoffDraft(key: string): StashedPreHandoffDraft | null {
  const stack = stashedByKey.get(key);
  if (!stack) return null;
  const popped = stack.pop() ?? null;
  if (stack.length === 0) stashedByKey.delete(key);
  return popped;
}
