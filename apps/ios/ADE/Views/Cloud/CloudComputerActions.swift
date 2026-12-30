import OSLog
import SwiftUI
import UIKit

private let cloudDeleteRunLog = Logger(subsystem: "com.ade.ios", category: "cloud-delete")

// The computer actions both the lane status sheet and the computer page run
// (Clear caches, sign in again): one in-flight guard per computer across every
// screen, a background task so a long one finishes when the app leaves the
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

/// Deletes one computer that holds no lane, and waits until the server says it
/// is gone. Its work is saved first; when it can't be, the person is asked.
@MainActor
func cloudDeleteComputer(instanceId: String, machineKey: String?, isBorrowed: Bool, laneOwned: Bool = false, client: CloudServerClient) async -> CloudComputerOutcome {
  switch await CloudComputerDeletion.run(client: client, instanceId: instanceId, name: isBorrowed ? "the borrowed computer" : "this computer") {
  case .gone: break
  case .kept: return CloudComputerOutcome(ok: false, message: "You kept it.")
  case .stays(let why, _): return CloudComputerOutcome(ok: false, message: why)
  }
  // The account server takes a deleted computer off the account's
  // machines itself; drop this phone's copy of the row to match.
  if let machineKey { AccountService.shared.dropMachineLocally(machineKey: machineKey) }
  let stays = laneOwned ? CloudBorrowedDeleteWords.laneBorrowerStays : CloudBorrowedDeleteWords.borrowerStays
  return CloudComputerOutcome(
    ok: true,
    message: isBorrowed
      ? stays
      : "Deleted on \(Brand.cloudName) and removed from \(Brand.name)."
  )
}

// MARK: - The account's delete of one computer

/// The controller on top of the app's screen. Nil while one appears, goes away, or is a menu.
@MainActor
func adeFrontMostController() -> UIViewController? {
  let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
  let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
  guard var front = scene?.keyWindow?.rootViewController else { return nil }
  while let next = front.presentedViewController { front = next }
  let isMenu = String(describing: type(of: front)).contains("ContextMenu")
  return isMenu || front.isBeingPresented || front.isBeingDismissed ? nil : front
}

/// Deletes a computer on the account. The server saves its work first; when it
/// can't, nothing goes and the person is asked once more.
@MainActor
enum CloudComputerDeletion {
  enum End: Equatable {
    case gone(withoutCopy: Bool)
    /// The person kept it at the last question.
    case kept
    /// `later`: nothing broke, it can't go yet.
    case stays(String, later: Bool)
  }

  private static var underWay: Set<String> = []

  static func run(
    client: CloudServerClient,
    instanceId: String,
    name: String,
    keepChats: Bool = false,
    /// Chats of it stay, so the question names what of them can be lost.
    chatsMayStay: Bool = false,
    onlyIfRestedAt: Double? = nil,
    /// The check that this delete counts on is good until then.
    onlyBefore: Date? = nil,
    ask: (_ title: String, _ message: String) async -> Bool? = { await CloudDeleteAsk.confirm(title: $0, message: $1, confirm: "Delete without a copy") }
  ) async -> End {
    guard underWay.insert(instanceId).inserted else { return .stays("It is being deleted already.", later: true) }
    defer { underWay.remove(instanceId) }
    var withoutCopy = false
    while true {
      if let onlyBefore, Date() >= onlyBefore {
        return .stays("The check of this computer is too old to delete it now, so \(Brand.name) kept it.", later: true)
      }
      do {
        // Both tries count on the same rest: a start since then refuses each of them.
        guard try await client.deleteInstanceConfirmed(instanceId, keepChats: keepChats, onlyIfRestedAt: onlyIfRestedAt, withoutCopy: withoutCopy) else {
          return .stays("\(Brand.cloudName) took the delete but hasn't finished it yet. Check again in a minute; if the computer is still there, delete it again.", later: true)
        }
        return .gone(withoutCopy: withoutCopy)
      } catch CloudServerClient.Failure.refused(let code, let message, _) where code == CloudRefusalCode.workNotSaved && !withoutCopy {
        let why = cloudPhoneWords(message) ?? "\(Brand.name) couldn't save its work."
        let chats = keepChats || chatsMayStay ? " Unsaved chats and recent messages may be lost." : ""
        switch await ask("\(Brand.name) couldn't save a copy of \(name)", "\(why) If you delete it now, work that isn't on GitHub is gone.\(chats)") {
        case true?: withoutCopy = true
        case false?: return .kept
        case nil: return .stays("\(why) Nothing was deleted.", later: false)
        }
      } catch CloudServerClient.Failure.refused(let code, let message, _)
        where CloudRefusalCode.deleteWaits.contains(code) || code == CloudRefusalCode.tryAgain || code == CloudRefusalCode.deleting {
        return .stays(cloudPhoneWords(message) ?? "It changed since the check. Delete it again to see what.", later: true)
      } catch CloudServerClient.Failure.transport {
        // The answer was lost, not the delete: the server finishes one it took.
        if await client.isGoneSoon(instanceId) { return .gone(withoutCopy: withoutCopy) }
        return .stays("\(Brand.name) didn't get an answer. The delete can still finish: look again in a minute.", later: true)
      } catch {
        cloudDeleteRunLog.notice("delete failed place=cloud error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
        return .stays(cloudServerFailureMessage(error), later: false)
      }
    }
  }
}

/// The last question about a computer whose work couldn't be saved. Its delete
/// has no sheet of its own any more, so it shows over what is on screen.
@MainActor
final class CloudDeleteAsk: UIAlertController {
  private var answer: ((Bool?) -> Void)?
  private static var last: Task<Bool?, Never>?

  /// One question at a time. Nil: it couldn't be shown, or went with no answer.
  static func confirm(title: String, message: String, confirm: String) async -> Bool? {
    let before = last
    let mine = Task { @MainActor () -> Bool? in
      _ = await before?.value
      return await show(title: title, message: message, confirm: confirm)
    }
    last = mine
    return await mine.value
  }

  private static func show(title: String, message: String, confirm: String) async -> Bool? {
    // A sheet that closes now, or an app in the background: a question there would be lost.
    var found: UIViewController?
    while found == nil {
      if UIApplication.shared.applicationState == .active { found = adeFrontMostController() }
      if found == nil {
        guard (try? await Task.sleep(for: .milliseconds(200))) != nil else { return nil }
      }
    }
    guard let front = found else { return nil }
    return await withCheckedContinuation { continuation in
      let alert = CloudDeleteAsk(title: title, message: message, preferredStyle: .alert)
      alert.answer = { continuation.resume(returning: $0) }
      alert.addAction(UIAlertAction(title: "Keep it", style: .cancel) { _ in alert.finish(false) })
      alert.addAction(UIAlertAction(title: confirm, style: .destructive) { _ in alert.finish(true) })
      front.present(alert, animated: true)
    }
  }

  private func finish(_ value: Bool?) {
    answer?(value)
    answer = nil
  }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    // A tap answers right after this. With none, what it was over closed it.
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self.finish(nil) }
  }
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

/// What the Clear caches confirm says, on every screen.
enum CloudComputerActionWords {
  static func clearTitle(_ name: String) -> String { "Clear caches on \(name)?" }

  static func clearBody(awake: Bool) -> String {
    "\(awake ? "\(Brand.name) deletes" : "\(Brand.name) wakes the computer, then deletes") package and build caches. Repositories, dependencies, images and emulators stay."
  }
}
