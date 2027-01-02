import SwiftUI

// The Checks tab on the flat base: one summary line, then FAILING, RUNNING
// and PASSED (folded) sections. A row opens the check's page with its job
// steps and the link to its log on GitHub.

// MARK: - Rules

struct PrChecksSummaryStats: Equatable {
  let fail: Int
  let pending: Int
  let pass: Int
  /// Neutral / skipped: not a pass, since nothing was verified.
  let skipped: Int
  let total: Int
}

func prChecksSummaryStats(checks: [PrCheck], overallChecksStatus: String?) -> PrChecksSummaryStats {
  var fail = 0, pending = 0, pass = 0, skipped = 0
  for check in checks {
    switch prCheckConclusionKind(check) {
    case .success: pass += 1
    case .failure: fail += 1
    case .pending: pending += 1
    case .neutral: skipped += 1
    }
  }
  if !checks.isEmpty {
    // ADE-135: when the host says nothing verified the commit, third-party
    // `success` rows are reported as unverified, never as passes.
    if overallChecksStatus?.lowercased() == "not_run" {
      return .init(fail: fail, pending: pending, pass: 0, skipped: pass + skipped, total: checks.count)
    }
    return .init(fail: fail, pending: pending, pass: pass, skipped: skipped, total: checks.count)
  }
  switch overallChecksStatus?.lowercased() {
  case "failing", "failure", "failed": return .init(fail: 1, pending: 0, pass: 0, skipped: 0, total: 1)
  case "pending", "running", "in_progress": return .init(fail: 0, pending: 1, pass: 0, skipped: 0, total: 1)
  case "passing", "success", "passed": return .init(fail: 0, pending: 0, pass: 1, skipped: 0, total: 1)
  default: return .init(fail: 0, pending: 0, pass: 0, skipped: 0, total: 0)
  }
}

func prChecksEmptyStateCopy(overallChecksStatus: String?, checksReason: String? = nil) -> (title: String, message: String) {
  switch overallChecksStatus?.lowercased() {
  case "not_run":
    return ("No CI ran on this commit", checksReason ?? noCIReasonText)
  case "failing", "failure", "failed":
    return ("Checks failing", "The PR summary reports failing checks, but individual check runs have not synced yet.")
  case "pending", "running", "in_progress":
    return ("Checks pending", "The PR summary reports pending checks, but individual check runs have not synced yet.")
  case "passing", "success", "passed":
    return ("Checks passing", "The PR summary reports passing checks, but individual check runs have not synced yet.")
  default:
    return ("No CI checks", "No check runs were synced for this PR yet.")
  }
}

/// "5 of 6 passed · 1 failing", "2 running · 3 passed", "3 reported · no CI".
func prChecksHeadline(checks: [PrCheck], overallChecksStatus: String?) -> (text: String, failing: Int, running: Int) {
  let stats = prChecksSummaryStats(checks: checks, overallChecksStatus: overallChecksStatus)
  if overallChecksStatus?.lowercased() == "not_run" {
    return ("\(stats.total) reported · no CI ran", stats.fail, stats.pending)
  }
  var parts = ["\(stats.pass) of \(stats.total) passed"]
  if stats.fail > 0 { parts.append("\(stats.fail) failing") }
  if stats.pending > 0 { parts.append("\(stats.pending) running") }
  if stats.skipped > 0 { parts.append("\(stats.skipped) skipped") }
  return (parts.joined(separator: " · "), stats.fail, stats.pending)
}

enum PrCheckConclusionKind {
  case success, failure, pending, neutral
}

func prCheckConclusionKind(_ check: PrCheck) -> PrCheckConclusionKind {
  if check.status != "completed" { return .pending }
  switch check.conclusion {
  case "success": return .success
  case "failure", "timed_out", "cancelled", "action_required", "startup_failure": return .failure
  default: return .neutral
  }
}

private func prCheckGlyph(_ kind: PrCheckConclusionKind) -> (symbol: String, tint: Color) {
  switch kind {
  case .success: return ("checkmark.circle.fill", ADEColor.success)
  case .failure: return ("xmark.circle.fill", ADEColor.danger)
  case .pending: return ("clock.fill", ADEColor.warning)
  case .neutral: return ("minus.circle", ADEColor.textMuted)
  }
}

