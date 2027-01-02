import os
import SwiftUI
import UIKit

private let settingsUsageLog = Logger(subsystem: "com.ade.ios", category: "SettingsUsage")

/// The single Usage page — one scroll, no tab split between "limits" and
/// "activity". Mirrors the desktop composition exactly:
///
///   cost hero + per-provider cost split → daily chart → Live Limits →
///   metric strip → breakdown
///
/// Everything numeric is precomputed into `SettingsUsagePageModel` when the
/// payload lands (`MobileUsageQuotaStore`), never in `body`.

// MARK: - Page model

struct SettingsUsageProviderRow: Identifiable, Equatable {
  var id: String
  var label: String
  var assetName: String?
  var color: Color
  var costUsd: Double
  var totalTokens: Int
  var cachedTokens: Int
  var outputTokens: Int
  var estimation: ADEUsageEstimationKind
  /// 0...1 share of the range cost (or of tokens when nothing has a cost).
  var share: Double
}

struct SettingsUsagePageModel: Equatable {
  var totalCostUsd: Double = 0
  var providers: [SettingsUsageProviderRow] = []
  var chart = ADEUsageChartModel()
  var totalTokens = 0
  var cachedTokens = 0
  var uncachedTokens = 0
  var outputTokens = 0
  /// Share of all tokens that were served from cache, as a percentage.
  var cacheSharePercent: Double = 0
  var anyEstimated = false
  var hasAnything = false
  /// Which rate card produced the cost above it, or nil when the host does not
  /// report one.
  var ratesNote: String?
  /// The page total split by token type and speed: the providers' splits
  /// added up, and only when every provider with a cost sent one.
  var costSplit: MobileAdeUsageCostSplit?
  /// Models ranked by cost, for the breakdown's Models view.
  var models: [MobileAdeUsageModelSummary] = []

  static func build(from stats: MobileAdeUsageStats?) -> SettingsUsagePageModel {
    var model = SettingsUsagePageModel()
    guard let stats else { return model }

    let providerSummaries = stats.providers ?? []
    var totalCost = 0.0
    var rows: [SettingsUsageProviderRow] = []
    // Only the providers that survive the guard below reach the screen, so only
    // their rate cards may describe what is on it — a provider with nothing in
    // range must not flip the note to "mixed".
    var countedPricingSources: [String] = []
    rows.reserveCapacity(providerSummaries.count)
    for summary in providerSummaries {
      let cost = max(0, summary.rangeCostUsd ?? 0)
      let tokens = summary.totalTokens
        ?? ((summary.inputTokens ?? 0) + (summary.outputTokens ?? 0) + (summary.cachedTokens ?? 0))
      guard cost > 0 || tokens > 0 else { continue }
      if let pricingSource = summary.pricingSource { countedPricingSources.append(pricingSource) }
      totalCost += cost
      rows.append(
        SettingsUsageProviderRow(
          id: summary.provider,
          label: providerLabel(summary.provider),
          assetName: providerAssetName(summary.provider),
          color: ADEColor.providerBrand(for: summary.provider),
          costUsd: cost,
          totalTokens: tokens,
          cachedTokens: summary.cachedTokens ?? 0,
          outputTokens: summary.outputTokens ?? 0,
          estimation: ADEUsageEstimationKind(raw: summary.estimation),
          share: 0
        )
      )
    }

    // Share is by cost when any cost is known, otherwise by tokens — so the
    // split bar is never a row of zero-width slivers on a subscription-only
    // machine.
    let shareBasisTotal = totalCost > 0
      ? totalCost
      : Double(rows.reduce(0) { $0 + $1.totalTokens })
    if shareBasisTotal > 0 {
      for index in rows.indices {
        let value = totalCost > 0 ? rows[index].costUsd : Double(rows[index].totalTokens)
        rows[index].share = value / shareBasisTotal
      }
    }
    rows.sort { lhs, rhs in
      lhs.share == rhs.share ? lhs.label < rhs.label : lhs.share > rhs.share
    }

    let dailyTotalTokens = stats.daily.reduce(0) { $0 + ($1.totalTokens ?? 0) }
    let totalTokens = stats.summary.totalTokens ?? dailyTotalTokens
    let cached = rows.reduce(0) { $0 + $1.cachedTokens }
      .nonZeroOr(stats.daily.reduce(0) { $0 + ($1.cachedTokens ?? 0) })
    let output = rows.reduce(0) { $0 + $1.outputTokens }
      .nonZeroOr(stats.daily.reduce(0) { $0 + ($1.outputTokens ?? 0) })

    model.totalCostUsd = totalCost
    model.providers = rows
    model.totalTokens = totalTokens
    model.cachedTokens = min(cached, totalTokens)
    model.uncachedTokens = max(0, totalTokens - min(cached, totalTokens))
    model.outputTokens = output
    model.cacheSharePercent = totalTokens > 0 ? Double(min(cached, totalTokens)) / Double(totalTokens) * 100 : 0
    model.anyEstimated = rows.contains { $0.estimation.isEstimated }
    model.ratesNote = adeUsageRatesNote(
      sources: countedPricingSources,
      pricingUpdatedAt: stats.pricingUpdatedAt
    )
    model.chart = ADEUsageChartModel.build(
      points: stats.daily,
      metric: totalCost > 0 ? .cost : .tokens
    )
    let pricedProviders = providerSummaries.filter { ($0.rangeCostUsd ?? 0) > 0 }
    if !pricedProviders.isEmpty, pricedProviders.allSatisfy({ $0.costSplit != nil }) {
      model.costSplit = pricedProviders.compactMap(\.costSplit).reduce(.zero, +)
    }
    model.models = (stats.models ?? [])
      .filter { ($0.costUsd ?? 0) > 0 || ($0.totalTokens ?? 0) > 0 }
      .sorted { ($0.costUsd ?? 0) > ($1.costUsd ?? 0) }
    model.hasAnything = totalTokens > 0 || totalCost > 0 || model.chart.hasData
    return model
  }
}

