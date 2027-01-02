import SwiftUI

#if DEBUG
/// `-adePreviewScreen accounts | account-detail | account-remove-login |
/// accounts-removed-login`: the AI accounts screens from fixtures.
enum ProviderAccountsPreviewData {
  static let accounts: [ProviderAccount] = [
    ProviderAccount(
      id: "claude", provider: "claude", label: "Personal",
      configHome: "/Users/arul/.claude", isDefault: true, createdAt: "2026-01-01T00:00:00Z",
      account: .init(email: "ada@example.com", plan: "max"), signedIn: true
    ),
    ProviderAccount(
      id: "work", provider: "claude", label: "Work",
      configHome: "/Users/arul/.ade/provider-homes/claude/work", isDefault: false, createdAt: "2026-02-01T00:00:00Z",
      account: .init(email: "ada@work.example", plan: "max"), signedIn: true
    ),
    ProviderAccount(
      id: "beats", provider: "claude", label: "Beats",
      configHome: "/Users/arul/.ade/provider-homes/claude/beats", isDefault: false, createdAt: "2026-03-01T00:00:00Z",
      account: .init(email: "ada@old.example", plan: "pro"), signedIn: false, loginBroken: true
    ),
    ProviderAccount(
      id: "spare", provider: "claude", label: "Spare",
      configHome: "/Users/arul/.ade/provider-homes/claude/spare", isDefault: false, createdAt: "2026-04-01T00:00:00Z",
      account: nil, signedIn: false
    ),
  ]

  static let settings = ProviderAccountSettings(smartBalance: true, autoStartWindows: false)

  static func snapshot() -> MobileUsageQuotaSnapshot {
    let now = Date()
    func iso(_ hours: Double) -> String { ISO8601DateFormatter().string(from: now.addingTimeInterval(hours * 3600)) }
    func window(_ account: String, _ type: String, used: Double, hours: Double, duration: Double) -> MobileUsageQuotaWindow {
      MobileUsageQuotaWindow(
        provider: "claude", windowType: type, percentUsed: used, resetsAt: iso(hours),
        resetsInMs: hours * 3_600_000, windowDurationMs: duration * 3_600_000, accountId: account
      )
    }
    return MobileUsageQuotaSnapshot(
      windows: [
        window("u-personal", "five_hour", used: 38, hours: 2.4, duration: 5),
        window("u-personal", "weekly", used: 71, hours: 70, duration: 168),
        window("u-work", "five_hour", used: 12, hours: 4.1, duration: 5),
        window("u-work", "weekly", used: 88, hours: 19, duration: 168),
      ],
      accounts: [
        MobileUsageAccount(id: "u-personal", provider: "claude", email: "ada@example.com", plan: "max", instanceId: "claude", machines: [], url: nil),
        MobileUsageAccount(id: "u-work", provider: "claude", email: "ada@work.example", plan: "max", instanceId: "work", machines: [], url: nil),
      ],
      providerStatus: nil,
      lastPolledAt: iso(0),
      errors: [],
      spendControlReached: nil,
      balanceNext: [MobileUsageBalanceNext(provider: "claude", instanceId: "work")]
    )
  }
}

struct ProviderAccountsPreviewHost: View {
  enum Screen { case list, otherMachine, detail, removeLogin, removedLogin }
  let screen: Screen
  @State private var provider: ProviderAccountProvider = .claude
  @State private var selectedMachineId: String
  @StateObject private var studio = ProviderAccountsMachine(
    id: "machine:studio",
    name: "Arul’s Mac Studio",
    claude: ProviderAccountsStore(provider: .claude, accounts: ProviderAccountsPreviewData.accounts, settings: ProviderAccountsPreviewData.settings),
    codex: ProviderAccountsStore(provider: .codex, accounts: [], settings: ProviderAccountsPreviewData.settings),
    quota: ProviderAccountsPreviewData.snapshot()
  )
  // A second machine has its own logins: the same default id (`claude`), a
  // different person, and no quota readings yet.
  @StateObject private var laptop = ProviderAccountsMachine(
    id: "machine:mbp",
    name: "MacBook Pro",
    claude: ProviderAccountsStore(
      provider: .claude,
      accounts: [
        ProviderAccount(
          id: "claude", provider: "claude", label: "Default", configHome: "/Users/arul/.claude",
          isDefault: true, createdAt: "2026-01-01T00:00:00Z", account: .init(email: "arul@school.edu", plan: "pro"), signedIn: true
        ),
        ProviderAccount(
          id: "client", provider: "claude", label: "Client", configHome: "/Users/arul/.ade/provider-homes/claude/client",
          isDefault: false, createdAt: "2026-05-01T00:00:00Z", account: .init(email: "arul@client.co", plan: "max"), signedIn: true
        ),
      ],
      settings: ProviderAccountSettings(smartBalance: false, autoStartWindows: false)
    ),
    codex: ProviderAccountsStore(provider: .codex, accounts: [], settings: ProviderAccountSettings(smartBalance: false, autoStartWindows: false)),
    quota: nil
  )

