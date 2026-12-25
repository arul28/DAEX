import SwiftUI
import UIKit

/// The log of the app in front on the simulator or the emulator, live while
/// the sheet is open. The same reads as the desktop's log view: the Mac's
/// event log by row id, the emulator's logcat by its cursor.

// MARK: - Model

struct DeviceLogRow: Identifiable, Equatable {
  enum Level: Equatable { case normal, warning, error }

  let id: Int
  let time: String
  let source: String?
  let level: Level
  let message: String

  var line: String {
    [time, source, message].compactMap { $0 }.joined(separator: "  ")
  }
}

@MainActor
final class DeviceLogModel: ObservableObject {
  @Published private(set) var rows: [DeviceLogRow] = []
  @Published private(set) var app: String?
  /// Why there is no log, or why reading stopped.
  @Published private(set) var problem: String?
  @Published private(set) var loading = true

  private static let keep = 400
  private let actions: DeviceActions
  private var nextId = 0

  init(actions: DeviceActions) {
    self.actions = actions
  }

  func clear() {
    rows = []
  }

  /// Reads until the sheet closes. The task's cancellation ends it.
  func run() async {
    loading = true
    problem = nil
    rows = []
    do {
      app = try await actions.logApp()
    } catch {
      guard !Task.isCancelled else { return }
      fail(error)
      return
    }
    guard let app else {
      loading = false
      problem = "Open an app on the \(actions.platform.noun) first. Its log shows here."
      return
    }
    switch actions.platform {
    case .apple: await readApple(app)
    case .android: await readAndroid(app)
    }
  }

  private func fail(_ error: Error) {
    loading = false
    problem = actions.sentence(for: error)
  }

  /// One more read of a running log. A single lost answer on a weak link does
  /// not end the log; three in a row do.
  private func poll<Page>(_ misses: inout Int, _ read: () async throws -> Page) async throws -> Page? {
    do {
      let page = try await read()
      misses = 0
      return page
    } catch {
      misses += 1
      if misses >= 3 || Task.isCancelled { throw error }
      return nil
    }
  }

  private func append(_ incoming: [DeviceLogRow]) {
    guard !incoming.isEmpty else { return }
    rows = Array((rows + incoming).suffix(Self.keep))
  }

  private func row(time: String, source: String?, level: DeviceLogRow.Level, message: String) -> DeviceLogRow {
    nextId += 1
    return DeviceLogRow(id: nextId, time: time, source: source, level: level, message: message)
  }

  // MARK: Simulator

  private struct ApplePage: Decodable {
    struct Row: Decodable {
      var id: Int
      var at: String?
      var level: String?
      var category: String?
      var message: String?
    }
    var running: Bool?
    var rows: [Row]?
    var cursor: Int?
    var lastError: String?
  }

  private func readApple(_ app: String) async {
    // The Mac follows one log at a time. One that already runs belongs to the
    // desktop or to an agent: read it, and do not stop it at the end.
    var started = false
    var cursor = 0
    var misses = 0
    do {
      let current = try await applePage("getEventLog", ["sinceId": 0, "limit": Self.keep])
      if current.running == true {
        cursor = take(current) ?? 0
      } else {
        // Set first: a start whose answer is lost still ran on the Mac.
        started = true
        cursor = take(try await applePage("startEventLog", ["bundleId": app])) ?? 0
      }
      loading = false
      while !Task.isCancelled {
        try? await Task.sleep(for: .milliseconds(1_500))
        guard !Task.isCancelled else { break }
        let since = cursor
        if let page = try await poll(&misses, { try await applePage("getEventLog", ["sinceId": since, "limit": Self.keep]) }) {
          cursor = take(page) ?? cursor
          if page.running == false {
            started = false
            problem = page.lastError ?? "The app log stopped on this computer."
            break
          }
        }
      }
    } catch {
      if !Task.isCancelled { fail(error) }
    }
    guard started else { return }
    // A new task: the sheet's own task is cancelled by now.
    Task { [actions] in _ = try? await actions.invoke("stopEventLog", actions.logScope) }
  }

  private func applePage(_ method: String, _ args: [String: Any]) async throws -> ApplePage {
    let scope = actions.logScope.merging(args) { _, own in own }
    return try actions.decode(try await actions.invoke(method, scope), as: ApplePage.self)
  }

  private func take(_ page: ApplePage) -> Int? {
    problem = nonEmptyTrimmed(page.lastError)
    append((page.rows ?? []).map { entry in
      let level: DeviceLogRow.Level = ["error", "fault"].contains(entry.level ?? "") ? .error : .normal
      return row(
        time: Self.clock(iso: entry.at),
        source: nonEmptyTrimmed(entry.category),
        level: level,
        message: entry.message ?? ""
      )
    })
    return page.cursor
  }

  // MARK: Emulator

  private struct AndroidPage: Decodable {
    struct Line: Decodable {
      var time: String?
      var level: String?
      var tag: String?
      var message: String?
    }
    var lines: [Line]?
    var cursor: String?
  }

