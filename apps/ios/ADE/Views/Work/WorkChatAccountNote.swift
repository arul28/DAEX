import SwiftUI

/// Which login, API key, or source a chat runs on, as one quiet row pinned to
/// the bottom of Chat Info. The phone's twin of desktop `ChatAccountNote`
/// (`apps/desktop/src/renderer/components/chat/ChatAccountNote.tsx`).
///
/// Visible in EVERY chat:
/// - Saved API keys / custom connections show the key/connection name + a
///   starred-out key pill (`••••••••4816`, always `••••••••` in Streamer Mode).
/// - Multi-account subscriptions (Claude / Codex) show the active account email
///   and allow switching to another signed-in account or compatible API key on
///   the chat's machine — even mid-turn (`queueIfBusy: true`, showing
///   `Next turn → <target>`).
/// - Antigravity Gemini chats can switch between `Google sign-in` and saved
///   `Gemini API` (including mid-turn).
/// - Single-identity and read-only chats (Copilot, Grok Build, Devin, DAEX Free
///   Models, side chats, CLI sessions, unreachable remote/Cloud chats) show a
///   clear source row without offering invalid local-only switches.
struct WorkChatAccountNoteModel: Equatable {
  /// Provider family, for the logo.
  var provider: String
  /// Active source label: email, key/connection name, or provider source.
  var primary: String
  /// Starred key tail (`••••••••4816` or `••••••••` in Streamer Mode) for API keys.
  var maskedKey: String? = nil
  /// Stable identity of the currently active source (matches `targetId` in
  /// `AgentChatPendingAccountSwitch`, e.g. `account:work`, `key:anthropic:default`, `api:<id>`).
  var currentTargetId: String? = nil
  /// The account the chat runs on now, when it is a registry account.
  var current: ProviderAccount?
  /// Re-selection target for the active non-account source so tapping the active
  /// row while a mid-turn switch is queued cancels the queued switch via `updateSession`.
  var currentCancelTarget: WorkChatAccountConnectionTarget? = nil
  /// Other signed-in accounts the chat can move to via `chat.switchAccount`.
  var targets: [ProviderAccount]
  /// Compatible connection/API-key/Google/account targets switchable via `chat.updateSession`.
  var connectionTargets: [WorkChatAccountConnectionTarget] = []
}

/// A compatible non-account (or keyed-to-account / Antigravity Google / OpenCode)
/// payer switch target offered alongside account targets in `WorkChatAccountNote`.
struct WorkChatAccountConnectionTarget: Equatable, Identifiable {
  enum Kind: Equatable {
    case providerAccount(harness: ConnectionHarness, instanceId: String)
    case nativeKey(harness: ConnectionHarness, provider: NativeApiKeyProvider, revision: String, isCloud: Bool)
    case apiConnection(harness: ConnectionHarness, connectionId: String, revision: String, modelId: String)
    case antigravityGoogle
    case openCodeConnection(selection: ConnectionSelection, modelId: String)
  }

  let id: String
  let title: String
  let detail: String?
  let maskedTail: String?
  let kind: Kind
}

/// Formats an API key tail into a clean starred-out pill (`••••••••4816`).
/// Always redacts to `"••••••••"` when Streamer Mode is active.
func workFormatStarredKeyTail(_ rawTail: String?, masked: Bool) -> String {
  guard !masked else { return "••••••••" }
  guard let rawTail else { return "••••••••" }
  let stripped = rawTail
    .trimmingCharacters(in: .whitespacesAndNewlines)
    .replacingOccurrences(of: "•", with: "")
    .replacingOccurrences(of: "·", with: "")
    .replacingOccurrences(of: "*", with: "")
    .replacingOccurrences(of: ".", with: "")
  guard !stripped.isEmpty else { return "••••••••" }
  let suffix = String(stripped.suffix(4))
  return "••••••••\(suffix)"
}

/// Formats a queued mid-turn account/key switch label, redacting emails and
/// custom key names when Streamer Mode is active.
func workFormatPendingAccountSwitchLabel(_ pending: AgentChatPendingAccountSwitch, streamerMode: Bool) -> String {
  if streamerMode {
    if pending.maskedTail != nil { return "API key · ••••••••" }
    return "Queued switch"
  }
  if let tail = pending.maskedTail, !tail.isEmpty {
    return "\(pending.label) · \(workFormatStarredKeyTail(tail, masked: false))"
  }
  return pending.label
}

