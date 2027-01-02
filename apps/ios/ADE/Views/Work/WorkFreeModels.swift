import Foundation
import SwiftUI

/// Free models let a person chat without their own provider account or key.
/// The picker, new chats and the sign-in card use this catalog.
///
/// Mirrors `apps/desktop/src/shared/freeModels.ts` (the rule, badges, sources
/// and `pickFreeDefaultModelId`) and `apps/desktop/src/shared/adeFreeModels.ts`
/// (the ADE Free Models table); keep them together. Two sources: OpenCode Zen's
/// free tier, served only to OpenCode, and DAEX Free Models (models
/// paid for by the sponsored cards in their chats, so they are ad-supported).
/// Rows carry a source and a badge, so each source is a tab on the Free page.

// MARK: - The rule

/// The tag a Free page row shows.
enum WorkFreeModelBadge: String, Equatable {
  case free
  case adSupported = "ad-supported"

  var label: String {
    switch self {
    case .free: return "Free"
    case .adSupported: return "Ad-supported"
    }
  }

  /// The tag's text when a narrow row has no room for `label`: the model's
  /// name comes first, so the tag gives way before the name is cut.
  var shortLabel: String {
    switch self {
    case .free: return "Free"
    case .adSupported: return "Ads"
    }
  }
}

/// One model's place on the Free page.
struct WorkFreeModelEntry: Equatable {
  /// Where the model comes from; each source is one group (tab) on the page.
  let source: String
  let badge: WorkFreeModelBadge
}

/// The Free page source of the ADE Free Models (`ADE_FREE_MODELS_SOURCE_ID`).
let workAdeFreeModelsSource = "ade-free"

private let workFreeModelSourceLabels: [String: String] = [
  "opencode-zen": "OpenCode Zen",
  workAdeFreeModelsSource: "\(Brand.name) Free Models",
]

func workFreeModelSourceLabel(_ source: String) -> String {
  workFreeModelSourceLabels[source] ?? source
}

/// Who made a DAEX Free Model (`AdeFreeModelMaker`): its name on the row, and
/// the key its logo goes by in `providerAssetName`.
enum WorkAdeFreeModelMaker: String, Equatable {
  case deepseek, zai, openai, meta, minimax, anthropic, particle

  var label: String {
    switch self {
    case .deepseek: return "DeepSeek"
    case .zai: return "Z.ai"
    case .openai: return "OpenAI"
    case .meta: return "Meta"
    case .minimax: return "MiniMax"
    case .anthropic: return "Anthropic"
    case .particle: return "Particle"
    }
  }

  /// `openai` folds to Codex's mark on this app's rows, so OpenAI's own has its own key.
  var logoKey: String {
    switch self {
    case .openai: return workOpenAIMakerLogoKey
    case .anthropic: return "maker-anthropic"
    default: return rawValue
    }
  }
}

/// Relative use of the daily free limit. Both low-cost tiers share one bar.
enum WorkAdeFreeModelCost: Equatable {
  case veryLow, low, medium, high

  var label: String {
    switch self {
    case .veryLow, .low: return "Low usage"
    case .medium: return "Med usage"
    case .high: return "High usage"
    }
  }

  fileprivate var gauge: (bars: Int, tint: Color) {
    switch self {
    case .veryLow, .low: return (1, ADEColor.success)
    case .medium: return (2, ADEColor.warning)
    case .high: return (3, ADEColor.danger)
    }
  }
}

/// The same usage indicator on selectable, Plus and recovery rows.
struct WorkFreeModelUsage: View {
  let cost: WorkAdeFreeModelCost
  let unlimited: Bool

  var body: some View {
    if unlimited {
      ADEKitTag(text: "Unlimited", tone: .ok, keepsCase: true)
    } else {
      let gauge = cost.gauge
      HStack(spacing: 4) {
        HStack(alignment: .bottom, spacing: 2) {
          ForEach(1...3, id: \.self) { bar in
            RoundedRectangle(cornerRadius: 1)
              .fill(bar <= gauge.bars ? gauge.tint : ADEColor.textMuted.opacity(0.28))
              .frame(width: 3, height: CGFloat(2 + 3 * bar))
          }
        }
        .accessibilityHidden(true)
        Text(cost.label)
          .font(.caption2.weight(.medium))
          .foregroundStyle(ADEColor.textSecondary)
      }
      .fixedSize()
    }
  }
}

/// One ADE Free Model (`ADE_FREE_MODELS` in `shared/adeFreeModels.ts`).
struct WorkAdeFreeModel: Equatable {
  let alias: String
  let displayName: String
  let maker: WorkAdeFreeModelMaker
  let cost: WorkAdeFreeModelCost
  /// Wears a "New" tag in the picker. Cleared a few weeks after its release.
  var isNew = false
  var paidOnly: Bool = false
  var contextWindow = 128_000
  var maxOutputTokens = 32_000
  /// The alias of the model that took this one's place: the picker leaves this
  /// one out wherever the newer one runs.
  var replacedBy: String? = nil
  /// The model's own effort levels, lightest first, and the one it runs at with none picked.
  let reasoningTiers: [String]
  let defaultReasoningEffort: String
  /// The last release without this model (`afterRelease` on the desktop). Nil
  /// for the two every release with DAEX Free Models knows.
  var afterRelease: String? = nil

  /// The ADE registry id a chat's model names.
  var id: String { "opencode/\(workAdeFreeOpenCodeProviderId)/\(alias)" }
}

/// The OpenCode provider every ADE Free Model runs under (`ADE_FREE_OPENCODE_PROVIDER_ID`).
let workAdeFreeOpenCodeProviderId = "ade-free"

/// The last release without the models DAEX's own key runs (`BEFORE_OWN_KEY_MODELS`).
private let workBeforeOwnKeyModels = "1.2.147-beta.1"
private let workBeforeExpandedFreeModels = "1.2.154-beta.13"

/// In the picker's order: the one that uses the day's allowance slowest first.
/// What a new chat starts on is `workAdeFreeDefaultAliases`, never this order.
let workAdeFreeModels: [WorkAdeFreeModel] = [
  WorkAdeFreeModel(
    alias: "glm-5.3-flash", displayName: "GLM 5.3 Flash", maker: .zai, cost: .veryLow,
    reasoningTiers: ["low", "high", "max"], defaultReasoningEffort: "max"
  ),
  WorkAdeFreeModel(
    alias: "deepseek-v4.1-flash-1214", displayName: "DeepSeek V4.1 Flash 1214", maker: .deepseek, cost: .veryLow,
    reasoningTiers: ["none", "low", "high", "max"], defaultReasoningEffort: "high",
    afterRelease: "1.2.146-beta.1"
  ),
  WorkAdeFreeModel(
    alias: "deepseek-v4.1-flash", displayName: "DeepSeek V4.1 Flash 1017", maker: .deepseek, cost: .veryLow,
    reasoningTiers: ["none", "low", "high", "max"], defaultReasoningEffort: "high"
  ),
  WorkAdeFreeModel(
    alias: "muse-ember-1.1", displayName: "Muse Ember 1.1", maker: .meta, cost: .veryLow, isNew: true,
    reasoningTiers: ["minimal", "low", "medium", "high", "xhigh", "max"], defaultReasoningEffort: "high",
    afterRelease: workBeforeOwnKeyModels
  ),
  WorkAdeFreeModel(
    alias: "minimax-m3.1-flash", displayName: "MiniMax M3.1 Flash", maker: .minimax, cost: .veryLow, isNew: true,
    reasoningTiers: ["low", "medium", "high"], defaultReasoningEffort: "medium",
    afterRelease: workBeforeExpandedFreeModels
  ),
  WorkAdeFreeModel(
    alias: "gpt-6-luna", displayName: "GPT-6 Luna", maker: .openai, cost: .veryLow, isNew: true,
    reasoningTiers: ["low", "medium", "high", "xhigh", "max"], defaultReasoningEffort: "medium",
    afterRelease: workBeforeExpandedFreeModels
  ),
  WorkAdeFreeModel(
    alias: "claude-haiku-5-5", displayName: "Claude Haiku 5.5", maker: .anthropic, cost: .veryLow, isNew: true,
    contextWindow: 80_000, maxOutputTokens: 16_000,
    reasoningTiers: ["low", "medium", "high", "max"], defaultReasoningEffort: "medium",
    afterRelease: workBeforeExpandedFreeModels
  ),
  WorkAdeFreeModel(
    alias: "particle-1", displayName: "Particle-1", maker: .particle, cost: .low, isNew: true, paidOnly: true,
    reasoningTiers: ["low", "medium", "high"], defaultReasoningEffort: "high",
    afterRelease: workBeforeExpandedFreeModels
  ),
  WorkAdeFreeModel(
    alias: "gpt-6.1-terra", displayName: "GPT-6.1 Terra", maker: .openai, cost: .medium, isNew: true, paidOnly: true,
    reasoningTiers: ["none", "low", "medium", "high", "xhigh", "max"], defaultReasoningEffort: "medium",
    afterRelease: workBeforeOwnKeyModels
  ),
  WorkAdeFreeModel(
    alias: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", maker: .openai, cost: .high, isNew: true, paidOnly: true,
    reasoningTiers: ["low", "medium", "high", "xhigh", "max"], defaultReasoningEffort: "low",
    afterRelease: workBeforeOwnKeyModels
  ),
]

/// What a new chat nobody picked a model for starts on: the first of these it
/// can run (`ADE_FREE_DEFAULT_MODEL_IDS`).
private let workAdeFreeDefaultAliases = ["deepseek-v4.1-flash-1214", "glm-5.3-flash", "deepseek-v4.1-flash"]

/// The ADE Free Model a model id names: the registry id
/// (`opencode/ade-free/<alias>`) or OpenCode's own (`ade-free/<alias>`).
func workAdeFreeModel(modelId: String?) -> WorkAdeFreeModel? {
  guard let modelId else { return nil }
  let id = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
  let registryPrefix = "opencode/\(workAdeFreeOpenCodeProviderId)/"
  let ownPrefix = "\(workAdeFreeOpenCodeProviderId)/"
  let alias: String
  if id.hasPrefix(registryPrefix) {
    alias = String(id.dropFirst(registryPrefix.count))
  } else if id.hasPrefix(ownPrefix) {
    alias = String(id.dropFirst(ownPrefix.count))
  } else {
    return nil
  }
  return workAdeFreeModels.first { $0.alias == alias }
}

