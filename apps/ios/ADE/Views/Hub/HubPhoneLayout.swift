import SwiftUI

/// The Hub on the phone, the Duo's outer display and every other iPhone: the
/// header row, the roster filter row, the project list, and the composer under
/// it as the screen's footer (the list ends above it), at the screen's bottom
/// the way a bottom bar sits.
struct HubPhoneLayout<Title: View, FilterBar: View, Roster: View, Composer: View>: View {
  @Binding var composerExpanded: Bool
  let actions: HubToolbarActions
  /// False while the list has a bar of its own at the bottom.
  var fadesBottom = true
  @ViewBuilder var title: () -> Title
  @ViewBuilder var filterBar: () -> FilterBar
  @ViewBuilder var roster: () -> Roster
  @ViewBuilder var composer: () -> Composer
  /// Where the status bar leaves an empty band beside the clock
  /// (`hubStatusBandReading`): the band's width and height. The header
  /// moves up into it and everything under it gains the row's height.
  @State private var statusBand: CGSize?
  /// The software keyboard is up.
  @State private var keyboardUp = false
  @Environment(\.verticalSizeClass) private var verticalSizeClass

  /// A short screen (held sideways, as the Duo's tent pose holds the outer
  /// display) leaves room above the keyboard for the composer only. The
  /// header and the filters come back when the keyboard goes down.
  private var composerOnly: Bool {
    composerExpanded && keyboardUp && verticalSizeClass == .compact
  }

  var body: some View {
    VStack(spacing: 0) {
      if !composerOnly {
        header
        filterBar()
      }
      roster()
        .frame(maxHeight: .infinity)
        // The list ends at the composer's top, never behind it. It fades
        // there, inside its own padding: a clip cut the tiles in a line.
        .hubFadedListEdges(top: 8, bottom: fadesBottom ? 16 : 0)
        // While the composer is expanded, a dim scrim covers the list: it
        // swallows taps and drags (no accidental row opens), and any touch on
        // it collapses the composer.
        .overlay {
          if composerExpanded {
            Color.black.opacity(0.38)
              .ignoresSafeArea()
              .onTapGesture { collapse() }
              .gesture(
                DragGesture(minimumDistance: 12).onEnded { value in
                  if value.translation.height > 24 { collapse() }
                }
              )
              .transition(.opacity)
          }
        }
      HubComposerClearsCorner(content: composer)
    }
    .hubComposerAtScreenBottom()
    .hubReadsSoftwareKeyboard($keyboardUp)
    .onGeometryChange(for: HubStatusBandGeometry.self) { proxy in
      let reading = hubStatusBandReading(proxy)
      // A call or recording can leave too little room even for the shared
      // capsule. Move the whole row below the clock before targets overlap.
      if let width = reading.width, width < HubHeaderTier.minimumInlineBand {
        let detail = "Full row for 40 pt buttons. " + reading.detail.replacingOccurrences(of: "Compact: ", with: "")
        return HubStatusBandGeometry(band: nil, detail: detail)
      }
      return HubStatusBandGeometry(
        band: reading.width.map { CGSize(width: $0, height: proxy.safeAreaInsets.top) },
        detail: reading.detail
      )
    } action: { geometry in
      if geometry.band != statusBand { statusBand = geometry.band }
      HubLayoutDiagnostics.shared.hubHeader = geometry.detail
    }
    .navigationBarTitleDisplayMode(.inline)
    // The header is a row of its own (under the status bar, the full width),
    // the same row every other form of the Hub shows.
    .toolbar(.hidden, for: .navigationBar)
  }

  @ViewBuilder
  private var header: some View {
    if let statusBand {
      // In the band beside the clock, level with it, ending short of it.
      HubHeaderRow(actions: actions, title: title)
        .environment(\.hubHeaderInline, true)
        .padding(.leading, 16)
        .frame(width: max(0, statusBand.width - 8), alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(height: statusBand.height, alignment: .center)
        .padding(.top, 6)
        .padding(.top, -statusBand.height)
        .padding(.bottom, 8)
    } else {
      HubHeaderRow(actions: actions, title: title)
        .padding(.horizontal, 16)
        .padding(.bottom, 10)
        .hubHeaderClearsStatusBar()
    }
  }

  private func collapse() {
    withAnimation(hubComposerSpring) { composerExpanded = false }
  }
}

/// The Hub header's geometry reading: the band beside the clock (nil = a
/// row of its own) and the facts behind it, for Settings › Advanced.
private struct HubStatusBandGeometry: Equatable {
  var band: CGSize?
  var detail: String
}

extension View {
  /// Fades a list out at its edges. Give each edge no more than the list's
  /// own padding there, so a list at rest shows its end rows in full.
  func hubFadedListEdges(top: CGFloat, bottom: CGFloat) -> some View {
    mask {
      VStack(spacing: 0) {
        LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom)
          .frame(height: top)
        Color.black
        LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom)
          .frame(height: bottom)
      }
    }
  }
}
