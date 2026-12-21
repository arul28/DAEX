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

/** `C:\Users\Ada Lovelace\x`: a Windows account name can hold spaces, so it runs to the next separator. */
const WINDOWS_HOME = /\b[A-Za-z]:([\\/])\1*Users\1+(?:[^\\/"'`<>,;:\r\n]{1,64}(?=\1)|[^\\/\s"'`<>,;:)\]}]+)/gi;
/** `/Users/ada`, `/home/ada`, `/mnt/c/Users/ada`, `\\wsl$\Ubuntu\home\ada`. */
const HOME = /[\\/]{1,4}(?:Users|home)[\\/]{1,4}[^\\/\s"'`<>,;:)\]}]+/g;
/**
 * `token: 4f9a…` and `API key: 4f9a…` in a CLI's own words. Only a long value
 * with a digit in it: `token: expired` is the fact support needs.
 */
const LABELLED_KEY = /(\b(?:token|key)["']?[ \t]*[:=][ \t]*["']?)(?![~/.\\])(?=[^\s"',;&]{0,64}\d)[^\s"',;&]{12,}/gi;

/**
 * `XAI_API_KEY: not set`: whether a key is there, never the key. The secret
 * rules would take the word after the colon and leave `[redacted] set`. One
 * group, so a split on it puts these at the odd indexes.
 */
const KEY_STATUS = /((?:key|token|secret|password|cookie|authorization)[ \t]*[:=][ \t]*(?:not (?:set|found|configured|required)|set|unset|missing|none|ok|valid|invalid|expired|configured|found|present|yes|no|true|false)(?=[.,;)]?(?:\s|$)))/i;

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

/**
 * `text` without its last word when a limit cut it: at `limit` or longer, that
 * word can be the first half of a secret, which no pattern can recognise. The
 * word ends at the first character that is not printable ASCII, so text in a
 * script without spaces keeps all of its own.
 */
export function dropWordAtLimit(text: string, limit: number): string {
  if (text.length < limit) return text;
  return text.slice(0, text.search(/[^\x21-\x7e][\x21-\x7e]*$/) + 1);
}