  // A shared server: its own login is a coworker's, and "Remove login" took it
  // out, leaving an empty account for the person's own sign-in.
  @StateObject private var server = ProviderAccountsMachine(
    id: "machine:server",
    name: "build-server",
    claude: ProviderAccountsStore(
      provider: .claude,
      accounts: [
        ProviderAccount(
          id: "claude-2", provider: "claude", label: "claude-2", configHome: "/home/dev/.ade/provider-homes/claude/claude-2",
          isDefault: true, createdAt: "2026-12-08T00:00:00Z", account: nil, signedIn: false
        ),
      ],
      settings: ProviderAccountSettings(smartBalance: false, autoStartWindows: false, ownLoginRemoved: true)
    ),
    codex: ProviderAccountsStore(provider: .codex, accounts: [], settings: ProviderAccountSettings(smartBalance: false, autoStartWindows: false)),
    quota: nil
  )

  init(screen: Screen) {
    self.screen = screen
    _selectedMachineId = State(initialValue: screen == .otherMachine ? "machine:mbp" : "machine:studio")
  }

  private var machines: [ProviderAccountsMachineOption] {
    [
      ProviderAccountsMachineOption(id: "machine:studio", name: "Mac Studio"),
      ProviderAccountsMachineOption(id: "machine:mbp", name: "MacBook Pro"),
    ]
  }

  var body: some View {
    switch screen {
    case .list, .otherMachine:
      let machine = selectedMachineId == laptop.id ? laptop : studio
      NavigationStack {
        ProviderAccountsScreen(
          provider: $provider,
          machine: machine,
          store: machine.store(for: provider),
          machines: machines,
          selectedMachineId: $selectedMachineId
        )
        .id(machine.id)
        .navigationTitle("AI accounts")
        .navigationBarTitleDisplayMode(.inline)
      }
    case .detail:
      NavigationStack {
        ProviderAccountDetailPage(machine: studio, store: studio.claude, accountId: "work")
      }
    case .removeLogin:
      NavigationStack {
        ProviderAccountDetailPage(machine: studio, store: studio.claude, accountId: "claude")
      }
    case .removedLogin:
      NavigationStack {
        ProviderAccountsScreen(provider: $provider, machine: server, store: server.claude)
          .navigationTitle("AI accounts")
          .navigationBarTitleDisplayMode(.inline)
      }
    }
  }
}

private func openCodePreviewLogin(_ id: String, _ provider: String, _ label: String, active: Bool = false) -> [String: Any] {
  ["id": id, "providerId": provider, "label": label, "kind": "subscription", "active": active]
}

/// A computer's OpenCode accounts, kept in memory. It answers the commands of
/// the real section and sheet. It has no network, and it returns no link that opens.
@MainActor
private final class OpenCodeAccountsPreviewMachine: ProviderAccountsHost {
  let supportsProviderAccounts = true
  let canChangeProviderAccounts = true
  let providerAccountsConnected = true
  func supportsProviderAccountsAction(_ action: String) -> Bool { true }

  private var accounts: [[String: Any]] = [
    openCodePreviewLogin("work", "openai", "Work", active: true),
    openCodePreviewLogin("personal", "openai", "Personal"),
    openCodePreviewLogin("long", "openai", "alexandra.montgomery-fitzgerald+openai-research@northwind-industries.example"),
    openCodePreviewLogin("copilot-work", "github-copilot", "Work", active: true),
    openCodePreviewLogin("copilot-personal", "github-copilot", "Personal"),
  ]
  private let blockers: [[String: Any]] = [
    ["providerId": "github-copilot", "kind": "chat", "sessionId": "preview-chat", "label": "Fix the checkout total"],
    ["providerId": "github-copilot", "kind": "cli", "sessionId": "preview-terminal", "label": "OpenCode CLI"],
  ]
  /// Status reads of each open sign-in.
  private var polls: [String: Int] = [:]

  private static let methods: [String: Any] = [
    "openai": [
      ["type": "oauth", "label": "ChatGPT Pro/Plus (headless)"],
      // Shown dimmed: a phone can't finish it.
      ["type": "oauth", "label": "ChatGPT Pro/Plus (browser)"],
    ],
    "xai": [["type": "oauth", "label": "xAI Grok OAuth (device code)"]],
    "github-copilot": [["type": "oauth", "label": "Login with GitHub Copilot"]],
    // Can be chosen, and then fails: its page comes back to the computer.
    "acme-gateway": [["type": "oauth", "label": "Login with Acme Gateway"]],
    "google-vertex": [[
      "type": "cloud", "label": "Google Cloud login", "methodId": "google-adc",
      "prompts": [
        [
          "type": "select", "key": "project", "message": "Google Cloud project",
          "options": [["label": "acme-ml-prod", "value": "acme-ml-prod"], ["label": "acme-vision", "value": "acme-vision"]],
        ],
        ["type": "text", "key": "location", "message": "Location", "defaultValue": "global", "required": true],
      ] as [[String: Any]],
    ] as [String: Any]],
  ]

