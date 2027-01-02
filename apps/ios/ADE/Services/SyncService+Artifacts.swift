import Foundation

// Proof (computer-use artifacts) of every ordinary chat: fetched authoritatively
// from the owning machine via `computerUse.listArtifacts` and cached per owner
// (machine + project + chat) so project/machine switches and empty local SQLite
// replicas never stall or cross-contaminate proof metadata. Scout chats keep
// their `bots.call` (`chat.listProof`) path with resting-home fallback, and
// resting/deleted cloud chats keep their no-wake saved-proof behavior.

/// Pictures a generated scene left behind are not proof; every proof list
/// leaves them out (desktop `PROOF_LISTING_ARTIFACT_FILTER`).
let workProofExcludedMetadataKind = "scene_still"

/// Whether a proof row is one every proof list leaves out.
func workProofIsExcludedFromLists(_ artifact: ComputerUseArtifactSummary) -> Bool {
  guard let json = artifact.metadataJson, json.contains(workProofExcludedMetadataKind),
        let data = json.data(using: .utf8),
        let metadata = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
  else { return false }
  return metadata["kind"] as? String == workProofExcludedMetadataKind
}

/// Identifies the machine and project (or Scout) that owns a group of chats.
/// Used to share resolved cross-chat proof citations strictly within the same
/// owning container without ever bleeding across machines or checkouts.
struct WorkChatProofContainerKey: Hashable, Sendable {
  let machineKey: String
  /// `"project:<id>"`, `"root:<normalizedRoot>"`, or `"bot:<botId>"`.
  let ownerScope: String
}

/// Identifies the exact owning machine, project (or Scout), and chat session
/// for cached proof metadata and in-flight request coalescing.
struct WorkChatProofOwnerKey: Hashable, Sendable {
  let machineKey: String
  let ownerScope: String
  let sessionId: String

  var containerKey: WorkChatProofContainerKey {
    WorkChatProofContainerKey(machineKey: machineKey, ownerScope: ownerScope)
  }
}

/// Resolved routing descriptor for reading a chat's proof from its owning machine.
struct WorkChatProofRoute: Equatable, Sendable {
  let ownerKey: WorkChatProofOwnerKey
  let isBot: Bool
  /// Target project id passed to `sendCommand` (fleet-marked when the owning
  /// machine is not the workspace owner).
  let targetProjectId: String?
  let targetProjectRootPath: String?
  /// Unmarked project id on the owning machine, when known.
  let plainProjectId: String?
}

/// Result of an owner-scoped chat proof list request.
enum WorkChatProofListFetchOutcome: Equatable {
  /// Authoritative list from the owning machine (or Scout offline fallback).
  case loaded([ComputerUseArtifactSummary])
  /// The owning machine is reachable, but does not advertise `computerUse.listArtifacts`.
  case unsupported
  /// No resolved owner route, resting cloud computer without live link, or link offline.
  case unavailable
}

/// Result of a single cited proof lookup by id on the owning machine.
enum WorkChatProofArtifactFetchOutcome: Equatable {
  case found(ComputerUseArtifactSummary)
  /// The owning machine answered authoritatively and has no proof with this id.
  case notFound
  /// The owning machine is reachable, but does not advertise `computerUse.listArtifacts`.
  case unsupported
  /// No resolved owner route, resting cloud computer without live link, or link offline.
  case unavailable
}

/// Main-actor coalesced waiter for one in-flight proof request. Individual
/// callers can cancel their own wait (e.g. a recycled SwiftUI row) without
/// aborting the shared network call for sibling callers or cache hydration.
@MainActor
private final class WorkProofCoalescedRequest<Value> {
  private var waiters: [UUID: CheckedContinuation<Value, Error>] = [:]
  private var result: Result<Value, Error>?

  func wait() async throws -> Value {
    if let result { return try result.get() }
    let id = UUID()
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        if let result {
          continuation.resume(with: result)
          return
        }
        if Task.isCancelled {
          continuation.resume(throwing: CancellationError())
          return
        }
        waiters[id] = continuation
      }
    } onCancel: {
      Task { @MainActor in
        self.cancelWaiter(id)
      }
    }
  }

  private func cancelWaiter(_ id: UUID) {
    guard let continuation = waiters.removeValue(forKey: id) else { return }
    continuation.resume(throwing: CancellationError())
  }

  func finish(_ result: Result<Value, Error>) {
    guard self.result == nil else { return }
    self.result = result
    let pending = waiters
    waiters.removeAll()
    for continuation in pending.values {
      continuation.resume(with: result)
    }
  }
}

/// Owner-scoped in-memory cache and request coalescer for chat proof metadata.
///
/// Keyed by `WorkChatProofOwnerKey` (machine + project/bot + chat) rather than
/// `SyncService.screenScope`, so cached lists and cross-chat cited references
/// survive active-project and machine switches without leaking across owners.
@MainActor
final class WorkChatProofMetadataCache {
  static let shared = WorkChatProofMetadataCache()

  struct Entry: Equatable {
    var artifacts: [ComputerUseArtifactSummary]
    var citedById: [String: ComputerUseArtifactSummary]
    /// Timestamp of the last authoritative list response from the owning machine.
    var fetchedAt: Date?
  }

  private struct ArtifactLookupKey: Hashable {
    let containerKey: WorkChatProofContainerKey
    let artifactId: String
  }

  private struct PendingListOperation {
    let request: WorkProofCoalescedRequest<WorkChatProofListFetchOutcome>
    var operation: @MainActor () async throws -> (outcome: WorkChatProofListFetchOutcome, authoritative: Bool)
  }

  private var entries: [WorkChatProofOwnerKey: Entry] = [:]
  /// Oldest use first.
  private var order: [WorkChatProofOwnerKey] = []
  /// Cross-chat artifact index scoped strictly to one `(machineKey, ownerScope)`.
  private var artifactsByContainer: [WorkChatProofContainerKey: [String: ComputerUseArtifactSummary]] = [:]
  private var containerOrder: [WorkChatProofContainerKey] = []

  private var inFlightLists: [WorkChatProofOwnerKey: WorkProofCoalescedRequest<WorkChatProofListFetchOutcome>] = [:]
  /// Single coalesced trailing refresh queued when a `force: true` signal
  /// (e.g. turn completion, reconnect, capability recovery, or user retry)
  /// arrives while an earlier list request is already in flight.
  private var pendingTrailingLists: [WorkChatProofOwnerKey: PendingListOperation] = [:]
  private var inFlightArtifacts: [ArtifactLookupKey: WorkProofCoalescedRequest<WorkChatProofArtifactFetchOutcome>] = [:]

