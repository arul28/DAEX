#if DEBUG
import SwiftUI

/// The call page and the pill over made-up calls, for simulator screenshots:
/// `-adePreviewScreen voice-call`, `voice-call-dialing`, `voice-call-chat`, `voice-call-pill`.
struct VoiceCallPreviewHost: View {
  enum Scene { case talking, dialing, chat, pill }
  let scene: Scene
  @State private var muted = false

  private static let scout = VoiceCallFace(
    name: "Ada", look: BotLook(animal: "fox", color: nil, seed: "ada"), startedAt: Date().addingTimeInterval(-42), speaking: true,
    activity: .init(kind: .lookup, label: "Checked pull request 3684", running: false),
    captions: [
      VoiceCaption(id: "1", role: .user, text: "Did the build pass?", final: true),
      VoiceCaption(id: "2", role: .assistant, text: "Yes, two minutes ago. All 14 checks are green.", final: true),
      VoiceCaption(id: "3", role: .user, text: "Nice. Anything waiting on me?", final: true),
      VoiceCaption(id: "4", role: .assistant, text: "One review. Sam asked about the retry limit. Want me to answer it?", final: false),
    ]
  )

  private var face: VoiceCallFace {
    var face = Self.scout
    switch scene {
    case .talking, .pill: break
    case .dialing:
      face.phase = .connecting
      face.startedAt = nil
      face.speaking = false
      face.activity = nil
      face.captions = []
    case .chat:
      face.look = nil
      face.name = "Fix the login redirect on Safari"
      face.speaking = false
      // `-adePreviewPlain`: the call with nothing wrong, for a picture of it.
      if !UserDefaults.standard.bool(forKey: "adePreviewPlain") { face.notice = "Nobody is talking. Ending in 8s" }
      face.activity = .init(kind: .handoff, label: "Running the tests again", running: true)
    }
    face.muted = muted
    return face
  }

  var body: some View {
    if scene == .pill {
      // As `ContentView` stacks it.
      VStack(spacing: 0) {
        VoiceCallPillBar(face: face, onOpen: {}, onMute: { muted.toggle() }, onEnd: {})
          .padding(.horizontal, 12)
          .padding(.top, 4)
          .padding(.bottom, 6)
        NavigationStack {
          List(0..<12, id: \.self) { Text("Chat \($0 + 1)") }
            .scrollContentBackground(.hidden)
            .adeScreenBackground()
            .navigationTitle("Work")
            .navigationBarTitleDisplayMode(.inline)
        }
      }
      .adeScreenBackground()
    } else {
      VoiceCallPage(
        face: face, output: .receiver, hasAccessories: scene == .chat,
        onShrink: {}, onMute: { muted.toggle() }, onSpeaker: {}, onEnd: {}
      )
    }
  }
}
#endif
