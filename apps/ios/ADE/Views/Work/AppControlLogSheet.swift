import SwiftUI
import UIKit

/// The watched app's console and failed requests, read again every two
/// seconds while the sheet is open. The host keeps the last lines since the
/// app's last load; each read replaces the list, so a reload starts it over.

// MARK: - Model

@MainActor
final class AppControlLogModel: ObservableObject {
  struct Line: Identifiable, Equatable {
    enum Level: Equatable { case normal, warning, error }

    let id: Int
    let time: String
    let source: String?
    let level: Level
    let message: String

    var text: String { [time, source, message].compactMap { $0 }.joined(separator: "  ") }
  }

  @Published private(set) var lines: [Line] = []
  @Published private(set) var requests: [AppControlLogsResult.FailedRequest] = []
  @Published private(set) var pending = 0
  @Published private(set) var problem: String?
  @Published private(set) var loading = true

  private static let interval: Duration = .seconds(2)

  /// Reads until the sheet closes. A single lost answer on a weak link does
  /// not end it; three in a row do.
  func run(read: @escaping @MainActor () async throws -> AppControlLogsResult) async {
    loading = true
    problem = nil
    var misses = 0
    while !Task.isCancelled {
      do {
        apply(try await read())
        misses = 0
        problem = nil
      } catch {
        guard !Task.isCancelled else { return }
        misses += 1
        if misses >= 3 || lines.isEmpty {
          problem = Self.sentence(for: error)
          loading = false
          if misses >= 3 { return }
        }
      }
      loading = false
      try? await Task.sleep(for: Self.interval)
    }
  }

  func apply(_ result: AppControlLogsResult) {
    lines = result.console.enumerated().map { index, entry in
      Line(
        id: index,
        time: Self.clock(entry.timestamp),
        source: entry.source,
        level: entry.level == "error" ? .error : entry.level == "warning" ? .warning : .normal,
        message: entry.message
      )
    }
    requests = result.network
    pending = result.pendingRequestCount
  }

  private static func sentence(for error: Error) -> String {
    let nsError = error as NSError
    switch nsError.userInfo["ADEErrorCode"] as? String {
    case "app_control_input_not_connected", "not_connected":
      return "The app is no longer connected."
    case "unsupported_action", "unsupported_command":
      return "Update \(Brand.name) on the computer to read the app's log here."
    default:
      return "Couldn't read the app's log. Try again."
    }
  }

  /// `HH:mm:ss` from an ISO timestamp, or the raw value when it is not one.
  private static func clock(_ iso: String) -> String {
    let parser = ISO8601DateFormatter()
    parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let date = parser.date(from: iso) ?? ISO8601DateFormatter().date(from: iso)
    guard let date else { return iso }
    return date.formatted(.dateTime.hour(.twoDigits(amPM: .omitted)).minute(.twoDigits).second(.twoDigits))
  }
}

// MARK: - Sheet

struct AppControlLogSheet: View {
  /// One read of the app's log; nil in a preview.
  let read: (@MainActor () async throws -> AppControlLogsResult)?
  #if DEBUG
  var preview: AppControlLogsResult?
  #endif

  @Environment(\.dismiss) private var dismiss
  @StateObject private var model = AppControlLogModel()
  @State private var query = ""
  @State private var onlyProblems = false
  @State private var attempt = 0

  private var shownLines: [AppControlLogModel.Line] {
    let needle = query.trimmingCharacters(in: .whitespaces)
    return model.lines.filter { line in
      (!onlyProblems || line.level != .normal)
        && (needle.isEmpty || line.text.localizedCaseInsensitiveContains(needle))
    }
  }

  private var shownRequests: [AppControlLogsResult.FailedRequest] {
    let needle = query.trimmingCharacters(in: .whitespaces)
    guard !needle.isEmpty else { return model.requests }
    return model.requests.filter { $0.url.localizedCaseInsensitiveContains(needle) }
  }