  func runProviderAccountsCommand(_ action: String, args: [String: Any]) async throws -> Any {
    try await Task.sleep(nanoseconds: 300_000_000)
    return answer(action, args)
  }

  private func answer(_ action: String, _ args: [String: Any]) -> [String: Any] {
    let provider = args["providerId"] as? String ?? ""
    let index = accounts.firstIndex { $0["id"] as? String == args["id"] as? String }
    let held = blockers.filter { $0["providerId"] as? String == provider }
    switch action {
    case "ai.opencodeAccounts":
      // The account in use is first, as OpenCode sends it.
      let inUse = accounts.filter { $0["active"] as? Bool == true }
      let others = accounts.filter { $0["active"] as? Bool != true }
      return ["accounts": inUse + others, "blockers": blockers]
    case "ai.opencodeAuthMethods":
      return ["methods": Self.methods]
    case "ai.getStatus":
      return ["opencodeProviders": [["id": "google-vertex", "name": "Google Vertex AI"]]]
    case "ai.opencodeAccountActivate":
      guard let index else { break }
      activate(index)
      return ["ok": true]
    case "ai.opencodeAccountRename":
      guard let index, let label = args["label"] as? String else { break }
      accounts[index]["label"] = label
      return ["ok": true]
    case "ai.opencodeAccountRemove":
      guard let index else { break }
      accounts.remove(at: index)
      return ["ok": true]
    case "ai.opencodeCloudConnect":
      add(provider, label: args["label"] as? String ?? "", cloud: [
        "methodId": "google-adc", "details": args["inputs"] as? [String: String] ?? [:], "readiness": ["state": "ready"],
      ])
      return ["ok": true]
    case "ai.opencodeOAuthStart":
      if !held.isEmpty { return ["url": "", "blockers": held] }
      if provider == "acme-gateway" {
        return ["url": "https://gateway.example/authorize?redirect_uri=http://localhost:1455/callback"]
      }
      polls[provider] = 0
      return ["url": "", "instructions": "Enter code: WDJB-MJHT"]
    case "ai.opencodeOAuthStatus":
      guard let count = polls[provider] else { return ["state": "cancelled"] }
      polls[provider] = count + 1
      // About ten seconds, so there is time to look at the code or to cancel.
      if count < 4 { return ["state": "pending"] }
      polls[provider] = nil
      add(provider, label: "oauth", cloud: nil)
      return ["state": "connected"]
    case "ai.opencodeOAuthCancel":
      polls[provider] = nil
      return ["ok": true]
    default: break
    }
    return ["ok": false, "error": "The preview has no answer for this."]
  }

  private func add(_ provider: String, label: String, cloud: [String: Any]?) {
    var account = openCodePreviewLogin(UUID().uuidString, provider, label)
    account["cloud"] = cloud
    accounts.append(account)
    activate(accounts.count - 1)
  }

  private func activate(_ index: Int) {
    let provider = accounts[index]["providerId"] as? String
    for other in accounts.indices where accounts[other]["providerId"] as? String == provider {
      accounts[other]["active"] = other == index
    }
  }
}

/// `-adePreviewScreen opencode-accounts` (+ `-adePreviewCloud`): the real OpenCode
/// accounts and sign-in sheet of one computer, over a computer kept in memory.
struct OpenCodeAccountsPreviewHost: View {
  private let isCloud = ProcessInfo.processInfo.arguments.contains("-adePreviewCloud")
  @State private var machine = OpenCodeAccountsPreviewMachine()
  @State private var route: OpenCodeSignInRoute?

  var body: some View {
    NavigationStack {
      ADESettingsPage(title: "OpenCode", showsBarTitle: false) {
        Group {
          OpenCodePageHeader()
          OpenCodeComputerSection(
            syncService: WorkPreviewData.syncService,
            machineName: isCloud ? "checkout-redesign" : "Mac Studio",
            host: machine,
            isCloudComputer: isCloud,
            route: $route,
            onChanged: {}
          )
        }
        .tint(SettingsProviderBrand.of("opencode").accent)
      }
    }
    .sheet(item: $route) { OpenCodeSignInSheet(route: $0, syncService: WorkPreviewData.syncService) }
  }
}
#endif
