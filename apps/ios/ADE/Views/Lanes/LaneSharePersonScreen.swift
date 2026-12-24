import SwiftUI
import UIKit

// One person's screen in the Share sheet (`LaneShareSheet.swift`): who they
// are and whether they are here, their role on the spring selector, every
// right, the end date and Stop sharing.

// MARK: - One person

struct LaneSharePersonScreen: View {
  @Bindable var model: LaneShareSheetModel
  @State private var currentGrantId: String
  @Environment(\.dismiss) private var dismiss
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  /// This screen's own "Stop sharing?", apart from the list's swipe.
  @State private var pendingRevoke: LaneShareGivenEntry?

  init(model: LaneShareSheetModel, grantId: String) {
    self.model = model
    _currentGrantId = State(initialValue: grantId)
  }

  var body: some View {
    Group {
      if let entry = model.share(currentGrantId) {
        content(entry)
      } else {
        ADEEmptyStateView(symbol: "person.crop.circle.badge.xmark", title: "Access removed", message: "This person no longer has access to this lane.")
      }
    }
    .navigationTitle("Access")
    .navigationBarTitleDisplayMode(.inline)
    .laneShareRevokeConfirmation($pendingRevoke, model: model, sync: syncService, onRevoked: { dismiss() })
  }

  private var reveal: Animation {
    reduceMotion ? .easeInOut(duration: 0.15) : LaneShareMotion.reveal
  }

  private func binding(_ entry: LaneShareGivenEntry) -> Binding<LaneShareRights> {
    Binding(
      get: { model.shownRights(entry) },
      set: { model.setEdit($0, for: entry) }
    )
  }

  private func content(_ entry: LaneShareGivenEntry) -> some View {
    let editable = model.canEdit(entry)
    let pending = model.isRevokePending(entry)
    let disabled = !editable || model.isBusy
    let rights = binding(entry)
    let startsWork = model.target.isPrimary && rights.wrappedValue.startsAgentWork
    let dirty = model.isDirty(entry)
    return List {
      Section {
        hero(entry, access: rights.wrappedValue.accessTitle)
          .listRowBackground(Color.clear)
          .listRowInsets(EdgeInsets(top: 2, leading: 0, bottom: 4, trailing: 0))
      }

      if hasFacts(entry) || note(entry, editable: editable) != nil {
        Section {
          facts(entry)
          if let note = note(entry, editable: editable) {
            Text(note)
              .font(.system(size: 13))
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
              .adeSettingsListRow()
          }
        }
      }

      Section {
        VStack(alignment: .leading, spacing: 12) {
          LaneShareAccessPicker(rights: rights, disabled: disabled)
          LaneShareRiskLine(rights: rights.wrappedValue)
          if startsWork {
            LaneShareMainCheckoutWarning()
              .transition(.opacity.combined(with: .move(edge: .top)))
          }
        }
        .animation(reveal, value: startsWork)
        .adeSettingsListRow(insets: EdgeInsets(top: 12, leading: ADEKit.inset, bottom: 12, trailing: ADEKit.inset))
        LaneShareMoreOptionsLink(rights: rights, cliTyping: model.cliTyping, disabled: disabled)
          .adeSettingsListRow()
        if let formError = model.formError {
          Label(formError, systemImage: "exclamationmark.triangle.fill")
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.warningText)
            .fixedSize(horizontal: false, vertical: true)
            .adeSettingsListRow()
        }
      } header: {
        ADESettingsHeader("Change access")
      }

      if editable {
        Section {
          Button {
            model.save(entry, sync: syncService)
          } label: {
            HStack(spacing: 8) {
              if model.busy == "save" {
                ProgressView().controlSize(.small).tint(.white)
              } else {
                Image(systemName: dirty ? "checkmark" : "checkmark.circle")
                  .font(.system(size: 14, weight: .semibold))
                  .contentTransition(.symbolEffect(.replace))
              }
              Text(dirty ? "Save changes" : "Saved")
                .contentTransition(.interpolate)
            }
          }
          .buttonStyle(LaneShareTactileButtonStyle(prominent: dirty, wide: true))
          .disabled(!dirty || model.isBusy)
          .animation(LaneShareMotion.select, value: dirty)
          .listRowBackground(Color.clear)
          .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
        }
      }

      Section {
        let hasEmail = !(entry.receiverEmail?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        if entry.local && !pending && hasEmail && (entry.state == "pending" || entry.inviteExpired()) {
          ADESettingsActionRow(title: "Resend invite", symbol: "envelope.arrow.triangle.branch", disabled: model.isBusy || model.blocked) {
            Task {
              if let sentGrantId = await model.resend(entry, sync: syncService) {
                currentGrantId = sentGrantId
              }
            }
          }
          .adeSettingsListRow(insets: EdgeInsets())
        }
        if let link = entry.link, entry.isLive {
          ADESettingsActionRow(title: "Copy invite link", symbol: "link") {
            UIPasteboard.general.string = link
            ADEHaptics.success()
            model.toast = ADEToastMessage(text: "Invite link copied", kind: .success)
          }
          .adeSettingsListRow(insets: EdgeInsets())
        }
        if entry.isLive && entry.local {
          ADESettingsActionRow(title: pending ? "Retry stop sharing" : "Stop sharing", symbol: "person.crop.circle.badge.xmark", destructive: true, disabled: model.isBusy || model.blocked) {
            pendingRevoke = entry
          }
          .adeSettingsListRow(insets: EdgeInsets())
        }
      }
    }
    .adeSettingsList()
    .refreshable { await model.load(sync: syncService) }
  }

