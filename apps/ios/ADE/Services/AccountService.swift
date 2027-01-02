import AuthenticationServices
import ClerkKit
import Combine
import Foundation
import SwiftUI
import UIKit
import os

private let accountLog = Logger(subsystem: "com.ade.ios", category: "account")

/// Build-time configuration for the account layer, sourced from Info.plist keys
/// that are populated from build settings (`CLERK_PUBLISHABLE_KEY`,
/// `ADE_ACCOUNT_DIRECTORY_BASE_URL`). Nothing here is hardcoded in source: the
/// publishable key is safe to embed (it's public) but still flows through the
/// build configuration so CI or a different Clerk instance can override it.
enum AccountConfig {
  static var clerkPublishableKey: String? {
    infoValue("ADEClerkPublishableKey")
  }

  static var directoryBaseURL: URL? {
    guard let raw = infoValue("ADEAccountDirectoryBaseURL") else { return nil }
    return URL(string: raw)
  }

  static var attentionRelayBaseURL: URL? {
    guard let raw = infoValue("ADEPushRelayBaseURL") else { return nil }
    return URL(string: raw)
  }

  /// Reads a string Info.plist value, treating empty strings and unexpanded
  /// `$(BUILD_SETTING)` placeholders as absent.
  private static func infoValue(_ key: String) -> String? {
    guard let raw = Bundle.main.object(forInfoDictionaryKey: key) as? String else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, !trimmed.hasPrefix("$(") else { return nil }
    return trimmed
  }
}

/// The signed-in identity, distilled from a ClerkKit `User` into the few fields
/// the UI renders. Provider-aware so surfaces can accent by how the user signed
/// in (Apple / Google / GitHub / Email).
struct AccountIdentity: Equatable {
  var userId: String
  var displayName: String
  var email: String?
  var imageURL: URL?
  /// Friendly provider label, e.g. "GitHub", "Google", "Apple", or "Email".
  var providerLabel: String
  /// Lowercased provider id used to resolve a brand accent, e.g. "github".
  var providerId: String

  var accent: Color {
    ADEColor.providerBrand(for: providerId)
  }
}

enum AccountAuthenticationOutcome: Equatable {
  case newAccount
  case returningUser
  case unknown
}

/// Device-local account boundary. Clerk can retain a cached user when a
/// server-side sign-out fails or while its event stream catches up. Once the
/// user signs out in ADE, that cache must not silently restore account access
/// on a later auth event or app launch. Only a successful, user-initiated
/// sign-in clears this durable suppression flag.
struct AccountLocalSignOutState {
  static let suppressionKey = "ade.account.local-sign-out-suppressed.v1"

  private let defaults: UserDefaults

  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
  }

  var isSuppressed: Bool {
    defaults.bool(forKey: Self.suppressionKey)
  }

  func suppress() {
    defaults.set(true, forKey: Self.suppressionKey)
    // Written through before the next step, so an app kill keeps it.
    defaults.synchronize()
  }

  func clearAfterInteractiveSignIn() {
    defaults.removeObject(forKey: Self.suppressionKey)
  }
}

/// A sign-out that began and whose local half did not finish. `signOut()`
/// writes it before its first step, so an app kill or a crash at any later
/// point leaves it, and the next launch finishes that sign-out
/// (`AccountService.finishInterruptedSignOutIfNeeded`). The value is the
/// account that signed out, empty when the phone did not know it.
struct AccountSignOutProgress {
  static let key = "ade.account.sign-out-in-progress.v1"

  private let defaults: UserDefaults

  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
  }

  var pendingOwnerId: String? {
    defaults.string(forKey: Self.key)
  }

  func begin(ownerId: String?) {
    defaults.set(ownerId ?? "", forKey: Self.key)
    // Written through before the first sign-out step, so an app kill keeps it.
    defaults.synchronize()
  }

  func finish() {
    defaults.removeObject(forKey: Self.key)
  }
}

/// The account a launch opens as before Clerk answers: the phone's stored
/// owner, when the data on disk is that account's. Nil while a sign-out is
/// unfinished, after a sign-out here, and when the data is not known to be the
/// owner's: those launches wait for the account.
func accountLaunchOwner(
  ownerId: String?,
  dataOwnerId: String?,
  signOutPending: Bool,
  signOutSuppressed: Bool
) -> String? {
  guard !signOutPending, !signOutSuppressed else { return nil }
  let owner = ownerId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  guard !owner.isEmpty, owner == dataOwnerId else { return nil }
  return owner
}

struct AccountDeviceOwnershipState: Codable, Equatable {
  static let maximumSafeEpoch = 9_007_199_254_740_991

  let ownershipEpoch: Int
  let ownerId: String?
}

struct AccountAttentionPresenceState: Equatable {
  private(set) var appForeground = true
  private(set) var centerVisible = false
  private(set) var visibleItemIds: [String] = []

  mutating func updateAppForeground(_ foreground: Bool) {
    appForeground = foreground
  }

  mutating func updateSurface(
    centerVisible: Bool,
    visibleItemIds: [String]
  ) {
    self.centerVisible = centerVisible
    self.visibleItemIds = Array(visibleItemIds.prefix(64))
  }

  var reportedCenterVisible: Bool {
    appForeground && centerVisible
  }

  var reportedVisibleItemIds: [String] {
    appForeground ? visibleItemIds : []
  }
}

struct AccountDeviceOwnershipStore {
  private let defaults: UserDefaults
  private let key: String
  private let durableDeviceId: () -> String?
  private let loadDurableEpoch: (String) -> Int?
  private let saveDurableEpoch: (Int, String) -> Void

  init() {
    let keychain = KeychainService()
    self.init(
      defaults: ADESharedContainer.defaults,
      key: ADESharedContainer.accountDeviceOwnershipStateKey,
      durableDeviceId: { keychain.loadDeviceId() },
      loadDurableEpoch: { keychain.loadAccountDeviceOwnershipEpoch(deviceId: $0) },
      saveDurableEpoch: {
        keychain.saveAccountDeviceOwnershipEpoch($0, deviceId: $1)
      }
    )
  }

  init(defaults: UserDefaults, key: String) {
    self.init(
      defaults: defaults,
      key: key,
      durableDeviceId: { nil },
      loadDurableEpoch: { _ in nil },
      saveDurableEpoch: { _, _ in }
    )
  }

  init(
    defaults: UserDefaults,
    key: String,
    durableDeviceId: @escaping () -> String?,
    loadDurableEpoch: @escaping (String) -> Int?,
    saveDurableEpoch: @escaping (Int, String) -> Void
  ) {
    self.defaults = defaults
    self.key = key
    self.durableDeviceId = durableDeviceId
    self.loadDurableEpoch = loadDurableEpoch
    self.saveDurableEpoch = saveDurableEpoch
  }

  var state: AccountDeviceOwnershipState {
    resolved().state
  }

  /// The state, and whether both stored copies (App Group defaults and the
  /// Keychain epoch) already hold it.
  private func resolved() -> (state: AccountDeviceOwnershipState, stored: Bool) {
    var savedState: AccountDeviceOwnershipState?
    if let data = defaults.data(forKey: key),
       let decoded = try? JSONDecoder().decode(AccountDeviceOwnershipState.self, from: data),
       Self.isValid(epoch: decoded.ownershipEpoch) {
      savedState = decoded
    }
    let sharedState = savedState ?? AccountDeviceOwnershipState(ownershipEpoch: 1, ownerId: nil)
    let deviceId = normalizedDurableDeviceId
    let durableEpoch = deviceId.flatMap(loadDurableEpoch).flatMap { Self.isValid(epoch: $0) ? $0 : nil }
    let state: AccountDeviceOwnershipState
    if let durableEpoch, durableEpoch > sharedState.ownershipEpoch {
      // App Group defaults are removed on reinstall while the Keychain device
      // identity survives. Recover the epoch high-water mark, but never infer an
      // owner from stale defaults; the next signed-in transition advances it.
      state = AccountDeviceOwnershipState(ownershipEpoch: durableEpoch, ownerId: nil)
    } else {
      state = sharedState
    }
    let stored = savedState == state && (deviceId == nil || durableEpoch == state.ownershipEpoch)
    return (state, stored)
  }

  /// Commits the account boundary before any network request is allowed to use
  /// it. Repeating the same owner is stable; every owner/nil transition
  /// advances the per-install epoch monotonically.
  @discardableResult
  func transition(to ownerId: String?) -> AccountDeviceOwnershipState {
    let normalizedOwnerId = ownerId?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedOwnerId = normalizedOwnerId?.isEmpty == false ? normalizedOwnerId : nil
    let (current, stored) = resolved()
    guard current.ownerId != resolvedOwnerId else {
      // Every Clerk auth event (each token refresh) repeats the same owner.
      // Rewriting unchanged copies cost a defaults sync and a Keychain update
      // on the main thread each time; one held it for 47 s (ADE-IOS-28).
      if !stored { persist(current) }
      return current
    }
    let nextEpoch = min(
      AccountDeviceOwnershipState.maximumSafeEpoch,
      max(1, current.ownershipEpoch) + 1
    )
    let next = AccountDeviceOwnershipState(
      ownershipEpoch: nextEpoch,
      ownerId: resolvedOwnerId
    )
    persist(next)
    return next
  }

  private func persist(_ state: AccountDeviceOwnershipState) {
    guard let data = try? JSONEncoder().encode(state) else { return }
    defaults.set(data, forKey: key)
    defaults.synchronize()
    if let deviceId = normalizedDurableDeviceId {
      saveDurableEpoch(state.ownershipEpoch, deviceId)
    }
  }

  private var normalizedDurableDeviceId: String? {
    let normalized = durableDeviceId()?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return normalized?.isEmpty == false ? normalized : nil
  }

  private static func isValid(epoch: Int) -> Bool {
    epoch > 0 && epoch <= AccountDeviceOwnershipState.maximumSafeEpoch
  }
}

/// Durable marker proving this installation still owes Relay a device
/// revocation. It deliberately stores no Clerk credential: an explicit
/// sign-out uses its live token immediately, while a later sign-in either
/// retries under the same owner or atomically transfers the device to the new
/// owner by registering it before clearing this marker.
struct PendingAccountDeviceRevocation: Codable, Equatable {
  let ownerId: String
  let deviceId: String
  let ownershipEpoch: Int
  let createdAt: Date

  private enum CodingKeys: String, CodingKey {
    case ownerId
    case deviceId
    case ownershipEpoch
    case createdAt
  }

  init(ownerId: String, deviceId: String, ownershipEpoch: Int, createdAt: Date) {
    self.ownerId = ownerId
    self.deviceId = deviceId
    self.ownershipEpoch = ownershipEpoch
    self.createdAt = createdAt
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    ownerId = try container.decode(String.self, forKey: .ownerId)
    deviceId = try container.decode(String.self, forKey: .deviceId)
    // v1 pending markers predate ownership epochs. Treat them as the oldest
    // valid epoch so the next boundary safely replaces them.
    ownershipEpoch = try container.decodeIfPresent(Int.self, forKey: .ownershipEpoch) ?? 1
    createdAt = try container.decode(Date.self, forKey: .createdAt)
  }
}

struct AccountDeviceRevocationStore {
  private let defaults: UserDefaults
  private let key: String

  init(
    defaults: UserDefaults = ADESharedContainer.defaults,
    key: String = ADESharedContainer.pendingAccountDeviceRevocationKey
  ) {
    self.defaults = defaults
    self.key = key
  }

  var pending: PendingAccountDeviceRevocation? {
    guard let data = defaults.data(forKey: key) else { return nil }
    return try? JSONDecoder().decode(PendingAccountDeviceRevocation.self, from: data)
  }

  @discardableResult
  func mark(
    ownerId: String,
    deviceId: String,
    ownershipEpoch: Int,
    now: Date = Date()
  ) -> PendingAccountDeviceRevocation? {
    let normalizedOwnerId = ownerId.trimmingCharacters(in: .whitespacesAndNewlines)
    let normalizedDeviceId = deviceId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !normalizedOwnerId.isEmpty,
          !normalizedDeviceId.isEmpty,
          ownershipEpoch > 0,
          ownershipEpoch <= AccountDeviceOwnershipState.maximumSafeEpoch else {
      return nil
    }
    // A newer boundary supersedes every older pending mutation for this
    // installation. Preserve only an equal/newer marker.
    if let existing = pending,
       existing.deviceId == normalizedDeviceId,
       existing.ownershipEpoch >= ownershipEpoch {
      return existing
    }
    let record = PendingAccountDeviceRevocation(
      ownerId: normalizedOwnerId,
      deviceId: normalizedDeviceId,
      ownershipEpoch: ownershipEpoch,
      createdAt: now
    )
    guard let data = try? JSONEncoder().encode(record) else { return nil }
    defaults.set(data, forKey: key)
    defaults.synchronize()
    return record
  }

  func clear(ifMatching record: PendingAccountDeviceRevocation? = nil) {
    if let record, pending != record { return }
    defaults.removeObject(forKey: key)
    defaults.synchronize()
  }
}

/// One optimistic acknowledgment that still needs to reach the account relay.
/// Entries are owner-scoped by `AccountAttentionPendingAckStore`, so the wire
/// shape stays limited to item state and can never cross an account boundary.
struct AccountAttentionPendingAck: Codable, Equatable, Sendable {
  let itemId: String
  let seenAt: Date?
  let dismissedAt: Date?
  let sourceRevision: Int?
  let queuedAt: Date
  let attemptCount: Int

  init(
    itemId: String,
    seenAt: Date?,
    dismissedAt: Date?,
    sourceRevision: Int?,
    queuedAt: Date = Date(),
    attemptCount: Int = 0
  ) {
    self.itemId = itemId
    self.seenAt = seenAt
    self.dismissedAt = dismissedAt
    self.sourceRevision = sourceRevision
    self.queuedAt = queuedAt
    self.attemptCount = max(0, attemptCount)
  }

  private enum CodingKeys: String, CodingKey {
    case itemId, seenAt, dismissedAt, sourceRevision, queuedAt, attemptCount
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    itemId = try container.decode(String.self, forKey: .itemId)
    seenAt = try container.decodeIfPresent(Date.self, forKey: .seenAt)
    dismissedAt = try container.decodeIfPresent(Date.self, forKey: .dismissedAt)
    sourceRevision = try container.decodeIfPresent(Int.self, forKey: .sourceRevision)
    queuedAt = try container.decodeIfPresent(Date.self, forKey: .queuedAt)
      ?? [seenAt, dismissedAt].compactMap { $0 }.max()
      ?? Date()
    attemptCount = max(
      0,
      try container.decodeIfPresent(Int.self, forKey: .attemptCount) ?? 0
    )
  }

  func merging(_ other: AccountAttentionPendingAck) -> AccountAttentionPendingAck {
    precondition(itemId == other.itemId)
    let mergedQueuedAt = max(queuedAt, other.queuedAt)
    let mergedAttemptCount: Int
    if queuedAt == other.queuedAt {
      mergedAttemptCount = max(attemptCount, other.attemptCount)
    } else {
      mergedAttemptCount = mergedQueuedAt == queuedAt ? attemptCount : other.attemptCount
    }
    return AccountAttentionPendingAck(
      itemId: itemId,
      seenAt: Self.latest(seenAt, other.seenAt),
      dismissedAt: Self.latest(dismissedAt, other.dismissedAt),
      sourceRevision: Self.latest(sourceRevision, other.sourceRevision),
      queuedAt: mergedQueuedAt,
      attemptCount: mergedAttemptCount
    )
  }

  private static func latest<Value: Comparable>(_ lhs: Value?, _ rhs: Value?) -> Value? {
    switch (lhs, rhs) {
    case (.some(let lhs), .some(let rhs)): return max(lhs, rhs)
    case (.some(let lhs), .none): return lhs
    case (.none, .some(let rhs)): return rhs
    case (.none, .none): return nil
    }
  }
}

private struct AccountAttentionPendingAckArchive: Codable {
  var entriesByOwner: [String: [AccountAttentionPendingAck]] = [:]
}

/// App Group-backed queue for account acknowledgments. Reads always normalize
/// duplicate item ids so a crash between enqueue and cleanup cannot multiply
/// relay writes on the next foreground refresh.
struct AccountAttentionPendingAckStore {
  static let maximumEntriesPerOwner = 200
  static let maximumAge: TimeInterval = 24 * 60 * 60
  static let maximumFailedAttempts = 5

  private let defaults: UserDefaults
  private let key: String

  init(
    defaults: UserDefaults = ADESharedContainer.defaults,
    key: String = ADESharedContainer.attentionPendingAcksKey
  ) {
    self.defaults = defaults
    self.key = key
  }

  func entries(for ownerId: String) -> [AccountAttentionPendingAck] {
    let ownerId = normalizedOwnerId(ownerId)
    guard !ownerId.isEmpty else { return [] }
    return Self.bounded(load().entriesByOwner[ownerId] ?? [])
  }

  func enqueue(_ entries: [AccountAttentionPendingAck], for ownerId: String) {
    let ownerId = normalizedOwnerId(ownerId)
    guard !ownerId.isEmpty, !entries.isEmpty else { return }
    var archive = load()
    archive.entriesByOwner[ownerId] = Self.bounded(
      (archive.entriesByOwner[ownerId] ?? []) + entries
    )
    save(archive)
  }

  func replace(_ entries: [AccountAttentionPendingAck], for ownerId: String) {
    let ownerId = normalizedOwnerId(ownerId)
    guard !ownerId.isEmpty else { return }
    var archive = load()
    let normalized = Self.bounded(entries)
    if normalized.isEmpty {
      archive.entriesByOwner.removeValue(forKey: ownerId)
    } else {
      archive.entriesByOwner[ownerId] = normalized
    }
    save(archive)
  }

  func remove(itemIds: Set<String>, for ownerId: String) {
    guard !itemIds.isEmpty else { return }
    replace(
      entries(for: ownerId).filter { !itemIds.contains($0.itemId) },
      for: ownerId
    )
  }

  func clear(for ownerId: String) {
    replace([], for: ownerId)
  }

