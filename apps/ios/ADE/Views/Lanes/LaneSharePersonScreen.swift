import SwiftUI
import UIKit

// One person's screen in the Share sheet (`LaneShareSheet.swift`): their
// role, every right, the end date and Stop sharing.

// MARK: - One person

struct LaneSharePersonScreen: View {
  @Bindable var model: LaneShareSheetModel
  @State private var currentGrantId: String
  @Environment(\.dismiss) private var dismiss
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
        ADEEmptyStateView(symbol: "person.crop.circle.badge.xmark", title: "No longer shared", message: "This person has no access to the lane now.")
      }
    }
    .navigationTitle(model.share(currentGrantId)?.guestLabel() ?? "Guest")
    .navigationBarTitleDisplayMode(.inline)
    .laneShareRevokeConfirmation($pendingRevoke, model: model, sync: syncService, onRevoked: { dismiss() })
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
    return List {
      Section {
        factsRow(entry)
        if let note = note(entry, editable: editable) {
          Text(note)
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
            .adeSettingsListRow()
        }
      }

      Section {
        LaneShareAccessPicker(rights: rights, disabled: disabled)
          .adeSettingsListRow()
        LaneShareRiskLine(rights: rights.wrappedValue)
          .adeSettingsListRow()
        LaneShareMoreOptionsLink(rights: rights, cliTyping: model.cliTyping, disabled: disabled)
          .adeSettingsListRow()
        if let formError = model.formError {
          Label(formError, systemImage: "exclamationmark.triangle.fill")
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.warning)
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
              if model.busy == "save" { ProgressView().controlSize(.small).tint(.white) }
              Text("Save changes")
            }
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
          .disabled(!model.isDirty(entry) || model.isBusy)
          .listRowBackground(Color.clear)
          .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
        }
      }

      Section {
        if entry.local && !pending && (entry.state == "pending" || entry.inviteExpired()) {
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
            model.toast = ADEToastMessage(text: "Invite link copied", kind: .success)
          }
          .adeSettingsListRow(insets: EdgeInsets())
        }
        if entry.isLive && entry.local {
          ADESettingsActionRow(title: pending ? "Stop sharing again" : "Stop sharing", symbol: "person.crop.circle.badge.xmark", destructive: true, disabled: model.isBusy || model.blocked) {
            pendingRevoke = entry
          }
          .adeSettingsListRow(insets: EdgeInsets())
        }
      }
    }
    .adeSettingsList()
    .refreshable { await model.load(sync: syncService) }
  }

  /// State (here now), access, end date and messages left today. The
  /// email is the screen's title.
  private func factsRow(_ entry: LaneShareGivenEntry) -> some View {
    let state = model.isRevokePending(entry) ? (text: "Removed here", tone: LaneShareTone.warn) : entry.stateLabel()
    return VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text("State")
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
        Spacer(minLength: 8)
        ADESettingsStatus(text: state.text, tone: state.tone.kitTone)
      }
      .accessibilityElement(children: .combine)
      VStack(alignment: .leading, spacing: 6) {
        fact("Access", entry.accessTitle)
        fact("Ends", entry.endsAt == nil ? "No end date" : laneShareEndText(entry.endsAt).replacingOccurrences(of: "Ends ", with: ""))
        if let usage = entry.usageText { fact("Messages", usage) }
        if let left = entry.usage?.messagesLeftToday { fact("Left today", "\(left)") }
        if entry.createdBy == "agent" { fact("Made by", "An agent (a \(LaneSharePreset.watch.title) share)") }
      }
    }
    .adeSettingsListRow()
  }

  private func fact(_ title: String, _ value: String) -> some View {
    HStack {
      Text(title)
        .font(.system(size: 13))
        .foregroundStyle(ADEColor.textSecondary)
      Spacer(minLength: 8)
      Text(value)
        .font(.system(size: 13))
        .foregroundStyle(ADEColor.textPrimary)
        .multilineTextAlignment(.trailing)
    }
    .accessibilityElement(children: .combine)
  }

  /// One plain line about the share's state, when it needs saying (`selectedNoteText`).
  private func note(_ entry: LaneShareGivenEntry, editable: Bool) -> String? {
    if model.isRevokePending(entry) {
      return "Removed on \(model.target.machine.name), but the account directory has not recorded it yet. Stop sharing again to finish."
    }
    if entry.laneState == "missing" { return "The lane was deleted, so the share ended." }
    if !entry.local { return "This share was made on another computer. Change it there." }
    if entry.needsRights { return "\(model.target.machine.name) holds no rights for this share, so they get nothing. Save access here, or stop sharing." }
    if entry.laneState == "archived" { return "The lane is archived, so the share is paused. Unarchive the lane to resume it." }
    if editable && model.editIsStale(entry) { return "Access changed elsewhere. Only your changes are saved on top of it." }
    if entry.isHereNow && editable { return "Here now. A change applies to their next action." }
    return nil
  }
}
