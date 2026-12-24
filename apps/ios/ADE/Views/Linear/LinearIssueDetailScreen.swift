import SwiftUI

/// Issue detail: description, labels, properties, sub-issues, comments, and the
/// primary "Launch" action. Comments load on appear; an issue opened before
/// shows the ones it had meanwhile.
struct LinearIssueDetailScreen: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.openURL) private var openURL
  @Environment(\.linearIssueSelection) private var linearSelection

  private var inLinearWindow: Bool { linearSelection.select != nil }

  let issue: NormalizedLinearIssue
  let hasLane: Bool

  @State private var comments: [LinearIssueComment]
  @State private var commentsPhase: LinearPaneStore.Phase
  @State private var commentsAttempt = 0

  init(issue: NormalizedLinearIssue, hasLane: Bool) {
    self.issue = issue
    self.hasLane = hasLane
    let known = LinearPaneMemory.shared(scope: SyncMenuSafePublisher.shared.service.linearMemoryScope).comments(issueId: issue.id)
    _comments = State(initialValue: known ?? [])
    _commentsPhase = State(initialValue: known == nil ? .idle : .loaded)
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        header
        if let description = issue.description, !description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          Text(markdownAttributedString(description))
            .font(.body)
            .lineSpacing(4)
            .tint(ADEColor.accentText)
            .foregroundStyle(ADEColor.textPrimary)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        propertiesCard
        pullRequests
        subIssues
        activity
      }
      .padding(16)
      .padding(.bottom, 32)
      .frame(maxWidth: 800)
      .frame(maxWidth: .infinity)
    }
    .scrollContentBackground(.hidden)
    .adeAtmosphericBackground(.subtle)
    .navigationTitle(issue.identifier)
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        if let url = issue.url.flatMap(URL.init(string:)) {
          Button {
            openURL(url)
          } label: {
            Image(systemName: "arrow.up.forward.square")
              .foregroundStyle(ADEColor.textSecondary)
          }
          .accessibilityLabel("Open in Linear")
        }
      }
      // The Duo's Linear window: the launch actions are toolbar items, so
      // held landscape they sit in the edge bar instead of a bar over the text.
      if inLinearWindow {
        DuoLinearLaunchToolbar(issue: issue)
      }
    }
    .safeAreaInset(edge: .bottom) {
      if !inLinearWindow { launchBar }
    }
    .task(id: "\(issue.id)-\(commentsAttempt)") { await loadComments() }
  }

  // MARK: Header

  private var header: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 8) {
        Text(issue.identifier)
          .font(.subheadline.monospaced().weight(.semibold))
          .foregroundStyle(ADEColor.textSecondary)
        Spacer(minLength: 0)
        if hasLane {
          Label("Has lane", systemImage: "square.stack.3d.up.fill")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.accentText)
        }
      }
      issueTitleText(issue.title)
        .font(.title2.weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityAddTraits(.isHeader)
      LinearIssueBadges(issue: issue)
      labels
    }
    .adeKitCard(padding: 18)
  }

  // MARK: Labels

  @ViewBuilder
  private var labels: some View {
    if let labels = issue.labels, !labels.isEmpty {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 6) {
          ForEach(labels, id: \.self) { label in
            HStack(spacing: 5) {
              Circle()
                .fill(linearHexColor(issue.labelColors?.first { $0.name == label }?.color) ?? ADEColor.textMuted)
                .frame(width: 7, height: 7)
              Text(label)
                .font(.caption2.weight(.medium))
                .foregroundStyle(ADEColor.textSecondary)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(ADEKit.track, in: Capsule())
            .overlay(Capsule().stroke(ADEKit.edge, lineWidth: 0.5))
            .accessibilityElement(children: .combine)
            .accessibilityLabel("Label \(label)")
          }
        }
      }
    }
  }

  // MARK: Properties

  private var propertiesCard: some View {
    VStack(spacing: 0) {
      LinearPropertyRow(label: "Assignee", value: issue.assigneeName ?? "Unassigned")
      if let delegate = issue.delegateName, !delegate.isEmpty {
        LinearPropertyRow(label: "Agent", value: delegate)
      }
      if let project = issue.projectName {
        LinearPropertyRow(label: "Project", value: project)
      }
      if let milestone = issue.projectMilestoneName, !milestone.isEmpty {
        LinearPropertyRow(label: "Milestone", value: milestone)
      }
      if let cycle = issue.cycleName, !cycle.isEmpty {
        LinearPropertyRow(label: "Cycle", value: cycle)
      }
      if let team = issue.teamName ?? issue.teamKey {
        LinearPropertyRow(label: "Team", value: team)
      }
      if let due = linearFormatDate(issue.dueDate) {
        LinearPropertyRow(label: "Due", value: due)
      }
      LinearPropertyRow(
        label: "Branch",
        value: linearIssueBranchName(for: issue),
        monospaced: true
      )
      if issue.hasOpenBlockers == true {
        LinearPropertyRow(label: "Blocked", value: "Has open blockers", tint: ADEColor.warningText)
      }
    }
    .adeKitCard(padding: 16)
  }

  // MARK: Pull requests

  @ViewBuilder
  private var pullRequests: some View {
    let prs = LinearPrChip.visible(issue.pullRequests)
    if !prs.isEmpty {
      VStack(alignment: .leading, spacing: 8) {
        Text(prs.count == 1 ? "Pull request" : "Pull requests")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .accessibilityAddTraits(.isHeader)
        ForEach(Array(prs.enumerated()), id: \.offset) { _, pr in
          if let url = pr.url.flatMap(URL.init(string:)) {
            Button {
              openURL(url)
            } label: {
              LinearPullRequestRow(pr: pr)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens the pull request")
          }
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .adeKitCard(padding: 16)
    }
  }

  /// Sub-issue progress from the parent's own copy of its sub-issues.
  private var subIssueProgress: LinearSubIssueProgress? {
    let children = issue.childIssues ?? []
    guard !children.isEmpty else { return nil }
    let done = children.filter { linearIsClosedState($0.stateType) }.count
    return LinearSubIssueProgress(done: done, total: children.count, capped: children.count >= 25)
  }

  // MARK: Relations

  private var relationGroups: [(title: String, issues: [NormalizedLinearIssueChild])] {
    [
      ("Parent", issue.parentIssue.map { [$0] } ?? []),
      ("Blocked by", issue.blockedByIssues ?? []),
      ("Blocks", issue.blockingIssues ?? []),
      ("Related", issue.relatedIssues ?? []),
      ("Sub-issues", issue.childIssues ?? []),
    ].filter { !$0.issues.isEmpty }
  }

  @ViewBuilder
  private var subIssues: some View {
    let groups = relationGroups
    if !groups.isEmpty {
      VStack(alignment: .leading, spacing: 12) {
        ForEach(groups, id: \.title) { group in
          VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
              Text(group.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(ADEColor.textPrimary)
                .accessibilityAddTraits(.isHeader)
              if group.title == "Sub-issues", let progress = subIssueProgress {
                LinearProgressRing(progress: progress)
              }
            }
            ForEach(group.issues) { related in
              HStack(spacing: 8) {
                LinearStateIcon(stateType: related.stateType, size: 13)
                Text(related.identifier)
                  .font(.caption.weight(.semibold))
                  .foregroundStyle(ADEColor.textMuted)
                issueTitleText(related.title)
                  .font(.footnote)
                  .foregroundStyle(ADEColor.textPrimary)
                  .lineLimit(2)
                Spacer()
              }
            }
          }
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .adeKitCard(padding: 16)
    }
  }

  // MARK: Activity / comments

  @ViewBuilder
  private var activity: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text("Comments")
        .font(.headline)
        .foregroundStyle(ADEColor.textPrimary)
        .accessibilityAddTraits(.isHeader)
      switch commentsPhase {
      case .idle, .loading:
        ADELoadingStateView(title: "Loading comments")
      case .failed:
        ADEEmptyStateView(
          symbol: "exclamationmark.bubble", title: "Couldn’t load comments",
          message: "Check the connection to your machine and try again.", tint: ADEColor.warning
        ) {
          Button("Retry") { commentsAttempt += 1 }
            .buttonStyle(ADEKitButtonStyle())
        }
      case .loaded:
        if comments.isEmpty {
          Text("No comments yet.")
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
        } else {
          ForEach(comments) { comment in
            LinearCommentRow(comment: comment)
          }
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  // MARK: Launch bar

  private var launchBar: some View {
    HStack(spacing: 10) {
      // "New lane" — creates a lane attached to the issue, no agent.
      NavigationLink(value: LinearRoute.launch(issue: issue, laneOnly: true)) {
        launchActionLabel(title: "New lane", systemImage: "link", filled: false)
      }
      .buttonStyle(.plain)
      // "Launch agent" — opens the chat/CLI launch config in a new attached lane.
      NavigationLink(value: LinearRoute.launch(issue: issue, laneOnly: false)) {
        launchActionLabel(title: "Launch agent", systemImage: "play.fill", filled: true)
      }
      .buttonStyle(.plain)
    }
    .padding(.horizontal, 16)
    .frame(maxWidth: 800)
    .frame(maxWidth: .infinity)
    .padding(.top, 10)
    .padding(.bottom, 8)
    .background(.ultraThinMaterial)
  }

  private func launchActionLabel(title: String, systemImage: String, filled: Bool) -> some View {
    HStack(spacing: 6) {
      Image(systemName: systemImage).font(.system(size: 12, weight: .semibold))
      Text(title).font(.subheadline.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.7)
    }
    .frame(maxWidth: .infinity)
    .padding(.vertical, 13)
    .background(
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .fill(filled ? LinearBrand.primaryDeep : Color.clear)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .stroke(filled ? Color.clear : LinearBrand.border, lineWidth: 1)
    )
    .foregroundStyle(filled ? .white : ADEColor.textPrimary)
  }

  private func loadComments() async {
    let shown = commentsPhase == .loaded
    if !shown { commentsPhase = .loading }
    let scope = syncService.linearMemoryScope
    do {
      let result = try await syncService.fetchLinearIssueComments(issueId: issue.id)
      if syncService.linearMemoryScope == scope {
        LinearPaneMemory.shared(scope: scope).remember(comments: result, issueId: issue.id)
      }
      guard !Task.isCancelled else { return }
      if comments != result { comments = result }
      commentsPhase = .loaded
    } catch {
      guard !Task.isCancelled, !shown else { return }
      commentsPhase = .failed
    }
  }
}

// MARK: - Supporting rows

struct LinearIssueBadges: View {
  let issue: NormalizedLinearIssue
  var fields = LinearIssueDisplayFields()
  var showsStateIcon = true

  var body: some View {
    let priority = fields.priority == false ? nil : (issue.priorityLabel ?? linearPriorityLabel(issue.priority))
    if fields.status != false || priority != nil {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 6) { badges(priority: priority) }
        VStack(alignment: .leading, spacing: 6) { badges(priority: priority) }
      }
    }
  }

  @ViewBuilder
  private func badges(priority: String?) -> some View {
    if fields.status != false {
      LinearStatusChip(stateType: issue.stateType, stateName: issue.stateName, showsIcon: showsStateIcon)
    }
    if let priority {
      LinearPriorityChip(priority: issue.priority, label: priority)
    }
  }
}

struct LinearStatusChip: View {
  let stateType: String?
  let stateName: String?
  var showsIcon = true

  private var ink: Color {
    switch linearNormalizedStateType(stateType) {
    case "completed": return ADEColor.successText
    case "started": return ADEColor.workingText
    case "triage": return ADEColor.warningText
    default: return ADEColor.textSecondary
    }
  }

  var body: some View {
    HStack(spacing: 5) {
      if showsIcon { LinearStateIcon(stateType: stateType, size: 13) }
      Text(stateName ?? stateType?.capitalized ?? "\u{2014}")
    }
    .linearBadge(ink)
  }
}

struct LinearPriorityChip: View {
  let priority: Int?
  let label: String

  private var ink: Color {
    switch priority {
    case 1: return ADEColor.dangerText
    case 2: return ADEColor.warningText
    default: return ADEColor.textSecondary
    }
  }

  var body: some View {
    HStack(spacing: 4) {
      LinearPriorityIcon(priority: priority, size: 13)
      Text(label)
    }
    .linearBadge(ink)
  }
}

private extension View {
  func linearBadge(_ ink: Color) -> some View {
    font(.caption.weight(.semibold))
      .foregroundStyle(ink)
      .padding(.horizontal, 8)
      .padding(.vertical, 4)
      .background(ink.opacity(0.06), in: Capsule())
      .background(ADEColor.recessedBackground, in: Capsule())
  }
}

/// A linked pull request on the issue detail: state glyph, number and title,
/// then repository and branch.
struct LinearPullRequestRow: View {
  let pr: LinearIssuePullRequest

  var body: some View {
    let state = linearPrState(pr)
    let tint = (state == "draft" || state == "unknown") ? ADEColor.textSecondary : prStateColor(state)
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: prStateSymbol(state))
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(tint)
        .frame(width: 18)
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          if let number = pr.number {
            Text(verbatim: "#\(number)")
              .font(.caption.weight(.semibold).monospacedDigit())
              .foregroundStyle(ADEColor.textSecondary)
          }
          Text(pr.title?.isEmpty == false ? pr.title! : "Pull request")
            .font(.caption)
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(2)
        }
        let detail = [pr.repo, pr.branch].compactMap { $0 }.filter { !$0.isEmpty }
        if !detail.isEmpty {
          Text(detail.joined(separator: " \u{00B7} "))
            .font(.caption2.monospaced())
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
            .truncationMode(.middle)
        }
      }
      Spacer(minLength: 6)
      if state != "unknown" {
        Text(state.capitalized)
          .font(.caption2.weight(.semibold))
          .foregroundStyle(tint)
      }
    }
    .padding(.vertical, 4)
    .contentShape(Rectangle())
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(linearPrAccessibilityLabel([pr]) + (pr.title.map { ", \($0)" } ?? ""))
  }
}

