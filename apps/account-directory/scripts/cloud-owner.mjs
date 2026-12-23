// Package-local entry point for the gate and the rolling owner report.
const [command, key, value, ...extra] = process.argv.slice(2);
if (command !== "settings" || Boolean(key) !== Boolean(value) || extra.length) {
  throw new Error("Usage: cloud-owner.mjs settings [key value]");
}
const base = new URL(process.env.ADE_ACCOUNT_ORIGIN || "https://account.ade-app.dev");
if (base.protocol !== "https:" && !(base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname))) {
  throw new Error("An HTTPS account origin is required.");
}
const token = process.env.CLOUD_OWNER_TOKEN?.trim();
if (!token) throw new Error("CLOUD_OWNER_TOKEN is required.");
const response = await fetch(new URL("/cloud/owner/settings", base), {
  method: "POST", redirect: "error",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body: JSON.stringify({ key, value }),
});
if (!response.ok) throw new Error("Settings request failed (" + response.status + ")");
const { settings, unverified24h } = await response.json();
console.log(JSON.stringify({ settings, unverified24h }, null, 2));
