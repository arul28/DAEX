import SwiftUI

// The Scouts page's scouts: every scout on the account, above the plain
// project-less chats (`PersonalChatsScreen`). The list reads
// the account registry on appear, on a relay settings change and when the
// app comes to the front; it never polls.

/// The desktop rail's compact geometry, shared by scout rows, chat rows and
/// the read-only group headers on the phone. A 24 pt avatar stays on the
/// small still path (`BotArt.stillMaxSize`), so the dense list does no extra
/// art decode work.
enum ScoutsRailStyle {
  static let inset: CGFloat = 12
  static let rowVertical: CGFloat = 7
  static let avatar: CGFloat = 24
  static let avatarGap: CGFloat = 10
  static let ruleInset: CGFloat = 46
  static let sectionHeaderHeight: CGFloat = 30
  static let dot: CGFloat = 7
}

/// What one scout's row says under its name.
@MainActor
func botRowLine(_ bot: BotSummary, home: BotHomeView) -> String {
  if bot.status?.needsYou == true { return "Needs you" }
  switch home.kind {
  case .none:
    return "No home yet"
  case .machine where home.offline:
    // Only the person's own computer can be offline.
    return home.offlineSentence
  case .cloud where !home.live:
    if let pending = BotsStore.shared.pendingFirstMessage(for: bot.id) {
      if pending.failureMessage != nil { return "Couldn't start" }
      return botCloudStartingPhrase(botName: bot.name, hasComputer: home.fleetKey != nil, launchState: nil, isLive: false)
    }
    if SyncService.shared?.cloudServerInstance(fleetKey: home.fleetKey)?.isResting == true {
      return home.label
    }
  default:
    break
  }
  if bot.status?.working == true { return bot.status?.activity ?? "Working…" }
  return home.label
}

/// The hairline between two rows of one part of the list, drawn by the row
/// itself (the list's own separators are off).
struct BotsRowRule: ViewModifier {
  let shown: Bool
  func body(content: Content) -> some View {
    content.overlay(alignment: .top) {
      if shown {
        Rectangle().fill(ADEKit.rule).frame(height: 0.75).padding(.leading, ScoutsRailStyle.ruleInset)
      }
    }
  }
}

extension View {
  /// One row of the Scouts list: flat, no inset, its own hairline above.
  func botsListRow(ruleAbove: Bool = false) -> some View {
    modifier(BotsRowRule(shown: ruleAbove))
      .adeFlatRow(insets: EdgeInsets(), separator: .hidden)
  }
}

extension View {
  /// The row the Duo's detail column shows, as Work and Lanes mark theirs.
  func scoutsRowSelected(_ selected: Bool) -> some View {
    background {
      if selected {
        RoundedRectangle(cornerRadius: 7, style: .continuous)
          .fill(ADEColor.accent.opacity(0.11))
          .padding(.horizontal, 4)
      }
    }
    .accessibilityAddTraits(selected ? .isSelected : [])
  }
}

/// The small pin beside a pinned scout's or chat's name.
struct BotsPinMark: View {
  var body: some View {
    Image(systemName: "pin.fill")
      .font(.system(size: 9))
      .foregroundStyle(ADEColor.textMuted)
      .accessibilityHidden(true)
  }
}

/// Pin or Unpin, for a row's menu and its leading swipe.
struct BotsPinButton: View {
  let pinned: Bool
  let action: () -> Void
  var body: some View {
    Button(action: action) {
      Label(pinned ? "Unpin" : "Pin", systemImage: pinned ? "pin.slash" : "pin")
    }
  }
}

/// The Scouts page's two sections, Scouts and Chats (desktop `ProjectlessSidebar`).
/// Both headers always stay on screen and each list scrolls on its own, so
/// the top of the chats is in sight however many scouts there are. A collapsed
/// section drops to the bottom, as its header alone. `showsAll` (a search)
/// opens both, and keeps the person's choice for after it.
struct ScoutsSections<Scouts: View, Chats: View>: View {
  let showsAll: Bool
  let scoutCount: Int
  let needsYou: Int
  let chatCount: Int
  let onRefresh: () async -> Void
  @ViewBuilder var scouts: () -> Scouts
  @ViewBuilder var chats: () -> Chats

