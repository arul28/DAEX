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

/** One character of a folder name; an apostrophe only inside a word (`O'Brien`), else it is a closing quote. */
const NAME_CHAR = String.raw`(?:[^\\/\s"'\x60<>,;:()\[\]{}=|]|'(?=[A-Za-z]))`;
/** Words that go on with the sentence after a home folder: `/Users/ada is missing`. */
const SENTENCE_WORD = "(?:a|an|and|are|as|at|because|but|by|can|cannot|could|did|does|error|exists|exit|failed|for|from|has|in|into|is|it|missing|no|not|of|on|or|to|using|via|was|were|when|which|while|will|with)";
/**
 * The home folder on every platform: `/Users/ada`, `/home/ada`, `C:\Users\Ada
 * Lovelace` in any letter case, `/mnt/c/Users/ada`, `\\wsl$\Ubuntu\home\ada`.
 * An account name can hold spaces (`Ada\ Lovelace` in a shell). It ends at a
 * separator, a quote, punctuation, a sentence word or the line's end, and after
 * four words at most: a word that could be either goes with the name.
 */
const HOME = new RegExp(
  String.raw`(?:\b[A-Za-z]:[\\/]{1,4}[Uu][Ss][Ee][Rr][Ss]|[\\/]{1,4}(?:Users|home))[\\/]{1,4}${NAME_CHAR}+`
    + String.raw`(?:\\? (?!${SENTENCE_WORD}\b|[A-Za-z]:[\\/])(?=[\p{L}\d])${NAME_CHAR}+(?=[\\/\s"'\x60<>,;:)\]}]|$)){0,3}`,
  "gu",
);
/**
 * `token: abcdefgh` and `API key: 4f9a…` in a CLI's own words: a value of 8
 * characters or more. {@link KEY_STATUS} keeps the status words; a path to a key
 * file and the name of a variable (`API key: XAI_API_KEY`) stay too.
 */
const LABELLED_KEY = /(\b(?:token|key)["']?[ \t]*[:=][ \t]*["']?(?:bearer[ \t]+)?)(?!(?:~|\.{1,2}|[a-z]:)[\\/]|[\\/][\w.-]+[\\/]|\w+_(?:key|token)(?:\s|$))[^\s"',;&]{8,}/gi;

/**
 * `XAI_API_KEY: not set`: whether a key is there, never the key. The secret
 * rules would take the word after the colon and leave `[redacted] set`.
 */
const KEY_STATUS = /(?:key|token|secret|password|cookie|authorization)[ \t]*[:=][ \t]*(?:not[ _-](?:set|found|configured|required|available|provided)|set|unset|missing|none|null|ok|(?:in)?valid|expired|expiring|refreshed|refreshing|revoked|rejected|accepted|(?:un)?(?:configured|available|authenticated|verified|detected|supported|known|defined)|found|present|required|optional|provided|enabled|disabled|installed|(?:dis)?connected|stored|loaded|keychain|keyring|environment|yes|no|true|false)(?=[.,;)]?(?:\s|$))/i;

/**
 * `password: "token: verified winter meadow"`: a secret in quotes goes whole,
 * also when words inside it read as a status. An open quote ends with its line,
 * and one written `\"` (JSON inside a string) at the next `\"`.
 */
const QUOTED_SECRET = /((?:key|token|secret|passw(?:or)?d|cookie|authorization|credentials?)\\?["']?\s*[:=]\s*|--[\w-]{0,64}(?:key|token|secret|passw(?:or)?d|credentials?)\s+)(\\"(?:\\\\(?:\\")?|(?!\\")[^\n])*(?:\\")?|\\'(?:\\\\(?:\\')?|(?!\\')[^\n])*(?:\\')?|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?)/i;
const STATUS_OUTSIDE_QUOTED_SECRET = new RegExp(`${QUOTED_SECRET.source}|(${KEY_STATUS.source})`, "gi");

function scrubSecrets(text: string): string {
  // Command rules first: they read `Authorization: Bearer x` as one value,
  // while the shared scrub takes the word after the colon.
  return scrubString(redactCommandLine(text), { maxLength: Infinity }).replace(LABELLED_KEY, "$1[redacted]");
}

/** `text` without secrets, with each {@link KEY_STATUS} kept as it is, but none inside a quoted secret: that goes whole. */
function scrubSecretsAroundStatus(text: string): string {
  let out = "";
  let from = 0;
  for (const match of text.matchAll(STATUS_OUTSIDE_QUOTED_SECRET)) {
    const [whole, label, quoted, status] = match;
    // A quoted value with no status in it is the secret rules' to read, but they miss an escaped one that a cut left open.
    const openEscaped = quoted?.startsWith("\\") && (quoted.length < 4 || !quoted.endsWith(quoted.slice(0, 2)));
    if (status === undefined && !openEscaped && !KEY_STATUS.test(quoted!)) continue;
    out += scrubSecrets(text.slice(from, match.index)) + (status ?? `${label}[redacted]`);
    from = match.index + whole.length;
  }
  return out + scrubSecrets(text.slice(from));
}

/** `text` without secrets, email addresses and the person's home folder. Never truncates. */
export function scrubSupportText(text: string): string {
  if (!text) return text;
  // Colour codes first: they sit against a key and hide where it starts.
  return scrubSecretsAroundStatus(stripAnsi(text))
    .replace(EMAIL, "[email]")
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