struct LinearPropertyRow: View {
  let label: String
  let value: String
  var monospaced = false
  var tint: Color = ADEColor.textPrimary
  @Environment(\.dynamicTypeSize) private var typeSize

  var body: some View {
    let stacked = typeSize.isAccessibilitySize
    let layout = stacked
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
      : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 12))
    layout {
      Text(label)
        .font(.footnote.weight(.medium))
        .foregroundStyle(ADEColor.textSecondary)
        .frame(width: stacked ? nil : 84, alignment: .leading)
      Text(value)
        .font(monospaced ? .footnote.monospaced() : .subheadline)
        .foregroundStyle(tint)
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
    }
    .padding(.vertical, 7)
    .overlay(alignment: .bottom) {
      Divider().overlay(ADEKit.edge.opacity(0.5))
    }
  }
}

struct LinearCommentRow: View {
  let comment: LinearIssueComment

  var body: some View {
    VStack(alignment: .leading, spacing: 9) {
      HStack(spacing: 8) {
        Text(comment.userDisplayName ?? comment.userName ?? "Someone")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Spacer(minLength: 0)
        if let date = linearFormatDate(comment.createdAt) {
          Text(date).font(.caption).foregroundStyle(ADEColor.textSecondary)
        }
      }
      Text(markdownAttributedString(comment.body))
        .font(.subheadline)
        .lineSpacing(3)
        .textSelection(.enabled)
        .tint(ADEColor.accentText)
        .foregroundStyle(ADEColor.textPrimary)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    .adeKitCard()
  }
}

// MARK: - Date helper

private enum LinearIssueDates {
  static let fractional = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
  static let standard = Date.ISO8601FormatStyle()
  static let display = Date.FormatStyle(date: .abbreviated, time: .omitted)
}

/// An ISO 8601 timestamp from Linear or GitHub, with or without fractions.
func issueISODate(_ raw: String?) -> Date? {
  guard let raw, !raw.isEmpty else { return nil }
  return (try? LinearIssueDates.fractional.parse(raw)) ?? (try? LinearIssueDates.standard.parse(raw))
}

func linearFormatDate(_ raw: String?) -> String? {
  issueISODate(raw).map { $0.formatted(LinearIssueDates.display) }
}