private func workNativeApiKeySourceName(provider: String) -> String {
  switch provider.lowercased() {
  case "claude": return "Anthropic API"
  case "codex": return "OpenAI API"
  case "antigravity": return "Gemini API"
  case "grok": return "xAI API"
  default: return "\(workChatSurfaceProviderName(provider)) API"
  }
}

private func workDefaultSourceLabel(
  provider: String,
  modelId: String?
) -> String {
  let cleanModel = nonEmptyTrimmed(modelId) ?? ""
  if !cleanModel.isEmpty, workIsAdeFreeModel(cleanModel) {
    return "\(Brand.name) Free Models"
  }
  switch provider.lowercased() {
  case "claude": return "Claude sign-in"
  case "codex": return "ChatGPT sign-in"
  case "antigravity": return "Google sign-in"
  case "grok": return "Grok Build"
  case "copilot": return "GitHub sign-in"
  case "devin": return "Devin Cloud"
  case "opencode":
    if cleanModel.hasPrefix("opencode/opencode-go/") { return "OpenCode Go" }
    if cleanModel.hasPrefix("opencode/opencode/") { return "OpenCode Zen" }
    return "OpenCode"
  default:
    return "\(workChatSurfaceProviderName(provider)) sign-in"
  }
}

/// Extracts `providerConnections[provider].accountEmail` from an `ai.getStatus` payload.
func workProviderConnectionAccountEmail(from aiStatus: [String: Any]?, provider: String) -> String? {
  guard let connections = aiStatus?["providerConnections"] as? [String: Any],
        let connection = connections[provider.lowercased()] as? [String: Any]
  else { return nil }
  return nonEmptyTrimmed(connection["accountEmail"] as? String)
}

/// The chat machine's account registry for one provider, its usage readings,
/// and the provider connection's signed-in email when reported by `ai.getStatus`.
struct WorkChatAccountRegistry: Equatable {
  var accounts: [ProviderAccount]
  var quota: MobileUsageQuotaSnapshot?
  var providerAccountEmail: String? = nil
}

