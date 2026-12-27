import SwiftUI

/// The phone's "What's new": the desktop's pages (`announcementPages.ts`), same
/// ids and same order, told for a phone. `check-repo-invariants.mjs` keeps the
/// two lists equal, so a page added to one is added to the other.
///
/// It opens by itself on the Hub once per app update that brings pages, two at
/// most, and never on a new install (`WhatsNewSeen`). Settings › General opens
/// all of them any time.
struct WhatsNewPage: Identifiable, Equatable {
  /// What fills the page beside the words.
  enum Art: Equatable {
    /// A screen of the phone app, from the asset catalog.
    case phone(String, label: String)
    /// A computer's window, wider than it is tall.
    case window(String, label: String)
    /// Drawn here, for a feature no single screen shows.
    case scene(WhatsNewScene)
  }

  /// One thing the feature does, floating on the picture's edge.
  struct Callout: Equatable {
    let symbol: String
    let tint: Color
    let title: String
    let detail: String
  }

  /// The desktop page's id. Never reuse one for a different page.
  let id: String
  /// Names the page in the list of pages.
  let title: String
  /// Where the feature lives: its mark and name.
  let symbol: String
  let place: String
  /// `*words*` are lit.
  let headline: String
  let sentence: String
  let art: Art
  var callouts: [Callout] = []
  /// A scout peeking over the picture.
  var scout: BotAnimal? = nil
  /// The Lead's own rocket instead.
  var showsLead = false

  /// The headline without its marks, for VoiceOver.
  var plainHeadline: String { headline.replacingOccurrences(of: "*", with: "") }

  static let textYourScoutId = "text-your-scout"

