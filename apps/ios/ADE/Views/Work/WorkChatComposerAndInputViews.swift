import SwiftUI
import UIKit
import AVKit

// MARK: - Composer fold

/// The one animation the composer fold rides. A single spring on the collapsed
/// state, applied where the state changes rather than as an `.animation(_:value:)`
/// modifier, so the card's height is the only thing interpolated and nothing
/// animates the change twice.
let workComposerFoldAnimation: Animation = .snappy(duration: 0.26, extraBounce: 0.02)

/// Minimum downward travel that counts as a fold swipe. Short enough to feel
/// like a flick, long enough that it is never a mis-read tap or a text
/// selection drag.
let workComposerFoldSwipeThreshold: CGFloat = 40

/// What a finished drag on the composer card means.
enum WorkComposerFoldGesture: Equatable {
  case collapse
  case expand
  case ignore
}

/// Classifies a drag on the composer card.
///
/// A swipe only counts when it is mostly vertical — a mostly horizontal drag is
/// the attachment tray scrolling or a text selection, and stealing it would
/// make both unusable. Direction is read against the current state so the same
/// gesture never toggles back and forth mid-drag.
func workComposerFoldGesture(
  translation: CGSize,
  collapsed: Bool
) -> WorkComposerFoldGesture {
  let dy = translation.height
  let dx = abs(translation.width)
  guard abs(dy) >= workComposerFoldSwipeThreshold, abs(dy) > dx * 1.5 else { return .ignore }
  if dy > 0 { return collapsed ? .ignore : .collapse }
  return collapsed ? .expand : .ignore
}

/// Height the folded card shows of the field: whole lines, never a sliced one.
///
/// The fold clips the field rather than re-measuring it, so the clip window has
/// to land on a line boundary itself — a window sized from a padded height cuts
/// the next line in half and shows a band of glyph tops under the first line.
func workComposerFoldedFieldHeight(lineHeight: CGFloat, lines: Int = 1) -> CGFloat {
  ceil(lineHeight) * CGFloat(max(1, lines))
}

/// Where the folded field's scroll offset belongs, or `nil` to leave it alone.
///
/// A draft that was typed past the bottom of the field is scrolled when the
/// fold lands, and clipping a scrolled field shows whatever half-line the
/// offset happens to sit on. Folded means "the start of the draft", so the
/// offset goes back to the top and stays there until the card expands again.
func workComposerFoldedContentOffsetY(collapsed: Bool, current: CGFloat) -> CGFloat? {
  guard collapsed, current > 0.5 else { return nil }
  return 0
}

/// The composer's fold state: what the card shows and whether the keyboard is
/// up. Collapsed is a view mode only — nothing is unstaged, and the draft is
/// untouched.
struct WorkComposerFoldState: Equatable {
  var collapsed: Bool
  var focused: Bool

  static let expanded = WorkComposerFoldState(collapsed: false, focused: false)
}

/// Every way the fold can change.
enum WorkComposerFoldIntent: Equatable {
  /// Swipe down on the card: fold to one line and put the keyboard away.
  case collapse
  /// Swipe up on the folded card, or a tap on the compact tray.
  case expand
  /// The field reported focus (the user tapped into it, or a restore pushed
  /// focus there). Typing is always an escape from the folded state.
  case focusChanged(Bool)
}

/// Pure transition for the composer fold.
///
/// `canCompose` is false while a question gates the field; expanding then must
/// not raise a keyboard over a field that rejects every keystroke.
func workComposerFoldTransition(
  _ state: WorkComposerFoldState,
  intent: WorkComposerFoldIntent,
  canCompose: Bool
) -> WorkComposerFoldState {
  switch intent {
  case .collapse:
    return WorkComposerFoldState(collapsed: true, focused: false)
  case .expand:
    return WorkComposerFoldState(collapsed: false, focused: canCompose)
  case .focusChanged(let focused):
    return WorkComposerFoldState(collapsed: focused ? false : state.collapsed, focused: focused)
  }
}

// MARK: - Thread chrome glass

/// The one surface every control floating over the chat thread uses: the
/// header buttons, the title, the composer, the badge chips and the
/// jump-to-latest button. Liquid Glass, so the transcript scrolling underneath
/// stays visible (blurred) through it.
///
/// Reduce Transparency swaps the glass for an opaque fill — a see-through
/// control over moving prose is exactly what that setting asks us not to draw.
struct WorkChatGlassSurface<S: Shape>: ViewModifier {
  let shape: S
  var interactive: Bool = false
  var tint: Color? = nil

  @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

  func body(content: Content) -> some View {
    if reduceTransparency {
      content
        .background(ADEColor.cardBackground, in: shape)
        .overlay(shape.stroke(ADEColor.glassBorder, lineWidth: 0.75))
    } else {
      content
        .glassEffect(glass, in: shape)
    }
  }

  private var glass: Glass {
    var glass = Glass.regular
    if let tint { glass = glass.tint(tint) }
    if interactive { glass = glass.interactive() }
    return glass
  }
}

extension View {
  func workChatGlass<S: Shape>(
    in shape: S,
    interactive: Bool = false,
    tint: Color? = nil
  ) -> some View {
    modifier(WorkChatGlassSurface(shape: shape, interactive: interactive, tint: tint))
  }
}

/// Round glass button used by the thread header (back, actions) and the
/// jump-to-latest control. The glyph is the only content.
struct WorkChatGlassCircleLabel: View {
  let systemName: String
  var size: CGFloat = 44
  var glyphSize: CGFloat = 17
  var tint: Color = ADEColor.textPrimary

  var body: some View {
    Image(systemName: systemName)
      .font(.system(size: glyphSize, weight: .semibold))
      .foregroundStyle(tint)
      .frame(width: size, height: size)
      .contentShape(Circle())
      .workChatGlass(in: Circle(), interactive: true)
  }
}

/// Abbreviate a token count the way the desktop usage row does: 1100 -> "1.1k",
/// 19,246 -> "19.2k", 1_500_000 -> "1.5M". Counts under 1k stay literal.
func workAbbreviateCount(_ count: Int) -> String {
  let n = Double(count)
  if count < 1_000 { return String(count) }
  if count < 1_000_000 {
    return formatWorkAbbreviation(n / 1_000, suffix: "k")
  }
  if count < 1_000_000_000 {
    return formatWorkAbbreviation(n / 1_000_000, suffix: "M")
  }
  return formatWorkAbbreviation(n / 1_000_000_000, suffix: "B")
}

private func formatWorkAbbreviation(_ value: Double, suffix: String) -> String {
  // Drop trailing ".0" so "1.0k" reads as "1k" while keeping "1.1k", "19.2k".
  let rounded = (value * 10).rounded() / 10
  if rounded.truncatingRemainder(dividingBy: 1) == 0 {
    return "\(Int(rounded))\(suffix)"
  }
  return String(format: "%.1f%@", rounded, suffix)
}

func workReasoningChipLabel(_ effort: String?) -> String? {
  guard let effort else { return nil }
  let lower = effort.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  guard !lower.isEmpty else { return nil }
  switch lower {
  case "minimal": return "MIN"
  case "low": return "LOW"
  case "medium": return "MED"
  case "high": return "HI"
  case "xhigh", "extra-high", "extra_high", "extra high": return "XH"
  case "max": return "MAX"
  case "ultra", "ultracode": return "ULTRA"
  case "persistent": return "∞"
  default: return String(lower.prefix(3)).uppercased()
  }
}

func workReasoningEffortDisplayName(_ effort: String) -> String {
  switch effort.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
  case "minimal": return "Minimal"
  case "low": return "Light"
  case "medium": return "Medium"
  case "high": return "High"
  case "xhigh", "extra-high", "extra_high", "extra high": return "Extra High"
  case "max": return "Max"
  case "ultra": return "Ultra"
  case "ultracode": return "Ultracode"
  case "persistent": return "∞ Persistent"
  default: return effort.capitalized
  }
}

func workChatComposerSupportsFastMode(_ summary: AgentChatSessionSummary) -> Bool {
  workComposerFastModeSupported(
    modelId: summary.modelId ?? summary.model,
    provider: summary.provider,
    effectiveFastMode: summary.effectiveFastMode,
    fallbackRefs: [summary.modelId, summary.model]
  )
}

/// Whether a model (by raw id + provider family) can use the "fast" service
/// tier. Shared by the in-session and new-chat composers so launch payloads
/// agree with the model picker.
func workComposerSupportsFastMode(modelId: String, provider: String) -> Bool {
  workComposerFastModeSupported(
    modelId: modelId,
    provider: provider,
    effectiveFastMode: false,
    fallbackRefs: [modelId]
  )
}

private func workComposerFastModeSupported(
  modelId: String,
  provider: String,
  effectiveFastMode: Bool,
  fallbackRefs: [String?]
) -> Bool {
  if effectiveFastMode { return true }
  return WorkComposerFastModeCapabilityCache.shared.supportsFastMode(
    modelId: modelId,
    provider: provider,
    fallbackRefs: fallbackRefs
  )
}

private final class WorkComposerFastModeCapabilityCache {
  static let shared = WorkComposerFastModeCapabilityCache()

  private let lock = NSLock()
  private var cachedValues: [String: Bool] = [:]

  func supportsFastMode(modelId: String, provider: String, fallbackRefs: [String?]) -> Bool {
    let trimmedModelId = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
    let refsKey = fallbackRefs
      .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
      .filter { !$0.isEmpty }
      .joined(separator: ",")
    let key = "\(providerFamilyKey(provider))|\(trimmedModelId.lowercased())|\(refsKey)"

    lock.lock()
    if let cached = cachedValues[key] {
      lock.unlock()
      return cached
    }
    lock.unlock()

    let supported = workComposerModelOption(modelId: trimmedModelId, provider: provider)?
      .supportsServiceTier("fast") == true
      || workModelRefsLookFastCapable(fallbackRefs)

    lock.lock()
    cachedValues[key] = supported
    lock.unlock()
    return supported
  }
}

/// Resolve the catalog `WorkModelOption` for a raw model id, preferring the
/// model's own provider-family group before falling back to a global search.
func workComposerModelOption(modelId: String, provider: String) -> WorkModelOption? {
  let currentModelId = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !currentModelId.isEmpty else { return nil }
  let family = providerFamilyKey(provider)
  let groups = workModelCatalogGroups(currentModelId: currentModelId, currentProvider: provider)
  let familyGroups = groups.filter { $0.key == family }
  let searchGroups = familyGroups.isEmpty ? groups : familyGroups

  for group in searchGroups {
    for provider in group.providers {
      if let match = provider.models.first(where: { workModelIdsEquivalent($0.id, currentModelId) }) {
        return match
      }
    }
  }
  return nil
}

/// Hardcoded fallback for hosts that don't advertise service tiers yet: a small
/// allow-list of fast-capable model refs plus any "-fast" suffixed id.
private func workModelRefsLookFastCapable(_ rawRefs: [String?]) -> Bool {
  let refs = rawRefs
    .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
    .filter { !$0.isEmpty }
  let fastRefs: Set<String> = [
    "gpt-6.3-astra", "openai/gpt-6.3-astra",
    "gpt-6.2-astra", "openai/gpt-6.2-astra",
    "gpt-6.2-sol", "openai/gpt-6.2-sol",
    "astra", "gpt-6-astra", "openai/gpt-6-astra",
    "sol", "gpt-6-sol", "openai/gpt-6-sol",
    "luna", "gpt-6-luna", "openai/gpt-6-luna",
    "gpt-5.6-sol", "openai/gpt-5.6-sol",
    "terra", "gpt-5.6-terra", "openai/gpt-5.6-terra",
    "gpt-5.6-luna", "openai/gpt-5.6-luna",
    "gpt-5.5", "gpt-5.5-codex", "openai/gpt-5.5", "openai/gpt-5.5-codex",
    "gpt-5.4", "gpt-5.4-codex", "openai/gpt-5.4", "openai/gpt-5.4-codex",
    "opencode/openai/gpt-5.4",
    "opus-5.5", "opus-5-5", "claude-opus-5-5", "anthropic/claude-opus-5-5",
    "anthropic/claude-opus-5-5-api", "opencode/anthropic/claude-opus-5-5",
    "claude-fable-5-2", "anthropic/claude-fable-5-2", "opencode/anthropic/claude-fable-5-2",
    "fable", "fable-5.1", "fable-5-1", "claude-fable-5-1", "anthropic/claude-fable-5-1",
    "opencode/anthropic/claude-fable-5-1",
    "claude-fable-5", "anthropic/claude-fable-5", "opencode/anthropic/claude-fable-5",
    "opus-5", "opus-5.0", "opus-5-0", "claude-opus-5",
    "anthropic/claude-opus-5", "anthropic/claude-opus-5-api", "opencode/anthropic/claude-opus-5",
    "opus-4-7", "claude-opus-4-7", "anthropic/claude-opus-4-7",
    "anthropic/claude-opus-4-7-api", "opencode/anthropic/claude-opus-4-7",
    "opus-1m", "opus[1m]", "claude-opus-4-7-1m", "anthropic/claude-opus-4-7-1m",
    "opus-4.8", "opus-4-8", "claude-opus-4-8", "anthropic/claude-opus-4-8",
    "anthropic/claude-opus-4-8-api",
    "opencode/anthropic/claude-opus-4-8",
  ]
  return refs.contains { fastRefs.contains($0) || $0.hasSuffix("-fast") }
}

