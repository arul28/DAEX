import { withoutDuplicateClaudeWelcome } from "../../../shared/claudeTerminalSetup";
import { useLayoutEffect, useMemo, useRef } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { DEFAULT_TERMINAL_FONT_FAMILY } from "../../state/appStore";
import { useTerminalAppearance, webZoomFactor } from "./useTerminalAppearance";

/** Offline xterm. No PTY, focus hooks, link providers or outgoing data path. */
export function SavedTerminalScreen({ screen, title }: { screen: string; title: string }) {
  const host = useRef<HTMLDivElement>(null);
  const viewer = useRef<{ term: Terminal; resize: () => void } | null>(null);
  const { termTheme, resolvedPreferences } = useTerminalAppearance();

  const options = useMemo(() => ({
    theme: termTheme,
    fontFamily: resolvedPreferences.fontFamily || DEFAULT_TERMINAL_FONT_FAMILY,
    fontSize: Math.round(resolvedPreferences.fontSize),
    lineHeight: resolvedPreferences.lineHeight,
  }), [termTheme, resolvedPreferences]);
  const appearance = useRef(options);
  useLayoutEffect(() => {
    appearance.current = options;
    const current = viewer.current;
    if (!current) return;
    current.term.options = options;
    current.resize();
  }, [options]);

  useLayoutEffect(() => {
    const node = host.current;
    if (!node) return;
    const term = new Terminal({
      ...appearance.current,
      disableStdin: true,
      cursorBlink: false,
      cursorInactiveStyle: "none",
      minimumContrastRatio: 1.1,
      macOptionClickForcesSelection: true,
      // A narrow window may reflow the 10k-line source grid into many more rows.
      scrollback: 100_000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(node);
    term.attachCustomKeyEventHandler((event) => {
      if (event.key.toLowerCase() !== "c" || !(event.ctrlKey || event.metaKey) || !term.hasSelection()) return true;
      // Let xterm's native copy event handle Cmd+C and browsers without
      // async clipboard access. Ctrl+C would normally send an interrupt.
      if (event.metaKey || !navigator.clipboard?.writeText) return false;
      if (event.type === "keydown" && !event.repeat) {
        event.preventDefault();
        void navigator.clipboard.writeText(term.getSelection()).catch(() => undefined);
      }
      return false;
    });

    let disposed = false;
    let written = false;
    const resize = () => {
      if (disposed || !node.clientWidth || !node.clientHeight) return;
      // As in TerminalView, cancel hosted CSS zoom so xterm selection
      // coordinates stay aligned with the rendered grid at every row.
      const zoom = webZoomFactor();
      node.style.zoom = zoom === 1 ? "" : String(1 / zoom);
      const fontSize = Math.round(appearance.current.fontSize * zoom);
      if (fontSize !== term.options.fontSize) term.options.fontSize = fontSize;
      const { baseY, viewportY } = term.buffer.active;
      fit.fit();
      if (!written) {
        written = true;
        term.write("\x1b[?25l" + withoutDuplicateClaudeWelcome(screen), () => {
          if (!disposed) term.scrollToBottom();
        });
      } else if (baseY === viewportY) {
        term.scrollToBottom();
      }
    };
    viewer.current = { term, resize };
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    window.addEventListener("resize", resize);
    window.visualViewport?.addEventListener("resize", resize);
    resize();
    return () => {
      disposed = true;
      observer.disconnect();
      window.removeEventListener("resize", resize);
      window.visualViewport?.removeEventListener("resize", resize);
      viewer.current = null;
      term.dispose();
    };
  }, [screen]);

  return (
    <div className="h-full w-full overflow-hidden rounded-none px-2 py-1" style={{ backgroundColor: termTheme.background }}>
      <div ref={host} className="ade-terminal-host overflow-hidden [&_.xterm-viewport]:!bg-transparent" aria-label={"Saved output of " + title} />
    </div>
  );
}
