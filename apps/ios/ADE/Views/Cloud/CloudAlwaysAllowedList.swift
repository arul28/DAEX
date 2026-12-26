import SwiftUI

// MARK: - Always allowed

/// What the person let agents start without asking, each with Remove. The
/// DAEX Cloud page lists them in place, and an approval card's "Always
/// allowed" opens the same rows in a small sheet over the chat.
struct CloudAlwaysAllowedRows: View {
  @ObservedObject var store: CloudPaneStore
  /// The list's place on the DAEX Cloud page.
  static let anchor = "cloud-always-allowed"

  /// The page folds a long list behind "Show all"; the sheet shows every row.
  var folds = false

  @State private var showsAll = false
  private static let foldedCount = 4

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if let rules = store.alwaysAllow {
        let shown = folds && !showsAll ? Array(rules.prefix(Self.foldedCount)) : rules
        if rules.isEmpty {
          note("Nothing yet. Agents ask you before each new cloud computer.")
        }
        ForEach(Array(shown.enumerated()), id: \.element.id) { index, rule in
          if index > 0 { ADESettingsHairline() }
          row(rule)
        }
        if shown.count < rules.count {
          ADESettingsHairline()
          textButton("Show all \(rules.count)", color: ADEColor.accentText) { showsAll = true }
        } else if rules.count > 1 {
          ADESettingsHairline()
          textButton("Remove all", color: ADEColor.danger) { Task { await store.clearAlwaysAllow() } }
            .disabled(!store.canWriteAlwaysAllow)
        }
      } else if let error = store.alwaysAllowError {
        note(error)
      } else {
        CloudReadingRow(title: "Reading your list…")
      }
      if let error = store.alwaysAllowActionError {
        note("That didn't save. \(error)", color: ADEColor.danger)
      }
    }
  }

  private func row(_ rule: CloudAgentAlwaysAllowRule) -> some View {
    ADESettingsRow(title: rule.displayTitle, hint: rule.startsLine, symbol: rule.symbolName) {
      Button("Remove") {
        ADEHaptics.light()
        Task { await store.removeAlwaysAllow(id: rule.id) }
      }
      .font(.system(size: 14, weight: .medium))
      .foregroundStyle(ADEColor.danger)
      .buttonStyle(.plain)
      .frame(minHeight: 44)
      .contentShape(Rectangle())
      .disabled(!store.canWriteAlwaysAllow)
      .accessibilityLabel("Remove \(rule.displayTitle), \(rule.startsLine)")
    }
  }

  private func note(_ text: String, color: Color = ADEColor.textSecondary) -> some View {
    Text(text)
      .font(.system(size: 13.5))
      .foregroundStyle(color)
      .fixedSize(horizontal: false, vertical: true)
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 12)
  }

  private func textButton(_ title: String, color: Color, action: @escaping () -> Void) -> some View {
    Button {
      ADEHaptics.light()
      action()
    } label: {
      Text(title)
        .font(.system(size: 14, weight: .medium))
        .foregroundStyle(color)
        .frame(maxWidth: .infinity, minHeight: 44)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}

/// The same rows over the chat, as tall as they need: opened from the "Always
/// allowed" link on a cloud approval card, and closed back to that card.
struct CloudAlwaysAllowedSheet: View {
  @StateObject private var store: CloudPaneStore
  @Environment(\.dismiss) private var dismiss
  @State private var headHeight: CGFloat = 76
  @State private var rowsHeight: CGFloat = 120

  init(syncService: SyncService) {
    _store = StateObject(wrappedValue: CloudPaneStore(syncService: syncService))
  }

  #if DEBUG
  init(store: CloudPaneStore) {
    _store = StateObject(wrappedValue: store)
  }
  #endif

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .top, spacing: 12) {
        VStack(alignment: .leading, spacing: 3) {
          Text("Always allowed")
            .font(.headline)
            .foregroundStyle(ADEColor.textPrimary)
            .accessibilityAddTraits(.isHeader)
          Text("These start on \(Brand.cloudName) without asking you.")
            .font(.system(size: 13.5))
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 0)
        ADESheetCloseButton { dismiss() }
      }
      .padding(EdgeInsets(top: 22, leading: 20, bottom: 14, trailing: 16))
      .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { headHeight = $0 }

      ScrollView {
        CloudAlwaysAllowedRows(store: store)
          .adeKitCard(padding: nil)
          .padding(.horizontal, 16)
          .padding(.bottom, 16)
          .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { rowsHeight = $0 }
      }
      .scrollIndicators(.hidden)
      .scrollBounceBehavior(.basedOnSize)
    }
    .presentationDetents([.height(min(headHeight + rowsHeight + 12, 520)), .large])
    .presentationDragIndicator(.visible)
    .task { await store.load() }
  }
}