struct WorkComposerInputBanner: View {
  let title: String
  let message: String
  let icon: String
  let tint: Color

  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: icon)
        .font(.system(size: 15, weight: .semibold))
        .foregroundStyle(tint)
        .frame(width: 24, height: 24)
        .background(tint.opacity(0.12), in: Circle())

      VStack(alignment: .leading, spacing: 3) {
        Text(title)
          .font(.caption.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Text(message)
          .font(.caption2)
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(2)
      }

      Spacer(minLength: 0)
    }
    .padding(10)
    .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .stroke(tint.opacity(0.18), lineWidth: 0.8)
    )
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(title). \(message)")
  }
}

/// The composer's access/model controls, shared verbatim by the
/// in-session composer (`WorkComposerChipStrip`) and the new-chat composer
/// (`WorkNewChatComposerBar`) so the two surfaces stay visually and
/// behaviorally identical: a permission/access control (a single tone-dot
/// dropdown at every width, so iPad and landscape match the phone) and a model
/// pill.
struct WorkComposerControlsRow: View {
  let provider: String
  let modelDisplayName: String
  /// The upstream maker's key for the model mark. Nil falls back to `provider`,
  /// which is the right answer for every direct (non-gateway) harness.
  var modelBrandKey: String? = nil
  /// When the composer runs on a saved Custom harness, its own mark and accent
  /// replace the provider mark — the desktop composer shows the preset, not
  /// the harness, for the same selection. One optional value so "a preset is
  /// selected" cannot disagree with "the preset has a mark".
  var preset: SyncMachineInventoryPreset? = nil
  let reasoningEffort: String
  let currentMode: String
  let modeOptions: [WorkRuntimeModeOption]
  let modeLabel: String
  let fastModeEnabled: Bool
  /// False when the account forbids Fast. The bolt then draws muted with a
  /// slash, instead of the amber "on" glyph; the picker hides the toggle.
  var fastModeAllowed: Bool = true
  let onOpenModelPicker: (() -> Void)?
  let onSelectMode: ((String) -> Void)?
  /// False when the access mode is not known yet (a chat on another machine
  /// before its summary arrives): no dot beats a wrong one.
  var showsAccessControl: Bool = true
  /// A new chat's Chat / CLI / Shell / Import menu, after the model.
  var startMode: WorkStartModeMenu? = nil

  /// The model pill's small marks (effort, Fast, the chevron) grow with its
  /// name, up to the composer's cap.
  @ScaledMetric(relativeTo: .caption) private var markSize: CGFloat = 10
  @ScaledMetric(relativeTo: .caption) private var chevronSize: CGFloat = 9
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  var body: some View {
    if let startMode {
      // Beside Send on a narrow phone the mode's word goes first, then the
      // effort; the model's name is cut last.
      ViewThatFits(in: .horizontal) {
        controls(startMode: startMode)
        controls(startMode: startMode.iconOnly)
        controls(startMode: startMode.iconOnly, tight: true)
      }
    } else {
      controls(startMode: nil)
    }
  }

  private func controls(startMode: WorkStartModeMenu?, tight: Bool = false) -> some View {
    HStack(spacing: tight ? 4 : 8) {
      if showsAccessControl {
        accessControl
      }
      modelPill(tight: tight)
      startMode
    }
  }

  @ViewBuilder
  private var accessControl: some View {
    let tint = workRuntimeModeTint(provider: provider, mode: currentMode)

    if modeOptions.isEmpty || onSelectMode == nil {
      // Nothing to pick from (a side chat, a chat whose summary has not
      // arrived, an account that cannot write the setting). The dot alone
      // would leave the mode readable only by its color, so this state keeps
      // the name beside it.
      accessLabelPill(tint: tint, label: modeLabel)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Access mode: \(modeLabel)")
    } else {
      ADEMenu {
        Picker("Access mode", selection: Binding(
          get: { currentMode },
          set: { onSelectMode?($0) }
        )) {
          ForEach(modeOptions) { option in
            Text(option.title).tag(option.id)
          }
        }
      } label: {
        accessDotButton(tint: tint)
      }
      .accessibilityLabel("Access mode: \(modeLabel). Tap to change.")
    }
  }

  /// Read-only access state: the tier dot plus its name in the same capsule
  /// the dot button uses, so a sighted user who cannot tell the colors apart
  /// can still read the mode.
  private func accessLabelPill(tint: Color, label: String) -> some View {
    HStack(spacing: 6) {
      Circle()
        .fill(tint)
        .frame(width: 6, height: 6)
      Text(label)
        .font(.caption.weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 5)
    .background(ADEColor.surfaceBackground.opacity(0.38), in: Capsule(style: .continuous))
    .overlay(
      Capsule(style: .continuous)
        .stroke(ADEColor.border.opacity(0.24), lineWidth: 0.5)
    )
  }

  /// Compact ~1.5rem square showing just the tone dot, mirroring the desktop
  /// collapsed permission control. The dot's color encodes the safety tier via
  /// `workRuntimeModeTint`.
  private func accessDotButton(tint: Color) -> some View {
    Circle()
      .fill(tint)
      .frame(width: 8, height: 8)
      .frame(width: 28, height: 28)
      .background(ADEColor.surfaceBackground.opacity(0.38), in: Capsule(style: .continuous))
      .overlay(
        Capsule(style: .continuous)
          .stroke(ADEColor.border.opacity(0.24), lineWidth: 0.5)
      )
      .contentShape(Rectangle())
  }

  private func modelPill(tight: Bool) -> some View {
    let reasoning = reasoningEffort.trimmingCharacters(in: .whitespacesAndNewlines)
    // The largest text sizes: the name wraps instead of being cut, and the
    // capsule becomes a rounded box around its lines.
    let large = dynamicTypeSize.isAccessibilitySize
    let shape = RoundedRectangle(cornerRadius: large ? 12 : 999, style: .continuous)
    return Button {
      onOpenModelPicker?()
    } label: {
      Group {
        if startMode != nil || large {
          modelPillContent(tight: tight, large: large)
        } else {
          // Beside Stop, Send and the context ring a name can be left with room
          // for a letter: it goes whole then, and after it the effort.
          ViewThatFits(in: .horizontal) {
            modelPillContent()
            modelPillContent(nameRoom: 44)
            modelPillContent(showsName: false)
            modelPillContent(tight: true, showsName: false)
          }
        }
      }
      .padding(.horizontal, 8)
      .padding(.vertical, 5)
      .background(Color.clear, in: shape)
      .overlay(shape.stroke(ADEColor.border.opacity(0.22), lineWidth: 0.5))
    }
    .buttonStyle(.plain)
    .disabled(onOpenModelPicker == nil)
    .accessibilityLabel("Model: \(modelDisplayName)\(reasoning.isEmpty ? "" : ", reasoning \(reasoning)"). Tap to switch.")
  }

  /// `nameRoom`: the least of the name worth showing, for `ViewThatFits`.
  private func modelPillContent(
    tight: Bool = false,
    large: Bool = false,
    showsName: Bool = true,
    nameRoom: CGFloat? = nil
  ) -> some View {
    let reasoningLabel = tight ? nil : workReasoningChipLabel(reasoningEffort)
    return HStack(spacing: 6) {
      if let preset {
        WorkHarnessPresetMark(logo: preset.logo, accentColor: preset.accentColor, size: 16)
      } else {
        WorkProviderLogo(
          provider: modelBrandKey ?? provider,
          fallbackSymbol: providerIcon(modelBrandKey ?? provider),
          tint: providerTint(modelBrandKey ?? provider),
          size: 16
        )
      }
      if showsName {
        Text(modelDisplayName)
          .font(.caption.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(large ? 3 : 1)
          .minimumScaleFactor(tight ? 0.85 : 1)
          .truncationMode(.tail)
          .fixedSize(horizontal: false, vertical: large)
          .frame(idealWidth: nameRoom)
      }
      if let reasoningLabel {
        if showsName {
          Text("·")
            .font(.caption2)
            .foregroundStyle(ADEColor.textMuted.opacity(0.5))
        }
        // Short ("HI"): the model name gives way first.
        Text(reasoningLabel)
          .font(.system(size: markSize, weight: .medium))
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
          .fixedSize()
      }
      if fastModeEnabled {
        Image(systemName: "bolt.fill")
          .font(.system(size: markSize, weight: .bold))
          .foregroundStyle(ADEColor.warning)
      } else if !fastModeAllowed {
        // Locked for this account: a muted, slashed bolt. No text, no banner.
        Image(systemName: "bolt.slash.fill")
          .font(.system(size: markSize, weight: .semibold))
          .foregroundStyle(ADEColor.textMuted.opacity(0.45))
      }
      Image(systemName: "chevron.down")
        .font(.system(size: chevronSize, weight: .bold))
        .foregroundStyle(ADEColor.textMuted)
    }
  }
}

/// The composer's held-settings chip. Mirrors desktop
/// (apps/desktop/src/shared/chatTurnStatus.ts): an effort the running work has
/// not taken yet reads "High → Medium" (desktop's
/// `reasoningEffortChangeShortLabel`); other held settings are named as in
/// `pendingSettingsAfterBackgroundShortLabel`. Effort is left out of that list
/// when the host sends `reasoningEffortChange`; a host that predates it only
/// lists effort there. Nil when nothing waits.
func workPendingSettingsChip(
  effortChange: AgentChatReasoningEffortChange?,
  heldSettings: [String]?
) -> WorkPendingSettingsChipModel? {
  let effort = effortChange.map { change -> (label: String, spoken: String) in
    let current = workEffortChangeName(change.current)
    let next = workEffortChangeName(change.next)
    let when = change.appliesAfter == "background" ? "after background work finishes" : "on the next turn"
    return ("\(current) → \(next)", "Effort \(current) now. \(next) starts \(when).")
  }
  let held = workPendingSettingsAfterBackgroundShortLabel(
    effortChange == nil ? heldSettings : heldSettings?.filter { $0 != "reasoningEffort" }
  ).map { ($0, "\($0). Applies after background work finishes.") }
  let parts = [effort, held].compactMap { $0 }
  guard !parts.isEmpty else { return nil }
  return WorkPendingSettingsChipModel(
    label: parts.map(\.0).joined(separator: " · "),
    spoken: parts.map(\.1).joined(separator: " ")
  )
}

/// What the held-settings chip shows, and what VoiceOver reads for it.
struct WorkPendingSettingsChipModel: Equatable {
  let label: String
  let spoken: String
}

private func workEffortChangeName(_ effort: String?) -> String {
  guard let effort, !effort.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return "Default" }
  return workReasoningEffortDisplayName(effort)
}

/// Mirrors desktop `pendingSettingsAfterBackgroundShortLabel`
/// (apps/desktop/src/shared/chatTurnStatus.ts): one held setting is named,
/// several read "Settings pending". Nil when nothing waits.
func workPendingSettingsAfterBackgroundShortLabel(_ settings: [String]?) -> String? {
  guard let settings, !settings.isEmpty else { return nil }
  guard settings.count == 1 else { return "Settings pending" }
  switch settings[0] {
  case "reasoningEffort": return "Effort pending"
  case "fastMode": return "Fast mode pending"
  default: return "Setting pending"
  }
}

/// A setting change the host holds until the chat's background work ends
/// (desktop's "Effort pending" composer chip). Read-only status in the pill row
/// above the prompt box, in the Compact first pill's style, so the narrow
/// control strip never scrolls it out of view. Its × hides it, as the desktop's.
struct WorkPendingSettingsChip: View {
  let model: WorkPendingSettingsChipModel
  let onHide: () -> Void

  var body: some View {
    HStack(spacing: 2) {
      HStack(spacing: 6) {
        Image(systemName: "clock")
          .font(.system(size: 10, weight: .bold))
        Text(model.label)
          .font(.caption2.weight(.semibold))
          .lineLimit(1)
      }
      .accessibilityElement(children: .combine)
      .accessibilityLabel(model.spoken)
      Button(action: onHide) {
        Image(systemName: "xmark")
          .font(.system(size: 9, weight: .bold))
          .foregroundStyle(ADEColor.textMuted)
          .frame(width: 24, height: 24)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Hide")
    }
    .foregroundStyle(ADEColor.textSecondary)
    .padding(.leading, 10)
    .padding(.trailing, 4)
    .frame(minHeight: workChatComposerChipRowHeight)
    .workChatGlass(in: Capsule(style: .continuous))
    .overlay(
      Capsule(style: .continuous)
        .stroke(ADEColor.textSecondary.opacity(0.22), lineWidth: 0.75)
    )
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("Work.Chat.Composer.PendingSettingsChip")
  }
}

/// The held-settings chips hidden on this device, one label per chat (the
/// desktop's `chipHideKey`): another change shows, and so does the same one
/// after this one applied (`forget`).
enum WorkHiddenPendingSettings {
  private static let key = "ade.chat.hiddenPendingSettings.v1"

  private static var hidden: [String: String] {
    UserDefaults.standard.dictionary(forKey: key) as? [String: String] ?? [:]
  }

  static func isHidden(_ model: WorkPendingSettingsChipModel, sessionId: String) -> Bool {
    hidden[sessionId] == model.label
  }

  static func hide(_ model: WorkPendingSettingsChipModel, sessionId: String) {
    var next = hidden
    next[sessionId] = model.label
    UserDefaults.standard.set(next, forKey: key)
  }

