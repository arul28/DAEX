import CryptoKit
import ImageIO
import SwiftUI
import os
import UIKit

enum ADEColorSchemeChoice: String, CaseIterable, Identifiable {
  case system
  case light
  case dark

  var id: String { rawValue }

  var preferredColorScheme: ColorScheme? {
    switch self {
    case .system: return nil
    case .light: return .light
    case .dark: return .dark
    }
  }

  var label: String {
    switch self {
    case .system: return "System"
    case .light: return "Light"
    case .dark: return "Dark"
    }
  }

  var symbol: String {
    switch self {
    case .system: return "circle.righthalf.filled"
    case .light: return "sun.max.fill"
    case .dark: return "moon.fill"
    }
  }

  static let storageKey = "ade.colorScheme"

  /// A new install starts in dark. An install that ran before this default
  /// existed keeps following the system, as it always did. Call once at launch,
  /// before `SyncService` creates a device id (the first launch does); see
  /// `InstallHistory`. A keychain that refuses the read decides nothing: the
  /// scheme stays unset until a later launch decides.
  static func seedDefaultIfNeeded(_ defaults: UserDefaults = .standard, keychain: KeychainService = KeychainService()) {
    guard defaults.string(forKey: storageKey) == nil else { return }
    guard let ranBefore = InstallHistory.ranBefore(defaults, keychain: keychain) else { return }
    defaults.set((ranBefore ? ADEColorSchemeChoice.system : .dark).rawValue, forKey: storageKey)
  }
}

private func adaptiveColor(light: UIColor, dark: UIColor) -> Color {
  Color(uiColor: UIColor { traits in
    traits.userInterfaceStyle == .dark ? dark : light
  })
}

/// A fixed hex in light mode; in dark mode the given system colour, resolved
/// exactly as SwiftUI drew it before (including its increased-contrast variant).
private func adaptiveColor(light: UIColor, darkSystem: Color) -> Color {
  let dark = UIColor(darkSystem)
  return Color(uiColor: UIColor { traits in
    traits.userInterfaceStyle == .dark ? dark.resolvedColor(with: traits) : light
  })
}

private func hex(_ value: UInt32, alpha: CGFloat = 1.0) -> UIColor {
  UIColor(
    red: CGFloat((value >> 16) & 0xff) / 255.0,
    green: CGFloat((value >> 8) & 0xff) / 255.0,
    blue: CGFloat(value & 0xff) / 255.0,
    alpha: alpha
  )
}

enum ADEColor {
  static let pageBackground = adaptiveColor(light: hex(0xf5f3f0), dark: hex(0x0c0b10))
  static let surfaceBackground = adaptiveColor(light: hex(0xfaf8f5), dark: hex(0x16141e))
  static let cardBackground = adaptiveColor(light: hex(0xffffff), dark: hex(0x1a1830))
  static let raisedBackground = adaptiveColor(light: hex(0xffffff), dark: hex(0x1e1b2e))
  static let recessedBackground = adaptiveColor(light: hex(0xeae7e2), dark: hex(0x0a090e))
  static let composerBackground = adaptiveColor(light: hex(0xffffff, alpha: 0.82), dark: hex(0x14121f, alpha: 0.86))
  static let glassBackground = adaptiveColor(light: hex(0xffffff, alpha: 0.78), dark: hex(0x141220, alpha: 0.78))
  static let glassBorder = adaptiveColor(light: hex(0x1a1a1e, alpha: 0.10), dark: hex(0xffffff, alpha: 0.10))
  static let border = adaptiveColor(light: hex(0xd6d3ce), dark: hex(0x302c42))
  static let textPrimary = adaptiveColor(light: hex(0x1a1a1e), dark: hex(0xf0f0f2))
  static let textSecondary = adaptiveColor(light: hex(0x52525b), dark: hex(0xa8a8b4))
  static let textMuted = adaptiveColor(light: hex(0x636370), dark: hex(0x908fa0))
  static let accent = adaptiveColor(light: hex(0x049068), dark: hex(0xA78BFA))
  static let accentBright = adaptiveColor(light: hex(0x049068), dark: hex(0xC4B5FD))
  static let accentDeep = adaptiveColor(light: hex(0x047857), dark: hex(0x7C3AED))
  static let success = adaptiveColor(light: hex(0x16a34a), dark: hex(0x22c55e))
  static let warning = adaptiveColor(light: hex(0xd97706), dark: hex(0xf59e0b))
  static let danger = adaptiveColor(light: hex(0xdc2626), dark: hex(0xef4444))
  static let info = adaptiveColor(light: hex(0x2563eb), dark: hex(0x3b82f6))
  /// Status and action colours for small text on light surfaces. The light values
  /// are deep enough for WCAG AA (≥ 4.5:1 on `recessedBackground`); dark is
  /// unchanged. The plain tokens stay for fills, glyphs and large type.
  static let accentText = adaptiveColor(light: hex(0x066549), dark: hex(0xA78BFA))
  static let successText = adaptiveColor(light: hex(0x166534), dark: hex(0x22c55e))
  static let warningText = adaptiveColor(light: hex(0x92400e), dark: hex(0xf59e0b))
  static let workingText = adaptiveColor(light: hex(0x1d4ed8), darkSystem: ADESharedTheme.statusRunning)
  static let dangerText = adaptiveColor(light: hex(0x991b1b), dark: hex(0xef4444))
  /// Adaptive status-word tokens matching `ADESharedTheme` in dark mode while
  /// meeting WCAG AA (≥ 4.5:1) on light `pageBackground`/`recessedBackground`.
  static let reviewText = adaptiveColor(light: hex(0x6d28d9), darkSystem: ADESharedTheme.statusReview)
  static let statusAmberText = adaptiveColor(light: hex(0x92400e), darkSystem: ADESharedTheme.warningAmber)
  static let statusSuccessText = adaptiveColor(light: hex(0x166534), darkSystem: ADESharedTheme.statusSuccess)
  static let statusFailedText = adaptiveColor(light: hex(0xb91c1c), darkSystem: ADESharedTheme.statusFailed)

  /// Accessible foreground color for small status labels and capsules in the
  /// main app: exact `ADESharedTheme` hues in dark mode, WCAG AA tokens on
  /// light surfaces, and `textSecondary` for `.neutral`.
  static func activityText(for tone: ActivityTone) -> Color {
    switch tone {
    case .blue: return workingText
    case .violet: return reviewText
    case .amber: return statusAmberText
    case .emerald: return statusSuccessText
    case .red: return statusFailedText
    case .neutral: return textSecondary
    }
  }
  static let purpleAccent = Color(red: 167.0 / 255.0, green: 139.0 / 255.0, blue: 250.0 / 255.0)  // #A78BFA

  /// Syntax-highlight token colours (chat code blocks, the Files viewer).
  /// Dark mode keeps the system hues. Light mode uses deeper hexes so every
  /// token reads at WCAG AA (≥ 4.5:1) on `recessedBackground` (#eae7e2), the
  /// darkest plane code sits on; the system hues there were 1.8–3.4:1 (ADE-290).
  static let syntaxKeyword = adaptiveColor(light: hex(0x7e22ce), darkSystem: .purple)  // 5.66:1
  static let syntaxString = adaptiveColor(light: hex(0x166534), darkSystem: .green)    // 5.78:1
  static let syntaxType = adaptiveColor(light: hex(0x1d4ed8), darkSystem: .blue)       // 5.43:1
  static let syntaxNumber = adaptiveColor(light: hex(0x9a3412), darkSystem: .orange)   // 5.92:1
  static let syntaxHeading = adaptiveColor(light: hex(0xbe185d), darkSystem: .pink)    // 4.90:1
  static let syntaxLink = adaptiveColor(light: hex(0x115e59), darkSystem: .teal)       // 6.15:1

  // ANSI command output uses the same recessed surface as code.
  static let outputRed = adaptiveColor(light: hex(0x991b1b), darkSystem: .red)
  static let outputYellow = adaptiveColor(light: hex(0x854d0e), darkSystem: .yellow)
  static let outputCyan = adaptiveColor(light: hex(0x155e75), darkSystem: .cyan)
  static let outputWhite = adaptiveColor(light: hex(0x52525b), darkSystem: .white)

  /// Token-cache series. Was `textMuted`, the same grey the merged/GitHub
  /// underlay uses, which made a three-part stacked token bar read as two parts
  /// and a shadow. Teal keeps input/output/cache separable and stays out of the
  /// additions green. Mirrors desktop `SERIES_COLORS.cache` in ActivityModule.tsx.
  static let seriesTokenCache = adaptiveColor(light: hex(0x0F766E), dark: hex(0x2DD4BF))

  /// Activity-heatmap intensity ramp, as light/dark pairs — the mirror of
  /// desktop's `HEATMAP_RAMP` in ActivityHeatmap.tsx, and the reasoning there
  /// applies verbatim: one hue at five opacities is only a lightness ramp, and
  /// against a card of nearly the same lightness it reads as five greys. This
  /// ramp moves along two channels at once — hue turns cool → warm, and
  /// contrast against the card rises at every step — so the order survives
  /// greyscale, colour-vision deficiency, and forced-contrast displays.
  ///
  /// Nothing here borrows the theme accent (violet on dark, green on light):
  /// a ramp built on it would swap hue families between appearances and land on
  /// exactly the generic violet this product avoids.
  static let ctoAccent = Color(red: 0xA7 / 255.0, green: 0x8B / 255.0, blue: 0xFA / 255.0)  // #A78BFA

  static let tintProject = purpleAccent
  static let tintLanes = Color(red: 0xf5 / 255.0, green: 0x9e / 255.0, blue: 0x0b / 255.0)
  static let tintFiles = Color(red: 0x71 / 255.0, green: 0x71 / 255.0, blue: 0x7a / 255.0)
  static let tintWork = Color(red: 0x22 / 255.0, green: 0xc5 / 255.0, blue: 0x5e / 255.0)
  static let tintGraph = Color(red: 0x63 / 255.0, green: 0x66 / 255.0, blue: 0xf1 / 255.0)
  static let tintPRs = purpleAccent
  static let tintHistory = Color(red: 0xd9 / 255.0, green: 0x77 / 255.0, blue: 0x06 / 255.0)
  static let tintAutomations = Color(red: 0xf9 / 255.0, green: 0x73 / 255.0, blue: 0x16 / 255.0)
  static let tintSettings = Color(red: 0x71 / 255.0, green: 0x71 / 255.0, blue: 0x7a / 255.0)

  /// Per-provider brand colors.
  ///
  /// One source of truth for the whole product:
  /// `apps/desktop/src/renderer/components/usage/providerColors.ts` (its
  /// dark-theme value per provider). `shared/modelCatalog.ts` and
  /// `ADESharedTheme` mirror the same hexes — change the brand there first.
  static let brandClaude = Color(red: 0xD9 / 255.0, green: 0x77 / 255.0, blue: 0x57 / 255.0)      // #D97757
  static let brandCodex = Color(red: 0x2D / 255.0, green: 0xD4 / 255.0, blue: 0xBF / 255.0)       // #2DD4BF
  static let brandCursor = Color(red: 0x93 / 255.0, green: 0xA6 / 255.0, blue: 0xC4 / 255.0)      // #93A6C4
  static let brandOpenCode = Color(red: 0xA7 / 255.0, green: 0x8B / 255.0, blue: 0xFA / 255.0)    // #A78BFA
  static let brandGoogle = Color(red: 0x5B / 255.0, green: 0x93 / 255.0, blue: 0xF5 / 255.0)      // #5B93F5
  static let brandMistral = Color(red: 0xFF / 255.0, green: 0x7A / 255.0, blue: 0x1A / 255.0)     // #FF7A1A
  static let brandDeepSeek = Color(red: 0x6C / 255.0, green: 0x86 / 255.0, blue: 0xFF / 255.0)    // #6C86FF
  static let brandXAI = Color(red: 0xB4 / 255.0, green: 0xB4 / 255.0, blue: 0xBD / 255.0)         // #B4B4BD
  static let brandGroq = Color(red: 0x06 / 255.0, green: 0xB6 / 255.0, blue: 0xD4 / 255.0)        // #06B6D4