  @discardableResult
  func pruneExpired(
    for ownerId: String,
    now: Date = Date()
  ) -> [AccountAttentionPendingAck] {
    let cutoff = now.addingTimeInterval(-Self.maximumAge)
    let retained = entries(for: ownerId).filter { $0.queuedAt >= cutoff }
    replace(retained, for: ownerId)
    return retained
  }

  @discardableResult
  func recordFailedAttempt(
    itemIds: Set<String>,
    for ownerId: String
  ) -> Set<String> {
    guard !itemIds.isEmpty else { return [] }
    var evicted: Set<String> = []
    let updated = entries(for: ownerId).compactMap { entry in
      guard itemIds.contains(entry.itemId) else { return entry }
      guard entry.attemptCount < Self.maximumFailedAttempts - 1 else {
        evicted.insert(entry.itemId)
        return nil
      }
      return AccountAttentionPendingAck(
        itemId: entry.itemId,
        seenAt: entry.seenAt,
        dismissedAt: entry.dismissedAt,
        sourceRevision: entry.sourceRevision,
        queuedAt: entry.queuedAt,
        attemptCount: entry.attemptCount + 1
      )
    }
    replace(updated, for: ownerId)
    return evicted
  }

  static func deduplicated(
    _ entries: [AccountAttentionPendingAck]
  ) -> [AccountAttentionPendingAck] {
    var byId: [String: AccountAttentionPendingAck] = [:]
    for entry in entries {
      let itemId = entry.itemId.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !itemId.isEmpty else { continue }
      let normalized = AccountAttentionPendingAck(
        itemId: itemId,
        seenAt: entry.seenAt,
        dismissedAt: entry.dismissedAt,
        sourceRevision: entry.sourceRevision,
        queuedAt: entry.queuedAt,
        attemptCount: entry.attemptCount
      )
      byId[itemId] = byId[itemId]?.merging(normalized) ?? normalized
    }
    return byId.values.sorted {
      if $0.queuedAt != $1.queuedAt {
        return $0.queuedAt < $1.queuedAt
      }
      return $0.itemId < $1.itemId
    }
  }

  private static func bounded(
    _ entries: [AccountAttentionPendingAck]
  ) -> [AccountAttentionPendingAck] {
    Array(deduplicated(entries).suffix(maximumEntriesPerOwner))
  }

  private func normalizedOwnerId(_ ownerId: String) -> String {
    ownerId.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private func load() -> AccountAttentionPendingAckArchive {
    guard let data = defaults.data(forKey: key),
          let archive = try? JSONDecoder().decode(
            AccountAttentionPendingAckArchive.self,
            from: data
          ) else {
      return AccountAttentionPendingAckArchive()
    }
    return archive
  }

  private func save(_ archive: AccountAttentionPendingAckArchive) {
    if archive.entriesByOwner.isEmpty {
      defaults.removeObject(forKey: key)
    } else if let data = try? JSONEncoder().encode(archive) {
      defaults.set(data, forKey: key)
    }
    defaults.synchronize()
  }
}

/// Keep token eligibility independently testable from ClerkKit. A cached Clerk
/// session is not enough: ADE must currently publish the same signed-in user
/// and must not be under a device-local sign-out boundary.
func accountSessionTokenIsAllowed(
  localSignOutSuppressed: Bool,
  phaseIsSignedIn: Bool,
  identityUserId: String?,
  clerkUserId: String?
) -> Bool {
  guard !localSignOutSuppressed, phaseIsSignedIn,
        let identityUserId, let clerkUserId else { return false }
  return identityUserId == clerkUserId
}

/// Clerk keeps the user attached to ended, expired, replaced, and revoked
/// sessions. Those cached identities are useful to Clerk's account switcher,
/// but they are not authorization for ADE account machines or Relay.
func accountSessionStatusAllowsAccess(_ status: Session.SessionStatus?) -> Bool {
  status == .active
}

func accountDeviceMutationMatchesCurrentOwnership(
  ownerId: String,
  ownershipEpoch: Int,
  state: AccountDeviceOwnershipState
) -> Bool {
  ownershipEpoch == state.ownershipEpoch && ownerId == state.ownerId
}

/// A point-in-time account authorization used by account-created pairing.
/// Pairing performs network work, so owner identity alone is insufficient: the
/// generation also changes on local sign-out and account switches, invalidating
/// every in-flight operation that started under the previous account boundary.
struct AccountPairingAuthorization: Equatable, Sendable {
  let ownerId: String
  let generation: UInt64
}

struct AccountPairingSession: Sendable {
  let authorization: AccountPairingAuthorization
  let token: String
}

private struct AccountAttentionDeviceRegistrationRequest {
  let authorization: AccountPairingAuthorization
  let deviceId: String
  let ownershipEpoch: Int
  let apnsToken: String?
  let pushToStartToken: String?
  let clearPushToStartToken: Bool
  let bundleId: String
  let apsEnvironment: String
  let preferences: [String: Any]
}

private struct AccountAttentionDevicePreferencesRequest {
  let authorization: AccountPairingAuthorization
  let deviceId: String
  let devicePreferences: [String: Any]
}

/// Serializes account device PUTs while coalescing queued refreshes to the most
/// recent request. An in-flight request is allowed to finish because Relay's
/// ownership epoch makes it harmless after an account boundary; no later PUT
/// can overtake it.
@MainActor
final class LatestAccountRegistrationQueue<Request> {
  private var inFlight: Task<Bool, Never>?
  private var pending: Request?

  func submit(
    _ request: Request,
    perform: @escaping @MainActor (Request) async -> Bool
  ) async -> Bool {
    pending = request
    if let inFlight {
      return await inFlight.value
    }
    let task = Task { @MainActor [weak self] in
      guard let self else { return false }
      var result = false
      while let request = self.pending {
        self.pending = nil
        result = await perform(request)
      }
      // This runs without an actor suspension after observing an empty queue,
      // so a new submit can never attach to a completed drain.
      self.inFlight = nil
      return result
    }
    inFlight = task
    return await task.value
  }

  func discardPending() {
    pending = nil
  }
}

struct AccountRelayTokenPolicy: Equatable {
  static let production = AccountRelayTokenPolicy(expirationBuffer: 60, skipCache: true)

  let expirationBuffer: Double
  let skipCache: Bool
}

/// Clerk completes only email links through `Clerk.handle`. It returns `false`
/// for any other callback, and the sign-in then does not finish.
struct ClerkIgnoredCallbackError: Error {}

enum AccountRelayTokenError: Error, LocalizedError {
  case authorizationChanged
  case tokenUnavailable

  var errorDescription: String? {
    switch self {
    case .authorizationChanged:
      return "The signed-in account changed while Relay was connecting."
    case .tokenUnavailable:
      return "Sign in again to connect through Relay."
    }
  }
}

func accountFreshRelaySession(
  requestedAuthorization: AccountPairingAuthorization,
  currentAuthorization: AccountPairingAuthorization?,
  token: String?
) -> AccountPairingSession? {
  guard currentAuthorization == requestedAuthorization,
        let token = token?.trimmingCharacters(in: .whitespacesAndNewlines),
        !token.isEmpty else { return nil }
  return AccountPairingSession(authorization: requestedAuthorization, token: token)
}

func accountPairingCommitIsAuthorized(
  _ authorization: AccountPairingAuthorization,
  currentGeneration: UInt64,
  localSignOutSuppressed: Bool,
  phaseIsSignedIn: Bool,
  identityUserId: String?,
  clerkUserId: String?
) -> Bool {
  authorization.generation == currentGeneration
    && authorization.ownerId == identityUserId
    && accountSessionTokenIsAllowed(
      localSignOutSuppressed: localSignOutSuppressed,
      phaseIsSignedIn: phaseIsSignedIn,
      identityUserId: identityUserId,
      clerkUserId: clerkUserId
    )
}

let ActivityPollInterval: UInt64 = 20_000_000_000
typealias AccountAttentionPollSleep = @MainActor (UInt64) async throws -> Void
typealias AccountAttentionPollSignedIn = @MainActor () -> Bool
typealias AccountAttentionPollRefresh = @MainActor () async -> Void

struct AccountAttentionAckFlushOutcome {
  var attemptedItemIds: Set<String> = []
  var staleItemIds: Set<String> = []
  var unbackedItemIds: Set<String> = []
  var failureMessage: String?
}

struct AccountAttentionAckTiming: Hashable {
  let seenAt: Date
  let dismissedAt: Date?
}

/// Drains every ready acknowledgment batch unless Relay reports an ownership
/// fence. Retryable failures are recorded per entry and do not prevent later
/// batches from making progress.
@MainActor
func flushAccountAttentionAckEntries(
  _ entries: [AccountAttentionPendingAck],
  ownerId: String,
  revisionById: [String: Int],
  store: AccountAttentionPendingAckStore,
  acknowledge: @MainActor (
    _ itemIds: [String],
    _ timing: AccountAttentionAckTiming,
    _ sourceRevisions: [String: Int]
  ) async throws -> AccountAttentionAcknowledgmentResult
) async -> AccountAttentionAckFlushOutcome {
  var outcome = AccountAttentionAckFlushOutcome()
  let grouped = Dictionary(grouping: entries) { entry in
    AccountAttentionAckTiming(
      seenAt: entry.seenAt ?? entry.dismissedAt ?? entry.queuedAt,
      dismissedAt: entry.dismissedAt
    )
  }
  for (timing, groupEntries) in grouped {
    var startIndex = 0
    while startIndex < groupEntries.count {
      let endIndex = min(startIndex + 64, groupEntries.count)
      let batch = Array(groupEntries[startIndex..<endIndex])
      let batchIds = batch.map(\.itemId)
      outcome.attemptedItemIds.formUnion(batchIds)
      let sourceRevisions = Dictionary(
        uniqueKeysWithValues: batch.compactMap { entry in
          revisionById[entry.itemId].map { (entry.itemId, $0) }
        }
      )
      do {
        let result = try await acknowledge(batchIds, timing, sourceRevisions)
        store.remove(itemIds: Set(result.applied), for: ownerId)
        outcome.staleItemIds.formUnion(result.stale)
        let reportedIds = Set(result.applied).union(result.stale)
        outcome.staleItemIds.formUnion(Set(batchIds).subtracting(reportedIds))
      } catch AccountAttentionRelayClient.RelayError.staleOwnership {
        // A 409 is an account fence, not a retryable network failure. Keep no
        // queued mutations for the rejected owner.
        store.clear(for: ownerId)
        outcome.failureMessage = AccountAttentionRelayClient.RelayError
          .staleOwnership.localizedDescription
        return outcome
      } catch {
        store.recordFailedAttempt(itemIds: Set(batchIds), for: ownerId)
        if outcome.failureMessage == nil {
          outcome.failureMessage = (error as? LocalizedError)?.errorDescription
            ?? "Couldn't sync this Activity update. It will retry automatically."
        }
        // One unreachable or rejected batch must not starve unrelated work.
        // The per-entry attempt limit above bounds persistent failures.
      }
      startIndex = endIndex
    }
  }
  return outcome
}

/// Small orchestration seam used by the service and unit tests. A stale relay
/// response gets exactly one refresh and one retry; an empty set does neither.
@MainActor
func retryAccountAttentionAcknowledgmentsOnce<Output>(
  itemIds: Set<String>,
  refresh: () async -> Void,
  retry: (Set<String>) async -> Output
) async -> Output? {
  guard !itemIds.isEmpty else { return nil }
  await refresh()
  return await retry(itemIds)
}

/// Wraps ClerkKit behind the app's `ObservableObject` convention so SwiftUI
/// surfaces observe published state instead of the `@Observable` `Clerk` type
/// directly. Owns configuration, session restore, the sign-in/out operations,
/// and loading of account machines from the directory Worker.
@MainActor
final class AccountService: ObservableObject, PublishesOnlyChanges {
  /// Set once a snapshot cursor was earned by a request that asked for agent messages.
  static let attentionCursorIncludesMessagesKey = "ade.attention.cursorIncludesMessages.v1"
  static let shared = AccountService()

  enum Phase: Equatable {
    /// No publishable key wired into the build — the account layer is inert and
    /// the app behaves exactly as before (local pairing only).
    case unconfigured
    /// Configuring ClerkKit / restoring a cached session.
    case loading
    case signedOut
    case signedIn
  }

  enum MachinesState: Equatable {
    case idle
    case loading
    case loaded
    /// No directory base URL configured (Worker not deployed yet).
    case unconfigured
    case unreachable(String)
  }

  @Published private(set) var phase: Phase = .loading
  @Published private(set) var identity: AccountIdentity?
  @Published private(set) var machines: [AccountMachine] = []
  @Published private(set) var machinesState: MachinesState = .idle
  /// True while a machine-directory read is in flight, even when `machines` already holds an earlier list.
  @Published private(set) var machinesRefreshing = false
  /// Computers this account signed out and wiped lately, from the same read as `machines`.
  @Published private(set) var machineWipes: [AccountMachineWipe] = []
  /// Machines someone chose Forget for, from the same list read, newest
  /// first. They are still signed in; "Show again" lists them once more.
  @Published private(set) var forgottenMachines: [AccountForgottenMachine] = []
  /// Computers removed from the account (`sign_out = 1`), newest first. Used to
  /// drop stale saved pairings on this phone when another client removes them.
  @Published private(set) var removedMachines: [AccountRemovedMachine] = []
  /// The list of each good read, also one equal to the list before it: the
  /// fleet acts on every read, the screens only on a change.
  let machinesRead = PassthroughSubject<[AccountMachine], Never>()

#if DEBUG
  /// `loaded`: the list reads as loaded, as after a good read (the cloud
  /// computer keys resolve only then).
  func seedPreviewMachines(_ previewMachines: [AccountMachine], loaded: Bool = false) {
    machines = previewMachines
    if loaded {
      machinesState = .loaded
      lastMachinesReadCompletedAt = Date()
      lastMachinesReadOwnerId = identity?.userId
    }
  }

  /// A fixture screen's signed-in account. Clerk is never configured there,
  /// so every path that reads `Clerk.shared` checks this and stops first.
  private(set) var isPreviewSeeded = false

  func seedPreviewSignedIn(_ previewIdentity: AccountIdentity) {
    isPreviewSeeded = true
    identity = previewIdentity
    phase = .signedIn
  }
#endif

  /// The account-directory row for a saved fleet key (`machine:<deviceId>`),
  /// matched by device identity. Nil when the key carries no identity or the
  /// directory has not listed that device.
  func machine(forFleetKey fleetKey: String?) -> AccountMachine? {
    guard let fleetKey,
          let identity = HiddenMachineStore.identity(fromFleetKey: fleetKey) else { return nil }
    return machines.first { $0.deviceId?.caseInsensitiveCompare(identity) == .orderedSame }
  }

  /// True when the directory machine list loaded for the current owner within
  /// `machineMetadataStaleGraceTTL` (120 s), including during non-forced
  /// background refreshes for the same owner. Fails closed on owner change,
  /// forced retry, failed fetch, or past the 120 s grace cap.
  private func hasVerifiedMachinesList(now: Date = Date()) -> Bool {
#if DEBUG
    if isPreviewSeeded { return machinesState == .loaded }
#endif
    guard isSignedIn,
          machinesState == .loaded,
          let ownerId = identity?.userId,
          lastMachinesReadOwnerId == ownerId,
          let completedAt = lastMachinesReadCompletedAt else { return false }
    return (0..<Self.machineMetadataStaleGraceTTL).contains(now.timeIntervalSince(completedAt))
  }

  /// Confirmed directory metadata for `fleetKey` when the current account's
  /// machine list is loaded within the bounded stale-while-revalidate window
  /// (120 s). Never returns metadata from a failed, idle, foreign-owner, or
  /// expired list.
  func verifiedMachine(forFleetKey fleetKey: String?, now: Date = Date()) -> AccountMachine? {
    guard hasVerifiedMachinesList(now: now) else { return nil }
    return machine(forFleetKey: fleetKey)
  }

  /// Confirmed directory metadata for an account `machineKey` within the
  /// bounded stale-while-revalidate window (120 s).
  func verifiedMachine(forAccountMachineKey machineKey: String?, now: Date = Date()) -> AccountMachine? {
    guard hasVerifiedMachinesList(now: now),
          let machineKey = machineKey?.trimmingCharacters(in: .whitespacesAndNewlines),
          !machineKey.isEmpty else { return nil }
    return machines.first { $0.machineKey == machineKey }
  }

  /// True when `fleetKey` was verified for the current account in a loaded list
  /// whose 120 s grace window has since expired, so UI can show `.loading` and
  /// revalidate in the background instead of treating it as permanently unknown.
  func hasStaleLoadedMachine(forFleetKey fleetKey: String?, now: Date = Date()) -> Bool {
    guard isSignedIn,
          machinesState == .loaded,
          let ownerId = identity?.userId,
          lastMachinesReadOwnerId == ownerId,
          let completedAt = lastMachinesReadCompletedAt,
          !(0..<Self.machineMetadataStaleGraceTTL).contains(now.timeIntervalSince(completedAt)) else {
      return false
    }
    return machine(forFleetKey: fleetKey) != nil
  }

  /// True when the directory machine list loaded within `machineMetadataTTL` (15 s, matching desktop).
  func hasFreshMachinesList(now: Date = Date()) -> Bool {
#if DEBUG
    if isPreviewSeeded { return machinesState == .loaded }
#endif
    guard isSignedIn,
          machinesState == .loaded,
          let ownerId = identity?.userId,
          lastMachinesReadOwnerId == ownerId,
          let completedAt = lastMachinesReadCompletedAt else { return false }
    return (0..<Self.machineMetadataTTL).contains(now.timeIntervalSince(completedAt))
  }

  /// True when `fleetKey` is present in a fresh loaded directory list.
  func hasFreshMachineMetadata(forFleetKey fleetKey: String?, now: Date = Date()) -> Bool {
    hasFreshMachinesList(now: now) && machine(forFleetKey: fleetKey) != nil
  }

