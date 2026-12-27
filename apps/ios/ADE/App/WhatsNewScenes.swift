import SwiftUI

/// The "What's new" pages no single screen can show, drawn (the desktop's
/// `whatsNewScenes.tsx`, for a phone). Every size is multiplied by one scale
/// from the space there is, so a scene fills an iPad and still fits a small
/// phone; one with rows shows as many as fit.
enum WhatsNewScene: Equatable {
  case texts, everyday, benchmark, ship, notch, computers, apps

  /// How tall the whole scene is at scale 1.
  fileprivate var height: CGFloat {
    switch self {
    case .texts: 372
    case .everyday: 380
    case .benchmark: 290
    case .ship: 372
    case .notch: 300
    case .computers: 380
    case .apps: 372
    }
  }
}

struct WhatsNewSceneView: View {
  let scene: WhatsNewScene
  let shown: CGSize
  let arrived: Bool

  private static let width: CGFloat = 346

  private var scale: CGFloat {
    let fitted = min((shown.width - 44) / Self.width, (shown.height - 44) / scene.height)
    // The laptop is one picture; the others drop rows before their words get small.
    return min(max(fitted, scene == .notch ? 0.6 : 0.86), 1.7)
  }

  var body: some View {
    let k = scale
    let height = max(0, shown.height - 26)
    Group {
      switch scene {
      case .texts: WhatsNewTexts(k: k, arrived: arrived, room: height)
      case .everyday: WhatsNewEveryday(k: k, arrived: arrived, room: height)
      case .benchmark: WhatsNewBenchmark(k: k, arrived: arrived, room: height)
      case .ship: WhatsNewShip(k: k, arrived: arrived, room: height)
      case .notch: WhatsNewNotch(k: k, arrived: arrived)
      case .computers: WhatsNewComputers(k: k, arrived: arrived, room: height)
      case .apps: WhatsNewApps(k: k, arrived: arrived, room: height)
      }
    }
    .frame(width: min(Self.width * k * 1.2, shown.width - 44))
    .frame(maxWidth: .infinity)
    .frame(height: height)
    .padding(.top, 10)
  }
}

// MARK: - Parts

private extension View {
  /// Lands after the words, one after another.
  func lands(_ order: Int, _ arrived: Bool) -> some View {
    opacity(arrived ? 1 : 0)
      .offset(y: arrived ? 0 : 18)
      .scaleEffect(arrived ? 1 : 0.94)
      .animation(.spring(response: 0.46, dampingFraction: 0.76).delay(0.18 + Double(order) * 0.08), value: arrived)
  }

  func sceneCard(_ k: CGFloat, radius: CGFloat = 16) -> some View {
    background(WhatsNewInk.glass.opacity(0.94), in: RoundedRectangle(cornerRadius: radius * k, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: radius * k, style: .continuous).strokeBorder(WhatsNewInk.edge.opacity(0.24)))
      .shadow(color: .black.opacity(0.36), radius: 14, y: 9)
  }
}

private struct SceneTile: View {
  var symbol: String? = nil
  var asset: String? = nil
  var tint: Color = WhatsNewTint.violet
  let size: CGFloat

  var body: some View {
    RoundedRectangle(cornerRadius: size * 0.29, style: .continuous)
      .fill(tint.gradient)
      .frame(width: size, height: size)
      .overlay {
        if let symbol {
          Image(systemName: symbol).font(.system(size: size * 0.46, weight: .semibold)).foregroundStyle(.white)
        } else if let asset {
          Image(asset).resizable().scaledToFit().frame(width: size * 0.6, height: size * 0.6)
        }
      }
      .accessibilityHidden(true)
  }
}

private struct SceneWords: View {
  let title: String
  let detail: String
  let k: CGFloat

  var body: some View {
    VStack(alignment: .leading, spacing: 2 * k) {
      Text(title).font(.system(size: 14 * k, weight: .bold)).foregroundStyle(WhatsNewInk.words)
      Text(detail).font(.system(size: 12 * k, weight: .medium)).foregroundStyle(WhatsNewInk.quiet)
    }
    .minimumScaleFactor(0.8)
  }
}

// MARK: - Text your scout

private struct WhatsNewTexts: View {
  let k: CGFloat
  let arrived: Bool
  let room: CGFloat

