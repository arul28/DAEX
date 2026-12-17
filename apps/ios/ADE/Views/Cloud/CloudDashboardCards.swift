import SwiftUI
import UIKit

// The ADE Cloud page's cards (`CloudDashboardScreen`), top to bottom: the
// hero with the ads switch and the notices, lanes and computers, sizes and
// prices, plans, invite friends, sign-ins and what agents may do. A wide page
// puts the money (credits, plans, invites) left and the computers right. The
// plans card is `CloudPlansCard.swift`, the sign-ins card
// `CloudSignInsCard.swift`; the words they share are `CloudPhoneFormat.swift`.

// MARK: - The page

struct CloudDashboardScreen: View {
  @ObservedObject var store: CloudPaneStore
  /// Close, for the sheet; nil inside Settings, whose stack has its own.
  var onClose: (() -> Void)?
  /// True on a phone: a row pushes the computer. False in the book layout: a row selects it.
  var pushes: Bool
  /// "You're on Plus", once per account, plan and period (`CloudPlanSeenStore`).
  @State private var moment: CloudPlanMoment?
  /// The account server's own read wins for a tester's provider pick: a save lands there first.
  @ObservedObject private var accountStore = AccountCloudStore.shared

  @State private var wide = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  /// The credits, with what happens at zero, and the ads switch that changes every price.
  @ViewBuilder private var creditsRegion: some View {
    CloudHero(store: store, celebrating: moment != nil)
    if let moment {
      CloudPlanMomentCard(moment: moment) { self.moment = nil }
    }
    // Pricing v3: the one ads switch, under the credits, because it changes every price below it.
    CloudAdsCard()
    CloudNotices(store: store, onClose: onClose)
  }

  /// The computers, then the sizes and their prices.
  @ViewBuilder private var computersRegion: some View {
    // A move of a computer to the other kind, while it runs (and its reason once it failed).
    ForEach(store.shownMoves) { move in
      CloudMoveCard(store: store, move: move)
    }
    CloudLanesCard(store: store, pushes: pushes)
    CloudSavedLaneWorkCard(store: store)
    if let account = store.account, account.catalog != nil {
      CloudSizesCard(account: account, tiers: store.tiers)
    }
  }

  @ViewBuilder private var plansRegion: some View {
    if let account = store.account, account.catalog != nil {
      CloudPlansCard(account: account, tiers: store.tiers, newPlanId: moment?.planId)
    }
  }

  /// The rest that is about the account: today's sponsored switch, DAEX Free Models and invites.
  @ViewBuilder private var moneyRest: some View {
    // Today's sponsored switch, only while Pricing v3 doesn't reach the account (`CloudAdsCard` replaces it).
    if cloudPricing() == nil {
      CloudSponsoredCard(pageAccount: store.account)
    }
    // DAEX Free Models keeps its own switch and words.
    CloudFreeModelsCard(pageAccount: store.account)
    if let referral = store.account?.referral {
      CloudInviteCard(referral: referral, syncService: store.syncService, words: CloudBalanceWords(store.account))
    }
  }

  /// The rest that is about the computers: sign-ins, what agents may do, the testers' iPhone pick.
  @ViewBuilder private var machinesRest: some View {
    if store.isDirect {
      // No computer answers for the account: show GitHub and the account's ADE Cloud provider sign-ins directly.
      ADEKitCard(title: "Sign-ins on \(Brand.cloudName)", symbol: "key", flush: true) {
        CloudGitHubSignInRow(syncService: store.syncService, status: nil)
      }
      .id("cloud-sign-ins")
      SettingsCloudAccountProviders(syncService: store.syncService)
    } else {
      CloudSignInsCard(store: store)
    }
    CloudAgentsCard(store: store)
    // Testers only: the iPhone provider pick is a setting, so it sits with the rest at the end.
    if let account = accountStore.account ?? store.account, CloudPhoneProviderPicker.shows(account) {
      CloudPhoneProviderPicker(account: account, syncService: store.syncService, onSaved: { await store.reload() })
        .adeKitCard()
    }
  }

  var body: some View {
    ScrollViewReader { proxy in
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          switch store.phase {
          case .loading where store.machines.isEmpty && store.account == nil:
            // Nothing known yet: the page's own shape, so nothing jumps when it fills.
            CloudPageSkeleton(wide: wide)
          case .failed(let message):
            ADESettingsNotice(message: "Couldn't read \(Brand.cloudName). \(message)", actionTitle: "Try again", action: {
              Task { await store.reload() }
            })
          default:
            if wide {
              // A wide page (the open inner display): money on the left, the
              // computers on the right, in one scroll, so no line runs the
              // display's width and nothing important sits under the fold.
              HStack(alignment: .top, spacing: 16) {
                VStack(alignment: .leading, spacing: 16) {
                  creditsRegion
                  plansRegion
                  moneyRest
                }
                VStack(alignment: .leading, spacing: 16) {
                  computersRegion
                  machinesRest
                }
              }
            } else {
              creditsRegion
              computersRegion
              plansRegion
              moneyRest
              machinesRest
            }
          }
        }
        .frame(maxWidth: ADESettingsPageLayout.readingWidth, alignment: .leading)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 36)
      }
      .onAppear { scrollIfRequested(proxy) }
      .onChange(of: store.syncService.settingsRequestedAnchor) { _, _ in scrollIfRequested(proxy) }
      .onChange(of: store.phase) { _, _ in scrollIfRequested(proxy) }
    }
    .onGeometryChange(for: Bool.self) { $0.size.width >= ADESettingsPageLayout.readingWidth } action: { wide = $0 }
    .adeAtmosphericBackground(onClose == nil ? .subtle : .sheet, accent: CloudBrandColor.mark)
    .refreshable { await store.refresh() }
    .onAppear { observePlan(store.account) }
    .onChange(of: store.account) { _, account in observePlan(account) }
    .navigationTitle(Brand.cloudName)
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      if let onClose {
        // As every Settings page's close: the trailing side, which the Duo's edge bar carries.
        ToolbarItem(placement: .topBarTrailing) {
          Button(role: .close) { onClose() }
            .accessibilityLabel("Close \(Brand.cloudName)")
        }
      }
    }
  }

  private func scrollIfRequested(_ proxy: ScrollViewProxy) {
    guard let target = store.syncService.settingsRequestedAnchor, target == "cloud-sign-ins" else { return }
    // Keep the scroll request until the sign-ins card actually renders (not while
    // loading empty or showing an error banner before a retry succeeds).
    if case .loading = store.phase, store.machines.isEmpty, store.account == nil { return }
    if case .failed = store.phase { return }
    DispatchQueue.main.async {
      if reduceMotion {
        proxy.scrollTo(target, anchor: .top)
      } else {
        withAnimation(.easeInOut(duration: 0.25)) {
          proxy.scrollTo(target, anchor: .top)
        }
      }
      if store.syncService.settingsRequestedAnchor == target {
        store.syncService.settingsRequestedAnchor = nil
      }
    }
  }

  private func observePlan(_ account: CloudPhoneAccount?) {
    guard let account else {
      moment = nil
      return
    }
    // Another account, plan or period: the banner was about something else.
    if let shown = moment, shown.accountKey != CloudPlanSeenStore.accountKey(account).key || shown.key != CloudPlanSeenStore.momentKey(account) {
      moment = nil
    }
    if let landed = CloudPlanSeenStore.observe(account) {
      moment = landed
      ProductAnalytics.shared.captureFeature(.cloudPlan, outcome: .completed)
    }
  }
}

