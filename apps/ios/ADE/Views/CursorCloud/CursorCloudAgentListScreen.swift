import SwiftUI

/// Navigation targets inside the Cursor Cloud pane's stack.
enum CursorCloudRoute: Hashable {
  case agent(CursorCloudFleetEntry)
}

/// The Cursor Cloud pane's root screen: grouped fleet list with status/lane
/// filters, pull-to-refresh, and honest loading / failure / empty / connect
/// states. Mirrors `LinearIssueListScreen` structurally.
struct CursorCloudAgentListScreen: View {
  @ObservedObject var store: CursorCloudPaneStore
  var onClose: () -> Void = {}

  private enum ListContent { case loading, failure(String), connectPrompt, empty, archivedOnly(Int) }

  private var contentMode: ListContent {
    if store.keyMissing { return .connectPrompt }
    // Only offer to reveal archived agents if that will produce results.
    if !store.showArchived {
      let count = store.entries.count { entry in
        entry.agent.isArchived && store.statusPreset.matches(entry)
          && (store.laneFilterId == nil || entry.ownership.laneId == store.laneFilterId)
      }
      if count > 0 { return .archivedOnly(count) }
    }
    switch store.phase {
    case .idle, .loading: return .loading
    case .failed(let message): return .failure(message)
    case .loaded: return .empty
    }
  }

  var body: some View {
    let sections = store.groupedSections
    ListPlaceKeeper(place: store.place, rows: { sections.flatMap { $0.entries.map(\.id) } }) { _, onScreen in
      agentList(sections, onScreen)
    }
    .adeRefreshNotice(store.keyMissing ? nil : store.refreshError) {
      Task { await store.reload() }
    }
    .safeAreaInset(edge: .top, spacing: 0) {
      CursorCloudFilterChipsBar(store: store)
    }
    .frame(maxWidth: 800)
    .frame(maxWidth: .infinity)
    .adeAtmosphericBackground(.subtle, accent: CursorCloudBrand.primary)
    .task { await store.reload() }
    .navigationTitle("Cursor Cloud")
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .topBarLeading) {
        Button { onClose() } label: {
          Image(systemName: "xmark").font(.system(size: 13, weight: .semibold))
        }
        .accessibilityLabel("Close Cursor Cloud")
      }
      ToolbarItem(placement: .topBarTrailing) {
        if store.phase == .loaded && !store.relayLive {
          Image(systemName: "clock.arrow.circlepath")
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.textSecondary)
            .accessibilityLabel("Live updates not configured; list shows last refresh")
        }
      }
    }
  }

  private func agentList(_ sections: [CursorCloudAgentGroup], _ onScreen: ListRowsOnScreen) -> some View {
    List {
      if !store.keyMissing && !store.visibleEntries.isEmpty {
        agentSections(sections, onScreen)
      } else {
        listState
          .padding(.top, 24)
          .listRowBackground(Color.clear)
          .listRowSeparator(.hidden)
      }
    }
    .scrollIndicators(.hidden)
    .listStyle(.plain)
    .listSectionSpacing(.compact)
    .scrollContentBackground(.hidden)
    .refreshable {
      await store.reload()
    }
  }

  // MARK: Sections

  @ViewBuilder
  private func agentSections(_ sections: [CursorCloudAgentGroup], _ onScreen: ListRowsOnScreen) -> some View {
    ForEach(sections) { group in
      Section {
        ForEach(group.entries) { entry in
          NavigationLink(value: CursorCloudRoute.agent(entry)) {
            CursorCloudAgentRow(entry: entry)
          }
          .buttonStyle(ADEPressableCardStyle())
          .navigationLinkIndicatorVisibility(.hidden)
          .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
          .listRowBackground(Color.clear)
          .listRowSeparator(.hidden)
          .listPlaceRow(entry.id, in: onScreen)
        }
      } header: {
        CursorCloudGroupHeader(group: group)
          .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 2, trailing: 16))
      }
    }
    if !store.relayLive {
      Section {
        Text("Live updates aren't configured on your machine yet — pull to refresh.")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .listRowSeparator(.hidden)
          .listRowBackground(Color.clear)
      }
    }
  }

  @ViewBuilder
  private var listState: some View {
    switch contentMode {
    case .loading:
      ADELoadingStateView(title: "Loading cloud agents")
    case .failure(let message):
      ADEEmptyStateView(
        symbol: "exclamationmark.triangle", title: "Couldn't load cloud agents",
        message: message, tint: ADEColor.warning
      ) { retryButton }
    case .connectPrompt:
      ADEEmptyStateView(
        symbol: "key", title: "Connect Cursor first",
        message: "On your machine, open Settings → AI connections and sign in to Cursor or add an API key.",
        tint: CursorCloudBrand.primary
      ) { retryButton }
    case .empty:
      let filtered = store.statusPreset != .all || store.laneFilterId != nil
      ADEEmptyStateView(
        symbol: filtered ? "line.3.horizontal.decrease.circle" : "cloud",
        title: filtered ? "No matching agents" : "No cloud agents",
        message: filtered
          ? "Try another status or lane."
          : "Agents you launch from \(Brand.name) or cursor.com appear here for this Cursor account.",
        tint: CursorCloudBrand.primary
      ) {
        if filtered {
          Button("Clear filters") {
            store.statusPreset = .all
            store.laneFilterId = nil
          }
          .buttonStyle(ADEKitButtonStyle())
        }
      }
    case .archivedOnly(let count):
      ADEEmptyStateView(
        symbol: "archivebox", title: "All matching agents are archived",
        message: "Reveal archived agents to inspect or unarchive them.", tint: CursorCloudBrand.primary
      ) {
        Button("Show archived (\(count))") { store.showArchived = true }
          .buttonStyle(ADEKitButtonStyle(prominent: true, brand: ADEColor.accentDeep))
      }
    }
  }

  private var retryButton: some View {
    Button("Retry") { Task { await store.reload() } }
      .buttonStyle(ADEKitButtonStyle(prominent: true, brand: ADEColor.accentDeep))
  }
}