/// Which rate card produced the cost figure.
///
/// The cost is this page's headline and the rates behind it are not the user's
/// to guess: a machine pricing from the maintained public list and one pricing
/// from ADE's built-in table can report different numbers for identical usage,
/// and only this line says which one is on screen. Nil when no provider reports
/// a source (older hosts), so nothing is claimed that was not measured.
func adeUsageRatesNote(sources: [String], pricingUpdatedAt: String?) -> String? {
  let known = Set(sources.filter { !$0.isEmpty })
  guard !known.isEmpty else { return nil }
  let age = adeUsageParseISODate(pricingUpdatedAt) == nil
    ? nil
    : adeUsageRelativeTime(pricingUpdatedAt)
  let fromList = age.map { "the public rate list, updated \($0)" } ?? "the public rate list"
  if known.contains("mixed") || known.count > 1 {
    return "Rates from \(fromList), except a few models only \(Brand.name)'s built-in list knows."
  }
  if known.contains("list") { return "Rates from \(fromList)." }
  return "Rates from \(Brand.name)'s built-in list — the public rate list couldn't be reached."
}

private extension Int {
  /// `self` unless it is zero, in which case the fallback. Lets a summary-first
  /// figure degrade to the daily-series sum on hosts that omit it.
  func nonZeroOr(_ fallback: Int) -> Int { self == 0 ? fallback : self }
}

// MARK: - Page


/// The Usage page's breakdown views. Every case but `models` is a host
/// `usage.getCostBreakdown` dimension, sent as its raw value.
enum SettingsUsageBreakdownView: String, CaseIterable {
  case models
  case chat
  case lane
  case account

  var title: String {
    switch self {
    case .models: return "Models"
    case .chat: return "Chats"
    case .lane: return "Lanes"
    case .account: return "Accounts"
    }
  }
}

struct SettingsUsagePage: View {
  let syncService: SyncService

  @ObservedObject private var store = MobileUsageQuotaStore.shared
  @SavedSetting("ade.settings.usageRange.v1") private var rangeRaw = "30d"

  @State private var finishedStatsRange: String?
  @State private var estimationSheetPresented = false
  @State private var breakdownView: SettingsUsageBreakdownView = .models
  @State private var breakdownLane: (id: String, name: String)?
  @State private var breakdownFailed = false
  /// The range whose billing line was asked for and did not come.
  @State private var billingFailedRange: String?
  @State private var topSessionsProvider = "all"
  @State private var topSessionsFailed = false
  @State private var topSessionsReloadTick = 0

  init(syncService: SyncService) {
    self.syncService = syncService
  }

  private static let ranges: [(id: String, title: String)] = [
    ("today", "Today"), ("7d", "7d"), ("30d", "30d"), ("year", "Year"), ("all", "All"),
  ]

  /// This range as last read on this computer; nil while it was never read,
  /// so zeros are never shown for it.
  private var activity: MobileUsageQuotaStore.RangeActivity? { store.activity(range: rangeRaw, on: syncService) }
  private var hasStats: Bool { activity != nil }
  private var model: SettingsUsagePageModel { activity?.page ?? SettingsUsagePageModel() }

  /// The reads run when the computer answers, and once when it is really away
  /// (they say why there is nothing). While the link of a return to the app
  /// dials, they wait for the change that ends it instead of asking twice.
  private var linkKey: String { "\(syncService.connectionState == .connected):\(syncService.presentedLink.showsLive)" }
  private var linkIsSettled: Bool {
    syncService.connectionState == .connected || !syncService.presentedLink.showsLive
  }

  /// The breakdowns are read again when new stats land.
  private var modelKey: String { "\(rangeRaw):\(activity?.generatedAt ?? "-")" }

  private var loadingStats: Bool {
    !hasStats && (store.statsLoading || finishedStatsRange != rangeRaw)
  }

  private var ledgerAvailable: Bool { syncService.supportsRemoteAction("usage.getCostBreakdown") }

  /// Billed vs plan value for ADE's own chats, from the host's ledger.
  private var billing: MobileAdeUsageCostBreakdown? { store.breakdown(by: "account", range: rangeRaw, on: syncService) }
  private var billingLine: String? {
    guard let billing else {
      // The line keeps its place until it is known.
      return ledgerAvailable && billingFailedRange != rangeRaw ? " " : nil
    }
    guard billing.available, billing.totals.turns > 0 else { return nil }
    return "\(Brand.name) chats: \(adeUsageCost(billing.totals.billedUsd)) billed · \(adeUsageCost(billing.totals.planValueUsd)) plan value"
  }

  private var breakdown: MobileAdeUsageCostBreakdown? {
    store.breakdown(by: breakdownView.rawValue, range: rangeRaw, laneId: breakdownLane?.id, on: syncService)
  }

  private var topSessions: MobileAdeTurnUsageLedgerSummary? {
    store.topSessions(range: rangeRaw, provider: activeTopSessionsProvider, on: syncService)
  }

