import GravitySDK
import SwiftUI

#if DEBUG
/// Fixture screens for screenshots on any device and fold, with no machine:
///
/// - `-adePreviewScreen duo-cloud`: the ADE Cloud page (the dashboard), for
///   an iPhone tester: the credits bar split Computers / iPhone, and the
///   tester provider pick (Debug and Beta builds only);
/// - `duo-cloud-upgraded`: the page a moment after a checkout from Free ("You're on Plus");
/// - `duo-cloud-invite`: the invite card (link, Copy, Share, counts, the code box);
/// - `duo-cloud-limits`: the always-allowed list on the page; `-sheet`: over a chat;
/// - `duo-cloud-machine`: one computer (what uses its disk);
/// - `duo-providers-cloud`: Settings › Providers with ADE Cloud as the place;
/// - `duo-provider-signin`: the sign-in sheet at its approve step;
/// - `duo-cloud-tier-request`: an agent's size request in its chat, with its buttons;
/// - `duo-cloud-tier-request-untold`: two that leave out the size the computer has now, one of a computer the phone knows;
/// - `duo-cloud-idle[-scout]`: a computer that is deleted soon because nobody
///   uses it; `-scout`: a scout's own computer beside it.
/// - `duo-cloud-held-<kind>[-why|-nolane|-machine|-old]`: a computer the idle
///   cleanup kept (ADE-223), see `idleHeldView`.
/// - `duo-cloud-mac`: the page with the DAEX Cloud Mac offered and a Mac lane in
///   each state (on, waiting for a Mac, stopped, couldn't start, drive lost);
/// - `duo-cloud-mac-machine`: a stopped Mac's own page.
/// - `duo-cloud-cards-<cloud|ask|multi|apple>`: the cards that ask for something
///   above the prompt box, several on one page (`WorkPromptCard.swift`).
/// - `duo-cloud-no-github`: the page for a Free account whose free credits
///   wait on GitHub (the server sends 0 of them): the connect card.
enum CloudPreviews {
  static let names: Set<String> = [
    "duo-cloud", "duo-cloud-sizes", "duo-cloud-new-computer", "duo-cloud-mac-new-computer", "duo-cloud-move-kept", "duo-cloud-move-kept-settings", "duo-cloud-upgraded", "duo-cloud-invite", "duo-cloud-limits", "duo-cloud-limits-sheet", "duo-cloud-computer-limit", "duo-cloud-machine", "duo-providers-cloud", "duo-provider-signin", "duo-cloud-tier-request", "duo-cloud-tier-request-untold",
    "duo-cloud-sponsored-consent", "duo-cloud-sponsored-small", "duo-cloud-sponsored-notice", "duo-cloud-sponsored-again", "duo-cloud-sponsored-ad", "duo-cloud-sponsored-pick", "duo-cloud-sponsored-settings", "duo-cloud-sponsored-settings-gpc", "duo-cloud-sponsored-settings-lapsed", "duo-cloud-sponsored-settings-abroad",
    "duo-cloud-sponsored-ad-below", "duo-cloud-sponsored-ad-above-prompt", "duo-cloud-sponsored-ad-inline",
    "duo-cloud-sponsored-ad-question", "duo-cloud-sponsored-ad-midturn",
    "duo-cloud-sponsored-asleep-question", "duo-cloud-sponsored-asleep-approval",
    "duo-cloud-mac", "duo-cloud-mac-machine", "duo-cloud-no-github",
    "duo-cloud-lane-approval", "duo-cloud-lane-approval-mac", "duo-cloud-lane-approval-iphone",
  ]

  /// The three sponsored formats, each in the real chat screen (transcript,
  /// turn-end line, prompt box) over the same fixture turn and ad.
  private static let sponsoredFormatScreens: [String: CloudSponsoredFormat] = [
    "duo-cloud-sponsored-ad-below": .belowReply,
    "duo-cloud-sponsored-ad-above-prompt": .abovePrompt,
    "duo-cloud-sponsored-ad-inline": .inline,
    // The turn ended with its question still open: no card while it waits on the person.
    "duo-cloud-sponsored-ad-question": .belowReply,
    // The phone holds only the newest window (a sleeping computer's newest saved part): the request is older.
    "duo-cloud-sponsored-ad-midturn": .belowReply,
    // A card open in a chat whose computer sleeps: it takes the answer, which wakes the computer.
    "duo-cloud-sponsored-asleep-question": .belowReply,
    "duo-cloud-sponsored-asleep-approval": .belowReply,
  ]