/// Whether a computer on this DAEX version runs the model
/// (`computerRunsAdeFreeModel` on the desktop). An unknown version and a dev
/// build read as yes.
func workComputerRunsAdeFreeModel(_ modelId: String, version: String?) -> Bool {
  guard let after = workAdeFreeModel(modelId: modelId)?.afterRelease,
        let version, !version.isEmpty, !adeVersionIsDevBuild(version), !version.hasPrefix("0.0.0") else { return true }
  return compareAdeVersions(version, after) > 0
}

/// The model ids of `offered` a picker lists (`listedAdeFreeModelIds`): those
/// the computer runs, without one whose replacement is listed too. `current`,
/// the chat's own model, always stays.
func workListedAdeFreeModelIds(_ offered: [String], version: String?, current: String?) -> [String] {
  let runs = offered.filter { workComputerRunsAdeFreeModel($0, version: version) }
  let aliases = Set(runs.compactMap { workAdeFreeModel(modelId: $0)?.alias })
  let currentAlias = workAdeFreeModel(modelId: current)?.alias
  return runs.filter { id in
    guard let model = workAdeFreeModel(modelId: id), let newer = model.replacedBy else { return true }
    return model.alias == currentAlias || !aliases.contains(newer)
  }
}

/// When the day `date` falls in ends for these models: the next midnight UTC (`adeFreeNextReset`).
func workAdeFreeNextReset(after date: Date) -> Date {
  let day: TimeInterval = 24 * 60 * 60
  return Date(timeIntervalSince1970: ((date.timeIntervalSince1970 / day).rounded(.down) + 1) * day)
}

/// A reset in the person's own time: "7:00 PM" (`adeFreeResetTime`).
func workAdeFreeResetTime(_ date: Date) -> String {
  date.formatted(date: .omitted, time: .shortened)
}

/// The account server's sentence for a day's allowance used up
/// (`DAY_USED_MESSAGE`); the minute's limits carry the same code, so only the
/// sentence tells them apart.
func workAdeFreeDayIsUsed(_ message: String) -> Bool {
  message.range(of: "used today's (ADE|DAEX) Free Models", options: [.regularExpression, .caseInsensitive]) != nil
}

/// A refusal of one DAEX Free Model while others run (`adeFreeModelsRefusal.ts`),
/// by the server's code for ad delivery, verification, plan or usage limits.
enum WorkAdeFreeHeldRefusal: String {
  case noCards = "free_models_no_cards"
  case noAds = "free_models_no_ads"
  case noAdsAll = "free_models_no_ads_all"
  case connectGitHub = "free_models_connect_github"
  case networkLimit = "free_models_network_limit"
  case locked = "free_models_locked"
  case modelDayOver = "free_models_limit"
  case planRequired = "free_models_plan_required"
  case tooLarge = "free_models_too_large"
  case other = "free_models_other"
  /// Ads are off for the account: a no, or no yes yet where one is needed first.
  case consent = "free_models_consent"

  /// The card's title; mirrored from `adeFreeModelsHeldPresentation`.
  var title: String {
    switch self {
    case .consent: return "Ads are off"
    case .noCards: return "\(Brand.name) Free Models are paused"
    case .noAds: return "This model needs ads"
    case .noAdsAll: return "\(Brand.name) Free Models are paused"
    case .connectGitHub: return "Free model limit reached"
    case .networkLimit: return "This network's free limit is reached"
    case .locked: return "\(Brand.name) Free Models are locked"
    case .planRequired: return "Included with \(Brand.name) Plus"
    case .modelDayOver: return "Daily free limit reached"
    case .tooLarge: return "This chat is too long for \(Brand.name) Free Models"
    case .other: return "\(Brand.name) Free Models can't answer right now"
    }
  }
}

/// The code comes in the failure's detail. The minute's limits carry the day's
/// code too, so only the server's sentence tells a day that is over
/// (`FLEET_DAY_USED_MESSAGE`, `FLEET_DAY_USED_ALL_MODELS_MESSAGE`, `GRAVITY_DAY_USED_MESSAGE`).
func workAdeFreeHeldRefusal(message: String, detail: String?) -> WorkAdeFreeHeldRefusal? {
  let combined = [message, detail ?? ""].joined(separator: "\n")
  func carries(_ code: String) -> Bool {
    message.contains(code) || detail?.contains(code) == true
  }
  func matches(_ pattern: String) -> Bool {
    combined.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
  }
  if workAdeFreeDayIsUsed(message) { return .modelDayOver }
  if carries(WorkAdeFreeHeldRefusal.consent.rawValue) {
    // The same code also says that tracking is off on the watching iPhone, or that the
    // account's email couldn't be read. Turning ads on fixes neither: the host's words stand.
    let otherCause = [message, detail ?? ""].contains {
      $0.localizedCaseInsensitiveContains("need tracking allowed") || $0.localizedCaseInsensitiveContains("couldn't read your account's email")
    }
    return otherCause ? nil : .consent
  }
  if carries(WorkAdeFreeHeldRefusal.planRequired.rawValue) || message.contains("This free model is included with \(Brand.name) Plus") { return .planRequired }
  if carries(WorkAdeFreeHeldRefusal.noAds.rawValue)
    || matches("(can't|unable to) serve ads on this connection|ads aren't loading on this connection") {
    return matches("so (ADE|DAEX) Free Models are paused") ? .noAdsAll : .noAds
  }
  if matches("network has reached its limit for unverified ((ADE|DAEX) Free Models )?accounts|unverified accounts are using this network") {
    return .networkLimit
  }
  if carries(WorkAdeFreeHeldRefusal.connectGitHub.rawValue)
    || matches("used the smaller daily limit for (this model|these models)") {
    return .connectGitHub
  }
  if carries(WorkAdeFreeHeldRefusal.locked.rawValue)
    || matches("to unlock (ADE|DAEX) Free Models|(ADE|DAEX) Free Models (need a GitHub account|are locked|unlock (on |when |once ))|already unlocked (ADE|DAEX) Free Models") {
    return .locked
  }
  if carries(WorkAdeFreeHeldRefusal.noCards.rawValue)
    || matches("(ADE|DAEX) Free Models are paid for by the (sponsored cards|ads)") {
    return .noCards
  }
  if carries(WorkAdeFreeHeldRefusal.tooLarge.rawValue)
    || matches("too (long|large) for (ADE|DAEX) Free Models") {
    return .tooLarge
  }
  if message.localizedCaseInsensitiveContains("used today's allowance for this model") { return .modelDayOver }
  if carries(WorkAdeFreeHeldRefusal.modelDayOver.rawValue), message.localizedCaseInsensitiveContains("daily free limit reached") { return .modelDayOver }
  let dayOver = message.range(of: "(comes back|resets) \(workAdeFreeResetWords)", options: [.regularExpression, .caseInsensitive]) != nil
  if carries(WorkAdeFreeHeldRefusal.modelDayOver.rawValue) {
    // Minute limits share `free_models_limit`; leave non-day-over ones on the standard rate-limit card.
    return dayOver ? .modelDayOver : nil
  }
  if matches("\\bfree_models_[a-z_]+\\b") {
    return .other
  }
  return nil
}

/// How the server's sentences say the reset.
private let workAdeFreeResetWords = "at midnight UTC"

/// The server's sentence with its reset in the person's own time, for a refusal at `date`.
func workAdeFreeLocalReset(_ message: String, at date: Date) -> String {
  message.replacingOccurrences(of: workAdeFreeResetWords, with: "at \(workAdeFreeResetTime(workAdeFreeNextReset(after: date)))", options: .caseInsensitive)
}

func workIsAdeFreeModel(_ modelId: String?) -> Bool {
  workAdeFreeModel(modelId: modelId) != nil
}