  private static let texts: [(mine: Bool, words: String)] = [
    (true, "how's the release going?"),
    (false, "Almost there. Two testers hit a sign-in bug, so I fixed it and opened a pull request."),
    (false, "Every check passes. Merge it?"),
    (true, "yes, merge it 👍"),
    (false, "Merged. The new build is on its way."),
  ]

  var body: some View {
    let all = room >= 340 * k
    VStack(spacing: 9 * k) {
      if room >= 250 * k {
        VStack(spacing: 5 * k) {
          BotAvatarView(look: BotLook(animal: .penguin, color: .indigo), size: 62 * k, state: arrived ? .idle : .still)
          Text("Release Scout").font(.system(size: 13 * k, weight: .semibold)).foregroundStyle(WhatsNewInk.words)
        }
        .lands(0, arrived)
      }
      ForEach(Array(Self.texts.prefix(all ? 5 : 4).enumerated()), id: \.offset) { order, text in
        Text(text.words)
          .font(.system(size: 15.5 * k, weight: .medium))
          .foregroundStyle(text.mine ? Color.white : TextingColor.ink)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, 15 * k)
          .padding(.vertical, 9 * k)
          .background(text.mine ? TextingColor.mine : .white, in: TextBubbleShape(mine: text.mine))
          .frame(maxWidth: 290 * k, alignment: text.mine ? .trailing : .leading)
          .frame(maxWidth: .infinity, alignment: text.mine ? .trailing : .leading)
          .scaleEffect(arrived ? 1 : 0.5, anchor: text.mine ? .bottomTrailing : .bottomLeading)
          .opacity(arrived ? 1 : 0)
          .animation(.spring(response: 0.38, dampingFraction: 0.66).delay(0.35 + Double(order) * 0.42), value: arrived)
      }
    }
    .accessibilityElement(children: .combine)
  }
}

// MARK: - Everyday things

private struct WhatsNewEveryday: View {
  let k: CGFloat
  let arrived: Bool
  let room: CGFloat

  private static let items: [(symbol: String, tint: Color, title: String, detail: String)] = [
    ("magnifyingglass", WhatsNewTint.violet, "Search", "On your computer: any chat, PR or file."),
    ("eye.slash.fill", WhatsNewTint.sky, "Streamer mode", "Covers your email while you share your screen."),
    ("arrow.triangle.2.circlepath", WhatsNewTint.amber, "Wait for a merge", "A chat waits for a PR, then wakes up."),
    ("arrow.uturn.backward", WhatsNewTint.green, "Rewind", "On your computer: undo edits to any message."),
    ("text.bubble.fill", WhatsNewTint.sky, "Comments", "On a reply, an image or a video."),
    ("bubble.left.and.bubble.right.fill", WhatsNewTint.green, "Side chats", "Ask aside. The chat stays on track."),
    ("music.note", Color(red: 0x1D / 255, green: 0xB9 / 255, blue: 0x54 / 255), "Spotify", "Control it from \(Brand.name) on your computer."),
    ("square.and.arrow.down.fill", WhatsNewTint.violet, "From T3 Code?", "Bring your chats in on your computer."),
  ]

  var body: some View {
    let rows = min(4, max(2, Int(room / (94 * k))))
    let items = Array(Self.items.prefix(rows * 2))
    Grid(horizontalSpacing: 9 * k, verticalSpacing: 9 * k) {
      ForEach(0..<rows, id: \.self) { row in
        GridRow {
          ForEach(0..<2, id: \.self) { column in
            let order = row * 2 + column
            let item = items[order]
            VStack(alignment: .leading, spacing: 7 * k) {
              HStack(spacing: 8 * k) {
                SceneTile(symbol: item.symbol, tint: item.tint, size: 27 * k)
                Text(item.title).font(.system(size: 13.5 * k, weight: .bold)).foregroundStyle(WhatsNewInk.words)
                  .lineLimit(1).minimumScaleFactor(0.75)
              }
              Text(item.detail).font(.system(size: 12 * k, weight: .medium)).foregroundStyle(WhatsNewInk.quiet)
                .lineLimit(2, reservesSpace: true).minimumScaleFactor(0.85)
            }
            .padding(10 * k)
            .frame(maxWidth: .infinity, alignment: .leading)
            .sceneCard(k)
            .lands(order, arrived)
            .accessibilityElement(children: .combine)
          }
        }
      }
    }
  }
}

