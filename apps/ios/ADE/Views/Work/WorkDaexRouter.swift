import SwiftUI

// DAEX Router on the phone, the twin of `apps/desktop/src/shared/daexRouter.ts`
// and its desktop views (`DaexRouterToggle.tsx`, `DaexRouterChip.tsx`).
//
// The person picks the main model as always. The Router switch at the foot of
// the model picker turns Router on for a new chat, and the model pill wears a
// small DAEX mark while it is on. The create then carries
// `router: { tier: "medium", task, mainModelId }`: the picked model runs the
// chat as sent, and the brain on the lane's machine adds cheap helper models
// for each kind of work and backup plans for when a plan runs out. The chat
// carries the plan (`AgentChatSessionSummary.router`), which the "Router" chip
// beside the composer's model opens.

// MARK: - The launch

/// `DAEX_ROUTER_TIERS`. The UI shows no tier; a stored plan still names one,
/// so the phone reads it to tell a plan from a broken record.
enum WorkDaexRouterTier: String, Codable, Equatable {
  case low
  case medium
  case high

  /// `normalizeDaexRouterTier`: "med" reads as medium; anything else is nil.
  init?(wire: String?) {
    switch wire?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? "" {
    case "low": self = .low
    case "medium", "med": self = .medium
    case "high": self = .high
    default: return nil
    }
  }
}

/// The tier every Router create sends (the desktop composer's rule).
let workDaexRouterLaunchTier = WorkDaexRouterTier.medium

/// `DAEX_ROUTER_NAME`.
let workDaexRouterName = "\(Brand.name) Router"

/// The command only a brain that can plan a Router chat registers. A machine
/// that does not list it would start the chat with no helpers, so the
/// Router switch is off there.
let workDaexRouterPlanAction = "chat.planRouter"
let workDaexRouterReceiptAction = "chat.getRouterReceipt"

/// One of `DAEX_ROUTER_TASK_KINDS`, with the desktop chip's words.
struct WorkDaexRouterTaskKind: Identifiable {
  let id: String
  let label: String
}

let workDaexRouterTaskKinds: [WorkDaexRouterTaskKind] = [
  WorkDaexRouterTaskKind(id: "read_only", label: "Read and search"),
  WorkDaexRouterTaskKind(id: "review", label: "Review"),
  WorkDaexRouterTaskKind(id: "test_run", label: "Run tests"),
  WorkDaexRouterTaskKind(id: "light_edit", label: "Small edits"),
  WorkDaexRouterTaskKind(id: "heavy_edit", label: "Big edits"),
]

/// `DAEX_ROUTER_ROUTABLE_PROVIDERS`.
private let workDaexRouterRoutableProviders: Set<String> = ["claude", "codex", "opencode", "cursor", "antigravity"]

