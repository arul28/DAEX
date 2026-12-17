import SwiftUI

// The ADE Cloud page's plans card (`CloudDashboardScreen`).

/// The plans side by side, each in two parts as on the website: what is
/// always free, then the month's credits and what they could buy
/// (`cloudPlanCardFacts.ts` on the desktop). The current one sits on its own
/// patch of dusk sky with a gold edge. No price, no button and no line on
/// where to change a plan (App Store 3.1.1/3.1.3): the iPhone app states facts
/// only. How many computers a plan allows is said once, under the plans.
/// Every number is the server catalog's. No disk (Pricing v2).
struct CloudPlansCard: View {
  let account: CloudPhoneAccount
  /// The catalog's sizes: a plan's hours show as time on each.
  var tiers: [CloudPhoneTier] = []
  /// A plan that just landed ("You're on Plus"): the gold edge marks the new plan.
  var newPlanId: String? = nil
  /// The account server's own read wins over the page's: a yes or no lands there first.
  @ObservedObject private var accountStore = AccountCloudStore.shared

  private struct Column: Identifiable {
    let id: String
    let label: String
    let facts: CloudPhoneAccount.PlanFacts
  }

  private var columns: [Column] {
    guard let plans = account.catalog?.plans else { return [] }
    var out: [Column] = [
      Column(id: "free", label: "Free", facts: plans.free),
      Column(id: "plus", label: "Plus", facts: plans.plus ?? plans.paid),
    ]
    if let pro = plans.pro { out.append(Column(id: "pro", label: "Pro", facts: pro)) }
    if let max = plans.max { out.append(Column(id: "max", label: "Max", facts: max)) }
    return out
  }

