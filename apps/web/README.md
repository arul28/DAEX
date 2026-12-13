# DAEX website

Public marketing pages, documentation, app links and downloads.

## Dev

```bash
cd apps/web
npm install
npm run dev
```

If `npm install` fails due to cache permissions, use a repo-local cache:

```bash
cd apps/web
npm install --cache ../../.npm-cache
```

## Build

```bash
cd apps/web
npm run build
npm run preview
```

## Cloudflare deployment

Use Node 24 and run these commands at the repository root. The backend
workspace pins Wrangler. The marketing site keeps its own lockfile.

```bash
npm ci
npm --prefix apps/web ci
npm --prefix apps/web test
npm --prefix apps/web run build
npm --prefix apps/web run deploy:staging
```

Staging serves `https://daex-web-staging.arulsharma1028.workers.dev` with no
zone routes. Leave the analytics variables unset. The `website` job in
`deploy-web.yml` builds production on main, including changes to the shared
pricing contract, plans and brand. The production Worker uses four explicit
routes. The hosted app and account subdomains are separate services.

### Production and rollback

The four routes serve the apex and www names of daex.dev and ade-app.dev.
Both zones use proxied DNS. The apex records use reserved placeholder
addresses and each www record aliases its own apex. These records have no
application origin. Keep them proxied and keep all four routes attached.

After a deploy, check the production build at
`https://daex-web-production.arulsharma1028.workers.dev` and the public sites.
Verify TLS, page and asset headers, docs, downloads, Apple association JSON,
the old site's anonymous redirect and the signed-in and `?from=daex.dev`
exceptions. Production CI needs permission to edit Worker routes in both zones.

If a release fails, pause deployments and restore the previous working version
of `daex-web-production` in Workers & Pages, then repeat the checks. To return
to a different origin, verify it can serve the four hosts over HTTPS first.
Restore its DNS targets while still proxied, verify those records, then change
the proxy settings and remove the routes only after cached answers expire.

## iPhone app page

`/ios` (`src/app/pages/IosPage.tsx`) is the one page for the iPhone app: the App Store app first, then DAEX Beta on TestFlight. Every "get the iPhone app" link (this site, the docs, the README, the desktop app's QR code) points to `https://daex.dev/ios`, never to a store. The store addresses live only in `LINKS.iosAppStore` and `LINKS.iosBetaTestFlight` (`src/lib/links.ts`).

## Cloud prices

`/pricing` and the home page's cloud section show today's prices, or Pricing v3's when the account server says so. One request per page load reads `GET /public/pricing` (`src/lib/siteOffer.ts`); on `/` and `/pricing` a script in `index.html` starts it beside the site's code (`siteOfferEarlyScript` in `vite.config.ts`). A missing, slow (over 4 s) or unreadable answer shows today's prices, and `/pricing` holds its prices for at most 600 ms so they don't change under the reader.

`src/lib/pricingView.ts` turns the answer and the "With ads / No ads" control into the numbers on the page. The rates, the credit scale and the ad rounding come from the account server's `plans.ts`, never from copies here. The control shows only where the answer has `ads`; with no `ads` (or a discount of 0) the page says nothing about ads.

To see each visitor locally, run `npm run dev` and open `/pricing?offer=us`, `?offer=ca`, `?offer=world` or `?offer=off` (add `&mac=1`, `&pct=`, `&window=`). This works only in `vite dev`; a build always asks the server.

## Product analytics

The marketing site sends only manual, allowlisted PostHog capture events. It loads posthog-js on demand for public-page session replay and heatmaps only (`marketingReplay.ts` sends `$snapshot` and `$$heatmap`); autocapture, automatic pageviews, surveys, feature flags, and person profiles stay off. Conversion CTAs use `ade_marketing_cta_clicked` and are not duplicated as feature events. URLs, query strings, fragments, referrers, link destinations, visible text, and raw errors are excluded.

The transport follows PostHog's public [single-event capture API](https://posthog.com/docs/api/capture) and marks every event with `$process_person_profile: false`.

Set the public `phc_` project token and ingestion origin at build time:

```bash
VITE_POSTHOG_PROJECT_TOKEN=phc_... \
VITE_POSTHOG_HOST=https://us.i.posthog.com \
npm run build
```

Use `https://eu.i.posthog.com` for an EU Cloud project. With no project token or an invalid/non-HTTPS host, analytics is a no-op. Nothing is sent until the page sees human activity (several trusted pointer moves, a touch, a key press or a scroll wheel), so link scanners and preview bots send nothing. The site applies a 40-event daily cap per browser, including at most 12 CTA clicks and 16 other feature clicks, plus lower event/key caps, burst deduplication, and one prior-day budget rollup. Analytics is on unless the visitor opts out on `/privacy` or through `window.adeAnalytics.setEnabled(false)`; the preference is stored locally.

Never put a personal `phx_` API key in either `VITE_` variable. Personal keys are server-side management credentials used only by `scripts/posthog/provision.mjs`; Vite variables are bundled into the public site. Analytics remains network-inert after an opt-out.

### X ads conversions

The website job takes the two public X website tag IDs from repository variables named below. Each X conversion event has its own oct.js website tag id, read at build time; an unset id turns that event off. `src/lib/xConversions.ts` loads `platform.twitter.com/oct.js` on the first conversion and follows the PostHog rules above (off after an opt-out or for a bot, and only once the visit is a person's):

- `VITE_X_PIXEL_SITE_VISIT`: the landing page view (once per page load).
- `VITE_X_PIXEL_DOWNLOAD`: the download buttons (`X_DOWNLOAD_CTAS`), from the same click that sends `ade_marketing_cta_clicked`.
- `VITE_X_PIXEL_SIGNUP` is the web app's (set on the `deploy-web.yml` web client build as the `VITE_X_PIXEL_SIGNUP` repository variable): sent when the web app's sign-in card completes a new account, as the tag's no-script request, with the web app's analytics consent.

An ad's campaign rides to sign-up as a slug: a landing `?daex_src=free-machines-ad` (or `utm_campaign`) becomes `daex_campaign` on links into the web app, with the first touch's `utm_*`, and reaches `ade_signed_up` as `signup_campaign` and `first_utm_*`.

Run the focused tests with:

```bash
npm run test:analytics
```
