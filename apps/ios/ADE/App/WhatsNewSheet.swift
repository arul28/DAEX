import SwiftUI

// The "What's new" window: a full screen of DAEX's dusk (the desktop's
// `WhatsNewSky.tsx`), big words, and the real app standing on the clouds.
// One picture for both themes. It lays itself out from the space it gets, not
// from the device: words over the picture where the screen is tall, beside it
// where the screen is wide (a phone on its side, an iPad, an open Duo).

/// The space a page has, and the sizes that follow from it.
struct WhatsNewMetrics: Equatable {
  /// The page, inside the safe area.
  let size: CGSize
  /// How far the person's text size grows the words (1...1.3).
  let type: CGFloat
  /// Room under the safe area, for a picture that runs off the screen.
  let bottomInset: CGFloat

  /// Words beside the picture.
  var isSide: Bool { size.width > 600 && size.width > size.height * 0.95 }
  /// A phone on its side.
  var isLow: Bool { size.height < 500 }
  /// An iPad: the small words and the cards grow with the picture.
  var big: CGFloat { min(size.width, size.height) > 700 ? 1.32 : 1 }
  var gutter: CGFloat { isLow ? 28 : max(22, min(size.width * 0.06, 56)) }
  var topBar: CGFloat { isLow ? 46 : 58 }
  var footer: CGFloat { isLow ? 60 : 84 }

  /// The cards over a picture: a short one has room for one.
  func callouts(_ page: WhatsNewPage, over height: CGFloat) -> [WhatsNewPage.Callout] {
    height < 350 ? Array(page.callouts.prefix(1)) : page.callouts
  }

  var headline: CGFloat {
    let fitted = isSide
      ? min(size.width * 0.049, size.height * 0.082, 60)
      : min(size.width * 0.106, size.height * 0.054, 66)
    return fitted * min(type, 1.12)
  }
  var sentence: CGFloat {
    let fitted = isSide ? min(max(size.height * 0.026, 14.5), 22) : min(max(size.width * 0.0425, 15), 24)
    return fitted * type
  }
}

/// Cuts a page at its sides only: a window running off the right edge must not
/// show on the next page, while a phone still runs on under the buttons.
private struct WhatsNewPageEdges: Shape {
  func path(in rect: CGRect) -> Path { Path(rect.insetBy(dx: 0, dy: -400)) }
}

/// The window as the app opens it: only pages this account is known to have.
/// It follows the account's answers while it is open. A page an answer allows
/// joins the list of all pages; one that hung on an account that is gone
/// leaves.
struct WhatsNewLiveSheet: View {
  /// The pages it opened by itself for, or nil for all of them (Settings).
  var showing: WhatsNewShowing? = nil

  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var cloud = AccountCloudStore.shared
  @ObservedObject private var offers = WhatsNewOffers.shared
  @Environment(\.dismiss) private var dismiss

  private var pages: [WhatsNewPage] { (showing?.pages ?? WhatsNewPage.all).filter { $0.isOffered == true } }

  var body: some View {
    let ids = pages.map(\.id)
    WhatsNewSheet(pages: pages, automatic: showing != nil, undecidedAtPick: showing?.undecided ?? [])
      .onChange(of: ids, initial: true) {
        if ids.isEmpty { dismiss() } else if showing == nil { WhatsNewSeen.markListed(ids) }
      }
      .task { if showing == nil { await askUntilKnown() } }
  }

  /// Asks once for the answer now, known or not, then again while one is
  /// missing (offline, a failed read).
  private func askUntilKnown() async {
    if offers.scoutTexts != nil { await offers.read() }
    while !Task.isCancelled, WhatsNewPage.all.contains(where: { $0.isOffered == nil }) {
      if offers.scoutTexts == nil { await offers.read() }
      if cloud.account == nil, let sync = SyncService.shared { await cloud.refreshFreeModelsUsage(using: sync) }
      try? await Task.sleep(for: .seconds(15))
    }
  }
}

struct WhatsNewSheet: View {
  let pages: [WhatsNewPage]
  /// It opened by itself (the Hub), or the person asked for it (Settings).
  var automatic = false
  /// Pages it was opened without because the account had not answered.
  var undecidedAtPick: [String] = []
  /// The page to open on.
  var startPage: String? = nil

