type Logger = {
  info: (event: string, data?: Record<string, unknown>) => void;
  warn: (event: string, data?: Record<string, unknown>) => void;
  debug: (event: string, data?: Record<string, unknown>) => void;
  error: (event: string, data?: Record<string, unknown>) => void;
};

export async function installClaudePassSync(args: {
  staticOff: string | null;
  adeDir: string;
  secretsDir?: string;
  logger: Logger;
}): Promise<void> {
  if (args.staticOff === "embedded") return;
  const { retireClaudePassAccounts } = await import("./claudePassSync");
  retireClaudePassAccounts();
}