/// A chat that reports to a parent chat (`chatReportsToParent`): stored
/// `subagent` with a parent. It never runs an ADE Free Model (the brain
/// refuses its turns), so it sends no "seen" report and shows no card. A chat
/// of its own (no parent, or a parent it stopped reporting to) does both.
func workChatReportsToParent(spawnKind: AgentChatSpawnKind?, parentSessionId: String?) -> Bool {
  guard spawnKind == .subagent else { return false }
  return !(parentSessionId ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
}

/// `ADE_FREE_MODELS_REPORTING_CHAT_MESSAGE`, in fewer words for a phone alert.
let workAdeFreeModelsReportingChatMessage =
  "A \(Brand.name) Free Model runs only in a chat of its own. Take this chat over, or start a new chat."
/// `ADE_FREE_MODELS_REPORTING_CHANGE_SHORT`: the reason under a grey "Report back" on a chat that runs one.
let workAdeFreeModelsReportBackBlockedLine = "Not with a free model"
/// `ADE_FREE_MODELS_REPORTING_ROW_LINE`: the picker's line on their rows in such a chat.
let workAdeFreeModelsReportingRowLine = "Only in a chat of its own"

/// A free model that shows sponsored cards in its chats: never picked for a
/// person who did not choose it (`isAdSupportedFreeModelId`).
func workIsAdSupportedFreeModel(_ modelId: String) -> Bool {
  workFreeModelEntry(modelId: modelId)?.badge == .adSupported
}

/// OpenCode Zen's free models that do not end in `-free`
/// (`OPENCODE_ZEN_FREE_TIER_IDS` in `shared/harnessRoutes.ts`).
private let workOpenCodeZenFreeTierIds: Set<String> = ["big-pickle"]

/// The Free page row for a model id (`opencode/<provider>/<model>`), or nil
/// when the model is not free.
func workFreeModelEntry(modelId: String) -> WorkFreeModelEntry? {
  let id = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
  if workIsAdeFreeModel(id) { return WorkFreeModelEntry(source: workAdeFreeModelsSource, badge: .adSupported) }
  let prefix = "opencode/"
  guard id.lowercased().hasPrefix(prefix) else { return nil }
  let rest = id.dropFirst(prefix.count)
  guard let slash = rest.firstIndex(of: "/"), slash > rest.startIndex else { return nil }
  let provider = rest[..<slash].trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  let model = rest[rest.index(after: slash)...].trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  guard provider == "opencode", !model.isEmpty else { return nil }
  guard model.hasSuffix("-free") || workOpenCodeZenFreeTierIds.contains(model) else { return nil }
  return WorkFreeModelEntry(source: "opencode-zen", badge: .free)
}

func workIsFreeModel(_ modelId: String) -> Bool {
  workFreeModelEntry(modelId: modelId) != nil
}

/// The free model a new chat starts on when nothing is signed in: the first
/// of `preferred` that is listed now, else the first listed free model.
/// Ad-supported models are never picked here: their chats show cards, which
/// the person agrees to when they pick one themselves.
func workPickFreeDefaultModelId(freeModelIds: [String], preferred: [String]) -> String? {
  let candidates = freeModelIds.filter { !workIsAdSupportedFreeModel($0) }
  for id in preferred where candidates.contains(id) { return id }
  return candidates.first
}

/// What a person's send on a DAEX Free Model does first (the desktop's
/// `confirmFreeModelSend`, plus Apple's tracking question). Where the account
/// needs no yes first, its state already says `granted`.
enum WorkFreeModelsSendStep: Equatable {
  /// It may go.
  case send
  /// Agreed, and Apple's question was never answered on this iPhone: ask it, then look again.
  case askTracking
  /// Ads are off: nothing is sent, and `WorkFreeModelsAdsOffCard` shows the ways on.
  case adsOff
  /// Only the person can go on: the gate sheet (the lock, the ads question, or tracking off).
  case sheet
}

/// `turningOn`: the person tapped Turn ads on, so an earlier no is asked again.
func workFreeModelsSendStep(_ free: CloudFreeModelsState, tracking: String, turningOn: Bool) -> WorkFreeModelsSendStep {
  if free.locked != nil { return .sheet }
  if free.granted {
    switch tracking {
    case CloudSponsoredTracking.authorized: return .send
    case CloudSponsoredTracking.notDetermined: return .askTracking
    default: return .sheet
    }
  }
  return free.consent == CloudSponsoredState.declined && !turningOn ? .adsOff : .sheet
}

/// OpenCode Zen's free model a new chat starts on when nothing else is
/// preferred (`FREE_MODEL_FALLBACK_DEFAULT_ID` in `shared/modelRegistry.ts`).
let workFreeModelFallbackDefaultId = "opencode/opencode/big-pickle"

/// What the account has to run a chat with on DAEX Cloud (`CloudSignInFacts`
/// in `shared/freeModels.ts`): DAEX Cloud's sign-ins not all switched off, a
/// saved DAEX Cloud key or a saved subscription that runs, a carried sign-in
/// that reaches DAEX Cloud.
struct WorkCloudSignInFacts: Equatable {
  let signInsEnabled: Bool
  let savedKey: Bool
  let signInOn: Bool

  /// From `GET /cloud/sign-ins` (`cloudSignInFactsOfSignIns`). Nil when not
  /// known (not read, the vault didn't answer, or a server that leaves
  /// `carried` out). A server that leaves `carriedOn` out reads every carried
  /// sign-in as on: the safe side.
  init?(_ signIns: CloudAccountSignIns?) {
    guard let signIns, !signIns.unknown, !signIns.carried.isEmpty else { return nil }
    signInsEnabled = signIns.carriedOn?.enabled ?? true
    savedKey = signIns.signIns.contains { row in
      // A subscription's row counts only while its switch is on and a sign-in works.
      CloudPlanProvider.allCases.first { $0.mainId == row.id }.map(signIns.planRuns) ?? row.saved
    }
    signInOn = (signIns.carriedOn?.providers ?? signIns.carried).values.contains(true)
  }
}

/// Whether the account has nothing a DAEX Cloud computer could run a chat
/// with (`cloudNothingSignedIn` in `shared/freeModels.ts`). Nil when not known,
/// or when DAEX Cloud's sign-ins are switched off. Only `true` starts a new
/// DAEX Cloud chat on a free model.
func workCloudNothingSignedIn(_ facts: WorkCloudSignInFacts?) -> Bool? {
  guard let facts, facts.signInsEnabled else { return nil }
  return !facts.savedKey && !facts.signInOn
}

/// The server can exempt a hosted model from the bar while it has capacity.
func workDaexFreeModelSkipsBar(_ modelId: String, free: CloudFreeModelsState?) -> Bool {
  guard let id = workAdeFreeModel(modelId: modelId)?.id else { return false }
  return free?.noBarModelIds?.contains(id) == true
}

/// Consent is checked separately because a new chat can ask on first send.
func workDaexFreeModelsRunNow(_ free: CloudFreeModelsState, now: Date = Date()) -> Bool {
  guard free.available, free.locked == nil, free.throttle != CloudFreeModelsState.paused else { return false }
  return free.usage?.at(now).leftPercent != 0 || free.noBarModelIds?.isEmpty == false
}

/// Mirror cloudChatFreeDefaultModelId. At zero, skip any preference that would need the bar.
func workCloudFreeDefaultModelId(freeModels: CloudFreeModelsState?, listedModelIds: [String]) -> String? {
  let now = Date()
  if let freeModels, workDaexFreeModelsRunNow(freeModels, now: now), freeModels.consent != CloudSponsoredState.declined {
    let empty = freeModels.usage?.at(now).leftPercent == 0
    for alias in workAdeFreeDefaultAliases {
      if let id = listedModelIds.first(where: { workAdeFreeModel(modelId: $0)?.alias == alias }),
         !empty || workDaexFreeModelSkipsBar(id, free: freeModels) { return id }
    }
  }
  return workZenFreeDefaultModelId(listedModelIds: listedModelIds)
}

/// OpenCode Zen's free model of `listedModelIds` a new chat starts on
/// (`zenFreeDefaultModelId` in `shared/freeModels.ts`), nil when none is
/// listed. The phone has no copy of the model manifest's `defaults.free`, so
/// it prefers Big Pickle (`FREE_MODEL_FALLBACK_DEFAULT_ID`), else the first listed.
func workZenFreeDefaultModelId(listedModelIds: [String]) -> String? {
  workPickFreeDefaultModelId(
    freeModelIds: listedModelIds.filter { workIsFreeModel($0) },
    preferred: [workFreeModelFallbackDefaultId]
  )
}

/// Search finds a free model by its badge ("free") and its source ("zen").
func workFreeModelMatchesSearch(_ modelId: String, needle: String) -> Bool {
  guard !needle.isEmpty, let entry = workFreeModelEntry(modelId: modelId) else { return false }
  return entry.badge.label.lowercased().contains(needle)
    || workFreeModelSourceLabel(entry.source).lowercased().contains(needle)
}

/// One source's free models, in catalog order.
struct WorkFreeModelGroup: Identifiable, Equatable {
  var id: String { source }
  let source: String
  let label: String
  let models: [WorkModelOption]
}

/// Every free model in the catalog, grouped by source: DAEX Free Models
/// first (cheapest first, `workAdeFreeModels`), the rest in first-seen order.
///
/// The ADE Free Models come from the account, not from a machine: their rows
/// show only while `adeFree` lists them, says they are available and was not
/// turned off in Settings (`declined`), on any
/// machine, and a row the account lists but the catalog lacks is added from the
/// account. `cloudFree` is ADE Cloud's own marking (`free` on a `/cloud/models`
/// model), which wins over the id rule. `includeAdeFree` is false for a CLI
/// launch (a terminal can't show a card). `fillFromAccount` is false on a
/// surface that narrows the models (a fixed list, a filter): it then shows
/// only the ones its own catalog kept.
func workFreeModelGroups(
  _ catalog: [WorkModelCatalogGroup],
  adeFree: CloudFreeModelsState? = nil,
  cloudFree: [String: WorkFreeModelEntry] = [:],
  includeAdeFree: Bool = true,
  fillFromAccount: Bool = true
) -> [WorkFreeModelGroup] {
  var order: [String] = []
  var bySource: [String: [WorkModelOption]] = [:]
  var seen = Set<String>()
  func add(_ model: WorkModelOption, _ entry: WorkFreeModelEntry) {
    guard seen.insert(model.id).inserted else { return }
    if bySource[entry.source] == nil { order.append(entry.source) }
    bySource[entry.source, default: []].append(model)
  }
  for group in catalog {
    for provider in group.providers {
      for model in provider.models {
        guard let entry = cloudFree[model.id] ?? workFreeModelEntry(modelId: model.id) else { continue }
        if entry.badge == .adSupported || entry.source == workAdeFreeModelsSource {
          guard includeAdeFree, adeFree?.offers(model.id) == true else { continue }
        }
        add(model, entry)
      }
    }
  }
  if includeAdeFree, fillFromAccount, let adeFree, adeFree.available, adeFree.consent != CloudSponsoredState.declined {
    for option in workAdeFreeAccountModelOptions(adeFree) {
      add(option, WorkFreeModelEntry(source: workAdeFreeModelsSource, badge: .adSupported))
    }
  }
  let rank = Dictionary(uniqueKeysWithValues: workAdeFreeModels.enumerated().map { ($1.alias, $0) })
  bySource[workAdeFreeModelsSource]?.sort {
    let left = workAdeFreeModel(modelId: $0.id).flatMap { rank[$0.alias] } ?? Int.max
    let right = workAdeFreeModel(modelId: $1.id).flatMap { rank[$0.alias] } ?? Int.max
    return left < right
  }
  // DAEX Free Models lead whenever the account offers them (the desktop's order).
  let ordered = order.filter { $0 == workAdeFreeModelsSource } + order.filter { $0 != workAdeFreeModelsSource }
  return ordered.map { WorkFreeModelGroup(source: $0, label: workFreeModelSourceLabel($0), models: bySource[$0] ?? []) }
}

extension WorkModelCatalogGroup {
  /// The group as a provider's page lists it: DAEX Free Models run in OpenCode,
  /// but they are not OpenCode's own, so their page is Free. Nil when it has
  /// nothing else.
  var withoutAdeFreeModels: WorkModelCatalogGroup? {
    let kept = providers.compactMap { provider -> WorkModelProvider? in
      let models = provider.models.filter { !workIsAdeFreeModel($0.id) }
      return models.isEmpty ? nil : WorkModelProvider(key: provider.key, displayName: provider.displayName, models: models)
    }
    return kept.isEmpty ? nil : WorkModelCatalogGroup(key: key, displayName: displayName, providers: kept)
  }
}

/// ADE Cloud's own free marking of its models, by model id.
func workCloudFreeEntries(_ catalog: CloudModelCatalog) -> [String: WorkFreeModelEntry] {
  var entries: [String: WorkFreeModelEntry] = [:]
  for provider in catalog.providers {
    for model in provider.models {
      if let entry = model.free?.entry { entries[model.id] = entry }
    }
  }
  return entries
}

/// The ADE Free Models the account lists, as picker rows, for a machine whose
/// own catalog doesn't list them.
func workAdeFreeAccountModelOptions(_ state: CloudFreeModelsState) -> [WorkModelOption] {
  guard state.available else { return [] }
  var infos: [AgentChatModelInfo] = []
  for id in state.modelIds {
    guard let model = workAdeFreeModel(modelId: id), !infos.contains(where: { $0.id == model.id }) else { continue }
    infos.append(
      AgentChatModelInfo(
        id: model.id,
        displayName: model.displayName,
        description: model.paidOnly ? "Ad-supported on Plus, Pro and Max" : "Ad-supported on every plan",
        isDefault: false,
        reasoningEfforts: model.reasoningTiers.map { AgentChatModelReasoningEffort(effort: $0, description: "\($0) reasoning") },
        defaultReasoningEffort: model.defaultReasoningEffort,
        serviceTiers: []
      )
    )
  }
  guard !infos.isEmpty else { return [] }
  return workModelCatalogGroups(availableModelsByProvider: ["opencode": infos], currentModelId: "", currentProvider: "")
    .flatMap { $0.providers.flatMap { $0.models } }
    .filter { workIsAdeFreeModel($0.id) }
}

/// The free model ids a host catalog lists that the machine can run now. The
/// ADE Free Models are not counted: they come from the account, and a machine
/// that lists only them still has no OpenCode Zen to offer.
func workFreeModelIds(in catalog: AgentChatModelCatalog) -> [String] {
  var ids: [String] = []
  for group in catalog.groups {
    for provider in group.providers {
      for subsection in provider.subsections {
        for model in subsection.models where model.isAvailable && workIsFreeModel(model.id) && !workIsAdSupportedFreeModel(model.id) && !ids.contains(model.id) {
          ids.append(model.id)
        }
      }
    }
  }
  return ids
}

// MARK: - The machine's answer

/// The `freeModels` block of a machine's `ai.getStatus`
/// (`AiFreeModelsStatus` in `shared/types/config.ts`).
struct WorkFreeModelsStatus: Equatable {
  /// Nothing on the machine can chat except free models.
  let nothingSignedIn: Bool
  /// A provider was signed in there at some point, or an agent ran there.
  let everSignedIn: Bool
  let preferredDefaultModelIds: [String]

  /// A brand-new person: their sign-in card offers free models.
  var isNewPerson: Bool { nothingSignedIn && !everSignedIn }

  init(nothingSignedIn: Bool, everSignedIn: Bool, preferredDefaultModelIds: [String]) {
    self.nothingSignedIn = nothingSignedIn
    self.everSignedIn = everSignedIn
    self.preferredDefaultModelIds = preferredDefaultModelIds
  }

  /// Nil when the block is missing: an older machine, read as "someone is
  /// signed in", so the phone behaves exactly as before.
  init?(aiStatus: Any) {
    guard let block = (aiStatus as? [String: Any])?["freeModels"] as? [String: Any],
          let nothingSignedIn = block["nothingSignedIn"] as? Bool else { return nil }
    self.nothingSignedIn = nothingSignedIn
    self.everSignedIn = block["everSignedIn"] as? Bool ?? true
    self.preferredDefaultModelIds = (block["preferredDefaultModelIds"] as? [String]) ?? []
  }
}

/// One read of each machine's free-models status, shared by the picker, the
/// New Chat page and the sign-in card, so opening them does not ask the
/// machine again. Keyed by the machine, never by the tab.
@MainActor
final class WorkFreeModelsStatusStore: ObservableObject {
  static let shared = WorkFreeModelsStatusStore()

  private struct Entry {
    let status: WorkFreeModelsStatus?
    let at: Date
  }

  /// Per machine (`key(for:)`): goes up when its free models are read again
  /// (OpenCode finished downloading there, or the person tapped Refresh) and
  /// when its answer is forgotten (a sign-in). The New Chat page watches its
  /// machine's value to try its free default again.
  @Published private var generations: [String: Int] = [:]
  /// Monotonic base bumped on `reset()` so an in-flight read started before
  /// sign-out can never match the post-reset default generation.
  @Published private var resetGenerationBase = 0

  private var entries: [String: Entry] = [:]
  private var inFlight: [String: Task<(status: WorkFreeModelsStatus?, read: Bool), Never>] = [:]
  private let ttl: TimeInterval = 60

  #if DEBUG
  /// Fixture screens: every machine answers with this status and free list.
  private(set) var previewPin: (status: WorkFreeModelsStatus, freeModelIds: [String])?

  func pinPreview(status: WorkFreeModelsStatus, freeModelIds: [String]) {
    previewPin = (status, freeModelIds)
  }
  #endif

  /// The machine behind a host: the connection object and the machine it
  /// talks to (the project connection can move to another machine).
  static func key(for host: ProviderAccountsHost) -> String {
    let machine: String
    if let sync = host as? SyncService {
      machine = sync.workspaceMachineKey ?? "focused"
    } else if let connection = host as? MachineConnection {
      machine = connection.machineKey
    } else {
      machine = ""
    }
    return "\(ObjectIdentifier(host).hashValue):\(machine)"
  }

  func cachedStatus(for host: ProviderAccountsHost) -> WorkFreeModelsStatus? {
    guard let entry = entries[Self.key(for: host)], Date().timeIntervalSince(entry.at) < ttl else { return nil }
    return entry.status
  }

  func generation(for host: ProviderAccountsHost) -> Int {
    generations[Self.key(for: host)] ?? resetGenerationBase
  }

  /// Forgets the machine's answer (a sign-in finished there).
  func invalidate(for host: ProviderAccountsHost) {
    let key = Self.key(for: host)
    entries[key] = nil
    // A read started before the sign-in must not answer a new ask.
    inFlight[key] = nil
    generations[key] = (generations[key] ?? resetGenerationBase) &+ 1
  }

  /// Account sign-out / switch: drops cached status across all hosts and
  /// advances the base generation so stale pre-sign-out reads cannot write back.
  func reset() {
    for task in inFlight.values { task.cancel() }
    inFlight.removeAll()
    entries.removeAll()
    resetGenerationBase = (generations.values.max() ?? resetGenerationBase) &+ 1
    generations.removeAll()
  }

  func freeCatalogDidRefresh(for host: ProviderAccountsHost) {
    let key = Self.key(for: host)
    generations[key] = (generations[key] ?? resetGenerationBase) &+ 1
  }

  /// Keeps the block of an `ai.getStatus` answer read for another reason.
  /// `generation` is the machine's value when the read started: a read that
  /// a sign-in outran is not kept.
  func record(aiStatus: Any, for host: ProviderAccountsHost, readAtGeneration generation: Int) {
    let key = Self.key(for: host)
    guard (generations[key] ?? resetGenerationBase) == generation else { return }
    entries[key] = Entry(status: WorkFreeModelsStatus(aiStatus: aiStatus), at: Date())
  }

  /// The machine's status, or nil for an older machine or a failed read
  /// (both mean "behave as before").
  func status(for host: ProviderAccountsHost) async -> WorkFreeModelsStatus? {
    #if DEBUG
    if let previewPin { return previewPin.status }
    #endif
    let key = Self.key(for: host)
    if let entry = entries[key], Date().timeIntervalSince(entry.at) < ttl { return entry.status }
    guard host.providerAccountsConnected, host.supportsProviderAccountsAction("ai.getStatus") else { return nil }
    if let task = inFlight[key] { return await task.value.status }
    let generation = generations[key] ?? resetGenerationBase
    // A failed read is not kept: the next ask tries again.
    let task = Task { @MainActor () -> (status: WorkFreeModelsStatus?, read: Bool) in
      guard let raw = try? await host.runProviderAccountsCommand("ai.getStatus", args: [:]) else { return (nil, false) }
      return (WorkFreeModelsStatus(aiStatus: raw), true)
    }
    inFlight[key] = task
    let result = await task.value
    if inFlight[key] == task { inFlight[key] = nil }
    // The machine changed while this read ran (a sign-in): its answer is old.
    if result.read, (generations[key] ?? resetGenerationBase) == generation {
      entries[key] = Entry(status: result.status, at: Date())
    }
    return result.status
  }
}

/// The model catalog of the machine behind `host`, or nil when it cannot be
/// read. The project connection reads its project catalog; another machine
/// its machine-wide one. Free-model reads use this, so they go to the same
/// machine as the free-models status and the OpenCode download.
@MainActor
func workModelCatalog(
  on host: ProviderAccountsHost,
  mode: String,
  refreshProvider: String? = nil
) async -> AgentChatModelCatalog? {
  try? await workReadModelCatalog(on: host, mode: mode, refreshProvider: refreshProvider)
}

/// `workModelCatalog(on:)` with the reason of a failed read. Nil when the
/// machine is not connected or is too old to answer.
@MainActor
func workReadModelCatalog(
  on host: ProviderAccountsHost,
  mode: String,
  refreshProvider: String? = nil
) async throws -> AgentChatModelCatalog? {
  if let sync = host as? SyncService {
    return try await sync.getChatModelCatalog(
      mode: mode,
      refreshProvider: refreshProvider
    )
  }
  let action = "personalChats.modelCatalog"
  guard host.providerAccountsConnected, host.supportsProviderAccountsAction(action) else { return nil }
  var args: [String: Any] = ["mode": mode]
  if let refreshProvider { args["refreshProvider"] = refreshProvider }
  let raw = try await host.runProviderAccountsCommand(action, args: args)
  let data = try JSONSerialization.data(withJSONObject: raw)
  return try JSONDecoder().decode(AgentChatModelCatalog.self, from: data)
}

/// The free models the machine behind `host` lists now. A cached catalog
/// with no free model can be older than OpenCode on the machine, so the
/// machine then reads OpenCode's models again before it answers.
@MainActor
func workFreeModelIds(on host: ProviderAccountsHost) async -> [String] {
  #if DEBUG
  if let pin = WorkFreeModelsStatusStore.shared.previewPin { return pin.freeModelIds }
  #endif
  if let cached = await workModelCatalog(on: host, mode: "cached") {
    let ids = workFreeModelIds(in: cached)
    if !ids.isEmpty { return ids }
  }
  // "refresh-stale" can answer with the same old list and refresh later.
  guard let fresh = await workModelCatalog(on: host, mode: "force", refreshProvider: "opencode") else { return [] }
  return workFreeModelIds(in: fresh)
}

/// The free model a new chat or a new person's card switches to on the
/// machine behind `host`, or nil when it has none to offer.
@MainActor
func workFreeDefaultModelId(on host: ProviderAccountsHost, status: WorkFreeModelsStatus) async -> String? {
  workPickFreeDefaultModelId(freeModelIds: await workFreeModelIds(on: host), preferred: status.preferredDefaultModelIds)
}

// MARK: - Getting OpenCode on the machine

/// The machine's pinned OpenCode (`PinnedProviderToolStatus`), the fields the
/// Free page reads.
struct WorkPinnedToolStatus: Decodable, Equatable {
  var state: String
  var downloading: Bool?
  var receivedBytes: Double?
  var totalBytes: Double?
  var failureReason: String?
  var message: String?
  var fetchAllowed: Bool?

  /// Percent of a download that reports its size, else nil.
  var percent: Int? {
    guard let receivedBytes, let totalBytes, totalBytes > 0 else { return nil }
    return min(100, max(0, Int(receivedBytes / totalBytes * 100)))
  }
}

/// Where a provider's agent stands on `host`, or nil when the machine is out of
/// reach or too old to say. `picked`: the person just chose one of its models,
/// so the machine starts to get a missing agent before the first message;
/// `cli` when that choice is for a terminal session.
@MainActor
func workPinnedToolStatus(provider: String, host: ProviderAccountsHost, picked: Bool = false, cli: Bool = false) async -> WorkPinnedToolStatus? {
  guard host.providerAccountsConnected, host.supportsProviderAccountsAction("ai.pinnedToolStatus") else { return nil }
  var args: [String: Any] = ["provider": provider]
  if picked { args["picked"] = true }
  if cli { args["cli"] = true }
  guard let raw = try? await host.runProviderAccountsCommand("ai.pinnedToolStatus", args: args),
        let data = try? JSONSerialization.data(withJSONObject: raw)
  else { return nil }
  return try? JSONDecoder().decode(WorkPinnedToolStatus.self, from: data)
}

/// The Free page's setup when the chat's machine has no free models yet:
/// downloads OpenCode there (`ai.pinnedToolDownload`) and reads its progress
/// (`ai.pinnedToolStatus`) about once a second, only while it downloads.
@MainActor
final class WorkFreeModelsSetup: ObservableObject {
  enum Phase: Equatable {
    /// Not read yet.
    case idle
    case checking
    /// OpenCode is not on the machine; the page offers to get it.
    case needsDownload
    case downloading(received: Double?, total: Double?)
    /// OpenCode is there; the catalog is reading its models.
    case ready
    case failed(String)
    /// The machine cannot run it, or will not download it.
    case unavailable(String)
    /// The machine's ADE cannot download it from the phone.
    case unsupported
  }

  @Published private(set) var phase: Phase = .idle
  private var pollTask: Task<Void, Never>?
  private var attempt = 0
  /// The machine the phase belongs to (`WorkFreeModelsStatusStore.key(for:)`).
  private var machineKey: String?
  private static let args: [String: Any] = ["provider": "opencode"]

  static func canCheck(_ host: ProviderAccountsHost?) -> Bool {
    guard let host else { return false }
    return host.providerAccountsConnected && host.supportsProviderAccountsAction("ai.pinnedToolStatus")
  }

  /// Reads where OpenCode stands on the machine, once. A download already
  /// running (the machine starts one for a new person) shows its progress.
  func check(host: ProviderAccountsHost?, onReady: @escaping @MainActor () async -> Void) async {
    follow(host: host)
    guard let host, Self.canCheck(host) else {
      phase = .unsupported
      return
    }
    if case .downloading = phase { return }
    attempt += 1
    let current = attempt
    phase = .checking
    do {
      let status = try await read("ai.pinnedToolStatus", host: host)
      guard current == attempt else { return }
      await apply(status, host: host, attempt: current, onReady: onReady)
    } catch {
      guard current == attempt else { return }
      phase = .needsDownload
    }
  }

  func start(host: ProviderAccountsHost?, onReady: @escaping @MainActor () async -> Void) async {
    follow(host: host)
    guard let host, host.supportsProviderAccountsAction("ai.pinnedToolDownload") else {
      phase = .unsupported
      return
    }
    attempt += 1
    let current = attempt
    phase = .downloading(received: nil, total: nil)
    do {
      let status = try await read("ai.pinnedToolDownload", host: host)
      guard current == attempt else { return }
      await apply(status, host: host, attempt: current, onReady: onReady)
    } catch {
      guard current == attempt else { return }
      phase = .failed(error.localizedDescription)
    }
  }

  /// Another machine now: the last one's setup and its poll end, and the
  /// page reads this one from the start. The same machine keeps its progress.
  func follow(host: ProviderAccountsHost?) {
    let key = host.map { WorkFreeModelsStatusStore.key(for: $0) }
    guard key != machineKey else { return }
    machineKey = key
    attempt += 1
    pollTask?.cancel()
    pollTask = nil
    phase = .idle
  }

  func stop() {
    attempt += 1
    pollTask?.cancel()
    pollTask = nil
    if case .downloading = phase { phase = .idle }
  }

  private func read(_ action: String, host: ProviderAccountsHost) async throws -> WorkPinnedToolStatus {
    let raw = try await host.runProviderAccountsCommand(action, args: Self.args)
    let data = try JSONSerialization.data(withJSONObject: raw)
    return try JSONDecoder().decode(WorkPinnedToolStatus.self, from: data)
  }

  private func apply(
    _ status: WorkPinnedToolStatus,
    host: ProviderAccountsHost,
    attempt current: Int,
    onReady: @escaping @MainActor () async -> Void
  ) async {
    switch status.state {
    case "ready" where status.downloading != true:
      pollTask?.cancel()
      pollTask = nil
      phase = .ready
      await onReady()
    case "ready", "downloading":
      phase = .downloading(received: status.receivedBytes, total: status.totalBytes)
      schedulePoll(host: host, attempt: current, onReady: onReady)
    case "failed":
      phase = .failed(status.failureReason ?? status.message ?? "The download failed.")
    case "unavailable":
      phase = .unavailable(status.message ?? "Free models can't run on this computer.")
    default:
      phase = status.fetchAllowed == false
        ? .unavailable("Downloads are turned off on this computer.")
        : .needsDownload
    }
  }

  private func schedulePoll(host: ProviderAccountsHost, attempt current: Int, onReady: @escaping @MainActor () async -> Void) {
    guard pollTask == nil else { return }
    pollTask = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 1_000_000_000)
        guard let self, !Task.isCancelled, current == self.attempt else { return }
        guard case .downloading = self.phase else { self.pollTask = nil; return }
        do {
          let status = try await self.read("ai.pinnedToolStatus", host: host)
          guard current == self.attempt else { return }
          if status.state == "downloading" || (status.state == "ready" && status.downloading == true) {
            self.phase = .downloading(received: status.receivedBytes, total: status.totalBytes)
            continue
          }
          // Done, failed or gone: one last apply, and the poll ends.
          self.pollTask = nil
          await self.apply(status, host: host, attempt: current, onReady: onReady)
          return
        } catch {
          guard current == self.attempt else { return }
          self.pollTask = nil
          self.phase = .failed(error.localizedDescription)
          return
        }
      }
    }
  }
}

