/* @vitest-environment jsdom */

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RichMarkdown, resolveMarkdownImageWorkspacePath } from "./RichMarkdown";
import { buildHtmlPreviewDocument, HtmlViewer } from "./HtmlViewer";
import type { ViewerProps } from "./types";
import type { MonacoModelRegistry } from "../../monacoModelRegistry";
import { createPinnedFilesApi, type PinnedFilesApi } from "../pinnedFilesApi";
import type { OpenProjectBinding } from "../../../../../shared/types";

// Mermaid lazy-imports inside the component; stub it so the spawned import
// resolves immediately to a no-op renderer.
vi.mock("mermaid", () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn(async () => ({ svg: "<svg data-testid=\"mermaid-svg\"></svg>" })),
  },
}));

// Spread the real module so newer exports (`openLinkFromUi`, …) stay defined for
// anything else in the tree that imports them; only the opener is stubbed.
vi.mock("../../../../lib/openExternal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../lib/openExternal")>()),
  openUrlInAdeBrowser: vi.fn(),
}));

// The HTML viewer's source mode is Monaco; only its preview is under test.
vi.mock("./CodeViewer", () => ({
  SourceCodeViewer: () => null,
}));

afterEach(() => {
  cleanup();
});

describe("RichMarkdown", () => {
  it("sanitizes raw html while preserving document-safe anchors and subscript", () => {
    const { container } = render(
      <RichMarkdown
        source={[
          "<script>alert(1)</script>",
          "<a href=\"javascript:alert(1)\">bad href</a>",
          "<sub>2026-05-22</sub>",
          "<a id=\"section-foo\" href=\"#phase-a\">jump</a>",
        ].join("\n\n")}
      />,
    );

    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent ?? "").not.toContain("alert(1)");

    const links = Array.from(container.querySelectorAll("a"));
    const badHref = links.find((link) => link.textContent === "bad href");
    expect(badHref).toBeTruthy();
    expect(badHref?.getAttribute("href") ?? "").not.toMatch(/^javascript:/i);

    expect(container.querySelector("sub")?.textContent).toBe("2026-05-22");
    const anchor = container.querySelector("a#section-foo");
    expect(anchor).toBeTruthy();
    expect(anchor?.getAttribute("href")).toBe("#phase-a");
  });

  it("loads repo-relative images via the pinned files API and revokes blob URLs on unmount", async () => {
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const createObjectURL = vi.fn(() => "blob:ade-test/home-png");
    const revokeObjectURL = vi.fn();
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    try {
      const readFile = vi.fn(async () => ({
        content: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"),
        encoding: "base64" as const,
        size: 4,
        mimeType: "image/png",
      }));
      const files = {
        readFile,
        // The viewer follows the workspace's change feed to reload a linked
        // image whose own file changed; this test's file stays put.
        onChange: () => () => undefined,
      } as unknown as PinnedFilesApi;

      const { container, unmount } = render(
        <RichMarkdown
          source={"![Home mockup](./mockups/home.png)"}
          workspaceId="lane-1"
          filePath="docs/design/overview.md"
          files={files}
        />,
      );

      await waitFor(() => {
        const img = container.querySelector("img");
        expect(img?.getAttribute("src")).toBe("blob:ade-test/home-png");
        expect(img?.getAttribute("alt")).toBe("Home mockup");
      });
      expect(readFile).toHaveBeenCalledWith({
        workspaceId: "lane-1",
        path: "docs/design/mockups/home.png",
      });

      unmount();
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:ade-test/home-png");
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });

});

describe("resolveMarkdownImageWorkspacePath", () => {
  it("resolves sibling, parent, root-relative, and percent-encoded paths", () => {
    expect(resolveMarkdownImageWorkspacePath("home.png", "docs/spec.md")).toBe("docs/home.png");
    expect(resolveMarkdownImageWorkspacePath("./sub/a.png?raw=1#dark", "docs/spec.md")).toBe("docs/sub/a.png");
    expect(resolveMarkdownImageWorkspacePath("../assets/My%20Mock.png", "docs/design/spec.md")).toBe("docs/assets/My Mock.png");
    expect(resolveMarkdownImageWorkspacePath("/public/logo.svg", "docs/design/spec.md")).toBe("public/logo.svg");
  });

  it("returns null for external URLs and paths escaping the workspace root", () => {
    expect(resolveMarkdownImageWorkspacePath("https://example.com/a.png", "docs/spec.md")).toBeNull();
    expect(resolveMarkdownImageWorkspacePath("data:image/png;base64,AA==", "docs/spec.md")).toBeNull();
    expect(resolveMarkdownImageWorkspacePath("../../outside.png", "docs/spec.md")).toBeNull();
    expect(resolveMarkdownImageWorkspacePath("#section", "docs/spec.md")).toBeNull();
  });
});

describe("HtmlViewer preview", () => {
  const pin: OpenProjectBinding = { kind: "local", key: "local:/repo", rootPath: "/repo", displayName: "repo" };
  function htmlProps(source: string): ViewerProps {
    return {
      files: createPinnedFilesApi(pin),
      workspaceId: "workspace-a",
      rootPath: "/repo",
      pathPin: pin,
      tab: {
        id: "workspace-a::index.html",
        workspaceId: "workspace-a",
        laneId: "lane-a",
        path: "index.html",
        title: "index.html",
        viewerKind: "html",
        languageId: "html",
        preview: false,
        pinned: false,
      },
      content: { content: source, encoding: "utf-8", size: source.length, languageId: "html", isBinary: false },
      readOnly: false,
      theme: "dark",
      registry: { isDirty: vi.fn(() => false), getValue: vi.fn(() => null) } as unknown as MonacoModelRegistry,
    };
  }

  it("renders HTML in a lazy, fully sandboxed, no-referrer iframe", () => {
    render(<HtmlViewer {...htmlProps("<h1>Hello</h1>")} />);

    const frame = screen.getByTestId("files-html-preview");
    expect(frame.getAttribute("sandbox")).toBe("");
    expect(frame.getAttribute("loading")).toBe("lazy");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("srcdoc")).toContain("<h1>Hello</h1>");
  });

  it("blocks network-capable document controls and injects the restrictive preview policy", () => {
    const parseFromString = vi.spyOn(DOMParser.prototype, "parseFromString");
    const previewDocument = buildHtmlPreviewDocument(
      '<!-- <head> must not capture policy injection --><html><head><base href="https://example.com"><meta content="0;url=https://example.com" http-equiv="refresh"></head><body class="app">Safe</body></html>',
    );

    expect(parseFromString).not.toHaveBeenCalled();
    expect(previewDocument).not.toMatch(/<base\b/i);
    expect(previewDocument).not.toMatch(/http-equiv="refresh"/i);
    expect(previewDocument).toContain("Content-Security-Policy");
    expect(previewDocument).toContain("default-src 'none'");
    expect(previewDocument).toContain("form-action 'none'");
    expect(previewDocument).toContain('<body class="app">');
  });
});