  @State private var current: String?
  @State private var readSince = Date()
  /// Pages this window has counted: each once, however often the person comes back.
  @State private var counted: Set<String> = []
  @ScaledMetric(relativeTo: .body) private var typeScale: CGFloat = 1
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var index: Int { pages.firstIndex { $0.id == current } ?? 0 }
  private var isLast: Bool { index >= pages.count - 1 }

  var body: some View {
    GeometryReader { proxy in
      let metrics = WhatsNewMetrics(
        size: proxy.size, type: min(max(typeScale, 1), 1.3), bottomInset: proxy.safeAreaInsets.bottom
      )
      ZStack(alignment: .top) {
        // Edge to edge: a page is as wide as the screen, so paging lands on it even
        // beside a notch on its side. Its content keeps inside the safe area.
        ScrollView(.horizontal) {
          LazyHStack(spacing: 0) {
            ForEach(pages) { page in
              WhatsNewPageView(page: page, metrics: metrics, isCurrent: page.id == pages[index].id)
                .frame(width: metrics.size.width, height: metrics.size.height)
                .padding(.leading, proxy.safeAreaInsets.leading)
                .padding(.trailing, proxy.safeAreaInsets.trailing)
                .clipShape(WhatsNewPageEdges())
                .id(page.id)
            }
          }
          .scrollTargetLayout()
        }
        .scrollTargetBehavior(.paging)
        .scrollIndicators(.hidden)
        .scrollClipDisabled()
        .scrollPosition(id: $current)
        .disabled(pages.count < 2)
        .ignoresSafeArea(.container, edges: .horizontal)
        // In front of the pages: a phone taller than its page stands in the clouds.
        WhatsNewClouds(page: index)
        VStack(spacing: 0) {
          topBar(metrics)
          Spacer(minLength: 0)
          footer(metrics)
        }
      }
    }
    .background { WhatsNewSky() }
    .preferredColorScheme(.dark)
    .environment(\.colorScheme, .dark)
    .onAppear {
      guard current == nil else { return }
      current = pages.first { $0.id == startPage }?.id ?? pages.first?.id
      WhatsNewSeen.markOpened(undecidedAtPick: undecidedAtPick)
      readSince = Date()
      if let page = pages.first(where: { $0.id == current }) { WhatsNewSeen.markSeen(page) }
      if !automatic { ProductAnalytics.shared.captureWhatsNewOpened() }
    }
    .onChange(of: current) { old, new in
      guard let old, let new, old != new else { return }
      left(old, end: .movedOn)
      if let page = pages.first(where: { $0.id == new }) { WhatsNewSeen.markSeen(page) }
    }
    .onChange(of: pages.map(\.id)) { old, new in
      // The open page left the list: stay on the one that took its place.
      guard let current, !new.contains(current) else { return }
      // With no page left the window closes, and nothing else counts this one.
      if new.isEmpty { left(current, end: .movedOn) }
      self.current = new.isEmpty ? nil : new[min(old.firstIndex(of: current) ?? 0, new.count - 1)]
    }
    .onChange(of: scenePhase) { _, phase in
      if phase == .active { readSince = Date() }
      if phase == .background, let current { left(current, end: .abandoned) }
    }
  }

  /// One read page, counted as the person leaves it. Only a window that opened
  /// by itself counts its pages: flipping through all of them from Settings
  /// would use up the phone's events for the day.
  private func left(_ id: String, end: ADEAnalyticsWhatsNewEnd) {
    defer { readSince = Date() }
    guard automatic, Date().timeIntervalSince(readSince) >= 1, counted.insert(id).inserted else { return }
    ProductAnalytics.shared.captureWhatsNewPage(id, end: end)
  }

  private func close() {
    if let current { left(current, end: .dismissed) }
    dismiss()
  }

  private func go(to target: Int) {
    guard pages.indices.contains(target) else { return }
    withAnimation(reduceMotion ? nil : .snappy(duration: 0.42)) { current = pages[target].id }
  }

  // MARK: Bars