  static func forget(sessionId: String) {
    var next = hidden
    guard next.removeValue(forKey: sessionId) != nil else { return }
    UserDefaults.standard.set(next, forKey: key)
  }
}

/// "A newer version is out: Fable 5.2." above the prompt box (ADE-300), the
/// twin of the desktop's `ModelUpgradeStrip`: the provider sign-in strip's
/// shape (`providerSignInSlot.css`), a tab on the box in the newer model's
/// tint, with Switch and ×. Only a suggestion: ADE never changes the model
/// itself. With Fast on and no Fast on the newer model (Opus 5.5 to 5.6), the
/// sentence ends "without Fast", since switching turns it off. In an open chat
/// it is a pill in the pill row (`inRow`): it comes after the machine's model
/// list and leaves for each turn, and there neither moves the thread.
struct WorkModelUpgradeStrip: View {
  let upgrade: WorkModelUpgrade
  var isBusy = false
  /// The composer has Fast on now.
  var fastOn = false
  /// The chat's provider, for the Fast lookups.
  var provider = ""
  var inRow = false
  let onSwitch: () -> Void
  let onDismiss: () -> Void

  /// The strip's height, as the desktop's sign-in strip.
  static let height: CGFloat = 34

  private var tint: Color { providerTint(upgrade.brand) }

  private var losesFast: Bool {
    fastOn
      && workComposerSupportsFastMode(modelId: upgrade.fromModelId, provider: provider)
      && !workComposerSupportsFastMode(modelId: upgrade.toModelId, provider: provider)
  }

  var body: some View {
    HStack(spacing: 8) {
      WorkProviderBareLogo(
        provider: upgrade.brand,
        fallbackSymbol: providerIcon(upgrade.brand),
        tint: tint,
        size: 14
      )
      .accessibilityHidden(true)
      // Narrow: "Fable 5.2 is out".
      ViewThatFits(in: .horizontal) {
        if !inRow {
          HStack(spacing: 0) {
            Text("A newer version is out: ").foregroundStyle(ADEColor.textSecondary)
            Text(upgrade.toName).fontWeight(.semibold).foregroundStyle(ADEColor.textPrimary)
            Text(losesFast ? ", without Fast." : ".").foregroundStyle(ADEColor.textSecondary)
          }
        }
        Text("\(upgrade.toName) is out\(losesFast ? ", without Fast" : "")")
          .foregroundStyle(ADEColor.textSecondary)
          .truncationMode(.tail)
      }
      .font(.caption)
      .lineLimit(1)
      .frame(maxWidth: inRow ? nil : .infinity, alignment: .leading)
      .accessibilityElement(children: .combine)
      Button(action: onSwitch) {
        Text("Switch")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .padding(.horizontal, 10)
          .frame(height: 24)
          .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(isBusy)
      .opacity(isBusy ? 0.6 : 1)
      .accessibilityLabel("Switch to \(upgrade.toName)")
      .accessibilityIdentifier("Work.Composer.ModelUpgrade.Switch")
      Button(action: onDismiss) {
        Image(systemName: "xmark")
          .font(.system(size: 10, weight: .bold))
          .foregroundStyle(ADEColor.textMuted)
          .frame(width: 24, height: 24)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Keep \(upgrade.fromName)")
      .accessibilityIdentifier("Work.Composer.ModelUpgrade.Dismiss")
    }
    .padding(.leading, 10)
    .padding(.trailing, 4)
    .frame(height: inRow ? workChatComposerChipRowHeight : Self.height)
    .modifier(WorkComposerUpgradeSurface(tint: tint, inRow: inRow))
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("Work.Composer.ModelUpgrade")
  }
}

private struct WorkComposerUpgradeSurface: ViewModifier {
  let tint: Color
  let inRow: Bool

  func body(content: Content) -> some View {
    if inRow {
      content
        .background(tint.opacity(0.07), in: Capsule(style: .continuous))
        .workChatGlass(in: Capsule(style: .continuous))
        .overlay(Capsule(style: .continuous).stroke(tint.opacity(0.24), lineWidth: 0.75))
    } else {
      content.modifier(WorkComposerTabSurface(tint: tint))
    }
  }
}

/// A strip above the prompt box drawn as a tab on it (the desktop's
/// `[data-composer-above-slot] .ade-psi-strip`): inset from the box's sides,
/// rounded at the top, open at the bottom where it meets the box, the
/// composer's glass with the tint mixed in and a tinted edge.
struct WorkComposerTabSurface: ViewModifier {
  let tint: Color

  private var shape: UnevenRoundedRectangle {
    UnevenRoundedRectangle(topLeadingRadius: 12, topTrailingRadius: 12, style: .continuous)
  }

  func body(content: Content) -> some View {
    content
      .background(tint.opacity(0.07), in: shape)
      .workChatGlass(in: shape)
      .overlay(WorkComposerTabEdge().stroke(tint.opacity(0.24), lineWidth: 0.75))
  }
}

/// The tab's edge: both sides and the rounded top, none along the bottom.
struct WorkComposerTabEdge: Shape {
  var radius: CGFloat = 12

  func path(in rect: CGRect) -> Path {
    var path = Path()
    let r = min(radius, rect.height, rect.width / 2)
    path.move(to: CGPoint(x: rect.minX, y: rect.maxY))
    path.addLine(to: CGPoint(x: rect.minX, y: rect.minY + r))
    path.addArc(center: CGPoint(x: rect.minX + r, y: rect.minY + r), radius: r, startAngle: .degrees(180), endAngle: .degrees(270), clockwise: false)
    path.addLine(to: CGPoint(x: rect.maxX - r, y: rect.minY))
    path.addArc(center: CGPoint(x: rect.maxX - r, y: rect.minY + r), radius: r, startAngle: .degrees(270), endAngle: .degrees(0), clockwise: false)
    path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
    return path
  }
}

/// Offers its one view `room` less than there is.
private struct WorkLeavesRoom: Layout {
  let room: CGFloat

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    subviews.first?.sizeThatFits(less(proposal)) ?? .zero
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    subviews.first?.place(at: bounds.origin, proposal: less(proposal))
  }

  private func less(_ proposal: ProposedViewSize) -> ProposedViewSize {
    ProposedViewSize(width: proposal.width.map { max(0, $0 - room) }, height: proposal.height)
  }
}

/// Compact horizontal strip matching the desktop composer toolbar: small
/// single-line pills for access, model, pending status chips,
/// and nothing else. Reasoning is summarized in the model chip and changed
/// through the full model picker.
struct WorkComposerChipStrip: View {
  let chatSummary: WorkChatSummaryRenderContext
  let settingsMutationInFlight: Bool
  let codexFastModeOverride: Bool?
  let onOpenModelPicker: (() -> Void)?
  let onSelectRuntimeMode: ((String) -> Void)?
  /// Left free for the control after it, which gives way first.
  var roomAfter: CGFloat = 0

  var body: some View {
    // Its own width when it fits, so the controls after it (the computer
    // tag) get the free room on a wide composer. When narrow (or at a large
    // text size) the model name ends in "…" or goes, and what that frees is
    // for the controls after it too.
    WorkLeavesRoom(room: roomAfter) {
      ViewThatFits(in: .horizontal) {
        chips.fixedSize(horizontal: true, vertical: false)
        chips
      }
    }
    .disabled(settingsMutationInFlight)
    .opacity(settingsMutationInFlight ? 0.72 : 1)
  }

  private var chips: some View {
    HStack(spacing: 8) {
      if chatSummary.isAvailable {
        let currentMode = chatSummary.runtimeMode
        WorkComposerControlsRow(
          provider: chatSummary.provider,
          modelDisplayName: chatSummary.modelLabel,
          modelBrandKey: WorkModelMentionDirectory.shared.entry(for: chatSummary.model)?.brandKey,
          reasoningEffort: chatSummary.reasoningEffort,
          currentMode: currentMode,
          modeOptions: workRuntimeModeOptions(provider: chatSummary.provider),
          modeLabel: workRuntimeModeLabel(provider: chatSummary.provider, mode: currentMode),
          fastModeEnabled: codexFastModeOverride ?? chatSummary.effectiveFastMode,
          fastModeAllowed: chatSummary.fastModeAllowed,
          onOpenModelPicker: onOpenModelPicker,
          onSelectMode: onSelectRuntimeMode,
          showsAccessControl: chatSummary.accessModeKnown && !chatSummary.isSideChat
        )
      }
    }
    .padding(.horizontal, 2)
  }
}

/// The strip only ever renders messages the user explicitly queued — an
/// atomically dispatched send never produces a staged row — so it no longer
/// hides behind an accordion. Each queued message is one glass row with a
/// "Sends next" / "Queued" tag and its actions.
struct WorkQueuedSteerStrip: View {
  let steers: [WorkPendingSteerModel]
  @Binding var drafts: [String: String]
  let busy: Bool
  let isLive: Bool
  /// The provider's active-turn delivery table, so the detail sheet can name
  /// every option — including the ones this provider cannot do.
  let capability: WorkActiveSendCapability
  /// Drives the queued card's live indicator: a message waiting behind a
  /// running turn breathes, one waiting on an idle session sits still.
  let turnActive: Bool
  let onCancel: @MainActor (String) async -> Void
  let onSaveEdit: @MainActor (String, String) async -> Void
  let onDispatchInline: (@MainActor (String) async -> Void)?
  let onDispatchInterrupt: (@MainActor (String) async -> Void)?
  /// Moves a staged message to a position; nil when the queue cannot be
  /// reordered. Offered as a long-press menu and as VoiceOver actions.
  var onMove: (@MainActor (String, Int) async -> Void)? = nil

  /// Non-nil for a saved CLI. Claimed messages are already on their way.
  var cloudSendingIDs: Set<String>? = nil

  // Cancel haptic token: bumped each time a row's cancel lands so the
  // whole strip can drive a single sensoryFeedback modifier.
  @State private var cancelHapticToken: Int = 0

  var body: some View {
    let next = steers.first { cloudSendingIDs?.contains($0.id) != true }?.id
    // No frame or header around the rows: each queued message is its own glass
    // row, the same quiet list desktop draws above its composer.
    VStack(alignment: .leading, spacing: 4) {
      ForEach(Array(steers.enumerated()), id: \.element.id) { index, steer in
        queuedRow(steer, statusLabel: steer.id == next ? "Sends next" : "Queued")
          .modifier(WorkQueuedSteerReorderModifier(
            index: index,
            count: steers.count,
            // Hidden while the host is offline or another row action runs,
            // like the row's own buttons.
            move: isLive && !busy ? onMove.map { move in { toIndex in await move(steer.id, toIndex) } } : nil
          ))
      }
      // The one reason the tags cannot give, as on desktop: why a message waits.
      if let queueLimitNote {
        Text(queueLimitNote)
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
          .padding(.horizontal, 4)
      }
    }
    .accessibilityLabel(steers.count == 1 ? "1 queued message" : "\(steers.count) queued messages")
    .accessibilityIdentifier("Work.Chat.StagedStrip")
    .sensoryFeedback(.impact(weight: .light), trigger: cancelHapticToken)
    .accessibilityElement(children: .contain)
  }

  private var queueLimitNote: String? {
    guard cloudSendingIDs == nil else { return nil }
    if capability.modes.allSatisfy({ $0 == .queue }) {
      return "\(capability.agentLabel) cannot take a message mid-turn, so \(steers.count == 1 ? "it sends" : "they send") when the turn ends."
    }
    guard onDispatchInline != nil else { return nil }
    return steers.lazy.compactMap { steer in
      capability.inlineAttachmentBlockReason(attachmentTypes: (steer.attachments ?? []).map(\.type))
    }.first
  }

  private func queuedRow(_ steer: WorkPendingSteerModel, statusLabel: String) -> some View {
        WorkQueuedSteerRow(
          steer: steer,
          statusLabel: cloudSendingIDs?.contains(steer.id) == true ? "Sending…" : statusLabel,
          capability: capability,
          draft: Binding(
            get: { drafts[steer.id] ?? steer.typedText },
            set: { drafts[steer.id] = $0 }
          ),
          isEditing: drafts[steer.id] != nil,
          busy: busy,
          isLive: isLive,
          turnActive: turnActive,
          onBeginEdit: { drafts[steer.id] = steer.typedText },
          onCancelEdit: { drafts.removeValue(forKey: steer.id) },
          onCancel: {
            cancelHapticToken &+= 1
            await onCancel(steer.id)
          },
          onSave: { text in await onSaveEdit(steer.id, text) },
          // A row the live turn cannot take (Cursor with attachments) is not
          // offered "Send now": pressing it could only re-queue the message.
          onDispatchInline: capability.inlineAttachmentBlockReason(
            attachmentTypes: (steer.attachments ?? []).map(\.type)
          ) != nil ? nil : onDispatchInline.map { dispatch in
            { await dispatch(steer.id) }
          },
          onDispatchInterrupt: onDispatchInterrupt.map { dispatch in
            { await dispatch(steer.id) }
          },
          cloudSending: cloudSendingIDs?.contains(steer.id)
        )
  }

}

/// Reorder for one staged row: a long-press menu (Send first / Move up / Move
/// down / Send last) and the same moves as VoiceOver actions. Desktop drags a
/// handle; on a phone the row's tap already opens its detail sheet, so the
/// moves live behind a long press instead of a second gesture on the card.
private struct WorkQueuedSteerReorderModifier: ViewModifier {
  let index: Int
  let count: Int
  let move: (@MainActor (Int) async -> Void)?