  var body: some View {
    ADEKitCard(title: "Plans", symbol: "square.stack.3d.up") {
      VStack(alignment: .leading, spacing: 12) {
        // Two plans a row on a phone, all four side by side on an iPad.
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 140), spacing: 8, alignment: .top)], alignment: .leading, spacing: 8) {
          ForEach(columns) { column in
            planColumn(column)
          }
        }
        howItWorks
      }
    }
  }

  /// Where the ad switch reaches this account (`sponsored` is sent), Free's
  /// Small is unlimited only with sponsored cards on, in the US (`CloudPlans.tsx`).
  private var freeSmallNeedsCards: Bool {
    (accountStore.account.map { $0.sponsored } ?? account.sponsored) != nil
  }

  private var words: CloudBalanceWords { CloudBalanceWords(account) }
  /// Pricing v3's words, from the phone's own read; nil while it doesn't reach the account.
  private var adWords: CloudAdPriceWords? { CloudAdPriceWords(accountStore.account ?? account) }

  private static let unlimitedSmall = "Unlimited Small Linux hours"

  /// The account as the server last answered it: a switch flipped here lands there first.
  private var now: CloudPhoneAccount { accountStore.account ?? account }
  private var adsOn: Bool { now.pricing.map { $0.ads.available && $0.ads.on } ?? false }

  /// What is free on the plan whatever the ads switch says. Free's Small is
  /// free only with ads on, so its line says so; where there are no ads it is
  /// one of the things the credits buy (`examples`).
  private func alwaysFree(_ column: Column) -> [String] {
    var lines: [String] = []
    if column.id != "free" {
      lines.append(Self.unlimitedSmall)
    } else if let adWords {
      if now.catalog?.freeSmallMilli == 0 {
        lines.append(Self.unlimitedSmall)
      } else if adWords.pricing.ads.available {
        lines.append("\(Self.unlimitedSmall), with ads on")
      }
    } else if !freeSmallNeedsCards {
      lines.append(Self.unlimitedSmall)
    } else if now.sponsored?.smallOutsideUS != true {
      lines.append("\(Self.unlimitedSmall), with sponsored cards on")
    }
    lines.append("\(Brand.name) on your own computers, forever")
    return lines
  }

  /// What an hour of Small costs on Free now, in thousandths; 0 when it is free.
  private var freeSmallRate: Int {
    if adsOn { return 0 }
    if let rate = now.catalog?.freeSmallMilli { return rate }
    return account.currentPlanId == "free" ? tiers.first { $0.id == "small" }?.multiplierMilli ?? 0 : 0
  }

  private var mediumRate: Int { tiers.first { $0.id == "medium" }?.atPriceNow(now.pricing).multiplierMilli ?? 0 }

  /// What uses credits by the minute, at the price now: the Mac and the iPhone, as one when they cost the same.
  private var minuteMachines: [(rate: Double, name: String)] {
    let mac = account.macOffer.map { adsOn ? $0.adCreditMilliPerMinute ?? $0.creditMilliPerMinute : $0.creditMilliPerMinute } ?? 0
    var phone = 0.0
    if account.phoneOn {
      phone = now.catalog?.phone.map { Double(adsOn ? $0.adMilliPerMinute : $0.milliPerMinute) } ?? Double(words.phoneMilliPerMinute)
    }
    if mac > 0, mac == phone { return [(mac, "Cloud Mac or iPhone")] }
    let both: [(rate: Double, name: String)] = [(mac, "Cloud Mac"), (phone, "Cloud iPhone")]
    return both.filter { $0.rate > 0 }
  }

  /// One machine each for the whole month's credits: alternatives, never a sum.
  private func examples(_ column: Column, milli: Int) -> [String] {
    func time(_ rate: Double) -> String {
      Int((Double(max(0, milli)) / rate).rounded(.down)).formatted(.number.locale(Locale(identifier: "en_US")))
    }
    var out: [String] = []
    if column.id == "free", freeSmallRate > 0 { out.append("\(time(Double(freeSmallRate))) hrs of Small Linux") }
    if mediumRate > 0 { out.append("\(time(Double(mediumRate))) hrs of Medium Linux") }
    out += minuteMachines.map { "\(time($0.rate)) min of \($0.name)" }
    return out
  }

  /// "Credits pay for time on bigger machines: 8 an hour on Medium Linux, 4 a minute on a Cloud Mac or iPhone."
  private var creditMeaning: String {
    var parts: [String] = []
    if mediumRate > 0 { parts.append("\(words.number(mediumRate)) an hour on Medium Linux") }
    parts += minuteMachines.map { "\(words.number(Int($0.rate.rounded()))) a minute on a \($0.name)" }
    let small = freeSmallRate > 0 ? " On Free, Small Linux uses \(words.number(freeSmallRate)) an hour." : ""
    return "pay for time on bigger machines: \(parts.joined(separator: ", ")).\(small) They renew every month."
  }

  /// "Free 2, Plus 3, Pro 10, Max 20"; nil from a server that sends no computer limits.
  private var computersLine: String? {
    let parts = columns.compactMap { column in column.facts.computerLimit.map { "\(column.label) \($0)" } }
    return parts.isEmpty ? nil : parts.joined(separator: ", ")
  }

  /// The one place for the explanations: what every plan includes.
  private var howItWorks: some View {
    VStack(alignment: .leading, spacing: 0) {
      howRow("infinity", adWords != nil ? "Each lane has its own computer." : (freeSmallNeedsCards ? "Unlimited Small Linux hours on paid plans, and on Free in the US with sponsored cards on and a \(Brand.cloudName) chat opened there each week." : words.smallUnlimitedSentence), adWords != nil ? "A Linux computer your agents work on. \(cloudSmallFairUseSentence)" : "Each lane has its own Linux computer your agents work on. \(cloudSmallFairUseSentence)")
      Divider().overlay(ADEKit.edge)
      howRow("clock", words.title, creditMeaning)
      Divider().overlay(ADEKit.edge)
      howRow("desktopcomputer", "Cloud computers at a time", "awake or asleep\(computersLine.map { ": \($0)" } ?? ""). Lanes and chats are unlimited: free up a lane's computer and the lane keeps its chats.")
      Divider().overlay(ADEKit.edge)
      howRow("moon.stars", "Computers sleep on their own", "a few minutes after work stops, so your \(words.unit) only go to real work.")
    }
    .background(ADEKit.track.opacity(0.45), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(ADEKit.edge, lineWidth: 0.75))
  }

  private func howRow(_ symbol: String, _ lead: String, _ rest: String) -> some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: symbol)
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(CloudBrandColor.mark)
        .frame(width: 26, height: 26)
        .background(CloudBrandColor.violet.opacity(0.14), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
      Text("\(Text(lead).fontWeight(.semibold).foregroundColor(ADEColor.textSecondary)) \(rest)")
        .font(.system(size: 12))
        .foregroundStyle(ADEColor.textMuted)
        .fixedSize(horizontal: false, vertical: true)
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 10)
  }

  private func planColumn(_ column: Column) -> some View {
    let current = column.id == account.currentPlanId
    let isNew = column.id == newPlanId
    // The plan that starts at the period end: a move down, or Free after a cancel.
    let next = !current && (account.billing?.nextPlanId == column.id || (account.billing?.cancelAtPeriodEnd == true && column.id == "free"))
    let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
    // An account from before the new plans keeps its old hours and disk until its period ends.
    let end = account.billing?.periodEnd
    let old = current && end != nil ? oldTermsHours(column) : nil
    return VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 5) {
        Text(column.label)
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(current ? CloudBrandColor.skyText : ADEColor.textPrimary)
        Spacer(minLength: 0)
        if isNew {
          planTag("New", gold: true)
        } else if current {
          planTag("Your plan", gold: true)
        } else if next, let end {
          planTag("From \(cloudDate(end))", gold: false)
        }
      }
      VStack(alignment: .leading, spacing: 5) {
        Text("Always free")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(current ? CloudBrandColor.lamp : ADEColor.success)
        ForEach(alwaysFree(column), id: \.self) { line in
          fact("checkmark", line, current: current, lines: nil)
        }
      }
      creditsPart(column, milli: old ?? column.facts.includedMilli, until: old == nil ? nil : end, current: current)
      fact("bolt", extraHoursSold(column) ? "\(words.extra) if on" : "No \(words.extra.lowercased())", current: current, quiet: !extraHoursSold(column))
    }
    .padding(12)
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    .background {
      if current {
        CloudSky(moon: false, bank: false)
      } else {
        ADEKit.track.opacity(0.35)
      }
    }
    .clipShape(shape)
    .overlay(shape.strokeBorder(current || isNew ? CloudBrandColor.lamp.opacity(0.7) : ADEKit.edge, lineWidth: isNew ? 1.5 : 0.75))
    .accessibilityElement(children: .combine)
    .accessibilityLabel(accessibilityLabel(column, current: current, isNew: isNew))
  }

  private func planTag(_ text: String, gold: Bool) -> some View {
    Text(text)
      .font(.system(size: 10.5, weight: .medium))
      .foregroundStyle(gold ? CloudBrandColor.lamp : ADEColor.textSecondary)
      .lineLimit(1)
      .padding(.horizontal, 7)
      .frame(height: 19)
      .background(gold ? CloudBrandColor.lamp.opacity(0.13) : Color.clear, in: Capsule())
      .overlay(Capsule().strokeBorder(gold ? CloudBrandColor.lamp.opacity(0.45) : ADEKit.edge, lineWidth: 0.75))
      .fixedSize()
  }

  /// The month's credits and what they could buy: the only part the ads switch changes.
  private func creditsPart(_ column: Column, milli: Int, until: Double?, current: Bool) -> some View {
    let lines = examples(column, milli: milli)
    let strong = current ? CloudBrandColor.skyText : ADEColor.textPrimary
    let soft = current ? CloudBrandColor.skyText2 : ADEColor.textSecondary
    return VStack(alignment: .leading, spacing: 3) {
      Text("\(words.number(milli)) \(words.unit)")
        .font(.system(size: 17, weight: .semibold))
        .foregroundStyle(strong)
        .lineLimit(1)
        .minimumScaleFactor(0.7)
      Text("\(until.map { "until \(cloudDate($0))" } ?? "a month"), \(column.id == "free" && freeSmallRate > 0 ? "for cloud machines" : "for bigger machines")")
        .font(.system(size: 12))
        .foregroundStyle(soft)
      if !lines.isEmpty {
        Text("Spend them on any mix, e.g.")
          .font(.system(size: 11.5))
          .foregroundStyle(current ? CloudBrandColor.skyText2 : ADEColor.textMuted)
          .padding(.top, 4)
        ForEach(Array(lines.enumerated()), id: \.element) { index, line in
          HStack(alignment: .firstTextBaseline, spacing: 5) {
            Text("•")
            Text("\(line)\(index < lines.count - 1 ? ", or" : "")")
          }
          .font(.system(size: 12))
          .foregroundStyle(strong)
        }
      }
    }
    .fixedSize(horizontal: false, vertical: true)
    .padding(9)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(current ? Color.white.opacity(0.08) : CloudBrandColor.violet.opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
  }

  private func fact(_ symbol: String, _ text: String, current: Bool, quiet: Bool = false, lines: Int? = 2) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 7) {
      Image(systemName: symbol)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(current ? CloudBrandColor.lamp : CloudBrandColor.mark)
        .frame(width: 14)
      Text(text)
        .font(.system(size: 12))
        .foregroundStyle(current ? CloudBrandColor.skyText2 : (quiet ? ADEColor.textMuted : ADEColor.textSecondary))
        .lineLimit(lines)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  /// The paid plan's hours this period when they aren't the table's (old terms), else nil.
  private func oldTermsHours(_ column: Column) -> Int? {
    guard account.plan == "paid", account.billing?.notice != "past_due" else { return nil }
    let included = account.hours.includedMilli
    return included > 0 && included != column.facts.includedMilli ? included : nil
  }

  /// Extra hours are sold on the plan: the catalog's price is set (never
  /// shown), else every plan but Free, as older servers had it.
  private func extraHoursSold(_ column: Column) -> Bool {
    if let cents = column.facts.extraHourCents { return cents > 0 }
    return column.id != "free"
  }

  private func accessibilityLabel(_ column: Column, current: Bool, isNew: Bool) -> String {
    let old = current ? oldTermsHours(column) : nil
    let milli = old ?? column.facts.includedMilli
    var parts = ["always free: \(alwaysFree(column).joined(separator: "; "))"]
    if old != nil, let end = account.billing?.periodEnd {
      parts.append(words.number(milli) + " " + words.until(cloudDate(end)))
    } else {
      parts.append(words.planSentence(milli))
    }
    let lines = examples(column, milli: milli)
    if !lines.isEmpty { parts.append("for example \(lines.joined(separator: ", or "))") }
    parts.append(extraHoursSold(column) ? "\(words.extra.lowercased()) if on" : "no \(words.extra.lowercased())")
    return "\(column.label)\(current ? ", your plan" : "")\(isNew ? ", new" : ""): \(parts.joined(separator: ", "))"
  }

}

