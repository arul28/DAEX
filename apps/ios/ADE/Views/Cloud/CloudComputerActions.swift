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
  /// Of those, the ones that sign in to DAEX again.
  @Published private(set) var signingIn: Set<String> = []

  func isRunning(_ instanceId: String?) -> Bool {
    instanceId.map { inFlight.contains($0) } ?? false
  }

  func isSigningIn(_ instanceId: String?) -> Bool {
    instanceId.map { signingIn.contains($0) } ?? false
  }

  func signIn(instanceId: String, using sync: SyncService) async -> CloudComputerOutcome? {
    guard !isRunning(instanceId) else { return nil }
    signingIn.insert(instanceId)
    defer { signingIn.remove(instanceId) }
    return await run(instanceId: instanceId, using: sync) { try await $0.signInComputer(instanceId: instanceId) }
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
    defer { end(instanceId) }
    return await cloudKeptRunning("ade.cloud.computer-action") {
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
}

/// Runs `body` to its end for as long as the system allows once the app leaves the front.
@MainActor
func cloudKeptRunning<Result>(_ name: String, _ body: @MainActor () async -> Result) async -> Result {
  var background = UIBackgroundTaskIdentifier.invalid
  background = UIApplication.shared.beginBackgroundTask(withName: name) {
    UIApplication.shared.endBackgroundTask(background)
    background = .invalid
  }
  defer {
    if background != .invalid { UIApplication.shared.endBackgroundTask(background) }
  }
  return await body()
}

/// A move left only the new computer: the account's computers, its machines (how the new one is
/// reached) and the scouts (a moved scout's home) are read again. Until the scouts are, the new
/// computer reads as nobody's, and its page would offer to delete it.
@MainActor
func cloudReadAfterMove(sync: SyncService) async {
  await sync.refreshCloudServerInstances()
  await AccountService.shared.loadMachines()
  await BotsStore.shared.reloadAfterChange()
}

/// Why a computer that holds no lane isn't deleted on its own: it is a scout's, or the phone can't
/// tell. The scouts are read again first: one may have moved there since the page was drawn.
@MainActor
func cloudScoutDeleteRefusal(instanceId: String, machineKey: String?, botId: String?) async -> String? {
  let scouts = BotsStore.shared
  await scouts.reloadAfterChange()
  if scouts.surelyNoScout(instanceId: instanceId, machineKey: machineKey, botId: botId) { return nil }
  if let scout = scouts.cloudScout(instanceId: instanceId, machineKey: machineKey) {
    return "This is \(scout.name)'s computer. To remove it, move or delete \(scout.name) in its settings."
  }
  return botId == nil
    ? "\(Brand.name) couldn't check whether this is a \(Brand.botNoun)'s computer, so nothing was deleted. Try again in a moment."
    : "This is a \(Brand.botNoun)'s computer. To remove it, move or delete the \(Brand.botNoun) in its settings."
}

/// Deletes one computer on the account and waits until the server says it is gone.
@MainActor
func cloudDeleteComputer(instanceId: String, machineKey: String?, isBorrowed: Bool, client: CloudServerClient) async throws -> CloudComputerOutcome {
  guard try await client.deleteInstanceConfirmed(instanceId) else {
    return CloudComputerOutcome(ok: false, message: "\(Brand.cloudName) took the delete but hasn't finished it yet. Check again in a minute; if the computer is still there, delete it again.")
  }
  // The account server takes a deleted computer off the account's
  // machines itself; drop this phone's copy of the row to match.
  if let machineKey { AccountService.shared.dropMachineLocally(machineKey: machineKey) }
  return CloudComputerOutcome(
    ok: true,
    message: isBorrowed
      ? CloudBorrowedDeleteWords.borrowerStays
      : "Deleted on \(Brand.cloudName) and removed from \(Brand.name)."
  )
}

/// "Sign in again" on a computer that lost its DAEX sign-in, from any screen:
/// it wakes if it rests, takes a new sign-in, and its DAEX restarts. Takes up
/// to a few minutes; a toast says how it went. `name` is the computer in a
/// sentence ("web's computer"). True once it is signed in.
@discardableResult
@MainActor
func signInCloudComputerAgain(instanceId: String, name: String, sync: SyncService) async -> Bool {
  guard !CloudComputerActions.shared.isRunning(instanceId) else { return false }
  await cloudNotePersonStart(instanceId: instanceId)
  guard let outcome = await CloudComputerActions.shared.signIn(instanceId: instanceId, using: sync) else { return false }
  if outcome.ok { ADEHaptics.success() } else { ADEHaptics.error() }
  if let url = outcome.approvalUrl { _ = await UIApplication.shared.open(url) }
  CloudLaneActions.shared.toast = ADEToastMessage(
    text: outcome.approvalUrl != nil ? "Approve the sign-in of \(name)" : outcome.ok ? "\(name) is signed in" : "Couldn't sign in \(name)",
    kind: outcome.ok ? .success : .failure,
    detail: cloudPhoneWords(outcome.message)
  )
  await sync.refreshCloudServerInstances()
  return outcome.ok && outcome.approvalUrl == nil
}

@discardableResult
@MainActor
func signInCloudComputerAgain(_ box: CloudServerInstance, sync: SyncService) async -> Bool {
  let name = box.laneName.map { "\($0)'s \(box.isMac ? "Mac" : "computer")" } ?? box.name ?? "The computer"
  return await signInCloudComputerAgain(instanceId: box.id, name: name, sync: sync)
}

/// The "Delete anyway" question of a computer kept after a failed save. One with no lane takes
/// its chats along, and what they borrowed; with a lane, the chats stay.
@MainActor
func cloudHeldDeleteBody(_ words: CloudIdleHeldWords, instanceId: String, sync: SyncService) -> String {
  guard !words.hasLane else { return words.confirmBody }
  return cloudPrependingBorrowedDelete(sync.cloudBorrowedInstances(onComputer: instanceId), subject: .computer, to: words.confirmBody)
}

/// What the Clear caches and Free computer confirms say, on every screen.
enum CloudComputerActionWords {
  static func clearTitle(_ name: String) -> String { "Clear caches on \(name)?" }

  static func clearBody(awake: Bool) -> String {
    "\(awake ? "\(Brand.name) deletes" : "\(Brand.name) wakes the computer, then deletes") package and build caches. Repositories, dependencies, images and emulators stay."
  }

  static func freeTitle(_ name: String, mac: Bool) -> String {
    mac ? "Delete the Mac of \(name) and its drive?" : "Free the computer of \(name)?"
  }

  static func freeButton(mac: Bool) -> String { mac ? "Delete the Mac" : "Free the computer" }

  static func freeBody(mac: Bool, awake: Bool) -> String {
    if mac {
      // What costs credits and what is lost (desktop's Mac confirm).
      return "\(awake ? "" : "Starts the Mac first, which uses credits for a few minutes. ")The lane's work is pushed to GitHub; anything else on the drive is gone. The lane and its chats stay."
    }
    return "\(Brand.name) pushes its work to GitHub, then removes the computer. The lane and its chats stay."
  }

  static func freed(_ name: String, mac: Bool) -> String { mac ? "Deleted \(name)'s Mac" : "Freed \(name)'s computer" }
  static func kept(_ name: String, mac: Bool) -> String { mac ? "Kept \(name)'s Mac" : "Kept \(name)'s computer" }
  static func freedDetail(mac: Bool) -> String {
    mac ? "The lane and its chats stay. Your next message starts a new Mac." : "The lane and its chats stay. Your next message makes a new computer."
  }
}