  /// Monotonic epoch bumped on sign-out/account change so in-flight replies
  /// from a previous account can never populate the cache.
  private(set) var epoch: UInt64 = 0

  private let entryLimit: Int
  private let containerLimit: Int
  private let artifactsPerContainerLimit: Int

  init(entryLimit: Int = 160, containerLimit: Int = 64, artifactsPerContainerLimit: Int = 1000) {
    self.entryLimit = entryLimit
    self.containerLimit = containerLimit
    self.artifactsPerContainerLimit = artifactsPerContainerLimit
  }

  func cachedEntry(for key: WorkChatProofOwnerKey) -> Entry? {
    guard let entry = entries[key] else { return nil }
    touchEntry(key)
    return entry
  }

  func hasAuthoritativeList(for key: WorkChatProofOwnerKey) -> Bool {
    entries[key]?.fetchedAt != nil
  }

  func isFresh(for key: WorkChatProofOwnerKey, maxAge: TimeInterval, now: Date = Date()) -> Bool {
    guard maxAge > 0, let fetchedAt = entries[key]?.fetchedAt else { return false }
    return now.timeIntervalSince(fetchedAt) < maxAge
  }

  func hasInFlightList(for key: WorkChatProofOwnerKey) -> Bool {
    inFlightLists[key] != nil || pendingTrailingLists[key] != nil
  }

  func cachedArtifact(in containerKey: WorkChatProofContainerKey, artifactId: String) -> ComputerUseArtifactSummary? {
    guard let artifact = artifactsByContainer[containerKey]?[artifactId] else { return nil }
    touchContainer(containerKey)
    return artifact
  }

  func storeList(
    _ artifacts: [ComputerUseArtifactSummary],
    for key: WorkChatProofOwnerKey,
    authoritative: Bool,
    now: Date = Date(),
    expectedEpoch: UInt64? = nil
  ) {
    if let expectedEpoch, expectedEpoch != epoch { return }
    let previous = entries[key]
    let newIds = Set(artifacts.map(\.id))
    // Promote any previously cited proof that now belongs to this chat's own list;
    // keep cross-chat / out-of-page cited refs intact.
    var nextCited = previous?.citedById ?? [:]
    for id in newIds {
      nextCited.removeValue(forKey: id)
    }
    let nextEntry = Entry(
      artifacts: artifacts,
      citedById: nextCited,
      fetchedAt: authoritative ? now : previous?.fetchedAt
    )
    entries[key] = nextEntry
    touchEntry(key)
    trimEntriesIfNeeded()

    let containerKey = key.containerKey
    var container = artifactsByContainer[containerKey] ?? [:]
    // A dropped link invalidates cross-chat shortcuts, unless another list
    // still owns the row. The by-id route can rediscover out-of-page proofs.
    var removed = Set<String>()
    if authoritative, let previousArtifacts = previous?.artifacts {
      for old in previousArtifacts where !newIds.contains(old.id) && old.ownerId == key.sessionId {
        removed.insert(old.id)
      }
      if !removed.isEmpty {
        for (otherKey, entry) in entries where otherKey != key && otherKey.containerKey == containerKey {
          removed.subtract(entry.artifacts.lazy.map(\.id))
          if removed.isEmpty { break }
        }
        for id in removed { container.removeValue(forKey: id) }
      }
    }
    var updatedById: [String: ComputerUseArtifactSummary] = [:]
    for artifact in artifacts {
      // Without its file it is nothing to show in another chat.
      container[artifact.id] = artifact.fileIsGone == true ? nil : artifact
      updatedById[artifact.id] = artifact
    }
    storeContainer(container, for: containerKey)

    // Keep sibling chats' cross-chat cited refs in the same container in sync
    // when the owning chat refreshes an artifact's metadata or URI.
    if authoritative, !updatedById.isEmpty || !removed.isEmpty {
      for otherKey in entries.keys where otherKey != key && otherKey.containerKey == containerKey {
        guard var otherEntry = entries[otherKey], !otherEntry.citedById.isEmpty else { continue }
        var changed = false
        for (id, prior) in otherEntry.citedById {
          if removed.contains(id) || updatedById[id]?.fileIsGone == true {
            otherEntry.citedById.removeValue(forKey: id)
            changed = true
          } else if let fresh = updatedById[id], fresh != prior {
            otherEntry.citedById[id] = fresh
            changed = true
          }
        }
        if changed {
          entries[otherKey] = otherEntry
        }
      }
    }
  }

  func storeCitedArtifact(
    _ artifact: ComputerUseArtifactSummary,
    for key: WorkChatProofOwnerKey,
    expectedEpoch: UInt64? = nil
  ) {
    if let expectedEpoch, expectedEpoch != epoch { return }
    var entry = entries[key] ?? Entry(artifacts: [], citedById: [:], fetchedAt: nil)
    if let existingOwned = entry.artifacts.first(where: { $0.id == artifact.id }), existingOwned.uri == artifact.uri {
      entry.citedById.removeValue(forKey: artifact.id)
    } else {
      entry.citedById[artifact.id] = artifact
    }
    entries[key] = entry
    touchEntry(key)
    trimEntriesIfNeeded()

    let containerKey = key.containerKey
    var container = artifactsByContainer[containerKey] ?? [:]
    container[artifact.id] = artifact
    storeContainer(container, for: containerKey)
  }

  /// Drops cached proof metadata on memory warning without bumping `epoch` or
  /// cancelling in-flight proof requests/waiters. Sign-out must still use
  /// `removeAll()` so pre-signout in-flight responses are rejected.
  func trimOnMemoryWarning() {
    entries.removeAll()
    order.removeAll()
    artifactsByContainer.removeAll()
    containerOrder.removeAll()
  }

  func removeAll() {
    epoch &+= 1
    entries.removeAll()
    order.removeAll()
    artifactsByContainer.removeAll()
    containerOrder.removeAll()

    let lists = inFlightLists
    inFlightLists.removeAll()
    for request in lists.values {
      request.finish(.failure(CancellationError()))
    }
    let trailingLists = pendingTrailingLists
    pendingTrailingLists.removeAll()
    for pending in trailingLists.values {
      pending.request.finish(.failure(CancellationError()))
    }
    let lookups = inFlightArtifacts
    inFlightArtifacts.removeAll()
    for request in lookups.values {
      request.finish(.failure(CancellationError()))
    }
  }

