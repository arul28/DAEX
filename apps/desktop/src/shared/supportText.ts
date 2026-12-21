/**
 * Text a person copies for support or a public issue: a provider's diagnostics,
 * its CLI's `doctor` output, a failed sign-in. The provider's CLI wrote part of
 * it, so it can hold a key, an account address or the person's account name.
 *
 * A path keeps everything but the home folder that names the person (`~/.grok`),
 * because where the CLI and its config sit is what the report is for. Text sent
 * to Sentry goes through `scrubFreeText`, which removes whole paths.
 *
 * Pure TypeScript with no SDK import, so main and the renderer both load it.
 */
import { stripAnsi } from "./ansiStrip";
import { redactCommandLine } from "./secretRedaction";
import { scrubString } from "./sentry/scrub";

/** The local part is capped at the 64 characters an address may have, so a long run is not rescanned. */
const EMAIL = /[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

/**
 * `C:\Users\Ada Lovelace`, any letter case. A Windows account name can hold
 * spaces and nothing marks its end, so up to three more words go with it.
 */
const WINDOWS_HOME = /\b[A-Za-z]:([\\/])\1*Users\1+[^\\/\s"'`<>,;:)\]}]+(?: (?![A-Za-z]:)[^\\/\s"'`<>,;:)\]}]+){0,3}/gi;
/**
 * `/Users/ada`, `/home/ada`, `/mnt/c/Users/Ada Lovelace/x`, `\\wsl$\Ubuntu\home\ada`.
 * More words belong to the name only when the path goes on after them.
 */
const HOME = /[\\/]{1,4}(?:Users|home)[\\/]{1,4}[^\\/\s"'`<>,;:)\]}]+(?:(?: [^\\/\s"'`<>,;:)\]}]+){1,3}(?=[\\/]))?/g;
/**
 * `token: 4f9a…` and `API key: abcd…` in a CLI's own words: a value of 12
 * characters, or of 8 with a digit. A path to a key file and the name of a
 * variable (`API key: XAI_API_KEY`) stay.
 */
const LABELLED_KEY = /(\b(?:token|key)["']?[ \t]*[:=][ \t]*["']?)(?!(?:~|\.{1,2}|[a-z]:)?[\\/][\w.-]+[\\/]|\w+_(?:key|token)(?:\s|$))(?:(?=[^\s"',;&]{0,64}\d)[^\s"',;&]{8,}|[^\s"',;&]{12,})/gi;

/**
 * `XAI_API_KEY: not set`: whether a key is there, never the key. The secret
 * rules would take the word after the colon and leave `[redacted] set`. One
 * group, so a split on it puts these at the odd indexes.
 */
const KEY_STATUS = /((?:key|token|secret|password|cookie|authorization)[ \t]*[:=][ \t]*(?:not (?:set|found|configured|required)|set|unset|missing|none|ok|valid|invalid|expired|configured|unconfigured|found|present|available|unavailable|authenticated|unauthenticated|yes|no|true|false)(?=[.,;)]?(?:\s|$)))/i;

function scrubSecrets(text: string): string {
  // Command rules first: they read `Authorization: Bearer x` as one value,
  // while the shared scrub takes the word after the colon.
  return scrubString(redactCommandLine(text), { maxLength: Infinity }).replace(LABELLED_KEY, "$1[redacted]");
}

/** `text` without secrets, email addresses and the person's home folder. Never truncates. */
export function scrubSupportText(text: string): string {
  if (!text) return text;
  // Colour codes first: they sit against a key and hide where it starts.
  return stripAnsi(text)
    .split(KEY_STATUS)
    .map((part, index) => (index % 2 === 1 ? part : scrubSecrets(part)))
    .join("")
    .replace(EMAIL, "[email]")
    .replace(WINDOWS_HOME, "~")
    .replace(HOME, "~");
}

/** The end of a word: a space, or a character of a script that writes without spaces. */
const LAST_WORD = /([\s\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmr}\p{scx=Mymr}])[^\s\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmr}\p{scx=Mymr}]*$/u;

/**
 * `text` without its last word when a limit cut it: at `limit` or longer, that
 * word can be the first half of a secret, which no pattern can recognise.
 */
export function dropWordAtLimit(text: string, limit: number): string {
  if (text.length < limit) return text;
  const end = LAST_WORD.exec(text);
  return end ? text.slice(0, end.index + end[1].length) : "";
}