  private func topBar(_ metrics: WhatsNewMetrics) -> some View {
    HStack(spacing: 9) {
      Image("BrandGlyph")
        .resizable()
        .scaledToFit()
        .frame(height: 19 * metrics.big)
        .accessibilityHidden(true)
      Text("What's new in \(Brand.name)")
        .font(.system(size: 16 * metrics.type * metrics.big, weight: .semibold))
        .lineLimit(1)
        .minimumScaleFactor(0.8)
      Spacer(minLength: 8)
      Button(action: close) {
        Image(systemName: "xmark")
          .font(.system(size: 14, weight: .bold))
          .frame(width: 36, height: 36)
          .background(.white.opacity(0.12), in: Circle())
          .frame(width: 44, height: 44)
          .contentShape(Rectangle())
      }
      .accessibilityLabel("Close")
      .keyboardShortcut(.cancelAction)
    }
    .foregroundStyle(WhatsNewInk.words)
    .buttonStyle(.plain)
    .padding(.leading, metrics.gutter)
    .padding(.trailing, metrics.gutter - 8)
    .frame(height: metrics.topBar)
  }

  private func footer(_ metrics: WhatsNewMetrics) -> some View {
    let height: CGFloat = metrics.isLow ? 42 : 52
    return HStack(spacing: 12) {
      if pages.count > 2 {
        Menu {
          ForEach(Array(pages.enumerated()), id: \.element.id) { offset, page in
            Button(page.title, systemImage: page.symbol) { go(to: offset) }
          }
        } label: {
          HStack(spacing: 7) {
            Image(systemName: "list.bullet").font(.system(size: 14, weight: .bold))
            Text("\(index + 1) of \(pages.count)").monospacedDigit()
          }
          .font(.system(size: 15 * metrics.type, weight: .semibold))
          .lineLimit(1)
          .padding(.horizontal, 16)
          .frame(height: height)
          .background(.white.opacity(0.12), in: Capsule())
          .contentShape(Capsule())
        }
        .accessibilityLabel("All pages. Page \(index + 1) of \(pages.count)")
      } else if pages.count == 2 {
        HStack(spacing: 7) {
          ForEach(pages.indices, id: \.self) { dot in
            Capsule()
              .fill(.white.opacity(dot == index ? 0.95 : 0.3))
              .frame(width: dot == index ? 22 : 7, height: 7)
          }
        }
        .accessibilityHidden(true)
      }
      Spacer(minLength: 0)
      if index > 0 {
        Button { go(to: index - 1) } label: {
          Image(systemName: "chevron.left")
            .font(.system(size: 17, weight: .bold))
            .frame(width: height, height: height)
            .background(.white.opacity(0.12), in: Circle())
        }
        .accessibilityLabel("Back")
      }
      Button {
        if isLast { close() } else { go(to: index + 1) }
      } label: {
        Text(isLast ? "Done" : "Next")
          .font(.system(size: 17 * min(metrics.type, 1.15), weight: .bold))
          .foregroundStyle(Color(red: 0x14 / 255, green: 0x0F / 255, blue: 0x2E / 255))
          .padding(.horizontal, 30)
          .frame(minWidth: 118)
          .frame(height: height)
          .background(.white, in: Capsule())
      }
      .keyboardShortcut(.defaultAction)
    }
    .foregroundStyle(WhatsNewInk.words)
    .buttonStyle(.plain)
    .padding(.horizontal, metrics.gutter)
    .frame(height: metrics.footer)
    .animation(reduceMotion ? nil : .snappy, value: index)
  }
}

enum WhatsNewInk {
  static let words = Color(red: 0xF6 / 255, green: 0xF3 / 255, blue: 1)
  static let quiet = Color(red: 0xE9 / 255, green: 0xE4 / 255, blue: 1).opacity(0.8)
  static let edge = Color(red: 0xC4 / 255, green: 0xB5 / 255, blue: 0xFD / 255)
  /// The promise in a headline, lit from above.
  static let lit = LinearGradient(
    colors: [
      Color(red: 0xE4 / 255, green: 0xDB / 255, blue: 1),
      Color(red: 0xB6 / 255, green: 0x9C / 255, blue: 1),
      Color(red: 0x9B / 255, green: 0x7B / 255, blue: 1),
    ],
    startPoint: .top, endPoint: .bottom
  )
  /// The glass a callout and a scene's card are made of.
  static let glass = LinearGradient(
    colors: [Color(red: 0x2A / 255, green: 0x21 / 255, blue: 0x50 / 255), Color(red: 0x14 / 255, green: 0x10 / 255, blue: 0x28 / 255)],
    startPoint: .topLeading, endPoint: .bottomTrailing
  )
}

