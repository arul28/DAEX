/**
 * Saved copies are untrusted, even when produced by our own serializer. Keep
 * only grid drawing commands. In particular no mode switches, queries, OSC
 * links/clipboard, DCS or replies. Mirror this policy in SavedSwiftTermView.
 */
export function savedTerminalAnsi(input: string, format: "xterm" | "text"): string {
  const ansi = format === "xterm";
  const out: string[] = [];
  const control = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
  const endString = /\x07|\x1b\\|\x9c/g;
  let start = 0;
  for (let match = control.exec(input); match; match = control.exec(input)) {
    out.push(input.slice(start, match.index));
    let i = control.lastIndex;
    const esc = match[0] === "\x1b";
    const type = esc ? input[i++] : match[0];
    if (type === "[" || type === "\x9b") {
      const params = i;
      while (input.charCodeAt(i) >= 0x20 && input.charCodeAt(i) <= 0x3f) i++;
      const args = input.slice(params, i);
      if (input.charCodeAt(i) >= 0x40 && input.charCodeAt(i) <= 0x7e) {
        const final = input[i++]!;
        if (ansi && "mABCDXHKJ".includes(final) && /^[0-9;:]*$/.test(args)) {
          out.push("\x1b[", args, final);
        } else if (ansi && final === "h" && /^\?(47|1047|1049)$/.test(args)) {
          // SerializeAddon writes normal history then homes a new alternate
          // screen. Append it instead, leaving both in scrollable history.
          out.push("\x1b[0m\r\n");
          if (input.startsWith("\x1b[H", i)) i += 3;
        }
      }
    } else if (type && (esc ? "]PX^_" : "\x90\x98\x9d\x9e\x9f").includes(type)) {
      endString.lastIndex = i;
      i = endString.test(input) ? endString.lastIndex : input.length;
    } else if (esc && type && type >= " " && type <= "/") {
      while (input.charCodeAt(i) >= 0x20 && input.charCodeAt(i) <= 0x2f) i++;
      if (input.charCodeAt(i) >= 0x30 && input.charCodeAt(i) <= 0x7e) i++;
    }
    start = control.lastIndex = i;
  }
  out.push(input.slice(start));
  const text = out.join("");
  return ansi ? text : text.replace(/\r?\n/g, "\r\n");
}