/// "You're on Plus": the plan, its hours and disk, the renewal date, and the
/// free hours it replaced. Facts only (App Store 3.1.1): no price.
struct CloudPlanMomentCard: View {
  let moment: CloudPlanMoment
  let onDismiss: () -> Void

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
    HStack(alignment: .top, spacing: 12) {
      CloudLogo(size: 18, glow: true)
        .frame(width: 34, height: 34)
        .background(CloudBrandColor.violet.opacity(0.14), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      VStack(alignment: .leading, spacing: 4) {
        Text(moment.title)
          .font(.system(size: 14.5, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Text(moment.detail)
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 0)
      Button(action: onDismiss) {
        Image(systemName: "xmark")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)
          .frame(width: 28, height: 28)
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Dismiss")
    }
    .padding(12)
    .background(
      LinearGradient(colors: [CloudBrandColor.violet.opacity(0.12), CloudBrandColor.lamp.opacity(0.08)], startPoint: .leading, endPoint: .trailing),
      in: shape
    )
    .overlay(shape.strokeBorder(CloudBrandColor.lamp.opacity(0.45), lineWidth: 0.75))
    .accessibilityElement(children: .combine)
  }
}

// MARK: Hero

/// The top block, on ADE Cloud's dusk sky (in both themes): the logo, the
/// plan in gold, when it renews, the balance left, and the computers. The
/// numbers are said once on the page; nothing below repeats them. Plain
/// labels and lines only: every line wraps, so nothing is cut off at a
/// narrow width or a large text size.
struct CloudHero: View {
  @ObservedObject var store: CloudPaneStore
  /// A plan that just landed ("You're on Plus"): highlight its name.
  var celebrating = false
  /// The hero is the whole page: no payment notice below it, so it says a
  /// failed payment itself.
  var showsBillingNotice = false
  /// The hero is the whole page: the lanes card is absent, so the hero owns
  /// the computer capacity meter.
  var showsCapacityMeter = false
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  /// The phone's own account read carries `pricing` (the ad price) for this phone's country.
  @ObservedObject private var accountStore = AccountCloudStore.shared

  @ObservedObject private var github = GitHubAccountConnection.shared
  /// A paired phone with no DAEX sign-in: Connect GitHub signs in to DAEX first (GitHub joins the account).
  @State private var signingIn = false

  /// The way to the free credits: the balance line above says what they are, so no title here.
  private var connectGitHub: some View {
    VStack(alignment: .leading, spacing: 14) {
      Button(github.connecting ? "Connecting…" : "Connect GitHub") {
        if github.state == .signedOut {
          signingIn = true
          return
        }
        Task { @MainActor in
          await github.connect(forCloudLaunch: true)
          if github.state.isConnected { await store.refresh() }
        }
      }
      .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
      .disabled(github.connecting)
      .sheet(isPresented: $signingIn) { AccountSignInView(finishesOnSignIn: true) }
      GitHubSignInInsteadButton(forCloudLaunch: true) { await store.refresh() }
      if let problem = github.problem {
        Text(problem).font(.footnote).foregroundStyle(CloudBrandColor.skyText2)
      }
    }
  }

  var body: some View {
    if let account = store.account {
      let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
      let words = CloudBalanceWords(account)
      VStack(alignment: .leading, spacing: 16) {
        header(account)
        if account.needsGitHubForFreeCredits, account.hours.leftMilli <= 0 {
          // The free credits connecting turns on, then the one thing to do first (the desktop's hero and meter).
          let waiting = account.creditsWaitingForGitHub
          if waiting.leftMilli > 0 {
            waitingBalance(waiting.leftMilli, words: words)
          } else {
            Text("Free \(words.unit) with GitHub")
              .font(.system(size: 13))
              .foregroundStyle(CloudBrandColor.skyText2)
          }
          connectGitHub
          if let left = account.earnedHours?.leftMilli, left > 0 {
            Text("\(words.number(left)) bonus \(words.unit) left. They never expire.")
              .font(.subheadline.weight(.medium))
              .foregroundStyle(CloudBrandColor.skyText)
              .fixedSize(horizontal: false, vertical: true)
              .saysPromo(account.referral?.promo?.state == "paid" ? account.referral?.promo?.noticeKey : nil)
          }
          accountCode(account, words: words)
        } else {
          balance(account, words: words)
          // No disk: each size has its own disk maximum, and only one
          // computer's nearly full disk is ever shown (on its own page).
          if accountStore.account?.pricing != nil {
            // Pricing v3, each fact once: the computers header has the count and
            // Sizes the hours at each size; what happens at zero is one line here.
            if !account.outOfHours, let line = runOutSentence(account, words: words) {
              Text(line)
                .font(.system(size: 12))
                .foregroundStyle(CloudBrandColor.skyText2)
                .fixedSize(horizontal: false, vertical: true)
            }
          } else {
            meters(account, words: words)
          }
        }
      }
      .padding(16)
      // Keep the last line above the cloud bank.
      .padding(.bottom, 34)
      .background { CloudSky() }
      .clipShape(shape)
      .overlay(shape.strokeBorder(CloudBrandColor.violetLight.opacity(0.18), lineWidth: 0.75))
      .environment(\.colorScheme, .dark)
    }
  }

  /// The box for a code while the account may enter one, then its credits still to come.
  @ViewBuilder private func accountCode(_ account: CloudPhoneAccount, words: CloudBalanceWords) -> some View {
    if let referral = account.referral {
      CloudAccountCode(referral: referral, syncService: store.syncService, words: words, onSky: true, onDone: { Task { await store.reload() } })
    }
  }

  /// "ADE Cloud Pro", and when the period ends as a plain line beside it,
  /// or under it when both don't fit.
  private func header(_ account: CloudPhoneAccount) -> some View {
    let title = HStack(spacing: 8) {
      CloudLogo(size: 18, glow: true)
      Text(Brand.cloudName)
        .font(.system(size: 15, weight: .semibold))
        .foregroundStyle(CloudBrandColor.skyText)
        .fixedSize()
      CloudPlanWord(text: cloudPlanLabel(account.currentPlanId))
        .background {
          if celebrating { Capsule().fill(CloudBrandColor.lamp.opacity(0.14)).padding(.horizontal, -6) }
        }
        .fixedSize()
    }
    let period = periodLine(account).map { line in
      Text(line.0)
        .font(.system(size: 12.5, weight: line.1 == .plain ? .regular : .semibold))
        .foregroundStyle(line.1.color)
        .fixedSize(horizontal: false, vertical: true)
    }
    return ViewThatFits(in: .horizontal) {
      HStack(alignment: .center, spacing: 8) {
        title
        Spacer(minLength: 8)
        period?.fixedSize()
      }
      VStack(alignment: .leading, spacing: 6) {
        title
        period
      }
    }
    .accessibilityElement(children: .combine)
  }

  private enum PeriodTone: Equatable {
    case plain, warn, crit
    var color: Color {
      switch self {
      case .plain: CloudBrandColor.skyText2
      case .warn: Color(red: 0.988, green: 0.827, blue: 0.302)
      case .crit: Color(red: 0.988, green: 0.647, blue: 0.647)
      }
    }
  }

  /// Scheduled changes live here. The dashboard's payment notice explains the consequences.
  private func periodLine(_ account: CloudPhoneAccount) -> (String, PeriodTone)? {
    guard let billing = account.billing else { return nil }
    let end = cloudDate(billing.periodEnd)
    if showsBillingNotice && billing.notice == "past_due" { return ("Payment failed", .crit) }
    if billing.cancelAtPeriodEnd == true { return ("Ends \(end), then Free", .warn) }
    if let next = billing.nextPlanId, next != account.currentPlanId { return ("\(cloudPlanLabel(next)) from \(end)", .plain) }
    if billing.notice == "past_due" { return nil }
    return (account.plan == "paid" ? "Renews \(end)" : "Resets \(end)", .plain)
  }

  /// The free plan's hours are held, so the account has none of its own
  /// this month: the GitHub rules hold them, or this computer's free plan
  /// went to another account.
  private func freeHoursHeld(_ account: CloudPhoneAccount) -> Bool {
    guard account.freeRulesApply, account.hours.includedMilli <= 0, (account.catalog?.plans.free.includedMilli ?? 0) > 0 else { return false }
    // A GitHub check that passed (`ok`) holds nothing, as on the desktop's hero.
    return cloudFreeGithubLine(account) != nil || account.freePlan?.state == "refused"
  }

  /// No GitHub yet: the free credits as the desktop's hero shows them, with
  /// no bar (nothing is on yet). The connect card goes under it.
  private func waitingBalance(_ leftMilli: Int, words: CloudBalanceWords) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(words.leftTitle)
        .font(.system(size: 12))
        .foregroundStyle(CloudBrandColor.skyText2)
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text(words.number(leftMilli))
          .font(.system(size: 44, weight: .medium))
          .tracking(-1.2)
          .foregroundStyle(CloudBrandColor.skyText)
          .lineLimit(1)
          .minimumScaleFactor(0.6)
        Text("\(words.free) with GitHub")
          .font(.system(size: 13))
          .foregroundStyle(CloudBrandColor.skyText2)
          .fixedSize(horizontal: false, vertical: true)
      }
      .accessibilityElement(children: .combine)
    }
  }

  private func balance(_ account: CloudPhoneAccount, words: CloudBalanceWords) -> some View {
    let hours = account.hours
    let notes = cloudHoursNotes(account, now: store.now)
    return VStack(alignment: .leading, spacing: 8) {
      Text(words.leftTitle)
        .font(.system(size: 12))
        .foregroundStyle(CloudBrandColor.skyText2)
        .fixedSize(horizontal: false, vertical: true)
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text(words.number(hours.leftMilli))
          .font(.system(size: 44, weight: .medium))
          .tracking(-1.2)
          .foregroundStyle(CloudBrandColor.skyText)
          .lineLimit(1)
          .minimumScaleFactor(0.6)
        // Free hours held (GitHub rules, or another account used them here):
        // the plan's hours, on hold, never "of 0 h" (the desktop's hero).
        Text(freeHoursHeld(account)
          ? "\(words.of(account.catalog?.plans.free.includedMilli ?? 0)), on hold"
          : words.of(hours.includedMilli))
          .font(.system(size: 13))
          .foregroundStyle(CloudBrandColor.skyText2)
          .fixedSize(horizontal: false, vertical: true)
      }
      .accessibilityElement(children: .combine)
      CloudCreditsBar(account: account)
      // Every "hours left" counts all the credits the person can spend, the plan's and
      // invites' (`hoursLeftMilli`), as the sizes list does; the big number stays the plan's own.
      // Pricing v3 with ads on: the time it lasts on a Medium, at both prices ("Time on a plan").
      // Ads off or not offered: today's line below.
      if account.hoursLeftMilli > 0,
         let adWords = CloudAdPriceWords(account), adWords.pricing.showsTwoPrices, adWords.pricing.ads.on,
         let medium = store.tiers.first(where: { $0.id == "medium" }),
         let line = adWords.timeOn(account.hoursLeftMilli, tier: medium) {
        Text(cloudCapitalized(line) + ".")
          .font(.system(size: 12.5))
          .foregroundStyle(CloudBrandColor.skyText)
          .fixedSize(horizontal: false, vertical: true)
      } else if account.hoursLeftMilli > 0, let line = words.leftBuys(
        account.hoursLeftMilli,
        medium: store.tiers.first { $0.id == "medium" },
        phoneOn: account.phoneOn
      ) {
        Text(line)
          .font(.system(size: 12.5))
          .foregroundStyle(CloudBrandColor.skyText)
          .fixedSize(horizontal: false, vertical: true)
      }
      // Keep the zero-balance explanation and the safety of running work together.
      let held = account.freeRulesApply && (account.freePlan?.state == "refused" || cloudFreeGithubLine(account) != nil)
      ForEach(notes.filter { $0.tone == .warn }, id: \.self) { note in
        Text(account.outOfHours && !held ? "\(note.text) Running work is saved before computers stop." : note.text)
          .font(.system(size: 12))
          .foregroundStyle(Color(red: 0.988, green: 0.827, blue: 0.302))
          .fixedSize(horizontal: false, vertical: true)
      }
      // Earned, extra and the pace: plain lines, never pills.
      let facts = notes.filter { $0.tone != .warn }
      if !facts.isEmpty {
        VStack(alignment: .leading, spacing: 3) {
          ForEach(facts, id: \.self) { note in
            Text(note.text)
              .font(.system(size: 12))
              .foregroundStyle(note.tone == .lamp || note.tone == .on ? CloudBrandColor.lamp : CloudBrandColor.skyText2)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        .padding(.top, 2)
        // Paid: the bonus credits line says it.
        .saysPromo(facts.contains { $0.tone == .lamp } && account.referral?.promo?.state == "paid" ? account.referral?.promo?.noticeKey : nil)
      }
      accountCode(account, words: words)
        .padding(.vertical, 4)
      // DAEX Free Models have their own daily allowance, apart from the credits.
      // The account store's answer is the newest: the bar reads it again while it is on screen.
      if let usage = (accountStore.account ?? account).freeModels?.usageInCards {
        WorkFreeModelsDayBar(
          usage: usage, syncService: store.syncService, title: "\(Brand.name) Free Models", color: CloudBrandColor.violetLight,
          text: CloudBrandColor.skyText, secondaryText: CloudBrandColor.skyText2
        )
        .padding(.top, 8)
      }
    }
  }

  /// The lanes card owns capacity unless it is absent or its list is unread.
  @ViewBuilder
  private func meters(_ account: CloudPhoneAccount, words: CloudBalanceWords) -> some View {
    let layout = dynamicTypeSize.isAccessibilitySize
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10))
      : AnyLayout(HStackLayout(alignment: .top, spacing: 10))
    layout {
      if showsCapacityMeter || (store.machines.isEmpty && store.instancesError != nil),
         let computers = account.computers {
        // The plan's computer limit, asleep or not.
        let limit = account.computerLimit
        CloudMiniMeter(
          label: "Cloud computers",
          value: "\(computers.total)",
          of: limit.map { "of \($0)" },
          fraction: limit.map { Double(computers.total) / Double(max(1, $0)) },
          note: "\(computers.awake) awake now"
        )
      }
      // Small shows only when it uses the balance (Free, sponsored cards off);
      // an unlimited Small is the plan's fact, not a meter.
      if !account.outOfHours, let small = cloudSmallTierUsingHours(account) {
        CloudMiniMeter(
          label: "Small computers",
          value: small.atPriceNow(cloudPricing()).hoursLeftLabel(account.hoursLeftMilli),
          of: nil,
          fraction: nil,
          note: cloudPricing() != nil
            ? "Left at this size"
            : account.sponsored?.smallNeedsLook == true
            ? "Left at this size. Opening a \(Brand.cloudName) chat in the US makes it unlimited again."
            : account.sponsored?.smallUsesHoursWithoutCards == true ? "Left at this size. Sponsored cards make it unlimited." : "Left at this size"
        )
      }
      if !account.outOfHours, let past = pastYourPlan(account, words: words) {
        CloudMiniMeter(label: "When credits run out", value: past.value, of: nil, fraction: nil, note: past.note)
      }
    }
    // The two tiles stand as tall as the taller one.
    .fixedSize(horizontal: false, vertical: true)
  }

  /// Pricing v3: what happens when credits run out, as one sentence under
  /// them. The phone drops the date and, for App
  /// Store 3.1.1, the extra credits' price and its link; the words are
  /// otherwise the desktop's.
  private func runOutSentence(_ account: CloudPhoneAccount, words: CloudBalanceWords) -> String? {
    let lead = "When \(words.unit) run out,"
    // A Small that uses no credits keeps working (a paid plan's, or Free's with ads).
    let pause = cloudSmallTierUsingHours(account) == nil
      ? "\(lead) bigger computers pause until the plan renews. Small keeps working."
      : "\(lead) cloud computers pause until the plan renews."
    if let extra = account.extraHours, extra.available {
      guard extra.enabled else { return pause }
      let used = extra.usedMilli ?? 0
      return "\(lead) computers keep going on extra \(words.unit), billed after use."
        + (used > 0 ? " \(words.number(used)) extra \(words.unit) this month." : "")
    }
    guard account.freeRulesApply else { return nil }
    if freeHoursHeld(account) {
      let wait = "cloud computers wait until the free plan's check clears."
      return (account.earnedHours?.leftMilli ?? 0) > 0
        ? "\(lead) bonus \(words.unit) run them first; then \(wait)"
        : "\(lead) \(wait)"
    }
    return pause
  }

  /// What happens past the plan's balance: extra on or off, or the free plan
  /// stopping. No price here (App Store 3.1.1); the desktop shows it.
  private func pastYourPlan(_ account: CloudPhoneAccount, words: CloudBalanceWords) -> (value: String, note: String)? {
    if let extra = account.extraHours, extra.available {
      guard extra.enabled else { return ("Pause", "Bigger computers pause until the plan renews") }
      let used = extra.usedMilli ?? 0
      return ("Keep going", used > 0 ? "\(words.amount(used)) extra this month" : "Extra \(words.unit), billed after use")
    }
    if account.freeRulesApply {
      // Held free credits (GitHub check, or refused here) don't come back at the reset: say what clears the hold.
      if freeHoursHeld(account) {
        let wait = "cloud computers wait until the free plan's check clears"
        return ("Pause", (account.earnedHours?.leftMilli ?? 0) > 0 ? "Bonus \(words.unit) run them first; then \(wait)" : "C" + wait.dropFirst())
      }
      // Free with sponsored cards off rates Small too: then every computer pauses.
      return ("Pause", cloudSmallTierUsingHours(account) != nil ? "Cloud computers pause until next month" : "Bigger computers pause until next month")
    }
    return nil
  }
}