  private enum Part: String { case scouts, chats }

  @AppStorage("ade.bots.scoutsCollapsed") private var scoutsCollapsed = false
  @AppStorage("ade.bots.chatsCollapsed") private var chatsCollapsed = false
  @ScaledMetric(relativeTo: .caption) private var headerHeight: CGFloat = ScoutsRailStyle.sectionHeaderHeight
  @State private var height: CGFloat = 0
  @State private var contentHeight: [Part: CGFloat] = [:]
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private func collapsed(_ part: Part) -> Bool {
    !showsAll && (part == .scouts ? scoutsCollapsed : chatsCollapsed)
  }

  /// With both open, Scouts takes what it needs up to half the room, and more
  /// when the chats leave some over. Chats fills the rest.
  private var scoutsHeight: CGFloat {
    let room = max(0, height - 2 * headerHeight)
    let half = floor(room / 2)
    let left = contentHeight[.chats].map { room - $0 } ?? half
    return min(contentHeight[.scouts] ?? half, max(half, left))
  }

  var body: some View {
    let open = [Part.scouts, .chats].filter { !collapsed($0) }
    let docked = [Part.scouts, .chats].filter { collapsed($0) }
    VStack(spacing: 0) {
      ForEach(open, id: \.self) { part in
        header(part, ruled: part != open.first)
        list(part)
          .frame(height: part == .scouts && open.count == 2 ? scoutsHeight : nil)
      }
      if open.isEmpty { Spacer(minLength: 0) }
      ForEach(docked, id: \.self) { part in
        header(part, ruled: true)
      }
    }
    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
  }

  private func header(_ part: Part, ruled: Bool) -> some View {
    let isCollapsed = collapsed(part)
    let title = part == .scouts ? Brand.botsTabLabel : "Chats"
    let count = part == .scouts ? scoutCount : chatCount
    return Button {
      guard !showsAll else { return }
      ADEHaptics.light()
      withAnimation(reduceMotion ? nil : .snappy(duration: 0.28)) {
        if part == .scouts { scoutsCollapsed.toggle() } else { chatsCollapsed.toggle() }
      }
    } label: {
      HStack(spacing: 5) {
        Image(systemName: "chevron.down")
          .font(.system(size: 9, weight: .bold))
          .foregroundStyle(ADEColor.textMuted)
          .rotationEffect(.degrees(isCollapsed ? -90 : 0))
        Text(title)
          .font(.caption.weight(.semibold))
          .foregroundStyle(ADEColor.textSecondary)
        Spacer(minLength: 8)
        if part == .scouts, isCollapsed, needsYou > 0 {
          ADEKitTag(text: needsYou == 1 ? "Needs you" : "\(needsYou) need you", tone: .warn)
        }
        Text("\(count)")
          .font(.caption2.monospacedDigit())
          .foregroundStyle(ADEColor.textMuted)
      }
      .padding(.horizontal, ScoutsRailStyle.inset)
      .frame(height: headerHeight)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .overlay(alignment: .top) {
      if ruled { Rectangle().fill(ADEKit.rule).frame(height: 0.75) }
    }
    .accessibilityLabel("\(title), \(count)")
    .accessibilityValue(isCollapsed ? "Collapsed" : "Expanded")
    .accessibilityAddTraits(.isHeader)
  }

  private func list(_ part: Part) -> some View {
    List {
      if part == .scouts { scouts() } else { chats() }
    }
    // Flat rows, like every other list column; the list's own separators are
    // off (each row draws its hairline) so swipe and menus work per row.
    .listStyle(.plain)
    .scrollContentBackground(.hidden)
    .environment(\.defaultMinListRowHeight, 1)
    .contentMargins(.vertical, 0, for: .scrollContent)
    .scrollIndicators(.hidden)
    .scrollBounceBehavior(.basedOnSize)
    .refreshable { await onRefresh() }
    .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height } action: { _, next in
      if next > 0, contentHeight[part] != next { contentHeight[part] = next }
    }
  }
}