  var body: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 14) {
        rangeControl
        if loadingStats {
          usageSkeleton
        } else if hasStats {
          costBand
          chartBand
        } else if let error = store.statsErrorMessage {
          ADESettingsNotice(message: error, tone: .warn)
        } else {
          ADESettingsNotice(message: "Connect a computer to see usage for this range.", tone: .neutral)
        }
        limitsBand
        spendCapsBand
        if hasStats || loadingStats { metricStrip }
        if hasStats || loadingStats || ledgerAvailable { breakdownBand }
        if syncService.canReadTurnUsageSummary {
          topSessionsBand
        }
        if let error = (hasStats ? store.statsErrorMessage : nil) ?? store.errorMessage {
          ADESettingsNotice(message: error, tone: .warn)
        }
      }
      .frame(maxWidth: ADESettingsPageLayout.readingWidth, alignment: .leading)
      .frame(maxWidth: .infinity)
      .padding(.horizontal, 16)
      .padding(.bottom, 36)
    }
    .scrollIndicators(.hidden)
    .adeAtmosphericBackground(.subtle)
    .adeSettingsPageTitle(SettingsRoute.usage.title)
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        Button {
          Task { await refresh() }
        } label: {
          if store.refreshing || store.statsLoading {
            ProgressView().controlSize(.small)
          } else {
            Image(systemName: "arrow.clockwise")
          }
        }
        .disabled(store.refreshing || store.statsLoading)
        .accessibilityLabel("Refresh usage")
      }
    }
    .task(id: "\(rangeRaw):\(linkKey)") {
      guard linkIsSettled else { return }
      let range = rangeRaw
      await store.loadStats(range: range, using: syncService)
      if !Task.isCancelled { finishedStatsRange = range }
    }
    .task(id: linkKey) {
      guard linkIsSettled else { return }
      await store.load(using: syncService)
    }
    .task(id: "\(modelKey):\(linkKey)") {
      // Hides with the ledger; a ledger view left selected would spin with no
      // way back to Models.
      guard ledgerAvailable else {
        breakdownView = .models
        breakdownLane = nil
        return
      }
      guard hasStats, linkIsSettled else { return }
      let range = rangeRaw
      do {
        _ = try await store.loadBreakdown(by: "account", range: range, using: syncService)
        billingFailedRange = nil
      } catch {
        if Task.isCancelled || error is CancellationError { return }
        billingFailedRange = range
      }
    }
    .task(id: "\(modelKey):\(breakdownView):\(breakdownLane?.id ?? "")") {
      breakdownFailed = false
      guard breakdownView != .models else { return }
      do {
        let read = try await store.loadBreakdown(by: breakdownView.rawValue, range: rangeRaw, laneId: breakdownLane?.id, using: syncService)
        breakdownFailed = !read
      } catch {
        if Task.isCancelled || error is CancellationError { return }
        breakdownFailed = true
      }
    }
    .task(id: "\(linkKey):\(syncService.canReadTurnUsageSummary):\(rangeRaw):\(activeTopSessionsProvider):\(topSessionsReloadTick)") {
      guard linkIsSettled else { return }
      topSessionsFailed = false
      guard syncService.canReadTurnUsageSummary else { return }
      let window = turnUsageWindow(for: rangeRaw)
      do {
        try await store.loadTopSessions(
          range: rangeRaw,
          provider: activeTopSessionsProvider,
          days: window.days,
          sinceMs: window.sinceMs,
          using: syncService
        )
      } catch {
        if Task.isCancelled || error is CancellationError { return }
        settingsUsageLog.error("Failed to fetch top sessions usage summary: \(error.localizedDescription, privacy: .public)")
        topSessionsFailed = true
      }
    }
    .refreshable { await refresh() }
    .sheet(isPresented: $estimationSheetPresented) {
      SettingsUsageEstimationSheet(providers: model.providers, ratesNote: model.ratesNote)
        .presentationDetents([.medium, .large])
    }
  }

  private func refresh() async {
    await store.load(using: syncService, refresh: true)
    await store.loadStats(range: rangeRaw, using: syncService, force: true)
    topSessionsReloadTick += 1
  }

  private var topSessionProviderOptions: [(value: String, title: String)] {
    let used = model.providers
      .filter { $0.totalTokens > 0 }
      .sorted { $0.totalTokens > $1.totalTokens }
      .prefix(3)
      .map { (value: $0.id, title: $0.label) }
    return [(value: "all", title: "All")] + used
  }

  private var activeTopSessionsProvider: String {
    topSessionProviderOptions.contains { $0.value == topSessionsProvider } ? topSessionsProvider : "all"
  }

  private func turnUsageWindow(for preset: String) -> (days: Int?, sinceMs: Int?) {
    if preset == "today" {
      let startOfDay = Calendar.current.startOfDay(for: Date())
      return (nil, Int(startOfDay.timeIntervalSince1970 * 1000))
    }
    if preset == "7d" { return (7, nil) }
    if preset == "30d" { return (30, nil) }
    return (90, nil)
  }

  // MARK: Range

  private var rangeControl: some View {
    ADEKitSegmented(selection: $rangeRaw, options: Self.ranges.map { (value: $0.id, title: $0.title) })
      .accessibilityLabel("Usage range")
  }

  // MARK: Cost

  @ViewBuilder
  private var usageSkeleton: some View {
    ADEKitCard(title: "Cost", symbol: "dollarsign.circle") {
      VStack(alignment: .leading, spacing: 14) {
        ADESkeletonView(width: 120, height: 10)
        ADESkeletonView(width: 144, height: 32)
        ADESkeletonView(height: 6)
        ForEach(0..<3, id: \.self) { _ in
          HStack(spacing: 9) {
            ADESkeletonView(width: 16, height: 16, cornerRadius: 4)
            ADESkeletonView(height: 12).frame(maxWidth: 96)
            Spacer()
            ADESkeletonView(width: 64, height: 12)
          }
        }
      }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Loading costs…")
    ADEKitCard(title: "Daily usage", symbol: "chart.bar") {
      ADESkeletonView(height: 120)
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Loading daily usage…")
  }

  private var costBand: some View {
    ADEKitCard(title: "Cost", symbol: "dollarsign.circle", action: {
      Button("How it's worked out") { estimationSheetPresented = true }
        .buttonStyle(.plain)
        .accessibilityLabel("How this figure was worked out")
    }) {
      VStack(alignment: .leading, spacing: 14) {
        ADEKitStat(
          label: "At full API rates",
          value: adeUsageCost(model.totalCostUsd),
          detail: billingLine,
          size: 30
        )

        if !model.providers.isEmpty {
          SettingsUsageTrack(segments: model.providers.map { ($0.share, $0.color) }, gap: 1.5, minimum: 2)
          VStack(spacing: 0) {
            ForEach(model.providers.prefix(5)) { provider in
              HStack(spacing: 9) {
                if let assetName = provider.assetName {
                  ADEProviderMark(assetName: assetName, size: 15)
                } else {
                  ADEKitDot(color: provider.color, size: 8)
                    .frame(width: 15)
                }
                Text(provider.label)
                  .font(.system(size: 14))
                  .foregroundStyle(ADEColor.textPrimary)
                  .lineLimit(1)
                Spacer(minLength: 8)
                Text("\(Int((provider.share * 100).rounded()))%")
                  .font(.adeMono(11.5))
                  .foregroundStyle(ADEColor.textMuted)
                  .frame(width: 40, alignment: .trailing)
                Text(adeUsageCost(provider.costUsd))
                  .font(.adeMono(13, weight: .medium))
                  .foregroundStyle(ADEColor.textPrimary)
                  .frame(width: 80, alignment: .trailing)
              }
              .frame(minHeight: 30)
              .accessibilityElement(children: .combine)
            }
          }
        }

        if let split = model.costSplit, split.total > 0 {
          SettingsUsageCostSplitBars(split: split)
        }
      }
    }
  }

  // MARK: Chart

  private var chartBand: some View {
    ADEKitCard(
      title: model.chart.metric == .cost ? "Daily cost" : "Daily tokens",
      symbol: "chart.bar",
      count: model.chart.isCombinedFallback && model.chart.hasData ? "combined" : nil
    ) {
      SettingsUsageDailyChart(model: model.chart)
    }
  }

  // MARK: Live limits

  private var limitsBand: some View {
    ADEKitCard(
      title: "Limits",
      symbol: "gauge.with.dots.needle.33percent",
      count: store.snapshot.map { "checked \(adeUsageRelativeTime($0.lastPolledAt))" }
    ) {
      if let snapshot = store.snapshot {
        VStack(alignment: .leading, spacing: 22) {
          ForEach(adeUsageQuotaProviders(snapshot), id: \.self) { provider in
            ADEUsageLimitsProviderSection(
              provider: provider,
              windows: snapshot.windows.filter { $0.provider == provider },
              accounts: pooledAccounts(snapshot),
              status: snapshot.providerStatus?[provider],
              spendControlReached: provider == "codex" && snapshot.spendControlReached == true,
              resetCredits: resetCreditAccounts(in: snapshot, provider: provider),
              messages: snapshot.providerMessages ?? [],
              density: .regular
            )
          }
        }
      } else {
        Text(syncService.presentedLink.showsLive
          ? "Waiting for \(syncService.machineDisplayName) to check its limits."
          : "Connect an up-to-date \(Brand.name) computer to see live limits.")
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textMuted)
      }
    }
  }

  /// Accounts pooled by email: the same login reported by two machines is one
  /// account with two `Via` entries, not two rows of the same numbers. Hosts
  /// that predate the directory send none, and the cards fall back to one
  /// unnamed account per provider.
  private func pooledAccounts(_ snapshot: MobileUsageQuotaSnapshot) -> [ADEUsageAccountView] {
    adeUsagePoolAccounts(snapshot.accounts)
  }

  /// Claude and Codex always show (they are the two ADE drives); anything else
  /// the host reports is appended rather than dropped.
  // MARK: Spend caps

  /// The other half of what the desktop says this page is: "what you use and
  /// spend, and the most agents may spend". The cap itself follows the
  /// account, so it is reachable from here whether or not a project is open —
  /// the sidebar's Project group is not, and used to be the only way in.
  private var spendCapsBand: some View {
    // One row, flush, so the card's own surface is the row's: an
    // `ADESettingsRows` panel in here would draw a second card inside this one.
    ADEKitCard(title: "Spend caps", symbol: SettingsRoute.agents.symbol, flush: true) {
      NavigationLink {
        SettingsAgentsPage(syncService: syncService)
      } label: {
        HStack(spacing: 12) {
          ADESettingsIconTile(symbol: "dollarsign.circle", tint: .green, size: 28)
          VStack(alignment: .leading, spacing: 2) {
            Text("Monthly & daily limits")
              .font(.system(size: 15))
              .foregroundStyle(ADEColor.textPrimary)
            Text("Warn or stop agents at a daily, weekly, or window limit.")
              .font(.system(size: 12.5))
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
          .layoutPriority(1)
          Spacer(minLength: 8)
          ADESettingsChevron()
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
        .contentShape(Rectangle())
      }
      .buttonStyle(ADEKitRowButtonStyle())
      .accessibilityElement(children: .combine)
    }
  }

  // MARK: Metric strip

  private var metricStrip: some View {
    ADEKitCard(title: "Tokens", symbol: "number") {
      LazyVGrid(
        columns: [GridItem(.flexible(), alignment: .leading), GridItem(.flexible(), alignment: .leading)],
        alignment: .leading,
        spacing: 16
      ) {
        if loadingStats {
          ForEach(0..<5, id: \.self) { _ in
            VStack(alignment: .leading, spacing: 6) {
              ADESkeletonView(height: 10).frame(maxWidth: 58)
              ADESkeletonView(height: 20).frame(maxWidth: 94)
            }
          }
        } else {
          ADEKitStat(label: "Total", value: adeUsageCompact(model.totalTokens), size: 19)
          ADEKitStat(label: "Output", value: adeUsageCompact(model.outputTokens), size: 19)
          ADEKitStat(label: "Cached", value: adeUsageCompact(model.cachedTokens), size: 19)
          ADEKitStat(label: "Uncached", value: adeUsageCompact(model.uncachedTokens), size: 19)
          ADEKitStat(label: "Cached share", value: "\(Int(model.cacheSharePercent.rounded()))%", size: 19)
        }
      }
    }
  }

  // MARK: Breakdown

  private var breakdownBand: some View {
    ADEKitCard(title: "Breakdown", symbol: "list.bullet") {
      VStack(alignment: .leading, spacing: 12) {
        if ledgerAvailable {
          ADEKitSegmented(
            selection: $breakdownView,
            options: SettingsUsageBreakdownView.allCases.map { (value: $0, title: $0.title) }
          )
          .onChange(of: breakdownView) { _, _ in breakdownLane = nil }
          .accessibilityLabel("Breakdown view")
        }

        if loadingStats {
          ADELoadingStateView(title: "Loading breakdown…")
        } else if breakdownView == .models && !hasStats {
          Text("Model usage is unavailable for this range.")
            .font(ADEUsageType.detailFont())
            .foregroundStyle(ADEColor.textSecondary)
        } else if breakdownView == .models {
          modelsList
        } else {
          ledgerList
        }
      }
    }
  }

  @ViewBuilder
  private var modelsList: some View {
    if model.models.isEmpty {
      Text(model.hasAnything
        ? "This range has activity but no per-model ledger yet."
        : "Nothing here yet. Your first chat shows up within a minute.")
        .font(.system(size: 13))
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
    } else {
      let total = model.models.reduce(0) { $0 + ($1.costUsd ?? 0) }
      VStack(spacing: 0) {
        ForEach(model.models.prefix(12)) { entry in
          NavigationLink {
            SettingsUsageModelDetailScreen(syncService: syncService, provider: entry.provider, model: entry.model, preset: rangeRaw)
          } label: {
            SettingsUsageBreakdownRowView(
              label: entry.model,
              detail: "\(adeUsageCompact(entry.totalTokens ?? 0)) tokens",
              assetName: providerAssetName(entry.provider),
              cost: entry.costUsd ?? 0,
              share: total > 0 ? (entry.costUsd ?? 0) / total : 0,
              showsChevron: true
            )
          }
          .buttonStyle(ADEKitRowButtonStyle())
        }
      }
    }
  }

  @ViewBuilder
  private var ledgerList: some View {
    if let lane = breakdownLane {
      Button {
        breakdownLane = nil
        breakdownView = .lane
      } label: {
        Label("Lanes › \(lane.name)", systemImage: "chevron.left")
          .font(.system(size: 13, weight: .medium))
          .foregroundStyle(ADEColor.accent)
      }
      .buttonStyle(.plain)
    }
    Text(breakdownView == .account ? "\(Brand.name) chats on \(syncService.machineDisplayName)." : "\(Brand.name) chats in this project.")
      .font(.system(size: 12))
      .foregroundStyle(ADEColor.textMuted)
    if let breakdown, breakdown.by == breakdownView.rawValue {
      if breakdown.rows.isEmpty {
        Text("No \(Brand.name) chat turns in this range.")
          .font(ADEUsageType.detailFont())
          .foregroundStyle(ADEColor.textSecondary)
      } else {
        let total = breakdown.totals.costUsd
        VStack(spacing: 0) {
          ForEach(breakdown.rows) { row in
            let rowView = SettingsUsageBreakdownRowView(
              label: row.label,
              detail: [breakdownLane == nil ? row.detail : nil, row.billedUsd > 0 ? "billed \(adeUsageCost(row.billedUsd))" : nil]
                .compactMap { $0 }.joined(separator: " · "),
              assetName: row.provider.flatMap(providerAssetName),
              cost: row.costUsd,
              share: total > 0 ? row.costUsd / total : 0,
              showsChevron: breakdownView == .lane && row.laneId != nil
            )
            if breakdownView == .lane, let laneId = row.laneId {
              Button {
                breakdownLane = (laneId, row.label)
                breakdownView = .chat
              } label: { rowView }
              .buttonStyle(ADEKitRowButtonStyle())
            } else {
              rowView
            }
          }
          if let other = breakdown.other {
            SettingsUsageBreakdownRowView(
              label: "Other (\(other.count))",
              detail: nil,
              assetName: nil,
              cost: other.costUsd,
              share: total > 0 ? other.costUsd / total : 0,
              showsChevron: false
            )
          }
        }
      }
    } else if breakdownFailed {
      Text("Couldn't load this view.")
        .font(ADEUsageType.detailFont())
        .foregroundStyle(ADEColor.textSecondary)
    } else {
      ADELoadingStateView(title: "Loading breakdown…")
    }
  }

  // MARK: Top sessions

  private var topSessionsBand: some View {
    let options = topSessionProviderOptions
    let rows = topSessions?.available == true ? (topSessions?.rows ?? []) : []
    let elsewhere = topSessions?.machines.first { !$0.isLocal && $0.shareOfTokens >= 0.5 }
    let providerName = activeTopSessionsProvider == "all"
      ? "usage"
      : "\(providerLabel(activeTopSessionsProvider)) usage"
    return ADEKitCard(
      title: "Top sessions",
      symbol: "flame",
      hint: "Chats, scouts, subagents and automations on \(syncService.machineDisplayName)"
    ) {
      VStack(alignment: .leading, spacing: 12) {
        if options.count > 1 {
          ADEKitSegmented(
            selection: Binding(
              get: { activeTopSessionsProvider },
              set: { topSessionsProvider = $0 }
            ),
            options: options
          )
          .accessibilityLabel("Top sessions provider")
        }

        if let elsewhere {
          Text("Most \(providerName) in this range ran on \(elsewhere.machineName) (\(adeTurnUsageShare(elsewhere.shareOfTokens))). The chats below are \(syncService.machineDisplayName)'s.")
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.textMuted)
            .fixedSize(horizontal: false, vertical: true)
        }

        if topSessions == nil, topSessionsFailed {
          Text("Couldn't load top sessions.")
            .font(ADEUsageType.detailFont())
            .foregroundStyle(ADEColor.textSecondary)
        } else if topSessions == nil {
          ADELoadingStateView(title: "Loading top sessions…")
        } else if let topSessions, !topSessions.available {
          Text("This host does not keep a per-turn ledger.")
            .font(ADEUsageType.detailFont())
            .foregroundStyle(ADEColor.textSecondary)
        } else if rows.isEmpty {
          Text("No \(Brand.name) chat turns in this range.")
            .font(ADEUsageType.detailFont())
            .foregroundStyle(ADEColor.textSecondary)
        } else {
          VStack(spacing: 0) {
            ForEach(rows) { row in
              SettingsUsageTopSessionRowView(row: row)
            }
          }
          if rangeRaw == "year" || rangeRaw == "all" {
            Text("The per-turn ledger keeps the last three months.")
              .font(.system(size: 12))
              .foregroundStyle(ADEColor.textMuted)
          }
        }
      }
    }
  }
}

private func adeTurnUsageShare(_ share: Double?) -> String {
  guard let share, share.isFinite, share > 0 else { return "0%" }
  let pct = Int((share * 100).rounded())
  if pct < 1 { return "<1%" }
  return "\(min(100, pct))%"
}

private struct SettingsUsageTopSessionDetail: Identifiable {
  let label: String
  let value: String
  var warn = false
  var id: String { label }
}

struct SettingsUsageTopSessionRowView: View {
  let row: MobileAdeTurnUsageSummaryRow
  @State private var expanded: Bool

  init(row: MobileAdeTurnUsageSummaryRow, expanded: Bool = false) {
    self.row = row
    _expanded = State(initialValue: expanded)
  }

  /// Mirrors desktop `turnUsageRowDetails`: the row's story in words.
  private var details: [SettingsUsageTopSessionDetail] {
    var lines: [SettingsUsageTopSessionDetail] = []
    if let from = row.startedFrom { lines.append(.init(label: "Started from", value: from)) }
    let turns = row.turns == 1 ? "1 turn" : "\(row.turns) turns"
    if row.longContextTurns > 0 {
      lines.append(.init(
        label: "Turns",
        value: "\(turns) · \(row.longContextTurns) ran with a context past the long-context tier, where input costs about twice as much",
        warn: row.isLongContextHeavy
      ))
    } else {
      lines.append(.init(label: "Turns", value: turns))
    }
    lines.append(.init(label: "Tokens", value: "\(adeUsageCompact(row.freshTokens)) new · \(adeUsageCompact(row.cacheReadTokens)) read from cache"))
    if row.helperCalls > 0 {
      let cost = row.helperUsd.map { " · \(adeUsageCost($0))" } ?? ""
      lines.append(.init(label: "Helper calls", value: "\(row.helperCalls) in the background (titles, suggestions, summaries)\(cost)"))
    }
    if let model = row.model, !model.isEmpty { lines.append(.init(label: "Model", value: model)) }
    return lines
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Button {
        withAnimation(.easeOut(duration: 0.15)) { expanded.toggle() }
      } label: {
        HStack(alignment: .center, spacing: 10) {
          if let assetName = providerAssetName(row.provider) {
            ADEProviderMark(assetName: assetName, size: 15)
          }
          VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 5) {
              Text(row.displayTitle)
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(ADEColor.textPrimary)
                .lineLimit(1)
              if row.isLongContextHeavy {
                Circle()
                  .fill(Color.orange.opacity(0.8))
                  .frame(width: 6, height: 6)
                  .accessibilityLabel("Ran past the long-context tier")
              }
            }
            Text(row.kindLine)
              .font(.system(size: 12))
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
          }
          Spacer(minLength: 8)
          Text(adeTurnUsageShare(row.shareOfUsd ?? row.shareOfTokens))
            .font(.adeMono(11.5))
            .foregroundStyle(ADEColor.textMuted)
          Text(row.pricedTurns > 0 ? adeUsageCost(row.apiEquivalentUsd) : "—")
            .font(.adeMono(13, weight: .medium))
            .foregroundStyle(ADEColor.textPrimary)
          Image(systemName: "chevron.right")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
            .rotationEffect(.degrees(expanded ? 90 : 0))
        }
        .frame(minHeight: 48)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityElement(children: .combine)
      .accessibilityHint(expanded ? "Hides the details" : "Shows the details")

      if expanded {
        VStack(alignment: .leading, spacing: 6) {
          ForEach(details) { detail in
            HStack(alignment: .firstTextBaseline, spacing: 10) {
              Text(detail.label)
                .font(.system(size: 12))
                .foregroundStyle(ADEColor.textMuted)
                .frame(width: 92, alignment: .leading)
              Text(detail.value)
                .font(.system(size: 12))
                .foregroundStyle(detail.warn ? Color.orange : ADEColor.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
          if let url = row.linkURL {
            HStack(spacing: 8) {
              Button {
                DeepLinkRouter.shared.handle(url)
              } label: {
                Label("Open", systemImage: "arrow.up.forward.app")
                  .font(.system(size: 12, weight: .medium))
              }
              .buttonStyle(.bordered)
              Button {
                UIPasteboard.general.string = url.absoluteString
              } label: {
                Label("Copy link", systemImage: "link")
                  .font(.system(size: 12, weight: .medium))
              }
              .buttonStyle(.bordered)
            }
            .padding(.top, 2)
          }
        }
        .padding(.leading, 25)
        .padding(.bottom, 4)
      }
    }
  }
}

// MARK: - Estimation footnote

/// What the `*` on the hero means, provider by provider: which ledgers were
/// counted and which were estimated from character counts.
struct SettingsUsageEstimationSheet: View {
  let providers: [SettingsUsageProviderRow]
  /// Which rate card priced these tokens. Nil on hosts that do not report one.
  var ratesNote: String?

  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          Text("This is what the range would have cost at full API rates. Subscription plans bill separately, so it is a yardstick, not a bill.")
            .font(ADEUsageType.bodyFont())
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)

          if let ratesNote {
            Text(ratesNote)
              .font(ADEUsageType.detailFont())
              .foregroundStyle(ADEColor.textMuted)
              .fixedSize(horizontal: false, vertical: true)
          }

          if providers.isEmpty {
            Text("No provider ledgers in this range yet.")
              .font(ADEUsageType.detailFont())
              .foregroundStyle(ADEColor.textMuted)
              .padding(.top, 8)
          } else {
            ForEach(providers) { provider in
              VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                  if let assetName = provider.assetName {
                    ADEProviderMark(assetName: assetName, size: 16)
                  }
                  Text(provider.label)
                    .font(ADEUsageType.bodyFont(.semibold))
                    .foregroundStyle(ADEColor.textPrimary)
                  Spacer(minLength: 8)
                  ADEKitTag(text: provider.estimation.shortLabel, tone: provider.estimation.isEstimated ? .warn : .ok)
                }
                Text(provider.estimation.explanation)
                  .font(ADEUsageType.detailFont())
                  .foregroundStyle(ADEColor.textMuted)
                  .fixedSize(horizontal: false, vertical: true)
              }
              .padding(.vertical, 8)
              .accessibilityElement(children: .combine)
            }
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(20)
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle("How this is worked out")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button("Done") { dismiss() }
        }
      }
    }
  }
}