// MARK: - A page

private struct WhatsNewPageView: View {
  let page: WhatsNewPage
  let metrics: WhatsNewMetrics
  let isCurrent: Bool

  /// The entrance has played (once a page).
  @State private var arrived = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    Group {
      if metrics.isSide {
        HStack(spacing: metrics.isLow ? 12 : 28) {
          words
            .padding(.leading, metrics.gutter)
            .frame(width: metrics.size.width * 0.44, alignment: .leading)
            .padding(.top, metrics.topBar)
            .padding(.bottom, metrics.footer)
          art(top: metrics.isLow ? 14 : metrics.topBar)
        }
      } else {
        VStack(alignment: .leading, spacing: 0) {
          words
            .padding(.horizontal, metrics.gutter)
            .padding(.top, metrics.topBar + min(metrics.size.height * 0.012, 14))
          art(top: 0)
        }
      }
    }
    // Stills every entrance under it, the pictures' own springs too.
    .transaction { if reduceMotion { $0.disablesAnimations = true } }
    .task(id: isCurrent) { arrive() }
  }

  private func arrive() {
    guard isCurrent, !arrived else { return }
    if reduceMotion { arrived = true } else { withAnimation { arrived = true } }
  }

  private var words: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 9) {
        Image(systemName: page.symbol)
          .font(.system(size: 14 * metrics.big, weight: .semibold))
          .frame(width: 30 * metrics.big, height: 30 * metrics.big)
          .background(WhatsNewInk.glass, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
          .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(WhatsNewInk.edge.opacity(0.24)))
          .accessibilityHidden(true)
        Text(page.place).font(.system(size: 14.5 * metrics.type * metrics.big, weight: .semibold))
      }
      .foregroundStyle(WhatsNewInk.quiet)
      headline
        .font(.system(size: metrics.headline, weight: .heavy))
        .tracking(-metrics.headline * 0.018)
        .lineSpacing(-metrics.headline * 0.06)
        .minimumScaleFactor(0.7)
        .shadow(color: Color(red: 0.02, green: 0.01, blue: 0.08).opacity(0.6), radius: 9, y: 2)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.top, metrics.isLow ? 9 : 13)
        .accessibilityLabel(page.plainHeadline)
        .accessibilityAddTraits(.isHeader)
      Text(page.sentence)
        .font(.system(size: metrics.sentence, weight: .medium))
        .lineSpacing(metrics.sentence * 0.18)
        .foregroundStyle(WhatsNewInk.quiet)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: 560 * metrics.big, alignment: .leading)
        .padding(.top, metrics.isLow ? 8 : 11)
    }
    .layoutPriority(1)
  }

  private var headline: Text {
    page.headline.split(separator: "*", omittingEmptySubsequences: false).enumerated().reduce(Text("")) { text, part in
      let piece = part.offset % 2 == 1
        ? Text(String(part.element)).foregroundStyle(WhatsNewInk.lit)
        : Text(String(part.element)).foregroundStyle(WhatsNewInk.words)
      return Text("\(text)\(piece)")
    }
  }

  private func art(top: CGFloat) -> some View {
    GeometryReader { proxy in
      // What shows above the footer; a picture runs on under it.
      let shown = CGSize(width: proxy.size.width, height: max(0, proxy.size.height - metrics.footer - top))
      ZStack(alignment: .top) {
        switch page.art {
        case .phone(let name, let label):
          WhatsNewPhone(page: page, picture: name, label: label, shown: shown, metrics: metrics, arrived: arrived)
        case .window(let name, let label):
          WhatsNewWindow(page: page, picture: name, label: label, shown: shown, metrics: metrics, arrived: arrived)
        case .scene(let scene):
          WhatsNewSceneView(scene: scene, shown: shown, arrived: arrived)
            .padding(.trailing, metrics.isSide ? metrics.gutter : 0)
        }
      }
      .frame(width: proxy.size.width, alignment: .top)
      .padding(.top, top)
    }
  }
}

