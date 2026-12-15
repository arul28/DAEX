export const COMPOSER_DRAFT_STORAGE_KEY_PREFIX = "ade.chat.composerDraft.v1";

/** Read one stored draft snapshot's presence without holding onto the object. */
export function storedDraftHasContent(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return false;
    if (typeof parsed.text === "string" && parsed.text.trim().length > 0) return true;
    for (const key of [
      "attachments",
      "contextAttachments",
      "iosContextItems",
      "appControlContextItems",
      "builtInBrowserContextItems",
    ]) {
      const value = parsed[key];
      if (Array.isArray(value) && value.length > 0) return true;
    }
    return false;
  } catch {
    return false;
  }
}