/// `isDaexRouterProvider`: whether Router runs with this app's chats.
func workDaexRouterRunsProvider(_ provider: String) -> Bool {
  workDaexRouterRoutableProviders.contains(provider.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
}

/// OpenCode's own sign-ins to a model maker's service (`OPENCODE_VENDOR_GATEWAYS`).
private let workDaexRouterVendorGateways: Set<String> = [
  "anthropic", "openai", "google", "google-vertex", "google-vertex-anthropic", "github-copilot", "xai", "amazon-bedrock", "azure",
]

/// A model Router never runs (`isRouterExcludedFreeModelId`,
/// `isRouterVendorGatewayModel` in `shared/daexRouter.ts`): a free or DAEX
/// Free model, or a maker's model through OpenCode's own sign-in.
func workDaexRouterSkipsModel(provider: String, modelId: String) -> Bool {
  let id = modelId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  if id.hasPrefix("ade-free/") || id.contains("/ade-free/") || id.hasSuffix("-free") || id.hasSuffix(":free") || id.hasSuffix("/free") || id == "free" {
    return true
  }
  guard provider.lowercased() == "opencode" else { return false }
  let parts = id.split(separator: "/", omittingEmptySubsequences: false)
  return parts.count > 1 && workDaexRouterVendorGateways.contains(String(parts[1]))
}

/// The Router switch's on/off, kept on this phone. It is a launch
/// preference, like the desktop's own (`DAEX_ROUTER_TOGGLE_KEY`), not account state.
let workDaexRouterToggleStorageKey = "ade.work.daexRouterOn"

/// What Router does for a chat on the picked model (the desktop picker's row).
let workDaexRouterOnLine = "Backup plans, plus cheaper reviews and helpers."

/// Why the Router switch can't run for this draft, or nil when it can. The
/// desktop composer's reasons, plus DAEX Cloud and an older machine.
func workDaexRouterUnavailableReason(
  cli: Bool,
  cloud: Bool,
  savedPreset: Bool,
  provider: String,
  modelId: String,
  machineCanPlan: Bool
) -> String? {
  if cli { return "A CLI session picks its own models, so Router can't route it. Start a chat to use Router." }
  if cloud { return "Router doesn't run on \(Brand.cloudName) yet. Pick one of your computers to use it." }
  if savedPreset { return "Router can't run with a saved preset: it names its own route." }
  if !workDaexRouterRunsProvider(provider) { return "Router runs with Claude, Codex, Cursor, OpenCode and Antigravity chats." }
  if workDaexRouterSkipsModel(provider: provider, modelId: modelId) {
    return "Router doesn't run free models, or a maker's model through OpenCode's own sign-in. Pick another model to use Router."
  }
  if !machineCanPlan { return "This computer's \(Brand.name) needs an update to run Router." }
  return nil
}

/// `AgentChatCreateArgs.router` (`DaexRouterCreateRequest`) as the phone sends it.
struct WorkDaexRouterCreate: Equatable {
  var tier: String
  /// The first message, so the plan can weigh the task.
  var task: String?
  /// The picked model: it runs the chat as sent, and Router picks only the
  /// helpers and backup plans. A brain that gets no `mainModelId` picks the
  /// main model itself, so it is always sent.
  var mainModelId: String

  /// The wire object, read by `normalizeDaexRouterCreateRequest`.
  var wire: [String: Any] {
    var out: [String: Any] = ["tier": tier]
    if let task = task?.trimmingCharacters(in: .whitespacesAndNewlines), !task.isEmpty {
      out["task"] = String(task.prefix(8_000))
    }
    let main = mainModelId.trimmingCharacters(in: .whitespacesAndNewlines)
    if !main.isEmpty { out["mainModelId"] = main }
    return out
  }
}

/// The Router switch's state for one new-chat draft.
struct WorkDaexRouterToggleState: Equatable {
  /// The person's on/off, kept on this phone.
  var on: Bool
  /// Why it can't run for this draft; the switch then reads off.
  var unavailable: String?

  /// Whether a start from this draft carries `router`.
  var active: Bool { on && unavailable == nil }
}

// MARK: - The plan on a chat (`DaexRouterSessionInfo`)

/// A key for the plan's helper map, whose keys are task kinds.
private struct WorkDaexRouterAnyKey: CodingKey {
  var stringValue: String
  var intValue: Int? { nil }
  init(stringValue: String) { self.stringValue = stringValue }
  init?(intValue: Int) { nil }
}

/// `DaexRouterRoute`. Every field is read leniently: a plan written by a newer
/// brain keeps decoding, and a malformed one never fails the chat's summary.
struct AgentChatRouterRoute: Codable, Equatable {
  var provider: String
  var modelId: String
  var modelLabel: String
  var reasoningEffort: String?
  var why: String
  var stepCostUsd: Double?
  var billing: String?

  init(
    provider: String,
    modelId: String,
    modelLabel: String,
    reasoningEffort: String? = nil,
    why: String = "",
    stepCostUsd: Double? = nil,
    billing: String? = nil
  ) {
    self.provider = provider
    self.modelId = modelId
    self.modelLabel = modelLabel
    self.reasoningEffort = reasoningEffort
    self.why = why
    self.stepCostUsd = stepCostUsd
    self.billing = billing
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    provider = (try? c.decodeIfPresent(String.self, forKey: .provider)) ?? ""
    modelId = (try? c.decodeIfPresent(String.self, forKey: .modelId)) ?? ""
    modelLabel = (try? c.decodeIfPresent(String.self, forKey: .modelLabel)) ?? ""
    reasoningEffort = (try? c.decodeIfPresent(String.self, forKey: .reasoningEffort)) ?? nil
    why = (try? c.decodeIfPresent(String.self, forKey: .why)) ?? ""
    stepCostUsd = (try? c.decodeIfPresent(Double.self, forKey: .stepCostUsd)) ?? nil
    billing = (try? c.decodeIfPresent(String.self, forKey: .billing)) ?? nil
  }

  /// "Claude · Claude Opus 5.5 · high", the desktop chip's `routeLine`.
  var line: String {
    let label = modelLabel.isEmpty ? (workPrettyModelNameFromId(modelId) ?? modelId) : modelLabel
    let effort = reasoningEffort.flatMap { $0.isEmpty ? nil : " · \(workReasoningEffortDisplayName($0))" } ?? ""
    return "\(providerLabel(provider)) · \(label)\(effort)"
  }
}

/// `DaexRouterPlan`, read leniently (see `AgentChatRouterRoute`).
struct AgentChatRouterPlan: Codable, Equatable {
  var coordinator: AgentChatRouterRoute?
  /// The helper route per task kind; a kind with no route (null) is absent.
  var helpers: [String: AgentChatRouterRoute]
  /// "ai" or "program".
  var pickedBy: String
  var pickerModelId: String?
  var notes: [String]
  var registryFresh: Bool
  var createdAt: String?

  init(
    coordinator: AgentChatRouterRoute?,
    helpers: [String: AgentChatRouterRoute] = [:],
    pickedBy: String = "program",
    pickerModelId: String? = nil,
    notes: [String] = [],
    registryFresh: Bool = true,
    createdAt: String? = nil
  ) {
    self.coordinator = coordinator
    self.helpers = helpers
    self.pickedBy = pickedBy
    self.pickerModelId = pickerModelId
    self.notes = notes
    self.registryFresh = registryFresh
    self.createdAt = createdAt
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    coordinator = (try? c.decodeIfPresent(AgentChatRouterRoute.self, forKey: .coordinator)) ?? nil
    var helpers: [String: AgentChatRouterRoute] = [:]
    if let map = try? c.nestedContainer(keyedBy: WorkDaexRouterAnyKey.self, forKey: .helpers) {
      for key in map.allKeys {
        if let route = (try? map.decodeIfPresent(AgentChatRouterRoute.self, forKey: key)) ?? nil {
          helpers[key.stringValue] = route
        }
      }
    }
    self.helpers = helpers
    pickedBy = (try? c.decodeIfPresent(String.self, forKey: .pickedBy)) ?? "program"
    pickerModelId = (try? c.decodeIfPresent(String.self, forKey: .pickerModelId)) ?? nil
    notes = ((try? c.decodeIfPresent([String].self, forKey: .notes)) ?? nil) ?? []
    registryFresh = ((try? c.decodeIfPresent(Bool.self, forKey: .registryFresh)) ?? nil) ?? true
    createdAt = (try? c.decodeIfPresent(String.self, forKey: .createdAt)) ?? nil
  }
}

/// `AgentChatSession.router` (`DaexRouterSessionInfo`). Decoding never
/// throws: a value that is not a plan decodes as unusable (`usable` false)
/// instead of failing the whole chat summary. Read it through
/// `AgentChatSessionSummary.routerInfo`, which drops an unusable one.
struct AgentChatRouterInfo: Codable, Equatable {
  var tier: WorkDaexRouterTier?
  var plan: AgentChatRouterPlan?

  init(tier: WorkDaexRouterTier, plan: AgentChatRouterPlan) {
    self.tier = tier
    self.plan = plan
  }

  init(from decoder: Decoder) throws {
    guard let c = try? decoder.container(keyedBy: CodingKeys.self) else {
      tier = nil
      plan = nil
      return
    }
    tier = WorkDaexRouterTier(wire: (try? c.decodeIfPresent(String.self, forKey: .tier)) ?? nil)
    plan = (try? c.decodeIfPresent(AgentChatRouterPlan.self, forKey: .plan)) ?? nil
  }

  /// `normalizeDaexRouterSessionInfo`: a tier, and a coordinator with a model
  /// on an app Router runs.
  var usable: Bool {
    guard tier != nil, let coordinator = plan?.coordinator else { return false }
    return !coordinator.modelId.isEmpty && workDaexRouterRoutableProviders.contains(coordinator.provider)
  }
}

extension AgentChatSessionSummary {
  /// The chat's Router plan, when it is a Router chat and the plan reads.
  var routerInfo: AgentChatRouterInfo? {
    router?.usable == true ? router : nil
  }
}

// MARK: - The receipt (`DaexRouterReceipt`)

/// `DaexRouterPlanShare`: a plan's share used, from the account's measured burn rate.
struct AgentChatRouterPlanShare: Decodable, Equatable, Identifiable {
  var plan: String
  var windowType: String
  var percent: Double

  var id: String { "\(plan)|\(windowType)" }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    plan = (try? c.decodeIfPresent(String.self, forKey: .plan)) ?? ""
    windowType = (try? c.decodeIfPresent(String.self, forKey: .windowType)) ?? ""
    percent = ((try? c.decodeIfPresent(Double.self, forKey: .percent)) ?? nil) ?? 0
  }

  private enum CodingKeys: String, CodingKey {
    case plan, windowType, percent
  }
}

