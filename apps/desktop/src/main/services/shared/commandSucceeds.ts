import { spawn } from "node:child_process";

/**
 * Whether a detection command (`which`, `where.exe`, `open -Ra`) exits with 0
 * in time. The answer comes at `exit`, not `close`. A command that cannot start
 * or that runs past the timeout is a plain "no".
 */
export function commandSucceeds(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 1_500,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    try {
      const child = spawn(command, args, { stdio: "ignore", windowsHide: true, env });
      child.once("error", () => finish(false));
      child.once("exit", (code) => finish(code === 0));
      timer = setTimeout(() => {
        child.kill();
        finish(false);
      }, timeoutMs);
    } catch {
      finish(false);
    }
  });
}
