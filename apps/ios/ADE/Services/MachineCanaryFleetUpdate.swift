import Combine
import Foundation

// Canary-first "Update all" from the phone: the desktop's
// `canaryFleetUpdate.ts`, with the same rules. One machine updates first, and
// the rest wait until it is back and healthy on its target version, so a
// release that breaks a machine breaks one, not every computer at once.
//
// The rules are pure: the update call, the wait and the cancel check are
// handed in by `MachineUpdateStore`, so they are tested alone. The live wait
// (`MachineCanaryWaiter`) and the store's rollout state types live here too.

/// How the canary looks to the phone right now.
struct MachineCanaryView: Equatable {
  var live: Bool
  var version: String?
  var facts: HostUpdateFacts?
}

/// How the wait on the canary ended.
enum MachineCanaryVerdict: Equatable {
  case healthy
  case failed(String)
  case timeout(String)
  case cancelled
}

/// Where the canary stands against its own target at one moment.
enum MachineCanaryJudgement: Equatable {
  case healthy
  case failed(String)
  case pending
}

/// What a step of the rollout is doing, for the rows.
enum MachineCanaryPhase: Equatable {
  case updating
  case verifying
  /// The canary step is over; `released` when the rest is about to be sent.
  case done(released: Bool)
}

/// Work an update would stop there; nil when the machine could not say.
func machineCanaryImpactWeight(_ impact: MachineUpdateImpact) -> Int? {
  guard impact.checked else { return nil }
  return impact.chats.count * 100 + impact.cliSessions * 10 + impact.terminals
}

/// The machine to update first: the one an update would interrupt least.
/// Known-idle beats known-busy beats unknown; then name and id, so the pick is
/// stable for the same list. Nil for an empty list.
func selectMachineCanary(_ rows: [MachineUpdateConfirmation.Row]) -> MachineUpdateConfirmation.Row? {
  func weight(_ row: MachineUpdateConfirmation.Row) -> Int { machineCanaryImpactWeight(row.impact) ?? Int.max }
  return rows.min { a, b in
    if weight(a) != weight(b) { return weight(a) < weight(b) }
    let nameA = a.target.name.lowercased(), nameB = b.target.name.lowercased()
    if nameA != nameB { return nameA < nameB }
    return a.target.id < b.target.id
  }
}

/// How far before the attempt's own wait ends the canary wait gives up, so it
/// reads as a timeout rather than a failure.
let machineCanaryGraceMargin: TimeInterval = 5

/// How long the canary may take to come back: until just before its attempt's
/// own wait (`MachineUpdateAttempt.grace`) runs out. Past that the attempt
/// reads as failed, and a timeout must stay a timeout, so "Try again" waits on
/// an install that may still be landing instead of sending it twice.
/// `resumed` (that "Try again"): the rest of the install's window and a
/// moment past it, so the wait ends on the attempt's own verdict (back, or
/// failed) rather than timing out again at once.
func machineCanaryTimeout(_ attempt: MachineUpdateAttempt, now: Date, resumed: Bool = false) -> TimeInterval {
  let windowEnd = attempt.startedAt.addingTimeInterval(attempt.grace)
  if resumed { return max(0, windowEnd.timeIntervalSince(now)) + 1 }
  return max(0, windowEnd.addingTimeInterval(-machineCanaryGraceMargin).timeIntervalSince(now))
}

/// The canary against its target. Pending until it lands or fails; the update
/// rows' own rule (`describeMachineUpdateAttempt`) says when a machine that
/// came back on the old version has failed.
func judgeMachineCanary(
  attempt: MachineUpdateAttempt,
  targetVersion: String,
  view: MachineCanaryView?,
  now: Date
) -> MachineCanaryJudgement {
  guard attempt.ok else { return .failed(attempt.message) }
  let expected = attempt.pendingVersion ?? targetVersion
  if let view, view.live, let version = nonEmptyTrimmed(view.version), compareAdeVersions(version, expected) >= 0 {
    return .healthy
  }
  guard let view else { return .pending }
  if attempt.pendingVersion != nil {
    let status = describeMachineUpdateAttempt(attempt, live: view.live, version: view.version, facts: view.facts, now: now)
    return !status.inFlight && !status.ok ? .failed(status.message) : .pending
  }
  // It answered "ok" with nothing in flight, yet it is not on its target.
  if view.live { return .failed("Still on \(view.version ?? "an older version"), not \(expected).") }
  return .pending
}