struct AgentChatRouterReceiptRow: Decodable, Equatable, Identifiable {
  var role: String
  var sessionId: String
  var provider: String
  var modelId: String?
  var taskKind: String?
  var turns: Int
  var inputTokens: Int
  var outputTokens: Int
  var cachedInputTokens: Int
  var costUsd: Double?
  var billing: String?
  var planShare: AgentChatRouterPlanShare?

  var id: String { sessionId }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    role = (try? c.decodeIfPresent(String.self, forKey: .role)) ?? "helper"
    sessionId = (try? c.decodeIfPresent(String.self, forKey: .sessionId)) ?? UUID().uuidString
    provider = (try? c.decodeIfPresent(String.self, forKey: .provider)) ?? ""
    modelId = (try? c.decodeIfPresent(String.self, forKey: .modelId)) ?? nil
    taskKind = (try? c.decodeIfPresent(String.self, forKey: .taskKind)) ?? nil
    turns = ((try? c.decodeIfPresent(Int.self, forKey: .turns)) ?? nil) ?? 0
    inputTokens = ((try? c.decodeIfPresent(Int.self, forKey: .inputTokens)) ?? nil) ?? 0
    outputTokens = ((try? c.decodeIfPresent(Int.self, forKey: .outputTokens)) ?? nil) ?? 0
    cachedInputTokens = ((try? c.decodeIfPresent(Int.self, forKey: .cachedInputTokens)) ?? nil) ?? 0
    costUsd = (try? c.decodeIfPresent(Double.self, forKey: .costUsd)) ?? nil
    billing = (try? c.decodeIfPresent(String.self, forKey: .billing)) ?? nil
    planShare = (try? c.decodeIfPresent(AgentChatRouterPlanShare.self, forKey: .planShare)) ?? nil
  }

  private enum CodingKeys: String, CodingKey {
    case role, sessionId, provider, modelId, taskKind, turns, inputTokens, outputTokens, cachedInputTokens, costUsd, billing, planShare
  }
}

