import Foundation

// Canary-first "Update all" from the phone: the desktop's
// `canaryFleetUpdate.ts`, with the same rules. One machine updates first, and
// the rest wait until it is back and healthy on its target version, so a
// release that breaks a machine breaks one, not every computer at once.
//
// Pure orchestration: the update call, the wait and the cancel check are
// handed in by `MachineUpdateStore`, so the rules here are tested alone.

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
func machineCanaryTimeout(_ attempt: MachineUpdateAttempt, now: Date) -> TimeInterval {
  max(0, attempt.startedAt.addingTimeInterval(attempt.grace - machineCanaryGraceMargin).timeIntervalSince(now))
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
struct MachineCanaryFleetResult: Equatable {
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

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.outcome == rhs.outcome
      && lhs.canary?.id == rhs.canary?.id
      && lhs.sent == rhs.sent
      && lhs.untouched.map(\.id) == rhs.untouched.map(\.id)
      && lhs.reason == rhs.reason
  }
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
