import { useMemo, useState, type CSSProperties, type ReactNode } from "react";
import type { PendingInputOption } from "../../../shared/types";
import { readOptionPicture, type OptionPicture } from "../../../shared/questionOptions";
import { buildHtmlPreviewDocument } from "../../lib/htmlPreviewDocument";
import { ChatMarkdown } from "./chatMarkdown";
import { HighlightedCode } from "./CodeHighlighter";

/**
 * What a choice looks like, drawn: a mockup as the page it is, an ASCII sketch
 * with its columns kept, code in its colors, anything else as Markdown. On an
 * answer it is scaled down to the tile; `large` is the closer look.
 */
export function OptionPictureView({ option, large = false }: { option: PendingInputOption; large?: boolean }) {
  const picture = useMemo(() => readOptionPicture(option.preview ?? "", option.previewFormat), [option.preview, option.previewFormat]);
  // Small, or a page: looked at, never used. Up close, words can be read out, selected and followed.
  const still = !large || picture.kind === "html" ? { "aria-hidden": !large, inert: "" } : {};
  return (
    <div className="ade-qp" data-kind={picture.kind} data-large={large || undefined} {...still}>
      <PictureBody picture={picture} />
    </div>
  );
}

function PictureBody({ picture }: { picture: OptionPicture }): ReactNode {
  switch (picture.kind) {
    case "html":
      return <MockupPage html={picture.html} />;
    case "drawing": {
      const lines = picture.text.split("\n");
      const columns = Math.max(8, ...lines.map((line) => line.length));
      return <pre className="ade-qp-drawing" style={{ "--qp-columns": columns } as CSSProperties}>{picture.text}</pre>;
    }
    case "code":
      return <HighlightedCode code={picture.code} language={picture.language} />;
    case "markdown":
      return <div className="ade-qp-markdown"><ChatMarkdown>{picture.text}</ChatMarkdown></div>;
  }
}

/** The width a mockup is laid out in when it names none. Agents draw them about 360 px wide. */
const PAGE_WIDTH = 480;
const PAGE_STYLE = "html{background:transparent}body{margin:0;display:inline-block;font:14px/1.45 system-ui,sans-serif;color:#1b1b1f}";

/**
 * The agent's HTML as a still page, scaled to its place by the style sheet. The
 * frame may not run scripts (`allow-same-origin` alone; with `allow-scripts` it
 * could leave the sandbox), and it has our origin only so its size can be read.
 * The document's own policy keeps it off the network.
 */
function MockupPage({ html }: { html: string }) {
  const [page, setPage] = useState<{ width: number; height: number; paper: string; isCode: boolean } | null>(null);
  const srcDoc = useMemo(() => buildHtmlPreviewDocument(html, PAGE_STYLE), [html]);
  const measure = (frame: HTMLIFrameElement) => {
    const body = frame.contentDocument?.body;
    if (!body) return;
    const box = body.getBoundingClientRect();
    const root = body.firstElementChild;
    const paper = root ? frame.contentWindow!.getComputedStyle(root).backgroundColor : "";
    setPage({
      width: Math.max(1, Math.ceil(box.width)),
      height: Math.max(1, Math.ceil(box.height)),
      paper: paper.startsWith("rgb(") ? paper : "#fff",
      isCode: root?.tagName === "PRE",
    });
  };
  return (
    <div
      className="ade-qp-page"
      data-code={page?.isCode || undefined}
      data-measured={page ? "" : undefined}
      style={page ? { "--qp-w": page.width, "--qp-h": page.height, backgroundColor: page.paper } as CSSProperties : undefined}
    >
      <iframe
        title=""
        tabIndex={-1}
        sandbox="allow-same-origin"
        referrerPolicy="no-referrer"
        srcDoc={srcDoc}
        width={Math.max(PAGE_WIDTH, page?.width ?? 0)}
        height={page?.height ?? 240}
        onLoad={(event) => measure(event.currentTarget)}
      />
    </div>
  );
}