/// "Sponsored cards" (`CloudPlans.tsx` add-on): the account's answer to the
/// one-time question, on every device at once. Shown only while the server's
/// switch reaches the account (`sponsored.ads`). Flipping it saves the answer
/// on the account server (account token, no machine).
struct CloudSponsoredCard: View {
  /// The account as this page read it; the account server's own read wins.
  let pageAccount: CloudPhoneAccount?
  @ObservedObject private var accountStore = AccountCloudStore.shared
  @State private var saving = false
  @State private var error: String?
  /// The server's answer to this page's save, for a page whose account came
  /// through a computer (the account store then has no account to update).
  @State private var saved: CloudSponsoredState?
  /// This card showed the notice that cards are on: its words stay while the page is open, after the save made it a yes.
  @State private var toldHere = false
  /// Half of this card is on screen: only then is it the notice that cards are on.
  @State private var onScreen = false
  @ObservedObject private var sponsoredStore = CloudSponsoredStore.shared
  /// Turning cards on after a no asks once more (`CloudSponsoredState.confirmYes`).
  @State private var confirming = false
  /// The account the second confirm was opened for (`AccountCloudStore.generation`).
  @State private var confirmGeneration = 0
  /// Where the switch is going while its save runs, so it doesn't snap back before the answer.
  @State private var pendingOn: Bool?