  /// The account machine key of a fleet key: from the loaded list, else from
  /// the last list this account loaded. A launch that cannot reach the
  /// account still knows which saved project copy is which connected
  /// computer, so no computer counts twice.
  func accountMachineKey(forFleetKey fleetKey: String?) -> String? {
    if let machine = machine(forFleetKey: fleetKey) { return machine.machineKey }
    guard let fleetKey, let ownerId = identity?.userId else { return nil }
    return rememberedFleetKeys(ownerId: ownerId)[fleetKey]
  }

  /// The fleet key of an account machine key, which is how a notification or
  /// a link names a computer: from the loaded list, else from the last list
  /// this account loaded. A tap that starts the app knows the computer at
  /// once, before the account answers.
  func fleetKey(forAccountMachineKey machineKey: String?) -> String? {
    guard let machineKey = machineKey?.trimmingCharacters(in: .whitespacesAndNewlines), !machineKey.isEmpty else { return nil }
    if let machine = machines.first(where: { $0.machineKey == machineKey }) {
      guard let deviceId = machine.deviceId?.trimmingCharacters(in: .whitespacesAndNewlines), !deviceId.isEmpty else { return nil }
      return HiddenMachineStore.fleetKey(deviceId: deviceId)
    }
    guard machinesState != .loaded,
          let ownerId = identity?.userId ?? (phase == .loading ? Self.storedLaunchOwner() : nil)
    else { return nil }
    return rememberedFleetKeys(ownerId: ownerId).first { $0.value == machineKey }?.key
  }

  private static func fleetKeyMapDefaultsKey(ownerId: String) -> String {
    "ade.account.fleetKeyMap.v1.\(ownerId)"
  }

  private func rememberedFleetKeys(ownerId: String) -> [String: String] {
    UserDefaults.standard.dictionary(forKey: Self.fleetKeyMapDefaultsKey(ownerId: ownerId)) as? [String: String] ?? [:]
  }

  private func rememberFleetKeys(of machines: [AccountMachine], ownerId: String) {
    var map: [String: String] = [:]
    for machine in machines {
      guard let deviceId = machine.deviceId?.trimmingCharacters(in: .whitespacesAndNewlines), !deviceId.isEmpty else { continue }
      map[HiddenMachineStore.fleetKey(deviceId: deviceId)] = machine.machineKey
    }
    guard map != rememberedFleetKeys(ownerId: ownerId) else { return }
    UserDefaults.standard.set(map, forKey: Self.fleetKeyMapDefaultsKey(ownerId: ownerId))
  }

  @Published private(set) var authenticationOutcome: AccountAuthenticationOutcome = .unknown
  /// Bumped after a new account Attention snapshot is committed to the App
  /// Group. The in-app model observes this alongside SyncService revisions.
  @Published private(set) var attentionSnapshotRevision = 0
  /// Last relay acknowledgment failure. Optimistic local drawer state remains
  /// active while the durable queue waits for the next successful refresh.
  @Published private(set) var attentionAckFailure: String?
  /// Last snapshot-refresh failure. Without it an unreachable relay and a
  /// genuinely quiet account render the same empty drawer.
  @Published private(set) var attentionRefreshFailure: String?
  /// Transient, user-facing error from the last sign-in attempt.
  @Published var lastError: String?
  private var attentionWidgetsReloadedAt = Date.distantPast
  /// A widget counts the age of its answer from its last reload and says so
  /// after ten minutes, so answers with nothing new reload it this seldom.
  private static let attentionWidgetFreshnessReloadInterval: TimeInterval = 120

  private var didConfigure = false
  private var isClerkConfigured = false
  private var pendingOAuthCallbackURL: URL?
  private var eventTask: Task<Void, Never>?
  private var emailVerificationKind: AccountEmailVerificationKind?
  private let directory = AccountDirectoryClient()
  private let attentionRelay = AccountAttentionRelayClient()
  private let localSignOutState = AccountLocalSignOutState()
  private let signOutProgress = AccountSignOutProgress()
  /// The account whose data this phone holds (the local copy, the saved
  /// lists, the chat logs). Kept while a session only expires; another
  /// account that signs in first removes that data. Removed by a sign-out.
  static let localDataOwnerKey = "ade.account.local-data-owner.v1"
  private let deviceRevocationStore = AccountDeviceRevocationStore()
  private let deviceOwnershipStore = AccountDeviceOwnershipStore()
  private var pairingAuthorizationGeneration: UInt64 = 0
  private var lastRelayCredential: (ownerId: String, token: String)?
  private var attentionRefreshTask: Task<Void, Never>?
  private var attentionRefreshId: UUID?
  private var attentionPollTask: Task<Void, Never>?
  private var attentionPollGeneration = 0
  private let attentionPollSleep: AccountAttentionPollSleep
  private let attentionPollSignedInOverride: AccountAttentionPollSignedIn?
  private let attentionPollRefreshOverride: AccountAttentionPollRefresh?
  private var attentionPresenceState = AccountAttentionPresenceState()
  private let attentionPendingAckStore: AccountAttentionPendingAckStore
  private var attentionAckFlushExclusions: Set<String> = []
  private var isEndingAccountOwnership = false
  private let accountRegistrationQueue =
    LatestAccountRegistrationQueue<AccountAttentionDeviceRegistrationRequest>()
  private let accountPreferencesQueue =
    LatestAccountRegistrationQueue<AccountAttentionDevicePreferencesRequest>()
  private let deviceKeychain = KeychainService()
  private var keychainRetryObserver: NSObjectProtocol?

  var isConfigured: Bool { phase != .unconfigured }
  var isSignedIn: Bool { phase == .signedIn }
  /// This launch opened as the phone's stored owner, before Clerk answered.
  private(set) var openedAsStoredOwner = false
  /// What a screen draws: signed in, also while the session of the account the
  /// launch opened as is still being restored. Never says a request can be sent.
  var showsSignedIn: Bool { isSignedIn || (phase == .loading && openedAsStoredOwner) }
  var hasPendingAttentionDeviceRevocation: Bool {
    deviceRevocationStore.pending != nil
  }
  var attentionDeviceOwnership: AccountDeviceOwnershipState {
    deviceOwnershipStore.state
  }

  /// Stable identity used for every account Attention device endpoint, so
  /// registration, prefs, activities, and sign-out all target the same relay row.
  /// A paired computer may know this phone by an older id
  /// (`SyncService.activeHostDeviceId`); the relay matches those by push token.
  var attentionDeviceId: String {
    SyncService.shared?.deviceId
      ?? UIDevice.current.identifierForVendor?.uuidString.lowercased()
      ?? "ios-device"
  }

  init(
    attentionPollSleep: @escaping AccountAttentionPollSleep = {
      try await Task.sleep(nanoseconds: $0)
    },
    attentionPollSignedIn: AccountAttentionPollSignedIn? = nil,
    attentionPollRefresh: AccountAttentionPollRefresh? = nil,
    attentionPendingAckStore: AccountAttentionPendingAckStore = AccountAttentionPendingAckStore()
  ) {
    self.attentionPollSleep = attentionPollSleep
    self.attentionPollSignedInOverride = attentionPollSignedIn
    self.attentionPollRefreshOverride = attentionPollRefresh
    self.attentionPendingAckStore = attentionPendingAckStore
  }

  // MARK: - Lifecycle

  /// Active initial bootstrap task so concurrent callers (for example a cold
  /// silent push racing the root view's `.task`) await restoration completion
  /// instead of returning immediately while `phase` is still `.loading`.
  private var bootstrapTask: Task<Void, Never>?

  /// Configure ClerkKit once, restore any cached session, and begin observing
  /// auth events. Idempotent — safe to call from `.task` on every appearance.
  func bootstrap() async {
    if let bootstrapTask {
      await bootstrapTask.value
      return
    }
    guard !didConfigure else { return }
    didConfigure = true
    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      await self.performBootstrap()
    }
    bootstrapTask = task
    await task.value
    if bootstrapTask == task {
      bootstrapTask = nil
    }
  }

  /// The account a launch opens as (`accountLaunchOwner`), from preferences only.
  private static func storedLaunchOwner() -> String? {
    // Unit tests make many services in one process; none of them is a launch.
    guard ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil,
          AccountConfig.clerkPublishableKey != nil
    else { return nil }
    return accountLaunchOwner(
      ownerId: ADESharedContainer.readAccountDeviceOwnershipState()?.ownerId,
      dataOwnerId: UserDefaults.standard.string(forKey: localDataOwnerKey),
      signOutPending: AccountSignOutProgress().pendingOwnerId != nil,
      signOutSuppressed: AccountLocalSignOutState().isSuppressed
    )
  }

  /// One of the first steps of a launch: the lists that `openStoredOwnerAtLaunch`
  /// and the first screen need are read off the main thread, while SyncService's
  /// init opens the database. Writes nothing. A sign-out, finished or not, has
  /// no launch owner, so it starts no read.
  static func preloadStoredOwnerAtLaunch() {
#if DEBUG
    if HubAccountPreviewData.liveFixtureState != nil { return }
#endif
    guard let ownerId = storedLaunchOwner() else { return }
    AccountProjectStore.shared.preloadCache(userId: ownerId)
    BotsStore.preloadCache(owner: ownerId)
  }

  /// Decides, before the first screen, whether this launch opens as the
  /// account the phone already holds, and loads that account's saved project
  /// list. Called by SyncService's init after an interrupted sign-out finished.
  /// Reads preferences only: the keychain is too slow for the launch.
  func openStoredOwnerAtLaunch() {
#if DEBUG
    if let state = HubAccountPreviewData.liveFixtureState {
      openedAsStoredOwner = true
      // As early as a stored account's list, so a launch looks like a real one.
      HubAccountPreviewData.seed(state: state)
      return
    }
#endif
    guard phase == .loading, let ownerId = Self.storedLaunchOwner() else { return }
    openedAsStoredOwner = true
    AccountProjectStore.shared.activate(userId: ownerId, beforeSession: true)
  }

  private func performBootstrap() async {
#if DEBUG
    // `-adeLiveAccountFixture <state>`: the full app (live pairing and sync)
    // over a fixture account, so a paired dev test machine can be checked
    // against an account list with no Clerk and no account directory.
    if HubAccountPreviewData.liveFixtureState != nil {
      // The access gate never shows over a seeded account, so a launch
      // `-adePairingLink` goes to Settings, which opens it like a scanned code.
      if let raw = UserDefaults.standard.string(forKey: "adePairingLink"), !raw.isEmpty {
        SyncService.shared?.requestedPairingQrNavigation = PairingQrNavigationRequest(raw: raw)
      }
      return
    }
#endif
    guard let key = AccountConfig.clerkPublishableKey else {
      phase = .unconfigured
      ProductAnalytics.shared.captureColdStart(afterReconcilingAccount: nil)
      SessionReplay.scheduleStart()
      return
    }

    // `configure` hydrates any cached client/session synchronously and kicks a
    // background refresh; we still explicitly refresh so the first-run flow has
    // a determinate signed-in / signed-out state. Explicit `redirectConfig`
    // matches the registered `$(PRODUCT_BUNDLE_IDENTIFIER)` URL scheme in Info.plist.
    Clerk.configure(
      publishableKey: key,
      options: Clerk.Options(
        redirectConfig: .init(
          redirectUrl: Self.clerkOAuthRedirectUrl,
          callbackUrlScheme: Self.clerkOAuthCallbackScheme
        )
      )
    )
    isClerkConfigured = true
    observeAuthEvents()
    if let pendingURL = pendingOAuthCallbackURL {
      pendingOAuthCallbackURL = nil
      Task { await completeOAuthCallback(pendingURL) }
    }
    // A sign-out an app kill stopped finishes before anything reads the
    // account's data (SyncService's init ran it already when it could).
    finishInterruptedSignOutIfNeeded()
    // A cached session shows at once. With none hydrated yet, the phase stays
    // `.loading` until the refresh below answers: publishing `.signedOut` here
    // made the launch gate settle on "signed out" (it decides once), so a
    // reinstall opened on the sign-in screen while the stored session was
    // still being restored. A paired phone can still continue while loading.
    if accountSessionStatusAllowsAccess(Clerk.shared.session?.status), Clerk.shared.user != nil {
      syncFromClerk()
    } else if !localSignOutState.isSuppressed, let ownerId = deviceOwnershipStore.state.ownerId {
      // The phone has an owner but Clerk has not restored the session yet.
      // The Hub lists that account's saved projects meanwhile: with no
      // account list it falls back to every folder of every computer it
      // reaches. A refresh that answers signed out deletes the list.
      AccountProjectStore.shared.activate(userId: ownerId, beforeSession: true)
    }

    do {
      try await Clerk.shared.refreshEnvironment()
      _ = try await Clerk.shared.refreshClient()
    } catch {
      // Offline / transient — cached state (if any) still stands.
    }
    // The person signed out here, but the sign-out stopped before Clerk
    // ended its session: end it now, so the next sign-in is not refused.
    await endStaleClerkSessionIfNeeded()
    syncFromClerk()
    ProductAnalytics.shared.captureColdStart(
      afterReconcilingAccount: phase == .signedIn ? identity?.userId : nil
    )
    // After the account is reconciled, so replay starts as the right person.
    SessionReplay.scheduleStart()
  }

  private func observeAuthEvents() {
    eventTask?.cancel()
    eventTask = Task { [weak self] in
      for await _ in Clerk.shared.auth.events {
        guard let self else { return }
        self.syncFromClerk()
      }
    }
  }

  /// Recompute published state from the live Clerk instance.
  private func syncFromClerk() {
    guard didConfigure else { return }
    guard !localSignOutState.isSuppressed else {
      publishSignedOut()
      return
    }
    if accountSessionStatusAllowsAccess(Clerk.shared.session?.status),
       let user = Clerk.shared.user {
      let nextIdentity = Self.identity(from: user)
      let shouldRefreshMachines = identity?.userId != nextIdentity.userId || phase != .signedIn
      let previousOwnership = deviceOwnershipStore.state
      let previousOwnerId = previousOwnership.ownerId
      let ownerChanged = previousOwnerId != nextIdentity.userId
      let accountSwitched = ownerChanged && previousOwnerId != nil
      var switchRevocation: PendingAccountDeviceRevocation?
      var switchCredential: (ownerId: String, token: String)?
      if accountSwitched, let previousOwnerId {
        // A direct account switch is two ownership boundaries. The old
        // account's DELETE uses the unowned epoch; the new account's PUT gets
        // the following epoch, so equal-epoch foreign-owner requests can never
        // race at Relay.
        let unowned = deviceOwnershipStore.transition(to: nil)
        switchRevocation = deviceRevocationStore.mark(
          ownerId: previousOwnerId,
          deviceId: attentionDeviceId,
          ownershipEpoch: unowned.ownershipEpoch
        )
        switchCredential = lastRelayCredential
        lastRelayCredential = nil
        accountRegistrationQueue.discardPending()
        accountPreferencesQueue.discardPending()
        cancelAttentionRefresh()
        machines = []
        machineWipes = []
        forgottenMachines = []
        removedMachines = []
        machinesReadsStarted += 1
        machinesReadApplied = machinesReadsStarted
        machinesRefreshGeneration &+= 1
        machinesRefreshCount = 0
        publishIfChanged(\.machinesRefreshing, false)
        machinesState = .idle
        invalidateVerifiedMachinesMetadata()
        purgeOwnerSessionData(previousOwnerId)
        LiveActivityService.shared.prepareForAccountSignOut()
        PushNotificationService.shared.handleAccountSignOut()
      }
      deviceOwnershipStore.transition(to: nextIdentity.userId)
      // The data on disk is another account's (a sign-out that never
      // finished, or an expired session followed by another account): it
      // leaves before this account's lists load.
      let dataOwner = UserDefaults.standard.string(forKey: Self.localDataOwnerKey)
      if let dataOwner, !dataOwner.isEmpty, dataOwner != nextIdentity.userId {
        purgeOwnerLocalData(dataOwner)
        SyncService.shared?.removeFormerAccountData(keepingOwnerId: nextIdentity.userId)
      } else if dataOwner == nil {
        // Earlier builds did not record the owner, so what is on disk may be
        // left from another account's interrupted sign-out.
        SyncService.shared?.removeCachesOfUnknownOwner(keepingOwnerId: nextIdentity.userId)
        HubLayoutStore.removeAccountLayouts(keepingUserId: nextIdentity.userId)
      }
      if dataOwner != nextIdentity.userId {
        UserDefaults.standard.set(nextIdentity.userId, forKey: Self.localDataOwnerKey)
      }
      // A live signed-in owner has committed the account boundary, including
      // non-interactive Clerk session restoration.
      isEndingAccountOwnership = false
      ADEAnalyticsReviewContext.noteKnownPerson()
      if identity?.userId != nextIdentity.userId {
        invalidatePairingAuthorization()
        clearAttentionSnapshot()
        // Another account's signed-out computers are not this one's.
        machineWipes = []
        CrashReporting.setUser(accountId: nextIdentity.userId)
      }
      SyncService.shared?.removeAccountOwnedPairings(exceptOwnerId: nextIdentity.userId)
      identity = nextIdentity
      // The account's saved project list shows at once, before any read.
      AccountProjectStore.shared.activate(userId: nextIdentity.userId)
      // The account's GitHub sign-in: another account's cached token is dropped.
      GitHubAccountConnection.shared.activate(userId: nextIdentity.userId)
      // Passwords: another account's vault key leaves this device.
      PasswordsVault.shared.activate(userId: nextIdentity.userId)
      ProductAnalytics.shared.identifyAccount(nextIdentity.userId)
      SessionReplay.syncIdentity()
      if phase != .signedIn {
        phase = .signedIn
      }
      startAttentionPolling()
      if shouldRefreshMachines {
        Task {
          if accountSwitched {
            await LiveActivityService.shared.handleAccountSignOut(immediate: true)
            if let switchRevocation,
               let switchCredential,
               switchCredential.ownerId == switchRevocation.ownerId {
              await self.attemptDeviceRevocation(
                switchRevocation,
                token: switchCredential.token
              )
            }
          }
          await self.processPendingDeviceRevocationAfterSignIn()
          // Transfer/revoke this installation before slower directory and
          // snapshot hydration, minimizing any window where the prior account
          // could still target the same APNs token.
          await PushNotificationService.shared.resumeAccountRegistrationIfAuthorized()
          async let machines: Void = self.loadMachines()
          async let attention: Void = self.refreshAttentionSnapshot()
          async let projects: Void = AccountProjectStore.shared.refresh()
          _ = await (machines, attention, projects)
          await LiveActivityService.shared.handleAccountSignIn()
        }
      }
    } else {
      publishSignedOut()
    }
  }

