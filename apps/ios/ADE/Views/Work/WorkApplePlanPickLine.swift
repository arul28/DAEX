import SwiftUI

/// One choice a plan card's pick line offers: an Apple team or a simulator model.
protocol WorkApplePlanPickChoice {
  var id: String { get }
  var label: String { get }
}

extension WorkApplePlanTeam: WorkApplePlanPickChoice {}
extension WorkApplePlanSimulatorChoice: WorkApplePlanPickChoice {}

/// "Apple team: Acme · Change" / "Simulator: iPhone 18 Pro · Change": one quiet
/// line under the plan card's question with a menu of the alternatives. With
/// nothing chosen it reads "Simulator: Choose a model".
struct WorkApplePlanPickLine<Choice: WorkApplePlanPickChoice>: View {
  /// "Apple team", "Simulator".
  let title: String
  let chosen: Choice?
  let choices: [Choice]
  /// The menu's words while nothing is chosen.
  var placeholder: String = "Choose"
  /// What the menu picks, for VoiceOver: "Change …" / "Choose a …".
  let subject: String
  /// VoiceOver's words for the line; nil reads it as shown.
  var spoken: String? = nil
  /// The card's text size, scaled by the card (it clamps its own Dynamic Type).
  let font: Font
  let linkFont: Font
  var disabled: Bool = false
  let onPick: (String) -> Void

  var body: some View {
    HStack(spacing: 6) {
      words
      if chosen != nil {
        Text("·").font(font).foregroundStyle(WorkApplePlanInk.ink3).accessibilityHidden(true)
      }
      ADEMenu {
        ForEach(choices, id: \.id) { choice in
          Button {
            onPick(choice.id)
          } label: {
            if choice.id == chosen?.id { Label(choice.label, systemImage: "checkmark") } else { Text(choice.label) }
          }
        }
      } label: {
        Text(chosen == nil ? placeholder : "Change")
          .font(linkFont)
          .underline(true, color: WorkApplePlanInk.live)
          .foregroundStyle(WorkApplePlanInk.live)
          .fixedSize()
      }
      .disabled(disabled)
      .accessibilityLabel(chosen == nil ? "Choose a \(subject)" : "Change \(subject)")
    }
  }

  @ViewBuilder private var words: some View {
    let line = Group {
      if let chosen {
        Text(title + ": ").foregroundStyle(WorkApplePlanInk.ink2) + Text(chosen.label).foregroundStyle(WorkApplePlanInk.ink).bold()
      } else {
        Text(title + ":").foregroundStyle(WorkApplePlanInk.ink2)
      }
    }
    .font(font)
    .oneLine()
    if let spoken { line.accessibilityLabel(spoken) } else { line }
  }
}