struct AgentChatRouterReceipt: Decodable, Equatable {
  var rows: [AgentChatRouterReceiptRow]
  var totalCostUsd: Double?
  var planTotals: [AgentChatRouterPlanShare]

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    rows = c.lenient(ADELossyArray<AgentChatRouterReceiptRow>.self, forKey: .rows)?.wrappedValue ?? []
    totalCostUsd = (try? c.decodeIfPresent(Double.self, forKey: .totalCostUsd)) ?? nil
    planTotals = c.lenient(ADELossyArray<AgentChatRouterPlanShare>.self, forKey: .planTotals)?.wrappedValue ?? []
  }

  private enum CodingKeys: String, CodingKey {
    case rows, totalCostUsd, planTotals
  }
}

extension SyncService {
  /// Whether the chat's own machine can read its Router receipt.
  func supportsRouterReceipt(sessionId: String) -> Bool {
    supportsChatRemoteAction(workDaexRouterReceiptAction, sessionId: sessionId)
  }

  /// The chat's Router receipt, read from the chat's own machine (its
  /// command scope routes another machine's chat there). Nil when nothing
  /// has run yet. One read when the sheet opens: no poll.
  func fetchRouterReceipt(sessionId: String) async throws -> AgentChatRouterReceipt? {
    let scope = chatCommandScope(for: sessionId)
    let response = try await sendCommand(
      action: chatActionName(workDaexRouterReceiptAction, sessionId: sessionId),
      args: ["sessionId": sessionId],
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.rootPath,
      queueWhenOffline: false
    )
    guard response is [String: Any] else { return nil }
    return try decode(response, as: AgentChatRouterReceipt.self)
  }
}