  func coalesceList(
    for key: WorkChatProofOwnerKey,
    force: Bool = false,
    operation: @escaping @MainActor () async throws -> (outcome: WorkChatProofListFetchOutcome, authoritative: Bool)
  ) async throws -> WorkChatProofListFetchOutcome {
    if let existing = inFlightLists[key] {
      if force {
        // Never drop a final/forced signal that arrived after the in-flight
        // request was already dispatched: coalesce into one trailing read that
        // runs immediately once the active request settles.
        if var pending = pendingTrailingLists[key] {
          pending.operation = operation
          pendingTrailingLists[key] = pending
          return try await pending.request.wait()
        }
        let trailing = WorkProofCoalescedRequest<WorkChatProofListFetchOutcome>()
        pendingTrailingLists[key] = PendingListOperation(request: trailing, operation: operation)
        return try await trailing.wait()
      }
      // The leading request predates the change that queued a second read.
      // Readers arriving now need the newer answer, even if it is empty.
      return try await (pendingTrailingLists[key]?.request ?? existing).wait()
    }
    let request = WorkProofCoalescedRequest<WorkChatProofListFetchOutcome>()
    startListTask(for: key, request: request, operation: operation)
    return try await request.wait()
  }

  private func startListTask(
    for key: WorkChatProofOwnerKey,
    request: WorkProofCoalescedRequest<WorkChatProofListFetchOutcome>,
    operation: @escaping @MainActor () async throws -> (outcome: WorkChatProofListFetchOutcome, authoritative: Bool)
  ) {
    let startEpoch = epoch
    inFlightLists[key] = request
    Task { @MainActor in
      let result: Result<WorkChatProofListFetchOutcome, Error>
      var authoritativeArtifacts: [ComputerUseArtifactSummary]? = nil
      do {
        let fetched = try await operation()
        result = .success(fetched.outcome)
        if fetched.authoritative, case .loaded(let artifacts) = fetched.outcome {
          authoritativeArtifacts = artifacts
        }
      } catch {
        result = .failure(error)
      }

      guard self.epoch == startEpoch else {
        // `removeAll()` already bumped epoch, cleared caches, and cancelled waiters.
        // Never persist a stale pre-signout response into the fresh cache.
        request.finish(.failure(CancellationError()))
        return
      }

      if let artifacts = authoritativeArtifacts {
        self.storeList(artifacts, for: key, authoritative: true, expectedEpoch: startEpoch)
      }
      if self.inFlightLists[key] === request {
        self.inFlightLists.removeValue(forKey: key)
      }
      request.finish(result)

      if let trailing = self.pendingTrailingLists.removeValue(forKey: key) {
        self.startListTask(for: key, request: trailing.request, operation: trailing.operation)
      }
    }
  }

  func coalesceArtifact(
    in containerKey: WorkChatProofContainerKey,
    artifactId: String,
    ownerKey: WorkChatProofOwnerKey,
    operation: @escaping @MainActor () async throws -> WorkChatProofArtifactFetchOutcome
  ) async throws -> WorkChatProofArtifactFetchOutcome {
    let lookupKey = ArtifactLookupKey(containerKey: containerKey, artifactId: artifactId)
    if let existing = inFlightArtifacts[lookupKey] {
      return try await existing.wait()
    }
    let startEpoch = epoch
    let request = WorkProofCoalescedRequest<WorkChatProofArtifactFetchOutcome>()
    inFlightArtifacts[lookupKey] = request
    Task { @MainActor in
      let outcome: Result<WorkChatProofArtifactFetchOutcome, Error>
      do {
        outcome = .success(try await operation())
      } catch {
        outcome = .failure(error)
      }
      guard self.epoch == startEpoch else {
        request.finish(.failure(CancellationError()))
        return
      }
      if case .success(.found(let found)) = outcome {
        self.storeCitedArtifact(found, for: ownerKey, expectedEpoch: startEpoch)
      }
      if self.inFlightArtifacts[lookupKey] === request {
        self.inFlightArtifacts.removeValue(forKey: lookupKey)
      }
      request.finish(outcome)
    }
    return try await request.wait()
  }

  private func touchEntry(_ key: WorkChatProofOwnerKey) {
    if order.last == key { return }
    order.removeAll { $0 == key }
    order.append(key)
  }

  private func trimEntriesIfNeeded() {
    while order.count > entryLimit {
      let evicted = order.removeFirst()
      entries.removeValue(forKey: evicted)
    }
  }

  private func touchContainer(_ key: WorkChatProofContainerKey) {
    if containerOrder.last == key { return }
    containerOrder.removeAll { $0 == key }
    containerOrder.append(key)
  }

  private func storeContainer(_ container: [String: ComputerUseArtifactSummary], for key: WorkChatProofContainerKey) {
    var bounded = container
    if bounded.count > artifactsPerContainerLimit {
      let sorted = bounded.values.sorted { $0.createdAt > $1.createdAt }
      bounded = Dictionary(uniqueKeysWithValues: sorted.prefix(artifactsPerContainerLimit).map { ($0.id, $0) })
    }
    artifactsByContainer[key] = bounded
    touchContainer(key)
    while containerOrder.count > containerLimit {
      let evicted = containerOrder.removeFirst()
      artifactsByContainer.removeValue(forKey: evicted)
    }
  }
}

/// A connected copy of a chat's project on another computer, or another folder
/// of it on the same one. A lower `tier` is asked first.
struct WorkProofPeer: Equatable {
  let place: SyncRemoteMachineChat
  let machineName: String
  let tier: Int
  /// Names the connection: on a new one the copy is asked again.
  var link = ""
}

/// The other copy that holds a cited proof.
struct WorkProofOwner: Equatable {
  let place: SyncRemoteMachineChat
  let machineName: String
  let artifact: ComputerUseArtifactSummary
}

enum WorkProofOwnerSearch: Equatable {
  case found(WorkProofOwner)
  /// Every copy answered, and none has the proof.
  case absent
  /// These did not answer, so the proof may be there.
  case unanswered(machineNames: [String])
}

/// Which other copy of the project holds a cited proof: a Lead cites the proof
/// of a helper that ran on another computer. Kept for the account signed in
/// (`WorkProofShapes.removeAll` drops it), so the next chat that cites the proof
/// reads it there at once and asks nobody else. The desktop's `proofOwners.ts`.
@MainActor
final class WorkProofOwners {
  static let shared = WorkProofOwners()

  typealias Ask = @MainActor (WorkProofPeer) async throws -> ComputerUseArtifactSummary?

  private struct Question: Hashable {
    let place: SyncRemoteMachineChat
    let link: String
    let artifactId: String
  }

  private static let limit = 500
  /// A copy that said "no such proof" is not asked again for this long on the same connection.
  private static let absentKept: TimeInterval = 60

  private var owners: [String: WorkProofOwner] = [:]
  /// Oldest first.
  private var order: [String] = []
  private var absentAt: [Question: Date] = [:]
  private var pending: [Question: WorkProofCoalescedRequest<WorkProofOwner?>] = [:]
  private var epoch: UInt64 = 0