/// Credits on the hero: the whole plan as one bar, the computers' and the
/// iPhone's use as two segments and what is left as the rest, with a legend
/// of the three numbers under it. The iPhone shows only while it is on for
/// the account or used some this period.
struct CloudCreditsBar: View {
  let account: CloudPhoneAccount

  private struct Part: Identifiable {
    let id: String
    let label: String
    let milli: Int
    let color: Color
  }

  private var parts: [Part] {
    let hours = account.hours
    let used = max(0, hours.usedMilli ?? max(0, hours.includedMilli - hours.leftMilli))
    let phone = min(used, max(0, account.phone?.creditsUsedMilli ?? 0))
    var parts = [Part(id: "computers", label: "Computers", milli: used - phone, color: CloudBrandColor.violetLight)]
    if account.phoneOn || phone > 0 {
      parts.append(Part(id: "iphone", label: "iPhone", milli: phone, color: CloudBrandColor.roseLight))
    }
    parts.append(Part(id: "left", label: "Left", milli: max(0, hours.leftMilli), color: Color.white.opacity(0.22)))
    return parts
  }

  var body: some View {
    let parts = parts
    // The plan, or more when extra credits ran past it.
    let total = max(1, max(account.hours.includedMilli, parts.reduce(0) { $0 + $1.milli }))
    // Whole credits that add up to the total; Left keeps the big number's value.
    let shown = CloudBalanceWords(account).wholeParts(parts.map(\.milli), total: parts.reduce(0) { $0 + $1.milli }, fixed: parts.firstIndex { $0.id == "left" })
    VStack(alignment: .leading, spacing: 10) {
      GeometryReader { geo in
        HStack(spacing: 0) {
          ForEach(parts) { part in
            Rectangle()
              .fill(part.color)
              .frame(width: geo.size.width * Double(part.milli) / Double(total))
          }
        }
        .frame(width: geo.size.width, alignment: .leading)
        .background(Color.white.opacity(0.12))
        .clipShape(Capsule())
      }
      .frame(height: 8)
      .accessibilityHidden(true)
      HStack(alignment: .top, spacing: 8) {
        ForEach(Array(parts.enumerated()), id: \.element.id) { index, part in
          VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 5) {
              Circle().fill(part.color).frame(width: 7, height: 7)
              Text(part.label)
                .font(.system(size: 11.5))
                .foregroundStyle(CloudBrandColor.skyText2)
                .fixedSize(horizontal: false, vertical: true)
            }
            Text(shown[index])
              .font(.system(size: 15, weight: .medium))
              .monospacedDigit()
              .foregroundStyle(CloudBrandColor.skyText)
              .fixedSize(horizontal: false, vertical: true)
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          .accessibilityElement(children: .ignore)
          .accessibilityLabel("\(part.label): \(CloudBalanceWords(account).spelled(part.milli))")
        }
      }
    }
  }
}

