import SwiftUI
import UniformTypeIdentifiers

/// The viewer's "…" menu.
struct MachineDesktopActionsMenu: View {
  let name: String
  let isPrivate: Bool
  let sending: Bool
  /// Nil hides the action: no control, or the computer takes no file.
  let onSendFile: (() -> Void)?
  let onOpen: (String) -> Void
  var soundSession: MacDesktopLiveSession? = nil
  var controlling = false

  var body: some View {
    if isPrivate {
      menu
    } else if let soundSession {
      MachineDesktopStreamMenu(session: soundSession, controlling: controlling, menu: menu)
    }
  }

  private var menu: some View {
    ADEMenu {
      if let soundSession { MachineDesktopStreamActions(controlling: controlling, session: soundSession) }
      if isPrivate {
        Section("Open on \(name)") {
          Button("Browser", systemImage: "globe") { onOpen("browser") }
          Button("Terminal", systemImage: "terminal") { onOpen("terminal") }
          Button("Files", systemImage: "folder") { onOpen("files") }
        }
        if let onSendFile {
          Button("Send a file", systemImage: "square.and.arrow.up", action: onSendFile)
            .disabled(sending)
        }
      }
    } label: {
      Image(systemName: "ellipsis")
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(.white.opacity(0.9))
        .frame(width: 34, height: 34)
        .background(Color.white.opacity(0.10), in: Circle())
        .frame(minWidth: 40, minHeight: 40)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Display actions")
    .accessibilityIdentifier("MachineDesktopPlayer.MoreMenu")
  }
}

/// A physical window on an older host may offer neither sound nor display modes.
private struct MachineDesktopStreamMenu<MenuContent: View>: View {
  @ObservedObject var session: MacDesktopLiveSession
  let controlling: Bool
  let menu: MenuContent

  var body: some View {
    if session.soundState != .unavailable || (controlling && session.displayMode != nil) {
      menu
    }
  }
}

private struct MachineDesktopStreamActions: View {
  let controlling: Bool
  @ObservedObject var session: MacDesktopLiveSession

  var body: some View {
    if controlling, session.displayMode != nil {
      let virtual = session.displayMode == "virtual"
      Button(virtual ? "Share Screen" : "Virtual Display",
             systemImage: virtual ? "display" : "rectangle.expand.diagonal") {
        session.wantsVirtualDisplay = !virtual
      }
      .disabled(session.phase != .live)
    }
    if session.soundState != .unavailable {
      let playing = session.soundState == .playing
      Button(playing ? "Mute audio" : "Play audio",
             systemImage: playing ? "speaker.slash" : "speaker.wave.2") {
        Task { await session.toggleSound() }
      }
      .disabled(session.soundState == .changing || session.phase != .live)
    }
  }
}

extension View {
  /// The picker and the question before a send. `route` is read again at each
  /// step, because control can end while either one is open.
  func machineDesktopFileSend(_ send: MachineDesktopFileSend, computer: String,
                              route: @escaping () -> MachineDesktopFileRoute?) -> some View {
    modifier(MachineDesktopFileSendFlow(send: send, computer: computer, route: route))
  }
}

private struct MachineDesktopFileSendFlow: ViewModifier {
  @ObservedObject var send: MachineDesktopFileSend
  let computer: String
  let route: () -> MachineDesktopFileRoute?

  func body(content: Content) -> some View {
    content
      .fileImporter(isPresented: $send.picking, allowedContentTypes: [.data], allowsMultipleSelection: false) {
        send.choose($0, route: route())
      }
      .alert(
        send.candidate.map { "Send “\($0.name)” to \(computer)?" } ?? "",
        isPresented: Binding { send.candidate != nil } set: { if !$0 { send.candidate = nil } },
        presenting: send.candidate
      ) { file in
        Button("Send file") { send.confirm(file, route: route()) }
        Button("Cancel", role: .cancel) {}
      } message: { file in
        Text(detail(file))
      }
  }

  private func detail(_ file: MachineDesktopPickedFile) -> String {
    let place = "Saves in \(route()?.limits.folder ?? "\(Brand.name) Inbox") on the computer."
    guard let size = file.size else { return place }
    return "\(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file)). \(place)"
  }
}

/// How the send goes, in the viewer's message place.
struct MachineDesktopFileStatus: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let status: MachineDesktopFileSend.Status
  let onCancel: () -> Void
  let onDismiss: () -> Void

