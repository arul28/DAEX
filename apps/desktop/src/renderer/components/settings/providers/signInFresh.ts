/**
 * Set around a provider's sign-in when it is for a new account (the Accounts
 * box's "Add account"): the provider's own sign-in shows its form straight
 * away, not the "Switch account" button it shows beside an account it is
 * already signed in with.
 */
import { createContext, useContext } from "react";

export const FreshSignInContext = createContext(false);

export function useFreshSignIn(): boolean {
  return useContext(FreshSignInContext);
}
