import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type * as HeadlessXterm from "@xterm/headless";
import type * as XtermSerialize from "@xterm/addon-serialize";
import { savedTerminalAnsi } from "../../../shared/savedTerminalAnsi";
import { redactSecrets } from "../shared/utils";

type HeadlessXtermModule = typeof HeadlessXterm;
type XtermSerializeModule = typeof XtermSerialize;
export type HeadlessTerminalCtor = HeadlessXtermModule["Terminal"];
export type SerializeAddonCtor = XtermSerializeModule["SerializeAddon"];

let cachedHeadlessXterm: { HeadlessTerminal: HeadlessTerminalCtor; SerializeAddon: SerializeAddonCtor } | null = null;
export function loadHeadlessXterm(): { HeadlessTerminal: HeadlessTerminalCtor; SerializeAddon: SerializeAddonCtor } {
  if (!cachedHeadlessXterm) {
    const req = createRequire(typeof __filename === "string" ? __filename : fileURLToPath(import.meta.url));
    const rawHeadless = req("@xterm/headless") as HeadlessXtermModule & { default?: HeadlessXtermModule };
    const rawSerialize = req("@xterm/addon-serialize") as XtermSerializeModule & { default?: XtermSerializeModule };
    const headlessMod = rawHeadless.default ?? rawHeadless;
    const serializeMod = rawSerialize.default ?? rawSerialize;
    cachedHeadlessXterm = {
      HeadlessTerminal: headlessMod.Terminal,
      SerializeAddon: serializeMod.SerializeAddon,
    };
  }
  return cachedHeadlessXterm;
}

/** A style boundary must neither hide a token from the redactor nor be
 * consumed as part of a token. Check the visible text across boundaries too. */
export function protectCloudScreen(serialized: string): string {
  const safe = savedTerminalAnsi(serialized, "xterm");
  const csi = /(\x1b\[[0-9;:]*[A-Zm])/g;
  const plain = safe.replace(csi, "");
  const redacted = redactSecrets(plain);
  if (redacted === plain) return safe;
  const colored = safe.split(csi).map((run, i) => i % 2 ? run : redactSecrets(run)).join("");
  if (colored.replace(csi, "") === redacted) return colored;
  // Split tokens: drop styling just on affected lines. Multi-line secrets
  // take precedence over formatting if the line count itself changed.
  const lines = redacted.split("\n");
  const source = colored.split("\n");
  if (source.length !== lines.length) return redacted;
  return lines.map((line, i) => source[i]!.replace(csi, "") === line ? source[i] : "\x1b[0m" + line).join("\n");
}

export function serializeCloudTerminal(addon: XtermSerialize.SerializeAddon, maxBytes: number): string {
  let screen = "";
  for (const scrollback of [10_000, 1000, 500, 200, 50, 0]) {
    const raw = addon.serialize({ scrollback, excludeModes: true });
    if (scrollback && Buffer.byteLength(raw) > maxBytes) continue;
    screen = protectCloudScreen(raw);
    if (Buffer.byteLength(screen) <= maxBytes) return screen;
  }
  // Even the viewport can be oversized with per-cell truecolor or combining
  // marks. Keep complete rows, never a partial escape or UTF-8 sequence.
  const lines = screen.split("\r\n");
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    bytes += Buffer.byteLength(lines[i]!) + (i === lines.length - 1 ? 0 : 2);
    if (bytes > maxBytes) {
      if (i < lines.length - 1) return lines.slice(i + 1).join("\r\n");
      // One soft-wrapped row can span the entire grid.
      const row = Buffer.from(lines[i]!);
      let start = row.length - maxBytes;
      while (start < row.length && (row[start]! & 0xc0) === 0x80) start++;
      const esc = row.lastIndexOf(0x1b, start);
      if (esc >= 0 && esc < start && /^\x1b(?:\[[0-9;:]*)?$/.test(row.toString("utf8", esc, start))) {
        // The cut is inside a CSI. Resume immediately after its final byte.
        if (row[start] === 0x5b) start++;
        while (start < row.length && row[start]! < 0x40) start++;
        start++;
      }
      return row.toString("utf8", start);
    }
  }
  return screen;
}

/** Exited sessions can outlive both the mirror and its disk checkpoint. */
export async function replayCloudTerminal(
  raw: string, maxBytes: number, cols?: number, rows?: number,
): Promise<string> {
  if (!raw) return "";
  const { HeadlessTerminal, SerializeAddon } = loadHeadlessXterm();
  const terminal = new HeadlessTerminal({
    allowProposedApi: true, scrollback: 10_000, convertEol: true,
    cols: cols && Number.isFinite(cols) ? Math.max(20, Math.min(400, Math.floor(cols))) : 120,
    rows: rows && Number.isFinite(rows) ? Math.max(6, Math.min(200, Math.floor(rows))) : 40,
  });
  try {
    const addon = new SerializeAddon();
    terminal.loadAddon(addon as Parameters<typeof terminal.loadAddon>[0]);
    await new Promise<void>((resolve) => terminal.write(raw, resolve));
    return serializeCloudTerminal(addon, maxBytes);
  } finally {
    terminal.dispose();
  }
}
