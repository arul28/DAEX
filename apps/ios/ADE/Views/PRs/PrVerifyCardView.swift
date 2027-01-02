import SwiftUI

/// What the reader opened or closed on a card. A bug is open at first when it
/// is the card's only one.
struct PrVerifyFolds: Equatable {
  private var toggled: Set<String> = []

  func isOpen(_ id: String, atFirst: Bool = false) -> Bool { toggled.contains(id) != atFirst }
  mutating func toggle(_ id: String) { toggled.formSymmetricDifference([id]) }
}

extension PrVerifyPayload {
  /// The card's pill: "Proven 1/2" counts the bugs a script proved.
  var pill: (text: String, color: Color, spoken: String) {
    switch outcome {
    case .bugs(let total, let proven) where proven > 0:
      (isSummary ? "Proven \(proven)/\(total)" : "Proven", ADEColor.dangerTagText,
       isSummary ? "\(proven) of \(total) proven by running the code" : "Proven by running the code")
    case .bugs:
      // Not "Verified": beside the card's name that reads as a pass.
      ("Confirmed", ADEColor.warningText, "Confirmed by reading the code")
    case .clean:
      ("Clean", ADEColor.successText, "No bugs found")
    case .incomplete:
      ("Incomplete", ADEColor.textSecondary, "The review is not complete")
    }
  }
}

/// One DAEX Verify comment as a card: the summary of a review with its bugs, or
/// the one bug a review thread starts with.
struct PrVerifyCardView: View {
  let payload: PrVerifyPayload
  /// When the review was posted, where the page around the card does not say.
  var at: String? = nil
  @Binding var folds: PrVerifyFolds

  private var symbol: (name: String, color: Color) {
    switch payload.outcome {
    case .bugs: ("ladybug.fill", payload.pill.color)
    case .clean: ("checkmark.shield.fill", ADEColor.success)
    case .incomplete: ("exclamationmark.shield", ADEColor.textSecondary)
    }
  }