  /// Resolve a provider id/label ("claude", "codex", "anthropic"…) to its brand color.
  /// Falls back to the neutral purple accent when the provider isn't recognized.
  static func providerBrand(for provider: String) -> Color {
    switch provider.lowercased() {
    case "claude", "anthropic": return brandClaude
    case "codex", "openai": return brandCodex
    case "cursor": return brandCursor
    case "opencode": return brandOpenCode
    case "google", "gemini": return brandGoogle
    case "mistral": return brandMistral
    case "deepseek": return brandDeepSeek
    case "xai", "grok": return brandXAI
    case "groq": return brandGroq
    case "muse": return ADESharedTheme.brandMuse
    case "qwen": return ADESharedTheme.brandQwen
    case "kimi", "moonshot", "moonshotai": return ADESharedTheme.brandKimi
    case "copilot", "github-copilot": return ADESharedTheme.brandCopilot
    default: return purpleAccent
    }
  }

  /// Per-model brand colors mirroring desktop's MODEL_REGISTRY entries.
  /// Keep in sync with apps/desktop/src/shared/modelRegistry.ts.
  /// Keys cover both the registry id ("anthropic/claude-sonnet-5") and shortId ("sonnet").
  private static let modelColors: [String: UInt32] = [
    // Anthropic
    "anthropic/claude-opus-5-6": 0xD97706,
    "anthropic/claude-opus-5-6-api": 0xD97706,
    "claude-opus-5-6": 0xD97706,
    "anthropic/claude-opus-5-5": 0xD97706,
    "anthropic/claude-opus-5-5-api": 0xD97706,
    "claude-opus-5-5": 0xD97706,
    "opus": 0xD97706,
    "anthropic/claude-fable-5-2": 0xD97706,
    "anthropic/claude-fable-5-2-api": 0xD97706,
    "claude-fable-5-2": 0xD97706,
    "anthropic/claude-fable-5-1": 0xD97706,
    "anthropic/claude-fable-5-1-api": 0xD97706,
    "claude-fable-5-1": 0xD97706,
    "anthropic/claude-fable-5": 0xD97706,
    "anthropic/claude-fable-5-api": 0xD97706,
    "claude-fable-5": 0xD97706,
    "fable": 0xD97706,
    "anthropic/claude-opus-5": 0xD97706,
    "claude-opus-5": 0xD97706,
    "anthropic/claude-opus-4-8": 0xD97706,
    "claude-opus-4-8": 0xD97706,
    "anthropic/claude-sonnet-5-6": 0x8B5CF6,
    "claude-sonnet-5-6": 0x8B5CF6,
    "anthropic/claude-sonnet-5-5": 0x8B5CF6,
    "claude-sonnet-5-5": 0x8B5CF6,
    "anthropic/claude-sonnet-5": 0x8B5CF6,
    "claude-sonnet-5": 0x8B5CF6,
    "sonnet": 0x8B5CF6,
    "anthropic/claude-haiku-5-5": 0x06B6D4,
    "claude-haiku-5-5": 0x06B6D4,
    "anthropic/claude-haiku-4-5": 0x06B6D4,
    "haiku": 0x06B6D4,
    // OpenAI / Codex
    "openai/gpt-6.3-astra": 0x10A37F,
    "gpt-6.3-astra": 0x10A37F,
    "openai/gpt-6.2-sol": 0x10A37F,
    "gpt-6.2-sol": 0x10A37F,
    "openai/gpt-6.2-astra": 0x10A37F,
    "gpt-6.2-astra": 0x10A37F,
    "openai/gpt-6.1-sol": 0x10A37F,
    "gpt-6.1-sol": 0x10A37F,
    "openai/gpt-6-astra": 0x10A37F,
    "gpt-6-astra": 0x10A37F,
    "astra": 0x10A37F,
    "sol": 0x10A37F,
    "openai/gpt-6-sol": 0x10A37F,
    "gpt-6-sol": 0x10A37F,
    "openai/gpt-6-luna": 0x34D399,
    "gpt-6-luna": 0x34D399,
    "luna": 0x34D399,
    "openai/gpt-5.6-sol": 0x10A37F,
    "gpt-5.6-sol": 0x10A37F,
    "openai/gpt-5.6-terra": 0x22B88A,
    "gpt-5.6-terra": 0x22B88A,
    "terra": 0x22B88A,
    "openai/gpt-5.6-luna": 0x34D399,
    "gpt-5.6-luna": 0x34D399,
    "openai/gpt-5.5": 0x10A37F,
    "gpt-5.5": 0x10A37F,
    "openai/gpt-5.4": 0x10A37F,
    "gpt-5.4": 0x10A37F,
    "openai/gpt-5.4-mini": 0x34D399,
    "gpt-5.4-mini": 0x34D399,
    "openai/gpt-5.3-codex": 0x10B981,
    "gpt-5.3-codex": 0x10B981,
    // Local
    "ollama/llama-3.3": 0x71717A,
    "llama-3.3": 0x71717A,
  ]

  private static func modelLookupCandidates(for modelId: String?) -> [String] {
    guard let raw = modelId?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return [] }
    var candidates: [String] = []
    func append(_ value: String) {
      let normalized = value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      if !normalized.isEmpty && !candidates.contains(normalized) {
        candidates.append(normalized)
      }
    }

    append(raw)
    let lower = raw.lowercased()
    if lower.hasPrefix("openai/") {
      append(String(lower.dropFirst("openai/".count)))
    }
    if lower.hasPrefix("anthropic/") {
      append(String(lower.dropFirst("anthropic/".count)))
    }

    switch lower {
    case "astra", "gpt-6.3-astra", "openai/gpt-6.3-astra":
      append("openai/gpt-6.3-astra")
      append("gpt-6.3-astra")
      append("astra")
    case "gpt-6.2-astra", "openai/gpt-6.2-astra":
      append("openai/gpt-6.2-astra")
      append("gpt-6.2-astra")
    case "sol", "gpt-6.2-sol", "openai/gpt-6.2-sol":
      append("openai/gpt-6.2-sol")
      append("gpt-6.2-sol")
      append("sol")
    case "gpt-6-astra", "openai/gpt-6-astra":
      append("openai/gpt-6-astra")
      append("gpt-6-astra")
    case "gpt-6.1-sol", "openai/gpt-6.1-sol":
      append("openai/gpt-6.1-sol")
      append("gpt-6.1-sol")
    case "gpt-6-sol", "openai/gpt-6-sol":
      append("openai/gpt-6-sol")
      append("gpt-6-sol")
    case "luna", "gpt-6-luna", "openai/gpt-6-luna":
      append("openai/gpt-6-luna")
      append("gpt-6-luna")
      append("luna")
    case "gpt-5.6-sol", "openai/gpt-5.6-sol":
      append("openai/gpt-5.6-sol")
      append("gpt-5.6-sol")
    case "terra", "gpt-5.6-terra", "openai/gpt-5.6-terra":
      append("openai/gpt-5.6-terra")
      append("gpt-5.6-terra")
      append("terra")
    case "gpt-5.6-luna", "openai/gpt-5.6-luna":
      append("openai/gpt-5.6-luna")
      append("gpt-5.6-luna")
    case "gpt-5.5", "gpt-5.5-codex", "openai/gpt-5.5", "openai/gpt-5.5-codex":
      append("openai/gpt-5.5")
      append("gpt-5.5")
    case "gpt-5.4", "gpt-5.4-codex", "openai/gpt-5.4", "openai/gpt-5.4-codex":
      append("openai/gpt-5.4")
      append("gpt-5.4")
    case "gpt-5.4-mini", "gpt-5.4-mini-codex", "openai/gpt-5.4-mini", "openai/gpt-5.4-mini-codex":
      append("openai/gpt-5.4-mini")
      append("gpt-5.4-mini")
    case "opus", "opus-5.6", "opus-5-6",
         "anthropic/claude-opus-5-6", "anthropic/claude-opus-5-6-api", "claude-opus-5-6",
         "opencode/anthropic/opus", "opencode/anthropic/claude-opus-5-6":
      append("anthropic/claude-opus-5-6")
      append("claude-opus-5-6")
      append("opencode/anthropic/claude-opus-5-6")
      append("opus")
    case "opus-5.5", "opus-5-5",
         "anthropic/claude-opus-5-5", "anthropic/claude-opus-5-5-api", "claude-opus-5-5",
         "opencode/anthropic/claude-opus-5-5":
      append("anthropic/claude-opus-5-5")
      append("claude-opus-5-5")
      append("opencode/anthropic/claude-opus-5-5")
    case "anthropic/claude-fable-5-2", "anthropic/claude-fable-5-2-api",
         "claude-fable-5-2", "opencode/anthropic/claude-fable-5-2":
      append("anthropic/claude-fable-5-2")
      append("anthropic/claude-fable-5-2-api")
      append("claude-fable-5-2")
      append("opencode/anthropic/claude-fable-5-2")
    case "fable", "fable-5.1", "fable-5-1", "fable-5", "fable-5.0",
         "anthropic/claude-fable-5-1", "anthropic/claude-fable-5-1-api",
         "claude-fable-5-1", "opencode/anthropic/claude-fable-5-1",
         "anthropic/claude-fable-5", "anthropic/claude-fable-5-api", "claude-fable-5",
         "opencode/anthropic/claude-fable-5":
      append("anthropic/claude-fable-5-1")
      append("anthropic/claude-fable-5-1-api")
      append("claude-fable-5-1")
      append("opencode/anthropic/claude-fable-5-1")
      append("anthropic/claude-fable-5")
      append("anthropic/claude-fable-5-api")
      append("claude-fable-5")
      append("opencode/anthropic/claude-fable-5")
      append("fable")
    case "opus-5", "opus-5.0", "opus-5-0",
         "anthropic/claude-opus-5", "anthropic/claude-opus-5-api", "claude-opus-5",
         "opencode/anthropic/claude-opus-5":
      append("anthropic/claude-opus-5")
      append("claude-opus-5")
      append("opencode/anthropic/claude-opus-5")
    case "anthropic/claude-opus-4-8", "anthropic/claude-opus-4-8-api", "claude-opus-4-8",
         "opus-4.8", "opus-4-8", "opus-4.8-1m", "opus-4.8[1m]", "opus-4-8-1m",
         "anthropic/claude-opus-4-8-1m", "claude-opus-4-8-1m", "claude-opus-4-8[1m]",
         "opencode/anthropic/claude-opus-4-8":
      append("anthropic/claude-opus-5")
      append("claude-opus-5")
      append("opencode/anthropic/claude-opus-5")
    case "anthropic/claude-opus-4-7", "anthropic/claude-opus-4-7-api", "claude-opus-4-7":
      append("anthropic/claude-opus-5")
      append("claude-opus-5")
    case "opus[1m]", "opus-1m", "anthropic/claude-opus-4-7-1m", "claude-opus-4-7-1m", "claude-opus-4-7[1m]":
      append("anthropic/claude-opus-5")
      append("claude-opus-5")
    case "sonnet", "sonnet-5.6", "sonnet-5-6", "anthropic/claude-sonnet-5-6",
         "claude-sonnet-5-6", "opencode/anthropic/claude-sonnet-5-6":
      append("anthropic/claude-sonnet-5-6")
      append("claude-sonnet-5-6")
      append("opencode/anthropic/claude-sonnet-5-6")
      append("sonnet")
    case "sonnet-5.5", "sonnet-5-5", "anthropic/claude-sonnet-5-5",
         "claude-sonnet-5-5", "opencode/anthropic/claude-sonnet-5-5":
      append("anthropic/claude-sonnet-5-5")
      append("claude-sonnet-5-5")
      append("opencode/anthropic/claude-sonnet-5-5")
    case "anthropic/claude-sonnet-5", "claude-sonnet-5", "sonnet-5",
         "anthropic/claude-sonnet-4-6", "claude-sonnet-4-6",
         "opencode/anthropic/claude-sonnet-5":
      append("anthropic/claude-sonnet-5")
      append("claude-sonnet-5")
      append("opencode/anthropic/claude-sonnet-5")
    case "haiku", "haiku-5.5", "haiku-5-5", "anthropic/claude-haiku-5-5", "anthropic/claude-haiku-5-5-api",
         "claude-haiku-5-5", "opencode/anthropic/claude-haiku-5-5",
         "haiku-4.5", "haiku-4-5", "anthropic/claude-haiku-4-5", "anthropic/claude-haiku-4-5-api",
         "claude-haiku-4-5", "claude-haiku-4-5-20251001":
      append("anthropic/claude-haiku-5-5")
      append("claude-haiku-5-5")
      append("opencode/anthropic/claude-haiku-5-5")
      append("haiku")
    case "opencode/anthropic/claude-haiku-4-5":
      append("opencode/anthropic/claude-haiku-4-5")
      append("anthropic/claude-haiku-4-5")
    default:
      break
    }