  private func readAndroid(_ app: String) async {
    var cursor: String?
    var misses = 0
    do {
      while !Task.isCancelled {
        let since = cursor
        let page = try await poll(&misses) {
          var args: [String: Any] = ["packageName": app, "lines": since == nil ? 200 : Self.keep]
          if let since { args["since"] = since }
          return try actions.decode(try await actions.invoke("readLog", args), as: AndroidPage.self)
        }
        guard !Task.isCancelled else { return }
        guard let page else {
          try? await Task.sleep(for: .seconds(2))
          continue
        }
        cursor = page.cursor ?? cursor
        append((page.lines ?? []).map { line in
          let level: DeviceLogRow.Level
          switch line.level {
          case "E", "F": level = .error
          case "W": level = .warning
          default: level = .normal
          }
          return row(
            time: Self.clock(epoch: line.time),
            source: nonEmptyTrimmed(line.tag),
            level: level,
            message: line.message ?? ""
          )
        })
        loading = false
        try? await Task.sleep(for: .seconds(2))
      }
    } catch {
      if !Task.isCancelled { fail(error) }
    }
  }

  // MARK: Time

  private static let clockFormat: DateFormatter = {
    let format = DateFormatter()
    format.dateFormat = "HH:mm:ss"
    return format
  }()

  private static func clock(iso: String?) -> String {
    guard let iso, let date = workActivityTimestamp(iso) else { return "" }
    return clockFormat.string(from: date)
  }

  private static func clock(epoch: String?) -> String {
    guard let epoch, let seconds = Double(epoch) else { return "" }
    return clockFormat.string(from: Date(timeIntervalSince1970: seconds))
  }
}

// MARK: - Sheet

struct DeviceLogSheet: View {
  @StateObject private var model: DeviceLogModel
  @Environment(\.dismiss) private var dismiss
  @State private var query = ""
  @State private var onlyProblems = false
  /// Changes to read again after a failure.
  @State private var attempt = 0

  init(actions: DeviceActions) {
    _model = StateObject(wrappedValue: DeviceLogModel(actions: actions))
  }

  private var shown: [DeviceLogRow] {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    return model.rows.filter { row in
      (!onlyProblems || row.level != .normal)
        && (needle.isEmpty || row.line.localizedCaseInsensitiveContains(needle))
    }
  }

  var body: some View {
    let rows = shown
    NavigationStack {
      Group {
        if rows.isEmpty {
          empty
        } else {
          List(rows) { row in
            DeviceLogLine(row: row)
              .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
              .adeContextMenu {
                Button("Copy line", systemImage: "doc.on.doc") { UIPasteboard.general.string = row.line }
              }
          }
          .listStyle(.plain)
          .scrollIndicators(.hidden)
          // The newest line stays in view until the person scrolls up.
          .defaultScrollAnchor(.bottom)
          .safeAreaInset(edge: .bottom, spacing: 0) {
            if let problem = model.problem {
              HStack(spacing: 12) {
                Text(problem)
                  .foregroundStyle(ADEColor.warning)
                  .frame(maxWidth: .infinity, alignment: .leading)
                Button("Try again") { attempt += 1 }
              }
              .font(.footnote)
              .padding(16)
              .background(.bar)
            }
          }
        }
      }
      .navigationTitle("App log")
      .navigationBarTitleDisplayMode(.inline)
      .searchable(text: $query, prompt: "Find in log")
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          ADEMenu {
            Toggle("Only warnings and errors", isOn: $onlyProblems)
            Button("Copy log", systemImage: "doc.on.doc") {
              UIPasteboard.general.string = rows.map(\.line).joined(separator: "\n")
            }
            .disabled(rows.isEmpty)
            Button("Clear", systemImage: "eraser") { model.clear() }
              .disabled(model.rows.isEmpty)
          } label: {
            Image(systemName: onlyProblems ? "line.3.horizontal.decrease.circle.fill" : "ellipsis.circle")
          }
          .accessibilityLabel("Log options")
        }
        ToolbarItem(placement: .confirmationAction) {
          Button("Done") { dismiss() }
        }
      }
    }
    .presentationDetents([.medium, .large])
    .task(id: attempt) { await model.run() }
    .accessibilityIdentifier("DeviceLog.Sheet")
  }

  @ViewBuilder
  private var empty: some View {
    if let problem = model.problem {
      ContentUnavailableView {
        Label("No log to show", systemImage: "text.alignleft")
      } description: {
        Text(problem)
      } actions: {
        Button("Try again") { attempt += 1 }
      }
    } else if model.loading {
      ProgressView("Opening the log…")
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    } else if model.rows.isEmpty {
      ContentUnavailableView(
        "Nothing logged yet",
        systemImage: "text.alignleft",
        description: Text("Use the app. New lines show here.")
      )
    } else {
      ContentUnavailableView(
        "No matching lines",
        systemImage: "magnifyingglass",
        description: Text("Change the search or the filter.")
      )
    }
  }
}

private struct DeviceLogLine: View {
  let row: DeviceLogRow

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 8) {
        Text(row.time).monospacedDigit()
        if let source = row.source {
          Text(source).lineLimit(1)
        }
      }
      .font(.caption2)
      .foregroundStyle(.secondary)
      Text(row.message)
        .font(.footnote.monospaced())
        .foregroundStyle(tint)
        .textSelection(.enabled)
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel(accessibilityText)
  }

  private var tint: Color {
    switch row.level {
    case .normal: return .primary
    case .warning: return ADEColor.warning
    case .error: return ADEColor.danger
    }
  }

  /// The level is a colour on screen, so VoiceOver says it.
  private var accessibilityText: String {
    switch row.level {
    case .normal: return row.message
    case .warning: return "Warning. \(row.message)"
    case .error: return "Error. \(row.message)"
    }
  }
}