  /// The person, centred: their monogram (a breathing ring while here), name,
  /// address, state and role in its hue.
  private func hero(_ entry: LaneShareGivenEntry, access: String) -> some View {
    let pending = model.isRevokePending(entry)
    let state = pending ? (text: "Removed here", tone: LaneShareTone.warn) : entry.stateLabel()
    let here = entry.isHereNow && !pending
    return VStack(spacing: 12) {
      LaneShareMonogramView(
        name: StreamerMode.participant(entry.displayName),
        seed: entry.monogramSeed,
        size: 64,
        here: here,
        pending: entry.state == "pending",
        ringed: true
      )
      .padding(.top, 6)
      VStack(spacing: 3) {
        Text(StreamerMode.participant(entry.displayName))
          .font(.system(size: 20, weight: .semibold))
          .tracking(-0.3)
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
          .truncationMode(.middle)
        if let address = address(entry), !StreamerMode.hidesAddress(address) {
          Text(address)
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
            .truncationMode(.middle)
        }
      }
      HStack(spacing: 8) {
        if here {
          HStack(spacing: 6) {
            LaneSharePresenceDot(size: 6)
            Text("Here now")
              .font(.system(size: 12, weight: .semibold))
              .foregroundStyle(ADEColor.successText)
          }
          .padding(.horizontal, 9)
          .padding(.vertical, 4)
          .background(Capsule().fill(ADEColor.success.opacity(0.12)))
        } else {
          ADESettingsStatus(text: state.text, tone: state.tone.kitTone)
        }
        LaneShareRoleBadge(title: access, emphasized: access == LaneShareRole.collaborate.title, showsSymbol: true)
          .animation(LaneShareMotion.select, value: access)
      }
    }
    .frame(maxWidth: .infinity)
    .accessibilityElement(children: .combine)
  }

  /// The address under the name, when the name is not already it.
  private func address(_ entry: LaneShareGivenEntry) -> String? {
    let candidates = [entry.receiverEmail, entry.receiverGithubLogin.map { "@\($0)" }]
    return candidates.compactMap { $0 }.first { $0 != entry.displayName && !$0.isEmpty }
  }

  private func hasFacts(_ entry: LaneShareGivenEntry) -> Bool {
    entry.endsAt != nil || entry.usageText != nil || entry.usage?.messagesLeftToday != nil || entry.createdBy == "agent"
  }

  /// End date, messages and who made it, each its own quiet row.
  @ViewBuilder
  private func facts(_ entry: LaneShareGivenEntry) -> some View {
    if hasFacts(entry) {
      VStack(alignment: .leading, spacing: 9) {
        fact("Ends", entry.endsAt == nil ? "No end date" : laneShareEndText(entry.endsAt).replacingOccurrences(of: "Ends ", with: ""))
        if let usage = entry.usageText { fact("Messages", usage) }
        if let left = entry.usage?.messagesLeftToday { fact("Left today", "\(left)") }
        if entry.createdBy == "agent" { fact("Made by", "Agent (\(LaneSharePreset.watch.title))") }
      }
      .adeSettingsListRow()
    }
  }

  private func fact(_ title: String, _ value: String) -> some View {
    HStack(alignment: .firstTextBaseline) {
      Text(title)
        .font(.system(size: 13.5))
        .foregroundStyle(ADEColor.textSecondary)
      Spacer(minLength: 8)
      Text(value)
        .font(.system(size: 13.5, weight: .medium))
        .monospacedDigit()
        .foregroundStyle(ADEColor.textPrimary)
        .multilineTextAlignment(.trailing)
    }
    .accessibilityElement(children: .combine)
  }

  /// One plain line about the share's state, when it needs saying (`selectedNoteText`).
  private func note(_ entry: LaneShareGivenEntry, editable: Bool) -> String? {
    if model.isRevokePending(entry) {
      return "Removed on \(model.target.machine.name). Directory sync pending — stop sharing again to finish."
    }
    if entry.laneState == "missing" { return "Lane was deleted, so sharing ended." }
    if !entry.local { return "Shared from another computer. Manage it there." }
    if entry.needsRights { return "\(model.target.machine.name) has no permissions saved for this share. Save access or stop sharing." }
    if entry.laneState == "archived" { return "Lane is archived, so sharing is paused. Unarchive to resume." }
    if editable && model.editIsStale(entry) { return "Access changed elsewhere. Only your edits will be saved." }
    if entry.isHereNow && editable { return "Connected now. Changes apply to their next action." }
    return nil
  }
}