/// How a rollout ended. `sent`: every machine sent an update, by fleet key.
/// `untouched`: machines never sent anything because the canary did not come
/// back healthy, or the rest was cancelled.
struct MachineCanaryFleetResult {
  enum Outcome: String {
    case single
    case completed
    case cancelled
    case canaryFailed = "canary_failed"
    case canaryTimeout = "canary_timeout"
  }

  let outcome: Outcome
  let canary: MachineUpdateConfirmation.Row?
  let sent: [String: MachineUpdateAttempt]
  let untouched: [MachineUpdateConfirmation.Row]
  let reason: String?

  /// The canary stopped the rollout; the person decides what next.
  var stoppedByCanary: Bool { outcome == .canaryFailed || outcome == .canaryTimeout }
}

struct MachineCanaryFleetDeps {
  /// Sends one machine its update and returns the attempt.
  var update: @MainActor (MachineUpdateTarget) async -> MachineUpdateAttempt
  /// Waits until the canary is back healthy, failed, timed out, or cancelled.
  var waitForHealthy: @MainActor (MachineUpdateTarget, MachineUpdateAttempt) async -> MachineCanaryVerdict
  /// The person cancelled the machines still waiting.
  var isCancelled: @MainActor () -> Bool
  var onPhase: @MainActor (MachineCanaryPhase, MachineUpdateTarget, [MachineUpdateTarget]) -> Void = { _, _, _ in }
}

/// Sends every row at once and collects each attempt by fleet key.
@MainActor
func sendMachineUpdates(
  _ rows: [MachineUpdateConfirmation.Row],
  update: @escaping @MainActor (MachineUpdateTarget) async -> MachineUpdateAttempt
) async -> [String: MachineUpdateAttempt] {
  await withTaskGroup(of: (String, MachineUpdateAttempt).self) { group in
    for row in rows {
      let target = row.target
      group.addTask { @MainActor in (target.id, await update(target)) }
    }
    var sent: [String: MachineUpdateAttempt] = [:]
    for await (id, attempt) in group { sent[id] = attempt }
    return sent
  }
}

/// Updates `rows`. One machine: sent at once, as before. Two or more: the
/// lowest-impact one goes first (`selectMachineCanary`); the rest are sent
/// together only once it is back healthy on its own target. A failed call, a
/// rollback, a timeout or a cancel leaves every other machine untouched.
/// Cancelling never interrupts the canary already sent.
@MainActor
func runMachineCanaryFleetUpdate(
  _ rows: [MachineUpdateConfirmation.Row],
  deps: MachineCanaryFleetDeps
) async -> MachineCanaryFleetResult {
  guard rows.count > 1, let canary = selectMachineCanary(rows) else {
    return MachineCanaryFleetResult(outcome: .single, canary: nil, sent: await sendMachineUpdates(rows, update: deps.update), untouched: [], reason: nil)
  }
  let rest = rows.filter { $0.id != canary.id }
  let waiting = rest.map(\.target)

  deps.onPhase(.updating, canary.target, waiting)
  let attempt = await deps.update(canary.target)
  var verdict: MachineCanaryVerdict
  if !attempt.ok {
    verdict = .failed(attempt.message)
  } else if deps.isCancelled() {
    verdict = .cancelled
  } else {
    deps.onPhase(.verifying, canary.target, waiting)
    verdict = await deps.waitForHealthy(canary.target, attempt)
    // Cancelled while a healthy verdict was landing: the rest still waits.
    if verdict == .healthy, deps.isCancelled() { verdict = .cancelled }
  }
  deps.onPhase(.done(released: verdict == .healthy), canary.target, waiting)

  var sent = [canary.id: attempt]
  switch verdict {
  case .healthy:
    sent.merge(await sendMachineUpdates(rest, update: deps.update)) { _, new in new }
    return MachineCanaryFleetResult(outcome: .completed, canary: canary, sent: sent, untouched: [], reason: nil)
  case .cancelled:
    return MachineCanaryFleetResult(outcome: .cancelled, canary: canary, sent: sent, untouched: rest, reason: nil)
  case let .failed(reason):
    return MachineCanaryFleetResult(outcome: .canaryFailed, canary: canary, sent: sent, untouched: rest, reason: reason)
  case let .timeout(reason):
    return MachineCanaryFleetResult(outcome: .canaryTimeout, canary: canary, sent: sent, untouched: rest, reason: reason)
  }
}

