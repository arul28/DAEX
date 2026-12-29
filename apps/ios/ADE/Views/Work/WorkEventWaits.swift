import SwiftUI

/// One event a chat waits for (`chat.listEventWaits`): a PR merge, a review, a
/// CI run, a Linear change. Read as sent, so a state or event a newer computer
/// knows still decodes. Twin of desktop's `ChatEventWait`.
struct AgentChatEventWait: Decodable, Identifiable, Equatable {
  struct MatchedRun: Decodable, Equatable {
    var runId: String
    var runAttempt: Int?
    var conclusion: String?
    var htmlUrl: String?
  }

  var id: String
  var title: String
  var event: String
  var status: String
  var match: String?
  var numbers: [Int]?
  var matched: [Int]?
  var targetBranch: String?
  var runId: String?
  var workflow: String?
  var branch: String?
  var sha: String?
  var issue: String?
  var state: String?
  var prompt: String?
  var repo: String?
  var sessionTitle: String?
  var matchedRun: MatchedRun?
  var createdAt: String
  var expiresAt: String
  /// When it failed. Older hosts omit it.
  var failedAt: String?
  var warning: String?
  var error: String?

  /// Not over yet: it can still wake its chat.
  var isActive: Bool { status == "waiting" || status == "ready" || status == "delivering" }
  var isFailed: Bool { status == "failed" }
  /// Until its chat is being woken.
  var isCancellable: Bool { status == "waiting" || status == "ready" }

  /// How far a wait for several PRs or issues has come; nil when one event ends it.
  var progress: (done: Int, total: Int)? {
    guard match == "all", let numbers, numbers.count > 1 else { return nil }
    let matched = Set(matched ?? [])
    return (numbers.count { matched.contains($0) }, numbers.count)
  }
}

extension Notification.Name {
  /// A chat's event waits changed on its computer. `userInfo["sessionId"]` names the chat.
  static let workEventWaitsChanged = Notification.Name("com.ade.ios.workEventWaitsChanged")
}

/// What Chat Info needs to read and cancel a chat's event waits. Nil when the
/// chat's computer is away or older than event waits.
struct WorkEventWaitSource {
  let sessionId: String
  /// The connection it reads over. A new one can have missed a change.
  var connection = ""
  let read: @MainActor () async throws -> [AgentChatEventWait]
  let cancel: (@MainActor (AgentChatEventWait) async throws -> Void)?
}

/// When a failed wait leaves the list: a day after it failed. An older host
/// does not say when that was: there it leaves a day after its deadline, the
/// last moment it can fail.
private func workEventWaitHidesAt(_ wait: AgentChatEventWait) -> Date? {
  workParsedDate(wait.failedAt ?? wait.expiresAt)?.addingTimeInterval(24 * 60 * 60)
}

/// Desktop's `shownEventWaits`: the waits still running, and a failed one until
/// a newer wait takes its place or a day has passed.
func workShownEventWaits(_ waits: [AgentChatEventWait], now: Date = Date()) -> [AgentChatEventWait] {
  let newest = waits.compactMap { workParsedDate($0.createdAt) }.max() ?? .distantPast
  return waits.filter { wait in
    if wait.isActive { return true }
    guard wait.isFailed, let created = workParsedDate(wait.createdAt), let hides = workEventWaitHidesAt(wait) else {
      return false
    }
    return created >= newest && hides > now
  }
}

@MainActor
final class WorkEventWaitsModel: ObservableObject {
  @Published private(set) var rows: [AgentChatEventWait] = []
  /// The last read failed: `rows` are the last known ones, maybe none.
  @Published private(set) var failed = false
  @Published private(set) var cancelFailedId: String?
  private var generation = 0
  private var sessionId: String?

  /// When the next failed row on screen has to go.
  var nextHide: Date? { rows.filter(\.isFailed).compactMap(workEventWaitHidesAt).min() }

  func hideOld() {
    let next = workShownEventWaits(rows)
    if rows != next { rows = next }
  }

  func refresh(_ source: WorkEventWaitSource?) async {
    generation += 1
    let request = generation
    guard let source else {
      clear()
      return
    }
    if sessionId != source.sessionId { clear() }
    sessionId = source.sessionId
    do {
      let next = workShownEventWaits(try await source.read())
      guard request == generation, !Task.isCancelled else { return }
      if rows != next { rows = next }
      failed = false
    } catch {
      guard request == generation, !Task.isCancelled else { return }
      failed = true
    }
  }

  func cancel(_ wait: AgentChatEventWait, source: WorkEventWaitSource?) async {
    guard let source, let cancel = source.cancel else { return }
    cancelFailedId = nil
    do {
      try await cancel(wait)
      guard sessionId == source.sessionId else { return }
      rows.removeAll { $0.id == wait.id }
    } catch {
      guard sessionId == source.sessionId else { return }
      cancelFailedId = wait.id
      ADEHaptics.error()
    }
    // A read sent before the cancel can still list the wait.
    await refresh(source)
  }

