import SwiftUI

// MARK: - Inline suggestion strip

/// Compact suggestion strip pinned directly above the composer text field. Rows
/// are filtered by the live query; tapping one splices a styled chip into the
/// draft. Visibility follows the controller's trigger state, not focus.
struct WorkComposerSuggestionStrip: View {
  @ObservedObject var controller: WorkComposerSuggestionController
  @Environment(\.verticalSizeClass) private var verticalSizeClass
  @SavedSetting(StreamerMode.key) private var streamerMode = false

  /// Rows grouped by section, in the order the controller produced them. The
  /// `@` menu has several groups; `/` and `#` have one.
  private var groups: [(section: WorkComposerSuggestionSection, rows: [WorkComposerSuggestion])] {
    var out: [(section: WorkComposerSuggestionSection, rows: [WorkComposerSuggestion])] = []
    for suggestion in controller.suggestions {
      if let last = out.last, last.section == suggestion.section {
        out[out.count - 1].rows.append(suggestion)
      } else {
        out.append((suggestion.section, [suggestion]))
      }
    }
    return out
  }

  var body: some View {
    // Always keep a mounted backing view in the hierarchy so `.sheet` presents
    // reliably when tapping an inline model chip while the strip is closed.
    ZStack(alignment: .bottom) {
      Color.clear
        .frame(height: 0)
        .allowsHitTesting(false)
      if controller.isVisible {
        VStack(alignment: .leading, spacing: 0) {
          if let notice = controller.modelNotice {
            HStack(spacing: 8) {
              Text(notice)
                .font(.footnote)
                .foregroundStyle(ADEColor.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
              Spacer(minLength: 0)
              Button("Retry", action: controller.retryModels)
                .font(.footnote.weight(.semibold))
                .buttonStyle(.borderless)
                .accessibilityLabel("Retry loading models")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
          }
          if controller.suggestions.isEmpty && controller.isLoading {
            header(
              title: fallbackTitle,
              symbol: fallbackSymbol,
              accent: ADEColor.textMuted,
              showsProgress: true,
              badge: controller.activeMatch?.modelsOnly == true ? "@@" : nil
            )
            loadingRow
          } else if controller.suggestions.isEmpty && controller.activeMatch?.modelsOnly == true && controller.modelNotice == nil {
            header(
              title: WorkComposerSuggestionSection.models.title,
              symbol: WorkComposerSuggestionSection.models.symbolName,
              accent: ADEColor.purpleAccent,
              showsProgress: false,
              badge: "@@"
            )
            HStack(spacing: 8) {
              Text("No matching models")
                .font(.footnote)
                .foregroundStyle(ADEColor.textSecondary)
              Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
          } else if !controller.suggestions.isEmpty {
            ScrollViewReader { proxy in
              ScrollView {
                LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
                  ForEach(Array(groups.enumerated()), id: \.element.section) { index, group in
                    Section {
                      ForEach(group.rows) { suggestion in
                        Button {
                          controller.commit(suggestion)
                        } label: {
                          if suggestion.modelId != nil {
                            modelRow(suggestion)
                          } else {
                            row(suggestion)
                          }
                        }
                        .buttonStyle(.plain)
                        .disabled(suggestion.modelBlocked)
                        .background(controller.highlightedId == suggestion.id ? ADEColor.accent.opacity(0.14) : Color.clear)
                        .accessibilityAddTraits(controller.highlightedId == suggestion.id ? .isSelected : [])
                        .id(suggestion.id)
                      }
                      if let hidden = controller.hiddenAtCounts[group.section], hidden > 0 {
                        moreRow(section: group.section, count: hidden)
                      }
                    } header: {
                      header(
                        title: group.section.title,
                        symbol: group.section.symbolName,
                        accent: accent(for: group.section),
                        showsProgress: index == 0 && controller.isLoading,
                        badge: (group.section == .models && controller.activeMatch?.modelsOnly == true) ? "@@" : nil
                      )
                    }
                  }
                }
              }
              .onChange(of: controller.highlightedId) { _, id in
                if let id { proxy.scrollTo(id, anchor: .center) }
              }
            }
            .scrollDismissesKeyboard(.never)
            .scrollBounceBehavior(.basedOnSize)
            .scrollIndicators(.visible)
            .defaultScrollAnchor(.top)
            .id("\(controller.activeMatch?.modelsOnly == true ? "@@" : "@"):\(controller.activeMatch?.query ?? "")")
            // Reserve room for the floating title, draft, controls and keyboard.
            .frame(maxHeight: verticalSizeClass == .compact ? 124 : 176)
          }
          if showsBrowseModelsRow {
            Divider().overlay(ADEColor.glassBorder)
            browseModelsRow
          }
        }
        .background(
          RoundedRectangle(cornerRadius: 16, style: .continuous)
            .fill(ADEColor.surfaceBackground)
        )
        .overlay(
          RoundedRectangle(cornerRadius: 16, style: .continuous)
            .stroke(ADEColor.glassBorder, lineWidth: 0.75)
        )
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .transition(.opacity)
        .accessibilityIdentifier("Work.Chat.Composer.SuggestionStrip")
      } else if let chip = controller.editingModelChip, let segment = controller.editingSegment {
        WorkModelChipEditorBar(controller: controller, chip: chip, segment: segment)
          .transition(.opacity.combined(with: .move(edge: .bottom)))
      }
    }
    .sheet(isPresented: Binding(
      get: { controller.presentedChipForSheet != nil },
      set: { if !$0 { controller.presentedChipForSheet = nil } }
    )) {
      if let chip = controller.presentedChipForSheet {
        WorkModelChipEditorSheet(controller: controller, chip: chip)
      }
    }
  }

  private var showsBrowseModelsRow: Bool {
    guard let match = controller.activeMatch, match.kind == .at, controller.onBrowseModels != nil else {
      return false
    }
    if match.modelsOnly { return true }
    let filter = WorkComposerSuggestionSection.parseAtQuery(match.query).filter
    return filter == nil || filter == .models
  }

  private var browseModelsRow: some View {
    Button {
      controller.browseModelsForTagging()
    } label: {
      HStack(spacing: 8) {
        Image(systemName: "square.grid.2x2")
          .font(.caption.weight(.semibold))
          .foregroundStyle(ADEColor.purpleAccent)
          .accessibilityHidden(true)
        Text("Browse models…")
          .font(.footnote.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Spacer(minLength: 4)
        Image(systemName: "chevron.right")
          .font(.caption2.weight(.semibold))
          .foregroundStyle(ADEColor.textMuted)
          .accessibilityHidden(true)
      }
      .padding(.horizontal, 12)
      .frame(minHeight: 40)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Browse models to tag")
    .accessibilityIdentifier("Work.Chat.Composer.BrowseModels")
  }

  private var fallbackSymbol: String {
    switch controller.activeMatch?.kind {
    case .at:
      return controller.activeMatch?.modelsOnly == true
        ? WorkComposerSuggestionSection.models.symbolName
        : "at"
    case .hash: return WorkComposerSuggestionSection.pullRequests.symbolName
    default: return WorkComposerSuggestionSection.commands.symbolName
    }
  }

  private var fallbackTitle: String {
    switch controller.activeMatch?.kind {
    case .at:
      return controller.activeMatch?.modelsOnly == true
        ? WorkComposerSuggestionSection.models.title
        : "Mentions"
    case .hash: return WorkComposerSuggestionSection.pullRequests.title
    default: return WorkComposerSuggestionSection.commands.title
    }
  }

  /// One colour per `@` group, the desktop menu's `SECTION_ACCENT`. The `/`
  /// and `#` menus keep the chat's provider accent.
  private func accent(for section: WorkComposerSuggestionSection) -> Color {
    guard controller.activeMatch?.kind == .at else {
      return ADEColor.providerChatAccent(for: controller.provider)
    }
    switch section {
    case .models, .commands: return ADEColor.purpleAccent
    case .chats: return Color(uiColor: .systemBlue)
    case .lanes: return ADEColor.success
    case .files: return ADEColor.warning
    case .terminals: return Color(uiColor: .systemCyan)
    case .pullRequests: return Color(uiColor: .systemIndigo)
    case .machines: return ADEColor.textSecondary
    case .mcpServers: return Color(uiColor: .systemTeal)
    case .bots: return Color(uiColor: .systemOrange)
    }
  }

  private func header(title: String, symbol: String, accent: Color, showsProgress: Bool, badge: String? = nil) -> some View {
    HStack(spacing: 6) {
      Group {
        if symbol == BotsIconArt.symbolToken {
          BotsGlyph(size: 12)
        } else {
          Image(systemName: symbol)
        }
      }
        .font(.caption2.weight(.semibold))
        .foregroundStyle(accent)
      Text(title)
        .font(.caption.weight(.semibold))
        .foregroundStyle(ADEColor.textSecondary)
      if let badge, !badge.isEmpty {
        Text(badge)
          .font(.caption2.weight(.bold).monospaced())
          .foregroundStyle(accent)
          .padding(.horizontal, 5)
          .padding(.vertical, 1)
          .background(accent.opacity(0.14), in: Capsule(style: .continuous))
      }
      Spacer(minLength: 0)
      if showsProgress {
        ProgressView().controlSize(.mini)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 6)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(ADEColor.raisedBackground)
    .accessibilityAddTraits(.isHeader)
  }

  private var loadingRow: some View {
    HStack(spacing: 8) {
      ProgressView().controlSize(.mini)
      Text(loadingCopy)
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 12)
    .padding(.bottom, 10)
  }

  private var loadingCopy: String {
    switch controller.activeMatch?.kind {
    case .hash: return "Searching pull requests…"
    case .at: return controller.activeMatch?.modelsOnly == true ? "Loading models…" : "Searching…"
    default: return "Loading commands…"
    }
  }

  /// A clean, deduplicated model row: Maker logo + Model name + compact
  /// non-repeating source/account handle (respecting StreamerMode) + availability
  /// badge (`API`, `on <Machine>`, `Sign in`) or thinking effort pill.
  private func modelRow(_ suggestion: WorkComposerSuggestion) -> some View {
    let entry = suggestion.modelId.flatMap { controller.modelDirectory.entry(for: $0) }
    let compactSubtitle = entry?.compactRowSubtitle(masked: streamerMode)
    let availability = entry?.availability ?? .ready
    return HStack(spacing: 10) {
      WorkProviderLogo(provider: entry?.brandKey, fallbackSymbol: "cpu", tint: ADEColor.purpleAccent, size: 28)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text(suggestion.title)
          .font(.footnote.weight(.semibold))
          .foregroundStyle(suggestion.modelBlocked ? ADEColor.textSecondary : ADEColor.textPrimary)
          .lineLimit(1)
          .truncationMode(.middle)
        if let compactSubtitle, !compactSubtitle.isEmpty {
          Text(compactSubtitle)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
            .truncationMode(.middle)
        }
      }
      Spacer(minLength: 4)
      if suggestion.modelBlocked {
        Image(systemName: "lock")
          .font(.caption)
          .foregroundStyle(ADEColor.textMuted)
          .accessibilityHidden(true)
      } else if let badge = availability.badgeLabel {
        let tint = badgeTint(for: availability)
        Text(badge)
          .font(.caption2.weight(.semibold))
          .foregroundStyle(tint)
          .lineLimit(1)
          .padding(.horizontal, 7)
          .padding(.vertical, 3)
          .background(tint.opacity(0.14), in: Capsule(style: .continuous))
          .accessibilityHidden(true)
      } else if let effort = suggestion.modelEffort {
        let tint = Color(uiColor: WorkModelChipStyle.effortTint(effort, tiers: entry?.reasoningTiers ?? []))
        Text(WorkModelMentionDetector.effortLabel(effort))
          .font(.caption2.weight(.semibold))
          .foregroundStyle(tint)
          .padding(.horizontal, 7)
          .padding(.vertical, 3)
          .background(tint.opacity(0.14), in: Capsule(style: .continuous))
          .accessibilityHidden(true)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 6)
    .frame(minHeight: 48)
    .contentShape(Rectangle())
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(rowAccessibilityLabel(suggestion))
  }

  private func badgeTint(for availability: WorkModelMentionDirectory.Availability) -> Color {
    switch availability {
    case .apiKey: return Color(uiColor: .systemBlue)
    case .otherMachine(let machines):
      return machines.contains(where: \.online) ? Color(uiColor: .systemBlue) : ADEColor.textSecondary
    case .notSignedIn: return ADEColor.warningText
    case .needsHostUpdate, .ready: return ADEColor.textSecondary
    }
  }

  private func row(_ suggestion: WorkComposerSuggestion) -> some View {
    let tint = accent(for: suggestion.section)
    return HStack(spacing: 10) {
      Group {
        if suggestion.symbolName == BotsIconArt.symbolToken {
          BotsGlyph(size: 18)
        } else {
          Image(systemName: suggestion.symbolName)
        }
      }
        .font(.footnote.weight(.semibold))
        .foregroundStyle(tint)
        .frame(width: 28, height: 28)
        .background(tint.opacity(0.14), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        // Decorative: the title and subtitle already say what the row is, and
        // VoiceOver reading "arrow triangle pull" before every PR is noise.
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 1) {
        Text(suggestion.title)
          .font(suggestion.kind == .slash
            ? .footnote.weight(.semibold).monospaced()
            : .subheadline.weight(.medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
          .truncationMode(suggestion.section == .files ? .middle : .tail)
        if let subtitle = suggestion.subtitle, !subtitle.isEmpty {
          Text(subtitle)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
            .truncationMode(.middle)
        }
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 6)
    // A row with no subtitle (a slash command, a root-level file) is otherwise
    // barely 33pt tall. The tap target is the whole row, so it holds the 44pt
    // floor rather than the text's intrinsic height.
    .frame(minHeight: 44)
    .contentShape(Rectangle())
    .accessibilityLabel(rowAccessibilityLabel(suggestion))
  }

  /// The desktop's `+ N more` row: opens the rest of one section in place.
  private func moreRow(section: WorkComposerSuggestionSection, count: Int) -> some View {
    Button {
      withAnimation(.snappy(duration: 0.2)) {
        controller.expandAtSection(section)
      }
    } label: {
      HStack(spacing: 6) {
        Image(systemName: "chevron.down")
          .font(.caption2.weight(.bold))
        Text("Show \(count) more")
          .font(.caption.weight(.semibold))
        Spacer(minLength: 0)
      }
      .foregroundStyle(accent(for: section))
      .padding(.leading, 50)
      .padding(.trailing, 12)
      .frame(minHeight: 34)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Show \(count) more \(section.title.lowercased())")
    .accessibilityIdentifier("Work.Chat.Composer.SuggestionMore.\(section.rawValue)")
  }

  private func rowAccessibilityLabel(_ suggestion: WorkComposerSuggestion) -> String {
    let kind: String
    switch suggestion.section {
    case .models: kind = "Model"
    case .chats: kind = "Chat"
    case .lanes: kind = "Lane"
    case .terminals: kind = "Terminal"
    case .pullRequests: kind = "Pull request"
    case .machines: kind = "Machine"
    case .mcpServers: kind = "MCP server"
    case .bots: kind = Brand.botNoun.capitalized
    case .files: kind = suggestion.isDirectory ? "Folder" : "File"
    case .commands: kind = "Command"
    }
    if let modelId = suggestion.modelId, let entry = controller.modelDirectory.entry(for: modelId) {
      let compact = entry.compactRowSubtitle(masked: streamerMode).map { ", \($0)" } ?? ""
      let badge = entry.availability.badgeLabel.map { ", \($0)" } ?? ""
      let effort = (suggestion.modelBlocked || entry.availability.badgeLabel != nil) ? nil : suggestion.modelEffort
      let thinking = effort.map { ", \(WorkModelMentionDetector.effortLabel($0)) thinking" } ?? ""
      return "\(kind): \(suggestion.title)\(compact)\(badge)\(thinking)"
    }
    let subtitle = suggestion.subtitle.map { ", \($0)" } ?? ""
    let effort = suggestion.modelBlocked ? nil : suggestion.modelEffort
    let thinking = effort.map { ", \(WorkModelMentionDetector.effortLabel($0)) thinking" } ?? ""
    return "\(kind): \(suggestion.title)\(subtitle)\(thinking)"
  }
}
