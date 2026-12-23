import Combine
import CryptoKit
import SwiftUI
import UIKit

/// The computer refuses a stream subscription id over 128 characters
/// (`appControl.streamSubscribe`, `macDesktop.streamSubscribe`).
let workLiveStreamSubscriptionIdMaxLength = 128

/// This phone's id for one live stream (App Control, Mac Desktop) of one lane.
/// The readable `ios-<device>-<kind>-<lane>` when it fits; a lane id that
/// makes it too long (a lane on another machine) gets a fixed-length hash of
/// it instead. Either way it is the same for a subscribe and its unsubscribe,
/// and differs per device, kind and lane.
func workLiveStreamSubscriptionId(deviceId: String, kind: String, laneId: String) -> String {
  let readable = "ios-\(deviceId)-\(kind)-\(laneId)"
  guard readable.count > workLiveStreamSubscriptionIdMaxLength else { return readable }
  let digest = SHA256.hash(data: Data(readable.utf8)).map { String(format: "%02x", $0) }.joined()
  return "ios-\(kind)-\(digest)"
}

// MARK: - Frames

/// One decoded App Control frame. The host sends JPEG screencast frames, each
/// a whole picture, so there is no decoder state: the newest frame wins.
struct AppControlStreamFrame {
  var subscriptionId: String
  var seq: Int
  var sessionId: String?
  var width: Int
  var height: Int
  var image: UIImage
  /// What turns a point on this frame into a CSS viewport point for the host's
  /// hit-test. Present from a host that sends the frame's own geometry.
  var scaleX: Double?
  var viewportWidth: Double?
  var viewportHeight: Double?

  /// Ceiling on one frame's bytes. The host caps the screencast at 1600×1000
  /// JPEG, which lands far under this; the cap bounds a malformed payload.
  static let maxBytes = 8 * 1024 * 1024

  /// Base64 to a display-ready image. Runs off the main actor.
  static func decode(_ envelope: AppControlStreamFrameEnvelope) -> AppControlStreamFrame? {
    guard envelope.base64Data.utf8.count <= maxBytes * 4 / 3 + 4,
          let data = Data(base64Encoded: envelope.base64Data),
          let image = UIImage(data: data)
    else { return nil }
    return AppControlStreamFrame(
      subscriptionId: envelope.subscriptionId,
      seq: envelope.seq,
      sessionId: envelope.sessionId,
      width: envelope.width > 0 ? envelope.width : Int(image.size.width * image.scale),
      height: envelope.height > 0 ? envelope.height : Int(image.size.height * image.scale),
      image: image.preparingForDisplay() ?? image,
      scaleX: envelope.scaleX,
      viewportWidth: envelope.viewportWidth,
      viewportHeight: envelope.viewportHeight
    )
  }
}

// MARK: - Session

/// One lane's App Control subscription. Frames arrive through
/// `SyncService.registerAppControlStream`; when to start, pause and stop is the
/// view's decision (on screen, foreground, connected, app attached).
@MainActor
final class AppControlLiveSession: ObservableObject {
  enum Phase: Equatable {
    case idle
    case connecting
    /// Subscribed, no frame yet. The app may simply not have repainted.
    case waitingForFrame
    case live
    /// No frames for now (this app went to the background, the connection
    /// dropped); the last picture stays until `start` brings a new one.
    case paused
    case ended(reason: String, message: String?)
    case failed(String)
  }

  let laneId: String
  let subscriptionId: String
  let viewerLabel: String?

  @Published private(set) var phase: Phase = .idle
  @Published private(set) var image: UIImage?
  @Published private(set) var pictureWidth: Int?
  @Published private(set) var pictureHeight: Int?
  /// The last frame's own geometry, kept with the picture so a frozen inspect
  /// view can turn a tap back into a CSS viewport point. Nil from older hosts.
  @Published private(set) var frameScaleX: Double?
  @Published private(set) var frameViewportWidth: Double?
  @Published private(set) var frameViewportHeight: Double?
  /// What this host's input takes beyond tap, scroll, text and plain keys,
  /// from the subscribe reply. Nil from an older host, which then gets only
  /// those.
  @Published private(set) var controlCapabilities: AppControlControlCapabilities?

  /// The picture on screen, as the host knows it. Nil until this subscription
  /// shows one, so input never names a picture from before a restart.
  private(set) var shownFrame: AppControlFrameRef?