// MARK: - Views

/// A model's name with its Free tag beside it when the model is free. The
/// picker rows and the current-model bar each style the name their own way.
struct WorkModelNameWithFreeBadge<Name: View>: View {
  let modelId: String?
  let name: Name

  init(modelId: String?, @ViewBuilder name: () -> Name) {
    self.modelId = modelId
    self.name = name()
  }

  var body: some View {
    if let modelId, let badge = workFreeModelEntry(modelId: modelId)?.badge {
      if badge.shortLabel == badge.label {
        row(badge: badge, short: false)
      } else {
        // The whole name first: a row with no room for the full tag gets the
        // short one, and the name is cut only when even that leaves no room.
        ViewThatFits(in: .horizontal) {
          row(badge: badge, short: false)
          row(badge: badge, short: true)
        }
      }
    } else {
      HStack(spacing: 6) { name }
    }
  }

  private func row(badge: WorkFreeModelBadge, short: Bool) -> some View {
    HStack(spacing: 6) {
      name
      WorkFreeModelBadgeTag(badge: badge, short: short)
    }
  }
}

/// The small tag beside a free model's name, wherever the model shows.
/// `short` draws the narrow-row text; the spoken label stays the full one.
struct WorkFreeModelBadgeTag: View {
  let badge: WorkFreeModelBadge
  var short = false

