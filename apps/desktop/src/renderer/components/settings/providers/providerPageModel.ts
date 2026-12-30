/**
 * What a provider's page and its Details both decide about the provider: which
 * accounts box it has, where its own sign-in lives, and which computer the
 * scope's is in the page's list. One place, so the two never disagree.
 */
import { THIS_MACHINE_ID } from "../../../../shared/machineIdentity";
import { isProviderInstanceProvider, type ProviderInstanceProvider } from "../../../../shared/types/providerInstances";
import { isProviderLoginProvider, type ProviderLoginProvider } from "../../../../shared/types/providerLogins";
import { ownComputersOf, type ComputerRead, type SignInComputer } from "./computers/computerSignInsModel";
import type { ProviderDescriptor } from "./types";

/**
 * Machine-first providers with a native API key of their own. Only Claude and
 * Codex (`isProviderInstanceProvider`) hold multiple local config-home
 * accounts; Antigravity and Copilot have their own sign-in panels.
 */
export type MachineFirstSettingsProvider = ProviderInstanceProvider | "antigravity" | "copilot";

export function isMachineFirstSettingsProvider(id: string | null | undefined): id is MachineFirstSettingsProvider {
  return isProviderInstanceProvider(id) || id === "antigravity" || id === "copilot";
}

/**
 * Every provider on the machine-first Settings page (top computer strip: This
 * computer, each own computer, and DAEX Cloud). OpenCode is one of them, but it
 * has no key slot of its own: its keys are API connections, or belong to one
 * model provider inside it.
 */
export type MachineFirstPageProvider = MachineFirstSettingsProvider | "opencode";

export function isMachineFirstPageProvider(id: string | null | undefined): id is MachineFirstPageProvider {
  return isMachineFirstSettingsProvider(id) || id === "opencode";
}

/** Claude and Codex are the only providers that hold more than one local login, so they are the only ones with account cards. */
export function multiAccountOf(id: string) {
  return isProviderInstanceProvider(id) ? id : null;
}

/** The provider's account sign-in (one account, its own sign-out), for everyone but Claude and Codex. */
export function signInsProviderOf(id: string) {
  return !multiAccountOf(id) && isProviderLoginProvider(id) ? id : null;
}

/** A provider whose sign-ins the account knows, so the page can say which computers each is on. */
export function whereProviderOf(id: string): ProviderLoginProvider | null {
  return isProviderLoginProvider(id) ? id : null;
}

/**
 * The provider's own sign-in sits in the Details, not the Accounts box:
 * OpenCode and Pi sign in once per model provider, and a provider with no
 * accounts to list has only its own sign-in.
 */
export function signInLivesInDetails(descriptor: ProviderDescriptor): boolean {
  return Boolean(descriptor.SignIn) || !(multiAccountOf(descriptor.id) || signInsProviderOf(descriptor.id));
}

/** Its own sign-in controls show, except for Claude or Codex once signed in: their cards add accounts. */
export function showsAuthActions(descriptor: ProviderDescriptor, connected: boolean): boolean {
  return Boolean(descriptor.AuthActions) && (!connected || !multiAccountOf(descriptor.id));
}

/** The scope's computer in the page's list of computers, also when the list names This computer by its own id. */
export function scopeComputerIn(computers: readonly SignInComputer[], machineId: string, isThisMachine: boolean): SignInComputer | null {
  return computers.find((computer) => computer.id === machineId || (isThisMachine && computer.kind === "this")) ?? null;
}

/** A newly paired target can identify itself as Cloud before the lane index
 * catches up. Only expose a foreground machine once its initial read settles. */
export function providerComputerRoute(
  requested: string | null,
  activeId: string | undefined,
  listed: readonly SignInComputer[],
  reads: ReadonlyMap<string, ComputerRead>,
) {
  const candidates = ownComputersOf(listed);
  const isCloud = (computer: SignInComputer) => {
    const read = reads.get(computer.id);
    return read?.state === "ok" && read.status.thisComputer.cloudComputer;
  };
  const computers = candidates.filter((computer) => !isCloud(computer))
    .sort((a, b) => Number(b.kind === "this") - Number(a.kind === "this") || a.name.localeCompare(b.name));
  const match = candidates.find((computer) => computer.id === requested)
    ?? (requested ? candidates.find((computer) => computer.machineKey === requested) : undefined);
  if (requested === "cloud" || (match && isCloud(match))) {
    return { computers, view: "cloud", picked: null, fallback: requested === "cloud" ? null : "cloud" } as const;
  }

  // Hosted Web has no local computer. Only the local alias may fall back to
  // the active binding. A stale remote link must never run an action there.
  const missingLocal = requested === THIS_MACHINE_ID && !match;
  const picked = !requested || missingLocal
    ? computers.find((computer) => computer.kind === "this") ?? computers.find((computer) => computer.id === activeId) ?? computers[0]
    : match;
  if (!picked) {
    const view = !requested || missingLocal ? "cloud" : "unavailable";
    return { computers, view, picked: null, fallback: missingLocal ? "cloud" : null } as const;
  }
  const read = reads.get(picked.id);
  if (!read || read.state === "loading") {
    return { computers, view: "checking", picked, fallback: null } as const;
  }
  return { computers, view: "machine", picked, fallback: missingLocal ? picked.id : null } as const;
}