  /// The shared account's answer wins even when it is none (the switch went off).
  private var sponsored: CloudSponsoredState? {
    if let account = accountStore.account { return account.sponsored }
    return saved ?? pageAccount?.sponsored
  }

  var body: some View {
    // Also once said yes where none show (a paid plan, another country), so it can be taken back.
    if let sponsored, sponsored.ads || sponsored.granted {
      VStack(alignment: .leading, spacing: 0) {
        ADESettingsRow(title: "Sponsored cards", symbol: "megaphone") {
          Toggle("Sponsored cards", isOn: Binding(
            // Where cards start on, they read on before any answer (this card is then the notice).
            // On while the second confirm is up, so the switch doesn't snap back under it.
            get: { pendingOn ?? (sponsored.granted || sponsored.toldOn || confirming) },
            set: { on in
              if on, sponsored.confirmYes {
                confirmGeneration = AccountCloudStore.shared.generation
                confirming = true
              } else {
                save(on ? CloudSponsoredState.granted : CloudSponsoredState.declined)
              }
            }
          ))
          .labelsHidden()
          .tint(ADEColor.accent)
          .disabled(saving)
        }
        // Under the switch: what the cards are, what Small costs with this answer, then what Gravity gets.
        VStack(alignment: .leading, spacing: 8) {
          Text(stateLine(sponsored))
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
          if let small = smallNote(sponsored, unit: CloudBalanceWords(accountStore.account ?? pageAccount).unit) {
            Label {
              Text(small.text).fixedSize(horizontal: false, vertical: true)
            } icon: {
              Image(systemName: small.free ? "infinity" : "creditcard").font(.system(size: 11, weight: .semibold))
            }
            .font(.system(size: 12.5))
            .foregroundStyle(small.free ? ADEColor.accent : ADEColor.textSecondary)
          }
          if sponsored.ads || !(sponsored.granted || sponsored.toldOn) {
            Text(LocalizedStringKey("\(CloudSponsoredState.sends) [How it works](https://daex.dev/privacy#sponsored)"))
              .font(.system(size: 11.5))
              .foregroundStyle(ADEColor.textMuted)
              .tint(ADEColor.accent)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.top, -2)
        .padding(.bottom, 12)
        if let error {
          Text(error)
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.danger)
            .padding(.horizontal, ADEKit.inset)
            .padding(.bottom, 10)
        }
      }
      .adeKitCard(padding: nil)
      .alert("Turn on sponsored cards?", isPresented: $confirming) {
        Button("Turn on") { save(CloudSponsoredState.granted, confirmed: true, since: confirmGeneration) }
        Button("Keep them off", role: .cancel) {}
      } message: {
        Text(CloudSponsoredState.turnOnConfirm)
      }
      // Seen here, the notice that cards are on is saved as the account's yes, as in a chat.
      .onScrollVisibilityChange(threshold: 0.5) { onScreen = $0 }
      .task(id: "\(sponsored.toldOn)|\(onScreen)|\(sponsoredStore.appActive)") {
        guard sponsored.toldOn, onScreen, sponsoredStore.appActive else { return }
        toldHere = true
        sponsoredStore.noteNoticeShown()
      }
    }
  }