// MARK: - Pictures

/// A scout behind the picture's top edge, or the Lead's rocket in front of it.
private struct WhatsNewCharacter: View {
  let page: WhatsNewPage
  let size: CGFloat
  let arrived: Bool

  private static let rocket = SessionLeadConfig(
    promotedAt: "",
    avatar: LeadAvatarConfig(
      definition: leadAvatarCatalog.first { $0.id == "rocket" }?.spec, color: "#ff5470", material: .fluffy
    )
  )

  var body: some View {
    Group {
      if page.showsLead {
        LeadAvatarView(lead: Self.rocket, appearance: .working, size: size)
      } else if let scout = page.scout {
        BotAvatarView(look: BotLook(animal: scout, color: .indigo), size: size, state: arrived ? .idle : .still)
      }
    }
    .shadow(color: .black.opacity(0.45), radius: 14, y: 12)
    .accessibilityHidden(true)
  }
}

private struct WhatsNewPhone: View {
  let page: WhatsNewPage
  let picture: String
  let label: String
  let shown: CGSize
  let metrics: WhatsNewMetrics
  let arrived: Bool

  /// A screen of the app (1206 × 2622).
  private static let ratio: CGFloat = 1206 / 2622

  private var characterSize: CGFloat { min(max(shown.width * 0.2, 64), 150) * (page.showsLead ? 1.25 : 1) }
  /// Room over the phone for whoever peeks over it.
  private var headroom: CGFloat {
    let gap: CGFloat = metrics.isLow ? 0 : 18
    guard page.scout != nil || page.showsLead else { return gap }
    return page.showsLead ? characterSize * 0.42 : characterSize * 0.56
  }
  private var width: CGFloat {
    min(shown.width * (metrics.isSide ? 0.66 : 0.76), max(shown.height, 240) * (metrics.isSide ? 0.74 : 0.9), 520)
  }

  var body: some View {
    let bezel = width * 0.026
    let corner = width * 0.15
    let screen = CGSize(width: width - bezel * 2, height: (width - bezel * 2) / Self.ratio)
    let visible = max(0, shown.height - headroom)
    ZStack(alignment: .top) {
      if !page.showsLead, page.scout != nil {
        WhatsNewCharacter(page: page, size: characterSize, arrived: arrived)
          .offset(x: width * 0.2, y: arrived ? -headroom : 10)
          .animation(.spring(response: 0.5, dampingFraction: 0.6).delay(0.45), value: arrived)
      }
      Image(picture)
        .resizable()
        .frame(width: screen.width, height: screen.height)
        .clipShape(RoundedRectangle(cornerRadius: corner - bezel, style: .continuous))
        .padding(bezel)
        .background(Color(red: 0.03, green: 0.03, blue: 0.05), in: RoundedRectangle(cornerRadius: corner, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: corner, style: .continuous).strokeBorder(WhatsNewInk.edge.opacity(0.38), lineWidth: 1.2))
        .compositingGroup()
        .shadow(color: WhatsNewTint.violet.opacity(0.5), radius: 44)
        .shadow(color: .black.opacity(0.5), radius: 26, y: 18)
        .accessibilityElement()
        .accessibilityLabel(label)
        .accessibilityAddTraits(.isImage)
      if page.showsLead {
        WhatsNewCharacter(page: page, size: characterSize, arrived: arrived)
          .offset(x: width * 0.42, y: -headroom)
          .scaleEffect(arrived ? 1 : 0.4, anchor: .bottomLeading)
          .opacity(arrived ? 1 : 0)
          .animation(.spring(response: 0.6, dampingFraction: 0.62).delay(0.3), value: arrived)
      }
    }
    .frame(width: width, alignment: .top)
    // The phone is far taller than the page: only its top is laid out.
    .frame(height: visible, alignment: .top)
    .overlay {
      WhatsNewCallouts(
        callouts: metrics.callouts(page, over: visible), frame: CGSize(width: width, height: visible),
        margin: (shown.width - width) / 2, type: metrics.type, arrived: arrived, k: metrics.big
      )
    }
    .rotation3DEffect(.degrees(metrics.isSide ? -7 : 0), axis: (x: 0, y: 1, z: 0), perspective: 0.35)
    .padding(.top, headroom)
    .offset(y: arrived ? 0 : 46)
    .animation(.spring(response: 0.7, dampingFraction: 0.85), value: arrived)
  }
}

