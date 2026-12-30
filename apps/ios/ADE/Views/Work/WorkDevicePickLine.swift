import SwiftUI

// "iPhone work runs on Mac Studio · your pick for this lane · Change": the
// small line that says where one kind of device work runs in this chat, the
// sheet Change opens, and what a closed card leaves behind. The desktop twin
// is `DevicePickLine.tsx`.

// MARK: - Scope

/// "Remember for this chat ⌄": how far the pick reaches. With one wider reach
/// it is plain words; with only this chat there is nothing to say.
struct WorkDevicePickScopeMenu: View {
  let scopes: [WorkDevicePickScope]
  let value: WorkDevicePickScope
  let font: Font
  let linkFont: Font
  let onPick: (WorkDevicePickScope) -> Void

  static func says(_ scopes: [WorkDevicePickScope]) -> Bool { scopes != [.chat] }

  var body: some View {
    if scopes.count > 1 {
      HStack(spacing: 5) {
        Text("Remember").font(font).foregroundStyle(WorkApplePlanInk.ink2).fixedSize().accessibilityHidden(true)
        ADEMenu {
          ForEach(scopes, id: \.self) { scope in
            Button {
              ADEHaptics.light()
              onPick(scope)
            } label: {
              if scope == value { Label(scope.label, systemImage: "checkmark") } else { Text(scope.label) }
            }
          }
        } label: {
          HStack(spacing: 4) {
            Text(value.phrase).font(linkFont).multilineTextAlignment(.leading)
            Image(systemName: "chevron.down").font(.system(size: 9.5, weight: .bold))
          }
          .foregroundStyle(WorkApplePlanInk.accentInk)
          .frame(minHeight: 36)
          .contentShape(Rectangle())
        }
        .accessibilityLabel("Remember \(value.phrase)")
        .accessibilityHint("Changes how far this pick reaches")
      }
    } else {
      Text("Remembered \(value.phrase)").font(font).foregroundStyle(WorkApplePlanInk.ink2)
    }
  }
}

// MARK: - Line

/// One line under the messages, never a card: an icon, what it says, and a link.
private struct WorkDevicePickRow<Icon: View>: View {
  let text: Text
  var said: [String] = []
  /// Nil: a record, or a computer that has no Change.
  var link: String?
  let kind: WorkDevicePickKind
  let sessionId: String
  @ViewBuilder let icon: Icon

  @State private var changing = WorkDevicePickRow.startsOpen

  private static var startsOpen: Bool {
    #if DEBUG
    return WorkDevicePickFixtures.opensChange
    #else
    return false
    #endif
  }

  var body: some View {
    HStack(alignment: .center, spacing: 10) {
      icon.accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 1) {
        text
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        if !said.isEmpty {
          Text(said.joined(separator: " · "))
            .foregroundStyle(ADEColor.textMuted)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .font(.footnote)
      .frame(maxWidth: .infinity, alignment: .leading)
      .accessibilityElement(children: .combine)
      if let link {
        Button(link) {
          ADEHaptics.light()
          changing = true
        }
        .font(.footnote.weight(.semibold))
        .foregroundStyle(ADEColor.accentText)
        .buttonStyle(.plain)
        .fixedSize()
        .frame(minHeight: 36)
        .contentShape(Rectangle())
        .sheet(isPresented: $changing) {
          WorkDevicePickSheet(kind: kind, sessionId: sessionId)
        }
      }
    }
    .padding(.vertical, 4)
  }
}

struct WorkDevicePickLine: View {
  let facts: WorkDevicePickFacts
  let sessionId: String
  /// False where the phone can't reach the chat's own computer.
  let canChange: Bool

  var body: some View {
    WorkDevicePickRow(
      text: Text("\(facts.kind.noun) \(facts.past ? "ran" : "runs") on ")
        + Text(WorkApplePlanWords.cleanTitle(facts.label)).fontWeight(.semibold).foregroundStyle(ADEColor.textPrimary),
      said: facts.said,
      link: canChange && !facts.past ? "Change" : nil,
      kind: facts.kind,
      sessionId: sessionId
    ) {
      WorkApplePlanTile(option: facts.option, size: 24).opacity(facts.past ? 0.6 : 1)
    }
  }
}

/// What a "Where should iPhone work run?" card leaves behind. An answer leaves
/// nothing of its own: the line DAEX writes with it says where the work runs.
struct WorkDevicePickReceipt: View {
  let info: WorkDevicePickCardInfo
  let resolution: String
  let sessionId: String
  let canChange: Bool