  func body(content: Content) -> some View {
    if let move, count > 1 {
      content
        .adeContextMenu {
          if index > 0 {
            Button { Task { await move(0) } } label: { Label("Send first", systemImage: "arrow.up.to.line") }
            Button { Task { await move(index - 1) } } label: { Label("Move up", systemImage: "arrow.up") }
          }
          if index < count - 1 {
            Button { Task { await move(index + 1) } } label: { Label("Move down", systemImage: "arrow.down") }
            Button { Task { await move(count - 1) } } label: { Label("Send last", systemImage: "arrow.down.to.line") }
          }
        }
        .accessibilityAction(named: "Move up") {
          guard index > 0 else { return }
          Task { await move(index - 1) }
        }
        .accessibilityAction(named: "Move down") {
          guard index < count - 1 else { return }
          Task { await move(index + 1) }
        }
    } else {
      content
    }
  }
}

/// Clock glyph that breathes while a turn is running, so a queued message reads
/// as waiting rather than stuck. Still under Reduce Motion, where the glyph is
/// simply drawn at full strength.
private struct WorkQueuedSteerWaitingGlyph: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  let waiting: Bool

  @State private var pulsing = false

  var body: some View {
    Image(systemName: "clock")
      .font(.system(size: 13, weight: .semibold))
      .foregroundStyle(ADEColor.accent)
      .opacity(animates && pulsing ? 0.4 : 1)
      .animation(ADEMotion.pulse(reduceMotion: reduceMotion), value: pulsing)
      .onAppear { pulsing = animates }
      .onChange(of: animates) { _, isAnimating in pulsing = isAnimating }
      .accessibilityHidden(true)
  }

  private var animates: Bool { waiting && !reduceMotion }
}

struct WorkQueuedSteerRow: View {
  let steer: WorkPendingSteerModel
  /// Where the message stands in the queue ("Sends next", "Queued").
  let statusLabel: String
  let capability: WorkActiveSendCapability
  @Binding var draft: String
  let isEditing: Bool
  let busy: Bool
  let isLive: Bool
  let turnActive: Bool
  let onBeginEdit: () -> Void
  let onCancelEdit: () -> Void
  let onCancel: @MainActor () async -> Void
  let onSave: @MainActor (String) async -> Void
  let onDispatchInline: (@MainActor () async -> Void)?
  let onDispatchInterrupt: (@MainActor () async -> Void)?

  var cloudSending: Bool? = nil

  @StateObject private var dictationCoordinator = DictationInsertionCoordinator()
  @EnvironmentObject private var dictationController: DictationController
  private var isDictating: Bool {
    dictationController.activeTargetId == dictationTargetId && dictationController.isPresentingRecording
  }
  @State private var showingDetail = false
  private var dictationTargetId: String {
    "work-steer:\(steer.id)"
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if isEditing && cloudSending != true {
        TextField("Queued message", text: $draft, axis: .vertical)
          .lineLimit(1...5)
          .adePromptInputTraits()
          .adeInsetField(cornerRadius: 12, padding: 10)
          .disabled(busy || !isLive)

        HStack(spacing: 8) {
          if !isDictating {
            DictationRawUndoChip(coordinator: dictationCoordinator, draft: $draft)
          }

          DictationMicButton(
            draft: $draft,
            coordinator: dictationCoordinator,
            targetId: dictationTargetId
          )
          .frame(maxWidth: isDictating ? .infinity : nil)

          if !isDictating {
            Spacer(minLength: 0)
            Button("Cancel edit", action: onCancelEdit)
              .buttonStyle(.glass)
              .tint(ADEColor.textSecondary)
              .controlSize(.small)
              .disabled(busy)

            Button("Save") {
              let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
              guard !trimmed.isEmpty else { return }
              Task { await onSave(trimmed) }
            }
            .buttonStyle(.glassProminent)
            .tint(ADEColor.accent)
            .controlSize(.small)
            .disabled(busy || !isLive || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          }
        }
      } else {
        // One compact card, no accordion: waiting glyph, a single truncated line
        // of the message with its disposition beneath it, and the four actions
        // as icon-only buttons. Icon-only is the fix for mid-word label wrapping
        // ("Inter-rupt") that the old titleAndIcon chips hit in this
        // non-scrolling HStack; the tap targets stay 44pt tall regardless.
        HStack(spacing: 8) {
          // The summary is the tap target for the detail sheet — the icon
          // buttons keep their own. A truncated line and four unlabelled
          // glyphs are not enough to read a staged message or its options.
          Button {
            showingDetail = true
          } label: {
            HStack(spacing: 8) {
              WorkQueuedSteerWaitingGlyph(waiting: turnActive)

              Text(steer.displayText)
                .font(.system(size: 13.5))
                .foregroundStyle(ADEColor.textPrimary)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)

              Text(statusLabel)
                .font(.caption2.weight(.medium))
                .foregroundStyle(ADEColor.textMuted)
                .lineLimit(1)
                .fixedSize()
                .padding(.horizontal, 7)
                .padding(.vertical, 2)
                .background(ADEColor.textPrimary.opacity(0.06), in: Capsule(style: .continuous))
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Queued message, \(statusLabel): \(steer.displayText). \(dispositionText)")
          .accessibilityHint("Opens the full message and its send options")
          .accessibilityIdentifier("Work.Chat.StagedStrip.Open")

          HStack(spacing: 0) {
            if let onDispatchInline {
              steerActionButton(
                systemImage: "paperplane.fill",
                tint: ADEColor.accent,
                label: "Send now",
                hint: "Fold this message into the active turn",
                identifier: "Work.Chat.StagedStrip.SendNow"
              ) {
                await onDispatchInline()
              }
            }

            if let onDispatchInterrupt {
              steerActionButton(
                systemImage: "bolt.fill",
                tint: ADEColor.warning,
                label: "Interrupt",
                hint: "Stop the current turn and run this instead",
                identifier: "Work.Chat.StagedStrip.Interrupt"
              ) {
                await onDispatchInterrupt()
              }
            }

            steerActionButton(
              systemImage: "pencil",
              tint: ADEColor.textSecondary,
              label: "Edit",
              hint: nil,
              identifier: "Work.Chat.StagedStrip.Edit"
            ) {
              onBeginEdit()
            }

            steerActionButton(
              systemImage: "xmark",
              tint: ADEColor.danger,
              label: "Cancel queued message",
              hint: nil,
              identifier: "Work.Chat.StagedStrip.Cancel"
            ) {
              await onCancel()
            }
          }
          .disabled(cloudSending == true)
        }
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, isEditing ? 10 : 2)
    // Floats over the thread, so each row carries its own glass to stay legible.
    .workChatGlass(in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .accessibilityElement(children: .contain)
    .sheet(isPresented: $showingDetail) {
      WorkQueuedSteerDetailSheet(
        steer: steer,
        capability: capability,
        turnActive: turnActive,
        isLive: isLive,
        busy: busy,
        onDispatchInline: onDispatchInline,
        onDispatchInterrupt: onDispatchInterrupt,
        onBeginEdit: onBeginEdit,
        onCancel: onCancel,
        cloudSending: cloudSending
      )
    }
  }

  /// Says what happens next, not when it was typed: a queued message's
  /// timestamp is always "a moment ago" and carried no information.
  private var dispositionText: String {
    if cloudSending != nil { return statusLabel }
    return workQueuedSteerDisposition(
      capability: capability,
      turnActive: turnActive,
      inlineBlockedReason: capability.inlineAttachmentBlockReason(
        attachmentTypes: (steer.attachments ?? []).map(\.type)
      )
    ).shortText
  }

  // Icon-only tap target with an accessibility label so the row's actions stay
  // compact and never wrap their titles. The glyph is small; the touch area is
  // a full 44pt tall via contentShape.
  @ViewBuilder
  private func steerActionButton(
    systemImage: String,
    tint: Color,
    label: String,
    hint: String?,
    identifier: String,
    action: @escaping @MainActor () async -> Void
  ) -> some View {
    Button {
      Task { await action() }
    } label: {
      Image(systemName: systemImage)
        .font(.system(size: 13.5, weight: .semibold))
        .foregroundStyle(tint)
        .frame(width: 38, height: 44)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(busy || !isLive)
    .accessibilityLabel(label)
    .accessibilityHint(hint ?? "")
    .accessibilityIdentifier(identifier)
  }
}

/// Natural height of the question card's scrollable body, used to fit the
/// internal ScrollView to its content up to the height-budget-derived cap.
private struct WorkQuestionBodyHeightKey: PreferenceKey {
  static var defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
    value = max(value, nextValue())
  }
}

/// Measured height of the card's non-scrolling chrome (provider row + tab strip
/// above, freeform field + action footer below). Subtracted from the card's
/// height budget so the scroll region — not the Send button — absorbs the
/// overflow. Without this the footer got pushed off-screen behind the keyboard
/// on long option lists and the card could not be submitted at all.
private struct WorkQuestionTopChromeHeightKey: PreferenceKey {
  static var defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
    value = max(value, nextValue())
  }
}

private struct WorkQuestionBottomChromeHeightKey: PreferenceKey {
  static var defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
    value = max(value, nextValue())
  }
}

private struct WorkPendingCardContentHeightKey: PreferenceKey {
  static var defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
    value = max(value, nextValue())
  }
}

/// Caps a pending-input card at the chat surface's height budget, scrolling the
/// overflow rather than growing. A gate that outgrows its budget used to push
/// the composer off the bottom of the screen, which made it unanswerable — the
/// card must never be able to claim more than its share of the page.
///
/// Short cards are unaffected: the content is measured and the frame follows it
/// exactly, so there is no dead space and no scroll indicator until the cap is
/// actually hit. Standard questions scroll their options first, keeping the
/// footer pinned until the banner and controls themselves run out of room.
struct WorkPendingInputHeightBoundedCard<Content: View>: View {
  /// Placeholder height for the frames before the content reports its own.
  ///
  /// Sits below the cards it wraps rather than above them: the plan and approval
  /// strips render around 34pt, a permission card 126-360pt, a model-selection
  /// card 185pt+. So this usually under-guesses and the card grows into place —
  /// which is the better direction to be wrong in, because `composerInset` is
  /// fixed-size, and a card that starts at the full budget (~434pt on a typical
  /// iPhone) visibly shoves the transcript up and then drags it back down.
  private static var unmeasuredHeightGuess: CGFloat { 120 }

  let maxHeight: CGFloat
  @ViewBuilder var content: Content

  @State private var measuredHeight: CGFloat?

  var body: some View {
    if maxHeight <= 0 {
      content
    } else {
      ScrollView {
        content
          .background(
            GeometryReader { geo in
              Color.clear.preference(
                key: WorkPendingCardContentHeightKey.self,
                value: geo.size.height
              )
            }
          )
      }
      .frame(height: max(1, min(measuredHeight ?? Self.unmeasuredHeightGuess, maxHeight)))
      .scrollBounceBehavior(.basedOnSize)
      .scrollDismissesKeyboard(.interactively)
      .onPreferenceChange(WorkPendingCardContentHeightKey.self) { height in
        guard height > 0 else { return }
        guard let measured = measuredHeight else {
          measuredHeight = height
          return
        }
        if abs(measured - height) > 0.5 {
          measuredHeight = height
        }
      }
    }
  }
}

struct WorkStructuredQuestionCard: View {
  let question: WorkPendingQuestionModel
  var occurrenceKey: String? = nil
  var draft: WorkPendingDrafts.Draft? = nil
  let busy: Bool
  /// Tap-to-submit is only used for single-question single-select with options
  /// (`sendsOnTap`). Multi-question cards
  /// never call this — taps only update local state and submit via Send.
  ///
  /// Returns whether the answer was actually accepted. The card only discards
  /// the user's work when it was: a rejected send rolls the optimistic hide
  /// back and the card returns, and it must return with the answers still in it.
  let onSelectOption: @MainActor (WorkPendingQuestionOption, String?) async -> Bool
  /// Aggregate submit: one map from questionId -> answer value, plus the
  /// shared freeform response (single-question only). The session action
  /// forwards this as one `chat.respondToInput` call. Returns acceptance — see
  /// `onSelectOption`.
  let onSubmitAll: @MainActor ([String: AgentChatInputAnswerValue], String?) async -> Bool
  let onDecline: @MainActor () async -> Bool
  /// Throw the question away without answering it.
  ///
  /// Supplied only when the host marked the card `dismissible` — a card the
  /// provider is still waiting on has no local "never mind", and the host
  /// refuses one. Absent means no Dismiss button, which is also what every
  /// older host means.
  var onDismiss: (@MainActor () async -> Bool)? = nil
  var onFreeformFocusChange: ((Bool) -> Void)? = nil
  /// Provider to fall back on when the parsed question carries no `source`
  /// (legacy `structured_question` envelopes). Usually the session provider.
  var fallbackProvider: String? = nil
  /// The computer this chat runs on, named in an Apple plan card's phone steps.
  var applePlanMacName: String? = nil
  /// Hard ceiling for the card's total laid-out height, computed from the space
  /// actually available (keyboard included). The card never exceeds it — the
  /// option list scrolls internally instead. 0 until measured.
  ///
  /// For the composer-anchored strip — the live path — this comes from
  /// `workPendingInputMaxHeight`, which budgets the whole chat surface and NOT
  /// the transcript viewport: the transcript shrinks as this card grows, so
  /// feeding its height back in created a runaway loop where the card ate the
  /// screen. The inline-in-transcript variant is the deliberate exception; it
  /// sits *inside* the transcript, so `workInlinePendingInputMaxHeight` budgets
  /// it from the viewport with no such feedback path.
  var maxCardHeight: CGFloat = 0
  /// Optional override for opening the always-allowed list (used by previews);
  /// defaults to presenting `CloudAlwaysAllowedSheet` backed by `SyncService.shared`.
  var onOpenAlwaysAllowed: (() -> Void)? = nil
  /// The chat's last error, for the Apple plan card's expired-options state.
  var answerError: String? = nil
  /// The Apple plan card's Refresh options: closes the card, then asks the
  /// chat for that card's fresh choices.
  var onRefreshApplePlan: (@MainActor (WorkApplePlanCardModel) async -> Bool)? = nil
  /// Closes a "where should it run" card with no answer, which is not a No.
  var onCloseApplePlan: (@MainActor () async -> Bool)? = nil
  /// The chat whose project a Linear connect card connects. Nil: no sign-in.
  var linearSignInChatId: String? = nil
  /// Why the last try did not work, over the choices.
  var problem: String? = nil
  /// Goes back to the choices before this question.
  var onBack: (() -> Void)? = nil
  /// A tapped choice that was not taken is no longer marked.
  var clearsRefusedPick = false

