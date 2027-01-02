import fs from "node:fs/promises";
import { defineConfig, loadEnv, searchForWorkspaceRoot, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { assertPublicPostHogToken } from "../../scripts/posthog/publicPostHogToken";
import { CLOUD_PUBLIC_PRICING_PATH } from "../account-directory/src/cloud/contract";
import { accountDirectoryBase } from "./src/lib/accountDirectory";

/**
 * Inlines small imported SVGs (the provider logos) as data URLs. The default 4 KB
 * threshold leaves larger logos as separate requests on every page view.
 * The home page alone used to make 49 requests for logos.
 * Base64, because the logos also go into unquoted CSS `url()`.
 */
function inlineSmallSvgs(limit = 12 * 1024): Plugin {
  return {
    name: "ade-inline-small-svgs",
    enforce: "pre",
    load: {
      filter: { id: /\.svg$/ },
      async handler(id) {
        if (!id.endsWith(".svg")) return null;
        const content = await fs.readFile(id);
        if (content.length > limit) return null;
        return `export default ${JSON.stringify(`data:image/svg+xml;base64,${content.toString("base64")}`)};`;
      },
    },
  };
}

/**
 * Starts the account server's answer for Pricing v3 (`src/lib/siteOffer.ts`)
 * in the page's head on the pages that show a price or the prompt box, so it runs beside the download of
 * the site's code instead of after it. The answer carries no personal data,
 * and the request sends no cookie.
 */
function siteOfferEarlyScript(accountDirectory: string): Plugin {
  const url = `${accountDirectory}${CLOUD_PUBLIC_PRICING_PATH}`;
  return {
    name: "ade-site-offer-early",
    transformIndexHtml(html) {
      const script = `<script>(function(){try{var p=location.pathname.replace(/\\/+$/,"");if(!/^(|\\/pricing|\\/free|\\/cloud|\\/ios-apps)$/.test(p))return;window.__daexSiteOffer=fetch(${JSON.stringify(url)},{credentials:"omit"}).then(function(r){return r.ok?r.json():null}).catch(function(){return null})}catch(e){}})();</script>`;
      return html.replace("</head>", `    ${script}\n  </head>`);
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const posthogProjectToken = env.VITE_POSTHOG_PROJECT_TOKEN?.trim() ?? "";
  assertPublicPostHogToken(posthogProjectToken, "VITE_POSTHOG_PROJECT_TOKEN");
  return {
    plugins: [react(), inlineSmallSvgs(), siteOfferEarlyScript(accountDirectoryBase(env.VITE_ADE_ACCOUNT_DIRECTORY_URL))],
    server: {
      port: 4180,
      allowedHosts: [".trycloudflare.com"],
      // The pricing facts come from the account directory's plan files
      // (`src/lib/cloudPricing.ts`), and the product names from the desktop
      // app's brand file, Gravity attribution names and plan cards, all outside this app's folder.
      fs: { allow: [searchForWorkspaceRoot(process.cwd()), "../account-directory/src/cloud", "../desktop/src/shared/brand.ts", "../desktop/src/shared/gravityAttribution.ts", "../desktop/src/shared/planCards"] },
    },
    // The plan cards live in the desktop app's folder: their React is this app's, the only one its build installs.
    resolve: { dedupe: ["react", "react-dom"] },
    build: {
      // Keep the site's pre-upgrade JS and CSS targets across Vite releases.
      target: ["es2020", "edge88", "firefox78", "chrome87", "safari14"],
      sourcemap: false,
    },
    // The prerender (`scripts/prerender.mjs`) bundles the provider logos, which are SVG files imported from a package.
    ssr: { noExternal: ["@lobehub/icons-static-svg"] },
  };
});