  var body: some View {
    let lines = shownLines
    let requests = shownRequests
    NavigationStack {
      Group {
        if lines.isEmpty, requests.isEmpty {
          empty
        } else {
          List {
            if !requests.isEmpty {
              Section("Failed requests") {
                ForEach(Array(requests.enumerated()), id: \.offset) { _, request in
                  AppControlRequestRow(request: request)
                }
              }
            }
            if !lines.isEmpty {
              Section("Console") {
                ForEach(lines) { line in
                  AppControlLogLine(line: line)
                    .adeContextMenu {
                      Button("Copy line", systemImage: "doc.on.doc") { UIPasteboard.general.string = line.text }
                    }
                }
              }
            }
          }
          .listStyle(.plain)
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
              UIPasteboard.general.string = lines.map(\.text).joined(separator: "\n")
            }
            .disabled(lines.isEmpty)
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
    .task(id: attempt) {
      #if DEBUG
      if let preview {
        model.apply(preview)
        return
      }
      #endif
      guard let read else { return }
      await model.run(read: read)
    }
    .accessibilityIdentifier("AppControlLog.Sheet")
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
      ProgressView("Reading the app's log…")
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    } else if model.lines.isEmpty, model.requests.isEmpty {
      ContentUnavailableView(
        "Nothing logged yet",
        systemImage: "text.alignleft",
        description: Text("Use the app. Console lines and failed requests show here.")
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

private struct AppControlLogLine: View {
  let line: AppControlLogModel.Line

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 8) {
        Text(line.time).monospacedDigit()
        if let source = line.source {
          Text(source).lineLimit(1)
        }
      }
      .font(.caption2)
      .foregroundStyle(.secondary)
      Text(line.message)
        .font(.footnote.monospaced())
        .foregroundStyle(tint)
        .textSelection(.enabled)
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel(accessibilityText)
  }

  private var tint: Color {
    switch line.level {
    case .normal: return .primary
    case .warning: return ADEColor.warning
    case .error: return ADEColor.danger
    }
  }

  /// The level is a colour on screen, so VoiceOver says it.
  private var accessibilityText: String {
    switch line.level {
    case .normal: return line.message
    case .warning: return "Warning. \(line.message)"
    case .error: return "Error. \(line.message)"
    }
  }
}

private struct AppControlRequestRow: View {
  let request: AppControlLogsResult.FailedRequest

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 8) {
        Text(status)
          .font(.caption2.weight(.semibold).monospacedDigit())
          .foregroundStyle(ADEColor.danger)
        if let method = request.method {
          Text(method).font(.caption2.monospaced())
        }
        if let duration = request.durationMs {
          Text("\(Int(duration.rounded())) ms").font(.caption2).monospacedDigit()
        }
      }
      .foregroundStyle(.secondary)
      Text(request.url)
        .font(.footnote.monospaced())
        .lineLimit(3)
        .textSelection(.enabled)
      if let error = request.error {
        Text(error)
          .font(.caption)
          .foregroundStyle(ADEColor.danger)
      }
    }
    .accessibilityElement(children: .combine)
  }

  private var status: String {
    if let code = request.statusCode { return String(code) }
    return "Failed"
  }
}

#if DEBUG
extension AppControlLogsResult {
  /// A seeded log for the fixture screen.
  static let preview = AppControlLogsResult(
    capturedAt: "2026-12-16T10:00:00.000Z",
    pendingRequestCount: 1,
    console: [
      ConsoleLine(level: "info", message: "Renderer ready in 412 ms", source: "main.js:18", timestamp: "2026-12-16T09:59:51.000Z"),
      ConsoleLine(level: "warning", message: "Slow frame: 48 ms in Dashboard.render", source: "dashboard.js:204", timestamp: "2026-12-16T09:59:55.000Z"),
      ConsoleLine(level: "error", message: "TypeError: Cannot read properties of undefined (reading 'rows')", source: "table.js:88", timestamp: "2026-12-16T09:59:58.000Z"),
    ],
    network: [
      FailedRequest(url: "http://localhost:5173/api/projects", method: "GET", statusCode: 500, error: nil, durationMs: 84, endedAt: "2026-12-16T09:59:58.000Z"),
    ]
  )
}
#endif
