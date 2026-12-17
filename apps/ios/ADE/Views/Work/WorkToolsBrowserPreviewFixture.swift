#if DEBUG
import SwiftUI
import UIKit

/// Offline preview fixture provider for the redesigned chat Browser panel.
///
/// `duo-work-browser` renders responsive Phone and Desktop page layouts
/// programmatically at the exact `WorkToolsBrowserViewport` size requested by
/// `WorkToolsSheet`, with no binary assets, network, or desktop host required.
@MainActor
enum WorkToolsBrowserPreviewProvider {
  enum Scenario: String, CaseIterable, Identifiable {
    /// Default live browser panel in Phone layout; toggling Phone ↔ Desktop
    /// visibly switches the remote page image and updates verified layout state.
    case live
    /// Starts in Desktop layout (1280px multi-column desktop page).
    case desktop
    /// Maximized full-screen browser panel (edge-to-edge, no sheet nav chrome).
    case expanded
    /// Agent actively browsing the watched tab: Phone/Desktop switch is blocked
    /// until the person taps Take over.
    case agentBrowsing
    /// Host blocked remote layout switch (e.g. tab focused on desktop) with
    /// an actionable reason banner.
    case viewportBlocked
    /// Failed page load with one-line reason and Reload action.
    case loadError

    var id: String { rawValue }
  }

  static let laneId = "preview-browser-lane"

  /// Builds a ready-to-render `WorkToolsSheet` configured for `scenario`.
  static func view(for scenario: Scenario = .live, embedded: Bool = false) -> WorkToolsSheet {
    let isAgent = scenario == .agentBrowsing
    let state = makeLaneState(agentBrowsing: isAgent)
    return WorkToolsSheet(
      laneId: laneId,
      tool: .browser,
      embedded: embedded,
      previewState: state,
      previewFrame: phonePageImage,
      previewDesktopFrame: desktopPageImage,
      previewViewportFrameProvider: { renderPage(for: $0) },
      previewAllowsTabClose: true,
      previewLiveBrowser: true,
      previewLiveLoadError: scenario == .loadError ? "ERR_CONNECTION_REFUSED" : nil,
      previewInitialPhoneSize: scenario == .desktop ? false : true,
      previewBrowserExpanded: scenario == .expanded,
      previewViewportNote: scenario == .viewportBlocked
        ? "Someone is looking at this tab on the desktop, so it keeps the desktop's size."
        : nil,
      previewCanControl: true,
      previewSupportsDesktopViewport: true
    )
  }

  static func makeLaneState(agentBrowsing: Bool = false) -> WorkToolsLaneState {
    let tabs: [WorkToolsBrowserTab] = [
      WorkToolsBrowserTab(
        id: "preview-tab-repo",
        title: "walidboulanouar/freefall",
        url: "https://github.com/walidboulanouar/freefall",
        ownerChatSessionId: agentBrowsing ? "preview-agent-chat" : nil,
        recording: false,
        active: true,
        handoffReason: nil,
        pendingHttpAuth: nil
      ),
      WorkToolsBrowserTab(
        id: "preview-tab-dev",
        title: "Local preview — DAEX",
        url: "http://localhost:5173/",
        ownerChatSessionId: nil,
        recording: false,
        active: false,
        handoffReason: nil,
        pendingHttpAuth: nil
      ),
    ]
    let presence: [WorkToolsAgentBrowserPresence]? = agentBrowsing
      ? [WorkToolsAgentBrowserPresence(chatSessionId: "preview-agent-chat", tabId: "preview-tab-repo")]
      : nil
    return WorkToolsLaneState(
      laneId: laneId,
      activeTool: "browser",
      openTools: ["browser"],
      browser: WorkToolsBrowserState(
        tabs: tabs,
        latestObservation: nil
      ),
      browserUnavailable: nil,
      agentBrowserPresence: presence,
      appControl: nil,
      macDesktop: nil,
      devServers: [
        WorkToolsDevServer(port: 5173, url: "http://localhost:5173/"),
        WorkToolsDevServer(port: 4180, url: "http://localhost:4180/"),
      ]
    )
  }

  /// Programmatic dark mobile-breakpoint repository page (`390×760`) fallback.
  static let phonePageImage: UIImage = renderPhonePage(size: CGSize(width: 390, height: 760))

  /// Programmatic dark desktop-breakpoint repository page (`1280×820`) fallback.
  static let desktopPageImage: UIImage = renderDesktopPage(size: CGSize(width: 1_280, height: 820))

  /// Renders a responsive mobile or desktop page at the exact requested remote
  /// viewport size (`WorkToolsBrowserViewport.width × height`), matching how
  /// the real host lays out the tab to fit the phone/Duo browser stage.
  static func renderPage(for viewport: WorkToolsBrowserViewport) -> UIImage {
    let size = CGSize(width: max(viewport.width, 280), height: max(viewport.height, 280))
    if viewport.mobile == false {
      return renderDesktopPage(size: size)
    }
    return renderPhonePage(size: size)
  }