/// The computers and Small on the sky: frosted glass, white text. Every
/// line wraps; none is cut off.
struct CloudMiniMeter: View {
  let label: String
  let value: String
  let of: String?
  /// Nil for a count with nothing to fill toward: the meter's row stays, empty, so the two line up.
  let fraction: Double?
  let note: String

  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      Text(label)
        .font(.system(size: 11.5))
        .foregroundStyle(CloudBrandColor.skyText2)
        .fixedSize(horizontal: false, vertical: true)
      HStack(alignment: .firstTextBaseline, spacing: 4) {
        Text(value)
          .font(.system(size: 19, weight: .medium))
          .foregroundStyle(CloudBrandColor.skyText)
          .lineLimit(1)
          .minimumScaleFactor(0.7)
        if let of {
          Text(of).font(.system(size: 11.5)).foregroundStyle(CloudBrandColor.skyText2)
        }
      }
      if let fraction {
        let percentLeft = (1 - min(1, fraction)) * 100
        ADEKitMeter(
          fraction: fraction,
          color: ADEUsagePressure.color(percentLeft: percentLeft, fallback: CloudBrandColor.violetLight)
        )
      } else {
        ADEKitMeter(fraction: 0, color: ADEKit.fill).hidden().accessibilityHidden(true)
      }
      Text(note)
        .font(.system(size: 11))
        .foregroundStyle(CloudBrandColor.skyText2)
        .fixedSize(horizontal: false, vertical: true)
    }
    .padding(10)
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    .background(.ultraThinMaterial.opacity(0.5), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .background(CloudBrandColor.glass, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(CloudBrandColor.glassEdge, lineWidth: 0.75))
    .accessibilityElement(children: .combine)
  }
}

// MARK: Notices

/// A failed payment, a GitHub action, a full disk, what a cheaper plan will
/// free and what it freed, cancelled timed wakes, and the last action's
/// failure (the desktop's `PlanNotices`, in its words).
struct CloudNotices: View {
  @ObservedObject var store: CloudPaneStore
  var onClose: (() -> Void)? = nil
  @ObservedObject private var github = GitHubAccountConnection.shared

  var body: some View {
    VStack(spacing: 8) {
      if github.cloudLaunchReadyAfterConnect,
         github.state.isConnected,
         let account = store.account,
         cloudFreeGithubHoldLine(account) == nil {
        ADESettingsNotice(
          message: "GitHub connected — your free cloud computer is ready.",
          tone: .ok,
          actionTitle: "Start free cloud computer",
          action: {
            onClose?()
            github.requestHubCloudLaunch()
          },
          dismiss: { github.dismissCloudLaunchReady() }
        )
      }
      if let account = store.account {
        if account.billing?.notice == "past_due" {
          ADESettingsNotice(message: "A payment didn't go through, so your plan follows the free plan's limits until it's paid.", tone: .crit)
        }
        if account.atComputerLimit, let limit = account.computerLimit {
          // Every computer of the plan is taken: a new lane would be refused.
          ADESettingsNotice(
            message: "\(CloudComputerLimit.headline(limit: limit)) A new lane needs a computer of its own.",
            tone: .neutral,
            actionTitle: "Make room",
            action: {
              CloudLaneActions.shared.showComputerLimit(CloudComputerLimit(
                message: CloudComputerLimit.headline(limit: limit),
                planId: account.currentPlanId,
                limit: limit,
                total: account.computers?.total,
                lanes: [],
                nextPlan: account.computers?.nextPlan
              ))
            }
          )
        }
        if let cleanup = account.planCleanup, let message = cloudPlanCleanupMessage(cleanup) {
          ADESettingsNotice(message: message, tone: .warn)
        }
        if let done = account.planCleanupDone, let sentence = cloudPlanCleanupDoneSentence(done) {
          ADESettingsNotice(message: "\(Brand.name) freed computers for your plan. \(sentence)", tone: .neutral)
        }
        if let wakes = account.timedWakesCancelled {
          ADESettingsNotice(message: cloudTimedWakesCancelledSentence(wakes, resetsAt: account.billing?.periodEnd, words: CloudBalanceWords(account)), tone: .warn)
        }
        ForEach(account.dueForDeletion, id: \.instanceId) { entry in
          if let held = CloudIdleHeldWords(entry, now: store.now.timeIntervalSince1970 * 1000) {
            CloudIdleHeldCard(store: store, instanceId: entry.instanceId, words: held)
          } else {
            ADESettingsNotice(message: cloudIdleCleanupMessage(entry, now: store.now.timeIntervalSince1970 * 1000), tone: .warn)
          }
        }
      }
      if let error = store.actionError {
        ADESettingsNotice(message: error, tone: .crit, dismiss: { store.actionError = nil })
      }
    }
  }
}

/// A computer the idle cleanup kept because it couldn't save its work
/// (ADE-223): what happened, what ends the hold, "Why?" (closed until
/// tapped), then Keep it and Delete anyway. Delete anyway loses work, so it
/// is always behind one confirm; there is no one-tap or swipe delete.
struct CloudIdleHeldCard: View {
  @ObservedObject var store: CloudPaneStore
  let instanceId: String
  let words: CloudIdleHeldWords
  /// "Why?" open from the start (the fixture screens).
  var whyOpen = false
  @State private var showsWhy: Bool?
  @State private var confirming = false

  private var whyShown: Bool { showsWhy ?? whyOpen }

