const HTML_PREVIEW_POLICY = [
  "default-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "img-src data: blob:",
  "media-src data: blob:",
  "font-src data:",
  "style-src 'unsafe-inline'",
].join("; ");

/**
 * Keep previews self-contained and inert. The iframe sandbox blocks scripts,
 * forms, popups, downloads, and parent navigation; this document policy also
 * prevents the markup from fetching remote resources.
 *
 * `baseStyle` goes ahead of the page's own styles, for a fragment that brings none.
 */
export function buildHtmlPreviewDocument(source: string, baseStyle?: string): string {
  // A detached HTMLDocument has no browsing context, so parsing cannot start
  // image, iframe, stylesheet, or other subresource requests before CSP exists.
  const preview = document.implementation.createHTMLDocument("");
  preview.open();
  preview.write(source);
  preview.close();
  preview.querySelectorAll("base").forEach((element) => element.remove());
  preview.querySelectorAll("meta[http-equiv]").forEach((element) => {
    if (element.getAttribute("http-equiv")?.trim().toLowerCase() === "refresh") {
      element.remove();
    }
  });

  const policy = preview.createElement("meta");
  policy.setAttribute("http-equiv", "Content-Security-Policy");
  policy.setAttribute("content", HTML_PREVIEW_POLICY);
  const referrer = preview.createElement("meta");
  referrer.setAttribute("name", "referrer");
  referrer.setAttribute("content", "no-referrer");
  if (baseStyle) {
    const style = preview.createElement("style");
    style.textContent = baseStyle;
    preview.head.prepend(style);
  }
  preview.head.prepend(referrer);
  preview.head.prepend(policy);

  return `<!doctype html>${preview.documentElement.outerHTML}`;
}