private struct WhatsNewWindow: View {
  let page: WhatsNewPage
  let picture: String
  let label: String
  let shown: CGSize
  let metrics: WhatsNewMetrics
  let arrived: Bool

  private static let ratio: CGFloat = 1.6

  var body: some View {
    let character = min(max(shown.width * 0.18, 60), 120)
    let headroom = character * 0.58
    let room = shown.width - metrics.gutter
    let visible = max(0, shown.height - headroom)
    // Big enough to read: on a narrow screen it runs off the right edge.
    let height = min(visible * (metrics.isLow ? 0.94 : 0.8), room * 1.5 / Self.ratio, 520)
    let width = height * Self.ratio
    let fits = width <= room - 12
    let frame = CGSize(width: fits ? width : room, height: height)
    ZStack(alignment: .topLeading) {
      WhatsNewCharacter(page: page, size: character, arrived: arrived)
        .offset(x: frame.width * 0.62, y: arrived ? -headroom : 10)
        .animation(.spring(response: 0.5, dampingFraction: 0.6).delay(0.45), value: arrived)
      Image(picture)
        .resizable()
        .frame(width: width, height: height)
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(WhatsNewInk.edge.opacity(0.3)))
        .shadow(color: WhatsNewTint.violet.opacity(0.5), radius: 40)
        .shadow(color: .black.opacity(0.5), radius: 26, y: 18)
        .accessibilityElement()
        .accessibilityLabel(label)
        .accessibilityAddTraits(.isImage)
    }
    .frame(width: frame.width, height: height, alignment: .topLeading)
    .overlay {
      WhatsNewCallouts(
        callouts: metrics.callouts(page, over: visible), frame: frame, margin: fits ? (shown.width - width) / 2 : 14,
        type: metrics.type, arrived: arrived, hangs: !metrics.isLow, runsOff: !fits, k: metrics.big
      )
    }
    .padding(.top, headroom + max(0, (visible - height) * 0.3))
    .frame(maxWidth: .infinity, alignment: fits ? .center : .trailing)
    .offset(y: arrived ? 0 : 46)
    .animation(.spring(response: 0.7, dampingFraction: 0.85), value: arrived)
  }
}

/// What the feature does, on glass, over the picture's edges.
private struct WhatsNewCallouts: View {
  let callouts: [WhatsNewPage.Callout]
  /// The part of the picture that shows.
  let frame: CGSize
  /// Free room on each side of it.
  let margin: CGFloat
  let type: CGFloat
  let arrived: Bool
  /// The last one hangs off the bottom edge (a window has one; a phone runs on).
  var hangs = false
  /// The picture runs off the right edge: keep the cards on the screen.
  var runsOff = false
  var k: CGFloat = 1