  @State private var signInHost: ProviderAccountsHost?
  @State private var showClaudeLogin = false
  @State private var connectingClaude = false
  @State private var claudeConnectionFailed = false
  @State private var verifiedClaudeLaunch: String?
  @State private var showingAlwaysAllowed = false

  /// In a scout's chat the card is the scout's: its face and its name.
  @Environment(\.ctoBotAvatar) private var scoutAvatar

  private var askerLine: String {
    question.providerHeaderVerb(fallbackProvider: fallbackProvider, scout: scoutAvatar)
  }

  /// Resolved asking provider: the parsed question source, else the session
  /// fallback. Drives the header verb, logo, and per-provider accent.
  private var resolvedProvider: String? {
    workCardAskerProvider(source: question.askerSource, fallbackProvider: fallbackProvider)
  }

  /// The asking agent's color, or a scout's. The card is dark in either theme.
  private var askerColor: WorkAgentCardColor { scoutAvatar == nil ? .of(resolvedProvider) : .scout }
  private var answerTint: Color {
    scoutAvatar == nil ? settingsProviderHexColor(askerColor.light).mix(with: WorkSkyCard.ink, by: 0.18) : settingsProviderHexColor(0x6A3FD0)
  }
  @Environment(\.colorScheme) private var colorScheme

  @State private var currentPage: Int = 0
  @State private var selections: [String: Set<String>] = [:]
  @State private var freeformByQuestion: [String: String] = [:]
  /// The choice whose picture is open up close.
  @State private var lookingAt: WorkPendingQuestionOption?
  @State private var measuredBodyHeight: CGFloat? = nil
  /// Seeded with plausible defaults so the very first frame doesn't overshoot
  /// the budget before the preference measurements land.
  @State private var topChromeHeight: CGFloat = 26
  @State private var bottomChromeHeight: CGFloat = 40
  /// Gates autosave until the restore pass has run, so an empty first frame
  /// can't overwrite a stored draft with nothing.
  @State private var didRestoreDrafts = false
  @FocusState private var freeformFocused: Bool
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  private var isPaged: Bool { question.questions.count > 1 }
  private var activeQuestion: WorkPendingQuestion {
    guard !question.questions.isEmpty else { return question.primary }
    let index = min(max(currentPage, 0), question.questions.count - 1)
    return question.questions[index]
  }

  /// Layout constants the height budget depends on. They are named rather than
  /// literal because the budget arithmetic below has to agree with the actual
  /// `workPromptCard` padding and `VStack` spacing used in `body` — a silent
  /// disagreement re-opens the exact overflow this card exists to prevent, with
  /// no compile error and no symptom until a long option list appears.
  private static let cardPadding: CGFloat = 12
  private static let cardStackSpacing: CGFloat = 10

  /// Vertical space the card spends outside the scroll region: its padding top
  /// and bottom, plus the two stack gaps that flank the scroll view.
  private static var cardFixedInsets: CGFloat {
    cardPadding * 2 + cardStackSpacing * 2
  }

  /// Height the scroll region may occupy. When no budget has been measured yet
  /// we fall back to a conservative constant rather than "unbounded" so a slow
  /// first layout can't flash a full-screen card.
  private var bodyMaxHeight: CGFloat {
    let budget = maxCardHeight > 0 ? maxCardHeight : 320
    let chrome = topChromeHeight + bottomChromeHeight + Self.cardFixedInsets
    // Keep one option row usable. The outer scroll view handles any overflow
    // when the banner and controls leave less room than that.
    return max(64, budget - chrome)
  }

  /// Fit the scroll area to its content up to the cap: short lists render at
  /// their natural height (no scroll, exactly as before); longer lists cap and
  /// scroll internally. Falls back to the cap until the first measurement lands.
  private var resolvedBodyHeight: CGFloat {
    let cap = bodyMaxHeight
    guard let measured = measuredBodyHeight else { return cap }
    return max(1, min(measured, cap))
  }

  /// Little room (a keyboard, a phone on its side): the banner shrinks. This
  /// reads the budget alone, never the card's own height, so the two cannot
  /// chase each other.
  private var isTight: Bool { freeformFocused || (maxCardHeight > 0 && maxCardHeight < 320) }

  /// The question is pinned on top, where it is read first, unless it is too
  /// long to be pinned (past about two lines where there is little room): then
  /// it opens the scrolling part. It is never cut.
  private var asksOnBanner: Bool {
    activeQuestion.question.count <= (isTight ? 64 : 140) && !dynamicTypeSize.isAccessibilitySize
  }

  /// What the person decides on goes right under the question, or scrolls with
  /// the answers where it is long.
  private var factsOnBanner: Bool {
    asksOnBanner && !isTight && activeQuestion.question.count + facts.reduce(0) { $0 + $1.count } <= 260
  }

  private func openAlwaysAllowed() {
    if let onOpenAlwaysAllowed {
      onOpenAlwaysAllowed()
    } else {
      showingAlwaysAllowed = true
    }
  }

  var body: some View {
    Group {
      if let metadata = question.claudeCloudSignIn, let instanceId = metadata["instanceId"] {
        let signInProvider = metadata["provider"] == "codex" ? "codex" : "claude"
        let signInLabel = signInProvider == "codex" ? "Codex" : "Claude"
        if let launchId = metadata["launchId"], launchId == verifiedClaudeLaunch {
          Label("Signed in to \(signInLabel) · Waiting for setup…", systemImage: "checkmark.circle.fill")
            .font(.footnote).foregroundStyle(.green)
        } else {
          ClaudeSignInCard(provider: signInProvider, machineName: metadata["machineName"] ?? Brand.cloudName) {
            let needsWake = metadata["launchId"] == nil
            Button(connectingClaude ? (needsWake ? "Waking \(Brand.cloudName)…" : "Connecting…") : "Sign in to \(signInLabel)") {
              claudeConnectionFailed = false
              connectingClaude = true
              Task {
                signInHost = await SyncMenuSafePublisher.shared.service.claudeAuthHost(instanceId: instanceId, wake: needsWake)
                connectingClaude = false
                claudeConnectionFailed = signInHost == nil
                showClaudeLogin = signInHost != nil
              }
            }
            .buttonStyle(ADEKitButtonStyle(prominent: true))
            .disabled(connectingClaude)
            if claudeConnectionFailed {
              Text("Couldn’t connect. Try again.")
                .font(.footnote).foregroundStyle(ADEColor.danger)
            }
          }
          .sheet(isPresented: $showClaudeLogin) {
            if let signInHost {
              ClaudeTerminalSignInSheet(
                provider: signInProvider,
                host: signInHost,
                machineName: metadata["machineName"] ?? Brand.cloudName,
                instanceId: metadata["accountId"],
                expectedEmail: metadata["expectedEmail"],
                allowApiKey: metadata["launchId"] != nil && (metadata["accountId"] == nil || metadata["accountId"] == signInProvider),
                onKeySaved: {
                  if let launchId = metadata["launchId"] {
                    Task { await AccountCloudLaunchStore.shared.refresh(launchId, using: SyncMenuSafePublisher.shared.service) }
                  }
                }
              ) { _ in
                if let launchId = metadata["launchId"] {
                  verifiedClaudeLaunch = launchId
                } else if let option = activeQuestion.options.first {
                  Task { _ = await onSelectOption(option, nil) }
                }
              }
            }
          }
        }
      } else if let cloudCard = question.cloudLaneApproval {
        WorkCloudLaneApprovalCard(
          card: cloudCard,
          askerLine: askerLine,
          resolvedProvider: resolvedProvider,
          busy: busy,
          onPick: { value in
            let option = activeQuestion.options.first { $0.value == value }
              ?? WorkPendingQuestionOption(label: value, value: value, description: nil)
            _ = await onSelectOption(option, nil)
          },
          onDecline: {
            _ = await onDecline()
          },
          onOpenAlwaysAllowed: openAlwaysAllowed,
          maxCardHeight: maxCardHeight
        )
      } else if let planCard = question.applePlanCard {
        WorkApplePlanCard(
          card: planCard,
          provider: resolvedProvider,
          busy: busy,
          maxCardHeight: maxCardHeight,
          onAnswer: { answers in await onSubmitAll(answers, nil) },
          onDecline: { await onDecline() },
          onClose: onCloseApplePlan,
          answerError: answerError,
          onRefresh: onRefreshApplePlan,
          requestId: question.id,
          macName: applePlanMacName
        )
      } else if let textingCard = question.scoutTextingCard {
        WorkScoutTextingCard(card: textingCard, busy: busy, onDecline: { _ = await onDecline() })
      } else if question.connectCard?.offersLinearSignIn == true, let linearSignInChatId {
        WorkLinearConnectCard(card: self, chatId: linearSignInChatId)
      } else {
        // Keep the field in the same view hierarchy as the keyboard changes
        // the budget. Even text-only pages can outgrow it without an option list.
        WorkPendingInputHeightBoundedCard(maxHeight: maxCardHeight) {
          standardQuestionBody
        }
      }
    }
    .sheet(isPresented: $showingAlwaysAllowed) {
      CloudAlwaysAllowedSheet(syncService: SyncService.shared ?? SyncService())
    }
  }

  private var standardQuestionBody: some View {
    VStack(alignment: .leading, spacing: Self.cardStackSpacing) {
      topChrome
        .background(chromeHeightReader(WorkQuestionTopChromeHeightKey.self))

      if hasScrollableBody {
        ScrollView {
          scrollableBody
            .padding(.horizontal, Self.cardPadding)
            .background(
              GeometryReader { geo in
                Color.clear.preference(
                  key: WorkQuestionBodyHeightKey.self,
                  value: geo.size.height
                )
              }
            )
        }
        .frame(height: resolvedBodyHeight)
        // As wide as the card, so a row of pictures runs to its edges.
        .padding(.horizontal, -Self.cardPadding)
        .scrollBounceBehavior(.basedOnSize)
        // Dragging the option list down dismisses the keyboard, so a long typed
        // freeform answer never traps the user with no way back to the footer.
        .scrollDismissesKeyboard(.interactively)
        .onPreferenceChange(WorkQuestionBodyHeightKey.self) { height in
          guard let measured = measuredBodyHeight else {
            measuredBodyHeight = height
            return
          }
          if abs(measured - height) > 0.5 {
            measuredBodyHeight = height
          }
        }
      }

      // Nothing to type and no footer: an empty row would still take its spacing.
      if !answersByTap {
        bottomChrome
          .background(chromeHeightReader(WorkQuestionBottomChromeHeightKey.self))
      }
      if question.isCloudApproval {
        Button {
          ADEHaptics.light()
          openAlwaysAllowed()
        } label: {
          HStack(spacing: 4) {
            Image(systemName: "gearshape")
              .font(.caption2)
            Text("Always allowed")
              .font(.caption.weight(.medium))
          }
          .foregroundStyle(.white.opacity(0.88))
        }
        .buttonStyle(.plain)
      }
    }
    .workSkyCard(padding: Self.cardPadding, glow: scoutAvatar == nil ? askerColor.fill(.dark) : nil)
    .onPreferenceChange(WorkQuestionTopChromeHeightKey.self) { height in
      guard height > 0, abs(topChromeHeight - height) > 0.5 else { return }
      topChromeHeight = height
    }
    .onPreferenceChange(WorkQuestionBottomChromeHeightKey.self) { height in
      guard height > 0, abs(bottomChromeHeight - height) > 0.5 else { return }
      bottomChromeHeight = height
    }
    .onChange(of: freeformFocused) { _, focused in
      onFreeformFocusChange?(focused)
    }
    .task(id: occurrenceKey ?? question.id) {
      restoreDrafts()
    }
    .onChange(of: question.questions) { previous, _ in
      lookingAt = nil
      reconcileDrafts(selections, freeformByQuestion, previous: previous)
    }
    .task(id: draftSignature) {
      // Keystroke debounce: each edit cancels the pending sleep and restarts it,
      // so a burst of typing costs one write instead of one per character.
      guard didRestoreDrafts else { return }
      try? await Task.sleep(for: workDraftAutosaveDebounce)
      guard !Task.isCancelled else { return }
      persistDrafts()
    }
    .onDisappear {
      // Save before the debounce can be cancelled by switching cards.
      guard didRestoreDrafts else { return }
      persistDrafts()
    }
    .environment(\.workAgentCardColor, askerColor)
    .tint(askerColor.fill(.dark))
    .sheet(item: $lookingAt) { option in
      WorkQuestionPictureSheet(
        question: activeQuestion,
        picks: validSelections(for: activeQuestion),
        accent: WorkPromptCard.mainInk(colorScheme, agent: askerColor),
        onPick: { picked in
          if !validSelections(for: activeQuestion).contains(picked.value) { tapOption(picked, in: activeQuestion) }
        },
        shown: option
      )
      .environment(\.workAgentCardColor, askerColor)
    }
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(askerLine). \(activeQuestion.question)")
  }