// MARK: - Store state and the live wait

/// A machine held until a canary is back healthy: which canary.
struct MachineCanaryWaitingOn: Equatable {
  let canaryId: String
  let canaryName: String
  /// The canary came back healthy and this machine's send is starting: too late to cancel.
  var released = false
}

/// A machine's place in a canary-first rollout: the canary (sending, or
/// verifying its health), or waiting on one. Never both.
enum MachineCanaryRole: Equatable {
  case canary(verifying: Bool)
  case waiting(MachineCanaryWaitingOn)
}

/// What a canary-first rollout says on a machine's row: the canary's step, or
/// the canary it waits for (with Cancel).
struct MachineCanaryLine: Equatable {
  let text: String
  /// The row's trailing control: short, so the machine's own name keeps its room.
  let shortText: String
  let waitingFor: MachineCanaryWaitingOn?
}

/// A rollout the canary stopped: the rest is untouched and the person decides
/// what next (Try again, or Update remaining anyway).
struct MachineCanaryStopped: Identifiable {
  let id = UUID()
  /// The surface that asked, so only that one presents the alert.
  let origin: String
  let result: MachineCanaryFleetResult

  var canaryName: String { result.canary?.target.name ?? "The first computer" }

  var title: String {
    result.outcome == .canaryTimeout
      ? "Stopped: \(canaryName) didn’t come back in time"
      : "Stopped after \(canaryName) failed to update"
  }

  var message: String {
    let count = result.untouched.count
    let left = "\(count) other \(count == 1 ? "computer was" : "computers were") left untouched."
    guard let reason = nonEmptyTrimmed(result.reason) else { return left }
    return "\(left) \(reason)"
  }
}

/// Reported to Sentry when a canary stops a rollout; grouped by outcome only,
/// never a machine, a version or the reason text.
enum MachineCanaryStopError: Error {
  case canaryFailed
  case canaryTimeout
}

/// One rollout's cancel switch: the machines still waiting on its canary are
/// not sent anything. The canary's own update, already sent, carries on.
@MainActor
final class MachineCanaryRollout {
  private(set) var cancelled = false
  /// Ends the canary wait now, when one is running.
  var onCancel: (() -> Void)?

  func cancel() {
    cancelled = true
    let end = onCancel
    onCancel = nil
    end?()
  }
}

/// Waits on the canary's own state changes, not a poll: one debounced
/// subscription to the phone's live machine state, one timer for the timeout,
/// and at most one more for the moment a brain that came back on the old
/// version has stayed up long enough to call the install failed. Every
/// subscription and timer is gone when it settles.
@MainActor
final class MachineCanaryWaiter {
  private let attempt: MachineUpdateAttempt
  private let targetVersion: String
  private let timeoutReason: String
  private let readView: () -> MachineCanaryView?
  private var continuation: CheckedContinuation<MachineCanaryVerdict, Never>?
  private var subscription: AnyCancellable?
  private var timeoutTask: Task<Void, Never>?
  private var settleTask: Task<Void, Never>?

