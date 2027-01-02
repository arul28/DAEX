import SwiftUI

/// What picking DAEX Cloud means for one new chat, on Work's new chat and in
/// the Hub alike: the computer a new lane starts, what it runs on, the size
/// a start asks for, and why Send is off.
@MainActor
struct NewChatCloudPick {
  /// The computer a new lane starts (the Run on sheet's sizes);
  /// nil unless DAEX Cloud is picked and the lane is new.
  let choice: CloudComputerChoice?
  /// What the start runs on, as far as the phone knows.
  let startSize: CloudStartSize
  /// A fresh computer may need a desktop-only sign-in. Existing lanes
  /// check the login on their own computer. Antigravity can sign in during
  /// launch even when an older catalog says `desktop`.
  let sendRefusal: String?
  /// Why the picked model can't run on a Mac, while the Mac is picked.
  let macRefusal: String?
  /// The start asks for a DAEX Cloud Mac.
  let onMac: Bool
  /// What a start through the account asks for: the Mac, or a new lane's
  /// Linux size (an existing lane keeps its computer's).
  let os: String?
  let sizeId: String?
  let sizeChoice: String?

  /// A kept lane whose branch the phone doesn't know can't start a new computer here.
  static let unknownBranchRefusal = "This lane's branch is unknown. Start it from Lanes."

  init(
    isCloud: Bool,
    isNewLane: Bool,
    cli: Bool,
    provider: String,
    mac: Binding<Bool>,
    sizeId pickedSizeId: Binding<String>,
    sizePicked: Binding<Bool>,
    cloudStore: AccountCloudStore,
    cloudLaunches: AccountCloudLaunchStore,
    // A saved API connection needs no sign-in of its agent.
    onApiConnection: Bool = false
  ) {
    let account = cloudStore.account
    let entry = cloudLaunches.catalog?.providers.first { $0.provider == provider }
    let offer = isCloud && isNewLane ? account?.macOffer : nil
    let macRefusal = mac.wrappedValue ? offer.flatMap { offer in
      CloudMacWords.providerRefusal(offer, provider: provider, cli: cli, label: entry?.label)
    } : nil
    let onMac = mac.wrappedValue && offer != nil
    self.macRefusal = macRefusal
    self.onMac = onMac
    if onMac {
      startSize = .usesCredits
    } else if isCloud, isNewLane, sizePicked.wrappedValue {
      startSize = cloudStartSize(tierId: pickedSizeId.wrappedValue)
    } else {
      // The default may still start bigger on the server (`startSizeOf`).
      startSize = .unknown
    }
    if !isCloud || !isNewLane || cli || onApiConnection {
      sendRefusal = nil
    } else if provider != "claude", provider != "antigravity", let entry, entry.remoteSignIn == "desktop", cloudLaunches.carriedSignIns[entry.provider] != true {
      sendRefusal = cloudDesktopSignInSentence(label: entry.label)
    } else {
      sendRefusal = nil
    }
    os = onMac ? "mac" : nil
    sizeId = onMac || !isNewLane ? nil : pickedSizeId.wrappedValue
    sizeChoice = onMac || !isNewLane ? nil : (sizePicked.wrappedValue ? "picked" : "default")
    // The size sits behind the Run on pill, so a new person meets no size
    // question before the first message: Small until picked.
    choice = isCloud && isNewLane
      ? CloudComputerChoice(
          offer: offer,
          tiers: cloudPhoneTiers(account?.catalog),
          mac: mac,
          sizeId: pickedSizeId,
          sizePicked: sizePicked,
          words: CloudBalanceWords(account),
          leftMilli: account?.displayHoursLeftMilli,
          refusal: macRefusal,
          ad: cli ? nil : CloudAdPriceWords(account),
          loading: account == nil
        )
      : nil
  }
}

// MARK: - DAEX Cloud's free default, and a send on a DAEX Free Model

extension NewChatCloudPick {
  /// The OpenCode models DAEX Cloud lists for this account (its free models
  /// among them); nil before the list is read.
  static func openCodeModelIds(_ cloudLaunches: AccountCloudLaunchStore) -> [String]? {
    cloudLaunches.catalog?.providers.first { $0.provider == "opencode" }?.models.map(\.id)
  }

  /// DAEX Cloud's free default for a new chat, from the account only (its
  /// DAEX Cloud sign-ins, its `freeModels`, DAEX Cloud's list), never a
  /// computer: nil while anything is signed in there or it isn't known. The
  /// account state not read yet is not known either: it would read as Zen.
  static func freeDefaultModelId(cloudStore: AccountCloudStore, cloudLaunches: AccountCloudLaunchStore) -> String? {
    guard workCloudNothingSignedIn(WorkCloudSignInFacts(cloudLaunches.accountSignIns)) == true,
          let listed = openCodeModelIds(cloudLaunches), let account = cloudStore.account
    else { return nil }
    return workCloudFreeDefaultModelId(freeModels: account.freeModels, listedModelIds: listed)
  }

