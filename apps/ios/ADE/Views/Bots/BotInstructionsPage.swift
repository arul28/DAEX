import SwiftUI
import UIKit

// MARK: - Instructions

struct BotInstructionsPage: View {
  let bot: BotSummary
  let home: BotHomeView
  @ObservedObject var model: BotPageModel
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @State private var error: String?
  @State private var promptExpanded = false
  @State private var promptPreview: CtoSystemPromptPreview?
  @State private var promptLoading = false
  @State private var promptError: String?
  @State private var copiedPrompt = false

  var body: some View {
    ADESettingsPage(title: BotSettingsRoute.instructions.title, subtitle: BotSettingsRoute.instructions.subtitle) {
      if let line = botHomePartsLine(bot, home: home) {
        ADESettingsNotice(message: line, tone: .neutral)
      } else if home.resting {
        BotWakeLine(bot: bot) { await model.loadIdentity(bot, sync: syncService) }
      } else {
        ADESettingsSection("Standing instructions", hint: "Read on every turn") {
          // Fills once this page read the identity; nil keeps it locked till
          // then. Remembered text could be older than what Save would replace.
          CtoInstructionsEditor(
            source: instructionsRead ? model.identity.map { $0.systemPromptExtension ?? "" } : nil,
            placeholder: "Post a summary in the chat every Friday.",
            minHeight: 220,
            save: save
          )
          .adeKitCard(padding: nil)
        }

        if home.live && !model.isFixture {
          ADESettingsSection("Full prompt", hint: "\(Brand.name)'s rules, these instructions, notes and live state") {
            VStack(alignment: .leading, spacing: 0) {
              Button {
                promptExpanded.toggle()
                if promptExpanded && promptPreview == nil && !promptLoading {
                  Task { await loadPromptPreview() }
                }
              } label: {
                HStack {
                  Text(promptExpanded ? "Hide full prompt" : "Show full prompt")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(ADEColor.textPrimary)
                  Spacer()
                  Image(systemName: promptExpanded ? "chevron.up" : "chevron.down")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(ADEColor.textMuted)
                }
                .padding(.horizontal, ADEKit.inset)
                .frame(minHeight: 48)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)

              if promptExpanded {
                ADESettingsHairline()
                VStack(alignment: .leading, spacing: 12) {
                  if promptLoading {
                    HStack(spacing: 8) {
                      ProgressView().controlSize(.small)
                      Text("Loading prompt…").font(.footnote).foregroundStyle(ADEColor.textMuted)
                    }
                  } else if let promptError {
                    ADESettingsNotice(message: promptError, tone: .crit)
                  } else if let preview = promptPreview {
                    HStack {
                      Text("About \((preview.tokenEstimate ?? 0).formatted()) tokens")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(ADEColor.textMuted)
                      Spacer()
                      Button(copiedPrompt ? "Copied" : "Copy prompt") {
                        UIPasteboard.general.string = preview.prompt
                        copiedPrompt = true
                        ADEHaptics.light()
                      }
                      .font(.footnote.weight(.semibold))
                      .foregroundStyle(ADEColor.accent)
                    }
                    if let sections = preview.sections, !sections.isEmpty {
                      ForEach(sections) { section in
                        VStack(alignment: .leading, spacing: 4) {
                          Text(section.title)
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(ADEColor.textPrimary)
                          Text(section.content)
                            .font(.caption.monospaced())
                            .foregroundStyle(ADEColor.textSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                        }
                      }
                    } else {
                      Text(preview.prompt)
                        .font(.caption.monospaced())
                        .foregroundStyle(ADEColor.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                    }
                  }
                }
                .padding(14)
              }
            }
            .adeKitCard(padding: nil)
          }
        }

        if let error {
          ADESettingsNotice(message: error, tone: .crit)
        }
      }
    }
    .scrollDismissesKeyboard(.interactively)
    .task(id: home.live) {
      if !instructionsRead { await model.loadIdentity(bot, sync: syncService) }
    }
  }

  private var instructionsRead: Bool { model.isFixture || model.readParts.contains("identity") }

  @MainActor
  private func save(_ text: String) async -> Bool {
    guard !model.isFixture else { return false }
    var patch = CtoIdentityPatch()
    patch.systemPromptExtension = text
    do {
      try await model.updateIdentity(patch, bot: bot, sync: syncService)
      error = nil
      return true
    } catch let failure {
      error = failure.localizedDescription
      return false
    }
  }

  @MainActor
  private func loadPromptPreview() async {
    promptLoading = true
    promptError = nil
    defer { promptLoading = false }
    do {
      promptPreview = try await model.previewSystemPrompt(bot: bot, sync: syncService)
    } catch let failure {
      promptError = failure.localizedDescription
    }
  }
}