// MARK: - Views

/// The round DAEX mark Router wears (desktop `DaexRoundMark`).
struct WorkDaexRouterMark: View {
  var size: CGFloat = 16

  var body: some View {
    Image("BrandGlyph")
      .resizable()
      .renderingMode(.template)
      .interpolation(.high)
      .scaledToFit()
      .foregroundStyle(.white)
      .padding(size * 0.2)
      .frame(width: size, height: size)
      .background(
        LinearGradient(
          colors: [Color(red: 0.42, green: 0.30, blue: 0.78), Color(red: 0.20, green: 0.12, blue: 0.42)],
          startPoint: .top,
          endPoint: .bottom
        ),
        in: Circle()
      )
      .accessibilityHidden(true)
  }
}

/// The model picker's Router row for a new chat (the desktop picker's
/// `RouterSwitchRow`): the DAEX mark, "DAEX Router", what it does or why it
/// can't run here, and a switch. It reads and writes the phone's on/off, so
/// the composer that opened the sheet follows it.
struct WorkDaexRouterSwitchRow: View {
  /// Why Router can't run for this draft; the row is then dimmed and off.
  let unavailable: String?
  @AppStorage(workDaexRouterToggleStorageKey) private var on = false

  var body: some View {
    let active = on && unavailable == nil
    Button {
      guard unavailable == nil else { return }
      ADEHaptics.light()
      on.toggle()
    } label: {
      HStack(spacing: 10) {
        WorkDaexRouterMark(size: 20)
          .saturation(active ? 1 : 0)
          .opacity(active ? 1 : 0.6)
        VStack(alignment: .leading, spacing: 2) {
          Text(workDaexRouterName)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          Text(unavailable ?? workDaexRouterOnLine)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 8)
        switchMark(active: active)
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 10)
      .frame(maxWidth: .infinity, alignment: .leading)
      .contentShape(Rectangle())
      .opacity(unavailable == nil ? 1 : 0.55)
    }
    .buttonStyle(.plain)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(workDaexRouterName)
    .accessibilityValue(unavailable.map { "Unavailable. \($0)" } ?? (active ? "On" : "Off"))
    .accessibilityHint(unavailable == nil ? workDaexRouterOnLine : "")
    .accessibilityAddTraits(.isToggle)
    .accessibilityIdentifier("Work.ModelPicker.RouterSwitch")
  }