  func owner(of artifactId: String) -> WorkProofOwner? { owners[artifactId] }

  /// The owner is no computer of this phone any more, or its copy is the chat's
  /// own, which has no such proof: the next look searches again.
  func forget(_ artifactId: String) {
    owners.removeValue(forKey: artifactId)
    order.removeAll { $0 == artifactId }
  }

  func removeAll() {
    epoch &+= 1
    owners.removeAll()
    order.removeAll()
    absentAt.removeAll()
    let waiting = pending
    pending.removeAll()
    for request in waiting.values { request.finish(.failure(CancellationError())) }
  }

  /// Asks `peers` a tier at a time. Of the ordinary copies, one that already
  /// holds another cited proof is asked first: proofs are together.
  func find(_ artifactId: String, peers: [WorkProofPeer], ask: @escaping Ask) async throws -> WorkProofOwnerSearch {
    let holders = Set(owners.values.map(\.place))
    let tiers = Dictionary(grouping: peers) { $0.tier * 2 - ($0.tier == 1 && holders.contains($0.place) ? 1 : 0) }
    var unanswered: [String] = []
    let startEpoch = epoch
    for tier in tiers.keys.sorted() {
      try Task.checkCancellation()
      // Another account signed in: the other computers are no longer this search's to ask.
      guard epoch == startEpoch else { throw CancellationError() }
      if let owner = owners[artifactId] { return .found(owner) }
      // The first copy that has it answers for all: no wait for a slower one.
      let found = await withTaskGroup(of: (name: String, answer: Result<WorkProofOwner?, Error>).self) { group -> WorkProofOwner? in
        for peer in tiers[tier] ?? [] {
          group.addTask { @MainActor in
            do {
              return (peer.machineName, .success(try await self.answer(of: peer, artifactId: artifactId, startEpoch: startEpoch, ask: ask)))
            } catch {
              return (peer.machineName, .failure(error))
            }
          }
        }
        for await (name, answer) in group {
          switch answer {
          case .success(let owner?):
            group.cancelAll()
            return owner
          case .success(nil): break
          case .failure: if !unanswered.contains(name) { unanswered.append(name) }
          }
        }
        return nil
      }
      if let found, epoch == startEpoch { return .found(found) }
    }
    try Task.checkCancellation()
    guard epoch == startEpoch else { throw CancellationError() }
    return unanswered.isEmpty ? .absent : .unanswered(machineNames: unanswered)
  }

  private func answer(
    of peer: WorkProofPeer,
    artifactId: String,
    startEpoch: UInt64,
    ask: @escaping Ask
  ) async throws -> WorkProofOwner? {
    guard epoch == startEpoch else { throw CancellationError() }
    let question = Question(place: peer.place, link: peer.link, artifactId: artifactId)
    if let saidNoAt = absentAt[question], Date().timeIntervalSince(saidNoAt) < Self.absentKept { return nil }
    if let running = pending[question] { return try await running.wait() }
    let request = WorkProofCoalescedRequest<WorkProofOwner?>()
    pending[question] = request
    Task { @MainActor in
      var result: Result<WorkProofOwner?, Error>
      do {
        result = .success(try await ask(peer).map {
          WorkProofOwner(place: peer.place, machineName: peer.machineName, artifact: $0)
        })
      } catch {
        result = .failure(error)
      }
      // Another account signed in meanwhile: `removeAll` answered the waiters.
      guard self.epoch == startEpoch else { return }
      self.pending.removeValue(forKey: question)
      switch result {
      case .success(let owner?):
        // A faster copy has it too: its picture is on screen, so it stays the owner.
        if let held = self.owners[artifactId], held.place != owner.place { result = .success(held) } else { self.keep(owner) }
      case .success(nil):
        if self.absentAt.count >= Self.limit {
          self.absentAt = self.absentAt.filter { Date().timeIntervalSince($0.value) < Self.absentKept }
          if self.absentAt.count >= Self.limit, let oldest = self.absentAt.min(by: { $0.value < $1.value }) {
            self.absentAt.removeValue(forKey: oldest.key)
          }
        }
        self.absentAt[question] = Date()
      case .failure: break
      }
      request.finish(result)
    }
    return try await request.wait()
  }

  private func keep(_ owner: WorkProofOwner) {
    let id = owner.artifact.id
    order.removeAll { $0 == id }
    order.append(id)
    owners[id] = owner
    while order.count > Self.limit { owners.removeValue(forKey: order.removeFirst()) }
  }
}

/// What a citation says of a proof that no connected computer has. Nil when
/// every computer was asked. The desktop's `proofElsewhereSentence`.
func workProofElsewhereMessage(
  _ search: WorkProofOwnerSearch,
  awayHelpers: [String],
  away: [String]
) -> String? {
  func list(_ names: [String], _ joiner: String) -> String {
    names.count < 2 ? names.first ?? "" : names.dropLast().joined(separator: ", ") + " \(joiner) " + names[names.count - 1]
  }
  if case .unanswered(let names) = search { return "Couldn’t load this proof from \(list(names, "or"))." }
  if !awayHelpers.isEmpty {
    return "This proof may be on \(list(awayHelpers, "or")), which is not connected. It shows here once that computer is back."
  }
  guard !away.isEmpty else { return nil }
  let names = away.count > 3 ? "\(away.count) computers" : list(away, "and")
  return "None of your connected computers has this proof. \(names) \(away.count > 1 ? "are" : "is") not connected."
}

extension SyncService {
  /// Rows one proof list asks for; the broker allows up to 2,000.
  static let remoteChatProofPageSize = 500
  /// Bounded timeouts so a slow cellular RTT surfaces a Retry card without
  /// tearing down the sync socket (`disconnectOnTimeout: false`).
  static let proofListTimeoutNanoseconds: UInt64 = 12_000_000_000
  static let proofArtifactLookupTimeoutNanoseconds: UInt64 = 10_000_000_000

  /// Resolves the exact owning machine and project (or Scout) for a chat's proof.
  /// Returns nil for personal chats or when the chat's owner is not yet known.
  func chatProofRoute(for sessionId: String) -> WorkChatProofRoute? {
    let trimmed = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }

    if let botId = botChatId(for: trimmed) {
      let scope = chatCommandScope(for: trimmed)
      let marked = syncFleetParseMarkedProjectId(scope.projectId)
      let machineKey = marked?.machineKey
        ?? chatThreadKey(for: trimmed)?.machineKey
        ?? workspaceMachineKey
        ?? "bot:\(botId)"
      let ownerKey = WorkChatProofOwnerKey(
        machineKey: machineKey,
        ownerScope: "bot:\(botId)",
        sessionId: trimmed
      )
      return WorkChatProofRoute(
        ownerKey: ownerKey,
        isBot: true,
        targetProjectId: scope.projectId,
        targetProjectRootPath: scope.rootPath,
        plainProjectId: nil
      )
    }