// MARK: - ADEMark

private struct WhatsNewBenchmark: View {
  let k: CGFloat
  let arrived: Bool
  let room: CGFloat

  private struct Panel {
    let label: String
    let standing: String
    let unit: String
    let rows: [(name: String, value: Double)]
  }

  // The desktop page's numbers (`AdemarkAnnouncement.tsx`): ADEMark v2, M5 Pro.
  private static let panels: [Panel] = [
    Panel(label: "Until Claude's reply shows", standing: "Fastest of 14", unit: "ms", rows: [
      (Brand.name, 236), ("Orca", 244), ("Synara", 675), ("T3 Code", 1691),
    ]),
    Panel(label: "Memory with 5 agents", standing: "Lightest of 13", unit: "MB", rows: [
      (Brand.name, 237), ("super.engineering", 654), ("T3 Code", 816), ("Orca", 1989),
    ]),
    Panel(label: "Memory when idle", standing: "2.5× lighter than Claude", unit: "MB", rows: [
      (Brand.name, 610), ("T3 Code", 1386), ("Claude", 1531), ("Orca", 1647),
    ]),
  ]

  var body: some View {
    let count = min(3, max(1, Int((room - 18 * k) / (120 * k))))
    VStack(spacing: 9 * k) {
      ForEach(Array(Self.panels.prefix(count).enumerated()), id: \.offset) { order, panel in
        VStack(alignment: .leading, spacing: 6 * k) {
          HStack(alignment: .firstTextBaseline) {
            Text(panel.label).font(.system(size: 13 * k, weight: .bold)).foregroundStyle(WhatsNewInk.words)
            Spacer(minLength: 6)
            Text(panel.standing).font(.system(size: 11.5 * k, weight: .bold)).foregroundStyle(WhatsNewInk.lit)
          }
          .lineLimit(1)
          .minimumScaleFactor(0.75)
          ForEach(Array(panel.rows.enumerated()), id: \.offset) { row, entry in
            bar(entry, panel: panel, ours: row == 0, order: order * 3 + row)
          }
        }
        .padding(.horizontal, 12 * k)
        .padding(.vertical, 9 * k)
        .sceneCard(k)
        .lands(order, arrived)
        .accessibilityElement(children: .combine)
      }
      Text("ADEMark v2 on an M5 Pro Mac. Lower is better.")
        .font(.system(size: 11 * k, weight: .medium))
        .foregroundStyle(WhatsNewInk.quiet.opacity(0.8))
    }
  }

  private func bar(_ entry: (name: String, value: Double), panel: Panel, ours: Bool, order: Int) -> some View {
    let most = panel.rows.map(\.value).max() ?? 1
    return HStack(spacing: 8 * k) {
      Text(entry.name)
        .font(.system(size: 11.5 * k, weight: ours ? .bold : .medium))
        .lineLimit(1).minimumScaleFactor(0.7)
        .frame(width: 88 * k, alignment: .leading)
      GeometryReader { proxy in
        Capsule()
          .fill(ours ? AnyShapeStyle(WhatsNewInk.lit) : AnyShapeStyle(Color.white.opacity(0.24)))
          .frame(width: arrived ? max(6, proxy.size.width * entry.value / most) : 6)
          .animation(.spring(response: 0.8, dampingFraction: 0.9).delay(0.4 + Double(order) * 0.05), value: arrived)
      }
      .frame(height: 8 * k)
      Text("\(entry.value.formatted(.number.precision(.fractionLength(0)))) \(panel.unit)")
        .font(.system(size: 11.5 * k, weight: ours ? .bold : .medium))
        .monospacedDigit()
        .frame(width: 60 * k, alignment: .trailing)
    }
    .foregroundStyle(ours ? WhatsNewInk.words : WhatsNewInk.quiet)
  }
}

// MARK: - iPhone apps

private struct WhatsNewShip: View {
  let k: CGFloat
  let arrived: Bool
  let room: CGFloat