  private var reviewed: String {
    let time = prCompactRelativeTime(at)
    return "Reviewed \(payload.shortSha)" + (time.isEmpty ? "" : " · \(time)")
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      header
      if !payload.verdict.isEmpty {
        Text(payload.verdict)
          .font(.footnote)
          .foregroundStyle(ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
      }
      ForEach(payload.bugs) { bug in
        Rectangle().fill(ADEKit.rule).frame(height: 1)
        PrVerifyBugView(bug: bug, atFirst: payload.bugs.count == 1, showsTier: payload.isSummary, folds: $folds)
      }
      if payload.unlistedBugs > 0 {
        Text("\(payload.unlistedBugs) more in the run.")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
      }
      if let url = prVerifyRunURL(payload.marker.runId) {
        Rectangle().fill(ADEKit.rule).frame(height: 1)
        // Our own link: Safari would open it, not this app.
        Button { DeepLinkRouter.shared.handle(url) } label: {
          HStack(spacing: 5) {
            Text("Open Verify run")
            Image(systemName: "arrow.up.right").font(.system(size: 10, weight: .bold)).accessibilityHidden(true)
            Spacer(minLength: 0)
          }
          .font(.footnote.weight(.semibold))
          .foregroundStyle(ADEColor.accentText)
          // The tap area reaches into the card's own spacing.
          .contentShape(Rectangle().inset(by: -10))
        }
        .buttonStyle(.plain)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .adeKitCard(padding: 12)
  }

  private var header: some View {
    HStack(spacing: 10) {
      Image(systemName: symbol.name)
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(symbol.color)
        .frame(width: 28, height: 28)
        .background(symbol.color.opacity(0.14), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 1) {
        Text("\(Brand.name) Verify")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        Text(reviewed)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(2)
      }
      Spacer(minLength: 6)
      ADEKitTag(text: payload.pill.text, color: payload.pill.color)
        .accessibilityLabel(payload.pill.spoken)
    }
    .accessibilityElement(children: .combine)
  }
}

/// A symbol and its text. A `Label` in a list takes the list's wide icon column.
private func prVerifyLabel(_ text: String, _ symbol: String) -> some View {
  HStack(alignment: .firstTextBaseline, spacing: 5) {
    Image(systemName: symbol).accessibilityHidden(true)
    Text(text)
  }
}

/// One bug: what and where, and under it why, the proof and the answer.
private struct PrVerifyBugView: View {
  let bug: PrVerifyBug
  let atFirst: Bool
  let showsTier: Bool
  @Binding var folds: PrVerifyFolds
  @ObservedObject private var feedback = VerifyFeedbackStore.shared

  private var severityColor: Color {
    switch bug.severity {
    case .critical: ADEColor.dangerText
    case .high: ADEColor.warningText
    case .medium: ADEColor.textSecondary
    }
  }

  private var isIntended: Bool { bug.ref.map(feedback.intended.contains) ?? false }

  var body: some View {
    let open = folds.isOpen(bug.id, atFirst: atFirst)
    VStack(alignment: .leading, spacing: 10) {
      Button {
        withAnimation(.snappy(duration: 0.2)) { folds.toggle(bug.id) }
      } label: {
        HStack(alignment: .top, spacing: 8) {
          VStack(alignment: .leading, spacing: 4) {
            Text(bug.title)
              .font(.footnote.weight(.semibold))
              .foregroundStyle(isIntended ? ADEColor.textSecondary : ADEColor.textPrimary)
              .multilineTextAlignment(.leading)
              .lineLimit(open ? nil : 3)
              .fixedSize(horizontal: false, vertical: true)
            details
          }
          Spacer(minLength: 0)
          Image(systemName: "chevron.right")
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
            .rotationEffect(.degrees(open ? 90 : 0))
            .padding(.top, 3)
            .accessibilityHidden(true)
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityValue(open ? "Expanded" : "Collapsed")
      if open { expanded }
    }
  }

  /// The place goes under the severity where the two do not fit on one line.
  private var details: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 6) {
        labels
        place.fixedSize()
      }
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 6) { labels }
        place
      }
    }
  }

  @ViewBuilder
  private var place: some View {
    if let location = bug.location { ADEKitChip(symbol: nil, text: location, mono: true) }
  }

  @ViewBuilder
  private var labels: some View {
    Text(bug.severity.rawValue.adeSentenceCased)
      .font(.caption.weight(.semibold))
      .foregroundStyle(severityColor)
      .fixedSize()
    if showsTier {
      Text(bug.tier == .proven ? "Proven" : "Confirmed")
        .font(.caption)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize()
    }
  }

  @ViewBuilder
  private var expanded: some View {
    if let explanation = bug.explanation {
      Text(explanation)
        .font(.footnote)
        .foregroundStyle(ADEColor.textPrimary)
        .fixedSize(horizontal: false, vertical: true)
        .textSelection(.enabled)
    }
    ForEach(Array(bug.media.enumerated()), id: \.offset) { _, media in
      PrVerifyMediaView(media: media)
    }
    proof
    if let ref = bug.ref { answer(ref) }
  }

  @ViewBuilder
  private var proof: some View {
    if bug.tier == .verifiedStatic {
      prVerifyLabel("Confirmed by reading the code. No script was run.", "eye")
        .font(.caption)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
    } else {
      VStack(alignment: .leading, spacing: 6) {
        // What PROVEN means (`verifyTypes.ts`): four runs that agree.
        result("With this pull request", "Failed 2 of 2", "xmark.circle.fill", ADEColor.danger)
        result("Without it", "Passed 2 of 2", "checkmark.circle.fill", ADEColor.success)
        if bug.script != nil || bug.scriptNote != nil || bug.output != nil { repro }
      }
    }
  }

  private func result(_ title: String, _ value: String, _ symbol: String, _ color: Color) -> some View {
    HStack(spacing: 6) {
      Image(systemName: symbol).font(.system(size: 11, weight: .semibold)).foregroundStyle(color).accessibilityHidden(true)
      Text(title).foregroundStyle(ADEColor.textSecondary)
      Spacer(minLength: 6)
      Text(value).foregroundStyle(ADEColor.textPrimary)
    }
    .font(.caption)
    .accessibilityElement(children: .combine)
  }

  @ViewBuilder
  private var repro: some View {
    let id = "repro:\(bug.id)"
    let open = folds.isOpen(id)
    Button {
      withAnimation(.snappy(duration: 0.2)) { folds.toggle(id) }
    } label: {
      HStack(spacing: 5) {
        Text(bug.script == nil && bug.scriptNote == nil ? "Output" : bug.output == nil ? "Script" : "Script and output")
        Image(systemName: "chevron.right")
          .font(.system(size: 9, weight: .bold))
          .rotationEffect(.degrees(open ? 90 : 0))
          .accessibilityHidden(true)
        Spacer(minLength: 0)
      }
      .font(.caption.weight(.semibold))
      .foregroundStyle(ADEColor.accentText)
      .frame(minHeight: 28)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityValue(open ? "Expanded" : "Collapsed")
    if open {
      if let script = bug.script { code("Script", script) }
      if let note = bug.scriptNote {
        Text(note)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      if let command = bug.command { code("Run it with", command) }
      if let output = bug.output { code("Output with this pull request", output) }
    }
  }

  private func code(_ title: String, _ text: String) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(title).font(.caption).foregroundStyle(ADEColor.textSecondary)
      ScrollView(.horizontal, showsIndicators: false) {
        Text(verbatim: text)
          .font(.adeMono(11))
          .foregroundStyle(ADEColor.textPrimary)
          .textSelection(.enabled)
          .fixedSize()
          .padding(8)
      }
      .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
  }

  @ViewBuilder
  private func answer(_ ref: PrVerifyFindingRef) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        if isIntended {
          prVerifyLabel("Marked as intended", "checkmark")
            .font(.caption.weight(.medium))
            .foregroundStyle(ADEColor.textSecondary)
        }
        ADEKitActionButton(
          title: isIntended ? "Undo" : "Intended behavior",
          symbol: isIntended ? "arrow.uturn.backward" : "checkmark.circle"
        ) {
          let value = !isIntended
          ADEHaptics.light()
          Task {
            await feedback.setIntended(value, for: ref)
            if feedback.errors[ref] != nil { ADEHaptics.error() }
          }
        }
        .accessibilityLabel(isIntended ? "Undo intended behavior" : "Intended behavior")
        .disabled(feedback.sending.contains(ref))
      }
      if let error = feedback.errors[ref] {
        Text(error)
          .font(.caption)
          .foregroundStyle(ADEColor.dangerText)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .task(id: ref) { await feedback.restore(runId: ref.runId) }
  }
}

/// A picture or a recording that shows the bug. GitHub media and DAEX's hosted
/// `/pr-proof/` objects load inline; any other URL stays a link.
private struct PrVerifyMediaView: View {
  let media: PrDescriptionMedia

  var body: some View {
    if prIsVerifyProofMediaURL(media.url.absoluteString) {
      PrDescriptionMediaView(media: media)
    } else {
      Link(destination: media.url) {
        prVerifyLabel(media.label.isEmpty ? "Open proof" : media.label, media.kind == .video ? "play.rectangle" : "photo")
          .font(.footnote)
          .foregroundStyle(ADEColor.accentText)
          .frame(minHeight: 32, alignment: .leading)
      }
    }
  }
}
