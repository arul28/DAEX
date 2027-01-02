import SwiftUI

// The DAEX Cloud page's account switches: sponsored cards, DAEX Free Models
// and, under Pricing v3, the one Ads switch (`CloudDashboardScreen`).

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
    let does = "\(Brand.cloudName) chats can show one card during or after a reply, and an agent may suggest a sponsored tool."
    guard sponsored.granted || sponsored.toldOn else {
      return "Off. When on, free \(does)\(sponsored.gpcOff ? " \(CloudSponsoredState.gpcOffLine)" : "")"
    }
    return sponsored.ads
      ? "On.\(sponsored.toldOn || toldHere ? " They start on where you are; you can turn them off here." : "") Free \(does)"
      : "On, but none show for you now: sponsored cards run only in Free \(Brand.cloudName) chats, in supported countries."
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
/// them on every device; turning them on opens the one-time sheet, which says
/// what Gravity receives before the yes.
struct CloudFreeModelsCard: View {
  let pageAccount: CloudPhoneAccount?
  let syncService: SyncService
  @ObservedObject private var accountStore = AccountCloudStore.shared
  @State private var saving = false
  @State private var asking = false
  @State private var failure: String?

  private var state: CloudFreeModelsState? { (accountStore.account ?? pageAccount)?.freeModels }

  var body: some View {
    if let state {
      VStack(alignment: .leading, spacing: 0) {
        ADESettingsRow(title: "\(Brand.name) Free Models", symbol: "gift") {
          if state.granted || state.available {
            Toggle("\(Brand.name) Free Models", isOn: Binding(
              get: { state.granted && !saving },
              set: { on in if on { asking = true } else { turnOff() } }
            ))
            .labelsHidden()
            .tint(ADEColor.accent)
            .disabled(saving)
          } else {
            Text("Off").font(.system(size: 13)).foregroundStyle(ADEColor.textSecondary)
          }
        }
        Text(explanation(state))
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, ADEKit.inset)
          .padding(.top, -2)
          .padding(.bottom, failure == nil ? 12 : 4)
        if let ids = state.upgradeModelIds, !ids.isEmpty {
          let names = workAdeFreeModels.filter { ids.contains($0.id) }.map(\.displayName)
          if !names.isEmpty {
            Text("\(Brand.name) Plus, Pro and Max include \(names.formatted(.list(type: .and))) and 2× the daily allowance.")
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
              .padding(.horizontal, ADEKit.inset)
              .padding(.bottom, 12)
          }
        }
        // Their own daily allowance, apart from the credits. The bar reads it again while it is on screen.
        if let usage = state.usageInCards {
          WorkFreeModelsDayBar(usage: usage, syncService: syncService, hasNoBarModels: state.noBarModelIds?.isEmpty == false)
            .padding(.horizontal, ADEKit.inset)
            .padding(.bottom, 14)
        }
        if let failure {
          Text(failure)
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.danger)
            .padding(.horizontal, ADEKit.inset)
            .padding(.bottom, 12)
        }
      }
      .adeKitCard(padding: nil)
      .sheet(isPresented: $asking) {
        WorkFreeModelsGateSheet(modelId: state.modelIds.first ?? "", modelName: "") {
          if let failure = await cloudSaveFreeModelsAnswer(CloudSponsoredState.granted) { return failure }
          asking = false
          return nil
        } onReady: {
          asking = false
        } onClose: {
          asking = false
        }
      }
    }
  }

  private func explanation(_ state: CloudFreeModelsState) -> String {
    if state.granted {
      return "On. Chats using \(Brand.name) Free Models show ads. Your plan determines which models you can pick. Turning this off stops them on every device."
    }
    return state.available
      ? "Off. Chats using \(Brand.name) Free Models show ads."
      : "Not available where you are right now."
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