/// A read-only group header row on the phone (the desktop rail edits groups;
/// the phone shows the account's groups and who is in them).
struct ScoutsSectionHeaderRow: View {
  let title: String
  let count: Int
  var symbol: String? = nil
  let ruleAbove: Bool

  var body: some View {
    HStack(spacing: 5) {
      if let symbol {
        Image(systemName: symbol)
          .font(.system(size: 9, weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)
          .accessibilityHidden(true)
      }
      Text(title)
        .font(.caption.weight(.semibold))
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(1)
      Spacer(minLength: 8)
      Text("\(count)")
        .font(.caption2.monospacedDigit())
        .foregroundStyle(ADEColor.textMuted)
    }
    .padding(.horizontal, ScoutsRailStyle.inset)
    .padding(.top, 7)
    .padding(.bottom, 2)
    .botsListRow(ruleAbove: ruleAbove)
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(.isHeader)
  }
}

/// The scouts, as rows of their section, in desktop's order: pinned first (in
/// pin order), then the account's groups (scouts in each, in group order),
/// then the rest (the ones waiting on the person, then the most recent).
struct BotsListSection: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @ObservedObject var store: BotsStore
  @Binding var searchText: String
  /// The scout a wide display's detail column shows.
  var isSelected: (String) -> Bool = { _ in false }
  let onNewScout: () -> Void
  let onOpenScout: (String) -> Void

  @State private var pendingDelete: BotSummary?
  @State private var deleteError: String?

  private var visible: [BotSummary] {
    let needle = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return store.bots.filter { needle.isEmpty || $0.name.lowercased().contains(needle) || ($0.project?.name.lowercased().contains(needle) ?? false) }
  }

  private enum ListEntry: Identifiable {
    case header(id: String, title: String, count: Int, symbol: String?)
    case bot(BotSummary)

    var id: String {
      switch self {
      case .header(let id, _, _, _): return "h:\(id)"
      case .bot(let bot): return "b:\(bot.id)"
      }
    }
  }

  private func sortedRest(_ matches: [BotSummary]) -> [BotSummary] {
    // Each date is read once, not per comparison.
    func at(_ text: String?) -> Date? { text.flatMap(BotRegistry.parseISODate) }
    typealias Keyed = (bot: BotSummary, part: Int, key: Double)
    let keyed: [Keyed] = matches.map { bot in
      if bot.status?.needsYou == true {
        // The longest waiting first.
        return (bot, 0, (at(bot.status?.needsYouSince) ?? .distantFuture).timeIntervalSince1970)
      }
      // The most recently active first.
      let last = at(bot.status?.lastReplyAt) ?? at(bot.record.createdAt) ?? .distantPast
      return (bot, 1, -last.timeIntervalSince1970)
    }
    return keyed.sorted { a, b in
      if a.part != b.part { return a.part < b.part }
      if a.key != b.key { return a.key < b.key }
      let order = a.bot.name.localizedCompare(b.bot.name)
      return order == .orderedSame ? a.bot.id < b.bot.id : order == .orderedAscending
    }.map(\.bot)
  }