// MARK: - Cost split and breakdown pieces

/// The type and speed bars under the hero, the same split the desktop draws.
/// Colours are the validated data-viz categorical order (blue, orange, aqua,
/// yellow; orange/violet for the speed premiums) with grey for the remainder,
/// and every segment is named with its dollars in the legend, so identity never
/// rests on colour alone.
struct SettingsUsageCostSplitBars: View {
  let split: MobileAdeUsageCostSplit
  @Environment(\.colorScheme) private var colorScheme

  private func color(_ light: UInt32, _ dark: UInt32) -> Color {
    let hex = colorScheme == .dark ? dark : light
    return Color(red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255, blue: Double(hex & 0xFF) / 255)
  }

  var body: some View {
    let neutral = color(0xA3A19C, 0x5F5C6B)
    VStack(alignment: .leading, spacing: 12) {
      SettingsUsageSplitBar(title: "By type", segments: [
        ("Input", split.input, color(0x2A78D6, 0x3987E5)),
        ("Cache read", split.cacheRead, color(0xEB6834, 0xD95926)),
        ("Cache write", split.cacheWrite, color(0x1BAF7A, 0x199E70)),
        ("Output", split.output, color(0xEDA100, 0xC98500)),
        ("Other", split.other, neutral),
      ])
      if split.premium > 0 {
        SettingsUsageSplitBar(title: "By speed", segments: [
          ("Standard rate", max(0, split.total - split.premium), neutral),
          ("Fast premium", split.fastPremium, color(0xEB6834, 0xD95926)),
          ("Ultrafast premium", split.ultrafastPremium, color(0x4A3AA7, 0x9085E9)),
        ])
      } else {
        Text("All at standard speed rates")
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textMuted)
      }
    }
  }
}