  /// Change fingerprint for the autosave debounce. Hash-based rather than a
  /// concatenated string so a long freeform answer doesn't rebuild a big value
  /// on every keystroke.
  private var draftSignature: Int {
    var hasher = Hasher()
    hasher.combine(question.id)
    hasher.combine(currentPage)
    for key in selections.keys.sorted() {
      hasher.combine(key)
      hasher.combine(selections[key]?.sorted() ?? [])
    }
    for key in freeformByQuestion.keys.sorted() {
      hasher.combine(key)
      hasher.combine(freeformByQuestion[key] ?? "")
    }
    return hasher.finalize()
  }

  @MainActor
  private func restoreDrafts() {
    defer { didRestoreDrafts = true }
    let stored = WorkQuestionDraftStore.load(question.id, occurrence: occurrenceKey) ?? .init()
    // Only restore into an untouched card — a card already mid-edit (the same
    // request re-rendering) must win over what's on disk.
    guard selections.isEmpty, freeformByQuestion.isEmpty else { return }
    var text = stored.freeform
    // Older single-question drafts used the unkeyed responseText slot.
    if !isPaged, text[question.questionId] == nil, !stored.sharedFreeform.isEmpty {
      text[question.questionId] = stored.sharedFreeform
    }
    reconcileDrafts(stored.selections, text, previous: nil, memory: draft)
    if stored.page > 0, stored.page < question.questions.count {
      currentPage = stored.page
    }
  }

  /// Keep only answers that still belong to this form. Secret answers can
  /// survive a live refresh of the same secret field, never a disk restore.
  private func reconcileDrafts(
    _ picks: [String: Set<String>], _ text: [String: String], previous: [WorkPendingQuestion]?,
    memory: WorkPendingDrafts.Draft? = nil
  ) {
    var keptPicks: [String: Set<String>] = [:]
    var keptText: [String: String] = [:]
    for q in question.questions {
      let id = q.questionId
      if let previous, previous.first(where: { $0.questionId == id })?.isSecret != q.isSecret { continue }
      // On remount read secret fields exclusively from the occurrence's RAM draft.
      let fromMemory = previous == nil && q.isSecret
      let choices = fromMemory ? memory?.secretSelections[id] : picks[id]
      let valid = q.validSelections(choices ?? [])
      if !valid.isEmpty { keptPicks[id] = valid }
      if q.acceptsText { keptText[id] = fromMemory ? memory?.secretText[id] : text[id] }
    }
    selections = keptPicks
    freeformByQuestion = keptText
    currentPage = min(currentPage, max(0, question.questions.count - 1))
  }

  private func persistDrafts() {
    // Persist single-question text under its question ID too. Only the wire
    // format uses responseText. Neither secret picks nor secret notes go to disk.
    WorkQuestionDraftStore.save(
      WorkPendingDrafts.publicSnapshot(
        questions: question.questions, selections: selections, text: freeformByQuestion,
        page: currentPage, keepingSecretsIn: draft
      ),
      for: question.id, occurrence: occurrenceKey
    )
  }

  private func chromeHeightReader<K: PreferenceKey>(_ key: K.Type) -> some View where K.Value == CGFloat {
    GeometryReader { geo in
      Color.clear.preference(key: key, value: geo.size.height)
    }
  }

  /// Pinned above the scroll region: who asks what. Its height is bounded,
  /// since a long question or long facts go to the scrolling part.
  private var topChrome: some View {
    WorkQuestionBanner(
      asker: askerLine,
      provider: resolvedProvider,
      chips: bannerChips,
      question: asksOnBanner ? activeQuestion.question : nil,
      facts: factsOnBanner ? facts : [],
      isAnswered: isQuestionAnswered(activeQuestion),
      isTight: isTight
    ) {
      if isPaged { questionTabStrip }
    }
  }

  /// The MCP server it came through, what it is about, and how many to pick.
  private var bannerChips: [String] {
    var chips: [String] = []
    if let server = question.serverName, !server.isEmpty,
       server.caseInsensitiveCompare(workChatSurfaceProviderName(resolvedProvider)) != .orderedSame { chips.append(server) }
    // On a paged card the picked tab already says it.
    if !isPaged, let header = activeQuestion.ownHeader, !(answersByTap && scoutAvatar != nil) { chips.append(header) }
    if activeQuestion.multiSelect { chips.append("Pick any") }
    return chips
  }

  /// Everything that can be arbitrarily long lives here and scrolls: a long
  /// question, the request body, impact/default meta rows, and the answers.
  @ViewBuilder
  private var scrollableBody: some View {
    VStack(alignment: .leading, spacing: 10) {
      if !asksOnBanner {
        Text(activeQuestion.question)
          .font(.callout.weight(.semibold))
          .foregroundStyle(.white)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
      if !factsOnBanner { ForEach(facts, id: \.self) { WorkQuestionFact(text: $0) } }
      if let problem { WorkQuestionFact(text: problem, isProblem: true) }
      questionPage(activeQuestion)
    }
  }

  private var hasScrollableBody: Bool {
    let q = activeQuestion
    return !asksOnBanner || !q.options.isEmpty || problem != nil || (!factsOnBanner && !facts.isEmpty)
  }

  /// The request's own words, what a yes does or where it runs, and what
  /// happens with no answer.
  private var facts: [String] {
    let assumption = activeQuestion.defaultAssumption.flatMap { $0.isEmpty ? nil : "Default: \($0)" }
    return requestWords + [activeQuestion.impact, assumption].compactMap { $0 }.filter { !$0.isEmpty }
  }

  /// The request's own headline and words, where they add something to the question.
  private var requestWords: [String] {
    var said = Set(question.questions.map { normalizedText($0.question) })
    said.insert(normalizedText(question.title ?? ""))
    said.insert(normalizedText(askerLine))
    said.formUnion(question.questions.compactMap(\.impact).map(normalizedText))
    // Why an integration is needed is what the person decides on: a card with
    // pages says it on the first one.
    let body: String? = if let connect = question.connectCard {
      currentPage == 0 ? connect.reason : nil
    } else {
      isPaged ? nil : question.body
    }
    return [scoutAvatar == nil ? question.cardHeadline : nil, body].compactMap { words in
      guard let words, !words.isEmpty, !Self.saysOnlyThatItAsks(words), said.insert(normalizedText(words)).inserted else { return nil }
      return words
    }
  }

  /// Stays below the independently scrolling options.
  @ViewBuilder
  private var bottomChrome: some View {
    if repliesOnOneRow {
      HStack(alignment: .bottom, spacing: 8) {
        freeformRow(for: activeQuestion)
        if !freeformFocused { notNowButton }
        if !sendsOnTap(activeQuestion) || canSubmit { sendButton(wide: false) }
      }
      .animation(.smooth(duration: 0.18), value: freeformFocused)
    } else {
      VStack(alignment: .leading, spacing: 10) {
        if activeQuestion.acceptsText {
          freeformRow(for: activeQuestion)
        }
        footerRow
      }
    }
  }

  /// One question with choices: the field and its buttons share a row, as on the desktop.
  private var repliesOnOneRow: Bool {
    !isPaged && activeQuestion.allowsFreeform && !activeQuestion.options.isEmpty && dynamicTypeSize <= .xLarge
  }

  /// Allow or Deny and nothing to type: a tap on either answers, so Decline
  /// and Send would only repeat them.
  private var answersByTap: Bool {
    sendsOnTap(activeQuestion) && !activeQuestion.allowsFreeform && onDismiss == nil
      && activeQuestion.options.contains { $0.value == "deny" }
  }

  /// "Questions from Claude", "Claude needs your input", "Waiting on your
  /// answers.": the card already says it (desktop `saysOnlyThatItAsks`).
  private static func saysOnlyThatItAsks(_ text: String) -> Bool {
    text.trimmingCharacters(in: .whitespacesAndNewlines).wholeMatch(
      of: /(?i)(questions? from \S+( \S+)?|\S+( \S+)? needs your input|waiting on your answers?\.)/
    ) != nil
  }

  private func normalizedText(_ value: String) -> String {
    value
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
  }

  @ViewBuilder
  private func questionPage(_ q: WorkPendingQuestion) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      if answersByTap, q.options.count <= 3, q.options.allSatisfy({ ($0.description ?? "").isEmpty && ($0.preview ?? "").isEmpty }) {
        decisionButtons(q)
      } else if !q.options.isEmpty {
        WorkQuestionAnswers(
          options: q.options,
          picks: validSelections(for: q),
          multiSelect: q.multiSelect,
          asker: scoutAvatar == nil && resolvedProvider == nil ? nil : workCardAskerName(scoutAvatar, provider: resolvedProvider),
          accent: WorkPromptCard.mainInk(.dark, agent: askerColor),
          tint: answerTint,
          marks: !sendsOnTap(q),
          edge: Self.cardPadding,
          onTap: { tapOption($0, in: q) },
          onLookCloser: { lookingAt = $0 }
        )
        // The next question starts afresh: its own pictures, heights and place in the row.
        .id(q.questionId)
        .disabled(busy)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  /// A plain yes or no: buttons, side by side where they fit.
  private func decisionButtons(_ q: WorkPendingQuestion) -> some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 8) { decisionButtonList(q) }
      VStack(spacing: 8) { decisionButtonList(q) }
    }
    .disabled(busy)
    .padding(.top, 2)
  }

  /// The filled button is the answer the host recommends, else the first one.
  /// Where it recommends Deny (the action deletes), the ways to allow it are red.
  @ViewBuilder
  private func decisionButtonList(_ q: WorkPendingQuestion) -> some View {
    let advised = q.options.firstIndex { $0.recommended }
    let warns = advised.map { q.options[$0].value == "deny" } ?? false
    ForEach(Array(q.options.enumerated()), id: \.offset) { index, option in
      let isMain = advised.map { $0 == index } ?? (index == 0 && option.value != "deny")
      Button(option.label) { tapOption(option, in: q) }
        .buttonStyle(WorkPromptButtonStyle(kind: isMain ? .primary : warns ? .danger : .secondary, wide: true))
        .accessibilityLabel(option.recommended ? "\(option.label), recommended" : option.label)
    }
  }

