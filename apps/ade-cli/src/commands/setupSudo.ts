/**
 * One sudo rule for `daex setup`'s install steps: with a terminal, ask for the
 * sudo password once (`sudo -v`), under a line that says what it is for; the
 * install then runs with `sudo -n` on the cached credential
 * (`installLinuxPackages` / `installLinuxDesktopPackages` never prompt). With
 * no terminal (CI, automation) only root or passwordless sudo installs.
 */
import { spawnSync } from "node:child_process";

export function primeSudo(interactive: boolean, line: (text: string) => void, purpose: string): void {
  if (!interactive || (typeof process.getuid === "function" && process.getuid() === 0)) return;
  if (spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0) return;
  line(purpose);
  spawnSync("sudo", ["-v"], { stdio: "inherit" });
}