// MARK: - Rows & chrome

struct CursorCloudGroupHeader: View {
  let group: CursorCloudAgentGroup

  var body: some View {
    HStack(spacing: 8) {
      if group.id == "active" {
        Circle()
          .fill(ADEColor.workingText)
          .frame(width: 7, height: 7)
      }
      Text(group.title)
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(2)
        .truncationMode(.middle)
      if let issue = group.issueIdentifier {
        Text(issue)
          .font(.caption.monospaced().weight(.semibold))
          .foregroundStyle(ADEColor.accentText)
      }
      Text("\(group.entries.count)")
        .font(.caption.weight(.semibold).monospacedDigit())
        .foregroundStyle(ADEColor.textSecondary)
        .padding(.horizontal, 7)
        .padding(.vertical, 2)
        .background(ADEKit.track, in: Capsule())
        .fixedSize()
    }
    .textCase(nil)
    .frame(minHeight: 36)
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(.isHeader)
  }
}

struct CursorCloudStatusChip: View {
  let status: String

  private var presentation: (title: String, symbol: String, ink: Color) {
    switch status {
    case "running": return ("Running", "play.fill", ADEColor.workingText)
    case "creating": return ("Creating", "clock", ADEColor.workingText)
    case "finished": return ("Finished", "checkmark", ADEColor.successText)
    case "error", "failed": return ("Failed", "exclamationmark.circle", ADEColor.dangerText)
    case "expired": return ("Expired", "clock.badge.exclamationmark", ADEColor.dangerText)
    case "archived": return ("Archived", "archivebox", ADEColor.textSecondary)
    case "idle", "": return ("Idle", "pause.fill", ADEColor.textSecondary)
    default: return (status.adeSentenceCased, "circle", ADEColor.textSecondary)
    }
  }