  var body: some View {
    // A short screen keeps the phone, then where the app goes from it.
    VStack(spacing: 10 * k) {
      if room >= 350 * k {
        row([
          ("WindowsLogo", nil, WhatsNewTint.sky, "Windows"),
          ("LinuxLogo", nil, WhatsNewTint.amber, "Linux"),
          (nil, "apple.logo", Color(red: 0.4, green: 0.45, blue: 0.55), "Mac"),
        ], first: 0)
        arrow.lands(3, arrived)
      }
      HStack(spacing: 14 * k) {
        phone
        SceneWords(title: "An iPhone in \(Brand.cloudName)", detail: "Your agent builds the app, taps through it and sends you proof.", k: k * 1.08)
        Spacer(minLength: 0)
      }
      .padding(13 * k)
      .sceneCard(k, radius: 22)
      .lands(4, arrived)
      .accessibilityElement(children: .combine)
      if room >= 262 * k {
        arrow.lands(5, arrived)
        row([
          (nil, "bolt.fill", Color(red: 0.3, green: 0.36, blue: 0.48), "Expo Go"),
          (nil, "iphone", WhatsNewTint.green, "This iPhone"),
          (nil, "paperplane.fill", Color(red: 0.15, green: 0.39, blue: 0.92), "TestFlight"),
        ], first: 6)
      }
    }
  }

  private var arrow: some View {
    Image(systemName: "chevron.compact.down")
      .font(.system(size: 22 * k, weight: .bold))
      .foregroundStyle(WhatsNewInk.lit)
      .accessibilityHidden(true)
  }

  /// A small app on a phone, drawn.
  private var phone: some View {
    let width = 74 * k
    return RoundedRectangle(cornerRadius: 15 * k, style: .continuous)
      .fill(.black)
      .overlay {
        VStack(alignment: .leading, spacing: 6 * k) {
          Text("Garden").font(.system(size: 11 * k, weight: .heavy)).foregroundStyle(.black)
          ForEach(["leaf.fill", "drop.fill", "sun.max.fill"], id: \.self) { symbol in
            HStack(spacing: 5 * k) {
              Image(systemName: symbol).font(.system(size: 9 * k)).foregroundStyle(WhatsNewTint.green)
              Capsule().fill(.black.opacity(0.14)).frame(height: 5 * k)
            }
          }
          Spacer(minLength: 0)
          Capsule().fill(WhatsNewTint.green.gradient).frame(height: 15 * k)
        }
        .padding(.top, 15 * k)
        .padding([.horizontal, .bottom], 8 * k)
        .background(Color(red: 0.95, green: 0.98, blue: 0.94))
        .clipShape(RoundedRectangle(cornerRadius: 12 * k, style: .continuous))
        .overlay(alignment: .top) { Capsule().fill(.black).frame(width: 22 * k, height: 6 * k).padding(.top, 5 * k) }
        .padding(3 * k)
      }
      .frame(width: width, height: width * 1.82)
      .overlay(RoundedRectangle(cornerRadius: 15 * k, style: .continuous).strokeBorder(WhatsNewInk.edge.opacity(0.5)))
      .accessibilityHidden(true)
  }

  private func row(_ items: [(asset: String?, symbol: String?, tint: Color, name: String)], first: Int) -> some View {
    HStack(spacing: 9 * k) {
      ForEach(Array(items.enumerated()), id: \.offset) { order, item in
        VStack(spacing: 6 * k) {
          SceneTile(symbol: item.symbol, asset: item.asset, tint: item.tint, size: 32 * k)
          Text(item.name).font(.system(size: 12.5 * k, weight: .bold)).foregroundStyle(WhatsNewInk.words)
            .lineLimit(1).minimumScaleFactor(0.8)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 9 * k)
        .sceneCard(k)
        .lands(first + order, arrived)
        .accessibilityElement(children: .combine)
      }
    }
  }
}

// MARK: - The notch

private struct WhatsNewNotch: View {
  let k: CGFloat
  let arrived: Bool