  private func clear() {
    if !rows.isEmpty { rows = [] }
    failed = false
    cancelFailedId = nil
    sessionId = nil
  }
}

// MARK: - Words (twin of desktop's `eventWaitPresentation.ts`)

private let workEventWaitPredicates: [String: (one: String, all: String)] = [
  "github.pr_opened": ("is opened", "are all opened"),
  "github.pr_updated": ("gets new commits or edits", "all get new commits or edits"),
  "github.pr_merged": ("is merged", "are all merged"),
  "github.pr_closed": ("is closed without merging", "are all closed without merging"),
  "github.pr_commented": ("gets a comment", "all get a comment"),
  "github.pr_review_submitted": ("gets a review", "all get a review"),
  "github.issue_opened": ("is opened", "are all opened"),
  "github.issue_edited": ("is edited", "are all edited"),
  "github.issue_closed": ("is closed", "are all closed"),
  "github.issue_labeled": ("gets a label", "all get a label"),
  "github.issue_commented": ("gets a comment", "all get a comment"),
  "linear.issue_created": ("is created", "are all created"),
  "linear.issue_updated": ("is updated", "are all updated"),
  "linear.issue_assigned": ("is assigned", "are all assigned"),
  "linear.issue_status_changed": ("changes status", "all change status"),
  "linear.issue_labeled": ("gets a label", "all get a label"),
  "linear.comment_created": ("gets a comment", "all get a comment"),
]

private let workEventWaitClauses: [String: String] = [
  "linear.project_update_posted": "a Linear project update is posted",
  "linear.initiative_update_posted": "a Linear initiative update is posted",
  "linear.user_joined": "someone joins the Linear workspace",
  "webhook": "the webhook URL is called",
]

private func workEventWaitJoined(_ numbers: [Int], _ word: String) -> String {
  let refs = numbers.map { "#\($0)" }
  guard refs.count > 1, let last = refs.last else { return refs.first ?? "" }
  return "\(refs.dropLast().joined(separator: ", ")) \(word) \(last)"
}

/// "When PRs #12 and #14 are all merged".
func workEventWaitSentence(_ wait: AgentChatEventWait) -> String {
  if let clause = workEventWaitClauses[wait.event] { return "When \(clause)" }
  if wait.event == "github.workflow_run_completed" {
    let subject: String
    switch (wait.workflow, wait.runId) {
    case let (workflow?, run?): subject = "workflow \(workflow) (run #\(run))"
    case let (workflow?, nil): subject = "workflow \(workflow)"
    case let (nil, run?): subject = "workflow run #\(run)"
    case (nil, nil): subject = "a workflow run"
    }
    let parts = [subject, wait.branch.map { "on \($0)" }, wait.sha.map { "at \($0.prefix(7))" }].compactMap { $0 }
    return "When \(parts.joined(separator: " ")) completes"
  }
  // An event a newer computer knows and this app does not.
  guard let predicate = workEventWaitPredicates[wait.event] else {
    return "On \(wait.event.replacingOccurrences(of: ".", with: " ").replacingOccurrences(of: "_", with: " "))"
  }
  if wait.event.hasPrefix("linear.") {
    let moved = wait.event == "linear.issue_status_changed" ? wait.state.map { "moves to \($0)" } : nil
    return "When \(wait.issue ?? "a Linear issue") \(moved ?? predicate.one)"
  }
  let isPr = wait.event.hasPrefix("github.pr_")
  let noun = isPr ? "PR" : "issue"
  let numbers = wait.numbers ?? []
  if numbers.isEmpty {
    return "When \(isPr ? "a PR" : "an issue")\(wait.targetBranch.map { " into \($0)" } ?? "") \(predicate.one)"
  }
  if numbers.count == 1 { return "When \(noun) \(workEventWaitJoined(numbers, "and")) \(predicate.one)" }
  // Past four, the sentence counts the numbers; the details list them.
  let named = numbers.count <= 4
  if wait.match == "any" {
    return "When \(named ? "\(noun) \(workEventWaitJoined(numbers, "or"))" : "any of \(numbers.count) \(noun)s") \(predicate.one)"
  }
  return "When \(named ? "\(noun)s \(workEventWaitJoined(numbers, "and"))" : "\(numbers.count) \(noun)s") \(predicate.all)"
}

func workEventWaitStatusLabel(_ status: String) -> String {
  switch status {
  case "waiting": return "Waiting"
  case "ready": return "Happened"
  case "delivering": return "Waking the chat"
  case "delivered": return "Chat woken"
  case "failed": return "Failed"
  default: return status.replacingOccurrences(of: "_", with: " ").capitalized
  }
}

