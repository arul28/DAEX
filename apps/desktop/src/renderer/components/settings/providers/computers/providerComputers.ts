/**
 * One provider's page and the computer its Details are about.
 *
 * The page reads every computer's sign-ins once (`useComputerSignIns`) and
 * hands that read to the Details, so another computer's Details (rendered
 * under that computer's own scope) never ask every computer again when the
 * person picks a different one.
 */
import { createContext, useContext, type MutableRefObject } from "react";
import type { AccountsWhere } from "./AccountPlaces";
import type { ComputerSignIns } from "./useComputerSignIns";

export type ProviderComputers = {
  /** The page's one read of every computer. */
  signIns: ComputerSignIns;
  /** Each account once, with the computers it is on, seen from the page's computer; null with one computer, or for a provider with no sign-ins. */
  where: AccountsWhere | null;
  /** The computer the Details are about (a Settings machine id). */
  pickedId: string;
  /** Shows another computer's Details, and brings them into view. */
  pick: (computerId: string) => void;
  /** The ids the Details offer. */
  pickable: ReadonlySet<string>;
  /** The provider's own sign-in (in the Accounts box or the Details), for the banner's "Sign in". */
  signInRef: MutableRefObject<HTMLElement | null>;
  /** Bumped when a sign-in or sign-out finished on the computer whose Details (another computer's) are on screen. */
  detailsRevision: number;
  /** A sign-in or sign-out finished on `computerId`: its Details, when on screen, read its status again. */
  changedOn: (computerId: string) => void;
};

export const ProviderComputersContext = createContext<ProviderComputers | null>(null);

/** Null outside a provider's page. */
export function useProviderComputers(): ProviderComputers | null {
  return useContext(ProviderComputersContext);
}
