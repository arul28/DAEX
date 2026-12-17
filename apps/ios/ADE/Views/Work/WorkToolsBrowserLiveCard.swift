import SwiftUI
import UIKit

/// Verified layout state for the Phone / Desktop responsive viewport toggle.
enum WorkToolsBrowserViewportState: Equatable {
  /// Steady state before a switch or when no viewport request is active.
  case idle
  /// Waiting for the host to apply the requested layout and deliver a fresh frame.
  case applying(isPhone: Bool)
  /// Host confirmed `viewportApplied == true` for the requested layout.
  case applied(isPhone: Bool)
  /// Host or access/agent policy prevented the layout switch, with an actionable reason.
  case blocked(String)
}

/// Edge-to-edge live view of one desktop browser tab with a single compact
/// navigation, address, tabs, layout, control, and expand toolbar.
///
/// The sheet owns the poll (`workTools.readBrowserTabFrame`) and hands this
/// view the newest picture; this view only draws it and turns a finger into
/// `WorkToolsBrowserTabInputEvent`s. Coordinates go out as fractions of the
/// rendered picture, so its size on the phone never matters to the desktop.
struct WorkToolsBrowserLiveCard: View {
  let image: UIImage
  let title: String?
  let url: String?
  let isLoading: Bool
  /// The host lets this phone send input and request remote viewport changes.
  let canControl: Bool
  @Binding var inControl: Bool
  /// True while an agent takeover / hand-back request is in flight.
  var controlBusy: Bool = false
  /// Routes Take over / Hand back through the sheet so agent handoff is
  /// verified before flipping into controlling state and serialized on rapid taps.
  var onSetControl: ((Bool) -> Void)? = nil
  /// Optional toggle action that flips the sheet's desired control intent even
  /// while a handoff RPC is already in flight.
  var onToggleControl: (() -> Void)? = nil
  /// Takes control (awaiting any agent handoff) and reloads the failed page.
  var onTakeOverAndReload: (() -> Void)? = nil
  let send: (WorkToolsBrowserTabInputEvent) -> Void
  /// Phone layout on (`true`) or Desktop layout (`false`). Nil hides the toggle.
  var phoneSize: Binding<Bool>? = nil
  /// Verified state of the Phone / Desktop viewport switch.
  var viewportState: WorkToolsBrowserViewportState = .idle
  /// Called when the person picks Phone (`true`) or Desktop (`false`) layout.
  var onSelectViewport: ((Bool) -> Void)? = nil
  var onDismissViewportBlocker: (() -> Void)? = nil
  /// Why the page did not load; the picture is then a plain white page.
  var loadError: String? = nil
  /// An agent is actively browsing this lane's browser.
  var isAgentUsingBrowser: Bool = false
  /// Active login handoff reason from the desktop browser, if any.
  var handoffReason: String? = nil
  /// Transient control or input notice.
  var notice: String? = nil
  var onDismissNotice: (() -> Void)? = nil

  var navigation: WorkToolsBrowserTabFrame.Navigation?
  @Binding var expanded: Bool
  let tabs: [WorkToolsBrowserTab]
  let tabId: String
  let selectTab: (String) -> Void
  /// Opens the Tabs & Dev Servers sheet. Falls back to an inline menu when nil.
  var onOpenTabsSheet: (() -> Void)? = nil
  var devServerCount: Int = 0
  var usePaneHeader = false
  var onPageSizeChange: ((CGSize) -> Void)? = nil

  @State private var address = ""
  @State private var editingAddress = false
  @State private var typed = ""
  @State private var dragIsScroll = false
  @State private var lastDragY: CGFloat?
  @State private var pendingScroll: CGFloat = 0
  @State private var lastScrollSentAt = Date.distantPast
  @FocusState private var fieldFocused: Bool
  @Environment(\.pixelLength) private var pixelLength

  /// About ten scroll events a second while a finger drags the page.
  private static let scrollInterval: TimeInterval = 0.1
  /// Movement under this many points is a tap, not a scroll.
  private static let tapSlop: CGFloat = 8