/// The job of an Actions run that produced `check`, matched by name.
func prActionJob(for check: PrCheck, in runs: [PrActionRun]) -> (run: PrActionRun, job: PrActionJob)? {
  let name = check.name.lowercased()
  for run in runs {
    if let job = run.jobs.first(where: { $0.name.lowercased() == name }) { return (run, job) }
  }
  for run in runs {
    if let job = run.jobs.first(where: { name.hasSuffix($0.name.lowercased()) || $0.name.lowercased().hasSuffix(name) }) {
      return (run, job)
    }
  }
  return nil
}

// MARK: - Tab rows

/// Every check's id in the order the Checks tab lists them.
func prChecksInListOrder(_ checks: [PrCheck]) -> [String] {
  func ids(_ kinds: [PrCheckConclusionKind]) -> [String] {
    checks.filter { kinds.contains(prCheckConclusionKind($0)) }.map(\.id)
  }
  return ids([.failure]) + ids([.pending]) + ids([.success, .neutral])
}

/// The Checks tab's sections, emitted as List sections.
struct PrChecksSections: View {
  let checks: [PrCheck]
  /// Newest first. Joined with Verify's check by the review both name.
  var verifySummaries: [PrVerifyPayload] = []
  var headSha: String? = nil
  let overallChecksStatus: String?
  let checksReason: String?
  let missingRequired: [String]
  let actionRuns: [PrActionRun]
  let deployments: [PrDeployment]
  let canRerun: Bool
  let onRerun: () -> Void
  var isLoading = false
  var unavailableMessage: String? = nil
  var onRetry: (() -> Void)? = nil
  /// The Duo's check list beside the check: a row selects its check instead
  /// of pushing the check page.
  var selection: Binding<String?>? = nil
  @ObservedObject var place: PrChecksPlace
  let onScreen: ListRowsOnScreen

  private var isNotRun: Bool { overallChecksStatus?.lowercased() == "not_run" }