  /// What Free's Small costs with this answer, from the server's flags: free
  /// with cards on in the US, credits with them off, outside the US, or a week
  /// after the last chat opened there (`CloudPlans.tsx` `sponsoredSmallNote`).
  private func smallNote(_ sponsored: CloudSponsoredState, unit: String) -> (free: Bool, text: String)? {
    if sponsored.smallOutsideUS {
      return (false, "Small computers use your \(unit) outside the US: sponsored cards keep them free only in the US.")
    }
    guard sponsored.smallUsesHoursWithoutCards else { return nil }
    guard sponsored.granted || sponsored.toldOn else { return (false, "Small computers use your \(unit) while sponsored cards are off.") }
    if sponsored.smallNeedsLook {
      return (false, "Small computers use your \(unit) until you open a \(Brand.cloudName) chat in the US: none was opened there in the last 7 days.")
    }
    return sponsored.ads ? (true, "Your Small computers are free while sponsored cards are on.") : nil
  }

  private func stateLine(_ sponsored: CloudSponsoredState) -> String {
    // What the cards do, as the chat's question and notice say it (`CloudPlans.tsx` `SPONSORED_SETTINGS_DO`).
    let does = "\(Brand.cloudName) chats can show one card under a finished reply, and an agent may suggest a sponsored tool."
    guard sponsored.granted || sponsored.toldOn else {
      return "Off. When on, free \(does)\(sponsored.gpcOff ? " \(CloudSponsoredState.gpcOffLine)" : "")"
    }
    return sponsored.ads
      ? "On.\(sponsored.toldOn || toldHere ? " They start on where you are; you can turn them off here." : "") Free \(does)"
      : "On, but none show for you now: sponsored cards run only in Free \(Brand.cloudName) chats, in the countries Gravity serves."
  }

