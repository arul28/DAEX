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
  /// check the login on their own computer.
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
    cloudLaunches: AccountCloudLaunchStore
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
    if !isCloud || !isNewLane || cli {
      sendRefusal = nil
    } else if provider == "antigravity" {
      // A new computer cannot use a copy advertised by an older account server.
      sendRefusal = cloudDesktopSignInSentence(label: "Antigravity")
    } else if provider != "claude", let entry, entry.remoteSignIn == "desktop", cloudLaunches.carriedSignIns[entry.provider] != true {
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

// MARK: - DAEX Cloud's free default and its first message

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

  /// What a DAEX Cloud send does after `askFreeModelsIfNeeded`.
  enum FreeModelsAnswer: Equatable {
    /// Send as picked.
    case send
    /// The person said no to the ads: the same message goes on this OpenCode Zen model.
    case sendOn(modelId: String)
    /// Send nothing; the draft stays. A sentence to show, or nil (the sheet closed).
    case stop(String?)
  }

  /// The first message on a DAEX Free Model with no yes to its ads yet (the
  /// free default can pick one before the person answered): the one-time
  /// sheet asks now, through the screen's `workCloudFreeModelsAsk`. A yes is
  /// saved before the send; a no is saved and the message goes on OpenCode
  /// Zen's free model. Keep the draft if the sheet closes or the account
  /// cannot confirm access to the selected model.
  static func askFreeModelsIfNeeded(
    modelId: String,
    modelName: String,
    cloudStore: AccountCloudStore,
    cloudLaunches: AccountCloudLaunchStore,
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
    if free.locked == nil, free.granted, CloudSponsoredStore.shared.tracking == CloudSponsoredTracking.authorized {
      return .send
    }
    let answer = await workAskCloudFreeModels(modelId: modelId, modelName: modelName, into: ask)
    guard generation == cloudStore.generation else { return .stop("You signed in to another account. Try again.") }
    switch answer {
    case CloudSponsoredState.granted?:
      guard let current = cloudStore.account?.freeModels, current.lists(modelId), current.locked == nil,
            current.granted else { return .stop("Couldn't confirm Free Models access. Try again.") }
      return .send
    case CloudSponsoredState.declined?:
      guard let zen = workZenFreeDefaultModelId(listedModelIds: openCodeModelIds(cloudLaunches) ?? []) else {
        return .stop("Pick a model \(Brand.cloudName) runs.")
      }
      return .sendOn(modelId: zen)
    default:
      return .stop(nil)
    }
  }
}