  var body: some View {
    let stats = prChecksSummaryStats(checks: checks, overallChecksStatus: overallChecksStatus)
    let verify = prVerifyCheckSection(checks: checks, summaries: verifySummaries, headSha: headSha)
    let groups: (failing: [PrCheck], running: [PrCheck], finished: [PrCheck]) = {
      var failing: [PrCheck] = []
      var running: [PrCheck] = []
      var finished: [PrCheck] = []
      // Verify's own check has its section above these.
      for check in checks where verify == nil || prVerifyRunId(of: check) != verify?.runId {
        switch prCheckConclusionKind(check) {
        case .failure: failing.append(check)
        case .pending: running.append(check)
        case .success, .neutral: finished.append(check)
        }
      }
      return (failing, running, finished)
    }()
    let failing = groups.failing
    let running = groups.running
    let finished = groups.finished
    let passed = finished.filter { prCheckConclusionKind($0) == .success }.count
    let skipped = finished.count - passed
    let finishedTitle = skipped > 0 ? "Passed · skipped" : "Passed"
    let finishedDetail = skipped > 0 ? "\(passed) · \(skipped)" : "\(passed)"

    Group {
      Section {
        if checks.isEmpty {
          if isLoading {
            HStack(spacing: 8) {
              ProgressView().controlSize(.small)
              Text("Loading checks…").font(.footnote).foregroundStyle(ADEColor.textSecondary)
            }
            .adeFlatRow(separator: .hidden)
          } else if let unavailableMessage {
            ADEFlatInlineNotice(message: unavailableMessage, retry: onRetry)
              .adeFlatRow(separator: .hidden)
          } else {
            let copy = prChecksEmptyStateCopy(overallChecksStatus: overallChecksStatus, checksReason: checksReason)
            PrFlatEmptyRow(title: copy.title, message: copy.message)
              .adeFlatRow(separator: .hidden)
          }
        } else {
          PrChecksSummaryCard(
            stats: stats,
            isNotRun: isNotRun,
            missingRequiredCount: missingRequired.count,
            showsRerun: canRerun && stats.fail > 0,
            onRerun: onRerun
          )
          .adeFlatRow(insets: EdgeInsets(top: 6, leading: 16, bottom: 8, trailing: 16), separator: .hidden)
          if isNotRun {
            ADEFlatInlineNotice(message: checksReason ?? noCIReasonText, tint: ADEColor.textMuted)
              .adeFlatRow(separator: .hidden)
          }
        }
      }

      if let verify {
        Section {
          switch verify {
          case .summary(let summary):
            PrVerifyCardView(payload: summary, at: summary.at, folds: $place.verify)
              .adeFlatRow(insets: EdgeInsets(top: 2, leading: 16, bottom: 10, trailing: 16), separator: .hidden)
          case .check(let check):
            row(check)
          }
        } header: { ADEFlatSectionHeader("Verify") }
      }

      if !failing.isEmpty {
        Section {
          ForEach(failing) { row($0).listPlaceRow($0.id, in: onScreen) }
        } header: { ADEFlatSectionHeader("Failing", detail: "\(failing.count)") }
      }
      if !running.isEmpty {
        Section {
          ForEach(running) { row($0).listPlaceRow($0.id, in: onScreen) }
        } header: { ADEFlatSectionHeader("Running", detail: "\(running.count)") }
      }
      if !finished.isEmpty {
        Section {
          // Rendered as a list row rather than a Section header Button so its
          // 16pt horizontal insets and trailing chevron align pixel-perfectly
          // with every check row above (and never drift under a split edge rail).
          Button {
            withAnimation(.snappy(duration: 0.2)) { place.passedExpanded.toggle() }
          } label: {
            HStack(spacing: 8) {
              Text((isNotRun ? "Reported" : finishedTitle).uppercased())
                .font(.caption2.weight(.semibold))
                .tracking(0.6)
                .foregroundStyle(ADEColor.textMuted)
              Text(isNotRun ? "\(finished.count)" : finishedDetail)
                .font(.adeMono(10.5, weight: .medium))
                .foregroundStyle(ADEColor.textSecondary)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(ADEColor.textPrimary.opacity(0.06), in: Capsule())
              Spacer(minLength: 8)
              Image(systemName: "chevron.right")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(ADEColor.textMuted)
                .rotationEffect(.degrees(place.passedExpanded ? 90 : 0))
            }
            .frame(minHeight: 28)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityValue(place.passedExpanded ? "Expanded" : "Collapsed")
          .adeFlatRow(
            insets: EdgeInsets(top: 10, leading: 16, bottom: 6, trailing: 16),
            separator: place.passedExpanded ? .automatic : .hidden
          )
          if place.passedExpanded {
            ForEach(finished) { row($0).listPlaceRow($0.id, in: onScreen) }
          }
        }
      }
      if !missingRequired.isEmpty {
        Section {
          ForEach(missingRequired, id: \.self) { context in
            HStack(spacing: 10) {
              Circle()
                .strokeBorder(ADEColor.textMuted, style: StrokeStyle(lineWidth: 1.3, dash: [2.2, 2.6]))
                .frame(width: 13, height: 13)
              Text(context).font(.subheadline).foregroundStyle(ADEColor.textPrimary).lineLimit(1)
              Spacer(minLength: 8)
              Text("never reported").font(.caption).foregroundStyle(ADEColor.textMuted)
            }
            .adeFlatRow()
          }
        } header: { ADEFlatSectionHeader("Required, missing", detail: "\(missingRequired.count)") }
      }
      if !deployments.isEmpty {
        Section {
          ForEach(deployments) { deployment in
            PrDeploymentFlatRow(deployment: deployment).adeFlatRow()
          }
        } header: { ADEFlatSectionHeader("Deployments", detail: "\(deployments.count)") }
      }
    }
  }

  @ViewBuilder
  private func row(_ check: PrCheck) -> some View {
    ListCell {
      if let selection {
        Button {
          selection.wrappedValue = check.id
        } label: {
          PrCheckRow(check: check)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      } else {
        NavigationLink {
          PrCheckPage(check: check, match: prActionJob(for: check, in: actionRuns))
        } label: {
          PrCheckRow(check: check)
        }
      }
    }
    // Before `adeFlatRow`: the innermost row background wins.
    .listRowBackground(selection?.wrappedValue == check.id ? ADEColor.accent.opacity(0.12) : Color.clear)
    .adeFlatRow()
  }
}

struct PrCheckRow: View {
  let check: PrCheck

  private var isRunning: Bool { check.status != "completed" }

  private var trailingDuration: String? {
    // Running/queued checks show the live "Running" label instead of a stale or 0-sec duration.
    guard !isRunning else { return nil }
    return prDurationText(startedAt: check.startedAt, completedAt: check.completedAt)
  }

  var body: some View {
    let kind = prCheckConclusionKind(check)
    let glyph = prCheckGlyph(kind)
    HStack(spacing: 10) {
      Group {
        if isRunning {
          ProgressView()
            .controlSize(.mini)
            .tint(ADEColor.warning)
        } else {
          Image(systemName: glyph.symbol)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(glyph.tint)
        }
      }
      .frame(width: 22, height: 22)
      .background(
        (isRunning ? ADEColor.warning : glyph.tint).opacity(0.12),
        in: RoundedRectangle(cornerRadius: 6, style: .continuous)
      )

      Text(check.name)
        .font(.subheadline.weight(kind == .failure ? .medium : .regular))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
        .truncationMode(.middle)

      Spacer(minLength: 8)

      if let duration = trailingDuration {
        Text(duration)
          .font(.adeMono(11))
          .foregroundStyle(isRunning ? ADEColor.warningText : ADEColor.textMuted)
          .fixedSize()
      } else if isRunning {
        Text(check.status == "queued" ? "Queued" : "Running")
          .font(.caption2.weight(.medium))
          .foregroundStyle(ADEColor.warningText)
          .fixedSize()
      }
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(check.name), \(prCheckStatusLabel(check))")
  }
}

/// Top summary card on the Checks tab: clear status headline + subline,
/// capsule Re-run action, and a proportional segmented CI progress bar.
private struct PrChecksSummaryCard: View {
  let stats: PrChecksSummaryStats
  let isNotRun: Bool
  let missingRequiredCount: Int
  let showsRerun: Bool
  let onRerun: () -> Void

  private var icon: (symbol: String, tint: Color) {
    if stats.fail > 0 { return ("xmark.circle.fill", ADEColor.danger) }
    if stats.pending > 0 { return ("clock.fill", ADEColor.warning) }
    if missingRequiredCount > 0 { return ("exclamationmark.circle.fill", ADEColor.warning) }
    return ("checkmark.circle.fill", isNotRun ? ADEColor.textMuted : ADEColor.success)
  }

  private var primaryHeadline: String {
    if isNotRun { return "No CI ran" }
    var parts: [String] = []
    if stats.fail > 0 { parts.append("\(stats.fail) failing") }
    if stats.pending > 0 { parts.append("\(stats.pending) running") }
    if missingRequiredCount > 0 { parts.append("\(missingRequiredCount) required missing") }
    if !parts.isEmpty { return parts.joined(separator: " · ") }
    if stats.pass > 0 {
      if stats.pass == stats.total {
        return stats.total == 1 ? "1 check passed" : "All \(stats.pass) checks passed"
      }
      return "\(stats.pass) of \(stats.total) checks passed"
    }
    return "\(stats.total) reported"
  }

  private var secondaryLine: String {
    if isNotRun { return "\(stats.total) reported · unverified" }
    var parts: [String] = []
    if stats.fail > 0 || stats.pending > 0 || missingRequiredCount > 0 {
      parts.append("\(stats.pass) of \(stats.total) passed")
    }
    if stats.skipped > 0 {
      parts.append("\(stats.skipped) skipped")
    }
    return parts.joined(separator: " · ")
  }

  @ViewBuilder
  private var statusBadge: some View {
    Group {
      if stats.fail == 0 && stats.pending > 0 {
        ProgressView()
          .controlSize(.small)
          .tint(ADEColor.warning)
      } else {
        Image(systemName: icon.symbol)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(icon.tint)
      }
    }
    .frame(width: 28, height: 28)
    .background(icon.tint.opacity(0.14), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
  }

  private var rerunButton: some View {
    Button(action: onRerun) {
      HStack(spacing: 4) {
        Image(systemName: "arrow.clockwise")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(ADEColor.accent)
        Text("Re-run")
          .font(.caption.weight(.semibold))
          .foregroundStyle(ADEColor.accentText)
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 6)
      .background(ADEColor.accent.opacity(0.13), in: Capsule(style: .continuous))
      .overlay(
        Capsule(style: .continuous)
          .stroke(ADEColor.accent.opacity(0.28), lineWidth: 0.7)
      )
      .fixedSize()
    }
    .buttonStyle(.borderless)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      // Fit headline + Re-run on one row when space permits; fall back to
      // wrapping headline with Re-run stacked underneath on narrow panes or
      // large Dynamic Type sizes so required-missing counts never truncate.
      ViewThatFits(in: .horizontal) {
        HStack(alignment: .center, spacing: 10) {
          statusBadge
          VStack(alignment: .leading, spacing: 2) {
            Text(primaryHeadline)
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(ADEColor.textPrimary)
              .lineLimit(1)
              .fixedSize(horizontal: true, vertical: false)
            if !secondaryLine.isEmpty {
              Text(secondaryLine)
                .font(.caption)
                .foregroundStyle(ADEColor.textSecondary)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
            }
          }
          Spacer(minLength: 6)
          if showsRerun { rerunButton }
        }
        VStack(alignment: .leading, spacing: 8) {
          HStack(alignment: .top, spacing: 10) {
            statusBadge
            VStack(alignment: .leading, spacing: 2) {
              Text(primaryHeadline)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(ADEColor.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
              if !secondaryLine.isEmpty {
                Text(secondaryLine)
                  .font(.caption)
                  .foregroundStyle(ADEColor.textSecondary)
                  .fixedSize(horizontal: false, vertical: true)
              }
            }
            Spacer(minLength: 0)
          }
          if showsRerun { rerunButton }
        }
      }

      if stats.total > 0 {
        PrChecksProgressBar(stats: stats, isNotRun: isNotRun)
      }
    }
    .padding(12)
    .background(ADEColor.cardBackground.opacity(0.75), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .stroke(ADEFlat.hairline.opacity(0.7), lineWidth: 0.7)
    )
  }
}

private struct PrChecksProgressBar: View {
  let stats: PrChecksSummaryStats
  let isNotRun: Bool

  private var segments: [(count: Int, color: Color)] {
    if isNotRun {
      return [(stats.total, ADEColor.textMuted.opacity(0.45))]
    }
    var list: [(Int, Color)] = []
    if stats.pass > 0 { list.append((stats.pass, ADEColor.success)) }
    if stats.fail > 0 { list.append((stats.fail, ADEColor.danger)) }
    if stats.pending > 0 { list.append((stats.pending, ADEColor.warning)) }
    if stats.skipped > 0 { list.append((stats.skipped, ADEColor.textMuted.opacity(0.35))) }
    return list
  }

  var body: some View {
    GeometryReader { proxy in
      let total = max(1, stats.total)
      let spacing: CGFloat = segments.count > 1 ? 2 : 0
      let usableWidth = max(0, proxy.size.width - spacing * CGFloat(max(0, segments.count - 1)))
      let rawWidths = segments.map { max(4, usableWidth * CGFloat($0.count) / CGFloat(total)) }
      let rawSum = rawWidths.reduce(0, +)
      let scale = rawSum > usableWidth && rawSum > 0 ? usableWidth / rawSum : 1
      HStack(spacing: spacing) {
        ForEach(Array(segments.enumerated()), id: \.offset) { idx, segment in
          Capsule(style: .continuous)
            .fill(segment.color)
            .frame(width: rawWidths[idx] * scale)
        }
      }
    }
    .frame(height: 5)
    .accessibilityHidden(true)
  }
}

private struct PrDeploymentFlatRow: View {
  let deployment: PrDeployment

  private var tint: Color {
    switch deployment.state.lowercased() {
    case "success", "active": return ADEColor.success
    case "failure", "error": return ADEColor.danger
    case "pending", "queued", "in_progress": return ADEColor.warning
    default: return ADEColor.textMuted
    }
  }

  var body: some View {
    HStack(spacing: 10) {
      Image(systemName: "shippingbox")
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(tint)
        .frame(width: 18)
      Text(deployment.environment).font(.subheadline).foregroundStyle(ADEColor.textPrimary).lineLimit(1)
      Text(verbatim: String(deployment.sha.prefix(7))).font(.adeMono(11)).foregroundStyle(ADEColor.textMuted)
      Spacer(minLength: 8)
      Text(deployment.state.lowercased()).font(.caption).foregroundStyle(tint)
    }
    .contentShape(Rectangle())
    .onTapGesture {
      if let raw = deployment.environmentUrl ?? deployment.logUrl, let url = URL(string: raw) {
        UIApplication.shared.open(url)
      }
    }
  }
}

/// One check: status, timing, the Actions job's steps when ADE has them, and
/// the log on GitHub.
struct PrCheckPage: View {
  let check: PrCheck
  let match: (run: PrActionRun, job: PrActionJob)?

  var body: some View {
    List {
      PrCheckDetailSections(check: check, match: match)
    }
    .adeFlatList()
    .navigationTitle(check.name)
    .navigationBarTitleDisplayMode(.inline)
  }
}

/// One check's sections: status and timing, the Actions job's steps, the log.
struct PrCheckDetailSections: View {
  let check: PrCheck
  let match: (run: PrActionRun, job: PrActionJob)?

  private var logURL: URL? {
    if let raw = check.detailsUrl, let url = URL(string: raw) { return url }
    if let match, let url = URL(string: match.run.htmlUrl) { return url }
    return nil
  }

  var body: some View {
    Group {
      Section {
        VStack(alignment: .leading, spacing: 6) {
          PrCheckRow(check: check)
          HStack(spacing: 6) {
            Text(prCheckStatusLabel(check))
            if let started = check.startedAt {
              Text("· started \(prRelativeTime(started))")
            }
          }
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
        }
        .adeFlatRow(separator: .hidden)
      }
      if let match {
        Section {
          ForEach(match.job.steps) { step in
            HStack(spacing: 10) {
              Text(verbatim: "\(step.number)")
                .font(.adeMono(11))
                .foregroundStyle(ADEColor.textMuted)
                .frame(width: 22, alignment: .trailing)
              let glyph = prCheckGlyph(prCheckConclusionKind(PrCheck(name: step.name, status: step.status, conclusion: step.conclusion)))
              Image(systemName: glyph.symbol)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(glyph.tint)
              Text(step.name).font(.footnote).foregroundStyle(ADEColor.textPrimary).lineLimit(2)
              Spacer(minLength: 8)
              if let duration = prDurationText(startedAt: step.startedAt, completedAt: step.completedAt) {
                Text(duration).font(.adeMono(10.5)).foregroundStyle(ADEColor.textMuted)
              }
            }
            .adeFlatRow()
          }
        } header: {
          ADEFlatSectionHeader("Steps", detail: match.run.name)
        }
      }
      if let logURL {
        Section {
          Group {
            if prVerifyRunId(of: check) != nil {
              // Our own link: Safari would open it, not this app.
              Button { DeepLinkRouter.shared.handle(logURL) } label: {
                Label("Open Verify run", systemImage: "arrow.up.right.square")
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            } else {
              Link(destination: logURL) {
                Label("Open log on GitHub", systemImage: "arrow.up.right.square")
              }
            }
          }
          .font(.subheadline.weight(.medium))
          .foregroundStyle(ADEColor.accent)
          .adeFlatRow(separator: .hidden)
        }
      }
    }
  }
}