  private func save(_ consent: String, confirmed: Bool = false, since: Int? = nil) {
    guard !saving else { return }
    saving = true
    pendingOn = consent == CloudSponsoredState.granted
    error = nil
    Task {
      // `noticeSeen`: this card shows when the phone's own account read is missing, and the
      // server keeps it only for a Pricing v3 account. Without it, a yes here leaves the notice
      // unseen and the first computer runs at the full price.
      switch await cloudSaveSponsoredConsent(consent, confirmed: confirmed, since: since, noticeSeen: true) {
      case .success(let state): saved = state
      case .failure(let failure): error = failure.message
      }
      saving = false
      pendingOn = nil
    }
  }
}

/// DAEX Free Models' own switch, apart from sponsored cards: on is the
/// account's yes (`CloudFreeModelsState.consent`). Turning it off here stops
/// them on every device; turning them on is the one-time sheet in the model
/// picker, which says what Gravity receives before the yes.
struct CloudFreeModelsCard: View {
  let pageAccount: CloudPhoneAccount?
  @ObservedObject private var accountStore = AccountCloudStore.shared
  @State private var saving = false
  @State private var failure: String?

  private var state: CloudFreeModelsState? { (accountStore.account ?? pageAccount)?.freeModels }

  var body: some View {
    if let state {
      VStack(alignment: .leading, spacing: 0) {
        ADESettingsRow(title: "\(Brand.name) Free Models", symbol: "gift") {
          if state.granted {
            Toggle("\(Brand.name) Free Models", isOn: Binding(
              get: { !saving },
              set: { on in if !on { turnOff() } }
            ))
            .labelsHidden()
            .tint(ADEColor.accent)
            .disabled(saving)
          } else {
            Text("Off").font(.system(size: 13)).foregroundStyle(ADEColor.textSecondary)
          }
        }
        Text(state.granted
          ? "On. Free models in the model picker, on any computer and any plan; each chat that uses one shows an ad. Turning this off stops them on every device."
          : "Off. To turn them on, pick one of them in the model picker.")
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, ADEKit.inset)
          .padding(.top, -2)
          .padding(.bottom, failure == nil ? 12 : 4)
        if let failure {
          Text(failure)
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.danger)
            .padding(.horizontal, ADEKit.inset)
            .padding(.bottom, 12)
        }
      }
      .adeKitCard(padding: nil)
    }
  }

  private func turnOff() {
    saving = true
    failure = nil
    Task { @MainActor in
      if case .failure(let error) = await cloudSaveFreeModelsConsent(CloudSponsoredState.declined, termsVersion: nil) {
        failure = error.message
      }
      saving = false
    }
  }
}