  var body: some View {
    let machine = store.machine(instanceId)
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Image(systemName: "exclamationmark.triangle.fill")
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(ADEKitTone.warn.color)
      VStack(alignment: .leading, spacing: 8) {
        VStack(alignment: .leading, spacing: 3) {
          Text(words.title)
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(ADEColor.textPrimary)
          Text(words.action)
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.textSecondary)
        }
        .fixedSize(horizontal: false, vertical: true)
        Button {
          withAnimation(.easeOut(duration: 0.18)) { showsWhy = !whyShown }
        } label: {
          HStack(spacing: 4) {
            Text("Why?")
            Image(systemName: "chevron.down")
              .font(.system(size: 10, weight: .semibold))
              .rotationEffect(.degrees(whyShown ? 180 : 0))
          }
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .frame(minHeight: 28)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(whyShown ? "Open" : "Closed")
        if whyShown {
          VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(words.why.enumerated()), id: \.offset) { _, line in
              Text(line)
                .font(.system(size: 12.5))
                .foregroundStyle(ADEColor.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
          .padding(.leading, 10)
          .overlay(alignment: .leading) {
            Rectangle().fill(ADEKit.edge).frame(width: 2)
          }
        }
        // The two answers need the account's own sign-in and the computer's row.
        if let machine, store.canManage {
          HStack(spacing: 8) {
            Button { ADEHaptics.light(); Task { await store.keep(machine) } } label: {
              Label("Keep it", systemImage: "clock.arrow.circlepath")
            }
            .buttonStyle(ADEKitButtonStyle())
            Button(role: .destructive) { confirming = true } label: {
              Label("Delete anyway", systemImage: "trash")
            }
            .buttonStyle(ADEKitButtonStyle(tone: .crit))
          }
          .disabled(store.busy.contains(instanceId))
        }
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(ADEKitTone.warn.color.opacity(0.07), in: RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous))
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("Cloud.IdleHeld.\(instanceId)")
    .alert(words.confirmTitle, isPresented: $confirming) {
      Button(CloudIdleHeldWords.confirmLabel, role: .destructive) {
        guard let machine else { return }
        Task { await store.deleteHeld(machine, words: words) }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(words.confirmBody)
    }
  }
}

// MARK: Lanes and computers

struct CloudLanesCard: View {
  @ObservedObject var store: CloudPaneStore
  var pushes: Bool
  /// The lanes ADE kept without a computer, every project's: they list under the computers.
  @ObservedObject private var cloudStore = AccountCloudStore.shared

  private var hint: String? {
    guard let account = store.account, let computers = account.computers else { return nil }
    let capacity = account.computerLimit.map { "\(computers.total) of \($0) computers" }
      ?? "\(computers.total) \(computers.total == 1 ? "computer" : "computers")"
    return "\(capacity) · \(computers.awake) awake"
  }

  var body: some View {
    // An unread list is not an empty one: the server's sentence, no count.
    let unread = store.machines.isEmpty ? store.instancesError : nil
    let capacity = unread == nil ? hint : nil
    let count = unread == nil && capacity == nil ? "\(store.machines.count)" : nil
    ADEKitCard(title: "Lanes and computers", symbol: "desktopcomputer", count: count, hint: capacity, flush: true) {
      if let unread {
        ADESettingsNotice(message: unread, tone: .warn, actionTitle: "Try again", action: {
          Task { await store.reload() }
        })
        .padding(.horizontal, ADEKit.inset)
        .padding(.bottom, ADEKit.inset)
        // Every branch keeps the block: it shows nothing when empty, and its pull and first-look reads live in it.
        keptLanes
      } else if store.machines.isEmpty, cloudStore.lanesWithoutComputer.isEmpty, cloudStore.lanesWithoutComputerUnread {
        // The kept lanes couldn't be read: an empty list says nothing.
        ADESettingsNotice(
          message: "\(Brand.name) couldn't read your cloud lanes without a computer.",
          tone: .warn,
          actionTitle: "Try again",
          action: { Task { await cloudStore.refreshLanesWithoutComputer(using: store.syncService, force: true) } }
        )
        .padding(.horizontal, ADEKit.inset)
        .padding(.bottom, ADEKit.inset)
        keptLanes
      } else if store.machines.isEmpty, cloudStore.lanesWithoutComputer.isEmpty {
        Text("No cloud lanes yet. Pick \(Brand.cloudName) under Run on when you send a message: \(Brand.name) makes a computer for the lane, and it shows here.")
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, ADEKit.inset)
          .padding(.bottom, ADEKit.inset)
        keptLanes
      } else {
        VStack(spacing: 0) {
          ForEach(Array(store.machines.enumerated()), id: \.element.id) { index, machine in
            if index > 0 { ADESettingsHairline() }
            row(machine)
          }
        }
        keptLanes
      }
    }
  }

  /// Lanes whose computer ADE removed while it kept the lane (every
  /// project's, as the computers above are), each with "New computer".
  private var keptLanes: some View {
    CloudKeptLanesBlock(
      origin: nil,
      refreshToken: store.refreshes,
      onComputerUp: { await store.load() },
      insets: EdgeInsets(top: store.machines.isEmpty ? 0 : 8, leading: ADEKit.inset, bottom: ADEKit.inset, trailing: ADEKit.inset),
      opensChats: false
    )
  }

  @ViewBuilder
  private func row(_ machine: CloudPhoneMachine) -> some View {
    let rowView = CloudMachineRow(
      machine: machine,
      tier: cloudPhoneTier(of: machine, in: store.tiers),
      words: CloudBalanceWords(store.account),
      idle: store.account?.dueForDeletion.first { $0.instanceId == machine.instanceId },
      now: store.now,
      busy: store.busy.contains(machine.instanceId)
    )
    if pushes {
      // A link that carries its page, not a value: Settings' stack keeps a
      // `[String]` path, which can't hold a machine, so a value link there
      // did nothing.
      NavigationLink { CloudMachineScreen(store: store, instanceId: machine.instanceId) } label: { rowView }
        .buttonStyle(ADEKitRowButtonStyle())
    } else {
      Button {
        ADEHaptics.light()
        store.selectedId = machine.instanceId
      } label: { rowView }
        .buttonStyle(ADEKitRowButtonStyle())
        .background(store.selected?.instanceId == machine.instanceId ? ADEColor.accent.opacity(0.12) : Color.clear)
    }
  }
}

struct CloudMachineRow: View {
  let machine: CloudPhoneMachine
  let tier: CloudPhoneTier?
  let words: CloudBalanceWords
  var idle: CloudPhoneAccount.IdleCleanup? = nil
  let now: Date
  var busy = false
  /// The phone's own read carries what each computer costs now (Pricing v3).
  @ObservedObject private var accountStore = AccountCloudStore.shared

  /// "Medium · 8/h with ads", "Large · 25/h · CLI session", "Mac · 4/min with ads" while it is awake
  /// under Pricing v3; today's line otherwise (asleep: the state word says it).
  private var line: String {
    let base = cloudMachineLine(machine, tier: tier, now: now, words: words)
    guard machine.isAwake, let adWords = CloudAdPriceWords(accountStore.account),
          let listed = adWords.pricing.computer(machine.instanceId) else { return base }
    // The server lists a Mac's price per hour; a Mac is priced by the minute ("Mac · 4/min with ads").
    let price = CloudShownPrice(computer: listed, mac: machine.isMac)
    let label = machine.isMac ? "Mac" : tier?.label ?? machine.size ?? ""
    let parts = [label, adWords.compactPriceNow(price), adWords.shortReason(price)].compactMap { $0 }.filter { !$0.isEmpty }
    return parts.joined(separator: " · ")
  }

  var body: some View {
    HStack(spacing: 12) {
      Group {
        if machine.isMac {
          CloudKindLogo(mac: true, size: 14).foregroundStyle(ADEColor.textSecondary)
        } else if let tier {
          CloudSizeIcon(tierId: tier.id, height: 11)
        } else {
          CloudKindLogo(mac: false, size: 14).foregroundStyle(ADEColor.textSecondary)
        }
      }
        .frame(width: 28, height: 28)
        .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 6) {
          Text(machine.displayName)
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          if let mark = cloudMachineMark(machine, idle: idle, now: now) {
            ADEKitTag(text: mark.text, tone: mark.tone)
          }
        }
        Text(line)
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
      }
      .layoutPriority(1)
      Spacer(minLength: 8)
      if busy {
        ProgressView()
      } else {
        VStack(alignment: .trailing, spacing: 3) {
          HStack(spacing: 5) {
            ADEKitDot(tone: cloudStateTone(machine))
            Text(machine.stateLabel)
              .font(.system(size: 12.5))
              .foregroundStyle(ADEColor.textSecondary)
          }
          let lastRun = cloudLastRun(machine, now: now)
          if !lastRun.isEmpty && !machine.isAwake {
            Text(lastRun)
              .font(.system(size: 11.5))
              .foregroundStyle(ADEColor.textMuted)
          }
        }
        .fixedSize()
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
  }
}

// MARK: Sizes

/// The four sizes (`CloudSizeCards.tsx`), one row each, read at a glance:
/// the hours left as time on that size (big; "Unlimited" on Small, which
/// never uses hours unless the catalog rates it), CPU · memory, and "Full computer" where it is one.
/// Never a multiplier and never disk. The desktop screen every size has is
/// said once in the hint (one line: the kit hint does not wrap); what a size runs is read out.
struct CloudSizesCard: View {
  let account: CloudPhoneAccount
  let tiers: [CloudPhoneTier]
  /// The phone's own read carries `pricing` (both prices) for this phone's country.
  @ObservedObject private var accountStore = AccountCloudStore.shared

  /// Time at each size from the credits the page shows (with the free ones that turn on with GitHub, as on desktop).
  private var leftMilli: Int? { account.shownHoursLeftMilli }
  private var words: CloudBalanceWords { CloudBalanceWords(account) }