  private func publishSignedOut() {
    isEndingAccountOwnership = true
    let previousOwnerId = identity?.userId ?? deviceOwnershipStore.state.ownerId
    let signedOutOwnership = deviceOwnershipStore.transition(to: nil)
    let cachedCredential = lastRelayCredential
    let pendingRevocation: PendingAccountDeviceRevocation?
    if !localSignOutState.isSuppressed, let previousOwnerId {
      pendingRevocation = deviceRevocationStore.mark(
        ownerId: previousOwnerId,
        deviceId: attentionDeviceId,
        ownershipEpoch: signedOutOwnership.ownershipEpoch
      )
    } else {
      pendingRevocation = nil
    }
    lastRelayCredential = nil
    accountRegistrationQueue.discardPending()
    accountPreferencesQueue.discardPending()
    if let previousOwnerId {
      // A signed-in owner is signing out: their cached chat logs go too
      // (edge case 19). Repeated signed-out publishes have no owner and keep
      // a LAN-only user's cache.
      purgeOwnerSessionData(previousOwnerId)
    }
    cancelAttentionRefresh()
    stopAttentionPolling()
    invalidatePairingAuthorization()
    SyncService.shared?.removeAccountOwnedPairings(exceptOwnerId: nil)
    identity = nil
    ProductAnalytics.shared.resetAccountIdentity()
    SessionReplay.syncIdentity()
    if previousOwnerId != nil { CrashReporting.setUser(accountId: nil) }
    machines = []
    machineWipes = []
    forgottenMachines = []
    removedMachines = []
    machinesReadsStarted += 1
    machinesReadApplied = machinesReadsStarted
    machinesRefreshGeneration &+= 1
    machinesRefreshCount = 0
    publishIfChanged(\.machinesRefreshing, false)
    machinesState = .idle
    machinesLoadTask?.cancel()
    machinesLoadTask = nil
    invalidateVerifiedMachinesMetadata()
    AccountConditionalETagCache.shared.removeAll()
    // An owner signing out takes the saved project list with them.
    AccountProjectStore.shared.deactivate(deletingCacheOf: previousOwnerId)
    GitHubAccountConnection.shared.deactivate()
    // Passwords: the vault key and every opened item leave this device.
    PasswordsVault.shared.deactivate()
    phase = .signedOut
    clearAttentionSnapshot()
    LiveActivityService.shared.prepareForAccountSignOut()
    PushNotificationService.shared.handleAccountSignOut()
    Task {
      await LiveActivityService.shared.handleAccountSignOut(immediate: true)
      if let pendingRevocation,
         let cachedCredential,
         cachedCredential.ownerId == pendingRevocation.ownerId {
        await self.attemptDeviceRevocation(
          pendingRevocation,
          token: cachedCredential.token
        )
      }
    }
  }

  private func invalidatePairingAuthorization() {
    pairingAuthorizationGeneration &+= 1
  }

  /// What an owner's session leaves on this phone that goes when the session
  /// ends, also when it only expired: pending acknowledgements, the fleet key
  /// map, the cached chat logs, the other computers' roster links, the cloud
  /// lane names, the last computer per account project, and the Hub
  /// composer's last project and lane.
  private func purgeOwnerSessionData(_ ownerId: String) {
    machinesLoadTask?.cancel()
    machinesLoadTask = nil
    invalidateVerifiedMachinesMetadata()
    AccountConditionalETagCache.shared.removeAll()
    attentionPendingAckStore.clear(for: ownerId)
    UserDefaults.standard.removeObject(forKey: Self.fleetKeyMapDefaultsKey(ownerId: ownerId))
    // What the screens last showed was read with this account's session.
    removeSavedScreens()
    SyncService.shared?.chatThreadRegistry.purgeAll()
    SyncService.shared?.machineFleet?.reset()
    // Reset account-owned caches directly even if `machineFleet` is not yet
    // attached (e.g., cold-launch race) or `SyncService.shared` is nil.
    SyncService.shared?.clearCloudServerCache()
    AccountSessionEdits().save()
    AccountCloudLaunchStore.shared.reset()
    AccountCloudStore.shared.reset()
    ApiConnectionsStore.shared.reset()
    CloudAtRestStore.shared.reset()
    AccountLinearCache.shared.reset()
    BotsStore.shared.reset()
    VoiceCallCenter.shared.accountLeft()
    LaneMoveRuns.shared.reset()
    WorkMcpAppCache.reset()
    WorkFreeModelsStatusStore.shared.reset()
    HubPhoneHiddenList.shared.clear(scope: ownerId)
    UserDefaults.standard.removeObject(forKey: CloudLaneComputerLabels.defaultsKey)
    UserDefaults.standard.removeObject(forKey: StartOnMemory.defaultsKey)
    HubComposerLiveSelection.shared.keptPick = nil
    HubLayoutStore.removeAccountLayout(userId: ownerId)
  }

  /// Everything of a former owner, for a sign-out that did not finish or an
  /// account change: the session data, the saved project list, the GitHub
  /// sign-in, the passwords key and the account Activity feed. The local copy
  /// and the computers are `SyncService.removeFormerAccountData`.
  private func purgeOwnerLocalData(_ ownerId: String) {
    purgeOwnerSessionData(ownerId)
    AccountProjectStore.shared.deactivate(deletingCacheOf: ownerId)
    GitHubAccountConnection.shared.deactivate()
    PasswordsVault.shared.deactivate()
    clearAttentionSnapshot()
  }

  /// Finishes the local half of a sign-out that an app kill or a crash
  /// stopped (`AccountSignOutProgress`), as `signOut()` does it: the account's
  /// computers, the local copy, the caches and the account's saved data
  /// leave, and the phone stays signed out. Runs before the first connect
  /// (SyncService's init) and again at bootstrap; it does nothing without
  /// the marker. The Clerk half is `endStaleClerkSessionIfNeeded`.
  func finishInterruptedSignOutIfNeeded() {
    guard let pending = signOutProgress.pendingOwnerId else { return }
    // First, also when the local copy cannot be reached yet: no cached Clerk
    // session may sign this phone back in while the sign-out is unfinished.
    isEndingAccountOwnership = true
    localSignOutState.suppress()
    accountRegistrationQueue.discardPending()
    accountPreferencesQueue.discardPending()
    // The marker stays until the local copy is cleared (SyncService's init
    // runs this again).
    guard let sync = SyncService.shared else { return }
    let ownerId = [
      pending,
      identity?.userId,
      deviceOwnershipStore.state.ownerId,
      UserDefaults.standard.string(forKey: Self.localDataOwnerKey),
    ].lazy.compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.first { !$0.isEmpty }
    if let ownerId {
      purgeOwnerLocalData(ownerId)
      // The device's push registration for that account is removed once a
      // session can prove it (`endStaleClerkSessionIfNeeded`, or that
      // account's next sign-in).
      let unowned = deviceOwnershipStore.transition(to: nil)
      if deviceRevocationStore.pending == nil {
        _ = deviceRevocationStore.mark(
          ownerId: ownerId,
          deviceId: attentionDeviceId,
          ownershipEpoch: unowned.ownershipEpoch
        )
      }
    }
    // The interrupted step was a sign-out, so every saved computer goes, as in
    // `signOut()`.
    sync.removeAllPairingsForSignOut()
    UserDefaults.standard.removeObject(forKey: Self.localDataOwnerKey)
    signOutProgress.finish()
  }

  /// The person signed out on this phone (`localSignOutState`), but Clerk
  /// still holds a session: the sign-out stopped before Clerk ended it (an
  /// app kill, a crash, no network). Ends it, so a sign-in does not fail with
  /// "You're already signed in". First the device's push registration for
  /// that account goes, while the session can still prove it.
  @discardableResult
  func endStaleClerkSessionIfNeeded() async -> Bool {
    guard localSignOutState.isSuppressed, Clerk.shared.session != nil else { return true }
    if let pending = deviceRevocationStore.pending,
       Clerk.shared.user?.id == pending.ownerId,
       let token = try? await Clerk.shared.auth.getToken() {
      await attemptDeviceRevocation(pending, token: token)
    }
    do {
      try await Clerk.shared.auth.signOut()
      return true
    } catch {
      return false
    }
  }

  /// Runs a sign-in step. When Clerk refuses it because a session of this
  /// client still exists (`session_exists`: a sign-out that never reached
  /// Clerk), that session is ended and the step runs once more, so a sign-in
  /// never ends at "You're already signed in".
  private func signInStep<T>(_ step: () async throws -> T) async throws -> T {
    await endStaleClerkSessionIfNeeded()
    do {
      return try await step()
    } catch let error as ClerkAPIError where error.code == "session_exists" {
      try await Clerk.shared.auth.signOut()
      return try await step()
    }
  }

  private func cancelAttentionRefresh() {
    attentionRefreshTask?.cancel()
    attentionRefreshTask = nil
    attentionRefreshId = nil
  }

  /// Starts the foreground account Activity poll. Repeated starts while the
  /// same loop is live are a no-op; stop/start advances the generation so a
  /// cancellation-insensitive sleeper cannot resurrect an older loop.
  func startAttentionPolling() {
    guard attentionPollTask == nil, attentionPollingIsSignedIn else { return }
    attentionPollGeneration &+= 1
    let generation = attentionPollGeneration
    attentionPollTask = Task { @MainActor [weak self] in
      while !Task.isCancelled {
        guard self?.attentionPollingIsSignedIn == true,
              let pollSleep = self?.attentionPollSleep else {
          break
        }
        do {
          try await pollSleep(ActivityPollInterval)
        } catch {
          break
        }
        guard let self,
              !Task.isCancelled,
              self.attentionPollGeneration == generation,
              self.attentionPollingIsSignedIn else {
          break
        }
        if let refresh = self.attentionPollRefreshOverride {
          await refresh()
        } else {
          await self.refreshAttentionSnapshot()
        }
      }
      if let self, self.attentionPollGeneration == generation {
        self.attentionPollTask = nil
      }
    }
  }

  func stopAttentionPolling() {
    attentionPollGeneration &+= 1
    attentionPollTask?.cancel()
    attentionPollTask = nil
  }

  var isAttentionPolling: Bool {
    attentionPollTask != nil
  }

  var currentAttentionPollGeneration: Int {
    attentionPollGeneration
  }

  private var attentionPollingIsSignedIn: Bool {
    attentionPollSignedInOverride?() ?? isSignedIn
  }

  /// Called only after an explicit sign-in operation completes and Clerk has
  /// published a real user. Merely receiving a cached auth event never clears
  /// the local sign-out boundary. Clerk can publish the session a moment after
  /// the operation returns; one that never becomes active is a failed sign-in
  /// with a message, not a screen that stays as it was.
  private func finishInteractiveSignIn() async throws {
    let giveUpAt = ContinuousClock.now.advanced(by: .seconds(3))
    while !accountSessionStatusAllowsAccess(Clerk.shared.session?.status) || Clerk.shared.user == nil {
      guard ContinuousClock.now < giveUpAt else {
        throw AccountError.message("The sign-in didn't finish. Try again.")
      }
      try await Task.sleep(for: .milliseconds(100))
    }
    lastError = nil
    isEndingAccountOwnership = false
    localSignOutState.clearAfterInteractiveSignIn()
    syncFromClerk()
  }

  // MARK: - Sign in

  /// Start an email sign-in-or-sign-up attempt and send a one-time code.
  func sendEmailCode(to email: String) async throws {
    let trimmed = email.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.contains("@") else {
      throw AccountError.message("Enter a valid email address.")
    }
    lastError = nil
    emailVerificationKind = nil
    do {
      emailVerificationKind = try await signInStep {
        try await AccountEmailAuthFlow.sendCode(to: trimmed, actions: emailAuthActions())
      }
    } catch {
      recordSignInFailure(provider: .email, error: error)
      throw error
    }
  }

  /// Verify the emailed code against the attempt that sent it.
  func verifyEmailCode(_ code: String) async throws {
    let trimmed = code.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let emailVerificationKind else {
      ProductAnalytics.shared.captureSignInOutcome(
        .failed,
        provider: ADEAnalyticsSignInProvider.email.rawValue,
        reason: ADEAnalyticsSignInFailureReason.notStarted.rawValue,
        errorCode: "missing_attempt"
      )
      throw AccountError.message("Start the email verification again.")
    }
    lastError = nil
    do {
      try await AccountEmailAuthFlow.verifyCode(
        trimmed,
        kind: emailVerificationKind,
        actions: emailAuthActions()
      )
      authenticationOutcome = emailVerificationKind == .signUp ? .newAccount : .returningUser
      try await finishInteractiveSignIn()
      Self.saveLastSignInProvider(.email)
      ProductAnalytics.shared.captureSignInOutcome(
        authenticationOutcome == .newAccount ? .newAccount : .returningUser,
        provider: ADEAnalyticsSignInProvider.email.rawValue
      )
    } catch {
      recordSignInFailure(provider: .email, error: error)
      throw error
    }
  }

  /// OAuth sign-in via the system web session (Google / GitHub). ClerkKit
  /// supplies the presentation anchor and handles the redirect callback.
  func signInWithOAuth(_ provider: OAuthProvider) async throws {
    lastError = nil
    do {
      let result = try await signInStep {
        try await Self.finishSignUp(in: try await Clerk.shared.auth.signInWithOAuth(
          provider: provider,
          unsafeMetadata: Self.signUpMetadata
        ))
      }
      authenticationOutcome = Self.outcome(from: result)
      try await finishInteractiveSignIn()
      Self.saveLastSignInProvider(analyticsProvider(provider))
      ProductAnalytics.shared.captureSignInOutcome(
        authenticationOutcome == .newAccount ? .newAccount : .returningUser,
        provider: analyticsProvider(provider).rawValue
      )
    } catch {
      recordSignInFailure(provider: analyticsProvider(provider), error: error)
      throw error
    }
  }

  /// Custom URL scheme and redirect URL Clerk OAuth uses (`com.ade.ios://callback`
  /// on stable, `com.ade.ios.beta://callback` on beta), registered in `Info.plist`.
  static var clerkOAuthCallbackScheme: String {
    Bundle.main.bundleIdentifier ?? "com.ade.ios"
  }

  static var clerkOAuthRedirectUrl: String {
    "\(clerkOAuthCallbackScheme)://callback"
  }

  /// Forwards Clerk OAuth callbacks delivered via `.onOpenURL` (e.g., when
  /// GitHub auth hands off through Safari or GitHub Mobile 2FA) to ClerkKit.
  /// Queues callbacks that arrive before `Clerk.configure(...)` completes, so a
  /// cold launch still forwards them. ClerkKit 1.7 finishes only email links
  /// here (`ClerkIgnoredCallbackError`).
  func handleOAuthCallbackURL(_ url: URL) -> Bool {
    guard let scheme = url.scheme,
          scheme.caseInsensitiveCompare(Self.clerkOAuthCallbackScheme) == .orderedSame else {
      return false
    }
    guard isClerkConfigured else {
      pendingOAuthCallbackURL = url
      return true
    }
    Task { await completeOAuthCallback(url) }
    return true
  }

  /// No screen waits for this answer, so a callback that did not sign the
  /// person in is reported here. Only Clerk's own code goes with it: the URL
  /// holds a token, and Clerk's message can hold an email.
  private func completeOAuthCallback(_ url: URL) async {
    do {
      guard try await Clerk.shared.handle(url) else { throw ClerkIgnoredCallbackError() }
    } catch {
      let code = (error as? ClerkAPIError)?.code ?? "none"
      accountLog.error("Sign-in callback failed: \(CrashReporting.errorTypeName(error), privacy: .public) \(code, privacy: .public)")
      CrashReporting.capture(error, context: ["area": "account.oauth_callback", "code": code], withText: false)
    }
  }

  /// Native Sign in with Apple. Uses DAEX's scene-aware presentation anchor
  /// (`NativeAppleSignInCoordinator`) to avoid ClerkKit's deprecated
  /// `UIApplication.shared.windows` anchor lookup (which triggers
  /// `ASAuthorizationError.unknown` / code 1000 in multi-scene SwiftUI apps),
  /// then completes Clerk's transfer flow with the Apple identity token.
  func signInWithApple() async throws {
    lastError = nil
    do {
      let requestedScopes = Self.normalizedAppleScopes([.email, .fullName])
      let result = try await signInStep {
        let credential = try await NativeAppleSignInCoordinator.requestCredential(
          requestedScopes: requestedScopes
        )
        guard let tokenData = credential.identityToken,
              let idToken = String(data: tokenData, encoding: .utf8),
              !idToken.isEmpty else {
          throw AccountError.message("Unable to retrieve the Apple identity token.")
        }
        let transferResult = try await Self.completeAppleIdTokenSignIn(
          idToken: idToken,
          firstName: credential.fullName?.givenName,
          lastName: credential.fullName?.familyName
        )
        return try await Self.finishSignUp(in: transferResult)
      }
      authenticationOutcome = Self.outcome(from: result)
      try await finishInteractiveSignIn()
      Self.saveLastSignInProvider(.apple)
      ProductAnalytics.shared.captureSignInOutcome(
        authenticationOutcome == .newAccount ? .newAccount : .returningUser,
        provider: ADEAnalyticsSignInProvider.apple.rawValue
      )
    } catch {
      recordSignInFailure(provider: .apple, error: error)
      throw error
    }
  }