  /// A small switch drawn by hand, as the desktop row does. A plain button
  /// flips it on one tap.
  private func switchMark(active: Bool) -> some View {
    Capsule(style: .continuous)
      .fill(active ? Color(red: 0.55, green: 0.42, blue: 0.95).opacity(0.8) : ADEColor.textPrimary.opacity(0.12))
      .frame(width: 40, height: 24)
      .overlay(alignment: active ? .trailing : .leading) {
        Circle()
          .fill(Color.white)
          .shadow(color: .black.opacity(0.15), radius: 1, y: 0.5)
          .frame(width: 20, height: 20)
          .padding(2)
      }
      .animation(.easeOut(duration: 0.15), value: active)
  }
}

/// The small "Router" chip beside a Router chat's model. It opens the plan
/// sheet.
struct WorkDaexRouterChip: View {
  let sessionId: String
  let info: AgentChatRouterInfo
  @State private var showsPlan = false

  var body: some View {
    Button {
      showsPlan = true
    } label: {
      HStack(spacing: 4) {
        WorkDaexRouterMark(size: 12)
        Text("Router")
          .font(.caption2.weight(.semibold))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
          .fixedSize()
      }
      .padding(.horizontal, 7)
      .padding(.vertical, 5)
      .overlay(Capsule(style: .continuous).stroke(ADEColor.border.opacity(0.22), lineWidth: 0.5))
      .contentShape(Capsule(style: .continuous))
    }
    .buttonStyle(.plain)
    .accessibilityLabel("\(workDaexRouterName). Show the plan")
    .accessibilityIdentifier("Work.Composer.RouterChip")
    .sheet(isPresented: $showsPlan) {
      WorkDaexRouterPlanSheet(sessionId: sessionId, info: info)
    }
  }
}

/// The plan behind a Router chat: the main model, the helper per task kind,
/// who picked the main model, the notes, and the receipt from the chat's own
/// machine.
struct WorkDaexRouterPlanSheet: View {
  let sessionId: String
  let info: AgentChatRouterInfo
  /// Off in previews, which have no machine to read from.
  var readsReceipt = true