    return candidates
  }

  /// Resolve a model id (registry id or short id) to its brand color.
  /// Returns nil when the model isn't in the registry; callers should fall back to `providerBrand`.
  static func modelBrand(for modelId: String?) -> Color? {
    let candidates = modelLookupCandidates(for: modelId)
    guard let lower = candidates.first else { return nil }
    for candidate in candidates {
      if let hexValue = modelColors[candidate] {
        return Color(uiColor: hex(hexValue))
      }
    }
    // Heuristic fallback for dynamic Cursor SDK ids: `cursor/<id>`.
    if lower.hasPrefix("cursor/") {
      let sdk = String(lower.dropFirst("cursor/".count))
      return Color(uiColor: hex(cursorSdkHex(for: sdk)))
    }
    return nil
  }

  private static func cursorSdkHex(for sdkId: String) -> UInt32 {
    if sdkId == "auto" { return 0xA78BFA }
    if sdkId.range(of: "claude|fable|sonnet|opus|haiku", options: .regularExpression) != nil { return 0xD97706 }
    if sdkId.contains("composer") { return 0x8B5CF6 }
    if sdkId.contains("gemini") { return 0x4285F4 }
    if sdkId.contains("grok") { return 0x1DA1F2 }
    if sdkId.range(of: "^gpt|^o\\d|codex", options: .regularExpression) != nil { return 0x10A37F }
    return 0x71717A
  }

  /// Per-model reasoning tiers mirroring desktop's `reasoningTiers` field in
  /// `apps/desktop/src/shared/modelRegistry.ts`. Keys cover both the registry
  /// id ("anthropic/claude-sonnet-5") and shortId ("sonnet") so lookups work
  /// against either form of `chatSummary.modelId`. Keep this aligned with
  /// `apps/desktop/src/shared/modelRegistry.ts` so the mobile composer exposes
  /// the same effort actions as desktop.
  private static let modelReasoningTiers: [String: [String]] = [
    // Claude
    "anthropic/claude-opus-5-6": ["low", "medium", "high", "xhigh", "max"],
    "anthropic/claude-opus-5-6-api": ["low", "medium", "high", "xhigh", "max"],
    "claude-opus-5-6": ["low", "medium", "high", "xhigh", "max"],
    "anthropic/claude-opus-5-5": ["low", "medium", "high", "xhigh", "max"],
    "anthropic/claude-opus-5-5-api": ["low", "medium", "high", "xhigh", "max"],
    "claude-opus-5-5": ["low", "medium", "high", "xhigh", "max"],
    "opus": ["low", "medium", "high", "xhigh", "max"],
    "anthropic/claude-fable-5-2": ["low", "medium", "high", "xhigh", "max", "ultracode"],
    "anthropic/claude-fable-5-2-api": ["low", "medium", "high", "xhigh", "max", "ultracode"],
    "claude-fable-5-2": ["low", "medium", "high", "xhigh", "max", "ultracode"],
    "anthropic/claude-fable-5-1": ["low", "medium", "high", "xhigh", "max", "ultracode"],
    "anthropic/claude-fable-5-1-api": ["low", "medium", "high", "xhigh", "max", "ultracode"],
    "claude-fable-5-1": ["low", "medium", "high", "xhigh", "max", "ultracode"],
    "anthropic/claude-fable-5": ["low", "medium", "high", "xhigh", "max", "ultracode"],
    "anthropic/claude-fable-5-api": ["low", "medium", "high", "xhigh", "max", "ultracode"],
    "claude-fable-5": ["low", "medium", "high", "xhigh", "max", "ultracode"],
    "fable": ["low", "medium", "high", "xhigh", "max", "ultracode"],
    "anthropic/claude-opus-5": ["low", "medium", "high", "xhigh", "max"],
    "claude-opus-5": ["low", "medium", "high", "xhigh", "max"],
    "anthropic/claude-opus-4-8": ["low", "medium", "high", "xhigh", "max"],
    "claude-opus-4-8": ["low", "medium", "high", "xhigh", "max"],
    "anthropic/claude-sonnet-5-6": ["low", "medium", "high", "xhigh", "max"],
    "claude-sonnet-5-6": ["low", "medium", "high", "xhigh", "max"],
    "anthropic/claude-sonnet-5-5": ["low", "medium", "high", "xhigh", "max"],
    "claude-sonnet-5-5": ["low", "medium", "high", "xhigh", "max"],
    "anthropic/claude-haiku-5-5": ["low", "medium", "high", "xhigh", "max"],
    "claude-haiku-5-5": ["low", "medium", "high", "xhigh", "max"],
    "sonnet": ["low", "medium", "high", "xhigh", "max"],
    "anthropic/claude-sonnet-5": ["low", "medium", "high", "max"],
    "claude-sonnet-5": ["low", "medium", "high", "max"],
    // Retired Haiku 4.5 ids canonicalize to the Haiku 5.5 tiers above.
    // OpenAI / Codex
    "openai/gpt-6.3-astra": ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
    "gpt-6.3-astra": ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
    "openai/gpt-6.2-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "gpt-6.2-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "openai/gpt-6.2-astra": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "gpt-6.2-astra": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "openai/gpt-6.1-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "gpt-6.1-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "openai/gpt-6-astra": ["low", "medium", "high", "xhigh", "max"],
    "gpt-6-astra": ["low", "medium", "high", "xhigh", "max"],
    "astra": ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
    "openai/gpt-6-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "gpt-6-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "openai/gpt-6-luna": ["low", "medium", "high", "xhigh", "max"],
    "gpt-6-luna": ["low", "medium", "high", "xhigh", "max"],
    "luna": ["low", "medium", "high", "xhigh", "max"],
    "openai/gpt-5.6-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "gpt-5.6-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "openai/gpt-5.6-terra": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "gpt-5.6-terra": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "terra": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "openai/gpt-5.6-luna": ["low", "medium", "high", "xhigh", "max"],
    "gpt-5.6-luna": ["low", "medium", "high", "xhigh", "max"],
    "openai/gpt-5.5": ["low", "medium", "high", "xhigh"],
    "gpt-5.5": ["low", "medium", "high", "xhigh"],
    "openai/gpt-5.4": ["low", "medium", "high", "xhigh"],
    "gpt-5.4": ["low", "medium", "high", "xhigh"],
    "openai/gpt-5.4-mini": ["low", "medium", "high", "xhigh"],
    "gpt-5.4-mini": ["low", "medium", "high", "xhigh"],
    "openai/gpt-5.3-codex": ["low", "medium", "high", "xhigh"],
    "gpt-5.3-codex": ["low", "medium", "high", "xhigh"],
    "openai/gpt-5.3-codex-spark": ["low", "medium", "high", "xhigh"],
    "gpt-5.3-codex-spark": ["low", "medium", "high", "xhigh"],
    "gpt-5.3-spark": ["low", "medium", "high", "xhigh"],
    "codex-spark": ["low", "medium", "high", "xhigh"],
    "spark": ["low", "medium", "high", "xhigh"],
    "openai/gpt-5.2": ["low", "medium", "high", "xhigh"],
    "gpt-5.2": ["low", "medium", "high", "xhigh"],
  ]

  /// Return the reasoning tiers supported by a model, or nil when the model
  /// doesn't expose tiers (e.g. Haiku). Used by the composer to decide whether
  /// to render the effort picker.
  static func reasoningTiers(for modelId: String?) -> [String]? {
    for candidate in modelLookupCandidates(for: modelId) {
      if let tiers = modelReasoningTiers[candidate] { return tiers }
    }
    return nil
  }

  /// Per-provider chat-surface accent. Kept separate from `providerBrand` (which
  /// drives logos/badges across the app) so chat surfaces can be tuned without
  /// churning other UI. Claude = amber across all variants, Codex = warm white,
  /// mirroring the shared desktop mapping in
  /// `apps/desktop/src/renderer/components/chat/chatSurfaceTheme.ts`.
  private static let providerChatAccents: [String: UInt32] = [
    "claude": 0xD97706,
    "anthropic": 0xD97706,
    "codex": 0xE7E5E4,
    "openai": 0xE7E5E4,
    "cursor": 0x13120C,
    "droid": 0xD46C2E,
    "factory": 0xD46C2E,
    "opencode": 0x739CEE,
    "pi": 0x181C25,
    "muse": 0x0866FF,
    "google": 0xF59E0B,
    "gemini": 0xF59E0B,
    "mistral": 0xF97316,
    "deepseek": 0x3B82F6,
    "xai": 0xDC2626,
    "grok": 0xDC2626,
    "groq": 0x06B6D4,
    "qwen": 0x6D4AFF,
    "kimi": 0x1F1F1F,
    "moonshot": 0x1F1F1F,
    "copilot": 0x8B5CF6,
    "github-copilot": 0x8B5CF6,
    "devin": 0x181C25,
    "antigravity": 0x3186FF,
  ]

  /// Resolve the chat-surface accent for a session. Precedence: explicit hex
  /// override > provider accent (unified per-provider tone so Claude is always
  /// amber, Codex warm white, etc.) > per-model color fallback > neutral.
  static func chatSurfaceAccent(modelId: String?, provider: String?, accentColorHex: String? = nil) -> Color {
    if let trimmed = accentColorHex?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty,
       let parsed = parseHexColor(trimmed) {
      return parsed
    }
    if let provider {
      let key = provider.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      if let value = providerChatAccents[key] {
        return Color(uiColor: hex(value))
      }
    }
    if let modelColor = modelBrand(for: modelId) { return modelColor }
    return Color(uiColor: hex(0x71717A))
  }

  /// Per-provider chat-surface accent resolved from a bare source/provider id
  /// ("claude", "codex", "cursor"…). Thin wrapper over `chatSurfaceAccent` for
  /// the question/plan cards, which only know the asking provider. Falls back to
  /// the neutral grey when the provider isn't recognized.
  static func providerChatAccent(for provider: String?) -> Color {
    chatSurfaceAccent(modelId: nil, provider: provider)
  }

  /// Perceived brightness of a chat accent, 0…1. Same weighting desktop uses in
  /// `chatSurfaceTheme.ts` (`chatAccentLuminance`) so both platforms classify an
  /// accent the same way.
  static func chatAccentLuminance(_ color: Color) -> Double {
    let rgb = chatAccentComponents(color)
    return 0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b
  }

  /// A filled button in a provider's colour that stays readable on a card.
  ///
  /// Provider accents are fixed colours: Codex's warm white vanishes on a
  /// light card and Cursor's, Pi's and Kimi's near-black on a dark one, and
  /// white words on a pale fill cannot be read in either. The fill keeps the
  /// accent while the card can tell it apart (WCAG contrast ≥ 1.6 against the
  /// card), and otherwise becomes the mode's ink (near-black on light,
  /// near-white on dark). The label is whichever of black or white reads
  /// better on that fill.
  static func readableAccentFill(_ accent: Color, dark: Bool) -> (fill: Color, label: Color) {
    let card: RGB = dark ? cardDarkRGB : cardLightRGB
    let shown = accentComponents(accent, dark: dark)
    let fill: RGB
    let fillColor: Color
    if wcagContrast(shown, card) >= 1.6 {
      fill = shown
      fillColor = accent
    } else {
      fill = dark ? inkDarkRGB : inkLightRGB
      fillColor = Color(red: fill.r, green: fill.g, blue: fill.b)
    }
    let onWhite = wcagContrast(fill, whiteRGB)
    let onBlack = wcagContrast(fill, blackRGB)
    return (fillColor, onWhite >= onBlack ? .white : .black)
  }

  private typealias RGB = (r: Double, g: Double, b: Double)
  private static func rgb(_ packed: UInt32) -> RGB {
    let r = Double((packed >> 16) & 0xFF) / 255
    let g = Double((packed >> 8) & 0xFF) / 255
    let b = Double(packed & 0xFF) / 255
    return (r, g, b)
  }
  /// `cardBackground` in each mode, and the ink a too-faint accent becomes.
  private static let cardLightRGB: RGB = rgb(0xFFFFFF)
  private static let cardDarkRGB: RGB = rgb(0x1A1830)
  private static let inkLightRGB: RGB = rgb(0x1A1A1E)
  private static let inkDarkRGB: RGB = rgb(0xE7E5E4)
  private static let whiteRGB: RGB = rgb(0xFFFFFF)
  private static let blackRGB: RGB = rgb(0x000000)

  private static func accentComponents(_ color: Color, dark: Bool) -> RGB {
    let resolved = UIColor(color).resolvedColor(with: UITraitCollection(userInterfaceStyle: dark ? .dark : .light))
    var (r, g, b, a): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
    resolved.getRed(&r, green: &g, blue: &b, alpha: &a)
    return (Double(r), Double(g), Double(b))
  }

  private static func wcagContrast(_ x: RGB, _ y: RGB) -> Double {
    let a = relativeLuminance(x)
    let b = relativeLuminance(y)
    let lighter: Double = max(a, b) + 0.05
    let darker: Double = min(a, b) + 0.05
    return lighter / darker
  }

  private static func relativeLuminance(_ c: RGB) -> Double {
    let r: Double = linearChannel(c.r)
    let g: Double = linearChannel(c.g)
    let b: Double = linearChannel(c.b)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }

  private static func linearChannel(_ c: Double) -> Double {
    if c <= 0.03928 { return c / 12.92 }
    return pow((c + 0.055) / 1.055, 2.4)
  }

  /// Dark enough that shading it further would erase the bubble's edges — the
  /// near-black runtime accents (Cursor, Pi). Mirrors desktop `isDeepChatAccent`.
  static func isDeepChatAccent(_ color: Color) -> Bool {
    chatAccentLuminance(color) < 0.22
  }

  /// Accents whose user bubble keeps its original violet-mixed fill.
  ///
  /// Claude and Codex already read correctly, and re-colouring the other
  /// runtimes was not licence to restyle them. Matched on the resolved colour
  /// (not the provider id) so this stays identical to desktop's
  /// `ACCENTS_KEEPING_ORIGINAL_BUBBLE`, which compares accent hex.
  static func chatAccentKeepsOriginalBubble(_ color: Color) -> Bool {
    let rgb = chatAccentComponents(color)
    return [0xD97706 as UInt32, 0xE7E5E4].contains { packed in
      let target = chatAccentComponents(Color(uiColor: hex(packed)))
      return abs(rgb.r - target.r) < 0.004
        && abs(rgb.g - target.g) < 0.004
        && abs(rgb.b - target.b) < 0.004
    }
  }

  /// sRGB components resolved against the dark trait, matching `workMixColors`
  /// so a colour classifies the same way it will be blended.
  private static func chatAccentComponents(_ color: Color) -> (r: Double, g: Double, b: Double) {
    let resolved = UIColor(color).resolvedColor(with: UITraitCollection(userInterfaceStyle: .dark))
    var (r, g, b, a): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
    resolved.getRed(&r, green: &g, blue: &b, alpha: &a)
    return (Double(r), Double(g), Double(b))
  }

  private static func parseHexColor(_ input: String) -> Color? {
    var s = input
    if s.hasPrefix("#") { s.removeFirst() }
    if s.count == 3 {
      s = s.map { "\($0)\($0)" }.joined()
    }
    guard s.count == 6, let value = UInt32(s, radix: 16) else { return nil }
    return Color(uiColor: hex(value))
  }
}