  // MARK: - Last-used sign-in provider & 1-step GitHub sign-in

  private static let lastSignInProviderKey = "ade.ios.lastSignInProvider"

  static var lastSignInProvider: ADEAnalyticsSignInProvider? {
    guard let raw = UserDefaults.standard.string(forKey: lastSignInProviderKey) else { return nil }
    return ADEAnalyticsSignInProvider(rawValue: raw)
  }

  static func saveLastSignInProvider(_ provider: ADEAnalyticsSignInProvider) {
    UserDefaults.standard.set(provider.rawValue, forKey: lastSignInProviderKey)
  }

  private struct GithubOneStepStartBody: Encodable {
    let client = "ios"
    let mode: String
    let clientScheme: String
    let signupOrigin = SignupOrigin()
    struct SignupOrigin: Encodable { let surface = "ios" }
  }

  private struct GithubOneStepStartAnswer: Decodable {
    let signInId: String
    let authorizeUrl: String
    let redeemSecret: String
  }

  private struct GithubOneStepRedeemBody: Encodable {
    let signInId: String
    let redeemSecret: String
    let callbackCode: String
  }

  private struct GithubOneStepRedeemAnswer: Decodable {
    let status: String
    let resultCode: String?
    let ticket: String?
    let isNewAccount: Bool?
  }

  private struct PendingGithubOneStep {
    let signInId: String
    let redeemSecret: String
    let baseURL: URL
  }

  private var githubOneStepWebSession: ASWebAuthenticationSession?
  private var githubOneStepContinuation: CheckedContinuation<URL, Error>?
  private var pendingGithubOneStep: PendingGithubOneStep?
  private let githubOneStepAnchor = AccountWebAuthAnchor()

  /// Completes a 1-step GitHub auth session when Safari or GitHub Mobile hands
  /// the `ade://github/auth` callback back via `.onOpenURL` — either while
  /// `ASWebAuthenticationSession` is still open or after it dismissed.
  func handleGithubOneStepAuthCallback(_ url: URL) {
    guard let pending = pendingGithubOneStep else { return }
    let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    guard items.first(where: { $0.name == "signIn" })?.value == pending.signInId else { return }
    if let continuation = githubOneStepContinuation {
      githubOneStepContinuation = nil
      let session = githubOneStepWebSession
      githubOneStepWebSession = nil
      session?.cancel()
      continuation.resume(returning: url)
      return
    }
    Task { @MainActor in
      lastError = nil
      do {
        try await redeemGithubOneStep(callbackURL: url, pending: pending)
      } catch {
        recordSignInFailure(provider: .github, error: error)
        if !AccountSignInCancellation.isUserCancellation(error) {
          let detail = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
          lastError = detail.isEmpty ? "GitHub sign-in didn't finish. Try again." : detail
        }
      }
    }
  }

  /// One-step "Continue with GitHub": installs & authorizes the DAEX GitHub App,
  /// creates/links the Clerk account (auto-linking on verified email), saves the
  /// repo grant, and redeems a single-use Clerk sign-in ticket. Falls back to
  /// Clerk's standard GitHub OAuth if the directory route isn't enabled yet or
  /// if the matched Clerk account requires 2FA.
  func signInWithGithubOneStep(mode explicitMode: String? = nil) async throws {
    guard let baseURL = AccountConfig.directoryBaseURL else {
      try await signInWithOAuth(.github)
      return
    }
    lastError = nil
    let scheme = GitHubAccountConnection.clientScheme
    let mode = explicitMode ?? (Self.lastSignInProvider == .github ? "authorize" : "install")
    do {
      var startReq = URLRequest(url: baseURL.appendingPathComponent("github/app/auth/start"))
      startReq.httpMethod = "POST"
      startReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
      startReq.setValue("application/json", forHTTPHeaderField: "Accept")
      startReq.timeoutInterval = 15
      startReq.httpBody = try JSONEncoder().encode(GithubOneStepStartBody(mode: mode, clientScheme: scheme))

      let (startData, startResp) = try await URLSession.adeAccount.data(for: startReq)
      guard let startHttp = startResp as? HTTPURLResponse else {
        throw AccountError.message("Couldn't reach \(Brand.name) to start GitHub sign-in.")
      }
      if startHttp.statusCode == 503 || startHttp.statusCode == 404 {
        try await signInWithOAuth(.github)
        return
      }
      guard (200..<300).contains(startHttp.statusCode),
            let started = try? JSONDecoder().decode(GithubOneStepStartAnswer.self, from: startData),
            let authorizeURL = URL(string: started.authorizeUrl) else {
        throw AccountError.message("GitHub sign-in isn't available right now. Try again.")
      }

      let pending = PendingGithubOneStep(
        signInId: started.signInId,
        redeemSecret: started.redeemSecret,
        baseURL: baseURL
      )
      pendingGithubOneStep = pending
      let callbackURL = try await presentGithubOneStepWebAuth(url: authorizeURL, scheme: scheme)
      try await redeemGithubOneStep(callbackURL: callbackURL, pending: pending)
    } catch {
      recordSignInFailure(provider: .github, error: error)
      throw error
    }
  }

  private func redeemGithubOneStep(callbackURL: URL, pending: PendingGithubOneStep) async throws {
    let items = URLComponents(url: callbackURL, resolvingAgainstBaseURL: false)?.queryItems ?? []
    let returnedSignInId = items.first { $0.name == "signIn" }?.value
    let status = items.first { $0.name == "status" }?.value
    let callbackCode = items.first { $0.name == "code" }?.value ?? ""
    if status == "denied" {
      if pendingGithubOneStep?.signInId == pending.signInId { pendingGithubOneStep = nil }
      throw CancellationError()
    }
    if status == "requested" {
      if pendingGithubOneStep?.signInId == pending.signInId { pendingGithubOneStep = nil }
      throw AccountError.message("Your organization needs to approve the \(Brand.name) GitHub App first.")
    }
    guard returnedSignInId == pending.signInId, !callbackCode.isEmpty else {
      throw AccountError.message("GitHub sign-in didn't finish. Try again.")
    }

    var redeemReq = URLRequest(url: pending.baseURL.appendingPathComponent("github/app/auth/redeem"))
    redeemReq.httpMethod = "POST"
    redeemReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
    redeemReq.setValue("application/json", forHTTPHeaderField: "Accept")
    redeemReq.timeoutInterval = 15
    redeemReq.httpBody = try JSONEncoder().encode(
      GithubOneStepRedeemBody(
        signInId: pending.signInId,
        redeemSecret: pending.redeemSecret,
        callbackCode: callbackCode
      )
    )

    let (redeemData, redeemResp) = try await URLSession.adeAccount.data(for: redeemReq)
    guard let redeemHttp = redeemResp as? HTTPURLResponse,
          (200..<300).contains(redeemHttp.statusCode),
          let redeemed = try? JSONDecoder().decode(GithubOneStepRedeemAnswer.self, from: redeemData) else {
      throw AccountError.message("GitHub sign-in didn't finish. Try again.")
    }
    if pendingGithubOneStep?.signInId == pending.signInId { pendingGithubOneStep = nil }
    if redeemed.resultCode == "denied" { throw CancellationError() }
    if redeemed.resultCode == "two_factor_required" {
      // Matched account requires second-factor verification; hand off to Clerk OAuth.
      try await signInWithOAuth(.github)
      return
    }
    if redeemed.resultCode == "account_locked" {
      throw AccountError.message("This account is temporarily locked. Try again later or contact support.")
    }
    if redeemed.resultCode == "no_verified_email" {
      throw AccountError.message("GitHub didn't share a verified email address. Verify your email on GitHub or try another option.")
    }
    guard redeemed.status == "done", let ticket = redeemed.ticket, !ticket.isEmpty else {
      throw AccountError.message("GitHub sign-in didn't finish. Try again.")
    }

    let signIn = try await signInStep {
      try await Clerk.shared.auth.signInWithTicket(ticket)
    }
    guard signIn.status == .complete,
          let sessionId = signIn.createdSessionId,
          !sessionId.isEmpty else {
      throw AccountError.message("Your account needs another sign-in step. Try signing in directly.")
    }
    if Clerk.shared.session?.id != sessionId {
      try await Clerk.shared.auth.setActive(sessionId: sessionId)
    }
    authenticationOutcome = redeemed.isNewAccount == true ? .newAccount : .returningUser
    try await finishInteractiveSignIn()
    Self.saveLastSignInProvider(.github)
    ProductAnalytics.shared.captureSignInOutcome(
      authenticationOutcome == .newAccount ? .newAccount : .returningUser,
      provider: ADEAnalyticsSignInProvider.github.rawValue
    )
  }

  private func presentGithubOneStepWebAuth(url: URL, scheme: String) async throws -> URL {
    if let stale = self.githubOneStepContinuation {
      self.githubOneStepContinuation = nil
      self.githubOneStepWebSession?.cancel()
      self.githubOneStepWebSession = nil
      stale.resume(throwing: CancellationError())
    }
    return try await withCheckedThrowingContinuation { continuation in
      self.githubOneStepContinuation = continuation
      let session = ASWebAuthenticationSession(url: url, callbackURLScheme: scheme) { [weak self] callbackURL, error in
        Task { @MainActor in
          guard let self, let pending = self.githubOneStepContinuation else { return }
          self.githubOneStepContinuation = nil
          self.githubOneStepWebSession = nil
          if let callbackURL {
            pending.resume(returning: callbackURL)
          } else {
            pending.resume(throwing: error ?? CancellationError())
          }
        }
      }
      session.presentationContextProvider = githubOneStepAnchor
      session.prefersEphemeralWebBrowserSession = false
      self.githubOneStepWebSession = session
      if !session.start() {
        let pending = self.githubOneStepContinuation
        self.githubOneStepContinuation = nil
        self.githubOneStepWebSession = nil
        pending?.resume(throwing: AccountError.message("Couldn't open GitHub sign-in."))
      }
    }
  }

  private static let appleSignUpRestrictionErrorCodes: Set<String> = [
    "sign_up_mode_restricted",
    "sign_up_restricted_waitlist",
  ]

  private static func normalizedAppleScopes(_ requestedScopes: [ASAuthorization.Scope]) -> [ASAuthorization.Scope] {
    guard requestedScopes.contains(.fullName) else { return requestedScopes }
    let attributes = Clerk.shared.environment?.userSettings.attributes
    let firstNameEnabled = attributes?["first_name"]?.enabled ?? true
    let lastNameEnabled = attributes?["last_name"]?.enabled ?? true
    return firstNameEnabled || lastNameEnabled
      ? requestedScopes
      : requestedScopes.filter { $0 != .fullName }
  }

  /// Mirrors ClerkKit's `Auth.completeAppleSignIn` transfer flow: starts via
  /// `signUpWithIdToken` so Apple's first-authorization name is preserved, and
  /// falls back to `signInWithIdToken` when sign-up is restricted.
  private static func completeAppleIdTokenSignIn(
    idToken: String,
    firstName: String?,
    lastName: String?
  ) async throws -> TransferFlowResult {
    let result: TransferFlowResult
    do {
      result = try await Clerk.shared.auth.signUpWithIdToken(
        idToken,
        provider: .apple,
        firstName: firstName,
        lastName: lastName,
        unsafeMetadata: Self.signUpMetadata
      )
    } catch let signUpError as ClerkAPIError
      where Self.appleSignUpRestrictionErrorCodes.contains(signUpError.code)
    {
      return try await Clerk.shared.auth.signInWithIdToken(
        idToken,
        provider: .apple,
        transferable: false,
        unsafeMetadata: Self.signUpMetadata
      )
    }
    if case .signIn(let signIn) = result,
       let error = signIn.firstFactorVerification?.error {
      throw error
    }
    return result
  }

  /// A failed sign-in, with a closed reason and Clerk's code when it has one.
  /// The message, the email and any token stay on the device.
  private func recordSignInFailure(provider: ADEAnalyticsSignInProvider, error: Error) {
    let failure = ProductAnalytics.signInFailure(
      provider: provider,
      error: error,
      clerkCode: (error as? ClerkAPIError)?.code
    )
    ProductAnalytics.shared.captureSignInOutcome(
      .failed,
      provider: failure.provider.rawValue,
      reason: failure.reason.rawValue,
      errorCode: failure.errorCode,
      errorDetail: ProductAnalytics.errorDetail(for: error)
    )
  }

  private func analyticsProvider(_ provider: OAuthProvider) -> ADEAnalyticsSignInProvider {
    let name = String(describing: provider).lowercased()
    if name.contains("github") { return .github }
    if name.contains("google") { return .google }
    if name.contains("apple") { return .apple }
    return .oauth
  }

  func signOut() async {
#if DEBUG
    // A fixture screen signs out locally; it has no Clerk session to end.
    if isPreviewSeeded {
      isPreviewSeeded = false
      identity = nil
      phase = .signedOut
      return
    }
#endif
    // First, before any step that can be cut short: the durable marker. An
    // app kill at any later point leaves it, and the next launch finishes
    // this sign-out (`finishInterruptedSignOutIfNeeded`).
    signOutProgress.begin(ownerId: identity?.userId ?? deviceOwnershipStore.state.ownerId)
    // A live call reports what it used with this account's sign-in.
    await VoiceCallCenter.shared.endBeforeSignOut()
    // Capture the current credential and persist the cleanup obligation before
    // invalidating local authorization. The UI/account boundary is then
    // committed before the bounded Relay request begins.
    isEndingAccountOwnership = true
    accountRegistrationQueue.discardPending()
    accountPreferencesQueue.discardPending()
    let revocation = await prepareAttentionDeviceRevocationForSignOut()
    // Make the user's local choice authoritative before Clerk revocation. If
    // that request fails, cached Clerk state and subsequent auth events still
    // cannot restore account machines or issue a session token.
    localSignOutState.suppress()
    publishSignedOut()
    // The person chose to sign out: every computer this phone saved leaves
    // with it, at once, however it was paired, and so does everything they
    // synced (`resetLocalReplicaAfterAccountLeft`), as the sign-out dialog
    // says. A session that only expired keeps them (`publishSignedOut` alone).
    SyncService.shared?.removeAllPairingsForSignOut()
    // The chat transcript store closes and deletes its files on its own
    // queue; the marker stays until it has, so a kill before then finishes
    // the sign-out on the next launch.
    await SyncService.shared?.chatThreadRegistry.purgeAllAndWait()
    // The local half is done: the phone holds none of the account's data.
    UserDefaults.standard.removeObject(forKey: Self.localDataOwnerKey)
    signOutProgress.finish()
    if let revocation, let token = revocation.token {
      await attemptDeviceRevocation(revocation.pending, token: token)
    }
    do {
      try await Clerk.shared.auth.signOut()
    } catch {
      // The local suppression boundary above remains authoritative even when
      // Clerk cannot revoke the server session right now.
    }
    authenticationOutcome = .unknown
    emailVerificationKind = nil
    syncFromClerk()
  }

  private func prepareAttentionDeviceRevocationForSignOut() async -> (
    pending: PendingAccountDeviceRevocation,
    token: String?
  )? {
    guard let ownerId = identity?.userId ?? deviceOwnershipStore.state.ownerId else {
      return nil
    }
    let cachedToken = lastRelayCredential?.ownerId == ownerId
      ? lastRelayCredential?.token
      : nil
    let token: String?
    if let cachedToken {
      token = cachedToken
    } else {
      token = (await pairingSession())?.token
    }
    // Token acquisition may suspend, so device registration is blocked by
    // `isEndingAccountOwnership` above. Commit the epoch only after that await
    // and immediately before publishing the local sign-out boundary.
    let signedOutOwnership = deviceOwnershipStore.transition(to: nil)
    guard let pending = deviceRevocationStore.mark(
      ownerId: ownerId,
      deviceId: attentionDeviceId,
      ownershipEpoch: signedOutOwnership.ownershipEpoch
    ), pending.ownerId == ownerId else {
      return nil
    }
    return (pending, token)
  }

  private func attemptDeviceRevocation(
    _ pending: PendingAccountDeviceRevocation,
    token: String
  ) async {
    guard let baseURL = AccountConfig.attentionRelayBaseURL else { return }
    // A key that could not be read keeps the marker: the next sign-in retries.
    let deviceKey: String?
    switch deviceKeychain.readAccountDeviceKey(deviceId: pending.deviceId) {
    case .value(let key): deviceKey = key
    case .absent: deviceKey = nil
    case .failed: return
    }
    do {
      try await attentionRelay.unregisterDevice(
        baseURL: baseURL,
        token: token,
        deviceId: pending.deviceId,
        ownershipEpoch: pending.ownershipEpoch,
        deviceKey: deviceKey,
        timeoutInterval: 2
      )
      deviceRevocationStore.clear(ifMatching: pending)
    } catch AccountAttentionRelayClient.RelayError.staleOwnership {
      // Relay has already accepted a newer ownership boundary for this
      // installation. Retrying this older DELETE can never improve state.
      deviceRevocationStore.clear(ifMatching: pending)
    } catch {
      // Keep the durable marker. The same owner can retry on its next login;
      // another owner clears it only after Relay atomically transfers the
      // device during registration.
    }
  }

  private func processPendingDeviceRevocationAfterSignIn() async {
    guard let pending = deviceRevocationStore.pending,
          pending.ownerId == identity?.userId,
          let session = await pairingSession() else {
      return
    }
    await attemptDeviceRevocation(pending, token: session.token)
  }

  // MARK: - Token

  var currentPairingAuthorization: AccountPairingAuthorization? {
#if DEBUG
    if isPreviewSeeded { return nil }
#endif
    guard let ownerId = identity?.userId,
          accountSessionStatusAllowsAccess(Clerk.shared.session?.status),
          accountSessionTokenIsAllowed(
            localSignOutSuppressed: localSignOutState.isSuppressed,
            phaseIsSignedIn: phase == .signedIn,
            identityUserId: ownerId,
            clerkUserId: Clerk.shared.user?.id
          ) else { return nil }
    return AccountPairingAuthorization(
      ownerId: ownerId,
      generation: pairingAuthorizationGeneration
    )
  }