/// "Expires in 3 days" while it waits, else when it was set up.
func workEventWaitTime(_ wait: AgentChatEventWait, now: Date = Date()) -> String? {
  switch wait.status {
  case "ready": return "Delivery pending"
  case "delivering": return nil
  case "waiting":
    guard let expires = workParsedDate(wait.expiresAt) else { return nil }
    return expires <= now ? "Expires now" : "Expires \(relativeTimestamp(wait.expiresAt))"
  default: return "Set up \(relativeTimestamp(wait.createdAt))"
  }
}

private func workEventWaitURL(_ wait: AgentChatEventWait, number: Int) -> URL? {
  guard let repo = wait.repo, repo.range(of: #"^[\w.-]+/[\w.-]+$"#, options: .regularExpression) != nil else { return nil }
  return URL(string: "https://github.com/\(repo)/\(wait.event.hasPrefix("github.pr_") ? "pull" : "issues")/\(number)")
}

private func workEventWaitTint(_ status: String) -> Color {
  switch status {
  case "ready", "delivering": return ADEColor.info
  case "delivered": return ADEColor.success
  case "failed": return ADEColor.danger
  default: return ADEColor.textMuted
  }
}

// MARK: - Views

/// The last read failed: says whether the rows are old, and offers a retry.
struct WorkEventWaitsReadNotice: View {
  let hasRows: Bool
  let onRetry: () -> Void

  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: "exclamationmark.triangle.fill")
        .font(.caption2)
        .foregroundStyle(ADEColor.warning)
      VStack(alignment: .leading, spacing: 1) {
        Text("Couldn’t refresh event waits")
          .font(.caption.weight(.medium))
          .foregroundStyle(ADEColor.textPrimary)
        if hasRows {
          Text("Showing the last known progress.")
            .font(.caption2)
            .foregroundStyle(ADEColor.textMuted)
        }
      }
      Spacer(minLength: 0)
      Button("Try again", action: onRetry)
        .font(.caption.weight(.semibold))
        .frame(minHeight: 44)
    }
  }
}

/// One event wait in Chat Info's Schedule, shaped like a scheduled work row. A
/// tap opens its details in place.
struct WorkEventWaitRow: View {
  let wait: AgentChatEventWait
  let cancelFailed: Bool
  let onCancel: (@MainActor () async -> Void)?
  @State private var open = false
  @State private var confirmsCancel = false
  @State private var cancelInFlight = false

