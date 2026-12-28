// The pages with their own HTML file. Any other address gets the empty shell.
// scripts/prerender.mjs stops the build when a page it writes is not here.
export const PAGES: ReadonlySet<string> = new Set([
  "/pricing", "/ios", "/free", "/desktop", "/web", "/cloud", "/ios-apps", "/models", "/scouts", "/testing", "/prs", "/upstream",
]);