// MARK: - Page backgrounds

enum ADEBackdropStyle: Sendable {
  case hero, ambient, subtle, sheet
}

/// A fixed page plane. Put it behind the scroll view so the light stays at the top.
struct ADEAtmosphericBackdrop: View {
  @Environment(\.colorScheme) private var scheme
  private let style: ADEBackdropStyle
  private let accent: Color

  init(style: ADEBackdropStyle = .ambient, accent: Color? = nil) {
    self.style = style
    self.accent = accent ?? ADEColor.accent
  }

  var body: some View {
    ADEColor.pageBackground
      .overlay(alignment: .top) {
        switch style {
        case .hero:
          ADEHeroAtmosphere(accent: accent)
        case .ambient:
          crown(depth: 340, center: 0.24, strength: scheme == .dark ? 0.17 : 0.12)
        case .subtle:
          crown(depth: 210, center: 0.35, strength: scheme == .dark ? 0.08 : 0.055)
        case .sheet:
          crown(depth: 168, center: 0.5, strength: scheme == .dark ? 0.12 : 0.085)
        }
      }
      .ignoresSafeArea()
      .allowsHitTesting(false)
      .accessibilityHidden(true)
  }

  private func crown(depth: CGFloat, center: CGFloat, strength: Double) -> some View {
    EllipticalGradient(
      stops: [
        .init(color: accent.opacity(strength), location: 0),
        .init(color: accent.opacity(strength * 0.42), location: 0.52),
        .init(color: accent.opacity(0), location: 1),
      ],
      center: UnitPoint(x: center, y: 0),
      endRadiusFraction: 1
    )
    .frame(maxHeight: depth)
  }
}

/// Shared by the welcome screen and the much quieter sign-in sheet.
/// The lower edge stays fixed as the window changes shape.
struct ADELandingMist: View {
  @Environment(\.colorScheme) private var scheme

  var body: some View {
    let dark = scheme == .dark
    // Each photograph's own top colour, so its top edge does not show.
    let sky = Color(uiColor: hex(dark ? 0x090714 : 0xf3f7fa))
    GeometryReader { proxy in
      let size = proxy.size
      // The horizon is about 72% down both photographs. Leave sky above
      // it so the brightest clouds sit below the sign-in button.
      Image(dark ? "LandingMistDark" : "LandingMistLight")
        .resizable()
        .scaledToFill()
        .frame(width: size.width, height: size.height * 0.82, alignment: .bottom)
        .clipped()
        .overlay {
          LinearGradient(
            stops: [
              .init(color: sky, location: 0),
              .init(color: sky.opacity(0.72), location: 0.32),
              .init(color: sky.opacity(0.28), location: 0.59),
              .init(color: sky.opacity(0), location: 0.73),
            ],
            startPoint: .top, endPoint: .bottom
          )
        }
        .frame(width: size.width, height: size.height, alignment: .bottom)
        .background(sky)
    }
  }
}

private struct ADEHeroAtmosphere: View {
  let accent: Color
  @Environment(\.colorScheme) private var scheme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase

  var body: some View {
    let dark = scheme == .dark
    ZStack {
      ADELandingMist()
      // Only the glow changes opacity. The photograph and star path stay put.
      let light = RadialGradient(
        colors: [accent.opacity(dark ? 0.13 : 0.06), accent.opacity(0)],
        center: UnitPoint(x: 0.5, y: 0.3), startRadius: 0, endRadius: 360
      )
      if ADEMotion.allowsAnimation(reduceMotion: reduceMotion, scenePhase: scenePhase) {
        light.phaseAnimator([false, true]) { pool, lifted in
          pool.opacity(lifted ? 1 : 0.68)
        } animation: { _ in .easeInOut(duration: 9) }
      } else {
        light.opacity(0.82)
      }
      // Stars belong to the night sky: on the morning one they look like dust.
      if dark { starlight }
    }
    .clipped()
  }

  private var starlight: some View {
    let ink = Color.white.opacity(0.25)
    return Canvas { context, size in
      // Golden ratio and √2 steps keep the sky deterministic. One path, one fill.
      var stars = Path()
      let skyHeight = size.height * 0.62
      let count = min(420, Int(size.width * skyHeight / 1_650))
      for index in 0..<count {
        let x = (0.5 + CGFloat(index) * 0.618033989).truncatingRemainder(dividingBy: 1) * size.width
        let y = (0.5 + CGFloat(index) * 0.414213562).truncatingRemainder(dividingBy: 1) * skyHeight
        let diameter: CGFloat = index.isMultiple(of: 11) ? 1.8 : 1
        stars.addEllipse(in: CGRect(x: x, y: y, width: diameter, height: diameter))
      }
      context.fill(stars, with: .linearGradient(
        Gradient(colors: [ink.opacity(0.4), ink, .clear]),
        startPoint: .zero, endPoint: CGPoint(x: 0, y: skyHeight)
      ))
    }
  }
}

