import SwiftUI

// The agent's per-message actions (desktop `shared/composerMessageActions.ts`,
// read here from the generated `WorkMessageActionsCatalog`): features DAEX has
// its own screens for, started the way the agent starts them. Each is text in
// the draft, a leading command (`/swarm `) or a keyword anywhere (`ultracode`),
// so the draft is the only state, typing the command by hand turns the action
// on, and sending clears it. The model picker's footer offers them.

struct WorkMessageAction: Identifiable {
  let id: String
  let label: String
  let description: String
  let trigger: WorkMessageActionsCatalog.Trigger
  /// Shown but not usable here: the reason, in place of the description.
  let unavailableReason: String?
  /// On for every message by the chat's effort: why it cannot be switched off here.
  let lockedReason: String?

  var symbol: String { workMessageActionSymbols[id] ?? "bolt" }

  var tint: Color {
    let rgb = workMessageActionColors[id] ?? (161, 161, 170)
    return Color(red: rgb.0 / 255, green: rgb.1 / 255, blue: rgb.2 / 255)
  }
}

private let workMessageActionSymbols: [String: String] = [
  "ultrathink": "brain",
  "swarm": "person.3.fill",
  "boost": "bolt.fill",
  "teamwork": "person.2.wave.2.fill",
  "workflow": "arrow.triangle.branch",
  "batch": "square.stack.3d.up.fill",
  "review": "magnifyingglass",
  "goal": "scope",
]

/// The desktop chips' colours (`MessageActionChips.tsx`).
private let workMessageActionColors: [String: (Double, Double, Double)] = [
  "ultrathink": (217, 70, 239),
  "swarm": (56, 189, 248),
  "boost": (251, 146, 60),
  "teamwork": (45, 212, 191),
  "workflow": (192, 132, 252),
  "batch": (129, 140, 248),
  "review": (163, 230, 53),
  "goal": (52, 211, 153),
]

/// The actions for a chat's agent, in the order the menu shows them. Claude
/// chats get Ultrathink first, the keyword Claude Code reads on any message.
func workMessageActions(provider: String, effort: String) -> [WorkMessageAction] {
  let key = provider.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  let effortKey = effort.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  let rows = WorkMessageActionsCatalog.actions[key] ?? []
  let ultrathink: [WorkMessageAction] = key == "claude"
    ? [WorkMessageAction(id: "ultrathink", label: "Ultrathink", description: "Reasons extra hard on this message.",
                         trigger: .keyword("ultrathink"), unavailableReason: nil, lockedReason: nil)]
    : []
  return ultrathink + rows.map { row in
    let lock = WorkMessageActionsCatalog.effortLocks.first {
      $0.provider == key && $0.id == row.id && $0.effort == effortKey
    }
    return WorkMessageAction(id: row.id, label: row.label, description: row.description, trigger: row.trigger,
                             unavailableReason: row.unavailableReason, lockedReason: lock?.reason)
  }
}

// MARK: - Draft text (the desktop's `setMessageActionInDraft` rules)

private func workLeadingCommandRange(_ command: String, in draft: String) -> Range<String.Index>? {
  let pattern = "^\\s*" + NSRegularExpression.escapedPattern(for: command) + "(?=\\s|$)"
  return draft.range(of: pattern, options: [.regularExpression, .caseInsensitive])
}

/// The keyword as a word of its own: never inside `ultracode-style` or
/// `xultracode`. "ultrathink" keeps Claude Code's own rule (a plain word
/// boundary), the same as the desktop's Ultrathink switch.
private func workKeywordPattern(_ keyword: String) -> String {
  let escaped = NSRegularExpression.escapedPattern(for: keyword)
  return keyword == "ultrathink" ? "\\b" + escaped + "\\b" : "(?<![\\w-])" + escaped + "(?![\\w-])"
}

/// Whether a chat's model reads "ultrathink": any chat but a custom harness,
/// and a harness that runs a Claude (Anthropic) model.
func workModelReadsUltrathink(runsHarness: Bool, modelId: String) -> Bool {
  !runsHarness
    || modelId.range(of: "(^|[/\\s_-])(claude|anthropic)($|[/\\s_.-])", options: [.regularExpression, .caseInsensitive]) != nil
}

/// Whether the draft already carries the action (typed or added by its toggle).
func workDraftHasMessageAction(_ draft: String, _ action: WorkMessageAction) -> Bool {
  switch action.trigger {
  case .command(let command):
    return workLeadingCommandRange(command, in: draft) != nil
  case .keyword(let keyword):
    return draft.range(of: workKeywordPattern(keyword), options: [.regularExpression, .caseInsensitive]) != nil
  }
}

