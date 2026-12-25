import Foundation

/// The account's voice settings on this phone: the last known ones at once,
/// refreshed from the account, and written back without losing a newer app's fields.
@MainActor
final class VoicePreferencesStore: ObservableObject {
  static let shared = VoicePreferencesStore()

  @Published private(set) var value: VoicePreferences
  /// Set when the last change did not reach the account.
  @Published private(set) var saveError: String?

  private static let cacheKey = "ade.voice.preferences"
  private let defaults: UserDefaults
  /// What the account is known to have. A failed change goes back to it.
  private var confirmed: VoicePreferences
  /// Fields edited locally since the last completed save; queued edits merge
  /// only these so a remote setting read mid-flight is never overwritten.
  private var dirtyKeys = Set<String>()
  private var saving: Task<Void, Never>?
  private var generation = 0
  private var signIn = 0
  private var refreshedAt = Date.distantPast

  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    confirmed = VoicePreferences(stored: Self.cached(in: defaults))
    value = confirmed
  }

  private static func cached(in defaults: UserDefaults) -> Any? {
    defaults.data(forKey: cacheKey).flatMap { try? JSONSerialization.jsonObject(with: $0) }
  }

  /// - Parameter maxAge: leaves settings read less than this ago as they are.
  func refresh(maxAge: TimeInterval = 0) async {
    guard saving == nil, Date().timeIntervalSince(refreshedAt) >= maxAge else { return }
    let started = generation
    guard let all = try? await AccountSettingsClient().readAll(), started == generation else { return }
    refreshedAt = Date()
    confirm(all[VoicePreferences.accountKey])
    if confirmed != value { value = confirmed }
  }

  private func confirm(_ stored: Any?) {
    confirmed = VoicePreferences(stored: stored)
    if let stored, JSONSerialization.isValidJSONObject(stored) {
      defaults.set(try? JSONSerialization.data(withJSONObject: stored), forKey: Self.cacheKey)
    }
  }

  /// Shows the change at once and saves it to the account.
  func change(_ edit: (inout VoicePreferences) -> Void) {
    let previous = value
    var next = previous
    edit(&next)
    guard next != previous else { return }
    value = next
    dirtyKeys.formUnion(next.changedKeys(from: previous))
    saveError = nil
    generation += 1
    let (started, account) = (generation, signIn)
    let earlier = saving
    saving = Task { [weak self] in
      await earlier?.value
      // A newer change carries this one along.
      guard let self, started == self.generation else { return }
      do {
        // Onto what the account has now: another device may have changed another field.
        let client = AccountSettingsClient()
        let stored = try await client.read(scope: "all", key: VoicePreferences.accountKey)
        guard account == self.signIn, started == self.generation else { return }
        let merged = next.merged(into: stored, keys: self.dirtyKeys)
        try await client.write(key: VoicePreferences.accountKey, value: merged)
        guard account == self.signIn else { return }
        self.confirm(merged)
        guard started == self.generation else { return }
        self.dirtyKeys.removeAll()
        if self.confirmed != self.value { self.value = self.confirmed }
        self.saving = nil
      } catch {
        guard started == self.generation else { return }
        self.dirtyKeys.removeAll()
        self.value = self.confirmed
        self.saveError = error.localizedDescription
        self.saving = nil
      }
    }
  }

  func reset() {
    generation += 1
    signIn += 1
    saving?.cancel()
    saving = nil
    dirtyKeys.removeAll()
    saveError = nil
    refreshedAt = .distantPast
    defaults.removeObject(forKey: Self.cacheKey)
    confirmed = VoicePreferences()
    value = confirmed
  }
}