struct SettingsUsageSplitBar: View {
  let title: String
  let segments: [(String, Double, Color)]

  var body: some View {
    let visible = segments.filter { $0.1 > 0 }
    let total = visible.reduce(0) { $0 + $1.1 }
    VStack(alignment: .leading, spacing: 7) {
      ADEEyebrow(title)
      SettingsUsageTrack(segments: visible.map { (total > 0 ? $0.1 / total : 0, $0.2) }, gap: 2, minimum: 3)
      FlowLegend(items: visible.map { (label: $0.0, value: adeUsageCost($0.1), color: $0.2) })
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(title): " + visible.map { "\($0.0) \(adeUsageCost($0.1))" }.joined(separator: ", "))
  }
}

/// Budget for gaps and tiny shares before drawing, so the last provider
/// stays inside the card even when the first accounts for nearly everything.
private struct SettingsUsageTrack: View {
  let segments: [(share: Double, color: Color)]
  let gap: CGFloat
  let minimum: CGFloat

  var body: some View {
    GeometryReader { proxy in
      let available = max(0, proxy.size.width - gap * CGFloat(max(0, segments.count - 1)))
      let widths = segments.map { max(minimum, available * $0.share) }
      let scale = available / max(1, widths.reduce(0, +))
      HStack(spacing: gap) {
        ForEach(segments.indices, id: \.self) { index in
          Rectangle()
            .fill(segments[index].color)
            .frame(width: widths[index] * scale)
        }
      }
      .clipShape(Capsule())
    }
    .frame(height: 6)
    .accessibilityHidden(true)
  }
}

/// Legend items that wrap onto as many lines as they need.
private struct FlowLegend: View {
  let items: [(label: String, value: String, color: Color)]