  var body: some View {
    VStack(spacing: 0) {
      if !usePaneHeader { compactToolbar }
      progressDivider
      statusStrip
      pageStage
        .onGeometryChange(for: CGSize.self) { $0.size } action: { size in
          if size.width > 0, size.height > 0 { onPageSizeChange?(size) }
        }
      if inControl, loadError?.isEmpty ?? true {
        typingBar
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(ADEColor.pageBackground)
    .preference(
      key: DuoPaneHeaderActionsKey.self,
      value: usePaneHeader ? DuoPaneHeaderActions(content: AnyView(compactToolbar), replacesTitle: true) : nil
    )
    .alert("Open address", isPresented: $editingAddress) {
      TextField("https://", text: $address)
        .keyboardType(.URL)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
      Button("Cancel", role: .cancel) { address = "" }
      Button("Go") {
        if let destination, inControl { send(.navigate(destination)) }
        address = ""
      }.disabled(destination == nil)
    } message: {
      Text("This opens in the current tab on your computer.")
    }
    .onChange(of: inControl) { _, active in
      if !active { editingAddress = false; address = ""; typed = ""; fieldFocused = false }
    }
    .onChange(of: canControl) { _, allowed in
      if !allowed { requestControl(false) }
    }
    .onChange(of: loadError) { _, failed in
      if failed?.isEmpty == false, navigation == nil { requestControl(false) }
    }
  }

  // MARK: - Single Compact Toolbar

  private var compactToolbar: some View {
    HStack(spacing: 4) {
      addressPill
      if canControl { controlToggle }
      if !usePaneHeader { expandButton }
      browserMenu
    }
    .padding(.horizontal, usePaneHeader ? 0 : 8)
    .frame(height: 44)
  }

  private var addressPill: some View {
    HStack(spacing: 6) {
      Button {
        guard inControl, navigation != nil else { return }
        address = url ?? ""
        editingAddress = true
      } label: {
        HStack(spacing: 6) {
          Text(addressLabel)
            .font(.caption.weight(.medium))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
            .truncationMode(.middle)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(!(inControl && navigation != nil))
      .accessibilityLabel(inControl && navigation != nil ? "Edit address, \(addressLabel)" : addressLabel)
      .accessibilityIdentifier("WorkToolsBrowser.Address")

      if inControl, navigation != nil {
        Button {
          ADEHaptics.light()
          send(.history(.reload))
        } label: {
          Image(systemName: "arrow.clockwise")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(ADEColor.textSecondary)
            .frame(width: 28, height: 32)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Reload")
        .accessibilityIdentifier("WorkToolsBrowser.Reload")
      }
    }
    .padding(.leading, 10)
    .padding(.trailing, inControl && navigation != nil ? 4 : 10)
    .frame(minWidth: 76, maxWidth: .infinity, minHeight: 32, maxHeight: 32)
    .background(ADEKit.track, in: Capsule())
    .adeContextMenu {
      if let url, !url.isEmpty {
        Button {
          UIPasteboard.general.string = url
        } label: {
          Label("Copy link", systemImage: "link")
        }
      }
      if inControl, navigation != nil {
        Button {
          address = url ?? ""
          editingAddress = true
        } label: {
          Label("Open address…", systemImage: "globe")
        }
        Button {
          send(.history(.reload))
        } label: {
          Label("Reload", systemImage: "arrow.clockwise")
        }
      }
    }
  }

  private var addressLabel: String {
    if let url, let host = URL(string: url)?.host, !host.isEmpty {
      if let port = URL(string: url)?.port { return "\(host):\(port)" }
      return host
    }
    if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
      return title
    }
    return "Browser"
  }

  private var browserMenu: some View {
    ADEMenu {
      if usePaneHeader {
        Button { expanded = true } label: {
          Label("Full screen", systemImage: "arrow.up.left.and.arrow.down.right")
        }
      }
      if let onOpenTabsSheet {
        Button(action: onOpenTabsSheet) {
          Label("Tabs (\(tabs.count))", systemImage: "square.on.square")
        }
      } else {
        ForEach(tabs, id: \.id) { tab in
          Button { selectTab(tab.id) } label: {
            Label(tab.title ?? tab.url ?? "Tab", systemImage: tab.id == tabId ? "checkmark" : "globe")
          }
        }
      }
      if inControl, let navigation {
        Section {
          Button { send(.history(.back)) } label: {
            Label("Back", systemImage: "chevron.left")
          }.disabled(!navigation.back)
          Button { send(.history(.forward)) } label: {
            Label("Forward", systemImage: "chevron.right")
          }.disabled(!navigation.forward)
        }
      }
      if let phoneSize {
        let isPhone = phoneSize.wrappedValue
        Section("Page layout") {
          Button { requestViewport(isPhone: true, binding: phoneSize) } label: {
            Label("Phone", systemImage: isPhone ? "checkmark" : "iphone")
          }
          Button { requestViewport(isPhone: false, binding: phoneSize) } label: {
            Label("Desktop", systemImage: isPhone ? "desktopcomputer" : "checkmark")
          }
        }
      }
      Section {
        if let url, !url.isEmpty {
          Button { UIPasteboard.general.string = url } label: {
            Label("Copy link", systemImage: "link")
          }
        }
        if let onOpenTabsSheet, devServerCount > 0 {
          Button(action: onOpenTabsSheet) {
            Label("Dev servers (\(devServerCount))", systemImage: "server.rack")
          }
        }
      }
    } label: {
      Image(systemName: "ellipsis")
        .font(.body.weight(.semibold))
        .frame(width: 44, height: 44)
        .contentShape(Rectangle())
    }
    .accessibilityLabel("Browser options")
    .accessibilityValue(phoneSize.map { viewportAccessibilityLabel(isPhone: $0.wrappedValue) } ?? "")
    .accessibilityIdentifier("WorkToolsBrowser.ViewportMenu")
  }

  private func requestViewport(isPhone: Bool, binding: Binding<Bool>) {
    ADEHaptics.light()
    if let onSelectViewport {
      onSelectViewport(isPhone)
    } else {
      binding.wrappedValue = isPhone
    }
  }

  private func viewportAccessibilityLabel(isPhone: Bool) -> String {
    switch viewportState {
    case .applying(let targetPhone):
      return "Switching to \(targetPhone ? "Phone" : "Desktop") layout"
    case .blocked(let reason):
      return "Layout blocked: \(reason)"
    case .applied(let appliedPhone):
      return "\(appliedPhone ? "Phone" : "Desktop") layout active"
    case .idle:
      return isPhone ? "Phone layout" : "Desktop layout"
    }
  }

  private func requestControl(_ active: Bool) {
    if !active { fieldFocused = false }
    if let onSetControl {
      onSetControl(active)
    } else {
      inControl = active
    }
  }

  private var controlToggle: some View {
    Button {
      ADEHaptics.light()
      if inControl { fieldFocused = false }
      if let onToggleControl {
        onToggleControl()
      } else {
        requestControl(!inControl)
      }
    } label: {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 5) {
          if controlBusy {
            ProgressView()
              .controlSize(.mini)
              .tint(inControl ? Color.white : ADEColor.accent)
          } else {
            Image(systemName: inControl ? "hand.point.up.left.fill" : "hand.point.up.left")
          }
          Text(controlBusy ? (inControl ? "Handing back…" : "Taking over…") : (inControl ? "Hand back" : "Take over"))
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(inControl ? Color.white : ADEColor.accent)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
          inControl ? AnyShapeStyle(ADEColor.accent) : AnyShapeStyle(ADEColor.accent.opacity(0.14)),
          in: Capsule()
        )

        Group {
          if controlBusy {
            ProgressView()
              .controlSize(.mini)
              .tint(inControl ? Color.white : ADEColor.accent)
          } else {
            Image(systemName: inControl ? "hand.point.up.left.fill" : "hand.point.up.left")
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(inControl ? Color.white : ADEColor.accent)
          }
        }
        .frame(width: 32, height: 30)
        .background(
          inControl ? AnyShapeStyle(ADEColor.accent) : AnyShapeStyle(ADEColor.accent.opacity(0.14)),
          in: Capsule()
        )
      }
      .frame(minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(controlBusy ? "Updating browser control" : (inControl ? "Hand back browser control" : "Take over browser"))
    .accessibilityIdentifier("WorkToolsBrowser.ControlToggle")
  }

  private var expandButton: some View {
    toolbarIcon(
      expanded ? "Exit full screen" : "Expand browser",
      expanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right",
      width: 36
    ) {
      ADEHaptics.light()
      expanded.toggle()
    }
    .accessibilityIdentifier("WorkToolsBrowser.ExpandToggle")
  }

  private func toolbarIcon(
    _ title: String,
    _ glyph: String,
    width: CGFloat = 38,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      Image(systemName: glyph)
        .font(.system(size: 14, weight: .medium))
        .foregroundStyle(ADEColor.textPrimary)
        .frame(width: width, height: 44)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(title)
  }

  // MARK: - Progress Bar & Compact Status Strip

  @ViewBuilder
  private var progressDivider: some View {
    if isLoading {
      ProgressView()
        .progressViewStyle(.linear)
        .tint(ADEColor.accent)
        .frame(height: 2)
        .accessibilityLabel("Loading page")
    } else {
      Rectangle()
        .fill(ADEFlat.hairline)
        .frame(height: pixelLength)
    }
  }

  @ViewBuilder
  private var statusStrip: some View {
    VStack(spacing: 0) {
      if let notice, !notice.isEmpty {
        HStack(spacing: 8) {
          Image(systemName: "exclamationmark.circle.fill")
            .font(.caption2)
            .foregroundStyle(ADEColor.warning)
          Text(notice)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(2)
          Spacer(minLength: 4)
          if let onDismissNotice {
            Button {
              onDismissNotice()
            } label: {
              Image(systemName: "xmark")
                .font(.system(size: 10, weight: .bold))
                .foregroundStyle(ADEColor.textMuted)
                .frame(width: 36, height: 36)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss notice")
          }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(ADEColor.warning.opacity(0.08))
        .overlay(alignment: .bottom) {
          Rectangle().fill(ADEFlat.hairline).frame(height: pixelLength)
        }
      }

      switch viewportState {
      case .applying(let isPhone):
        HStack(spacing: 8) {
          ProgressView()
            .controlSize(.mini)
            .tint(ADEColor.accent)
          Text("Switching to \(isPhone ? "Phone" : "Desktop") layout…")
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
          Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(ADEColor.pageBackground)
        .overlay(alignment: .bottom) {
          Rectangle().fill(ADEFlat.hairline).frame(height: pixelLength)
        }
        .accessibilityIdentifier("WorkToolsBrowser.ViewportStatus")

      case .blocked(let reason):
        HStack(spacing: 8) {
          Image(systemName: "exclamationmark.triangle.fill")
            .font(.caption2)
            .foregroundStyle(ADEColor.warning)
          Text(reason)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(2)
          Spacer(minLength: 4)
          if isAgentUsingBrowser, !inControl, canControl {
            Button {
              ADEHaptics.light()
              requestControl(true)
            } label: {
              if controlBusy {
                ProgressView()
                  .controlSize(.mini)
                  .tint(ADEColor.accent)
              } else {
                Text("Take over")
                  .font(.caption.weight(.semibold))
                  .foregroundStyle(ADEColor.accent)
              }
            }
            .disabled(controlBusy)
            .buttonStyle(.plain)
          }
          if let onDismissViewportBlocker {
            Button {
              onDismissViewportBlocker()
            } label: {
              Image(systemName: "xmark")
                .font(.system(size: 10, weight: .bold))
                .foregroundStyle(ADEColor.textMuted)
                .frame(width: 36, height: 36)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss layout notice")
          }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(ADEColor.warning.opacity(0.08))
        .overlay(alignment: .bottom) {
          Rectangle().fill(ADEFlat.hairline).frame(height: pixelLength)
        }
        .accessibilityIdentifier("WorkToolsBrowser.ViewportBlocked")

      case .idle, .applied:
        if notice?.isEmpty ?? true {
          if let handoffReason, !handoffReason.isEmpty {
            HStack(spacing: 6) {
              Image(systemName: "hand.raised.fill")
                .font(.caption2)
                .foregroundStyle(ADEColor.warning)
              Text("Agent needs you to sign in · “\(handoffReason)”")
                .font(.caption)
                .foregroundStyle(ADEColor.textSecondary)
                .lineLimit(1)
              Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(ADEColor.warning.opacity(0.08))
            .overlay(alignment: .bottom) {
              Rectangle().fill(ADEFlat.hairline).frame(height: pixelLength)
            }
          } else if isAgentUsingBrowser, !inControl {
            HStack(spacing: 6) {
              Circle()
                .fill(ADEColor.accent)
                .frame(width: 6, height: 6)
              Text("Agent is browsing")
                .font(.caption)
                .foregroundStyle(ADEColor.textSecondary)
                .lineLimit(1)
              Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 5)
            .background(ADEColor.pageBackground)
            .overlay(alignment: .bottom) {
              Rectangle().fill(ADEFlat.hairline).frame(height: pixelLength)
            }
            .accessibilityLabel("An agent is using the browser right now")
          }
        }
      }
    }
  }

  // MARK: - Flush Edge-to-Edge Live Page Stage

  @ViewBuilder
  private var pageStage: some View {
    if let loadError, !loadError.isEmpty {
      VStack(spacing: 10) {
        Image(systemName: "exclamationmark.triangle")
          .font(.title3.weight(.semibold))
          .foregroundStyle(ADEColor.warning)
        Text("Couldn't load page")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Text(loadError)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .multilineTextAlignment(.center)
          .lineLimit(2)
          .padding(.horizontal, 24)
        if inControl, navigation != nil {
          Button("Reload") {
            ADEHaptics.light()
            send(.history(.reload))
          }
          .buttonStyle(ADEKitButtonStyle(tone: .accent))
          .padding(.top, 2)
        } else if canControl, navigation != nil {
          Button(controlBusy ? "Taking over…" : "Take over to reload") {
            ADEHaptics.light()
            if let onTakeOverAndReload {
              onTakeOverAndReload()
            } else {
              requestControl(true)
            }
          }
          .disabled(controlBusy)
          .buttonStyle(ADEKitButtonStyle(tone: .accent))
          .padding(.top, 2)
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .background(ADEColor.pageBackground)
    } else {
      ZStack(alignment: .top) {
        Color.black
        Image(uiImage: image)
          .resizable()
          .scaledToFit()
          .overlay {
            if inControl {
              GeometryReader { proxy in
                let rect = CGRect(origin: .zero, size: proxy.size)
                Color.clear
                  .contentShape(Rectangle())
                  .highPriorityGesture(controlGesture(imageRect: rect))
              }
            }
          }
          .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .clipped()
      .overlay {
        if inControl {
          Rectangle()
            .strokeBorder(ADEColor.accent, lineWidth: 2)
            .allowsHitTesting(false)
        }
      }
      .accessibilityLabel(hint.map { "Live picture of \($0)" } ?? "Live picture of the browser tab")
      .accessibilityIdentifier("WorkToolsBrowser.PageStage")
    }
  }

  // MARK: - Docked Typing Bar

  private var typingBar: some View {
    HStack(spacing: 8) {
      TextField("Type into the page", text: $typed)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .submitLabel(.send)
        .focused($fieldFocused)
        .font(.subheadline)
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .onSubmit(submitTyped)
      Button {
        ADEHaptics.light()
        send(.key("Backspace"))
      } label: {
        Image(systemName: "delete.left")
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(ADEColor.textSecondary)
          .frame(width: 38, height: 36)
          .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Backspace")
      Button {
        ADEHaptics.light()
        if typed.isEmpty { send(.key("Enter")) } else { submitTyped() }
      } label: {
        Image(systemName: "return")
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(ADEColor.accent)
          .frame(width: 38, height: 36)
          .background(ADEColor.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Return")
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 8)
    .background(ADEColor.pageBackground)
    .overlay(alignment: .top) {
      Rectangle().fill(ADEFlat.hairline).frame(height: 1 / UIScreen.main.scale)
    }
  }

  // MARK: - Helpers & Input Gestures

  private var destination: String? {
    let text = address.trimmingCharacters(in: .whitespacesAndNewlines)
    let local = text.range(of: #"^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::|/|$)"#,
                           options: [.regularExpression, .caseInsensitive]) != nil
    let candidate = text.contains("://") ? text : (local ? "http://" : "https://") + text
    guard let url = URL(string: candidate), let scheme = url.scheme?.lowercased(),
          ["http", "https"].contains(scheme), url.host?.isEmpty == false,
          url.user == nil, url.password == nil else { return nil }
    return url.absoluteString
  }

  private var hint: String? {
    if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty { return title }
    if let url, !url.isEmpty { return url }
    return nil
  }

  /// Types what is in the field, then presses Enter, and keeps the keyboard up
  /// for the next line.
  private func submitTyped() {
    let text = typed
    typed = ""
    if !text.isEmpty { send(.text(text)) }
    send(.key("Enter"))
    fieldFocused = true
  }

  /// One finger: a tap clicks where it landed, a drag scrolls the page under it.
  private func controlGesture(imageRect: CGRect) -> some Gesture {
    DragGesture(minimumDistance: 0, coordinateSpace: .local)
      .onChanged { value in
        if !dragIsScroll {
          guard hypot(value.translation.width, value.translation.height) > Self.tapSlop else { return }
          dragIsScroll = true
          lastDragY = value.location.y
          return
        }
        let previous = lastDragY ?? value.location.y
        pendingScroll += value.location.y - previous
        lastDragY = value.location.y
        if Date().timeIntervalSince(lastScrollSentAt) >= Self.scrollInterval {
          flushScroll(at: value.startLocation, imageRect: imageRect)
        }
      }
      .onEnded { value in
        if dragIsScroll {
          flushScroll(at: value.startLocation, imageRect: imageRect)
        } else if let point = workToolsFraction(of: value.location, in: imageRect) {
          ADEHaptics.light()
          fieldFocused = false
          send(.click(x: point.x, y: point.y))
        }
        dragIsScroll = false
        lastDragY = nil
        pendingScroll = 0
      }
  }

  /// Sends the drag gathered since the last scroll event. A finger moving up
  /// scrolls the page down, the way a touch screen does, and the distance is
  /// scaled from the phone's picture to the frame's pixels so the page tracks
  /// the finger.
  private func flushScroll(at location: CGPoint, imageRect: CGRect) {
    defer { lastScrollSentAt = Date() }
    guard pendingScroll != 0, imageRect.width > 0 else { return }
    let clamped = CGPoint(
      x: min(max(location.x, imageRect.minX), imageRect.maxX),
      y: min(max(location.y, imageRect.minY), imageRect.maxY)
    )
    guard let point = workToolsFraction(of: clamped, in: imageRect) else { return }
    let pixelsPerPoint = image.size.width * image.scale / imageRect.width
    let deltaY = Double(-pendingScroll * pixelsPerPoint).rounded()
    pendingScroll = 0
    guard deltaY != 0 else { return }
    send(.scroll(x: point.x, y: point.y, deltaY: deltaY))
  }
}

/// Where an image of `imageSize` lands when fit (aspect kept) inside `size`,
/// centred: the letterbox bars are outside the returned rect.
func workToolsAspectFitRect(imageSize: CGSize, in size: CGSize) -> CGRect {
  guard imageSize.width > 0, imageSize.height > 0, size.width > 0, size.height > 0 else {
    return CGRect(origin: .zero, size: size)
  }
  let scale = min(size.width / imageSize.width, size.height / imageSize.height)
  let fitted = CGSize(width: imageSize.width * scale, height: imageSize.height * scale)
  return CGRect(
    x: (size.width - fitted.width) / 2,
    y: (size.height - fitted.height) / 2,
    width: fitted.width,
    height: fitted.height
  )
}

/// `point` as fractions (0–1) of `rect`, or nil when it falls outside it (a
/// tap on the letterbox clicks nothing).
func workToolsFraction(of point: CGPoint, in rect: CGRect) -> (x: Double, y: Double)? {
  guard rect.width > 0, rect.height > 0,
        (rect.minX...rect.maxX).contains(point.x), (rect.minY...rect.maxY).contains(point.y)
  else { return nil }
  let x = min(max((point.x - rect.minX) / rect.width, 0), 1)
  let y = min(max((point.y - rect.minY) / rect.height, 0), 1)
  return (Double(x), Double(y))
}

/// Ceiling on one live frame. These are JPEGs a few hundred KB at most; the cap
/// bounds what a malformed payload can make the phone allocate several times a
/// second.
private let workToolsLiveFrameMaxBytes = 6 * 1024 * 1024

/// Turns a `data:image/jpeg;base64,…` URL into a display-ready image. Runs off
/// the main thread and decodes directly from the UTF-8 slice without copying
/// multi-MB base64 strings.
func workToolsDecodeLiveFrame(_ dataUrl: String) -> UIImage? {
  guard dataUrl.hasPrefix("data:"), let comma = dataUrl.firstIndex(of: ",") else { return nil }
  let payload = dataUrl[dataUrl.index(after: comma)...]
  let utf8Count = payload.utf8.count
  guard ((utf8Count + 3) / 4) * 3 <= workToolsLiveFrameMaxBytes,
        let data = Data(base64Encoded: Data(payload.utf8)),
        let image = UIImage(data: data)
  else { return nil }
  return image.preparingForDisplay() ?? image
}