/// Softened landing mist layer for sign-in and approval sheets.
struct ADELandingMistLayer: View {
  var darkOpacity: Double = 0.12
  var lightOpacity: Double = 0.48
  @Environment(\.colorScheme) private var scheme

  var body: some View {
    ADELandingMist()
      .opacity(scheme == .dark ? darkOpacity : lightOpacity)
      .ignoresSafeArea()
      .allowsHitTesting(false)
      .accessibilityHidden(true)
  }
}

/// Plain template DAEX glyph mark sized for auth, approval, and new-chat headers.
struct ADEBrandGlyphHero: View {
  var height: CGFloat = 40
  var tint: Color? = nil
  @Environment(\.colorScheme) private var scheme

  var body: some View {
    Image("BrandGlyphHero")
      .renderingMode(.template)
      .resizable()
      .interpolation(.high)
      .scaledToFit()
      .frame(height: height)
      .foregroundStyle(tint ?? (scheme == .dark ? Color.white : ADEColor.textPrimary))
      .accessibilityLabel(Brand.name)
  }
}

enum ADEListRowMetrics {
  static let cornerRadius: CGFloat = 18
  static let padding: CGFloat = 14
}

enum ADEMotion {
  /// Control Center and the app switcher leave the page on screen, so a loop
  /// keeps running there: stopping it would swap the view under the person.
  static func allowsAnimation(reduceMotion: Bool, scenePhase: ScenePhase) -> Bool {
    !reduceMotion && scenePhase != .background
  }

  static func animation(_ animation: Animation, reduceMotion: Bool, scenePhase: ScenePhase) -> Animation? {
    allowsAnimation(reduceMotion: reduceMotion, scenePhase: scenePhase) ? animation : nil
  }

  static func standard(reduceMotion: Bool) -> Animation {
    reduceMotion ? .easeInOut(duration: 0.18) : .smooth
  }

  static func quick(reduceMotion: Bool) -> Animation {
    reduceMotion ? .easeInOut(duration: 0.18) : .snappy
  }

  static func emphasis(reduceMotion: Bool) -> Animation {
    reduceMotion ? .easeInOut(duration: 0.18) : .spring(.bouncy(duration: 0.35))
  }

  static func pulse(reduceMotion: Bool) -> Animation? {
    reduceMotion ? nil : .smooth(duration: 1.0).repeatForever(autoreverses: true)
  }

  static func allowsMatchedGeometry(reduceMotion: Bool) -> Bool {
    !reduceMotion
  }
}

/// Pictures the app downloaded, as bytes (memory, then disk) and decoded.
///
/// A view takes what is in memory with `peek`, in its first frame, and awaits
/// `decodedImage` for the rest: nothing that reads the disk or decodes belongs
/// on the main thread. Faces and workspace logos go through `ADEAvatarImage`.
final class ADEImageCache {
  static let shared = ADEImageCache()

  // A long chat can load many full-size proofs. Keep compressed bytes on
  // disk after eviction and account for them independently of decoded images.
  private let memoryCache: NSCache<NSString, NSData> = {
    let cache = NSCache<NSString, NSData>()
    cache.countLimit = 256
    cache.totalCostLimit = 32 * 1024 * 1024
    return cache
  }()
  private let decodedImageCache: NSCache<NSString, UIImage> = {
    let cache = NSCache<NSString, UIImage>()
    cache.countLimit = 128
    cache.totalCostLimit = 64 * 1024 * 1024
    return cache
  }()
  private let cacheDirectory: URL
  private let fileManager: FileManager
  /// Counts the wipes. A download that started before a wipe does not save.
  private let wipeCount = OSAllocatedUnfairLock(initialState: 0)
  /// The bounded sizes `decodedImage` made, so new bytes for a key drop them all.
  private let boundedSizes = OSAllocatedUnfairLock(initialState: Set<Int>())
  private let faces = OSAllocatedUnfairLock(uncheckedState: FaceMemory())

  private static func decodedCost(_ image: UIImage) -> Int {
    let pixels = Int(image.size.width * image.size.height * image.scale * image.scale)
    return max(1, pixels * 4)
  }

  init(cacheDirectory: URL? = nil, fileManager: FileManager = .default) {
    self.fileManager = fileManager
    let resolvedDirectory = cacheDirectory
      ?? fileManager.urls(for: .cachesDirectory, in: .userDomainMask).first!
        .appendingPathComponent("ADEImageCache", isDirectory: true)
    self.cacheDirectory = resolvedDirectory
    try? fileManager.createDirectory(at: resolvedDirectory, withIntermediateDirectories: true, attributes: nil)
    NotificationCenter.default.addObserver(
      forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: nil
    ) { [weak self] _ in
      self?.memoryCache.removeAllObjects()
      self?.decodedImageCache.removeAllObjects()
      self?.faces.withLockUnchecked { $0.drop() }
    }
  }

  func cachedData(for key: String) -> Data? {
    if let cached = memoryCache.object(forKey: key as NSString) {
      return Data(referencing: cached)
    }

    let url = cacheDirectory.appendingPathComponent(diskFilename(for: key))
    guard let data = try? Data(contentsOf: url) else { return nil }
    memoryCache.setObject(data as NSData, forKey: key as NSString, cost: data.count)
    return data
  }

  func cachedImage(for key: String) -> UIImage? {
    let nsKey = key as NSString
    if let decoded = decodedImageCache.object(forKey: nsKey) {
      return decoded
    }
    guard let data = cachedData(for: key), let image = UIImage(data: data) else { return nil }
    decodedImageCache.setObject(image, forKey: nsKey, cost: Self.decodedCost(image))
    return image
  }

  /// The decoded picture, only when it is in memory already: no disk, no
  /// decoding, so a view may ask from its init or its body.
  func peek(_ key: String, maxPixel: CGFloat? = nil) -> UIImage? {
    decodedImageCache.object(forKey: Self.decodedKey(key, maxPixel: maxPixel))
  }

  /// A saved picture, read and decoded off the main thread and ready to draw.
  /// Nil when this phone has no readable bytes for the key. `maxPixel` bounds
  /// the longer side; `peek` finds the result under the same `maxPixel`.
  func decodedImage(for key: String, maxPixel: CGFloat? = nil) async -> UIImage? {
    if let known = peek(key, maxPixel: maxPixel) { return known }
    let wipesAtStart = wipeCount.withLock { $0 }
    return await Task.detached(priority: .userInitiated) { [self] () -> UIImage? in
      guard let data = cachedData(for: key),
            let image = Self.decoded(data, maxPixel: maxPixel) else { return nil }
      if let maxPixel { boundedSizes.withLock { _ = $0.insert(Int(maxPixel)) } }
      if wipeCount.withLock({ $0 }) == wipesAtStart {
        decodedImageCache.setObject(
          image, forKey: Self.decodedKey(key, maxPixel: maxPixel), cost: Self.decodedCost(image)
        )
      }
      return image
    }.value
  }

  private static func decodedKey(_ key: String, maxPixel: CGFloat?) -> NSString {
    guard let maxPixel else { return key as NSString }
    return "\(key)#\(Int(maxPixel))px" as NSString
  }

