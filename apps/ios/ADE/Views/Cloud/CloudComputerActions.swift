import SwiftUI
import UIKit

// The computer actions both the lane status sheet and the computer page run
// (Clear caches, Free computer): one in-flight guard per computer across every
// screen, a background task so a long free finishes when the app leaves the
// front, and the words their confirms say.

@MainActor
final class CloudComputerActions: ObservableObject {
  static let shared = CloudComputerActions()

  /// The computers with an action running now, by instance id, from any screen.
  @Published private(set) var inFlight: Set<String> = []

  func isRunning(_ instanceId: String?) -> Bool {
    instanceId.map { inFlight.contains($0) } ?? false
  }

  /// Marks an action running on a computer; false when one already runs there.
  func begin(_ instanceId: String) -> Bool {
    inFlight.insert(instanceId).inserted
  }

  func end(_ instanceId: String) {
    inFlight.remove(instanceId)
  }

  /// Runs `body` once for a computer: nil when another action already runs on
  /// it. The app keeps running it in the background until it ends.
  func run(
    instanceId: String,
    using sync: SyncService,
    _ body: (CloudServerClient) async throws -> CloudComputerOutcome
  ) async -> CloudComputerOutcome? {
    guard begin(instanceId) else { return nil }
    var background = UIBackgroundTaskIdentifier.invalid
    background = UIApplication.shared.beginBackgroundTask(withName: "ade.cloud.computer-action") {
      UIApplication.shared.endBackgroundTask(background)
      background = .invalid
    }
    defer {
      end(instanceId)
      if background != .invalid { UIApplication.shared.endBackgroundTask(background) }
    }
    guard let client = await sync.cloudServerClient() else {
      return CloudComputerOutcome(ok: false, message: "Sign in to \(Brand.name), then try again.")
    }
    do {
      return try await body(client)
    } catch {
      CrashReporting.breadcrumb("cloud.computer_action", message: "failed", data: ["error": CrashReporting.redactedErrorDescription(error)])
      return CloudComputerOutcome(ok: false, message: cloudServerFailureMessage(error))
    }
  }
}

/// What the Clear caches and Free computer confirms say, on every screen.
enum CloudComputerActionWords {
  static func clearTitle(_ name: String) -> String { "Clear caches on \(name)?" }

  static func clearBody(awake: Bool) -> String {
    "\(awake ? "\(Brand.name) deletes" : "\(Brand.name) wakes the computer, then deletes") package and build caches. Repositories, dependencies, images and emulators stay. It measures its disk again when it's next idle."
  }

  static func freeTitle(_ name: String, mac: Bool) -> String {
    mac ? "Delete the Mac of \(name) and its drive?" : "Free the computer of \(name)?"
  }

  static func freeButton(mac: Bool) -> String { mac ? "Delete the Mac" : "Free the computer" }

  static func freeBody(mac: Bool, awake: Bool) -> String {
    if mac {
      // What costs credits and what is lost (desktop's Mac confirm).
      return "\(awake ? "\(Brand.name) pushes" : "\(Brand.name) starts the Mac (this uses credits for a few minutes), pushes") the lane's work to its branch on GitHub, then deletes the Mac and its drive. The lane, its chats and the work it pushed stay; anything else on the drive is gone. Your next message starts a new Mac."
    }
    return "\(Brand.name) pushes its work to GitHub, then removes the computer. The lane and its chats stay. Your next message makes a new computer."
  }

  static func freed(_ name: String, mac: Bool) -> String { mac ? "Deleted \(name)'s Mac" : "Freed \(name)'s computer" }
  static func kept(_ name: String, mac: Bool) -> String { mac ? "Kept \(name)'s Mac" : "Kept \(name)'s computer" }
  static func freedDetail(mac: Bool) -> String {
    mac ? "The lane and its chats stay. Your next message starts a new Mac." : "The lane and its chats stay. Your next message makes a new computer."
  }
}
