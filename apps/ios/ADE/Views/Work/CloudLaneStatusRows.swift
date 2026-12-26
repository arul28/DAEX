import SwiftUI

// MARK: - The sheet's rows and state cards

/// A state the sheet can't show the computer's card for: a failed wake, a
/// refusal, a deleted computer, or no answer from DAEX Cloud.
enum CloudLaneStateCardKind: Equatable {
  case wakeFailed(String)
  case refused(String)
  case deleted
  case offline
}

/// That state's card in `CloudLaneStatusSheet`: its line, a hairline and one
/// action. Internal so the DEBUG preview draws the same card.
struct CloudLaneStateCard: View {
  let kind: CloudLaneStateCardKind
  let action: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .top, spacing: 12) {
        // The Dusk card's mark: a tinted tile, warm for trouble, violet otherwise.
        Image(systemName: tileSymbol)
          .font(.body.weight(.semibold))
          .foregroundStyle(warns ? ADEColor.warning : CloudBrandColor.mark)
          .frame(width: 36, height: 36)
          .background((warns ? ADEColor.warning : CloudBrandColor.violet).opacity(0.14), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 2) {
          Text(line.text)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
          if let detail = line.detail {
            Text(detail)
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        .accessibilityElement(children: .combine)
      }
      .padding(ADEKit.inset)
      ADESettingsHairline()
      CloudLaneActionRow(title: actionTitle, symbol: actionSymbol, action: action)
    }
    .adeKitCard(padding: nil)
    .overlay(alignment: .leading) {
      // A thin Dusk edge on the card's leading side, warm for trouble.
      UnevenRoundedRectangle(topLeadingRadius: ADEKit.radius, bottomLeadingRadius: ADEKit.radius, style: .continuous)
        .fill(warns ? AnyShapeStyle(ADEColor.warning) : AnyShapeStyle(LinearGradient(colors: [CloudBrandColor.violet, CloudBrandColor.rose], startPoint: .top, endPoint: .bottom)))
        .frame(width: 3)
        .accessibilityHidden(true)
    }
    .clipShape(RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous))
  }

  private var warns: Bool { line.tone == .warn || line.tone == .crit }

  private var tileSymbol: String {
    switch kind {
    case .wakeFailed: return "exclamationmark.icloud"
    case .refused: return "hand.raised"
    case .deleted: return "icloud.slash"
    case .offline: return "wifi.exclamationmark"
    }
  }

  private var line: CloudLaneStatusLine {
    switch kind {
    case .wakeFailed(let message):
      return CloudLaneStatusLine(key: "wake-failed", text: message, tone: .warn)
    case .refused(let message):
      return CloudLaneStatusLine(key: "refused", text: message, tone: .warn)
    case .deleted:
      return CloudLaneStatusLine(
        key: "deleted",
        text: "Computer was deleted",
        detail: "Your lane and chats stay here. Send a message in this chat to start a new \(Brand.cloudName) computer."
      )
    case .offline:
      return CloudLaneStatusLine(
        key: "offline",
        text: "Couldn't reach \(Brand.cloudName)",
        tone: .warn,
        detail: "Check your connection and try again."
      )
    }
  }

  private var actionTitle: String {
    switch kind {
    case .wakeFailed, .offline: return "Try again"
    case .refused, .deleted: return "\(Brand.cloudName) page"
    }
  }

  private var actionSymbol: String {
    switch kind {
    case .wakeFailed, .offline: return "arrow.clockwise"
    case .refused, .deleted: return "arrow.up.forward.app"
    }
  }
}

/// One status line: its mark, its sentence and its quieter detail.
struct CloudLaneStatusLineRow: View {
  let line: CloudLaneStatusLine

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Image(systemName: Self.symbol(line))
        .font(.caption.weight(.semibold))
        .foregroundStyle(Self.toneColor(line.tone) ?? ADEColor.textMuted)
        .frame(width: 16)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 1) {
        Text(line.text)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
        if let detail = line.detail {
          Text(detail)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
    }
    .accessibilityElement(children: .combine)
  }

  /// A line's mark: trouble first, then the lane's move or setup, its work on GitHub, the disk, credits.
  static func symbol(_ line: CloudLaneStatusLine) -> String {
    if line.tone == .warn || line.tone == .crit { return "exclamationmark.triangle.fill" }
    switch line.key {
    case "job", "setup": return "icloud"
    case "borrowed": return "info.circle"
    case "work": return "checkmark.circle.fill"
    case "disk": return "internaldrive"
    case "credits": return "circle.hexagongrid"
    default: return "waveform.path.ecg"
    }
  }

  static func toneColor(_ tone: CloudLaneStatusLine.Tone?) -> Color? {
    switch tone {
    case .ok?: return ADEColor.success
    case .warn?: return ADEColor.warning
    case .crit?: return ADEColor.danger
    case nil: return nil
    }
  }
}

/// One of the sheet's action rows: a mark, a title, the row's tap.
struct CloudLaneActionRow: View {
  let title: String
  let symbol: String
  var tone: ADEKitTone = .neutral
  var hint: String? = nil
  var disabled = false
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 12) {
        Image(systemName: symbol)
          .font(.body.weight(.medium))
          .foregroundStyle(tone == .neutral ? ADEColor.textSecondary : tone.color)
          .frame(width: 24)
          .accessibilityHidden(true)
        Text(title)
          .font(.body)
          .foregroundStyle(tone == .crit ? ADEColor.danger : ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 10)
      .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
    }
    .buttonStyle(ADEKitRowButtonStyle())
    .disabled(disabled)
    .accessibilityHint(hint ?? "")
  }
}

/// The Cloud Mac a "View screen" opened, by its DAEX Cloud id.
struct CloudMacScreenTarget: Identifiable, Equatable {
  let id: String
}

/// The files git ignores on a computer (`.env` and the like): a delete loses them.
struct CloudIgnoredFilesCard: View {
  let ignored: CloudPhoneAccount.IdleCleanup.IgnoredFiles?

  var body: some View {
    if let ignored, !ignored.paths.isEmpty {
      let limit = CloudMachineCardLimits.listedFiles
      VStack(alignment: .leading, spacing: 8) {
        Text("Files git ignores").font(.subheadline.weight(.semibold)).foregroundStyle(ADEColor.textPrimary)
        Text("They aren't on GitHub, so deleting the computer loses them.")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        ForEach(Array(ignored.paths.prefix(limit).enumerated()), id: \.offset) { _, path in
          Text(path).font(.adeMono(12)).foregroundStyle(ADEColor.textPrimary).lineLimit(1).truncationMode(.middle)
        }
        let more = ignored.more + max(0, ignored.paths.count - limit)
        if more > 0 {
          Text("And \(more) more").font(.caption).foregroundStyle(ADEColor.textMuted)
        }
      }
      .adeKitCard()
    }
  }
}