  private static func decoded(_ data: Data, maxPixel: CGFloat?) -> UIImage? {
    guard let maxPixel else {
      guard let image = UIImage(data: data) else { return nil }
      return image.preparingForDisplay() ?? image
    }
    guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else {
      return nil
    }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: maxPixel,
    ]
    return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary).map(UIImage.init(cgImage:))
  }

  /// An account left this phone: the pictures its screens loaded (people and
  /// repositories of its pull requests) go from memory and disk.
  func removeAll() {
    wipeCount.withLockUnchecked { count in
      count += 1
      memoryCache.removeAllObjects()
      decodedImageCache.removeAllObjects()
      let files = (try? fileManager.contentsOfDirectory(at: cacheDirectory, includingPropertiesForKeys: nil)) ?? []
      for file in files { try? fileManager.removeItem(at: file) }
    }
    // Outside that lock: `keepFace` takes the two in the other order.
    faces.withLockUnchecked { $0.drop() }
  }

  /// Moves on each `removeAll`: a read that began before it must not store after it.
  var wipes: Int { wipeCount.withLock { $0 } }

  /// `wipesAtStart` is `wipes` from before the read: an account that leaves
  /// meanwhile gets nothing kept here. False then. One lock with `removeAll`,
  /// so a wipe comes before this write or after it, never during it.
  func store(_ data: Data, for key: String, wipesAtStart: Int) -> Bool {
    wipeCount.withLockUnchecked { count in
      guard count == wipesAtStart else { return false }
      store(data, for: key)
      return true
    }
  }

  func store(_ data: Data, for key: String) {
    let nsKey = key as NSString
    memoryCache.setObject(data as NSData, forKey: nsKey, cost: data.count)
    // Whoever draws the new bytes decodes them: here it would be on the caller's thread.
    decodedImageCache.removeObject(forKey: nsKey)
    for size in boundedSizes.withLock({ $0 }) {
      decodedImageCache.removeObject(forKey: Self.decodedKey(key, maxPixel: CGFloat(size)))
    }
    let url = cacheDirectory.appendingPathComponent(diskFilename(for: key))
    try? data.write(to: url, options: .atomic)
  }

  func loadRemoteImage(from url: URL, cacheKey: String? = nil) async throws -> UIImage {
    let key = cacheKey ?? url.absoluteString
    if let image = cachedImage(for: key) {
      return image
    }

    let wipesAtStart = wipeCount.withLock { $0 }
    let (data, _) = try await URLSession.shared.data(from: url)
    // The account left during the download: its picture is not saved again.
    if wipeCount.withLock({ $0 }) == wipesAtStart {
      store(data, for: key)
    }

    guard let image = UIImage(data: data) else {
      throw NSError(
        domain: "ADE",
        code: 301,
        userInfo: [NSLocalizedDescriptionKey: "The machine returned an unreadable image preview."]
      )
    }

    return image
  }

  func diskFilename(for key: String) -> String {
    let digits = Array("0123456789abcdef".utf8)
    var name: [UInt8] = []
    name.reserveCapacity(64)
    for byte in SHA256.hash(data: Data(key.utf8)) {
      name.append(digits[Int(byte >> 4)])
      name.append(digits[Int(byte & 0x0f)])
    }
    return String(decoding: name, as: UTF8.self)
  }

  // MARK: Faces

  /// People's and workspaces' pictures, held apart from the other pictures: a
  /// long list must have every face it drew in its first frame, so the system
  /// may not take them one by one, and each is small.
  private struct FaceMemory {
    struct Face {
      let image: UIImage
      var checkedAt: Date
    }
    /// By file name, so a launch can fill it from the files alone.
    var known: [String: Face] = [:]
    /// Oldest first.
    var order: [String] = []
    var loads: [String: Task<UIImage?, Never>] = [:]

    mutating func keep(_ face: Face, for name: String) {
      if known.updateValue(face, forKey: name) == nil { order.append(name) }
      if order.count > ADEImageCache.faceLimit { known[order.removeFirst()] = nil }
    }

    mutating func drop() {
      known = [:]
      order = []
    }
  }

  /// The largest avatar on screen, 46 points at 3x.
  private static let facePixels: CGFloat = 138
  /// About 15 MB at most.
  private static let faceLimit = 200
  /// How old a saved face may be before a new copy is asked for.
  private static let faceMaxAge: TimeInterval = 24 * 60 * 60

  private static let facePrefix = "face-"

  private func faceName(_ url: URL) -> String {
    Self.facePrefix + diskFilename(for: url.absoluteString)
  }

  private func faceFile(_ name: String) -> URL {
    cacheDirectory.appendingPathComponent(name)
  }

  private static func savedAt(_ file: URL) -> Date {
    (try? file.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
  }

  /// Reads the newest saved faces at launch, so the list the app opens on has
  /// them in its first frame.
  func warmFaces() {
    let wipesAtStart = wipeCount.withLock { $0 }
    Task.detached(priority: .userInitiated) { [self] in
      let files = (try? fileManager.contentsOfDirectory(
        at: cacheDirectory, includingPropertiesForKeys: [.contentModificationDateKey]
      )) ?? []
      let newest = files
        .filter { $0.lastPathComponent.hasPrefix(Self.facePrefix) }
        .map { (file: $0, savedAt: Self.savedAt($0)) }
        .sorted { $0.savedAt > $1.savedAt }
        .prefix(60)
      for (file, savedAt) in newest {
        let name = file.lastPathComponent
        guard faces.withLockUnchecked({ $0.known[name] == nil }), let data = try? Data(contentsOf: file),
              let image = Self.decoded(data, maxPixel: Self.facePixels) else { continue }
        guard keepFace(image, name: name, checkedAt: savedAt, wipesAtStart: wipesAtStart) else { return }
      }
    }
  }

  /// The face when it is in memory already. Safe from a view's init or body.
  func peekFace(_ url: URL) -> UIImage? {
    let name = faceName(url)
    return faces.withLockUnchecked { $0.known[name]?.image }
  }

  /// The face from memory, else from the disk, else downloaded; all but the
  /// first off the main thread. Rows that ask for the same one share the load.
  func face(_ url: URL) async -> UIImage? {
    if let known = peekFace(url) {
      refreshFaceIfOld(url)
      return known
    }
    let name = faceName(url)
    let load = faces.withLockUnchecked { memory -> Task<UIImage?, Never> in
      if let running = memory.loads[name] { return running }
      let load = Task.detached(priority: .userInitiated) { [self] () -> UIImage? in
        let image = await loadFace(url)
        faces.withLockUnchecked { $0.loads[name] = nil }
        return image
      }
      memory.loads[name] = load
      return load
    }
    return await load.value
  }

  private func loadFace(_ url: URL) async -> UIImage? {
    let wipesAtStart = wipeCount.withLock { $0 }
    let name = faceName(url)
    let file = faceFile(name)
    if let data = try? Data(contentsOf: file), let image = Self.decoded(data, maxPixel: Self.facePixels) {
      keepFace(image, name: name, checkedAt: Self.savedAt(file), wipesAtStart: wipesAtStart)
      refreshFaceIfOld(url)
      return image
    }
    return await downloadFace(url, wipesAtStart: wipesAtStart)
  }

  /// A face can change on its site. The new copy is for the next time it is
  /// drawn; the one on screen does not change under the person.
  private func refreshFaceIfOld(_ url: URL) {
    let name = faceName(url)
    let isDue = faces.withLockUnchecked { memory -> Bool in
      guard let face = memory.known[name], -face.checkedAt.timeIntervalSinceNow > Self.faceMaxAge else { return false }
      memory.known[name]?.checkedAt = Date()
      return true
    }
    guard isDue else { return }
    let wipesAtStart = wipeCount.withLock { $0 }
    Task.detached(priority: .utility) { [self] in _ = await downloadFace(url, wipesAtStart: wipesAtStart) }
  }

  private func downloadFace(_ url: URL, wipesAtStart: Int) async -> UIImage? {
    guard let (data, _) = try? await URLSession.shared.data(from: url),
          let image = Self.decoded(data, maxPixel: Self.facePixels) else { return nil }
    let name = faceName(url)
    guard keepFace(image, name: name, checkedAt: Date(), wipesAtStart: wipesAtStart) else { return image }
    let file = faceFile(name)
    try? data.write(to: file, options: .atomic)
    // The account left while the file was written.
    if wipeCount.withLock({ $0 }) != wipesAtStart { try? fileManager.removeItem(at: file) }
    return image
  }

  /// False when the account left since the load began: nothing is kept.
  @discardableResult
  private func keepFace(_ image: UIImage, name: String, checkedAt: Date, wipesAtStart: Int) -> Bool {
    faces.withLockUnchecked { memory in
      guard wipeCount.withLock({ $0 }) == wipesAtStart else { return false }
      memory.keep(FaceMemory.Face(image: image, checkedAt: checkedAt), for: name)
      return true
    }
  }
}

/// A person's or workspace's picture, filling the frame the caller gives it.
/// A face this phone knows is in the first frame. A new one takes the
/// fallback's place once, with no fade; `fallback` stays when there is none.
struct ADEAvatarImage<Fallback: View>: View {
  private let url: URL?
  private let fallback: Fallback
  @State private var loaded: Loaded?

  private struct Loaded {
    let url: URL
    let image: UIImage
  }

  init(url: URL?, @ViewBuilder fallback: () -> Fallback) {
    self.url = url
    self.fallback = fallback()
    _loaded = State(initialValue: Self.known(url))
  }

  private static func known(_ url: URL?) -> Loaded? {
    guard let url, let image = ADEImageCache.shared.peekFace(url) else { return nil }
    return Loaded(url: url, image: image)
  }

  private var image: UIImage? {
    if let loaded, loaded.url == url { return loaded.image }
    return Self.known(url)?.image
  }

  var body: some View {
    ZStack {
      if let image {
        Image(uiImage: image).resizable().scaledToFill()
      } else {
        fallback
      }
    }
    .task(id: url) {
      guard let url, let image = await ADEImageCache.shared.face(url), !Task.isCancelled else { return }
      if loaded?.url != url { loaded = Loaded(url: url, image: image) }
    }
  }
}

// MARK: - Feedback

/// A small, bounded glow behind the glyph, with a brighter arc facing the light.
struct ADEStateMedallion: View {
  let tint: Color
  let diameter: CGFloat
  var symbol: String? = nil
  @Environment(\.pixelLength) private var pixel
  @Environment(\.colorScheme) private var scheme

  var body: some View {
    Circle()
      .fill(tint.opacity(0.05))
      .strokeBorder(
        LinearGradient(
          colors: [tint.opacity(0.55), tint.opacity(0.16), tint.opacity(0.28)],
          startPoint: .topLeading, endPoint: .bottomTrailing
        ),
        lineWidth: pixel
      )
      .frame(width: diameter, height: diameter)
      .background {
        RadialGradient(
          colors: [tint.opacity(0.17), tint.opacity(0)],
          center: .center, startRadius: 0, endRadius: diameter * 0.75
        )
        .padding(-diameter * 0.25)
      }
      .overlay {
        if let symbol {
          Image(systemName: symbol)
            .font(.system(size: diameter * 0.44, weight: .medium))
            .foregroundStyle(scheme == .dark ? tint : tint.mix(with: .black, by: 0.14))
        }
      }
      .accessibilityHidden(true)
  }
}

private struct ADENoticeHeader: View {
  let title: String
  let message: String?
  let icon: String
  let tint: Color
  var onDismiss: (() -> Void)?

  var body: some View {
    HStack(alignment: .top, spacing: 12) {
      ADEStateMedallion(tint: tint, diameter: 34, symbol: icon)
      VStack(alignment: .leading, spacing: 5) {
        Text(title)
          .font(.headline)
          .foregroundStyle(ADEColor.textPrimary)
        if let message, !message.isEmpty {
          Text(message)
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
        }
      }
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: .infinity, minHeight: 34, alignment: .leading)

      if let onDismiss {
        Button(action: onDismiss) {
          Image(systemName: "xmark")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(ADEColor.textSecondary)
            .adeTapTarget(visual: 28)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Dismiss")
      }
    }
  }
}

struct ADENoticeCard: View {
  let title: String
  /// Nil for a notice whose title says it all.
  let message: String?
  let icon: String
  let tint: Color
  let actionTitle: String?
  let action: (() -> Void)?
  /// A second, plain button beside the action.
  var secondaryActionTitle: String?
  var secondaryAction: (() -> Void)?
  /// The action is running: its button shows progress and takes no taps.
  var isBusy = false
  /// Adds a close button, for a notice the person may just dismiss.
  var onDismiss: (() -> Void)?

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      ADENoticeHeader(title: title, message: message, icon: icon, tint: tint, onDismiss: onDismiss)

      if (actionTitle != nil && action != nil) || hasSecondaryAction {
        // Side by side when they fit; one above the other at large text sizes.
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 8) { buttons }
          VStack(alignment: .leading, spacing: 8) { buttons }
        }
      }
    }
    .adeKitCard()
    // A close button or a second button beside the action needs its own element.
    .accessibilityElement(children: onDismiss == nil && !hasSecondaryAction ? .combine : .contain)
    .accessibilityLabel(message.map { "\(title). \($0)" } ?? title)
  }

  private var hasSecondaryAction: Bool { secondaryActionTitle != nil && secondaryAction != nil }

  @ViewBuilder
  private var buttons: some View {
    if let actionTitle, let action {
      Button(action: action) {
        if isBusy { ProgressView().controlSize(.small) } else { Text(actionTitle) }
      }
      .buttonStyle(ADEKitButtonStyle(prominent: true, brand: ADEColor.accentDeep))
      .disabled(isBusy)
    }
    if let secondaryActionTitle, let secondaryAction {
      Button(secondaryActionTitle, action: secondaryAction)
        .buttonStyle(ADEKitButtonStyle())
    }
  }
}

/// The only place raw internals are allowed to appear. Collapsed by default,
/// with Copy on the disclosure row itself so it reads as "copy these details"
/// rather than floating under a closed fold.
struct ADETechnicalDetailsFold: View {
  let text: String
  @State private var expanded = false
  @State private var copied = false
  @State private var copyResetTask: Task<Void, Never>?

  var body: some View {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty {
      EmptyView()
    } else {
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 8) {
          // Hand-rolled rather than a DisclosureGroup: the Copy control has to
          // share this row without the disclosure swallowing its taps.
          Button {
            withAnimation(.snappy) { expanded.toggle() }
          } label: {
            HStack(spacing: 4) {
              Image(systemName: "chevron.right")
                .font(.caption2.weight(.bold))
                .rotationEffect(.degrees(expanded ? 90 : 0))
              Text("Technical details")
                .font(.caption.weight(.semibold))
            }
            .foregroundStyle(ADEColor.textMuted)
          }
          .buttonStyle(.plain)
          .accessibilityLabel(expanded ? "Hide technical details" : "Show technical details")

          Spacer(minLength: 8)

          Button(copied ? "Copied" : "Copy") {
            copy(trimmed)
          }
          .buttonStyle(.plain)
          .font(.caption.weight(.semibold))
          .foregroundStyle(ADEColor.accentText)
          .accessibilityLabel("Copy technical details")
        }

        if expanded {
          Text(trimmed)
            .font(.system(.caption2, design: .monospaced))
            .foregroundStyle(ADEColor.textSecondary)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
      }
      .onDisappear {
        copyResetTask?.cancel()
        copyResetTask = nil
      }
    }
  }

  private func copy(_ value: String) {
    UIPasteboard.general.string = value
    copied = true
    copyResetTask?.cancel()
    copyResetTask = Task { @MainActor in
      try? await Task.sleep(nanoseconds: 2_000_000_000)
      guard !Task.isCancelled else { return }
      copied = false
    }
  }
}

