import { isAdeRuntimeNamedPipePath } from "../../../desktop/src/shared/adeRuntimeIpc";

/**
 * Global flags `parseCliArgs` reads with the next token as their value. Kept
 * here so the delegation check, which runs before the CLI bundle loads, skips
 * the same tokens the CLI does. The CLI keys its handlers by this type, so a
 * flag added here without a handler does not compile.
 */
const CLI_GLOBAL_VALUE_FLAG_NAMES = [
  "--project-root",
  "--workspace-root",
  "--role",
  "--timeout-ms",
] as const;

export type CliGlobalValueFlag = (typeof CLI_GLOBAL_VALUE_FLAG_NAMES)[number];

const CLI_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set(CLI_GLOBAL_VALUE_FLAG_NAMES);

export function isCliGlobalValueFlag(token: string | null | undefined): token is CliGlobalValueFlag {
  return typeof token === "string" && CLI_GLOBAL_VALUE_FLAGS.has(token);
}

/**
 * The address behind a `\\.\pipe\<name>` that lost backslashes to a POSIX shell:
 * Git Bash hands `"\\.\pipe\ade"` over as `\.\pipe\ade`, and the same path with
 * no quotes as `\.pipeade`. Any other value comes back as it is. `/./pipe/ade`
 * is a real path off Windows, so only Windows reads it as a pipe.
 */
export function restoreNamedPipePath(value: string, platform: NodeJS.Platform = process.platform): string {
  const lost = /^\\([.?])(?:[\\/]pipe[\\/]|pipe[\\/]?)([^\\/].*)$/i.exec(value)
    ?? (platform === "win32" ? /^\/([.?])\/pipe\/([^\\/].*)$/i.exec(value) : null);
  return lost ? `\\\\${lost[1]}\\pipe\\${lost[2]}` : value;
}

/** Whether the token after a bare `--socket` is its path, not the command. */
export function looksLikeSocketPathOverride(value: string): boolean {
  if (!value || value.startsWith("-")) return false;
  return (
    value.startsWith("tcp://") ||
    value.startsWith("/") ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith("~") ||
    isAdeRuntimeNamedPipePath(restoreNamedPipePath(value)) ||
    // Windows absolute paths (C:\... / C:/...) never start with "/", so without
    // this they would be dropped and left behind as a stray positional.
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.endsWith(".sock")
  );
}

/**
 * The leading global part of an `ade` argv: the flags before the first
 * command word (a value flag's value is skipped, not listed), and that word.
 * `--` ends the walk with no word.
 */
export function scanCliArgv(argv: readonly string[]): { word: string | null; flags: string[] } {
  const flags: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--") return { word: null, flags };
    if (!token.startsWith("-")) return { word: token, flags };
    flags.push(token);
    if (isCliGlobalValueFlag(token)) {
      index += 1;
    } else if (token === "--socket" && looksLikeSocketPathOverride(argv[index + 1] ?? "")) {
      // Bare, `--socket` means "the default socket".
      index += 1;
    }
  }
  return { word: null, flags };
}

/** The first command word of an `ade` argv, after the global flags. */
export function cliCommandWord(argv: readonly string[]): string | null {
  return scanCliArgv(argv).word;
}