  /// Whether a new-chat composer moves to `pick`, the free default DAEX chose
  /// (Work and the Hub alike): only with nothing starting, in Chat, with no
  /// model or harness the person picked on this screen, and not over a free
  /// model they already had. `onFreeDefault`: the composer still runs the free
  /// default chosen before, which a newer one replaces.
  static func takesFreeDefault(
    _ pick: String,
    modelId: String,
    onFreeDefault: Bool,
    pickedByPerson: Bool,
    hasHarness: Bool,
    busy: Bool,
    sessionMode: WorkNewSessionMode
  ) -> Bool {
    !busy && sessionMode == .chat && !pickedByPerson && !hasHarness
      && (onFreeDefault || !workIsFreeModel(modelId))
      && !(onFreeDefault && modelId == pick)
  }

  /// What a send does after `askFreeModelsIfNeeded`.
  enum FreeModelsAnswer: Equatable {
    /// Send as picked.
    case send
    /// The person left tracking off and picked OpenCode Zen: the same message goes on this model.
    case sendOn(modelId: String)
    /// Ads are off: send nothing and switch nothing. The draft stays, under `WorkFreeModelsAdsOffCard`.
    case adsOff
    /// Send nothing; the draft stays. A sentence to show, or nil (the sheet closed).
    case stop(String?)
  }

  /// Before a send on a DAEX Free Model (a new chat's, on DAEX Cloud or a
  /// computer, and an open chat's): `workFreeModelsSendStep`, with the sheet
  /// through the screen's `workCloudFreeModelsAsk`. A yes is saved before the
  /// send. A no is saved and sends nothing, and the next Send only says so;
  /// `turningOn` asks again. Keep the draft if the sheet closes or the account
  /// cannot confirm access to the selected model. `zenModelId`: OpenCode Zen's
  /// free model where this chat runs.
  @MainActor
  static func askFreeModelsIfNeeded(
    modelId: String,
    modelName: String,
    turningOn: Bool = false,
    cloudStore: AccountCloudStore,
    zenModelId: () -> String?,
    into ask: Binding<WorkCloudFreeModelsAsk?>
  ) async -> FreeModelsAnswer {
    guard workIsAdeFreeModel(modelId) else { return .send }
    let generation = cloudStore.generation
    // The picker can predate a change to consent on another device.
    guard let client = await SyncMenuSafePublisher.shared.service.cloudServerClient(),
          generation == cloudStore.generation,
          let account = await cloudStore.readAccountForPage(client),
          generation == cloudStore.generation else {
      return .stop("Couldn't check Free Models access. Check your account and try again.")
    }
    guard let free = account.freeModels, free.lists(modelId) else {
      return .stop("This model is unavailable. Pick another model to send your message.")
    }
    let sponsored = CloudSponsoredStore.shared
    sponsored.refreshTracking()
    var step = workFreeModelsSendStep(free, tracking: sponsored.tracking, turningOn: turningOn)
    if step == .askTracking {
      // Only Apple's question is left: no sheet of ours before it. A no to it opens the recovery sheet.
      await sponsored.askTrackingOnce()
      guard generation == cloudStore.generation else { return .stop(Self.otherAccountRefusal) }
      step = workFreeModelsSendStep(free, tracking: sponsored.tracking, turningOn: turningOn)
    }
    switch step {
    case .send: return .send
    case .adsOff: return .adsOff
    case .askTracking, .sheet: break
    }
    let answer = await workAskCloudFreeModels(modelId: modelId, modelName: modelName, turningOn: turningOn, into: ask)
    guard generation == cloudStore.generation else { return .stop(Self.otherAccountRefusal) }
    switch answer {
    case .granted:
      guard let current = cloudStore.account?.freeModels, current.lists(modelId), current.locked == nil,
            current.granted else { return .stop("Couldn't confirm Free Models access. Try again.") }
      return .send
    case .declined:
      return .adsOff
    case .openCodeZen:
      guard let zen = zenModelId() else { return .stop("Pick a model \(Brand.cloudName) runs.") }
      return .sendOn(modelId: zen)
    case nil:
      return .stop(nil)
    }
  }

  private static let otherAccountRefusal = "You signed in to another account. Try again."

  /// OpenCode Zen's free model for a new chat: one DAEX Cloud lists, or a computer's.
  static func zenModelId(onCloud: Bool, cloudLaunches: AccountCloudLaunchStore) -> String? {
    onCloud ? workZenFreeDefaultModelId(listedModelIds: openCodeModelIds(cloudLaunches) ?? []) : workFreeModelFallbackDefaultId
  }
}