  var body: some View {
    if !tiers.isEmpty {
      ADEKitCard(title: accountStore.account?.pricing != nil ? "Sizes and prices" : "Sizes", symbol: "cpu", hint: "Every size has a screen the agent can use.", flush: true) {
        VStack(spacing: 0) {
          ForEach(Array(tiers.enumerated()), id: \.element.id) { index, tier in
            if index > 0 { ADESettingsHairline() }
            row(tier)
          }
          // The DAEX Cloud Mac, while the catalog offers one, then the iPhone: each priced like a size.
          if let offer = account.macOffer {
            ADESettingsHairline()
            macRow(offer)
          }
          // Pricing v3: the iPhone's price lives here too, while the account has the iPhone.
          if account.phoneOn, let adWords = CloudAdPriceWords(account), let rates = account.catalog?.phone {
            ADESettingsHairline()
            phoneRow(adWords, pair: CloudRatePair(fullMilli: rates.milliPerMinute, adMilli: rates.adMilliPerMinute))
          }
        }
      }
    }
  }

  /// The DAEX Cloud Mac beside the sizes, only while the catalog offers one:
  /// its one shape, its price (both prices under Pricing v3), and the credits
  /// left (plan and invites) as time on it at the price paid now.
  private func macRow(_ offer: CloudMacOffer) -> some View {
    let adWords = CloudAdPriceWords(account)
    return HStack(alignment: .center, spacing: 12) {
      Image(systemName: "apple.logo")
        .font(.system(size: 13, weight: .medium))
        .foregroundStyle(CloudBrandColor.mark)
        .frame(width: 28, height: 28)
        .background(CloudBrandColor.violet.opacity(0.12), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      VStack(alignment: .leading, spacing: 3) {
        Text(CloudMacWords.name)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
        Text(CloudMacWords.shapeText(offer))
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
        Text(adWords != nil ? CloudMacWords.rateText(offer, words: words, ad: adWords) : "Uses \(CloudMacWords.rateText(offer, words: words)) · starts \(CloudMacWords.startWords)")
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textMuted)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 8)
      if let leftMilli {
        VStack(alignment: .trailing, spacing: 0) {
          Text(CloudMacWords.timeAt(offer, leftMilli: leftMilli, ad: adWords))
            .font(.system(size: adWords != nil ? 24 : 20, weight: .semibold))
            .monospacedDigit()
            .foregroundStyle(CloudBrandColor.mark)
            .lineLimit(1)
            .minimumScaleFactor(0.6)
          Text("left on it")
            .font(.system(size: 11))
            .foregroundStyle(ADEColor.textMuted)
        }
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .combine)
    .accessibilityHint(offer.summary ?? CloudMacWords.name)
  }

  private func facts(_ tier: CloudPhoneTier) -> String {
    tier.specs.joined(separator: " · ")
  }

  /// The DAEX Cloud iPhone as a row: both prices from the catalog, and the
  /// minutes the credits left buy at the price it has now (a live phone's own
  /// price, else the ad price while ads are on).
  private func phoneRow(_ adWords: CloudAdPriceWords, pair: CloudRatePair) -> some View {
    let ads = adWords.pricing.showsTwoPrices && adWords.pricing.ads.on
    let rateNow = adWords.pricing.phone.map { Double($0.rateMilli) } ?? (ads ? pair.adMilli : pair.fullMilli)
    return HStack(alignment: .center, spacing: 12) {
      Image(systemName: "iphone")
        .font(.system(size: 13, weight: .medium))
        .foregroundStyle(CloudBrandColor.mark)
        .frame(width: 28, height: 28)
        .background(CloudBrandColor.violet.opacity(0.12), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      VStack(alignment: .leading, spacing: 3) {
        Text("\(Brand.cloudName) iPhone")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
        Text("An iPhone simulator for your agents")
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
        // A live phone's own price (the one the minutes count), else the catalog's.
        Text(adWords.pricing.phone.map { adWords.priceNow(CloudShownPrice(phone: $0)) } ?? adWords.rate(pair, unit: .minute))
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textMuted)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 8)
      if let leftMilli {
        let minutes = rateNow > 0 ? Int((Double(leftMilli) / rateNow).rounded(.down)) : nil
        VStack(alignment: .trailing, spacing: 0) {
          Text(minutes.map { "\($0.formatted(.number.locale(Locale(identifier: "en_US")))) min" } ?? "Unlimited")
            .font(.system(size: minutes == nil ? 18 : 24, weight: .semibold))
            .monospacedDigit()
            .foregroundStyle(CloudBrandColor.mark)
            .lineLimit(1)
            .minimumScaleFactor(0.6)
          Text(minutes == nil ? "this month" : "left on it")
            .font(.system(size: 11))
            .foregroundStyle(ADEColor.textMuted)
        }
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .combine)
  }

  private func row(_ tier: CloudPhoneTier) -> some View {
    HStack(alignment: .center, spacing: 12) {
      CloudSizeIcon(tierId: tier.id, height: 11)
        .frame(width: 28, height: 28)
        .background(CloudBrandColor.violet.opacity(0.12), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      VStack(alignment: .leading, spacing: 3) {
        // The name never breaks; the tag goes under it when it doesn't fit beside it.
        let name = Text(tier.label)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1).fixedSize()
        if tier.full {
          ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) { name; ADEKitTag(text: "Full computer").fixedSize() }
            VStack(alignment: .leading, spacing: 4) { name; ADEKitTag(text: "Full computer").fixedSize() }
          }
        } else {
          name
        }
        Text(facts(tier))
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
        // Pricing v3: both prices ("8 credits an hour with ads · 10 with no ads").
        Text(CloudAdPriceWords(account).map { $0.rate(tier.ratePair) } ?? words.uses(tier))
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textMuted)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 8)
      // What the credits left buy at the price paid now (the ad price while ads are on).
      let now = tier.atPriceNow(cloudPricing())
      if let leftMilli {
        VStack(alignment: .trailing, spacing: 0) {
          Text(now.hoursLeftLabel(leftMilli))
            .font(.system(size: now.usesHours ? 24 : 18, weight: .semibold))
            .monospacedDigit()
            .foregroundStyle(CloudBrandColor.mark)
            .lineLimit(1)
            .minimumScaleFactor(0.7)
          Text(now.usesHours ? "left on it" : "this month")
            .font(.system(size: 11))
            .foregroundStyle(ADEColor.textMuted)
        }
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .combine)
    .accessibilityHint("\(tier.runs). \(tier.atPriceNow(cloudPricing()).hoursLine(leftMilli: leftMilli, words: words)).")
  }
}

// MARK: A promo code's reward

/// A promo code's credits as the gift they are (the desktop's `PromoReward`):
/// the amount with its code, and one muted line on when they land; once paid, the amount alone.
struct PromoRewardCard: View {
  let code: String
  let words: PromoRewardWords
  var tint: Color = CloudBrandColor.lampText
  var text: Color = ADEColor.textPrimary
  var text2: Color = ADEColor.textSecondary
  /// Takes the code off (the sign-in box, before it is used).
  var onRemove: (() -> Void)? = nil
  /// The height of the code box this card replaces.
  var minHeight: CGFloat = 0
  @Environment(\.dynamicTypeSize) private var typeSize

  var body: some View {
    HStack(spacing: 14) {
      if !typeSize.isAccessibilitySize { PromoGiftTile(tint: tint) }
      VStack(alignment: .leading, spacing: 4) {
        if let when = words.when {
          // Large text sizes only: the code goes under the amount rather than off the edge.
          ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) { title; PromoCodeChip(code: code, tint: tint).fixedSize() }
            VStack(alignment: .leading, spacing: 5) { title; PromoCodeChip(code: code, tint: tint) }
          }
          Text(when).font(.footnote).foregroundStyle(text2)
        } else {
          title
        }
      }
      .multilineTextAlignment(.leading)
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: .infinity, alignment: .leading)
      .accessibilityElement(children: .combine)
      if let onRemove {
        Button(action: onRemove) {
          Image(systemName: "xmark")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(text2)
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.vertical, -6)
        .padding(.trailing, -12)
        .padding(.leading, -14)
        .accessibilityLabel("Remove the code \(code)")
      }
    }
    .padding(14)
    .frame(minHeight: minHeight)
    .promoCard(tint: tint)
  }

  private var title: some View {
    Text(words.title)
      .font(.headline.weight(.bold))
      .foregroundStyle(text)
  }
}

private struct PromoGiftTile: View {
  let tint: Color

  var body: some View {
    Image(systemName: "gift.fill")
      .font(.system(size: 19, weight: .medium))
      .foregroundStyle(tint)
      .frame(width: 44, height: 44)
      .background(tint.opacity(0.18), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
      .accessibilityHidden(true)
  }
}

private extension View {
  /// The gift's rounded card, for the reward and for the box that takes a code.
  func promoCard(tint: Color) -> some View {
    let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
    return background(tint.opacity(0.1), in: shape).overlay(shape.strokeBorder(tint.opacity(0.36), lineWidth: 1))
  }
}

/// The code as a coupon stub.
struct PromoCodeChip: View {
  let code: String
  var tint: Color = CloudBrandColor.lampText