  var body: some View {
    // Alone, over a short picture, the card stands partly beside it.
    let alone = callouts.count == 1
    let overhang = min(max(margin - 12, 0), alone ? 110 : 64 * k)
    ZStack {
      ForEach(Array(callouts.enumerated()), id: \.offset) { order, callout in
        let trailing = order % 2 == 1 || alone
        card(callout)
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: alone ? 290 * type : min(frame.width * 0.86, 290 * type * k), alignment: trailing ? .trailing : .leading)
          .offset(x: trailing ? (runsOff ? -12 : overhang) : -overhang)
          .frame(width: frame.width, height: frame.height, alignment: alignment(order, trailing: trailing))
          .offset(y: offset(order))
          .scaleEffect(arrived ? 1 : 0.8)
          .opacity(arrived ? 1 : 0)
          .animation(.spring(response: 0.45, dampingFraction: 0.68).delay(0.5 + Double(order) * 0.14), value: arrived)
      }
    }
    .allowsHitTesting(false)
  }

  private func alignment(_ order: Int, trailing: Bool) -> Alignment {
    Alignment(horizontal: trailing ? .trailing : .leading, vertical: .bottom)
  }

  private func offset(_ order: Int) -> CGFloat {
    // One over the other, low, so the top of the picture stays readable.
    let up: CGFloat = order == 0 && callouts.count > 1 ? 74 * type * k : 0
    return (hangs ? 34 : -24 * k) - up
  }

  private func card(_ callout: WhatsNewPage.Callout) -> some View {
    HStack(spacing: 11 * k) {
      Image(systemName: callout.symbol)
        .font(.system(size: 15 * k, weight: .semibold))
        .foregroundStyle(.white)
        .frame(width: 34 * k, height: 34 * k)
        .background(callout.tint.gradient, in: RoundedRectangle(cornerRadius: 10 * k, style: .continuous))
      VStack(alignment: .leading, spacing: 1) {
        Text(callout.title).font(.system(size: 14.5 * type * k, weight: .bold)).foregroundStyle(WhatsNewInk.words)
        Text(callout.detail).font(.system(size: 12.5 * type * k, weight: .medium)).foregroundStyle(WhatsNewInk.quiet)
      }
      .fixedSize(horizontal: false, vertical: true)
    }
    .padding(.leading, 10 * k)
    .padding(.trailing, 15 * k)
    .padding(.vertical, 10 * k)
    .background(WhatsNewInk.glass.opacity(0.96), in: RoundedRectangle(cornerRadius: 17 * k, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 17 * k, style: .continuous).strokeBorder(WhatsNewInk.edge.opacity(0.3)))
    .shadow(color: callout.tint.opacity(0.3), radius: 16)
    .shadow(color: .black.opacity(0.5), radius: 14, y: 9)
    .accessibilityElement(children: .combine)
  }
}

// MARK: - The sky

/// Dusk with stars.
private struct WhatsNewSky: View {
  var body: some View {
    Canvas { context, size in WhatsNewClouds.sky(&context, size: size) }
      .ignoresSafeArea()
      .accessibilityHidden(true)
  }
}

/// Two banks of clouds along the bottom, which slide a little from page to page.
private struct WhatsNewClouds: View {
  let page: Int
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    GeometryReader { proxy in
      let shift = reduceMotion ? 0 : CGFloat(page % 12)
      ZStack(alignment: .bottom) {
        LinearGradient(colors: [.clear, Color(red: 0x14 / 255, green: 0x0E / 255, blue: 0x30 / 255).opacity(0.94)], startPoint: .top, endPoint: .bottom)
          .frame(height: proxy.size.height < 500 ? 110 : 190)
        Self.bank(proxy.size, shares: [16, 22, 18, 26, 20, 24, 17], back: true)
          .offset(x: -shift * 5)
        Self.bank(proxy.size, shares: [20, 15, 24, 19, 27, 16, 22], back: false)
          .offset(x: -shift * 11)
        LinearGradient(colors: [.clear, Color(red: 8 / 255, green: 6 / 255, blue: 22 / 255).opacity(0.7)], startPoint: .top, endPoint: .bottom)
          .frame(height: 130)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
      .animation(.smooth(duration: 0.8), value: page)
    }
    .ignoresSafeArea()
    .allowsHitTesting(false)
    .accessibilityHidden(true)
  }

  /// The DAEX Cloud mark's outline, in a 30 × 13 box from (3.5, 3.9).
  private static let cloud = SvgPathParser.parse("M9 21H24A5.5 5.5 0 0 0 24.6 10.03A7.5 7.5 0 0 0 10.4 8.2A6.5 6.5 0 0 0 9 21Z")