/// Splits a `nextAction` sentence into the short "what to do" list the desktop
/// instruction card renders. Two lines is the cap: a third is a paragraph, and
/// nobody reads a paragraph on a failure card.
func adeWhatToDoSteps(_ text: String?) -> [String] {
  guard let text else { return [] }
  return text
    .split(whereSeparator: \.isNewline)
    .map { $0.trimmingCharacters(in: .whitespaces) }
    .filter { !$0.isEmpty }
    .prefix(2)
    .map { String($0) }
}

struct ADEInstructionErrorCard: View {
  let title: String
  let message: String
  var nextAction: String? = nil
  var technicalDetail: String? = nil
  var retryTitle: String? = "Retry"
  var retry: (() -> Void)? = nil

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      ADENoticeHeader(title: title, message: message, icon: "exclamationmark.triangle.fill", tint: ADEColor.warning)
      let steps = adeWhatToDoSteps(nextAction)
      if !steps.isEmpty {
        VStack(alignment: .leading, spacing: 5) {
          ForEach(steps, id: \.self) { step in
            HStack(alignment: .firstTextBaseline, spacing: 6) {
              Text("•")
              Text(step)
                .fixedSize(horizontal: false, vertical: true)
              Spacer(minLength: 0)
            }
          }
        }
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
      }
      if let retryTitle, let retry {
        Button(retryTitle, action: retry)
          .buttonStyle(ADEKitButtonStyle(tone: .warn))
      }
      ADETechnicalDetailsFold(text: technicalDetail ?? "")
    }
    .adeKitCard()
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(title). \(message)")
  }
}

/// Warning card shown on connection surfaces when the saved machine expects a
/// Tailscale route, this iPhone has no tailnet interface, and no saved ADE
/// relay route is available (see `SyncService.tailscaleOffHintVisible`). The
/// action opens the Tailscale app when installed, falling back to its App Store
/// page.
struct ADETailscaleOffHintCard: View {
  @Environment(\.openURL) private var openURL

  var body: some View {
    ADENoticeCard(
      title: "iPhone isn't on Tailscale",
      message: "Away from your machine's Wi-Fi, \(Brand.name) connects through Tailscale. Open it and connect this iPhone.",
      icon: "network.badge.shield.half.filled",
      tint: ADEColor.warning,
      actionTitle: "Open Tailscale",
      action: openTailscale
    )
  }

  private func openTailscale() {
    guard let appUrl = URL(string: "tailscale://") else { return }
    openURL(appUrl) { accepted in
      guard !accepted,
            let storeUrl = URL(string: "https://apps.apple.com/app/tailscale/id1470499037") else {
        return
      }
      openURL(storeUrl)
    }
  }
}

private let projectIconImageCache = NSCache<NSString, UIImage>()

/// Decodes a base64 `data:` URL project icon into a `UIImage`, memoised in a
/// process-wide cache. Returns nil when the project has no icon. Shared by the
/// project hub rows and the root toolbar's projects affordance so both
/// resolve icons through one cache.
func projectIconImage(from dataUrl: String?) -> UIImage? {
  guard let dataUrl, !dataUrl.isEmpty else { return nil }
  let cacheKey = dataUrl as NSString
  if let cached = projectIconImageCache.object(forKey: cacheKey) {
    return cached
  }
  guard let commaIndex = dataUrl.firstIndex(of: ",") else { return nil }
  let base64 = String(dataUrl[dataUrl.index(after: commaIndex)...])
  // Project icons are pre-rendered host-side to a 64×64 PNG (a few KB), so a
  // payload past ~768 KB of base64 is malformed or hostile — reject it rather
  // than drive a large allocation/decode on the UI path.
  guard base64.count <= 1_048_576,
        let data = Data(base64Encoded: base64),
        let image = UIImage(data: data)
  else { return nil }
  projectIconImageCache.setObject(image, forKey: cacheKey)
  return image
}

extension Image {
  /// Shared presentation for a decoded project icon: high-quality fit inside a
  /// rounded square. Size and corner radius vary per surface (toolbar capsule,
  /// leading disc, project hub rows), so they stay parameters.
  func projectIconStyle(size: CGFloat, cornerRadius: CGFloat) -> some View {
    self
      .resizable()
      .interpolation(.high)
      .aspectRatio(contentMode: .fit)
      .frame(width: size, height: size)
      .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
  }
}

struct ADEHubBackButton: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }

  var body: some View {
    Button {
      syncService.showProjectHub()
    } label: {
      HStack(spacing: 5) {
        Image(systemName: "chevron.left")
          .font(.system(size: 14, weight: .bold))
          .foregroundStyle(ADEColor.textSecondary)
        if let icon = projectIconImage(from: syncService.activeProject?.iconDataUrl) {
          Image(uiImage: icon).projectIconStyle(size: 24, cornerRadius: 6)
        } else {
          RoundedRectangle(cornerRadius: 6, style: .continuous)
            .fill(ADEColor.recessedBackground)
            .frame(width: 24, height: 24)
            .overlay(
              Image(systemName: "folder")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(ADEColor.textSecondary)
            )
        }
      }
      .padding(.vertical, 5)
      .padding(.leading, 8)
      .padding(.trailing, 6)
      // The kit's quiet round top-bar chrome, like `ADEKitCircleIcon`.
      .adeKitChrome(in: Capsule())
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Back to all projects")
    .accessibilityHint("Returns to the project hub.")
  }
}

struct ADERootToolbarControls: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @EnvironmentObject private var drawer: ActivityDrawerModel

  /// Disambiguator folded into inspector ids so two simultaneous instances of
  /// this control (e.g. the active and incoming root tab during a transition)
  /// don't emit colliding element ids. Callers typically pass the screen title.
  let scopeKey: String?
  let showsSettings: Bool

  init(scopeKey: String? = nil, showsSettings: Bool = false) {
    self.scopeKey = scopeKey
    self.showsSettings = showsSettings
  }

  private var hasUnread: Bool { drawer.unreadCount > 0 }

  var body: some View {
    toolbarBody
      .animation(.snappy(duration: 0.2), value: drawer.unreadCount)
      // The kit's quiet round top-bar chrome (`ADEKitCircleIcon`), so the
      // root tabs' bell matches the Hub's: calm fill, hairline, no glow.
      .adeKitChrome(in: Capsule(style: .continuous))
      .fixedSize(horizontal: true, vertical: false)
  }

  private var toolbarBody: some View {
    HStack(spacing: 0) {
      ZStack(alignment: .topTrailing) {
        attentionButton
        unreadBadge
      }

      if showsSettings {
        Rectangle()
          .fill(ADEKit.rule)
          .frame(width: 1, height: 18)

        settingsButton
      }
    }
  }

  private var attentionButton: some View {
    toolbarIconButton(
      icon: "bell",
      tint: hasUnread ? ADEColor.textPrimary : ADEColor.textSecondary,
      isAlive: hasUnread,
      accessibilityLabel: hasUnread ? "Activity, \(drawer.unreadCount) need you" : "Activity",
      action: { syncService.attentionDrawerPresented = true }
    )
  }

  private var settingsButton: some View {
    toolbarIconButton(
      icon: "gearshape",
      tint: ADEColor.textSecondary,
      isAlive: false,
      accessibilityLabel: "Settings",
      action: { syncService.settingsPresented = true }
    )
  }

  @ViewBuilder
  private var unreadBadge: some View {
    if hasUnread {
      Circle()
        .fill(ADEColor.warning)
        .frame(width: 7, height: 7)
        .offset(x: -8, y: 7)
        .transition(.scale.combined(with: .opacity))
        .accessibilityHidden(true)
    }
  }

  @ViewBuilder
  private func toolbarIconButton(
    icon: String,
    tint: Color,
    isAlive: Bool,
    iconImage: UIImage? = nil,
    accessibilityLabel: String,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      ZStack {
        if let iconImage {
          // Detected project logo replaces the generic grid glyph.
          Image(uiImage: iconImage).projectIconStyle(size: 22, cornerRadius: 5)
        } else {
          Image(systemName: icon)
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(tint)
        }
      }
      .frame(width: 36, height: 36)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(accessibilityLabel)
    .adeInspectable(
      "Root.Toolbar.\(icon)",
      key: scopeKey,
      metadata: [
        "label": accessibilityLabel,
        "role": "button"
      ]
    )
  }
}

@available(iOS 17.0, *)
struct ADERootTopBar<Actions: View>: View {
  let title: String
  let showsGlobalControls: Bool
  let showsHubBackButton: Bool
  let showsSettings: Bool
  let actions: Actions

  init(
    title: String,
    showsGlobalControls: Bool = true,
    showsHubBackButton: Bool = true,
    showsSettings: Bool = false,
    @ViewBuilder actions: () -> Actions
  ) {
    self.title = title
    self.showsGlobalControls = showsGlobalControls
    self.showsHubBackButton = showsHubBackButton
    self.showsSettings = showsSettings
    self.actions = actions()
  }

  var body: some View {
    HStack(spacing: 8) {
      // Permanent back-to-hub control, at the leading edge of every root tab.
      if showsHubBackButton {
        ADEHubBackButton()
      }

      if !title.isEmpty {
        Text(title)
          .font(.system(size: 22, weight: .heavy, design: .rounded))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
          .padding(.leading, showsHubBackButton ? 0 : 4)
          .accessibilityAddTraits(.isHeader)
      }

      Spacer(minLength: 8)
      actions
      if showsGlobalControls {
        ADERootToolbarControls(scopeKey: title, showsSettings: showsSettings)
      }
    }
    .padding(.horizontal, 16)
    .padding(.top, 2)
    .frame(height: 60)
    // A solid bar: content scrolling under a fading one collided with the
    // title (the CTO thread was unreadable under "CTO").
    .background {
      // Edge to edge: on the Duo's outer display the status column sits on
      // the trailing side, and a bar that stopped at it read as a slab.
      ADEColor.pageBackground
        .ignoresSafeArea(edges: [.top, .horizontal])
        .allowsHitTesting(false)
    }
  }
}

@available(iOS 17.0, *)
extension ADERootTopBar where Actions == EmptyView {
  init(
    title: String,
    showsGlobalControls: Bool = true,
    showsHubBackButton: Bool = true,
    showsSettings: Bool = false
  ) {
    self.title = title
    self.showsGlobalControls = showsGlobalControls
    self.showsHubBackButton = showsHubBackButton
    self.showsSettings = showsSettings
    self.actions = EmptyView()
  }
}

/// Canonical chat-composer send affordance: a compact circular button with an
/// upward arrow, matching the desktop composer (phosphor `ArrowUp` in a white
/// disc). Shared by the New Chat composer and the in-session chat composer so
/// every prompt box sends with the same glyph instead of mismatched paperplanes.
struct ADEComposerSendButton: View {
  /// Whether there is sendable input. Drives the filled vs. recessed treatment.
  let enabled: Bool
  /// While a send is in flight, swaps the arrow for an inline spinner.
  let sending: Bool
  var accessibilityLabelText: String = "Send message"
  var systemImageName: String = "arrow.up"
  var minimumTapTargetSize: CGFloat = 28
  /// Optional VoiceOver label used while disabled (e.g. "Enter a message to
  /// send") so users hear *why* the button is unavailable. Falls back to
  /// `accessibilityLabelText` when nil.
  var disabledAccessibilityLabel: String? = nil
  /// The disc's size. 28pt by default; the chat composer uses 34pt.
  var diameter: CGFloat = 28
  let action: () -> Void

