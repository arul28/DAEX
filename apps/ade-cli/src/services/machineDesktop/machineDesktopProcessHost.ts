/**
 * The brain's one Machine Desktop host, for both sync ingresses.
 *
 * The brain (`cli.ts`, `daex serve`) installs it once; every project host it
 * boots in this process reads it at each command, the way the scouts' host is
 * read. Absent (an in-app runtime, a CLI command, a test), `machineDesktop.*`
 * answers "this computer cannot open a desktop" and `hello` does not advertise it.
 */
import type { MachineDesktopHost } from "./machineDesktopHost";

let processHost: MachineDesktopHost | null = null;

export function setProcessMachineDesktopHost(host: MachineDesktopHost | null): void {
  processHost = host;
}

export function getProcessMachineDesktopHost(): MachineDesktopHost | null {
  return processHost;
}
