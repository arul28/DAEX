import SwiftUI

/// "View screen": a running Cloud Mac's screen through NoMac's own viewer
/// (`CloudMacScreenModel`, an account call by the computer's id that wakes
/// nothing). Watch only: taking control goes through the lane's control
/// lease, so the agent pauses first, and that lives in the lane's Tools
/// viewer (`MacDesktopViewer`). The link ends when this closes or the app
/// leaves the front.
struct CloudMacScreenSheet: View {
  let instanceId: String
  @StateObject private var model = CloudMacScreenModel()
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase

  var body: some View {
    NavigationStack {
      ZStack {
        Color.black.ignoresSafeArea()
        VStack(spacing: 12) {
          stage
          Text("Watching. To take control, open the Mac from the lane's tools in its chat.")
            .font(.footnote)
            .foregroundStyle(.white.opacity(0.7))
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
      }
      .navigationTitle("Mac screen")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button(role: .close) { dismiss() }
            .accessibilityLabel("Close")
        }
      }
      .toolbarBackground(.visible, for: .navigationBar)
      .environment(\.colorScheme, .dark)
    }
    .onAppear {
      let sync = syncPublishes.service
      model.show(instanceId: instanceId, client: { await sync.cloudServerClient() })
    }
    .onDisappear { model.stop() }
    .onChange(of: scenePhase) { _, phase in model.setAway(phase == .background) }
  }

  @ViewBuilder
  private var stage: some View {
    switch model.phase {
    case .ready:
      if let link = model.link, let url = URL(string: link.url), cloudMacViewURLAllowed(url) {
        NoMacViewerWebView(
          url: url,
          interactive: false,
          allowsNavigation: cloudIsNoMacPage,
          onLoadError: { model.pageFailed($0) },
          onProcessEnded: { model.pageDied() },
          onStatus: { model.pageSaid($0) }
        )
        .aspectRatio(16.0 / 10.0, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(alignment: .bottom) {
          if let notice = model.notice {
            Text(notice)
              .font(.footnote)
              .foregroundStyle(.white)
              .padding(10)
              .background(Color.black.opacity(0.7), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
              .padding(10)
          }
        }
        .accessibilityLabel("Mac screen, watch only")
      } else {
        ProgressView().tint(.white)
      }
    case .error(let message):
      VStack(spacing: 12) {
        Text(message)
          .font(.footnote)
          .foregroundStyle(.white.opacity(0.85))
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
        Button("Try again") {
          ADEHaptics.light()
          model.retry()
        }
        .buttonStyle(ADEKitButtonStyle())
      }
      .padding(24)
    case .fallback:
      Text("\(Brand.cloudName) can't show this Mac's screen here yet. Open it from the lane's tools in a chat.")
        .font(.footnote)
        .foregroundStyle(.white.opacity(0.85))
        .multilineTextAlignment(.center)
        .padding(24)
    case .loading, .off:
      ProgressView().tint(.white)
    }
  }
}
