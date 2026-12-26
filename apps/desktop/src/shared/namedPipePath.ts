// The harness rules load this file through Node's type stripping, and the CLI
// before its bundle: keep it free of imports.

/**
 * The address behind a `\\.\pipe\<name>` that lost backslashes to a POSIX shell:
 * Git Bash hands `"\\.\pipe\ade"` over as `\.\pipe\ade`, and the same path with
 * no quotes as `\.pipeade`. Any other value comes back as it is. `/./pipe/ade`
 * is a real path off Windows, so only Windows reads it as a pipe.
 *
 * Twin: `restoreNamedPipePath` in scripts/dev-shared.mjs, which loads no TypeScript.
 */
export function restoreNamedPipePath(value: string, platform: NodeJS.Platform = process.platform): string {
  const lost = /^\\([.?])(?:[\\/]pipe[\\/]|pipe[\\/]?)([^\\/].*)$/i.exec(value)
    ?? (platform === "win32" ? /^\/([.?])\/pipe\/([^\\/].*)$/i.exec(value) : null);
  return lost ? `\\\\${lost[1]}\\pipe\\${lost[2]}` : value;
}
