import { isProviderSlashCommandInput } from "../../../../shared/chatSlashCommands";
import type { CliTurnState } from "./turnState";

export type CliInputSource = "desktop" | "mobile" | "unstamped" | "programmatic";

export type CliPromptDraft = {
  cliPromptLine?: string | null;
  cliPromptRight?: string;
  cliPromptInPaste?: boolean;
  cliPasteCarry?: string;
  cliProgrammaticDraft?: boolean;
  cliSentByProgram?: boolean;
  cliPromptCommitted?: boolean;
};

/**
 * Whether the bottom of a CLI's screen shows a selection menu: a pointer on a
 * numbered option ("❯ 1. Yes") or a menu's key hints ("↑↓ to navigate",
 * "Enter to select", "Esc to cancel"). Only the last lines count; a menu
 * closed earlier can still be in an output tail above them.
 */
export function cliScreenShowsSelectionMenu(screen: string): boolean {
  const bottom = screen.split("\n").filter((line) => line.trim()).slice(-14).join("\n").toLowerCase();
  if (!bottom) return false;
  return /^[ \t│|]*[❯›▶►●→][ \t]*\d{1,2}[.)][ \t]/mu.test(bottom)
    || /(?:↑\s*\/?\s*↓|up\s*\/\s*down|arrow keys)[^\n]{0,24}\b(?:navigate|move|select|choose)\b/u.test(bottom)
    || /\b(?:enter|return|⏎)\s+to\s+(?:select|confirm|choose|apply)\b/u.test(bottom)
    || /\besc(?:ape)?\s+to\s+(?:cancel|close|go back|dismiss)\b/u.test(bottom);
}

/**
 * Follows the line typed into a tracked agent CLI and returns the line an
 * Enter sent (null when none was sent, or when it cannot be known). Keys
 * that recall history or move vertically make the draft unknowable until
 * Enter. Keep text on both sides of a horizontal edit for slash detection;
 * a paste's line breaks are part of the prompt.
 */
export function noteCliPromptTyping(entry: CliPromptDraft, data: string, inputSource: CliInputSource): string | null {
  let line: string | null = entry.cliPromptLine === undefined ? "" : entry.cliPromptLine;
  if (inputSource === "programmatic" && data !== "\x1b") entry.cliProgrammaticDraft = true;
  data = (entry.cliPasteCarry ?? "") + data;
  entry.cliPasteCarry = "";
  let inPaste = entry.cliPromptInPaste === true;
  let right = line == null ? "" : entry.cliPromptRight ?? "";
  let sent: string | null = null;
  let commits = 0;
  for (let index = 0; index < data.length; index += 1) {
    const char = data[index]!;
    if (char === "\x1b") {
      if (data.startsWith("\x1b[200~", index)) {
        inPaste = true;
        index += 5;
        continue;
      }
      if (data.startsWith("\x1b[201~", index)) {
        inPaste = false;
        index += 5;
        continue;
      }
      if (!inPaste && (data.startsWith("\x1b\r", index) || data.startsWith("\x1b[13;2u", index))) {
        if (line != null) line += " ";
        index += data[index + 1] === "\r" ? 1 : 6;
        continue;
      }
      const tail = data.slice(index, index + 6);
      if (tail.length > 1 && ("\x1b[200~".startsWith(tail) || "\x1b[201~".startsWith(tail))) {
        entry.cliPasteCarry = tail;
        break;
      }
      if (!inPaste && line != null) {
        const key = data.slice(index, index + 3);
        if (key === "\x1b[D" || key === "\x1b[C" || key === "\x1b[H" || key === "\x1b[F") {
          const chars = Array.from(line + right);
          const offset = Array.from(line).length;
          const next = key.endsWith("H") ? 0 : key.endsWith("F") ? chars.length
            : Math.max(0, offset + (key.endsWith("D") ? -1 : 1));
          line = chars.slice(0, next).join("");
          right = chars.slice(next).join("");
          index += 2;
          continue;
        }
        if (data.startsWith("\x1b[3~", index)) {
          right = Array.from(right).slice(1).join("");
          index += 3;
          continue;
        }
      }
      if (!data.startsWith("\x1b[I", index) && !data.startsWith("\x1b[O", index)) line = null;
      const sequence = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(data.slice(index, index + 32));
      index += sequence ? sequence[0].length - 1 : 0;
      continue;
    }
    if ((char === "\r" || char === "\n") && !inPaste) {
      if (char === "\n" && data[index - 1] === "\r") continue;
      // LF (Ctrl-J) and Shift+Enter compose a multiline draft. Only CR commits it.
      if (char === "\n") {
        if (line != null) line += " ";
        continue;
      }
      commits++;
      sent = line == null ? null : line + right;
      right = "";
      entry.cliSentByProgram = entry.cliProgrammaticDraft;
      entry.cliProgrammaticDraft = inputSource === "programmatic" && index + 1 < data.length && data[index + 1] !== "\n";
      line = "";
      continue;
    }
    if (!inPaste && (char === "\x15" || char === "\x03")) {
      line = "";
      right = "";
      entry.cliProgrammaticDraft = false;
      continue;
    }
    if (line == null) continue;
    if (char === "\r" || char === "\n") line += " ";
    else if (char === "\x7f" || char === "\b") line = line.slice(0, -1);
    else if (char >= " " && line.length + right.length < 4_096) line += char;
  }
  entry.cliPromptLine = line;
  entry.cliPromptRight = line == null ? "" : right;
  entry.cliPromptInPaste = inPaste;
  entry.cliPromptCommitted = commits > 0 && !inPaste && /\r\n?$/.test(data);
  return commits === 1 && entry.cliPromptCommitted ? sent : null;
}

/**
 * The desktop stamps Enter, not each key. Only that write can vouch for a
 * draft. The typed line is used locally and never copied into turn events.
 */
export function noteCliActivityInput(
  turn: CliTurnState,
  draft: CliPromptDraft,
  source: CliInputSource,
  data: string,
  sent: string | null,
  screen: () => string | null,
  now: number,
): void {
  if (source === "programmatic" || data === "\x03" || data === "\x1b") turn.pendingSubmit = null;
  if (!data.includes("\r") || draft.cliPromptInPaste) return;
  turn.pendingSubmit = null;
  if ((source !== "desktop" && source !== "mobile") || draft.cliSentByProgram || !sent?.trim()
    || isProviderSlashCommandInput(sent) || turn.phase === "needs-input" || turn.turnAnnounced || turn.activeSubmit) return;
  const text = screen();
  if (text == null || cliScreenShowsSelectionMenu(text)
    || /(?:enter|paste|type) (?:your |the )?(?:verification code|device code|api key|one-time code|password)|waiting for (?:authorization|sign.in)|sign in with device code|select login method:/i.test(text)) return;
  turn.pendingSubmit = { origin: source, submittedAt: now };
}

/** A redraw or spinner alone cannot confirm a prompt for a CLI without hooks. */
export function cliWorkIndicator(output: string, pending?: CliTurnState["pendingSubmit"]): boolean {
  if (pending) {
    output = (pending.indicatorTail ?? "") + output;
    pending.indicatorTail = output.slice(-256);
  }
  return /\b(?:esc(?:ape)?|ctrl\s*\+\s*c)\s+(?:to\s+)?(?:interrupt|stop|cancel)\b/i.test(output)
    && !cliScreenShowsSelectionMenu(output);
}