  var body: some View {
    let badge = presentation
    HStack(spacing: 5) {
      Image(systemName: badge.symbol)
        .font(.caption2.weight(.semibold))
        .accessibilityHidden(true)
      Text(badge.title)
    }
    .font(.caption.weight(.semibold))
    .foregroundStyle(badge.ink)
    .padding(.horizontal, 8)
    .padding(.vertical, 4)
    .background(badge.ink.opacity(0.06), in: Capsule())
    .background(ADEColor.recessedBackground, in: Capsule())
  }
}

struct CursorCloudAgentRow: View {
  let entry: CursorCloudFleetEntry
  @Environment(\.dynamicTypeSize) private var typeSize

  var body: some View {
    VStack(alignment: .leading, spacing: 9) {
      HStack(spacing: 8) {
        CursorCloudStatusChip(status: entry.displayStatus)
        Spacer(minLength: 0)
        if let age = cursorCloudRelativeAge(entry.agent.lastActivityDate) {
          Text(age)
            .font(.caption.monospacedDigit())
            .foregroundStyle(ADEColor.textSecondary)
        }
        Image(systemName: "chevron.right")
          .font(.caption.weight(.semibold))
          .foregroundStyle(ADEColor.textMuted)
          .accessibilityHidden(true)
      }
      Text(entry.agent.name.isEmpty ? String(entry.agent.agentId.prefix(12)) : entry.agent.name)
        .font(.headline)
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
        .multilineTextAlignment(.leading)
      let repo = entry.agent.repos?.first.map { CursorCloudPaneStore.unlinkedLabel(repo: $0, branch: nil) }
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 14) { metadata(repo: repo) }
        VStack(alignment: .leading, spacing: 6) { metadata(repo: repo) }
      }
      .labelStyle(.titleAndIcon)
      .font(.caption)
      .foregroundStyle(ADEColor.textSecondary)
      .lineLimit(1)
      .truncationMode(.middle)
    }
    .adeKitCard()
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
  }

  @ViewBuilder
  private func metadata(repo: String?) -> some View {
    if let repo {
      Label(repo, systemImage: "folder")
    }
    if let branch = entry.branch, !branch.isEmpty {
      Label(branch, systemImage: "arrow.triangle.branch")
        .font(.caption.monospaced())
    }
    if let lane = entry.ownership.laneName, !lane.isEmpty {
      Label(lane, systemImage: "square.stack.3d.up")
    }
  }
}

struct CursorCloudFilterChipsBar: View {
  @ObservedObject var store: CursorCloudPaneStore

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(CursorCloudStatusPreset.allCases) { preset in
          chip(title: preset.title, selected: store.statusPreset == preset) {
            store.statusPreset = preset
          }
        }
        Divider().frame(height: 14)
        chip(title: "All lanes", selected: store.laneFilterId == nil) {
          store.laneFilterId = nil
        }
        ForEach(store.laneOptions, id: \.id) { lane in
          chip(title: lane.name, selected: store.laneFilterId == lane.id) {
            store.laneFilterId = lane.id
          }
        }
        Divider().frame(height: 14)
        chip(title: store.showArchived ? "Archived ✓" : "Archived", selected: store.showArchived) {
          store.showArchived.toggle()
        }
      }
      .padding(.horizontal, 16)
      .padding(.vertical, 7)
    }
    .background(ADEColor.pageBackground.opacity(0.92))
  }

  private func chip(title: String, selected: Bool, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(title)
        .font(.caption.weight(selected ? .semibold : .regular))
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(
          Capsule().fill(selected ? CursorCloudBrand.primary.opacity(0.18) : ADEKit.track)
        )
        .overlay(
          Capsule().strokeBorder(selected ? CursorCloudBrand.primary.opacity(0.65) : Color.clear, lineWidth: 1)
        )
        .foregroundStyle(selected ? ADEColor.textPrimary : ADEColor.textSecondary)
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }
}
