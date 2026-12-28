// Run after publication. The public Worker DSN is already in the release, no API token needed.
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { parseJsonc } from "../../apps/account-directory/scripts/verify-deployment-config.mjs";

const { RELEASE_TAG, LINUX_BUILD, LINUX_READY, MAC_READY, GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
const missing = [];
if (LINUX_READY !== "yes") missing.push(LINUX_BUILD ? "linux_promotion" : "linux_build");
if (MAC_READY !== "yes") missing.push("mac_build");
if (missing.length && GITHUB_REPOSITORY?.toLowerCase() === "arul28/daex") {
  const run = `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`;
  console.error(`::error::Stable Cloud update unconfirmed for ${missing.join(", ")}. See ${run}`);
  const config = parseJsonc(readFileSync(new URL("../../apps/account-directory/wrangler.jsonc", import.meta.url), "utf8"));
  const dsn = new URL(config.env.production.vars.SENTRY_DSN);
  const id = randomUUID().replaceAll("-", "");
  const event = {
    event_id: id, timestamp: Date.now() / 1000, level: "error", environment: "production",
    message: "cloud.stable_image_update_failed", fingerprint: ["cloud.stable_image_update_failed", RELEASE_TAG],
    tags: { area: "cloud", release_tag: RELEASE_TAG, stages: missing.join(",") }, extra: { run },
  };
  const response = await fetch(`${dsn.origin}/api${dsn.pathname}/envelope/`, {
    method: "POST",
    headers: { "Content-Type": "application/x-sentry-envelope" },
    body: [ { event_id: id, dsn: dsn.href }, { type: "event" }, event ].map(item => JSON.stringify(item)).join("\n") + "\n",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Stable image alert failed (HTTP ${response.status})`);
}
