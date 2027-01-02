import SwiftUI
import WebKit

/// The one site a NoMac viewer page comes from and stays on.
let cloudNoMacHost = "nomac.app"

/// A page on NoMac's own site, over https.
func cloudIsNoMacPage(_ url: URL) -> Bool {
  url.scheme?.lowercased() == "https" && url.host?.lowercased() == cloudNoMacHost
}

/// A viewer page (the DAEX Cloud iPhone's, or a DAEX Cloud Mac's screen) in a web view that
/// can go nowhere else: no new windows, no link previews, no page `allowsNavigation` refuses.
struct NoMacViewerWebView: UIViewRepresentable {
  let url: URL
  /// False: the page takes no touches (watch only).
  var interactive = true
  let allowsNavigation: (URL) -> Bool
  /// The page failed to load. A load the app itself replaced is no failure.
  let onLoadError: (Error) -> Void
  /// iOS ended the page's process. Nil: the page loads again as it is.
  var onProcessEnded: (() -> Void)?
  /// The page's own status line when it changes (re-delivered every few
  /// seconds so callers can time out a stuck picture); empty when it has none.
  var onStatus: ((String) -> Void)?
  /// Fires (throttled to ~1 s) whenever the person touches the interactive web
  /// view so callers can stamp `personAt` for Cloud iPhone idle tracking.
  var onInteraction: (() -> Void)? = nil

  private static let messageHandlerName = "adeNoMacViewerEvent"

  func makeCoordinator() -> Coordinator { Coordinator(self) }

  func makeUIView(context: Context) -> WKWebView {
    let configuration = WorkSandboxedWebView.configuration()
    let controller = configuration.userContentController
    controller.add(
      NoMacViewerMessageProxy(context.coordinator),
      contentWorld: .page,
      name: Self.messageHandlerName
    )
    controller.addUserScript(WKUserScript(
      source: Self.observerScript,
      injectionTime: .atDocumentStart,
      forMainFrameOnly: true,
      in: .page
    ))
    let webView = WorkSandboxedWebView.make(
      frame: .zero,
      configuration: configuration,
      navigationDelegate: context.coordinator
    )
    webView.isUserInteractionEnabled = interactive
    let recognizer = NoMacTouchObserverGestureRecognizer { [weak coordinator = context.coordinator] in
      coordinator?.noteInteraction()
    }
    recognizer.delegate = context.coordinator
    webView.addGestureRecognizer(recognizer)
    webView.load(URLRequest(url: url))
    context.coordinator.syncStatusHeartbeat()
    return webView
  }

  func updateUIView(_ webView: WKWebView, context: Context) {
    let loaded = context.coordinator.view.url
    context.coordinator.view = self
    context.coordinator.syncStatusHeartbeat()
    // A hardware keyboard must stop reaching the page too.
    if webView.isUserInteractionEnabled, !interactive { webView.endEditing(true) }
    webView.isUserInteractionEnabled = interactive
    if loaded != url {
      context.coordinator.resetStatus()
      if onStatus != nil { context.coordinator.keepPicture(of: webView) }
      webView.load(URLRequest(url: url))
    }
  }