  var body: some View {
    ADEKitTag(text: short ? badge.shortLabel : badge.label, tone: badge == .free ? .ok : .neutral, keepsCase: true)
      .accessibilityLabel(badge.label)
  }
}

/// The Free page when the machine lists no free model yet: get OpenCode,
/// its progress, or why it can't.
struct WorkFreeModelsSetupPane: View {
  let phase: WorkFreeModelsSetup.Phase
  /// The catalog is reading models after OpenCode became ready.
  let isRefreshingCatalog: Bool
  let onGet: () -> Void
  let onRefresh: () -> Void

  var body: some View {
    VStack(spacing: 10) {
      Spacer(minLength: 24)
      Image(systemName: symbol)
        .font(.title3.weight(.semibold))
        .foregroundStyle(symbolTint)
        .frame(height: 26)
      Text(title)
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .multilineTextAlignment(.center)
      if let detail {
        Text(detail)
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
      }
      progress
      action
        .padding(.top, 4)
      Spacer(minLength: 24)
    }
    .padding(.horizontal, 24)
    .frame(maxWidth: .infinity)
    .animation(.smooth(duration: 0.2), value: phase)
    .accessibilityElement(children: .contain)
  }

  private var symbol: String {
    switch phase {
    case .failed: return "exclamationmark.triangle"
    case .unavailable: return "nosign"
    default: return "gift"
    }
  }

  private var symbolTint: Color {
    switch phase {
    case .failed: return ADEColor.warning
    case .unavailable: return ADEColor.textMuted
    default: return ADEColor.success
    }
  }

  private var title: String {
    switch phase {
    case .idle, .checking: return "Checking for free models…"
    case .needsDownload, .unsupported: return "Free models aren't set up yet"
    case .downloading: return "Getting free models…"
    case .ready: return isRefreshingCatalog ? "Loading free models…" : "No free models right now"
    case .failed: return "Couldn't get free models"
    case .unavailable: return "Free models can't run here"
    }
  }