/// "Turn on ads" under the out-of-credits refusal: the Settings switch's yes, with its
/// confirm when the server asks (`confirmYes`). The save reads the account again, so the
/// refusal lifts with it. An account call: no machine, no pin.
struct CloudTurnOnAdsButton: View {
  @ObservedObject private var accountStore = AccountCloudStore.shared
  @State private var saving = false
  @State private var confirming = false
  /// The account the confirm was opened for (`AccountCloudStore.generation`).
  @State private var confirmGeneration = 0
  @State private var failure: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Button {
        ADEHaptics.light()
        if accountStore.account?.sponsored?.confirmYes == true {
          confirmGeneration = accountStore.generation
          confirming = true
        } else {
          save(confirmed: false, since: nil)
        }
      } label: {
        if saving {
          ProgressView().controlSize(.small)
        } else {
          Text(CloudAdPriceWords.turnOnAds)
        }
      }
      .buttonStyle(ADEKitButtonStyle())
      .disabled(saving)
      .accessibilityIdentifier("Cloud.TurnOnAds")
      if let failure {
        Text("Couldn't turn on ads. \(failure)")
          .font(.caption)
          .foregroundStyle(ADEColor.warning)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .alert(CloudAdPriceWords.confirmTitle, isPresented: $confirming) {
      Button(CloudAdPriceWords.turnOnAds) { save(confirmed: true, since: confirmGeneration) }
      Button(CloudAdPriceWords.keepAdsOff, role: .cancel) {}
    } message: {
      Text(CloudAdPriceWords.dataLine)
    }
  }

  private func save(confirmed: Bool, since: Int?) {
    guard !saving else { return }
    saving = true
    failure = nil
    Task {
      if case .failure(let error) = await cloudSaveSponsoredConsent(CloudSponsoredState.granted, confirmed: confirmed, since: since, noticeSeen: true) {
        failure = error.message
      }
      saving = false
    }
  }
}

/// Pricing v3's one switch for the account: "Ads",
/// the plan's sentence, then the full-price rule and the data line. It sits
/// under the credits on the DAEX Cloud page because it changes every price
/// below it. Off is one tap with no dialog; on asks a second time only when
/// the server says so (`confirmYes`). Either answer counts as the notice
/// seen. Shown only where ads exist for this phone (`pricing.ads.available`).
/// Ads that start on and weren't answered yet read as on, as the first-chat
/// notice says: the card asks that notice's question (Keep ads, Turn off ads)
/// instead of a switch, and either answer brings the switch back.
/// An account call: no machine, no pin.
struct CloudAdsCard: View {
  @ObservedObject private var accountStore = AccountCloudStore.shared
  @State private var saving = false
  @State private var error: String?
  /// Where the switch is going while its save runs, so it doesn't snap back before the answer.
  @State private var pendingOn: Bool?
  @State private var confirming = false
  /// The account the second confirm was opened for (`AccountCloudStore.generation`).
  @State private var confirmGeneration = 0
  /// The notice's answer is out: its card stays until the account read after it lands.
  @State private var answeringNotice = false

  var body: some View {
    if let words = CloudAdPriceWords(accountStore.account), words.pricing.ads.available {
      // Ads that start on and weren't answered yet show as on, as the first-chat notice says,
      // and the card asks the notice's question instead of showing a switch that reads off.
      if words.pricing.ads.startsOn && !words.pricing.ads.noticeSeen || answeringNotice {
        noticeAnswer(words)
      } else {
        switchCard(words, on: pendingOn ?? words.pricing.ads.on)
      }
    }
  }