  init(
    attempt: MachineUpdateAttempt,
    targetVersion: String,
    timeoutReason: String,
    readView: @escaping () -> MachineCanaryView?,
    continuation: CheckedContinuation<MachineCanaryVerdict, Never>
  ) {
    self.attempt = attempt
    self.targetVersion = targetVersion
    self.timeoutReason = timeoutReason
    self.readView = readView
    self.continuation = continuation
  }

  func start(changes: AnyPublisher<Void, Never>, timeout: TimeInterval) {
    subscription = changes.sink { [weak self] in self?.evaluate() }
    timeoutTask = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(max(0, timeout) * 1_000_000_000))
      guard !Task.isCancelled, let self else { return }
      // One last look: a change that landed with the timer still counts.
      switch self.judge() {
      case .healthy: self.finish(.healthy)
      case let .failed(reason): self.finish(.failed(reason))
      case .pending: self.finish(.timeout(self.timeoutReason))
      }
    }
    evaluate()
  }

  private func judge() -> MachineCanaryJudgement {
    judgeMachineCanary(attempt: attempt, targetVersion: targetVersion, view: readView(), now: Date())
  }

  private func evaluate() {
    guard continuation != nil else { return }
    switch judge() {
    case .healthy: finish(.healthy)
    case let .failed(reason): finish(.failed(reason))
    case .pending: scheduleSettleLook()
    }
  }

  /// Came back on the old version: look again when the settle window ends.
  private func scheduleSettleLook() {
    settleTask?.cancel()
    settleTask = nil
    guard let view = readView(), view.live,
          let startedAt = view.facts?.brainStartedAt, startedAt > attempt.startedAt else { return }
    let due = max(0, startedAt.addingTimeInterval(machineUpdateOldBrainSettle).timeIntervalSinceNow) + 0.25
    settleTask = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(due * 1_000_000_000))
      guard !Task.isCancelled else { return }
      self?.evaluate()
    }
  }

  func finish(_ verdict: MachineCanaryVerdict) {
    guard let continuation else { return }
    self.continuation = nil
    subscription?.cancel()
    timeoutTask?.cancel()
    settleTask?.cancel()
    continuation.resume(returning: verdict)
  }
}

/// The phone's live view of its machines for the canary wait: the focused
/// machine's main link, else the machine's roster connection. Holds both weakly.
@MainActor
struct MachineCanaryLiveState {
  weak var syncService: SyncService?
  weak var fleet: MachineFleet?

  func view(for key: String) -> MachineCanaryView? {
    guard let syncService else { return nil }
    if key == syncService.focusedMachineKey {
      return MachineCanaryView(
        live: syncService.connectionState == .connected,
        version: syncService.hostAppVersionByMachineKey[key],
        facts: syncService.hostUpdateFactsByMachineKey[key]
      )
    }
    guard let machine = fleet?.machine(for: key) else { return nil }
    return MachineCanaryView(
      live: machine.state == .live,
      version: machine.appVersion ?? syncService.hostAppVersionByMachineKey[key],
      facts: machine.updateFacts ?? syncService.hostUpdateFactsByMachineKey[key]
    )
  }

  /// Any change to the phone's live machine state, at most a few times a second.
  var changes: AnyPublisher<Void, Never> {
    var sources: [AnyPublisher<Void, Never>] = []
    if let syncService { sources.append(syncService.objectWillChange.map { _ in () }.eraseToAnyPublisher()) }
    if let fleet { sources.append(fleet.objectWillChange.map { _ in () }.eraseToAnyPublisher()) }
    // Throttled, not debounced: steady sync traffic must not starve the check.
    // `objectWillChange` fires before the change lands, so read on the next turn.
    return Publishers.MergeMany(sources)
      .throttle(for: .milliseconds(300), scheduler: DispatchQueue.main, latest: true)
      .receive(on: DispatchQueue.main)
      .eraseToAnyPublisher()
  }
}