  private var detail: String? {
    switch phase {
    case .idle, .checking: return nil
    case .needsDownload: return "\(Brand.name) downloads OpenCode to run them. No account or key needed."
    case .unsupported: return "Get them from \(Brand.name) on your computer, then reopen this list."
    case .downloading(let received, let total): return workFreeModelsProgressText(received: received, total: total)
    case .ready: return isRefreshingCatalog ? nil : "OpenCode Zen has none to offer at the moment."
    case .failed(let reason): return reason
    case .unavailable(let reason): return reason
    }
  }

  @ViewBuilder
  private var progress: some View {
    switch phase {
    case .downloading(let received, let total):
      if let received, let total, total > 0 {
        ProgressView(value: min(received / total, 1))
          .tint(ADEColor.success)
          .frame(maxWidth: 200)
      } else {
        ProgressView().controlSize(.small)
      }
    case .idle, .checking:
      ProgressView().controlSize(.small)
    case .ready where isRefreshingCatalog:
      ProgressView().controlSize(.small)
    default:
      EmptyView()
    }
  }

  @ViewBuilder
  private var action: some View {
    switch phase {
    case .needsDownload:
      Button("Get free models", action: onGet)
        .buttonStyle(ADEKitButtonStyle(prominent: true))
        .accessibilityIdentifier("Work.ModelPicker.GetFreeModels")
    case .failed:
      Button("Try again", action: onGet)
        .buttonStyle(ADEKitButtonStyle())
    case .ready where !isRefreshingCatalog:
      Button("Refresh", action: onRefresh)
        .buttonStyle(ADEKitButtonStyle())
    default:
      EmptyView()
    }
  }
}

/// The one-time sheet before a person's first ADE Free Model: they are free
/// because each chat that uses one shows sponsored cards, and what Gravity
/// receives. Agree saves the account's yes (`PUT /cloud/free-models/consent`),
/// on every device at once; Disable ads saves the no and picks nothing.
/// Swiping the sheet away answers nothing.
struct WorkFreeModelsConsentSheet: View {
  let modelName: String
  /// Saves the yes: nil when it worked, else the sentence to show.
  let onAgree: @MainActor () async -> String?
  /// Saves the no: nil when it worked, else the sentence to show.
  let onDecline: @MainActor () async -> String?
  @State private var busy = false
  @State private var error: String?

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        HStack(alignment: .center, spacing: 10) {
          Image(systemName: "megaphone.fill")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(ADEColor.accent)
            .frame(width: 30, height: 30)
            .background(ADEColor.accent.opacity(0.14), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .accessibilityHidden(true)
          VStack(alignment: .leading, spacing: 1) {
            Text(CloudFreeModelsState.sheetTitle)
              .font(.system(size: 15, weight: .semibold))
              .foregroundStyle(ADEColor.textPrimary)
            if !modelName.isEmpty {
              Text(modelName)
                .font(.system(size: 12.5))
                .foregroundStyle(ADEColor.textSecondary)
            }
          }
          .fixedSize(horizontal: false, vertical: true)
        }
        VStack(alignment: .leading, spacing: 8) {
          fact("gift", CloudFreeModelsState.sheetLead)
          fact("megaphone", CloudFreeModelsState.sheetAds)
          fact("point.3.connected.trianglepath.dotted", CloudFreeModelsState.sheetPartner)
          fact("lock.open", CloudFreeModelsState.sheetPrivate)
          fact("hand.raised", CloudFreeModelsState.sheetIPhoneTracking)
        }
        if let error {
          Text(error)
            .font(.system(size: 11.5))
            .foregroundStyle(ADEColor.danger)
        }
        HStack(spacing: 8) {
          WorkSponsoredCTA(title: "Agree", primary: true) { agree() }
            .disabled(busy)
          WorkSponsoredCTA(title: "Disable ads") { disableAds() }
            .disabled(busy)
        }
      }
      .padding(20)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .adeScreenBackground()
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
    .interactiveDismissDisabled(busy)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(Brand.name) Free Models and ads")
  }

  private func fact(_ symbol: String, _ text: String) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Image(systemName: symbol)
        .font(.system(size: 11.5, weight: .medium))
        .foregroundStyle(ADEColor.textMuted)
        .frame(width: 15)
        .accessibilityHidden(true)
      Text(text)
        .font(.system(size: 12.5))
        .foregroundStyle(ADEColor.textSecondary)
        .lineSpacing(1.5)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private func agree() {
    guard !busy else { return }
    busy = true
    error = nil
    let generation = AccountCloudStore.shared.generation
    Task { @MainActor in
      // Apple's question first, while the line that explains it is still on screen (once;
      // nothing if already answered): if the user denies tracking, do NOT save consent
      // and launch a doomed chat — let the parent gate switch straight to the recovery sheet.
      await CloudSponsoredStore.shared.askTrackingOnce()
      if CloudSponsoredStore.shared.tracking != CloudSponsoredTracking.authorized {
        busy = false
        return
      }
      // Another account signed in while Apple's question was up: its answer is its own.
      guard generation == AccountCloudStore.shared.generation else {
        error = "You signed in to another account. Try again."
        busy = false
        return
      }
      error = await onAgree()
      busy = false
    }
  }

  private func disableAds() {
    guard !busy else { return }
    busy = true
    error = nil
    Task { @MainActor in
      error = await onDecline()
      busy = false
    }
  }
}

/// The one sheet an ADE Free Model opens before it's picked. It reads the
/// account as it changes: while the GitHub rule holds the models it shows the
/// lock, and once they unlock (a card saved on another device, the GitHub
/// account turned 30 days old) it goes on to the consent, or straight to the
/// pick when the person already agreed. A model the account no longer
/// lists closes it.
struct WorkFreeModelsGateSheet: View {
  let modelId: String
  let modelName: String
  /// Saves the yes: nil when it worked, else the sentence to show.
  let onAgree: @MainActor () async -> String?
  /// Unlocked, and the person already agreed: pick the model.
  let onReady: () -> Void
  let onClose: () -> Void
  /// After Disable ads saved the no; nil closes.
  var onDeclined: (() -> Void)? = nil
  /// Local-only switch to OpenCode Zen from the tracking-off recovery sheet; nil
  /// leaves the choice out. Never revokes an already-granted account consent on the server.
  var onSwitchToOpenCodeZen: (@MainActor () async -> Void)? = nil
  /// A send, not Turn ads on: an earlier no stands once the models unlock.
  var keepsNo = false
  @ObservedObject private var accountStore = AccountCloudStore.shared
  @ObservedObject private var sponsoredStore = CloudSponsoredStore.shared
  @Environment(\.scenePhase) private var scenePhase

  private enum Phase: Equatable {
    case locked(CloudFreeModelsLock)
    case trackingOff
    case consent
    case declined
    case ready
    case gone

    var key: String {
      switch self {
      case .locked: return "locked"
      case .trackingOff: return "tracking_off"
      case .consent: return "consent"
      case .declined: return "declined"
      case .ready: return "ready"
      case .gone: return "gone"
      }
    }
  }

  private var phase: Phase {
    guard let state = accountStore.account?.freeModels, state.lists(modelId) else { return .gone }
    if let lock = state.locked { return .locked(lock) }
    if keepsNo, state.consent == CloudSponsoredState.declined { return .declined }
    let tracking = sponsoredStore.tracking
    if tracking != CloudSponsoredTracking.authorized && tracking != CloudSponsoredTracking.notDetermined {
      return .trackingOff
    }
    if state.granted && tracking != CloudSponsoredTracking.authorized {
      return .trackingOff
    }
    return state.granted ? .ready : .consent
  }

  var body: some View {
    let phase = phase
    Group {
      switch phase {
      case .locked(let lock):
        WorkFreeModelsLockSheet(lock: lock, modelName: modelName, onDone: onClose)
      case .trackingOff:
        WorkTrackingOffRecoverySheet(onSwitchToOpenCodeZen: onSwitchToOpenCodeZen)
      case .consent:
        WorkFreeModelsConsentSheet(modelName: modelName, onAgree: onAgree, onDecline: {
          if let failure = await cloudSaveFreeModelsAnswer(CloudSponsoredState.declined) { return failure }
          if let onDeclined { onDeclined() } else { onClose() }
          return nil
        })
      case .declined, .ready, .gone:
        ProgressView()
          .controlSize(.small)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .adeScreenBackground()
          .presentationDetents([.medium])
      }
    }
    .animation(.smooth(duration: 0.2), value: phase.key)
    .onChange(of: scenePhase) { _, next in
      if next == .active { sponsoredStore.refreshTracking() }
    }
    .task(id: phase.key) {
      switch phase {
      case .declined: (onDeclined ?? onClose)()
      case .ready: onReady()
      case .gone: onClose()
      default: break
      }
    }
  }
}

/// Custom recovery sheet shown whenever a person tries to send on an
/// ad-supported DAEX Free Model while Apple App Tracking Transparency is off.
/// Keeps their draft intact and offers three direct paths:
/// 1. Allow tracking (asks ATT if not determined, else opens Settings) — primary filled CTA
/// 2. Switch to OpenCode Zen (free, no ads or tracking, with OpenCode mark)
/// 3. Use your own AI subscription (Claude, Codex, Copilot…) right from iPhone
struct WorkTrackingOffRecoverySheet: View {
  /// Nil leaves the choice out, where there is no message to send on it. Tracking
  /// becoming allowed is `WorkFreeModelsGateSheet`'s to act on.
  let onSwitchToOpenCodeZen: (@MainActor () async -> Void)?