  var body: some View {
    VStack(spacing: 0) {
      // The top of a MacBook's screen.
      ZStack(alignment: .top) {
        UnevenRoundedRectangle(topLeadingRadius: 20 * k, bottomLeadingRadius: 6 * k, bottomTrailingRadius: 6 * k, topTrailingRadius: 20 * k, style: .continuous)
          .fill(LinearGradient(colors: [Color(red: 0.36, green: 0.22, blue: 0.62), Color(red: 0.85, green: 0.42, blue: 0.5), Color(red: 0.98, green: 0.7, blue: 0.45)], startPoint: .top, endPoint: .bottom))
          .overlay {
            UnevenRoundedRectangle(topLeadingRadius: 20 * k, bottomLeadingRadius: 6 * k, bottomTrailingRadius: 6 * k, topTrailingRadius: 20 * k, style: .continuous)
              .strokeBorder(.black, lineWidth: 6 * k)
          }
        HStack {
          Image(systemName: "apple.logo")
          Text("Xcode").fontWeight(.bold)
          Spacer()
          Image(systemName: "wifi")
          Text("9:41")
        }
        .font(.system(size: 11 * k, weight: .semibold))
        .foregroundStyle(.white)
        .padding(.horizontal, 17 * k)
        .padding(.top, 11 * k)
        drop
      }
      .frame(height: 236 * k)
      // Its base.
      Capsule()
        .fill(LinearGradient(colors: [Color(white: 0.78), Color(white: 0.45)], startPoint: .top, endPoint: .bottom))
        .frame(height: 13 * k)
        .padding(.horizontal, -14 * k)
    }
    .shadow(color: WhatsNewTint.violet.opacity(0.5), radius: 34)
    .lands(0, arrived)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("A MacBook's notch, grown into an alert: Fix the login redirect needs you, on Studio Mac")
  }

  /// The notch, which grows into the alert.
  private var drop: some View {
    let shape = UnevenRoundedRectangle(bottomLeadingRadius: 24 * k, bottomTrailingRadius: 24 * k, style: .continuous)
    return shape
      .fill(.black)
      .frame(width: (arrived ? 266 : 96) * k, height: (arrived ? 132 : 28) * k)
      .overlay(alignment: .bottom) {
        VStack(alignment: .leading, spacing: 11 * k) {
          HStack(spacing: 11 * k) {
            BotAvatarView(look: BotLook(animal: .fox, color: .indigo), size: 42 * k, state: arrived ? .idle : .still)
            VStack(alignment: .leading, spacing: 2 * k) {
              Text("Fix the login redirect").font(.system(size: 14 * k, weight: .bold)).foregroundStyle(.white)
              Text("Needs you · Studio Mac").font(.system(size: 12 * k, weight: .semibold)).foregroundStyle(WhatsNewTint.amber)
            }
          }
          HStack(spacing: 8 * k) {
            pill("Open chat", filled: true)
            pill("Later", filled: false)
          }
        }
        .lineLimit(1)
        .frame(width: 238 * k, alignment: .leading)
        .padding(.bottom, 14 * k)
        .opacity(arrived ? 1 : 0)
        .animation(.easeOut(duration: 0.25).delay(0.85), value: arrived)
      }
      .clipShape(shape)
      .padding(.top, 3 * k)
      .animation(.spring(response: 0.55, dampingFraction: 0.72).delay(0.55), value: arrived)
  }

  private func pill(_ title: String, filled: Bool) -> some View {
    Text(title)
      .font(.system(size: 12.5 * k, weight: .bold))
      .foregroundStyle(filled ? Color.black : .white)
      .frame(maxWidth: .infinity)
      .frame(height: 30 * k)
      .background(filled ? Color.white : .white.opacity(0.16), in: Capsule())
  }
}

// MARK: - Your computers

private struct WhatsNewComputers: View {
  let k: CGFloat
  let arrived: Bool
  let room: CGFloat

  private static let machines: [(symbol: String?, asset: String?, tint: Color, name: String, ran: String)] = [
    ("apple.logo", nil, Color(red: 0.4, green: 0.45, blue: 0.55), "Studio Mac", "48 iPhone tests in Xcode"),
    (nil, "LinuxLogo", WhatsNewTint.amber, "Build box", "131 tests on Linux"),
    (nil, "WindowsLogo", WhatsNewTint.sky, "Office PC", "131 tests on Windows"),
  ]