  func isPairingCommitAuthorized(_ authorization: AccountPairingAuthorization) -> Bool {
#if DEBUG
    if isPreviewSeeded { return false }
#endif
    return accountPairingCommitIsAuthorized(
      authorization,
      currentGeneration: pairingAuthorizationGeneration,
      localSignOutSuppressed: localSignOutState.isSuppressed,
      phaseIsSignedIn: phase == .signedIn,
      identityUserId: identity?.userId,
      clerkUserId: Clerk.shared.user?.id
    )
  }

  /// Returns an access token tied to the exact account generation that requested
  /// it. If sign-out or an account switch occurs while Clerk is refreshing, the
  /// result is discarded instead of escaping under stale authorization.
  func pairingSession() async -> AccountPairingSession? {
    guard let authorization = currentPairingAuthorization,
          let token = try? await Clerk.shared.auth.getToken(),
          isPairingCommitAuthorized(authorization) else { return nil }
    lastRelayCredential = (authorization.ownerId, token)
    return AccountPairingSession(authorization: authorization, token: token)
  }

  /// Fetch a server-fresh Clerk JWT at the instant Relay authentication is
  /// about to be sent. Clerk JWTs have a one-minute TTL, so a token obtained
  /// before route discovery can already be near expiry when Relay sees it.
  /// The account generation is checked on both sides of the suspension point.
  func freshRelaySession(
    expectedAuthorization: AccountPairingAuthorization? = nil
  ) async throws -> AccountPairingSession {
    guard let authorization = currentPairingAuthorization,
          expectedAuthorization == nil || expectedAuthorization == authorization else {
      throw AccountRelayTokenError.authorizationChanged
    }
    let policy = AccountRelayTokenPolicy.production
    let token = try await Clerk.shared.auth.getToken(
      Session.GetTokenOptions(
        expirationBuffer: policy.expirationBuffer,
        skipCache: policy.skipCache
      )
    )
    guard let session = accountFreshRelaySession(
      requestedAuthorization: authorization,
      currentAuthorization: currentPairingAuthorization,
      token: token
    ) else {
      if currentPairingAuthorization != authorization {
        throw AccountRelayTokenError.authorizationChanged
      }
      throw AccountRelayTokenError.tokenUnavailable
    }
    lastRelayCredential = (authorization.ownerId, session.token)
    return session
  }

  /// The current ClerkKit session token (JWT) for presenting to the directory
  /// Worker as a Bearer credential. `nil` when signed out.
  func sessionToken() async -> String? {
    guard isConfigured else { return nil }
    return await pairingSession()?.token
  }

  // MARK: - Account Attention