  /// One tab a question, with a check when it has its answer.
  private var questionTabStrip: some View {
    ScrollViewReader { strip in
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 2) {
          ForEach(Array(question.questions.enumerated()), id: \.offset) { index, q in
            questionTabChip(index: index, question: q)
          }
        }
        .padding(3)
        .background(Color.black.opacity(0.24), in: Capsule())
      }
      .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
      .clipShape(Capsule())
      .onAppear { strip.scrollTo(currentPage) }
      .onChange(of: currentPage) { _, page in withAnimation(.smooth(duration: 0.2)) { strip.scrollTo(page) } }
    }
  }

  @ViewBuilder
  private func questionTabChip(index: Int, question q: WorkPendingQuestion) -> some View {
    let isSelected = index == currentPage
    let answered = isQuestionAnswered(q)
    let name = q.tabName(index: index, picks: validSelections(for: q), note: freeformByQuestion[q.questionId] ?? "")
    Button {
      show(index)
    } label: {
      HStack(spacing: 4) {
        if answered { Image(systemName: "checkmark").font(.caption2.weight(.bold)) }
        // Past five, a tab goes by its number: more of them show.
        if isSelected || question.questions.count <= 5 {
          Text(name).lineLimit(1).frame(maxWidth: 150).fixedSize()
        } else if !answered {
          Text("\(index + 1)").monospacedDigit()
        }
      }
      .font(.footnote.weight(isSelected ? .semibold : .medium))
      .foregroundStyle(isSelected ? settingsProviderHexColor(0x1B1B1F) : .white.opacity(0.9))
      .padding(.horizontal, 11)
      .frame(minWidth: 32, minHeight: 32)
      .background(isSelected ? .white : .clear, in: Capsule())
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .disabled(busy)
    .accessibilityAddTraits(isSelected ? .isSelected : [])
    .accessibilityLabel("\(name), question \(index + 1) of \(question.questions.count)\(answered ? ", answered" : "")")
  }

  private func validSelections(for q: WorkPendingQuestion) -> Set<String> {
    q.validSelections(selections[q.questionId] ?? [])
  }

  private func isQuestionAnswered(_ q: WorkPendingQuestion) -> Bool {
    if !validSelections(for: q).isEmpty { return true }
    let freeform = (freeformByQuestion[q.questionId] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return q.acceptsText && !freeform.isEmpty
  }

  private func needsAnswer(_ q: WorkPendingQuestion) -> Bool {
    !q.canStayEmpty && !isQuestionAnswered(q)
  }

  /// The first question without an answer, once the person is on the last one.
  private var skippedPage: Int? {
    guard isPaged, currentPage == question.questions.count - 1 else { return nil }
    return question.questions.firstIndex { needsAnswer($0) && $0.questionId != activeQuestion.questionId }
  }

  private func show(_ page: Int) {
    ADEHaptics.light()
    withAnimation(.easeInOut(duration: 0.18)) { currentPage = page }
  }

  @ViewBuilder
  private func freeformRow(for q: WorkPendingQuestion) -> some View {
    let binding = freeformBinding(for: q)
    let hasPick = !validSelections(for: q).isEmpty
    // Next to both buttons there is room for two words.
    let placeholder = q.notePlaceholder(hasPick: hasPick, isNarrow: repliesOnOneRow && !sendsOnTap(q))
    let prompt = Text(placeholder).foregroundStyle(ADEColor.textSecondary)
    // Nothing to pick: the field is the answer, so it gets the room.
    let isOpen = q.options.isEmpty && !q.isSecret
    let shape = RoundedRectangle(cornerRadius: isOpen ? 16 : 22, style: .continuous)
    Group {
      if q.isSecret {
        SecureField(placeholder, text: binding, prompt: prompt)
      } else {
        TextField(placeholder, text: binding, prompt: prompt, axis: .vertical)
          .lineLimit(isOpen && !isTight ? 2...5 : 1...4)
          .adePromptInputTraits()
      }
    }
    .font(.callout)
    .focused($freeformFocused)
    .disabled(busy)
    .padding(.horizontal, 14)
    .padding(.vertical, 11)
    .frame(minHeight: 44)
    .background(ADEColor.cardBackground, in: shape)
    .overlay(shape.strokeBorder(freeformFocused ? askerColor.fill(.dark) : .white.opacity(0.16), lineWidth: freeformFocused ? 2 : 1))
    .contentShape(shape)
    .onTapGesture { freeformFocused = true }
    // Solid, in the app's own theme.
    .environment(\.colorScheme, colorScheme)
    // Standard iOS escape hatch from a multi-line field: the vertical-axis
    // TextField swallows Return as a newline, so without an explicit Done there
    // is no way to lower the keyboard.
    //
    // Gated on `freeformFocused` rather than declared unconditionally: keyboard
    // toolbars are scoped to the enclosing view, and this card is mounted a few
    // points above the main chat composer — a UITextView this Done button cannot
    // dismiss. If the toolbar ever surfaced over that keyboard, the button would
    // silently do nothing, which is worse than having no button at all.
    .toolbar {
      if freeformFocused {
        ToolbarItemGroup(placement: .keyboard) {
          Spacer()
          Button("Done") { freeformFocused = false }
            .accessibilityLabel("Dismiss keyboard")
        }
      }
    }
  }

  /// One row, or the main button on a row of its own where the words are too long.
  private var footerRow: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 10) {
        footerSideButtons
          .fixedSize(horizontal: true, vertical: false)
        Spacer(minLength: 0)
        submitButton(wide: false)
          .fixedSize(horizontal: true, vertical: false)
      }
      if isTight {
        // Done stays on the keyboard toolbar. Keep the other actions on one
        // line if the full Back label and duplicate dismissal control don't fit.
        HStack(spacing: 8) {
          notNowButton
            .fixedSize(horizontal: true, vertical: false)
          Spacer(minLength: 0)
          submitButton(wide: false, compactBack: true)
            .fixedSize(horizontal: true, vertical: false)
        }
      }
      VStack(spacing: 8) {
        submitButton(wide: true)
        HStack(spacing: 10) {
          footerSideButtons
          Spacer(minLength: 0)
        }
      }
    }
    .animation(.smooth(duration: 0.18), value: freeformFocused)
  }

  /// Back, and Next until the last question, where it sends. Next never needs
  /// an answer: a skipped question is asked for at the end.
  @ViewBuilder
  private func submitButton(wide: Bool, compactBack: Bool = false) -> some View {
    HStack(spacing: 8) {
      if isPaged || onBack != nil {
        Button { if let onBack { onBack() } else { show(currentPage - 1) } } label: {
          HStack(spacing: 5) {
            Image(systemName: "chevron.left").font(.footnote.weight(.bold))
            if !compactBack { Text("Back") }
          }
        }
        .buttonStyle(WorkPromptButtonStyle())
        .disabled(busy || (onBack == nil && currentPage == 0))
        .accessibilityLabel("Previous question")
      }
      if isPaged, currentPage < question.questions.count - 1 {
        Button { show(currentPage + 1) } label: {
          HStack(spacing: 5) {
            Text("Next")
            Image(systemName: "chevron.right").font(.footnote.weight(.bold))
          }
        }
        .buttonStyle(WorkPromptButtonStyle(kind: .primary, wide: wide))
        .disabled(busy)
        .accessibilityLabel("Next question")
      } else if let skippedPage {
        // Short, so the row stays one row.
        let left = question.questions.filter(needsAnswer).count
        Button("\(left) left") { show(skippedPage) }
          .buttonStyle(WorkPromptButtonStyle(kind: .primary, wide: wide))
          .disabled(busy)
          .accessibilityLabel("\(left) left to answer")
      } else if !sendsOnTap(activeQuestion) || canSubmit {
        sendButton(wide: wide)
      }
    }
  }

  private func sendButton(wide: Bool) -> some View {
    Button("Send") {
      Task { await submitAll() }
    }
    .buttonStyle(WorkPromptButtonStyle(kind: .primary, wide: wide))
    .disabled(busy || !canSubmit)
  }

  /// Closes the question without an answer. Where nothing waits on one
  /// (`onDismiss`), it is thrown away instead of declined.
  private var notNowButton: some View {
    Button(WorkAgentCardLabels.notNow) {
      Task { if onDismiss == nil { await declineQuestion() } else { await dismissQuestion() } }
    }
    .buttonStyle(WorkPromptButtonStyle())
    .disabled(busy)
    .accessibilityHint("Closes the question without answering it.")
  }

  @ViewBuilder
  private var footerSideButtons: some View {
    // Extra dismissal control when the footer has room for it.
    if freeformFocused {
      Button {
        freeformFocused = false
      } label: {
        Image(systemName: "keyboard.chevron.compact.down")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(.white)
          .frame(width: 36, height: 36)
          .background(WorkSkyCard.button, in: Circle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Dismiss keyboard")
      .transition(.opacity)
    }

    notNowButton
  }

  private var canSubmit: Bool { submission != nil }

  /// Gate both Send and dispatch on the answers that will actually go over
  /// the wire. A stale pick, missing page or duplicate ID cannot fill a page.
  private var submission: WorkQuestionAnswerPayload? {
    let questions = question.questions
    guard !questions.isEmpty,
          questions.allSatisfy({ !$0.questionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else { return nil }
    let payload = WorkQuestionAnswerBuilder.build(
      questions: questions,
      selections: selections,
      freeformByQuestion: isPaged ? freeformByQuestion : [:],
      sharedFreeform: isPaged ? "" : (freeformByQuestion[question.questionId] ?? ""),
      isPaged: isPaged
    )
    guard Set(questions.map(\.questionId)).count == questions.count else { return nil }
    let complete = questions.allSatisfy { $0.canStayEmpty || payload.answers[$0.questionId] != nil }
    guard (complete && !payload.answers.isEmpty) || (!isPaged && payload.sharedFreeform != nil) else { return nil }
    return payload
  }

  @MainActor
  private func submitAll() async {
    guard !busy, let payload = submission else { return }
    // Only discard the answers once the host has accepted them. A failed send
    // restores the card; it must come back with the user's work intact.
    if await onSubmitAll(payload.answers, payload.sharedFreeform) {
      clearQuestionDrafts()
    }
  }

  @MainActor
  private func declineQuestion() async {
    if await onDecline() {
      clearQuestionDrafts()
    }
  }

  @MainActor
  private func dismissQuestion() async {
    guard let onDismiss else { return }
    if await onDismiss() {
      clearQuestionDrafts()
    }
  }

  @MainActor
  private func clearQuestionDrafts() {
    // Drop the persisted copy first: the request is answered, so a later
    // debounce tick must not be able to write it back.
    draft?.secretSelections = [:]
    draft?.secretText = [:]
    WorkQuestionDraftStore.clear(question.id, occurrence: occurrenceKey)
    if !selections.isEmpty {
      selections.removeAll()
    }
    if !freeformByQuestion.isEmpty {
      freeformByQuestion.removeAll()
    }
    if currentPage != 0 {
      currentPage = 0
    }
  }

  private func freeformBinding(for q: WorkPendingQuestion) -> Binding<String> {
    return Binding(
      get: { freeformByQuestion[q.questionId] ?? "" },
      set: { newValue in
        guard freeformByQuestion[q.questionId] != newValue else { return }
        freeformByQuestion[q.questionId] = newValue
      }
    )
  }

  /// Tap-to-submit is intentional ONLY for a single question with one answer to
  /// pick. Paged cards collect answers and send them together, choices with a
  /// picture are looked at first, and one that deletes is not a slip of the
  /// thumb away: there a tap marks, and Send sends.
  private func sendsOnTap(_ q: WorkPendingQuestion) -> Bool {
    !isPaged && !q.multiSelect && !q.options.isEmpty && !q.options.contains { $0.isPictured || $0.deletes }
  }

  private func tapOption(_ option: WorkPendingQuestionOption, in q: WorkPendingQuestion) {
    guard !busy, q == activeQuestion, q.options.contains(option),
          !q.questionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          !option.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
    var current = validSelections(for: q)
    if sendsOnTap(q) {
      current = [option.value]
    } else if current.contains(option.value) {
      current.remove(option.value)
    } else {
      current = q.multiSelect ? current.union([option.value]) : [option.value]
    }
    ADEHaptics.light()
    selections[q.questionId] = current
    if sendsOnTap(q) {
      let freeform = (freeformByQuestion[q.questionId] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      Task { @MainActor in
        if await onSelectOption(option, q.acceptsText && !freeform.isEmpty ? freeform : nil) {
          clearQuestionDrafts()
        } else if clearsRefusedPick {
          selections[q.questionId] = nil
        }
      }
    }
  }
}

struct WorkModelSelectionPendingCard: View {
  let request: WorkPendingModelSelectionModel
  let draft: WorkPendingDrafts.Draft?
  let busy: Bool
  let fastModeAllowed: Bool
  let commandScope: WorkModelPickerScope
  let personalMachineKey: String?
  let catalogMachine: WorkFreeModelsMachine
  let catalogProject: SyncCatalogProject?
  let cloudCatalog: CloudModelCatalog?
  let restingCloudChatId: String?
  let existingCloudChat: Bool
  let onConfirm: @MainActor (String) async -> Void
  let onCancel: @MainActor () async -> Void

  @State private var selectedModelId: String
  @State private var selectedProvider: String
  @State private var selectedReasoningEffort: String
  @State private var selectedCodexFastMode: Bool
  @State private var selectedModel: WorkModelOption?
  @State private var pickerPresented = false

  init(
    request: WorkPendingModelSelectionModel,
    draft: WorkPendingDrafts.Draft? = nil,
    busy: Bool,
    fastModeAllowed: Bool = true,
    commandScope: WorkModelPickerScope = .project,
    personalMachineKey: String? = nil,
    catalogMachine: WorkFreeModelsMachine = .automatic,
    catalogProject: SyncCatalogProject? = nil,
    cloudCatalog: CloudModelCatalog? = nil,
    restingCloudChatId: String? = nil,
    existingCloudChat: Bool = false,
    onConfirm: @escaping @MainActor (String) async -> Void,
    onCancel: @escaping @MainActor () async -> Void
  ) {
    self.request = request
    self.draft = draft
    self.busy = busy
    self.fastModeAllowed = fastModeAllowed
    self.commandScope = commandScope
    self.personalMachineKey = personalMachineKey
    self.catalogMachine = catalogMachine
    self.catalogProject = catalogProject
    self.cloudCatalog = cloudCatalog
    self.restingCloudChatId = restingCloudChatId
    self.existingCloudChat = existingCloudChat
    self.onConfirm = onConfirm
    self.onCancel = onCancel
    let saved = draft?.model?.request == request ? draft?.model : nil
    _selectedModelId = State(initialValue: saved?.option.id ?? "")
    _selectedProvider = State(initialValue: saved?.provider ?? "claude")
    _selectedReasoningEffort = State(initialValue: saved?.effort ?? "")
    _selectedCodexFastMode = State(initialValue: fastModeAllowed && (saved?.fast ?? false))
    _selectedModel = State(initialValue: saved?.option)
  }

  private func resetSelectionState() {
    draft?.model = nil
    selectedModelId = ""
    selectedProvider = "claude"
    selectedReasoningEffort = ""
    selectedCodexFastMode = false
    selectedModel = nil
    pickerPresented = false
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      header
      selectedModelSummary
      footer
    }
    .workPromptCard()
    .sheet(isPresented: $pickerPresented) {
      WorkModelPickerSheet(
        currentModelId: selectedModelId,
        currentProvider: selectedProvider,
        currentReasoningEffort: selectedReasoningEffort,
        currentCodexFastMode: selectedCodexFastMode,
        fastModeAllowed: fastModeAllowed,
        availableModelIds: request.availableModelIds,
        commandScope: commandScope,
        personalMachineKey: personalMachineKey,
        catalogProject: catalogProject,
        isBusy: busy,
        cloudCatalog: cloudCatalog,
        restingCloudChatId: restingCloudChatId,
        freeModelsMachine: catalogMachine,
        catalogMachine: catalogMachine,
        existingCloudChat: existingCloudChat,
        onSelect: { option, pickedReasoning, provider, pickedFastMode in
          draft?.model = (request, option, provider, pickedReasoning ?? "", pickedFastMode)
          selectedModel = option
          selectedModelId = option.id
          selectedProvider = provider
          let nextReasoning = pickedReasoning ?? ""
          if nextReasoning != selectedReasoningEffort {
            selectedReasoningEffort = nextReasoning
          }
          if pickedFastMode != selectedCodexFastMode {
            selectedCodexFastMode = pickedFastMode
          }
        }
      )
    }
    .onChange(of: request) { _, _ in
      resetSelectionState()
    }
  }

  @ViewBuilder
  private var header: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Image(systemName: "cpu")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.accent)
        Text(request.title)
          .font(.headline)
          .foregroundStyle(ADEColor.textPrimary)
      }
      if let workDescription = request.workDescription, !workDescription.isEmpty {
        Text(workDescription)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
      briefingList(label: "Files it touches", values: request.filesHint)
      briefingList(label: "Runs after", values: request.dependsOn)
    }
  }

  @ViewBuilder
  private func briefingList(label: String, values: [String]) -> some View {
    if !values.isEmpty {
      VStack(alignment: .leading, spacing: 3) {
        Text(label.uppercased())
          .font(.caption2.weight(.bold))
          .foregroundStyle(ADEColor.textMuted)
        ForEach(Array(values.prefix(4).enumerated()), id: \.offset) { _, value in
          Text(value)
            .font(.caption.monospaced())
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        if values.count > 4 {
          Text("+\(values.count - 4) more")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(ADEColor.textMuted)
        }
      }
      .padding(.top, 2)
    }
  }

  @ViewBuilder
  private var selectedModelSummary: some View {
    HStack(alignment: .center, spacing: 10) {
      WorkProviderLogo(provider: selectedProvider, size: 30)
      VStack(alignment: .leading, spacing: 4) {
        Text(selectedModelDisplayName)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(selectedModelId.isEmpty ? ADEColor.textMuted : ADEColor.textPrimary)
          .lineLimit(1)
        HStack(spacing: 6) {
          Text(selectedProvider.isEmpty ? "provider" : selectedProvider)
          if !selectedModelId.isEmpty {
            Text("·")
            Text(selectedModelId)
          }
          if !selectedReasoningEffort.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            Text("·")
            Text(selectedReasoningEffort.capitalized)
          }
          if selectedCodexFastMode {
            Text("·")
            Image(systemName: "bolt.fill")
              .font(.caption2.weight(.bold))
              .foregroundStyle(ADEColor.warning)
              .accessibilityLabel("Fast mode on")
            Text("Fast")
          }
        }
        .font(.caption.monospaced())
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(1)
      }
      Spacer(minLength: 8)
      Button {
        pickerPresented = true
      } label: {
        Image(systemName: selectedModelId.isEmpty ? "plus.circle" : "arrow.triangle.2.circlepath")
          .font(.subheadline.weight(.semibold))
      }
      .buttonStyle(.glass)
      .tint(ADEColor.accent)
      .disabled(busy)
      .accessibilityLabel(selectedModelId.isEmpty ? "Choose model" : "Change model")
    }
    .padding(12)
    .background(ADEColor.surfaceBackground.opacity(0.55), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .stroke(ADEColor.glassBorder, lineWidth: 0.5)
    )
  }

  @ViewBuilder
  private var footer: some View {
    HStack(spacing: 10) {
      Button("Cancel") {
        Task { await onCancel() }
      }
      .buttonStyle(WorkPromptButtonStyle())
      .disabled(busy)

      Spacer(minLength: 8)

      Button(selectedModelId.isEmpty ? "Choose model" : "Confirm") {
        if selectedModelId.isEmpty {
          pickerPresented = true
        } else {
          Task { await confirmSelection() }
        }
      }
      .buttonStyle(WorkPromptButtonStyle(kind: .primary))
      .disabled(busy)
    }
  }

  private var selectedModelDisplayName: String {
    if let selectedModel {
      return selectedModel.displayName
    }
    if let known = workKnownModelDisplayName(selectedModelId) {
      return known
    }
    return selectedModelId.isEmpty ? "No model selected" : selectedModelId
  }

  @MainActor
  private func confirmSelection() async {
    let trimmedModelId = selectedModelId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedModelId.isEmpty else {
      pickerPresented = true
      return
    }
    let trimmedProvider = selectedProvider.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedEffort = selectedReasoningEffort.trimmingCharacters(in: .whitespacesAndNewlines)
    let answer = WorkModelSelectionChoice(
      provider: trimmedProvider.isEmpty ? "claude" : trimmedProvider,
      modelId: trimmedModelId,
      reasoningEffort: trimmedEffort.isEmpty ? nil : trimmedEffort,
      fastMode: selectedCodexFastMode ? true : nil
    )
    guard let json = workModelSelectionJSONString(answer) else { return }
    await onConfirm(json)
  }

  private func workModelSelectionJSONString(_ answer: WorkModelSelectionChoice) -> String? {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    guard let data = try? encoder.encode(answer) else { return nil }
    return String(data: data, encoding: .utf8)
  }
}

