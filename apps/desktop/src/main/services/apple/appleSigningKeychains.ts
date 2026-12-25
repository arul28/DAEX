import fs from "node:fs";
import { quoteShellArg } from "../../../shared/shell";
import type { AppleReleasePreflightCheck } from "../../../shared/types/iosSimulator";
import type { AppleReleaseRunCommand } from "./appleLocalRelease";

/**
 * Which keychains an iOS release can sign from.
 *
 * Automatic signing takes an identity from any keychain in the user's search
 * list. A CI job on the same Mac adds its own keychain there for the length of
 * the job, locked or with a key that only its own tools can use. The archive
 * then built for minutes and ended with `errSecInternalComponent`, which names
 * neither the keychain nor the job.
 */

const READ_TIMEOUT_MS = 15_000;
/** codesign's words when it found the identity but could not use its private key. */
export const SIGNING_KEY_UNUSABLE = /errSecInternalComponent|errSecInteractionNotAllowed|User interaction is not allowed/i;
/** The certificates an iOS app is signed with; a Developer ID signs Mac apps only. */
const IOS_IDENTITY = /^(?:Apple|iPhone) (?:Development|Developer|Distribution)\b/;
const OWN_KEYCHAIN = /\/Library\/Keychains\/(?:login|System)\.keychain(?:-db)?$/;

type SigningKeychains = {
  /** The list without `others`, in its order: the login keychain, any without such an identity, and `absent`. */
  kept: string[];
  /** Any other keychain with an identity that this release could take. */
  others: Array<{ path: string; identities: string[] }>;
  /** In the search list, but not on disk now: the job that made it is over, or did not start yet. */
  absent: string[];
};

/**
 * Null when this computer did not answer. It reads names only, and never asks
 * for a password. Rejects when `signal` aborts: a keychain that was not read
 * is not a good one.
 */
export async function readSigningKeychains(input: {
  run: AppleReleaseRunCommand;
  teamId: string | null;
  signal?: AbortSignal;
}): Promise<SigningKeychains | null> {
  const security = async (args: string[]): Promise<string | null> => {
    const stdout = await input.run("security", args, { timeoutMs: READ_TIMEOUT_MS, signal: input.signal })
      .then((answer) => answer.stdout, () => null);
    input.signal?.throwIfAborted();
    return stdout;
  };
  const list = await security(["list-keychains", "-d", "user"]);
  const listed = [...(list ?? "").matchAll(/^\s*"(.+)"\s*$/gm)].map((match) => match[1]!);
  if (listed.length === 0) return null;
  const result: SigningKeychains = { kept: [], others: [], absent: [] };
  for (const keychain of listed) {
    if (OWN_KEYCHAIN.test(keychain)) {
      result.kept.push(keychain);
    } else if (!fs.existsSync(keychain)) {
      result.absent.push(keychain);
      result.kept.push(keychain);
    } else {
      const found = await security(["find-identity", "-v", "-p", "codesigning", keychain]);
      const identities = [...(found ?? "").matchAll(/^\s*\d+\) [0-9A-F]+ "(.+)"/gm)]
        .map((match) => match[1]!)
        // A distribution certificate names its team; a development one names the person.
        .filter((name) => IOS_IDENTITY.test(name) && !(input.teamId && /Distribution/.test(name) && !name.endsWith(`(${input.teamId})`)));
      if (identities.length > 0) result.others.push({ path: keychain, identities: [...new Set(identities)] });
      else result.kept.push(keychain);
    }
  }
  return result;
}

/** What to do about the keychains that are not the user's own. */
function removeOthersAdvice(keychains: SigningKeychains): string {
  const wait = "If a CI job on that Mac made it, wait for that job to end, then release again.";
  // The command replaces the whole list, and with nothing to keep it would empty it.
  if (keychains.kept.length === keychains.absent.length) return wait;
  const command = ["security list-keychains -d user -s", ...keychains.kept.map((keychain) => quoteShellArg(keychain, { platform: "darwin" }))].join(" ");
  return `${wait} If no job needs it, take it off the search list: \`${command}\`.`;
}

function otherKeychainsLine(keychains: SigningKeychains): string {
  return keychains.others.map((other) => `${other.path} (${other.identities.join(", ")})`).join("; ");
}

/** The `--dry-run` line, and the warning a real release carries. */
export function signingKeychainCheck(keychains: SigningKeychains | null): Pick<AppleReleasePreflightCheck, "status" | "detail"> {
  if (!keychains) return { status: "skip", detail: "This Mac's keychain list could not be read." };
  if (keychains.others.length > 0) {
    return {
      status: "warn",
      detail: `Xcode can also sign with a certificate from ${otherKeychainsLine(keychains)}. A locked keychain, or a key that only another tool can use, ends the release with errSecInternalComponent. ${removeOthersAdvice(keychains)}`,
    };
  }
  return {
    status: "pass",
    detail: keychains.absent.length > 0
      ? `Signs from the login keychain. Also on the search list, but not on disk now: ${keychains.absent.join(", ")}. A CI job can make it again during a release.`
      : "Signs from the login keychain.",
  };
}

/** Why codesign found a certificate and could not use its key, after a release failed on it. */
export function signingKeyFailure(keychains: SigningKeychains | null): string {
  const lead = "codesign found the certificate but could not use its private key (errSecInternalComponent).";
  if (keychains && keychains.others.length > 0) {
    return `${lead} Xcode can sign from a keychain that is not the login keychain: ${otherKeychainsLine(keychains)}. ${removeOthersAdvice(keychains)}`;
  }
  const gone = keychains?.absent.length
    ? ` A CI job's keychain was on the search list and is gone now (${keychains.absent.join(", ")}), so release again first.` : "";
  return `${lead}${gone} The login keychain can be locked: the person unlocks it on that Mac (Keychain Access, or sign in to the Mac's screen), and answers "Always Allow" if codesign asks. Then release again.`;
}