  private static func renderPhonePage(size: CGSize) -> UIImage {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    return UIGraphicsImageRenderer(size: size, format: format).image { ctx in
      let cg = ctx.cgContext
      UIColor(red: 0.05, green: 0.06, blue: 0.09, alpha: 1).setFill()
      cg.fill(CGRect(origin: .zero, size: size))

      // Mobile header bar
      UIColor(red: 0.08, green: 0.10, blue: 0.13, alpha: 1).setFill()
      cg.fill(CGRect(x: 0, y: 0, width: size.width, height: 56))
      drawText("freefall", at: CGPoint(x: 18, y: 17), font: .systemFont(ofSize: 17, weight: .bold), color: .white)
      let badge = "MOBILE \(Int(size.width))×\(Int(size.height))"
      drawPill(badge, in: CGRect(x: size.width - 144, y: 15, width: 128, height: 26), fill: UIColor.systemPurple.withAlphaComponent(0.28), textColor: UIColor(red: 0.78, green: 0.68, blue: 1, alpha: 1))

      // Stacked repo title + single-column About
      drawText("walidboulanouar / freefall", at: CGPoint(x: 18, y: 76), font: .systemFont(ofSize: 19, weight: .semibold), color: .white)
      drawPill("Code", in: CGRect(x: 18, y: 114, width: 64, height: 28), fill: UIColor(white: 0.16, alpha: 1), textColor: .white)
      drawPill("Issues 182", in: CGRect(x: 90, y: 114, width: 96, height: 28), fill: UIColor(white: 0.12, alpha: 1), textColor: UIColor(white: 0.72, alpha: 1))

      drawText("About", at: CGPoint(x: 18, y: 164), font: .systemFont(ofSize: 16, weight: .semibold), color: .white)
      drawText("Voice + screen agent for macOS", at: CGPoint(x: 18, y: 190), font: .systemFont(ofSize: 14, weight: .regular), color: UIColor(white: 0.80, alpha: 1))
      drawText("that works with any model.", at: CGPoint(x: 18, y: 210), font: .systemFont(ofSize: 14, weight: .regular), color: UIColor(white: 0.80, alpha: 1))

      // Single-column stacked cards filling the requested viewport height
      let startY: CGFloat = 252
      let cardHeight: CGFloat = 72
      let rowStep: CGFloat = 84
      let count = max(3, Int(((size.height - startY - 12) / rowStep).rounded(.down)))
      for idx in 0..<count {
        let y = startY + CGFloat(idx) * rowStep
        guard y + cardHeight <= size.height + 24 else { break }
        UIColor(red: 0.10, green: 0.12, blue: 0.16, alpha: 1).setFill()
        UIBezierPath(roundedRect: CGRect(x: 18, y: y, width: size.width - 36, height: cardHeight), cornerRadius: 10).fill()
        drawText("src/module-\(idx + 1).swift", at: CGPoint(x: 32, y: y + 15), font: .monospacedSystemFont(ofSize: 13, weight: .medium), color: .white)
        drawText("Updated 2h ago · single column", at: CGPoint(x: 32, y: y + 39), font: .systemFont(ofSize: 12, weight: .regular), color: UIColor(white: 0.58, alpha: 1))
      }
    }
  }