  private static func bank(_ size: CGSize, shares: [CGFloat], back: Bool) -> some View {
    let base = max(size.width * 1.2, 1000)
    let colors: [Color] = back
      ? [Color(red: 0x6B / 255, green: 0x2F / 255, blue: 0x7D / 255), Color(red: 0x2C / 255, green: 0x16 / 255, blue: 0x50 / 255), Color(red: 0x1A / 255, green: 0x11 / 255, blue: 0x38 / 255)]
      : [Color(red: 0x4A / 255, green: 0x33 / 255, blue: 0x92 / 255), Color(red: 0x24 / 255, green: 0x18 / 255, blue: 0x4F / 255), Color(red: 0x12 / 255, green: 0x0E / 255, blue: 0x2A / 255)]
    let low = size.height < 500
    return Canvas { context, canvas in
      var x = (canvas.width - base * shares.reduce(0, +) / 100 * 0.86) / 2
      for (index, share) in shares.enumerated() {
        let width = base * share / 100
        // Wide on an iPad, never so tall that they cover a page.
        let height = min(width * 0.5, 124) * (low ? 0.6 : 1)
        let box = CGRect(x: x, y: canvas.height - height + (back ? -20 : 34), width: width, height: height + 60)
        let bounds = cloud.boundingRect
        let place = CGAffineTransform(translationX: box.minX, y: box.minY)
          .scaledBy(x: box.width / bounds.width, y: height / bounds.height)
          .translatedBy(x: -bounds.minX, y: -bounds.minY)
        let shape = cloud.applying(back && index % 2 == 1
          ? CGAffineTransform(a: -1, b: 0, c: 0, d: 1, tx: bounds.minX + bounds.maxX, ty: 0).concatenating(place)
          : place)
        context.fill(shape, with: .linearGradient(
          Gradient(colors: colors), startPoint: CGPoint(x: box.midX, y: box.minY), endPoint: CGPoint(x: box.midX, y: box.minY + height)
        ))
        context.stroke(shape, with: .color(WhatsNewInk.words.opacity(back ? 0.12 : 0.17)), lineWidth: 1.2)
        x += width * 0.86
      }
      // Solid under the lowest cloud's belly.
      context.fill(Path(CGRect(x: 0, y: canvas.height - (back ? 22 : 6), width: canvas.width, height: 40)), with: .color(colors[2]))
    }
    .frame(width: size.width + 300, height: 260)
    .frame(width: size.width)
    .opacity(back ? 0.8 : 1)
  }

  static func sky(_ context: inout GraphicsContext, size: CGSize) {
    let all = Path(CGRect(origin: .zero, size: size))
    func rgb(_ hex: UInt32, _ opacity: Double = 1) -> Color {
      Color(red: Double(hex >> 16 & 255) / 255, green: Double(hex >> 8 & 255) / 255, blue: Double(hex & 255) / 255).opacity(opacity)
    }
    context.fill(all, with: .linearGradient(
      Gradient(stops: [.init(color: rgb(0x07061A), location: 0), .init(color: rgb(0x0F0C2A), location: 0.38), .init(color: rgb(0x21164F), location: 0.74), .init(color: rgb(0x0A0A0F), location: 1)]),
      startPoint: .zero, endPoint: CGPoint(x: 0, y: size.height)
    ))
    func glow(_ x: CGFloat, _ y: CGFloat, _ radius: CGFloat, _ color: Color) {
      context.fill(all, with: .radialGradient(
        Gradient(colors: [color, .clear]), center: CGPoint(x: size.width * x, y: size.height * y), startRadius: 0, endRadius: radius
      ))
    }
    let reach = max(size.width, size.height)
    glow(0.62, 0.74, reach * 0.46, rgb(0x8B5CF6, 0.46))
    glow(0.2, 0.84, reach * 0.3, rgb(0xDB2777, 0.24))
    glow(0.88, 0.78, reach * 0.24, rgb(0xFFD27A, 0.1))
    // A fixed star field: the same sky on every page and every launch.
    var seed: UInt64 = 7
    func next() -> CGFloat {
      seed = seed * 16807 % 2_147_483_647
      return CGFloat(seed) / 2_147_483_647
    }
    for _ in 0..<90 {
      let y = next() * 0.62
      let spot = CGPoint(x: next() * size.width, y: y * size.height)
      let radius: CGFloat = next() < 0.12 ? 1.5 : 0.85
      let light = 0.25 + next() * 0.6 * (1 - y)
      context.fill(Path(ellipseIn: CGRect(x: spot.x, y: spot.y, width: radius * 2, height: radius * 2)), with: .color(rgb(0xEFEAFF, light)))
    }
  }
}