  private var lastSeq = -1
  private var isStarting = false
  /// Bumped by every stop so a subscribe in flight cannot land on a session
  /// that was torn down while it waited.
  private var generation = 0

  init(laneId: String, subscriptionId: String, viewerLabel: String?) {
    self.laneId = laneId
    self.subscriptionId = subscriptionId
    self.viewerLabel = viewerLabel
  }

  /// The picture's shape. A desktop app window is usually wider than tall, so
  /// 16:10 stands in until the first frame says otherwise.
  var aspectRatio: CGFloat {
    guard let width = pictureWidth, let height = pictureHeight, width > 0, height > 0 else {
      return 16.0 / 10.0
    }
    return CGFloat(width) / CGFloat(height)
  }

  var hasFrame: Bool { image != nil }

  /// The picture is from before a pause: worth showing, marked as not live,
  /// and no input goes by it.
  var holdsOldPicture: Bool { appControlHoldsOldPicture(phase: phase, hasFrame: hasFrame) }

  func start(using service: SyncService) async {
    guard !isStarting else { return }
    isStarting = true
    defer { isStarting = false }
    // Every start: a closed connection took the handlers with it.
    service.registerAppControlStream(
      subscriptionId: subscriptionId,
      onFrame: { [weak self] frame in self?.consume(frame) },
      onEnded: { [weak self] ended in self?.noteEnded(ended) }
    )
    generation += 1
    let token = generation
    lastSeq = -1
    shownFrame = nil
    phase = .connecting
    do {
      let reply = try await service.appControlStreamSubscribe(
        laneId: laneId,
        subscriptionId: subscriptionId,
        viewerLabel: viewerLabel
      )
      guard token == generation else {
        // Stopped while the subscribe was in flight. The unsubscribe sent then
        // reached the host before this subscription existed there, so it
        // would stream to nobody. Release it, unless a newer view already
        // registered the same id and now shares it.
        if !service.isAppControlStreamRegistered(subscriptionId: subscriptionId),
           service.connectionState == .connected {
          let id = subscriptionId
          Task { try? await service.appControlStreamUnsubscribe(subscriptionId: id) }
        }
        return
      }
      if let width = reply.width, let height = reply.height, width > 0, height > 0 {
        pictureWidth = width
        pictureHeight = height
      }
      controlCapabilities = reply.control
      if phase != .live { phase = .waitingForFrame }
    } catch {
      guard token == generation else { return }
      phase = .failed(Self.message(for: error))
    }
  }

  /// Safe to call twice and before a start completed.
  func stop(using service: SyncService) {
    release(using: service)
    phase = .idle
    image = nil
  }

  /// Ends the subscription and keeps the picture, for a return that is coming.
  func pause(using service: SyncService) {
    guard phase != .paused else { return }
    release(using: service)
    phase = .paused
  }

  private func release(using service: SyncService) {
    generation += 1
    isStarting = false
    service.unregisterAppControlStream(subscriptionId: subscriptionId)
    if service.connectionState == .connected, service.supportsAppControlStream {
      let id = subscriptionId
      Task { try? await service.appControlStreamUnsubscribe(subscriptionId: id) }
    }
    lastSeq = -1
    shownFrame = nil
  }

  /// Drops a picture kept over a pause once the app it shows is no longer
  /// attached: no frame is coming to replace it.
  func dropPictureOfDetachedApp() {
    guard phase == .waitingForFrame, image != nil else { return }
    image = nil
  }

  func consume(_ frame: AppControlStreamFrame) {
    // Decodes finish out of order; an older frame never replaces a newer one.
    guard frame.subscriptionId == subscriptionId, frame.seq > lastSeq else { return }
    switch phase {
    case .idle, .paused, .failed, .ended: return
    default: break
    }
    lastSeq = frame.seq
    shownFrame = frame.sessionId.map { AppControlFrameRef(sessionId: $0, seq: frame.seq) }
    image = frame.image
    if frame.width > 0, frame.height > 0 {
      pictureWidth = frame.width
      pictureHeight = frame.height
    }
    if let scaleX = frame.scaleX, scaleX > 0 { frameScaleX = scaleX }
    if let width = frame.viewportWidth, width > 0 { frameViewportWidth = width }
    if let height = frame.viewportHeight, height > 0 { frameViewportHeight = height }
    phase = .live
  }

