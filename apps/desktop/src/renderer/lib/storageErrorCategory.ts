/** Why browser storage refused, in one word that is safe to report: the error's own text can name keys and values. */
export function storageErrorCategory(error: unknown): "full" | "blocked" | "unavailable" {
  const name = (error as { name?: unknown } | null | undefined)?.name;
  if (name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED") return "full";
  return name === "SecurityError" ? "blocked" : "unavailable";
}
