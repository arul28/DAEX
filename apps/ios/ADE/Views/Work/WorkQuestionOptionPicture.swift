import SwiftUI
import WebKit

// What a choice looks like, drawn: a mockup as the page it is, an ASCII sketch
// with its columns kept, code in its colors, anything else as Markdown. Desktop
// twin: `questionOptionPicture.tsx` and `QuestionPictureDialog.tsx`.

/// A choice's picture, by how it has to be drawn.
enum WorkOptionPicture: Equatable {
  case html(String)
  case drawing(String)
  case code(String, language: String)
  case markdown(String)

  init?(_ option: WorkPendingQuestionOption) {
    guard option.isPictured, let preview = option.preview else { return nil }
    let text = preview.replacing("\r", with: "").replacing(/^\s*\n|\s+$/, with: "")
    // Claude sends its HTML with no format named beside it, and an older host calls it Markdown.
    if option.previewFormat?.lowercased() == "html" || (text.hasSuffix(">") && text.prefixMatch(of: /\s*<[A-Za-z][\w\-]*[\s\/>]/) != nil) {
      self = .html(text)
      return
    }
    let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
    if let open = lines.first?.wholeMatch(of: /```([\w+#.\-]*).*/), lines.count > 1, lines.last == "```",
       !lines.dropFirst().dropLast().contains(where: { $0.hasPrefix("```") }) {
      let language = open.output.1.lowercased()
      let body = lines.dropFirst().dropLast().joined(separator: "\n")
      self = ["", "text", "txt", "plain", "ascii", "plaintext"].contains(language) ? .drawing(body) : .code(body, language: language)
      return
    }
    self = Self.looksDrawn(lines) ? .drawing(text) : .markdown(text)
  }

  /// Text whose columns only line up as written. Markdown that indents its own
  /// lists, or pads a table, is not. Desktop twin: `looksDrawn`.
  private static func looksDrawn(_ lines: [Substring]) -> Bool {
    var fence: Substring?
    var words: [Substring] = []
    for line in lines {
      if let open = fence {
        if line.hasPrefix(open) { fence = nil }
      } else if line.hasPrefix("```") || line.hasPrefix("~~~") {
        fence = line.prefix(3)
      } else {
        words.append(line)
      }
    }
    if words.contains(where: { $0.prefixMatch(of: /\s*\+--/) != nil || $0.contains { workWireframeGlyphs.contains($0) } }) { return true }
    if words.count != lines.count || isMarkdown(words) { return false }
    return words.filter { workLineHasAlignedColumnGap($0) || $0.prefixMatch(of: /\s{2,}\S/) != nil }.count >= 2
  }

  /// A heading, a quote, the rule under a table's head, bold words, or two
  /// top-level list items. One "#" may be a comment, unless a blank line
  /// follows; lines that also start with "+" are a diff.
  private static func isMarkdown(_ lines: [Substring]) -> Bool {
    for (index, line) in lines.enumerated() {
      if line.prefixMatch(of: /#{2,6} \S|> \S|\s*\|?\s*:?-{3,}:?\s*\|/) != nil || line.firstMatch(of: /\*\*[^\s*][^*]*\*\*/) != nil { return true }
      if line.hasPrefix("# "), index + 1 < lines.count, lines[index + 1].allSatisfy(\.isWhitespace) { return true }
    }
    return lines.filter { $0.prefixMatch(of: /\s?(?:[-*]|\d+[.)]) +\S/) != nil }.count >= 2 && !lines.contains { $0.hasPrefix("+") }
  }
}

/// Drawn small on an answer, where nothing in it takes a tap; read up close.
struct WorkOptionPictureView: View {
  let picture: WorkOptionPicture
  let width: CGFloat
  let height: CGFloat
  /// The tallest it may be on an answer; nil is the closer look, which shows all of it.
  var cap: CGFloat?
  /// How tall it came out, so pictures in one row can share a height.
  var onHeight: (CGFloat) -> Void = { _ in }