    guard !isPersonalChatScope(sessionId: trimmed) else { return nil }

    if let remote = remoteMachineChat(sessionId: trimmed) {
      let plainProjectId = remote.projectId.trimmingCharacters(in: .whitespacesAndNewlines)
      let rootPath = syncNormalizedProjectRootScope(remote.rootPath)
      guard !remote.machineKey.isEmpty, !plainProjectId.isEmpty || rootPath != nil else { return nil }
      let ownerScope = !plainProjectId.isEmpty ? "project:\(plainProjectId)" : "root:\(rootPath!)"
      let targetProjectId: String? = remote.machineKey == workspaceMachineKey
        ? (plainProjectId.isEmpty ? nil : plainProjectId)
        : syncFleetMarkedProjectId(machineKey: remote.machineKey, projectId: plainProjectId)
      return WorkChatProofRoute(
        ownerKey: WorkChatProofOwnerKey(
          machineKey: remote.machineKey,
          ownerScope: ownerScope,
          sessionId: trimmed
        ),
        isBot: false,
        targetProjectId: targetProjectId,
        targetProjectRootPath: rootPath,
        plainProjectId: plainProjectId.isEmpty ? nil : plainProjectId
      )
    }

    let scope = chatCommandScope(for: trimmed)
    if scope.projectId != nil || scope.rootPath != nil {
      let marked = syncFleetParseMarkedProjectId(scope.projectId)
      let machineKey = marked?.machineKey
        ?? workspaceMachineKey
        ?? chatThreadKey(for: trimmed)?.machineKey
        ?? ""
      let plainProjectId = (marked?.projectId ?? scope.projectId)?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let rootPath = syncNormalizedProjectRootScope(scope.rootPath)
      guard !machineKey.isEmpty, !plainProjectId.isEmpty || rootPath != nil else { return nil }
      let ownerScope = !plainProjectId.isEmpty ? "project:\(plainProjectId)" : "root:\(rootPath!)"
      return WorkChatProofRoute(
        ownerKey: WorkChatProofOwnerKey(
          machineKey: machineKey,
          ownerScope: ownerScope,
          sessionId: trimmed
        ),
        isBot: false,
        targetProjectId: scope.projectId,
        targetProjectRootPath: rootPath,
        plainProjectId: plainProjectId.isEmpty ? nil : plainProjectId
      )
    }