  static let all: [WhatsNewPage] = [
    WhatsNewPage(
      id: "leads", title: "Leads", symbol: "person.3.fill", place: "Leads",
      headline: "One chat that *runs the rest*.",
      sentence: "Give a Lead the whole job. It splits the work into chats, keeps track of them, and tells you when it's done or needs you.",
      art: .phone("WhatsNewLeads", label: "The Work list with two Leads at the top, one of them running three chats"),
      callouts: [
        Callout(symbol: "square.stack.3d.up.fill", tint: WhatsNewTint.violet, title: "A tidy list", detail: "Its chats stay inside the Lead"),
        Callout(symbol: "bell.fill", tint: WhatsNewTint.amber, title: "Quiet until it matters", detail: "It pings you only when needed"),
      ],
      showsLead: true
    ),
    WhatsNewPage(
      id: "text-your-scout", title: "Text your \(Brand.botNoun)", symbol: "message.fill", place: "iMessage",
      headline: "Text your *\(Brand.botNoun)*.",
      sentence: "Pick one \(Brand.botNoun) and it gets a number you can text. Ask how things are going, send a picture, or give it work.",
      art: .scene(.texts)
    ),
    WhatsNewPage(
      id: "claude-gpt-free", title: "Claude and GPT for free", symbol: "sparkle", place: "\(Brand.name) Free Models",
      headline: "Claude and GPT, *for free*.",
      sentence: "Claude Haiku 5.5, GPT-6 Luna and five more, with no AI account or key. Ads in the chat pay for them.",
      art: .phone("WhatsNewClaudeGptFree", label: "The model picker with \(Brand.name) Free Models and what is left today"),
      callouts: [
        Callout(symbol: "infinity", tint: WhatsNewTint.green, title: "Unlimited in normal use", detail: "DeepSeek and GLM"),
        Callout(symbol: "sparkle", tint: WhatsNewTint.amber, title: "More with Plus", detail: "GPT-6.2 Sol and two others"),
      ],
      scout: .cat
    ),
    WhatsNewPage(
      id: "everyday-things", title: "Small things, every day", symbol: "heart.fill", place: "Everyday",
      headline: "Small things, *every day*.",
      sentence: "A few new ones that make a normal day easier, and some you may have missed.",
      art: .scene(.everyday)
    ),
    WhatsNewPage(
      id: "daex-voice", title: "Talk to your agents", symbol: "waveform", place: "Voice",
      headline: "Talk to your agents *out loud*.",
      sentence: "Call any chat or \(Brand.botNoun) for up to 10 minutes. It comes with Plus, Pro and Max, or use your own Gemini key or ChatGPT sign-in.",
      art: .phone("WhatsNewVoice", label: "A voice call with a chat about its tests"),
      callouts: [
        Callout(symbol: "lock.fill", tint: WhatsNewTint.green, title: "Even when locked", detail: "Or hands-free on AirPods"),
        Callout(symbol: "hand.raised.fill", tint: WhatsNewTint.amber, title: "Say stop", detail: "It stops right away"),
      ]
    ),
    WhatsNewPage(
      id: "screen-control", title: "Help on your screen", symbol: "cursorarrow.click.2", place: "On your computer",
      headline: "Help, *right on your screen*.",
      sentence: "On your Mac or Windows PC, a \(Brand.botNoun) can show you where to click, or do the steps for you in the app in front of you.",
      art: .window("WhatsNewScreenControl", label: "A \(Brand.botNoun)'s arrows and labels over an app on a computer: pick the page you want, then click Export"),
      callouts: [
        Callout(symbol: "cursorarrow.click", tint: WhatsNewTint.violet, title: "Show me, Assist or Drive", detail: "You pick how far it goes"),
        Callout(symbol: "hand.raised.fill", tint: WhatsNewTint.amber, title: "Your hand stops it", detail: "Risky steps wait for you"),
      ],
      scout: .owl
    ),
    WhatsNewPage(
      id: "ademark", title: "Faster and lighter", symbol: "gauge.with.dots.needle.67percent", place: "Speed",
      headline: "*Faster and lighter* than the rest.",
      sentence: "We ran 14 agent apps on the same Mac. \(Brand.name) shows Claude's reply first and needs the least memory for 5 agents.",
      art: .scene(.benchmark)
    ),
    WhatsNewPage(
      id: "iphone-apps", title: "Build and ship iPhone apps", symbol: "apple.logo", place: "iPhone apps",
      headline: "Build *iPhone apps* anywhere.",
      sentence: "On Windows or Linux, your app runs on an iPhone in \(Brand.cloudName). Your agent can put it on this phone too.",
      art: .scene(.ship)
    ),
    WhatsNewPage(
      id: "agents-together", title: "Agents that work together", symbol: "person.2.fill", place: "Agent teams",
      headline: "Agents that *work together*.",
      sentence: "Type @ and pick any model, from any provider, to take part of the task. Each one runs on its own and reports back.",
      art: .phone("WhatsNewAgentsTogether", label: "A chat that gave parts of a task to two models, and what each one reported"),
      callouts: [
        Callout(symbol: "at", tint: WhatsNewTint.violet, title: "Type @", detail: "Any model, any provider"),
        Callout(symbol: "text.bubble.fill", tint: WhatsNewTint.green, title: "Reports back", detail: "Each one in its own card"),
      ],
      scout: .monkey
    ),
    WhatsNewPage(
      id: "share-a-lane", title: "Share a lane", symbol: "square.and.arrow.up.fill", place: "Lanes",
      headline: "Share a lane with *a link*.",
      sentence: "Send a link and people ask to join, or invite them by email or GitHub username. You choose what each person can do.",
      art: .phone("WhatsNewShareLane", label: "Sharing a lane: the link and the people it is shared with"),
      callouts: [
        Callout(symbol: "link", tint: WhatsNewTint.sky, title: "Ask to join", detail: "Nobody gets in until you say so"),
        Callout(symbol: "checkmark.shield.fill", tint: WhatsNewTint.green, title: "You set their rights", detail: "View, Feedback or Collaborate"),
      ],
      scout: .penguin
    ),
    WhatsNewPage(
      id: "issue-to-pr", title: "From issue to merged PR", symbol: "arrow.triangle.pull", place: "Pull requests",
      headline: "From issue to *merged PR*.",
      sentence: "Start from a Linear, Jira or GitHub issue. Read the changes, answer reviews, watch the checks and merge from here.",
      art: .phone("WhatsNewPullRequests", label: "A pull request and its checks"),
      callouts: [
        Callout(symbol: "checklist", tint: Color(red: 0x5E / 255, green: 0x6A / 255, blue: 0xD2 / 255), title: "Any issue", detail: "Linear, Jira or GitHub"),
        Callout(symbol: "checkmark.circle.fill", tint: WhatsNewTint.green, title: "Checks and reviews", detail: "Merge when it's ready"),
      ],
      scout: .owl
    ),
    WhatsNewPage(
      id: "own-screen", title: "Every agent gets its own screen", symbol: "display", place: "Every computer",
      headline: "Every agent gets *its own screen*.",
      sentence: "On a Mac, a PC, a Linux box or \(Brand.cloudName), agents open apps and click on a screen of their own. Yours stays free.",
      art: .window("WhatsNewOwnScreen", label: "An agent building an iPhone app in Xcode, on a Mac screen of its own"),
      callouts: [
        Callout(symbol: "eye.fill", tint: WhatsNewTint.sky, title: "Watch it live", detail: "From this phone, anywhere"),
        Callout(symbol: "hand.tap.fill", tint: WhatsNewTint.violet, title: "Take over by touch", detail: "Then hand it back"),
      ]
    ),
    WhatsNewPage(
      id: "daex-cloud", title: "Unlimited Linux for your agents", symbol: "cloud.fill", place: Brand.cloudName,
      headline: "*Unlimited Linux* for your agents.",
      sentence: "No computer needed: a chat gets its own, and works on while your phone is away. The Small size is free on every paid plan.",
      art: .phone("WhatsNewCloud", label: "A new chat set to run on \(Brand.cloudName)"),
      callouts: [
        Callout(symbol: "cpu.fill", tint: WhatsNewTint.sky, title: "Full size", detail: "Runs Docker, Android and Windows"),
        Callout(symbol: "bolt.fill", tint: WhatsNewTint.amber, title: "Starts warm", detail: "Your repo, saved for next time"),
      ],
      scout: .frog
    ),
    WhatsNewPage(
      id: "agent-tools", title: "Even more tools", symbol: "powerplug.fill", place: "Integrations",
      headline: "*Even more tools* for your agents.",
      sentence: "Connect Gmail, Slack, GitHub and 200+ more apps, or add any MCP server. Set it up once and every agent gets it.",
      art: .phone("WhatsNewAgentTools", label: "Settings, Integrations, with connected apps"),
      callouts: [
        Callout(symbol: "key.fill", tint: WhatsNewTint.amber, title: "Sign in once", detail: "Keys stay in your vault"),
      ],
      scout: .dog
    ),
    WhatsNewPage(
      id: "bring-your-own", title: "Bring your own subscriptions", symbol: "person.crop.circle.fill", place: "Providers",
      headline: "Bring *your own subscriptions*.",
      sentence: "13 coding agents on the plans you already pay for. Add every account you have, and see where each one is signed in.",
      art: .phone("WhatsNewBringYourOwn", label: "Your accounts for each coding agent"),
      callouts: [
        Callout(symbol: "arrow.left.arrow.right", tint: WhatsNewTint.sky, title: "Any model, any agent", detail: "GPT in Claude Code too"),
        Callout(symbol: "link", tint: WhatsNewTint.amber, title: "Backup models", detail: "A limit no longer stops a chat"),
      ],
      scout: .koala
    ),
    WhatsNewPage(
      id: "notch", title: "Agents in the notch", symbol: "laptopcomputer", place: "On your MacBook",
      headline: "Your agents, *in the notch*.",
      sentence: "When a chat needs you or finishes, it drops out of your MacBook's notch with where it ran. Click it to open the chat.",
      art: .scene(.notch)
    ),
    WhatsNewPage(
      id: "scouts", title: Brand.botsName, symbol: "pawprint.fill", place: Brand.botsName,
      headline: "Helpers that *remember*.",
      sentence: "Give a \(Brand.botNoun) a job and it remembers how you like it done. It works on a schedule and runs errands in its own browser.",
      art: .phone("WhatsNewScouts", label: "A chat with a \(Brand.botNoun)"),
      callouts: [
        Callout(symbol: "brain.head.profile", tint: Color(red: 0xEC / 255, green: 0x48 / 255, blue: 0x99 / 255), title: "Remembers you", detail: "What you told it last week too"),
        Callout(symbol: "clock.fill", tint: WhatsNewTint.violet, title: "Works on a schedule", detail: "Every morning, or every hour"),
      ],
      scout: .bunny
    ),
    WhatsNewPage(
      id: "across-computers", title: "One chat, every computer", symbol: "desktopcomputer", place: "Your computers",
      headline: "One chat, *every computer*.",
      sentence: "Open any chat and keep going, whichever computer it runs on. One chat can use them all.",
      art: .scene(.computers)
    ),
    WhatsNewPage(
      id: "passwords", title: "Passwords & Secrets", symbol: "lock.fill", place: "Passwords & Secrets",
      headline: "Logins your agents *can use*.",
      sentence: "Save logins, 2FA codes, passkeys and API keys, encrypted on your account. Agents use them without ever seeing them.",
      art: .phone("WhatsNewPasswords", label: "A saved login with its password hidden and a live 2FA code"),
      callouts: [
        Callout(symbol: "eye.slash.fill", tint: WhatsNewTint.violet, title: "Agents never see them", detail: "They sign in without reading them"),
        Callout(symbol: "ellipsis.rectangle.fill", tint: WhatsNewTint.green, title: "Live 2FA codes", detail: "Passkeys and API keys too"),
      ],
      scout: .bear
    ),
    WhatsNewPage(
      id: "daex-mcp", title: "\(Brand.name) MCP", symbol: "point.3.connected.trianglepath.dotted", place: "\(Brand.name) MCP",
      headline: "Use \(Brand.name) from *any AI app*.",
      sentence: "ChatGPT, Claude, Grok Bot, Muse and more can sign in to your account, start chats on your computers and follow the work.",
      art: .scene(.apps)
    ),
    WhatsNewPage(
      id: "phone-app", title: "The iPhone app", symbol: "iphone", place: "iPhone app",
      headline: "All of \(Brand.name), *in your pocket*.",
      sentence: "All your chats in one list. Start one, answer your agents or call them, and review pull requests from anywhere.",
      art: .phone("WhatsNewChats", label: "The list of chats"),
      callouts: [
        Callout(symbol: "text.bubble.fill", tint: WhatsNewTint.violet, title: "Answer your agents", detail: "From anywhere"),
        Callout(symbol: "phone.fill", tint: WhatsNewTint.green, title: "Call any chat", detail: "Hands-free, even locked"),
      ]
    ),
  ]