  private var resolvedAccessibilityLabel: String {
    if sending { return "Sending message" }
    if !enabled, let disabledAccessibilityLabel { return disabledAccessibilityLabel }
    return accessibilityLabelText
  }

  var body: some View {
    Button(action: action) {
      ADEComposerSendLabel(
        enabled: enabled, sending: sending, systemImageName: systemImageName,
        minimumTapTargetSize: minimumTapTargetSize, diameter: diameter
      )
    }
    .buttonStyle(.plain)
    .disabled(!enabled)
    .accessibilityLabel(resolvedAccessibilityLabel)
  }
}

/// A menu can offer multiple send modes using the same disc as direct send.
struct ADEComposerSendLabel: View {
  let enabled: Bool
  let sending: Bool
  var systemImageName = "arrow.up"
  var minimumTapTargetSize: CGFloat = 34
  var diameter: CGFloat = 34

  /// The disc inverts the page: near-white with a dark glyph in dark mode (the
  /// desktop composer's white disc), near-black with a light glyph in light
  /// mode, where a white disc on a white composer disappeared.
  private let discColor = ADEColor.textPrimary
  private let glyphColor = ADEColor.surfaceBackground

  var body: some View {
    ZStack {
      if sending {
        ProgressView()
          .controlSize(.mini)
          .tint(enabled ? glyphColor : ADEColor.textSecondary)
      } else {
        Image(systemName: systemImageName)
          .font(.system(size: diameter * 0.5, weight: .bold))
      }
    }
    .frame(width: diameter, height: diameter)
    .foregroundStyle(enabled ? glyphColor : ADEColor.textSecondary.opacity(0.45))
    .background(
      Circle()
        .fill(enabled ? discColor.opacity(0.92) : ADEColor.textPrimary.opacity(0.07))
    )
    .shadow(color: Color.black.opacity(enabled ? 0.18 : 0), radius: 4, x: 0, y: 2)
    .frame(
      minWidth: minimumTapTargetSize,
      minHeight: minimumTapTargetSize
    )
    .contentShape(Rectangle())
  }
}

// MARK: - Empty and loading states

private struct ADEStateText: View {
  let title: String
  let subtitle: String?

  var body: some View {
    VStack(spacing: 6) {
      Text(title)
        .font(.title3.weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
      if let subtitle, !subtitle.isEmpty {
        Text(subtitle)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
      }
    }
    .multilineTextAlignment(.center)
    .fixedSize(horizontal: false, vertical: true)
    .frame(maxWidth: 420)
  }
}

struct ADEEmptyStateView<Actions: View>: View {
  let symbol: String
  let title: String
  let message: String
  var tint: Color
  var centered: Bool
  let actions: Actions

  init(
    symbol: String, title: String, message: String,
    tint: Color = ADEColor.accent, centered: Bool = false,
    @ViewBuilder actions: () -> Actions
  ) {
    self.symbol = symbol
    self.title = title
    self.message = message
    self.tint = tint
    self.centered = centered
    self.actions = actions()
  }

  init(
    symbol: String, title: String, message: String,
    tint: Color = ADEColor.accent, centered: Bool = false
  ) where Actions == EmptyView {
    self.init(symbol: symbol, title: title, message: message, tint: tint, centered: centered) {
      EmptyView()
    }
  }

  var body: some View {
    VStack(spacing: 16) {
      ADEStateMedallion(tint: tint, diameter: 56, symbol: symbol)
      ADEStateText(title: title, subtitle: message)
      actions
    }
    .frame(maxWidth: .infinity)
    .adeKitCard(padding: 24)
    .frame(maxHeight: centered ? .infinity : nil)
  }
}

/// Shared between a centered loading state and the compact Settings row.
struct ADELoadingIndicator: View {
  var compact = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase

  var body: some View {
    ADEStateMedallion(tint: ADEColor.accent, diameter: compact ? 28 : 52)
      .overlay {
        if ADEMotion.allowsAnimation(reduceMotion: reduceMotion, scenePhase: scenePhase) {
          ProgressView()
            .controlSize(compact ? .small : .regular)
            .tint(ADEColor.accentText)
        } else {
          Image(systemName: "hourglass")
            .font(compact ? .caption : .title3)
            .foregroundStyle(ADEColor.accentText)
        }
      }
      .accessibilityHidden(true)
  }
}

/// Centers in the height offered by a page or fits its contents in a scrolling card.
struct ADELoadingStateView: View {
  private let title: String
  private let subtitle: String?

  init(title: String, subtitle: String? = nil) {
    self.title = title
    self.subtitle = subtitle
  }

  var body: some View {
    VStack(spacing: 16) {
      ADELoadingIndicator()
      ADEStateText(title: title, subtitle: subtitle)
    }
    .padding(24)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .accessibilityElement(children: .combine)
  }
}

struct ADESkeletonView: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase

  var width: CGFloat? = nil
  var height: CGFloat = 14
  var cornerRadius: CGFloat = 10

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
    let ink = ADEColor.textPrimary
    let bar = shape.fill(LinearGradient(
      colors: [ink.opacity(0.08), ink.opacity(0.15), ink.opacity(0.07)],
      startPoint: .leading, endPoint: .trailing
    ))
    Group {
      if ADEMotion.allowsAnimation(reduceMotion: reduceMotion, scenePhase: scenePhase) {
        bar.phaseAnimator([false, true]) { fill, bright in
          fill.opacity(bright ? 1 : 0.55)
        } animation: { _ in .easeInOut(duration: 1.1) }
      } else {
        bar.opacity(0.75)
      }
    }
    .frame(width: width, height: height)
    .overlay(ADEKitRim(shape: shape).opacity(0.45))
    .accessibilityHidden(true)
  }
}

struct ADECardSkeleton: View {
  var rows: Int = 3

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      ADESkeletonView(width: 120, height: 16)
      ForEach(0..<rows, id: \.self) { index in
        ADESkeletonView(width: index == rows - 1 ? 140 : nil, height: 12)
      }
    }
    .adeKitCard(padding: 16)
  }
}

struct ADERootTabBarHiddenPreferenceKey: PreferenceKey {
  static var defaultValue = false

  static func reduce(value: inout Bool, nextValue: () -> Bool) {
    value = value || nextValue()
  }
}

/// The Work composer's and chat's card. It scrolls with the thread, so it is a
/// solid fill with a hairline: glass there would sample what moves behind it
/// on every frame.
private struct ADEGlassCardModifier: ViewModifier {
  let cornerRadius: CGFloat
  let padding: CGFloat

  func body(content: Content) -> some View {
    content
      .padding(padding)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(ADEKit.surface, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
          .stroke(ADEColor.glassBorder, lineWidth: 0.75)
      )
  }
}

private struct ADEInsetFieldModifier: ViewModifier {
  let cornerRadius: CGFloat
  let padding: CGFloat

  func body(content: Content) -> some View {
    content
      .padding(padding)
      .background(ADEColor.recessedBackground.opacity(0.78), in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
          .stroke(ADEColor.glassBorder, lineWidth: 0.5)
      )
  }
}

private struct ADENavigationGlassModifier: ViewModifier {
  func body(content: Content) -> some View {
    content
      .toolbarBackground(.clear, for: .navigationBar)
      .toolbarBackgroundVisibility(.visible, for: .navigationBar)
  }
}

private struct ADEMatchedGeometryModifier: ViewModifier {
  let id: String?
  let namespace: Namespace.ID?

  @ViewBuilder
  func body(content: Content) -> some View {
    if let id, let namespace {
      content.matchedGeometryEffect(id: id, in: namespace)
    } else {
      content
    }
  }
}

private struct ADEMatchedTransitionSourceModifier: ViewModifier {
  let id: String?
  let namespace: Namespace.ID?

  @ViewBuilder
  func body(content: Content) -> some View {
    if let id, let namespace {
      content.matchedTransitionSource(id: id, in: namespace)
    } else {
      content
    }
  }
}

private struct ADENavigationZoomTransitionModifier: ViewModifier {
  let id: String?
  let namespace: Namespace.ID?

  @ViewBuilder
  func body(content: Content) -> some View {
    if let id, let namespace {
      content.navigationTransition(.zoom(sourceID: id, in: namespace))
    } else {
      content
    }
  }
}

extension View {
  /// Raises a small control's touch region to the 44pt HIG minimum while the
  /// space it occupies stays `visual` — the enlarged shape overflows its own
  /// layout frame rather than pushing the row open.
  ///
  /// Use it only where the neighbours are non-interactive (a label, a spacer):
  /// two of these side by side would overlap and the nearer one would win.
  /// Where a row can afford the height, a plain `.frame(width: 44, height: 44)`
  /// is the simpler choice.
  ///
  /// `alignment` decides which way the extra area overflows. The default
  /// `.center` spreads it evenly, which is right when there is slack on both
  /// sides. Pass `.leading` when the control sits inside or over a wider
  /// interactive row — a centred shape would put a strip of this control to the
  /// LEFT of its glyph and steal taps meant for the row, so the growth is taken
  /// on the trailing side only, where there is nothing but padding and the edge.
  func adeTapTarget(
    visual: CGFloat,
    minimum: CGFloat = 44,
    alignment: Alignment = .center
  ) -> some View {
    frame(width: minimum, height: minimum, alignment: alignment)
      .contentShape(Rectangle())
      .frame(width: visual, height: visual, alignment: alignment)
  }

  func adeGlassCard(cornerRadius: CGFloat = 16, padding: CGFloat = 16) -> some View {
    modifier(ADEGlassCardModifier(cornerRadius: cornerRadius, padding: padding))
  }

  func adeScreenBackground() -> some View {
    background(ADEColor.pageBackground.ignoresSafeArea())
  }

  func adeAtmosphericBackground(_ style: ADEBackdropStyle = .ambient, accent: Color? = nil) -> some View {
    background { ADEAtmosphericBackdrop(style: style, accent: accent) }
  }

  func adeNavigationGlass() -> some View {
    modifier(ADENavigationGlassModifier())
  }

  func adeInsetField(cornerRadius: CGFloat = 12, padding: CGFloat = 12) -> some View {
    modifier(ADEInsetFieldModifier(cornerRadius: cornerRadius, padding: padding))
  }

  func adePromptInputTraits() -> some View {
    textInputAutocapitalization(.sentences)
      .autocorrectionDisabled(false)
  }

  func adeMatchedGeometry(id: String?, in namespace: Namespace.ID?) -> some View {
    modifier(ADEMatchedGeometryModifier(id: id, namespace: namespace))
  }

  func adeMatchedTransitionSource(id: String?, in namespace: Namespace.ID?) -> some View {
    modifier(ADEMatchedTransitionSourceModifier(id: id, namespace: namespace))
  }

  func adeNavigationZoomTransition(id: String?, in namespace: Namespace.ID?) -> some View {
    modifier(ADENavigationZoomTransitionModifier(id: id, namespace: namespace))
  }

  func adeRootTabBarHidden(_ hidden: Bool = true) -> some View {
    preference(key: ADERootTabBarHiddenPreferenceKey.self, value: hidden)
  }
}