struct WorkPermissionCard: View {
  let permission: WorkPendingPermissionModel
  let busy: Bool
  let onDecision: @MainActor (AgentChatApprovalDecision) async -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 8) {
        Image(systemName: "lock.shield")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.warning)
        Text("Permission requested")
          .font(.headline)
          .foregroundStyle(ADEColor.textPrimary)
      }

      Text(permission.description)
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
        .frame(maxWidth: .infinity, alignment: .leading)

      if !permission.tool.isEmpty && permission.tool != "tool" {
        HStack(spacing: 6) {
          Text("Tool")
            .font(.caption2.weight(.bold))
            .tracking(0.6)
            .foregroundStyle(ADEColor.textMuted)
          Text(permission.tool)
            .font(.caption.monospaced())
            .foregroundStyle(ADEColor.textPrimary)
        }
      }

      if let detail = permission.detail, !detail.isEmpty {
        WorkStructuredOutputBlock(title: "Details", text: detail)
      }

      ViewThatFits(in: .horizontal) {
        HStack(spacing: 8) { decisions }
        VStack(alignment: .leading, spacing: 8) { decisions }
      }
      .disabled(busy)
    }
    .workPromptCard()
  }

  @ViewBuilder
  private var decisions: some View {
    Button("Allow") { Task { await onDecision(.accept) } }
      .buttonStyle(WorkPromptButtonStyle(kind: .primary))
    Button("Allow for this chat") { Task { await onDecision(.acceptForSession) } }
      .buttonStyle(WorkPromptButtonStyle())
    Button("Decline") { Task { await onDecision(.decline) } }
      .buttonStyle(WorkPromptButtonStyle(kind: .danger))
  }
}

/// Asks to start a DAEX Cloud lane computer (Linux or Mac) or the DAEX Cloud
/// iPhone: the computer on its cloud with its price, then "Start it" and "Not
/// now".
///
/// The three always-allow choices sit inside a native SwiftUI `Menu` (which
/// repositions around iPhone Duo's fold and reserved regions), beside a link
/// that opens the always-allowed list in a small sheet (`CloudAlwaysAllowedSheet`).
struct WorkCloudLaneApprovalCard: View {
  let card: WorkCloudLaneApprovalCardModel
  let askerLine: String
  let resolvedProvider: String?
  let busy: Bool
  let onPick: @MainActor (String) async -> Void
  let onDecline: @MainActor () async -> Void
  let onOpenAlwaysAllowed: () -> Void
  /// The room the card has, as on `WorkStructuredQuestionCard`. 0 until measured.
  var maxCardHeight: CGFloat = 0

  @Environment(\.ctoBotAvatar) private var scoutAvatar
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  // Measured, and the same with or without the picture.
  @State private var askerHeight: CGFloat = 20
  @State private var wordsHeight: CGFloat = 100
  @State private var controlsHeight: CGFloat = 90

  private static let gap: CGFloat = 12

  /// What the picture (or the asker's line) and the words may share.
  private var room: CGFloat {
    (maxCardHeight > 0 ? maxCardHeight : 320) - controlsHeight - Self.gap * 2 - WorkPromptCard.padding * 2
  }

  /// The picture shows only when the words and the buttons fit with it: a
  /// short screen or an open keyboard drops it.
  private var showsScene: Bool {
    !dynamicTypeSize.isAccessibilitySize && WorkPromptCard.sceneHeight + wordsHeight <= room
  }

  /// With still less room the words scroll, down to about two lines. The
  /// buttons always stay in place.
  private var shownWordsHeight: CGFloat {
    guard maxCardHeight > 0 else { return wordsHeight }
    return showsScene ? wordsHeight : min(wordsHeight, max(64, room - askerHeight))
  }

  private func decline() {
    ADEHaptics.light()
    Task { await onDecline() }
  }

  private var confirmButton: some View {
    Button(card.confirmLabel) {
      ADEHaptics.light()
      Task { await onPick("yes") }
    }
    .buttonStyle(WorkPromptButtonStyle(kind: .primary, wide: true))
  }

  private var alwaysMenuHeading: String {
    if card.isMac { return "Always allow \(Brand.cloudName) Macs" }
    if card.isIphone { return "Always allow \(Brand.cloudName) iPhone" }
    return "Always allow Linux lanes"
  }

  private func optionSymbol(for value: String) -> String {
    switch value {
    case "always_agent": return scoutAvatar != nil ? "cpu" : "bubble.left"
    case "always_project": return "point.3.connected.trianglepath.dotted"
    default: return "globe"
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: Self.gap) {
      if showsScene {
        WorkPromptScene(asker: askerLine, provider: resolvedProvider, busy: busy, onClose: decline) {
          WorkCloudComputerArt(os: card.os, price: .read(card.specsLine))
        }
      } else {
        WorkPromptAsker(line: askerLine, provider: resolvedProvider)
          .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { askerHeight = $0 }
      }

      ScrollView {
        words
          .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { wordsHeight = $0 }
      }
      .frame(height: shownWordsHeight)
      .scrollBounceBehavior(.basedOnSize)
      .scrollIndicators(wordsHeight > shownWordsHeight ? .visible : .automatic)

      controls
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { controlsHeight = $0 }
    }
    .workPromptCard()
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(askerLine). \(card.question)")
  }

  private var words: some View {
    VStack(alignment: .leading, spacing: Self.gap) {
      VStack(alignment: .leading, spacing: 4) {
        Text(card.question)
          .font(.headline)
          .foregroundStyle(ADEColor.textPrimary)
          .frame(maxWidth: .infinity, alignment: .leading)
          .fixedSize(horizontal: false, vertical: true)

        if !card.specsLine.isEmpty {
          WorkCloudSpecsLine(words: card.specsLine)
        }

        if let detailLine = card.detailLine, !detailLine.isEmpty {
          Text(detailLine)
            .font(.footnote)
            .foregroundStyle(ADEColor.textMuted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      if let notice = card.limitNotice, !notice.isEmpty {
        HStack(alignment: .top, spacing: 7) {
          Image(systemName: "exclamationmark.circle.fill")
            .font(.caption)
            .foregroundStyle(ADEColor.warning)
            .padding(.top, 1)
          Text(notice)
            .font(.caption)
            .foregroundStyle(ADEColor.textPrimary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(8)
        .background(ADEColor.warning.opacity(0.12), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
      }
    }
  }

  private var controls: some View {
    VStack(alignment: .leading, spacing: Self.gap) {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 8) {
          Button("Not now", action: decline)
            .buttonStyle(WorkPromptButtonStyle())
          confirmButton
        }
        VStack(spacing: 8) {
          confirmButton
          Button("Not now", action: decline)
            .buttonStyle(WorkPromptButtonStyle(wide: true))
        }
      }
      .disabled(busy)

      HStack(spacing: 10) {
        if !card.alwaysAllowOptions.isEmpty {
          ADEMenu {
            Section(alwaysMenuHeading) {
              ForEach(card.alwaysAllowOptions) { option in
                Button {
                  ADEHaptics.light()
                  Task { await onPick(option.value) }
                } label: {
                  Label(option.label, systemImage: optionSymbol(for: option.value))
                }
              }
            }
            if !card.alwaysAllowNote.isEmpty {
              Section {
                Text(card.alwaysAllowNote)
              }
            }
            Section {
              Button {
                ADEHaptics.light()
                onOpenAlwaysAllowed()
              } label: {
                Label("Always allowed", systemImage: "gearshape")
              }
            }
          } label: {
            HStack(spacing: 4) {
              Text("Always allow")
                .font(.caption.weight(.medium))
              Image(systemName: "chevron.down")
                .font(.caption2.weight(.semibold))
            }
            .foregroundStyle(ADEColor.accentText)
            .padding(.vertical, 4)
            .contentShape(Rectangle())
          }
          .disabled(busy)
          .accessibilityLabel("Always allow options")
        }

        Spacer(minLength: 4)

        Button {
          ADEHaptics.light()
          onOpenAlwaysAllowed()
        } label: {
          HStack(spacing: 3) {
            Text("Always allowed")
              .font(.caption)
            Image(systemName: "chevron.right")
              .font(.caption2.weight(.semibold))
          }
          .foregroundStyle(ADEColor.textMuted)
          .padding(.vertical, 4)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
    }
  }
}