  /// Whether this account can use it. Asked each time, never kept.
  @MainActor var isAvailable: Bool {
    switch id {
    case "claude-gpt-free":
      guard let state = AccountCloudStore.shared.account?.freeModels, state.available else { return false }
      return state.modelIds.contains { workAdeFreeModel(modelId: $0)?.alias == "gpt-6-luna" }
    case Self.textYourScoutId:
      return WhatsNewOffers.scoutTexts
    default:
      return true
    }
  }

  @MainActor static var available: [WhatsNewPage] { all.filter(\.isAvailable) }
}

/// Tile colours shared across pages (desktop `TINT`).
enum WhatsNewTint {
  static let violet = Color(red: 0x8B / 255, green: 0x5C / 255, blue: 0xF6 / 255)
  static let sky = Color(red: 0x0E / 255, green: 0xA5 / 255, blue: 0xE9 / 255)
  static let amber = Color(red: 0xF5 / 255, green: 0x9E / 255, blue: 0x0B / 255)
  static let green = Color(red: 0x10 / 255, green: 0xB9 / 255, blue: 0x81 / 255)
}

/// What only the account server knows about a page.
@MainActor
enum WhatsNewOffers {
  /// This account may text a scout. The server hides it while it is off or no
  /// spot is left, and the page must not promise it then. Unknown is no.
  private(set) static var scoutTexts = false

