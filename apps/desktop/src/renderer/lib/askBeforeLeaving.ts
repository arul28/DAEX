const reasons = new Set<() => boolean>();

const ask = (event: BeforeUnloadEvent) => {
  if ([...reasons].some((waits) => waits())) event.preventDefault();
};

/** The browser asks "Leave site?" while `waits` says that something is only in this tab (a message on its way). Returns how to stop. */
export function askBeforeLeaving(waits: () => boolean): () => void {
  if (typeof window === "undefined") return () => {};
  if (reasons.size === 0) window.addEventListener("beforeunload", ask);
  reasons.add(waits);
  return () => {
    reasons.delete(waits);
    if (reasons.size === 0) window.removeEventListener("beforeunload", ask);
  };
}