  private static func renderDesktopPage(size: CGSize) -> UIImage {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    return UIGraphicsImageRenderer(size: size, format: format).image { ctx in
      let cg = ctx.cgContext
      UIColor(red: 0.05, green: 0.06, blue: 0.09, alpha: 1).setFill()
      cg.fill(CGRect(origin: .zero, size: size))

      // Wide desktop navbar
      UIColor(red: 0.08, green: 0.10, blue: 0.13, alpha: 1).setFill()
      cg.fill(CGRect(x: 0, y: 0, width: size.width, height: 68))
      drawText("GitHub  /  walidboulanouar  /  freefall", at: CGPoint(x: 36, y: 21), font: .systemFont(ofSize: 20, weight: .bold), color: .white)
      let badge = "DESKTOP \(Int(size.width))×\(Int(size.height))"
      drawPill(badge, in: CGRect(x: size.width - 232, y: 18, width: 196, height: 32), fill: UIColor.systemTeal.withAlphaComponent(0.28), textColor: UIColor(red: 0.55, green: 0.94, blue: 0.98, alpha: 1))

      // Full desktop tabs strip
      for (idx, title) in ["Code", "Issues (182)", "Pull requests (14)", "Actions", "Security", "Insights"].enumerated() {
        drawPill(
          title,
          in: CGRect(x: 36 + CGFloat(idx) * 162, y: 88, width: 148, height: 34),
          fill: idx == 0 ? UIColor(white: 0.18, alpha: 1) : UIColor(white: 0.11, alpha: 1),
          textColor: idx == 0 ? .white : UIColor(white: 0.72, alpha: 1)
        )
      }

      // Left main file tree column filling the requested viewport height
      let margin: CGFloat = 36
      let gap: CGFloat = 28
      let rightWidth: CGFloat = 360
      let leftWidth = max(480, size.width - margin * 2 - gap - rightWidth)
      let contentTop: CGFloat = 148
      let leftHeight = max(420, size.height - contentTop - 36)
      let leftRect = CGRect(x: margin, y: contentTop, width: leftWidth, height: leftHeight)
      UIColor(red: 0.09, green: 0.11, blue: 0.15, alpha: 1).setFill()
      UIBezierPath(roundedRect: leftRect, cornerRadius: 12).fill()
      let rowHeight: CGFloat = 68
      let rows = max(6, Int(((leftRect.height - 32) / rowHeight).rounded(.down)))
      for row in 0..<rows {
        let y = leftRect.minY + 24 + CGFloat(row) * rowHeight
        guard y + 28 <= leftRect.maxY else { break }
        drawText("packages/engine/step_\(row + 1).ts", at: CGPoint(x: leftRect.minX + 24, y: y), font: .monospacedSystemFont(ofSize: 16, weight: .medium), color: .white)
        drawText("Responsive viewport parity", at: CGPoint(x: leftRect.minX + 410, y: y), font: .systemFont(ofSize: 15, weight: .regular), color: UIColor(white: 0.62, alpha: 1))
        drawText("3h ago", at: CGPoint(x: leftRect.maxX - 90, y: y), font: .systemFont(ofSize: 14, weight: .regular), color: UIColor(white: 0.50, alpha: 1))
      }

      // Right desktop About sidebar + Releases panel
      let rightX = leftRect.maxX + gap
      let rightRect = CGRect(x: rightX, y: contentTop, width: rightWidth, height: 240)
      UIColor(red: 0.09, green: 0.11, blue: 0.15, alpha: 1).setFill()
      UIBezierPath(roundedRect: rightRect, cornerRadius: 12).fill()
      drawText("About", at: CGPoint(x: rightRect.minX + 24, y: rightRect.minY + 24), font: .systemFont(ofSize: 20, weight: .bold), color: .white)
      drawText("Desktop two-column layout.", at: CGPoint(x: rightRect.minX + 24, y: rightRect.minY + 64), font: .systemFont(ofSize: 16, weight: .regular), color: UIColor(white: 0.82, alpha: 1))
      drawText("3.2k stars · 182 issues · MIT", at: CGPoint(x: rightRect.minX + 24, y: rightRect.minY + 104), font: .systemFont(ofSize: 15, weight: .medium), color: UIColor(white: 0.64, alpha: 1))
      drawPill("freefall.run", in: CGRect(x: rightRect.minX + 24, y: rightRect.minY + 152, width: 150, height: 34), fill: UIColor.systemBlue.withAlphaComponent(0.22), textColor: UIColor(red: 0.55, green: 0.78, blue: 1, alpha: 1))

      if size.height >= 640 {
        let lowerRect = CGRect(x: rightX, y: rightRect.maxY + 24, width: rightWidth, height: min(260, max(160, leftRect.maxY - rightRect.maxY - 24)))
        if lowerRect.height >= 140 {
          UIColor(red: 0.09, green: 0.11, blue: 0.15, alpha: 1).setFill()
          UIBezierPath(roundedRect: lowerRect, cornerRadius: 12).fill()
          drawText("Languages", at: CGPoint(x: lowerRect.minX + 24, y: lowerRect.minY + 24), font: .systemFont(ofSize: 18, weight: .bold), color: .white)
          drawText("TypeScript  64.2%", at: CGPoint(x: lowerRect.minX + 24, y: lowerRect.minY + 64), font: .systemFont(ofSize: 15, weight: .medium), color: UIColor(white: 0.80, alpha: 1))
          drawText("Swift  35.8%", at: CGPoint(x: lowerRect.minX + 24, y: lowerRect.minY + 96), font: .systemFont(ofSize: 15, weight: .medium), color: UIColor(white: 0.66, alpha: 1))
        }
      }
    }
  }

  private static func drawPill(_ text: String, in rect: CGRect, fill: UIColor, textColor: UIColor) {
    fill.setFill()
    UIBezierPath(roundedRect: rect, cornerRadius: rect.height / 2).fill()
    drawText(text, at: CGPoint(x: rect.minX + 12, y: rect.minY + (rect.height - 16) / 2), font: .systemFont(ofSize: 12, weight: .semibold), color: textColor)
  }

  private static func drawText(_ text: String, at point: CGPoint, font: UIFont, color: UIColor) {
    (text as NSString).draw(at: point, withAttributes: [.font: font, .foregroundColor: color])
  }
}
#endif