  @ObservedObject private var sponsoredStore = CloudSponsoredStore.shared
  @State private var switching = false
  @State private var providerSignInOpen = false
  private var restricted: Bool { sponsoredStore.tracking == CloudSponsoredTracking.restricted }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 16) {
        VStack(alignment: .leading, spacing: 6) {
          Text("Ads keep this model free")
            .font(.headline)
            .foregroundStyle(ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
          // Restricted (Screen Time, a managed iPhone): no switch in Settings to send the person to.
          Text(restricted
            ? "\(Brand.name) shows ads to pay for free models, and they need tracking, which is restricted on this iPhone. Your message is kept."
            : "\(Brand.name) shows ads to pay for free models, and iPhone requires tracking permission to load them. Your message is kept.")
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }

        // Option 1 (Primary filled): Allow tracking so ad-supported free models can run.
        let canPromptTracking = sponsoredStore.tracking == CloudSponsoredTracking.notDetermined
        if !restricted {
          Button {
            ProductAnalytics.shared.captureOnboardingAction(.freeModelsTrackingRecovery, outcome: ADEAnalyticsTrackingRecoveryOutcome.settings.rawValue)
            if canPromptTracking {
              Task { @MainActor in await sponsoredStore.askTrackingOnce() }
            } else if let url = URL(string: UIApplication.openSettingsURLString) {
              UIApplication.shared.open(url)
            }
          } label: {
            HStack(spacing: 12) {
              VStack(alignment: .leading, spacing: 2) {
                Text(canPromptTracking ? "Allow tracking" : "Turn on tracking in Settings")
                  .font(.subheadline.weight(.semibold))
                  .foregroundStyle(.white)
                Text("Loads ads so \(Brand.name) free models work")
                  .font(.caption)
                  .foregroundStyle(Color.white.opacity(0.84))
                  .fixedSize(horizontal: false, vertical: true)
              }
              Spacer(minLength: 8)
              Text(canPromptTracking ? "Allow" : "Settings")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.white)
                .padding(.horizontal, 11)
                .padding(.vertical, 6)
                .background(Color.white.opacity(0.22), in: Capsule())
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ADEColor.accentDeep, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
          }
          .buttonStyle(.plain)
          .disabled(switching)
          .accessibilityIdentifier("Work.TrackingOff.Settings")
        }

        // Option 2 (Secondary with OpenCode logo): Switch to OpenCode Zen — free, no ads, no tracking.
        if let onSwitchToOpenCodeZen {
          secondaryOptionRow(
            title: "OpenCode Zen",
            subtitle: "Free · no ads or tracking",
            cta: "Switch",
            brand: ADEBrand.provider("opencode"),
            busy: switching,
            identifier: "Work.TrackingOff.SwitchOpenCodeZen"
          ) {
            guard !switching else { return }
            switching = true
            ProductAnalytics.shared.captureOnboardingAction(.freeModelsTrackingRecovery, outcome: ADEAnalyticsTrackingRecoveryOutcome.opencodeZen.rawValue)
            Task { @MainActor in
              await onSwitchToOpenCodeZen()
              switching = false
            }
          }
        }

        // Option 3 (Secondary): Sign into your own AI subscription directly from iPhone.
        secondaryOptionRow(
          title: "Use your own plan",
          subtitle: "Claude, Codex, Copilot & more",
          cta: "Sign in",
          brand: nil,
          busy: false,
          identifier: "Work.TrackingOff.UseOwnPlan"
        ) {
          ProductAnalytics.shared.captureOnboardingAction(.freeModelsTrackingRecovery, outcome: ADEAnalyticsTrackingRecoveryOutcome.ownPlan.rawValue)
          providerSignInOpen = true
        }
      }
      .padding(20)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .adeScreenBackground()
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Ads keep this model free")
    .onAppear {
      ProductAnalytics.shared.captureOnboardingAction(.freeModelsTrackingRecovery, outcome: ADEAnalyticsTrackingRecoveryOutcome.shown.rawValue)
    }
    .sheet(isPresented: $providerSignInOpen) {
      NavigationStack {
        let sync = SyncMenuSafePublisher.shared.service
        SettingsProvidersPage(syncService: sync)
      }
    }
  }

  private func secondaryOptionRow(
    title: String,
    subtitle: String,
    cta: String,
    brand: ADEBrand?,
    busy: Bool,
    identifier: String,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 12) {
        if let brand {
          ADEBrandTile(brand: brand, size: 34)
        }
        VStack(alignment: .leading, spacing: 2) {
          Text(title)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
          Text(subtitle)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 8)
        if busy {
          ProgressView().controlSize(.small)
        } else {
          HStack(spacing: 4) {
            Text(cta)
              .font(.caption.weight(.semibold))
            Image(systemName: "chevron.right")
              .font(.caption2.weight(.semibold))
          }
          .foregroundStyle(ADEColor.accentText)
        }
      }
      .padding(14)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(ADEKit.surface.opacity(0.78), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
      .overlay {
        RoundedRectangle(cornerRadius: 14, style: .continuous)
          .strokeBorder(ADEKit.edge, lineWidth: 0.75)
          .allowsHitTesting(false)
      }
    }
    .buttonStyle(.plain)
    .disabled(switching)
    .accessibilityIdentifier(identifier)
  }
}

/// ADE Free Models are locked by the Free plan's GitHub rule: what holds
/// them, and how to unlock them. The phone has no card action, and a link
/// out to payment from the app is an App Store risk, so the card is named in
/// words only (`cloudCardElsewhereLine`), with no button or link. Connect
/// GitHub (the phone's own GitHub sign-in) shows when none is connected.
/// While open, the account is read again when the app comes to the front and
/// about every 30 s, so a card saved elsewhere (or a check that finished)
/// moves the sheet on by itself (`WorkFreeModelsGateSheet`).
struct WorkFreeModelsLockSheet: View {
  let lock: CloudFreeModelsLock
  let modelName: String
  let onDone: () -> Void
  @ObservedObject private var github = GitHubAccountConnection.shared
  @Environment(\.scenePhase) private var scenePhase
  @State private var providerSignInOpen = false

  private static let recheckEvery: Duration = .seconds(30)

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        HStack(alignment: .center, spacing: 10) {
          Group {
            if lock.isChecking {
              ProgressView().controlSize(.small)
            } else {
              Image(systemName: "lock.fill")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(ADEColor.textSecondary)
            }
          }
          .frame(width: 30, height: 30)
          .background(ADEColor.textPrimary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
          .accessibilityHidden(true)
          VStack(alignment: .leading, spacing: 1) {
            Text(lock.title)
              .font(.system(size: 15, weight: .semibold))
              .foregroundStyle(ADEColor.textPrimary)
            Text(modelName)
              .font(.system(size: 12.5))
              .foregroundStyle(ADEColor.textSecondary)
          }
          .fixedSize(horizontal: false, vertical: true)
        }
        VStack(alignment: .leading, spacing: 8) {
          fact("person.badge.shield.checkmark", lock.reasonLine)
          if lock.canUnlockWithCard {
            fact("laptopcomputer", "\(cloudCardElsewhereLine) It unlocks them on every device.")
          }
        }
        let canSwitchGithub = (lock.reason == CloudFreeModelsLock.tooNew || lock.reason == CloudFreeModelsLock.used)
          && github.state != .signedOut && github.state != .unsupported
        if let problem = github.problem, lock.reason == CloudFreeModelsLock.noGithub || canSwitchGithub {
          Text(problem)
            .font(.system(size: 11.5))
            .foregroundStyle(ADEColor.danger)
        }
        VStack(alignment: .leading, spacing: 8) {
          HStack(spacing: 8) {
            if lock.reason == CloudFreeModelsLock.noGithub {
              WorkSponsoredCTA(title: github.connecting ? "Connecting…" : "Verify with GitHub", primary: !lock.canUnlockWithCard) { connectGitHub() }
                .disabled(github.connecting)
                .accessibilityIdentifier("Work.FreeModelsLock.ConnectGitHub")
            }
            if lock.reason == CloudFreeModelsLock.tooNew {
              // A new GitHub account waits for the unlock date; its own provider runs chats now.
              WorkSponsoredCTA(title: "Sign in to a provider", primary: true) { providerSignInOpen = true }
                .accessibilityIdentifier("Work.FreeModelsLock.SignInProvider")
            }
            if canSwitchGithub && lock.reason == CloudFreeModelsLock.used {
              WorkSponsoredCTA(title: github.connecting ? "Switching…" : "Switch GitHub account", primary: true) { switchGitHub() }
                .disabled(github.connecting)
                .accessibilityIdentifier("Work.FreeModelsLock.SwitchGitHub")
            }
            WorkSponsoredCTA(
              title: "OK",
              primary: lock.reason != CloudFreeModelsLock.noGithub
                && lock.reason != CloudFreeModelsLock.tooNew
                && !(canSwitchGithub && lock.reason == CloudFreeModelsLock.used)
            ) { onDone() }
              .accessibilityIdentifier("Work.FreeModelsLock.OK")
          }
          if canSwitchGithub && lock.reason == CloudFreeModelsLock.tooNew {
            WorkSponsoredCTA(title: github.connecting ? "Switching…" : "Switch GitHub account", primary: false) { switchGitHub() }
              .disabled(github.connecting)
              .accessibilityIdentifier("Work.FreeModelsLock.SwitchGitHub")
          }
        }
        if lock.reason == CloudFreeModelsLock.noGithub {
          GitHubSignInInsteadButton()
        }
      }
      .padding(20)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .adeScreenBackground()
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(Brand.name) Free Models are locked")
    .sheet(isPresented: $providerSignInOpen) {
      NavigationStack {
        SettingsProvidersPage(syncService: SyncMenuSafePublisher.shared.service)
      }
    }
    // Read once on open (the copy may be old), then cheaply while it waits.
    .task {
      SyncMenuSafePublisher.shared.service.refreshCloudServerIfStale(force: true)
      while !Task.isCancelled {
        try? await Task.sleep(for: Self.recheckEvery)
        guard !Task.isCancelled else { return }
        SyncMenuSafePublisher.shared.service.refreshCloudServerIfStale()
      }
    }
    .onChange(of: scenePhase) { _, phase in
      // Back from the computer or the browser where the card was saved.
      if phase == .active { SyncMenuSafePublisher.shared.service.refreshCloudServerIfStale(force: true) }
    }
  }

  private func fact(_ symbol: String, _ text: String) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Image(systemName: symbol)
        .font(.system(size: 11.5, weight: .medium))
        .foregroundStyle(ADEColor.textMuted)
        .frame(width: 15)
        .accessibilityHidden(true)
      Text(text)
        .font(.system(size: 12.5))
        .foregroundStyle(ADEColor.textSecondary)
        .lineSpacing(1.5)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private func connectGitHub() {
    Task { @MainActor in
      await github.connect()
      // The account settles its GitHub rule on the next read.
      if github.state.isConnected { await SyncMenuSafePublisher.shared.service.refreshCloudServerInstances() }
    }
  }

  private func switchGitHub() {
    Task { @MainActor in
      await github.switchAccount()
      await SyncMenuSafePublisher.shared.service.refreshCloudServerInstances()
    }
  }
}

/// One calm line above the prompt box of a chat that runs an ADE Free Model:
/// the account is locked (its next request is refused), throttled for using
/// them with no card on screen, or this iPhone hasn't allowed tracking (the
/// server runs no call for a chat this app watches without it). Nothing otherwise.
struct WorkFreeModelsChatNotice: View {
  let state: CloudFreeModelsState
  @ObservedObject private var store = CloudSponsoredStore.shared
  @ObservedObject private var cloudStore = AccountCloudStore.shared
  @ObservedObject private var github = GitHubAccountConnection.shared
  @State private var unlockSheetOpen = false

