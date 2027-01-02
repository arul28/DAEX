#!/usr/bin/env node
/**
 * Writes `/`, `/pricing` and the product pages as real HTML after `vite build`
 * (`src/entry-server.tsx`, built with `vite build --ssr`):
 *
 * - `dist/index.html`: the home page, prerendered;
 * - `dist/pricing.html`: the pricing page;
 * - `dist/<name>.html`: each product page, `/cloud`, `/scouts` and the rest;
 * - `dist/spa.html`: the empty shell every other route gets, so no other page
 *   ever flashes the home page's markup.
 *
 * The root carries `data-prerendered="<path>"`; `src/main.tsx` hydrates only
 * on that path and renders from scratch anywhere else.
 */
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(appRoot, "dist");
const ssrDir = path.join(appRoot, "dist-ssr");
const ssrEntry = path.join(ssrDir, "entry-server.js");

// The desktop demo is a separate, checked-in Vite build. Its JS assets
// are immutable for a year. A fixture-only refresh can change the mock
// without rebuilding the renderer, so version that import by its contents.
const demoRoot = path.join(dist, "demo");
const demoAssets = path.join(demoRoot, "assets");
if (fs.existsSync(demoAssets)) {
  const imports = {};
  for (const name of fs.readdirSync(demoAssets).filter((name) => /^browserMock-[\w-]+\.js$/.test(name))) {
    const src = "/demo/assets/" + name;
    const version = createHash("sha256")
      .update(fs.readFileSync(path.join(demoAssets, name)))
      .digest("hex")
      .slice(0, 12);
    imports[src] = src + "?v=" + version;
  }
  // The app puts the cursor in its own chat box when it starts. In the demo that would take it
  // from somebody typing on the page around it, so focus waits until the visitor is in the demo.
  const keepFocus = `(function(){var focus=HTMLElement.prototype.focus,used=false;["pointerdown","keydown"].forEach(function(type){addEventListener(type,function(){used=true},true)});HTMLElement.prototype.focus=function(options){if(used||document.hasFocus())focus.call(this,options)}})()`;
  const index = path.join(demoRoot, "index.html");
  const html = fs.readFileSync(index, "utf8");
  fs.writeFileSync(index, html.replace("<head>", `<head>\n    <script type="importmap">${JSON.stringify({ imports })}</script>\n    <script>${keepFocus}</script>`));
}

const escapeAttr = (value) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const escapeText = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;");

const template = fs.readFileSync(path.join(dist, "index.html"), "utf8");
if (!template.includes('<div id="root"></div>')) throw new Error("dist/index.html has no empty #root to fill.");
fs.writeFileSync(path.join(dist, "spa.html"), template);

const { render, PRERENDERED_PAGES } = await import(pathToFileURL(ssrEntry).href);
const { PAGES } = await import("../worker/pages.ts");

for (const page of PRERENDERED_PAGES) {
  // Without this the page works, but a shared link shows the home page's title and picture.
  if (page.path !== "/" && !PAGES.has(page.path)) throw new Error(`Add ${page.path} to worker/pages.ts, or the site never serves its HTML.`);
  const body = render(page.path);
  if (!body || body.length < 2000) throw new Error(`Prerender of ${page.path} came out empty.`);
  let html = template
    .replace('<div id="root"></div>', () => `<div id="root" data-prerendered="${page.path}">${body}</div>`)
    .replace(/<title>[^<]*<\/title>/, () => `<title>${escapeText(page.title)}</title>`)
    .replace(/(<meta\s+name="description"\s+content=")[^"]*(")/, (_, start, end) => start + escapeAttr(page.description) + end)
    .replace(/(<meta\s+property="og:url"\s+content=")[^"]*(")/, (_, start, end) => `${start}https://daex.dev${page.path === "/" ? "" : page.path}${end}`)
    .replace("</head>", () => `  <link rel="canonical" href="https://daex.dev${page.path === "/" ? "/" : page.path}" />\n  </head>`);
  html = html.replace(
    /(<meta\s+(?:property="og|name="twitter):(title|description)"\s+content=")[^"]*(")/g,
    (_, start, field, end) => start + escapeAttr(page[field]) + end,
  );
  if (page.cardAlt) {
    const image = `https://daex.dev/og${page.path}.png`;
    if (!fs.existsSync(path.join(dist, "og", page.path.slice(1) + ".png"))) throw new Error(`Missing ${image}`);
    html = html.replace(
      /(<meta\s+(?:property="og|name="twitter):image(:alt)?"\s+content=")[^"]*(")/g,
      (_, start, alt, end) => start + escapeAttr(alt ? page.cardAlt : image) + end,
    );
  }
  fs.writeFileSync(path.join(dist, page.file), html);
  console.log(`prerendered ${page.path} -> dist/${page.file} (${Math.round(html.length / 1024)} KB)`);
}

fs.rmSync(ssrDir, { recursive: true, force: true });
