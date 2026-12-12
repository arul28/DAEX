/**
 * Off-main-thread Shiki syntax highlighter worker.
 *
 * Lazily spawned on the first uncached code block and terminated by
 * `CodeHighlighter.tsx` after ~15 s of idle so grammar compilation and
 * TextMate tokenization never block typing or streaming frames and hold zero
 * memory when idle.
 */
import type { ShikiThemeData } from "../../theme/codeTheme";
import { createShikiHighlightEngine } from "./codeHighlighterEngine";

export type CodeHighlightWorkerRequest = {
  id: number;
  code: string;
  language: string;
  themeData: ShikiThemeData | null;
};

export type CodeHighlightWorkerResponse = {
  id: number;
  html: string;
};

type WorkerScope = {
  onmessage: ((event: MessageEvent<CodeHighlightWorkerRequest>) => void) | null;
  postMessage(message: CodeHighlightWorkerResponse): void;
};

const engine = createShikiHighlightEngine();
const workerSelf = self as unknown as WorkerScope;

workerSelf.onmessage = (event: MessageEvent<CodeHighlightWorkerRequest>) => {
  const { id, code, language, themeData } = event.data;
  void engine.highlight(code, language, themeData)
    .then((html) => {
      workerSelf.postMessage({ id, html });
    })
    .catch(() => {
      workerSelf.postMessage({ id, html: "" });
    });
};