  var body: some View {
    switch resolution {
    case "declined", "rejected":
      row("You said no to \(info.kind.noun)", symbol: "xmark.circle")
    case "cancelled", "canceled":
      row("You closed this without an answer", symbol: info.kind.symbol, link: canChange ? "Pick a place" : nil)
    case "replaced":
      row("Replaced by a newer question", symbol: "arrow.turn.down.right")
    default:
      EmptyView()
    }
  }

  private func row(_ text: String, symbol: String, link: String? = nil) -> some View {
    WorkDevicePickRow(text: Text(text), link: link, kind: info.kind, sessionId: sessionId) {
      Image(systemName: symbol)
        .font(.system(size: 15, weight: .medium))
        .foregroundStyle(ADEColor.textMuted)
        .frame(width: 24)
    }
  }
}

// MARK: - Change

/// The places one kind of work can run, over the chat and only as tall as they
/// need. "Switch now" moves this chat and tells its agent; "Use next time"
/// saves the pick and lets this run finish where it is.
struct WorkDevicePickSheet: View {
  let kind: WorkDevicePickKind
  let sessionId: String

  @Environment(\.dismiss) private var dismiss
  @State private var panel: WorkDevicePickPanel?
  @State private var selectedId: String?
  @State private var scope: WorkDevicePickScope = .chat
  @State private var setupOpen: String?
  @State private var saving: WorkDevicePickWhen?
  @State private var error: String?
  @State private var headHeight: CGFloat = 58
  @State private var bodyHeight: CGFloat = 220
  @State private var footHeight: CGFloat = 0
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  private var options: [WorkApplePlanOption] { panel?.options ?? [] }
  private var selected: WorkApplePlanOption? { options.first { $0.id == selectedId } }
  private var currentId: String? { panel?.current?.place }
  /// The price and the buttons stay in sight under the places. Very large text
  /// needs the whole sheet to scroll instead.
  private var pinsFooter: Bool { !dynamicTypeSize.isAccessibilitySize }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .center, spacing: 12) {
        Text(panel?.question ?? kind.question)
          .font(.headline)
          .foregroundStyle(ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
          .accessibilityAddTraits(.isHeader)
        Spacer(minLength: 0)
        ADESheetCloseButton { dismiss() }
      }
      .padding(EdgeInsets(top: 20, leading: 20, bottom: 12, trailing: 16))
      .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { headHeight = $0 }

      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          if panel != nil {
            places
            if !pinsFooter { footer }
          } else if error == nil {
            HStack(spacing: 8) {
              ProgressView().controlSize(.small)
              Text("Looking for places…").font(.footnote).foregroundStyle(ADEColor.textSecondary)
            }
            .frame(maxWidth: .infinity, minHeight: 90)
          }
          if panel == nil, error != nil {
            errorLine
            Button("Try again") { Task { await load() } }
              .buttonStyle(WorkPromptButtonStyle())
          }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 16)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { bodyHeight = $0 }
      }
      .scrollIndicators(.hidden)
      .scrollBounceBehavior(.basedOnSize)

      if pinsFooter, panel != nil {
        footer
          .padding(EdgeInsets(top: 4, leading: 16, bottom: 16, trailing: 16))
          .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { footHeight = $0 }
      }
    }
    .presentationDetents([.height(min(headHeight + bodyHeight + (pinsFooter ? footHeight : 0) + 8, 640)), .large])
    .presentationDragIndicator(.visible)
    .interactiveDismissDisabled(saving != nil)
    .task { await load() }
  }

  @ViewBuilder
  private var errorLine: some View {
    if let error {
      Text(error)
        .font(.footnote)
        .foregroundStyle(ADEColor.danger)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  // MARK: Places

  private var places: some View {
    VStack(spacing: 0) {
      ForEach(Array(options.enumerated()), id: \.element.id) { index, option in
        if index > 0 { Rectangle().fill(WorkApplePlanInk.hair).frame(height: 1) }
        row(option)
      }
    }
    .background(WorkApplePlanInk.group)
    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(WorkApplePlanInk.hair, lineWidth: 1))
  }

  /// The card's row, with "Now" on the place the work runs.
  private func row(_ option: WorkApplePlanOption) -> some View {
    let off = option.unavailable != nil
    let picked = option.id == selectedId
    let line = WorkApplePlanWords.subtitle(option)
    return Button {
      ADEHaptics.light()
      if off {
        if !option.setup.isEmpty { setupOpen = setupOpen == option.id ? nil : option.id }
      } else {
        selectedId = option.id
      }
    } label: {
      HStack(alignment: .center, spacing: 12) {
        if !dynamicTypeSize.isAccessibilitySize { WorkApplePlanTile(option: option, size: 34).opacity(off ? 0.6 : 1) }
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 6) {
            Text(WorkApplePlanWords.cleanTitle(option.label))
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(WorkApplePlanInk.ink)
              .oneLine()
            if option.id == currentId {
              Text("Now")
                .font(.caption.weight(.semibold))
                .foregroundStyle(WorkApplePlanInk.live)
                .padding(.horizontal, 8)
                .padding(.vertical, 1.5)
                .background(WorkApplePlanInk.live.opacity(0.14), in: Capsule())
                .fixedSize()
            } else if currentId == nil, option.recommended, !off {
              Text("Recommended")
                .font(.caption.weight(.semibold))
                .foregroundStyle(WorkApplePlanInk.accentInk)
                .padding(.horizontal, 8)
                .padding(.vertical, 1.5)
                .background(WorkApplePlanInk.accentWash, in: Capsule())
                .fixedSize()
            }
          }
          if !line.isEmpty { Text(line).font(.footnote).foregroundStyle(WorkApplePlanInk.ink2).oneLine() }
          if let reason = option.unavailable {
            (Text(reason).foregroundStyle(WorkApplePlanInk.warn)
              + Text(option.setup.isEmpty ? "" : "  Set it up").fontWeight(.semibold).foregroundStyle(WorkApplePlanInk.live))
              .font(.footnote)
          } else {
            Text(WorkApplePlanWords.rowCost(option))
              .font(.footnote.weight(.semibold))
              .foregroundStyle(WorkApplePlanWords.isPaid(option) ? WorkApplePlanInk.accentInk : WorkApplePlanInk.live)
          }
          if off, setupOpen == option.id {
            VStack(alignment: .leading, spacing: 5) {
              ForEach(Array(option.setup.enumerated()), id: \.offset) { step, text in
                Text("\(step + 1). \(text)")
              }
            }
            .font(.footnote)
            .foregroundStyle(WorkApplePlanInk.ink)
            .padding(.top, 5)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        if !off { WorkApplePlanRadio(active: picked) }
      }
      .multilineTextAlignment(.leading)
      .padding(.horizontal, 14)
      .padding(.vertical, 12)
      .background(picked ? WorkApplePlanInk.pick : .clear)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(saving != nil)
    .accessibilityAddTraits(picked ? .isSelected : [])
  }

  // MARK: Buttons

  private var footer: some View {
    let moves = selected != nil && selectedId != currentId
    let paid = selected.map(WorkApplePlanWords.isPaid) == true
    let main: String = currentId == nil ? selected.map(WorkApplePlanWords.pickVerb) ?? "Use it" : moves ? "Switch now" : "Save"
    let canSave = selected != nil && (moves || scope.rawValue != panel?.current?.scope)
    let offersNext = moves && currentId != nil && scope != .chat
    return VStack(alignment: .leading, spacing: 10) {
      if let panel, WorkDevicePickScopeMenu.says(panel.offeredScopes) {
        WorkDevicePickScopeMenu(scopes: panel.offeredScopes, value: scope, font: .footnote, linkFont: .footnote.weight(.semibold)) { scope = $0 }
          .disabled(saving != nil)
      }
      errorLine
      if paid, let selected {
        WorkApplePlanCostLine(words: WorkApplePlanWords.costText(selected), font: .footnote, wordsFont: .footnote.weight(.semibold))
      }
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 8) { buttons(main: main, canSave: canSave, offersNext: offersNext) }
        VStack(spacing: 8) { buttons(main: main, canSave: canSave, offersNext: offersNext) }
      }
      if moves, currentId != nil {
        Text(offersNext
          ? "Switch now tells the agent, and it moves over. Next time lets this chat finish where it is."
          : "Switch now tells the agent, and it moves over.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }

  @ViewBuilder
  private func buttons(main: String, canSave: Bool, offersNext: Bool) -> some View {
    Button { save(.now) } label: { if saving == .now { ProgressView().controlSize(.small) } else { Text(main) } }
      .buttonStyle(WorkPromptButtonStyle(kind: .primary, wide: true))
      .disabled(!canSave || saving != nil)
    if offersNext {
      Button { save(.next) } label: { if saving == .next { ProgressView().controlSize(.small) } else { Text("Use next time") } }
        .buttonStyle(WorkPromptButtonStyle())
        .disabled(saving != nil)
    }
  }

  // MARK: Brain

  private func load(keepSelectedId: String? = nil) async {
    guard let sync = SyncService.shared else { return }
    if keepSelectedId == nil { error = nil }
    do {
      let next = try await sync.fetchChatDevicePick(sessionId: sessionId, kind: kind)
      let ready = next.options.filter { $0.unavailable == nil }
      panel = next
      if keepSelectedId == nil { scope = next.startScope }
      let kept = keepSelectedId.flatMap { id in ready.first { $0.id == id } }
      selectedId = (kept ?? ready.first { $0.id == next.current?.place } ?? ready.first { $0.recommended } ?? ready.first)?.id
    } catch is CancellationError {
      return
    } catch {
      if keepSelectedId == nil {
        self.error = "\(Brand.name) couldn't look up the places. \(SyncUserFacingError.message(for: error))"
      }
    }
  }

  private func save(_ when: WorkDevicePickWhen) {
    guard let selected, saving == nil, let sync = SyncService.shared else { return }
    ADEHaptics.light()
    saving = when
    error = nil
    Task {
      do {
        // The price sits right above the button, so pressing it is the yes to it.
        try await sync.setChatDevicePick(
          sessionId: sessionId, kind: kind, place: selected.id, scope: scope, when: when,
          confirmedPrice: panel?.places.first { $0.id == selected.id }?.price
        )
        ADEHaptics.success()
        dismiss()
      } catch {
        saving = nil
        self.error = "\(Brand.name) couldn't save that. \(SyncUserFacingError.message(for: error))"
        ADEHaptics.error()
        await load(keepSelectedId: selected.id)
      }
    }
  }
}

#if DEBUG
/// The desktop browser mock's places (`BROWSER_MOCK_DEVICE_PLACES`), for the
/// `apple-plan-where*` and `device-pick-*` preview screens.
enum WorkDevicePickFixtures {
  /// Set by a preview screen: the Change sheet reads it instead of a computer.
  nonisolated(unsafe) static var panel: WorkDevicePickPanel?
  /// The preview screen opens with the Change sheet up.
  nonisolated(unsafe) static var opensChange = false

  private static let studio = "preview-studio"
  private static let macbook = "preview-macbook"

  private static func place(_ fields: [String: Any]) -> [String: Any] {
    ["costKind": "free", "costBadge": "Free", "recommended": false, "requiresSpendConsent": false].merging(fields) { _, new in new }
  }

  static func places(_ kind: WorkDevicePickKind) -> [[String: Any]] {
    let cloudMac = place([
      "id": "cloud-mac", "label": "\(Brand.cloudName) Mac", "subtitle": "A Mac in the cloud, just for this chat.",
      "needs": ["It uses credits while it runs.", "It stops by itself when it’s idle."], "eta": "5–10 min",
      "costKind": "credits", "costBadge": "4 credits/min", "requiresSpendConsent": true,
    ])
    switch kind {
    case .ios:
      return [
        place(["id": "machine:\(studio)", "machineKey": studio, "label": "Mac Studio", "subtitle": "Runs an iPhone simulator.",
               "needs": ["Streams here so you can tap around.", "Just keep your Mac Studio on."], "eta": "2–4 min", "recommended": true]),
        place(["id": "machine:\(macbook)", "machineKey": macbook, "label": "MacBook", "subtitle": "Runs an iPhone simulator.", "eta": "2–4 min",
               "unavailable": "Asleep", "setup": ["Wake your MacBook.", "Then ask me again."]]),
        place(["id": "cloud-iphone", "label": "\(Brand.cloudName) iPhone", "subtitle": "A virtual iPhone in the cloud.",
               "needs": ["5 credits a minute, only while it runs."], "eta": "About 1 min",
               "costKind": "credits", "costBadge": "5 credits/min", "requiresSpendConsent": true]),
        cloudMac,
      ]
    case .android:
      return [
        place(["id": "here", "machineKey": "preview-pc", "platform": "win32", "label": "Windows PC", "subtitle": "Android emulator, live here.", "recommended": true]),
        place(["id": "machine:preview-linux", "machineKey": "preview-linux", "platform": "linux", "label": "Build box", "subtitle": "Runs an Android emulator.",
               "unavailable": "Offline", "setup": ["Turn on your Build box.", "Open \(Brand.name) on it.", "Then ask me again."]]),
        place(["id": "cloud-linux", "label": "\(Brand.cloudName) computer", "subtitle": "Android emulator in the cloud.", "eta": "2–4 min",
               "costKind": "credits", "costBadge": "60 credits/hour", "requiresSpendConsent": true]),
      ]
    case .mac:
      return [
        place(["id": "machine:\(studio)", "machineKey": studio, "platform": "darwin", "label": "Mac Studio", "subtitle": "Runs the app, live here.", "recommended": true]),
        cloudMac,
      ]
    }
  }

  static func card(_ kind: WorkDevicePickKind, helper: Bool = false) -> [String: Any] {
    var info: [String: Any] = [
      "kind": kind.rawValue, "scopes": ["chat", "lane", "project", "everywhere"], "defaultScope": kind == .mac ? "chat" : "lane",
      "reason": helper ? "Check the new sign-in screen on an iPhone" : "Open the Habit Tracker app",
    ]
    if helper {
      info["helper"] = true
      info["askerName"] = "Sign-in tests"
      info["notice"] = "The price of \(Brand.cloudName) iPhone changed."
    }
    return ["planId": "where:preview", "intent": "preview", "question": kind.question, "options": places(kind), "where": info]
  }

  /// The iPhone card as a busy account sees it: five places, long price words,
  /// one computer asleep. Its default is still `lane`, as an older brain sends.
  static func crowdedCard(chatOnly: Bool = false) -> [String: Any] {
    let price = "4 credits a minute with ads · 5 with no ads"
    var rows = places(.ios).map { row -> [String: Any] in
      row["costKind"] as? String == "credits" ? row.merging(["costBadge": price, "needs": ["It uses credits only while it runs."]]) { _, new in new } : row
    }
    rows[3]["subtitle"] = "Only if you can’t use Cloud iPhone."
    rows.insert(place(["id": "machine:preview-mini", "machineKey": "preview-mini", "label": "Mac mini", "subtitle": "Runs an iPhone simulator.", "eta": "2–4 min"]), at: 1)
    var card = Self.card(.ios)
    var info = card["where"] as? [String: Any] ?? [:]
    info["reason"] = "Check that a picture attached to a movie review shows up after you save it"
    if chatOnly {
      info["scopes"] = ["chat"]
      info["defaultScope"] = "chat"
    }
    card["planId"] = "where:preview-crowded"
    card["options"] = rows
    card["where"] = info
    return card
  }

  static func samplePanel() -> WorkDevicePickPanel? {
    let raw: [String: Any] = [
      "question": WorkDevicePickKind.ios.question, "current": ["place": "machine:\(studio)", "label": "Mac Studio", "scope": "lane"],
      "places": places(.ios), "scopes": ["chat", "lane", "project", "everywhere"], "defaultScope": "lane",
    ]
    return (try? JSONSerialization.data(withJSONObject: raw)).flatMap { try? JSONDecoder().decode(WorkDevicePickPanel.self, from: $0) }
  }

  static func line(_ json: String) -> WorkAdeCardModel {
    makeWorkAdeCardModel(from: (try? JSONDecoder().decode(AgentChatAdeCardPayload.self, from: Data(json.utf8))) ?? .empty)
  }

  static var movedLine: WorkAdeCardModel {
    line(#"{"cardId":"device_pick:ios:1","variant":"device_pick","state":"terminal","title":"iPhone work ran on DAEX Cloud iPhone","fallbackText":"iPhone work ran on DAEX Cloud iPhone","devicePick":{"kind":"ios","place":"cloud-iphone","label":"DAEX Cloud iPhone","scope":"chat","past":true}}"#)
  }

  static var currentLine: WorkAdeCardModel {
    line("{\"cardId\":\"device_pick:ios:2\",\"variant\":\"device_pick\",\"state\":\"terminal\",\"title\":\"iPhone work runs on Mac Studio\",\"fallbackText\":\"iPhone work runs on Mac Studio\",\"devicePick\":{\"kind\":\"ios\",\"place\":\"machine:\(studio)\",\"machineKey\":\"\(studio)\",\"label\":\"Mac Studio\",\"scope\":\"lane\"}}")
  }
}
#endif