  var body: some View {
    VStack(spacing: 10 * k) {
      Text("Run the tests on my Mac, my Linux box and my PC.")
        .font(.system(size: 14.5 * k, weight: .semibold))
        .foregroundStyle(.white)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 15 * k)
        .padding(.vertical, 11 * k)
        .background(WhatsNewTint.violet.gradient, in: RoundedRectangle(cornerRadius: 19 * k, style: .continuous))
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.leading, 40 * k)
        .lands(0, arrived)
      ForEach(Array(Self.machines.enumerated()), id: \.offset) { order, machine in
        HStack(spacing: 12 * k) {
          SceneTile(symbol: machine.symbol, asset: machine.asset, tint: machine.tint, size: 38 * k)
          SceneWords(title: machine.name, detail: machine.ran, k: k * 1.05)
          Spacer(minLength: 4)
          Label("Passed", systemImage: "checkmark.circle.fill")
            .font(.system(size: 12.5 * k, weight: .bold))
            .foregroundStyle(WhatsNewTint.green)
            .labelStyle(.titleAndIcon)
            .fixedSize()
        }
        .padding(12 * k)
        .sceneCard(k)
        .lands(order + 1, arrived)
        .accessibilityElement(children: .combine)
      }
      if room >= 330 * k {
        HStack(spacing: 12 * k) {
          SceneTile(symbol: "doc.zipper", tint: WhatsNewTint.green, size: 38 * k)
          VStack(alignment: .leading, spacing: 7 * k) {
            Text("simulator-logs.zip").font(.system(size: 14 * k, weight: .bold)).foregroundStyle(WhatsNewInk.words)
            GeometryReader { proxy in
              Capsule().fill(.white.opacity(0.14))
                .overlay(alignment: .leading) {
                  Capsule().fill(WhatsNewInk.lit)
                    .frame(width: proxy.size.width * (arrived ? 0.72 : 0))
                    .animation(.easeOut(duration: 1.4).delay(0.8), value: arrived)
                }
            }
            .frame(height: 6 * k)
            Text("Studio Mac to Office PC").font(.system(size: 12 * k, weight: .medium)).foregroundStyle(WhatsNewInk.quiet)
          }
        }
        .padding(12 * k)
        .sceneCard(k)
        .lands(4, arrived)
        .accessibilityElement(children: .combine)
      }
    }
  }
}

// MARK: - DAEX MCP

private struct WhatsNewApps: View {
  let k: CGFloat
  let arrived: Bool
  let room: CGFloat

  /// Each app with its brand's tile; the last one, any app at all, has none.
  private static let apps: [(brand: ADEBrand?, name: String)] = [
    (.provider("openai"), "ChatGPT"),
    (.provider("claude"), "Claude"),
    (.provider("grok"), "Grok Bot"),
    (.provider("muse"), "Muse"),
    (.provider("openai"), "ChatGPT dots"),
    (.provider("cursor"), "Cursor"),
    (.provider("codex"), "Codex"),
    (nil, "Any MCP app"),
  ]

  var body: some View {
    let rows = min(4, max(2, Int((room - 96 * k) / (62 * k))))
    VStack(spacing: 10 * k) {
      ForEach(0..<rows, id: \.self) { row in
        HStack(spacing: 9 * k) {
          ForEach(0..<2, id: \.self) { column in
            let order = row * 2 + column
            // The last tile always says any app will do.
            let app = order == rows * 2 - 1 ? Self.apps[Self.apps.count - 1] : Self.apps[order]
            HStack(spacing: 10 * k) {
              if let brand = app.brand {
                ADEBrandTile(brand: brand, size: 33 * k)
              } else {
                SceneTile(symbol: "puzzlepiece.extension.fill", size: 33 * k)
              }
              Text(app.name).font(.system(size: 14 * k, weight: .bold)).foregroundStyle(WhatsNewInk.words)
                .lineLimit(1).minimumScaleFactor(0.75)
              Spacer(minLength: 0)
            }
            .padding(10 * k)
            .sceneCard(k)
            .lands(order, arrived)
            .accessibilityElement(children: .combine)
          }
        }
      }
      Image(systemName: "chevron.compact.down")
        .font(.system(size: 20 * k, weight: .bold))
        .foregroundStyle(WhatsNewInk.lit)
        .accessibilityHidden(true)
      HStack(spacing: 12 * k) {
        Image("BrandGlyph").resizable().scaledToFit().frame(width: 30 * k, height: 22 * k).accessibilityHidden(true)
        SceneWords(title: "\(Brand.name) MCP", detail: "3 computers answering", k: k * 1.08)
        Spacer(minLength: 0)
        Circle().fill(WhatsNewTint.green).frame(width: 9 * k, height: 9 * k).accessibilityHidden(true)
      }
      .padding(13 * k)
      .sceneCard(k, radius: 18)
      .lands(rows * 2, arrived)
      .accessibilityElement(children: .combine)
    }
  }
}