func workChatAccountNoteModel(
  provider rawProvider: String?,
  modelId: String? = nil,
  instanceId: String?,
  presetId: String?,
  credentialId: String?,
  openCodeSelection: ConnectionSelection? = nil,
  antigravityGoogle: Bool? = nil,
  providerAccountEmail: String? = nil,
  accounts: [ProviderAccount]?,
  apiConnections: [ApiConnectionItem] = [],
  nativeKeys: [NativeKeySource] = [],
  cloudSignIns: CloudAccountSignIns? = nil,
  machineKey: String? = nil,
  isCloud: Bool = false,
  keptSeparate: Bool = true,
  allowConnectionSwitches: Bool = false,
  streamerMode: Bool = false
) -> WorkChatAccountNoteModel? {
  guard let provider = nonEmptyTrimmed(rawProvider)?.lowercased() else { return nil }
  let cleanModelId = nonEmptyTrimmed(modelId)
  let cleanPresetId = nonEmptyTrimmed(presetId)
  let cleanCredentialId = nonEmptyTrimmed(credentialId)
  let harness = ConnectionHarness(rawValue: provider)
  let effectiveMachineKey = isCloud ? IntegrationWhereScope.cloudKey : nonEmptyTrimmed(machineKey)

  func connectionTargets(excluding activeId: String?) -> [WorkChatAccountConnectionTarget] {
    guard allowConnectionSwitches, let harness, let model = cleanModelId, let mKey = effectiveMachineKey else {
      return []
    }
    var out: [WorkChatAccountConnectionTarget] = []
    if harness == .antigravity {
      if activeId != "account:google", workGeminiKeySupports(model) {
        out.append(WorkChatAccountConnectionTarget(
          id: "account:google",
          title: "Google sign-in",
          detail: streamerMode ? nil : nonEmptyTrimmed(providerAccountEmail),
          maskedTail: nil,
          kind: .antigravityGoogle
        ))
      }
      if activeId != "key:antigravity-gemini:default", workGeminiKeySupports(model) {
        if isCloud {
          let state = cloudSignIns?.launchKeyState("antigravity")
          if (state == .automatic || state == .explicit),
             let version = cloudSignIns?.launchKeyVersion("antigravity")?.value {
            out.append(WorkChatAccountConnectionTarget(
              id: "key:antigravity-gemini:default",
              title: "Gemini API",
              detail: nil,
              maskedTail: workFormatStarredKeyTail(nil, masked: streamerMode),
              kind: .nativeKey(harness: .antigravity, provider: .antigravityGemini, revision: version, isCloud: true)
            ))
          }
        } else if let native = nativeKeys.first(where: {
          $0.nativeKeyRef.provider == NativeApiKeyProvider.antigravityGemini.rawValue
            && $0.whereScope.allowsMachine(mKey, keptSeparate: keptSeparate)
        }) {
          out.append(WorkChatAccountConnectionTarget(
            id: "key:antigravity-gemini:default",
            title: "Gemini API",
            detail: nil,
            maskedTail: workFormatStarredKeyTail(nil, masked: streamerMode),
            kind: .nativeKey(harness: .antigravity, provider: .antigravityGemini, revision: native.nativeKeyRef.revision, isCloud: false)
          ))
        }
      }
      return out
    }

    if harness == .claude || harness == .codex {
      if let nativeProvider = harness.nativeKeyProvider {
        let nativeId = "key:\(nativeProvider.rawValue):default"
        if activeId != nativeId {
          if isCloud {
            let state = cloudSignIns?.launchKeyState(provider)
            if (state == .automatic || state == .explicit),
               let version = cloudSignIns?.launchKeyVersion(provider)?.value {
              out.append(WorkChatAccountConnectionTarget(
                id: nativeId,
                title: workNativeApiKeySourceName(provider: provider),
                detail: nil,
                maskedTail: workFormatStarredKeyTail(nil, masked: streamerMode),
                kind: .nativeKey(harness: harness, provider: nativeProvider, revision: version, isCloud: true)
              ))
            }
          } else if let native = nativeKeys.first(where: {
            $0.nativeKeyRef.provider == nativeProvider.rawValue
              && $0.whereScope.allowsMachine(mKey, keptSeparate: keptSeparate)
          }) {
            out.append(WorkChatAccountConnectionTarget(
              id: nativeId,
              title: workNativeApiKeySourceName(provider: provider),
              detail: nil,
              maskedTail: workFormatStarredKeyTail(nil, masked: streamerMode),
              kind: .nativeKey(harness: harness, provider: nativeProvider, revision: native.nativeKeyRef.revision, isCloud: false)
            ))
          }
        }
      }
      let target = ConnectionTarget(machineKey: mKey, harness: harness)
      for item in apiConnections where item.effectiveHarnesses.contains(harness) {
        let apiId = "api:\(item.id)"
        guard activeId != apiId,
              let route = item.route(for: target, model: model, keptSeparate: keptSeparate, nativeKeys: nativeKeys)
        else { continue }
        let title = streamerMode ? "Custom API" : (nonEmptyTrimmed(item.name) ?? "Custom API")
        out.append(WorkChatAccountConnectionTarget(
          id: apiId,
          title: title,
          detail: nil,
          maskedTail: workFormatStarredKeyTail(item.keyTail, masked: streamerMode),
          kind: .apiConnection(harness: harness, connectionId: item.id, revision: route.revision, modelId: route.modelId)
        ))
      }
      return out
    }

    if harness == .opencode {
      let target = ConnectionTarget(machineKey: mKey, harness: .opencode)
      let baseModel = openCodeRegistryParts(model)?.modelId ?? model
      for item in apiConnections where item.effectiveHarnesses.contains(.opencode) {
        let apiId = "api:\(item.id)"
        guard activeId != apiId else { continue }
        let lookupModel = item.openCodeConsole == true ? model : baseModel
        guard let checked = item.route(for: target, model: lookupModel, keptSeparate: keptSeparate, nativeKeys: nativeKeys) else {
          continue
        }
        let source = item.openCodeConsole == true
          ? (ApiConnectionValidation.openCodeConsoleModelSource(checked.modelId) ?? "opencode")
          : "custom:\(item.id)"
        let selection = ConnectionSelection(source: source, id: apiId, keyVersion: checked.revision)
        let sourceLabel = source == "opencode-go" ? "OpenCode Go"
          : source == "opencode" ? "OpenCode Zen"
          : "Custom API"
        let title = streamerMode ? sourceLabel : (nonEmptyTrimmed(item.name) ?? sourceLabel)
        out.append(WorkChatAccountConnectionTarget(
          id: apiId,
          title: title,
          detail: nil,
          maskedTail: workFormatStarredKeyTail(item.keyTail, masked: streamerMode),
          kind: .openCodeConnection(selection: selection, modelId: checked.modelId)
        ))
      }
    }

    return out
  }

  let forProvider = (accounts ?? []).filter { $0.provider == provider }
  let signedInAccounts = forProvider.filter { ($0.signedIn || $0.cloudToken == true) && $0.sameLoginAs == nil }

  func keyedToAccountTargets(for harness: ConnectionHarness) -> [WorkChatAccountConnectionTarget] {
    guard allowConnectionSwitches, !isCloud || (provider == "claude" && cloudSignIns?.claudePlanOn == true),
          ProviderAccountProvider(rawValue: provider) != nil else { return [] }
    return signedInAccounts.map { account in
      WorkChatAccountConnectionTarget(
        id: "account:\(account.id)",
        title: streamerMode ? account.anonymousName : account.menuNameParts.title,
        detail: streamerMode ? nil : account.menuNameParts.domain,
        maskedTail: nil,
        kind: .providerAccount(harness: harness, instanceId: account.id)
      )
    }
  }

  // 1. Direct API connection encoded in `presetId` (`ConnectionRoute`).
  if let cleanPresetId, let route = ConnectionRoute(presetId: cleanPresetId) {
    let item = apiConnections.first(where: { $0.id == route.id })
    let label = streamerMode ? "Custom API" : (nonEmptyTrimmed(item?.name) ?? "Custom API")
    let maskedKey = workFormatStarredKeyTail(item?.keyTail, masked: streamerMode)
    let activeId = "api:\(route.id)"
    let accountSwitchTargets = harness.map(keyedToAccountTargets(for:)) ?? []
    let cancelTarget: WorkChatAccountConnectionTarget? = allowConnectionSwitches
      ? WorkChatAccountConnectionTarget(
        id: activeId,
        title: label,
        detail: nil,
        maskedTail: maskedKey,
        kind: .apiConnection(harness: route.harness, connectionId: route.id, revision: route.revision, modelId: route.model)
      )
      : nil
    return WorkChatAccountNoteModel(
      provider: provider,
      primary: label,
      maskedKey: maskedKey,
      currentTargetId: activeId,
      current: nil,
      currentCancelTarget: cancelTarget,
      targets: [],
      connectionTargets: accountSwitchTargets + connectionTargets(excluding: activeId)
    )
  }

  // 2. OpenCode API connection (`openCodeSelection` with `api:*`).
  if let selection = openCodeSelection, selection.id.hasPrefix("api:") {
    let connId = String(selection.id.dropFirst(4))
    let item = apiConnections.first(where: { $0.id == connId })
    let sourceLabel = selection.source == "opencode-go" ? "OpenCode Go"
      : selection.source == "opencode" ? "OpenCode Zen"
      : "Custom API"
    let label = streamerMode ? sourceLabel : (nonEmptyTrimmed(item?.name) ?? sourceLabel)
    let maskedKey = workFormatStarredKeyTail(item?.keyTail, masked: streamerMode)
    let cancelTarget: WorkChatAccountConnectionTarget? = (allowConnectionSwitches && cleanModelId != nil)
      ? WorkChatAccountConnectionTarget(
        id: selection.id,
        title: label,
        detail: nil,
        maskedTail: maskedKey,
        kind: .openCodeConnection(selection: selection, modelId: cleanModelId ?? "")
      )
      : nil
    return WorkChatAccountNoteModel(
      provider: provider,
      primary: label,
      maskedKey: maskedKey,
      currentTargetId: selection.id,
      current: nil,
      currentCancelTarget: cancelTarget,
      targets: [],
      connectionTargets: connectionTargets(excluding: selection.id)
    )
  }

  // 3. Native API key (`credentialId` present).
  if let cleanCredentialId {
    let nativeProvider = harness?.nativeKeyProvider?.rawValue ?? provider
    let activeId = "key:\(nativeProvider):\(cleanCredentialId)"
    let matchingApi = apiConnections.first { $0.nativeKeyRef?.provider == nativeProvider }
    let label = workNativeApiKeySourceName(provider: provider)
    let maskedKey = workFormatStarredKeyTail(matchingApi?.keyTail, masked: streamerMode)
    let accountSwitchTargets = harness.map(keyedToAccountTargets(for:)) ?? []
    let cancelTarget: WorkChatAccountConnectionTarget? = {
      guard allowConnectionSwitches, let harness, let nativeKind = harness.nativeKeyProvider else { return nil }
      let revision: String?
      if isCloud {
        revision = cloudSignIns?.launchKeyVersion(provider)?.value
      } else if let mKey = effectiveMachineKey {
        revision = nativeKeys.first(where: {
          $0.nativeKeyRef.provider == nativeKind.rawValue
            && $0.whereScope.allowsMachine(mKey, keptSeparate: keptSeparate)
        })?.nativeKeyRef.revision
      } else {
        revision = nil
      }
      guard let revision else { return nil }
      return WorkChatAccountConnectionTarget(
        id: activeId,
        title: label,
        detail: nil,
        maskedTail: maskedKey,
        kind: .nativeKey(harness: harness, provider: nativeKind, revision: revision, isCloud: isCloud)
      )
    }()
    return WorkChatAccountNoteModel(
      provider: provider,
      primary: label,
      maskedKey: maskedKey,
      currentTargetId: activeId,
      current: nil,
      currentCancelTarget: cancelTarget,
      targets: [],
      connectionTargets: accountSwitchTargets + connectionTargets(excluding: activeId)
    )
  }

  // 4. Non-connection harness preset.
  if cleanPresetId != nil {
    return WorkChatAccountNoteModel(
      provider: provider,
      primary: "Custom provider",
      maskedKey: nil,
      currentTargetId: nil,
      current: nil,
      targets: []
    )
  }

  // 5. Multi-account subscriptions (Claude / Codex).
  if ProviderAccountProvider(rawValue: provider) != nil {
    let boundId = nonEmptyTrimmed(instanceId) ?? provider
    if let current = forProvider.first(where: { $0.id == boundId }) ?? forProvider.first(where: \.isDefault),
       let primary = current.email ?? nonEmptyTrimmed(current.label) {
      let activeId = "account:\(current.id)"
      let targets = signedInAccounts.filter { $0.id != current.id }
      return WorkChatAccountNoteModel(
        provider: provider,
        primary: primary,
        maskedKey: nil,
        currentTargetId: activeId,
        current: current,
        targets: targets,
        connectionTargets: connectionTargets(excluding: activeId)
      )
    }
    let fallbackLabel = workDefaultSourceLabel(
      provider: provider,
      modelId: cleanModelId
    )
    let statusEmail = nonEmptyTrimmed(providerAccountEmail)
    let fallbackPrimary = statusEmail.map { streamerMode ? fallbackLabel : $0 } ?? fallbackLabel
    let activeId = "account:\(boundId)"
    return WorkChatAccountNoteModel(
      provider: provider,
      primary: fallbackPrimary,
      maskedKey: nil,
      currentTargetId: activeId,
      current: nil,
      targets: [],
      connectionTargets: connectionTargets(excluding: activeId)
    )
  }

  // 6. Single-identity & all other providers (Antigravity, Copilot, Grok Build, Devin, OpenCode, Free Models, etc.).
  let defaultLabel = workDefaultSourceLabel(
    provider: provider,
    modelId: cleanModelId
  )
  let isFreeModel = cleanModelId.map(workIsAdeFreeModel) == true
  let resolvedEmail = (isFreeModel || provider == "opencode") ? nil : nonEmptyTrimmed(providerAccountEmail)
  let primary = resolvedEmail.map { streamerMode ? defaultLabel : $0 } ?? defaultLabel
  let activeId: String? = {
    if provider == "antigravity" || antigravityGoogle == true { return "account:google" }
    if provider == "copilot" { return "account:github" }
    return nil
  }()
  let cancelTarget: WorkChatAccountConnectionTarget? = (allowConnectionSwitches && activeId == "account:google")
    ? WorkChatAccountConnectionTarget(
      id: "account:google",
      title: "Google sign-in",
      detail: nil,
      maskedTail: nil,
      kind: .antigravityGoogle
    )
    : nil
  return WorkChatAccountNoteModel(
    provider: provider,
    primary: primary,
    maskedKey: nil,
    currentTargetId: activeId,
    current: nil,
    currentCancelTarget: cancelTarget,
    targets: [],
    connectionTargets: connectionTargets(excluding: activeId)
  )
}

