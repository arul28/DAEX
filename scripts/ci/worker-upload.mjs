// Production uploads only. Wrangler replaces plain-text vars on each deploy.
// Without SENTRY_RELEASE the shared Worker SDK disables reporting.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

// Wrangler accepts --var KEY:value, --var=KEY:value and lists after either form.
function hasRelease(args) {
  let inVars = false;
  let found = false;
  for (let token of args) {
    if (token === "--") break;
    if (token.startsWith("-")) {
      inVars = token === "--var" || token.startsWith("--var=");
      if (!token.startsWith("--var=")) continue;
      token = token.slice("--var=".length);
    }
    if (inVars && (token === "SENTRY_RELEASE" || token.startsWith("SENTRY_RELEASE:"))) {
      if (!token.slice("SENTRY_RELEASE:".length).trim()) throw new Error("Empty SENTRY_RELEASE override");
      found = true;
    }
  }
  return found;
}

function git(...args) {
  const result = spawnSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return result.status === 0 ? result.stdout.trim() : "";
}

function localRelease() {
  // Match deploy-web.yml. A shallow checkout without tags still needs a distinct release.
  const version = git("describe", "--tags", "--match", "v[0-9]*").replace(/^v/, "");
  if (version) return `ade@${version}`;
  const sha = git("rev-parse", "--short", "HEAD");
  const fallback = createRequire(import.meta.url)("../../apps/desktop/package.json").version;
  if (!sha || !fallback) throw new Error("Cannot identify this build. Supply SENTRY_RELEASE before uploading.");
  return `ade@${fallback}-g${sha}`;
}

export function uploadWorker({ pushRelay = false } = {}) {
  const forwarded = process.argv.slice(2);
  const args = ["deploy"];
  if (pushRelay) args.push("--upload-source-maps");
  if (!hasRelease(forwarded)) args.push("--var", `SENTRY_RELEASE:${process.env.SENTRY_RELEASE?.trim() || localRelease()}`);
  if (pushRelay && process.env.POSTHOG_LOGS_TOKEN) args.push("--var", `POSTHOG_LOGS_TOKEN:${process.env.POSTHOG_LOGS_TOKEN}`);
  // Resolve Wrangler from the calling workspace, including hoisted installs.
  const require = createRequire(path.resolve("package.json"));
  const bin = path.join(path.dirname(require.resolve("wrangler/package.json")), "bin", "wrangler.js");
  const result = spawnSync(process.execPath, [bin, ...args, ...forwarded], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

// Older Node versions lack import.meta.main and would silently skip the upload.
if (import.meta.main === undefined) throw new Error("Worker uploads require the repository Node version");
if (import.meta.main) uploadWorker();