  func noteEnded(_ ended: AppControlStreamEnded) {
    guard ended.subscriptionId == subscriptionId else { return }
    if ended.reason == "unsubscribed" { return }
    shownFrame = nil
    phase = .ended(reason: ended.reason, message: ended.message)
  }

  private static func message(for error: Error) -> String {
    let nsError = error as NSError
    if (nsError.userInfo["ADEErrorCode"] as? String) == "unsupported_action" {
      return "Live App Control isn't available from this machine."
    }
    return macDesktopVisibleMessage(nsError.localizedDescription, code: nsError.userInfo["ADEErrorCode"] as? String)
      ?? "Couldn't reach App Control on your Mac. Try again."
  }
}

/// Whether the picture on screen is from before the running subscription.
func appControlHoldsOldPicture(phase: AppControlLiveSession.Phase, hasFrame: Bool) -> Bool {
  switch phase {
  case .paused, .connecting, .waitingForFrame: return hasFrame
  case .idle, .live, .ended, .failed: return false
  }
}

/// Frames flow only while the app is attached over CDP.
func appControlIsLive(_ appControl: WorkToolsAppControlState?) -> Bool {
  appControl?.status == "connected"
}


// MARK: - Card picture

/// The card's live picture: the newest frame, aspect fit, in a rounded slot
/// with its Live tag. The full viewer draws its own picture on the stage.
struct AppControlLivePicture: View {
  @ObservedObject var session: AppControlLiveSession
  /// The app is attached; drives the Live/Off tag.
  var live: Bool
  /// The computer is really gone, not on its way back.
  var offline = false

  /// Not the screen as it is now. The card subscribes again by itself after an
  /// end or a failure, so those read as reconnecting too.
  private var isOldPicture: Bool {
    session.hasFrame && session.phase != .live && (live || session.phase == .paused)
  }