    // Active project on the workspace owner: pin explicitly to the active
    // project so `computerUse.listArtifacts` never relies on the local DB
    // replica and never drifts if the user switches projects mid-request.
    guard !isAccountProjectScope else { return nil }
    let machineKey = workspaceMachineKey ?? chatThreadKey(for: trimmed)?.machineKey ?? ""
    let plainProjectId = activeProjectId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let rootPath = syncNormalizedProjectRootScope(activeProjectRootPath)
    guard !machineKey.isEmpty, !plainProjectId.isEmpty || rootPath != nil else { return nil }
    let ownerScope = !plainProjectId.isEmpty ? "project:\(plainProjectId)" : "root:\(rootPath!)"
    return WorkChatProofRoute(
      ownerKey: WorkChatProofOwnerKey(
        machineKey: machineKey,
        ownerScope: ownerScope,
        sessionId: trimmed
      ),
      isBot: false,
      targetProjectId: plainProjectId.isEmpty ? nil : plainProjectId,
      targetProjectRootPath: rootPath,
      plainProjectId: plainProjectId.isEmpty ? nil : plainProjectId
    )
  }

  /// Whether the owning machine advertises the proof list command for this chat.
  func supportsChatProofList(sessionId: String) -> Bool {
    if botChatId(for: sessionId) != nil {
      return supportsChatRemoteAction("chat.listProof", sessionId: sessionId)
    }
    return supportsChatRemoteAction("computerUse.listArtifacts", sessionId: sessionId)
  }

  /// Cached proof list for this chat's current owner, if any.
  func cachedChatProofArtifacts(sessionId: String) -> [ComputerUseArtifactSummary] {
    guard let ownerKey = chatProofRoute(for: sessionId)?.ownerKey else { return [] }
    return WorkChatProofMetadataCache.shared.cachedEntry(for: ownerKey)?.artifacts ?? []
  }

  /// Cached cross-chat cited proof map for this chat's current owner, if any.
  func cachedChatCitedProofArtifacts(sessionId: String) -> [String: ComputerUseArtifactSummary] {
    guard let ownerKey = chatProofRoute(for: sessionId)?.ownerKey else { return [:] }
    return WorkChatProofMetadataCache.shared.cachedEntry(for: ownerKey)?.citedById ?? [:]
  }

  /// Owner-scoped lookup for a cited artifact within the same `(machineKey, ownerScope)`
  /// container (supporting cross-chat proof citations with zero network RTT when
  /// already loaded by another chat of the same owner). Nil for a record whose
  /// file is gone there: another computer may have the file.
  func cachedOwnerProofArtifact(sessionId: String, artifactId: String) -> ComputerUseArtifactSummary? {
    let trimmedId = artifactId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedId.isEmpty, let ownerKey = chatProofRoute(for: sessionId)?.ownerKey else { return nil }
    if let entry = WorkChatProofMetadataCache.shared.cachedEntry(for: ownerKey) {
      if let owned = entry.artifacts.first(where: { $0.id == trimmedId }) {
        return owned.fileIsGone == true ? nil : owned
      }
      if let cited = entry.citedById[trimmedId] { return cited }
    }
    return WorkChatProofMetadataCache.shared.cachedArtifact(in: ownerKey.containerKey, artifactId: trimmedId)
  }

  /// Fetches the authoritative proof list for ANY ordinary chat from its owning
  /// machine (or a Scout's proof from its home), coalesced per `WorkChatProofOwnerKey`
  /// and stored in the owner-scoped metadata cache.
  func fetchChatProofArtifacts(
    sessionId: String,
    force: Bool = false,
    maxCacheAge: TimeInterval = 0
  ) async throws -> WorkChatProofListFetchOutcome {
    guard let route = chatProofRoute(for: sessionId) else { return .unavailable }
    let cache = WorkChatProofMetadataCache.shared
    if !force, maxCacheAge > 0, !cache.hasInFlightList(for: route.ownerKey),
       cache.isFresh(for: route.ownerKey, maxAge: maxCacheAge),
       let entry = cache.cachedEntry(for: route.ownerKey) {
      return .loaded(entry.artifacts)
    }

    return try await cache.coalesceList(for: route.ownerKey, force: force) {
      // Guard stale ownership before checking live link/capabilities or sending.
      guard self.chatProofRoute(for: route.ownerKey.sessionId)?.ownerKey == route.ownerKey else {
        return (.unavailable, false)
      }
      if route.isBot {
        do {
          let proof = try await self.fetchBotChatProof(route: route, args: [:])
          let normalized = self.normalizedChatProofList(proof)
          return (.loaded(normalized), true)
        } catch {
          // A resting or older Scout home: keep cached proof if we have it,
          // else read what this phone's own copy has (allowing empty local cache).
          if let cached = cache.cachedEntry(for: route.ownerKey) {
            return (.loaded(cached.artifacts), false)
          }
          let fallback = (try? await self.fetchComputerUseArtifacts(
            ownerKind: "chat_session",
            ownerId: route.ownerKey.sessionId
          )) ?? []
          return (.loaded(self.normalizedChatProofList(fallback)), false)
        }
      }

      // Never wake a resting or deleted DAEX Cloud computer for a proof read.
      if self.chatSendsThroughCloudAccount(sessionId: route.ownerKey.sessionId) {
        return (.unavailable, false)
      }
      guard self.chatHostHasLink(sessionId: route.ownerKey.sessionId) else {
        return (.unavailable, false)
      }
      let action = "computerUse.listArtifacts"
      guard self.supportsChatRemoteAction(action, sessionId: route.ownerKey.sessionId) else {
        return (.unsupported, false)
      }
      guard route.targetProjectId != nil else {
        return (.unavailable, false)
      }

      let response = try await self.sendCommand(
        action: action,
        args: [
          "ownerKind": "chat_session",
          "ownerId": route.ownerKey.sessionId,
          "excludeMetadataKind": workProofExcludedMetadataKind,
          // The broker's default page is 50; ask for a full chat page.
          "limit": Self.remoteChatProofPageSize,
        ],
        disconnectOnTimeout: false,
        timeoutNanoseconds: Self.proofListTimeoutNanoseconds,
        targetProjectId: route.targetProjectId,
        targetProjectRootPath: route.targetProjectRootPath,
        fallbackToActiveProjectScope: false,
        queueWhenOffline: false
      )
      let gone = try self.artifactIdsWithoutFile(response)
      let parsed = try self.decodeArtifactSummaries(
        from: response,
        ownerId: route.ownerKey.sessionId
      ).map { artifact in
        var artifact = artifact
        if gone.contains(artifact.id) { artifact.fileIsGone = true }
        return artifact
      }
      let artifacts = self.normalizedChatProofList(parsed)
      return (.loaded(artifacts), true)
    }
  }

  /// Fetches one cited proof by id from the owning machine (for cross-chat
  /// citations or proof older than the chat's list page), coalesced per
  /// `(containerKey, artifactId)` and stored in the owner-scoped cache.
  func fetchChatProofArtifact(
    sessionId: String,
    artifactId: String
  ) async throws -> WorkChatProofArtifactFetchOutcome {
    let trimmedId = artifactId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedId.isEmpty, let route = chatProofRoute(for: sessionId) else { return .unavailable }
    let cache = WorkChatProofMetadataCache.shared
    let startEpoch = cache.epoch

    if let cached = cache.cachedArtifact(in: route.ownerKey.containerKey, artifactId: trimmedId) {
      cache.storeCitedArtifact(cached, for: route.ownerKey, expectedEpoch: startEpoch)
      return .found(cached)
    }

    let outcome = try await cache.coalesceArtifact(
      in: route.ownerKey.containerKey,
      artifactId: trimmedId,
      ownerKey: route.ownerKey
    ) {
      guard self.chatProofRoute(for: route.ownerKey.sessionId)?.ownerKey == route.ownerKey else {
        return .unavailable
      }
      if route.isBot {
        let rows = try await self.fetchBotChatProof(route: route, args: ["artifactId": trimmedId])
        if let found = rows.first(where: { $0.id == trimmedId && !workProofIsExcludedFromLists($0) }) {
          return .found(found)
        }
        return .notFound
      }

      if self.chatSendsThroughCloudAccount(sessionId: route.ownerKey.sessionId) {
        return .unavailable
      }
      guard self.chatHostHasLink(sessionId: route.ownerKey.sessionId) else {
        return .unavailable
      }
      let action = "computerUse.listArtifacts"
      guard self.supportsChatRemoteAction(action, sessionId: route.ownerKey.sessionId) else {
        return .unsupported
      }
      guard route.targetProjectId != nil else {
        return .unavailable
      }

      let found = try await self.readCitedProof(
        trimmedId,
        sessionId: route.ownerKey.sessionId,
        targetProjectId: route.targetProjectId,
        targetProjectRootPath: route.targetProjectRootPath
      )
      return found.map { .found($0) } ?? .notFound
    }

    if case .found(let found) = outcome,
       chatProofRoute(for: sessionId)?.ownerKey == route.ownerKey {
      cache.storeCitedArtifact(found, for: route.ownerKey, expectedEpoch: startEpoch)
    }
    return outcome
  }

  // MARK: Proof on another computer

  /// The other copy known to hold a proof this chat cites. Nil when the chat's
  /// own copy has it, or while that computer is not one of this phone's.
  func proofOwnerElsewhere(sessionId: String, artifactId: String) -> WorkProofOwner? {
    guard let owner = WorkProofOwners.shared.owner(of: artifactId),
          let route = chatProofRoute(for: sessionId), !route.isBot,
          owner.place.machineKey != route.ownerKey.machineKey || owner.place.projectId != route.plainProjectId,
          owner.place.machineKey == workspaceMachineKey || machineFleet?.connection(for: owner.place.machineKey) != nil,
          cachedOwnerProofArtifact(sessionId: sessionId, artifactId: artifactId) == nil
    else { return nil }
    return owner
  }

  /// Looks for a cited proof that the chat's own copy does not have. Only
  /// connected computers are asked; one that is off or asleep is named in the
  /// message, never dialed and never woken. `ownFailed`: the chat's own copy gave
  /// no answer, so the message names only computers that probably have the proof.
  func findProofElsewhere(
    sessionId: String,
    artifactId: String,
    ownFailed: Bool
  ) async throws -> (owner: WorkProofOwner?, message: String?) {
    if proofOwnerElsewhere(sessionId: sessionId, artifactId: artifactId) == nil {
      WorkProofOwners.shared.forget(artifactId)
    }
    let places = proofPlacesElsewhere(for: sessionId)
    let search = try await WorkProofOwners.shared.find(artifactId, peers: places.peers) { peer in
      try await self.readCitedProof(artifactId, at: peer, sessionId: sessionId)
    }
    if case .found(let owner) = search { return (owner, nil) }
    return (nil, workProofElsewhereMessage(search, awayHelpers: places.awayHelpers, away: ownFailed ? [] : places.away))
  }

  /// Its file did not load: whether that copy now says that it has no such proof.
  /// False when it gives no answer.
  func proofWasDeleted(_ owner: WorkProofOwner, sessionId: String) async -> Bool {
    let peer = WorkProofPeer(place: owner.place, machineName: owner.machineName, tier: 0)
    do {
      return try await readCitedProof(owner.artifact.id, at: peer, sessionId: sessionId) == nil
    } catch {
      return false
    }
  }

  /// Names one link to a computer. A computer paired again counts its links from the start, so its connection is named too.
  private func proofLinkName(_ machineKey: String) -> String {
    guard let link = machineFleet?.connection(for: machineKey) else { return "" }
    return "\(link.incarnation).\(link.linkRevision)"
  }

  /// The links that a proof search can use now. A new one is a reason to ask again.
  var proofPeerLinks: Set<String> {
    var links = Set((machineFleet?.machines ?? []).filter(\.hasLink).map { machine in
      return "\(machine.machineKey)#\(proofLinkName(machine.machineKey))#\(machine.rosterAnswered)"
    })
    if let workspaceMachineKey, connectionState == .connected {
      links.insert("\(workspaceMachineKey)#\(connectionGeneration)")
    }
    return links
  }

  /// The other copies of the chat's repository, and the copies its helpers run
  /// in. A folder that only shares the name is no copy.
  private func proofPlacesElsewhere(
    for sessionId: String
  ) -> (peers: [WorkProofPeer], awayHelpers: [String], away: [String]) {
    guard let route = chatProofRoute(for: sessionId), !route.isBot else { return ([], [], []) }
    typealias Host = (key: String, name: String, live: Bool, link: String, isCloud: Bool, projects: [RemoteRosterProject])
    var hosts: [Host] = ((machineFleet?.machines ?? []) + (machineFleet?.restingCloudMachines ?? []))
      .filter { $0.machineKey != workspaceMachineKey }
      .map { machine in
        (machine.machineKey, machine.name, machine.hasLink, proofLinkName(machine.machineKey), machine.isCloud, machine.projects)
      }
    if let workspaceMachineKey {
      hosts.append((
        workspaceMachineKey, workspaceMachineDisplayName, canSendLiveRequests(),
        "\(connectionGeneration)", isCloudFleetKey(workspaceMachineKey), rosterProjectsIncludingOlderChats
      ))
    }

    let own = route.ownerKey.machineKey
    let home = hosts.first { $0.key == own }?.projects.first { $0.projectId == route.plainProjectId }
    var identity = workRepoIdentity(originUrl: home?.repoOriginUrl)
    if identity == nil, own == workspaceMachineKey, let activeProject, activeProject.id == route.plainProjectId {
      identity = workRepoIdentity(owner: activeProject.repoOwner, name: activeProject.repoName)
    }
    let gitHost = workRepoHost(originUrl: home?.repoOriginUrl)
    func isCopy(_ project: RemoteRosterProject) -> Bool {
      if let accountId = home?.accountProjectId, project.accountProjectId == accountId { return true }
      guard let identity, workRepoIdentity(originUrl: project.repoOriginUrl) == identity else { return false }
      return gitHost == nil || workRepoHost(originUrl: project.repoOriginUrl) == gitHost
    }

    // The chats below this one: its helpers, and theirs.
    var children: [String: [String]] = [:]
    for host in hosts {
      for project in host.projects {
        for chat in project.chats {
          guard let parent = workParentChatRowId(chat.orchestrationParentSessionId ?? chat.launchedBySessionId) else { continue }
          children[parent, default: []].append(chat.id)
        }
      }
    }
    var helpers = Set<String>()
    var next = children[route.ownerKey.sessionId] ?? []
    while let id = next.popLast() {
      if helpers.insert(id).inserted { next += children[id] ?? [] }
    }

    var peers: [WorkProofPeer] = []
    var awayHelpers: [String] = []
    var away: [String] = []
    for host in hosts {
      for project in host.projects where host.key != own || project.projectId != route.plainProjectId {
        let hasHelper = !helpers.isEmpty && project.chats.contains { helpers.contains($0.id) }
        guard hasHelper || isCopy(project) else { continue }
        if host.live {
          peers.append(WorkProofPeer(
            place: SyncRemoteMachineChat(machineKey: host.key, projectId: project.projectId, rootPath: project.rootPath ?? ""),
            machineName: host.name,
            // A cloud computer last: its cited pictures are read from the
            // account first, and a read is work for a computer that wants to rest.
            tier: host.isCloud ? 2 : hasHelper ? 0 : 1,
            link: host.link
          ))
        } else if host.key != own {
          if hasHelper { awayHelpers.append(host.name) } else { away.append(host.name) }
        }
      }
    }
    var seen = Set<String>()
    awayHelpers = awayHelpers.filter { seen.insert($0).inserted }
    away = away.filter { seen.insert($0).inserted }
    return (peers, awayHelpers, away)
  }

  /// Asks one other copy for a proof by id, in its own project there.
  func readCitedProof(
    _ artifactId: String,
    at peer: WorkProofPeer,
    sessionId: String
  ) async throws -> ComputerUseArtifactSummary? {
    let place = peer.place
    let onWorkspace = place.machineKey == workspaceMachineKey
    let action = "computerUse.listArtifacts"
    guard onWorkspace
      ? supportsRemoteAction(action)
      : machineFleet?.connection(for: place.machineKey)?.supportsAction(action) == true
    else {
      throw NSError(domain: "ADE", code: 17, userInfo: [
        NSLocalizedDescriptionKey: "Update \(Brand.name) on \(peer.machineName) to load proof.",
      ])
    }
    return try await readCitedProof(
      artifactId,
      sessionId: sessionId,
      targetProjectId: onWorkspace
        ? place.projectId
        : syncFleetMarkedProjectId(machineKey: place.machineKey, projectId: place.projectId),
      targetProjectRootPath: syncNormalizedProjectRootScope(place.rootPath)
    )
  }

  private func readCitedProof(
    _ artifactId: String,
    sessionId: String,
    targetProjectId: String?,
    targetProjectRootPath: String?
  ) async throws -> ComputerUseArtifactSummary? {
    let response = try await sendCommand(
      action: "computerUse.listArtifacts",
      args: [
        "artifactId": artifactId,
        "limit": 1,
        "excludeMetadataKind": workProofExcludedMetadataKind,
      ],
      disconnectOnTimeout: false,
      timeoutNanoseconds: Self.proofArtifactLookupTimeoutNanoseconds,
      targetProjectId: targetProjectId,
      targetProjectRootPath: targetProjectRootPath,
      fallbackToActiveProjectScope: false,
      queueWhenOffline: false
    )
    // A copy can hold the record of a file that is gone: another copy may still have the file.
    guard try !artifactIdsWithoutFile(response).contains(artifactId) else { return nil }
    return try decodeArtifactSummaries(from: response, ownerId: sessionId, preserveSourceOwner: true)
      .first { $0.id == artifactId && !workProofIsExcludedFromLists($0) }
  }

  /// Authoritative chat proof list from the owning machine. Nil when the host
  /// predates `computerUse.listArtifacts` or has no live owner route.
  func fetchRemoteChatComputerUseArtifacts(sessionId: String) async throws -> [ComputerUseArtifactSummary]? {
    switch try await fetchChatProofArtifacts(sessionId: sessionId, force: true) {
    case .loaded(let artifacts): return artifacts
    case .unsupported, .unavailable: return nil
    }
  }

  /// One cited proof by id, from the host that holds the chat's project. An
  /// answer can cite proof another chat there filed, or proof older than the
  /// chat's list page. Nil when the host predates the read, is unreachable, or
  /// has no such id.
  func fetchRemoteChatComputerUseArtifact(sessionId: String, artifactId: String) async throws -> ComputerUseArtifactSummary? {
    switch try await fetchChatProofArtifact(sessionId: sessionId, artifactId: artifactId) {
    case .found(let artifact): return artifact
    case .notFound, .unsupported, .unavailable: return nil
    }
  }

  private static func malformedProofListResponseError() -> NSError {
    NSError(
      domain: "ADE",
      code: 8,
      userInfo: [NSLocalizedDescriptionKey: "The machine returned an unreadable proof list."]
    )
  }

  /// Validates that a host proof-list reply is an array of JSON objects rather
  /// than silently coercing a malformed/queued/error reply into authoritative `[]`.
  private func decodeArtifactRows(_ response: Any) throws -> [[String: Any]] {
    if let rows = response as? [[String: Any]] {
      return rows
    }
    if let array = response as? [Any] {
      if array.isEmpty { return [] }
      var decoded: [[String: Any]] = []
      decoded.reserveCapacity(array.count)
      for item in array {
        guard let dict = item as? [String: Any] else {
          throw Self.malformedProofListResponseError()
        }
        decoded.append(dict)
      }
      return decoded
    }
    throw Self.malformedProofListResponseError()
  }

  /// The rows whose file the answering computer does not have.
  private func artifactIdsWithoutFile(_ response: Any) throws -> Set<String> {
    Set(try decodeArtifactRows(response).compactMap { row in
      (row["availability"] as? String ?? "available") == "available" ? nil : row["id"] as? String
    })
  }

  private func decodeArtifactSummaries(
    from response: Any,
    ownerId: String,
    ownerKind: String = "chat_session",
    preserveSourceOwner: Bool = false
  ) throws -> [ComputerUseArtifactSummary] {
    let rows = try decodeArtifactRows(response)
    let parsed = rows.compactMap {
      computerUseArtifactSummary(
        fromHostView: $0,
        ownerId: ownerId,
        ownerKind: ownerKind,
        preserveSourceOwner: preserveSourceOwner
      )
    }
    if !rows.isEmpty && parsed.isEmpty {
      throw Self.malformedProofListResponseError()
    }
    return parsed
  }

  private func normalizedChatProofList(_ artifacts: [ComputerUseArtifactSummary]) -> [ComputerUseArtifactSummary] {
    var seen = Set<String>()
    return artifacts
      .filter { !workProofIsExcludedFromLists($0) && seen.insert($0.id).inserted }
      .sorted { $0.createdAt < $1.createdAt }
  }

  /// A scout's proof is on its home, whatever project this phone has open. A
  /// resting home throws: reading never wakes it.
  private func fetchBotChatProof(route: WorkChatProofRoute, args: [String: Any]) async throws -> [ComputerUseArtifactSummary] {
    let response = try await sendCommand(
      action: chatActionName("chat.listProof", sessionId: route.ownerKey.sessionId),
      args: args,
      disconnectOnTimeout: false,
      timeoutNanoseconds: Self.proofListTimeoutNanoseconds,
      targetProjectId: route.targetProjectId,
      targetProjectRootPath: route.targetProjectRootPath,
      queueWhenOffline: false
    )
    return try decodeArtifactSummaries(
      from: response,
      ownerId: route.ownerKey.sessionId,
      preserveSourceOwner: args["artifactId"] != nil
    )
  }

  /// One `ComputerUseArtifactView` as the host's broker returns it, in the
  /// shape the replica's rows take.
  func computerUseArtifactSummary(
    fromHostView row: [String: Any],
    ownerId: String,
    ownerKind: String = "chat_session",
    preserveSourceOwner: Bool = false
  ) -> ComputerUseArtifactSummary? {
    guard let id = row["id"] as? String, !id.isEmpty,
          let uri = row["uri"] as? String
    else { return nil }
    let links = (row["links"] as? [[String: Any]]) ?? []
    let matchingLink = links.first { ($0["ownerKind"] as? String) == ownerKind && ($0["ownerId"] as? String) == ownerId }
    let fallbackLink = preserveSourceOwner ? links.first { ($0["ownerKind"] as? String) == ownerKind } : nil
    let link = matchingLink ?? fallbackLink
    let resolvedOwnerId = (matchingLink == nil && preserveSourceOwner)
      ? ((fallbackLink?["ownerId"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? ownerId)
      : ownerId
    var metadataJson: String?
    if let metadata = row["metadata"], JSONSerialization.isValidJSONObject(metadata),
       let data = try? JSONSerialization.data(withJSONObject: metadata) {
      metadataJson = String(data: data, encoding: .utf8)
    }
    return ComputerUseArtifactSummary(
      id: id,
      artifactKind: row["kind"] as? String ?? "screenshot",
      backendStyle: row["backendStyle"] as? String ?? "external_cli",
      backendName: row["backendName"] as? String ?? "",
      sourceToolName: row["sourceToolName"] as? String,
      originalType: row["originalType"] as? String,
      title: row["title"] as? String ?? "",
      description: row["description"] as? String,
      uri: uri,
      storageKind: row["storageKind"] as? String ?? "file",
      mimeType: row["mimeType"] as? String,
      metadataJson: metadataJson,
      laneId: row["laneId"] as? String,
      createdAt: row["createdAt"] as? String ?? "",
      ownerKind: ownerKind,
      ownerId: resolvedOwnerId,
      relation: link?["relation"] as? String ?? "attached_to",
      reviewState: row["reviewState"] as? String,
      workflowState: row["workflowState"] as? String,
      reviewNote: row["reviewNote"] as? String
    )
  }
}