  /// Fetch the account delta using a server-fresh Clerk token, merge it with
  /// the last complete App Group snapshot, and notify app/widgets. Failures are
  /// deliberately quiet: the current workspace snapshot remains usable.
  func refreshAttentionSnapshot() async {
    if let attentionRefreshTask {
      await attentionRefreshTask.value
      return
    }
    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      await self.performAttentionSnapshotRefresh()
    }
    let refreshId = UUID()
    attentionRefreshTask = task
    attentionRefreshId = refreshId
    await task.value
    if attentionRefreshId == refreshId {
      attentionRefreshTask = nil
      attentionRefreshId = nil
    }
  }

  private func performAttentionSnapshotRefresh() async {
    guard isSignedIn,
          !isEndingAccountOwnership,
          let requestedOwnerId = identity?.userId,
          let baseURL = AccountConfig.attentionRelayBaseURL,
          let initialSession = await pairingSession(),
          initialSession.authorization.ownerId == requestedOwnerId,
          isPairingCommitAuthorized(initialSession.authorization) else {
      return
    }

    let existing = ADESharedContainer.readAttentionSnapshot()
    let pendingAckOutcome = await flushPendingAttentionAcks(
      ownerId: requestedOwnerId,
      session: initialSession,
      baseURL: baseURL,
      snapshot: existing
    )
    if let failureMessage = pendingAckOutcome.failureMessage {
      publishIfChanged(\.attentionAckFailure, failureMessage)
    } else if !pendingAckOutcome.attemptedItemIds.isEmpty,
              pendingAckOutcome.staleItemIds.isEmpty {
      publishIfChanged(\.attentionAckFailure, nil)
    }
    // A cursor saved by a build that did not ask for agent messages has
    // already moved past the ones the relay held back, so the first fetch
    // after upgrading starts over once.
    let cursorIncludesMessages = ADESharedContainer.defaults.bool(
      forKey: Self.attentionCursorIncludesMessagesKey
    )
    do {
      let delta = try await attentionRelay.fetchSnapshot(
        baseURL: baseURL,
        token: initialSession.token,
        since: cursorIncludesMessages ? (existing?.revision ?? 0) : 0,
        streamId: cursorIncludesMessages ? existing?.streamId : nil,
        refreshToken: { [weak self] in
          guard let self,
                self.isPairingCommitAuthorized(initialSession.authorization) else {
            return nil
          }
          return try? await self.freshRelaySession(
            expectedAuthorization: initialSession.authorization
          ).token
        }
      )
      guard isPairingCommitAuthorized(initialSession.authorization),
            identity?.userId == requestedOwnerId else {
        return
      }
      // Another writer may have committed a newer response while this request
      // was suspended. Always merge against the latest durable snapshot, never
      // the stale preflight read used to construct `since`.
      let current = ADESharedContainer.readAttentionSnapshot()
      let complete = accountAttentionSnapshotForCommit(
        current: current,
        incoming: delta
      )
      guard await ADESharedContainer.storeAttentionSnapshot(complete),
            isPairingCommitAuthorized(initialSession.authorization),
            identity?.userId == requestedOwnerId else {
        return
      }
      if !cursorIncludesMessages {
        ADESharedContainer.defaults.set(true, forKey: Self.attentionCursorIncludesMessagesKey)
      }
      publishIfChanged(\.attentionRefreshFailure, nil)
      let now = Date()
      // A snapshot older than a day is not drawn (`ActivityDrawerModel`), so the
      // same content with a new time shows again.
      let changed = current.map {
        now.timeIntervalSince($0.generatedAt) > 86_400 || accountAttentionContentChanged(from: $0, to: complete)
      } ?? true
      if changed { attentionSnapshotRevision &+= 1 }
      if changed || now.timeIntervalSince(attentionWidgetsReloadedAt) > Self.attentionWidgetFreshnessReloadInterval {
        attentionWidgetsReloadedAt = now
        WidgetReloadBridge.reloadAllTimelines()
      }
      // An alert for something already looked at on another device (or gone)
      // should not sit in Notification Center waiting to be looked at again.
      let settledIds = accountAttentionSettledItemIds(
        previous: current,
        delta: delta,
        complete: complete
      )
      if !settledIds.isEmpty {
        Task { await PushNotificationService.shared.removeDeliveredNotifications(attentionItemIds: settledIds) }
      }

      // A stale fence needs one fresh snapshot before retrying. Items queued
      // before their account row existed get the same single post-refresh
      // opportunity; if they are still absent they remain durable for a later
      // publisher reconcile.
      let retryItemIds = pendingAckOutcome.staleItemIds
        .union(pendingAckOutcome.unbackedItemIds)
      if pendingAckOutcome.failureMessage == nil, !retryItemIds.isEmpty {
        let retryOutcome = await flushPendingAttentionAcks(
          ownerId: requestedOwnerId,
          session: initialSession,
          baseURL: baseURL,
          snapshot: complete,
          limitingTo: retryItemIds
        )
        if let failureMessage = retryOutcome.failureMessage {
          publishIfChanged(\.attentionAckFailure, failureMessage)
        } else if !retryOutcome.staleItemIds.isEmpty {
          publishIfChanged(\.attentionAckFailure, "Activity changed again before the update was applied. Try again.")
        } else {
          publishIfChanged(\.attentionAckFailure, nil)
        }
      } else if pendingAckOutcome.failureMessage == nil {
        publishIfChanged(\.attentionAckFailure, nil)
      }
    } catch {
      // Keep the last-known account snapshot and machine-local fallback, but
      // say so: an unreachable relay must not read as "nothing is happening".
      publishIfChanged(\.attentionRefreshFailure, "Couldn't reach your computers. Showing the last known activity.")
    }
  }

  func acknowledgeAttentionItems(_ itemIds: [String], dismiss: Bool) async {
    let ids = Array(Set(itemIds.compactMap { itemId -> String? in
      let normalized = itemId.trimmingCharacters(in: .whitespacesAndNewlines)
      return normalized.isEmpty ? nil : normalized
    })).prefix(64)
    guard !ids.isEmpty else { return }
    guard let requestedOwnerId = identity?.userId
      ?? deviceOwnershipStore.state.ownerId else {
      attentionAckFailure = "Sign in to sync this Activity update."
      return
    }

    let now = Date()
    let revisionById = Dictionary(
      uniqueKeysWithValues: (ADESharedContainer.readAttentionSnapshot()?.items ?? [])
        .map { ($0.id, $0.revision) }
    )
    let pending = ids.map {
      AccountAttentionPendingAck(
        itemId: $0,
        seenAt: now,
        dismissedAt: dismiss ? now : nil,
        sourceRevision: revisionById[$0]
      )
    }
    attentionPendingAckStore.enqueue(pending, for: requestedOwnerId)

    guard isSignedIn,
          let baseURL = AccountConfig.attentionRelayBaseURL,
          let initialSession = await pairingSession(),
          initialSession.authorization.ownerId == requestedOwnerId,
          isPairingCommitAuthorized(initialSession.authorization) else {
      attentionAckFailure = "Couldn't sync this Activity update yet. It will retry automatically."
      return
    }
    let attemptedIds = Set(ids)
    let outcome = await flushPendingAttentionAcks(
      ownerId: requestedOwnerId,
      session: initialSession,
      baseURL: baseURL,
      snapshot: ADESharedContainer.readAttentionSnapshot(),
      limitingTo: attemptedIds
    )
    if let failureMessage = outcome.failureMessage {
      attentionAckFailure = failureMessage
      return
    }

    let retryItemIds = outcome.staleItemIds.union(outcome.unbackedItemIds)
    if retryItemIds.isEmpty {
      attentionAckFailure = nil
      await refreshAttentionSnapshot()
      return
    }

    // Keep the refresh's top-of-cycle queue drain from sending the stale ids a
    // second time before the snapshot fence has advanced. The retry below is
    // their one allowed post-refresh attempt.
    attentionAckFlushExclusions.formUnion(retryItemIds)
    let retryOutcome = await retryAccountAttentionAcknowledgmentsOnce(
      itemIds: retryItemIds,
      refresh: { [weak self] in
        await self?.refreshAttentionSnapshot()
      },
      retry: { [weak self] retryItemIds in
        guard let self else {
          return AccountAttentionAckFlushOutcome(
            failureMessage: "Couldn't finish the Activity update."
          )
        }
        self.attentionAckFlushExclusions.subtract(retryItemIds)
        guard self.isPairingCommitAuthorized(initialSession.authorization),
              self.identity?.userId == requestedOwnerId else {
          return AccountAttentionAckFlushOutcome(
            failureMessage: "The signed-in account changed before the Activity update completed."
          )
        }
        return await self.flushPendingAttentionAcks(
          ownerId: requestedOwnerId,
          session: initialSession,
          baseURL: baseURL,
          snapshot: ADESharedContainer.readAttentionSnapshot(),
          limitingTo: retryItemIds
        )
      }
    ) ?? AccountAttentionAckFlushOutcome()
    if let failureMessage = retryOutcome.failureMessage {
      attentionAckFailure = failureMessage
    } else if !retryOutcome.staleItemIds.isEmpty {
      attentionAckFailure = "Activity changed again before the update was applied. Try again."
    } else {
      attentionAckFailure = nil
    }
  }

  private func flushPendingAttentionAcks(
    ownerId: String,
    session initialSession: AccountPairingSession,
    baseURL: URL,
    snapshot: AccountAttentionSnapshot?,
    limitingTo itemIds: Set<String>? = nil
  ) async -> AccountAttentionAckFlushOutcome {
    var outcome = AccountAttentionAckFlushOutcome()
    guard isPairingCommitAuthorized(initialSession.authorization),
          initialSession.authorization.ownerId == ownerId else {
      outcome.failureMessage = "The signed-in account changed before the Activity update completed."
      return outcome
    }

    let revisionById = Dictionary(
      uniqueKeysWithValues: (snapshot?.items ?? []).map { ($0.id, $0.revision) }
    )
    // Orphaned item ids are intentionally unsendable without a current
    // snapshot row. Bound their lifetime here so they cannot persist forever.
    let stored = attentionPendingAckStore.pruneExpired(for: ownerId)
    let hydrated = stored.map { entry in
      AccountAttentionPendingAck(
        itemId: entry.itemId,
        seenAt: entry.seenAt,
        dismissedAt: entry.dismissedAt,
        sourceRevision: revisionById[entry.itemId] ?? entry.sourceRevision,
        queuedAt: entry.queuedAt,
        attemptCount: entry.attemptCount
      )
    }
    if hydrated != stored {
      attentionPendingAckStore.replace(hydrated, for: ownerId)
    }

    let selected = hydrated.filter { entry in
      (itemIds == nil || itemIds?.contains(entry.itemId) == true)
        && !attentionAckFlushExclusions.contains(entry.itemId)
    }
    // Only the complete snapshot proves an item is account-backed *now*.
    // Persisted source revisions are historical context, never authority for a
    // send after the row disappeared or the account stream reset.
    let ready = selected.filter { revisionById[$0.itemId] != nil }
    outcome.unbackedItemIds = Set(
      selected.filter { revisionById[$0.itemId] == nil }.map(\.itemId)
    )
    guard !ready.isEmpty else { return outcome }

    let drained = await flushAccountAttentionAckEntries(
      ready,
      ownerId: ownerId,
      revisionById: revisionById,
      store: attentionPendingAckStore,
      acknowledge: { [weak self] batchIds, timing, sourceRevisions in
        guard let self else {
          throw AccountAttentionRelayClient.RelayError.transport
        }
        return try await self.attentionRelay.acknowledge(
          baseURL: baseURL,
          token: initialSession.token,
          itemIds: batchIds,
          seenAt: timing.seenAt,
          dismissedAt: timing.dismissedAt,
          sourceRevisions: sourceRevisions,
          expectedAccountOwnerId: ownerId,
          refreshToken: { [weak self] in
            guard let self,
                  self.isPairingCommitAuthorized(initialSession.authorization) else {
              return nil
            }
            return try? await self.freshRelaySession(
              expectedAuthorization: initialSession.authorization
            ).token
          }
        )
      }
    )
    outcome.attemptedItemIds.formUnion(drained.attemptedItemIds)
    outcome.staleItemIds.formUnion(drained.staleItemIds)
    outcome.failureMessage = drained.failureMessage
    return outcome
  }

  func acknowledgeAttentionNavigation(_ itemId: String?) async {
    guard let itemId = itemId?
      .trimmingCharacters(in: .whitespacesAndNewlines),
      !itemId.isEmpty else {
      return
    }
    await acknowledgeAttentionItems([itemId], dismiss: false)
  }

  func updateAttentionPresence(
    centerVisible: Bool,
    visibleItemIds: [String]
  ) async {
    attentionPresenceState.updateSurface(
      centerVisible: centerVisible,
      visibleItemIds: visibleItemIds
    )
    await postAttentionPresence(attentionPresenceState)
  }

  func updateAttentionAppForeground(_ foreground: Bool) async {
    attentionPresenceState.updateAppForeground(foreground)
    await postAttentionPresence(attentionPresenceState)
  }

  private func postAttentionPresence(
    _ presence: AccountAttentionPresenceState
  ) async {
    guard isSignedIn,
          let requestedOwnerId = identity?.userId,
          let baseURL = AccountConfig.attentionRelayBaseURL,
          let initialSession = await pairingSession(),
          initialSession.authorization.ownerId == requestedOwnerId,
          isPairingCommitAuthorized(initialSession.authorization) else {
      return
    }
    try? await attentionRelay.updatePresence(
      baseURL: baseURL,
      token: initialSession.token,
      deviceId: attentionDeviceId,
      deviceName: UIDevice.current.name,
      foreground: presence.appForeground,
      attentionVisible: presence.reportedCenterVisible,
      visibleItemIds: presence.reportedVisibleItemIds,
      refreshToken: { [weak self] in
        guard let self,
              self.isPairingCommitAuthorized(initialSession.authorization) else {
          return nil
        }
        return try? await self.freshRelaySession(
          expectedAuthorization: initialSession.authorization
        ).token
      }
    )
  }

  func registerAttentionDevice(
    deviceId: String,
    apnsToken: String?,
    pushToStartToken: String?,
    clearPushToStartToken: Bool = false,
    bundleId: String,
    apsEnvironment: String,
    preferences: [String: Any]
  ) async -> Bool {
    guard isSignedIn,
          let requestedOwnerId = identity?.userId,
          AccountConfig.attentionRelayBaseURL != nil,
          let authorization = currentPairingAuthorization,
          authorization.ownerId == requestedOwnerId else {
      return false
    }
    let ownership = deviceOwnershipStore.transition(to: requestedOwnerId)
    let request = AccountAttentionDeviceRegistrationRequest(
      authorization: authorization,
      deviceId: deviceId,
      ownershipEpoch: ownership.ownershipEpoch,
      apnsToken: apnsToken,
      pushToStartToken: pushToStartToken,
      clearPushToStartToken: clearPushToStartToken,
      bundleId: bundleId,
      apsEnvironment: apsEnvironment,
      preferences: preferences
    )
    return await accountRegistrationQueue.submit(request) { [weak self] request in
      guard let self else { return false }
      return await self.performAttentionDeviceRegistration(request)
    }
  }

  func updateAttentionDevicePreferences(
    deviceId: String,
    devicePreferences: [String: Any]
  ) async -> Bool {
    guard isSignedIn,
          let requestedOwnerId = identity?.userId,
          AccountConfig.attentionRelayBaseURL != nil,
          let authorization = currentPairingAuthorization,
          authorization.ownerId == requestedOwnerId else {
      return false
    }
    let request = AccountAttentionDevicePreferencesRequest(
      authorization: authorization,
      deviceId: deviceId,
      devicePreferences: devicePreferences
    )
    return await accountPreferencesQueue.submit(request) { [weak self] request in
      guard let self else { return false }
      return await self.performAttentionDevicePreferencesUpdate(request)
    }
  }

  /// Notification delivery preferences for the account that is signed in now.
  func fetchAttentionDeliveryPreferences() async -> AccountAttentionDeliveryPreferences? {
    let deviceId = attentionDeviceId
    return await performAttentionPreferenceRequest { client, baseURL, token, refreshToken in
      try await client.fetchDeliveryPreferences(
        baseURL: baseURL,
        token: token,
        deviceId: deviceId,
        refreshToken: refreshToken
      )
    }
  }

  /// Updates account-scope notification preferences (event policies, pause,
  /// desktop-first delay) via read-modify-write on `/attention/account/preferences`.
  func updateAttentionAccountPreferences(
    _ patch: AccountAttentionAccountPatch
  ) async -> AccountAttentionDeliveryPreferences? {
    let deviceId = attentionDeviceId
    return await performAttentionPreferenceRequest { client, baseURL, token, refreshToken in
      try await client.updateAccountPreferences(
        baseURL: baseURL,
        token: token,
        deviceId: deviceId,
        patch: patch,
        refreshToken: refreshToken
      )
    }
  }

  /// Mute or unmute one chat on every device signed in to this account.
  /// Returns the account list after the change, or nil when the change did not
  /// land for the account that is signed in now.
  func setAttentionSessionMuted(sessionId: String, muted: Bool) async -> [String]? {
    await performAttentionPreferenceRequest { client, baseURL, token, refreshToken in
      try await client.setSessionMuted(
        baseURL: baseURL,
        token: token,
        sessionId: sessionId,
        muted: muted,
        refreshToken: refreshToken
      )
    }
  }

  /// An Attention preference result counts only for the account that requested it.
  private func performAttentionPreferenceRequest<Value: Sendable>(
    _ operation: (
      AccountAttentionRelayClient,
      URL,
      String,
      @escaping () async -> String?
    ) async throws -> Value
  ) async -> Value? {
    guard isSignedIn,
          let requestedOwnerId = identity?.userId,
          let baseURL = AccountConfig.attentionRelayBaseURL,
          let authorization = currentPairingAuthorization,
          authorization.ownerId == requestedOwnerId,
          let initialSession = try? await freshRelaySession(
            expectedAuthorization: authorization
          ) else {
      return nil
    }
    let refreshToken: () async -> String? = { [weak self] in
      guard let self, self.isPairingCommitAuthorized(authorization) else { return nil }
      return try? await self.freshRelaySession(expectedAuthorization: authorization).token
    }
    guard let result = try? await operation(
      attentionRelay,
      baseURL,
      initialSession.token,
      refreshToken
    ),
      isPairingCommitAuthorized(authorization),
      identity?.userId == requestedOwnerId else {
      return nil
    }
    return result
  }

  private func performAttentionDevicePreferencesUpdate(
    _ request: AccountAttentionDevicePreferencesRequest
  ) async -> Bool {
    guard let baseURL = AccountConfig.attentionRelayBaseURL,
          let initialSession = try? await freshRelaySession(
            expectedAuthorization: request.authorization
          ) else {
      return false
    }
    let refreshToken: () async -> String? = { [weak self] in
      guard let self,
            self.isPairingCommitAuthorized(request.authorization) else {
        return nil
      }
      return try? await self.freshRelaySession(
        expectedAuthorization: request.authorization
      ).token
    }
    do {
      try await attentionRelay.updateDevicePreferences(
        baseURL: baseURL,
        token: initialSession.token,
        deviceId: request.deviceId,
        devicePreferences: request.devicePreferences,
        refreshToken: refreshToken
      )
      return isPairingCommitAuthorized(request.authorization)
    } catch {
      return false
    }
  }

  /// A registration that stopped on a failed keychain read runs again when
  /// the phone is unlocked. No timer.
  private func retryRegistrationWhenKeychainAnswers() {
    guard keychainRetryObserver == nil else { return }
    keychainRetryObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.protectedDataDidBecomeAvailableNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated {
        guard let self, let observer = self.keychainRetryObserver else { return }
        NotificationCenter.default.removeObserver(observer)
        self.keychainRetryObserver = nil
        Task { await PushNotificationService.shared.resumeAccountRegistrationIfAuthorized() }
      }
    }
  }

  private func performAttentionDeviceRegistration(
    _ request: AccountAttentionDeviceRegistrationRequest
  ) async -> Bool {
    guard let baseURL = AccountConfig.attentionRelayBaseURL,
          let initialSession = try? await freshRelaySession(
            expectedAuthorization: request.authorization
          ),
          accountDeviceMutationMatchesCurrentOwnership(
            ownerId: request.authorization.ownerId,
            ownershipEpoch: request.ownershipEpoch,
            state: deviceOwnershipStore.state
          ) else {
      return false
    }
    // A device key or epoch that could not be read is not "none": Relay
    // would issue a new key over the stored one, and a too-low epoch would
    // clear a pending revocation. Register once the keychain answers.
    let storedDeviceKey: String?
    switch deviceKeychain.readAccountDeviceKey(deviceId: request.deviceId) {
    case .value(let key): storedDeviceKey = key
    case .absent: storedDeviceKey = nil
    case .failed:
      retryRegistrationWhenKeychainAnswers()
      return false
    }
    if case .failed = deviceKeychain.readAccountDeviceOwnershipEpoch(deviceId: request.deviceId) {
      retryRegistrationWhenKeychainAnswers()
      return false
    }
    do {
      let pendingRevocation = deviceRevocationStore.pending
      if let pendingRevocation,
         pendingRevocation.ownerId == request.authorization.ownerId,
         pendingRevocation.deviceId == request.deviceId,
         pendingRevocation.ownershipEpoch <= request.ownershipEpoch {
        // Same-account retry: delete the stale row first when possible. A
        // failed delete does not block PUT—the registration is idempotent and
        // still renews this owner's lease.
        await attemptDeviceRevocation(
          pendingRevocation,
          token: initialSession.token
        )
      }
      let register: (String?) async throws -> String? = { [weak self] deviceKey in
        guard let self else { return nil }
        let issuedDeviceKey = try await self.attentionRelay.registerDevice(
          baseURL: baseURL,
          token: initialSession.token,
          deviceId: request.deviceId,
          ownershipEpoch: request.ownershipEpoch,
          apnsToken: request.apnsToken,
          pushToStartToken: request.pushToStartToken,
          clearPushToStartToken: request.clearPushToStartToken,
          bundleId: request.bundleId,
          apsEnvironment: request.apsEnvironment,
          deviceName: UIDevice.current.name,
          preferences: request.preferences,
          deviceKey: deviceKey,
          refreshToken: { [weak self] in
            guard let self,
                  self.isPairingCommitAuthorized(request.authorization),
                  accountDeviceMutationMatchesCurrentOwnership(
                    ownerId: request.authorization.ownerId,
                    ownershipEpoch: request.ownershipEpoch,
                    state: self.deviceOwnershipStore.state
                  ) else {
              return nil
            }
            return try? await self.freshRelaySession(
              expectedAuthorization: request.authorization
            ).token
          }
        )
        // Save it before any account check: Relay already stored its hash for
        // this device id, whichever account is signed in now. A key the
        // Keychain did not store is never confirmed: Relay keeps it pending,
        // so the APNs token still proves this install.
        guard let issuedDeviceKey,
              self.deviceKeychain.saveAccountDeviceKey(issuedDeviceKey, deviceId: request.deviceId) else {
          return nil
        }
        return issuedDeviceKey
      }
      let issuedDeviceKey = try await register(storedDeviceKey)
      guard isPairingCommitAuthorized(request.authorization),
            accountDeviceMutationMatchesCurrentOwnership(
              ownerId: request.authorization.ownerId,
              ownershipEpoch: request.ownershipEpoch,
              state: deviceOwnershipStore.state
            ) else {
        return false
      }
      if let issuedDeviceKey {
        // Relay asks another account for a new key only after this install
        // has presented it once. Present it now so it protects the device at
        // once. If this fails, the next registration presents it instead.
        _ = try? await register(issuedDeviceKey)
      }
      // Registration is Relay's atomic ownership-transfer boundary. Clear a
      // prior account's durable revocation only after this device is confirmed
      // under the current account.
      if let pendingRevocation,
         pendingRevocation.deviceId == request.deviceId,
         pendingRevocation.ownershipEpoch <= request.ownershipEpoch {
        deviceRevocationStore.clear(ifMatching: pendingRevocation)
      }
      return true
    } catch AccountAttentionRelayClient.RelayError.staleOwnership {
      // A newer boundary already won at Relay. This request is permanently
      // superseded and must not enter the retry loop.
      if let pendingRevocation = deviceRevocationStore.pending,
         pendingRevocation.deviceId == request.deviceId,
         pendingRevocation.ownershipEpoch <= request.ownershipEpoch {
        deviceRevocationStore.clear(ifMatching: pendingRevocation)
      }
      return false
    } catch {
      return false
    }
  }

  func reportAttentionActivityToken(
    deviceId: String,
    activityId: String,
    token: String
  ) async -> Bool {
    guard isSignedIn,
          let requestedOwnerId = identity?.userId,
          let baseURL = AccountConfig.attentionRelayBaseURL,
          let initialSession = await pairingSession(),
          initialSession.authorization.ownerId == requestedOwnerId,
          isPairingCommitAuthorized(initialSession.authorization) else {
      return false
    }
    do {
      try await attentionRelay.reportActivityToken(
        baseURL: baseURL,
        token: initialSession.token,
        deviceId: deviceId,
        activityId: activityId,
        activityToken: token,
        refreshToken: { [weak self] in
          guard let self,
                self.isPairingCommitAuthorized(initialSession.authorization) else {
            return nil
          }
          return try? await self.freshRelaySession(
            expectedAuthorization: initialSession.authorization
          ).token
        }
      )
      return isPairingCommitAuthorized(initialSession.authorization)
    } catch {
      return false
    }
  }

  private func clearAttentionSnapshot() {
    let hadSnapshot = ADESharedContainer.defaults.data(
      forKey: ADESharedContainer.attentionSnapshotKey
    ) != nil
    // Also with nothing saved: a write still on its way is dropped.
    ADESharedContainer.clearAttentionSnapshot()
    guard hadSnapshot else { return }
    attentionSnapshotRevision &+= 1
    WidgetReloadBridge.reloadAllTimelines()
  }

  // MARK: - Machines

  /// Load the caller's machines from the directory Worker. Degrades quietly:
  /// no base URL → `.unconfigured`; unreachable → `.unreachable`; the local
  /// pairing flow is never blocked on this.
  /// The order of machine reads: each read takes the next number when it
  /// starts, and a read older than the last one applied never writes. Two
  /// reads can be out at once (a pull and a launch's read), and an older
  /// answer must not hide a computer a newer one listed.
  private var machinesReadsStarted = 0
  private var machinesReadApplied = 0
  private var machinesRefreshCount = 0
  private var machinesRefreshGeneration = 0
  private var machinesLoadTask: Task<Void, Never>?
  private var lastMachinesReadCompletedAt: Date?
  private var lastMachinesReadOwnerId: String?
  private static let foregroundMachinesDebounceInterval: TimeInterval = 2.0
  /// Matches desktop `MACHINES_TTL_MS` (15 s) for triggering background revalidation.
  static let machineMetadataTTL: TimeInterval = 15.0
  /// Bounded stale-while-revalidate grace window (120 s, matching desktop) so
  /// background refreshes keep verified `keptSeparate` readable without unbounded staleness.
  static let machineMetadataStaleGraceTTL: TimeInterval = 120.0

  private func invalidateVerifiedMachinesMetadata(notify: Bool = false) {
    let hadMetadata = lastMachinesReadCompletedAt != nil || lastMachinesReadOwnerId != nil
    lastMachinesReadCompletedAt = nil
    lastMachinesReadOwnerId = nil
    if notify && hadMetadata {
      objectWillChange.send()
    }
  }

  func loadMachines(debounced: Bool = false, force: Bool = false) async {
#if DEBUG
    // A fixture screen keeps its seeded machines.
    if isPreviewSeeded { return }
#endif
    if debounced && !force {
      if let inFlight = machinesLoadTask {
        await inFlight.value
        return
      }
      if machinesState == .loaded,
         let ownerId = identity?.userId,
         lastMachinesReadOwnerId == ownerId,
         let completedAt = lastMachinesReadCompletedAt,
         Date().timeIntervalSince(completedAt) < Self.foregroundMachinesDebounceInterval {
        return
      }
    }
    let task: Task<Void, Never> = Task { @MainActor [weak self] in
      guard let self else { return }
      await self.performLoadMachines(force: force)
    }
    machinesLoadTask = task
    await task.value
    if machinesLoadTask == task {
      machinesLoadTask = nil
    }
  }

  /// Each picker opening can recover a failed read or discover a newly paired
  /// computer, even when the previous list is still warm. Join concurrent
  /// non-forced reads; forced retries invalidate stale metadata immediately.
  func refreshMachineMetadata(forFleetKey fleetKey: String, force: Bool) async {
    guard isSignedIn, machinesState != .unconfigured,
          force || !hasFreshMachineMetadata(forFleetKey: fleetKey) else { return }
    if force {
      await loadMachines(force: true)
    } else if let task = machinesLoadTask {
      await task.value
    } else {
      await loadMachines(force: false)
    }
  }

  private func performLoadMachines(force: Bool = false) async {
    guard isSignedIn, let requestedOwnerId = identity?.userId else { return }
    guard let baseURL = AccountConfig.directoryBaseURL else {
      publishIfChanged(\.machinesState, .unconfigured)
      return
    }
    let refreshGeneration = machinesRefreshGeneration
    machinesReadsStarted += 1
    let readOrder = machinesReadsStarted
    if force || lastMachinesReadOwnerId != requestedOwnerId {
      invalidateVerifiedMachinesMetadata(notify: force)
    }
    machinesRefreshCount += 1
    publishIfChanged(\.machinesRefreshing, true)
    defer {
      if machinesRefreshGeneration == refreshGeneration {
        machinesRefreshCount = max(0, machinesRefreshCount - 1)
        if machinesRefreshCount == 0 { publishIfChanged(\.machinesRefreshing, false) }
      }
    }
    guard let initialSession = await pairingSession() else {
      guard identity?.userId == requestedOwnerId, phase == .signedIn,
            readOrder > machinesReadApplied else { return }
      machinesReadApplied = readOrder
      invalidateVerifiedMachinesMetadata()
      publishIfChanged(\.machinesState, .unreachable("Sign in again to load your computers."))
      return
    }
    guard initialSession.authorization.ownerId == requestedOwnerId,
          isPairingCommitAuthorized(initialSession.authorization), readOrder > machinesReadApplied else { return }

    // An account known to have no computers is read again behind that answer.
    if machines.isEmpty, machinesState != .loaded {
      publishIfChanged(\.machinesState, .loading)
    }
    let refreshToken: () async -> String? = { [weak self] in
      guard let self,
            self.isPairingCommitAuthorized(initialSession.authorization) else { return nil }
      return try? await self.freshRelaySession(
        expectedAuthorization: initialSession.authorization
      ).token
    }
    do {
      // Collapse GET /account/machines + GET /cloud/account + GET /cloud/instances
      // into 1 conditional Worker call (`GET /cloud/bootstrap`), falling back on
      // HTTP 404 (older Worker) or transport mismatch to `GET /account/machines`.
      let cloudClient = CloudServerClient(
        baseURL: baseURL,
        token: initialSession.token,
        refreshToken: refreshToken,
        session: directory.session
      )
      // Capture save counters BEFORE awaiting `/cloud/bootstrap` so concurrent
      // user consent/provider saves are preserved when the response lands.
      let cloudSaveTokenAtStart = AccountCloudStore.shared.captureSaveToken()
      let list: AccountMachineList
      let bootstrapped: CloudServerClient.Bootstrap?
      do {
        bootstrapped = try await cloudClient.bootstrap(includeInstances: true)
      } catch is CancellationError {
        return
      } catch CloudServerClient.Failure.unauthorized {
        throw AccountDirectoryClient.DirectoryError.unauthorized
      } catch CloudServerClient.Failure.transport {
        // Don't double outage timeouts by issuing a second 12 s request to
        // `/account/machines` after a network failure on `/cloud/bootstrap`.
        throw AccountDirectoryClient.DirectoryError.transport("Couldn't reach the machine directory.")
      } catch {
        // Older Workers return 404 (decoded as `nil` above); any other thrown
        // error is an unexpected decode/server failure — capture it and fall
        // back to `GET /account/machines` for resilience.
        CrashReporting.capture(error, context: ["area": "account.cloud_bootstrap"])
        bootstrapped = nil
      }
      if let bootstrapped {
        guard isPairingCommitAuthorized(initialSession.authorization),
              readOrder > machinesReadApplied else { return }
        // Seed account and cloud instances before `machinesState = .loaded`
        // triggers `MachineFleet.observeHiddenMachines()` -> `refreshCloudServerIfStale()`.
        AccountCloudStore.shared.applyBootstrappedAccount(
          bootstrapped.account,
          owner: initialSession.authorization,
          savesAtStart: cloudSaveTokenAtStart
        )
        SyncService.shared?.seedBootstrappedCloudInstances(
          bootstrapped.instances,
          instancesError: bootstrapped.instancesError,
          owner: initialSession.authorization
        )
        list = bootstrapped.machines
      } else {
        list = try await directory.fetchMachineList(
          baseURL: baseURL,
          token: initialSession.token,
          refreshToken: refreshToken
        )
      }
      guard isPairingCommitAuthorized(initialSession.authorization),
            readOrder > machinesReadApplied else { return }
      machinesReadApplied = readOrder
      let fetched = list.machines
      publishIfChanged(\.machines, fetched)
      publishIfChanged(\.forgottenMachines, list.forgotten)
      publishIfChanged(\.removedMachines, list.removed)
      publishIfChanged(\.machineWipes, list.wipes)
      rememberFleetKeys(of: fetched, ownerId: requestedOwnerId)
      SyncService.shared?.adoptVerifiedAccountRelayMetadata(
        from: fetched,
        ownerId: requestedOwnerId
      )
      SyncService.shared?.forgetRemovedAccountMachinePairings(
        removed: list.removed,
        forgotten: list.forgotten,
        activeMachines: fetched
      )
      lastMachinesReadCompletedAt = Date()
      lastMachinesReadOwnerId = requestedOwnerId
      publishIfChanged(\.machinesState, .loaded)
      machinesRead.send(fetched)
    } catch let error as AccountDirectoryClient.DirectoryError {
      guard isPairingCommitAuthorized(initialSession.authorization), readOrder > machinesReadApplied else { return }
      machinesReadApplied = readOrder
      invalidateVerifiedMachinesMetadata()
      publishIfChanged(\.machinesState, .unreachable(error.localizedDescription))
    } catch {
      guard isPairingCommitAuthorized(initialSession.authorization), readOrder > machinesReadApplied else { return }
      machinesReadApplied = readOrder
      invalidateVerifiedMachinesMetadata()
      publishIfChanged(\.machinesState, .unreachable("Couldn't load your computers."))
    }
  }

  func renameMachine(_ machine: AccountMachine, customName: String?) async throws {
    guard isSignedIn,
          let requestedOwnerId = identity?.userId,
          let baseURL = AccountConfig.directoryBaseURL,
          let initialSession = await pairingSession(),
          initialSession.authorization.ownerId == requestedOwnerId,
          isPairingCommitAuthorized(initialSession.authorization) else {
      throw AccountDirectoryClient.DirectoryError.unauthorized
    }
    let renamed = try await directory.renameMachine(
      baseURL: baseURL,
      token: initialSession.token,
      machineKey: machine.machineKey,
      customName: customName,
      refreshToken: { [weak self] in
        guard let self,
              self.isPairingCommitAuthorized(initialSession.authorization) else { return nil }
        return try? await self.freshRelaySession(
          expectedAuthorization: initialSession.authorization
        ).token
      }
    )
    guard isPairingCommitAuthorized(initialSession.authorization) else {
      throw AccountDirectoryClient.DirectoryError.unauthorized
    }
    if let index = machines.firstIndex(where: { $0.machineKey == renamed.machineKey }) {
      machines[index] = renamed
    } else {
      await loadMachines()
    }
  }

  /// Removes `machine` from the account for every device (desktop "Remove from
  /// account"): the server signs that computer out of DAEX. Then drops it
  /// from the local list. A DAEX Cloud computer is refused with
  /// `AccountMachineActionCopy.cloudComputerError`.
  func removeMachineFromAccount(_ machine: AccountMachine) async throws {
    guard isSignedIn,
          let requestedOwnerId = identity?.userId,
          let baseURL = AccountConfig.directoryBaseURL,
          let initialSession = await pairingSession(),
          initialSession.authorization.ownerId == requestedOwnerId,
          isPairingCommitAuthorized(initialSession.authorization) else {
      throw AccountDirectoryClient.DirectoryError.unauthorized
    }
    try await directory.deleteMachine(
      baseURL: baseURL,
      token: initialSession.token,
      machineKey: machine.machineKey,
      refreshToken: { [weak self] in
        guard let self,
              self.isPairingCommitAuthorized(initialSession.authorization) else { return nil }
        return try? await self.freshRelaySession(
          expectedAuthorization: initialSession.authorization
        ).token
      }
    )
    guard isPairingCommitAuthorized(initialSession.authorization) else {
      throw AccountDirectoryClient.DirectoryError.unauthorized
    }
    machines.removeAll { $0.machineKey == machine.machineKey }
    forgottenMachines.removeAll { $0.machineKey == machine.machineKey }
    let removedEntry = AccountRemovedMachine(
      machineKey: machine.machineKey,
      deviceId: machine.deviceId,
      revokedAt: Date().timeIntervalSince1970 * 1000
    )
    removedMachines.removeAll { $0.machineKey == machine.machineKey }
    removedMachines.insert(removedEntry, at: 0)
    SyncService.shared?.forgetRemovedAccountMachinePairings(
      removed: [removedEntry],
      forgotten: [],
      activeMachines: machines
    )
  }

  /// Forgets `machine` for the whole account (desktop "Forget…"): it leaves
  /// the machine list on every device and stays signed in. Then drops it
  /// from the local list and lists it under the forgotten machines.
  func forgetMachineOnAccount(_ machine: AccountMachine) async throws {
    guard isSignedIn,
          let requestedOwnerId = identity?.userId,
          let baseURL = AccountConfig.directoryBaseURL,
          let initialSession = await pairingSession(),
          initialSession.authorization.ownerId == requestedOwnerId,
          isPairingCommitAuthorized(initialSession.authorization) else {
      throw AccountDirectoryClient.DirectoryError.unauthorized
    }
    let forgottenAt = try await directory.forgetMachine(
      baseURL: baseURL,
      token: initialSession.token,
      machineKey: machine.machineKey,
      refreshToken: { [weak self] in
        guard let self,
              self.isPairingCommitAuthorized(initialSession.authorization) else { return nil }
        return try? await self.freshRelaySession(
          expectedAuthorization: initialSession.authorization
        ).token
      }
    )
    guard isPairingCommitAuthorized(initialSession.authorization) else {
      throw AccountDirectoryClient.DirectoryError.unauthorized
    }
    machines.removeAll { $0.machineKey == machine.machineKey }
    forgottenMachines.removeAll { $0.machineKey == machine.machineKey }
    let forgottenEntry = AccountForgottenMachine(
      machineKey: machine.machineKey,
      deviceId: machine.deviceId,
      name: machine.rowLabel,
      forgottenAt: forgottenAt ?? Date().timeIntervalSince1970 * 1000
    )
    forgottenMachines.insert(forgottenEntry, at: 0)
    SyncService.shared?.forgetRemovedAccountMachinePairings(
      removed: [],
      forgotten: [forgottenEntry],
      activeMachines: machines
    )
  }

  /// "Show again" for a forgotten machine: the account lists it once more
  /// from its next heartbeat. Drops it from the forgotten list here and reads
  /// the machine list again.
  func showForgottenMachine(_ machine: AccountForgottenMachine) async throws {
    guard isSignedIn,
          let requestedOwnerId = identity?.userId,
          let baseURL = AccountConfig.directoryBaseURL,
          let initialSession = await pairingSession(),
          initialSession.authorization.ownerId == requestedOwnerId,
          isPairingCommitAuthorized(initialSession.authorization) else {
      throw AccountDirectoryClient.DirectoryError.unauthorized
    }
    try await directory.unforgetMachine(
      baseURL: baseURL,
      token: initialSession.token,
      machineKey: machine.machineKey,
      refreshToken: { [weak self] in
        guard let self,
              self.isPairingCommitAuthorized(initialSession.authorization) else { return nil }
        return try? await self.freshRelaySession(
          expectedAuthorization: initialSession.authorization
        ).token
      }
    )
    guard isPairingCommitAuthorized(initialSession.authorization) else {
      throw AccountDirectoryClient.DirectoryError.unauthorized
    }
    forgottenMachines.removeAll { $0.machineKey == machine.machineKey }
    await loadMachines()
  }

  /// Drops a machine row this phone still shows after the account server
  /// already took it off (a deleted DAEX Cloud computer). No server call.
  func dropMachineLocally(machineKey: String) {
    machines.removeAll { $0.machineKey.caseInsensitiveCompare(machineKey) == .orderedSame }
  }

  /// "Sign out and wipe" another computer: the account server revokes it now
  /// and records a wipe it runs the next time it is online. An account call;
  /// the server decides, and refuses a DAEX Cloud computer.
  /// Returns false when the server took the wipe but this phone's account
  /// changed meanwhile: the caller then leaves the current account's local
  /// state (pairings, hidden machines) alone.
  @discardableResult
  func wipeMachineFromAccount(_ machine: AccountMachine) async throws -> Bool {
    guard isSignedIn,
          let requestedOwnerId = identity?.userId,
          let baseURL = AccountConfig.directoryBaseURL,
          let initialSession = await pairingSession(),
          initialSession.authorization.ownerId == requestedOwnerId,
          isPairingCommitAuthorized(initialSession.authorization) else {
      throw AccountDirectoryClient.DirectoryError.unauthorized
    }
    try await directory.deleteMachine(
      baseURL: baseURL,
      token: initialSession.token,
      machineKey: machine.machineKey,
      wipe: true,
      refreshToken: { [weak self] in
        guard let self,
              self.isPairingCommitAuthorized(initialSession.authorization) else { return nil }
        return try? await self.freshRelaySession(
          expectedAuthorization: initialSession.authorization
        ).token
      }
    )
    // The server took the wipe. If this phone's account changed meanwhile,
    // that account's lists are not this one's to change; the wipe still stands.
    guard isPairingCommitAuthorized(initialSession.authorization) else { return false }
    // Fence reads that started before the wipe: one could otherwise land
    // after it and put the computer back.
    machinesReadsStarted += 1
    machinesReadApplied = machinesReadsStarted
    machines.removeAll { $0.machineKey == machine.machineKey }
    // The status row comes from the server's own answer.
    await loadMachines()
    return true
  }

  // MARK: - Identity mapping

  private func emailAuthActions() -> AccountEmailAuthActions {
    AccountEmailAuthActions(
      startSignIn: { email in
        _ = try await Clerk.shared.auth.signInWithEmailCode(emailAddress: email)
      },
      startSignUp: { email in
        // The sign-in sheet shows "By continuing, you agree to ADE's Terms and
        // Privacy Policy" above every way in; Clerk requires the acceptance
        // while its legal-consent setting is on.
        let signUp = try await Clerk.shared.auth.signUp(
          emailAddress: email,
          unsafeMetadata: Self.signUpMetadata,
          legalAccepted: true
        )
        _ = try await signUp.sendEmailCode()
      },
      verifySignIn: { code in
        guard let signIn = Clerk.shared.auth.currentSignIn else {
          throw AccountError.message("Start the email verification again.")
        }
        _ = try await signIn.verifyCode(code)
      },
      verifySignUp: { code in
        guard let signUp = Clerk.shared.auth.currentSignUp else {
          throw AccountError.message("Start the email verification again.")
        }
        // The code box stays open meanwhile, and a link can bring another code: the account gets the one held now.
        let metadata = Self.signUpMetadata
        if signUp.unsafeMetadata != metadata {
          do {
            try await signUp.update(unsafeMetadata: metadata)
          } catch {
            // Never worth the account: the sign-up goes on with what it has.
            CrashReporting.capture(error, context: ["area": "account.sign_up_code"])
          }
        }
        try await Self.finishSignUp(try await signUp.verifyEmailCode(code))
      }
    )
  }

  /// Where a sign-up made here comes from, attached to the Clerk sign-up as
  /// `unsafe_metadata` (used only when the flow creates an account). A
  /// suggestion: the account server's Clerk webhook keeps it only as a value of
  /// its own closed list (`signupOrigin` in apps/account-directory/src/signupAnalytics.ts).
  /// `daex_signup_code`: the promo code held at sign-in, so the server adds it
  /// even if this phone never gets to. A friend's invite is entered after sign-in.
  private nonisolated static var signUpMetadata: JSON {
    let code = PendingInvite.load().flatMap { PendingInvite.isPromo($0) ? $0 : nil }
    // Null, not left out: it also clears an earlier one.
    return .object(["daex_signup_surface": .string("ios"), "daex_signup_code": code.map { JSON.string($0) } ?? JSON.null])
  }

  /// Finishes a sign-up Clerk holds back only for the legal acceptance
  /// (ClerkKit's Google, GitHub and Apple transfer flow does not send it; the
  /// sheet already showed the agreement). A sign-up still short of an account
  /// after that throws, so it is recorded as a failed sign-in instead of
  /// leaving the sheet signed out with no word.
  private static func finishSignUp(_ signUp: SignUp) async throws {
    var signUp = signUp
    if signUp.status == .missingRequirements, signUp.missingFields.contains(.legalAccepted) {
      signUp = try await signUp.update(legalAccepted: true)
    }
    guard signUp.status == .complete else {
      throw AccountError.message("Your account needs another step. Try again, or use another way to sign in.")
    }
  }

  private static func finishSignUp(in result: TransferFlowResult) async throws -> TransferFlowResult {
    if case .signUp(let signUp) = result { try await finishSignUp(signUp) }
    return result
  }

  private static func outcome(from result: TransferFlowResult) -> AccountAuthenticationOutcome {
    switch result {
    case .signIn: return .returningUser
    case .signUp: return .newAccount
    }
  }

  private static func identity(from user: User) -> AccountIdentity {
    let first = user.firstName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let last = user.lastName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let fullName = [first, last].filter { !$0.isEmpty }.joined(separator: " ")
    let email = user.primaryEmailAddress?.emailAddress ?? user.emailAddresses.first?.emailAddress

    let displayName: String = {
      if !fullName.isEmpty { return fullName }
      if let username = user.username, !username.isEmpty { return username }
      if let email, let local = email.split(separator: "@").first { return String(local) }
      return "Signed in"
    }()

    let provider = user.verifiedExternalAccounts.first?.provider
      ?? user.externalAccounts.first?.provider
    let (providerId, providerLabel) = Self.provider(from: provider)

    return AccountIdentity(
      userId: user.id,
      displayName: displayName,
      email: email,
      imageURL: user.hasImage ? URL(string: user.imageUrl) : nil,
      providerLabel: providerLabel,
      providerId: providerId
    )
  }

  /// Normalize a Clerk external-account provider id (e.g. `oauth_github`,
  /// `github`) into a `(brandId, label)` pair.
  private static func provider(from raw: String?) -> (String, String) {
    guard let raw, !raw.isEmpty else { return ("email", "Email") }
    let id = raw
      .replacingOccurrences(of: "oauth_", with: "")
      .lowercased()
    switch id {
    case "github": return ("github", "GitHub")
    case "google": return ("google", "Google")
    case "apple": return ("apple", "Apple")
    default:
      return (id, id.prefix(1).uppercased() + id.dropFirst())
    }
  }
}