  var body: some View {
    ZStack {
      if let image = session.image {
        Image(uiImage: image)
          .resizable()
          .scaledToFit()
          .opacity(live ? 1 : 0.55)
      } else {
        AppControlWaitingLine(phase: session.phase, live: live, onDark: false)
      }
    }
    .frame(maxWidth: .infinity)
    .aspectRatio(session.aspectRatio, contentMode: .fit)
    .background(Color.black.opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(alignment: .topTrailing) {
      Group {
        if isOldPicture {
          LiveHeldPictureTag(offline: offline)
        } else {
          AppControlLiveTag(live: live && session.phase != .idle)
        }
      }
      .padding(8)
      .allowsHitTesting(false)
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel(
      isOldPicture ? (offline ? "App, last picture, not connected" : "App, last picture, reconnecting")
        : live ? "App, live" : "App, off"
    )
    .dropsPictureOfDetachedApp(session: session, attached: live)
  }
}

/// What the picture's slot says while it has no frame.
struct AppControlWaitingLine: View {
  let phase: AppControlLiveSession.Phase
  let live: Bool
  let onDark: Bool

  var body: some View {
    VStack(spacing: 6) {
      switch phase {
      case .connecting:
        ProgressView().tint(onDark ? .white : nil)
        Text("Connecting to the computer…")
      case .waitingForFrame:
        if live {
          ProgressView().tint(onDark ? .white : nil)
          Text("Waiting for the app to draw…")
        } else {
          Image(systemName: "macwindow").foregroundStyle(ADEColor.textMuted)
          Text("The app isn't attached.")
        }
      case .paused:
        ProgressView().tint(onDark ? .white : nil)
        Text("Reconnecting…")
      case .ended:
        Image(systemName: "pause.circle").foregroundStyle(ADEColor.textMuted)
        Text("The stream stopped.")
      case .failed(let message):
        Image(systemName: "exclamationmark.triangle").foregroundStyle(ADEColor.warning)
        Text(message)
      case .idle, .live:
        Color.clear
      }
    }
    .font(.caption)
    .foregroundStyle(onDark ? .white.opacity(0.85) : ADEColor.textSecondary)
    .multilineTextAlignment(.center)
    .padding(8)
  }
}

/// "Live" or "Off", white on dark like the macOS stage tag.
struct AppControlLiveTag: View {
  let live: Bool

  var body: some View {
    Label(live ? "Live" : "Off", systemImage: live ? "dot.radiowaves.left.and.right" : "pause.circle")
      .font(.caption2.weight(.semibold))
      .foregroundStyle(.white)
      .padding(.horizontal, 8)
      .padding(.vertical, 4)
      .background(.black.opacity(0.55), in: Capsule())
  }
}

/// Marks a live view's last picture while the stream is away: it is what the
/// screen showed, not what it shows.
struct LiveHeldPictureTag: View {
  /// The computer is really gone; nothing is about to replace the picture.
  var offline = false

  var body: some View {
    HStack(spacing: 6) {
      if offline {
        Image(systemName: "pause.circle")
      } else {
        ProgressView()
          .controlSize(.mini)
          .tint(.white)
      }
      Text(offline ? "Not connected" : "Reconnecting…")
    }
    .font(.caption2.weight(.semibold))
    .foregroundStyle(.white)
    .padding(.horizontal, 10)
    .padding(.vertical, 5)
    .background(.black.opacity(0.62), in: Capsule())
  }
}

extension View {
  /// The app can go away while this phone is: the picture held for the return
  /// is then of an app that is gone, and must not wait for a frame of it.
  func dropsPictureOfDetachedApp(session: AppControlLiveSession, attached: Bool) -> some View {
    onChange(of: session.phase == .waitingForFrame && !attached, initial: true) { _, detached in
      if detached { session.dropPictureOfDetachedApp() }
    }
  }

  /// Calls `drop` when the person leaves the project or the account a held
  /// picture belongs to: it is another computer's screen, and must not outlive
  /// the right to see it.
  func dropsHeldPicture(using service: SyncService, _ drop: @escaping () -> Void) -> some View {
    onChange(of: service.screenScope) { _, _ in drop() }
      .onReceive(
        AccountService.shared.$identity.map { $0?.userId }.removeDuplicates().dropFirst()
          .receive(on: DispatchQueue.main)
      ) { _ in drop() }
  }
}

// MARK: - Session mirror

/// The parts of a session the viewer lays out and decides by. They change a
/// few times a session, unlike the picture.
struct AppControlSessionSnapshot: Equatable {
  var aspect: CGFloat = 16.0 / 10.0
  var phase: AppControlLiveSession.Phase = .idle
  var hasFrame = false
  var capabilities: AppControlControlCapabilities?

  var holdsOldPicture: Bool { appControlHoldsOldPicture(phase: phase, hasFrame: hasFrame) }

  var offersReconnect: Bool {
    switch phase {
    case .ended, .failed: return true
    default: return false
    }
  }
}

/// Watches the session and hands the viewer a snapshot when it changes, so a
/// new frame redraws only the picture.
struct AppControlSessionMirror: View {
  @ObservedObject var session: AppControlLiveSession
  let attached: Bool
  let report: (AppControlSessionSnapshot) -> Void

  private var snapshot: AppControlSessionSnapshot {
    AppControlSessionSnapshot(
      aspect: session.aspectRatio,
      phase: session.phase,
      hasFrame: session.hasFrame,
      capabilities: session.controlCapabilities
    )
  }

  var body: some View {
    Color.clear
      .frame(width: 0, height: 0)
      .onChange(of: snapshot, initial: true) { _, next in report(next) }
      .dropsPictureOfDetachedApp(session: session, attached: attached)
      .accessibilityHidden(true)
  }
}

/// The newest frame, filling its frame. Observes the session itself, so only
/// it redraws per frame.
struct AppControlStageImage: View {
  @ObservedObject var session: AppControlLiveSession
  let live: Bool

  var body: some View {
    if let image = session.image {
      Image(uiImage: image)
        .resizable()
        .opacity(live ? 1 : 0.55)
        .adeReplayMasked()
    } else {
      Color.black.opacity(0.2)
    }
  }
}

#if DEBUG
/// What the fixture screen seeds the viewer with.
struct AppControlViewerPreview {
  var appControl = WorkToolsAppControlState(appName: "Ghost", status: "connected", driver: "cdp")
  /// Draws the controlling bar and menus (`-adePreviewScreen app-control-viewer-control`).
  var controlling = false
  /// Nil draws an older host: plain keys only, no right-click or drag.
  var capabilities: AppControlControlCapabilities? = .preview
  var windows: [AppControlSyncWindow] = [
    AppControlSyncWindow(id: "page-1", title: "Ghost", active: true),
    AppControlSyncWindow(id: "page-2", title: "Settings", active: false),
  ]
}

/// A drawn stand-in for an app window's picture.
struct AppControlPreviewPicture: View {
  var body: some View {
    GeometryReader { proxy in
      let unit = proxy.size.width / 1000
      HStack(spacing: 0) {
        VStack(alignment: .leading, spacing: 16 * unit) {
          ForEach(0..<6, id: \.self) { row in
            RoundedRectangle(cornerRadius: 6 * unit)
              .fill(Color.white.opacity(row == 1 ? 0.3 : 0.12))
              .frame(height: 26 * unit)
          }
          Spacer()
        }
        .padding(24 * unit)
        .frame(width: 240 * unit)
        .background(Color(red: 0.12, green: 0.13, blue: 0.17))
        VStack(alignment: .leading, spacing: 18 * unit) {
          Text("Dashboard")
            .font(.system(size: 40 * unit, weight: .bold))
            .foregroundStyle(.black)
          HStack(spacing: 18 * unit) {
            ForEach(0..<3, id: \.self) { _ in
              RoundedRectangle(cornerRadius: 12 * unit)
                .fill(Color(red: 0.36, green: 0.42, blue: 0.95).opacity(0.18))
                .frame(height: 140 * unit)
            }
          }
          RoundedRectangle(cornerRadius: 12 * unit)
            .fill(Color.gray.opacity(0.14))
          Spacer(minLength: 0)
        }
        .padding(32 * unit)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Color(white: 0.97))
      }
    }
  }
}
#endif

/// The status and reconnect action shown over the App Control stream.
struct AppControlStageMessage: View {
  let isPreview: Bool
  let supported: Bool
  let hasApp: Bool
  let loaded: Bool
  let connected: Bool
  let subscribed: Bool
  let mirror: AppControlSessionSnapshot
  let isLive: Bool
  let reconnect: () -> Void

