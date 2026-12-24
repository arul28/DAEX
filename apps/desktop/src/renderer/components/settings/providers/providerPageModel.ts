/**
 * What a provider's page and its Details both decide about the provider: which
 * accounts box it has, where its own sign-in lives, and which computer the
 * scope's is in the page's list. One place, so the two never disagree.
 */
import { isProviderInstanceProvider } from "../../../../shared/types/providerInstances";
import { isProviderLoginProvider, type ProviderLoginProvider } from "../../../../shared/types/providerLogins";
import type { SignInComputer } from "./computers/computerSignInsModel";
import type { ProviderDescriptor } from "./types";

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