  /// Pinned (pin order), each account group (member order), then the rest.
  private func entries(_ matches: [BotSummary]) -> [ListEntry] {
    let byId = Dictionary(matches.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    let pins = Dictionary(store.pins.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
    var placed = Set<String>()
    let pinned = matches
      .compactMap { bot -> (BotSummary, Int)? in pins[bot.id].map { (bot, $0) } }
      .sorted { $0.1 < $1.1 }
      .map { entry -> BotSummary in
        placed.insert(entry.0.id)
        return entry.0
      }
    var groupSections: [(id: String, name: String, bots: [BotSummary])] = []
    for group in store.groups {
      var bots: [BotSummary] = []
      for member in group.members {
        guard let bot = byId[member], !placed.contains(bot.id) else { continue }
        placed.insert(bot.id)
        bots.append(bot)
      }
      if !bots.isEmpty { groupSections.append((group.id, group.name, bots)) }
    }
    let rest = sortedRest(matches.filter { !placed.contains($0.id) })
    var out: [ListEntry] = []
    if !pinned.isEmpty {
      out.append(.header(id: "pinned", title: "Pinned", count: pinned.count, symbol: "pin.fill"))
      out.append(contentsOf: pinned.map { .bot($0) })
    }
    for group in groupSections {
      out.append(.header(id: "group:\(group.id)", title: group.name, count: group.bots.count, symbol: nil))
      out.append(contentsOf: group.bots.map { .bot($0) })
    }
    out.append(contentsOf: rest.map { .bot($0) })
    return out
  }

  @ViewBuilder
  private func row(_ bot: BotSummary, ruleAbove: Bool) -> some View {
    let pinned = store.isPinned(bot.id)
    Button {
      onOpenScout(bot.id)
    } label: {
      BotRow(bot: bot, home: homeView(bot), pinned: pinned)
    }
    .scoutsRowSelected(isSelected(bot.id))
    .buttonStyle(ADEKitRowButtonStyle())
    .adeContextMenu {
      BotsPinButton(pinned: pinned) { Task { await store.setPinned(bot.id, !pinned) } }
      Button(role: .destructive) {
        pendingDelete = bot
      } label: {
        Label("Delete", systemImage: "trash")
      }
    }
    .swipeActions(edge: .leading, allowsFullSwipe: true) {
      BotsPinButton(pinned: pinned) { Task { await store.setPinned(bot.id, !pinned) } }
        .tint(ADEColor.accent)
    }
    .botsListRow(ruleAbove: ruleAbove)
  }

  private func homeView(_ bot: BotSummary) -> BotHomeView {
    #if DEBUG
    if let fixture = store.fixtureHomeViews[bot.id] { return fixture }
    #endif
    return syncService.botHomeView(bot)
  }

  /// The open project's name when its machine is from before scouts: its CTO
  /// has no scout page there. A newer machine makes the record itself.
  private var legacyCtoProjectName: String? {
    guard !syncService.supportsRemoteAction("bots.call"), syncService.supportsRemoteAction("cto.getState"),
          store.loaded, searchText.isEmpty, let project = syncService.activeProject else { return nil }
    if let id = syncService.activeProjectCtoBotId, store.bot(id) != nil { return nil }
    if store.registry.isDeleted(syncService.activeProjectCtoBotId ?? "") { return nil }
    return project.displayName
  }

  var body: some View {
    let matches = visible
    // Each part is list rows (no stack around them), so every row has its
    // own menu and swipe.
    Group {
      // One dialog for the list, on a row that is always there.
      Color.clear.frame(height: 0)
        .botDeleteConfirmation(bot: $pendingDelete, store: store, error: $deleteError)
        .botsListRow()
      if let projectName = legacyCtoProjectName {
        // Its own CTO screen, on its project's home machine.
        NavigationLink {
          CtoRootScreen()
        } label: {
          LegacyCtoRow(name: "\(projectName) CTO", awaiting: syncService.ctoAttention.isAwaitingInput)
        }
        .buttonStyle(ADEKitRowButtonStyle())
        .botsListRow()
      }
      // A cold launch shows this phone's copy at once; the spinner is only
      // for a first read with nothing to show yet.
      if !store.loaded && store.loading && store.bots.isEmpty {
        HStack(spacing: 10) {
          ProgressView().controlSize(.small)
          Text("Loading \(Brand.botsNoun)…")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, ScoutsRailStyle.inset)
        .padding(.vertical, 10)
        .botsListRow(ruleAbove: legacyCtoProjectName != nil)
      } else if store.bots.isEmpty, let error = store.lastError {
        // A failed read is not an empty list: say so and offer the read again.
        HStack(alignment: .top, spacing: 10) {
          Image(systemName: "exclamationmark.triangle.fill")
            .foregroundStyle(ADEColor.warning)
            .frame(width: 32, height: 32)
            .background(ADEColor.warning.opacity(0.12), in: Circle())
            .accessibilityHidden(true)
          VStack(alignment: .leading, spacing: 4) {
            Text("Couldn't load \(Brand.botsNoun)")
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(ADEColor.textPrimary)
            Text(error)
              .font(.caption)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
          Spacer(minLength: 8)
          Button("Retry") { Task { await store.reload() } }
            .buttonStyle(ADEKitButtonStyle(tone: .warn))
            .fixedSize()
            .disabled(store.loading)
        }
        .padding(.horizontal, ScoutsRailStyle.inset)
        .padding(.vertical, 9)
        .botsListRow(ruleAbove: legacyCtoProjectName != nil)
      } else if matches.isEmpty, !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        HStack(spacing: 10) {
          Text("No matching \(Brand.botsNoun)")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
          Spacer(minLength: 8)
          Button("Clear search") { searchText = "" }
            .buttonStyle(ADEKitButtonStyle(tone: .accent))
            .fixedSize()
        }
        .padding(.horizontal, ScoutsRailStyle.inset)
        .padding(.vertical, 8)
        .botsListRow()
      } else if store.bots.isEmpty {
        Button(action: onNewScout) {
          HStack(spacing: ScoutsRailStyle.avatarGap) {
            ZStack {
              Circle().fill(ADEKit.track).frame(width: ScoutsRailStyle.avatar, height: ScoutsRailStyle.avatar)
              BotsGlyph(size: 16)
            }
            VStack(alignment: .leading, spacing: 1) {
              Text("Make a \(Brand.botNoun)")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(ADEColor.textPrimary)
              Text("A \(Brand.botNoun) keeps one chat going and does a job you give it.")
                .font(.caption)
                .foregroundStyle(ADEColor.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
          }
          .padding(.horizontal, ScoutsRailStyle.inset)
          .padding(.vertical, ScoutsRailStyle.rowVertical)
          .contentShape(Rectangle())
        }
        .buttonStyle(ADEKitRowButtonStyle())
        .botsListRow(ruleAbove: legacyCtoProjectName != nil)
      } else {
        let list = entries(matches)
        ForEach(Array(list.enumerated()), id: \.element.id) { index, entry in
          switch entry {
          case .header(_, let title, let count, let symbol):
            ScoutsSectionHeaderRow(title: title, count: count, symbol: symbol, ruleAbove: index > 0 || legacyCtoProjectName != nil)
          case .bot(let bot):
            row(bot, ruleAbove: index > 0 || legacyCtoProjectName != nil)
          }
        }
      }
      if let line = store.pinError ?? (store.loaded && !store.bots.isEmpty ? store.lastError : nil) {
        Text(line)
          .font(.caption)
          .foregroundStyle(ADEColor.warning)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.horizontal, ScoutsRailStyle.inset)
          .padding(.vertical, 6)
          .botsListRow()
      }
    }
  }
}

/// One scout: its still avatar, name, one status line and the same plain
/// states as the desktop rail (amber needs-you/offline line, dot at the end).
struct BotRow: View {
  let bot: BotSummary
  let home: BotHomeView
  var pinned = false
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  private var line: String { botRowLine(bot, home: home) }
  private var stacksText: Bool { dynamicTypeSize.isAccessibilitySize }
  private var lineIsWarning: Bool { bot.badges.needsYou || home.offline }

  private var accessibilityText: String {
    var parts = [bot.name, line]
    if bot.badges.needsYou {
      if line != "Needs you" { parts.append("Needs you") }
      // The line names the state; keep the unreachable home in the spoken row too.
      switch home.kind {
      case .none: parts.append("No home yet")
      case .machine where home.offline: parts.append(home.offlineSentence)
      default: break
      }
    }
    if bot.badges.unread { parts.append("Unread reply") }
    if bot.muted { parts.append("Muted") }
    if pinned { parts.append("Pinned") }
    return parts.joined(separator: ", ")
  }

  var body: some View {
    HStack(spacing: ScoutsRailStyle.avatarGap) {
      // 24 pt is the small still path: no live sheet and no extra decode.
      BotAvatarView(look: bot.look, size: ScoutsRailStyle.avatar, state: .still, offline: home.offline)

      VStack(alignment: .leading, spacing: 1) {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
          Text(bot.name)
            .font(.subheadline.weight(bot.badges.unread ? .semibold : .medium))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(stacksText ? 2 : 1)
            .layoutPriority(1)
          if pinned { BotsPinMark() }
          if bot.muted {
            Image(systemName: "bell.slash.fill")
              .font(.system(size: 9))
              .foregroundStyle(ADEColor.textMuted)
              .accessibilityHidden(true)
          }
          Spacer(minLength: 4)
        }
        Text(line)
          .font(.caption)
          .foregroundStyle(lineIsWarning ? ADEColor.warning : ADEColor.textSecondary)
          .lineLimit(stacksText ? 2 : 1)
      }

      if bot.badges.needsYou {
        Circle().fill(ADEColor.warning).frame(width: ScoutsRailStyle.dot, height: ScoutsRailStyle.dot)
          .accessibilityHidden(true)
      } else if bot.badges.unread {
        Circle().fill(ADEColor.accent).frame(width: ScoutsRailStyle.dot, height: ScoutsRailStyle.dot)
          .accessibilityHidden(true)
      }
    }
    .padding(.horizontal, ScoutsRailStyle.inset)
    .padding(.vertical, ScoutsRailStyle.rowVertical)
    .contentShape(Rectangle())
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(accessibilityText)
    .accessibilityHint("Opens this \(Brand.botNoun).")
  }
}

// MARK: - Delete

extension View {
  /// "Delete <name>?" for a scout. Delete only: there is no hide. The write
  /// puts the tombstone first, then the record with its delete time.
  func botDeleteConfirmation(bot: Binding<BotSummary?>, store: BotsStore, error: Binding<String?>, onDeleted: (() -> Void)? = nil) -> some View {
    self
      .alert(
        bot.wrappedValue.map { "Delete \($0.name)?" } ?? "",
        isPresented: Binding(get: { bot.wrappedValue != nil }, set: { if !$0 { bot.wrappedValue = nil } }),
        presenting: bot.wrappedValue
      ) { target in
        Button("Delete", role: .destructive) {
          Task { @MainActor in
            do {
              try await store.write(BotRegistryWrite(
                part: .deleted,
                botId: target.id,
                value: ["v": 1, "deletedAt": BotRegistry.nowISO()]
              ))
              ADEHaptics.success()
              onDeleted?()
            } catch let failure {
              ADEHaptics.error()
              error.wrappedValue = failure.localizedDescription
            }
          }
        }
        Button("Keep it", role: .cancel) {}
      } message: { target in
        Text(target.kind == .cto
          ? "Its chat, memory, routines and local triggers go for good on every computer."
          : "Its chat, memory, routines and local triggers go for good, on every computer.")
      }
      .alert(
        "Couldn't delete",
        isPresented: Binding(get: { error.wrappedValue != nil }, set: { if !$0 { error.wrappedValue = nil } }),
        actions: { Button("OK", role: .cancel) {} },
        message: { Text(error.wrappedValue ?? "") }
      )
  }
}

/// The open project's CTO row before it has a scout record.
private struct LegacyCtoRow: View {
  let name: String
  let awaiting: Bool

  var body: some View {
    HStack(spacing: ScoutsRailStyle.avatarGap) {
      ZStack {
        RoundedRectangle(cornerRadius: 6, style: .continuous)
          .fill(ADEKit.track)
          .frame(width: ScoutsRailStyle.avatar, height: ScoutsRailStyle.avatar)
        Image("CtoMark")
          .renderingMode(.template)
          .resizable()
          .scaledToFit()
          .frame(width: 14, height: 14)
          .foregroundStyle(ADEColor.ctoAccent)
      }
      VStack(alignment: .leading, spacing: 1) {
        Text(name)
          .font(.subheadline.weight(.medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        Text(awaiting ? "Needs you" : "This project's CTO")
          .font(.caption)
          .foregroundStyle(awaiting ? ADEColor.warning : ADEColor.textSecondary)
          .lineLimit(1)
      }
      Spacer(minLength: 8)
      if awaiting {
        Circle().fill(ADEColor.warning).frame(width: ScoutsRailStyle.dot, height: ScoutsRailStyle.dot)
          .accessibilityHidden(true)
      }
    }
    .padding(.horizontal, ScoutsRailStyle.inset)
    .padding(.vertical, ScoutsRailStyle.rowVertical)
    .contentShape(Rectangle())
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(awaiting ? "\(name), needs you" : name)
    .accessibilityHint("Opens this project's CTO.")
  }
}