  private enum Action { case unlock, allowTracking, openSettings, connectGitHub }

  private var shouldSwitchGitHub: Bool {
    guard let gh = cloudStore.account?.freePlan?.github else { return false }
    if gh.state == "used" || gh.state == "too_new" { return true }
    let login = gh.githubLogin?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return !login.isEmpty && gh.oldEnoughAt != nil
  }

  private var line: (symbol: String, text: String, action: Action?)? {
    if let lock = state.locked { return ("lock.fill", lock.chatLine, lock.isChecking ? nil : .unlock) }
    // Tracking only matters once the person said yes to these models: before that the sheet asks.
    if state.granted {
      if store.tracking == CloudSponsoredTracking.notDetermined {
        return ("hand.raised", CloudFreeModelsState.trackingAskLine, .allowTracking)
      }
      if store.tracking != CloudSponsoredTracking.authorized {
        return ("hand.raised.slash", CloudFreeModelsState.trackingOffLine, .openSettings)
      }
    }
    if let hold = state.hold {
      let fallback: String
      switch hold.reason {
      case "network":
        fallback = "This network has reached its limit for unverified accounts. Connect GitHub to continue."
      case "no_ads":
        fallback = "\(Brand.name) Free Models are paused because ads aren't loading on this connection."
      default:
        fallback = "Running slower because ads aren't loading on this connection."
      }
      let text = cloudPhoneWords(hold.sentence) ?? fallback
      switch hold.reason {
      case "network":
        return ("network.slash", text, .connectGitHub)
      case "no_ads":
        return ("pause.circle", text, nil)
      default:
        return ("clock", text, nil)
      }
    }
    if state.throttle == CloudFreeModelsState.paused { return ("pause.circle", CloudFreeModelsState.pausedLine, nil) }
    // A background report can linger briefly after this chat returns to the foreground.
    if state.throttle == CloudFreeModelsState.slowed, state.throttleReason != "background" {
      return ("rectangle.on.rectangle", CloudFreeModelsState.throttleLine, nil)
    }
    return nil
  }

  private func actionLabel(_ action: Action) -> String {
    switch action {
    case .unlock: return "Unlock"
    case .allowTracking: return "Allow"
    case .openSettings: return "Settings"
    case .connectGitHub: return shouldSwitchGitHub ? "Switch GitHub" : "Connect GitHub"
    }
  }

  var body: some View {
    if let line {
      VStack(alignment: .leading, spacing: 4) {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Image(systemName: line.symbol)
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(ADEColor.textMuted)
            .accessibilityHidden(true)
          Text(line.text)
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
          if let action = line.action {
            Spacer(minLength: 4)
            Button(actionLabel(action)) { run(action) }
              .font(.system(size: 12, weight: .semibold))
              .foregroundStyle(ADEColor.accent)
              .buttonStyle(.plain)
              .disabled(action == .connectGitHub && github.connecting)
              .accessibilityIdentifier(
                action == .unlock ? "Work.FreeModels.ChatNotice.Unlock"
                  : action == .connectGitHub ? "Work.FreeModels.ChatNotice.ConnectGitHub"
                  : "Work.FreeModels.ChatNotice.Tracking"
              )
          }
        }
        if line.action == .connectGitHub, let problem = github.problem {
          Text(problem)
            .font(.caption)
            .foregroundStyle(ADEColor.dangerText)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.horizontal, 6)
      .padding(.bottom, 8)
      // One element to read; with a button, the button stays its own control.
      .accessibilityElement(children: line.action == nil ? .combine : .contain)
      .accessibilityIdentifier("Work.FreeModels.ChatNotice")
      .sheet(isPresented: $unlockSheetOpen) {
        if let lock = state.locked {
          WorkFreeModelsLockSheet(lock: lock, modelName: "\(Brand.name) Free Models", onDone: { unlockSheetOpen = false })
        }
      }
      .onChange(of: state.locked == nil) { _, cleared in
        if cleared { unlockSheetOpen = false }
      }
    }
  }

  private func run(_ action: Action) {
    switch action {
    case .unlock:
      unlockSheetOpen = true
    case .allowTracking:
      Task { @MainActor in await store.askTrackingOnce() }
    case .openSettings:
      if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
    case .connectGitHub:
      Task { @MainActor in
        if shouldSwitchGitHub {
          await github.switchAccount()
        } else {
          await github.connect()
        }
        if github.state.isConnected {
          await SyncMenuSafePublisher.shared.service.refreshCloudServerInstances()
        }
      }
    }
  }
}

/// Made once, not on every step of a download.
@MainActor
private enum WorkFreeModelsMegabytes {
  static let bare = formatter(includesUnit: false)
  static let withUnit = formatter(includesUnit: true)

  private static func formatter(includesUnit: Bool) -> ByteCountFormatter {
    let formatter = ByteCountFormatter()
    formatter.countStyle = .file
    formatter.allowedUnits = [.useMB]
    formatter.includesUnit = includesUnit
    return formatter
  }
}

/// "12 of 48 MB", or nil before the size is known.
@MainActor
func workFreeModelsProgressText(received: Double?, total: Double?) -> String? {
  guard let received, let total, total > 0 else { return nil }
  return "\(WorkFreeModelsMegabytes.bare.string(fromByteCount: Int64(received))) of \(WorkFreeModelsMegabytes.withUnit.string(fromByteCount: Int64(total)))"
}

/// The recovery card for a send that stopped because ads are off, above the
/// prompt box (desktop `FreeModelsAdsOffCard`): the thread's own failure card,
/// since no turn ran. The message stays in the box.
struct WorkFreeModelsAdsOffCard: View {
  let modelId: String
  var disabled = false
  let onTurnAdsOn: () -> Void
  /// Only switches the model; the person sends. Nil where Zen can't run.
  let onUseZen: (() -> Void)?
  let onOtherModels: (() -> Void)?

  private var card: WorkEventCardModel {
    var card = WorkEventCardModel(
      id: "free-models-ads-off",
      kind: "error",
      title: WorkAdeFreeHeldRefusal.consent.title,
      icon: "megaphone",
      tint: .warning,
      timestamp: "",
      body: "Your message wasn't sent. \(Brand.name) Free Models need ads.",
      bullets: [],
      metadata: [],
      technicalDetail: nil,
      nextAction: nil
    )
    card.offersModelSwitch = true
    card.freeModelRefusal = .consent
    card.errorCategory = "configuration"
    card.turnModelLabel = workAdeFreeModel(modelId: modelId)?.displayName
    return card
  }

  /// Shown while the composer still has the model the send stopped on, and the
  /// account's answer is still no (it can change on another device).
  static func shows(stoppedOn stopped: String?, modelId: String?, freeModels: CloudFreeModelsState?) -> Bool {
    stopped != nil && stopped == modelId && freeModels?.consent == CloudSponsoredState.declined
  }

  var body: some View {
    WorkTurnErrorBlockView(
      card: card,
      retryDisabled: disabled,
      onSwitchModel: onOtherModels,
      onTurnAdsOn: onTurnAdsOn,
      onUseZen: onUseZen
    )
    .accessibilityIdentifier("Work.FreeModels.AdsOff")
  }
}

/// The DAEX Free Models sheet a send opened (`NewChatCloudPick.askFreeModelsIfNeeded`),
/// waiting for its answer: nil when it closed with none. It answers once.
/// Used on the main thread only.
final class WorkCloudFreeModelsAsk: Identifiable {
  enum Answer {
    /// The yes is saved (or was already), and this iPhone allows tracking.
    case granted
    /// The no is saved: nothing is sent.
    case declined
    /// Tracking stays off here: this message goes on OpenCode Zen. Nothing is saved.
    case openCodeZen
  }

  let id = UUID()
  let modelId: String
  let modelName: String
  let turningOn: Bool
  private var resume: CheckedContinuation<Answer?, Never>?

  init(modelId: String, modelName: String, turningOn: Bool, resume: CheckedContinuation<Answer?, Never>) {
    self.modelId = modelId
    self.modelName = modelName
    self.turningOn = turningOn
    self.resume = resume
  }

  func answer(_ answer: Answer?) {
    resume?.resume(returning: answer)
    resume = nil
  }
}

/// Opens the gate sheet for `ask` and answers it: Agree and Disable ads save
/// the answer (`cloudSaveFreeModelsAnswer`), closing or swiping it away (or
/// the page going) answers nil.
struct WorkCloudFreeModelsAskSheet: ViewModifier {
  @Binding var ask: WorkCloudFreeModelsAsk?

  func body(content: Content) -> some View {
    content.sheet(item: $ask) { ask in
      WorkFreeModelsGateSheet(
        modelId: ask.modelId,
        modelName: ask.modelName,
        onAgree: {
          if let failure = await cloudSaveFreeModelsAnswer(CloudSponsoredState.granted) { return failure }
          finish(ask, .granted)
          return nil
        },
        onReady: { finish(ask, .granted) },
        onClose: { finish(ask, nil) },
        onDeclined: { finish(ask, .declined) },
        onSwitchToOpenCodeZen: { finish(ask, .openCodeZen) },
        keepsNo: !ask.turningOn
      )
      .onDisappear { ask.answer(nil) }
    }
  }

  private func finish(_ ask: WorkCloudFreeModelsAsk, _ answer: WorkCloudFreeModelsAsk.Answer?) {
    ask.answer(answer)
    self.ask = nil
  }
}

extension View {
  /// `WorkCloudFreeModelsAskSheet`.
  func workCloudFreeModelsAsk(_ ask: Binding<WorkCloudFreeModelsAsk?>) -> some View {
    modifier(WorkCloudFreeModelsAskSheet(ask: ask))
  }
}

/// Asks for the DAEX Free Models yes through `ask` (the screen's
/// `workCloudFreeModelsAsk` sheet) and waits for the answer.
@MainActor
func workAskCloudFreeModels(modelId: String, modelName: String, turningOn: Bool, into ask: Binding<WorkCloudFreeModelsAsk?>) async -> WorkCloudFreeModelsAsk.Answer? {
  await withCheckedContinuation { (resume: CheckedContinuation<WorkCloudFreeModelsAsk.Answer?, Never>) in
    ask.wrappedValue = WorkCloudFreeModelsAsk(modelId: modelId, modelName: modelName, turningOn: turningOn, resume: resume)
  }
}