  @Environment(\.dismiss) private var dismiss
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }

  private enum ReceiptState: Equatable {
    case loading
    case ready(AgentChatRouterReceipt?)
    case unavailable(String)
  }

  @State private var receipt: ReceiptState = .loading

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 18) {
          header
          if let coordinator = info.plan?.coordinator {
            section("Main model") {
              VStack(alignment: .leading, spacing: 4) {
                Text(coordinator.line)
                  .font(.subheadline.weight(.semibold))
                  .foregroundStyle(ADEColor.textPrimary)
                if !coordinator.why.isEmpty {
                  Text(coordinator.why)
                    .font(.footnote)
                    .foregroundStyle(ADEColor.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                }
              }
            }
          }
          section("Helpers") {
            VStack(alignment: .leading, spacing: 8) {
              ForEach(workDaexRouterTaskKinds) { kind in
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                  Text(kind.label)
                    .font(.footnote)
                    .foregroundStyle(ADEColor.textSecondary)
                    .frame(width: 110, alignment: .leading)
                  if let route = info.plan?.helpers[kind.id] {
                    Text(route.line)
                      .font(.footnote.weight(.medium))
                      .foregroundStyle(ADEColor.textPrimary)
                      .fixedSize(horizontal: false, vertical: true)
                  } else {
                    Text("The main model")
                      .font(.footnote)
                      .foregroundStyle(ADEColor.textMuted)
                  }
                }
                .accessibilityElement(children: .combine)
              }
            }
          }
          if !notes.isEmpty {
            section("Notes") {
              VStack(alignment: .leading, spacing: 4) {
                ForEach(notes, id: \.self) { note in
                  Text(note)
                    .font(.footnote)
                    .foregroundStyle(ADEColor.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                }
              }
            }
          }
          section("Receipt") { receiptView }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      .adeScreenBackground()
      .navigationTitle("")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button {
            dismiss()
          } label: {
            ADEKitCircleIcon(systemImage: "xmark")
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Close")
        }
      }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
    .task(id: sessionId) { await loadReceipt() }
  }

  private var notes: [String] {
    var out = info.plan?.notes ?? []
    if info.plan?.registryFresh == false {
      out.append("Some model scores were out of date when this was planned.")
    }
    return out
  }

  private var header: some View {
    HStack(spacing: 8) {
      WorkDaexRouterMark(size: 22)
      Text(workDaexRouterName)
        .font(.headline)
        .foregroundStyle(ADEColor.textPrimary)
      Spacer(minLength: 8)
      Text(info.plan?.pickedBy == "ai" ? "Picked by AI" : info.plan?.pickedBy == "named" ? "You picked the main model" : "Picked by program")
        .font(.caption.weight(.semibold))
        .foregroundStyle(ADEColor.textMuted)
    }
  }

  private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      ADEEyebrow(title)
      content()
        .frame(maxWidth: .infinity, alignment: .leading)
        .adeKitCard(padding: 12)
    }
  }

  @ViewBuilder
  private var receiptView: some View {
    switch receipt {
    case .loading:
      HStack(spacing: 8) {
        ProgressView().controlSize(.small)
        Text("Reading the receipt…")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
      }
    case .unavailable(let message):
      Text(message)
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
    case .ready(let value):
      if let value, !value.rows.isEmpty {
        receiptTable(value)
      } else {
        Text("Nothing has run yet.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
      }
    }
  }

  private func receiptTable(_ receipt: AgentChatRouterReceipt) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      ForEach(receipt.rows) { row in
        HStack(alignment: .firstTextBaseline) {
          VStack(alignment: .leading, spacing: 2) {
            Text(rowTitle(row))
              .font(.footnote.weight(.medium))
              .foregroundStyle(ADEColor.textPrimary)
            Text(rowDetail(row))
              .font(.caption2)
              .foregroundStyle(ADEColor.textMuted)
          }
          Spacer(minLength: 8)
          VStack(alignment: .trailing, spacing: 2) {
            Text(workDaexRouterUsd(row.costUsd))
              .font(.footnote.monospacedDigit())
              .foregroundStyle(ADEColor.textPrimary)
            Text("at API prices")
              .font(.caption2)
              .foregroundStyle(ADEColor.textMuted)
            if let share = row.planShare {
              Text(workDaexRouterPlanShareLine(share))
                .font(.caption2)
                .foregroundStyle(ADEColor.textSecondary)
            } else if row.billing == "plan" {
              Text("on plan")
                .font(.caption2)
                .foregroundStyle(ADEColor.textMuted)
            }
          }
        }
        .accessibilityElement(children: .combine)
      }
      Divider().overlay(ADEKit.rule)
      HStack {
        Text("Total at API prices").font(.footnote.weight(.semibold))
        Spacer()
        Text(workDaexRouterUsd(receipt.totalCostUsd)).font(.footnote.weight(.semibold).monospacedDigit())
      }
      .foregroundStyle(ADEColor.textPrimary)
      ForEach(receipt.planTotals) { share in
        Text("\(workDaexRouterPlanLabel(share.plan)): \(workDaexRouterPlanShareLine(share))")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
      }
      if !receipt.planTotals.isEmpty {
        Text("Plan shares use each account's measured rate.")
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
      }
    }
  }

  private func rowTitle(_ row: AgentChatRouterReceiptRow) -> String {
    if row.role == "coordinator" { return "Main" }
    return workDaexRouterTaskKinds.first { $0.id == row.taskKind }?.label ?? "Helper"
  }

  private func rowDetail(_ row: AgentChatRouterReceiptRow) -> String {
    let model = row.modelId.map { " · \(workPrettyModelNameFromId($0) ?? $0)" } ?? ""
    let tokens = "\(workDaexRouterTokens(row.inputTokens + row.cachedInputTokens)) in, \(workDaexRouterTokens(row.outputTokens)) out"
    return "\(providerLabel(row.provider))\(model) · \(row.turns) \(row.turns == 1 ? "turn" : "turns") · \(tokens)"
  }

  @MainActor
  private func loadReceipt() async {
    guard readsReceipt else {
      receipt = .ready(nil)
      return
    }
    guard syncService.supportsRouterReceipt(sessionId: sessionId) else {
      receipt = .unavailable("This computer's \(Brand.name) can't read Router receipts. Update it to see one here.")
      return
    }
    receipt = .loading
    do {
      let value = try await syncService.fetchRouterReceipt(sessionId: sessionId)
      guard !Task.isCancelled else { return }
      receipt = .ready(value)
    } catch {
      guard !Task.isCancelled else { return }
      receipt = .unavailable(error.localizedDescription.isEmpty ? "The receipt could not be read." : error.localizedDescription)
    }
  }
}