  var body: some View {
    let columns = [GridItem(.adaptive(minimum: 130), spacing: 8, alignment: .leading)]
    LazyVGrid(columns: columns, alignment: .leading, spacing: 4) {
      ForEach(Array(items.enumerated()), id: \.offset) { _, item in
        ADEKitLegendItem(color: item.color, label: item.label, value: item.value)
      }
    }
  }
}

struct SettingsUsageBreakdownRowView: View {
  let label: String
  let detail: String?
  let assetName: String?
  let cost: Double
  let share: Double
  let showsChevron: Bool

  var body: some View {
    HStack(alignment: .center, spacing: 10) {
      if let assetName {
        ADEProviderMark(assetName: assetName, size: 15)
      }
      VStack(alignment: .leading, spacing: 2) {
        Text(label)
          .font(.system(size: 14, weight: .medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        if let detail, !detail.isEmpty {
          Text(detail)
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
        }
      }
      Spacer(minLength: 8)
      Text("\(Int((share * 100).rounded()))%")
        .font(.adeMono(11.5))
        .foregroundStyle(ADEColor.textMuted)
      Text(adeUsageCost(cost))
        .font(.adeMono(13, weight: .medium))
        .foregroundStyle(ADEColor.textPrimary)
        .frame(width: 76, alignment: .trailing)
      if showsChevron {
        ADESettingsChevron()
      }
    }
    .frame(minHeight: 44)
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
  }
}

// MARK: - Model detail

/// One model's cost, cache hit rate, daily trend, split and price — the pushed
/// counterpart of the desktop's model dialog. "Set price" and "Map to" show
/// only when the host can save them.
struct SettingsUsageModelDetailScreen: View {
  let syncService: SyncService
  let provider: String
  let model: String
  let preset: String

  @State private var detail: MobileAdeUsageModelDetail?
  @State private var failed = false
  @State private var inputPrice = ""
  @State private var outputPrice = ""
  @State private var mapTo = ""
  @State private var saving = false
  @State private var message: String?

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        if let detail {
          LazyVGrid(
            columns: [GridItem(.flexible(), alignment: .leading), GridItem(.flexible(), alignment: .leading)],
            alignment: .leading,
            spacing: 16
          ) {
            ADEKitStat(label: "Cost", value: adeUsageCost(detail.costUsd), size: 19)
            ADEKitStat(label: "Tokens", value: adeUsageCompact(detail.totalTokens), size: 19)
            ADEKitStat(label: "Per 1M", value: detail.costPerMillionUsd.map(adeUsageCost) ?? "—", size: 19)
            ADEKitStat(label: "Cache hit", value: detail.cacheHitRate.map { "\(Int(($0 * 100).rounded()))%" } ?? "—", size: 19)
          }
          .adeKitCard()
          ADEKitCard(title: "Daily cost", symbol: "chart.bar") {
            trend(detail.daily)
          }
          if let split = detail.costSplit, split.total > 0 {
            ADEKitCard(title: "Split", symbol: "square.split.2x1") {
              SettingsUsageCostSplitBars(split: split)
            }
          }
          ADEKitCard(title: "Price", symbol: "tag") {
            priceSection(detail)
          }
        } else if failed {
          Text("Model detail is not available from \(syncService.machineDisplayName) yet. Update \(Brand.name) there and reconnect.")
            .font(ADEUsageType.detailFont())
            .foregroundStyle(ADEColor.textSecondary)
        } else {
          ADELoadingStateView(title: "Loading model usage…")
            .containerRelativeFrame(.vertical) { height, _ in max(0, height - 32) }
        }
        if let message {
          Text(message)
            .font(ADEUsageType.microFont())
            .foregroundStyle(ADEColor.textMuted)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .frame(maxWidth: ADESettingsPageLayout.readingWidth, alignment: .leading)
      .frame(maxWidth: .infinity)
      .padding(16)
    }
    .scrollIndicators(.hidden)
    .adeAtmosphericBackground(.subtle)
    .navigationTitle(model)
    .navigationBarTitleDisplayMode(.inline)
    .settingsPageClose()
    .task { await load() }
  }

  private func load() async {
    do {
      guard let result = try await syncService.fetchUsageModelDetail(provider: provider, model: model, preset: preset) else {
        failed = true
        return
      }
      detail = result
      mapTo = result.mapTo ?? ""
      if result.price.unpriced != true {
        inputPrice = String(result.price.input)
        outputPrice = String(result.price.output)
      }
    } catch {
      failed = true
    }
  }

  private func trend(_ days: [MobileAdeUsageModelDetailDay]) -> some View {
    let peak = days.map(\.costUsd).max() ?? 0
    return VStack(alignment: .leading, spacing: 6) {
      Text("Peak \(adeUsageCost(peak))")
        .font(.adeMono(11))
        .foregroundStyle(ADEColor.textMuted)
      HStack(alignment: .bottom, spacing: 2) {
        ForEach(days) { day in
          RoundedRectangle(cornerRadius: 1.5)
            .fill(ADEColor.providerBrand(for: provider))
            .frame(height: max(2, peak > 0 ? 56 * day.costUsd / peak : 2))
            .frame(maxWidth: 14)
        }
      }
      .frame(height: 56, alignment: .bottom)
      .accessibilityLabel("Daily cost over \(days.count) days")
    }
  }

  @ViewBuilder
  private func priceSection(_ detail: MobileAdeUsageModelDetail) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(detail.price.unpriced == true
        ? "No public price, so this model counts as $0."
        : "$\(detail.price.input.formatted()) in · $\(detail.price.output.formatted()) out per 1M · \(detail.price.source == "custom" ? "your price" : detail.price.source == "list" ? "models.dev" : "built-in estimate")")
        .font(ADEUsageType.detailFont())
        .foregroundStyle(ADEColor.textSecondary)
      if syncService.canSetUsageModelPrices {
        HStack {
          TextField("Input $/1M", text: $inputPrice).keyboardType(.decimalPad)
          TextField("Output $/1M", text: $outputPrice).keyboardType(.decimalPad)
          Button("Save") { Task { await savePrice() } }
            .disabled(saving || Double(inputPrice) == nil || Double(outputPrice) == nil)
        }
        .textFieldStyle(.roundedBorder)
        if detail.price.source == "custom" {
          Button("Back to automatic") { Task { await save(clearPrice: true, done: "Back to automatic pricing.") } }
            .disabled(saving)
        }
        ADEEyebrow("Map to")
          .padding(.top, 6)
        Text("Count this model as another one, at that model's price.")
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textMuted)
          .fixedSize(horizontal: false, vertical: true)
        HStack {
          TextField("Model id", text: $mapTo)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .textFieldStyle(.roundedBorder)
          Button(mapTo.isEmpty && detail.mapTo != nil ? "Remove" : "Map") {
            Task { await save(mapTo: mapTo.trimmingCharacters(in: .whitespaces), done: mapTo.isEmpty ? "Mapping removed." : "Now counted as \(mapTo).") }
          }
          .disabled(saving || mapTo.trimmingCharacters(in: .whitespaces) == (detail.mapTo ?? ""))
        }
        if let mappedFrom = detail.mappedFrom, !mappedFrom.isEmpty {
          Text("Also counted here:")
            .font(ADEUsageType.microFont())
            .foregroundStyle(ADEColor.textMuted)
          ForEach(mappedFrom, id: \.self) { source in
            HStack {
              Text(source)
                .font(ADEUsageType.microFont().monospaced())
                .foregroundStyle(ADEColor.textPrimary)
              Spacer()
              Button("Unmap") {
                Task { await save(mapTo: "", target: source, done: "\(source) is counted on its own again.") }
              }
              .disabled(saving)
            }
          }
        }
      }
    }
  }

  private func savePrice() async {
    guard let input = Double(inputPrice), let output = Double(outputPrice) else { return }
    await save(price: MobileAdeUsageModelPrice(input: input, output: output, cacheRead: nil, cacheWrite: nil, source: nil, unpriced: nil), done: "Price saved.")
  }

  /// Applies to every raw id behind this model, or to `target` (a model mapped onto this one).
  private func save(price: MobileAdeUsageModelPrice? = nil, clearPrice: Bool = false, mapTo: String? = nil, target: String? = nil, done: String) async {
    saving = true
    defer { saving = false }
    let ids = target.map { [$0] } ?? detail?.modelIds ?? []
    do {
      try await syncService.setUsageModelPrice(model: ids.first ?? model, otherModelIds: Array(ids.dropFirst()), price: price, clearPrice: clearPrice, mapTo: mapTo)
      message = "\(done) The machine re-prices its history in the background."
      await load()
    } catch {
      message = error.localizedDescription
    }
  }
}

