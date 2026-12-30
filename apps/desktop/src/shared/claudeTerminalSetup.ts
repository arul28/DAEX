import { stripAnsiSequences } from "./ansiStrip";

// Claude Code draws first-run setup in the normal buffer. On a short terminal
// its theme chooser scrolls the top of the welcome picture into history. Its
// next full repaint erases the visible rows only, leaving two welcome screens.
// Limit the repair to the very first setup transition in a fresh Claude PTY.
const SETUP_LIMIT = 16_384;
const welcome = /^WelcometoClaudeCodev\d+\.\d+\.\d+/;
const compact = (text: string) => stripAnsiSequences(text).replace(/\s/g, "");

// The end of Claude's row-by-row screen erase, home, then the redrawn title.
// Check the actual control sequence, never a mention of setup in a conversation.
const redraw = /(?:\x1b\[2K\x1b\[1B){4}\x1b\[H(?:\x1b\[[0-9;:]*m)*Welcome(?:\x1b\[\d+G| +)to(?:\x1b\[\d+G| +)Claude(?:\x1b\[\d+G| +)Code/;
const eraseScrollback = "\x1b[3J";

function startsWithThemeChooser(opening: string, redrawAt: number): boolean {
  const first = compact(opening.slice(0, redrawAt));
  return welcome.test(first) && first.includes("Choosethetextstylethatlooksbestwithyourterminal");
}

export function claudeSetupOutput(): (data: string) => string {
  let opening: string | null = "";
  let checkedTitle = false;
  return (data) => {
    if (opening === null) return data;
    const previous = opening.length;
    opening += data.slice(0, SETUP_LIMIT - previous);
    // A redraw can cross PTY packet boundaries. Do not retain an ordinary
    // terminal's output or keep scanning after the initial screen.
    if (!checkedTitle && opening.length >= 256) {
      checkedTitle = true;
      if (!welcome.test(compact(opening.slice(0, 256)))) {
        opening = null;
        return data;
      }
    }
    // The redraw ends with "Code". Check the packet boundary too, but avoid
    // rescanning the whole buffer for each character in a fragmented stream.
    const completesTitle = opening.includes("Code", Math.max(0, previous - 3));
    const match = completesTitle ? redraw.exec(opening) : null;
    if (!match) {
      if (opening.length === SETUP_LIMIT) opening = null;
      return data;
    }
    const setup = startsWithThemeChooser(opening, match.index);
    opening = null;
    if (!setup) return data;

    // ED3 clears the old scrollback without moving the cursor or erasing
    // the new title. Send it on the same stream to the mirror and all viewers.
    const end = match.index + match[0].length - previous;
    return data.slice(0, end) + eraseScrollback + data.slice(end);
  };
}

/** The live stream can confirm the redraw only after receiving the complete
 * title. On reattach, trimming at the inserted ED3 would cut that title off.
 * Ended sessions flatten ED3 entirely. Start both at the replacement frame,
 * including when an older host never sent ED3. Keep every later byte. */
export function withoutClaudeThemeRedraw(raw: string): string {
  if (!raw.slice(0, 256).includes("Welcome")) return raw;
  const first = raw.slice(0, SETUP_LIMIT);
  const match = redraw.exec(first);
  if (!match || !startsWithThemeChooser(first, match.index)) return raw;
  const start = match.index + match[0].indexOf("\x1b[H");
  const end = match.index + match[0].length;
  return raw.startsWith(eraseScrollback, end)
    ? raw.slice(start, end) + raw.slice(end + eraseScrollback.length)
    : raw.slice(start);
}

/** Older hosts saved the already-rendered grid, without the redraw sequence.
 * Only discard an exact repeated prefix of the initial artwork. No edits to
 * saved data, real scrollback, or the active login prompt. */
export function withoutDuplicateClaudeWelcome(screen: string): string {
  if (!screen.slice(0, 128).includes("Welcome")) return screen;
  const first = screen.slice(0, SETUP_LIMIT);
  const lineEnd = first.indexOf("\n");
  if (lineEnd < 0 || lineEnd > 256 || !welcome.test(compact(first.slice(0, lineEnd)))) return screen;
  const again = first.indexOf(first.slice(0, lineEnd + 1), lineEnd + 1);
  if (again < 0 || !first.startsWith(first.slice(0, again), again)) return screen;
  const oldArt = compact(first.slice(lineEnd, again));
  if (/[\p{L}\p{N}]/u.test(oldArt)) return screen;
  const current = compact(first.slice(again));
  return /Selectloginmethod:|Choosethetextstyle|DetectedacustomAPIkey/.test(current) ? screen.slice(again) : screen;
}