  private var tint: Color { workEventWaitTint(wait.status) }
  private var statusText: String {
    if wait.status == "waiting", let progress = wait.progress { return "\(progress.done) of \(progress.total) done" }
    return workEventWaitStatusLabel(wait.status).lowercased()
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .top, spacing: 0) {
        Button { open.toggle() } label: { summary.contentShape(.rect) }
          .buttonStyle(.plain)
          .accessibilityHint(open ? "Hides the details" : "Shows the details")
        if onCancel != nil, wait.isCancellable { cancelButton }
      }
      if cancelFailed {
        Text("Couldn’t cancel this wait.")
          .font(.caption)
          .foregroundStyle(ADEColor.danger)
          .padding(.leading, 30)
      }
      if open {
        WorkEventWaitFacts(wait: wait).padding(.leading, 30)
      }
    }
    .padding(.vertical, 8)
    .alert("Cancel “\(wait.title)”?", isPresented: $confirmsCancel) {
      Button("Cancel wait", role: .destructive) {
        guard let onCancel, !cancelInFlight else { return }
        cancelInFlight = true
        Task { @MainActor in
          await onCancel()
          cancelInFlight = false
        }
      }
      Button("Keep waiting", role: .cancel) {}
    } message: {
      Text("\(wait.sessionTitle ?? "This chat") won’t be woken when it happens.")
    }
  }

  private var summary: some View {
    HStack(alignment: .top, spacing: 10) {
      glyph
        .frame(width: 20, height: 20)
        .background(tint.opacity(0.12), in: Circle())
      VStack(alignment: .leading, spacing: 2) {
        Text(wait.title)
          .font(.footnote.weight(.medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(open ? nil : 2)
        Text("Event · \(workEventWaitSentence(wait))")
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(open ? nil : 2)
        TimelineView(.everyMinute) { context in
          if let time = workEventWaitTime(wait, now: context.date) {
            Text(time)
              .font(.caption2)
              .foregroundStyle(ADEColor.textMuted)
          }
        }
      }
      .multilineTextAlignment(.leading)
      Spacer(minLength: 0)
      Text(statusText)
        .font(.caption2.weight(.semibold))
        .foregroundStyle(tint)
        .fixedSize()
    }
  }

  @ViewBuilder
  private var glyph: some View {
    switch wait.status {
    case "waiting":
      // Fills as its PRs or issues happen; empty for a wait one event ends.
      ZStack {
        Circle().stroke(ADEColor.textMuted.opacity(0.35), lineWidth: 2)
        if let progress = wait.progress, progress.done > 0 {
          Circle()
            .trim(from: 0, to: CGFloat(progress.done) / CGFloat(progress.total))
            .stroke(ADEColor.success, lineWidth: 2)
            .rotationEffect(.degrees(-90))
        }
      }
      .frame(width: 11, height: 11)
    case "failed": symbol("xmark.circle.fill")
    case "ready", "delivering": symbol("bell.fill")
    case "delivered": symbol("checkmark.circle.fill")
    default: symbol("minus.circle")
    }
  }

  private func symbol(_ name: String) -> some View {
    Image(systemName: name)
      .font(.system(size: 11, weight: .semibold))
      .foregroundStyle(tint)
  }

  private var cancelButton: some View {
    Button { confirmsCancel = true } label: {
      Group {
        if cancelInFlight {
          ProgressView().controlSize(.mini)
        } else {
          Image(systemName: "xmark").font(.caption2.weight(.bold))
        }
      }
      .frame(width: 44, height: 44)
      .contentShape(.rect)
    }
    .buttonStyle(.plain)
    .foregroundStyle(ADEColor.danger)
    .disabled(cancelInFlight)
    .accessibilityLabel("Cancel wait: \(wait.title)")
  }
}

/// What a wait waits for, how far it is and what it tells its chat.
private struct WorkEventWaitFacts: View {
  let wait: AgentChatEventWait

  /// A wait for "a PR" names the one that came, once it did.
  private var numbers: [Int] { wait.numbers?.isEmpty == false ? wait.numbers! : wait.matched ?? [] }

  private var facts: [(label: String, value: String)] {
    [
      ("Repository", wait.repo),
      ("Target branch", wait.targetBranch),
      ("Workflow", wait.workflow),
      ("Run ID", wait.runId.map { "#\($0)" }),
      ("Branch", wait.branch),
      ("Commit", wait.sha.map { String($0.prefix(12)) }),
      ("Linear issue", wait.issue),
      ("New status", wait.state),
      ("Set up", date(wait.createdAt)),
      ("Expires", wait.status == "waiting" ? date(wait.expiresAt) : nil),
    ].compactMap { fact in fact.1.map { (fact.0, $0) } }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if let error = wait.error { note(error, ADEColor.danger) }
      if let warning = wait.warning, wait.status == "waiting" { note(warning, ADEColor.warning) }
      if wait.status == "ready" {
        note("It happened. The chat wakes as soon as it is free.", ADEColor.textSecondary)
      }
      if !numbers.isEmpty {
        LaneChipFlowLayout(spacing: 6) {
          ForEach(numbers, id: \.self) { number in numberChip(number) }
        }
      }
      if let prompt = wait.prompt, !prompt.isEmpty {
        VStack(alignment: .leading, spacing: 3) {
          Text("Message to the chat").font(.caption2).foregroundStyle(ADEColor.textMuted)
          Text(prompt)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .textSelection(.enabled)
        }
      }
      ForEach(facts, id: \.label) { fact in
        HStack(alignment: .firstTextBaseline, spacing: 10) {
          Text(fact.label)
            .foregroundStyle(ADEColor.textMuted)
            .frame(width: 92, alignment: .leading)
          Text(fact.value).foregroundStyle(ADEColor.textSecondary)
          Spacer(minLength: 0)
        }
        .font(.caption2)
      }
      if let run = wait.matchedRun, let url = run.htmlUrl.flatMap(URL.init(string:)),
         url.scheme == "https", url.host == "github.com" {
        Link("Matched run #\(run.runId)\(run.conclusion.map { " (\($0))" } ?? "")", destination: url)
          .font(.caption2)
          .frame(minHeight: 44)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func note(_ text: String, _ color: Color) -> some View {
    Text(text).font(.caption).foregroundStyle(color)
  }

  private func date(_ value: String) -> String? {
    workParsedDate(value)?.formatted(date: .abbreviated, time: .shortened)
  }

  @ViewBuilder
  private func numberChip(_ number: Int) -> some View {
    let done = wait.matched?.contains(number) == true
    let chip = HStack(spacing: 5) {
      Image(systemName: done ? "checkmark.circle.fill" : "circle")
        .foregroundStyle(done ? ADEColor.success : ADEColor.textMuted)
      Text(verbatim: "#\(number)").foregroundStyle(ADEColor.textPrimary)
    }
    .font(.caption.monospacedDigit())
    .padding(.horizontal, 9)
    .frame(height: 28)
    .background(ADEColor.border.opacity(0.18), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("#\(number), \(done ? "done" : "not yet")")
    if let url = workEventWaitURL(wait, number: number) {
      Link(destination: url) { chip }.accessibilityHint("Opens GitHub")
    } else {
      chip
    }
  }
}