  @MainActor static func view(_ name: String) -> AnyView? {
    if name.hasPrefix("duo-cloud-cards-") { return AnyView(WorkPromptCardsFixture(set: String(name.dropFirst("duo-cloud-cards-".count)))) }
    if name.hasPrefix("duo-cloud-v3-") { return pricingV3View(name) }
    if name.hasPrefix("duo-cloud-held-") { return idleHeldView(name) }
    if name == "duo-cloud-idle" { return idleDeletingView() }
    if name == "duo-cloud-idle-scout" { return idleDeletingView(withScout: true) }
    if name.hasPrefix("duo-cloud-promo-") { return promoView(name) }
    guard names.contains(name) else { return nil }
    let sync = SyncService.shared ?? SyncService()
    switch name {
    case "duo-providers-cloud":
      guard let status = signInsFixture() else { return nil }
      return AnyView(ProvidersCloudFixture(syncService: sync, status: status))
    case "duo-provider-signin":
      let controller = WorkProviderSignInController(
        fixtureProvider: "codex",
        phase: .waiting,
        url: "https://auth.openai.com/codex/device",
        deviceCode: "WXYZ-1234"
      )
      return AnyView(ProviderSignInSheet(fixture: controller, machineName: "Mac Studio", expected: "arul@example.com"))
    case "duo-cloud-tier-request":
      return AnyView(CloudTierRequestChatFixture())
    case "duo-cloud-tier-request-untold":
      return AnyView(CloudTierRequestChatFixture(untold: true))
    default:
      break
    }
    // Settings where Small uses credits (cards off, away, outside the US): the catalog rates Small as the server would.
    let smallCosts = ["duo-cloud-sponsored-settings-gpc", "duo-cloud-sponsored-settings-lapsed", "duo-cloud-sponsored-settings-abroad"].contains(name)
    var json = smallCosts ? listJSON().replacingOccurrences(of: #""multiplierMilli":0,"tier":"small""#, with: #""multiplierMilli":500,"tier":"small""#) : listJSON()
    if name.hasPrefix("duo-cloud-mac") { json = withMacJSON(json) }
    if name == "duo-cloud-no-github" { json = withNoGitHubJSON(json) }
    guard let list = try? JSONDecoder().decode(CloudPhoneList.self, from: Data(json.utf8)) else { return nil }
    let alwaysAllow = [
      CloudAgentAlwaysAllowRule(
        id: "project:linux:github.com/acme/widgets",
        scope: "project",
        os: "linux",
        target: "github.com/acme/widgets",
        label: "acme/widgets",
        createdAt: 1_790_812_800_000
      ),
      CloudAgentAlwaysAllowRule(
        id: "scout:mac:bot_aaaaaaaaaaaaaaaaaaaaaaaaaa",
        scope: "scout",
        os: "mac",
        target: "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa",
        label: "Ops Scout",
        createdAt: 1_790_812_900_000
      ),
      CloudAgentAlwaysAllowRule(
        id: "chat:iphone:chat_ios_sim",
        scope: "chat",
        os: "iphone",
        target: "chat_ios_sim",
        label: "Verify iOS checkout flow",
        createdAt: 1_790_813_000_000
      ),
    ]
    // `duo-cloud-upgraded`: this phone last saw the account on Free, a period ago, with 79.1 hours left.
    // Only the fixture account's entry changes: every other account's record on this device stays.
    if name == "duo-cloud-upgraded", let code = list.account?.referral?.code {
      var all = UserDefaults.standard.dictionary(forKey: CloudPlanSeenStore.defaultsKey) ?? [:]
      all[code] = ["planId": "free", "periodStart": 1_790_812_800_000.0, "leftMilli": 79_100]
      UserDefaults.standard.set(all, forKey: CloudPlanSeenStore.defaultsKey)
    }
    let store = CloudPaneStore(syncService: sync, fixtureList: list, alwaysAllow: alwaysAllow, signIns: signInsFixture(), now: fixtureNow)
    if name == "duo-cloud-lane-approval" { return AnyView(CloudLaneApprovalChatFixture(os: "linux", store: store)) }
    if name == "duo-cloud-lane-approval-mac" { return AnyView(CloudLaneApprovalChatFixture(os: "mac", store: store)) }
    if name == "duo-cloud-lane-approval-iphone" { return AnyView(CloudLaneApprovalChatFixture(os: "iphone", store: store)) }
    if name.hasPrefix("duo-cloud-sponsored-") {
      // A Free account the switch reaches: the question unanswered, or answered yes.
      // `duo-cloud-sponsored-small`: unanswered while the server's `smallNeedsCards` rule is on.
      // `duo-cloud-sponsored-notice`: as `small`, where cards start on (the US): the notice, not the question.
      // `duo-cloud-sponsored-again`: as `small`, asked again after a no: a yes is confirmed a second time.
      // `duo-cloud-sponsored-settings-gpc`: Settings after a browser's Global Privacy Control turned a yes off.
      var account = list.account
      let gpc = name == "duo-cloud-sponsored-settings-gpc"
      // `duo-cloud-sponsored-settings-lapsed`: Settings for a yes with no cloud chat opened from the US in 7 days.
      let lapsed = name == "duo-cloud-sponsored-settings-lapsed"
      // `duo-cloud-sponsored-settings-abroad`: Settings for a yes, read from outside the US (Small uses credits there).
      let abroad = name == "duo-cloud-sponsored-settings-abroad"
      let notice = name == "duo-cloud-sponsored-notice"
      let again = name == "duo-cloud-sponsored-again"
      let unanswered = name == "duo-cloud-sponsored-consent" || name == "duo-cloud-sponsored-small" || notice || again
      let format = sponsoredFormatScreens[name]
      account?.sponsored = CloudSponsoredState(
        ads: true,
        consent: unanswered ? nil : gpc ? CloudSponsoredState.declined : CloudSponsoredState.granted,
        test: true,
        smallNeedsCards: name == "duo-cloud-sponsored-small" || name == "duo-cloud-sponsored-settings" || notice || again || gpc || lapsed ? true : nil,
        format: format ?? .belowReply,
        startsOn: notice,
        confirmYes: again || gpc,
        gpcOff: gpc,
        smallNeedsLook: lapsed,
        smallOutsideUS: abroad
      )
      AccountCloudStore.shared.seedPreview(access: nil, account: account)
      if format != nil {
        return AnyView(CloudSponsoredFormatChatFixture(
          variant: [
            "duo-cloud-sponsored-ad-question": .openQuestion,
            "duo-cloud-sponsored-ad-midturn": .requestBeforeWindow,
            "duo-cloud-sponsored-asleep-question": .asleepQuestion,
            "duo-cloud-sponsored-asleep-approval": .asleepApproval,
          ][name] ?? .plain
        ))
      }
      if name == "duo-cloud-sponsored-settings" || gpc || lapsed || abroad {
        // As on the ADE Cloud page: under the sizes, above the invite.
        return AnyView(NavigationStack {
          ScrollView {
            VStack(spacing: 16) {
              if let account, account.catalog != nil { CloudSizesCard(account: account, tiers: store.tiers) }
              CloudSponsoredCard(pageAccount: account)
              if let referral = account?.referral {
                CloudInviteCard(referral: referral, syncService: sync, words: CloudBalanceWords(account))
              }
            }
            .padding(16)
          }
            .background(ADEColor.pageBackground.ignoresSafeArea())
            .navigationTitle(Brand.cloudName)
            .navigationBarTitleDisplayMode(.inline)
        })
      }
      return AnyView(CloudSponsoredChatFixture(kind: name))
    }
    switch name {
    case "duo-cloud-limits":
      // The list where it lives: on the DAEX Cloud page, scrolled to it.
      sync.settingsRequestedAnchor = CloudAlwaysAllowedRows.anchor
      return AnyView(NavigationStack { CloudDashboardScreen(store: store, onClose: nil, pushes: true) })
    case "duo-cloud-limits-sheet":
      return AnyView(ADEColor.pageBackground.ignoresSafeArea().sheet(isPresented: .constant(true)) { CloudAlwaysAllowedSheet(store: store) })
    case "duo-cloud-computer-limit":
      // A new lane refused at Plus's 3 computers (sample data, as a refusal sends it).
      return AnyView(CloudComputerLimitSheet(limit: CloudComputerLimit(
        message: CloudComputerLimit.headline(limit: 3),
        planId: "plus",
        limit: 3,
        total: 3,
        lanes: [
          .init(instanceId: "q1w2e3r4t5", laneName: "supabase-stack", awake: false, lastAwakeAt: nowMs - 21 * 86_400_000, hasLane: false),
          .init(instanceId: "k2p8a1b2c3", laneName: "android-emulator-suite", awake: false, lastAwakeAt: nowMs - 3 * 3_600_000),
          .init(instanceId: "zodqsue74s", laneName: "fix-login-redirect", awake: true, lastAwakeAt: nowMs - 0.2 * 3_600_000),
        ],
        nextPlan: .init(planId: "pro", computerLimit: 10)
      )))
    case "duo-cloud-machine":
      // Its "Delete lane" asks through the app's root, which a preview does not have.
      return AnyView(NavigationStack { CloudMachineScreen(store: store, instanceId: "k2p8a1b2c3") }.cloudLaneActionsHost())
    case "duo-cloud-mac-machine":
      return AnyView(NavigationStack { CloudMachineScreen(store: store, instanceId: "mac0stopped") })
    case "duo-cloud-invite":
      return AnyView(NavigationStack {
        ScrollView {
          if let referral = store.account?.referral {
            CloudInviteCard(referral: referral, syncService: sync, words: CloudBalanceWords(store.account)).padding(16)
          }
        }
        .background(ADEColor.pageBackground.ignoresSafeArea())
        .navigationTitle(Brand.cloudName)
        .navigationBarTitleDisplayMode(.inline)
      })
    case "duo-cloud-new-computer", "duo-cloud-mac-new-computer":
      return AnyView(CloudNewComputerFixture(account: store.account))
    case "duo-cloud-move-kept", "duo-cloud-move-kept-settings":
      // A move that failed after the old computer went: its card opens the new one.
      let move = #"{"moveId":"m1","sourceInstanceId":"gone","sourceName":"android-emulator-suite","targetInstanceId":"k2p8a1b2c3","to":"full","state":"failed","message":"The copy stopped partway. android-emulator-suite was deleted meanwhile, so DAEX kept the new computer with the files that arrived.","error":"The copy stopped partway. android-emulator-suite was deleted meanwhile, so DAEX kept the new computer with the files that arrived.","sourceDeleted":true}"#
      guard let kept = try? JSONDecoder().decode(CloudServerMove.self, from: Data(move.utf8)) else { return nil }
      return AnyView(CloudKeptMoveFixture(store: store, move: kept, settings: name.hasSuffix("-settings")))
    case "duo-cloud-sizes":
      return AnyView(NavigationStack {
        ScrollView {
          if let account = store.account {
            CloudSizesCard(account: account, tiers: store.tiers).padding(16)
          }
        }
        .background(ADEColor.pageBackground.ignoresSafeArea())
        .navigationTitle(Brand.cloudName)
        .navigationBarTitleDisplayMode(.inline)
      })
    default:
      return AnyView(CloudPaneSheet(store: store))
    }
  }

  // MARK: Pricing v3 (the ad price)

  /// `-adePreviewScreen duo-cloud-v3-<plan>-<state>[-<surface>]`: the DAEX Cloud
  /// page, the sizes, one computer, or a chat's ads notice, with an
  /// account state that has `pricing` (the server's catalog at scale 10).
  /// - plan: `free`, `plus`, `pro`, `max`
  /// - state: `on` (US, ads on), `off` (asked region, answered no), `noads`
  ///   (a country with no ads), `zero` (discount 0), `new` (US, notice not seen),
  ///   `asked` (asked region, notice not seen), and a reason for the awake
  ///   Medium while ads are on: `cli`, `automation`, `outside`, `idle`, `unverified`;
  ///   `adtime`: ads off, yet the awake Medium keeps the ad price (an ad window still open)
  /// - surface: none (the page), `sizes`, `machine`, `notice`
  /// - `-mac` anywhere after the state: the DAEX Cloud Mac offered at both
  ///   prices, with a Mac lane in each state (the On one priced by the server);
  ///   `machine` then opens the On Mac.
  /// `duo-cloud-v3-loading`: the page before anything is known.
  /// `duo-cloud-promo-<box|pending|paid|refused>`: a Free account's page with
  /// its promo code in that state (`-page-` the whole page, `-settings-` the
  /// Settings › Account row); `-toast-<pending|paid|refused|ended>`: the toast. The box answers typed codes with the server's own sentences.
  @MainActor private static func promoView(_ name: String) -> AnyView? {
    let parts = name.dropFirst("duo-cloud-promo-".count).split(separator: "-").map(String.init)
    guard let state = parts.last else { return nil }
    func referral(_ state: String?) -> [String: Any] {
      ["code": "K7Q2M9XD", "link": "https://ade-app.dev/invite/K7Q2M9XD", "friendsJoined": 0, "rewardsPaid": 0, "rewardsLeft": 10,
       "rewardLimit": 10, "rewardMilli": 20_000, "hoursEarnedMilli": 0, "canEnterCode": state == nil, "enterCodeUntil": (Date().timeIntervalSince1970 + 21 * 86_400) * 1000,
       "hasReferrer": false, "promo": state.map { ["code": "SHIPIOS", "milli": 30_000, "state": $0] as [String: Any] } ?? NSNull()]
    }
    func decoded(_ state: String?) -> CloudPhoneReferral? {
      (try? JSONSerialization.data(withJSONObject: referral(state))).flatMap { try? JSONDecoder().decode(CloudPhoneReferral.self, from: $0) }
    }
    let json = listJSON().replacingOccurrences(of: #""diskStepGb":10,"#, with: #""creditScale":10,"diskStepGb":10,"#)
    let known = ["pending", "paid", "refused"].contains(state) ? state : nil
    guard var root = (try? JSONSerialization.jsonObject(with: Data(realAccountJSON(json, free: true, withMac: false).utf8))) as? [String: Any],
      var account = root["account"] as? [String: Any], let box = decoded(known) else { return nil }
    account["plan"] = "free"
    account["planId"] = "free"
    account["rules"] = "free"
    account["hours"] = ["includedMilli": 50_000, "usedMilli": 0, "leftMilli": 50_000, "percentUsed": 0, "state": "none"]
    account["credits"] = ["phoneMilliPerMinute": 500]
    account["referral"] = referral(known)
    let paid = known == "paid" ? 30_000 : 0
    account["earnedHours"] = ["leftMilli": paid, "usedThisPeriodMilli": 0, "grantedMilli": paid]
    root["account"] = account
    guard let data = try? JSONSerialization.data(withJSONObject: root), let list = try? JSONDecoder().decode(CloudPhoneList.self, from: data) else { return nil }
    let refusals = [
      "ENDED": ("code_ended", "This code has ended"),
      "USEDUP": ("code_used_up", "This code has run out"),
      "SHARED": ("computer_used", "This computer already got free credits"),
      "LATE": ("too_late", "Codes are for new accounts"),
      "INVITED": ("already_referred", "You've already used an invite"),
    ]
    let answer: (String) async -> CloudPhoneInviteOutcome = { typed in
      let code = PendingInvite.code(from: typed) ?? ""
      if code == "SHIPIOS" { return CloudPhoneInviteOutcome(ok: true, rewarded: false, referral: decoded("pending"), reason: nil, message: nil) }
      let (reason, message) = refusals[code] ?? ("unknown_code", "DAEX doesn't know this code")
      return CloudPhoneInviteOutcome(ok: false, rewarded: nil, referral: nil, reason: reason, message: message)
    }
    CloudAccountCode.fixtureRedeem = answer
    let words = CloudBalanceWords(list.account)
    let sync = SyncService.shared ?? SyncService()
    if parts.first == "toast" {
      let outcome = known == nil
        ? CloudPhoneInviteOutcome(ok: false, rewarded: nil, referral: nil, reason: "code_ended", message: "This code has ended")
        : CloudPhoneInviteOutcome(ok: true, rewarded: nil, referral: box, reason: nil, message: nil, words: words)
      return AnyView(PromoToastFixture(outcome: outcome))
    }
    if parts.first == "page" {
      // The toast arrives too, as it does in the app: the page that says it in view replaces it.
      let arrival = known == nil ? nil : CloudPhoneInviteOutcome(ok: true, rewarded: nil, referral: box, reason: nil, message: nil, words: words)
      return AnyView(NavigationStack {
        CloudDashboardScreen(store: CloudPaneStore(
          syncService: sync,
          fixtureList: list,
          alwaysAllow: [],
          signIns: signInsFixture(),
          now: fixtureNow
        ), onClose: nil, pushes: true)
      }.modifier(PromoToastOnOpen(outcome: arrival)))
    }
    return AnyView(NavigationStack {
      ScrollView {
        VStack(spacing: 16) {
          if parts.first == "settings" {
            SettingsInviteSection(referral: box, words: words, syncService: sync)
          } else {
            CloudInviteCard(referral: box, syncService: sync, words: words)
          }
        }
        .padding(16)
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle(Brand.cloudName)
      .navigationBarTitleDisplayMode(.inline)
    })
  }

  private struct PromoToastOnOpen: ViewModifier {
    let outcome: CloudPhoneInviteOutcome?
    @State private var toast: ADEToastMessage?
    func body(content: Content) -> some View {
      content
        .adeToast($toast, bottomInset: 66)
        .task {
          try? await Task.sleep(for: .seconds(2))
          if let outcome { toast = .inviteAtSignIn(outcome) }
        }
    }
  }

  private struct PromoToastFixture: View {
    let outcome: CloudPhoneInviteOutcome
    @State private var toast: ADEToastMessage?
    var body: some View {
      Button("Show the toast") { toast = .inviteAtSignIn(outcome) }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ADEColor.pageBackground.ignoresSafeArea())
        .adeToast($toast, bottomInset: 66)
    }
  }

  @MainActor private static func pricingV3View(_ name: String) -> AnyView? {
    // The page before anything is known (`CloudPageSkeleton`).
    if name == "duo-cloud-v3-loading" {
      return AnyView(NavigationStack {
        ScrollView { CloudPageSkeleton().padding(.horizontal, 16).padding(.top, 8) }
          .background(ADEColor.pageBackground.ignoresSafeArea())
          .navigationTitle(Brand.cloudName)
          .navigationBarTitleDisplayMode(.inline)
      })
    }
    let named = name.dropFirst("duo-cloud-v3-".count).split(separator: "-").map(String.init)
    // `borrowed`: the Mac that is on was borrowed by a chat instead of having its own lane.
    let borrowed = named.contains("borrowed")
    let withMac = borrowed || named.dropFirst(2).contains("mac")
    let parts = named.filter { $0 != "mac" && $0 != "borrowed" }
    guard parts.count >= 2 else { return nil }
    let plan = parts[0], state = parts[1], surface = parts.count > 2 ? parts[2] : "page"
    let free = plan == "free"
    var json = listJSON()
      .replacingOccurrences(of: #""phoneMilliPerMinute":1000"#, with: #""phoneMilliPerMinute":500"#)
      .replacingOccurrences(of: #""max":{"includedMilli":1500000"#, with: #""max":{"includedMilli":2000000"#)
      .replacingOccurrences(of: #""multiplierMilli":0,"tier":"small""#, with: free ? #""multiplierMilli":500,"adMultiplierMilli":0,"tier":"small""# : #""multiplierMilli":0,"adMultiplierMilli":0,"tier":"small""#)
      .replacingOccurrences(of: #""multiplierMilli":1000,"tier":"medium""#, with: #""multiplierMilli":1000,"adMultiplierMilli":\#(state == "zero" ? 1000 : 800),"tier":"medium""#)
      .replacingOccurrences(of: #""multiplierMilli":2500,"tier":"large""#, with: #""multiplierMilli":2500,"adMultiplierMilli":\#(state == "zero" ? 2500 : 2000),"tier":"large""#)
      .replacingOccurrences(of: #""multiplierMilli":4000,"tier":"xlarge""#, with: #""multiplierMilli":4000,"adMultiplierMilli":\#(state == "zero" ? 4000 : 3200),"tier":"xlarge""#)
      .replacingOccurrences(of: #""diskStepGb":10,"#, with: #""creditScale":10,"phone":{"milliPerMinute":500,"adMilliPerMinute":\#(state == "zero" ? 500 : 400)},"diskStepGb":10,"#)
      // The awake computer is a Medium, so its price shows.
      .replacingOccurrences(of: #""resources":{"cpu":2,"memoryGb":4,"diskGb":6.2},"shapeId":"2x4""#, with: #""resources":{"cpu":4,"memoryGb":8,"diskGb":6.2},"shapeId":"4x8""#)
    if withMac {
      json = withMacJSON(json)
        .replacingOccurrences(of: #""creditMilliPerMinute":500,"#, with: #""creditMilliPerMinute":500,"adCreditMilliPerMinute":\#(state == "zero" ? 500 : 400),"#)
    }
    if borrowed {
      json = json.replacingOccurrences(
        of: #""lane":{"laneId":"l-mac0running","laneName":"ios-snapshot-tests","projectOrigin":"github.com/arul/ade"}"#,
        with: #""runnerChatId":"preview-borrowing-chat","runnerProjectOrigin":"github.com/arul/ade","runnerChatInstanceIds":["preview-lane-computer"]"#
      )
      CloudBorrowedPreviews.seed(chatId: "preview-borrowing-chat", laneId: "l-borrowing")
    }
    let included = ["free": 50_000, "plus": 100_000, "pro": 600_000, "max": 2_000_000][plan] ?? 600_000
    json = json
      .replacingOccurrences(of: #""plan":"paid","planId":"pro","rules":"paid""#, with: free ? #""plan":"free","planId":"free","rules":"free""# : #""plan":"paid","planId":"\#(plan)","rules":"paid""#)
      .replacingOccurrences(of: #""hours":{"includedMilli":600000,"usedMilli":117500,"leftMilli":482500"#, with: #""hours":{"includedMilli":\#(included),"usedMilli":\#(included / 6),"leftMilli":\#(included - included / 6)"#)
    json = realAccountJSON(json, free: free, withMac: withMac)
    guard let list = try? JSONDecoder().decode(CloudPhoneList.self, from: Data(json.utf8)), var account = list.account else { return nil }
    let available = state != "noads"
    let noticeSeen = !(state == "new" || state == "asked")
    let adsOffAnswer = state == "off" || state == "adtime"
    let on = available && noticeSeen && !adsOffAnswer
    let pct = state == "zero" ? 0 : 20
    let reasons = ["cli": "cli_session", "automation": "automation", "outside": "outside_agent", "idle": "not_in_use", "unverified": "unverified"]
    let reason: String? = !available ? "no_ads_here" : state == "adtime" ? nil : !on ? "ads_off" : reasons[state]
    let ad = reason == nil
    let medium = CloudPricingState.Price(now: ad ? "ad" : "full", reason: reason, rateMilli: ad ? (pct == 0 ? 1000 : 800) : 1000, otherRateMilli: !available ? 1000 : (pct == 0 ? 1000 : (ad ? 1000 : 800)), instanceId: "zodqsue74s")
    // The On Mac's row, an hour (its minute rate times 60), as the server sends it. No ad pays for a borrowed one.
    let macPrice = borrowed
      ? CloudPricingState.Price(now: "full", reason: "not_in_use", rateMilli: 30_000, otherRateMilli: 24_000, instanceId: "mac0running")
      : CloudPricingState.Price(now: medium.now, reason: medium.reason, rateMilli: medium.rateMilli * 30, otherRateMilli: medium.otherRateMilli * 30, instanceId: "mac0running")
    account.pricing = CloudPricingState(
      creditScale: 10,
      ads: .init(available: available, on: on, startsOn: state != "asked" && !adsOffAnswer, noticeSeen: noticeSeen, discountPct: pct, windowMinutes: 60),
      computers: [medium] + (withMac ? [macPrice] : []),
      phone: nil
    )
    if !available { account.sponsored = nil }
    AccountCloudStore.shared.seedPreview(access: nil, account: account)
    let sync = SyncService.shared ?? SyncService()
    let alwaysAllow = [
      CloudAgentAlwaysAllowRule(
        id: "project:linux:github.com/acme/widgets",
        scope: "project",
        os: "linux",
        target: "github.com/acme/widgets",
        label: "acme/widgets",
        createdAt: 1_790_812_800_000
      ),
      CloudAgentAlwaysAllowRule(
        id: "scout:mac:bot_aaaaaaaaaaaaaaaaaaaaaaaaaa",
        scope: "scout",
        os: "mac",
        target: "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa",
        label: "Ops Scout",
        createdAt: 1_790_812_900_000
      ),
      CloudAgentAlwaysAllowRule(
        id: "chat:iphone:chat_ios_sim",
        scope: "chat",
        os: "iphone",
        target: "chat_ios_sim",
        label: "Verify iOS checkout flow",
        createdAt: 1_790_813_000_000
      ),
    ]
    let store = CloudPaneStore(syncService: sync, fixtureList: list, alwaysAllow: alwaysAllow, signIns: signInsFixture(), now: fixtureNow)
    switch surface {
    case "sizes":
      return AnyView(NavigationStack {
        ScrollView { CloudSizesCard(account: account, tiers: store.tiers).padding(16) }
          .background(ADEColor.pageBackground.ignoresSafeArea())
          .navigationTitle(Brand.cloudName)
          .navigationBarTitleDisplayMode(.inline)
      })
    case "machine":
      return AnyView(NavigationStack { CloudMachineScreen(store: store, instanceId: withMac ? "mac0running" : "zodqsue74s") })
    case "notice":
      return AnyView(CloudSponsoredChatFixture(kind: "duo-cloud-sponsored-consent"))
    default:
      return AnyView(NavigationStack { CloudDashboardScreen(store: store, onClose: nil, pushes: true) })
    }
  }

  /// The DAEX Cloud page with one Free computer the idle cleanup deletes tomorrow.
  @MainActor private static func idleDeletingView(withScout: Bool = false) -> AnyView? {
    let entry: [String: Any] = [
      "instanceId": "a9x7c6v5b4", "name": "\(Brand.cloudName) computer", "laneName": "perf-pass-lanes-tab",
      "deletesAt": nowMs + 23 * 3_600_000, "idleDays": 3, "timersDontCount": true,
      "ignoredFiles": ["paths": [".env", ".env.local", "prisma/dev.db"], "more": 2, "rebuildable": 1, "incomplete": false] as [String: Any],
    ]
    let scout: [String: Any] = [
      "instanceId": "n8o7v6a5s4", "name": "Nova · \(Brand.name) Scouts", "scout": ["name": "Nova"],
      "deletesAt": nowMs + 5 * 3_600_000, "idleDays": 3, "timersDontCount": true,
    ]
    guard let entryData = try? JSONSerialization.data(withJSONObject: withScout ? [entry, scout] : [entry], options: [.sortedKeys]),
          let entriesJSON = String(data: entryData, encoding: .utf8) else { return nil }
    let json = listJSON().replacingOccurrences(of: #""dueForDeletion":[]"#, with: #""dueForDeletion":\#(entriesJSON)"#)
    guard let list = try? JSONDecoder().decode(CloudPhoneList.self, from: Data(json.utf8)) else { return nil }
    let store = CloudPaneStore(syncService: SyncService.shared ?? SyncService(), fixtureList: list, alwaysAllow: [], signIns: signInsFixture(), now: fixtureNow)
    return AnyView(NavigationStack {
      ScrollView { CloudNotices(store: store).padding(16) }
        .background(ADEColor.pageBackground.ignoresSafeArea())
        .navigationTitle(Brand.cloudName)
        .navigationBarTitleDisplayMode(.inline)
    })
  }

  // MARK: A computer the idle cleanup kept (ADE-223)

  /// `duo-cloud-held-<kind>[-<variant>]`: the DAEX Cloud page's notices with a
  /// computer the idle cleanup kept, for each server kind (`too_large`,
  /// `account_full`, `staged_only`, `submodule`, `no_commit`, `fix_named`,
  /// `stop_agent`, `none`, `open_once`, or `missing`: no `kind`, as an older
  /// server sends). Variants: `why` ("Why?" open), `nolane` (a computer with
  /// no lane), `machine` (the computer's page), `old` (a reason stored before
  /// the rename, ignored files not read yet).
  /// The account with one computer kept after a failed save (the status
  /// sheet's Delete anyway fixture).
  @MainActor static func seedHeldIdleAccount(instanceId: String, laneName: String) {
    let held: [String: Any] = [
      "at": nowMs - 3_600_000, "kind": "staged_only", "retryAt": nowMs + 20 * 3_600_000,
      "reason": "\(Brand.name) couldn't save this lane's work. \(laneName): This lane has staged changes that aren't committed.",
    ]
    let entry: [String: Any] = [
      "instanceId": instanceId, "name": "\(Brand.cloudName) computer", "laneName": laneName,
      "deletesAt": nowMs - 3_600_000, "idleDays": 10, "held": held,
    ]
    guard let entryData = try? JSONSerialization.data(withJSONObject: entry, options: [.sortedKeys]),
          let entryJSON = String(data: entryData, encoding: .utf8) else { return }
    let json = listJSON().replacingOccurrences(of: #""dueForDeletion":[]"#, with: #""dueForDeletion":[\#(entryJSON)]"#)
    guard let list = try? JSONDecoder().decode(CloudPhoneList.self, from: Data(json.utf8)) else { return }
    AccountCloudStore.shared.seedPreview(access: nil, account: list.account)
  }

  /// The fixture's paid account, for a screen that prices a cloud size.
  @MainActor static func seedPaidAccount() {
    guard let list = try? JSONDecoder().decode(CloudPhoneList.self, from: Data(listJSON().utf8)) else { return }
    AccountCloudStore.shared.seedPreview(access: nil, account: list.account)
  }

  @MainActor private static func idleHeldView(_ name: String) -> AnyView? {
    let rest = String(name.dropFirst("duo-cloud-held-".count))
    let variants = ["-why", "-nolane", "-machine", "-old"]
    let variant = variants.first { rest.hasSuffix($0) }.map { String($0.dropFirst()) }
    let kindName = variant.map { String(rest.dropLast($0.count + 1)) } ?? rest
    let reasons: [String: String] = [
      "too_large": "The lane's unpushed work is larger than one saved copy can hold.",
      "account_full": "Your saved work is full, so this lane's work couldn't be saved.",
      "staged_only": "This lane has staged changes that aren't committed.",
      "submodule": "A submodule in this lane has changes that aren't pushed.",
      "no_commit": "This lane has no commit yet, so there's nothing to save from.",
      "fix_named": "A file path in this lane can't be stored in git. \(Brand.name) can't save this lane's work until then.",
      "stop_agent": "\(Brand.name) on the computer couldn't stop its agents and save its chats.",
      "none": "\(Brand.cloudName) couldn't reach the computer to check its saved work.",
      "open_once": "The computer slept before \(Brand.name) saved its work.",
      "missing": "The computer slept before \(Brand.name) saved its work.",
    ]
    guard let base = reasons[kindName] else { return nil }
    let noLane = variant == "nolane"
    let laneName = "perf-pass-lanes-tab"
    let notSaved = "\(variant == "old" ? Brand.formerName : Brand.name) couldn't save this lane's work."
    let reason = "\(notSaved) \(noLane ? "" : "\(laneName): ")\(base)"
    var held: [String: Any] = ["at": nowMs - 3_600_000, "reason": reason, "retryAt": nowMs + 20 * 3_600_000]
    if kindName != "missing" { held["kind"] = kindName }
    var entry: [String: Any] = [
      "instanceId": noLane ? "q1w2e3r4t5" : "a9x7c6v5b4",
      "name": noLane ? "supabase-stack" : "\(Brand.cloudName) computer",
      "deletesAt": nowMs - 3_600_000, "idleDays": 10, "held": held,
    ]
    if !noLane {
      entry["laneName"] = laneName
      entry["branch"] = "ade/perf-pass-lanes-tab"
    }
    if variant != "old" {
      entry["ignoredFiles"] = ["paths": [".env", "local.db"], "more": 2, "rebuildable": 1, "incomplete": false] as [String: Any]
    }
    guard let entryData = try? JSONSerialization.data(withJSONObject: entry, options: [.sortedKeys]),
          let entryJSON = String(data: entryData, encoding: .utf8) else { return nil }
    let json = listJSON().replacingOccurrences(of: #""dueForDeletion":[]"#, with: #""dueForDeletion":[\#(entryJSON)]"#)
    guard let list = try? JSONDecoder().decode(CloudPhoneList.self, from: Data(json.utf8)) else { return nil }
    let sync = SyncService.shared ?? SyncService()
    let alwaysAllow = [
      CloudAgentAlwaysAllowRule(
        id: "project:linux:github.com/acme/widgets",
        scope: "project",
        os: "linux",
        target: "github.com/acme/widgets",
        label: "acme/widgets",
        createdAt: 1_790_812_800_000
      ),
      CloudAgentAlwaysAllowRule(
        id: "scout:mac:bot_aaaaaaaaaaaaaaaaaaaaaaaaaa",
        scope: "scout",
        os: "mac",
        target: "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa",
        label: "Ops Scout",
        createdAt: 1_790_812_900_000
      ),
      CloudAgentAlwaysAllowRule(
        id: "chat:iphone:chat_ios_sim",
        scope: "chat",
        os: "iphone",
        target: "chat_ios_sim",
        label: "Verify iOS checkout flow",
        createdAt: 1_790_813_000_000
      ),
    ]
    let store = CloudPaneStore(syncService: sync, fixtureList: list, alwaysAllow: alwaysAllow, signIns: signInsFixture(), now: fixtureNow)
    if variant == "machine" {
      return AnyView(NavigationStack { CloudMachineScreen(store: store, instanceId: "a9x7c6v5b4") })
    }
    let instanceId = noLane ? "q1w2e3r4t5" : "a9x7c6v5b4"
    guard let due = list.account?.dueForDeletion.first,
          let words = CloudIdleHeldWords(due, now: fixtureNow.timeIntervalSince1970 * 1000) else { return nil }
    return AnyView(NavigationStack {
      ScrollView {
        CloudIdleHeldCard(store: store, instanceId: instanceId, words: words, whyOpen: variant == "why")
          .padding(16)
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle(Brand.cloudName)
      .navigationBarTitleDisplayMode(.inline)
    })
  }

  /// Nov 11 2026, 15:00 UTC.
  static let fixtureNow = Date(timeIntervalSince1970: 1_794_409_200)

  private static var nowMs: Double { fixtureNow.timeIntervalSince1970 * 1000 }

  /// The fixture's computers and account: the ADE Cloud iPhone on, 15 of
  /// its 117.5 used credits spent on the iPhone, and the account on the
  /// iPhone's tester list.
  private static func listJSON() -> String {
    let hour = 3_600_000.0
    let day = 86_400_000.0
    let phone = #"{"access":"on","creditsUsedMilli":15000,"providerChoice":"auto"},"credits":{"phoneMilliPerMinute":1000}"#
    return """
    {"state":"ok","runningCount":1,"machines":[
      {"instanceId":"zodqsue74s","name":"ADE Cloud computer","machineKey":"mk1","state":"running","type":"box",
       "resources":{"cpu":2,"memoryGb":4,"diskGb":6.2},"shapeId":"2x4","hoursRate":1,"sleep":{"state":"auto"},"pastDue":false,
       "lane":{"laneId":"l1","laneName":"fix-login-redirect","projectOrigin":"github.com/arul/ade"},
       "lastActiveAtMs":\(nowMs - 0.2 * hour),"createdAtMs":\(nowMs - 3 * day)},
      {"instanceId":"k2p8a1b2c3","name":"ADE Cloud computer","machineKey":"mk2","state":"asleep","type":"vm",
       "resources":{"cpu":4,"memoryGb":8,"diskGb":18.4},"shapeId":"4x8","hoursRate":5,"sleep":{"state":"auto"},"pastDue":false,
       "lane":{"laneId":"l2","laneName":"android-emulator-suite","projectOrigin":"github.com/arul/ade"},
       "lastActiveAtMs":\(nowMs - 3 * hour),"createdAtMs":\(nowMs - 6 * day),
       "diskUsage":{"totalGb":14.1,"measuredAt":\(nowMs - 4 * hour),"items":[
         {"kind":"repo","label":"Repository and lanes","gb":5.2},
         {"kind":"deps","label":"Dependencies","gb":3.9},
         {"kind":"android","label":"Android emulator","gb":3.1},
         {"kind":"cache","label":"Package and build caches","gb":1.9,"clearable":true}]},
       "laneWork":{"unpushed":false,"prState":"open"}},
      {"instanceId":"a9x7c6v5b4","name":"ADE Cloud computer","machineKey":"mk3","state":"asleep","type":"box",
       "resources":{"cpu":4,"memoryGb":8,"diskGb":9.0},"shapeId":"4x8","hoursRate":2,"sleep":{"state":"auto"},"pastDue":false,
       "lane":{"laneId":"l3","laneName":"perf-pass-lanes-tab","projectOrigin":"github.com/arul/ade"},
       "lastActiveAtMs":\(nowMs - 2 * day),"createdAtMs":\(nowMs - 9 * day),
       "laneWork":{"unpushed":false,"prState":"merged"}},
      {"instanceId":"q1w2e3r4t5","name":"supabase-stack","machineKey":"mk4","state":"asleep","type":"box",
       "resources":{"cpu":2,"memoryGb":4,"diskGb":4.0},"shapeId":"2x4","hoursRate":1,"sleep":{"state":"auto"},"pastDue":false,
       "lastActiveAtMs":\(nowMs - 21 * day),"createdAtMs":\(nowMs - 40 * day)}
    ],
    "account":{"plan":"paid","planId":"pro","rules":"paid",
      "hours":{"includedMilli":600000,"usedMilli":117500,"leftMilli":482500,"percentUsed":19.6,"state":"none"},
      "extraHours":{"available":true,"enabled":false,"usedMilli":0},
      "disk":{"usedGb":17.6,"limitGb":null},
      "freeModels":{"modelIds":["opencode/ade-free/glm-5.3-flash"],"usage":{"leftPercent":62,"resetsAt":4102444800000},"available":true,"consent":"granted"},
      "computers":{"total":4,"awake":1,"limit":10},
      "phone":\(phone),
      "recentUse":{"days":7,"usedMilli":63000},
      "billing":{"periodStart":1793491200000,"periodEnd":1796083200000,"cancelAtPeriodEnd":false,"nextPlanId":null,"notice":null},
      "earnedHours":{"leftMilli":40000,"usedThisPeriodMilli":0,"grantedMilli":40000},
      "freePlan":{"state":"claimed","sentence":null},
      "referral":{"code":"K7Q2M9XD","link":"https://ade-app.dev/invite/K7Q2M9XD","friendsJoined":3,"rewardsPaid":2,"rewardsLeft":8,
        "rewardLimit":10,"rewardMilli":20000,"hoursEarnedMilli":40000,"canEnterCode":true,"enterCodeUntil":1795651200000,
        "hasReferrer":false,"referredState":null},
      "dueForDeletion":[],"deletedInstanceIds":[],
      "catalog":{
        "plans":{
          "free":{"includedMilli":50000,"diskGb":24,"priceUsd":0,"extraHourCents":null,"computerLimit":2,"outsideAgents":false},
          "paid":{"includedMilli":100000,"diskGb":36,"priceUsd":5,"extraHourCents":2,"computerLimit":3,"outsideAgents":true},
          "plus":{"includedMilli":100000,"diskGb":36,"priceUsd":5,"extraHourCents":2,"computerLimit":3,"outsideAgents":true},
          "pro":{"includedMilli":600000,"diskGb":120,"priceUsd":20,"extraHourCents":2,"computerLimit":10,"outsideAgents":true},
          "max":{"includedMilli":1500000,"diskGb":240,"priceUsd":50,"extraHourCents":2,"computerLimit":20,"outsideAgents":true}},
        "sizes":[
          {"id":"c-2x4","type":"default","cpu":2,"memoryGb":4,"multiplierMilli":0,"tier":"small","label":"Small","diskMaxGb":12,"offered":true},
          {"id":"c-4x8","type":"default","cpu":4,"memoryGb":8,"multiplierMilli":1000,"tier":"medium","label":"Medium","diskMaxGb":20,"offered":true},
          {"id":"c-4x16","type":"default","cpu":4,"memoryGb":16,"multiplierMilli":1650,"tier":null,"label":"Standard 4 CPU, 16 GB","diskMaxGb":40,"offered":true},
          {"id":"c-4x32","type":"default","cpu":4,"memoryGb":32,"multiplierMilli":2900,"tier":null,"label":"Standard 4 CPU, 32 GB","diskMaxGb":60,"offered":true},
          {"id":"vm-2x8","type":"vm","cpu":2,"memoryGb":8,"multiplierMilli":2000,"tier":null,"label":"Full 2 CPU, 8 GB","diskMaxGb":40,"offered":true},
          {"id":"vm-4x8","type":"vm","cpu":4,"memoryGb":8,"multiplierMilli":2500,"tier":"large","label":"Large","diskMaxGb":48,"offered":true},
          {"id":"vm-4x16","type":"vm","cpu":4,"memoryGb":16,"multiplierMilli":4000,"tier":"xlarge","label":"X-Large","diskMaxGb":60,"offered":true},
          {"id":"vm-8x32","type":"vm","cpu":8,"memoryGb":32,"multiplierMilli":8000,"tier":null,"label":"Full 8 CPU, 32 GB","diskMaxGb":80,"offered":true}],
        "diskStepGb":10,"paidPriceUsd":5,"extraHourCents":2}}}
    """
  }

  /// The Pricing v3 fixture as a real account of its plan reads: a pace that
  /// lasts past the reset (so no date before today), no invite credits, and on
  /// Free only as many computers as the plan has (2: the awake Medium and the
  /// asleep Large, or the On Mac in place of the Large).
  private static func realAccountJSON(_ json: String, free: Bool, withMac: Bool) -> String {
    guard let data = json.data(using: .utf8), var root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          var account = root["account"] as? [String: Any] else { return json }
    account["recentUse"] = ["days": 7, "usedMilli": 7000]
    account["earnedHours"] = ["leftMilli": 0, "usedThisPeriodMilli": 0, "grantedMilli": 0]
    if var referral = account["referral"] as? [String: Any] {
      referral["rewardsPaid"] = 0
      referral["hoursEarnedMilli"] = 0
      account["referral"] = referral
    }
    if free {
      let keep: Set<String> = withMac ? ["zodqsue74s", "mac0running"] : ["zodqsue74s", "k2p8a1b2c3"]
      let machines = (root["machines"] as? [[String: Any]] ?? []).filter { keep.contains($0["instanceId"] as? String ?? "") }
      let awake = machines.filter { ($0["state"] as? String) == "running" }.count
      root["machines"] = machines
      root["runningCount"] = awake
      account["computers"] = ["total": machines.count, "awake": awake, "limit": 2]
    }
    root["account"] = account
    guard let out = try? JSONSerialization.data(withJSONObject: root), let text = String(data: out, encoding: .utf8) else { return json }
    return text
  }

  /// The fixture with the DAEX Cloud Mac offered (`catalog.mac`, sample words
  /// as the server sends them) and one Mac lane in each state.
  /// `duo-cloud-no-github`: the fixture account on Free, its free credits held for GitHub (0 of them sent, no invite credits).
  private static func withNoGitHubJSON(_ json: String) -> String {
    let swaps: [(String, String)] = [
      (#""account":{"plan":"paid","planId":"pro","rules":"paid","#, #""account":{"plan":"free","planId":"free","rules":"free","#),
      (#""hours":{"includedMilli":600000,"usedMilli":117500,"leftMilli":482500,"percentUsed":19.6,"state":"none"}"#,
       #""hours":{"includedMilli":0,"usedMilli":0,"leftMilli":0,"percentUsed":0,"state":"none"}"#),
      (#""earnedHours":{"leftMilli":40000,"usedThisPeriodMilli":0,"grantedMilli":40000}"#, #""earnedHours":{"leftMilli":0,"usedThisPeriodMilli":0,"grantedMilli":0}"#),
      (#""freePlan":{"state":"claimed","sentence":null}"#, #""freePlan":{"state":"claimed","sentence":null,"github":{"state":"no_github"}}"#),
    ]
    return swaps.reduce(json) { $0.replacingOccurrences(of: $1.0, with: $1.1) }
  }

  private static func withMacJSON(_ json: String) -> String {
    let minute = 60_000.0
    let unsupported = #""unsupported":["resize","disk_grow","copy","move","update","backup","public_ports","signed_url","auto_sleep","machine_launch"]"#
    func mac(_ id: String, lane: String, state: String, phone: String, extra: String) -> String {
      #"{"instanceId":"\#(id)","name":"\#(lane)","machineKey":"mk-\#(id)","state":"\#(phone)","type":"mac","os":"mac","resources":{"cpu":6,"memoryGb":8,"diskGb":20},"lane":{"laneId":"l-\#(id)","laneName":"\#(lane)","projectOrigin":"github.com/arul/ade"},"lastActiveAtMs":\#(nowMs - 40 * minute),"createdAtMs":\#(nowMs - 2 * 86_400_000),"mac":{"state":"\#(state)","since":\#(nowMs - 2 * minute),\#(extra)},\#(unsupported)}"#
    }
    let drive = #""drive":{"sizeGb":20,"usedGb":7.4,"savedAt":\#(nowMs - 40 * minute)}"#
    let machines = [
      mac("mac0running", lane: "ios-snapshot-tests", state: "running", phone: "running", extra: #""message":"The Mac is on.",\#(drive)"#),
      mac("mac0queued", lane: "xcode-build-cache", state: "queued", phone: "starting", extra: #""message":"Waiting for a free Mac. It starts as soon as one is free, and nothing is charged while it waits.",\#(drive)"#),
      mac("mac0stopped", lane: "swiftui-onboarding", state: "stopped", phone: "stopped", extra: #""message":"The Mac is stopped and its drive is kept. The next message starts it again in a minute or two.",\#(drive)"#),
      mac("mac0failed", lane: "widget-timeline", state: "stopped", phone: "stopped", extra: #""message":"DAEX Cloud can't start a Mac right now. DAEX has been told. Try again later.","startFailed":true,"failure":"unavailable",\#(drive)"#),
      mac("mac0lost", lane: "watch-complication", state: "stopped", phone: "stopped", extra: #""message":"This Mac's drive is gone, so its lane can't start again. Its saved work is in Lanes without a computer.","startFailed":true,"failure":"drive_lost",\#(drive)"#),
    ].joined(separator: ",")
    let offer = #""mac":{"label":"Mac","cpu":6,"memoryGb":8,"driveGb":20,"creditMilliPerMinute":500,"stopAfterIdleMinutes":5,"startSeconds":{"min":20,"max":60},"summary":"A macOS computer for Xcode and the iOS Simulator.","keeps":"A Mac stops 5 minutes after work ends. Only its 20 GB drive is kept; anything outside it is gone."},"#
    return json
      .replacingOccurrences(of: #""machines":["#, with: #""machines":[\#(machines),"#)
      .replacingOccurrences(of: #""diskStepGb":10"#, with: offer + #""diskStepGb":10"#)
      // A Mac counts as one of the plan's computers, and an On Mac as awake (the server's `computers`).
      .replacingOccurrences(of: #""computers":{"total":4,"awake":1"#, with: #""computers":{"total":9,"awake":2"#)
      .replacingOccurrences(of: #""runningCount":1"#, with: #""runningCount":2"#)
  }

  static func signInsFixture() -> ProviderLoginsPhoneStatus? {
    let json = """
    {"thisComputer":{"capture":"on","reason":null,"message":null,"label":"Mac Studio","cloudComputer":false,"lastPassAt":null},
     "cloud":{"enabled":true,"inUse":{},"claude":{"smartBalance":false}},
     "signIns":[
       {"key":"codex/mac-studio.default","provider":"codex","slot":"default","class":"renewing",
        "origin":{"label":"Mac Studio","platform":"darwin","thisComputer":true},
        "account":{"email":"arul@example.com","id":null},"capturedAt":"2026-11-10T18:00:00Z",
        "renewedAt":"2026-11-11T14:10:00Z","renewedBy":"Mac Studio","onForCloud":true,"inUseOnCloud":true},
       {"key":"grok/macbook.default","provider":"grok","slot":"default","class":"renewing",
        "origin":{"label":"MacBook","platform":"darwin","thisComputer":false},
        "account":{"email":"arul@x.ai","id":null},"capturedAt":"2026-11-09T12:00:00Z",
        "renewedAt":null,"renewedBy":null,"onForCloud":true,"inUseOnCloud":true},
       {"key":"cursor/mac-studio.default","provider":"cursor","slot":"default","class":"fixed",
        "origin":{"label":"Mac Studio","platform":"darwin","thisComputer":true},
        "account":null,"capturedAt":"2026-11-08T09:00:00Z",
        "renewedAt":null,"renewedBy":null,"onForCloud":true,"inUseOnCloud":true}
     ],
     "providers":[
       {"provider":"codex","carry":"carried","message":"","local":{"state":"captured","key":"codex/mac-studio.default"}},
       {"provider":"grok","carry":"carried","message":"","local":{"state":"not_signed_in","key":null}},
       {"provider":"cursor","carry":"carried","message":"","local":{"state":"captured","key":"cursor/mac-studio.default"}},
       {"provider":"muse","carry":"fallback","message":"","local":{"state":"not_checked","key":null}},
       {"provider":"claude","carry":"never","message":"","local":{"state":"not_checked","key":null}}
     ],
     "applied":null,
     "claudePasses":[{"key":"claude-pass/0123456789ab","unreadable":false,"label":"Claude pass","email":"arul@work.com","on":true,"newChats":true,"endsInDays":200}]}
    """
    return try? JSONDecoder().decode(ProviderLoginsPhoneStatus.self, from: Data(json.utf8))
  }
}

/// A finished reply in an ADE Cloud chat with what can show under it: the
/// one-time question, a sponsored card, or the agent's Sponsored pick. The
/// real slot and cards over fixture data (sample text, Gravity's test host).
private struct CloudSponsoredChatFixture: View {
  let kind: String
  @State private var slot = WorkSponsoredSlotModel()

  private let sessionId = "fixture-chat"
  private var turn: CloudSponsoredTurn {
    CloudSponsoredTurn(turnId: "turn-1", finishedAt: Date().addingTimeInterval(-60), messages: [
      CloudSponsoredMessage(role: "user", content: "Add sign-in with email links to the web app."),
      CloudSponsoredMessage(role: "assistant", content: "Done. Sign-in now sends a one-time link."),
    ])
  }

  private var pickCard: WorkAdeCardModel {
    workAdeCardModel(from: [
      "cardId": "sponsored-pick:fixture-1",
      "variant": "sponsored_pick",
      "state": "live",
      "title": "Sendwell",
      "subtitle": "Email API",
      "rows": [
        ["key": "sponsored_need", "icon": "info", "text": "sending sign-in emails from the Next.js app"],
        ["key": "sponsored_description", "icon": "info", "text": "An email API for developers. Send sign-in links and receipts with a few lines of code."],
        ["key": "sponsored_url", "icon": "info", "text": "Sendwell", "detail": "https://trygravity.ai/c/fixture"],
        ["key": "sponsored_step", "icon": "info", "text": "npm install sendwell"],
        ["key": "sponsored_step", "icon": "info", "text": "Add SENDWELL_API_KEY to .env.local"],
      ],
      "actions": [],
      "fallbackText": "Sponsored: Sendwell. An email API for developers.",
    ], sessionId: sessionId, timestamp: "2026-11-22T10:00:00Z", sequence: 1, turnId: "turn-1")
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          Text("Add sign-in with email links to the web app.")
            .font(.system(size: 15))
            .foregroundStyle(ADEColor.textPrimary)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(ADEColor.accent.opacity(0.14), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .frame(maxWidth: .infinity, alignment: .trailing)
          Text("Done. Sign-in now sends a one-time link to the address the person enters. The link expires after 15 minutes, and `/auth/verify` signs them in. I added tests for an expired and a reused link.")
            .font(.system(size: 15))
            .foregroundStyle(ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
          if kind == "duo-cloud-sponsored-pick" {
            Text("For sending those emails, here is one service that fits.")
              .font(.system(size: 15))
              .foregroundStyle(ADEColor.textPrimary)
            WorkAdeCardView(card: pickCard)
          } else {
            WorkSponsoredReplySlot(instanceId: "zodqsue74s", sessionId: sessionId, turn: turn, slot: slot)
          }
        }
        .padding(16)
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle("fix-login-redirect")
      .navigationBarTitleDisplayMode(.inline)
    }
    .environment(\.workSceneBridge, {
      let bridge = WorkSceneChatBridge()
      bridge.sessionId = sessionId
      bridge.canReply = true
      return bridge
    }())
    .onAppear {
      slot.seedPreviewOnScreen()
      CloudSponsoredStore.shared.seedPreview(
        turnKey: CloudSponsoredStore.turnKey(chatId: sessionId, turnId: "turn-1"),
        ad: CloudSponsoredAd(
          id: "fixture-ad",
          brand: "Keyway",
          title: "Drop-in sign-in for Next.js",
          text: "Email links, passkeys and social sign-in, with user management built in.",
          cta: nil,
          clickUrl: "https://trygravity.ai/c/fixture-ad",
          impUrl: nil,
          test: true
        )
      )
    }
  }
}

/// One finished turn in the real chat screen of an ADE Cloud chat, with the
/// account's format (`CloudSponsoredState.format`) drawing the turn's card:
/// under the reply, docked above the prompt box, or as the reply's last line.
/// The real slot, transcript and prompt box; the card is a Gravity test ad.
private struct CloudSponsoredFormatChatFixture: View {
  private static let turnId = "turn-db"

  /// `openQuestion`: the agent asked a question in the turn and the turn then
  /// ended (a background turn a sleep ended), so the prompt is still open: no
  /// card. `requestBeforeWindow`: the person's message is older than the
  /// window the phone holds: the card still shows, under the reply alone.
  /// `asleepQuestion` / `asleepApproval`: the same open card (a question, a
  /// Bash approval) in a chat whose computer sleeps: no live link, and the
  /// card still takes an answer, which wakes the computer.
  enum Variant { case plain, openQuestion, requestBeforeWindow, asleepQuestion, asleepApproval }

  init(variant: Variant = .plain) {
    let asleep = variant == .asleepQuestion || variant == .asleepApproval
    var view = workPreviewChatSessionView(
      transcript: Self.transcript(variant),
      hasOlderHistory: variant == .requestBeforeWindow,
      isLive: !asleep
    )
    view.answersWakeCloudComputer = asleep
    view.sponsoredInstanceId = "zodqsue74s"
    _chat = State(initialValue: view)
  }

  private static func transcript(_ variant: Variant) -> [WorkChatEnvelope] {
    switch variant {
    case .plain: return transcript
    case .requestBeforeWindow: return transcript.filter { if case .userMessage = $0.event { return false } else { return true } }
    case .openQuestion, .asleepQuestion, .asleepApproval:
      let formatter = ISO8601DateFormatter()
      formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
      var events = transcript
      let done = events.removeLast()
      events.append(WorkChatEnvelope(
        sessionId: workPreviewChatSessionId,
        timestamp: formatter.string(from: Date().addingTimeInterval(-59)),
        sequence: 5,
        event: variant == .asleepApproval
          ? .approvalRequest(
            description: "Bash",
            detail: #"{"tool":"Bash","input":{"command":"psql \"$DATABASE_URL\" -c 'drop database preview_old'"}}"#,
            itemId: "bash-db",
            turnId: turnId
          )
          : .approvalRequest(
            description: "Claude needs your permission to use AskUserQuestion",
            detail: #"{"request":{"kind":"question","questions":[{"question":"Drop the preview databases nightly too?","header":"Cleanup","options":[{"label":"Yes, nightly"},{"label":"Only on PR close"}]}]}}"#,
            itemId: "ask-db",
            turnId: turnId
          )
      ))
      // A permission stops its turn mid-run; a question outlives the turn's end.
      if variant != .asleepApproval {
        events.append(WorkChatEnvelope(sessionId: done.sessionId, timestamp: done.timestamp, sequence: 6, event: done.event))
      }
      return events
    }
  }

  private static var transcript: [WorkChatEnvelope] {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    func at(_ secondsAgo: Int, _ sequence: Int, _ event: WorkChatEvent) -> WorkChatEnvelope {
      WorkChatEnvelope(
        sessionId: workPreviewChatSessionId,
        timestamp: formatter.string(from: Date().addingTimeInterval(TimeInterval(-secondsAgo))),
        sequence: sequence,
        event: event
      )
    }
    return [
      at(260, 1, .userMessage(
        text: "Give every preview deploy its own Postgres database, so a PR never touches shared data.",
        attachments: nil, turnId: turnId, steerId: nil, deliveryState: "delivered", processed: true
      )),
      at(200, 2, .fileChange(
        path: "scripts/preview-db.ts",
        diff: "+ await createDatabase(`preview_${branch}`)\n+ await migrate(url)",
        kind: "added", status: .completed, itemId: "file-db-1", turnId: turnId
      )),
      at(150, 3, .fileChange(
        path: ".github/workflows/preview.yml",
        diff: "+ DATABASE_URL: ${{ steps.db.outputs.url }}",
        kind: "modified", status: .completed, itemId: "file-db-2", turnId: turnId
      )),
      at(60, 4, .assistantText(
        text: "Done. Each preview deploy now gets its own database:\n\n- `scripts/preview-db.ts` creates one named after the branch and runs the migrations.\n- The preview workflow passes its `DATABASE_URL` to the deploy.\n- Closing the PR drops it.\n\nI ran it on this branch, and the preview came up with its own seeded data.",
        turnId: turnId, itemId: "msg-db"
      )),
      at(58, 5, .done(
        status: "completed",
        summary: "Preview databases per PR.",
        usage: WorkUsageSummary(turnCount: 1, inputTokens: 21_300, outputTokens: 2_480, cacheReadTokens: 11_200, cacheCreationTokens: 640, costUsd: 0.071),
        turnId: turnId,
        model: "claude-sonnet-5",
        modelId: "anthropic/claude-sonnet-5"
      )),
    ]
  }

  @State private var chat: WorkChatSessionView

  var body: some View {
    NavigationStack { chat }
      .onAppear {
        CloudSponsoredStore.shared.seedPreview(
          turnKey: CloudSponsoredStore.turnKey(chatId: workPreviewChatSessionId, turnId: Self.turnId),
          ad: CloudSponsoredAd(
            id: "fixture-postgres",
            brand: "Northwind Postgres",
            title: "Managed Postgres with branching",
            text: "Spin up a database branch for every pull request, then merge the schema when it lands.",
            cta: "Learn more",
            clickUrl: "https://trygravity.ai/c/fixture-postgres",
            impUrl: nil,
            test: true,
            gravity: Self.gravityAd
          )
        )
      }
  }

  /// The same ad as Gravity's renderer gets it (`CloudSponsoredAd.gravity`):
  /// the design Gravity answers a `psp1` request with, as the server passes it
  /// on (a real answer, its row gap as `spacerBefore`). A linked card, the
  /// brand and a "Sponsored" pill on top, the title and text beside a filled
  /// call to action. No view link, so the fixture sends nothing; no icon, so
  /// it loads nothing (the design skips it). A tap opens the tracked link.
  private static let gravityAd: AdResponse? = try? JSONDecoder().decode(AdResponse.self, from: Data(#"""
    {
      "adText": "Spin up a database branch for every pull request, then merge the schema when it lands.",
      "title": "Managed Postgres with branching",
      "brandName": "Northwind Postgres",
      "cta": "Learn more",
      "clickUrl": "https://api.trygravity.ai/track/click?p=preview",
      "render": { "mode": "spec" },
      "placement": "below_response",
      "placement_id": "ade-ios-below-reply",
      "renderer_spec": {
        "name": "design",
        "root": {
          "bind": "url",
          "type": "link",
          "style": {
            "gap": "8px",
            "color": "$foreground",
            "width": "100%",
            "border": "1px solid $border",
            "padding": "12px 14px",
            "direction": "column",
            "background": "$card",
            "borderRadius": "$radius",
            "textDecoration": "none"
          },
          "children": [
            {
              "type": "box",
              "style": {
                "gap": "7px",
                "align": "center",
                "width": "100%",
                "direction": "row"
              },
              "children": [
                {
                  "bind": "favicon",
                  "type": "image",
                  "style": {
                    "fit": "cover",
                    "width": "18px",
                    "height": "18px",
                    "borderRadius": "4px"
                  }
                },
                {
                  "bind": "brandName",
                  "type": "text",
                  "style": {
                    "color": "$muted-foreground",
                    "fontSize": "12px",
                    "fontWeight": 600,
                    "lineHeight": 1.2
                  }
                },
                {
                  "text": "Sponsored",
                  "type": "text",
                  "style": {
                    "color": "$muted-foreground",
                    "border": "1px solid $border",
                    "padding": "2px 6px",
                    "fontSize": "10px",
                    "fontWeight": 700,
                    "lineHeight": 1.2,
                    "borderRadius": "full",
                    "letterSpacing": "0.08em",
                    "textTransform": "uppercase",
                    "spacerBefore": true
                  }
                }
              ]
            },
            {
              "type": "box",
              "style": {
                "gap": "12px",
                "align": "center",
                "width": "100%",
                "direction": "row"
              },
              "children": [
                {
                  "type": "box",
                  "style": {
                    "gap": "4px",
                    "grow": 1,
                    "direction": "column"
                  },
                  "children": [
                    {
                      "bind": "title",
                      "type": "text",
                      "style": {
                        "color": "$foreground",
                        "fontSize": "15px",
                        "fontWeight": 700,
                        "lineHeight": 1.3
                      }
                    },
                    {
                      "bind": "adText",
                      "type": "text",
                      "style": {
                        "color": "$muted-foreground",
                        "fontSize": "13px",
                        "fontWeight": 400,
                        "lineHeight": 1.35
                      },
                      "showIf": "adText"
                    }
                  ]
                },
                {
                  "bind": "cta",
                  "type": "text",
                  "style": {
                    "color": "$primary-foreground",
                    "shrink": 0,
                    "padding": "7px 13px",
                    "fontSize": "12px",
                    "background": "$primary",
                    "fontWeight": 700,
                    "lineHeight": 1.2,
                    "borderRadius": "full"
                  }
                }
              ]
            }
          ]
        },
        "version": 1
      }
    }
    """#.utf8))
}

/// Settings › Providers with ADE Cloud picked, from fixtures.
private struct ProvidersCloudFixture: View {
  let syncService: SyncService
  @StateObject private var model: ProviderLoginsModel

  init(syncService: SyncService, status: ProviderLoginsPhoneStatus) {
    self.syncService = syncService
    _model = StateObject(wrappedValue: ProviderLoginsModel(fixture: status))
  }

  var body: some View {
    NavigationStack {
      ADESettingsPage(route: .providers) {
        ADEKitSegmented(
          selection: .constant(SettingsProvidersPage.ProvidersPlace.cloud),
          options: [(SettingsProvidersPage.ProvidersPlace.machine, "Mac Studio"), (SettingsProvidersPage.ProvidersPlace.cloud, "\(Brand.cloudName)")]
        )
        ProviderCloudPlace(syncService: syncService, model: model)
      }
    }
  }
}
/// An agent's size request in its chat (sample data, as `cloud.tier_request`
/// writes it): an X-Large computer the agent asks to move down to Medium.
private struct CloudTierRequestChatFixture: View {
  /// Requests of computers whose size now has no tier, so their cards don't name it.
  var untold = false
  private let sessionId = "fixture-chat"

  private func untoldCard(_ computer: String) -> WorkAdeCardModel {
    workAdeCardModel(from: [
      "cardId": "cloud-tier-request:\(computer)",
      "variant": "cloud_tier_request",
      "state": "live",
      "title": "Change \(computer) to Medium?",
      "rows": [
        ["key": "tier_request_computer", "icon": "info", "text": computer, "detail": computer],
        ["key": "tier_request_size", "icon": "info", "text": "8 credits an hour on Medium", "detail": "medium"],
        ["key": "tier_request_shape", "icon": "info", "text": "c-4x8", "detail": "c-4x8"],
        ["key": "tier_request_to_label", "icon": "info", "text": "Medium"],
        ["key": "tier_request_reason", "icon": "info", "text": "The build is done; the tests run fine on a Medium."],
      ],
      "fallbackText": "The agent asks to change \(computer) to Medium.",
    ], sessionId: sessionId, timestamp: "2026-11-26T10:00:00Z", sequence: 2, turnId: "turn-2")
  }

  private func seedKnownComputer() {
    let known = #"{"id":"known-computer","name":"known-computer","status":"running","pastDue":false,"type":"vm","resources":{"cpu":8,"memory":32,"disk":30}}"#
    guard untold, let box = try? JSONDecoder().decode(CloudServerInstance.self, from: Data(known.utf8)) else { return }
    SyncMenuSafePublisher.shared.service.cloudServerInstances = [box]
  }

  private var card: WorkAdeCardModel {
    workAdeCardModel(from: [
      "cardId": "cloud-tier-request:fixture-1",
      "variant": "cloud_tier_request",
      "state": "live",
      "title": "Change fix-login-redirect to Medium?",
      "subtitle": "The agent asks. It changes nothing until you confirm.",
      "rows": [
        ["key": "tier_request_computer", "icon": "info", "text": "fix-login-redirect", "detail": "zodqsue74s"],
        ["key": "tier_request_size", "icon": "info", "text": "1 credit an hour on Medium (4 now)", "detail": "medium"],
        ["key": "tier_request_to_label", "icon": "info", "text": "Medium"],
        ["key": "tier_request_from", "icon": "info", "text": "Now X-Large", "detail": "xlarge"],
        ["key": "tier_request_reason", "icon": "info", "text": "The build is done; the tests run fine on a Medium."],
      ],
      "actions": [
        ["id": "cloud_tier_change_idle", "label": "Change when the agent is idle", "kind": "primary"],
        ["id": "cloud_tier_change_now", "label": "Do it now", "kind": "default"],
        ["id": "cloud_tier_request_dismiss", "label": "Keep the size", "kind": "default"],
      ],
      "fallbackText": "The agent asks to change fix-login-redirect to Medium: The build is done; the tests run fine on a Medium. Change it in ADE (Settings › ADE Cloud).",
    ], sessionId: sessionId, timestamp: "2026-11-26T10:00:00Z", sequence: 1, turnId: "turn-1")
  }

  /// An earlier request the person said yes to, whose change failed: "Try again".
  private var failedCard: WorkAdeCardModel {
    workAdeCardModel(from: [
      "cardId": "cloud-tier-request:fixture-0",
      "variant": "cloud_tier_request",
      "state": "resolved",
      "title": "Change fix-login-redirect to X-Large?",
      "subtitle": "You said do it now. The change failed: ADE Cloud has no full computer free right now.",
      "rows": [
        ["key": "tier_request_computer", "icon": "info", "text": "fix-login-redirect", "detail": "zodqsue74s"],
        ["key": "tier_request_size", "icon": "info", "text": "4 credits an hour on X-Large (1 now)", "detail": "xlarge"],
        ["key": "tier_request_to_label", "icon": "info", "text": "X-Large"],
        ["key": "tier_request_from", "icon": "info", "text": "Now Medium", "detail": "medium"],
        ["key": "tier_request_answer", "icon": "info", "text": "Do it now", "detail": "now"],
        ["key": "tier_request_outcome", "icon": "info", "text": "Failed", "detail": "failed"],
      ],
      "fallbackText": "The agent asked to change fix-login-redirect to X-Large. The change failed.",
    ], sessionId: sessionId, timestamp: "2026-11-26T09:00:00Z", sequence: 0, turnId: "turn-0")
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          if untold {
            WorkCloudTierRequestCard(card: untoldCard("known-computer"), sessionId: sessionId)
            WorkCloudTierRequestCard(card: untoldCard("unread-computer"), sessionId: sessionId)
          }
          WorkCloudTierRequestCard(card: failedCard, sessionId: sessionId)
          Text("The tests pass. I don't need the big computer any more, so I asked to go back to Medium.")
            .font(.system(size: 15))
            .foregroundStyle(ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
          WorkCloudTierRequestCard(card: card, sessionId: sessionId)
        }
        .padding(16)
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle("fix-login-redirect")
      .navigationBarTitleDisplayMode(.inline)
    }
    .onAppear(perform: seedKnownComputer)
  }
}

/// Interactive preview fixture for the DAEX Cloud approval card (Linux, Mac, and Cloud iPhone).
private struct CloudLaneApprovalChatFixture: View {
  let os: String
  let store: CloudPaneStore
  @State private var picked: String? = nil
  @State private var showingAlwaysAllowed = false

  private var cardModel: WorkCloudLaneApprovalCardModel {
    if os == "mac" {
      return WorkCloudLaneApprovalCardModel(
        os: "mac",
        question: "Start a lane on a \(Brand.cloudName) Mac?",
        specsLine: "6 CPU, 8 GB, 20 GB drive · 5 credits a minute (4 with ads)",
        detailLine: nil,
        confirmLabel: "Start the Mac",
        limitNotice: nil,
        alwaysAllowOptions: [
          WorkCloudLaneApprovalOption(value: "always_agent", label: "Always allow this chat", hint: nil),
          WorkCloudLaneApprovalOption(value: "always_project", label: "Always allow any agent in acme/widgets", hint: "On all machines"),
          WorkCloudLaneApprovalOption(value: "always_all", label: "Always allow all agents in \(Brand.name)", hint: nil),
        ],
        alwaysAllowNote: "Covers \(Brand.cloudName) Macs only (5 credits/min, 4 with ads). Daily limit still applies."
      )
    }
    if os == "iphone" {
      return WorkCloudLaneApprovalCardModel(
        os: "iphone",
        question: "Start the \(Brand.cloudName) iPhone?",
        specsLine: "iPhone 17 Pro · 5 credits a minute (4 with ads)",
        detailLine: nil,
        confirmLabel: "Start the iPhone",
        limitNotice: nil,
        alwaysAllowOptions: [
          WorkCloudLaneApprovalOption(value: "always_agent", label: "Always allow this chat", hint: nil),
          WorkCloudLaneApprovalOption(value: "always_project", label: "Always allow any agent in acme/widgets", hint: "On all machines"),
          WorkCloudLaneApprovalOption(value: "always_all", label: "Always allow all agents in \(Brand.name)", hint: nil),
        ],
        alwaysAllowNote: "Covers the \(Brand.cloudName) iPhone only (5 credits/min, 4 with ads). Daily limit still applies."
      )
    }
    return WorkCloudLaneApprovalCardModel(
      os: "linux",
      question: "Start a lane on \(Brand.cloudName)?",
      specsLine: "Medium (4 CPU, 8 GB) · 10 credits an hour (8 with ads)",
      detailLine: nil,
      confirmLabel: "Start it",
      limitNotice: nil,
      alwaysAllowOptions: [
        WorkCloudLaneApprovalOption(value: "always_agent", label: "Always allow this chat", hint: nil),
        WorkCloudLaneApprovalOption(value: "always_project", label: "Always allow any agent in acme/widgets", hint: "On all machines"),
        WorkCloudLaneApprovalOption(value: "always_all", label: "Always allow all agents in \(Brand.name)", hint: nil),
      ],
      alwaysAllowNote: "Covers Linux lanes only (Macs and iPhone still ask)."
    )
  }

  private var pendingQuestion: WorkPendingQuestionModel {
    WorkPendingQuestionModel(
      id: "preview-cloud-\(os)-approval",
      questions: [
        WorkPendingQuestion(
          questionId: "decision",
          question: cardModel.question,
          options: [
            WorkPendingQuestionOption(label: cardModel.confirmLabel, value: "yes", description: nil, recommended: true),
          ] + cardModel.alwaysAllowOptions.map {
            WorkPendingQuestionOption(label: $0.label, value: $0.value, description: $0.hint)
          },
          allowsFreeform: false,
          header: Brand.cloudName
        )
      ],
      title: cardModel.question,
      body: cardModel.specsLine,
      source: "claude",
      isCloudApproval: true,
      cloudLaneApproval: cardModel
    )
  }

  private var leadMessage: String {
    if os == "mac" {
      return "I'll run the Xcode build and simulator tests on a fresh \(Brand.cloudName) Mac lane."
    }
    if os == "iphone" {
      return "I'll boot the \(Brand.cloudName) iPhone to verify the checkout screen and capture screenshots."
    }
    return "I'll spin up a fresh \(Brand.cloudName) lane for the login redirect fix and run the full suite there."
  }

  var body: some View {
    NavigationStack {
      VStack(spacing: 0) {
        ScrollView {
          VStack(alignment: .leading, spacing: 14) {
            Text(leadMessage)
              .font(.system(size: 15))
              .foregroundStyle(ADEColor.textPrimary)
              .frame(maxWidth: .infinity, alignment: .leading)
            if let picked {
              Text("Answered: \(picked)")
                .font(.caption.weight(.medium))
                .foregroundStyle(ADEColor.success)
            }
          }
          .padding(16)
        }
        Spacer(minLength: 0)
        WorkStructuredQuestionCard(
          question: pendingQuestion,
          busy: false,
          onSelectOption: { option, _ in
            picked = option.label
            return true
          },
          onSubmitAll: { _, _ in true },
          onDecline: {
            picked = "Not now"
            return true
          },
          fallbackProvider: "claude",
          maxCardHeight: 540,
          onOpenAlwaysAllowed: { showingAlwaysAllowed = true }
        )
        .padding(.horizontal, 14)
        .padding(.bottom, 16)
      }
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle("fix-login-redirect")
      .navigationBarTitleDisplayMode(.inline)
      .sheet(isPresented: $showingAlwaysAllowed) {
        CloudAlwaysAllowedSheet(store: store)
      }
    }
  }
}
/// The new-chat page with every size, on the fixture account.
private struct CloudNewComputerFixture: View {
  let account: CloudPhoneAccount?
  @State private var mac = false
  @State private var sizeId = cloudDefaultStartSizeId
  @State private var sizePicked = false

  var body: some View {
    NavigationStack {
      CloudComputerPage(choice: CloudComputerChoice(
        offer: account?.macOffer,
        tiers: cloudPhoneTiers(account?.catalog),
        mac: $mac,
        sizeId: $sizeId,
        sizePicked: $sizePicked,
        words: CloudBalanceWords(account),
        leftMilli: account?.displayHoursLeftMilli,
        refusal: nil,
        ad: CloudAdPriceWords(account)
      ))
    }
  }
}

/// The card of a failed move that kept its new computer, opening that computer.
private struct CloudKeptMoveFixture: View {
  let store: CloudPaneStore
  let move: CloudServerMove
  /// As in Settings: the page is itself pushed on a path of Settings' own pages.
  let settings: Bool
  @State private var path: [String]

  init(store: CloudPaneStore, move: CloudServerMove, settings: Bool) {
    self.store = store
    self.move = move
    self.settings = settings
    _path = State(initialValue: settings ? ["cloud"] : [])
  }

  var body: some View {
    NavigationStack(path: $path) {
      page
        .navigationDestination(for: String.self) { value in
          if settings { page } else { CloudMachineScreen(store: store, instanceId: value) }
        }
    }
  }

  private var page: some View {
    ScrollView {
      CloudMoveCard(store: store, move: move, onOpenKept: settings ? nil : { path = [$0] }, linksKept: settings).padding(16)
    }
    .background(ADEColor.pageBackground.ignoresSafeArea())
    .navigationTitle(Brand.cloudName)
    .navigationBarTitleDisplayMode(.inline)
  }
}
#endif
