-- Traffic Cop & `/releases/latest`: globally shared cache of public upstream
-- release feeds (`src/updates/upstreamFeedCache.ts`).
--
-- Cloudflare's Workers Cache API is a silent no-op on `*.workers.dev` and
-- PoP-local on custom domains, so stale-while-revalidate copies, 429 rest
-- windows, and 1-hour Sentry rate-limit dedupe never persisted across isolates.
-- Only public upstream release-feed URLs (~8 rows, ~10 KB) go here; never any
-- account, ring, halt, or revocation state.

create table if not exists upstream_feed_cache (
  url text primary key,
  latest_status integer,
  latest_body text,
  latest_content_type text,
  latest_fetched_at_ms integer,
  good_status integer,
  good_body text,
  good_content_type text,
  good_fetched_at_ms integer,
  rest_until_ms integer,
  rest_rate_limited integer not null default 0,
  rate_limit_reported_at_ms integer,
  refresh_lease_until_ms integer,
  updated_at_ms integer not null
);