  static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
    coordinator.stop()
    let controller = webView.configuration.userContentController
    controller.removeScriptMessageHandler(forName: messageHandlerName, contentWorld: .page)
    controller.removeAllUserScripts()
    webView.stopLoading()
    webView.navigationDelegate = nil
    webView.uiDelegate = nil
    // Closes the page's connection now, not when the web view is freed.
    webView.loadHTMLString("", baseURL: nil)
  }

  @MainActor
  final class Coordinator: NSObject, WKNavigationDelegate, UIGestureRecognizerDelegate {
    var view: NoMacViewerWebView
    var statusTask: Task<Void, Never>?
    /// The last picture of the page before, over the new page until that one draws.
    private var picture: UIView?
    private var pictureTask: Task<Void, Never>?
    /// True while a fresh page has not reported its first frame yet.
    private var awaitingPictureDrop = false
    /// The page's newest status line, re-sent by the heartbeat.
    private var lastStatus: String?
    private var lastInteractionAt: TimeInterval = 0

    init(_ view: NoMacViewerWebView) {
      self.view = view
    }

    func stop() {
      statusTask?.cancel()
      statusTask = nil
      dropPicture()
    }

    func noteInteraction() {
      guard view.interactive, let onInteraction = view.onInteraction else { return }
      let now = CACurrentMediaTime()
      guard now - lastInteractionAt >= 1.0 else { return }
      lastInteractionAt = now
      onInteraction()
    }

    func gestureRecognizer(
      _ gestureRecognizer: UIGestureRecognizer,
      shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
      true
    }

    func webView(
      _ webView: WKWebView,
      decidePolicyFor navigationAction: WKNavigationAction,
      decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
    ) {
      // A frame of the page's own is not the viewer navigating.
      if navigationAction.targetFrame?.isMainFrame == false {
        decisionHandler(.allow)
        return
      }
      guard let url = navigationAction.request.url, view.allowsNavigation(url) else {
        decisionHandler(.cancel)
        return
      }
      decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
      resetStatus()
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
      resetStatus()
      guard picture != nil else { return }
      awaitingPictureDrop = true
      pictureTask?.cancel()
      // The page's injected observer reports its first frame; this fallback
      // keeps the old picture from covering a page that never reports one.
      pictureTask = Task { [weak self] in
        try? await Task.sleep(for: .seconds(8))
        guard !Task.isCancelled, let self else { return }
        self.dropPicture()
      }
    }

    func keepPicture(of webView: WKWebView) {
      pictureTask?.cancel()
      pictureTask = nil
      awaitingPictureDrop = true
      // A page that never drew has no picture of its own: the one before stays.
      guard picture == nil else { return }
      let bounds = webView.bounds
      guard !bounds.isEmpty else { return }
      // A bitmap: `snapshotView` copies a web page's live layers, which a turn of the phone cuts off.
      var drawn = false
      let image = UIGraphicsImageRenderer(bounds: bounds).image { _ in
        drawn = webView.drawHierarchy(in: bounds, afterScreenUpdates: false)
      }
      guard drawn else { return }
      let still = UIImageView(image: image)
      still.frame = bounds
      still.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      still.contentMode = .scaleAspectFit
      still.backgroundColor = .black
      webView.addSubview(still)
      picture = still
    }

    func dropPicture() {
      pictureTask?.cancel()
      pictureTask = nil
      awaitingPictureDrop = false
      picture?.removeFromSuperview()
      picture = nil
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
      failed(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
      failed(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
      if let ended = view.onProcessEnded { ended() } else { webView.reload() }
    }

    /// Messages from the page's injected observer: first frame, status changes.
    func receive(_ body: Any) {
      guard let message = body as? [String: Any], let type = message["type"] as? String else { return }
      switch type {
      case "drawn":
        if awaitingPictureDrop { dropPicture() }
      case "status":
        let status = message["text"] as? String ?? ""
        lastStatus = status
        view.onStatus?(status)
      default:
        break
      }
    }

    /// Starts or stops the status heartbeat as the view gains or loses `onStatus`.
    func syncStatusHeartbeat() {
      if view.onStatus != nil {
        if statusTask == nil { startStatusHeartbeat() }
      } else {
        statusTask?.cancel()
        statusTask = nil
      }
    }

    /// A new page must not inherit the previous page's status line.
    func resetStatus() {
      lastStatus = nil
    }

    /// The observer pushes status changes; this re-delivers the newest line so
    /// callers that time out a stuck picture still get their ticks.
    func startStatusHeartbeat() {
      statusTask?.cancel()
      statusTask = Task { [weak self] in
        while !Task.isCancelled {
          try? await Task.sleep(for: .seconds(4))
          guard !Task.isCancelled, let self else { return }
          if let status = self.lastStatus { self.view.onStatus?(status) }
        }
      }
    }

    private func failed(_ error: Error) {
      let ns = error as NSError
      if ns.domain == NSURLErrorDomain, ns.code == NSURLErrorCancelled { return }
      dropPicture()
      view.onLoadError(error)
    }
  }

  /// Observes the viewer page in its own JavaScript world and reports, once
  /// per event: the first video frame (`playing`/`loadeddata`), the first
  /// canvas paint (no `[role=status]` assumption: Revyl has none), and each
  /// `[role=status]` text change.
  private static let observerScript = #"""
  (() => {
    if (window.__adeNoMacViewer) return;
    window.__adeNoMacViewer = true;

    const send = (payload) => {
      try {
        window.webkit.messageHandlers.adeNoMacViewerEvent.postMessage(payload);
      } catch (error) {}
    };

    let drawn = false;
    const markDrawn = () => {
      if (drawn) return;
      drawn = true;
      send({ type: "drawn" });
    };
    const rectOf = (element) => {
      if (!element || !element.isConnected) return null;
      return element.getBoundingClientRect();
    };
    const visible = (element) => {
      const rect = rectOf(element);
      return Boolean(rect && rect.width >= 64 && rect.height >= 64);
    };
    const screenSized = (element) => {
      const rect = rectOf(element);
      return Boolean(rect && rect.width >= 120 && rect.height >= 120);
    };
    const statusEmpty = () => {
      const line = document.querySelector("[role=status]");
      return !line || !line.textContent || !line.textContent.trim();
    };
    const positiveFps = (canvas) => {
      try {
        return Number(canvas.dataset && canvas.dataset.fps) > 0;
      } catch (error) {
        return false;
      }
    };
    const paints = new WeakMap();
    const noteCanvas = (canvas) => {
      if (drawn || !canvas || !canvas.isConnected) return;
      try {
        if (canvas.width <= 0 || canvas.height <= 0) return;
        if (!screenSized(canvas)) return;
        const count = paints.get(canvas) || 0;
        if (count <= 0) return;
        if (positiveFps(canvas) || statusEmpty() || count >= 2) markDrawn();
      } catch (error) {}
    };
    const wrap = (proto, name) => {
      if (!proto || typeof proto[name] !== "function") return;
      const original = proto[name];
      try {
        proto[name] = function (...args) {
          const result = original.apply(this, args);
          if (!drawn) {
            try {
              const canvas = this.canvas;
              if (canvas && canvas.width > 0 && canvas.height > 0) {
                paints.set(canvas, (paints.get(canvas) || 0) + 1);
                noteCanvas(canvas);
              }
            } catch (error) {}
          }
          return result;
        };
      } catch (error) {}
    };
    wrap(window.CanvasRenderingContext2D && window.CanvasRenderingContext2D.prototype, "drawImage");
    wrap(window.WebGLRenderingContext && window.WebGLRenderingContext.prototype, "drawArrays");
    wrap(window.WebGLRenderingContext && window.WebGLRenderingContext.prototype, "drawElements");
    wrap(window.WebGL2RenderingContext && window.WebGL2RenderingContext.prototype, "drawArrays");
    wrap(window.WebGL2RenderingContext && window.WebGL2RenderingContext.prototype, "drawElements");
    wrap(window.ImageBitmapRenderingContext && window.ImageBitmapRenderingContext.prototype, "transferFromImageBitmap");

    const watchVideo = (video) => {
      if (!video || video.__adeNoMacWatched) return;
      video.__adeNoMacWatched = true;
      const ready = () => {
        if (!visible(video)) return;
        if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) markDrawn();
      };
      video.addEventListener("playing", ready);
      video.addEventListener("loadeddata", ready);
      ready();
    };
    const scan = (root) => {
      if (!root || !root.querySelectorAll) return;
      if (root.tagName === "VIDEO") watchVideo(root);
      if (root.tagName === "CANVAS") noteCanvas(root);
      root.querySelectorAll("video").forEach(watchVideo);
      root.querySelectorAll("canvas").forEach(noteCanvas);
    };

    let lastStatus = null;
    const readStatus = () => {
      const line = document.querySelector("[role=status]");
      return line && line.textContent ? line.textContent.trim() : "";
    };
    const postStatus = () => {
      const status = readStatus();
      if (status === lastStatus) return;
      lastStatus = status;
      send({ type: "status", text: status });
    };
    let statusScheduled = false;
    const scheduleStatus = () => {
      if (statusScheduled) return;
      statusScheduled = true;
      setTimeout(() => {
        statusScheduled = false;
        postStatus();
      }, 120);
    };

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === "characterData") {
          scheduleStatus();
          continue;
        }
        if (mutation.type !== "childList") continue;
        scheduleStatus();
        for (const node of mutation.addedNodes) {
          if (node.nodeType === 1) scan(node);
        }
      }
    });
    observer.observe(document, { childList: true, subtree: true, characterData: true });
    scan(document);
    postStatus();
    document.addEventListener("DOMContentLoaded", () => { scan(document); scheduleStatus(); }, { once: true });
    window.addEventListener("load", () => { scan(document); scheduleStatus(); }, { once: true });
  })();
  """#
}

/// Weak bridge between WebKit's message handler (strongly retained by the user
/// content controller) and the coordinator, so the page cannot keep it alive.
@MainActor
private final class NoMacViewerMessageProxy: NSObject, WKScriptMessageHandler {
  private weak var coordinator: NoMacViewerWebView.Coordinator?

  init(_ coordinator: NoMacViewerWebView.Coordinator) {
    self.coordinator = coordinator
  }

  func userContentController(
    _ userContentController: WKUserContentController,
    didReceive message: WKScriptMessage
  ) {
    guard message.frameInfo.isMainFrame else { return }
    coordinator?.receive(message.body)
  }
}

/// Passive touch observer attached to `NoMacViewerWebView` so user taps/drags
/// stamp `personAt` without cancelling, delaying, or intercepting touches.
private final class NoMacTouchObserverGestureRecognizer: UIGestureRecognizer {
  private let onTouch: () -> Void

  init(onTouch: @escaping () -> Void) {
    self.onTouch = onTouch
    super.init(target: nil, action: nil)
    cancelsTouchesInView = false
    delaysTouchesBegan = false
    delaysTouchesEnded = false
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    onTouch()
    state = .failed
  }
}