  var body: some View {
    Text(code)
      .font(.adeMono(11).weight(.semibold))
      .foregroundStyle(tint)
      .lineLimit(1)
      .padding(.horizontal, 7)
      .padding(.vertical, 2)
      .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous)
        .strokeBorder(tint.opacity(0.6), style: StrokeStyle(lineWidth: 1, dash: [3, 2])))
      .accessibilityLabel("Code \(code)")
  }
}

/// Where an account's promo code stands: its reward, or one plain line on why it can't pay.
struct CloudPromoState: View {
  let promo: CloudPhonePromoUse
  let words: CloudBalanceWords?
  var tint: Color = CloudBrandColor.lampText
  var text: Color = ADEColor.textPrimary
  var text2: Color = ADEColor.textSecondary
  var minHeight: CGFloat = 0

  var body: some View {
    Group {
      if let reward = promo.reward(words) {
        PromoRewardCard(code: promo.code, words: reward, tint: tint, text: text, text2: text2, minHeight: minHeight)
      } else {
        Text(CloudPhonePromoUse.refusal)
          .font(.system(size: 12.5))
          .foregroundStyle(text2)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .saysPromo(promo.noticeKey)
  }
}

// MARK: Invite friends

/// "Invite friends, get free cloud hours" (`CloudInvite.tsx`): the person's
/// own link with Copy and Share, friends joined, hours earned and rewards left.
/// The account's own code is on the plan card (`CloudAccountCode`). Sharing a
/// link is not a purchase; nothing here sells hours.
struct CloudInviteCard: View {
  let referral: CloudPhoneReferral
  let syncService: SyncService
  /// The account's unit: rewards are hours, or credits.
  let words: CloudBalanceWords
  @State private var copied = false

  private var reward: String { words.number(referral.rewardMilli) }

  var body: some View {
    ADEKitCard(title: "Invite friends, get \(words.freeCloud)", symbol: "gift") {
      VStack(alignment: .leading, spacing: 12) {
        Text("When a friend you invite runs their first chat on \(Brand.cloudName), you both get \(reward) \(words.free). They never expire, and they're used after your plan's \(words.unit).")
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        Text(referral.link)
          .font(.adeMono(12.5))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
          .truncationMode(.middle)
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
          .adeKitField(padding: 10)
        HStack(spacing: 8) {
          Button {
            UIPasteboard.general.string = referral.link
            ADEHaptics.light()
            copied = true
            ProductAnalytics.shared.captureInvite(.linkCopied, outcome: "from_dashboard")
          } label: {
            Label(copied ? "Copied" : "Copy link", systemImage: copied ? "checkmark" : "doc.on.doc")
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true))
          if let url = URL(string: referral.link) {
            ShareLink(item: url, subject: Text(Brand.name), message: Text("You both get \(reward) \(words.freeCloud).")) {
              Label("Share", systemImage: "square.and.arrow.up")
            }
            .buttonStyle(ADEKitButtonStyle())
            .simultaneousGesture(TapGesture().onEnded {
              ProductAnalytics.shared.captureInvite(.linkCopied, outcome: "shared_from_dashboard")
            })
          }
        }
        ViewThatFits(in: .horizontal) {
          HStack(alignment: .top, spacing: 8) { stats(inRow: true) }
          VStack(alignment: .leading, spacing: 8) { stats(inRow: false) }
        }
        if let promo = referral.promo {
          if promo.state == "refused" { CloudPromoState(promo: promo, words: words) }
        } else if referral.hasReferrer {
          Text(referral.referredState == "rewarded"
            ? "You were invited, and you both got \(reward) \(words.unit)."
            : referral.referredState == "refused"
              ? "You were invited, but that invite can't give \(words.unit) on this account."
              : "You were invited. You both get \(reward) \(words.unit) when your first chat runs on \(Brand.cloudName).")
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
    }
  }

  @ViewBuilder
  private func stats(inRow: Bool) -> some View {
    stat("Friends joined", "\(referral.friendsJoined)", inRow: inRow)
    stat("\(words.title) from invites", words.number(referral.hoursEarnedMilli), inRow: inRow)
    stat("Rewards left", "\(referral.rewardsLeft) of \(referral.rewardLimit)", inRow: inRow)
  }

  private func stat(_ label: String, _ value: String, inRow: Bool) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(label)
        .font(.caption)
        .foregroundStyle(ADEColor.textMuted)
      Text(value)
        .font(.system(.body, design: .monospaced, weight: .medium))
        .foregroundStyle(ADEColor.textPrimary)
    }
    // Measure full labels in the row. The stacked version can wrap at any text size.
    .fixedSize(horizontal: inRow, vertical: true)
    .padding(10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(ADEKit.track.opacity(0.6), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .accessibilityElement(children: .combine)
  }
}

/// An account's one code (the desktop's `AccountCode`): "Have a code?" while it
/// may still enter a promo code or a friend's invite (a link or the bare code),
/// then the same card as the gift it became. On the DAEX Cloud page's plan card
/// and in Settings › Account; the server checks every rule and says why it refuses.
struct CloudAccountCode: View {
  let referral: CloudPhoneReferral
  let syncService: SyncService
  /// The account's unit and scale; nil until the account is read.
  let words: CloudBalanceWords?
  /// On the Cloud page's night sky, whose bonus credits line says when a code has paid.
  var onSky = false
  var onDone: () -> Void = {}
  /// Fixture screens answer the code themselves.
  var redeem: ((String) async -> CloudPhoneInviteOutcome)? = nil
  @State private var code = ""
  @State private var busy = false
  @State private var error: String?
  @State private var accepted: String?
  @State private var acceptedPromo: CloudPhonePromoUse?
  /// The box's height, kept by the card it turns into so nothing below moves.
  @State private var boxHeight: CGFloat = 0
  @Environment(\.dynamicTypeSize) private var typeSize

  /// Signed in, the account server takes the invite itself; else the computer must allow `cloud.write`.
  private var canWrite: Bool { redeem != nil || AccountService.shared.isSignedIn || syncService.canInvokeRemoteAction("cloud.write") }
  private var tint: Color { onSky ? CloudBrandColor.lamp : CloudBrandColor.lampText }
  private var text: Color { onSky ? CloudBrandColor.skyText : ADEColor.textPrimary }
  private var text2: Color { onSky ? CloudBrandColor.skyText2 : ADEColor.textSecondary }

  var body: some View {
    if let promo = referral.promo ?? acceptedPromo {
      if promo.state == "pending" || (acceptedPromo != nil && !(onSky && referral.promo?.state == "paid")) {
        CloudPromoState(promo: promo, words: words, tint: tint, text: text, text2: text2, minHeight: acceptedPromo == nil ? 0 : boxHeight)
      }
    } else if let accepted {
      if !referral.hasReferrer {
        Label(accepted, systemImage: "checkmark.circle.fill")
          .font(.system(size: 13, weight: .medium))
          .foregroundStyle(onSky ? text : ADEColor.success)
          .fixedSize(horizontal: false, vertical: true)
      }
    } else if referral.offersCodeBox {
      entry
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { boxHeight = $0 }
        // An invite link opened signed in (`daex://invite/<CODE>`) fills the box, also one opened while it shows.
        .onAppear { takeOpenedInvite() }
        .onChange(of: syncService.openedInviteCode) { _, _ in takeOpenedInvite() }
        // A link opened while a code was being checked waits for the check to end.
        .onChange(of: busy) { _, isBusy in if !isBusy { takeOpenedInvite() } }
    }
  }

  private var entry: some View {
    let field = RoundedRectangle(cornerRadius: 9, style: .continuous)
    let empty = code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    return HStack(spacing: 14) {
      if !typeSize.isAccessibilitySize { PromoGiftTile(tint: tint) }
      VStack(alignment: .leading, spacing: 8) {
        Text("Have a code?")
          .font(.headline.weight(.bold))
          .foregroundStyle(text)
        HStack(spacing: 8) {
          TextField("Promo or invite code", text: $code, prompt: Text("SHIPIOS").foregroundStyle(text2.opacity(0.6)))
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .font(.adeMono(14))
            .foregroundStyle(text)
            .submitLabel(.go)
            .onSubmit { Task { await submit() } }
            .onChange(of: code) { _, _ in error = nil }
            .padding(.horizontal, 10)
            .frame(minHeight: 38)
            .frame(maxWidth: 300)
            .background(tint.opacity(0.06), in: field)
            .overlay(field.strokeBorder(tint.opacity(0.32), lineWidth: 1))
            .accessibilityLabel("Promo code, or invite link or code")
            .accessibilityIdentifier("cloud-code-field")
          Button { Task { await submit() } } label: {
            Text("Apply")
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(text)
              .fixedSize()
              .padding(.horizontal, 12)
              .frame(minHeight: 38)
              .background(tint.opacity(0.22), in: field)
              .overlay(field.strokeBorder(tint.opacity(0.32), lineWidth: 1))
              .contentShape(Rectangle().inset(by: -4))
          }
          .buttonStyle(.plain)
          .disabled(busy || empty || !canWrite)
          .opacity(busy || empty || !canWrite ? 0.55 : 1)
          .accessibilityIdentifier("cloud-code-apply")
        }
        if let error {
          note(error).foregroundStyle(onSky ? Color(red: 0.988, green: 0.647, blue: 0.647) : ADEColor.danger.opacity(0.85))
        } else {
          hint.foregroundStyle(text2)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .padding(14)
    .promoCard(tint: tint)
  }

  /// One muted line; the deadline shows only in its last 7 days.
  private var hint: some View {
    let unit = (words ?? .credits).unit
    let end = referral.enterCodeUntil.flatMap { until in
      until - Date().timeIntervalSince1970 * 1000 <= 7 * 86_400_000 ? " Add it by \(cloudDate(until))." : nil
    }
    return ViewThatFits(in: .horizontal) {
      note("Free cloud \(unit) that never expire. One per account.\(end ?? "")").fixedSize(horizontal: !typeSize.isAccessibilitySize, vertical: false)
      note(end.map { "One per account.\($0)" } ?? "\(unit.prefix(1).uppercased() + unit.dropFirst()) never expire. One per account.")
    }
  }

  private func note(_ line: String) -> some View {
    Text(line)
      .font(.caption)
      .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
      .minimumScaleFactor(0.8)
  }

  /// Moves an opened invite link's code into the box; Apply enters it.
  private func takeOpenedInvite() {
    guard !busy, let opened = syncService.openedInviteCode else { return }
    code = opened
    syncService.openedInviteCode = nil
  }

  private func submit() async {
    let value = code.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty, !busy, canWrite else { return }
    busy = true
    defer { busy = false }
    error = nil
    let outcome = if let redeem { await redeem(value) } else { await syncService.redeemCloudInvite(value) }
    if outcome.ok {
      ADEHaptics.success()
      let unit = words ?? .credits
      let reward = unit.number(outcome.referral?.rewardMilli ?? referral.rewardMilli)
      if let promo = outcome.referral?.promo {
        acceptedPromo = promo
      } else {
        switch outcome.rewardState {
        case "rewarded": accepted = "You both got \(reward) \(unit.freeCloud). They never expire."
        case "refused": accepted = "Invite added. It can't give credits on this account."
        default: accepted = "Invite added. You both get \(reward) \(unit.freeCloud) when your first chat runs on \(Brand.cloudName)."
        }
      }
      onDone()
    } else {
      ADEHaptics.error()
      error = outcome.reason == "unavailable" ? "Couldn't check this code. Try again soon." : outcome.message ?? "That code didn't work"
    }
  }
}

// MARK: Agents

struct CloudReadingRow: View {
  let title: String
  var showsChevron = false

  var body: some View {
    HStack(spacing: 9) {
      ProgressView().controlSize(.mini).accessibilityHidden(true)
      Text(title)
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
      if showsChevron { ADESettingsChevron() }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 10)
    .frame(minHeight: 46)
    .accessibilityElement(children: .combine)
  }
}

struct CloudAgentsCard: View {
  @ObservedObject var store: CloudPaneStore

  var body: some View {
    ADEKitCard(title: "What agents may do", symbol: "shield.lefthalf.filled", flush: true) {
      NavigationLink {
        CloudLimitsScreen(store: store)
      } label: {
        if let limits = store.limits {
          ADESettingsRow(
            title: cloudLimitsPresetName(limits),
            hint: cloudLimitsSummary(limits, words: CloudBalanceWords(store.account))
          ) { ADESettingsChevron() }
        } else if let error = store.limitsError {
          ADESettingsRow(title: "Agent limits", hint: error) { ADESettingsChevron() }
        } else {
          CloudReadingRow(title: "Reading agent limits…", showsChevron: true)
        }
      }
      .buttonStyle(ADEKitRowButtonStyle())
    }
  }
}

// MARK: Loading

/// Match the dashboard's columns. The sky stays still while the shared
/// skeleton bars follow Reduce Motion and the scene's active state.
struct CloudPageSkeleton: View {
  var wide = false

  var body: some View {
    let columns = wide
      ? AnyLayout(HStackLayout(alignment: .top, spacing: 16))
      : AnyLayout(VStackLayout(alignment: .leading, spacing: 16))
    columns {
      VStack(alignment: .leading, spacing: 16) {
        credits
        VStack(alignment: .leading, spacing: 12) {
          HStack(spacing: 10) {
            ADESkeletonView(width: 28, height: 28, cornerRadius: 7)
            ADESkeletonView(height: 13).frame(maxWidth: 86)
            Spacer()
            ADESkeletonView(width: 52, height: 28, cornerRadius: 14)
          }
          ADESkeletonView(height: 13)
          ADESkeletonView(height: 10)
          ADESkeletonView(height: 10).frame(maxWidth: 180)
        }
        .adeKitCard()
      }
      computers
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Reading \(Brand.cloudName)")
  }

  private var credits: some View {
    let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
    return VStack(alignment: .leading, spacing: 16) {
      HStack(spacing: 8) {
        CloudLogo(size: 18, glow: false)
        ADESkeletonView(height: 14).frame(maxWidth: 120)
        Spacer()
        ADESkeletonView(width: 64, height: 10)
      }
      ADESkeletonView(height: 10).frame(maxWidth: 130)
      ADESkeletonView(height: 38).frame(maxWidth: 162)
      ADESkeletonView(height: 8)
      HStack(spacing: 18) {
        ForEach(0..<3, id: \.self) { _ in
          VStack(alignment: .leading, spacing: 6) {
            ADESkeletonView(height: 9).frame(maxWidth: 60)
            ADESkeletonView(height: 14).frame(maxWidth: 44)
          }
          .frame(maxWidth: .infinity, alignment: .leading)
        }
      }
      ADESkeletonView(height: 10).frame(maxWidth: 212)
    }
    .padding(16)
    .padding(.bottom, 34)
    .background { CloudSky(moon: false) }
    .clipShape(shape)
    .overlay(shape.strokeBorder(CloudBrandColor.violetLight.opacity(0.18), lineWidth: 0.75))
    .environment(\.colorScheme, .dark)
  }

  private var computers: some View {
    VStack(alignment: .leading, spacing: 0) {
      ADESkeletonView(height: 13).frame(maxWidth: 144).padding(ADEKit.inset)
      ForEach(0..<3, id: \.self) { _ in
        ADESettingsHairline()
        HStack(spacing: 12) {
          ADESkeletonView(width: 28, height: 28, cornerRadius: 7)
          VStack(alignment: .leading, spacing: 6) {
            ADESkeletonView(height: 12).frame(maxWidth: 128)
            ADESkeletonView(height: 10).frame(maxWidth: 88)
          }
          Spacer()
          ADESkeletonView(width: 48, height: 10)
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.vertical, 13)
      }
    }
    .adeKitCard(padding: nil)
  }
}

extension ADEToastMessage {
  /// The toast for the code entered right after sign-in, and for a promo code that paid (`SyncService.signInInviteOutcome`).
  static func inviteAtSignIn(_ outcome: CloudPhoneInviteOutcome) -> ADEToastMessage {
    guard outcome.ok else {
      return ADEToastMessage(text: outcome.message ?? "That code didn't work", kind: .info)
    }
    if let promo = outcome.referral?.promo {
      guard let reward = promo.reward(outcome.words) else {
        return ADEToastMessage(text: CloudPhonePromoUse.refusal, kind: .info, promoKey: promo.noticeKey)
      }
      return ADEToastMessage(text: reward.title, detail: reward.when, giftCode: promo.code, promoKey: promo.noticeKey)
    }
    switch outcome.rewardState {
    case "rewarded":
      return ADEToastMessage(text: "Your invite is added", kind: .success, detail: "You and your friend both got free \(Brand.cloudName) credits.")
    case "refused":
      return ADEToastMessage(text: "Your invite is added", kind: .info, detail: "It can't give credits on this account.")
    default:
      return ADEToastMessage(text: "Your invite is added", kind: .success, detail: "You and your friend both get free \(Brand.cloudName) credits when your first chat runs there.")
    }
  }
}
