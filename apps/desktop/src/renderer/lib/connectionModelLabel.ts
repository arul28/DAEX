import { getModelById } from "../../shared/modelRegistry";
import { decodeOpenCodeRegistryId } from "../../shared/opencodeProviders";

const NAME_WORDS: Record<string, string> = {
  gpt: "GPT", glm: "GLM", oss: "OSS", deepseek: "DeepSeek", ai: "AI", vl: "VL", moe: "MoE", qwq: "QwQ",
};

/** Display only. Requests and saved choices always use the exact ID. */
export function modelLabel(id: string): string {
  const known = getModelById(id);
  // A registry alias can point at a different product on a saved endpoint.
  // Keep suffixes such as "-codex" so the two rows remain distinguishable.
  if (known?.id === id && known.displayName !== id && !known.openCodeProviderId) return known.displayName;
  const raw = decodeOpenCodeRegistryId(id)?.openCodeModelId ?? id;
  const tail = raw.split("/").pop() ?? raw;
  const date = tail.match(/-(\d{4}-\d{2}-\d{2})$/)?.[1];
  const name = date ? tail.slice(0, -date.length - 1) : tail;
  const words: string[] = [];
  for (const part of name.split(/[-_]+/).filter(Boolean)) {
    const last = words[words.length - 1];
    // `claude-haiku-4-5` is 4.5. A date stamp stays its own word.
    if (last !== undefined && /^\d{1,2}$/.test(part) && /(^|[^\d.])\d{1,2}$/.test(last)) words[words.length - 1] = `${last}.${part}`;
    else {
      const lower = part.toLowerCase();
      words.push(Object.hasOwn(NAME_WORDS, lower) ? NAME_WORDS[lower]! : part.charAt(0).toUpperCase() + part.slice(1));
    }
  }
  if (date) words.push(date);
  return words.join(" ").replace(/^GPT (?=\d)/, "GPT-") || id;
}

/** Earlier Console catalogs sometimes put the wire ID in the name field. */
export function consoleModelLabel({ id, displayName }: { id: string; displayName: string }): string {
  const model = decodeOpenCodeRegistryId(id);
  if (!displayName || displayName === id || (model && (displayName === model.openCodeModelId
    || displayName === `${model.openCodeProviderId}/${model.openCodeModelId}`))) return modelLabel(id);
  return displayName;
}

export function getModelNickname(
  nicknames: Readonly<Record<string, string>> | undefined,
  modelId: string,
): string | undefined {
  if (!nicknames || !Object.hasOwn(nicknames, modelId)) return undefined;
  const value = nicknames[modelId];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** Single-line menus have no second line for the ID. Include it when two labels coincide. */
export function connectionModelOptions(ids: readonly string[], nicknames?: Readonly<Record<string, string>>) {
  const counts = new Map<string, number>();
  const options = ids.map(value => {
    const label = getModelNickname(nicknames, value) ?? modelLabel(value);
    const key = label.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return { value, label };
  });
  for (const option of options) {
    if (counts.get(option.label.toLowerCase())! > 1 && option.label !== option.value) {
      option.label += ` (${option.value})`;
    }
  }
  return options;
}