/// The tighter of an account's five-hour and weekly room, in percent, when known.
func workChatAccountRoomLeft(_ account: ProviderAccount, quota: MobileUsageQuotaSnapshot?) -> Double? {
  let left = providerAccountWindows(account, snapshot: quota)
    .filter { $0.windowType == "five_hour" || $0.windowType == "weekly" }
    .map { adeUsageDisplayPercentLeft($0) }
  return left.min()
}

struct WorkChatAccountNote: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @ObservedObject private var apiConnectionsStore = ApiConnectionsStore.shared
  @ObservedObject private var cloudLaunchStore = AccountCloudLaunchStore.shared

  let provider: String
  var modelId: String? = nil
  let instanceId: String?
  let presetId: String?
  let credentialId: String?
  var openCodeSelection: ConnectionSelection? = nil
  var antigravityGoogle: Bool? = nil
  var providerAccountEmail: String? = nil
  var pendingAccountSwitch: AgentChatPendingAccountSwitch? = nil
  var machineKey: String? = nil
  var isCloud: Bool = false
  var keptSeparate: Bool = true
  /// Machine plus provider. A chat switch renders the last answer at once and
  /// reads again behind it, so the row does not blink.
  let cacheKey: String
  /// Reads the chat machine's accounts; nil when that machine cannot list them.
  let loadAccounts: (@MainActor () async throws -> WorkChatAccountRegistry)?
  /// A turn is running; switching queues for the next turn (`queueIfBusy: true`).
  var busy = false
  /// Moves the chat to another account; returns the sentence to show on refusal.
  let onSwitch: (@MainActor (String) async -> String?)?
  /// Moves the chat to another compatible API key / Google / OpenCode connection.
  var onSwitchConnection: (@MainActor (WorkChatAccountConnectionTarget) async -> String?)? = nil

  @MainActor private static var cache: [String: WorkChatAccountRegistry] = [:]

  /// The last read, with the key it was read for: another machine's accounts
  /// never stand in for this one's.
  @State private var registry: (key: String, value: WorkChatAccountRegistry)?
  @State private var pendingId: String?
  @State private var errorMessage: String?

  private var resolvedRegistry: WorkChatAccountRegistry? {
    registry?.key == cacheKey ? registry?.value : Self.cache[cacheKey]
  }

  private var model: WorkChatAccountNoteModel? {
    workChatAccountNoteModel(
      provider: provider,
      modelId: modelId,
      instanceId: instanceId,
      presetId: presetId,
      credentialId: credentialId,
      openCodeSelection: openCodeSelection,
      antigravityGoogle: antigravityGoogle,
      providerAccountEmail: nonEmptyTrimmed(providerAccountEmail) ?? resolvedRegistry?.providerAccountEmail,
      accounts: resolvedRegistry?.accounts,
      apiConnections: apiConnectionsStore.connections,
      nativeKeys: apiConnectionsStore.nativeKeys,
      cloudSignIns: isCloud ? cloudLaunchStore.currentAccountSignIns : nil,
      machineKey: machineKey,
      isCloud: isCloud,
      keptSeparate: keptSeparate,
      allowConnectionSwitches: onSwitchConnection != nil,
      streamerMode: streamerMode
    )
  }

  private func canCancelQueuedSwitch(_ model: WorkChatAccountNoteModel) -> Bool {
    guard pendingAccountSwitch != nil else { return false }
    return (onSwitch != nil && model.current != nil)
      || (onSwitchConnection != nil && model.currentCancelTarget != nil)
  }

  private func canSwitch(_ model: WorkChatAccountNoteModel) -> Bool {
    let hasAccounts = onSwitch != nil && !model.targets.isEmpty
    let hasConnections = onSwitchConnection != nil && !model.connectionTargets.isEmpty
    return hasAccounts || hasConnections || canCancelQueuedSwitch(model)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      // Always present, so the read below runs before there is a row to show.
      Color.clear.frame(height: 0)
      if let model {
        // The divider belongs to the row: a chat with nothing to name leaves
        // no line behind (desktop's footer rule).
        WorkChatInfoHairline()
        VStack(alignment: .leading, spacing: 0) {
          if canSwitch(model) {
            switcher(model: model)
          } else {
            row(model: model, switchable: false)
          }
          if let errorMessage {
            Button {
              self.errorMessage = nil
            } label: {
              Label(errorMessage, systemImage: "exclamationmark.circle")
                .font(.caption2)
                .foregroundStyle(ADEColor.danger)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 16)
            .padding(.bottom, 8)
            .accessibilityHint("Dismisses the message")
          }
        }
      }
    }
    // Read again when the bound account changes (a move), the host connects, or the chat does.
    .task(id: "\(cacheKey)|\(instanceId ?? "")|\(credentialId ?? "")|\(loadAccounts != nil)") {
      guard let loadAccounts else { return }
      let key = cacheKey
      do {
        let next = try await loadAccounts()
        guard !Task.isCancelled else { return }
        Self.cache[key] = next
        registry = (key, next)
      } catch is CancellationError {
      } catch let decodeError as DecodingError {
        // The host and the phone disagree on the account list's shape: a bug.
        CrashReporting.capture(decodeError, context: ["area": "chat.account_list"])
      } catch {
        // Offline, refused or an older host: the row is decoration on a
        // working chat, so the last answer (or nothing) stays on screen.
        CrashReporting.breadcrumb("chat.account", message: "account read failed", data: ["error": error.localizedDescription])
      }
    }
  }

  private func displayPrimary(for model: WorkChatAccountNoteModel) -> String {
    if streamerMode {
      if let current = model.current { return current.anonymousName }
      if model.primary.contains("@") { return "\(workChatSurfaceProviderName(model.provider)) account" }
    }
    return model.primary
  }

  private func displayPendingLabel(_ pending: AgentChatPendingAccountSwitch) -> String {
    workFormatPendingAccountSwitchLabel(pending, streamerMode: streamerMode)
  }

  private func row(model: WorkChatAccountNoteModel, switchable: Bool) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      HStack(spacing: 8) {
        Group {
          if let asset = providerAssetName(model.provider) {
            ADEProviderMark(assetName: asset, size: 14)
          } else {
            Image(systemName: providerIcon(model.provider))
              .font(.system(size: 11, weight: .semibold))
              .foregroundStyle(ADEColor.textMuted)
              .frame(width: 14, height: 14)
          }
        }
        .opacity(0.85)
        Text(displayPrimary(for: model))
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
          .truncationMode(.middle)
        if let maskedKey = model.maskedKey {
          Text(maskedKey)
            .font(.system(size: 10, weight: .medium, design: .monospaced))
            .foregroundStyle(ADEColor.textMuted)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(ADEColor.textPrimary.opacity(0.06), in: Capsule(style: .continuous))
            .lineLimit(1)
        }
        Spacer(minLength: 8)
        if pendingId != nil {
          ProgressView().controlSize(.mini)
        } else if switchable {
          Image(systemName: "chevron.up.chevron.down")
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
        }
      }
      if let pending = pendingAccountSwitch {
        HStack(spacing: 4) {
          Image(systemName: "arrow.turn.down.right")
            .font(.system(size: 9, weight: .semibold))
            .foregroundStyle(ADEColor.accentText)
          Text("Next turn → \(displayPendingLabel(pending))")
            .font(.caption2.weight(.medium))
            .foregroundStyle(ADEColor.accentText)
            .lineLimit(1)
            .truncationMode(.middle)
        }
        .padding(.leading, 22)
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, pendingAccountSwitch == nil ? 0 : 8)
    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
    .contentShape(.rect)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(accessibilityLabel(model))
    .accessibilityValue(pendingId != nil ? "Switching" : (pendingAccountSwitch.map { "Next turn \(displayPendingLabel($0))" } ?? ""))
  }

  private func accessibilityLabel(_ model: WorkChatAccountNoteModel) -> String {
    let providerName = workChatSurfaceProviderName(model.provider)
    let label = displayPrimary(for: model)
    if model.maskedKey != nil { return "\(providerName) runs on \(label) API key" }
    if model.current == nil { return "\(providerName) runs on \(label)" }
    return streamerMode ? "Runs on a \(providerName) account" : "Runs on \(providerName) account \(label)"
  }

  /// The second line of an account row: its `@domain` and the room it has left.
  @ViewBuilder
  private func accountMenuDetail(_ account: ProviderAccount, quota: MobileUsageQuotaSnapshot?) -> some View {
    let parts = [streamerMode ? nil : account.menuNameParts.domain, roomLabel(account, quota: quota)].compactMap { $0 }
    if !parts.isEmpty { Text(parts.joined(separator: " · ")) }
  }

  private func switcher(model: WorkChatAccountNoteModel) -> some View {
    let quota = resolvedRegistry?.quota
    return ADEMenu {
      Section("Run this chat on") {
        // Active source row — tapping while a switch is queued cancels the queued switch.
        Button {
          if pendingAccountSwitch != nil {
            if let current = model.current, let onSwitch {
              switchToAccount(current, onSwitch: onSwitch)
            } else if let cancelTarget = model.currentCancelTarget, let onSwitchConnection {
              switchToConnection(cancelTarget, onSwitchConnection: onSwitchConnection)
            }
          }
        } label: {
          if let current = model.current {
            Label(streamerMode ? current.anonymousName : current.menuNameParts.title, systemImage: "checkmark")
            accountMenuDetail(current, quota: quota)
          } else {
            let label = [displayPrimary(for: model), model.maskedKey].compactMap { $0 }.joined(separator: " · ")
            Label(label, systemImage: "checkmark")
          }
        }
        .accessibilityAddTraits(.isSelected)

        if let onSwitch {
          ForEach(model.targets) { target in
            let isQueued = pendingAccountSwitch?.targetId == "account:\(target.id)"
            Button {
              switchToAccount(target, onSwitch: onSwitch)
            } label: {
              if isQueued {
                Label(streamerMode ? target.anonymousName : target.menuNameParts.title, systemImage: "clock")
              } else {
                Text(streamerMode ? target.anonymousName : target.menuNameParts.title)
              }
              accountMenuDetail(target, quota: quota)
            }
            .disabled(pendingId != nil)
          }
        }

        if let onSwitchConnection {
          ForEach(model.connectionTargets) { target in
            let isQueued = pendingAccountSwitch?.targetId == target.id
            Button {
              switchToConnection(target, onSwitchConnection: onSwitchConnection)
            } label: {
              if isQueued {
                Label(target.title, systemImage: "clock")
              } else {
                Text(target.title)
              }
              if let tail = target.maskedTail {
                Text(tail)
              } else if let detail = target.detail {
                Text(detail)
              }
            }
            .disabled(pendingId != nil)
          }
        }
      }
      if busy {
        Text(canCancelQueuedSwitch(model) ? "Tap the active source to cancel the queued switch." : "Changes take effect on the next turn.")
      }
    } label: {
      row(model: model, switchable: true)
    }
    .buttonStyle(.plain)
    .disabled(pendingId != nil)
    .accessibilityHint("Changes the account or API key for this chat")
    .accessibilityIdentifier("Work.ChatInfo.Account")
  }

  private func roomLabel(_ account: ProviderAccount, quota: MobileUsageQuotaSnapshot?) -> String? {
    workChatAccountRoomLeft(account, quota: quota).map { "\(Int($0.rounded()))% left" }
  }

  private func switchToAccount(_ target: ProviderAccount, onSwitch: @escaping @MainActor (String) async -> String?) {
    guard pendingId == nil else { return }
    pendingId = target.id
    errorMessage = nil
    Task { @MainActor in
      errorMessage = await onSwitch(target.id)
      pendingId = nil
    }
  }

  private func switchToConnection(
    _ target: WorkChatAccountConnectionTarget,
    onSwitchConnection: @escaping @MainActor (WorkChatAccountConnectionTarget) async -> String?
  ) {
    guard pendingId == nil else { return }
    pendingId = target.id
    errorMessage = nil
    Task { @MainActor in
      errorMessage = await onSwitchConnection(target)
      pendingId = nil
    }
  }
}