  var body: some View {
    Group {
      switch status {
      case .sending(let name, let fraction):
        HStack(spacing: 12) {
          VStack(alignment: .leading, spacing: 6) {
            line("Sending \(name)")
            ProgressView(value: fraction).accessibilityLabel("Sending \(name)")
          }
          Button("Cancel", action: onCancel).fontWeight(.semibold).frame(minHeight: 44)
        }
      case .saving(let name):
        HStack(spacing: 12) {
          line("Saving \(name)")
          ProgressView()
        }
      case .saved(let name, let path):
        Button(action: onDismiss) {
          HStack(spacing: 12) {
            Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
            VStack(alignment: .leading, spacing: 3) {
              line("Saved \(name)")
              Text(streamerMode ? StreamerMode.homePath(path) : path).font(.footnote).foregroundStyle(.secondary).lineLimit(3).truncationMode(.middle)
            }
            closeMark
          }
          .frame(minHeight: 44)
          .contentShape(.rect)
        }
        .accessibilityHint("Dismisses this message")
      case .failed(let message):
        Button(action: onDismiss) {
          HStack(spacing: 12) {
            Text(message)
            closeMark
          }
          .frame(minHeight: 44)
          .contentShape(.rect)
        }
        .accessibilityHint("Dismisses this message")
      }
    }
    .font(.callout)
    .buttonStyle(.plain)
    .foregroundStyle(.primary)
    .tint(.primary)
    .multilineTextAlignment(.leading)
    .padding(.horizontal, 14)
    .padding(.vertical, 8)
    .background(.regularMaterial, in: .rect(cornerRadius: 14))
    .frame(maxWidth: 420)
    .padding(.horizontal, 12)
  }

  private var closeMark: some View {
    Image(systemName: "xmark")
      .font(.footnote.weight(.semibold))
      .foregroundStyle(.secondary)
      .accessibilityHidden(true)
  }

  private func line(_ text: String) -> some View {
    Text(text).lineLimit(1).truncationMode(.middle)
  }
}

#if DEBUG
/// The real menu, question and messages over a drawn desktop, for proof:
///
///     -adePreviewScreen duo-desktop-send            tap "…", then "Send a file"
///     -adePreviewScreen duo-desktop-send-confirm    the question, already open
///     -adePreviewScreen duo-desktop-send-progress
///     -adePreviewScreen duo-desktop-send-saved
///     -adePreviewScreen duo-desktop-send-failed
///
/// It has no route and a sample file, so it opens no picker and sends nothing.
enum MachineDesktopFileSendPreviews {
  @MainActor
  static func view(named name: String) -> AnyView? {
    let file = "Meeting notes.pdf"
    switch name {
    case "duo-desktop-send": return host()
    case "duo-desktop-send-confirm": return host(asks: true)
    case "duo-desktop-send-progress": return host(.sending(name: file, fraction: 0.45))
    case "duo-desktop-send-saved":
      return host(.saved(name: "Meeting notes (1).pdf", path: "/Users/sam/DAEX Inbox/Meeting notes (1).pdf"))
    case "duo-desktop-send-failed": return host(.failed("Control ended, so “\(file)” was not sent."))
    default: return nil
    }
  }

  @MainActor
  private static func host(_ status: MachineDesktopFileSend.Status? = nil, asks: Bool = false) -> AnyView {
    // The address is never opened.
    let sample = MachineDesktopPickedFile(url: URL(fileURLWithPath: "/dev/null"), name: "Meeting notes.pdf", size: 1_240_000)
    return AnyView(MachineDesktopFileSendPreviewHost(
      send: MachineDesktopFileSend(sample: sample, status: status), asks: asks
    ))
  }
}

private struct MachineDesktopFileSendPreviewHost: View {
  @StateObject private var send: MachineDesktopFileSend
  let asks: Bool

  init(send: @autoclosure @escaping () -> MachineDesktopFileSend, asks: Bool) {
    _send = StateObject(wrappedValue: send())
    self.asks = asks
  }

  var body: some View {
    ZStack(alignment: .topTrailing) {
      Color.black.ignoresSafeArea()
      MacDesktopPreviewPicture(heading: "Virtual display")
        .aspectRatio(16 / 10, contentMode: .fit)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      HStack(spacing: 8) {
        Button("Stop control") {}
        MachineDesktopActionsMenu(
          name: "MacBook", isPrivate: true, sending: send.isSending, onSendFile: { send.pick() },
          onOpen: { _ in }
        )
      }
      .buttonStyle(.glass)
      .padding(10)
      if let status = send.status {
        MachineDesktopFileStatus(status: status, onCancel: {}, onDismiss: { send.dismissStatus() })
          .frame(maxWidth: .infinity, alignment: .center)
          .padding(.top, 68)
      }
    }
    .preferredColorScheme(.dark)
    .machineDesktopFileSend(send, computer: "MacBook", route: { nil })
    .onAppear { if asks { send.pick() } }
  }
}
#endif