#if DEBUG
/// `-adePreviewScreen settings-usage-top-sessions`: the Top sessions card with
/// a scout (opened), a subagent from another project and an automation, from
/// fixtures, so the rows can be checked on a bare simulator.
struct SettingsUsageTopSessionsPreviewHost: View {
  private static let fixtureJSON = """
  [
    {"provider":"codex","model":"openai/gpt-5.4","turns":28,"inputTokens":1600000,"outputTokens":42000,
     "cacheReadTokens":16800000,"apiEquivalentUsd":18.42,"pricedTurns":28,"sessionId":"s-cto","sessionTitle":"ADE CTO",
     "identityKey":"cto","longContextTurns":19,"shareOfUsd":0.58,"projectName":"ADE","projectKind":"scouts",
     "botId":"cto","role":"scout","helperCalls":6,"helperUsd":0.41,"link":"daex://bot/cto"},
    {"provider":"claude","model":"anthropic/claude-opus-5-5","turns":14,"inputTokens":610000,"outputTokens":18000,
     "cacheReadTokens":5200000,"apiEquivalentUsd":8.15,"pricedTurns":14,"sessionId":"s-sub","sessionTitle":"Fix weekly quota brake",
     "isSubagent":true,"shareOfUsd":0.25,"projectName":"acme-web","projectKind":"project","role":"subagent",
     "rootSessionId":"s-root","rootSessionTitle":"Usage limits follow-up","link":"daex://session/s-sub"},
    {"provider":"claude","model":"anthropic/claude-sonnet-5-5","turns":9,"inputTokens":240000,"outputTokens":9000,
     "cacheReadTokens":2100000,"apiEquivalentUsd":5.44,"pricedTurns":9,"sessionId":"s-auto","sessionTitle":"PR review watcher",
     "surface":"automation","shareOfUsd":0.17,"projectName":"ADE","projectKind":"project","role":"automation",
     "link":"daex://session/s-auto"}
  ]
  """

  private var rows: [MobileAdeTurnUsageSummaryRow] {
    (try? JSONDecoder().decode([MobileAdeTurnUsageSummaryRow].self, from: Data(Self.fixtureJSON.utf8))) ?? []
  }

  var body: some View {
    ScrollView {
      ADEKitCard(
        title: "Top sessions",
        symbol: "flame",
        hint: "Chats, scouts, subagents and automations on Mac Studio"
      ) {
        VStack(spacing: 0) {
          ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
            SettingsUsageTopSessionRowView(row: row, expanded: index == 0)
          }
        }
      }
      .padding(16)
    }
    .background(ADEColor.pageBackground.ignoresSafeArea())
  }
}
#endif