/// The desktop chip's `usd`: "—" unknown, "<$0.01" for a sliver.
func workDaexRouterUsd(_ value: Double?) -> String {
  guard let value else { return "—" }
  if value > 0 && value < 0.01 { return "<$0.01" }
  return String(format: "$%.2f", value)
}

/// The desktop chip's plan names.
func workDaexRouterPlanLabel(_ plan: String) -> String {
  switch plan {
  case "claude": return "Claude"
  case "codex": return "Codex"
  case "cursor": return "Cursor"
  case "opencode-go": return "OpenCode Go"
  case "antigravity": return "Antigravity"
  default: return plan
  }
}

/// "0.4% of the weekly limit", like the desktop chip.
func workDaexRouterPlanShareLine(_ share: AgentChatRouterPlanShare) -> String {
  let window: String
  switch share.windowType {
  case "five_hour": window = "5-hour"
  case "weekly": window = "weekly"
  case "monthly": window = "monthly"
  default: window = share.windowType
  }
  let value = share.percent
  let text: String
  if value > 0 && value < 0.01 {
    text = "<0.01"
  } else if value < 1 {
    text = String(format: "%.2f", value)
  } else if value < 10 {
    text = String(format: "%.1f", value)
  } else {
    text = String(Int(value.rounded()))
  }
  return "\(text)% of the \(window) limit"
}

/// Tokens, short: 950, 12k, 1.2M.
func workDaexRouterTokens(_ value: Int) -> String {
  if value >= 1_000_000 { return String(format: "%.1fM", Double(value) / 1_000_000) }
  if value >= 1_000 { return "\(Int((Double(value) / 1_000).rounded()))k" }
  return String(value)
}

#if DEBUG
/// A Router plan for previews and the simulator check (no chat is made).
let workDaexRouterSampleInfo = AgentChatRouterInfo(
  tier: .medium,
  plan: AgentChatRouterPlan(
    coordinator: AgentChatRouterRoute(
      provider: "codex",
      modelId: "gpt-6.2-sol",
      modelLabel: "GPT-6.2 Sol",
      reasoningEffort: "medium",
      why: "You picked this model."
    ),
    helpers: [
      "read_only": AgentChatRouterRoute(provider: "opencode", modelId: "opencode/deepseek-v4.1-flash", modelLabel: "DeepSeek V4.1 Flash", reasoningEffort: "low"),
      "review": AgentChatRouterRoute(provider: "claude", modelId: "claude-sonnet-5", modelLabel: "Claude Sonnet 5", reasoningEffort: "high"),
      "test_run": AgentChatRouterRoute(provider: "opencode", modelId: "opencode/deepseek-v4.1-flash", modelLabel: "DeepSeek V4.1 Flash", reasoningEffort: "low"),
      "light_edit": AgentChatRouterRoute(provider: "codex", modelId: "gpt-6.2-mini", modelLabel: "GPT-6.2 Mini", reasoningEffort: "medium"),
    ],
    pickedBy: "named",
    notes: ["Cursor has no plan room left this week, so it was left out."]
  )
)

#Preview("Router plan sheet") {
  WorkDaexRouterPlanSheet(sessionId: "preview", info: workDaexRouterSampleInfo, readsReceipt: false)
}

#Preview("Router switch row") {
  VStack(spacing: 0) {
    WorkDaexRouterSwitchRow(unavailable: nil)
    WorkDaexRouterSwitchRow(unavailable: "A CLI session picks its own models, so Router can't route it. Start a chat to use Router.")
  }
}
#endif