  /// "Keep ads" (primary) and "Turn off ads": the first-chat notice's answer, saved the same way.
  private func noticeAnswer(_ words: CloudAdPriceWords) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      ADESettingsRow(title: CloudAdPriceWords.switchLabel, symbol: "megaphone") { EmptyView() }
      VStack(alignment: .leading, spacing: 8) {
        Text(words.noticeTitle)
          .font(.system(size: 13.5, weight: .medium))
          .foregroundStyle(ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
        HStack(spacing: 8) {
          Button(words.noticeKeep) { answerNotice(CloudSponsoredState.notice) }
            .buttonStyle(ADEKitButtonStyle(prominent: true))
            .accessibilityIdentifier("Cloud.Ads.Keep")
          Button(CloudAdPriceWords.turnOffAds) { answerNotice(CloudSponsoredState.declined) }
            .buttonStyle(ADEKitButtonStyle())
            .accessibilityIdentifier("Cloud.Ads.TurnOff")
        }
        .disabled(saving)
        Text(CloudAdPriceWords.switchNote)
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        Text(LocalizedStringKey("\(CloudAdPriceWords.dataLine) [How it works](https://daex.dev/privacy#sponsored)"))
          .font(.system(size: 11.5))
          .foregroundStyle(ADEColor.textMuted)
          .tint(ADEColor.accent)
          .fixedSize(horizontal: false, vertical: true)
        if let error {
          Text(error)
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.danger)
        }
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.top, -2)
      .padding(.bottom, 12)
    }
    .adeKitCard(padding: nil)
  }

  private func answerNotice(_ consent: String) {
    guard !saving else { return }
    saving = true
    answeringNotice = true
    error = nil
    let generation = AccountCloudStore.shared.generation
    Task {
      switch await cloudSaveSponsoredConsent(consent, since: generation, noticeSeen: true) {
      case .failure(let failure): error = failure.message
      case .success:
        // One answer for the account: the first-chat notice doesn't ask again.
        if generation == AccountCloudStore.shared.generation { CloudSponsoredStore.shared.noteAdsNoticeAnswered() }
      }
      saving = false
      answeringNotice = false
    }
  }

  private func switchCard(_ words: CloudAdPriceWords, on: Bool) -> some View {
      VStack(alignment: .leading, spacing: 0) {
        ADESettingsRow(title: CloudAdPriceWords.switchLabel, symbol: "megaphone") {
          Toggle(CloudAdPriceWords.switchLabel, isOn: Binding(
            get: { on || confirming },
            set: { turnOn in
              if turnOn, accountStore.account?.sponsored?.confirmYes == true {
                confirmGeneration = AccountCloudStore.shared.generation
                confirming = true
              } else {
                save(turnOn ? CloudSponsoredState.granted : CloudSponsoredState.declined)
              }
            }
          ))
          .labelsHidden()
          .tint(ADEColor.accent)
          .disabled(saving)
          .accessibilityIdentifier("Cloud.Ads.Switch")
        }
        VStack(alignment: .leading, spacing: 8) {
          Text(words.offer(on: on))
            .font(.system(size: 13.5, weight: .medium))
            .foregroundStyle(ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
          Text(CloudAdPriceWords.switchNote)
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
          Text(LocalizedStringKey("\(CloudAdPriceWords.dataLine) [How it works](https://daex.dev/privacy#sponsored)"))
            .font(.system(size: 11.5))
            .foregroundStyle(ADEColor.textMuted)
            .tint(ADEColor.accent)
            .fixedSize(horizontal: false, vertical: true)
          if let error {
            Text(error)
              .font(.system(size: 12))
              .foregroundStyle(ADEColor.danger)
          }
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.top, -2)
        .padding(.bottom, 12)
      }
      .adeKitCard(padding: nil)
      .alert(CloudAdPriceWords.confirmTitle, isPresented: $confirming) {
        Button(CloudAdPriceWords.turnOnAds) { save(CloudSponsoredState.granted, confirmed: true, since: confirmGeneration) }
        Button(CloudAdPriceWords.keepAdsOff, role: .cancel) {}
      } message: {
        Text(CloudAdPriceWords.dataLine)
      }
  }

  private func save(_ consent: String, confirmed: Bool = false, since: Int? = nil) {
    guard !saving else { return }
    saving = true
    pendingOn = consent == CloudSponsoredState.granted
    error = nil
    Task {
      // The save reads the account again before it returns, so every price on the page changes at once.
      if case .failure(let failure) = await cloudSaveSponsoredConsent(consent, confirmed: confirmed, since: since, noticeSeen: true) {
        error = failure.message
      }
      saving = false
      pendingOn = nil
    }
  }
}