enum AccountError: LocalizedError {
  case message(String)

  var errorDescription: String? {
    switch self {
    case .message(let text): return text
    }
  }
}

/// Item ids this refresh newly settled: seen or dismissed in the delta when
/// they were not before, tombstoned, or dropped from the stream. These are the
/// alerts Notification Center should stop holding.
func accountAttentionSettledItemIds(
  previous: AccountAttentionSnapshot?,
  delta: AccountAttentionSnapshot,
  complete: AccountAttentionSnapshot
) -> Set<String> {
  let previousById = Dictionary(
    (previous?.items ?? []).map { ($0.id, $0) },
    uniquingKeysWith: { first, _ in first }
  )
  // A delta is a cursor replay, so one of its rows can be older than the
  // completed snapshot. Clear a delivered alert only when that snapshot still
  // says the item is settled: the same id can come back unread, and its alert
  // must then stay in Notification Center.
  func isSettledInComplete(_ id: String) -> Bool {
    guard let item = complete.items.first(where: { $0.id == id }) else {
      return true
    }
    return item.seenAt != nil || item.dismissedAt != nil
  }

  var settled = Set<String>()
  for item in delta.items where item.seenAt != nil || item.dismissedAt != nil {
    if let prior = previousById[item.id], prior.seenAt != nil || prior.dismissedAt != nil {
      continue
    }
    guard isSettledInComplete(item.id) else { continue }
    settled.insert(item.id)
  }
  for tombstone in delta.tombstones ?? [] {
    guard isSettledInComplete(tombstone.id) else { continue }
    settled.insert(tombstone.id)
  }
  let remaining = Set(complete.items.map(\.id))
  for id in previousById.keys where !remaining.contains(id) {
    settled.insert(id)
  }
  return settled
}

/// Whether Activity and the widgets draw anything new. Every answer carries a
/// new time, and a new "last seen" for each computer that is online, which is
/// drawn only for one that is not.
func accountAttentionContentChanged(
  from previous: AccountAttentionSnapshot,
  to next: AccountAttentionSnapshot
) -> Bool {
  func drawn(_ machines: [AccountAttentionMachine]?) -> [String: AccountAttentionMachine] {
    Dictionary((machines ?? []).map { machine in
      (machine.machineKey, AccountAttentionMachine(
        machineKey: machine.machineKey,
        accountMachineKey: machine.accountMachineKey,
        name: machine.name,
        online: machine.online,
        lastSeenAt: machine.online ? nil : machine.lastSeenAt
      ))
    }, uniquingKeysWith: { _, latest in latest })
  }
  func byId(_ snapshot: AccountAttentionSnapshot) -> [String: AccountAttentionItem] {
    Dictionary(snapshot.items.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
  }
  guard previous.streamId == next.streamId,
        previous.itemsTruncated == next.itemsTruncated,
        drawn(previous.machines) == drawn(next.machines)
  else { return true }
  // Each item carries its computer's presence too: the earlier items are
  // compared with the presence of now.
  let previousItems = previous.merging(AccountAttentionSnapshot(
    contractVersion: previous.contractVersion,
    streamId: previous.streamId,
    revision: previous.revision,
    generatedAt: next.generatedAt,
    machines: next.machines,
    items: []
  ))
  return byId(previousItems) != byId(next)
}

@MainActor
private final class AccountWebAuthAnchor: NSObject, ASWebAuthenticationPresentationContextProviding {
  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let active = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
    if let window = active?.windows.first(where: \.isKeyWindow) ?? active?.windows.first {
      return window
    }
    if let active { return ASPresentationAnchor(windowScene: active) }
    return ASPresentationAnchor()
  }
}
