/** Compatibility for existing launchers. Claude Code owns sign-in on each computer. */
export function withClaudePassEnv(env: NodeJS.ProcessEnv, _platform?: NodeJS.Platform): NodeJS.ProcessEnv {
  return env;
}

export function claudePassSignedInHere(): boolean {
  return false;
}

export function claudePassForAccountless(): string | null {
  return null;
}
