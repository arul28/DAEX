/**
 * A design preview of a simpler first page for someone with no projects.
 * It only turns on in a local dev build with `?mockSimpleHome=1`, so nobody using DAEX sees it.
 * Read once at load, because the app's router drops the query string.
 */
export const SIMPLE_HOME_PREVIEW =
  import.meta.env.DEV
  && typeof window !== "undefined"
  && new URLSearchParams(window.location.search).get("mockSimpleHome") === "1";

/**
 * What the person typed and picked on daex.dev (`#prompt=&model=&machine=`). In the part
 * after `#`, so no server or log sees it.
 */
export const PREVIEW_SITE_PROMPT: { prompt: string; model: string | null; machine: string | null } | null = (() => {
  if (!SIMPLE_HOME_PREVIEW) return null;
  const sent = new URLSearchParams(window.location.hash.slice(1));
  const prompt = sent.get("prompt")?.trim().slice(0, 8_000);
  return prompt ? { prompt, model: sent.get("model"), machine: sent.get("machine") } : null;
})();