  static func read() async {
    guard let client = await SyncService.shared?.cloudServerClient(),
          let texts = try? await client.scoutTexts() else {
      scoutTexts = false
      return
    }
    if case .hidden = texts { scoutTexts = false } else { scoutTexts = true }
  }
}

/// What this phone has shown. Kept on the phone.
///
/// Once per update, like the desktop: a page has its one chance in the first
/// window that opens after it arrives with an app update. One left over then
/// waits in Settings, so an update without new pages opens nothing.
enum WhatsNewSeen {
  private static let seenKey = "ade.whatsNew.seen.v1"
  private static let offeredKey = "ade.whatsNew.offered.v1"
  private static let pagesAtOnce = 2
  /// The pages of the versions before `offeredKey`: not new to a phone that ran one.
  private static let firstPages = ["free-gpt-models", "free-models", "ade-cloud", "phone-pull-requests", "chats-every-machine"]

  /// A new install starts with every page seen: to them all of it is new.
  /// Call at launch before `SyncService` exists (`InstallHistory`).
  static func seedIfNeeded(_ defaults: UserDefaults = .standard, keychain: KeychainService = KeychainService()) {
    guard defaults.object(forKey: seenKey) == nil,
          let ranBefore = InstallHistory.ranBefore(defaults, keychain: keychain) else { return }
    defaults.set(ranBefore ? [] : WhatsNewPage.all.map(\.id), forKey: seenKey)
  }

  /// The pages to open by itself now, newest first, or none.
  @MainActor static func due(_ defaults: UserDefaults = .standard) -> [WhatsNewPage] {
    Array(WhatsNewPage.available.filter { !isPast($0.id, defaults) }.prefix(pagesAtOnce))
  }

  /// This page was shown here, or had its chance to be.
  static func isPast(_ id: String, _ defaults: UserDefaults = .standard) -> Bool {
    guard let seen = defaults.stringArray(forKey: seenKey) else { return true }
    return seen.contains(id) || (defaults.stringArray(forKey: offeredKey) ?? firstPages).contains(id)
  }

  static func markSeen(_ page: WhatsNewPage, _ defaults: UserDefaults = .standard) {
    let seen = defaults.stringArray(forKey: seenKey) ?? []
    if !seen.contains(page.id) { defaults.set(seen + [page.id], forKey: seenKey) }
  }

  /// A window opened: every page this version has got its chance.
  static func markOpened(_ defaults: UserDefaults = .standard) {
    defaults.set(WhatsNewPage.all.map(\.id), forKey: offeredKey)
  }
}

/// One opening of the window, with the pages it was opened for.
struct WhatsNewShowing: Identifiable {
  let id = UUID()
  let pages: [WhatsNewPage]
}