  @ViewBuilder
  var body: some View {
    if isPreview {
      EmptyView()
    } else if mirror.holdsOldPicture {
      // Before the reasons below: a dropped connection makes some of them true.
      LiveHeldPictureTag(offline: !connected)
        .padding(.top, 14)
        .frame(maxHeight: .infinity, alignment: .top)
        .allowsHitTesting(false)
    } else if !supported {
      stageText("Live App Control isn't available from this computer.")
    } else if !hasApp {
      if loaded {
        stageText("No app is attached in this lane.")
      } else {
        ProgressView().tint(.white)
      }
    } else if !subscribed {
      if !connected {
        stageText("Waiting for the connection to your computer…")
      } else {
        ProgressView().tint(.white)
      }
    } else if !mirror.hasFrame || mirror.offersReconnect {
      VStack(spacing: 12) {
        AppControlWaitingLine(phase: mirror.phase, live: isLive, onDark: true)
        if mirror.offersReconnect {
          Button {
            ADEHaptics.light()
            reconnect()
          } label: {
            Text("Reconnect")
              .font(.footnote.weight(.semibold))
              .foregroundStyle(.white)
              .padding(.horizontal, 18)
              .padding(.vertical, 9)
              .background(Color.white.opacity(0.16), in: Capsule())
          }
          .buttonStyle(.plain)
        }
      }
      .padding(.vertical, 14)
      .padding(.horizontal, 10)
      .background(.black.opacity(mirror.hasFrame ? 0.55 : 0), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }
  }

  private func stageText(_ text: String) -> some View {
    Text(text)
      .font(.footnote)
      .foregroundStyle(.white.opacity(0.85))
      .multilineTextAlignment(.center)
      .padding(.horizontal, 32)
  }
}

extension AppControlLiveSession {
  /// One log read, on this phone's subscription and the app it shows.
  func logReader(service: SyncService) -> @MainActor () async throws -> AppControlLogsResult {
    return { @MainActor [weak session = self] in
      guard let session, let appSessionId = session.shownFrame?.sessionId else {
        throw NSError(domain: "ADE", code: 6, userInfo: [
          NSLocalizedDescriptionKey: "The app is no longer connected.",
          "ADEErrorCode": "app_control_input_not_connected",
        ])
      }
      return try await service.appControlLogs(
        laneId: session.laneId,
        subscriptionId: session.subscriptionId,
        sessionId: appSessionId
      )
    }
  }
}
