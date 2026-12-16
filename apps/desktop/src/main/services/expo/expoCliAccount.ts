import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ExpoCliAccount = { signedIn: boolean; username: string | null };

/**
 * Whether Expo's CLI on this computer is signed in, read from its own state
 * file (`$EXPO_HOME/state.json`, else `~/.expo/state.json`) or an `EXPO_TOKEN`;
 * nothing is spawned. Expo Go on a real iPhone opens a relayed project only
 * when the CLI serving it and Expo Go are signed in to the same Expo account.
 * Null when it can't be told (an unreadable or broken file): the plan then
 * says nothing rather than send the person to sign in again.
 */
export function readExpoCliAccount(env: NodeJS.ProcessEnv = process.env): ExpoCliAccount | null {
  if (env.EXPO_TOKEN?.trim()) return { signedIn: true, username: null };
  const home = env.EXPO_HOME?.trim() || path.join(os.homedir(), ".expo");
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(home, "state.json"), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? { signedIn: false, username: null } : null;
  }
  try {
    const state = JSON.parse(raw) as { auth?: { sessionSecret?: unknown; username?: unknown } | null } | null;
    const auth = state?.auth;
    const signedIn = typeof auth?.sessionSecret === "string" && auth.sessionSecret.length > 0;
    const username = signedIn && typeof auth?.username === "string" && auth.username.trim() ? auth.username.trim() : null;
    return { signedIn, username };
  } catch {
    return null;
  }
}