/// The draft with the action added or removed: a command goes first and
/// replaces another action's command; a keyword goes first, or at the end when
/// a command starts the draft. Nothing else in the draft moves.
func workSetMessageAction(_ draft: String, _ action: WorkMessageAction, enabled: Bool, all: [WorkMessageAction]) -> String {
  switch action.trigger {
  case .command(let command):
    if let range = workLeadingCommandRange(command, in: draft) {
      guard !enabled else { return draft }
      var rest = Substring(draft[range.upperBound...])
      rest = rest.drop(while: { $0 == " " || $0 == "\t" })
      if rest.first == "\n" { rest = rest.dropFirst() }
      return String(rest)
    }
    guard enabled else { return draft }
    var rest = draft
    for other in all {
      guard case .command(let otherCommand) = other.trigger,
            let range = workLeadingCommandRange(otherCommand, in: rest) else { continue }
      rest = String(rest[range.upperBound...])
      break
    }
    rest = String(rest.drop(while: { $0.isWhitespace }))
    return rest.isEmpty ? "\(command) " : "\(command) \(rest)"
  case .keyword(let keyword):
    if !enabled {
      return draft.replacingOccurrences(of: workKeywordPattern(keyword) + ":?[ \\t]?", with: "",
                                        options: [.regularExpression, .caseInsensitive])
    }
    if workDraftHasMessageAction(draft, action) { return draft }
    if draft.drop(while: { $0.isWhitespace }).hasPrefix("/") {
      return draft.last?.isWhitespace == true ? draft + keyword : "\(draft) \(keyword)"
    }
    return "\(keyword) \(draft)"
  }
}

// MARK: - The model picker footer's control

/// A composer's draft the actions edit: an open chat's composer, or a new
/// chat's first message.
protocol WorkMessageActionsDraft: ObservableObject {
  var text: String { get set }
}

extension WorkChatComposerDraftState: WorkMessageActionsDraft {}

/// A new chat's first message. The start screen keeps it, so the model
/// picker's actions and the composer edit the same text.
final class WorkNewChatFirstMessage: ObservableObject, WorkMessageActionsDraft {
  @Published var text = ""
}

/// Beside effort and Fast in the model picker's footer: it names the action
/// that is on, in its colour, and opens the actions as toggles. The caller
/// passes the chat's own agent and effort, not the picker's unsaved choice.
struct WorkMessageActionsMenuButton<Draft: WorkMessageActionsDraft>: View {
  let provider: String
  let effort: String
  /// A side chat (a read-only helper) offers Ultrathink only.
  var ultrathinkOnly = false
  /// False when the chat's harness runs a model that does not read "ultrathink".
  var readsUltrathink = true
  @ObservedObject var draftState: Draft

  var body: some View {
    let actions = workMessageActions(provider: provider, effort: effort).filter {
      $0.id == "ultrathink" ? readsUltrathink : !ultrathinkOnly
    }
    if actions.contains(where: { $0.unavailableReason == nil }) {
      let named = actions.first { $0.lockedReason == nil && $0.id != "ultrathink" && workDraftHasMessageAction(draftState.text, $0) }
      ADEMenu {
        Section("For this message") {
          ForEach(actions) { action in
            Toggle(isOn: Binding(
              get: { action.lockedReason != nil || workDraftHasMessageAction(draftState.text, action) },
              set: { draftState.text = workSetMessageAction(draftState.text, action, enabled: $0, all: actions) }
            )) {
              Label {
                Text(action.label)
                Text(action.unavailableReason ?? action.lockedReason ?? action.description)
              } icon: {
                Image(systemName: action.symbol)
              }
            }
            .disabled(action.unavailableReason != nil || action.lockedReason != nil)
          }
        }
      } label: {
        HStack(spacing: 3) {
          Image(systemName: named?.symbol ?? "bolt.circle")
            .font(.system(size: 10, weight: .bold))
          Text(named?.label ?? "Actions")
            .font(.caption2.weight(.semibold))
            .lineLimit(1)
        }
        .foregroundStyle(named?.tint ?? ADEColor.textSecondary)
        .padding(.horizontal, 7)
        .padding(.vertical, 4)
        .background((named?.tint.opacity(0.14)) ?? ADEColor.surfaceBackground.opacity(0.5), in: Capsule(style: .continuous))
        .overlay(Capsule(style: .continuous).stroke((named?.tint.opacity(0.4)) ?? ADEColor.glassBorder, lineWidth: 0.75))
        .contentShape(Capsule(style: .continuous))
      }
      .accessibilityLabel(named.map { "Actions for this message: \($0.label) is on" } ?? "Actions for this message")
    }
  }
}
