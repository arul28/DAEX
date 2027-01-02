/** Normalization used by the catalogue index generator and at runtime. */
export function normalizedUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

const PACKAGE_RUNNERS = new Set(["npx", "bunx", "uvx", "pnpx"]);
/** The only runner options a match allows before the package; any other (`--registry`, `-p`, `--from`) can run something else. */
const PLAIN_RUNNER_OPTIONS = new Set(["-y", "--yes"]);

/**
 * `npx -y @scope/pkg@latest` → `@scope/pkg`; null when the command is not a
 * package runner, or a runner option before the package could change what runs.
 */
export function runnerPackage(command: string | undefined, args: readonly string[] | undefined): string | null {
  const runner = (command ?? "").trim().split(/[\\/]/).pop()?.replace(/\.(cmd|exe)$/i, "").toLowerCase() ?? "";
  if (!PACKAGE_RUNNERS.has(runner)) return null;
  let spec: string | undefined;
  for (const arg of args ?? []) {
    if (!arg.startsWith("-")) {
      spec = arg;
      break;
    }
    if (!PLAIN_RUNNER_OPTIONS.has(arg)) return null;
  }
  if (!spec) return null;
  const at = spec.lastIndexOf("@");
  return (at > 0 ? spec.slice(0, at) : spec).toLowerCase();
}