  var body: some View {
    let paper = RoundedRectangle(cornerRadius: Self.corner, style: .continuous)
    Group {
      // A page rounds its own corners: SwiftUI rounds a web view wrong once a scroll view cuts it.
      if case .html(let html) = picture {
        WorkMockupPage(html: html, width: width, cap: cap, onHeight: onHeight)
          // A page loads once, so another one is another view.
          .id(html)
          .frame(width: width, height: height)
          // Until it has loaded: light, as nearly every page is.
          .background(settingsProviderHexColor(0xF1EFF6), in: paper)
      } else {
        drawn
          .frame(width: width, height: height, alignment: startsAtLeft ? .topLeading : .top)
          .mask(alignment: .top) { fade }
          .background(ADEColor.pageBackground)
          .clipShape(paper)
      }
    }
    .overlay(paper.strokeBorder(ADEColor.textPrimary.opacity(0.12), lineWidth: 1))
    .allowsHitTesting(cap == nil)
    .accessibilityHidden(cap != nil)
  }

  fileprivate static let corner: CGFloat = 10

  /// What is cut fades out, so it reads as more below.
  @ViewBuilder
  private var fade: some View {
    if let cap {
      LinearGradient(stops: [.init(color: .black, location: 1 - 38 / cap), .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom)
        .frame(height: cap)
    } else {
      Rectangle()
    }
  }

  /// Code too wide for its place loses the ends of its lines, never the starts.
  private var startsAtLeft: Bool {
    switch picture {
    case .code, .markdown: true
    case .html, .drawing: false
    }
  }

  @ViewBuilder
  private var drawn: some View {
    switch picture {
    case .html: EmptyView()
    case .drawing(let text):
      // Every column shows; only a very wide sketch is cut, and scrolls up close.
      let columns = max(8, text.split(separator: "\n").map(\.count).max() ?? 8)
      let size = min(cap == nil ? 14 : 11.5, max(cap == nil ? 8 : 5, (width - 20) / (CGFloat(columns) * 0.602)))
      mono(Text(text), size: size, spacing: size * 0.12)
        .frame(maxWidth: .infinity)
    case .code(let code, let language):
      let size: CGFloat = cap == nil ? 12.5 : 9.5
      mono(Text(colored(code, language, size: size)), size: size, spacing: 2.5)
        .frame(maxWidth: .infinity, alignment: .leading)
    case .markdown(let text):
      // On an answer it is a page seen from further away, laid out wider and drawn smaller.
      let scale: CGFloat = cap == nil ? 1 : 0.7
      WorkMarkdownRenderer(markdown: text)
        .dynamicTypeSize(cap == nil ? .large : .small)
        .padding(cap == nil ? 10 : 14)
        .frame(width: width / scale, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .onGeometryChange(for: CGFloat.self, of: \.size.height) { onHeight($0 * scale) }
        .scaleEffect(scale, anchor: .topLeading)
    }
  }

  private func colored(_ code: String, _ language: String, size: CGFloat) -> AttributedString {
    var colored = SyntaxHighlighter.highlightedAttributedString(code, as: .detect(languageId: language, filePath: "snippet.\(language)"))
    colored.font = .system(size: size, design: .monospaced)
    return colored
  }

  /// Lines keep their columns: up close a long one scrolls sideways.
  @ViewBuilder
  private func mono(_ text: Text, size: CGFloat, spacing: CGFloat) -> some View {
    let lines = text
      .font(.system(size: size, design: .monospaced))
      .foregroundStyle(ADEColor.textPrimary)
      .lineSpacing(spacing)
      .fixedSize()
      .padding(10)
      .onGeometryChange(for: CGFloat.self, of: \.size.height) { onHeight($0) }
    if cap == nil {
      ScrollView(.horizontal, showsIndicators: false) { lines }.scrollBounceBehavior(.basedOnSize, axes: .horizontal)
    } else {
      lines
    }
  }
}

// MARK: - A mockup

/// The agent's HTML as a still page, scaled to its place. It runs no script and
/// reaches no network, and nothing on it can be followed.
private struct WorkMockupPage: View {
  let html: String
  let width: CGFloat
  let cap: CGFloat?
  let onHeight: (CGFloat) -> Void

  @State private var page: WorkMockupWebView.Page?

  var body: some View {
    let size = page?.size ?? CGSize(width: WorkMockupWebView.pageWidth, height: 240)
    let scale = scale(for: size)
    WorkMockupWebView(html: html, scale: scale, page: $page)
      .opacity(page == nil ? 0 : 1)
      .onChange(of: page) { if page != nil { onHeight(size.height * scale) } }
      .onChange(of: width) { if page != nil { onHeight(size.height * scale) } }
  }

  /// As wide as its place, and up to a fifth smaller when that shows all of a
  /// tall one. Words in code that small are only texture, so code is cropped.
  private func scale(for size: CGSize) -> CGFloat {
    let fit = width / size.width
    guard let cap else { return min(fit, 1.5) }
    return min(max(min(fit, max(fit * 0.8, cap / size.height)), page?.isCode == true ? 0.72 : 0.3), 1)
  }
}

private struct WorkMockupWebView: UIViewRepresentable {
  struct Page: Equatable {
    let size: CGSize
    let paper: UIColor
    let isCode: Bool
  }

  /// The width a mockup is laid out in when it names none. Agents draw them about 360 points wide.
  static let pageWidth: CGFloat = 480

  let html: String
  let scale: CGFloat
  @Binding var page: Page?

  /// The policy comes first, so it holds for everything the agent wrote after it.
  private var document: String {
    """
    <!doctype html><html><head>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; img-src data: blob:; media-src data: blob:; font-src data:; style-src 'unsafe-inline'">
    <meta name="referrer" content="no-referrer">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>html{background:transparent;-webkit-text-size-adjust:100%}body{margin:0;display:inline-block;font:14px/1.45 -apple-system,sans-serif;color:#1b1b1f}</style>
    </head><body>\(html)</body></html>
    """
  }

  func makeCoordinator() -> Coordinator { Coordinator(page: $page) }

  func makeUIView(context: Context) -> Frame {
    let configuration = WorkSandboxedWebView.configuration()
    configuration.defaultWebpagePreferences.allowsContentJavaScript = false
    let webView = WorkSandboxedWebView.make(
      frame: CGRect(x: 0, y: 0, width: Self.pageWidth, height: 240), configuration: configuration, navigationDelegate: context.coordinator
    )
    webView.isUserInteractionEnabled = false
    webView.loadHTMLString(document, baseURL: nil)
    return Frame(webView)
  }

  func updateUIView(_ view: Frame, context: Context) {
    view.backgroundColor = page?.paper
    view.pageSize = page?.size
    view.scale = scale
  }

  static func dismantleUIView(_ view: Frame, coordinator: Coordinator) {
    view.webView.stopLoading()
    view.webView.navigationDelegate = nil
    view.webView.uiDelegate = nil
  }

  /// The page's paper, with the page on it at its own size and drawn smaller:
  /// a short one in the middle, a tall one from its top.
  final class Frame: UIView {
    let webView: WKWebView
    var pageSize: CGSize? { didSet { if pageSize != oldValue { setNeedsLayout() } } }
    var scale: CGFloat = 1 { didSet { if scale != oldValue { setNeedsLayout() } } }

    init(_ webView: WKWebView) {
      self.webView = webView
      super.init(frame: .zero)
      clipsToBounds = true
      layer.cornerRadius = WorkOptionPictureView.corner
      layer.cornerCurve = .continuous
      isUserInteractionEnabled = false
      addSubview(webView)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    override func layoutSubviews() {
      super.layoutSubviews()
      // Never narrower than it was laid out in, or the page would wrap again.
      let size = CGSize(width: max(WorkMockupWebView.pageWidth, pageSize?.width ?? 0), height: pageSize?.height ?? 240)
      webView.transform = .identity
      webView.bounds = CGRect(origin: .zero, size: size)
      webView.layer.anchorPoint = .zero
      let drawn = CGSize(width: (pageSize?.width ?? size.width) * scale, height: size.height * scale)
      webView.center = CGPoint(x: max(0, (bounds.width - drawn.width) / 2), y: max(0, (bounds.height - drawn.height) / 2))
      webView.transform = CGAffineTransform(scaleX: scale, y: scale)
    }
  }

  @MainActor
  final class Coordinator: NSObject, WKNavigationDelegate {
    private let page: Binding<Page?>
    private var loadStarted = false

    init(page: Binding<Page?>) { self.page = page }

    /// Its own first load, and nothing after: no link, no redirect, no refresh.
    func webView(
      _ webView: WKWebView,
      decidePolicyFor navigationAction: WKNavigationAction,
      decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
    ) {
      let isOwnLoad = !loadStarted && navigationAction.targetFrame?.isMainFrame == true && navigationAction.request.url?.scheme == "about"
      loadStarted = true
      decisionHandler(isOwnLoad ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
      let script = """
      (() => {
        const box = document.body.getBoundingClientRect(), root = document.body.querySelector(':scope > :not(style, meta, title, link)');
        const paper = root ? getComputedStyle(root).backgroundColor.match(/^rgb\\((\\d+), (\\d+), (\\d+)\\)$/) : null;
        return [box.width, box.height, root?.tagName === 'PRE' ? 1 : 0, ...(paper ? paper.slice(1).map(Number) : [255, 255, 255])];
      })()
      """
      webView.evaluateJavaScript(script, in: nil, in: .defaultClient) { [page] result in
        guard case .success(let value) = result, let read = (value as? [NSNumber])?.map(\.doubleValue), read.count == 6 else { return }
        page.wrappedValue = Page(
          size: CGSize(width: max(1, read[0].rounded(.up)), height: max(1, read[1].rounded(.up))),
          paper: UIColor(red: read[3] / 255, green: read[4] / 255, blue: read[5] / 255, alpha: 1),
          isCode: read[2] == 1
        )
      }
    }
  }
}

// MARK: - The closer look

/// A choice's picture up close. The other choices with one are a tap away.
struct WorkQuestionPictureSheet: View {
  let question: WorkPendingQuestion
  let picks: Set<String>
  let accent: (fill: Color, label: Color)
  let onPick: (WorkPendingQuestionOption) -> Void

  @State var shown: WorkPendingQuestionOption
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        HStack(alignment: .top, spacing: 12) {
          Text(question.question)
            .font(.title3.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityAddTraits(.isHeader)
            .padding(.top, 8)
          Spacer(minLength: 0)
          Button { dismiss() } label: {
            Image(systemName: "xmark")
              .font(.system(size: 14, weight: .bold))
              .foregroundStyle(ADEColor.textPrimary)
              .frame(width: 44, height: 44)
              .background(WorkPromptCard.choice, in: Circle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Close")
        }
        tabs
        if let picture = WorkOptionPicture(shown) {
          GeometryReader { space in
            WorkOptionPictureView(picture: picture, width: space.size.width, height: height, onHeight: { height = $0 })
          }
          .frame(height: height)
          .id(shown.value)
        }
        if let description = shown.description, !description.isEmpty {
          Text(description)
            .font(.callout)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.horizontal, 16)
      .padding(.top, 18)
      .padding(.bottom, 16)
      .onGeometryChange(for: CGFloat.self, of: \.size.height) { content = $0 }
    }
    .scrollBounceBehavior(.basedOnSize)
    .safeAreaInset(edge: .bottom) {
      Button(picks.contains(shown.value) ? "Picked" : "Pick this") {
        onPick(shown)
        dismiss()
      }
      .buttonStyle(WorkPromptButtonStyle(kind: .primary, wide: true))
      .padding(.horizontal, 16)
      .padding(.vertical, 8)
      .background(ADEColor.cardBackground)
    }
    .background(ADEColor.cardBackground)
    // As tall as what it shows, up to the whole screen.
    .presentationDetents([.height(content + 64)])
  }

  @State private var content: CGFloat = 480
  @State private var height: CGFloat = 240

  /// On one line that scrolls, so many of them leave the room to the picture.
  private var tabs: some View {
    ScrollViewReader { row in
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 8) {
          ForEach(question.options.filter(\.isPictured), id: \.value) { tab($0).id($0.value) }
        }
      }
      .contentMargins(.horizontal, 16, for: .scrollContent)
      .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
      .padding(.horizontal, -16)
      .onAppear { row.scrollTo(shown.value, anchor: .center) }
      .onChange(of: shown.value) { withAnimation(.smooth(duration: 0.25)) { row.scrollTo(shown.value, anchor: .center) } }
    }
  }

  private func tab(_ option: WorkPendingQuestionOption) -> some View {
    let isShown = option.value == shown.value
    return Button {
      ADEHaptics.light()
      shown = option
    } label: {
      HStack(spacing: 6) {
        if picks.contains(option.value) { Image(systemName: "checkmark").font(.caption2.weight(.bold)) }
        Text(WorkOptionFace(option).label).lineLimit(1)
      }
      .font(.subheadline.weight(isShown ? .semibold : .medium))
      .foregroundStyle(isShown ? accent.label : ADEColor.textPrimary)
      .padding(.horizontal, 14)
      .frame(minHeight: 44)
      .background(isShown ? accent.fill : WorkPromptCard.choice, in: Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(isShown ? .isSelected : [])
  }
}
